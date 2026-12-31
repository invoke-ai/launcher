import type { IpcListener } from '@electron-toolkit/typed-ipc/main';
import { compare, major, minor } from '@renovatebot/pep440';
import c from 'ansi-colors';
import { ipcMain } from 'electron';
import fs from 'fs/promises';
import path, { join } from 'path';
import { serializeError } from 'serialize-error';
import { shellEnvSync } from 'shell-env';
import { assert } from 'tsafe';

import { CommandRunner } from '@/lib/command-runner';
import { DEFAULT_ENV } from '@/lib/pty-utils';
import { withResultAsync } from '@/lib/result';
import { SimpleLogger } from '@/lib/simple-logger';
import { FIRST_RUN_MARKER_FILENAME } from '@/main/constants';
import { buildCustomIndexArg, buildCustomIndexProbeCommand, buildCustomTorchInstallCommand } from '@/main/torch-index';
import {
  getInstallationDetails,
  getPythonRequest,
  getSystemArch,
  getTorchPlatform,
  getUVExecutablePath,
  isDirectory,
  isFile,
  isWindowsArm64,
} from '@/main/util';
import type { InvokeReleaseInstallFiles } from '@/shared/pins';
import {
  getInvokeReleaseInstallFiles,
  getPins,
  getTorchPackagesFromLock,
  lockSupportsWindowsArm64,
} from '@/shared/pins';
import { getOverriddenGfxTargets, getUnneededRocmPackages } from '@/shared/rocm';
import type {
  GpuType,
  InstallProcessStatus,
  IpcEvents,
  IpcRendererEvents,
  LogEntry,
  WithTimestamp,
} from '@/shared/types';
import { hasInsecureCredentials, isCustomTorchIndexUrlInvalid, redactUrlCredentials } from '@/shared/url';

const BOOTSTRAP_PROJECT_DIR_NAME = '.launcher-bootstrap';

/**
 * What a custom index is asked for on the legacy (pre-bootstrap) install path. That path resolves the whole graph from
 * package metadata rather than a lockfile, so there is no pinned version to check against.
 */
const LEGACY_TORCH_PROBE_REQUIREMENTS = ['torch'];
const MIN_BOOTSTRAP_INSTALL_VERSION = '6.14.0rc1';

const shouldUseBootstrapInstall = (version: string): boolean => {
  return compare(version.replace(/^v/, ''), MIN_BOOTSTRAP_INSTALL_VERSION) >= 0;
};

const getInvokeExtras = (gpuType: GpuType, torchPlatform: 'cuda' | 'rocm' | 'xpu' | 'cpu' | null): string[] => {
  const extras: string[] = [];

  if (torchPlatform && process.platform !== 'darwin') {
    extras.push(torchPlatform);
  }

  // We only install xformers on 20xx and earlier Nvidia GPUs - otherwise, torch's native sdp is faster. xformers has
  // no Windows ARM64 build, and the Invoke release excludes the extra there.
  if (gpuType === 'nvidia<30xx' && !isWindowsArm64()) {
    extras.push('xformers');
  }

  return extras;
};

const getInvokePackageSpecifier = (version: string, extras: string[]): string => {
  const extrasSpecifier = extras.length > 0 ? `[${extras.join(',')}]` : '';
  return `invokeai${extrasSpecifier}==${version}`;
};

const getDeclaredOptionalDependencies = (pyprojectToml: string): Set<string> => {
  const match = pyprojectToml.match(/\n\[project\.optional-dependencies\]\s*([\s\S]*?)(?=\n\[|\n#===|$)/);
  const optionalDependencies = match?.[1];
  if (!optionalDependencies) {
    return new Set();
  }

  return new Set(
    [...optionalDependencies.matchAll(/^"?([\w-]+)"?\s*=/gm)]
      .map((extra) => extra[1])
      .filter((extra): extra is string => Boolean(extra))
  );
};

const writeBootstrapProject = async (arg: {
  location: string;
  releaseFiles: InvokeReleaseInstallFiles;
}): Promise<string> => {
  const bootstrapProjectPath = path.resolve(path.join(arg.location, BOOTSTRAP_PROJECT_DIR_NAME));
  await fs.rm(bootstrapProjectPath, { recursive: true, force: true });
  await fs.mkdir(bootstrapProjectPath, { recursive: true });

  await Promise.all([
    fs.writeFile(path.join(bootstrapProjectPath, 'pyproject.toml'), arg.releaseFiles.pyprojectToml),
    fs.writeFile(path.join(bootstrapProjectPath, 'uv.lock'), arg.releaseFiles.uvLock),
  ]);

  return bootstrapProjectPath;
};

export class InstallManager {
  private status: WithTimestamp<InstallProcessStatus>;
  private ipcLogger: (entry: WithTimestamp<LogEntry>) => void;
  private ipcRawOutput: (data: string) => void;
  private onStatusChange: (status: WithTimestamp<InstallProcessStatus>) => void;
  private log: SimpleLogger;
  private commandRunner: CommandRunner;
  private cols: number | undefined;
  private rows: number | undefined;
  private isCancellationRequested: boolean;

  constructor(arg: {
    ipcLogger: InstallManager['ipcLogger'];
    ipcRawOutput: InstallManager['ipcRawOutput'];
    onStatusChange: InstallManager['onStatusChange'];
  }) {
    this.ipcLogger = arg.ipcLogger;
    this.ipcRawOutput = arg.ipcRawOutput;
    this.onStatusChange = arg.onStatusChange;
    this.commandRunner = new CommandRunner();
    this.status = { type: 'uninitialized', timestamp: Date.now() };
    this.log = new SimpleLogger((entry) => {
      this.ipcRawOutput(entry.message);
      console[entry.level](entry.message);
    });
    this.isCancellationRequested = false;
  }

  /**
   * Ask uv whether the user's custom index can actually satisfy the torch requirements, before anything is downloaded.
   *
   * Returns false when the install must stop - the status has already been set in that case.
   */
  private verifyCustomTorchIndex = async (arg: {
    uvPath: string;
    pythonTarget: string;
    indexUrl: string;
    requirements: string[];
    runProcessOptions: { env: Record<string, string> };
    cwd: string;
    redactForLog: (text: string) => string;
  }): Promise<boolean> => {
    /** Runs one attempt. `'unavailable'` means uv could not carry the check out, which is not evidence either way. */
    const attempt = async (useUvConfig: boolean): Promise<'ok' | 'unresolvable' | 'unavailable' | 'canceled'> => {
      const { args, env } = buildCustomIndexProbeCommand({
        pythonTarget: arg.pythonTarget,
        indexUrl: arg.indexUrl,
        requirements: arg.requirements,
        baseEnv: arg.runProcessOptions.env,
        useUvConfig,
      });

      this.log.info(arg.redactForLog(`> ${arg.uvPath} ${args.join(' ')}\r\n`));

      const result = await withResultAsync(() => this.runCommand(arg.uvPath, args, { env, cwd: arg.cwd }));

      if (result.isOk()) {
        return result.value === 'canceled' ? 'canceled' : 'ok';
      }

      // uv exits 1 when the resolution itself failed, and 2 for everything operational - connection refused, DNS
      // failure, a 5xx from the index. Only the former says anything about what this index carries; the latter used
      // to be a warning and should stay one, or a transient blip during a one-second probe kills the whole install.
      const exitCode = (result.error as { exitCode?: number }).exitCode;
      return exitCode === 1 ? 'unresolvable' : 'unavailable';
    };

    this.log.info(c.cyan('Checking the custom PyTorch index...\r\n'));

    const isolated = await attempt(false);

    if (isolated === 'canceled') {
      this.log.warn(c.yellow('Installation canceled\r\n'));
      this.updateStatus({ type: 'canceled' });
      return false;
    }

    if (isolated === 'ok') {
      return true;
    }

    if (isolated === 'unavailable') {
      this.log.warn(
        c.yellow('Could not check the custom PyTorch index - continuing. Watch the install output for errors.\r\n')
      );
      return true;
    }

    // The isolated attempt suppressed uv's config so that a configured index could not answer in place of the one
    // under test. But config also carries credentials, `keyring-provider` and TLS settings that the real install does
    // use, so this failure is not yet proof the index is wrong. Ask again with config applied.
    const withConfig = await attempt(true);

    if (withConfig === 'canceled') {
      this.log.warn(c.yellow('Installation canceled\r\n'));
      this.updateStatus({ type: 'canceled' });
      return false;
    }

    if (withConfig === 'unavailable') {
      this.log.warn(
        c.yellow('Could not check the custom PyTorch index - continuing. Watch the install output for errors.\r\n')
      );
      return true;
    }

    if (withConfig === 'ok') {
      // Resolvable only with the uv config applied. That is either credentials for this index or a different index
      // standing in for it, and we cannot tell which - so warn rather than block or wave it through silently.
      this.log.warn(
        c.yellow(
          'The custom PyTorch index resolved only with your uv configuration applied, so it could not be verified ' +
            'on its own. If your uv config points at another index, torch may come from there instead.\r\n'
        )
      );
      return true;
    }

    // Neither attempt could resolve the requirements from this index. Letting it through would install the default
    // build from another index and still report success.
    const message = 'The custom PyTorch index cannot supply the required torch packages.';
    this.log.error(c.red(`${message}\r\n`));
    this.log.error(
      c.red('Check the index URL and that it carries these exact versions. See the resolver output above.\r\n')
    );
    this.updateStatus({ type: 'error', error: { message } });
    return false;
  };

  logRepairModeMessages = (): void => {
    this.log.info('Try installing again with Repair mode enabled to fix this.\r\n');
    this.log.info('Ask for help on Discord or GitHub if you continue to have issues.\r\n');
  };

  /**
   * Run a command using PTY for proper terminal emulation
   */
  private runCommand = async (
    command: string,
    args: string[],
    options?: { cwd?: string; env?: Record<string, string> }
  ): Promise<'success' | 'canceled'> => {
    // Check if cancellation was already requested
    if (this.isCancellationRequested) {
      return 'canceled';
    }

    try {
      const result = await this.commandRunner.runCommand(
        command,
        args,
        {
          cwd: options?.cwd,
          env: options?.env,
          rows: this.rows,
          cols: this.cols,
        },
        {
          onData: (data) => {
            // Write command output to XTerm
            this.ipcRawOutput(data);
            // Write command output to NodeJS console
            process.stdout.write(data);
          },
        }
      );

      // Check if this was a cancellation (typically SIGTERM results in exit code 143)
      if (this.isCancellationRequested) {
        return 'canceled';
      }

      if (result.exitCode === 0) {
        return 'success';
      } else {
        // Carry the code on the error: uv distinguishes "the resolution failed" (1) from "something went wrong while
        // running" (2 - connection refused, DNS, 5xx), and the custom-index check needs to tell those apart.
        throw Object.assign(new Error(`Process exited with code ${result.exitCode}`), { exitCode: result.exitCode });
      }
    } catch (error) {
      if (this.isCancellationRequested) {
        return 'canceled';
      }
      throw error;
    }
  };

  /**
   * Resize the current PTY if one is active
   */
  resizePty = (cols: number, rows: number): void => {
    this.cols = cols;
    this.rows = rows;
    this.commandRunner.resize(cols, rows);
  };

  getStatus = (): WithTimestamp<InstallProcessStatus> => {
    return this.status;
  };

  updateStatus = (status: InstallProcessStatus): void => {
    this.status = { ...status, timestamp: Date.now() };
    this.onStatusChange(this.status);
  };

  startInstall = async (
    location: string,
    gpuType: GpuType,
    version: string,
    customTorchIndexUrl?: string,
    repair?: boolean,
    gfxTargets: string[] = []
  ) => {
    // Normalize the optional custom torch index override: an empty/whitespace value means "use defaults".
    const torchIndexOverride = customTorchIndexUrl?.trim() || undefined;

    // Any credentials embedded in the override must never be echoed into the install log or the surfaced command lines.
    const redactedTorchIndexOverride = torchIndexOverride ? redactUrlCredentials(torchIndexOverride) : undefined;
    const redactForLog = (text: string): string =>
      torchIndexOverride && redactedTorchIndexOverride
        ? text.split(torchIndexOverride).join(redactedTorchIndexOverride)
        : text;
    /**
     * Installation is a 2-step process:
     * - Create a virtual environment.
     * - Generate a bootstrap project from the selected Invoke release and sync it into the virtual environment.
     *
     * If repair mode is enabled, we do these additional steps before the above:
     * - Forcibly reinstall the uv-managed python.
     * - Delete any existing virtual environment.
     */

    // Reset cancellation flag at the start of a new installation
    this.isCancellationRequested = false;
    this.updateStatus({ type: 'starting' });
    // Do some initial checks and setup

    // Defense-in-depth: the renderer already rejects non-http(s) URLs at entry, but the main process should not trust
    // that. A bad value here would otherwise surface as a cryptic uv error minutes into the install.
    //
    // These checks must come *after* the `starting` status above: the Install step only renders its Finish button once
    // it has seen an active -> inactive transition, so returning before it would leave the user on a screen with no way
    // out but restarting the app.
    if (torchIndexOverride && isCustomTorchIndexUrlInvalid(torchIndexOverride)) {
      const message = `Invalid custom torch index URL: ${redactUrlCredentials(torchIndexOverride)}`;
      this.log.error(c.red(`${message}\r\n`));
      this.updateStatus({ type: 'error', error: { message } });
      return;
    }

    // There is no macOS wheel on any PyTorch device index - macOS torch comes from PyPI and uses MPS. Pointing the
    // override at e.g. a CUDA index there cannot resolve, and would only fail after the full dependency sync. The
    // Configure step hides the field on macOS; this is the matching guard for a direct IPC call.
    if (torchIndexOverride && process.platform === 'darwin') {
      const message = 'A custom PyTorch index is not supported on macOS - torch for macOS is published on PyPI.';
      this.log.error(c.red(`${message}\r\n`));
      this.updateStatus({ type: 'error', error: { message } });
      return;
    }

    // First make sure the install location is valid (e.g. it's a folder that exists)
    const locationCheckResult = await withResultAsync(async () => {
      await fs.access(location);
      assert(await isDirectory(location), `Install location is not a directory: ${location}`);
    });

    if (locationCheckResult.isErr()) {
      const { message } = locationCheckResult.error;
      this.log.error(message);
      this.updateStatus({ type: 'error', error: { message } });
      return;
    }

    // We only support Windows, Linux, and macOS on specific architectures
    const systemPlatform = process.platform;
    const systemArch = getSystemArch();
    assert(
      (systemPlatform === 'win32' && systemArch === 'x64') ||
        (systemPlatform === 'win32' && systemArch === 'arm64') ||
        (systemPlatform === 'linux' && systemArch === 'x64') ||
        (systemPlatform === 'darwin' && systemArch === 'arm64'),
      `Unsupported platform: ${systemPlatform} ${systemArch}`
    );
    if (isWindowsArm64() && process.arch !== 'arm64') {
      this.log.warn(
        'This is the x64 launcher running under emulation on Windows ARM64. It installs the native ARM64 Invoke, but the ARM64 launcher is the supported build for this machine.\r\n'
      );
    }

    // The torch platform is determined by the GPU type, which in turn determines which torch extra and index to use
    const torchPlatform = getTorchPlatform(gpuType, version);
    const useBootstrapInstall = shouldUseBootstrapInstall(version);
    let invokeExtras = getInvokeExtras(gpuType, useBootstrapInstall ? torchPlatform : null);

    const bootstrapProjectPath = path.resolve(path.join(location, BOOTSTRAP_PROJECT_DIR_NAME));
    await fs.rm(bootstrapProjectPath, { recursive: true, force: true }).catch(() => {
      this.log.warn(c.yellow('Failed to delete previous bootstrap project\r\n'));
    });

    let releaseFiles: InvokeReleaseInstallFiles | null = null;
    let pins: Awaited<ReturnType<typeof getPins>>;

    if (useBootstrapInstall) {
      // Get the selected Invoke release's install metadata. For Invoke 6.14.0+, the bootstrap project uses the release
      // pyproject.toml and lockfile to sync dependencies, then installs the published invokeai package for the selected
      // version. Older versions use the legacy pip install path.
      const releaseFilesResult = await withResultAsync(() => getInvokeReleaseInstallFiles(version));

      if (releaseFilesResult.isErr()) {
        this.log.error(
          `Failed to get Invoke release install files for version ${version}: ${releaseFilesResult.error.message}\r\n`
        );
        this.updateStatus({
          type: 'error',
          error: {
            message: 'Failed to get Invoke release install files',
            context: serializeError(releaseFilesResult.error),
          },
        });
        return;
      }

      releaseFiles = releaseFilesResult.value;
      pins = releaseFiles.pins;
      const declaredExtras = getDeclaredOptionalDependencies(releaseFiles.pyprojectToml);
      const omittedExtras = invokeExtras.filter((extra) => !declaredExtras.has(extra));
      invokeExtras = invokeExtras.filter((extra) => declaredExtras.has(extra));

      if (omittedExtras.length > 0) {
        this.log.warn(c.yellow(`Skipping undefined Invoke package extras: ${omittedExtras.join(', ')}\r\n`));
      }

      // The torch-platform extra is what selects the accelerator build - dropping it is not a degradation, it is a
      // different install than the one the user asked for. Invoke gained the `xpu` extra in v6.14.0, so picking Intel
      // on an older release would otherwise sync the plain PyPI torch and finish with a green "completed", right after
      // the UI told the user it had detected an Intel Arc GPU. Same shape for any other accelerator extra a release
      // does not declare. (`cpu` is not an accelerator: the default index is the right answer there.)
      if (torchPlatform !== 'cpu' && omittedExtras.includes(torchPlatform)) {
        const message = `Invoke ${version} does not support ${torchPlatform.toUpperCase()} - it does not declare the "${torchPlatform}" extra.`;
        this.log.error(c.red(`${message}\r\n`));
        this.log.error(c.red('Choose a newer Invoke version, or a different GPU type.\r\n'));
        this.updateStatus({ type: 'error', error: { message } });
        return;
      }
    } else {
      const pinsResult = await withResultAsync(() => getPins(version));

      if (pinsResult.isErr()) {
        this.log.error(`Failed to get pins for version ${version}: ${pinsResult.error.message}\r\n`);
        this.updateStatus({
          type: 'error',
          error: {
            message: 'Failed to get pins',
            context: serializeError(pinsResult.error),
          },
        });
        return;
      }

      pins = pinsResult.value;
    }

    // Only releases whose lockfile resolves for Windows on ARM64 can be installed there. Checked before anything in the
    // install location is touched: an older release would otherwise get as far as replacing the venv's Python before
    // `uv sync --frozen` failed with a generic error.
    if (isWindowsArm64() && !(releaseFiles && lockSupportsWindowsArm64(releaseFiles.uvLock))) {
      const message = `Invoke ${version} does not support Windows on ARM64 - its lockfile has no ARM64 resolution.`;
      this.log.error(c.red(`${message}\r\n`));
      this.log.error(c.red('Choose a newer Invoke version with Windows on ARM64 support.\r\n'));
      this.updateStatus({ type: 'error', error: { message } });
      return;
    }

    const invokeaiPackageSpecifier = getInvokePackageSpecifier(version, invokeExtras);
    const pythonVersion = pins.python;
    // What uv is asked for: the bare version, except on Windows ARM64 where the native build must be named.
    const pythonRequest = getPythonRequest(pythonVersion);

    const installationDetails = await getInstallationDetails(location);

    let pythonVersionMismatch = false;

    if (installationDetails.isInstalled) {
      this.log.info(c.cyan(`Detected existing installation at ${location}:\r\n`));
      this.log.info(`- Invoke version: ${installationDetails.version}\r\n`);
      this.log.info(`- Python version: ${installationDetails.pythonVersion}\r\n`);

      // If the existing installation has a different python version than is required for this version of Invoke,
      // we (re)install python.
      const majorVersionMatch = major(installationDetails.pythonVersion) === major(pythonVersion);
      const minorVersionMatch = minor(installationDetails.pythonVersion) === minor(pythonVersion);

      if (!majorVersionMatch || !minorVersionMatch) {
        pythonVersionMismatch = true;
      }

      // An x86_64 venv on Windows ARM64 (from an earlier launcher, or an emulated one) cannot load the ARM64 torch
      // wheel; the version match above does not see the difference, so recreate it.
      if (isWindowsArm64() && installationDetails.pythonPlatform !== 'win-arm64') {
        this.log.info(`- Python platform: ${installationDetails.pythonPlatform || 'unknown'} (win-arm64 required)\r\n`);
        pythonVersionMismatch = true;
      }
    } else {
      pythonVersionMismatch = true;
    }

    this.log.info(c.cyan('Installation parameters:\r\n'));
    this.log.info(`- Invoke version: ${version}\r\n`);
    this.log.info(`- Install location: ${location}\r\n`);
    this.log.info(`- Python version: ${pythonVersion}\r\n`);
    this.log.info(`- Platform: ${systemPlatform}/${systemArch}\r\n`);
    if (pythonRequest !== pythonVersion) {
      this.log.info(`- Python build: ${pythonRequest}\r\n`);
    }
    this.log.info(`- GPU type: ${gpuType}\r\n`);
    this.log.info(`- Torch platform: ${torchPlatform}\r\n`);
    if (gpuType === 'amd' && torchPlatform === 'cpu' && systemPlatform === 'win32') {
      this.log.warn(
        c.yellow(`- Warning: Invoke ${version} cannot use AMD GPUs on this system, so it will run on your CPU.\r\n`)
      );
    }
    this.log.info(`- Invoke package: ${invokeaiPackageSpecifier}\r\n`);
    this.log.info(
      `- Dependency resolution: ${
        useBootstrapInstall ? 'frozen Invoke pyproject.toml and uv.lock' : 'legacy package metadata install'
      }\r\n`
    );
    if (torchIndexOverride) {
      this.log.info(c.magenta(`- Torch index override: ${redactedTorchIndexOverride}\r\n`));

      if (hasInsecureCredentials(torchIndexOverride)) {
        this.log.warn(
          c.yellow(
            '- Warning: the custom torch index URL carries credentials over plain http, so they are sent unencrypted. ' +
              'Use https if your index supports it.\r\n'
          )
        );
      }

      // xformers (installed only on nvidia<30xx) is pulled from Invoke's default index and built against the lock's
      // default CUDA torch. If the user swaps torch to a different CUDA build via the override, the two can have
      // mismatched ABIs, which is a known source of import errors or crashes. Warn, but don't block - the user opted in.
      if (invokeExtras.includes('xformers')) {
        this.log.warn(
          c.yellow(
            '- Warning: a custom torch index is combined with the xformers extra (20xx-series cards). xformers is built ' +
              "against Invoke's default CUDA torch, so a mismatched custom CUDA build may cause import errors or " +
              'crashes.\r\n'
          )
        );
      }
    }

    if (repair) {
      this.log.info(c.magenta('Repair mode enabled:\r\n'));
      this.log.info('- Force-reinstalling python\r\n');
      this.log.info('- Deleting and recreating virtual environment\r\n');
    }

    // Double-check that the UV executable exists and is a file - could be other problems but this is a good start
    const uvPath = getUVExecutablePath();
    const uvPathCheckResult = await withResultAsync(async () => {
      await fs.access(uvPath);
      assert(await isFile(uvPath), `UV executable is not a file: ${uvPath}`);
    });

    if (uvPathCheckResult.isErr()) {
      this.log.error(c.red(`Failed to access uv executable: ${uvPathCheckResult.error.message}\r\n`));
      this.updateStatus({
        type: 'error',
        error: {
          message: 'Failed to access uv executable',
          context: serializeError(uvPathCheckResult.error),
        },
      });
      return;
    }

    // Ready to start the installation process
    this.updateStatus({ type: 'installing' });

    // Clean up any previous command if it exists
    if (this.commandRunner.isRunning()) {
      this.commandRunner.kill();
    }

    const runProcessOptions = {
      env: { ...process.env, ...DEFAULT_ENV, ...shellEnvSync() } as Record<string, string>,
    };

    if (repair || pythonVersionMismatch) {
      // In repair mode, we'll forcibly reinstall python
      const installPythonArgs = [
        // Use `uv`'s python interface to install the specific python version
        'python',
        'install',
        pythonRequest,
        // Always use a managed python version - never the system python
        '--python-preference',
        'only-managed',
        '--reinstall',
      ];

      this.log.info(c.cyan(`Installing Python ${pythonVersion}...\r\n`));
      this.log.info(`> ${uvPath} ${installPythonArgs.join(' ')}\r\n`);

      const installPythonResult = await withResultAsync(() =>
        this.runCommand(uvPath, installPythonArgs, runProcessOptions)
      );

      if (installPythonResult.isErr()) {
        this.log.error(c.red(`Failed to install Python: ${installPythonResult.error.message}\r\n`));
        this.logRepairModeMessages();
        this.updateStatus({
          type: 'error',
          error: {
            message: 'Failed to install Python',
            context: serializeError(installPythonResult.error),
          },
        });
        return;
      }

      if (installPythonResult.value === 'canceled') {
        this.log.warn(c.yellow('Installation canceled\r\n'));
        this.updateStatus({ type: 'canceled' });
        return;
      }
    }

    // Check for cancellation before proceeding to venv creation
    if (this.isCancellationRequested) {
      this.log.warn(c.yellow('Installation canceled\r\n'));
      this.updateStatus({ type: 'canceled' });
      return;
    }

    // Create the virtual environment
    const venvPath = path.resolve(path.join(location, '.venv'));
    let hasVenv = await isDirectory(venvPath);

    // In repair mode, we will delete the .venv first if it exists
    if ((repair || pythonVersionMismatch) && hasVenv) {
      this.log.info(c.cyan('Deleting existing virtual environment...\r\n'));
      await fs.rm(venvPath, { recursive: true, force: true }).catch(() => {
        this.log.warn(c.yellow('Failed to delete virtual environment\r\n'));
      });
      hasVenv = false;
    }

    /**
     * If the venv doesn't already exist, create it. Reasons why it might not exist:
     * - Fresh install.
     * - The user has deleted the virtual environment.
     * - We are running in repair mode, and just deleted it.
     * - A previous install attempt failed before the virtual environment was created.
     *
     * In any case, we need to create the virtual environment if it does not exist.
     *
     * TODO(psyche): Is there a way to check if the venv folder exists but is corrupted? Currently, we rely on the
     * app just breaking and the user learning to use repair mode to resolve the issue. Maybe this isn't a big deal.
     */
    if (!hasVenv) {
      const createVenvArgs = [
        // Use `uv`'s venv interface to create a virtual environment
        'venv',
        // We don't ever plan on relocating the venv but it doesn't hurt
        '--relocatable',
        // Note: the legacy install scripts used `.venv` as the prompt
        '--prompt',
        'invoke',
        // Ensure we install against the correct python version
        '--python',
        pythonRequest,
        // Always use a managed python version - never the system python. This installs the required python if it is not
        // already installed.
        '--python-preference',
        'only-managed',
        venvPath,
      ];

      this.log.info(c.cyan('Creating virtual environment...\r\n'));
      this.log.info(`> ${uvPath} ${createVenvArgs.join(' ')}\r\n`);

      const createVenvResult = await withResultAsync(() => this.runCommand(uvPath, createVenvArgs, runProcessOptions));

      if (createVenvResult.isErr()) {
        this.log.error(c.red(`Failed to create virtual environment: ${createVenvResult.error.message}\r\n`));
        this.logRepairModeMessages();
        this.updateStatus({
          type: 'error',
          error: {
            message: 'Failed to create virtual environment',
            context: serializeError(createVenvResult.error),
          },
        });
        return;
      }

      if (createVenvResult.value === 'canceled') {
        this.log.warn(c.yellow('Installation canceled\r\n'));
        this.updateStatus({ type: 'canceled' });
        return;
      }
    } else {
      this.log.info(c.cyan('Using existing virtual environment...\r\n'));
    }

    // Check for cancellation before proceeding to package installation
    if (this.isCancellationRequested) {
      this.log.warn(c.yellow('Installation canceled\r\n'));
      this.updateStatus({ type: 'canceled' });
      return;
    }

    // Manually set the VIRTUAL_ENV environment variable to the venv path to ensure `uv` uses it correctly.
    runProcessOptions.env.VIRTUAL_ENV = venvPath;

    let installInvokeArgs: string[];
    // Extra environment for the invokeai install. Only the legacy path uses it, to keep custom-index credentials out
    // of argv; the bootstrap path installs invokeai without any index override at all.
    let installInvokeEnv: Record<string, string> = {};

    if (useBootstrapInstall) {
      assert(releaseFiles, 'Bootstrap install requires release files');

      const bootstrapProjectResult = await withResultAsync(() =>
        writeBootstrapProject({
          location,
          releaseFiles,
        })
      );

      if (bootstrapProjectResult.isErr()) {
        this.log.error(c.red(`Failed to create bootstrap project: ${bootstrapProjectResult.error.message}\r\n`));
        this.updateStatus({
          type: 'error',
          error: {
            message: 'Failed to create bootstrap project',
            context: serializeError(bootstrapProjectResult.error),
          },
        });
        return;
      }

      const bootstrapProjectPath = bootstrapProjectResult.value;

      // When a custom torch index is set, we install the torch-family packages from that index instead of the source
      // the lockfile records. To avoid downloading torch twice (once from the lock during `uv sync`, once from the
      // custom index afterwards), we skip those packages during the sync and install them once from the custom index
      // below. `uv sync --frozen` cannot pull them from a different index in-place, so a separate install is required.
      const torchPackages = torchIndexOverride
        ? getTorchPackagesFromLock(releaseFiles.uvLock, torchPlatform, { windowsArm64: isWindowsArm64() })
        : [];

      // Everything that can invalidate the override is checked here, before `uv sync` downloads several GB - not at
      // the install step further down, where the user would pay for the sync first only to be told it was pointless.
      if (torchIndexOverride) {
        if (torchPackages.length === 0) {
          // The torch packages are selected by matching each package's `source` in a lockfile we fetch at runtime from
          // the Invoke repo - so an upstream change (a host migration, a nightly/test channel) can make this empty
          // without anything in this repo changing. Silently continuing would install the default torch while the
          // Review step and the log both told the user it came from their index, and still report success. Fail loudly.
          const message = isWindowsArm64()
            ? `Custom torch index is set, but the Invoke release lockfile has no ${torchPlatform} torch for Windows on ARM64, so the override cannot be applied. Choose an Nvidia GPU type, or remove the custom PyTorch index.`
            : `Custom torch index is set, but no ${torchPlatform} torch packages were found in the Invoke release lockfile, so the override cannot be applied.`;
          this.log.error(c.red(`${message}\r\n`));
          this.log.error(
            c.red('Remove the custom PyTorch index to install with the versions Invoke ships, or report this.\r\n')
          );
          this.updateStatus({ type: 'error', error: { message } });
          return;
        }

        // Probe the exact pinned specifiers, so an index that carries torch but not the version the lock pins - an
        // older ROCm channel, say - fails here rather than after the sync.
        const indexIsUsable = await this.verifyCustomTorchIndex({
          uvPath,
          pythonTarget: venvPath,
          indexUrl: torchIndexOverride,
          requirements: torchPackages.map(({ name, version }) => `${name}==${version}`),
          runProcessOptions,
          cwd: location,
          redactForLog,
        });
        if (!indexIsUsable) {
          return;
        }
      }

      // The `rocm` extra lists the GPU kernels of every AMD target. Leave out those this machine has no use for.
      let unneededRocmPackages: string[] = [];
      if (torchPlatform === 'rocm' && gfxTargets.length > 0) {
        const neededGfxTargets = [...new Set([...gfxTargets, ...getOverriddenGfxTargets(runProcessOptions.env)])];
        unneededRocmPackages = getUnneededRocmPackages(releaseFiles.uvLock, neededGfxTargets);
        if (unneededRocmPackages.length > 0) {
          this.log.info(
            c.cyan(
              `Installing the ROCm kernels for ${neededGfxTargets.join(', ')} only. If you change your AMD GPU, install again.\r\n`
            )
          );
        }
      }

      const syncInvokeArgs = [
        // Use `uv sync` against the selected Invoke release's pyproject.toml and lockfile.
        'sync',
        '--project',
        bootstrapProjectPath,
        // The generated project is only a dependency resolver. Do not install it into the app venv.
        '--no-install-project',
        // Sync into the venv we created above, rather than creating a venv under the bootstrap project.
        '--active',
        // Do not remove user-installed packages from the app venv.
        '--inexact',
        // The selected Invoke release's uv.lock should be authoritative.
        '--frozen',
        // Ensure we sync against the correct python version.
        '--python',
        pythonRequest,
        // Always use a managed python version - never the system python.
        '--python-preference',
        'only-managed',
        '--compile-bytecode',
      ];

      for (const extra of invokeExtras) {
        syncInvokeArgs.push('--extra', extra);
      }

      // Skip the torch-family packages during sync - they are reinstalled from the custom index below.
      for (const pkg of torchPackages) {
        syncInvokeArgs.push('--no-install-package', pkg.name);
      }

      for (const name of unneededRocmPackages) {
        syncInvokeArgs.push('--no-install-package', name);
      }

      this.log.info(c.cyan('Syncing invokeai environment...\r\n'));
      this.log.info(`> VIRTUAL_ENV=${venvPath} ${uvPath} ${syncInvokeArgs.join(' ')}\r\n`);

      const syncEnvResult = await withResultAsync(() =>
        this.runCommand(uvPath, syncInvokeArgs, { ...runProcessOptions, cwd: bootstrapProjectPath })
      );

      if (syncEnvResult.isErr()) {
        this.log.error(c.red(`Failed to sync invokeai environment: ${syncEnvResult.error.message}\r\n`));
        this.logRepairModeMessages();
        this.updateStatus({
          type: 'error',
          error: {
            message: 'Failed to sync invokeai environment',
            context: serializeError(syncEnvResult.error),
          },
        });
        return;
      }

      if (syncEnvResult.value === 'canceled') {
        this.log.warn(c.yellow('Installation canceled\r\n'));
        this.updateStatus({ type: 'canceled' });
        return;
      }

      // Check for cancellation before proceeding to package installation
      if (this.isCancellationRequested) {
        this.log.warn(c.yellow('Installation canceled\r\n'));
        this.updateStatus({ type: 'canceled' });
        return;
      }

      // If a custom torch index is set, install the torch-family packages from it. These were skipped during `uv sync`
      // (see `--no-install-package` above), so this is a single download from the user's index rather than a second
      // one. This deliberately departs from the lock's recorded source - which is exactly what the user is asking for
      // when they set the field (e.g. a cu126 build of the same torch version on 20xx cards).
      if (torchIndexOverride) {
        const { args: reinstallTorchArgs, env: torchIndexEnv } = buildCustomTorchInstallCommand(
          venvPath,
          torchIndexOverride,
          torchPackages
        );

        this.log.info(c.cyan('Installing torch from custom index...\r\n'));
        this.log.info(redactForLog(`> VIRTUAL_ENV=${venvPath} ${uvPath} ${reinstallTorchArgs.join(' ')}\r\n`));

        const reinstallTorchResult = await withResultAsync(() =>
          this.runCommand(uvPath, reinstallTorchArgs, {
            ...runProcessOptions,
            env: { ...runProcessOptions.env, ...torchIndexEnv },
            cwd: location,
          })
        );

        if (reinstallTorchResult.isErr()) {
          this.log.error(
            c.red(`Failed to reinstall torch from custom index: ${reinstallTorchResult.error.message}\r\n`)
          );
          // torch was skipped during sync and this step may have uninstalled a previously-present build, so the venv
          // is now without torch. Say so - the launcher's installed-version check only looks at the invokeai package,
          // so the install would otherwise look normal and only fail at generation time.
          this.log.error(
            c.red(
              'This environment now has no torch installed. Re-run the install - either without the custom PyTorch ' +
                'index, or with one that carries the versions listed above.\r\n'
            )
          );
          this.logRepairModeMessages();
          this.updateStatus({
            type: 'error',
            error: {
              message: 'Failed to reinstall torch from custom index',
              context: serializeError(reinstallTorchResult.error),
            },
          });
          return;
        }

        if (reinstallTorchResult.value === 'canceled') {
          this.log.warn(c.yellow('Installation canceled\r\n'));
          this.updateStatus({ type: 'canceled' });
          return;
        }
      }

      installInvokeArgs = [
        // Install the published Invoke package after syncing its locked dependencies. Dependencies are installed by
        // `uv sync` above, so do not resolve them again from wheel metadata.
        'pip',
        'install',
        '--python',
        venvPath,
        '--python-preference',
        'only-managed',
        '--no-deps',
        '--force-reinstall',
        '--compile-bytecode',
        `${invokeaiPackageSpecifier}`,
      ];
    } else {
      installInvokeArgs = [
        // Use `uv`s pip interface to install the invokeai package
        'pip',
        'install',
        // Ensure we install against the correct python version
        '--python',
        pythonRequest,
        // Always use a managed python version - never the system python
        '--python-preference',
        'only-managed',
        `${invokeaiPackageSpecifier}`,
        // This may be unnecessary with `uv`, but we've had issues where `pip` screws up dependencies without
        // --force-reinstall
        '--force-reinstall',
        // TODO(psyche): Last time I checked, this didn't seem to work - the bytecode wasn't compiled
        '--compile-bytecode',
      ];

      const torchIndexUrl = pins.torchIndexUrl[systemPlatform][torchPlatform];

      // These releases predate the `xpu` extra and their pins.json has no xpu index, so an Intel install here would
      // resolve the plain PyPI torch and still report success. Same shape for any accelerator this release has no
      // index for on this OS.
      //
      // This only ever fires for a combination that *could* work on a newer release, so the advice is actionable:
      // AMD on Windows already resolved to `cpu` in `getTorchPlatform`, and installs the CPU build deliberately rather
      // than dying on a missing ROCm index none of these releases has ever shipped.
      //
      // Gated on the override: supplying the missing index by hand is exactly what the field is for, and on these
      // releases (an older CUDA or ROCm channel, or XPU, which no legacy pins.json has at all) it is the only way to
      // install for that GPU.
      if (torchPlatform !== 'cpu' && !torchIndexUrl && !torchIndexOverride) {
        const message = `Invoke ${version} has no ${torchPlatform.toUpperCase()} PyTorch index for ${systemPlatform}, so it cannot be installed for this GPU type.`;
        this.log.error(c.red(`${message}\r\n`));
        this.log.error(
          c.red('Choose a newer Invoke version, a different GPU type, or set a custom PyTorch index.\r\n')
        );
        this.updateStatus({ type: 'error', error: { message } });
        return;
      }

      // The override is *added in front of* the pinned index, not swapped for it, so an AMD user on Invoke 5.x who
      // sets a custom index does not lose the ROCm index for the rest of the dependency graph.
      //
      // Note the scope difference from the bootstrap path: this is a single `uv pip install` of the whole graph, and
      // `--index` flags are searched in the order given, so the override takes priority for *every* package it
      // happens to carry - not just torch. `whl/cu126`, for example, also serves numpy, pillow and sympy. There is no
      // way to scope a CLI index to one package, so the override is genuinely index-wide on this path; the tooltip
      // says so.
      if (torchIndexOverride) {
        // No lockfile on this path, so there are no versions to check - just that the index carries torch at all.
        // Deliberately only `torch`: the override exists to redirect torch, and uv resolves anything the override
        // does not carry from the pinned index that sits next in line, so demanding torchvision here would reject a
        // torch-only mirror that would have installed correctly.
        const indexIsUsable = await this.verifyCustomTorchIndex({
          uvPath,
          pythonTarget: pythonRequest,
          indexUrl: torchIndexOverride,
          requirements: LEGACY_TORCH_PROBE_REQUIREMENTS,
          runProcessOptions,
          cwd: location,
          redactForLog,
        });
        if (!indexIsUsable) {
          return;
        }

        const { arg, env } = buildCustomIndexArg(torchIndexOverride);
        // Credentials go in the environment, not argv - the bootstrap path has always done this, and a token is just
        // as readable from `ps auxww` during a legacy install.
        installInvokeArgs.push(arg);
        // Same reason as the bootstrap path: an ambient `unsafe-best-match` would let uv mix indexes per version and
        // quietly serve torch from the pinned index when the override does not have the requested one.
        installInvokeArgs.push('--index-strategy', 'first-index');
        installInvokeEnv = env;
        this.log.warn(
          c.yellow(
            `- Note: on Invoke ${version} the custom index takes priority for every package it carries, not just ` +
              'torch, because the whole dependency graph is resolved in one step.\r\n'
          )
        );
      }
      if (torchIndexUrl) {
        installInvokeArgs.push(`--index=${torchIndexUrl}`);
      }
    }

    this.log.info(c.cyan('Installing invokeai package...\r\n'));
    this.log.info(redactForLog(`> VIRTUAL_ENV=${venvPath} ${uvPath} ${installInvokeArgs.join(' ')}\r\n`));

    const installAppResult = await withResultAsync(() =>
      this.runCommand(uvPath, installInvokeArgs, {
        ...runProcessOptions,
        env: { ...runProcessOptions.env, ...installInvokeEnv },
        cwd: location,
      })
    );

    if (installAppResult.isErr()) {
      this.log.error(c.red(`Failed to install invokeai python package: ${installAppResult.error.message}\r\n`));
      this.logRepairModeMessages();
      this.updateStatus({
        type: 'error',
        error: {
          message: 'Failed to install invokeai python package',
          context: serializeError(installAppResult.error),
        },
      });
      return;
    }

    if (installAppResult.value === 'canceled') {
      this.log.warn(c.yellow('Installation canceled\r\n'));
      this.updateStatus({ type: 'canceled' });
      return;
    }

    // Create a marker file to indicate that the next run is the first run since installation.
    // The first run takes a while, presumably due to python bytecode compilation. When we run the app, we check
    // for this marker file and log a message if it exists. Once started up, we delete the marker file.
    const firstRunMarkerPath = join(location, FIRST_RUN_MARKER_FILENAME);
    fs.writeFile(firstRunMarkerPath, '').catch(() => {
      this.log.warn(c.yellow('Failed to create first run marker file\r\n'));
    });

    // Hey it worked!
    this.updateStatus({ type: 'completed' });
    this.log.info(c.green.bold('Installation completed successfully\r\n'));
  };

  /**
   * Cancel any running installation and wait for process to exit
   */
  cancelInstall = async (): Promise<void> => {
    // Check if an installation is actually in progress
    const installInProgress = this.status.type === 'installing' || this.status.type === 'starting';

    if (!installInProgress) {
      this.log.debug('No installation to cancel\r\n');
      return;
    }

    // Set the cancellation flag
    this.isCancellationRequested = true;

    this.log.warn(c.yellow('Canceling installation...\r\n'));
    this.updateStatus({ type: 'canceling' });

    // If there's a current command running, kill it and wait
    if (this.commandRunner.isRunning()) {
      await this.commandRunner.kill();
    }
  };
}

/**
 * Helper function to create an `InstallManager` instance and set up IPC handlers for it. Returns the instance
 * and a cleanup function that should be called when the application is shutting down.
 */
export const createInstallManager = (arg: {
  ipc: IpcListener<IpcEvents>;
  sendToWindow: <T extends keyof IpcRendererEvents>(channel: T, ...args: IpcRendererEvents[T]) => void;
  onStatusChange?: (status: WithTimestamp<InstallProcessStatus>) => void;
}) => {
  const { ipc, sendToWindow } = arg;

  const installManager = new InstallManager({
    ipcLogger: (entry) => {
      sendToWindow('install-process:log', entry);
    },
    ipcRawOutput: (data) => {
      sendToWindow('install-process:raw-output', data);
    },
    onStatusChange: (status) => {
      sendToWindow('install-process:status', status);
      arg.onStatusChange?.(status);
    },
  });

  ipc.handle('install-process:start-install', (_, ...args) => {
    // startInstall has unguarded throws after it sets `starting`/`installing` (platform assert, env resolution). If one
    // escapes, the status would pin at an active value forever, wrongly reporting "install in progress". Catch here and
    // surface it as an error so the status is accurate.
    installManager.startInstall(...args).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      installManager.updateStatus({ type: 'error', error: { message } });
    });
  });
  ipc.handle('install-process:cancel-install', async () => {
    await installManager.cancelInstall();
  });
  ipc.handle('install-process:resize', (_, cols, rows) => {
    installManager.resizePty(cols, rows);
  });

  const cleanupInstallManager = async () => {
    await installManager.cancelInstall();
    ipcMain.removeHandler('install-process:start-install');
    ipcMain.removeHandler('install-process:cancel-install');
    ipcMain.removeHandler('install-process:resize');
  };

  return [installManager, cleanupInstallManager] as const;
};

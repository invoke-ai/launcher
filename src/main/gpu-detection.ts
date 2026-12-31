import type { ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { getGfxTargetForPciDevice } from '@/main/amd-pci-ids';
import { getRocmGfxTargets, normalizeGfxTarget, parseKfdGfxTargetVersion } from '@/shared/rocm';
import type { GpuBackend, GpuConfidence, GpuDetectionResult, GpuVendor } from '@/shared/types';

/**
 * Best-effort hardware probe for the compute backend (CUDA / ROCm / Metal / CPU). This is advisory only: the install
 * flow presents the result to the user for confirmation and always allows a manual override, so a wrong guess is never
 * fatal. Ported from a standalone prototype; every probe is async and deadline-bounded so we neither block the main
 * process event loop nor leave the caller waiting on a wedged driver.
 */

/** Per-probe budget. Each probe is independent and they all run concurrently, so this is not additive. */
const PROBE_TIMEOUT_MS = 3000;
/** Budget for `clinfo`, which initializes the OpenCL driver of every GPU in the machine: 3s on a cold start with three. */
const CLINFO_TIMEOUT_MS = 5000;
/**
 * Overall budget for the whole detection. `execFile`'s own timeout only *signals* the child - the callback still waits
 * for it to exit, and a process stuck in an uninterruptible driver ioctl (a wedged `nvidia-smi` under Xid 79, or
 * `powershell` against a corrupt WMI repository) never does. Without a hard deadline the IPC reply never arrives, the
 * Configure step spins forever and its Next button can never enable.
 */
const DETECTION_TIMEOUT_MS = 10000;

type ProbeResult = {
  ok: boolean;
  command: string;
  stdout: string;
  stderr: string;
  reason: string;
};

type BackendProbe = {
  detected: boolean;
  confidence: GpuConfidence;
  reason: string;
  /**
   * Whether the detected GPU is integrated rather than an add-in card. Only meaningful when `detected`; defaults to
   * discrete, which is what NVIDIA and AMD hardware reaching this point overwhelmingly is.
   *
   * Used only to rank competing detections - see `detect()`.
   */
  integrated?: boolean;
};

type RocmProbe = BackendProbe & {
  /** The gfx targets of every AMD GPU found, whether ROCm supports them or not. */
  gfxTargets: string[];
};

/** For picking between probes that all detected something. Higher wins. */
const CONFIDENCE_RANK: Record<GpuConfidence, number> = {
  high: 3,
  medium: 2,
  'weak-signal': 1,
  none: 0,
};

const CPU_FALLBACK: GpuDetectionResult = {
  backend: 'cpu',
  vendor: 'cpu',
  // "No evidence found" is the opposite of high confidence - nothing was detected.
  confidence: 'none',
  decision: 'No supported GPU backend detected',
  gfxTargets: [],
};

function runProbe(command: string, args: string[] = [], timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  const commandLine = [command, ...args].join(' ');

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    let child: ChildProcess | undefined;

    const finish = (result: ProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };

    child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        // A packaged Electron app is a GUI-subsystem process with no console of its own, so without this every probe
        // that shells out (`powershell` on every Windows machine, `nvidia-smi` on every NVIDIA one) flashes a console
        // window in the user's face.
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as { message?: string };
          finish({
            ok: false,
            command: commandLine,
            stdout: stdout.trim(),
            stderr: stderr.trim(),
            reason: err.message ?? 'command failed',
          });
          return;
        }
        finish({ ok: true, command: commandLine, stdout: stdout.trim(), stderr: '', reason: 'command succeeded' });
      }
    );

    // Belt and braces against a child that will not die: settle regardless of whether the callback ever fires.
    deadline = setTimeout(() => {
      child?.kill('SIGKILL');
      finish({ ok: false, command: commandLine, stdout: '', stderr: '', reason: 'command timed out' });
    }, timeoutMs + 500);
  });
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readFile(filePath: string): Promise<string> {
  try {
    return (await fs.readFile(filePath, 'utf8')).trim();
  } catch {
    return '';
  }
}

async function listDir(dirPath: string): Promise<string[]> {
  try {
    return await fs.readdir(dirPath);
  } catch {
    return [];
  }
}

async function readLink(linkPath: string): Promise<string> {
  try {
    return await fs.readlink(linkPath);
  } catch {
    return '';
  }
}

function parseKfdProperties(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-zA-Z0-9_]+)\s+(.+)$/);
    if (match && match[1]) {
      result[match[1]] = match[2] ?? '';
    }
  }
  return result;
}

function numberValue(value: string | undefined): number {
  if (value === undefined || value === '') {
    return 0;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The gfx targets of integrated GPUs, which have no memory of their own. Used to rank a detection against a competing
 * one; see `integrated` on BackendProbe.
 */
const INTEGRATED_GFX_TARGETS = new Set([
  'gfx1033',
  'gfx1035',
  'gfx1036',
  'gfx1103',
  'gfx1150',
  'gfx1151',
  'gfx1152',
  'gfx1153',
]);

/**
 * Targets ROCm has kernels for that we still do not recommend: the two compute units in every desktop Ryzen since the
 * 7000 series, which exist to drive a display. The CPU next to them is faster. The user can still pick AMD by hand.
 */
const DISPLAY_ONLY_GFX_TARGETS = new Set(['gfx1036']);

type KfdNode = { node: string; name: string; gpu_id: string; properties: string };

/** Whether a KFD topology node describes a GPU at all (as opposed to the CPU node every machine has). */
function isKfdGpuNode(node: KfdNode): boolean {
  const props = parseKfdProperties(node.properties);
  const name = node.name.trim();

  const nameLooksLikeGpu = /^gfx[0-9a-f]+$/i.test(name);

  const hasNonzeroGpuIdentity =
    numberValue(props.gpu_id ?? node.gpu_id) > 0 ||
    numberValue(props.vendor_id) > 0 ||
    numberValue(props.device_id) > 0 ||
    numberValue(props.location_id) > 0 ||
    numberValue(props.drm_render_minor) > 0;

  const hasComputeUnits =
    numberValue(props.simd_count) > 0 && numberValue(props.array_count) > 0 && numberValue(props.cu_per_simd_array) > 0;

  const hasGfxTarget = numberValue(props.gfx_target_version) > 0 || nameLooksLikeGpu;

  return hasNonzeroGpuIdentity && hasComputeUnits && hasGfxTarget;
}

/**
 * The gfx target of a KFD GPU node. It comes from `gfx_target_version`: the node's `name` is the kernel's name for the
 * chip, `ip discovery` for everything since RDNA 3 and e.g. `sienna_cichlid` before.
 */
function getKfdNodeGfxTarget(node: KfdNode): string {
  const version = numberValue(parseKfdProperties(node.properties).gfx_target_version);
  return parseKfdGfxTargetVersion(version) ?? node.name.trim();
}

async function probeKfdTopology(): Promise<{ exists: boolean; gfxTargets: string[] }> {
  const base = '/sys/class/kfd/kfd/topology/nodes';
  const nodeNames = await listDir(base);
  const nodes: KfdNode[] = await Promise.all(
    nodeNames.map(async (nodeName) => {
      const nodePath = path.join(base, nodeName);
      const [name, gpu_id, properties] = await Promise.all([
        readFile(path.join(nodePath, 'name')),
        readFile(path.join(nodePath, 'gpu_id')),
        readFile(path.join(nodePath, 'properties')),
      ]);
      return { node: nodeName, name, gpu_id, properties };
    })
  );

  return {
    exists: await fileExists(base),
    gfxTargets: nodes.filter(isKfdGpuNode).map(getKfdNodeGfxTarget),
  };
}

/** PCI vendor ids as sysfs reports them. */
const PCI_VENDOR_AMD = '0x1002';
const PCI_VENDOR_INTEL = '0x8086';
const PCI_VENDOR_NVIDIA = '0x10de';

type PciDisplayDevice = {
  /** PCI vendor id, e.g. `0x8086`. */
  vendor: string;
  /** PCI device id, e.g. `0x56a0`. */
  device: string;
  /** Kernel driver bound to the device, e.g. `i915`, `xe`, `amdgpu`. Empty when nothing is bound, or on failure. */
  driver: string;
};

/** PCI base class 0x03 - display controllers. The full class reads like `0x030000` (VGA) or `0x030200` (3D). */
const PCI_CLASS_DISPLAY_PREFIX = '0x03';

/**
 * Enumerate the display controllers on the PCI bus, with the ids and bound kernel driver of each. One pass serves the
 * NVIDIA, AMD and Intel probes.
 *
 * Deliberately walks `/sys/bus/pci/devices` rather than `/sys/class/drm`: a DRM render node only exists once a driver
 * has bound to the card, so a machine that has not installed a GPU driver yet - the case where `nvidia-smi` is missing
 * and this fallback matters most - has no render node at all. The PCI bus lists the hardware either way.
 */
async function probePciDisplayDevices(): Promise<PciDisplayDevice[]> {
  const pciPath = '/sys/bus/pci/devices';
  const entries = await listDir(pciPath);

  const devices = await Promise.all(
    entries.map(async (entry) => {
      const devicePath = path.join(pciPath, entry);
      const [vendor, device, deviceClass, driver] = await Promise.all([
        readFile(path.join(devicePath, 'vendor')),
        readFile(path.join(devicePath, 'device')),
        readFile(path.join(devicePath, 'class')),
        // `driver` is a symlink into /sys/bus/pci/drivers/<name>, and is absent when no driver is bound.
        readLink(path.join(devicePath, 'driver')),
      ]);
      return {
        vendor: vendor.toLowerCase(),
        device: device.toLowerCase(),
        deviceClass: deviceClass.toLowerCase(),
        driver: path.basename(driver),
      };
    })
  );

  return devices
    .filter(({ deviceClass }) => deviceClass.startsWith(PCI_CLASS_DISPLAY_PREFIX))
    .map(({ vendor, device, driver }) => ({ vendor, device, driver }));
}

async function hasNvidiaGpu(
  pciDisplayDevices: Promise<PciDisplayDevice[]>,
  windowsAdapters: Promise<WindowsDisplayAdapter[]>
): Promise<BackendProbe> {
  const nvidiaSmi = await runProbe('nvidia-smi', ['-L']);

  if (nvidiaSmi.ok && nvidiaSmi.stdout.includes('GPU')) {
    return { detected: true, confidence: 'high', reason: '`nvidia-smi -L` reported at least one GPU' };
  }

  // `/proc/driver/nvidia` exists whenever `nvidia.ko` is loaded, even with zero usable devices (all of them bound to
  // `vfio-pci` for passthrough, for instance), so require an actual GPU entry underneath it.
  const nvidiaProcGpus = await listDir('/proc/driver/nvidia/gpus');
  if (nvidiaProcGpus.length > 0 || (await fileExists('/dev/nvidia0'))) {
    return { detected: true, confidence: 'medium', reason: 'NVIDIA Linux device files exist' };
  }

  // The bus knows about the card even when `nvidia-smi` is missing or wedged - which is the normal state on a machine
  // that has not installed the driver yet. Without this, a Core Ultra laptop with a discrete NVIDIA card falls through
  // to the Intel probe and the user is asked to confirm an Arc GPU. These signals are already collected for the AMD
  // and Intel probes, so consulting them here costs nothing.
  //
  // Only a `medium`: the card being present says nothing about whether it is usable. `detect()` ranks discrete over
  // integrated first and confidence second, so this still wins over an Arc iGPU in the same laptop - the case above -
  // but loses to a discrete Radeon that `rocminfo` positively confirmed.
  const nvidiaAdapter = (await windowsAdapters).find(({ name }) => /\b(nvidia|geforce|quadro|tesla|rtx)\b/i.test(name));
  if (nvidiaAdapter) {
    return {
      detected: true,
      confidence: 'medium',
      reason: `Windows reported an NVIDIA display adapter (${nvidiaAdapter.name})`,
    };
  }

  if ((await pciDisplayDevices).some((device) => device.vendor === PCI_VENDOR_NVIDIA)) {
    return { detected: true, confidence: 'medium', reason: 'An NVIDIA GPU is present on the PCI bus' };
  }

  return { detected: false, confidence: 'none', reason: 'No NVIDIA evidence found' };
}

/** The gfx targets named in `rocminfo` or `clinfo` output, on lines like `  Name:    gfx1151`. */
function parseGfxTargetNames(stdout: string): string[] {
  return [...stdout.matchAll(/\bName:?\s+(gfx[0-9a-f]+)/gi)].map((match) => match[1] ?? '');
}

/** Several probes report the same card, so normalize and dedupe - a single gfx1100 must not read "gfx1100, gfx1100". */
function uniqueGfxTargets(gfxTargets: string[]): string[] {
  return [...new Set(gfxTargets.map(normalizeGfxTarget).filter(Boolean))];
}

/**
 * Turn the gfx targets of this machine's AMD GPUs into a ROCm verdict for the given Invoke release, or null when there
 * are none to judge.
 *
 * The targets are the only signal that says whether ROCm can run here. Without this check, any AMD GPU would be a
 * positive detection - which is *true*, so the confirmation prompt cannot catch it - and the user would end up with a
 * multi-GB torch that dies with `hipErrorNoBinaryForGpu` at the first generation.
 */
function judgeGfxTargets(gfxTargets: string[], invokeVersion: string): RocmProbe | null {
  if (gfxTargets.length === 0) {
    return null;
  }

  const rocmGfxTargets = getRocmGfxTargets(invokeVersion, process.platform);
  const supported = gfxTargets.filter((target) => rocmGfxTargets.has(target));
  const recommended = supported.filter((target) => !DISPLAY_ONLY_GFX_TARGETS.has(target));

  if (recommended.length > 0) {
    return {
      detected: true,
      confidence: 'high',
      integrated: recommended.every((target) => INTEGRATED_GFX_TARGETS.has(target)),
      reason: `Found an AMD GPU with a ROCm-supported target (${recommended.join(', ')})`,
      gfxTargets,
    };
  }

  return {
    detected: false,
    confidence: 'weak-signal',
    reason:
      supported.length > 0
        ? `We detected AMD graphics (${supported.join(', ')}) that are made for driving a display and slower than your CPU, so Invoke will use your CPU`
        : `We detected AMD graphics (${gfxTargets.join(', ')}), but PyTorch has no ROCm build for it, so Invoke will use your CPU`,
    gfxTargets,
  };
}

async function hasRocmGpu(
  invokeVersion: string,
  pciDisplayDevices: Promise<PciDisplayDevice[]>,
  windowsAdapters: Promise<WindowsDisplayAdapter[]>
): Promise<RocmProbe> {
  switch (process.platform) {
    case 'linux':
      return await hasLinuxRocmGpu(invokeVersion, pciDisplayDevices);
    case 'win32':
      return await hasWindowsRocmGpu(invokeVersion, windowsAdapters);
    default:
      return { detected: false, confidence: 'none', reason: 'ROCm supports Linux and Windows only', gfxTargets: [] };
  }
}

async function hasLinuxRocmGpu(
  invokeVersion: string,
  pciDisplayDevices: Promise<PciDisplayDevice[]>
): Promise<RocmProbe> {
  // Each external probe has a 3s timeout; running them sequentially would cost up to ~9s of spinner time on a machine
  // without ROCm tools installed. They're independent, so run them concurrently and then evaluate in priority order.
  const [amdSmi, rocmSmi, rocminfo, kfdTopology] = await Promise.all([
    runProbe('amd-smi', ['list']),
    runProbe('rocm-smi', ['--showproductname']),
    runProbe('rocminfo', []),
    probeKfdTopology(),
  ]);

  // Prefer the probes that name a gfx target. `amd-smi`/`rocm-smi` only tell us that ROCm tooling is installed.
  const verdict = judgeGfxTargets(
    uniqueGfxTargets([...(rocminfo.ok ? parseGfxTargetNames(rocminfo.stdout) : []), ...kfdTopology.gfxTargets]),
    invokeVersion
  );
  if (verdict) {
    return verdict;
  }

  // No gfx target anywhere (e.g. a container where the KFD nodes are listable but their `properties` are not) - fall
  // back to "ROCm tooling reports a device".
  if (
    amdSmi.ok &&
    /GPU:\s*\d+|ASIC|DEVICE/i.test(amdSmi.stdout) &&
    !/no devices|not found|failed/i.test(amdSmi.stdout)
  ) {
    return {
      detected: true,
      confidence: 'medium',
      reason: '`amd-smi list` reported at least one AMD GPU',
      gfxTargets: [],
    };
  }

  // `rocm-smi` prints its banner and footer even with no supported device attached, so require an actual device row
  // rather than just non-empty output.
  if (rocmSmi.ok && /^GPU\[\d+\]/m.test(rocmSmi.stdout) && !/no devices|not found|failed/i.test(rocmSmi.stdout)) {
    return {
      detected: true,
      confidence: 'medium',
      reason: '`rocm-smi --showproductname` reported a GPU',
      gfxTargets: [],
    };
  }

  const hasAmdRenderDevice = (await pciDisplayDevices).some((device) => device.vendor === PCI_VENDOR_AMD);
  if ((await fileExists('/dev/kfd')) || hasAmdRenderDevice || kfdTopology.exists) {
    return {
      detected: false,
      confidence: 'weak-signal',
      reason:
        'We detected AMD graphics hardware, but could not confirm a ROCm-capable GPU, so Invoke will use your CPU',
      gfxTargets: [],
    };
  }

  return { detected: false, confidence: 'none', reason: 'No ROCm evidence found', gfxTargets: [] };
}

async function hasWindowsRocmGpu(
  invokeVersion: string,
  windowsAdapters: Promise<WindowsDisplayAdapter[]>
): Promise<RocmProbe> {
  // AMD's driver installs `clinfo`, which names the target of each GPU; AMD's own `rocm-bootstrap` asks it as well.
  const [adapters, clinfo] = await Promise.all([windowsAdapters, runProbe('clinfo', [], CLINFO_TIMEOUT_MS)]);
  const amdAdapters = adapters.filter(
    ({ name, vendor }) => vendor === PCI_VENDOR_AMD || /\b(AMD|Radeon|ATI)\b/i.test(name)
  );

  if (amdAdapters.length === 0) {
    return {
      detected: false,
      confidence: 'none',
      reason: 'No AMD display adapter reported by Windows',
      gfxTargets: [],
    };
  }

  // The device ids cover a machine whose AMD driver is not installed yet. Take what both say: a target too many costs a
  // small download, a missing one the whole install. What `clinfo` printed counts even if it failed later on, over
  // another vendor's driver.
  const gfxTargets = uniqueGfxTargets([
    ...parseGfxTargetNames(clinfo.stdout),
    ...amdAdapters.map(({ device }) => getGfxTargetForPciDevice(device) ?? ''),
  ]);

  if (getRocmGfxTargets(invokeVersion, process.platform).size === 0) {
    return {
      detected: false,
      confidence: 'weak-signal',
      reason: `We detected an AMD GPU, but Invoke supports AMD GPUs on Windows only from version 7.0 on, so Invoke ${invokeVersion} will use your CPU`,
      gfxTargets,
    };
  }

  return (
    judgeGfxTargets(gfxTargets, invokeVersion) ?? {
      detected: false,
      confidence: 'weak-signal',
      reason: `We detected an AMD GPU (${amdAdapters[0]?.name}), but could not tell whether ROCm supports it, so Invoke will use your CPU`,
      gfxTargets: [],
    }
  );
}

async function hasMacGpuCapabilities(): Promise<BackendProbe> {
  if (process.platform !== 'darwin') {
    return { detected: false, confidence: 'none', reason: 'Not macOS' };
  }

  if (os.arch() === 'arm64') {
    return { detected: true, confidence: 'high', reason: 'Apple Silicon Mac detected' };
  }

  const systemProfiler = await runProbe('system_profiler', ['SPDisplaysDataType']);
  const markers = ['Metal', 'AMD', 'Apple'];
  if (systemProfiler.ok && markers.some((marker) => systemProfiler.stdout.includes(marker))) {
    return {
      detected: true,
      confidence: 'medium',
      reason: '`system_profiler SPDisplaysDataType` showed Mac GPU capability markers',
    };
  }

  return { detected: false, confidence: 'none', reason: 'No macOS GPU capability evidence found' };
}

type WindowsDisplayAdapter = {
  /** The adapter's name, e.g. `AMD Radeon(TM) 8060S Graphics`. */
  name: string;
  /** PCI vendor id as sysfs spells it, e.g. `0x1002`. Empty for an adapter that is not on the PCI bus. */
  vendor: string;
  /** PCI device id without a prefix, e.g. `1586`. Empty for an adapter that is not on the PCI bus. */
  device: string;
};

/**
 * The display adapters Windows reports. Empty on other platforms or if the query fails.
 *
 * Shared by the NVIDIA, AMD and Intel probes so a packaged app spawns `powershell` once, not once per vendor.
 */
async function probeWindowsDisplayAdapters(): Promise<WindowsDisplayAdapter[]> {
  if (process.platform !== 'win32') {
    return [];
  }

  // One adapter per line: name and PNP device id (`PCI\VEN_1002&DEV_1586&SUBSYS_...`), separated by a tab.
  const videoControllers = await runProbe('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + [char]9 + $_.PNPDeviceID }',
  ]);

  if (!videoControllers.ok) {
    return [];
  }

  return videoControllers.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const [name = '', pnpDeviceId = ''] = line.split('\t');
      const pciIds = pnpDeviceId.match(/\bVEN_([0-9A-F]{4})&DEV_([0-9A-F]{4})\b/i);
      return {
        name: name.trim(),
        vendor: pciIds?.[1] ? `0x${pciIds[1].toLowerCase()}` : '',
        device: pciIds?.[2]?.toLowerCase() ?? '',
      };
    });
}

/**
 * PCI device id prefixes of the Intel GPUs PyTorch's XPU build supports.
 *
 * Intel's supported list is the Arc graphics family (A-series and B-series), Core Ultra processors with built-in Arc
 * graphics, and Data Center GPU Max. Everything older - UHD Graphics, pre-Arc Iris Xe - has no XPU support, and
 * installing the +xpu wheels there produces a multi-GB install that cannot run. As with the ROCm gfx allowlist, an
 * unrecognised device falls through to the CPU backend and the user can still pick Intel by hand.
 *
 * - `0x56xx` covers DG2 / Arc A-series, desktop (`56a0` A770, `56a1` A750, ...) and mobile (`5690` A770M, ...).
 * - `0xe2xx` covers BMG / Arc B-series.
 * - `0x0bdx` covers Data Center GPU Max (Ponte Vecchio).
 */
const XPU_SUPPORTED_PCI_DEVICE_PREFIXES = ['0x56', '0xe2', '0x0bd'];

/**
 * Kernel drivers that only ever bind Xe-architecture hardware. Anything on the `xe` driver (Lunar Lake and newer
 * integrated Arc graphics, Battlemage) is XPU-capable, which saves maintaining device ids for the Core Ultra iGPUs.
 * `i915` is not usable as a signal - it covers everything back to Sandy Bridge - hence the device id list above.
 */
const XPU_CAPABLE_DRIVERS = ['xe'];

/**
 * Detect an Intel GPU that PyTorch's XPU backend can actually use.
 *
 * PyTorch publishes `+xpu` wheels for linux-x86_64 and windows-amd64 only, so this is guarded to those platforms - on
 * macOS an Intel iGPU means Metal or CPU, never XPU.
 */
async function hasIntelXpuGpu(
  pciDisplayDevices: Promise<PciDisplayDevice[]>,
  windowsAdapters: Promise<WindowsDisplayAdapter[]>
): Promise<BackendProbe> {
  if (process.platform === 'win32') {
    // Intel brands exactly the XPU-capable GPUs as "Arc" - the A/B-series cards and the Core Ultra integrated GPU all
    // report as "Intel(R) Arc(TM) ...". An "Intel(R) UHD Graphics 620" is a real Intel GPU with no XPU support.
    const adapters = (await windowsAdapters).map(({ name }) => name);
    const intelAdapters = adapters.filter((adapter) => /\bintel\b/i.test(adapter));
    const arcAdapters = intelAdapters.filter((adapter) => /\barc\b/i.test(adapter));

    if (arcAdapters.length > 0) {
      // The discrete cards carry an A/B model number - "A770", "B580", the mobile "A370M", the workstation "Pro A60".
      // The integrated ones do not: Core Ultra reports "Intel(R) Arc(TM) Graphics" or "Intel(R) Arc(TM) 140V GPU",
      // whose digits are not preceded by an A or a B. See `integrated` on BackendProbe for why this matters.
      const discreteArc = arcAdapters.find((adapter) => /\b[AB]\d{2,3}[A-Z]?\b/i.test(adapter));
      return {
        detected: true,
        confidence: 'high',
        integrated: discreteArc === undefined,
        reason: `Windows reported an Intel Arc GPU (${discreteArc ?? arcAdapters[0]})`,
      };
    }

    if (intelAdapters.length > 0) {
      return {
        detected: false,
        confidence: 'weak-signal',
        reason: `We detected Intel graphics (${intelAdapters[0]}), but PyTorch's XPU build supports Arc graphics only, so Invoke will use your CPU`,
      };
    }

    return { detected: false, confidence: 'none', reason: 'No Intel display adapter reported by Windows' };
  }

  if (process.platform !== 'linux') {
    return { detected: false, confidence: 'none', reason: 'PyTorch publishes no XPU wheels for this platform' };
  }

  const intelDevices = (await pciDisplayDevices).filter((device) => device.vendor === PCI_VENDOR_INTEL);

  if (intelDevices.length === 0) {
    return { detected: false, confidence: 'none', reason: 'No Intel evidence found' };
  }

  // A device id in the discrete list is an add-in card; one that qualifies only through its Xe-architecture driver is
  // an integrated GPU (Lunar Lake and friends). See `integrated` on BackendProbe for why the distinction matters.
  const discrete = intelDevices.filter((device) =>
    XPU_SUPPORTED_PCI_DEVICE_PREFIXES.some((prefix) => device.device.startsWith(prefix))
  );
  const supported =
    discrete.length > 0 ? discrete : intelDevices.filter((device) => XPU_CAPABLE_DRIVERS.includes(device.driver));

  if (supported.length > 0) {
    return {
      detected: true,
      confidence: 'high',
      integrated: discrete.length === 0,
      reason: `Found an Intel GPU with XPU support (PCI ${supported[0]?.device}, ${supported[0]?.driver} driver)`,
    };
  }

  return {
    detected: false,
    confidence: 'weak-signal',
    reason: `We detected Intel graphics (PCI ${intelDevices[0]?.device}), but PyTorch's XPU build supports Arc graphics only, so Invoke will use your CPU`,
  };
}

async function detect(invokeVersion: string): Promise<GpuDetectionResult> {
  // Started, not awaited: several probes consume these and would otherwise either run the query twice or serialise
  // behind each other. Every probe still runs concurrently below.
  const pciDisplayDevices = probePciDisplayDevices();
  const windowsAdapters = probeWindowsDisplayAdapters();

  const [nvidia, rocm, intel, mac] = await Promise.all([
    hasNvidiaGpu(pciDisplayDevices, windowsAdapters),
    hasRocmGpu(invokeVersion, pciDisplayDevices, windowsAdapters),
    hasIntelXpuGpu(pciDisplayDevices, windowsAdapters),
    hasMacGpuCapabilities(),
  ]);
  // Part of every result, not only of a ROCm one: the user can still pick AMD by hand, and the install needs them then.
  const { gfxTargets } = rocm;

  // Rank a discrete GPU above an integrated one first, then by how sure the probe is, and only then by this order.
  //
  // Confidence alone is the wrong key, because it answers "is this hardware really there", not "which backend should
  // this machine use". On a Core Ultra laptop with a discrete NVIDIA card we are *more* sure about the Arc iGPU (a
  // named adapter) than about the RTX whose driver is not installed yet (only seen on the PCI bus) - and CUDA is still
  // the right default. Within one class the question genuinely is which detection to trust, which is what confidence
  // measures: a Radeon `rocminfo` positively confirmed beats an NVIDIA card we only saw on the bus.
  //
  // The declaration order is the final tie-break.
  const candidates = [
    { probe: nvidia, backend: 'cuda', vendor: 'nvidia' },
    { probe: rocm, backend: 'rocm', vendor: 'amd' },
    { probe: intel, backend: 'xpu', vendor: 'intel' },
    { probe: mac, backend: 'metal', vendor: 'apple' },
  ] as const satisfies readonly { probe: BackendProbe; backend: GpuBackend; vendor: GpuVendor }[];

  const rank = ({ probe }: (typeof candidates)[number]): number =>
    (probe.integrated ? 0 : 1) * 10 + CONFIDENCE_RANK[probe.confidence];

  let best: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    if (!candidate.probe.detected) {
      continue;
    }
    // Strictly greater, so an equal rank keeps the earlier candidate.
    if (!best || rank(candidate) > rank(best)) {
      best = candidate;
    }
  }

  if (best) {
    return {
      backend: best.backend,
      vendor: best.vendor,
      confidence: best.probe.confidence,
      decision: best.probe.reason,
      gfxTargets,
    };
  }

  // We saw hardware from a vendor but could not confirm a usable backend for it. The backend is still CPU, but "no
  // dedicated GPU" would be a lie to someone staring at a Radeon or an Arc - carry the reason through so the UI can
  // explain itself. AMD first: a discrete Radeon is more likely to be the card the user cares about than the Intel
  // iGPU that also sits in the same machine.
  if (rocm.confidence === 'weak-signal') {
    return { backend: 'cpu', vendor: 'amd', confidence: 'weak-signal', decision: rocm.reason, gfxTargets };
  }

  if (intel.confidence === 'weak-signal') {
    return { backend: 'cpu', vendor: 'intel', confidence: 'weak-signal', decision: intel.reason, gfxTargets };
  }

  return CPU_FALLBACK;
}

/**
 * Detect the most likely compute backend for this machine. The result is advisory and always user-overridable.
 *
 * It depends on the Invoke version to install, because the AMD GPUs a release can use do.
 *
 * An individual probe failing degrades to "no evidence for that backend". Blowing the overall deadline instead
 * *rejects*: we genuinely don't know what this machine has, and reporting "no dedicated GPU" would be indistinguishable
 * from a confident answer. The caller falls back to the manual picker, which is the honest outcome.
 */
export const detectGpu = async (invokeVersion: string): Promise<GpuDetectionResult> => {
  let deadline: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(
      () => reject(new Error(`GPU detection timed out after ${DETECTION_TIMEOUT_MS}ms`)),
      DETECTION_TIMEOUT_MS
    );
  });

  try {
    return await Promise.race([detect(invokeVersion), timeout]);
  } finally {
    clearTimeout(deadline);
  }
};

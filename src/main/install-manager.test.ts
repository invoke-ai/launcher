import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { commands } = vi.hoisted(() => ({ commands: [] as string[][] }));

vi.mock('electron', () => ({ app: {}, ipcMain: {}, screen: {} }));
vi.mock('shell-env', () => ({ shellEnvSync: () => ({}) }));
vi.mock('@/lib/command-runner', () => ({
  CommandRunner: class {
    runCommand = (_command: string, args: string[]) => {
      commands.push(args);
      return Promise.resolve({ exitCode: 0 });
    };
    isRunning = () => false;
  },
}));
vi.mock('@/main/util', async (importOriginal) => ({
  ...(await importOriginal<typeof util>()),
  getUVExecutablePath: () => process.execPath,
  isWindowsArm64: () => false,
}));

import { InstallManager } from '@/main/install-manager';
import type * as util from '@/main/util';

const originalPlatform = process.platform;
const originalArch = process.arch;
const setProcess = (platform: NodeJS.Platform, arch: NodeJS.Architecture) => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  Object.defineProperty(process, 'arch', { value: arch, configurable: true });
};

const UV_LOCK = `version = 1
${[
  'torch',
  'rocm-sdk-core',
  'amd-torch-device-gfx1030',
  'amd-torch-device-gfx1151',
  'amd-torch-device-gfx115x',
  'amd-torch-device-gfx1200',
  'rocm-sdk-device-gfx1151',
  'rocm-sdk-device-gfx1200',
]
  .map((name) => `\n[[package]]\nname = "${name}"\nversion = "1"\n`)
  .join('')}`;

const RELEASE_FILES: Record<string, string> = {
  'pins.json': JSON.stringify({ python: '3.12', torchIndexUrl: { win32: {}, linux: {}, darwin: {} } }),
  'pyproject.toml':
    '[project]\nname = "InvokeAI"\n\n[project.optional-dependencies]\n"cpu" = []\n"cuda" = []\n"rocm" = []\n',
  'uv.lock': UV_LOCK,
};

let location: string;
let output: string;

const install = async (...args: [gpuType: 'amd' | 'nvidia>=30xx', version: string, gfxTargets?: string[]]) => {
  const [gpuType, version, gfxTargets] = args;
  const manager = new InstallManager({
    ipcLogger: () => {},
    ipcRawOutput: (data) => {
      output += data;
    },
    onStatusChange: () => {},
  });
  await manager.startInstall(location, gpuType, version, undefined, false, gfxTargets);
  expect(manager.getStatus().type).toBe('completed');

  const sync = commands.find((command) => command[0] === 'sync') ?? [];
  const valuesOf = (flag: string) => sync.filter((_, i) => sync[i - 1] === flag);
  return { extras: valuesOf('--extra'), skipped: valuesOf('--no-install-package') };
};

beforeEach(async () => {
  commands.length = 0;
  output = '';
  location = await fs.mkdtemp(path.join(os.tmpdir(), 'launcher-install-'));
  setProcess('win32', 'x64');
  vi.stubEnv('HSA_OVERRIDE_GFX_VERSION', undefined);
  vi.stubGlobal('fetch', (url: string) => Promise.resolve(new Response(RELEASE_FILES[url.split('/').at(-1)!])));
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});

afterEach(async () => {
  setProcess(originalPlatform, originalArch);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await fs.rm(location, { recursive: true, force: true });
});

describe('ROCm kernels', () => {
  it('installs ROCm on Windows, with the kernels of the detected GPU only', async () => {
    const { extras, skipped } = await install('amd', '7.0.2', ['gfx1151']);
    expect(extras).toEqual(['rocm']);
    expect(skipped).toEqual(['amd-torch-device-gfx1030', 'amd-torch-device-gfx1200', 'rocm-sdk-device-gfx1200']);
  });

  it('installs the kernels of every target when the GPU is unknown', async () => {
    expect((await install('amd', '7.0.2')).skipped).toEqual([]);
  });

  it('keeps the kernels of a target the user overrides', async () => {
    setProcess('linux', 'x64');
    vi.stubEnv('HSA_OVERRIDE_GFX_VERSION', '10.3.0');
    const { skipped } = await install('amd', '7.0.2', ['gfx1151']);
    expect(skipped).toEqual(['amd-torch-device-gfx1200', 'rocm-sdk-device-gfx1200']);
  });

  it('leaves the packages of other GPU types alone, even next to an AMD GPU', async () => {
    const { extras, skipped } = await install('nvidia>=30xx', '7.0.2', ['gfx1036']);
    expect(extras).toEqual(['cuda']);
    expect(skipped).toEqual([]);
  });

  it('installs the CPU build on Windows for a release without ROCm there, and says so', async () => {
    const { extras, skipped } = await install('amd', '6.14.4', ['gfx1151']);
    expect(extras).toEqual(['cpu']);
    expect(skipped).toEqual([]);
    expect(output).toContain('Invoke 6.14.4 cannot use AMD GPUs on this system');
  });
});

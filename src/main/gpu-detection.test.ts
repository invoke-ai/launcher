import type { ExecFileOptions } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Callback = (error: Error | null, stdout: string, stderr: string) => void;

/** What the probed commands print, by executable name. A command that is not listed is not installed. */
let commands: Record<string, string | { fails: true; stdout: string }> = {};
/** The files of a fake sysfs. */
let files: Record<string, string> = {};

vi.mock('node:child_process', () => {
  const execFile = (command: string, _args: string[], _options: ExecFileOptions, callback: Callback) => {
    const output = commands[command];
    queueMicrotask(() => {
      if (output === undefined) {
        callback(new Error(`spawn ${command} ENOENT`), '', '');
      } else if (typeof output === 'string') {
        callback(null, output, '');
      } else {
        callback(new Error('exited with code 1'), output.stdout, '');
      }
    });
    return { kill: vi.fn() };
  };
  return { default: { execFile }, execFile };
});

vi.mock('node:fs/promises', () => {
  const missing = () => Promise.reject(new Error('ENOENT'));
  const normalize = (filePath: string) => filePath.replaceAll('\\', '/');
  const childrenOf = (dirPath: string) => {
    const prefix = `${normalize(dirPath)}/`;
    const children = Object.keys(files)
      .filter((filePath) => filePath.startsWith(prefix))
      .map((filePath) => filePath.slice(prefix.length).split('/')[0]!);
    return [...new Set(children)];
  };
  const api = {
    access: (filePath: string) =>
      normalize(filePath) in files || childrenOf(filePath).length > 0 ? Promise.resolve() : missing(),
    readFile: (filePath: string) => {
      const content = files[normalize(filePath)];
      return content === undefined ? missing() : Promise.resolve(content);
    },
    readdir: (dirPath: string) => {
      const children = childrenOf(dirPath);
      return children.length > 0 ? Promise.resolve(children) : missing();
    },
    readlink: missing,
  };
  return { default: api, ...api };
});

import { detectGpu } from '@/main/gpu-detection';

const originalPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

beforeEach(() => {
  commands = {};
  files = {};
});

afterEach(() => setPlatform(originalPlatform));

describe('AMD GPUs on Windows', () => {
  const adapter = (name: string, ven: string, dev: string) =>
    `${name}\tPCI\\VEN_${ven}&DEV_${dev}&SUBSYS_88771043&REV_C4\\4&1EBE6A9C&0&0041`;
  const RADEON_8060S = adapter('AMD Radeon(TM) 8060S Graphics', '1002', '1586');
  const RAPHAEL = adapter('AMD Radeon(TM) Graphics', '1002', '164E');
  const RX_9060_XT = adapter('AMD Radeon RX 9060 XT', '1002', '7590');
  const RTX_4090 = adapter('NVIDIA GeForce RTX 4090', '10DE', '2684');

  /** The lines of AMD's `clinfo` that matter, as it prints them. */
  const clinfoDevice = (name: string, board: string) =>
    `  Device Type:\t\t\t\t\t CL_DEVICE_TYPE_GPU\n  Board name:\t\t\t\t\t ${board}\n  Name:\t\t\t\t\t\t ${name}\n`;
  const CLINFO_PLATFORM =
    '  Platform Name:\t\t\t\t AMD Accelerated Parallel Processing\nNumber of devices:\t\t\t\t 1\n';

  beforeEach(() => setPlatform('win32'));

  it('recommends ROCm for a Ryzen AI Max (Radeon 8060S)', async () => {
    commands = {
      powershell: `${RADEON_8060S}\r\n`,
      clinfo: CLINFO_PLATFORM + clinfoDevice('gfx1151', 'AMD Radeon(TM) 8060S Graphics'),
    };
    expect(await detectGpu('7.0.2')).toMatchObject({
      backend: 'rocm',
      vendor: 'amd',
      confidence: 'high',
      gfxTargets: ['gfx1151'],
    });
  });

  it('knows the target from the PCI id when clinfo is missing', async () => {
    // Without AMD's driver, Windows does not even know the name.
    commands = { powershell: adapter('Microsoft Basic Display Adapter', '1002', '1586') };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'rocm', gfxTargets: ['gfx1151'] });
  });

  it('knows the target from clinfo when the PCI id is new', async () => {
    commands = {
      powershell: adapter('AMD Radeon(TM) Graphics', '1002', 'FFFF'),
      clinfo: { fails: true, stdout: clinfoDevice('gfx1150', 'AMD Radeon(TM) Graphics') },
    };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'rocm', gfxTargets: ['gfx1150'] });
  });

  it('says which Invoke version is needed when the selected one has no ROCm for Windows', async () => {
    commands = { powershell: RADEON_8060S };
    const result = await detectGpu('6.14.4');
    expect(result).toMatchObject({ backend: 'cpu', vendor: 'amd', gfxTargets: ['gfx1151'] });
    expect(result.decision).toMatch(/only from version 7\.0 on, so Invoke 6\.14\.4 will use your CPU/);
  });

  it('does not recommend the display graphics of a desktop Ryzen, but reports their target', async () => {
    commands = { powershell: RAPHAEL, clinfo: clinfoDevice('gfx1036', 'AMD Radeon(TM) Graphics') };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'cpu', vendor: 'amd', gfxTargets: ['gfx1036'] });
  });

  it('recommends ROCm for the card next to them and reports both targets', async () => {
    commands = {
      powershell: `${RAPHAEL}\r\n${RX_9060_XT}`,
      clinfo:
        CLINFO_PLATFORM +
        clinfoDevice('gfx1036', 'AMD Radeon(TM) Graphics') +
        clinfoDevice('gfx1200', 'AMD Radeon RX 9060 XT'),
    };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'rocm', gfxTargets: ['gfx1036', 'gfx1200'] });
  });

  it('prefers a discrete NVIDIA card over integrated AMD graphics, driver or not', async () => {
    commands = { powershell: `${RADEON_8060S}\r\n${RTX_4090}` };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'cuda', gfxTargets: ['gfx1151'] });
  });

  it('admits when it cannot tell the target', async () => {
    commands = { powershell: adapter('AMD Radeon RX 480', '1002', '67DF') };
    const result = await detectGpu('7.0.2');
    expect(result).toMatchObject({ backend: 'cpu', vendor: 'amd', confidence: 'weak-signal', gfxTargets: [] });
    expect(result.decision).toContain('AMD Radeon RX 480');
  });

  it('still detects NVIDIA and Intel adapters by name', async () => {
    commands = { powershell: RTX_4090 };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'cuda', gfxTargets: [] });
    commands = { powershell: adapter('Intel(R) Arc(TM) A770 Graphics', '8086', '56A0') };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'xpu', gfxTargets: [] });
  });
});

describe('AMD GPUs on Linux', () => {
  const NODES = '/sys/class/kfd/kfd/topology/nodes';
  const addKfdNode = (index: number, name: string, gfxTargetVersion: number) => {
    const isGpu = gfxTargetVersion > 0;
    files[`${NODES}/${index}/name`] = `${name}\n`;
    files[`${NODES}/${index}/gpu_id`] = isGpu ? '51234\n' : '0\n';
    files[`${NODES}/${index}/properties`] = [
      `simd_count ${isGpu ? 80 : 0}`,
      `array_count ${isGpu ? 2 : 0}`,
      `cu_per_simd_array ${isGpu ? 10 : 0}`,
      `gfx_target_version ${gfxTargetVersion}`,
      `vendor_id ${isGpu ? 4098 : 0}`,
    ].join('\n');
  };

  beforeEach(() => {
    setPlatform('linux');
    addKfdNode(0, '', 0);
  });

  it('reads the target from the kernel without any ROCm tools installed', async () => {
    // The kernel names every chip since RDNA 3 "ip discovery".
    addKfdNode(1, 'ip discovery', 110501);
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'rocm', confidence: 'high', gfxTargets: ['gfx1151'] });
  });

  it('reports a card rocminfo and the kernel both name once', async () => {
    addKfdNode(1, 'aldebaran', 90010);
    commands = { rocminfo: '  Name:                    gfx90a\n  Name:   amdgcn-amd-amdhsa--gfx90a:sramecc+:xnack-\n' };
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'rocm', gfxTargets: ['gfx90a'] });
  });

  it('judges by the wheels the selected release installs', async () => {
    addKfdNode(1, 'vega10', 90000);
    expect(await detectGpu('6.14.4')).toMatchObject({ backend: 'rocm', gfxTargets: ['gfx900'] });
    expect(await detectGpu('7.0.2')).toMatchObject({ backend: 'cpu', vendor: 'amd', gfxTargets: ['gfx900'] });
  });
});

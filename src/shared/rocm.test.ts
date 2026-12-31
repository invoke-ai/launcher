import { describe, expect, it } from 'vitest';

import {
  getOverriddenGfxTargets,
  getRocmGfxTargets,
  getUnneededRocmPackages,
  normalizeGfxTarget,
  parseKfdGfxTargetVersion,
} from './rocm';

describe('getRocmGfxTargets', () => {
  it('covers Windows from the first Invoke release with AMD wheels on', () => {
    expect(getRocmGfxTargets('7.0.0', 'win32')).toContain('gfx1151');
    expect(getRocmGfxTargets('v7.0.2', 'win32')).toContain('gfx1151');
    expect(getRocmGfxTargets('7.0.0-alpha.2', 'win32')).toContain('gfx1151');
    expect(getRocmGfxTargets('7.0.0-alpha.1', 'win32').size).toBe(0);
    expect(getRocmGfxTargets('6.14.4', 'win32').size).toBe(0);
  });

  it('follows the wheels each release installs on Linux', () => {
    // AMD's ROCm 10 wheels added most integrated GPUs and dropped Vega.
    expect(getRocmGfxTargets('6.14.4', 'linux')).toContain('gfx900');
    expect(getRocmGfxTargets('6.14.4', 'linux')).not.toContain('gfx1150');
    expect(getRocmGfxTargets('7.0.0', 'linux')).not.toContain('gfx900');
    expect(getRocmGfxTargets('7.0.0', 'linux')).toContain('gfx1150');
  });

  it('knows that AMD builds the Instinct kernels for Linux only', () => {
    expect(getRocmGfxTargets('7.0.0', 'linux')).toContain('gfx942');
    expect(getRocmGfxTargets('7.0.0', 'win32')).not.toContain('gfx942');
  });

  it('is empty on macOS', () => {
    expect(getRocmGfxTargets('7.0.0', 'darwin').size).toBe(0);
  });
});

describe('gfx target names', () => {
  it('drops the feature suffixes', () => {
    expect(normalizeGfxTarget(' gfx90a:sramecc+:xnack- ')).toBe('gfx90a');
  });

  it('decodes the version the Linux kernel reports', () => {
    // Values from kfd_device.c.
    expect(parseKfdGfxTargetVersion(110501)).toBe('gfx1151');
    expect(parseKfdGfxTargetVersion(120000)).toBe('gfx1200');
    expect(parseKfdGfxTargetVersion(100306)).toBe('gfx1036');
    expect(parseKfdGfxTargetVersion(90010)).toBe('gfx90a');
    expect(parseKfdGfxTargetVersion(90402)).toBe('gfx942');
    expect(parseKfdGfxTargetVersion(0)).toBeNull();
  });

  it('reads the targets the user overrides', () => {
    expect(
      getOverriddenGfxTargets({
        HSA_OVERRIDE_GFX_VERSION: '10.3.0',
        HSA_OVERRIDE_GFX_VERSION_1: '9.0.10',
        HSA_OVERRIDE_GFX_VERSION_2: 'nonsense',
        HSA_OTHER: '11.0.0',
        PATH: undefined,
      })
    ).toEqual(['gfx1030', 'gfx90a']);
  });
});

describe('getUnneededRocmPackages', () => {
  const lockOf = (names: string[]) =>
    `version = 1\n${names.map((name) => `\n[[package]]\nname = "${name}"\nversion = "1"\n`).join('')}`;

  const shared = ['torch', 'torchvision', 'rocm', 'rocm-sdk-core', 'rocm-sdk-libraries'];
  const kernelsOf = (target: string) =>
    ['amd-torch-device', 'amd-torchvision-device', 'rocm-sdk-device'].map((prefix) => `${prefix}-${target}`);
  // The naming of Invoke 7.0's lock: three packages per target, and torch's shared kernels per family.
  const uvLock = lockOf([
    ...shared,
    ...['gfx1030', 'gfx1036', 'gfx1100', 'gfx1103', 'gfx1150', 'gfx1151', 'gfx1200', 'gfx1201', 'gfx90a'].flatMap(
      kernelsOf
    ),
    'amd-torch-device-gfx110x',
    'amd-torch-device-gfx115x',
    'amd-torch-device-gfx12-0',
  ]);
  const allKernels = [...uvLock.matchAll(/^name = "(.*-device-.*)"/gm)].map((match) => match[1]!);
  const keptFor = (...gfxTargets: string[]) => {
    const unneeded = getUnneededRocmPackages(uvLock, gfxTargets);
    return allKernels.filter((name) => !unneeded.includes(name)).sort();
  };

  it('keeps the kernels of the target and those its family shares', () => {
    expect(keptFor('gfx1151')).toEqual([...kernelsOf('gfx1151'), 'amd-torch-device-gfx115x'].sort());
    expect(keptFor('gfx1103')).toEqual([...kernelsOf('gfx1103'), 'amd-torch-device-gfx110x'].sort());
    expect(keptFor('gfx1200')).toEqual([...kernelsOf('gfx1200'), 'amd-torch-device-gfx12-0'].sort());
    expect(keptFor('gfx90a')).toEqual(kernelsOf('gfx90a').sort());
  });

  it('keeps the kernels of every GPU in the machine', () => {
    expect(keptFor('gfx1036', 'gfx1200')).toEqual(
      [...kernelsOf('gfx1036'), ...kernelsOf('gfx1200'), 'amd-torch-device-gfx12-0'].sort()
    );
  });

  it('never names a package every GPU needs', () => {
    expect(getUnneededRocmPackages(uvLock, ['gfx1151'])).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(torch|rocm$|rocm-sdk-(core|libraries))/)])
    );
  });

  it('leaves out nothing when the lock has no kernels for the machine', () => {
    expect(getUnneededRocmPackages(uvLock, [])).toEqual([]);
    expect(getUnneededRocmPackages(uvLock, ['gfx90c'])).toEqual([]);
    // Up to Invoke 6 all kernels are in the torch wheel.
    expect(getUnneededRocmPackages(lockOf(['torch', 'torchvision', 'triton-rocm']), ['gfx1100'])).toEqual([]);
  });
});

import { compare } from '@renovatebot/pep440';

/**
 * What Invoke's `rocm` extra covers, and which of its packages a given AMD GPU needs.
 *
 * AMD GPUs are identified by their gfx target, e.g. `gfx1151` for the Radeon 8060S: the major version (`11`), then the
 * minor version and the stepping as one hex digit each. Kernels are compiled per target, so a torch without kernels for
 * the machine's target installs fine and fails at the first generation.
 */

/**
 * The first Invoke release whose `rocm` extra installs AMD's own wheels. They are the first ROCm torch that exists for
 * Windows, and they put the kernels of each gfx target into packages of their own. Earlier releases use PyTorch's ROCm
 * wheels: Linux only, with the kernels of every target in one wheel.
 */
const MIN_AMD_WHEELS_INVOKE_VERSION = '7.0.0a2';

/** The targets PyTorch's ROCm wheels have kernels for. */
const PYTORCH_WHEEL_GFX_TARGETS = [
  'gfx900',
  'gfx906',
  'gfx908',
  'gfx90a',
  'gfx942',
  'gfx950',
  'gfx1030',
  'gfx1100',
  'gfx1101',
  'gfx1102',
  'gfx1151',
  'gfx1200',
  'gfx1201',
];

/** The targets AMD publishes kernel packages for, on Linux and Windows alike. */
const AMD_WHEEL_GFX_TARGETS = [
  'gfx908',
  'gfx90a',
  'gfx1010',
  'gfx1011',
  'gfx1012',
  'gfx1030',
  'gfx1031',
  'gfx1032',
  'gfx1033',
  'gfx1034',
  'gfx1035',
  'gfx1036',
  'gfx1100',
  'gfx1101',
  'gfx1102',
  'gfx1103',
  'gfx1150',
  'gfx1151',
  'gfx1152',
  'gfx1153',
  'gfx1200',
  'gfx1201',
];

/** The targets AMD publishes kernel packages for on Linux only. */
const AMD_WHEEL_LINUX_GFX_TARGETS = ['gfx942', 'gfx950', 'gfx1250'];

/**
 * The gfx targets a given Invoke release can run on through ROCm. Empty when the release has no ROCm build for the
 * platform at all.
 *
 * Only decides what the launcher recommends, before the release's lockfile is fetched. Erring towards a short list is
 * the safe direction: an unlisted target gets the CPU backend, which the user can override in the manual picker.
 */
export const getRocmGfxTargets = (invokeVersion: string, platform: NodeJS.Platform): ReadonlySet<string> => {
  const usesAmdWheels = compare(invokeVersion.replace(/^v/, ''), MIN_AMD_WHEELS_INVOKE_VERSION) >= 0;

  if (platform === 'linux') {
    return new Set(
      usesAmdWheels ? [...AMD_WHEEL_GFX_TARGETS, ...AMD_WHEEL_LINUX_GFX_TARGETS] : PYTORCH_WHEEL_GFX_TARGETS
    );
  }
  if (platform === 'win32') {
    return new Set(usesAmdWheels ? AMD_WHEEL_GFX_TARGETS : []);
  }
  return new Set();
};

/** Normalize a gfx target - `rocminfo` reports feature suffixes, e.g. `gfx90a:sramecc+:xnack-`. */
export const normalizeGfxTarget = (name: string): string => name.trim().toLowerCase().split(':')[0] ?? '';

const formatGfxTarget = (major: number, minor: number, stepping: number): string =>
  `gfx${major}${minor.toString(16)}${stepping.toString(16)}`;

/**
 * The gfx target for the `gfx_target_version` the Linux kernel reports for a GPU, `major * 10000 + minor * 100 +
 * stepping` in decimal: `110501` is `gfx1151`, `90010` is `gfx90a`. Null for a node without one (a CPU reports 0).
 */
export const parseKfdGfxTargetVersion = (version: number): string | null =>
  Number.isInteger(version) && version > 0
    ? formatGfxTarget(Math.floor(version / 10000), Math.floor((version % 10000) / 100), version % 100)
    : null;

/**
 * The gfx targets the user makes ROCm treat their GPUs as, through `HSA_OVERRIDE_GFX_VERSION=10.3.0` or its per-device
 * form `HSA_OVERRIDE_GFX_VERSION_0`. ROCm then loads the kernels of that target instead of the detected one's.
 */
export const getOverriddenGfxTargets = (env: Record<string, string | undefined>): string[] =>
  Object.entries(env).flatMap(([name, value]) => {
    const version = /^HSA_OVERRIDE_GFX_VERSION(?:_\d+)?$/.test(name) && value?.trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
    return version ? [formatGfxTarget(Number(version[1]), Number(version[2]), Number(version[3]))] : [];
  });

/**
 * The names AMD's kernel packages can carry for one target. Kernels a whole family shares are packaged under the
 * family, so `gfx1151` needs `gfx115x` as well, and `gfx1200` needs `gfx12-0`. AMD's `rocm-bootstrap` defines the
 * levels: target, major + minor, major.
 */
const getPackageSuffixes = (gfxTarget: string): string[] => {
  const match = gfxTarget.match(/^gfx(\d+)([0-9a-f])[0-9a-f]$/);
  if (!match) {
    return [gfxTarget];
  }
  const [, major, minor] = match;
  return [gfxTarget, `gfx${major}${minor}x`, `gfx${major}-${minor}`, `gfx${major}`];
};

/** Matches the per-target packages: `amd-torch-device-gfx1151`, `rocm-sdk-device-gfx1151`, `amd-torch-device-gfx12-0`. */
const KERNEL_PACKAGE_PATTERN = /^name\s*=\s*"([\w-]+-device-(gfx\d+[0-9a-f]*(?:x|-[0-9a-f])?))"/gm;

/**
 * The kernel packages in an Invoke release's `uv.lock` that none of the given GPUs needs. The `rocm` extra lists the
 * packages of every target AMD builds - over 10 GB to download on Linux, of which one GPU uses a few hundred MB.
 *
 * Empty - meaning: install everything - unless the lock has kernels for at least one of the targets. Without any, the
 * list says nothing about what this machine could use, and leaving out every kernel would guarantee a broken install.
 */
export const getUnneededRocmPackages = (uvLock: string, gfxTargets: string[]): string[] => {
  const kernelPackages = [...uvLock.matchAll(KERNEL_PACKAGE_PATTERN)].map((match) => ({
    name: match[1]!,
    suffix: match[2]!,
  }));

  if (!kernelPackages.some(({ suffix }) => gfxTargets.includes(suffix))) {
    return [];
  }

  const neededSuffixes = new Set(gfxTargets.flatMap(getPackageSuffixes));
  return [...new Set(kernelPackages.filter(({ suffix }) => !neededSuffixes.has(suffix)).map(({ name }) => name))];
};

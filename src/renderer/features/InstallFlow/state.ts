import { objectEquals } from '@observ33r/object-equals';
import { compare } from '@renovatebot/pep440';
import { Terminal } from '@xterm/xterm';
import { clamp } from 'es-toolkit/compat';
import type { ReadableAtom } from 'nanostores';
import { atom, computed, map } from 'nanostores';
import { assert } from 'tsafe';

import { withResultAsync } from '@/lib/result';
import { DEFAULT_XTERM_OPTIONS, STATUS_POLL_INTERVAL_MS } from '@/renderer/constants';
import { $latestGHReleases } from '@/renderer/services/gh';
import { emitter, ipc } from '@/renderer/services/ipc';
import { $installDirDetails, persistedStoreApi, syncInstallDirDetails } from '@/renderer/services/store';
import type {
  DirDetails,
  GpuBackend,
  GpuDetectionResult,
  GpuType,
  InstallProcessStatus,
  InstallType,
  WithTimestamp,
} from '@/shared/types';

const steps = ['Location', 'Version', 'Configure', 'Review', 'Install'] as const;

/** The sub-views of the GPU confirmation flow in the Configure step. */
type GpuConfirmPhase = 'confirm' | 'nvidia-tier' | 'manual' | 'done';

/**
 * Non-CUDA backends map straight to a GPU type. CUDA is handled separately because the generation is ambiguous.
 *
 * Both `metal` and `cpu` map to `nogpu`: the launcher's GPU types select a torch index, and macOS torch (MPS included)
 * comes from the default index either way.
 */
export const BACKEND_TO_GPU_TYPE: Record<Exclude<GpuBackend, 'cuda'>, GpuType> = {
  rocm: 'amd',
  xpu: 'intel',
  metal: 'nogpu',
  cpu: 'nogpu',
};

const $choices = map<{
  dirDetails: DirDetails | null;
  gpuType: GpuType | null;
  release:
    | {
        type: 'gh';
        version: string;
        url: string;
        isPrerelease?: boolean;
      }
    | { type: 'manual'; version: string }
    | null;
  repairMode: boolean;
  customTorchIndexUrl: string;
}>({
  dirDetails: null,
  gpuType: null,
  release: null,
  repairMode: false,
  customTorchIndexUrl: '',
});

const $activeStep = atom(0);
const $isStarted = atom(false);
const $isFinished = atom(false);
const $gpuDetection = atom<GpuDetectionResult | null>(null);
const $gpuDetectionStatus = atom<'idle' | 'detecting' | 'done' | 'error'>('idle');
// Which sub-view of the GPU confirmation step is showing. Kept in the store (not component state) so it survives
// navigating away from and back to the Configure step - otherwise returning would drop back to the manual picker.
const $gpuConfirmPhase = atom<GpuConfirmPhase>('confirm');
// Incremented for every detection run (and whenever the flow is reset) so an in-flight run that has been superseded
// can drop its result instead of writing it into fresh state.
let gpuDetectionRunId = 0;
const resetGpuDetection = () => {
  gpuDetectionRunId++;
  $gpuDetection.set(null);
  $gpuDetectionStatus.set('idle');
  $gpuConfirmPhase.set('confirm');
};
const $installType = computed($choices, ({ dirDetails, release }): InstallType | null => {
  if (!release) {
    return null;
  }

  const newVersion = release.version;

  if (!dirDetails || !dirDetails.isInstalled) {
    return { type: 'fresh', newVersion };
  }

  const installedVersion = dirDetails.version;

  if (release.type === 'manual') {
    return { type: 'manual', newVersion, installedVersion };
  }

  const comparison = compare(newVersion, installedVersion);

  if (comparison === 0) {
    return { type: 'reinstall', newVersion, installedVersion };
  }

  if (comparison > 0) {
    return { type: 'upgrade', newVersion, installedVersion };
  }

  return { type: 'downgrade', newVersion, installedVersion };
});

export const installFlowApi = {
  steps,
  // Mutable atoms
  $choices,
  // Computed atoms
  $installType,
  // Type as read-only to prevent accidental modification
  $activeStep: $activeStep as ReadableAtom<number>,
  $isStarted: $isStarted as ReadableAtom<boolean>,
  $isFinished: $isFinished as ReadableAtom<boolean>,
  $gpuDetection: $gpuDetection as ReadableAtom<GpuDetectionResult | null>,
  $gpuDetectionStatus: $gpuDetectionStatus as ReadableAtom<'idle' | 'detecting' | 'done' | 'error'>,
  // Mutable - the Configure step reads and writes the current sub-view.
  $gpuConfirmPhase,
  detectGpu: async () => {
    const { release } = $choices.get();
    if (!release || $gpuDetectionStatus.get() === 'detecting') {
      return;
    }
    const runId = ++gpuDetectionRunId;
    $gpuDetectionStatus.set('detecting');
    const result = await withResultAsync(() => emitter.invoke('util:detect-gpu', release.version));
    // `beginFlow`/`cancelFlow` reset the status to 'idle' while a probe may still be in flight, which lets a second run
    // start. Drop the superseded run's result rather than letting it stomp the fresh state.
    if (runId !== gpuDetectionRunId) {
      return;
    }
    if (result.isOk()) {
      $gpuDetection.set(result.value);
      $gpuDetectionStatus.set('done');
      if (result.value.backend === 'metal') {
        // On macOS "we detected a Mac GPU (Metal / MPS) - is this correct?" has exactly one sane answer, so skip the
        // confirmation. Done here rather than in a render effect, which would flash the prompt for a frame first.
        $choices.setKey('gpuType', BACKEND_TO_GPU_TYPE.metal);
        $gpuConfirmPhase.set('done');
      }
    } else {
      // Detection is advisory; on failure we fall back to the manual GPU picker in the Configure step.
      $gpuDetection.set(null);
      $gpuDetectionStatus.set('error');
    }
  },
  nextStep: () => {
    const currentStep = $activeStep.get();
    $activeStep.set(clamp(currentStep + 1, 0, installFlowApi.steps.length - 1));
  },
  prevStep: () => {
    const currentStep = $activeStep.get();
    $activeStep.set(clamp(currentStep - 1, 0, installFlowApi.steps.length - 1));
  },
  beginFlow: (dirDetails?: DirDetails) => {
    $choices.set({
      dirDetails: dirDetails ?? null,
      gpuType: null,
      release: null,
      repairMode: false,
      customTorchIndexUrl: '',
    });
    resetGpuDetection();
    $activeStep.set(0);
    $isStarted.set(true);
  },
  cancelFlow: () => {
    $choices.set({
      dirDetails: null,
      gpuType: null,
      release: null,
      repairMode: false,
      customTorchIndexUrl: '',
    });
    resetGpuDetection();
    $activeStep.set(0);
    $isStarted.set(false);
  },
  startInstall: () => {
    const { dirDetails, gpuType, release, repairMode, customTorchIndexUrl } = $choices.get();
    if (!dirDetails || !dirDetails.canInstall || !release || !gpuType) {
      return;
    }
    initializeTerminal();
    const trimmedCustomTorchIndexUrl = customTorchIndexUrl.trim() || undefined;
    emitter.invoke(
      'install-process:start-install',
      dirDetails.path,
      gpuType,
      release.version,
      trimmedCustomTorchIndexUrl,
      repairMode,
      $gpuDetection.get()?.gfxTargets
    );
    installFlowApi.nextStep();
  },
  cancelInstall: async () => {
    await emitter.invoke('install-process:cancel-install');
    $isFinished.set(true);
  },
  finalizeInstall: async () => {
    const result = await withResultAsync(async () => {
      const { dirDetails } = installFlowApi.$choices.get();
      assert(dirDetails);
      const newDetails = await emitter.invoke('util:get-dir-details', dirDetails.path);
      assert(newDetails.isInstalled);
      return newDetails;
    });

    if (result.isOk()) {
      persistedStoreApi.setKey('installDir', result.value.path);
      $installDirDetails.set(result.value);
    }

    $isFinished.set(false);
    installFlowApi.cancelFlow();
    teardownTerminal();
  },
};

const syncReleaseChoiceWithLatestReleases = () => {
  if ($choices.get().release) {
    return;
  }

  const latestGHReleases = $latestGHReleases.get();

  if (!latestGHReleases.isSuccess) {
    return;
  }

  const { version, url } = latestGHReleases.data.stable;

  $choices.setKey('release', { type: 'gh', version, url, isPrerelease: false });
};

// Which GPUs can be used depends on the release, so the detection and the choice made from it are void for another one.
$choices.listen(({ release }, previous) => {
  if (release?.version !== previous.release?.version) {
    resetGpuDetection();
    $choices.setKey('gpuType', null);
  }
});

$latestGHReleases.listen(syncReleaseChoiceWithLatestReleases);
$choices.listen(syncReleaseChoiceWithLatestReleases);

export const $installProcessStatus = atom<WithTimestamp<InstallProcessStatus>>({
  type: 'uninitialized',
  timestamp: Date.now(),
});

$installProcessStatus.subscribe((status, oldStatus) => {
  if (oldStatus && getIsActiveInstallProcessStatus(oldStatus) && !getIsActiveInstallProcessStatus(status)) {
    $isFinished.set(true);
    // To get chakra to show a checkmark on the last step, the active step must be the step _after_ the last step
    $activeStep.set(steps.length);
  }
});

export const $installProcessXTerm = atom<Terminal | null>(null);
const terminalSubscriptions = new Set<() => void>();

const initializeTerminal = (): Terminal => {
  let xterm = $installProcessXTerm.get();

  if (xterm) {
    return xterm;
  }

  xterm = new Terminal({ ...DEFAULT_XTERM_OPTIONS, disableStdin: true });

  terminalSubscriptions.add(
    ipc.on('install-process:raw-output', (_, data) => {
      // Write raw PTY output directly to xterm terminal
      xterm.write(data);
    })
  );

  terminalSubscriptions.add(
    xterm.onResize(({ cols, rows }) => {
      emitter.invoke('install-process:resize', cols, rows);
    }).dispose
  );

  $installProcessXTerm.set(xterm);
  return xterm;
};

const teardownTerminal = () => {
  for (const unsubscribe of terminalSubscriptions) {
    unsubscribe();
  }
  terminalSubscriptions.clear();
  const xterm = $installProcessXTerm.get();
  if (!xterm) {
    return;
  }
  xterm.dispose();
  $installProcessXTerm.set(null);
};

export const getIsActiveInstallProcessStatus = (status: InstallProcessStatus) => {
  switch (status.type) {
    case 'installing':
    case 'canceling':
    case 'exiting':
    case 'starting':
      return true;
    default:
      return false;
  }
};

const listen = () => {
  ipc.on('install-process:status', (_, status) => {
    $installProcessStatus.set(status);
    if (status.type === 'canceled' || status.type === 'completed' || status.type === 'error') {
      // If the install was canceled or errored, we need to force a sync of the install dir details in case something
      // broke
      syncInstallDirDetails();
    }
  });

  const poll = async () => {
    const oldStatus = $installProcessStatus.get();
    const newStatus = await emitter.invoke('install-process:get-status');
    if (objectEquals(oldStatus, newStatus)) {
      return;
    }
    $installProcessStatus.set(newStatus);
  };

  setInterval(poll, STATUS_POLL_INTERVAL_MS);
};

listen();

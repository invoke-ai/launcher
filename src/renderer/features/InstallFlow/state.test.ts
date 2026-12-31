import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DirDetails, GpuDetectionResult } from '@/shared/types';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@/renderer/services/ipc', () => ({ emitter: { invoke }, ipc: { on: vi.fn(() => () => {}) } }));
vi.mock('@/renderer/services/store', async () => {
  const { atom } = await import('nanostores');
  return { $installDirDetails: atom(null), persistedStoreApi: { setKey: vi.fn() }, syncInstallDirDetails: vi.fn() };
});
vi.mock('@/renderer/services/gh', async () => {
  const { atom } = await import('nanostores');
  return { $latestGHReleases: atom({ isSuccess: false }) };
});
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    onResize = () => ({ dispose: () => {} });
  },
}));

import { installFlowApi } from './state';

const DETECTED: GpuDetectionResult = {
  backend: 'rocm',
  vendor: 'amd',
  confidence: 'high',
  decision: 'Found an AMD GPU',
  gfxTargets: ['gfx1151'],
};

const selectVersion = (version: string) => installFlowApi.$choices.setKey('release', { type: 'manual', version });

beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset().mockImplementation((channel: string) => {
    return Promise.resolve(channel === 'util:detect-gpu' ? DETECTED : undefined);
  });
  installFlowApi.beginFlow();
});

describe('GPU detection in the install flow', () => {
  it('asks for the selected version and passes the found gfx targets on to the install', async () => {
    selectVersion('7.0.2');
    await installFlowApi.detectGpu();
    expect(invoke).toHaveBeenCalledWith('util:detect-gpu', '7.0.2');
    expect(installFlowApi.$gpuDetection.get()).toEqual(DETECTED);

    installFlowApi.$choices.setKey('dirDetails', {
      path: '/invoke',
      canInstall: true,
      isInstalled: false,
    } as DirDetails);
    installFlowApi.$choices.setKey('gpuType', 'amd');
    installFlowApi.startInstall();
    expect(invoke).toHaveBeenCalledWith('install-process:start-install', '/invoke', 'amd', '7.0.2', undefined, false, [
      'gfx1151',
    ]);
  });

  it('voids the detection and the choice when another version is selected', async () => {
    selectVersion('7.0.2');
    await installFlowApi.detectGpu();
    installFlowApi.$choices.setKey('gpuType', 'amd');
    installFlowApi.$gpuConfirmPhase.set('done');

    selectVersion('6.14.4');
    expect(installFlowApi.$gpuDetectionStatus.get()).toBe('idle');
    expect(installFlowApi.$gpuDetection.get()).toBeNull();
    expect(installFlowApi.$gpuConfirmPhase.get()).toBe('confirm');
    expect(installFlowApi.$choices.get().gpuType).toBeNull();
  });

  it('keeps both while the version stays the same', async () => {
    selectVersion('7.0.2');
    await installFlowApi.detectGpu();
    installFlowApi.$choices.setKey('gpuType', 'amd');

    selectVersion('7.0.2');
    installFlowApi.$choices.setKey('customTorchIndexUrl', 'https://example.com');
    expect(installFlowApi.$gpuDetectionStatus.get()).toBe('done');
    expect(installFlowApi.$choices.get().gpuType).toBe('amd');
  });

  it('drops a result that arrives for a version no longer selected', async () => {
    selectVersion('7.0.2');
    const detection = installFlowApi.detectGpu();
    selectVersion('6.14.4');
    await detection;
    expect(installFlowApi.$gpuDetection.get()).toBeNull();
    expect(installFlowApi.$gpuDetectionStatus.get()).toBe('idle');
  });
});

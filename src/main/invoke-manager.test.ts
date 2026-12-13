import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  buildMenu: vi.fn(),
  runCommand: vi.fn(),
  getInstallationDetails: vi.fn(),
  pathExists: vi.fn(),
  isRunning: vi.fn(),
  kill: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: mocks.BrowserWindow,
  Menu: { buildFromTemplate: mocks.buildMenu },
  ipcMain: { removeHandler: vi.fn() },
}));
vi.mock('@/lib/command-runner', () => ({
  CommandRunner: class {
    isRunning = () => mocks.isRunning();
    kill = (timeout?: number) => mocks.kill(timeout);
    getPid = () => undefined;
    runCommand = mocks.runCommand;
  },
}));
vi.mock('@/lib/pty-utils', () => ({ DEFAULT_ENV: {} }));
vi.mock('@/main/util', () => ({
  manageWindowSize: vi.fn(),
  getInstallationDetails: mocks.getInstallationDetails,
  pathExists: mocks.pathExists,
  getVenvScriptPath: (dir: string, script: string) => `${dir}/${script}`,
}));
vi.mock('@/main/invoke-env', () => ({ getInvokeEnv: () => ({}), getInvokeEnvAsync: () => Promise.resolve({}) }));

import { getIsServerActive, runAccountWork } from '@/main/account-queue';
import { listAccounts, setAccountPassword } from '@/main/accounts';
import { createInvokeManager, InvokeManager } from '@/main/invoke-manager';

describe('image viewer window menu', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    vi.resetAllMocks();
  });

  const openViewer = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', { value: platform });
    const webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      loadURL: vi.fn(),
    });
    const mainWindow = Object.assign(new EventEmitter(), { webContents, setMenu: vi.fn() });
    mocks.BrowserWindow.mockReturnValue(mainWindow);
    const invoke = new InvokeManager({
      store: { get: vi.fn() } as unknown as ConstructorParameters<typeof InvokeManager>[0]['store'],
      ipcLogger: vi.fn(),
      ipcRawOutput: vi.fn(),
      onStatusChange: vi.fn(),
    });

    invoke.createWindow('http://127.0.0.1:9090');
    const viewer = { setMenu: vi.fn() };
    webContents.emit('did-create-window', viewer);
    return { mainWindow, viewer };
  };

  it.each(['win32', 'linux'] as const)('uses a window close action in the File menu on %s', (platform) => {
    const menu = {};
    mocks.buildMenu.mockReturnValue(menu);

    const { mainWindow, viewer } = openViewer(platform);

    expect(mocks.buildMenu).toHaveBeenCalledWith(
      expect.arrayContaining([{ role: 'fileMenu', submenu: [{ role: 'close' }] }])
    );
    expect(viewer.setMenu).toHaveBeenCalledWith(menu);
    expect(mainWindow.setMenu).not.toHaveBeenCalled();
  });

  it('uses the native application menu on macOS', () => {
    const { viewer } = openViewer('darwin');

    expect(viewer.setMenu).not.toHaveBeenCalled();
  });
});

describe('launching while account tools run', () => {
  const makeManager = () => {
    const ipcRawOutput = vi.fn();
    const sendClearLogs = vi.fn();
    const invoke = new InvokeManager({
      store: { get: vi.fn() } as unknown as ConstructorParameters<typeof InvokeManager>[0]['store'],
      ipcLogger: vi.fn(),
      ipcRawOutput,
      onStatusChange: vi.fn(),
      sendClearLogs,
    });
    return { invoke, ipcRawOutput, sendClearLogs };
  };
  /** Lets pending microtasks and a macrotask turn run. */
  const settle = () =>
    new Promise<void>((r) => {
      setTimeout(r, 5);
    });

  beforeEach(() => {
    mocks.getInstallationDetails.mockResolvedValue({ isInstalled: true, invokeExecPath: 'invoke' });
    mocks.runCommand.mockResolvedValue(undefined);
    mocks.pathExists.mockResolvedValue(false);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('does not spawn the server until pending account work has finished, then spawns it', async () => {
    let release!: () => void;
    const lookup = runAccountWork(
      () =>
        new Promise<void>((r) => {
          release = r;
        })
    );
    const { invoke, ipcRawOutput } = makeManager();
    const launched = invoke.startInvoke('/inst');
    await settle();
    expect(mocks.runCommand).not.toHaveBeenCalled();
    expect(ipcRawOutput.mock.calls.join('')).toContain('Waiting for the account tools to finish');
    release();
    await lookup;
    await launched;
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['rejected', () => Promise.reject(new Error('boom'))],
    ['failed (resolved error result)', () => Promise.resolve({ ok: false })],
  ])('still launches after a %s lookup', async (_name, operation) => {
    let fail!: () => void;
    const lookup = runAccountWork(
      () =>
        new Promise((resolve, reject) => {
          fail = () => operation().then(resolve, reject);
        })
    ).catch(() => {});
    const { invoke } = makeManager();
    const launched = invoke.startInvoke('/inst');
    await settle();
    expect(mocks.runCommand).not.toHaveBeenCalled();
    fail();
    await lookup;
    await launched;
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
  });

  it('does not wait, nor log about waiting, when no account work is pending', async () => {
    const { invoke, ipcRawOutput } = makeManager();
    await invoke.startInvoke('/inst');
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
    expect(ipcRawOutput.mock.calls.join('')).not.toContain('Waiting for the account tools');
  });

  describe('account work while Invoke is active', () => {
    const REFUSED = { ok: false, reason: 'error', message: 'Stop Invoke to reset passwords.' };
    // With the scripts missing, work that is let through ends as "not-supported" without spawning anything.
    const ALLOWED = { ok: false, reason: 'not-supported' };

    it('refuses account work requested after Launch began, without spawning anything', async () => {
      const { invoke } = makeManager();
      await invoke.startInvoke('/inst');
      expect(await listAccounts('/inst')).toEqual(REFUSED);
      expect(await setAccountPassword('/inst', 'a@example.com', 'Passw0rd1', 'id')).toEqual(REFUSED);
    });

    it('refuses account work requested while Launch still waits for earlier work, which Launch awaits', async () => {
      let release!: () => void;
      const earlier = runAccountWork(
        () =>
          new Promise<void>((r) => {
            release = r;
          })
      );
      const { invoke } = makeManager();
      const launched = invoke.startInvoke('/inst');
      // Queued behind the earlier work, so it only starts (and is refused) once that has finished.
      const later = listAccounts('/inst');
      await settle();
      release();
      await earlier;
      await launched;
      expect(await later).toEqual(REFUSED);
      expect(mocks.runCommand).toHaveBeenCalledTimes(1);
    });

    it('allows account work again after the server exited', async () => {
      const { invoke } = makeManager();
      await invoke.startInvoke('/inst');
      mocks.runCommand.mock.calls[0]![3].onExit(0, 0);
      expect(await listAccounts('/inst')).toMatchObject(ALLOWED);
    });

    it('allows account work again after the server failed', async () => {
      const { invoke } = makeManager();
      await invoke.startInvoke('/inst');
      mocks.runCommand.mock.calls[0]![3].onExit(1, 0);
      expect(await listAccounts('/inst')).toMatchObject(ALLOWED);
    });

    it('allows account work after a start that failed on an invalid installation', async () => {
      mocks.getInstallationDetails.mockResolvedValue({ isInstalled: false });
      const { invoke } = makeManager();
      await invoke.startInvoke('/inst');
      expect(mocks.runCommand).not.toHaveBeenCalled();
      expect(await listAccounts('/inst')).toMatchObject(ALLOWED);
    });
  });

  it('treats a failed spawn as no server: Shutdown ends at `exited`, account work is allowed and Launch works again', async () => {
    mocks.runCommand.mockRejectedValueOnce(new Error('File not found'));
    const { invoke } = makeManager();
    await invoke.startInvoke('/inst');
    await settle();
    expect(invoke.getStatus().type).toBe('error');

    await invoke.exitInvoke();
    expect(invoke.getStatus().type).toBe('exited');
    expect(getIsServerActive()).toBe(false);
    expect(await listAccounts('/inst')).toMatchObject({ ok: false, reason: 'not-supported' });

    await invoke.startInvoke('/inst');
    expect(mocks.runCommand).toHaveBeenCalledTimes(2);
  });

  describe('Shutdown while Launch is still preparing', () => {
    const ALLOWED = { ok: false, reason: 'not-supported' };

    const expectCancelled = async (invoke: InvokeManager) => {
      expect(mocks.runCommand).not.toHaveBeenCalled();
      expect(invoke.getStatus().type).toBe('exited');
      expect(getIsServerActive()).toBe(false);
      expect(await listAccounts('/inst')).toMatchObject(ALLOWED);
    };

    it('cancels a launch that waits for account work, and a later Launch starts normally', async () => {
      let release!: () => void;
      const earlier = runAccountWork(
        () =>
          new Promise<void>((r) => {
            release = r;
          })
      );
      const { invoke, sendClearLogs } = makeManager();
      const launched = invoke.startInvoke('/inst');
      await settle();
      await invoke.exitInvoke();
      release();
      await earlier;
      await launched;
      await expectCancelled(invoke);
      // Clearing the logs would wipe the "Shutting down..." line.
      expect(sendClearLogs).not.toHaveBeenCalled();

      await invoke.startInvoke('/inst');
      expect(mocks.runCommand).toHaveBeenCalledTimes(1);
      expect(invoke.getStatus().type).toBe('starting');
    });

    it('cancels a launch that is still reading the installation details', async () => {
      let resolveDetails!: (details: object) => void;
      mocks.getInstallationDetails.mockReturnValue(
        new Promise((r) => {
          resolveDetails = r;
        })
      );
      const { invoke } = makeManager();
      const launched = invoke.startInvoke('/inst');
      await settle();
      await invoke.exitInvoke();
      resolveDetails({ isInstalled: true, invokeExecPath: 'invoke' });
      await launched;
      await expectCancelled(invoke);
    });
  });

  it('lets a second Launch supersede the first while both wait, so the server is spawned once', async () => {
    let release!: () => void;
    const earlier = runAccountWork(
      () =>
        new Promise<void>((r) => {
          release = r;
        })
    );
    const { invoke } = makeManager();
    const first = invoke.startInvoke('/inst');
    const second = invoke.startInvoke('/inst');
    await settle();
    release();
    await earlier;
    await Promise.all([first, second]);
    expect(mocks.runCommand).toHaveBeenCalledTimes(1);
  });

  it('cancels a waiting launch when the app quits (cleanup of createInvokeManager)', async () => {
    let release!: () => void;
    const earlier = runAccountWork(
      () =>
        new Promise<void>((r) => {
          release = r;
        })
    );
    const [invoke, cleanup] = createInvokeManager({
      store: { get: vi.fn() } as unknown as ConstructorParameters<typeof InvokeManager>[0]['store'],
      ipc: { handle: vi.fn() } as unknown as Parameters<typeof createInvokeManager>[0]['ipc'],
      sendToWindow: vi.fn(),
    });
    const launched = invoke.startInvoke('/inst');
    await settle();
    await cleanup();
    release();
    await earlier;
    await launched;
    expect(mocks.runCommand).not.toHaveBeenCalled();
    expect(invoke.getStatus().type).toBe('exited');
    expect(getIsServerActive()).toBe(false);
  });

  describe('Shutdown with a running process', () => {
    it('is idempotent while the kill is pending: no status change until the process exits, then `exited`', async () => {
      const { invoke } = makeManager();
      await invoke.startInvoke('/inst');
      const { onExit } = mocks.runCommand.mock.calls[0]![3];
      // Like CommandRunner.kill: "not running" from the moment the kill starts, the exit arrives later.
      let running = true;
      let finishKill!: () => void;
      mocks.isRunning.mockImplementation(() => running);
      mocks.kill.mockImplementation(() => {
        running = false;
        return new Promise<void>((r) => {
          finishKill = r;
        });
      });

      const first = invoke.exitInvoke();
      const second = invoke.exitInvoke();
      await settle();
      expect(mocks.kill).toHaveBeenCalledTimes(1);
      expect(invoke.getStatus().type).toBe('exiting');
      expect(getIsServerActive()).toBe(true);

      onExit(1, 0);
      finishKill();
      await Promise.all([first, second]);
      expect(invoke.getStatus().type).toBe('exited');
      expect(getIsServerActive()).toBe(false);
    });

    /** A runner like the real one: `isRunning()` is false from the moment a kill starts. */
    const fakeProcess = () => {
      const state = { running: false, finishKill: undefined as undefined | (() => void) };
      mocks.isRunning.mockImplementation(() => state.running);
      mocks.kill.mockImplementation(() => {
        state.running = false;
        return new Promise<void>((r) => {
          state.finishKill = r;
        });
      });
      return state;
    };

    it('kills the next server too: a finished Shutdown does not memoize', async () => {
      const { invoke } = makeManager();
      const proc = fakeProcess();
      for (let round = 1; round <= 2; round++) {
        await invoke.startInvoke('/inst');
        proc.running = true;
        const exit = invoke.exitInvoke();
        proc.finishKill!();
        await exit;
        expect(mocks.kill).toHaveBeenCalledTimes(round);
        if (round === 1) {
          // The first server is gone before the next Launch.
          mocks.runCommand.mock.calls[0]![3].onExit(1, 0);
        }
      }
      expect(invoke.getStatus().type).toBe('exiting');
    });

    it('stays `exiting` and active when the kill gives up before the process exits, until `onExit`', async () => {
      const { invoke } = makeManager();
      const proc = fakeProcess();
      await invoke.startInvoke('/inst');
      const { onExit } = mocks.runCommand.mock.calls[0]![3];
      proc.running = true;
      const exit = invoke.exitInvoke();
      proc.finishKill!();
      await exit;
      expect(invoke.getStatus().type).toBe('exiting');
      expect(getIsServerActive()).toBe(true);

      // A second Shutdown must not end at `exited` and let account work in while the old server is still alive.
      await invoke.exitInvoke();
      expect(invoke.getStatus().type).toBe('exiting');
      expect(getIsServerActive()).toBe(true);
      expect(await listAccounts('/inst')).toEqual({
        ok: false,
        reason: 'error',
        message: 'Stop Invoke to reset passwords.',
      });
      expect(mocks.kill).toHaveBeenCalledTimes(1);

      onExit(1, 0);
      expect(invoke.getStatus().type).toBe('exited');
      expect(getIsServerActive()).toBe(false);
      expect(await listAccounts('/inst')).toMatchObject({ ok: false, reason: 'not-supported' });
    });

    it('refuses a Launch while the old server is still alive after a kill gave up, then allows it after `onExit`', async () => {
      const { invoke, ipcRawOutput } = makeManager();
      const proc = fakeProcess();
      await invoke.startInvoke('/inst');
      const { onExit } = mocks.runCommand.mock.calls[0]![3];
      proc.running = true;
      const exit = invoke.exitInvoke();
      proc.finishKill!();
      await exit;
      const statusBefore = invoke.getStatus();

      await invoke.startInvoke('/inst');
      expect(mocks.runCommand).toHaveBeenCalledTimes(1);
      expect(invoke.getStatus()).toBe(statusBefore);
      expect(ipcRawOutput.mock.calls.join('')).toContain('still shutting down');

      onExit(1, 0);
      await invoke.startInvoke('/inst');
      expect(mocks.runCommand).toHaveBeenCalledTimes(2);
      expect(invoke.getStatus().type).toBe('starting');
    });

    it('refuses a Launch while a Shutdown is in flight, without spawning or changing the status', async () => {
      const { invoke, ipcRawOutput } = makeManager();
      const proc = fakeProcess();
      await invoke.startInvoke('/inst');
      proc.running = true;
      const exit = invoke.exitInvoke();
      const statusBefore = invoke.getStatus();

      await invoke.startInvoke('/inst');
      expect(mocks.runCommand).toHaveBeenCalledTimes(1);
      expect(invoke.getStatus()).toBe(statusBefore);
      expect(ipcRawOutput.mock.calls.join('')).toContain('still shutting down');

      proc.finishKill!();
      await exit;
      mocks.runCommand.mock.calls[0]![3].onExit(1, 0);
      await invoke.startInvoke('/inst');
      expect(mocks.runCommand).toHaveBeenCalledTimes(2);
    });
  });
});

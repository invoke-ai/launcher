import type * as ChildProcess from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  runCommand: vi.fn(),
  getInstallationDetails: vi.fn(),
  getInvokeEnvAsync: vi.fn(),
  finishPendingPtyStops: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, default: { ...actual, execFile: mocks.execFile }, execFile: mocks.execFile };
});
vi.mock('electron', () => ({ BrowserWindow: vi.fn(), Menu: {}, ipcMain: { removeHandler: vi.fn() } }));
vi.mock('@/lib/command-runner', () => ({
  CommandRunner: class {
    isRunning = () => false;
    kill = () => Promise.resolve();
    getPid = () => undefined;
    runCommand = mocks.runCommand;
  },
}));
vi.mock('@/lib/pty-utils', () => ({ DEFAULT_ENV: {}, finishPendingPtyStops: mocks.finishPendingPtyStops }));
vi.mock('@/main/util', () => ({
  manageWindowSize: vi.fn(),
  getInstallationDetails: mocks.getInstallationDetails,
  pathExists: () => Promise.resolve(true),
  getVenvScriptPath: (dir: string, script: string) => `${dir}/${script}`,
}));
vi.mock('@/main/invoke-env', () => ({ getInvokeEnv: () => ({}), getInvokeEnvAsync: mocks.getInvokeEnvAsync }));

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;
type Child = { file: string; args: string[]; cb: ExecCallback };

const HELP = 'usage: invoke-usermod [--password-stdin] [--expect-database-id ID]';
const INSTALLATION = JSON.stringify({
  root: '/inst',
  database: '/inst/db',
  database_id: 'x'.repeat(64),
  database_set_by: null,
});
const failure = () => Object.assign(new Error('Command failed'), { code: 1 });

/** Every spawned child stays held until the test answers its callback. */
let children: Child[];

/** Fresh module graph per test: closing the account queue is module-global state. */
const load = async () => {
  vi.resetModules();
  const { listAccounts, setAccountPassword } = await import('@/main/accounts');
  const { createInvokeManager } = await import('@/main/invoke-manager');
  const { createCleanup } = await import('@/main/shutdown');
  return { listAccounts, setAccountPassword, createInvokeManager, createCleanup };
};

const settle = () =>
  new Promise<void>((r) => {
    setTimeout(r, 5);
  });

const spawned = (count: number) => vi.waitFor(() => expect(children).toHaveLength(count));

/** Set once quit began: a child spawned from then on is answered with an error at once, so it shows in the count. */
let quitting = false;

/** Starts the app cleanup and tracks whether it has resolved. */
const beginQuit = (
  createCleanup: (cleanups: Array<() => Promise<void> | void>) => () => Promise<void>,
  cleanups: Array<() => Promise<void> | void> = []
) => {
  quitting = true;
  const state = { done: false };
  void createCleanup(cleanups)().then(() => {
    state.done = true;
  });
  return state;
};

describe('app cleanup with account work', () => {
  beforeEach(() => {
    children = [];
    quitting = false;
    mocks.getInvokeEnvAsync.mockResolvedValue({});
    mocks.finishPendingPtyStops.mockResolvedValue(undefined);
    mocks.getInstallationDetails.mockResolvedValue({ isInstalled: true, invokeExecPath: 'invoke' });
    mocks.runCommand.mockResolvedValue(undefined);
    mocks.execFile.mockImplementation((file: string, args: string[], _o: unknown, cb: ExecCallback) => {
      children.push({ file, args, cb });
      if (quitting) {
        cb(failure(), '', '');
      }
      return { stdin: { on: vi.fn(), end: vi.fn() } };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe('a held child that ends in success', () => {
    it('lets quit wait for a lookup, and spawns nothing more', async () => {
      const { listAccounts, createCleanup } = await load();
      const lookup = listAccounts('/inst');
      await spawned(1);
      const quit = beginQuit(createCleanup);
      await settle();
      expect(quit.done).toBe(false);

      children[0]!.cb(null, HELP, '');
      expect(await lookup).toEqual({ ok: false, reason: 'error', message: expect.any(String) });
      await vi.waitFor(() => expect(quit.done).toBe(true));
      expect(children).toHaveLength(1);
    });

    it('lets quit wait for a lookup between its steps, and stops before the next child', async () => {
      const { listAccounts, createCleanup } = await load();
      const lookup = listAccounts('/inst');
      await spawned(1);
      children[0]!.cb(null, HELP, '');
      await spawned(2);
      const quit = beginQuit(createCleanup);
      await settle();
      expect(quit.done).toBe(false);

      children[1]!.cb(null, INSTALLATION, '');
      expect(await lookup).toEqual({ ok: false, reason: 'error', message: expect.any(String) });
      await vi.waitFor(() => expect(quit.done).toBe(true));
      expect(children).toHaveLength(2);
    });

    it('lets quit wait for a reset, and spawns nothing more', async () => {
      const { setAccountPassword, createCleanup } = await load();
      const reset = setAccountPassword('/inst', 'a@example.com', 'Passw0rd1', 'id');
      await spawned(1);
      const quit = beginQuit(createCleanup);
      await settle();
      expect(quit.done).toBe(false);

      children[0]!.cb(null, HELP, '');
      expect(await reset).toMatchObject({ ok: false });
      await vi.waitFor(() => expect(quit.done).toBe(true));
      expect(children).toHaveLength(1);
    });

    it('lets quit wait for the running password child itself', async () => {
      const { setAccountPassword, createCleanup } = await load();
      const reset = setAccountPassword('/inst', 'a@example.com', 'Passw0rd1', 'id');
      await spawned(1);
      children[0]!.cb(null, HELP, '');
      await spawned(2);
      expect(children[1]!.args).toContain('--password-stdin');
      const quit = beginQuit(createCleanup);
      await settle();
      expect(quit.done).toBe(false);

      children[1]!.cb(null, '', '');
      expect(await reset).toMatchObject({ ok: true });
      await vi.waitFor(() => expect(quit.done).toBe(true));
      expect(children).toHaveLength(2);
    });
  });

  describe('a held child that fails', () => {
    it('lets quit wait for a lookup that fails, then finish', async () => {
      const { listAccounts, createCleanup } = await load();
      const lookup = listAccounts('/inst');
      await spawned(1);
      const quit = beginQuit(createCleanup);
      await settle();
      expect(quit.done).toBe(false);

      children[0]!.cb(failure(), '', '');
      expect(await lookup).toMatchObject({ ok: false });
      await vi.waitFor(() => expect(quit.done).toBe(true));
    });

    it('lets quit wait for a reset that fails, then finish', async () => {
      const { setAccountPassword, createCleanup } = await load();
      const reset = setAccountPassword('/inst', 'a@example.com', 'Passw0rd1', 'id');
      await spawned(1);
      children[0]!.cb(null, HELP, '');
      await spawned(2);
      const quit = beginQuit(createCleanup);
      await settle();
      expect(quit.done).toBe(false);

      children[1]!.cb(failure(), '', '');
      expect(await reset).toMatchObject({ ok: false });
      await vi.waitFor(() => expect(quit.done).toBe(true));
    });
  });

  it('refuses account work requested after quit began, without spawning a child', async () => {
    const { listAccounts, setAccountPassword, createCleanup } = await load();
    const quit = beginQuit(createCleanup);
    await vi.waitFor(() => expect(quit.done).toBe(true));
    const refused = { ok: false, reason: 'error', message: 'The launcher is quitting.' };
    expect(await listAccounts('/inst')).toEqual(refused);
    expect(await setAccountPassword('/inst', 'a@example.com', 'Passw0rd1', 'id')).toEqual(refused);
    expect(children).toHaveLength(0);
  });

  it('never spawns the server for a Launch that waited for account work', async () => {
    const { listAccounts, createInvokeManager, createCleanup } = await load();
    const [invoke, cleanupInvoke] = createInvokeManager({
      store: { get: vi.fn() } as unknown as Parameters<typeof createInvokeManager>[0]['store'],
      ipc: { handle: vi.fn() } as unknown as Parameters<typeof createInvokeManager>[0]['ipc'],
      sendToWindow: vi.fn(),
    });
    const lookup = listAccounts('/inst');
    await spawned(1);
    const launched = invoke.startInvoke('/inst');
    await settle();
    const otherCleanup = vi.fn();
    const quit = beginQuit(createCleanup, [cleanupInvoke, otherCleanup]);
    await settle();
    expect(quit.done).toBe(false);
    // The cleanups run while quit waits for the running child, not after it.
    expect(otherCleanup).toHaveBeenCalledOnce();
    expect(invoke.getStatus().type).toBe('exited');

    children[0]!.cb(null, HELP, '');
    await lookup;
    await launched;
    await vi.waitFor(() => expect(quit.done).toBe(true));
    expect(mocks.runCommand).not.toHaveBeenCalled();
    expect(invoke.getStatus().type).toBe('exited');
  });

  it('waits for the PTY stops before it resolves', async () => {
    let finishStops!: () => void;
    mocks.finishPendingPtyStops.mockReturnValue(
      new Promise<void>((r) => {
        finishStops = r;
      })
    );
    const { createCleanup } = await load();
    const quit = beginQuit(createCleanup);
    await settle();
    expect(mocks.finishPendingPtyStops).toHaveBeenCalledOnce();
    expect(quit.done).toBe(false);

    finishStops();
    await vi.waitFor(() => expect(quit.done).toBe(true));
  });

  it('quits at the bound when an operation is stuck before spawning a child, which then never spawns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let resolveEnv!: (env: object) => void;
    mocks.getInvokeEnvAsync.mockReturnValue(
      new Promise((r) => {
        resolveEnv = r;
      })
    );
    const { listAccounts, createCleanup } = await load();
    const lookup = listAccounts('/inst');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.getInvokeEnvAsync).toHaveBeenCalledOnce();
    const quit = beginQuit(createCleanup);

    await vi.advanceTimersByTimeAsync(34_000);
    expect(quit.done).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(quit.done).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    resolveEnv({});
    expect(await lookup).toMatchObject({ ok: false });
    expect(children).toHaveLength(0);
  });
});

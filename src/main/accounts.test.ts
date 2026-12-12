import type * as ChildProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), shellEnv: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, default: { ...actual, execFile: mocks.execFile }, execFile: mocks.execFile };
});
vi.mock('electron', () => ({ app: {}, screen: {} }));
vi.mock('shell-env', () => ({ shellEnvSync: mocks.shellEnv }));

import { listAccounts, setAccountPassword } from '@/main/accounts';
import { getVenvScriptPath } from '@/main/util';

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;
type ExecOptions = { env: Record<string, string> };

/** Make the next execFile call succeed with `stdout`. */
const succeedWith = (stdout: string) =>
  mocks.execFile.mockImplementationOnce((_f: string, _a: string[], _o: ExecOptions, cb: ExecCallback) =>
    cb(null, stdout, '')
  );
/** Make the next execFile call exit non-zero. */
const exitWith = (stdout: string, stderr: string, extra: object = {}) =>
  mocks.execFile.mockImplementationOnce((_f: string, _a: string[], _o: ExecOptions, cb: ExecCallback) =>
    cb(Object.assign(new Error('Command failed: leaks --password=secret'), { code: 1, ...extra }), stdout, stderr)
  );

const lastCall = () => {
  const [file, args, options] = mocks.execFile.mock.calls.at(-1) as [string, string[], ExecOptions];
  return { file, args, options };
};

describe('accounts', () => {
  let installDir: string;

  const installScript = async (name: string) => {
    const scriptPath = getVenvScriptPath(installDir, name);
    await fs.mkdir(path.dirname(scriptPath), { recursive: true });
    await fs.writeFile(scriptPath, '');
  };

  beforeEach(async () => {
    installDir = await fs.mkdtemp(path.join(os.tmpdir(), 'accounts-test-'));
    mocks.shellEnv.mockReturnValue({});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    await fs.rm(installDir, { recursive: true, force: true });
  });

  describe('environment', () => {
    it('runs from the venv with the server environment plus UTF-8 forced', async () => {
      await installScript('invoke-userlist');
      mocks.shellEnv.mockReturnValue({ INVOKEAI_DB_DIR: '/from/login/shell' });
      succeedWith('[]');
      await listAccounts(installDir);
      const { file, options } = lastCall();
      expect(file).toBe(getVenvScriptPath(installDir, 'invoke-userlist'));
      expect(options.env.INVOKEAI_ROOT).toBe(installDir);
      expect(options.env.INVOKEAI_DB_DIR).toBe('/from/login/shell');
      expect(options.env.PYTHONUTF8).toBe('1');
      expect(options.env.PYTHONIOENCODING).toBe('utf-8');
    });
  });

  describe('listAccounts', () => {
    it('requests JSON output', async () => {
      await installScript('invoke-userlist');
      succeedWith('[]');
      await listAccounts(installDir);
      expect(lastCall().args).toEqual(['--json']);
    });

    it('maps the accounts and drops the internal system account', async () => {
      await installScript('invoke-userlist');
      succeedWith(
        JSON.stringify([
          { id: 'system', email: 'system@system.invokeai', name: 'System', is_admin: false, is_active: true },
          { id: 'u1', email: 'a@example.com', name: 'Alice', is_admin: true, is_active: true },
          { id: 'u2', email: 'b@example.com', name: null, is_admin: false, is_active: false },
        ])
      );
      expect(await listAccounts(installDir)).toEqual({
        ok: true,
        value: [
          { id: 'u1', email: 'a@example.com', name: 'Alice', is_admin: true, is_active: true },
          { id: 'u2', email: 'b@example.com', name: '', is_admin: false, is_active: false },
        ],
      });
    });

    it('returns an error for invalid JSON', async () => {
      await installScript('invoke-userlist');
      succeedWith('not json');
      expect(await listAccounts(installDir)).toMatchObject({ ok: false, reason: 'error' });
    });

    it('returns the CLI error message on a non-zero exit', async () => {
      await installScript('invoke-userlist');
      exitWith('', '{"error": "database is locked"}\n');
      expect(await listAccounts(installDir)).toEqual({ ok: false, reason: 'error', message: 'database is locked' });
    });

    it('extracts the message from error JSON that is invalid because of unescaped backslashes', async () => {
      await installScript('invoke-userlist');
      exitWith('', '{"error": "There is no database at D:\\Invoke\\databases\\invokeai.db: is this the root?"}\n');
      expect(await listAccounts(installDir)).toEqual({
        ok: false,
        reason: 'error',
        message: 'There is no database at D:\\Invoke\\databases\\invokeai.db: is this the root?',
      });
    });

    it('reports a timeout when the process was killed', async () => {
      await installScript('invoke-userlist');
      exitWith('', 'some log line', { killed: true, signal: 'SIGTERM' });
      expect(await listAccounts(installDir)).toEqual({
        ok: false,
        reason: 'error',
        message: 'Invoke did not respond in time.',
      });
    });

    it('reports not-supported when the script is missing', async () => {
      expect(await listAccounts(installDir)).toMatchObject({ ok: false, reason: 'not-supported' });
      expect(mocks.execFile).not.toHaveBeenCalled();
    });
  });

  describe('setAccountPassword', () => {
    it.each(['Passw0rd', '-Passw0rd', 'pass word "q" \'s\' $x', ''])(
      'passes password %j as one --password= argument',
      async (password) => {
        await installScript('invoke-usermod');
        succeedWith('');
        expect(await setAccountPassword(installDir, 'a@example.com', password)).toEqual({ ok: true, value: null });
        const { file, args } = lastCall();
        expect(file).toBe(getVenvScriptPath(installDir, 'invoke-usermod'));
        expect(args).toEqual(['--email=a@example.com', `--password=${password}`]);
      }
    );

    it('passes an email starting with a dash as part of --email=', async () => {
      await installScript('invoke-usermod');
      succeedWith('');
      await setAccountPassword(installDir, '-x@example.com', 'Passw0rd1');
      expect(lastCall().args[0]).toBe('--email=-x@example.com');
    });

    it('extracts the message from the error line on stdout', async () => {
      await installScript('invoke-usermod');
      exitWith(
        'some noise\n\u274c Password validation failed: Password must contain uppercase, lowercase, and numbers\n',
        ''
      );
      expect(await setAccountPassword(installDir, 'a@example.com', 'weak')).toEqual({
        ok: false,
        reason: 'error',
        message: 'Password validation failed: Password must contain uppercase, lowercase, and numbers',
      });
    });

    it('leaves the message intact when a short password occurs inside it', async () => {
      await installScript('invoke-usermod');
      exitWith('\u274c Password validation failed: Password must contain uppercase\n', '');
      expect(await setAccountPassword(installDir, 'a@example.com', 'a')).toMatchObject({
        message: 'Password validation failed: Password must contain uppercase',
      });
    });

    it('reports a timeout when the process was killed', async () => {
      await installScript('invoke-usermod');
      exitWith('', 'noise', { killed: true, signal: 'SIGTERM' });
      expect(await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1')).toMatchObject({
        message: 'Invoke did not respond in time.',
      });
    });

    it('reports not-supported when the script is missing', async () => {
      expect(await setAccountPassword(installDir, 'a@example.com', 'Passw0rd')).toMatchObject({
        ok: false,
        reason: 'not-supported',
      });
      expect(mocks.execFile).not.toHaveBeenCalled();
    });

    it('never exposes the password in logs or in the returned error', async () => {
      await installScript('invoke-usermod');
      const password = 'S3cret-Pa$$word';
      exitWith(`\u274c Error: rejected ${password}\n`, '');
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {})
      );
      const result = await setAccountPassword(installDir, 'a@example.com', password);
      const logged = spies.flatMap((s) => s.mock.calls);
      expect(logged.length).toBeGreaterThan(0);
      expect(JSON.stringify(logged)).not.toContain(password);
      expect(JSON.stringify(result)).not.toContain(password);
    });
  });
});

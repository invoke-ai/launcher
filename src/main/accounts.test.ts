import type * as ChildProcess from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), shellEnv: vi.fn(), shellEnvAsync: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, default: { ...actual, execFile: mocks.execFile }, execFile: mocks.execFile };
});
vi.mock('electron', () => ({ app: {}, screen: {} }));
vi.mock('shell-env', () => ({ shellEnvSync: mocks.shellEnv, shellEnv: mocks.shellEnvAsync }));

import { listAccounts, redactCredentials, setAccountPassword } from '@/main/accounts';
import { getInvokeEnv } from '@/main/invoke-env';
import { getVenvScriptPath } from '@/main/util';

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void;
type ExecOptions = { env: Record<string, string>; cwd?: string };
type Outcome = { stdout?: string; stderr?: string; error?: object };

const HELP_WITH_STDIN = 'usage: invoke-usermod [-h] --email EMAIL [--password-stdin] [--expect-database-id ID]';
const HELP_WITHOUT_EXPECT = 'usage: invoke-usermod [-h] --email EMAIL [--password-stdin]';
const DB_ID = 'b'.repeat(64);
const HELP_WITHOUT_STDIN = 'usage: invoke-usermod [-h] --email EMAIL [--password PASSWORD]';

const installationJson = (extra: object = {}, root = installDirForJson) =>
  JSON.stringify({
    root,
    config_file: `${root}/invokeai.yaml`,
    database_id: DB_ID,
    database: `${root}/databases/invokeai.db`,
    database_set_by: null,
    ...extra,
  });
let installDirForJson = '';

/** What the fake CLIs answer. `--help` of invoke-usermod defaults to a version that supports `--password-stdin`. */
const cli = {
  help: { stdout: HELP_WITH_STDIN } as Outcome,
  list: { stdout: '[]' } as Outcome,
  installation: { stdout: '' } as Outcome,
  usermod: { stdout: '' } as Outcome,
};
/** What was written to the stdin of each spawned child, in call order. */
let stdinWrites: Array<string | undefined>;
/** Id of the database the fake CLIs currently open. */
let currentDbId = DB_ID;

const respond = (outcome: Outcome, cb: ExecCallback) => {
  const { stdout = '', stderr = '', error } = outcome;
  cb(
    error ? Object.assign(new Error('Command failed: leaks --password=secret'), { code: 1, ...error }) : null,
    stdout,
    stderr
  );
};

const installFakeExecFile = () => {
  stdinWrites = [];
  mocks.execFile.mockImplementation((file: string, args: string[], _o: ExecOptions, cb: ExecCallback) => {
    const outcome = file.includes('invoke-userlist')
      ? args.includes('--installation')
        ? cli.installation
        : cli.list
      : args.includes('--help')
        ? cli.help
        : cli.usermod;
    const index = stdinWrites.push(undefined) - 1;
    const expected = args.find((a) => a.startsWith('--expect-database-id='))?.split('=')[1];
    // Like the real CLIs: a database other than the expected one stops the command with exit status 3.
    respond(
      expected !== undefined && expected !== currentDbId ? { error: { code: 3 }, stderr: 'changed' } : outcome,
      cb
    );
    return { stdin: { on: vi.fn(), end: (data: string) => (stdinWrites[index] = data) } };
  });
};

const calls = () =>
  mocks.execFile.mock.calls.map(([file, args, options]) => ({ file, args, options })) as Array<{
    file: string;
    args: string[];
    options: ExecOptions;
  }>;
const usermodCalls = () => calls().filter((c) => c.file.includes('invoke-usermod') && !c.args.includes('--help'));
const userlistCalls = () => calls().filter((c) => c.file.includes('invoke-userlist'));

describe('accounts', () => {
  let installDir: string;

  const installScript = async (name: string) => {
    const scriptPath = getVenvScriptPath(installDir, name);
    await fs.mkdir(path.dirname(scriptPath), { recursive: true });
    await fs.writeFile(scriptPath, '');
  };
  const installBoth = async () => {
    await installScript('invoke-userlist');
    await installScript('invoke-usermod');
  };

  beforeEach(async () => {
    installDir = await fs.mkdtemp(path.join(os.tmpdir(), 'accounts-test-'));
    installDirForJson = installDir;
    mocks.shellEnv.mockReturnValue({});
    mocks.shellEnvAsync.mockResolvedValue({});
    cli.help = { stdout: HELP_WITH_STDIN };
    cli.list = { stdout: '[]' };
    cli.installation = { stdout: installationJson() };
    cli.usermod = { stdout: '' };
    currentDbId = DB_ID;
    installFakeExecFile();
    await installBoth();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
    await fs.rm(installDir, { recursive: true, force: true });
  });

  describe('compatibility gate', () => {
    it.each([
      ['list', () => listAccounts(installDir)],
      ['set password', () => setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID)],
    ])('%s: --help without --password-stdin is not supported and neither lists nor writes', async (_n, run) => {
      cli.help = { stdout: HELP_WITHOUT_STDIN };
      expect(await run()).toMatchObject({ ok: false, reason: 'not-supported' });
      expect(userlistCalls()).toHaveLength(0);
      expect(usermodCalls()).toHaveLength(0);
    });

    it('reports a failing --help as an error, not as unsupported, and neither lists nor writes', async () => {
      cli.help = { error: { code: 2 }, stderr: 'boom' };
      expect(await listAccounts(installDir)).toMatchObject({ ok: false, reason: 'error' });
      expect(await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID)).toMatchObject({
        ok: false,
        reason: 'error',
      });
      expect(userlistCalls()).toHaveLength(0);
      expect(usermodCalls()).toHaveLength(0);
    });

    it('reports a timed out --help as a timeout', async () => {
      cli.help = { error: { killed: true, signal: 'SIGTERM' } };
      expect(await listAccounts(installDir)).toEqual({
        ok: false,
        reason: 'error',
        message: 'Invoke did not respond in time.',
      });
    });

    it('resolves the login-shell environment once per operation, asynchronously', async () => {
      await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID);
      expect(mocks.shellEnvAsync).toHaveBeenCalledTimes(1);
      expect(mocks.shellEnv).not.toHaveBeenCalled();
      expect(calls()).toHaveLength(2);
    });

    it.each(['invoke-userlist', 'invoke-usermod'])('is not supported when %s is missing', async (name) => {
      await fs.rm(getVenvScriptPath(installDir, name));
      expect(await listAccounts(installDir)).toMatchObject({ ok: false, reason: 'not-supported' });
      expect(await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID)).toMatchObject({
        reason: 'not-supported',
      });
      expect(userlistCalls()).toHaveLength(0);
      expect(usermodCalls()).toHaveLength(0);
    });

    it('checks the help of the same invoke-usermod it would write with', async () => {
      await listAccounts(installDir);
      expect(calls()[0]).toMatchObject({ file: getVenvScriptPath(installDir, 'invoke-usermod'), args: ['--help'] });
    });
  });

  describe('working directory', () => {
    it('runs every spawn in the installation directory, so a relative INVOKEAI_ROOT resolves like the server', async () => {
      mocks.shellEnvAsync.mockResolvedValue({ INVOKEAI_ROOT: '.' });
      expect(process.cwd()).not.toBe(installDir);
      await listAccounts(installDir);
      await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID);
      expect(calls()).toHaveLength(5);
      for (const { options } of calls()) {
        expect(options.cwd).toBe(installDir);
        expect(options.env.INVOKEAI_ROOT).toBe('.');
      }
    });
  });

  describe('environment', () => {
    it('is the server environment plus PYTHONIOENCODING only', async () => {
      const saved = process.env.PYTHONUTF8;
      delete process.env.PYTHONUTF8;
      try {
        mocks.shellEnv.mockReturnValue({ INVOKEAI_DB_DIR: '/from/login/shell' });
        mocks.shellEnvAsync.mockResolvedValue({ INVOKEAI_DB_DIR: '/from/login/shell' });
        await listAccounts(installDir);
        const { file, options } = userlistCalls()[0]!;
        expect(file).toBe(getVenvScriptPath(installDir, 'invoke-userlist'));
        expect(options.env).toEqual({ ...getInvokeEnv(installDir), PYTHONIOENCODING: 'utf-8' });
        expect(options.env.INVOKEAI_ROOT).toBe(installDir);
        expect(options.env.INVOKEAI_DB_DIR).toBe('/from/login/shell');
        expect(options.env.PYTHONUTF8).toBeUndefined();
      } finally {
        if (saved !== undefined) {
          process.env.PYTHONUTF8 = saved;
        }
      }
    });
  });

  describe('listAccounts', () => {
    it('requests JSON output', async () => {
      await listAccounts(installDir);
      expect(userlistCalls()[1]!.args).toEqual(['--json', `--expect-database-id=${DB_ID}`]);
    });

    it('maps the accounts and drops the internal system account', async () => {
      cli.list = {
        stdout: JSON.stringify([
          { id: 'system', email: 'system@system.invokeai', name: 'System', is_admin: false, is_active: true },
          { id: 'u1', email: 'a@example.com', name: 'Alice', is_admin: true, is_active: true },
          { id: 'u2', email: 'b@example.com', name: null, is_admin: false, is_active: false },
        ]),
      };
      expect(await listAccounts(installDir)).toEqual({
        ok: true,
        value: {
          accounts: [
            { id: 'u1', email: 'a@example.com', name: 'Alice', is_admin: true, is_active: true },
            { id: 'u2', email: 'b@example.com', name: '', is_admin: false, is_active: false },
          ],
          installation: {
            root: installDir,
            database: `${installDir}/databases/invokeai.db`,
            databaseId: DB_ID,
            databaseSetBy: null,
            isInstallDir: true,
          },
        },
      });
    });

    it('runs --installation first and starts the list only after it has finished', async () => {
      const events: string[] = [];
      mocks.execFile.mockImplementation((file: string, args: string[], _o: ExecOptions, cb: ExecCallback) => {
        const name = args.includes('--installation') ? 'installation' : args.includes('--help') ? 'help' : 'list';
        events.push(`start ${name}`);
        setTimeout(() => {
          events.push(`end ${name}`);
          respond(name === 'help' ? cli.help : name === 'list' ? cli.list : cli.installation, cb);
        }, 10);
        return { stdin: { on: vi.fn(), end: vi.fn() } };
      });
      await listAccounts(installDir);
      expect(events).toEqual([
        'start help',
        'end help',
        'start installation',
        'end installation',
        'start list',
        'end list',
      ]);
    });

    it('does not run the list when --installation fails', async () => {
      cli.installation = { error: {}, stderr: '{"error": "bad config"}' };
      expect(await listAccounts(installDir)).toMatchObject({ ok: false, message: 'bad config' });
      expect(userlistCalls().map((c) => c.args)).toEqual([['--json', '--installation']]);
    });

    it('asks the installation of the same CLI with the same env and cwd', async () => {
      await listAccounts(installDir);
      const [info, list] = userlistCalls();
      expect(info!.args).toEqual(['--json', '--installation']);
      expect(list!.args).toEqual(['--json', `--expect-database-id=${DB_ID}`]);
      expect(info!.options).toEqual(list!.options);
    });

    it('reports the root the CLI uses and the variable that sets the database', async () => {
      cli.installation = { stdout: installationJson({ database_set_by: 'INVOKEAI_DB_DIR' }) };
      expect(await listAccounts(installDir)).toMatchObject({
        ok: true,
        value: { installation: { isInstallDir: true, databaseSetBy: 'INVOKEAI_DB_DIR' } },
      });
    });

    it('recognises a root that is a symlink or junction to the install dir', async () => {
      const holder = await fs.mkdtemp(path.join(os.tmpdir(), 'accounts-link-'));
      try {
        const link = path.join(holder, 'link');
        await fs.symlink(installDir, link, 'junction');
        cli.installation = { stdout: installationJson({}, link) };
        expect(await listAccounts(installDir)).toMatchObject({
          ok: true,
          value: { installation: { root: link, isInstallDir: true } },
        });
      } finally {
        await fs.rm(holder, { recursive: true, force: true });
      }
    });

    it.runIf(process.platform === 'win32')('ignores letter case of the root on Windows', async () => {
      cli.installation = { stdout: installationJson({}, installDir.toUpperCase()) };
      expect(await listAccounts(installDir)).toMatchObject({
        ok: true,
        value: { installation: { isInstallDir: true } },
      });
    });

    it('reports a root that differs from the install dir', async () => {
      const other = await fs.mkdtemp(path.join(os.tmpdir(), 'accounts-other-'));
      try {
        cli.installation = { stdout: installationJson({ database: 'external database' }, other) };
        expect(await listAccounts(installDir)).toMatchObject({
          ok: true,
          value: { installation: { root: other, database: 'external database', isInstallDir: false } },
        });
      } finally {
        await fs.rm(other, { recursive: true, force: true });
      }
    });

    it.each([
      'not json',
      '[]',
      '{"root": "/x"}',
      '{"root":"/x","database":"d","database_id":"i","database_set_by":3}',
      '{"root":"/x","database":"d","database_set_by":null}',
      '{"root":"/x","database":"d","database_id":"","database_set_by":null}',
    ])('returns an error for unexpected installation output %j', async (stdout) => {
      cli.installation = { stdout };
      expect(await listAccounts(installDir)).toEqual({
        ok: false,
        reason: 'error',
        message: 'Could not read the account list from Invoke.',
      });
    });

    it('returns an error for invalid JSON', async () => {
      cli.list = { stdout: 'not json' };
      expect(await listAccounts(installDir)).toMatchObject({ ok: false, reason: 'error' });
    });

    it('returns the CLI error message on a non-zero exit', async () => {
      cli.list = { error: {}, stderr: '{"error": "database is locked"}\n' };
      expect(await listAccounts(installDir)).toEqual({ ok: false, reason: 'error', message: 'database is locked' });
    });

    it('reports a timeout when the process was killed', async () => {
      cli.list = { error: { killed: true, signal: 'SIGTERM' }, stderr: 'some log line' };
      expect(await listAccounts(installDir)).toEqual({
        ok: false,
        reason: 'error',
        message: 'Invoke did not respond in time.',
      });
    });
  });

  describe('database binding', () => {
    const PASSWORD = 'Passw0rd1-SENTINEL';

    it('keeps the database id of the installation call', async () => {
      expect(await listAccounts(installDir)).toMatchObject({
        ok: true,
        value: { installation: { databaseId: DB_ID } },
      });
    });

    it('requires both --password-stdin and --expect-database-id in the usermod help', async () => {
      cli.help = { stdout: HELP_WITHOUT_EXPECT };
      expect(await listAccounts(installDir)).toMatchObject({ ok: false, reason: 'not-supported' });
      expect(await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID)).toMatchObject({
        reason: 'not-supported',
      });
      expect(userlistCalls()).toHaveLength(0);
      expect(usermodCalls()).toHaveLength(0);
    });

    it('reports target-changed when the database changed between --installation and the list', async () => {
      cli.installation = { stdout: installationJson({ database_id: 'c'.repeat(64) }) };
      expect(await listAccounts(installDir)).toEqual({
        ok: false,
        reason: 'target-changed',
        message: expect.stringContaining('Close and reopen this dialog'),
      });
    });

    it('does not reset anything after the shell override changed between list and save', async () => {
      const listed = await listAccounts(installDir);
      expect(listed).toMatchObject({ ok: true });
      currentDbId = 'c'.repeat(64);
      const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {})
      );
      const result = await setAccountPassword(installDir, 'a@example.com', PASSWORD, DB_ID);
      expect(result).toEqual({
        ok: false,
        reason: 'target-changed',
        message: expect.stringContaining('Close and reopen this dialog'),
      });
      expect(JSON.stringify([result, spies.flatMap((x) => x.mock.calls)])).not.toContain(PASSWORD);
    });

    it('reports target-changed for exit 3 of usermod even if it printed another message', async () => {
      cli.usermod = { error: { code: 3 }, stdout: '\u274c Error: something else\n' };
      expect(await setAccountPassword(installDir, 'a@example.com', PASSWORD, DB_ID)).toMatchObject({
        ok: false,
        reason: 'target-changed',
      });
    });
  });

  describe('account work queue', () => {
    /** Fake CLI whose children stay open until released; records how many are in flight at most. */
    const deferredCli = () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const pending: Array<() => void> = [];
      mocks.execFile.mockImplementation((_f: string, args: string[], _o: ExecOptions, cb: ExecCallback) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        pending.push(() => {
          inFlight--;
          const file = _f;
          const outcome = file.includes('invoke-userlist')
            ? args.includes('--installation')
              ? cli.installation
              : cli.list
            : args.includes('--help')
              ? cli.help
              : cli.usermod;
          respond(outcome, cb);
        });
        return { stdin: { on: vi.fn(), end: vi.fn() } };
      });
      /** Finish children one by one until `work` has settled; bounded, so a hang fails fast. */
      const drain = async (work: Promise<unknown>) => {
        const state = { isSettled: false };
        void work.finally(() => (state.isSettled = true)).catch(() => {});
        for (let i = 0; i < 200 && !state.isSettled; i++) {
          await new Promise<void>((r) => {
            setTimeout(r, 1);
          });
          pending.shift()?.();
        }
      };
      return { drain, max: () => maxInFlight };
    };

    it('lets at most one CLI child run at a time and completes every operation', async () => {
      const fake = deferredCli();
      const results = Promise.all([
        listAccounts(installDir),
        listAccounts(installDir),
        setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID),
      ]);
      await fake.drain(results);
      expect(await results).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
      expect(fake.max()).toBe(1);
    });

    it('does not let a failed operation block the next one', async () => {
      // A rejecting operation (the login-shell env can fail to resolve), not just one that returns an error result.
      mocks.shellEnvAsync.mockRejectedValueOnce(new Error('shell env failed'));
      await expect(listAccounts(installDir)).rejects.toThrow('shell env failed');
      expect(await listAccounts(installDir)).toMatchObject({ ok: true });
    });

    it('serializes installations whose environment names the same root', async () => {
      const fake = deferredCli();
      const alias = await fs.mkdtemp(path.join(os.tmpdir(), 'accounts-alias-'));
      try {
        await fs.mkdir(path.dirname(getVenvScriptPath(alias, 'invoke-userlist')), { recursive: true });
        await fs.writeFile(getVenvScriptPath(alias, 'invoke-userlist'), '');
        await fs.writeFile(getVenvScriptPath(alias, 'invoke-usermod'), '');
        mocks.shellEnvAsync.mockResolvedValue({ INVOKEAI_ROOT: installDir });
        const both = Promise.all([listAccounts(installDir), listAccounts(alias)]);
        await fake.drain(both);
        expect(await both).toMatchObject([{ ok: true }, { ok: true }]);
        expect(fake.max()).toBe(1);
      } finally {
        await fs.rm(alias, { recursive: true, force: true });
      }
    });
  });

  describe('credentials in CLI text', () => {
    const SENTINEL = 'SENTINEL123';
    const URL_WITH_SECRET = `mysql+pymysql://u:${SENTINEL}@h/db`;

    const expectNothingLeaks = async (run: () => Promise<unknown>) => {
      const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {})
      );
      const result = await run();
      expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(SENTINEL);
      expect(JSON.stringify(result)).not.toContain(SENTINEL);
      return result;
    };

    it('redacts URL userinfo and password-like pairs', () => {
      expect(redactCredentials(`bad ${URL_WITH_SECRET} PASSWORD=x1 pwd='a b' passwd=y2`)).toBe(
        'bad mysql+pymysql://***@h/db PASSWORD=*** pwd=*** passwd=***'
      );
    });

    it.each([
      ['list', 'list'],
      ['installation', 'installation'],
    ] as const)('redacts a JSON error of the %s call', async (_n, which) => {
      cli[which] = { error: {}, stderr: `${JSON.stringify({ error: `Invalid db_url ${URL_WITH_SECRET}` })}\n` };
      expect(await expectNothingLeaks(() => listAccounts(installDir))).toEqual({
        ok: false,
        reason: 'error',
        message: 'Invalid db_url mysql+pymysql://***@h/db',
      });
    });

    it('redacts the error line of usermod', async () => {
      cli.usermod = { error: {}, stdout: `\u274c Cannot connect to ${URL_WITH_SECRET}\n` };
      expect(
        await expectNothingLeaks(() => setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID))
      ).toMatchObject({ message: 'Cannot connect to mysql+pymysql://***@h/db' });
    });

    it.each([
      ['list', () => listAccounts(installDir)],
      ['set password', () => setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID)],
    ])('shows a generic message for raw stderr and error.message (%s)', async (_n, run) => {
      const raw = {
        error: { code: 1, message: `Command failed: ${URL_WITH_SECRET}` },
        stderr: `Traceback ${URL_WITH_SECRET}`,
      };
      cli.list = raw;
      cli.installation = raw;
      cli.usermod = raw;
      expect(await expectNothingLeaks(run)).toEqual({
        ok: false,
        reason: 'error',
        message: _n === 'list' ? "Invoke's account tools reported an error." : 'Failed to set the password.',
      });
    });
  });

  describe('setAccountPassword', () => {
    it.each(['Passw0rd', '-Passw0rd', 'pass word "q" \'s\' $x', 'Pässwörd1ß', ''])(
      'writes password %j to stdin as exactly one line and keeps it out of argv',
      async (password) => {
        expect(await setAccountPassword(installDir, 'a@example.com', password, DB_ID)).toEqual({
          ok: true,
          value: null,
        });
        const [call] = usermodCalls();
        expect(call!.file).toBe(getVenvScriptPath(installDir, 'invoke-usermod'));
        expect(call!.args).toEqual(['--email=a@example.com', '--password-stdin', `--expect-database-id=${DB_ID}`]);
        expect(call!.args.join('\n')).not.toContain(password || '\u0000');
        // stdinWrites is indexed by spawn order; spawn 0 is the --help check.
        expect(stdinWrites).toEqual([undefined, `${password}\n`]);
        expect(call!.options.env.PYTHONIOENCODING).toBe('utf-8');
      }
    );

    it.each(['Passw0rd1\nextra', 'Passw0rd1\r', '\nPassw0rd1'])(
      'refuses password %j with line breaks without spawning anything',
      async (password) => {
        expect(await setAccountPassword(installDir, 'a@example.com', password, DB_ID)).toEqual({
          ok: false,
          reason: 'error',
          message: 'The password cannot contain line breaks.',
        });
        expect(mocks.execFile).not.toHaveBeenCalled();
      }
    );

    it('refuses a password starting with a byte-order mark without spawning anything', async () => {
      expect(await setAccountPassword(installDir, 'a@example.com', '\uFEFFPassw0rd1', DB_ID)).toEqual({
        ok: false,
        reason: 'error',
        message: 'The password cannot start with an invisible byte-order mark.',
      });
      expect(mocks.execFile).not.toHaveBeenCalled();
    });

    it.each(['Passw0rd1\uD800', '\uDC00Passw0rd1', 'Pass\uD83Dword1'])(
      'refuses password %j with a lone surrogate without spawning anything',
      async (password) => {
        expect(await setAccountPassword(installDir, 'a@example.com', password, DB_ID)).toEqual({
          ok: false,
          reason: 'error',
          message: 'The password contains an invalid character.',
        });
        expect(mocks.execFile).not.toHaveBeenCalled();
      }
    );

    it('accepts a password with a valid surrogate pair (emoji)', async () => {
      await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1\u{1F600}', DB_ID);
      expect(stdinWrites.at(-1)).toBe('Passw0rd1\u{1F600}\n');
    });

    it('passes an email starting with a dash as part of --email=', async () => {
      await setAccountPassword(installDir, '-x@example.com', 'Passw0rd1', DB_ID);
      expect(usermodCalls()[0]!.args[0]).toBe('--email=-x@example.com');
    });

    it('does not restrict the email to the accounts the list returned', async () => {
      cli.list = {
        stdout: JSON.stringify([{ id: 'u1', email: 'a@example.com', name: '', is_admin: true, is_active: true }]),
      };
      await listAccounts(installDir);
      await setAccountPassword(installDir, 'old-admin@example.com', 'Passw0rd1', DB_ID);
      expect(usermodCalls()[0]!.args[0]).toBe('--email=old-admin@example.com');
    });

    it('extracts the message from the error line on stdout', async () => {
      cli.usermod = {
        error: {},
        stdout:
          'some noise\n\u274c Password validation failed: Password must contain uppercase, lowercase, and numbers\n',
      };
      expect(await setAccountPassword(installDir, 'a@example.com', 'weak', DB_ID)).toEqual({
        ok: false,
        reason: 'error',
        message: 'Password validation failed: Password must contain uppercase, lowercase, and numbers',
      });
    });

    it('leaves the message intact when a short password occurs inside it', async () => {
      cli.usermod = { error: {}, stdout: '\u274c Password validation failed: Password must contain uppercase\n' };
      expect(await setAccountPassword(installDir, 'a@example.com', 'a', DB_ID)).toMatchObject({
        message: 'Password validation failed: Password must contain uppercase',
      });
    });

    it('reports a timeout when the process was killed', async () => {
      cli.usermod = { error: { killed: true, signal: 'SIGTERM' }, stderr: 'noise' };
      expect(await setAccountPassword(installDir, 'a@example.com', 'Passw0rd1', DB_ID)).toMatchObject({
        message: 'Invoke did not respond in time.',
      });
    });

    it('never exposes the password in logs or in the returned error', async () => {
      const password = 'S3cret-Pa$$word';
      cli.usermod = { error: {}, stdout: `\u274c Error: rejected ${password}\n` };
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
        vi.spyOn(console, m).mockImplementation(() => {})
      );
      const result = await setAccountPassword(installDir, 'a@example.com', password, DB_ID);
      const logged = spies.flatMap((s) => s.mock.calls);
      expect(logged.length).toBeGreaterThan(0);
      expect(JSON.stringify(logged)).not.toContain(password);
      expect(JSON.stringify(result)).not.toContain(password);
    });
  });
});

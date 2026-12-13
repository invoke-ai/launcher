import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';

import { withResult, withResultAsync } from '@/lib/result';
import { ACCOUNT_CLI_TIMEOUT_MS, getIsServerActive, isAccountWorkClosed, runAccountWork } from '@/main/account-queue';
import { getInvokeEnvAsync } from '@/main/invoke-env';
import { getVenvScriptPath, pathExists } from '@/main/util';
import type { AccountsListing, AccountsResult, InvokeAccount, InvokeInstallation } from '@/shared/types';

type CliOutput = { stdout: string; stderr: string };
type CliFailure = Error & {
  code?: number | string;
  killed?: boolean;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
};

/** Rejection of `runCli` when the launcher is quitting and no child was spawned. */
class NotStartedError extends Error {}

const TIMEOUT_MESSAGE = 'Invoke did not respond in time.';
const TARGET_CHANGED_MESSAGE =
  "The installation's database changed since the accounts were loaded. Close and reopen this dialog to load them again.";
const SERVER_ACTIVE_MESSAGE = 'Stop Invoke to reset passwords.';
const QUITTING_MESSAGE = 'The launcher is quitting.';
const CLI_ERROR_MESSAGE = "Invoke's account tools reported an error.";

const NOT_SUPPORTED_MESSAGE =
  'This Invoke version cannot reset passwords from the launcher. Update Invoke to use this.';
/** Option of `invoke-usermod` that reads the password from stdin. Its presence marks an Invoke version we can drive. */
const PASSWORD_STDIN_FLAG = '--password-stdin';
/** Option of the user CLIs that makes them stop when the configured database is not the one the dialog showed. */
const EXPECT_DATABASE_ID_FLAG = '--expect-database-id';
/** Exit status of the user CLIs when `--expect-database-id` does not match. The text is not parsed. */
const DATABASE_CHANGED_EXIT_CODE = 3;
/** Internal account that is not a real user; it must never be offered for a password reset. */
const SYSTEM_ACCOUNT_ID = 'system';

/**
 * Run one of the account CLI tools from the installation's venv, with the same environment as the Invoke server (they
 * must act on the same data). `PYTHONIOENCODING` makes the stdio pipes UTF-8: the tools print emoji, which crash on
 * Windows' cp1252 piped stdout, and a password with umlauts arrives intact on stdin. `PYTHONUTF8` is deliberately not
 * set, it would change how Invoke reads `invokeai.yaml`.
 * `env` is computed once per operation by the caller (resolving the login-shell env is slow).
 * `stdin`, if given, is written to the child's stdin, which is then closed.
 * Rejects with the exec error, which carries `code`, `killed`, `stdout` and `stderr`, or with `NotStartedError` when
 * the launcher is quitting and no child was spawned.
 */
const runCli = (
  installDir: string,
  env: Record<string, string>,
  script: string,
  args: string[],
  stdin?: string
): Promise<CliOutput> =>
  new Promise((resolve, reject) => {
    // The one place a child is spawned: once the launcher is quitting, an operation that is already running must not
    // start another one.
    if (isAccountWorkClosed()) {
      reject(new NotStartedError());
      return;
    }
    const child = execFile(
      getVenvScriptPath(installDir, script),
      args,
      {
        env: { ...env, PYTHONIOENCODING: 'utf-8' },
        encoding: 'utf8',
        // Like the server (invoke-manager), so a relative INVOKEAI_ROOT resolves to the same installation.
        cwd: installDir,
        timeout: ACCOUNT_CLI_TIMEOUT_MS,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      }
    );
    if (stdin !== undefined) {
      // A child that exits before reading its stdin makes the write fail with EPIPE. The exit status and output are
      // what we report, so the stream error is swallowed (it must not become an unhandled error event).
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdin, 'utf8');
    }
  });

const hasScript = (installDir: string, script: string) => pathExists(getVenvScriptPath(installDir, script));

/**
 * Checks that this install's Invoke can be driven by the launcher: `invoke-userlist` exists and `invoke-usermod` can
 * read the password from stdin and check the database id. Older versions (e.g. 6.14.x) lack it, and their account
 * tools also ignore `db_dir` in `invokeai.yaml`, so they could edit a stale default database.
 * Returns `null` when supported. A `--help` that fails to run is an error, not "unsupported": updating would not help.
 */
const checkSupported = async (
  installDir: string,
  env: Record<string, string>
): Promise<AccountsResult<never> | null> => {
  if (!(await hasScript(installDir, 'invoke-userlist')) || !(await hasScript(installDir, 'invoke-usermod'))) {
    return notSupported();
  }
  const help = await withResultAsync(() => runCli(installDir, env, 'invoke-usermod', ['--help']));
  if (help.isErr()) {
    const failure = help.error as CliFailure;
    console.error(`[accounts] invoke-usermod --help failed (${describeFailure(failure)})`);
    return fail(failure.killed ? TIMEOUT_MESSAGE : "Could not run Invoke's account tools.");
  }
  const helpText = `${help.value.stdout}\n${help.value.stderr}`;
  return helpText.includes(PASSWORD_STDIN_FLAG) && helpText.includes(EXPECT_DATABASE_ID_FLAG) ? null : notSupported();
};

const targetChanged = (): AccountsResult<never> => ({
  ok: false,
  reason: 'target-changed',
  message: TARGET_CHANGED_MESSAGE,
});

const lastLine = (text: string | undefined) => text?.trim().split(/\r?\n/).pop()?.trim() || undefined;

const stripMarker = (line: string) => line.replace(/^❌\s*/, '').trim();

const fail = (message: string): AccountsResult<never> => ({ ok: false, reason: 'error', message });

const notSupported = (): AccountsResult<never> => ({
  ok: false,
  reason: 'not-supported',
  message: NOT_SUPPORTED_MESSAGE,
});

/**
 * CLI output and `error.message` (which embeds stderr) are untrusted diagnostics: a malformed `db_url` can put a
 * database password into them. Logs therefore carry only this, never CLI text.
 */
const describeFailure = (error: CliFailure) =>
  error instanceof NotStartedError
    ? 'not started: the launcher is quitting'
    : error.killed
      ? 'timed out'
      : `exit code ${error.code ?? 'unknown'}${error.signal ? `, signal ${error.signal}` : ''}`;

/**
 * Masks credentials in a message the CLI wrote on purpose: URL userinfo (`scheme://user:pass@` -> `scheme://***@`) and
 * `password=`, `passwd=`, `pwd=` pairs.
 */
export const redactCredentials = (text: string): string =>
  text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)\S*@/gi, '$1***@')
    .replace(/\b(password|passwd|pwd)=("[^"]*"|'[^']*'|[^\s&;,]+)/gi, '$1=***');

/**
 * `invoke-userlist --json` reports failures as `{"error": "..."}` on stderr. Anything else is not shown.
 */
const getUserlistErrorMessage = (error: CliFailure): string => {
  if (error.killed) {
    return TIMEOUT_MESSAGE;
  }
  const stderrLine = lastLine(error.stderr);
  if (stderrLine) {
    try {
      const parsed: unknown = JSON.parse(stderrLine);
      if (
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof parsed.error === 'string' &&
        parsed.error
      ) {
        return redactCredentials(parsed.error);
      }
    } catch {
      // Not the JSON error object.
    }
  }
  return CLI_ERROR_MESSAGE;
};

const parseAccounts = (stdout: string): InvokeAccount[] => {
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) {
    throw new Error('Unexpected account list format.');
  }
  return parsed
    .filter((u): u is Record<string, unknown> => !!u && typeof u === 'object')
    .filter((u) => u.id !== SYSTEM_ACCOUNT_ID && typeof u.email === 'string')
    .map((u) => ({
      id: String(u.id),
      email: String(u.email),
      name: typeof u.name === 'string' ? u.name : '',
      is_admin: u.is_admin === true,
      is_active: u.is_active !== false,
    }));
};

const comparable = async (p: string) => {
  const real = await fs.realpath(p).catch(() => path.resolve(p));
  return process.platform === 'win32' ? real.toLowerCase() : real;
};

const parseInstallation = async (stdout: string, installDir: string): Promise<InvokeInstallation> => {
  const parsed: unknown = JSON.parse(stdout);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Unexpected installation format.');
  }
  const { root, database, database_id: databaseId, database_set_by: databaseSetBy } = parsed as Record<string, unknown>;
  if (
    typeof root !== 'string' ||
    !root ||
    typeof database !== 'string' ||
    !database ||
    typeof databaseId !== 'string' ||
    !databaseId
  ) {
    throw new Error('Unexpected installation format.');
  }
  if (databaseSetBy !== null && typeof databaseSetBy !== 'string') {
    throw new Error('Unexpected installation format.');
  }
  return {
    root,
    database,
    databaseId,
    databaseSetBy,
    isInstallDir: (await comparable(root)) === (await comparable(installDir)),
  };
};

/**
 * List the accounts of the given installation, without the internal system account, together with the root and database
 * the CLIs actually act on (the environment can redirect both away from `installDir`).
 */
export const listAccounts = (installDir: string): Promise<AccountsResult<AccountsListing>> =>
  runAccountWork(() => listAccountsNow(installDir));

const listAccountsNow = async (installDir: string): Promise<AccountsResult<AccountsListing>> => {
  // Checked when the operation starts, not when it was queued: Launch waits for earlier work, later work is refused.
  if (isAccountWorkClosed()) {
    return fail(QUITTING_MESSAGE);
  }
  if (getIsServerActive()) {
    return fail(SERVER_ACTIVE_MESSAGE);
  }
  const env = await getInvokeEnvAsync(installDir);
  const unsupported = await checkSupported(installDir, env);
  if (unsupported) {
    return unsupported;
  }
  // `--installation` ships in the same Invoke release as `--password-stdin`, so the support check above covers it.
  // One after the other: concurrent runs would both migrate an old `invokeai.yaml` and corrupt it and its backup.
  const info = await withResultAsync(() => runCli(installDir, env, 'invoke-userlist', ['--json', '--installation']));
  if (info.isErr()) {
    const failure = info.error as CliFailure;
    console.error(`[accounts] invoke-userlist --installation failed (${describeFailure(failure)})`);
    return fail(getUserlistErrorMessage(failure));
  }
  const installation = await withResultAsync(() => parseInstallation(info.value.stdout, installDir));
  if (installation.isErr()) {
    console.error('[accounts] invoke-userlist returned unparseable output');
    return fail('Could not read the account list from Invoke.');
  }
  // Bound to the database the installation call reported, so the accounts shown come from the target that is displayed.
  const list = await withResultAsync(() =>
    runCli(installDir, env, 'invoke-userlist', [
      '--json',
      `${EXPECT_DATABASE_ID_FLAG}=${installation.value.databaseId}`,
    ])
  );
  if (list.isErr()) {
    const failure = list.error as CliFailure;
    console.error(`[accounts] invoke-userlist failed (${describeFailure(failure)})`);
    return failure.code === DATABASE_CHANGED_EXIT_CODE ? targetChanged() : fail(getUserlistErrorMessage(failure));
  }
  const parsed = withResult(() => ({
    accounts: parseAccounts(list.value.stdout),
    installation: installation.value,
  }));
  if (parsed.isErr()) {
    console.error('[accounts] invoke-userlist returned unparseable output');
    return fail('Could not read the account list from Invoke.');
  }
  return { ok: true, value: parsed.value };
};

/**
 * Set a new password for the account with the given email, which need not be one that `listAccounts` returned (the
 * list is capped). Password strength is validated by Invoke itself.
 *
 * The password goes to the child's stdin, never into argv (visible to other processes); the email is passed as
 * `--email=<email>` so a value starting with `-` is not read as an option. The password is never logged.
 */
export const setAccountPassword = (
  installDir: string,
  email: string,
  password: string,
  databaseId: string
): Promise<AccountsResult<null>> =>
  runAccountWork(() => setAccountPasswordNow(installDir, email, password, databaseId));

const setAccountPasswordNow = async (
  installDir: string,
  email: string,
  password: string,
  databaseId: string
): Promise<AccountsResult<null>> => {
  if (isAccountWorkClosed()) {
    return fail(QUITTING_MESSAGE);
  }
  if (getIsServerActive()) {
    return fail(SERVER_ACTIVE_MESSAGE);
  }
  // Invoke reads one line from stdin and strips only a trailing CR/LF. A line feed would end the line early (a shorter
  // password than typed would be saved); a CR inside would be kept, but is refused alongside it.
  if (/[\r\n]/.test(password)) {
    return fail('The password cannot contain line breaks.');
  }
  // A lone surrogate is written as U+FFFD, so the stored password would differ from the typed one and never match it.
  if (!password.isWellFormed()) {
    return fail('The password contains an invalid character.');
  }
  // Invoke decodes stdin as utf-8-sig and drops a leading BOM, so the saved password would differ from the typed one.
  if (password.startsWith('\uFEFF')) {
    return fail('The password cannot start with an invisible byte-order mark.');
  }
  const env = await getInvokeEnvAsync(installDir);
  const unsupported = await checkSupported(installDir, env);
  if (unsupported) {
    return unsupported;
  }
  console.info(`[accounts] invoke-usermod --email=${email} ${PASSWORD_STDIN_FLAG}`);
  const result = await withResultAsync(() =>
    runCli(
      installDir,
      env,
      'invoke-usermod',
      [`--email=${email}`, PASSWORD_STDIN_FLAG, `${EXPECT_DATABASE_ID_FLAG}=${databaseId}`],
      `${password}\n`
    )
  );
  if (result.isErr()) {
    const failure = result.error as CliFailure;
    if (failure.code === DATABASE_CHANGED_EXIT_CODE) {
      console.error('[accounts] invoke-usermod failed (database changed)');
      return targetChanged();
    }
    const marked = (failure.stdout ?? '').split(/\r?\n/).find((line) => line.trim().startsWith('❌'));
    const raw = failure.killed
      ? TIMEOUT_MESSAGE
      : redactCredentials(stripMarker(marked ?? '')) || 'Failed to set the password.';
    // Defensive: never let the password travel back via a message that happens to echo it. Passwords that pass Invoke's
    // strength check are at least 8 characters; shorter ones never reach an error and would only garble the message.
    const message = password.length >= 8 ? raw.split(password).join('***') : raw;
    console.error(`[accounts] invoke-usermod failed (${describeFailure(failure)})`);
    return fail(message);
  }
  return { ok: true, value: null };
};

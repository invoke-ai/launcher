import { execFile } from 'child_process';

import { withResult, withResultAsync } from '@/lib/result';
import { getInvokeEnv } from '@/main/invoke-env';
import { getVenvScriptPath, pathExists } from '@/main/util';
import type { AccountsResult, InvokeAccount } from '@/shared/types';

type CliOutput = { stdout: string; stderr: string };
type CliFailure = Error & {
  code?: number | string;
  killed?: boolean;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
};

const TIMEOUT_MESSAGE = 'Invoke did not respond in time.';

const NOT_SUPPORTED_MESSAGE = 'This Invoke version cannot manage accounts. Update Invoke to use this.';
const CLI_TIMEOUT_MS = 30_000;
/** Internal account that is not a real user; it must never be offered for a password reset. */
const SYSTEM_ACCOUNT_ID = 'system';

/**
 * Run one of the account CLI tools from the installation's venv. The CLI tools read the install root from
 * `INVOKEAI_ROOT`. UTF-8 is forced because they print emoji, which crash on Windows' cp1252 piped stdout.
 * Rejects with the exec error, which carries `code`, `stdout` and `stderr`.
 */
const runCli = (installDir: string, script: string, args: string[]): Promise<CliOutput> =>
  new Promise((resolve, reject) => {
    execFile(
      getVenvScriptPath(installDir, script),
      args,
      {
        env: { ...getInvokeEnv(installDir), PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        encoding: 'utf8',
        timeout: CLI_TIMEOUT_MS,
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
  });

const hasScript = (installDir: string, script: string) => pathExists(getVenvScriptPath(installDir, script));

const lastLine = (text: string | undefined) => text?.trim().split(/\r?\n/).pop()?.trim() || undefined;

const stripMarker = (line: string) => line.replace(/^❌\s*/, '').trim();

const fail = (message: string): AccountsResult<never> => ({ ok: false, reason: 'error', message });

const notSupported = (): AccountsResult<never> => ({
  ok: false,
  reason: 'not-supported',
  message: NOT_SUPPORTED_MESSAGE,
});

/**
 * `invoke-userlist --json` reports failures as `{"error": "..."}` on stderr.
 */
const getUserlistErrorMessage = (error: CliFailure): string => {
  if (error.killed) {
    return TIMEOUT_MESSAGE;
  }
  const stderrLine = lastLine(error.stderr);
  if (!stderrLine) {
    return error.message;
  }
  try {
    const parsed: unknown = JSON.parse(stderrLine);
    if (parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string') {
      return parsed.error;
    }
  } catch {
    // Older Invoke builds the JSON with an f-string, so e.g. Windows paths leave it invalid. Take the message as is.
    const match = stderrLine.match(/^\{"error": "(.*)"\}$/);
    if (match?.[1]) {
      return match[1];
    }
  }
  return stderrLine;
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

/**
 * List the accounts of the given installation, without the internal system account.
 */
export const listAccounts = async (installDir: string): Promise<AccountsResult<InvokeAccount[]>> => {
  if (!(await hasScript(installDir, 'invoke-userlist'))) {
    return notSupported();
  }
  const result = await withResultAsync(() => runCli(installDir, 'invoke-userlist', ['--json']));
  if (result.isErr()) {
    const message = getUserlistErrorMessage(result.error as CliFailure);
    console.error(`[accounts] invoke-userlist failed: ${message}`);
    return fail(message);
  }
  const parsed = withResult(() => parseAccounts(result.value.stdout));
  if (parsed.isErr()) {
    console.error(`[accounts] invoke-userlist returned unparseable output: ${parsed.error.message}`);
    return fail('Could not read the account list from Invoke.');
  }
  return { ok: true, value: parsed.value };
};

/**
 * Set a new password for the account with the given email. Password strength is validated by Invoke itself.
 *
 * The password is passed on the command line as one `--password=<pw>` argument (the email as `--email=<email>`); the `=` form keeps argparse
 * from reading a value that starts with `-` as an option. It is never logged.
 */
export const setAccountPassword = async (
  installDir: string,
  email: string,
  password: string
): Promise<AccountsResult<null>> => {
  if (!(await hasScript(installDir, 'invoke-usermod'))) {
    return notSupported();
  }
  console.info(`[accounts] invoke-usermod --email=${email} --password=<redacted>`);
  const result = await withResultAsync(() =>
    runCli(installDir, 'invoke-usermod', [`--email=${email}`, `--password=${password}`])
  );
  if (result.isErr()) {
    const failure = result.error as CliFailure;
    const marked = (failure.stdout ?? '').split(/\r?\n/).find((line) => line.trim().startsWith('❌'));
    const raw = failure.killed
      ? TIMEOUT_MESSAGE
      : stripMarker(marked ?? '') || lastLine(failure.stderr) || 'Failed to set the password.';
    // Defensive: never let the password travel back via a message that happens to echo it. Passwords that pass Invoke's
    // strength check are at least 8 characters; shorter ones never reach an error and would only garble the message.
    const message = password.length >= 8 ? raw.split(password).join('***') : raw;
    console.error(`[accounts] invoke-usermod failed: ${message}`);
    return fail(message);
  }
  return { ok: true, value: null };
};

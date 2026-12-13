import { shellEnv, shellEnvSync } from 'shell-env';

import { DEFAULT_ENV } from '@/lib/pty-utils';

const buildEnv = (installDir: string, loginShellEnv: Record<string, string | undefined>): Record<string, string> =>
  ({ ...process.env, INVOKEAI_ROOT: installDir, ...DEFAULT_ENV, ...loginShellEnv }) as Record<string, string>;

/**
 * The environment Invoke runs with. Anything that must act on the same data as the server (e.g. the account CLI tools)
 * has to use this too: the login-shell env can carry `INVOKEAI_ROOT`, `INVOKEAI_DB_URL` or `INVOKEAI_DB_DIR`.
 */
export const getInvokeEnv = (installDir: string): Record<string, string> => buildEnv(installDir, shellEnvSync());

/**
 * Same as `getInvokeEnv`, without blocking the main thread on the login shell (macOS/Linux).
 */
export const getInvokeEnvAsync = async (installDir: string): Promise<Record<string, string>> =>
  buildEnv(installDir, await shellEnv());

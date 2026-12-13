import { finishPendingPtyStops } from '@/lib/pty-utils';
import { ACCOUNT_CLI_TIMEOUT_MS, closeAccountWork, waitForAccountWork } from '@/main/account-queue';

const ACCOUNT_WORK_WAIT_MS = ACCOUNT_CLI_TIMEOUT_MS + 5_000;

/**
 * A child ends within its own timeout, so waiting longer only helps when an operation is stuck before it spawns one
 * (e.g. resolving the login-shell env). The closed queue stops such an operation from spawning later.
 */
const waitForAccountWorkBounded = () =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      console.warn('Account work did not settle in time; quitting anyway');
      resolve();
    }, ACCOUNT_WORK_WAIT_MS);
    void waitForAccountWork().then(() => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * Builds the app's cleanup. The account queue is closed first, so no account CLI child is spawned from here on, and
 * Electron is only let go once the running one has settled (it may be migrating the config or setting a password), or
 * at `ACCOUNT_WORK_WAIT_MS`. The cleanups are all started before that wait, so a launch waiting for account work is
 * cancelled (by the Invoke cleanup) before the queue drains and can never spawn the server.
 */
export function createCleanup(cleanups: Array<() => Promise<void> | void>) {
  return async () => {
    closeAccountWork();
    const results = await Promise.allSettled([
      ...cleanups.map(async (cleanup) => {
        await cleanup();
      }),
      waitForAccountWorkBounded(),
    ]);
    // A manual stop or window close may already have detached a PTY from its manager.
    await finishPendingPtyStops();
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);

    if (errors.length > 0) {
      console.error('Error cleaning up processes:', errors);
    } else {
      console.debug('Successfully cleaned up all processes');
    }
  };
}

// Electron does not await lifecycle listeners. Hold every quit request while
// cleanup is pending, then allow the ordinary quit sequence to run once.
export function createBeforeQuitHandler(cleanup: () => Promise<void>, quit: () => void) {
  let state: 'idle' | 'cleaning' | 'complete' = 'idle';
  return (event: Pick<Electron.Event, 'preventDefault'>) => {
    if (state === 'complete') {
      return;
    }
    event.preventDefault();
    if (state === 'cleaning') {
      return;
    }
    state = 'cleaning';
    void cleanup()
      .catch((error) => console.error('Error during launcher shutdown:', error))
      .finally(() => {
        state = 'complete';
        quit();
      });
  };
}

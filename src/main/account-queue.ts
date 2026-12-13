/**
 * One queue for all account CLI work, across installations. The tools (and the server) migrate an old `invokeai.yaml`
 * and its backup, and two installations or directory aliases can name the same root, so overlapping runs could corrupt
 * them. A failing operation does not block the next one.
 */
let tail: Promise<void> = Promise.resolve();
let pending = 0;

export const runAccountWork = <T>(operation: () => Promise<T>): Promise<T> => {
  pending++;
  const run = tail.then(operation);
  tail = run
    .then(
      () => {},
      () => {}
    )
    .then(() => {
      pending--;
    });
  return run;
};

export const isAccountWorkPending = () => pending > 0;

let isClosed = false;

/**
 * Called once when the launcher quits. No CLI child is spawned from then on: a running operation stops after the child
 * it is waiting for, later ones do not start. Quitting kills no child (one may be migrating the config); each still
 * ends within its own timeout.
 */
export const closeAccountWork = () => {
  isClosed = true;
};

export const isAccountWorkClosed = () => isClosed;

/**
 * Resolves once the work queued so far has finished. Never rejects. Work queued afterwards is not awaited: it is
 * refused while the server is active or once the queue is closed, before any CLI runs.
 */
export const waitForAccountWork = async (): Promise<void> => {
  await tail;
};

let isServerActive = false;

/** While the server starts or runs, account work is refused: it must never overlap the server's config migration. */
export const setServerActive = (value: boolean) => {
  isServerActive = value;
};

export const getIsServerActive = () => isServerActive;

/**
 * Timeout `runCli` passes to `execFile`, which kills the child after it, so no child outlives it. The quit bound in
 * `shutdown.ts` derives from it.
 */
export const ACCOUNT_CLI_TIMEOUT_MS = 30_000;

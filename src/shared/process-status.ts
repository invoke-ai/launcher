import type { InvokeProcessStatus } from '@/shared/types';

/**
 * Whether the Invoke server process is starting, running or shutting down. The UI hides launcher actions while this
 * holds, and the main process refuses account work.
 */
export const getIsInvokeProcessActive = (status: InvokeProcessStatus) => {
  switch (status.type) {
    case 'running':
    case 'starting':
    case 'exiting':
    case 'window-crashed':
      return true;
    default:
      return false;
  }
};

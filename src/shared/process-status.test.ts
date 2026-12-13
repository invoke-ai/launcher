import { describe, expect, it } from 'vitest';

import { getIsInvokeProcessActive } from '@/shared/process-status';
import type { InvokeProcessStatus } from '@/shared/types';

describe('getIsInvokeProcessActive', () => {
  const table: Record<InvokeProcessStatus['type'], boolean> = {
    uninitialized: false,
    starting: true,
    running: true,
    exiting: true,
    'window-crashed': true,
    exited: false,
    error: false,
  };

  it.each(Object.entries(table))('%s -> %s', (type, expected) => {
    expect(getIsInvokeProcessActive({ type } as InvokeProcessStatus)).toBe(expected);
  });
});

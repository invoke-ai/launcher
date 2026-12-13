import { describe, expect, it } from 'vitest';

import type { InvokeAccount, InvokeInstallation } from '@/shared/types';

import type { Action, State } from './state';
import { canSubmit, findListedAccount, initialState, reducer } from './state';

const account = (email: string, extra: Partial<InvokeAccount> = {}): InvokeAccount => ({
  id: email,
  email,
  name: '',
  is_admin: false,
  is_active: true,
  ...extra,
});

const installation: InvokeInstallation = {
  root: '/opt/invoke',
  database: '/opt/invoke/databases/invokeai.db',
  databaseId: 'a'.repeat(64),
  databaseSetBy: null,
  isInstallDir: true,
};

const run = (actions: Action[], from: State = initialState) => actions.reduce(reducer, from);

const loaded = (accounts: InvokeAccount[], session = 1) =>
  run([
    { type: 'open', session },
    { type: 'list-done', session, result: { ok: true, value: { accounts, installation } } },
  ]);

const typed = (state: State, email: string, password = 'Passw0rd1', confirm = password) =>
  run(
    [
      { type: 'edit', field: 'email', value: email },
      { type: 'edit', field: 'password', value: password },
      { type: 'edit', field: 'confirm', value: confirm },
    ],
    state
  );

describe('account password modal state', () => {
  it('prefills the email only when exactly one account exists', () => {
    expect(loaded([account('a@x.io')]).email).toBe('a@x.io');
    expect(loaded([account('a@x.io'), account('b@x.io')]).email).toBe('');
    expect(loaded([]).email).toBe('');
  });

  it('keeps the installation the CLI reported next to the accounts', () => {
    const other = { ...installation, root: '/elsewhere', databaseSetBy: 'INVOKEAI_DB_DIR', isInstallDir: false };
    const state = run([
      { type: 'open', session: 1 },
      { type: 'list-done', session: 1, result: { ok: true, value: { accounts: [], installation: other } } },
    ]);
    expect(state.load).toEqual({ type: 'loaded', accounts: [], installation: other });
  });

  it('shows a target-changed list result as an error with its message', () => {
    const state = run([
      { type: 'open', session: 1 },
      { type: 'list-done', session: 1, result: { ok: false, reason: 'target-changed', message: 'reload' } },
    ]);
    expect(state.load).toEqual({ type: 'error', message: 'reload' });
  });

  it('maps a not-supported list result to its own state, keeping the message', () => {
    const state = run([
      { type: 'open', session: 1 },
      { type: 'list-done', session: 1, result: { ok: false, reason: 'not-supported', message: 'update' } },
    ]);
    expect(state.load).toEqual({ type: 'not-supported', message: 'update' });
  });

  it('allows any typed email, listed or not, and finds listed accounts by their exact trimmed email', () => {
    const state = typed(loaded([account('a@x.io', { is_active: false }), account('b@x.io')]), 'unlisted@x.io');
    expect(canSubmit(state)).toBe(true);
    expect(findListedAccount(state)).toBeUndefined();
    expect(findListedAccount(typed(state, ' a@x.io '))?.is_active).toBe(false);
  });

  it.each([
    ['inactive one first', [account('Admin@x.io', { is_active: false }), account('admin@x.io')]],
    ['inactive one last', [account('admin@x.io'), account('Admin@x.io', { is_active: false })]],
  ])('matches emails differing only in case exactly (%s)', (_name, accounts) => {
    const base = loaded(accounts);
    expect(findListedAccount(typed(base, 'Admin@x.io'))?.is_active).toBe(false);
    expect(findListedAccount(typed(base, 'admin@x.io'))?.is_active).toBe(true);
    expect(findListedAccount(typed(base, 'ADMIN@x.io'))).toBeUndefined();
  });

  it('needs an email, a password and a matching confirmation', () => {
    const base = loaded([account('a@x.io'), account('b@x.io')]);
    expect(canSubmit(typed(base, ''))).toBe(false);
    expect(canSubmit(typed(base, 'a@x.io', ''))).toBe(false);
    expect(canSubmit(typed(base, 'a@x.io', 'Passw0rd1', 'other'))).toBe(false);
    expect(canSubmit(typed(base, 'a@x.io'))).toBe(true);
  });

  describe('while a reset is pending', () => {
    const pending = () =>
      reducer(typed(loaded([account('a@x.io'), account('b@x.io')]), 'a@x.io'), { type: 'save-start', session: 1 });

    it('cannot be submitted again and locks the inputs and the visibility toggle', () => {
      const state = pending();
      expect(canSubmit(state)).toBe(false);
      const edited = run(
        [
          { type: 'edit', field: 'email', value: 'b@x.io' },
          { type: 'edit', field: 'password', value: 'changed' },
          { type: 'toggle-visible' },
        ],
        state
      );
      expect(edited).toEqual(state);
    });

    it('shows its success for the same account and clears the password fields', () => {
      const state = reducer(pending(), { type: 'save-done', session: 1, result: { ok: true, value: null } });
      expect(state).toMatchObject({ email: 'a@x.io', password: '', confirm: '', isSaving: false });
      expect(state.feedback?.type).toBe('success');
    });

    it('keeps the input and shows the error on failure', () => {
      const state = reducer(pending(), {
        type: 'save-done',
        session: 1,
        result: { ok: false, reason: 'error', message: 'No user found' },
      });
      expect(state).toMatchObject({ password: 'Passw0rd1', feedback: { type: 'error', message: 'No user found' } });
    });

    it('ignores the outcome after the dialog was closed and reopened', () => {
      const reopened = run([{ type: 'close' }, { type: 'open', session: 3 }], pending());
      const afterStale = reducer(reopened, { type: 'save-done', session: 1, result: { ok: true, value: null } });
      expect(afterStale).toEqual(reopened);
      expect(afterStale.feedback).toBeNull();
      expect(afterStale.isSaving).toBe(false);
    });

    it('ignores a stale list result after reopening', () => {
      const reopened = run([{ type: 'close' }, { type: 'open', session: 3 }], pending());
      const afterStale = reducer(reopened, {
        type: 'list-done',
        session: 1,
        result: { ok: true, value: { accounts: [account('old@x.io')], installation } },
      });
      expect(afterStale.load).toEqual({ type: 'loading' });
    });
  });

  it('clears everything, including the password, when closed', () => {
    const state = reducer(typed(loaded([account('a@x.io')]), 'a@x.io'), { type: 'close' });
    expect(state).toMatchObject({ email: '', password: '', confirm: '', isPasswordVisible: false, feedback: null });
  });
});

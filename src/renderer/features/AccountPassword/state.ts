import type { AccountsListing, AccountsResult, InvokeAccount, InvokeInstallation } from '@/shared/types';

type LoadState =
  | { type: 'loading' }
  | { type: 'loaded'; accounts: InvokeAccount[]; installation: InvokeInstallation }
  | { type: 'not-supported'; message: string }
  | { type: 'error'; message: string };

type Feedback = { type: 'success' | 'error'; message: string };

export type State = {
  /** Identifies the current open cycle (`CLOSED_SESSION` while closed). Completions of async work from an earlier cycle are ignored. */
  session: number;
  load: LoadState;
  email: string;
  password: string;
  confirm: string;
  isPasswordVisible: boolean;
  isSaving: boolean;
  feedback: Feedback | null;
};

export type Action =
  | { type: 'open'; session: number }
  | { type: 'close' }
  | { type: 'list-done'; session: number; result: AccountsResult<AccountsListing> }
  | { type: 'save-start'; session: number }
  | { type: 'save-done'; session: number; result: AccountsResult<null> }
  | { type: 'edit'; field: 'email' | 'password' | 'confirm'; value: string }
  | { type: 'toggle-visible' };

const GENERIC_ERROR = 'Something went wrong. Please try again.';
export const GENERIC_ERROR_RESULT: AccountsResult<never> = { ok: false, reason: 'error', message: GENERIC_ERROR };

const CLOSED_SESSION = -1;

const fresh = (session: number): State => ({
  session,
  load: { type: 'loading' },
  email: '',
  password: '',
  confirm: '',
  isPasswordVisible: false,
  isSaving: false,
  feedback: null,
});

export const initialState = fresh(CLOSED_SESSION);

export const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case 'open':
      return fresh(action.session);
    case 'close':
      // No open cycle: nothing in flight can match this session any more.
      return fresh(CLOSED_SESSION);
    case 'list-done': {
      if (action.session !== state.session) {
        return state;
      }
      const { result } = action;
      if (result.ok) {
        // With a single account there is nothing to choose.
        const { accounts, installation } = result.value;
        const email = accounts.length === 1 ? accounts[0]!.email : state.email;
        return { ...state, load: { type: 'loaded', accounts, installation }, email };
      }
      return {
        ...state,
        load: { type: result.reason === 'not-supported' ? 'not-supported' : 'error', message: result.message },
      };
    }
    case 'save-start':
      return action.session === state.session ? { ...state, isSaving: true, feedback: null } : state;
    case 'save-done': {
      if (action.session !== state.session) {
        return state;
      }
      if (action.result.ok) {
        return {
          ...state,
          isSaving: false,
          password: '',
          confirm: '',
          feedback: { type: 'success', message: 'Password updated. Use it the next time you sign in.' },
        };
      }
      return { ...state, isSaving: false, feedback: { type: 'error', message: action.result.message } };
    }
    case 'edit':
      // Inputs are locked while a request is in flight, so its outcome always belongs to what is on screen.
      return state.isSaving ? state : { ...state, [action.field]: action.value, feedback: null };
    case 'toggle-visible':
      return state.isSaving ? state : { ...state, isPasswordVisible: !state.isPasswordVisible };
  }
};

export const canSubmit = (state: State): boolean =>
  state.load.type === 'loaded' &&
  !state.isSaving &&
  state.email.trim() !== '' &&
  state.password !== '' &&
  state.password === state.confirm;

/**
 * The listed account the reset will act on. The CLI looks the (trimmed) email up exactly, so this matches exactly too.
 * The list is capped, so the typed email may match none.
 */
export const findListedAccount = (state: State): InvokeAccount | undefined =>
  state.load.type === 'loaded' ? state.load.accounts.find((a) => a.email === state.email.trim()) : undefined;

/**
 * Auth contracts.
 *
 * Screens and providers depend on these types only — never on a specific
 * vendor. Swapping the demo implementation for Supabase, Firebase, or
 * Microsoft Entra External ID means writing one more `AuthService` and changing
 * one line in `AuthProvider`. No screen has to change.
 */

export type AuthUser = {
  id: string;
  email: string;
  displayName: string;
  createdAt: string;
  /**
   * Server-granted, never self-assigned: the row's `is_admin` column, which
   * clients are not permitted to write. Absent means an ordinary account.
   */
  isAdmin?: boolean;
  /**
   * True when an owner has paused this account. Set by the database, never by
   * the device; the app signs out rather than showing a broken half-session.
   */
  blocked?: boolean;
  /** Server-granted Pro window (owner console). ISO timestamp, or null. */
  proUntil?: string | null;
};

export type Session = {
  token: string;
  user: AuthUser;
  /** ISO timestamp. The app treats an expired session as signed out. */
  expiresAt: string;
};

export type SignUpOutcome = 'signed-in' | 'code-sent' | 'failed';

export type SignUpInput = {
  displayName: string;
  email: string;
  password: string;
};

export type SignInInput = {
  email: string;
  password: string;
};

export type ResetPasswordInput = {
  /** Token taken from the link in the reset email. */
  token: string;
  password: string;
};

export type AuthErrorCode =
  | 'invalid-credentials'
  | 'email-in-use'
  | 'weak-password'
  | 'invalid-email'
  | 'invalid-token'
  | 'invalid-code'
  | 'email-confirmation-required'
  | 'network'
  | 'unknown';

export class AuthError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

export type SignInCodeInput = {
  email: string;
  /** The six-to-eight digit code from the email. */
  code: string;
};

export interface AuthService {
  /** Creates an account and returns a live session. */
  signUp(input: SignUpInput): Promise<Session>;
  /** Confirms a new account with the code emailed by `signUp`. */
  completeSignUp(input: SignInCodeInput): Promise<Session>;
  /** Emails a new code for an account that has not confirmed yet. */
  resendSignUpCode(email: string): Promise<void>;
  /**
   * Sign-in is two steps, and the second is what proves the email address:
   *  1. `beginSignIn` checks the password and emails a one-time code to the
   *     address on the account. No session is kept after this step.
   *  2. `completeSignIn` verifies that code and only then creates the session.
   * Every sign-in therefore reaches the owner's inbox.
   */
  beginSignIn(input: SignInInput): Promise<void>;
  completeSignIn(input: SignInCodeInput): Promise<Session>;
  /** Google, through the browser. Resolves null when the person cancels. */
  signInWithGoogle(): Promise<Session | null>;
  signOut(): Promise<void>;
  /** Reads a persisted session. Returns null when absent, expired, or corrupt. */
  restore(): Promise<Session | null>;
  /** Always resolves, whether or not the address exists (no account enumeration). */
  requestPasswordReset(email: string): Promise<void>;
  /** Consumes a reset token and sets a new password. Revokes every existing session. */
  resetPassword(input: ResetPasswordInput): Promise<void>;
  /**
   * Deletes the signed-in account and everything that belongs to it.
   *
   * No identifier is passed: an implementation may only ever delete the
   * account the current session belongs to, which is what stops this from
   * becoming a way to delete somebody else's.
   */
  deleteAccount(): Promise<void>;
}

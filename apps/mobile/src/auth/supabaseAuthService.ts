/**
 * Production `AuthService`, backed by Supabase.
 *
 * Selected whenever the two environment variables are present. Screens never
 * import this file; they use `useAuth()`, so swapping the backing service
 * changes nothing above this layer.
 *
 * What Supabase owns, and why that is safe:
 *  - Passwords are hashed by GoTrue (bcrypt) and never reach us.
 *  - Sessions are JWTs refreshed in the background; the refresh token lives in
 *    the iOS Keychain / Android Keystore through `supabaseClient.ts`.
 *  - Row access is enforced by RLS policies on the server, not by the client.
 */

import type {
  AuthError as SupabaseAuthError,
  Session as SupabaseSession,
  SupabaseClient,
  User,
} from '@supabase/supabase-js';

import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';

import { getSupabaseClient } from './supabaseClient';
import {
  AuthError,
  type AuthService,
  type AuthUser,
  type ResetPasswordInput,
  type Session,
  type SignInCodeInput,
  type SignInInput,
  type SignUpInput,
} from './types';

/** Where Supabase should send someone after they tap a reset link. */
export const RESET_REDIRECT_URL = 'shaikhs://reset-password';

type SupabaseError = SupabaseAuthError | null;

function displayNameOf(user: User): string {
  const fromMetadata = user.user_metadata?.display_name;
  if (typeof fromMetadata === 'string' && fromMetadata.trim().length > 0) {
    return fromMetadata.trim();
  }

  // Rows created before the metadata convention existed, or OAuth sign-ups.
  const email = user.email ?? '';
  return email.includes('@') ? email.slice(0, email.indexOf('@')) : 'Friend';
}

/**
 * Adds the one piece of authorisation the database owns rather than the token:
 * whether this account is the project owner.
 *
 * It is read from `profiles`, where clients have no permission to write the
 * column, so a build cannot talk itself into being an admin. A failed read is
 * treated as "no" — the safe direction.
 */
async function withRole(client: SupabaseClient, user: User): Promise<AuthUser> {
  const base = toAuthUser(user);

  try {
    const { data, error } = await client
      .from('profiles')
      .select('is_admin, is_blocked, pro_until')
      .eq('id', user.id)
      .maybeSingle();

    if (error || !data) return base;

    const row = data as {
      is_admin?: boolean | null;
      is_blocked?: boolean | null;
      pro_until?: string | null;
    };

    return {
      ...base,
      isAdmin: row.is_admin === true,
      blocked: row.is_blocked === true,
      proUntil: row.pro_until ?? null,
    };
  } catch {
    return base;
  }
}

/**
 * Tells a rejected session apart from a server we could not reach.
 *
 * The difference matters: `getUser()` fails both ways, and treating the second
 * as the first signs people out whenever their train enters a tunnel. Only an
 * explicit rejection (401/403/404, or an invalid/expired token) clears the
 * stored session; a transport failure keeps it and fails closed on roles.
 */
function isRejectedSession(error: unknown): boolean {
  const shaped = error as { status?: number; name?: string; message?: string } | null;
  if (!shaped) return false;

  if (shaped.name === 'AuthRetryableFetchError') return false;
  if (shaped.status === 0) return false;
  if (shaped.status === 401 || shaped.status === 403 || shaped.status === 404) return true;

  const message = shaped.message ?? '';
  if (/network|fetch|offline|timeout|timed out/i.test(message)) return false;

  return /invalid|expired|not found|jwt|token|session/i.test(message);
}

function toAuthUser(user: User): AuthUser {
  return {
    id: user.id,
    email: user.email ?? '',
    displayName: displayNameOf(user),
    createdAt: user.created_at ?? new Date().toISOString(),
  };
}

/**
 * Maps Supabase's error messages onto the app's contract.
 *
 * Supabase speaks in `code`/`message` pairs with its own vocabulary; the UI
 * expects our `AuthErrorCode` and copy that matches the rest of the app.
 */
function toAuthError(error: SupabaseError): AuthError {
  if (!error) return new AuthError('unknown', 'Something went wrong. Try again.');

  const code = (error.code ?? '').toLowerCase();
  const message = error.message ?? '';

  if (code === 'invalid_credentials' || /invalid login credentials/i.test(message)) {
    return new AuthError('invalid-credentials', 'Email or password is incorrect.');
  }
  if (code === 'email_exists' || /already registered|already exists/i.test(message)) {
    return new AuthError('email-in-use', 'An account already uses that email.');
  }
  if (code === 'weak_password' || /password should be at least/i.test(message)) {
    return new AuthError('weak-password', 'Use at least 8 characters.');
  }
  if (code === 'email_address_invalid' || code === 'validation_failed') {
    return new AuthError('invalid-email', 'That email address does not look right.');
  }
  if (code === 'over_email_send_rate_limit' || code === 'over_request_rate_limit') {
    return new AuthError('unknown', 'Too many attempts. Wait a minute and try again.');
  }
  if (code === 'session_not_found' || code === 'refresh_token_not_found') {
    return new AuthError('unknown', 'Your session has expired. Sign in again.');
  }
  if (/network|fetch|failed to fetch/i.test(message)) {
    return new AuthError('network', 'Cannot reach the server. Check your connection.');
  }

  return new AuthError('unknown', message || 'Something went wrong. Try again.');
}

async function toSession(
  client: SupabaseClient,
  session: SupabaseSession,
): Promise<Session> {
  return {
    token: session.access_token,
    user: await withRole(client, session.user),
    expiresAt: new Date((session.expires_at ?? 0) * 1000).toISOString(),
  };
}

export const supabaseAuthService: AuthService = {
  async signUp(input: SignUpInput): Promise<Session> {
    const { data, error } = await getSupabaseClient().auth.signUp({
      email: input.email.trim().toLowerCase(),
      password: input.password,
      options: {
        // Read back by the database trigger that creates the profile row.
        data: { display_name: input.displayName.trim() },
      },
    });

    if (error) throw toAuthError(error);

    if (!data.session) {
      // Happens only when "Confirm email" is enabled in the Supabase project.
      throw new AuthError(
        'email-confirmation-required',
        'Check your inbox and confirm your email address, then sign in.',
      );
    }

    return toSession(getSupabaseClient(), data.session);
  },

  async beginSignIn(input: SignInInput): Promise<void> {
    const client = getSupabaseClient();
    const email = input.email.trim().toLowerCase();

    // Step 1 proves the password. The session it creates is dropped at once:
    // nothing is kept until the emailed code is verified in step 2.
    const { error: passwordError } = await client.auth.signInWithPassword({
      email,
      password: input.password,
    });
    if (passwordError) throw toAuthError(passwordError);
    await client.auth.signOut({ scope: 'local' }).catch(() => undefined);

    // Step 2 mails a one-time code to the address on the account. This is the
    // proof of email ownership that every sign-in goes through.
    const { error: codeError } = await client.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: false },
    });
    if (codeError) throw toAuthError(codeError);
  },

  async completeSignUp(input: SignInCodeInput): Promise<Session> {
    const client = getSupabaseClient();

    const { data, error } = await client.auth.verifyOtp({
      email: input.email.trim().toLowerCase(),
      token: input.code.trim(),
      type: 'signup',
    });

    if (error || !data.session) {
      if (error && /network|fetch/i.test(error.message ?? '')) throw toAuthError(error);
      throw new AuthError('invalid-code', 'That code is not right or has expired. Ask for a new one.');
    }

    return toSession(client, data.session);
  },

  async resendSignUpCode(email: string): Promise<void> {
    const { error } = await getSupabaseClient().auth.resend({
      type: 'signup',
      email: email.trim().toLowerCase(),
    });
    if (error) throw toAuthError(error);
  },

  async completeSignIn(input: SignInCodeInput): Promise<Session> {
    const client = getSupabaseClient();

    const { data, error } = await client.auth.verifyOtp({
      email: input.email.trim().toLowerCase(),
      token: input.code.trim(),
      type: 'email',
    });

    if (error || !data.session) {
      if (error && /network|fetch/i.test(error.message ?? '')) throw toAuthError(error);
      throw new AuthError('invalid-code', 'That code is not right or has expired. Ask for a new one.');
    }

    return toSession(client, data.session);
  },

  async signInWithGoogle(): Promise<Session | null> {
    const client = getSupabaseClient();

    // The return address must be allow-listed in Supabase
    // (Authentication > URL Configuration > Redirect URLs: shaikhs://**).
    const redirectTo = Linking.createURL('auth/callback');

    const { data, error } = await client.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo, skipBrowserRedirect: true },
    });
    if (error || !data.url) throw toAuthError(error);

    const result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
    // Cancelling the browser is a choice, not a failure.
    if (result.type !== 'success') return null;

    const returned = new URL(result.url);
    const failure = returned.searchParams.get('error_description') ?? returned.searchParams.get('error');
    if (failure) throw new AuthError('unknown', 'Google sign-in did not finish. Try again.');

    const code = returned.searchParams.get('code');
    if (!code) throw new AuthError('unknown', 'Google sign-in did not finish. Try again.');

    const { data: exchanged, error: exchangeError } = await client.auth.exchangeCodeForSession(code);
    if (exchangeError || !exchanged.session) throw toAuthError(exchangeError);

    return toSession(client, exchanged.session);
  },

  async signOut(): Promise<void> {
    try {
      // scope 'local' also clears the stored session even when the refresh
      // token has already expired, so a sign-out can never leave the app stuck.
      await getSupabaseClient().auth.signOut({ scope: 'local' });
    } catch {
      // Never trap someone in the app because a network call failed.
    }
  },

  async restore(): Promise<Session | null> {
    const client = getSupabaseClient();

    // Reads the persisted session and refreshes it if it is close to expiry.
    const { data, error } = await client.auth.getSession();
    if (error) return null;
    if (!data.session) return null;

    // Confirm with the server that the account still exists and the token is
    // valid; a revoked or stale token returns an error here.
    const { data: userData, error: userError } = await client.auth.getUser();

    if (userError || !userData.user) {
      if (!isRejectedSession(userError)) {
        // Offline, or the server is briefly unreachable. Keep the session the
        // device already has, with no role: failing closed is safer than a
        // sign-out that looks like the account was deleted.
        return {
          token: data.session.access_token,
          user: toAuthUser(data.session.user),
          expiresAt: new Date((data.session.expires_at ?? 0) * 1000).toISOString(),
        };
      }

      await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
      return null;
    }

    return {
      token: data.session.access_token,
      user: await withRole(client, userData.user),
      expiresAt: new Date((data.session.expires_at ?? 0) * 1000).toISOString(),
    };
  },

  async deleteAccount(): Promise<void> {
    const client = getSupabaseClient();

    // A SECURITY DEFINER function with no parameters, so the only row it can
    // delete is the one belonging to auth.uid(). The profile row cascades.
    const { error } = await client.rpc('delete_my_account');

    if (error) {
      if (/not_signed_in/i.test(error.message ?? '')) {
        throw new AuthError('unknown', 'You are already signed out. Sign in and try again.');
      }
      if (/no_such_account/i.test(error.message ?? '')) {
        // Deleted elsewhere — the outcome the person asked for.
        await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
        return;
      }
      // Not an auth error: this is a database function refusing or failing.
      throw new AuthError(
        'unknown',
        /network|fetch/i.test(error.message ?? '')
          ? 'Cannot reach the server. Check your connection and try again.'
          : 'The account could not be deleted. Nothing was removed — try again.',
      );
    }

    // The token now belongs to an account that no longer exists; remove it
    // from this device instead of leaving a session that fails every request.
    await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
  },

  async requestPasswordReset(email: string): Promise<void> {
    const { error } = await getSupabaseClient().auth.resetPasswordForEmail(
      email.trim().toLowerCase(),
      { redirectTo: RESET_REDIRECT_URL },
    );

    // "User not found" must not surface: that would tell a stranger which
    // addresses have accounts.
    if (error && !/not found/i.test(error.message ?? '')) {
      throw toAuthError(error);
    }
  },

  async resetPassword(input: ResetPasswordInput): Promise<void> {
    const client = getSupabaseClient();

    // The emailed link carries a one-time credential, and Supabase has two
    // shapes for it depending on how the template is written and which auth
    // flow the project uses:
    //   token_hash=…  — verified with verifyOtp (our recommendation)
    //   code=…        — a PKCE code, exchanged for a session
    // Try the first, fall back to the second, so either template works.
    const { error: verifyError } = await client.auth.verifyOtp({
      token_hash: input.token,
      type: 'recovery',
    });

    let authorised = !verifyError;

    if (!authorised) {
      const { error: exchangeError } = await client.auth.exchangeCodeForSession(input.token);
      authorised = !exchangeError;
    }

    if (!authorised) {
      throw new AuthError(
        'invalid-token',
        'That reset link is invalid or has expired. Request a new one.',
      );
    }

    const { error: updateError } = await client.auth.updateUser({ password: input.password });

    if (updateError) {
      if ((updateError.code ?? '') === 'weak_password') {
        throw new AuthError('weak-password', 'Use at least 8 characters.');
      }
      throw toAuthError(updateError);
    }

    // Every other device keeps its session; sign this one out so the person
    // signs in with the password they just chose.
    await client.auth.signOut({ scope: 'local' }).catch(() => undefined);
  },
};

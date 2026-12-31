/**
 * Contract tests for the Supabase auth service.
 *
 * The Supabase client is replaced with a stub, so these assert the mapping the
 * rest of the app depends on: which SDK calls happen, what error messages come
 * out, and what the session looks like — without touching the network.
 */

import { supabaseAuthService } from '@/auth/supabaseAuthService';
import { AuthError } from '@/auth/types';

const mockStore = new Map<string, string>();

jest.mock('@/lib/storage', () => ({
  storage: {
    get: async (key: string) => mockStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      mockStore.set(key, value);
    },
    remove: async (key: string) => {
      mockStore.delete(key);
    },
  },
}));

jest.mock('expo-linking', () => ({
  createURL: (path: string) => `shaikhs://${path}`,
}));

const mockRpc = jest.fn();

const mockAuth = {
  signUp: jest.fn(),
  signInWithPassword: jest.fn(),
  signInWithOtp: jest.fn(),
  signInWithOAuth: jest.fn(),
  signOut: jest.fn(),
  getSession: jest.fn(),
  getUser: jest.fn(),
  resetPasswordForEmail: jest.fn(),
  verifyOtp: jest.fn(),
  resend: jest.fn(),
  exchangeCodeForSession: jest.fn(),
  updateUser: jest.fn(),
};

jest.mock('@/auth/supabaseClient', () => ({
  isSupabaseConfigured: () => true,
  getSupabaseClient: () => ({ auth: mockAuth, rpc: mockRpc }),
  resetSupabaseClient: () => undefined,
  supabaseUrl: () => 'https://project.supabase.co',
  supabaseAnonKey: () => 'publishable-key',
}));

const USER = {
  id: '0b6f0c1e-8f0e-4f0e-9a55-2a3f2d9c1b77',
  email: 'waquar@example.com',
  created_at: '2026-10-20T10:00:00.000Z',
  user_metadata: { display_name: 'Waquar' },
};

const SESSION = {
  access_token: 'access-token',
  refresh_token: 'refresh-token',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: USER,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
});

describe('signUp', () => {
  it('passes the display name as metadata and returns a session', async () => {
    mockAuth.signUp.mockResolvedValue({ data: { session: SESSION }, error: null });

    const session = await supabaseAuthService.signUp({
      displayName: '  Waquar ',
      email: ' Waquar@Example.com ',
      password: 'shaikhs2026',
    });

    expect(mockAuth.signUp).toHaveBeenCalledWith({
      email: 'waquar@example.com',
      password: 'shaikhs2026',
      options: { data: { display_name: 'Waquar' } },
    });
    expect(session.token).toBe('access-token');
    expect(session.user.displayName).toBe('Waquar');
    expect(Date.parse(session.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('asks the person to confirm when no session comes back', async () => {
    mockAuth.signUp.mockResolvedValue({ data: { session: null }, error: null });

    await expect(
      supabaseAuthService.signUp({
        displayName: 'Waquar',
        email: 'waquar@example.com',
        password: 'shaikhs2026',
      }),
    ).rejects.toMatchObject({ code: 'email-confirmation-required' });
  });

  it('reports a taken email', async () => {
    mockAuth.signUp.mockResolvedValue({
      data: { session: null },
      error: { code: 'user_already_exists', message: 'User already registered' },
    });

    await expect(
      supabaseAuthService.signUp({
        displayName: 'Waquar',
        email: 'waquar@example.com',
        password: 'shaikhs2026',
      }),
    ).rejects.toMatchObject({ code: 'email-in-use' });
  });
});

describe('sign-in, step 1: password, then an emailed code', () => {
  it('checks the password, drops the session, and emails a code', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({ data: { session: SESSION }, error: null });
    mockAuth.signOut.mockResolvedValue({ error: null });
    mockAuth.signInWithOtp.mockResolvedValue({ data: {}, error: null });

    await supabaseAuthService.beginSignIn({
      email: 'Waquar@Example.com',
      password: 'shaikhs2026',
    });

    expect(mockAuth.signInWithPassword).toHaveBeenCalledWith({
      email: 'waquar@example.com',
      password: 'shaikhs2026',
    });
    // Nothing is kept until the code is verified.
    expect(mockAuth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(mockAuth.signInWithOtp).toHaveBeenCalledWith({
      email: 'waquar@example.com',
      options: { shouldCreateUser: false },
    });
  });

  it('never sends a code when the password is wrong', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({
      data: { session: null },
      error: { code: 'invalid_credentials', message: 'Invalid login credentials' },
    });
    mockAuth.signInWithOtp.mockClear();

    await expect(
      supabaseAuthService.beginSignIn({ email: 'waquar@example.com', password: 'wrongpass1' }),
    ).rejects.toEqual(
      expect.objectContaining<Partial<AuthError>>({
        code: 'invalid-credentials',
        message: 'Email or password is incorrect.',
      }),
    );
    expect(mockAuth.signInWithOtp).not.toHaveBeenCalled();
  });

  it('maps rate limiting to something a person can act on', async () => {
    mockAuth.signInWithPassword.mockResolvedValue({ data: { session: SESSION }, error: null });
    mockAuth.signOut.mockResolvedValue({ error: null });
    mockAuth.signInWithOtp.mockResolvedValue({
      data: null,
      error: { code: 'over_email_send_rate_limit', message: 'Email rate limit exceeded' },
    });

    await expect(
      supabaseAuthService.beginSignIn({ email: 'waquar@example.com', password: 'shaikhs2026' }),
    ).rejects.toMatchObject({
      code: 'unknown',
      message: 'Too many attempts. Wait a minute and try again.',
    });
  });
});

describe('sign-in, step 2: the emailed code creates the session', () => {
  it('verifies the code and returns a session', async () => {
    mockAuth.verifyOtp.mockResolvedValue({ data: { session: SESSION }, error: null });

    const session = await supabaseAuthService.completeSignIn({
      email: 'Waquar@Example.com',
      code: ' 123456 ',
    });

    expect(mockAuth.verifyOtp).toHaveBeenCalledWith({
      email: 'waquar@example.com',
      token: '123456',
      type: 'email',
    });
    expect(session.user.email).toBe('waquar@example.com');
  });

  it('rejects a wrong or expired code with a message that says what to do', async () => {
    mockAuth.verifyOtp.mockResolvedValue({
      data: { session: null },
      error: { code: 'otp_expired', message: 'Token has expired or is invalid' },
    });

    await expect(
      supabaseAuthService.completeSignIn({ email: 'waquar@example.com', code: '000000' }),
    ).rejects.toMatchObject({
      code: 'invalid-code',
      message: 'That code is not right or has expired. Ask for a new one.',
    });
  });
});

describe('Continue with Google', () => {
  it('returns null, not an error, when the person cancels the browser', async () => {
    mockAuth.signInWithOAuth.mockResolvedValue({
      data: { url: 'https://project.supabase.co/auth/v1/authorize?provider=google' },
      error: null,
    });
    const WebBrowser = require('expo-web-browser');
    jest.spyOn(WebBrowser, 'openAuthSessionAsync').mockResolvedValue({ type: 'cancel' });

    await expect(supabaseAuthService.signInWithGoogle()).resolves.toBeNull();
    expect(mockAuth.signInWithOAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'google',
        options: expect.objectContaining({ skipBrowserRedirect: true }),
      }),
    );
  });
});

describe('sign-up confirms with the emailed code', () => {
  it('verifies the sign-up code and returns a session', async () => {
    mockAuth.verifyOtp.mockResolvedValue({ data: { session: SESSION }, error: null });

    const session = await supabaseAuthService.completeSignUp({
      email: 'Waquar@Example.com',
      code: '12345678',
    });

    expect(mockAuth.verifyOtp).toHaveBeenCalledWith({
      email: 'waquar@example.com',
      token: '12345678',
      type: 'signup',
    });
    expect(session.user.email).toBe('waquar@example.com');
  });

  it('rejects a wrong code with the shared copy', async () => {
    mockAuth.verifyOtp.mockResolvedValue({
      data: { session: null },
      error: { code: 'otp_expired', message: 'Token has expired or is invalid' },
    });

    await expect(
      supabaseAuthService.completeSignUp({ email: 'waquar@example.com', code: '000000' }),
    ).rejects.toMatchObject({ code: 'invalid-code' });
  });

  it('asks Supabase to send a new sign-up code', async () => {
    mockAuth.resend.mockResolvedValue({ data: {}, error: null });

    await supabaseAuthService.resendSignUpCode(' Waquar@Example.com ');

    expect(mockAuth.resend).toHaveBeenCalledWith({
      type: 'signup',
      email: 'waquar@example.com',
    });
  });
});


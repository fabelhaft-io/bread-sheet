import {
  EMAIL_ALREADY_REGISTERED_MESSAGE,
  isEmailAlreadyRegistered,
  isValidEmail,
  signIn,
  signUp,
  signOut,
  SIGN_OUT_FAILED_MESSAGE,
  SIGN_OUT_OFFLINE_MESSAGE,
  signInAsGuest,
  upgradeAccount,
} from './index';
import { supabase } from '@/lib/supabase';
import { clearAllCaches } from '@/lib/offline/store';

const TEST_REDIRECT_URL = 'http://localhost:3000/auth/callback';

beforeAll(() => {
  process.env.EXPO_PUBLIC_AUTH_REDIRECT_URL = TEST_REDIRECT_URL;
});

afterAll(() => {
  delete process.env.EXPO_PUBLIC_AUTH_REDIRECT_URL;
});

jest.mock('@/lib/supabase', () => ({
  supabase: {
    auth: {
      signInWithPassword: jest.fn(),
      signInAnonymously: jest.fn(),
      signUp: jest.fn(),
      updateUser: jest.fn(),
      signOut: jest.fn(),
      getSession: jest.fn(),
    },
  },
}));

jest.mock('@/lib/offline/store', () => ({
  clearAllCaches: jest.fn().mockResolvedValue(undefined),
}));

const mockAuth = supabase.auth as jest.Mocked<typeof supabase.auth>;

describe('isValidEmail', () => {
  it('accepts a standard email address', () => {
    expect(isValidEmail('user@example.com')).toBe(true);
  });

  it('accepts email with subdomain and plus-addressing', () => {
    expect(isValidEmail('test.name+tag@mail.domain.co.uk')).toBe(true);
  });

  it('rejects a plain string with no @ or domain', () => {
    expect(isValidEmail('notanemail')).toBe(false);
  });

  it('rejects an address with no local part', () => {
    expect(isValidEmail('@nodomain.com')).toBe(false);
  });

  it('rejects an address with no domain after @', () => {
    expect(isValidEmail('user@')).toBe(false);
  });

  it('rejects an empty string', () => {
    expect(isValidEmail('')).toBe(false);
  });
});

describe('signIn', () => {
  it('delegates to supabase.auth.signInWithPassword with the correct credentials', async () => {
    (mockAuth.signInWithPassword as jest.Mock).mockResolvedValue({ data: {}, error: null });
    await signIn('a@b.com', 'secret');
    expect(mockAuth.signInWithPassword).toHaveBeenCalledWith({ email: 'a@b.com', password: 'secret' });
  });
});

describe('signUp', () => {
  it('delegates to supabase.auth.signUp with credentials and emailRedirectTo', async () => {
    (mockAuth.signUp as jest.Mock).mockResolvedValue({ data: {}, error: null });
    await signUp('a@b.com', 'secret');
    expect(mockAuth.signUp).toHaveBeenCalledWith({
      email: 'a@b.com',
      password: 'secret',
      options: { emailRedirectTo: TEST_REDIRECT_URL },
    });
  });
});

describe('signInAsGuest', () => {
  it('delegates to supabase.auth.signInAnonymously', async () => {
    (mockAuth.signInAnonymously as jest.Mock).mockResolvedValue({ data: {}, error: null });
    await signInAsGuest();
    expect(mockAuth.signInAnonymously).toHaveBeenCalled();
  });
});

describe('upgradeAccount', () => {
  it('delegates to supabase.auth.updateUser with credentials and emailRedirectTo', async () => {
    (mockAuth.updateUser as jest.Mock).mockResolvedValue({ data: {}, error: null });
    await upgradeAccount('a@b.com', 'newpass');
    expect(mockAuth.updateUser).toHaveBeenCalledWith(
      { email: 'a@b.com', password: 'newpass' },
      { emailRedirectTo: TEST_REDIRECT_URL },
    );
  });
});

describe('signOut', () => {
  it('delegates to supabase.auth.signOut', async () => {
    (mockAuth.signOut as jest.Mock).mockResolvedValue({ error: null });
    await signOut();
    expect(mockAuth.signOut).toHaveBeenCalled();
  });

  // P8-001: the persisted session and every user-namespaced cache must go
  // together, or the next account on this device inherits the previous one's
  // ratings, recents and pending outbox.
  it('clears all user-namespaced caches', async () => {
    (mockAuth.signOut as jest.Mock).mockResolvedValue({ error: null });
    await signOut();
    expect(clearAllCaches).toHaveBeenCalled();
  });
});

describe('isEmailAlreadyRegistered (P8-003)', () => {
  it('recognises the Supabase error codes', () => {
    expect(isEmailAlreadyRegistered({ code: 'email_exists' })).toBe(true);
    expect(isEmailAlreadyRegistered({ code: 'user_already_exists' })).toBe(true);
  });

  it('falls back to matching the message text', () => {
    expect(isEmailAlreadyRegistered({ message: 'A user with this email address has already been registered' })).toBe(true);
  });

  it('does not misclassify unrelated failures', () => {
    expect(isEmailAlreadyRegistered({ code: 'weak_password', message: 'Password too short' })).toBe(false);
    expect(isEmailAlreadyRegistered(null)).toBe(false);
  });

  it('offers copy that tells the user what to do next', () => {
    expect(EMAIL_ALREADY_REGISTERED_MESSAGE).toMatch(/sign in/i);
  });
});

describe('signOut when Supabase reports an error (P9-016)', () => {
  const session = { user: { id: 'u1' } };
  const offlineError = { name: 'AuthRetryableFetchError', status: 0, message: 'Failed to fetch' };

  beforeEach(() => (clearAllCaches as jest.Mock).mockClear());

  it('keeps the saved data, unsent ratings included, while still signed in', async () => {
    (mockAuth.signOut as jest.Mock).mockResolvedValue({ error: offlineError });
    (mockAuth.getSession as jest.Mock).mockResolvedValue({ data: { session }, error: null });
    await expect(signOut()).resolves.toEqual({ error: { message: SIGN_OUT_OFFLINE_MESSAGE } });
    expect(clearAllCaches).not.toHaveBeenCalled();
  });

  it('does not blame the connection when the server failed', async () => {
    (mockAuth.signOut as jest.Mock).mockResolvedValue({ error: { ...offlineError, status: 503 } });
    (mockAuth.getSession as jest.Mock).mockResolvedValue({ data: { session }, error: null });
    await expect(signOut()).resolves.toEqual({ error: { message: SIGN_OUT_FAILED_MESSAGE } });
    expect(clearAllCaches).not.toHaveBeenCalled();
  });

  it('keeps the data when it cannot tell whether the session ended', async () => {
    (mockAuth.signOut as jest.Mock).mockResolvedValue({ error: offlineError });
    (mockAuth.getSession as jest.Mock).mockResolvedValue({ data: { session: null }, error: offlineError });
    expect((await signOut()).error).not.toBeNull();
    expect(clearAllCaches).not.toHaveBeenCalled();
  });

  it('still clears everything when the session is gone despite the error', async () => {
    (mockAuth.signOut as jest.Mock).mockResolvedValue({ error: { name: 'AuthApiError', status: 500, message: 'x' } });
    (mockAuth.getSession as jest.Mock).mockResolvedValue({ data: { session: null }, error: null });
    await expect(signOut()).resolves.toEqual({ error: null });
    expect(clearAllCaches).toHaveBeenCalledTimes(1);
  });
});

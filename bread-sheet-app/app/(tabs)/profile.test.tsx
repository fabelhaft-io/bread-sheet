import React from 'react';
import { Alert, Platform } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';

import { signOut } from '@/features/auth';

import ProfileScreen from './profile';

/**
 * TICKET-P6-003 — "Manage Categories" is reachable from the profile tab for
 * both registered and anonymous users, since categories are `requireAuth`
 * only (not `requireRegistered`).
 */

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
const mockUseSession = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
}));

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

jest.mock('@/features/auth', () => ({
  signOut: jest.fn().mockResolvedValue({ error: null }),
}));

describe('ProfileScreen — Manage Categories entry point (TICKET-P6-003)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('routes to the manage-categories screen for a registered user', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', email: 'a@b.com', is_anonymous: false } },
      isAnonymous: false,
    });
    const { findByText } = await render(<ProfileScreen />);
    await fireEvent.press(await findByText('Manage Categories'));
    expect(mockRouter.push).toHaveBeenCalledWith('/(app)/manage-categories');
  });

  it('is also offered to an anonymous (guest) user', async () => {
    mockUseSession.mockReturnValue({
      session: { user: { id: 'guest', is_anonymous: true } },
      isAnonymous: true,
    });
    const { findByText } = await render(<ProfileScreen />);
    await fireEvent.press(await findByText('Manage Categories'));
    expect(mockRouter.push).toHaveBeenCalledWith('/(app)/manage-categories');
  });
});

describe('ProfileScreen — a sign-out that fails says so (P9-016)', () => {
  const message = "You're still signed in.";
  const os = Platform.OS;

  beforeEach(() => {
    jest.clearAllMocks();
    (signOut as jest.Mock).mockResolvedValue({ error: { message } });
    mockUseSession.mockReturnValue({
      session: { user: { id: 'u1', email: 'a@b.com', is_anonymous: false } },
      isAnonymous: false,
    });
  });

  afterEach(() => {
    Platform.OS = os;
    jest.restoreAllMocks();
  });

  it('in an alert on native', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const { findByText } = await render(<ProfileScreen />);
    await fireEvent.press(await findByText('Sign Out'));
    const confirm = alert.mock.calls[0][2]?.find((b) => b.style === 'destructive');
    await act(async () => confirm?.onPress?.());
    expect(alert).toHaveBeenLastCalledWith('Not signed out', message);
  });

  it('in a browser dialog on web, where Alert does nothing', async () => {
    Platform.OS = 'web';
    const webAlert = jest.fn();
    Object.assign(window, { confirm: () => true, alert: webAlert });
    const { findByText } = await render(<ProfileScreen />);
    await fireEvent.press(await findByText('Sign Out'));
    await act(async () => {});
    expect(webAlert).toHaveBeenCalledWith(message);
  });
});

describe('ProfileScreen — guest wording (P9-015)', () => {
  it('says where a guest can reach their ratings, not that they are stored only locally', async () => {
    mockUseSession.mockReturnValue({ session: { user: { id: 'guest', is_anonymous: true } }, isAnonymous: true });
    const { findByText, queryByText } = await render(<ProfileScreen />);
    await findByText(/Your ratings can only be reached from this phone/);
    expect(queryByText(/local only/i)).toBeNull();
  });
});

import React from 'react';
import { BackHandler } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { ApiError, NetworkError } from '@/lib/api';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';
import { invalidateMyGroups } from '@/hooks/use-my-groups';
import { groupsCache } from '@/lib/offline/caches';
import type { GroupSummary } from '@/features/groups/types';

import GroupsScreen from './groups';

/**
 * TICKET-P6-002 Slice B — the Groups tab: list, create, join, the
 * display-name detour (proactive and the defensive 409 fallback), offline
 * reads, and error-code mapping.
 */

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), setParams: jest.fn() };
const mockUseSession = jest.fn();
const mockReportOffline = jest.fn();

const mockFocus = new Set<() => unknown>();

jest.mock('expo-router', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react');
  return {
    useRouter: () => mockRouter,
    // Like the real one: runs on focus and whenever the callback changes.
    // `mockFocus` holds the latest callbacks, to focus the screen again.
    useFocusEffect: (cb: () => unknown) =>
      React.useEffect(() => {
        mockFocus.add(cb);
        const cleanup = cb();
        return () => {
          mockFocus.delete(cb);
          if (typeof cleanup === 'function') cleanup();
        };
      }, [cb]),
  };
});

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

jest.mock('@/hooks/use-outbox', () => ({
  useOutbox: () => ({ reportOffline: mockReportOffline }),
}));

jest.mock('@/lib/api');

jest.mock('expo-file-system/legacy', () => {
  const files = new Map<string, string>();
  return {
    __files: files,
    documentDirectory: 'file:///documents/',
    getInfoAsync: jest.fn(async (uri: string) => ({ exists: files.has(uri) })),
    readAsStringAsync: jest.fn(async (uri: string) => {
      const value = files.get(uri);
      if (value === undefined) throw new Error(`ENOENT: ${uri}`);
      return value;
    }),
    writeAsStringAsync: jest.fn(async (uri: string, contents: string) => {
      files.set(uri, contents);
    }),
    deleteAsync: jest.fn(async (uri: string) => {
      for (const key of [...files.keys()]) if (key.startsWith(uri)) files.delete(key);
    }),
    makeDirectoryAsync: jest.fn(async () => {}),
    readDirectoryAsync: jest.fn(async () => []),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const files = (require('expo-file-system/legacy') as { __files: Map<string, string> }).__files;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { api } = require('@/lib/api');
const mockApiGet = api.get as jest.Mock;
const mockApiPost = api.post as jest.Mock;
const mockApiPatch = api.patch as jest.Mock;

function group(id: string, overrides: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id,
    name: `Group ${id}`,
    createdAt: '2026-12-24T00:00:00.000Z',
    memberCount: 2,
    myRole: 'MEMBER',
    ...overrides,
  };
}

/** `GET /api/groups` resolves with this unless overridden; `/api/users/me` with a set name. */
function primeDefaultGets(groupsList: unknown[] = [], username: string | null = 'Jano') {
  mockApiGet.mockImplementation((path: string) => {
    if (path === '/api/groups') return Promise.resolve(groupsList);
    if (path === '/api/users/me') return Promise.resolve({ id: 'u1', username, isAnonymous: false });
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  files.clear();
  __resetOfflineStoreForTests();
  setActiveCacheUser('u1');
  mockUseSession.mockReturnValue({
    session: { user: { id: 'u1', is_anonymous: false } },
    isAnonymous: false,
  });
});

describe('GroupsScreen — guest', () => {
  it('shows the sign-up prompt instead of the list and makes no group request', async () => {
    mockUseSession.mockReturnValue({ session: { user: { id: 'u1', is_anonymous: true } }, isAnonymous: true });

    const { findByTestId } = await render(<GroupsScreen />);
    await findByTestId('groups-signup-gate');

    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('routes to signup with the groups returnTo', async () => {
    mockUseSession.mockReturnValue({ session: { user: { id: 'u1', is_anonymous: true } }, isAnonymous: true });

    const { findByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-signup'));

    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/(auth)/signup',
      params: { returnTo: '/groups' },
    });
  });
});

describe('GroupsScreen — list', () => {
  it('shows an empty state with no groups, with no claim about sharing being live', async () => {
    primeDefaultGets([]);
    const { findByTestId, queryByText } = await render(<GroupsScreen />);
    await findByTestId('groups-empty');
    expect(queryByText(/can already see each other/i)).toBeNull();
  });

  it('lists groups with member count and role', async () => {
    primeDefaultGets([group('g1', { name: 'Household', memberCount: 3, myRole: 'ADMIN' }), group('g2')]);
    const { findByTestId, getByTestId, getByText } = await render(<GroupsScreen />);
    await findByTestId('group-row-g1');

    expect(getByText('Household')).toBeTruthy();
    expect(getByText('3 members')).toBeTruthy();
    expect(getByText('Admin')).toBeTruthy();
    expect(getByTestId('group-row-g2')).toBeTruthy();
  });

  it('navigates to the group detail screen on tap', async () => {
    primeDefaultGets([group('g1')]);
    const { findByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('group-row-g1'));
    expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/(app)/group/[id]', params: { id: 'g1' } });
  });

  it('shows the offline-nothing-cached state when there is no cached list', async () => {
    mockApiGet.mockRejectedValue(new NetworkError());
    const { findByTestId } = await render(<GroupsScreen />);
    await findByTestId('groups-offline');
  });

  it('shows cached groups plus the offline indicator when a revalidation fails', async () => {
    await groupsCache.write([group('g1', { name: 'Household' })]);
    mockApiGet.mockRejectedValue(new NetworkError());

    const { findByTestId, getByText } = await render(<GroupsScreen />);
    await findByTestId('groups-offline-indicator');
    expect(getByText('Household')).toBeTruthy();
  });

  it('maps a generic load failure through formatApiError', async () => {
    mockApiGet.mockRejectedValue(new ApiError(500, 'boom', {}));
    const { findByTestId, getByTestId } = await render(<GroupsScreen />);
    await findByTestId('groups-error');
    expect(getByTestId('groups-error').props.children).toBe('Could not load your groups.');
  });
});

describe('GroupsScreen — create group', () => {
  it('creates a group and navigates to its detail screen', async () => {
    primeDefaultGets([]);
    mockApiPost.mockResolvedValue({ group: group('new-g', { myRole: 'ADMIN' }), code: 'ABCD2345' });

    const { findByTestId } = await render(<GroupsScreen />);
    await waitFor(() => expect(mockApiGet).toHaveBeenCalledWith('/api/users/me'));

    await fireEvent.press(await findByTestId('groups-create'));
    await findByTestId('groups-create-form');
    fireEvent.changeText(await findByTestId('groups-create-name-input'), 'Household');
    await fireEvent.press(await findByTestId('groups-create-submit'));

    await waitFor(() =>
      expect(mockApiPost).toHaveBeenCalledWith('/api/groups', { name: 'Household' }),
    );
    // `createGroup` resolving is not the end of the chain — `submitCreate` still
    // awaits `refresh()` (itself a GET + an async cache write) before navigating.
    // Waiting on the navigation itself, rather than a bare assertion right after
    // the POST resolved, is what keeps that tail from straggling into the next
    // test's render (RNTL's overlapping-act()/empty-tree failure otherwise).
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/(app)/group/[id]', params: { id: 'new-g', section: 'sharing' } }),
    );
  });

  it('rejects an empty name locally, without a request', async () => {
    primeDefaultGets([]);
    const { findByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-create'));
    await fireEvent.press(await findByTestId('groups-create-submit'));
    await findByTestId('groups-create-error');
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('maps a 409 group_limit_reached to its server copy', async () => {
    primeDefaultGets([]);
    mockApiPost.mockRejectedValue(
      new ApiError(409, 'You can belong to at most 20 groups', {
        code: 'group_limit_reached',
        message: 'You can belong to at most 20 groups',
      }),
    );
    const { findByTestId, getByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-create'));
    fireEvent.changeText(await findByTestId('groups-create-name-input'), 'Household');
    await fireEvent.press(await findByTestId('groups-create-submit'));
    await findByTestId('groups-create-error');
    expect(getByTestId('groups-create-error').props.children).toBe('You can belong to at most 20 groups');
  });

  it('reports being offline rather than queueing the write', async () => {
    primeDefaultGets([]);
    mockApiPost.mockRejectedValue(new NetworkError());
    const { findByTestId, getByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-create'));
    fireEvent.changeText(await findByTestId('groups-create-name-input'), 'Household');
    await fireEvent.press(await findByTestId('groups-create-submit'));
    await findByTestId('groups-create-error');
    expect(getByTestId('groups-create-error').props.children).toBe(
      'You appear to be offline. Check your connection and try again.',
    );
  });

  it('proactively detours through the display-name step when no name is set, then continues without retyping', async () => {
    primeDefaultGets([], null);
    mockApiPatch.mockResolvedValue({ id: 'u1', username: 'Jano' });
    mockApiPost.mockResolvedValue({ group: group('new-g', { myRole: 'ADMIN' }), code: 'CODE1234' });

    const { findByTestId } = await render(<GroupsScreen />);
    await waitFor(() => expect(mockApiGet).toHaveBeenCalledWith('/api/users/me'));

    await fireEvent.press(await findByTestId('groups-create'));
    // No name typed yet — the proactive check sent the user straight to the
    // display-name step instead of the (still-empty) create form.
    await findByTestId('groups-display-name-form');

    fireEvent.changeText(await findByTestId('groups-display-name-input'), 'Jano');
    await fireEvent.press(await findByTestId('groups-display-name-submit'));

    expect(mockApiPatch).toHaveBeenCalledWith('/api/users/me', { username: 'Jano' });
    await findByTestId('groups-create-form');

    fireEvent.changeText(await findByTestId('groups-create-name-input'), 'Household');
    await fireEvent.press(await findByTestId('groups-create-submit'));
    await waitFor(() => expect(mockApiPost).toHaveBeenCalledWith('/api/groups', { name: 'Household' }));
  });

  it('handles a surprise 409 username_required by preserving the typed name and resuming after saving', async () => {
    // The proactive GET said a name was already set — this is the defensive
    // fallback for a genuine race (e.g. cleared on another device).
    primeDefaultGets([], 'Jano');
    mockApiPost
      .mockRejectedValueOnce(
        new ApiError(409, 'Set a display name', { code: 'username_required', message: 'Set a display name' }),
      )
      .mockResolvedValueOnce({ group: group('new-g', { myRole: 'ADMIN' }), code: 'CODE1234' });
    mockApiPatch.mockResolvedValue({ id: 'u1', username: 'Jano' });

    const { findByTestId } = await render(<GroupsScreen />);
    await waitFor(() => expect(mockApiGet).toHaveBeenCalledWith('/api/users/me'));

    await fireEvent.press(await findByTestId('groups-create'));
    await findByTestId('groups-create-form');
    fireEvent.changeText(await findByTestId('groups-create-name-input'), 'Household');
    await fireEvent.press(await findByTestId('groups-create-submit'));

    // Surprise 409 — bounced to the display-name step.
    await findByTestId('groups-display-name-form');
    fireEvent.changeText(await findByTestId('groups-display-name-input'), 'Jano');
    await fireEvent.press(await findByTestId('groups-display-name-submit'));

    // Back on the create form, WITHOUT retyping the name.
    const nameInput = await findByTestId('groups-create-name-input');
    expect(nameInput.props.value).toBe('Household');

    await fireEvent.press(await findByTestId('groups-create-submit'));
    await waitFor(() => expect(mockApiPost).toHaveBeenCalledTimes(2));
  });
});

describe('GroupsScreen — join with code', () => {
  it('joins a group and navigates to its detail screen', async () => {
    primeDefaultGets([]);
    mockApiPost.mockResolvedValue({ group: group('joined-g') });

    const { findByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-join'));
    fireEvent.changeText(await findByTestId('groups-join-code-input'), 'abcd-2345');
    await fireEvent.press(await findByTestId('groups-join-submit'));

    await waitFor(() => expect(mockApiPost).toHaveBeenCalledWith('/api/groups/join', { code: 'abcd-2345' }));
    // Same reasoning as the create-group test above — wait on the navigation
    // itself so `refresh()`'s tail can't straggle into the next test.
    await waitFor(() =>
      expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/(app)/group/[id]', params: { id: 'joined-g', section: 'sharing' } }),
    );
  });

  it('maps a 404 unknown code to specific copy, not the generic 404 message', async () => {
    primeDefaultGets([]);
    mockApiPost.mockRejectedValue(
      new ApiError(404, 'No group matches that invite code', {
        code: 'group_not_found',
        message: 'No group matches that invite code',
      }),
    );
    const { findByTestId, getByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-join'));
    fireEvent.changeText(await findByTestId('groups-join-code-input'), 'ZZZZZZZZ');
    await fireEvent.press(await findByTestId('groups-join-submit'));
    await findByTestId('groups-join-error');
    expect(getByTestId('groups-join-error').props.children).toBe('No group matches that invite code.');
  });

  it('maps a 409 already_member to the server copy', async () => {
    primeDefaultGets([]);
    mockApiPost.mockRejectedValue(
      new ApiError(409, 'You are already a member of this group', {
        code: 'already_member',
        message: 'You are already a member of this group',
      }),
    );
    const { findByTestId, getByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-join'));
    fireEvent.changeText(await findByTestId('groups-join-code-input'), 'ABCD2345');
    await fireEvent.press(await findByTestId('groups-join-submit'));
    await findByTestId('groups-join-error');
    expect(getByTestId('groups-join-error').props.children).toBe('You are already a member of this group');
  });

  it('maps a 409 group_full to the server copy naming the limit', async () => {
    primeDefaultGets([]);
    mockApiPost.mockRejectedValue(
      new ApiError(409, 'This group already has the maximum of 100 members', {
        code: 'group_full',
        message: 'This group already has the maximum of 100 members',
      }),
    );
    const { findByTestId, getByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-join'));
    fireEvent.changeText(await findByTestId('groups-join-code-input'), 'ABCD2345');
    await fireEvent.press(await findByTestId('groups-join-submit'));
    await findByTestId('groups-join-error');
    expect(getByTestId('groups-join-error').props.children).toBe(
      'This group already has the maximum of 100 members',
    );
  });

  it('rejects a code that normalises to empty, locally, without a request', async () => {
    primeDefaultGets([]);
    const { findByTestId } = await render(<GroupsScreen />);
    await fireEvent.press(await findByTestId('groups-join'));
    fireEvent.changeText(await findByTestId('groups-join-code-input'), '  --  ');
    await fireEvent.press(await findByTestId('groups-join-submit'));
    await findByTestId('groups-join-error');
    expect(mockApiPost).not.toHaveBeenCalled();
  });
});

describe('GroupsScreen — coming back to the tab', () => {
  const focusAgain = () => act(async () => mockFocus.forEach((cb) => void cb()));
  const listRequests = () => mockApiGet.mock.calls.filter(([path]) => path === '/api/groups').length;

  it('does not reload a fresh list, which would eat into the limit shared with ratings', async () => {
    primeDefaultGets([group('g1')]);
    const { findByTestId } = await render(<GroupsScreen />);
    await findByTestId('group-row-g1');
    for (let i = 0; i < 5; i++) await focusAgain();
    expect(listRequests()).toBe(1);
  });

  it('reloads after a group was changed', async () => {
    primeDefaultGets([group('g1')]);
    const { findByTestId } = await render(<GroupsScreen />);
    await findByTestId('group-row-g1');
    invalidateMyGroups();
    await focusAgain();
    expect(listRequests()).toBe(2);
  });

  it('reloads once the list is older than a minute', async () => {
    primeDefaultGets([group('g1')]);
    const { findByTestId } = await render(<GroupsScreen />);
    await findByTestId('group-row-g1');
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    await focusAgain();
    clock.mockRestore();
    expect(listRequests()).toBe(2);
  });

  it("closes an open form with Android's back button instead of leaving the tab", async () => {
    const remove = jest.fn();
    const listen = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove });
    primeDefaultGets([]);
    const { findByTestId, queryByTestId } = await render(<GroupsScreen />);
    await findByTestId('groups-empty');
    expect(listen).not.toHaveBeenCalled();

    await fireEvent.press(await findByTestId('groups-join'));
    await findByTestId('groups-join-form');
    const onBack = listen.mock.calls[0][1] as () => boolean;
    await act(async () => expect(onBack()).toBe(true));
    expect(queryByTestId('groups-join-form')).toBeNull();
    expect(remove).toHaveBeenCalled();
    listen.mockRestore();
  });
});

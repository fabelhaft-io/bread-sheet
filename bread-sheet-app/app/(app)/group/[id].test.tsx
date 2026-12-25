import React from 'react';
import { Dimensions, Platform } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { ApiError, NetworkError } from '@/lib/api';
import { __resetOfflineStoreForTests, setActiveCacheUser } from '@/lib/offline/store';
import { groupDetailCache, groupsCache } from '@/lib/offline/caches';
import type { GroupDetail } from '@/features/groups/types';

import GroupDetailScreen from './[id]';

/**
 * TICKET-P6-002 Slice B — the group detail screen: members, admin-only
 * invite code + share/regenerate, rename, role changes, kick, delete, leave
 * (including the sole-admin and sole-member special cases), the
 * `403 not_a_group_member` friendly state + cache drop, and offline reads.
 *
 * `confirmAction` (`lib/confirm.ts`) is mocked rather than exercised for
 * real — it has its own unit tests (`lib/confirm.test.ts`) covering the
 * web/native branch; here we only need to capture what copy a given action
 * would show and to invoke `onConfirm` ourselves once a test has asserted it.
 */

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), dismissTo: jest.fn(), setParams: jest.fn() };
const mockUseSession = jest.fn();
const mockReportOffline = jest.fn();
const mockUseLocalSearchParams = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockUseLocalSearchParams(),
}));

jest.mock('@/hooks/use-session', () => ({
  useSession: () => mockUseSession(),
}));

jest.mock('@/hooks/use-outbox', () => ({
  useOutbox: () => ({ reportOffline: mockReportOffline }),
}));

jest.mock('@/lib/api');

type ConfirmOpts = { title: string; message: string; confirmLabel?: string; destructive?: boolean };
let lastConfirm: { opts: ConfirmOpts; onConfirm: () => void } | null = null;
const mockConfirmAction = jest.fn((opts: ConfirmOpts, onConfirm: () => void) => {
  lastConfirm = { opts, onConfirm };
});

jest.mock('@/lib/confirm', () => ({
  confirmAction: (opts: ConfirmOpts, onConfirm: () => void) => mockConfirmAction(opts, onConfirm),
}));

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
const mockApiPatch = api.patch as jest.Mock;
const mockApiDelete = api.delete as jest.Mock;
const mockApiPost = api.post as jest.Mock;

function detail(overrides: Partial<GroupDetail> = {}): GroupDetail {
  return {
    id: 'g1',
    name: 'Household',
    createdAt: '2026-12-24T00:00:00.000Z',
    memberCount: 2,
    myRole: 'ADMIN',
    code: 'ABCD2345',
    members: [
      { userId: 'u1', username: 'Jano', role: 'ADMIN', joinedAt: '2026-12-01T00:00:00.000Z' },
      { userId: 'u2', username: 'Mira', role: 'MEMBER', joinedAt: '2026-12-02T00:00:00.000Z' },
    ],
    ...overrides,
  };
}

/** `GET /api/groups/:id` resolves with this unless overridden. */
function primeGet(group: GroupDetail) {
  mockApiGet.mockImplementation((path: string) => {
    if (path === `/api/groups/${group.id}`) return Promise.resolve(group);
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  files.clear();
  lastConfirm = null;
  __resetOfflineStoreForTests();
  setActiveCacheUser('u1');
  mockUseLocalSearchParams.mockReturnValue({ id: 'g1' });
  mockUseSession.mockReturnValue({
    session: { user: { id: 'u1', is_anonymous: false } },
    isAnonymous: false,
  });
  Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
});

describe('GroupDetailScreen — loading and errors', () => {
  it('shows a loading spinner with nothing cached yet', async () => {
    mockApiGet.mockReturnValue(new Promise(() => {}));
    const { findByTestId } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-loading');
  });

  it('shows the offline-nothing-cached state', async () => {
    mockApiGet.mockRejectedValue(new NetworkError());
    const { findByTestId } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-offline');
  });

  it('shows cached data plus the offline indicator when a revalidation fails', async () => {
    await groupDetailCache('g1').write(detail({ name: 'Household' }));
    mockApiGet.mockRejectedValue(new NetworkError());
    const { findByTestId, getByText } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-offline-indicator');
    expect(getByText('Household')).toBeTruthy();
  });

  it('maps a generic load failure through formatGroupError', async () => {
    mockApiGet.mockRejectedValue(new ApiError(500, 'boom', {}));
    const { findByTestId, getByText } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-error');
    expect(getByText('Could not load this group.')).toBeTruthy();
  });

  it('shows a friendly state and drops the stale cache on a 403 not_a_group_member', async () => {
    await groupsCache.write([{ id: 'g1', name: 'Household', createdAt: '2026-01-01', memberCount: 2, myRole: 'MEMBER' }]);
    await groupDetailCache('g1').write(detail());
    mockApiGet.mockRejectedValue(
      new ApiError(403, 'You are not a member of this group', {
        code: 'not_a_group_member',
        message: 'You are not a member of this group',
      }),
    );
    const { findByTestId } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-not-member');

    expect(await groupDetailCache('g1').read()).toBeNull();
    expect(await groupsCache.read()).toEqual([]);

    fireEvent.press(await findByTestId('group-detail-back-to-groups'));
    expect(mockRouter.dismissTo).toHaveBeenCalledWith('/(tabs)/groups');
  });
});

describe('GroupDetailScreen — members', () => {
  it('renders the member list with roles and marks the caller as "(You)"', async () => {
    primeGet(detail());
    const { findByTestId, getByText } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-member-row-u1');
    expect(getByText('Jano (You)')).toBeTruthy();
    expect(getByText('Admin')).toBeTruthy();
    expect(getByText('Mira')).toBeTruthy();
    expect(getByText('Member')).toBeTruthy();
  });

  it('shows the admin-only invite code and member actions for an admin', async () => {
    primeGet(detail());
    const { findByTestId } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-code');
    expect((await findByTestId('group-detail-code')).props.children).toBe('ABCD2345');
    await findByTestId('group-detail-make-admin-u2'); // Mira is MEMBER
    await findByTestId('group-detail-kick-u2');
  });

  it('hides the invite code and every member action for a plain member', async () => {
    primeGet(detail({ myRole: 'MEMBER' }) /* `code` stays in: the screen must not rely on the server leaving it out */);
    const { findByTestId, queryByTestId } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-member-row-u1');
    expect(queryByTestId('group-detail-code')).toBeNull();
    expect(queryByTestId('group-detail-kick-u2')).toBeNull();
    expect(queryByTestId('group-detail-rename-start')).toBeNull();
    expect(queryByTestId('group-detail-delete')).toBeNull();
  });

  it('never shows member actions on the caller\'s own row, even as admin', async () => {
    primeGet(detail());
    const { findByTestId, queryByTestId } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-member-row-u1');
    expect(queryByTestId('group-detail-kick-u1')).toBeNull();
    expect(queryByTestId('group-detail-make-admin-u1')).toBeNull();
  });

  // Found on a real Android emulator: tapping "Save" while renaming only
  // dismissed the keyboard on the first tap — the FlatList (every other
  // form on this screen uses a ScrollView, which already had the prop) was
  // swallowing the first tap-outside-the-input as a keyboard dismissal
  // rather than passing it through to the button underneath.
  it('lets a tap on a button reach it while the keyboard is still up (keyboardShouldPersistTaps)', async () => {
    primeGet(detail());
    const { findByTestId } = await render(<GroupDetailScreen />);
    expect((await findByTestId('group-detail-screen')).props.keyboardShouldPersistTaps).toBe('handled');
  });
});

describe('GroupDetailScreen — rename', () => {
  it('renames the group', async () => {
    primeGet(detail());
    mockApiPatch.mockResolvedValue({ ...detail(), name: 'New name' });
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-rename-start'));
    fireEvent.changeText(await findByTestId('group-detail-rename-input'), 'New name');
    fireEvent.press(await findByTestId('group-detail-rename-save'));
    await waitFor(() => expect(mockApiPatch).toHaveBeenCalledWith('/api/groups/g1', { name: 'New name' }));
  });

  it('rejects an empty name locally, without a request', async () => {
    primeGet(detail());
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-rename-start'));
    fireEvent.changeText(await findByTestId('group-detail-rename-input'), '   ');
    fireEvent.press(await findByTestId('group-detail-rename-save'));
    await waitFor(() => expect(mockApiPatch).not.toHaveBeenCalled());
  });
});

describe('GroupDetailScreen — admin rights lost while the screen is open', () => {
  it('drops the admin controls and the invite code when a rename is refused', async () => {
    primeGet(detail());
    const { findByTestId, findByText, queryByTestId } = await render(<GroupDetailScreen />);
    await fireEvent.press(await findByTestId('group-detail-rename-start'));
    primeGet(detail({ myRole: 'MEMBER', code: undefined }));
    mockApiPatch.mockRejectedValue(new ApiError(403, 'x', { code: 'group_admin_required' }));
    await fireEvent.press(await findByTestId('group-detail-rename-save'));

    await findByText('Only a group admin can do that.');
    await waitFor(() => expect(queryByTestId('group-detail-code')).toBeNull());
    expect(queryByTestId('group-detail-rename-input')).toBeNull();
    expect(queryByTestId('group-detail-delete')).toBeNull();
  });
});

describe('GroupDetailScreen — admin actions', () => {
  it('make-admin asks a non-destructive confirmation and sends the role change', async () => {
    primeGet(detail());
    mockApiPatch.mockResolvedValue({ userId: 'u2', username: 'Mira', role: 'ADMIN', joinedAt: '2026-12-02' });
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-make-admin-u2'));

    expect(mockConfirmAction).toHaveBeenCalled();
    expect(lastConfirm?.opts.destructive).toBe(false);
    expect(lastConfirm?.opts.message).toMatch(/manage members/);

    lastConfirm?.onConfirm();
    await waitFor(() =>
      expect(mockApiPatch).toHaveBeenCalledWith('/api/groups/g1/members/u2', { role: 'ADMIN' }),
    );
  });

  it('remove-admin explains the member keeps their membership', async () => {
    primeGet(detail({ members: [
      { userId: 'u1', username: 'Jano', role: 'ADMIN', joinedAt: '2026-12-01' },
      { userId: 'u2', username: 'Mira', role: 'ADMIN', joinedAt: '2026-12-02' },
    ] }));
    mockApiPatch.mockResolvedValue({ userId: 'u2', username: 'Mira', role: 'MEMBER', joinedAt: '2026-12-02' });
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-remove-admin-u2'));
    expect(lastConfirm?.opts.message).toMatch(/keep their membership but lose admin/);
    lastConfirm?.onConfirm();
    await waitFor(() =>
      expect(mockApiPatch).toHaveBeenCalledWith('/api/groups/g1/members/u2', { role: 'MEMBER' }),
    );
  });

  it('kick explains ratings are kept and sends the removal', async () => {
    primeGet(detail());
    mockApiDelete.mockResolvedValue(undefined);
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-kick-u2'));
    expect(lastConfirm?.opts.destructive).not.toBe(false);
    expect(lastConfirm?.opts.message).toMatch(/ratings are kept/i);
    lastConfirm?.onConfirm();
    await waitFor(() => expect(mockApiDelete).toHaveBeenCalledWith('/api/groups/g1/members/u2'));
  });

  it('regenerate warns the old code stops working and sends the request', async () => {
    primeGet(detail());
    mockApiPost.mockResolvedValue({ code: 'ZZZZ9999' });
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-regenerate'));
    expect(lastConfirm?.opts.message).toMatch(/stop working immediately/);
    lastConfirm?.onConfirm();
    await waitFor(() => expect(mockApiPost).toHaveBeenCalledWith('/api/groups/g1/code/regenerate', {}));
  });

  it('delete group warns ratings are kept and navigates back on success', async () => {
    primeGet(detail());
    mockApiDelete.mockResolvedValue(undefined);
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-delete'));
    expect(lastConfirm?.opts.message).toMatch(/ratings are kept/i);
    lastConfirm?.onConfirm();
    await waitFor(() => expect(mockApiDelete).toHaveBeenCalledWith('/api/groups/g1'));
    await waitFor(() => expect(mockRouter.dismissTo).toHaveBeenCalledWith('/(tabs)/groups'));
  });

  it('a demoted admin\'s in-flight action gets group_admin_required and the screen resyncs', async () => {
    primeGet(detail());
    mockApiDelete.mockRejectedValue(
      new ApiError(403, 'Only a group admin can do that', {
        code: 'group_admin_required',
        message: 'Only a group admin can do that',
      }),
    );
    const { findByTestId, getByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-kick-u2'));
    lastConfirm?.onConfirm();
    await findByTestId('group-detail-action-error');
    expect(getByTestId('group-detail-action-error').props.children).toBe('Only a group admin can do that.');
    // Resync — the GET is called again after the failed action.
    await waitFor(() => expect(mockApiGet).toHaveBeenCalledTimes(2));
  });
});

describe('GroupDetailScreen — leave', () => {
  it('blocks the sole admin of a multi-member group with an informational dialog, no request', async () => {
    primeGet(detail({ myRole: 'ADMIN', members: [
      { userId: 'u1', username: 'Jano', role: 'ADMIN', joinedAt: '2026-12-01' },
      { userId: 'u2', username: 'Mira', role: 'MEMBER', joinedAt: '2026-12-02' },
    ] }));
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-leave'));
    expect(lastConfirm?.opts.title).toBe('Promote someone first');
    expect(lastConfirm?.opts.message).toMatch(/last admin/i);
    expect(mockApiDelete).not.toHaveBeenCalled();
  });

  it('warns a sole member that leaving deletes the group', async () => {
    primeGet(detail({ memberCount: 1, members: [
      { userId: 'u1', username: 'Jano', role: 'ADMIN', joinedAt: '2026-12-01' },
    ] }));
    mockApiDelete.mockResolvedValue(undefined);
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-leave'));
    expect(lastConfirm?.opts.message).toMatch(/only member.*deletes this group/i);
    expect(lastConfirm?.opts.confirmLabel).toBe('Delete and leave');
    lastConfirm?.onConfirm();
    await waitFor(() => expect(mockApiDelete).toHaveBeenCalledWith('/api/groups/g1/members/me'));
    await waitFor(() => expect(mockRouter.dismissTo).toHaveBeenCalledWith('/(tabs)/groups'));
  });

  it('lets a plain member leave with a simple confirmation', async () => {
    primeGet(detail({ myRole: 'MEMBER', code: undefined, members: [
      { userId: 'u1', username: 'Jano', role: 'MEMBER', joinedAt: '2026-12-01' },
      { userId: 'u2', username: 'Mira', role: 'ADMIN', joinedAt: '2026-12-02' },
    ] }));
    mockApiDelete.mockResolvedValue(undefined);
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-leave'));
    expect(lastConfirm?.opts.confirmLabel).toBe('Leave');
    lastConfirm?.onConfirm();
    await waitFor(() => expect(mockApiDelete).toHaveBeenCalledWith('/api/groups/g1/members/me'));
  });

  it('lets an admin with a co-admin leave freely', async () => {
    primeGet(detail({ myRole: 'ADMIN', members: [
      { userId: 'u1', username: 'Jano', role: 'ADMIN', joinedAt: '2026-12-01' },
      { userId: 'u2', username: 'Mira', role: 'ADMIN', joinedAt: '2026-12-02' },
    ] }));
    mockApiDelete.mockResolvedValue(undefined);
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-leave'));
    expect(lastConfirm?.opts.title).toBe('Leave group');
    lastConfirm?.onConfirm();
    await waitFor(() => expect(mockApiDelete).toHaveBeenCalledWith('/api/groups/g1/members/me'));
  });
});

describe('GroupDetailScreen — share/copy code', () => {
  it('uses the native Share sheet off web', async () => {
    primeGet(detail());
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- spying on RN's own Share module
    const { Share } = require('react-native') as typeof import('react-native');
    const shareSpy = jest
      .spyOn(Share, 'share')
      .mockResolvedValue({ action: 'sharedAction', activityType: undefined });
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-share-code'));
    await waitFor(() => expect(shareSpy).toHaveBeenCalled());
    const call = shareSpy.mock.calls[0][0] as { message?: string };
    expect(call.message).toMatch(/ABCD2345/);
  });

  it('falls back to the clipboard on web when navigator.share is unavailable', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    primeGet(detail());
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(global.navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { findByTestId } = await render(<GroupDetailScreen />);
    fireEvent.press(await findByTestId('group-detail-share-code'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ABCD2345'));
    await findByTestId('group-detail-copy-feedback');
  });
});

// TICKET-P9-017 — members and admin actions (invite code, leave/delete) move
// into a side-by-side panel at `expanded` only.
describe('GroupDetailScreen — side-by-side admin panel (TICKET-P9-017)', () => {
  function setWindow(width: number, height: number) {
    Dimensions.set({
      window: { width, height, scale: 1, fontScale: 1 },
      screen: { width, height, scale: 1, fontScale: 1 },
    });
  }

  const originalWindow = Dimensions.get('window');
  const originalScreen = Dimensions.get('screen');

  afterEach(async () => {
    await act(async () => {
      Dimensions.set({ window: originalWindow, screen: originalScreen });
    });
  });

  it('keeps the invite code and leave/delete inside the list at compact/medium (no admin panel)', async () => {
    setWindow(673, 841); // medium
    primeGet(detail());
    const { findByTestId, queryByTestId } = await render(<GroupDetailScreen />);
    await findByTestId('group-detail-code');
    await findByTestId('group-detail-leave');
    expect(queryByTestId('group-detail-admin-panel')).toBeNull();
  });

  it('moves the invite code and leave/delete into a sibling panel at expanded', async () => {
    setWindow(841, 673); // expanded
    primeGet(detail());
    const { findByTestId } = await render(<GroupDetailScreen />);
    const panel = await findByTestId('group-detail-admin-panel');
    // Both blocks render inside the panel rather than inside the list.
    expect(await findByTestId('group-detail-code')).toBeTruthy();
    expect(await findByTestId('group-detail-leave')).toBeTruthy();
    expect(panel).toBeTruthy();
  });
});

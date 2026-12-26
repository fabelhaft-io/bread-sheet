import { api } from '@/lib/api';

import type {
  CreateGroupResult,
  GroupActivity,
  GroupProducts,
  ShareSettings,
  GroupDetail,
  GroupMemberView,
  GroupRole,
  GroupSummary,
  JoinGroupResult,
  MyProfile,
  RegenerateCodeResult,
} from './types';

/**
 * API helpers for `/api/groups` and the display-name endpoints
 * (TICKET-P6-002 Slice B). Each maps 1:1 to a server route; screens import
 * from here rather than `lib/api` directly, mirroring
 * `features/categories/api.ts`. Every one of these is `requireAuth` +
 * `requireRegistered` server-side (a guest gets `403` from all of them, by
 * design — see `app/(tabs)/groups.tsx`'s sign-up prompt, which is a screen
 * *mode*, not a route guard, same as TICKET-P6-007).
 */

/** The caller's own display name, read before attempting a create/join. */
export function getMyProfile() {
  return api.get<MyProfile>('/api/users/me');
}

/** Sets the caller's display name — 2–30 chars, validated client-side first (`validation.ts`). */
export function updateMyUsername(username: string) {
  return api.patch<{ id: string; username: string }>('/api/users/me', { username });
}

/** My groups, with member count and role. */
export function listMyGroups(expectedUserId?: string) {
  return expectedUserId ? api.get<GroupSummary[]>('/api/groups', { expectedUserId }) : api.get<GroupSummary[]>('/api/groups');
}

export function listGroupProducts(expectedUserId: string) {
  return api.get<GroupProducts>('/api/groups/products', { expectedUserId });
}

/** Creates a group; the caller becomes `ADMIN` and gets the invite code back. */
export function createGroup(name: string) {
  return api.post<CreateGroupResult>('/api/groups', { name });
}

/** Joins by invite code. `404` unknown code, `409` already a member / group full. */
export function joinGroup(code: string) {
  return api.post<JoinGroupResult>('/api/groups/join', { code });
}

/** Full detail — members, and the invite code when the caller is `ADMIN`. */
export function getGroup(id: string) {
  return api.get<GroupDetail>(`/api/groups/${encodeURIComponent(id)}`);
}

/** Admin-only rename. */
export function renameGroup(id: string, name: string) {
  return api.patch<GroupSummary>(`/api/groups/${encodeURIComponent(id)}`, { name });
}

/** Admin-only; cascades memberships. The caller's own ratings are untouched. */
export function deleteGroup(id: string) {
  return api.delete<void>(`/api/groups/${encodeURIComponent(id)}`);
}

/** Leaves the group. `409 last_admin` if the caller is the sole admin with others remaining. */
export function leaveGroup(id: string) {
  return api.delete<void>(`/api/groups/${encodeURIComponent(id)}/members/me`);
}

/** Admin-only; cannot target the caller's own id (`400 cannot_kick_self` — use leave instead). */
export function kickMember(id: string, userId: string) {
  return api.delete<void>(`/api/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`);
}

/** Admin-only role change. `409 last_admin` when demoting the sole remaining admin. */
export function changeMemberRole(id: string, userId: string, role: GroupRole) {
  return api.patch<GroupMemberView>(
    `/api/groups/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`,
    { role },
  );
}

/** Admin-only; the previous code stops resolving immediately. */
export function regenerateInviteCode(id: string) {
  return api.post<RegenerateCodeResult>(`/api/groups/${encodeURIComponent(id)}/code/regenerate`, {});
}

export function getGroupActivity(id: string, cursor?: string) {
  return api.get<GroupActivity>(`/api/groups/${id}/activity${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
}

export function updateShareSettings(id: string, settings: ShareSettings) {
  return api.patch<ShareSettings>(`/api/groups/${id}/share-settings`, settings);
}

export type ShareSelection = { mode: 'ALL' } | { mode: 'CATEGORIES'; categories: string[] }
  | { mode: 'SELECTED'; ratingIds: string[] };

export function shareRatings(id: string, selection: ShareSelection) {
  return api.put<{ sharedCount: number }>(`/api/groups/${id}/shares`, selection);
}

export function unshareRating(id: string, ratingId: string) {
  return api.delete<void>(`/api/groups/${id}/shares/${ratingId}`);
}

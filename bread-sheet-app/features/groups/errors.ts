import { ApiError } from '@/lib/api';
import { formatApiError } from '@/lib/format-error';

/**
 * Every `code` the server's `groupController.ts#handleGroupServiceError` can
 * answer with, plus `GET`/`PATCH /api/users/me`'s own validation shape. Kept
 * as a union (not just `string`) so a typo here is a compile error, not a
 * silent fallthrough to `formatApiError`'s generic status-based copy.
 */
export type GroupErrorCode =
  | 'invalid_field'
  | 'username_required'
  | 'group_limit_reached'
  | 'group_not_found'
  | 'already_member'
  | 'group_full'
  | 'cannot_kick_self'
  | 'member_not_found'
  | 'last_admin'
  | 'group_admin_required'
  | 'not_a_group_member';

function codeOf(err: unknown): GroupErrorCode | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.body as { code?: unknown } | undefined;
  return typeof body?.code === 'string' ? (body.code as GroupErrorCode) : null;
}

export function groupErrorCode(err: unknown): GroupErrorCode | null {
  return codeOf(err);
}

export function isUsernameRequired(err: unknown): boolean {
  return codeOf(err) === 'username_required';
}

export function isGroupNotFound(err: unknown): boolean {
  return codeOf(err) === 'group_not_found';
}

export function isLastAdmin(err: unknown): boolean {
  return codeOf(err) === 'last_admin';
}

export function isNotGroupMemberAnymore(err: unknown): boolean {
  return codeOf(err) === 'not_a_group_member';
}

/**
 * Plain copy for every group-specific error code (ticket requirement: "map
 * every server error code to plain copy"), layered in front of
 * `lib/format-error.ts#formatApiError` — that remains the chokepoint for
 * everything generic (401, 429, 5xx, offline).
 *
 * Several codes already carry a safe, specific, server-written message
 * (`group_full` names the limit, `group_limit_reached` names the cap,
 * `last_admin` tells the user what to do) — `formatApiError` already surfaces
 * those for 403/409 statuses, so this only overrides the codes where generic
 * status-based copy would be less helpful than naming the situation (a `404`
 * on an unknown invite code, or a `403` that fires because the caller is no
 * longer a member by the time the request lands).
 */
export function formatGroupError(err: unknown, fallback?: string): string {
  switch (codeOf(err)) {
    case 'group_not_found':
      return 'No group matches that invite code.';
    case 'not_a_group_member':
      return "You're no longer a member of this group.";
    case 'cannot_kick_self':
      return 'Use "Leave group" to remove yourself instead.';
    case 'group_admin_required':
      return 'Only a group admin can do that.';
    case 'member_not_found':
      return 'That person is no longer in this group.';
    default:
      return formatApiError(err, fallback);
  }
}

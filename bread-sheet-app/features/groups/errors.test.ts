import {
  formatGroupError,
  groupErrorCode,
  isGroupNotFound,
  isLastAdmin,
  isNotGroupMemberAnymore,
  isUsernameRequired,
} from './errors';
import { ApiError, NetworkError } from '@/lib/api';

// Manual mock (lib/__mocks__/api.ts) keeps ApiError/NetworkError as real
// classes without pulling in the real module's Supabase client (which
// throws at import time without env vars) — same convention as
// `features/products/custom.test.ts`.
jest.mock('@/lib/api');

/**
 * TICKET-P6-002 Slice B — every server error code the group endpoints can
 * answer with, mapped to plain copy through `formatGroupError`, with
 * `lib/format-error.ts#formatApiError` as the fallback chokepoint for
 * everything generic (offline, 401, 429, 5xx).
 */

function apiError(status: number, code: string, message: string) {
  return new ApiError(status, message, { code, message });
}

describe('groupErrorCode / type guards', () => {
  it('reads the code off an ApiError body', () => {
    expect(groupErrorCode(apiError(409, 'already_member', 'x'))).toBe('already_member');
  });

  it('is null for a non-ApiError or a body with no code', () => {
    expect(groupErrorCode(new Error('boom'))).toBeNull();
    expect(groupErrorCode(new ApiError(500, 'x', {}))).toBeNull();
  });

  it('isUsernameRequired / isGroupNotFound / isLastAdmin / isNotGroupMemberAnymore', () => {
    expect(isUsernameRequired(apiError(409, 'username_required', 'x'))).toBe(true);
    expect(isGroupNotFound(apiError(404, 'group_not_found', 'x'))).toBe(true);
    expect(isLastAdmin(apiError(409, 'last_admin', 'x'))).toBe(true);
    expect(isNotGroupMemberAnymore(apiError(403, 'not_a_group_member', 'x'))).toBe(true);

    expect(isUsernameRequired(apiError(409, 'already_member', 'x'))).toBe(false);
  });
});

describe('formatGroupError', () => {
  it('always renders the offline copy for a NetworkError, ignoring fallback', () => {
    expect(formatGroupError(new NetworkError(), 'Could not do the thing.')).toBe(
      'You appear to be offline. Check your connection and try again.',
    );
  });

  it('overrides 404 group_not_found with specific copy, not formatApiError\'s generic 404 copy', () => {
    expect(formatGroupError(apiError(404, 'group_not_found', 'No group matches that invite code'))).toBe(
      'No group matches that invite code.',
    );
  });

  it('overrides 403 not_a_group_member with a friendly "no longer a member" message', () => {
    expect(formatGroupError(apiError(403, 'not_a_group_member', 'You are not a member of this group'))).toBe(
      "You're no longer a member of this group.",
    );
  });

  it('overrides 400 cannot_kick_self', () => {
    expect(formatGroupError(apiError(400, 'cannot_kick_self', 'x'))).toBe(
      'Use "Leave group" to remove yourself instead.',
    );
  });

  it('overrides 403 group_admin_required', () => {
    expect(formatGroupError(apiError(403, 'group_admin_required', 'Only a group admin can do that'))).toBe(
      'Only a group admin can do that.',
    );
  });

  it('overrides 404 member_not_found', () => {
    expect(formatGroupError(apiError(404, 'member_not_found', 'x'))).toBe(
      'That person is no longer in this group.',
    );
  });

  it('passes through the server message for codes it does not override (already a safe, specific copy)', () => {
    expect(formatGroupError(apiError(409, 'already_member', 'You are already a member of this group'))).toBe(
      'You are already a member of this group',
    );
    expect(
      formatGroupError(apiError(409, 'group_full', 'This group already has the maximum of 100 members')),
    ).toBe('This group already has the maximum of 100 members');
    expect(
      formatGroupError(apiError(409, 'group_limit_reached', 'You can belong to at most 20 groups')),
    ).toBe('You can belong to at most 20 groups');
    expect(
      formatGroupError(
        apiError(409, 'last_admin', 'You are the last admin. Promote another member to admin before leaving.'),
      ),
    ).toBe('You are the last admin. Promote another member to admin before leaving.');
  });

  it('falls back to formatApiError for 429 and 5xx', () => {
    expect(formatGroupError(new ApiError(429, 'Too many requests', {}))).toBe(
      'You are doing that too often. Please try again in a moment.',
    );
    expect(formatGroupError(new ApiError(500, 'boom', {}), 'Could not reach the server.')).toBe(
      'Could not reach the server.',
    );
  });
});

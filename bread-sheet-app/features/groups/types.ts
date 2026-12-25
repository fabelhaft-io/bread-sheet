/**
 * Wire shapes for `/api/groups` and the display-name endpoints (TICKET-P6-002
 * Slice B — the server half, Slice A, is already merged; see
 * `groupController.ts#serializeSummary`/`serializeMember`/`serializeDetail`
 * and `userController.ts#getMe`/`updateMe`, which are the actual source of
 * truth this file mirrors).
 *
 * Sharing (`autoShare`, `RatingShare`, activity, "My sharing") is Slice C/D
 * and does not exist on the wire yet — nothing here mentions it.
 */

export type GroupRole = 'ADMIN' | 'MEMBER';

/** One row of `GET /api/groups` — also the shape embedded in create/join responses. */
export interface GroupSummary {
  id: string;
  name: string;
  createdAt: string;
  memberCount: number;
  myRole: GroupRole;
}

/** One row of `GET /api/groups/:id`'s `members` array. */
export interface GroupMemberView {
  userId: string;
  username: string | null;
  role: GroupRole;
  joinedAt: string;
}

/**
 * `GET /api/groups/:id`. `code` is present only for the caller's own `ADMIN`
 * role — the server omits the key entirely for a member rather than sending
 * `code: null` (fix-cycle-1), so a demoted admin's next successful read
 * simply has no `code` field, and overwriting the whole cached document with
 * it is what drops a stale cached code (see `lib/offline/caches.ts`).
 */
export interface GroupDetail extends GroupSummary {
  code?: string;
  members: GroupMemberView[];
}

/** `POST /api/groups` success body. */
export interface CreateGroupResult {
  group: GroupSummary;
  code: string;
}

/** `POST /api/groups/join` success body. */
export interface JoinGroupResult {
  group: GroupSummary;
}

/** `POST /api/groups/:id/code/regenerate` success body. */
export interface RegenerateCodeResult {
  code: string;
}

/** `GET /api/users/me`. Never carries an email — see `userController.ts#getMe`. */
export interface MyProfile {
  id: string;
  username: string | null;
  isAnonymous: boolean;
}

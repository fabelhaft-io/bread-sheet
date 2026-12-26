import type { RatedProduct, RatingsSummary } from '@/features/ratings/types';

export type AutoShare = 'NONE' | 'ALL' | 'CATEGORIES';

export type ShareSettings = { autoShare: AutoShare; autoShareCategories: string[] };

export type GroupRole = 'ADMIN' | 'MEMBER';

/** One row of `GET /api/groups` — also the shape embedded in create/join responses. */
export interface GroupSummary extends Partial<ShareSettings> {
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

export type GroupActivity = {
  items: { ratingId: string; sharedAt: string; taste: number; comment: string | null;
    username: string | null; product: RatedProduct }[];
  nextCursor: string | null;
};

export interface GroupProduct extends RatedProduct {
  gtin: string | null;
  suggestedCategory: string | null;
  sharedAt: string;
  groups: RatingsSummary['groups'];
}

export interface GroupProducts {
  products: GroupProduct[];
}

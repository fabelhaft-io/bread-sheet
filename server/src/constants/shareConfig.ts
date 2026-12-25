/**
 * TICKET-P6-002 Slice C — sharing-related limits, as configurable constants
 * rather than inline magic numbers (same convention as `groupConfig.ts`).
 */

// `PATCH /api/groups/:id/share-settings` and `POST /api/groups` (founder
// settings): the max number of the caller's own `UserCategory` ids a
// `CATEGORIES` auto-share policy may reference in one request.
export const MAX_AUTO_SHARE_CATEGORIES = 40;

// `PUT /api/groups/:id/shares` with `mode: 'CATEGORIES'`.
export const MAX_BULK_SHARE_CATEGORIES = 40;

// `PUT /api/groups/:id/shares` with `mode: 'SELECTED'` — bulk input is
// capped so a single request can't force an unbounded `IN (...)` lookup or
// an unbounded `createMany`.
export const MAX_BULK_SHARE_RATING_IDS = 500;

// `GET /api/groups/:id/activity` — cursor page size.
export const ACTIVITY_PAGE_SIZE = 20;

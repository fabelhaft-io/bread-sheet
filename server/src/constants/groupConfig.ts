/**
 * TICKET-P6-002 Slice A — group membership limits, as configurable constants
 * rather than inline magic numbers, so the 409 copy and the race-safety
 * tests both read off one source of truth.
 */
export const MAX_GROUPS_PER_USER = 20;
export const MAX_MEMBERS_PER_GROUP = 100;

export const GROUP_NAME_MIN_LENGTH = 1;
export const GROUP_NAME_MAX_LENGTH = 40;

// `User.username` — "2–30 chars" per the ticket. Raw cap equals the max,
// measured on the UNTRIMMED string (same convention as
// `customProductValidator.ts#validateCustomProductName`): a string that is
// mostly padding around a short real name is rejected outright, not silently
// trimmed down to something that looks fine.
export const USERNAME_MIN_LENGTH = 2;
export const USERNAME_MAX_LENGTH = 30;

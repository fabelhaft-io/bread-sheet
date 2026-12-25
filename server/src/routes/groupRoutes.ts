import { Router, Request, Response, NextFunction } from 'express';
import { requireAuth, requireRegistered } from '../middlewares/authMiddleware.js';
import { joinLimiter, userLimiter } from '../middlewares/rateLimit.js';
import { requireGroupAdmin, requireGroupMember } from '../middlewares/groupAuth.js';
import { isValidUuid } from '../validators/idValidator.js';
import {
  changeMemberRoleHandler,
  createGroupHandler,
  deleteGroupHandler,
  getGroupHandler,
  joinGroupHandler,
  kickMemberHandler,
  leaveGroupHandler,
  listMyGroupsHandler,
  regenerateCodeHandler,
  renameGroupHandler,
} from '../controllers/groupController.js';
import {
  bulkShareHandler,
  getGroupActivityHandler,
  unshareRatingHandler,
  updateShareSettingsHandler,
} from '../controllers/shareController.js';

const router = Router();

// Every group route is `requireAuth` + `requireRegistered` — groups are a
// registered-only social feature. `:id` is always `Group.id`, a UUID — a
// non-UUID value 400s via `router.param` before any guard or controller
// runs; `:userId` (the member-scoped routes) gets the same treatment.
//
// `userLimiter` is mounted on the two reads (`GET /`, `GET /:id`) but
// deliberately NOT on any write — create, rename, delete, join, leave, kick,
// role-change, regenerate-code — matching how every other write route in
// this codebase (`POST /api/products`, `POST /api/custom-products`, …) is
// never double-limited beyond the global `apiLimiter`. A read is cheap to
// call in a loop and worth a per-user ceiling on top of the per-IP one.
//
// fix-cycle-1 F8: the earlier version of this comment argued the 20/100 hard
// caps bound how many writes an account could even ATTEMPT in a window —
// true only of successful writes. `PATCH /:id` (rename) has no cap at all;
// `DELETE /:id/members/:userId` against a non-member 404s unboundedly; and
// `POST /` at the cap still opens a transaction and takes an advisory lock
// on every attempt before answering `409`. The actual, correct bound on all
// of these is `apiLimiter` (100 req/15min, IP-keyed) — the same bound every
// other unthrottled write route in this file (`POST /api/products`, etc.)
// relies on. These writes just aren't hot enough, in practice, to warrant a
// second, per-user limiter on top of it. `join` gets its own dedicated,
// stricter `joinLimiter` instead (see below) because it is the one write
// that takes caller-supplied, guessable input (the invite code) — a
// brute-force target `apiLimiter` alone doesn't address.
// `isValidUuid` is case-insensitive (so a correct client that happened to
// upper-case a segment isn't 400ed), but every id this app ever generates
// (Prisma's `@default(uuid())`) is lower-case, and `Group.id`/`User.id` are
// case-sensitive `text` columns — fix-cycle-1 F5: an otherwise well-formed
// upper-case id used to pass this check and then 403 as `not_a_group_member`
// from every guard (fails closed, but an avoidable 403 for a correct
// client). Lower-casing here, once, is simpler than making every downstream
// lookup case-insensitive.
router.param('id', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!isValidUuid(value)) {
    return res.status(400).json({ code: 'invalid_group_id' });
  }
  req.params.id = value.toLowerCase();
  next();
});

router.param('userId', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!isValidUuid(value)) {
    return res.status(400).json({ code: 'invalid_user_id' });
  }
  req.params.userId = value.toLowerCase();
  next();
});

// `Rating.id` is server-generated and lower-case by construction
// (`@default(uuid())`), same reasoning as `:id`/`:userId` above.
router.param('ratingId', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!isValidUuid(value)) {
    return res.status(400).json({ code: 'invalid_rating_id' });
  }
  req.params.ratingId = value.toLowerCase();
  next();
});

router.post('/', requireAuth, requireRegistered, createGroupHandler);
router.get('/', requireAuth, requireRegistered, userLimiter, listMyGroupsHandler);

// Static '/join' is registered ahead of '/:id' so it is never captured by the
// `:id` param (which would also 400 it — "join" is not a UUID). `joinLimiter`
// runs after `requireAuth` so it can key on `req.user.id`, guarding
// invite-code brute-forcing per account rather than per IP.
router.post('/join', requireAuth, requireRegistered, joinLimiter, joinGroupHandler);

router.get('/:id', requireAuth, requireRegistered, requireGroupMember, userLimiter, getGroupHandler);
router.patch('/:id', requireAuth, requireRegistered, requireGroupAdmin, renameGroupHandler);
router.delete('/:id', requireAuth, requireRegistered, requireGroupAdmin, deleteGroupHandler);

// The literal '/members/me' route is registered ahead of the '/members/:userId'
// routes for the same reason '/join' precedes '/:id' above — "me" is not a
// UUID, so if the `:userId` routes were tried first, `router.param('userId', ...)`
// would 400 it before this ever had a chance to match.
router.delete(
  '/:id/members/me',
  requireAuth,
  requireRegistered,
  requireGroupMember,
  leaveGroupHandler,
);
router.delete(
  '/:id/members/:userId',
  requireAuth,
  requireRegistered,
  requireGroupAdmin,
  kickMemberHandler,
);
router.patch(
  '/:id/members/:userId',
  requireAuth,
  requireRegistered,
  requireGroupAdmin,
  changeMemberRoleHandler,
);

router.post(
  '/:id/code/regenerate',
  requireAuth,
  requireRegistered,
  requireGroupAdmin,
  regenerateCodeHandler,
);

// TICKET-P6-002 Slice C — sharing. Member-guarded, not admin-guarded:
// sharing your own ratings (or changing your own auto-share policy) needs
// no special privilege, just membership. Every write re-checks membership a
// second time inside its own locked transaction — see `shareService.ts`.
router.patch(
  '/:id/share-settings',
  requireAuth,
  requireRegistered,
  requireGroupMember,
  updateShareSettingsHandler,
);
router.put('/:id/shares', requireAuth, requireRegistered, requireGroupMember, bulkShareHandler);
router.delete(
  '/:id/shares/:ratingId',
  requireAuth,
  requireRegistered,
  requireGroupMember,
  unshareRatingHandler,
);
router.get(
  '/:id/activity',
  requireAuth,
  requireRegistered,
  requireGroupMember,
  userLimiter,
  getGroupActivityHandler,
);

export default router;

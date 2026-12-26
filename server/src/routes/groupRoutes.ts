import { Router, Request, Response, NextFunction } from 'express';
import { requireRegistered } from '../middlewares/authMiddleware.js';
import { joinLimiter } from '../middlewares/rateLimit.js';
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
  listGroupProductsHandler,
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

// Every group route requires authentication and `requireRegistered` — groups are a
// registered-only social feature. `:id` is always `Group.id`, a UUID — a
// non-UUID value 400s via `router.param` before any guard or controller
// runs; `:userId` (the member-scoped routes) gets the same treatment.
//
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

router.post('/', requireRegistered, createGroupHandler);
router.get('/', requireRegistered, listMyGroupsHandler);

// Static '/join' is registered ahead of '/:id' so it is never captured by the
// `:id` param (which would also 400 it — "join" is not a UUID). `joinLimiter`
// runs after `requireAuth` so it can key on `req.user.id`, guarding
// invite-code brute-forcing per account rather than per IP.
router.post('/join', requireRegistered, joinLimiter, joinGroupHandler);

<<<<<<< HEAD
router.get('/products', requireRegistered, listGroupProductsHandler);

router.get('/:id', requireAuth, requireRegistered, requireGroupMember, userLimiter, getGroupHandler);
router.patch('/:id', requireAuth, requireRegistered, requireGroupAdmin, renameGroupHandler);
router.delete('/:id', requireAuth, requireRegistered, requireGroupAdmin, deleteGroupHandler);
=======
router.get('/:id', requireRegistered, requireGroupMember, getGroupHandler);
router.patch('/:id', requireRegistered, requireGroupAdmin, renameGroupHandler);
router.delete('/:id', requireRegistered, requireGroupAdmin, deleteGroupHandler);
>>>>>>> agent/P8-006

// The literal '/members/me' route is registered ahead of the '/members/:userId'
// routes for the same reason '/join' precedes '/:id' above — "me" is not a
// UUID, so if the `:userId` routes were tried first, `router.param('userId', ...)`
// would 400 it before this ever had a chance to match.
router.delete(
  '/:id/members/me',
  requireRegistered,
  requireGroupMember,
  leaveGroupHandler,
);
router.delete(
  '/:id/members/:userId',
  requireRegistered,
  requireGroupAdmin,
  kickMemberHandler,
);
router.patch(
  '/:id/members/:userId',
  requireRegistered,
  requireGroupAdmin,
  changeMemberRoleHandler,
);

router.post(
  '/:id/code/regenerate',
  requireRegistered,
  requireGroupAdmin,
  regenerateCodeHandler,
);

router.patch(
  '/:id/share-settings',
  requireRegistered,
  requireGroupMember,
  updateShareSettingsHandler,
);
router.put('/:id/shares', requireRegistered, requireGroupMember, bulkShareHandler);
router.delete(
  '/:id/shares/:ratingId',
  requireRegistered,
  requireGroupMember,
  unshareRatingHandler,
);
router.get(
  '/:id/activity',
  requireRegistered,
  requireGroupMember,
  getGroupActivityHandler,
);

export default router;

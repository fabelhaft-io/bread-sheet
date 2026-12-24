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
// call in a loop and worth a per-user ceiling on top of the per-IP one; a
// group write already has its own hard ceiling — at most 20 group
// memberships and 100 members per group — so the number of writes one
// account can even attempt in a window is bounded by that cap long before
// `userLimiter`'s 60/15min would matter. `join` gets its own dedicated,
// stricter `joinLimiter` instead (see below) because it is the one write
// that takes caller-supplied, guessable input (the invite code).
router.param('id', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!isValidUuid(value)) {
    return res.status(400).json({ code: 'invalid_group_id' });
  }
  next();
});

router.param('userId', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!isValidUuid(value)) {
    return res.status(400).json({ code: 'invalid_user_id' });
  }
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

export default router;

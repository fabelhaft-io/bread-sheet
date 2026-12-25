import { Response, NextFunction } from 'express';
import { GroupScopedRequest } from '../middlewares/groupAuth.js';
import { ShareValidationError, validateBulkShare, validateShareSettings } from '../validators/shareValidator.js';
import { ForeignAutoShareCategoryError } from '../services/autoShareValidation.js';
import { NotGroupAdminError } from '../services/groupService.js';
import {
  ActivityCursorError,
  NotGroupMemberError,
  RatingNotFoundError,
  bulkShare,
  getGroupActivity,
  unshareRating,
  updateShareSettings,
} from '../services/shareService.js';
import logger from '../logger.js';

/**
 * TICKET-P6-002 Slice C — `/api/groups/:id/share-settings`, `/shares`,
 * `/shares/:ratingId` and `/activity`. Every route is mounted behind
 * `requireGroupMember` in `groupRoutes.ts` (member, not admin — sharing your
 * own ratings needs no special privilege), and every WRITE here re-checks
 * membership a second time, inside the service's own locked transaction
 * (see `shareService.ts`'s `assertActingMember` calls) — the router guard is
 * only ever the fast path.
 */

function handleShareServiceError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof ShareValidationError) {
    res.status(400).json({ code: 'invalid_field', field: err.field, message: err.message });
    return;
  }
  if (err instanceof ForeignAutoShareCategoryError) {
    res.status(400).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof RatingNotFoundError) {
    res.status(404).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof NotGroupMemberError) {
    res.status(403).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof NotGroupAdminError) {
    // Unreachable today (no admin-only route in this controller) but kept
    // for defence in depth / future-proofing, same reasoning as
    // `groupController.ts`'s `handleGroupServiceError`.
    res.status(403).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof ActivityCursorError) {
    res.status(400).json({ code: err.code, message: err.message });
    return;
  }
  next(err);
}

// PATCH /api/groups/:id/share-settings — body `{ autoShare, autoShareCategories? }`.
export const updateShareSettingsHandler = async (
  req: GroupScopedRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const input = validateShareSettings(req.body);
    const settings = await updateShareSettings(req.params.id as string, req.user!.id, input);
    res.json(settings);
  } catch (err) {
    handleShareServiceError(err, res, next);
  }
};

// PUT /api/groups/:id/shares — body `{ mode: 'ALL' | 'CATEGORIES' | 'SELECTED', categories?, ratingIds? }`.
export const bulkShareHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    const input = validateBulkShare(req.body);
    const result = await bulkShare(req.params.id as string, req.user!.id, input);
    res.json(result);
  } catch (err) {
    handleShareServiceError(err, res, next);
  }
};

// DELETE /api/groups/:id/shares/:ratingId — `:ratingId` is validated as a
// UUID by `router.param` in groupRoutes.ts before this runs.
export const unshareRatingHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    await unshareRating(req.params.id as string, req.user!.id, req.params.ratingId as string);
    res.status(204).send();
  } catch (err) {
    handleShareServiceError(err, res, next);
  }
};

// GET /api/groups/:id/activity?cursor=
export const getGroupActivityHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    const page = await getGroupActivity(req.params.id as string, req.query.cursor);
    res.json(page);
  } catch (err) {
    if (err instanceof ActivityCursorError) {
      res.status(400).json({ code: err.code, message: err.message });
      return;
    }
    logger.error(err);
    next(err);
  }
};

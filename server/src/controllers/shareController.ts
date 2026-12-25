import { Response, NextFunction } from 'express';
import { GroupScopedRequest } from '../middlewares/groupAuth.js';
import { ShareValidationError, validateBulkShare, validateShareSettings } from '../validators/shareValidator.js';
import { ForeignAutoShareCategoryError } from '../services/autoShareValidation.js';
import { NotGroupMemberError } from '../services/groupService.js';
import {
  ActivityCursorError,
  RatingNotFoundError,
  bulkShare,
  getGroupActivity,
  unshareRating,
  updateShareSettings,
} from '../services/shareService.js';
import logger from '../logger.js';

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
  next(err);
}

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

export const bulkShareHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    const input = validateBulkShare(req.body);
    const result = await bulkShare(req.params.id as string, req.user!.id, input);
    res.json(result);
  } catch (err) {
    handleShareServiceError(err, res, next);
  }
};

export const unshareRatingHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    await unshareRating(req.params.id as string, req.user!.id, req.params.ratingId as string);
    res.status(204).send();
  } catch (err) {
    handleShareServiceError(err, res, next);
  }
};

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

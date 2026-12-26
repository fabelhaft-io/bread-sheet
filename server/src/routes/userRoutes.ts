import { Router, Request, Response, NextFunction } from 'express';
import { syncLimiter } from '../middlewares/rateLimit.js';
import { isValidUuid } from '../validators/idValidator.js';
import { getMe, syncUser, updateMe } from '../controllers/userController.js';
import { getMyRatings } from '../controllers/ratingController.js';
import {
  createCategoryHandler,
  deleteCategoryHandler,
  listCategoriesHandler,
  mergeCategoryHandler,
  renameCategoryHandler,
} from '../controllers/categoryController.js';

const router = Router();

router.param('id', (req: Request, res: Response, next: NextFunction, value: string) => {
  if (!isValidUuid(value)) {
    return res.status(400).json({ code: 'invalid_category_id' });
  }
  next();
});

router.post('/sync', syncLimiter, syncUser);
// TICKET-P6-002 fix-cycle-1 — lets a client learn whether a display name is
// already set without guessing from a create/join 409.
router.get('/me', getMe);
router.patch('/me', updateMe);
router.get('/me/ratings', getMyRatings);

// TICKET-P6-003 — requireAuth only, deliberately NOT requireRegistered: a
// category is private to the caller by construction, so none of the
// accountability arguments behind requireRegistered apply (see
// docs/architecture/backend.md#categories).
router.get('/me/categories', listCategoriesHandler);
router.post('/me/categories', createCategoryHandler);
router.patch('/me/categories/:id', renameCategoryHandler);
router.delete('/me/categories/:id', deleteCategoryHandler);
router.post('/me/categories/:id/merge', mergeCategoryHandler);

export default router;

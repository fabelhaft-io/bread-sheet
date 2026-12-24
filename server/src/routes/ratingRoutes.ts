import { Router } from 'express';
import { requireAuth } from '../middlewares/authMiddleware.js';
import { userLimiter } from '../middlewares/rateLimit.js';
import { createRating } from '../controllers/ratingController.js';

const router = Router();

router.post('/', requireAuth, userLimiter, createRating);

// There is deliberately no route that lists a product's ratings: it would tell any
// caller who rated what. The caller's own ratings come from GET /api/users/me/ratings;
// other people's become visible only inside a shared group (TICKET-P6-002).

export default router;

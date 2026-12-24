import { Router } from 'express';
import { requireAuth, requireRegistered } from '../middlewares/authMiddleware.js';
import { createCustomProductHandler } from '../controllers/customProductController.js';

const router = Router();

// POST /api/custom-products — TICKET-P6-007. Registered users only; an
// anonymous session 403s before the handler runs. Rate-limited by the
// global `apiLimiter` mount in app.ts — not mounted again here (TICKET-P9-012
// removed a second, double-counting mount of the same instance).
router.post('/', requireAuth, requireRegistered, createCustomProductHandler);

export default router;

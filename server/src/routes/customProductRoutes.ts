import { Router } from 'express';
import { requireRegistered } from '../middlewares/authMiddleware.js';
import { createCustomProductHandler } from '../controllers/customProductController.js';

const router = Router();

// Registered users only.
router.post('/', requireRegistered, createCustomProductHandler);

export default router;

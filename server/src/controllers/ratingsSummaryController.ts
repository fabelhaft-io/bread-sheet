import { Response, NextFunction } from 'express';
import { AuthRequest } from '../middlewares/authMiddleware.js';
import { getProductRatingsSummary } from '../services/ratingsSummaryService.js';
import { ProductNotFoundError } from '../services/productVisibility.js';
import logger from '../logger.js';

export const getProductRatingsSummaryHandler = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const summary = await getProductRatingsSummary(req.user!.id, req.params.productId as string);
    res.json(summary);
  } catch (err) {
    if (err instanceof ProductNotFoundError) {
      res.status(404).json({ code: err.code, message: err.message });
      return;
    }
    logger.error(err);
    next(err);
  }
};

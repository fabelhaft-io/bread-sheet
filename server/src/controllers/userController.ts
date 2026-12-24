import { Response, NextFunction } from 'express';
import prisma from '../db.js';
import { AuthRequest } from '../middlewares/authMiddleware.js';
import { UserValidationError, validateUserUpdate } from '../validators/userValidator.js';
import logger from '../logger.js';

// POST /api/users/sync
// Upserts a User row using the Supabase user ID. Call this once after login.
export const syncUser = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { id, email } = req.user!;

    // Supabase anonymous users carry an empty-string email (''), not undefined.
    // `email` is @unique, and Postgres treats '' as a real value (so a second
    // anonymous user collides), but allows multiple NULLs. Normalise any
    // falsy email to null so anonymous sessions don't violate the constraint.
    const normalizedEmail = email || null;

    const user = await prisma.user.upsert({
      where: { id },
      update: { email: normalizedEmail },
      create: { id, email: normalizedEmail },
    });

    logger.info(`User synced: ${user.id}`);
    res.status(200).json(user);
  } catch (error) {
    logger.error(error);
    next(error);
  }
};

// PATCH /api/users/me — body `{ username }` (TICKET-P6-002 Slice A). Today's
// only editable field: 2–30 chars after trim, the display name groups show
// to fellow members. `requireAuth` only — setting one's own display name
// touches no other user's data and is harmless (if pointless) for an
// anonymous session; `requireRegistered` lives on the group routes that
// actually consume it. Never echoes `email` back — this response is
// deliberately a narrower shape than `syncUser`'s.
export const updateMe = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { username } = validateUserUpdate(req.body);
    const user = await prisma.user.update({
      where: { id: req.user!.id },
      data: { username },
      select: { id: true, username: true },
    });
    res.json(user);
  } catch (err) {
    if (err instanceof UserValidationError) {
      return res.status(400).json({ code: 'invalid_field', field: err.field, message: err.message });
    }
    logger.error(err);
    next(err);
  }
};

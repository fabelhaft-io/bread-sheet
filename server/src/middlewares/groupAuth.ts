import { Response, NextFunction } from 'express';
import prisma from '../db.js';
import { GroupAutoShare, GroupRole } from '../generated/prisma_client/enums.js';
import { AuthRequest } from './authMiddleware.js';

/**
 * Composable router-level group-authorization guards. Neither middleware
 * inlines its check into a controller; both run strictly between
 * `requireAuth` and the controller, and both attach the looked-up
 * `GroupMember` row to the request so the controller never has to re-query
 * it (or re-derive the authorization decision) for itself.
 *
 * **A non-member gets `403`, never `404`, from every group endpoint — and a
 * group that does not exist at all answers with the exact same `403` body.**
 * Both guards run one lookup keyed on `(userId, groupId)`; a missing row
 * means "not a member", and that is indistinguishable here from "no such
 * group" — an outsider cannot use this API to learn whether a given group id
 * is real, only whether *they* can see it.
 */
// TICKET-P6-002 Slice C — `autoShare`/`autoShareCategories` are selected
// here too (not just `role`), so `getGroupHandler` can pass the caller's own
// share settings straight into `getGroupDetail` without a second query.
export interface GroupMembershipRow {
  id: string;
  userId: string;
  groupId: string;
  role: GroupRole;
  autoShare: GroupAutoShare;
  autoShareCategories: string[];
}

export interface GroupScopedRequest extends AuthRequest {
  groupMembership?: GroupMembershipRow;
}

const NOT_A_MEMBER_BODY = { code: 'not_a_group_member', message: 'You are not a member of this group' };
const ADMIN_REQUIRED_BODY = { code: 'group_admin_required', message: 'Only a group admin can do that' };

async function findMembership(userId: string, groupId: string): Promise<GroupMembershipRow | null> {
  return prisma.groupMember.findUnique({
    where: { userId_groupId: { userId, groupId } },
    select: {
      id: true,
      userId: true,
      groupId: true,
      role: true,
      autoShare: true,
      autoShareCategories: true,
    },
  });
}

/** Requires the caller to be a member (any role) of `:id`. 403s otherwise — see the module docstring. */
export async function requireGroupMember(
  req: GroupScopedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const groupId = req.params.id as string;
    const membership = await findMembership(req.user!.id, groupId);
    if (!membership) {
      res.status(403).json(NOT_A_MEMBER_BODY);
      return;
    }
    req.groupMembership = membership;
    next();
  } catch (err) {
    next(err);
  }
}

/** Requires the caller to be an ADMIN of `:id`. 403s a non-member and a plain MEMBER identically to `requireGroupMember`'s 403. */
export async function requireGroupAdmin(
  req: GroupScopedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const groupId = req.params.id as string;
    const membership = await findMembership(req.user!.id, groupId);
    if (!membership) {
      res.status(403).json(NOT_A_MEMBER_BODY);
      return;
    }
    if (membership.role !== GroupRole.ADMIN) {
      res.status(403).json(ADMIN_REQUIRED_BODY);
      return;
    }
    req.groupMembership = membership;
    next();
  } catch (err) {
    next(err);
  }
}

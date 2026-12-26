import { listGroupProducts } from '../services/ratingsSummaryService.js';
import { Response, NextFunction } from 'express';
import { GroupScopedRequest } from '../middlewares/groupAuth.js';
import { AuthRequest } from '../middlewares/authMiddleware.js';
import {
  GroupValidationError,
  validateGroupCreate,
  validateGroupJoin,
  validateGroupRename,
  validateGroupRoleChange,
} from '../validators/groupValidator.js';
import { ShareValidationError } from '../validators/shareValidator.js';
import { ForeignAutoShareCategoryError } from '../services/autoShareValidation.js';
import {
  AlreadyMemberError,
  CannotKickSelfError,
  GroupFullError,
  GroupLimitError,
  GroupNotFoundError,
  LastAdminError,
  MemberNotFoundError,
  NotGroupAdminError,
  NotGroupMemberError,
  UsernameRequiredError,
  changeMemberRole,
  createGroup,
  deleteGroup,
  getGroupDetail,
  joinGroup,
  kickMember,
  leaveGroup,
  listMyGroups,
  regenerateInviteCode,
  renameGroup,
  type CreatedGroup,
  type GroupDetail,
  type GroupMemberView,
  type GroupSummary,
} from '../services/groupService.js';

/**
 * TICKET-P6-002 Slice A — `/api/groups`. Every route is `requireAuth` +
 * `requireRegistered` (groups are a registered-only social feature), plus
 * `requireGroupMember`/`requireGroupAdmin` where the route is scoped to one
 * group (see `middlewares/groupAuth.ts`) — those guards run in the router,
 * never inline here.
 */

function serializeSummary(group: GroupSummary) {
  return {
    id: group.id,
    name: group.name,
    createdAt: group.createdAt,
    memberCount: group.memberCount,
    myRole: group.myRole,
    autoShare: group.autoShare,
    autoShareCategories: group.autoShareCategories,
  };
}

function serializeMember(member: GroupMemberView) {
  return {
    userId: member.userId,
    username: member.username,
    role: member.role,
    joinedAt: member.joinedAt,
  };
}

// fix-cycle-1 — `code` is omitted entirely for a non-admin caller rather
// than sent as `code: null`, the same convention `serializeProduct` uses for
// `submittedByUserId`: advertising "a code exists and is being withheld"
// is a weaker shape than simply not mentioning the field at all.
function serializeDetail(group: GroupDetail) {
  return {
    ...serializeSummary(group),
    ...(group.code !== null ? { code: group.code } : {}),
    members: group.members.map(serializeMember),
  };
}

function handleGroupServiceError(
  err: unknown,
  res: Response,
  next: NextFunction,
): void {
  if (err instanceof GroupValidationError) {
    res.status(400).json({ code: 'invalid_field', field: err.field, message: err.message });
    return;
  }
  if (err instanceof ShareValidationError) {
    res.status(400).json({ code: 'invalid_field', field: err.field, message: err.message });
    return;
  }
  if (err instanceof ForeignAutoShareCategoryError) {
    res.status(400).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof UsernameRequiredError) {
    res.status(409).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof GroupLimitError) {
    res.status(409).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof GroupNotFoundError) {
    res.status(404).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof AlreadyMemberError) {
    res.status(409).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof GroupFullError) {
    res.status(409).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof CannotKickSelfError) {
    // fix-cycle-1 — a request-SHAPE error ("use leave instead"), not an
    // authorization failure (the caller genuinely is an admin): `400` lets a
    // client branch on status alone instead of having to inspect `code` to
    // tell "you may not do this at all" apart from "you asked for the wrong
    // endpoint".
    res.status(400).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof MemberNotFoundError) {
    res.status(404).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof LastAdminError) {
    res.status(409).json({ code: err.code, message: err.message });
    return;
  }
  // fix-cycle-1 F1/F6 — the in-transaction re-checks answer with the exact
  // same bodies `middlewares/groupAuth.ts`'s router guards use, so a client
  // can't distinguish "never authorized" from "authorization changed while
  // the request was in flight".
  if (err instanceof NotGroupAdminError) {
    res.status(403).json({ code: err.code, message: err.message });
    return;
  }
  if (err instanceof NotGroupMemberError) {
    res.status(403).json({ code: err.code, message: err.message });
    return;
  }
  next(err);
}

// POST /api/groups — body `{ name, autoShare?, autoShareCategories? }`.
export const createGroupHandler = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { name, autoShare, autoShareCategories } = validateGroupCreate(req.body);
    const group: CreatedGroup = await createGroup(req.user!.id, name, { autoShare, autoShareCategories });
    res.status(201).json({ group: serializeSummary(group), code: group.code });
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// GET /api/groups
export const listMyGroupsHandler = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const groups = await listMyGroups(req.user!.id);
    res.json(groups.map(serializeSummary));
  } catch (err) {
    next(err);
  }
};

export const listGroupProductsHandler = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    res.json({ products: await listGroupProducts(req.user!.id) });
  } catch (err) {
    next(err);
  }
};

// GET /api/groups/:id — requireGroupMember has already run.
export const getGroupHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    const detail = await getGroupDetail(req.params.id as string, req.groupMembership!);
    res.json(serializeDetail(detail));
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// PATCH /api/groups/:id — requireGroupAdmin has already run. Body `{ name }`.
export const renameGroupHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    const { name } = validateGroupRename(req.body);
    const group = await renameGroup(req.params.id as string, req.user!.id, name);
    res.json(serializeSummary(group));
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// DELETE /api/groups/:id — requireGroupAdmin has already run.
export const deleteGroupHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    await deleteGroup(req.params.id as string, req.user!.id);
    res.status(204).send();
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// POST /api/groups/join — body `{ code }`.
export const joinGroupHandler = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { code } = validateGroupJoin(req.body);
    const group = await joinGroup(req.user!.id, code);
    res.status(200).json({ group: serializeSummary(group) });
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// DELETE /api/groups/:id/members/me — requireGroupMember has already run.
export const leaveGroupHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    await leaveGroup(req.params.id as string, req.user!.id);
    res.status(204).send();
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// DELETE /api/groups/:id/members/:userId — requireGroupAdmin has already run.
export const kickMemberHandler = async (req: GroupScopedRequest, res: Response, next: NextFunction) => {
  try {
    await kickMember(req.params.id as string, req.user!.id, req.params.userId as string);
    res.status(204).send();
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// PATCH /api/groups/:id/members/:userId — requireGroupAdmin has already run. Body `{ role }`.
export const changeMemberRoleHandler = async (
  req: GroupScopedRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { role } = validateGroupRoleChange(req.body);
    const member = await changeMemberRole(req.params.id as string, req.user!.id, req.params.userId as string, role);
    res.json(serializeMember(member));
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

// POST /api/groups/:id/code/regenerate — requireGroupAdmin has already run.
export const regenerateCodeHandler = async (
  req: GroupScopedRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const code = await regenerateInviteCode(req.params.id as string, req.user!.id);
    res.json({ code });
  } catch (err) {
    handleGroupServiceError(err, res, next);
  }
};

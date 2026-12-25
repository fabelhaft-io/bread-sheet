import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const mockCreateGroup = vi.hoisted(() => vi.fn());
const mockListMyGroups = vi.hoisted(() => vi.fn());
const mockGetGroupDetail = vi.hoisted(() => vi.fn());
const mockRenameGroup = vi.hoisted(() => vi.fn());
const mockDeleteGroup = vi.hoisted(() => vi.fn());
const mockJoinGroup = vi.hoisted(() => vi.fn());
const mockLeaveGroup = vi.hoisted(() => vi.fn());
const mockKickMember = vi.hoisted(() => vi.fn());
const mockChangeMemberRole = vi.hoisted(() => vi.fn());
const mockRegenerateInviteCode = vi.hoisted(() => vi.fn());

vi.mock('../services/groupService.js', async () => {
  const actual = await vi.importActual<typeof import('../services/groupService.js')>(
    '../services/groupService.js',
  );
  return {
    ...actual,
    createGroup: mockCreateGroup,
    listMyGroups: mockListMyGroups,
    getGroupDetail: mockGetGroupDetail,
    renameGroup: mockRenameGroup,
    deleteGroup: mockDeleteGroup,
    joinGroup: mockJoinGroup,
    leaveGroup: mockLeaveGroup,
    kickMember: mockKickMember,
    changeMemberRole: mockChangeMemberRole,
    regenerateInviteCode: mockRegenerateInviteCode,
  };
});

// Pulled in transitively by app.ts's other routes; stub to keep this test DB-free.
vi.mock('../db.js', () => ({ default: {} }));

const session = vi.hoisted(() => ({
  user: { id: 'user-1', email: 'test@test.com', isAnonymous: false } as
    | { id: string; email: string | undefined; isAnonymous: boolean }
    | null,
}));

vi.mock('../middlewares/authMiddleware.js', () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (!session.user) return res.status(401).json({ error: 'unauthorised' });
    req.user = session.user;
    next();
  },
  requireRegistered: (req: any, res: any, next: any) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.isAnonymous) return res.status(403).json({ error: 'Registration required' });
    next();
  },
}));

// This file is a pure controller/wiring test: real enforcement of
// requireGroupMember/requireGroupAdmin (membership lookups, the identical
// 403 for "non-member" vs "no such group") is covered by
// middlewares/groupAuth.test.ts and by the real-DB integration suite. Here
// the guard always "passes" and hands the controller a configurable
// membership row, so these tests isolate validation/serialization/error
// mapping instead.
const groupSession = vi.hoisted(() => ({
  membership: { id: 'm1', userId: 'user-1', groupId: '', role: 'MEMBER' as 'MEMBER' | 'ADMIN' },
}));

vi.mock('../middlewares/groupAuth.js', () => ({
  requireGroupMember: (req: any, _res: any, next: any) => {
    req.groupMembership = { ...groupSession.membership, groupId: req.params.id };
    next();
  },
  requireGroupAdmin: (req: any, _res: any, next: any) => {
    req.groupMembership = { ...groupSession.membership, role: 'ADMIN', groupId: req.params.id };
    next();
  },
}));

vi.mock('../middlewares/rateLimit.js', () => ({
  apiLimiter: (_req: any, _res: any, next: any) => next(),
  userLimiter: (_req: any, _res: any, next: any) => next(),
  syncLimiter: (_req: any, _res: any, next: any) => next(),
  joinLimiter: (_req: any, _res: any, next: any) => next(),
}));

import app from '../app.js';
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
} from '../services/groupService.js';

const GROUP_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_USER_ID = '22222222-2222-4222-8222-222222222222';

function resetSession() {
  session.user = { id: 'user-1', email: 'test@test.com', isAnonymous: false };
  groupSession.membership = { id: 'm1', userId: 'user-1', groupId: '', role: 'MEMBER' };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSession();
});

describe('POST /api/groups', () => {
  it('creates a group and returns the summary plus the code', async () => {
    mockCreateGroup.mockResolvedValue({
      id: GROUP_ID,
      name: 'Household',
      createdAt: new Date('2026-01-01'),
      memberCount: 1,
      myRole: 'ADMIN',
      code: 'ABCD2345',
      autoShare: 'NONE',
      autoShareCategories: [],
    });
    const res = await request(app)
      .post('/api/groups')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Household' });
    expect(res.status).toBe(201);
    expect(res.body.code).toBe('ABCD2345');
    expect(res.body.group).toEqual({
      id: GROUP_ID,
      name: 'Household',
      createdAt: new Date('2026-01-01').toISOString(),
      memberCount: 1,
      myRole: 'ADMIN',
      autoShare: 'NONE',
      autoShareCategories: [],
    });
    expect(mockCreateGroup).toHaveBeenCalledWith('user-1', 'Household', {
      autoShare: 'NONE',
      autoShareCategories: [],
    });
  });

  it('passes the founder\'s own share settings through to the service', async () => {
    mockCreateGroup.mockResolvedValue({
      id: GROUP_ID,
      name: 'Household',
      createdAt: new Date('2026-01-01'),
      memberCount: 1,
      myRole: 'ADMIN',
      code: 'ABCD2345',
      autoShare: 'ALL',
      autoShareCategories: [],
    });
    const res = await request(app)
      .post('/api/groups')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Household', autoShare: 'ALL' });
    expect(res.status).toBe(201);
    expect(mockCreateGroup).toHaveBeenCalledWith('user-1', 'Household', {
      autoShare: 'ALL',
      autoShareCategories: [],
    });
  });

  it('403s an anonymous caller', async () => {
    session.user = { id: 'anon-1', email: undefined, isAnonymous: true };
    const res = await request(app)
      .post('/api/groups')
      .set('Authorization', 'Bearer anon-token')
      .send({ name: 'Household' });
    expect(res.status).toBe(403);
    expect(mockCreateGroup).not.toHaveBeenCalled();
  });

  it('returns 400 invalid_field for an unknown body key, never calling the service', async () => {
    const res = await request(app)
      .post('/api/groups')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Household', ownerEmail: 'a@b.com' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_field');
    expect(mockCreateGroup).not.toHaveBeenCalled();
  });

  it('returns 400 invalid_field for an invalid autoShare value', async () => {
    const res = await request(app)
      .post('/api/groups')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Household', autoShare: 'EVERYONE' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_field');
    expect(mockCreateGroup).not.toHaveBeenCalled();
  });

  it('returns 409 username_required', async () => {
    mockCreateGroup.mockRejectedValue(new UsernameRequiredError());
    const res = await request(app)
      .post('/api/groups')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Household' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('username_required');
  });

  it('returns 409 group_limit_reached', async () => {
    mockCreateGroup.mockRejectedValue(new GroupLimitError());
    const res = await request(app)
      .post('/api/groups')
      .set('Authorization', 'Bearer token')
      .send({ name: 'Household' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('group_limit_reached');
  });
});

describe('GET /api/groups', () => {
  it('returns the caller\'s groups', async () => {
    mockListMyGroups.mockResolvedValue([
      { id: GROUP_ID, name: 'Household', createdAt: new Date('2026-01-01'), memberCount: 2, myRole: 'ADMIN' },
    ]);
    const res = await request(app).get('/api/groups').set('Authorization', 'Bearer token');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(mockListMyGroups).toHaveBeenCalledWith('user-1');
  });
});

describe('GET /api/groups/:id', () => {
  it('returns 400 for a non-UUID id', async () => {
    const res = await request(app).get('/api/groups/not-a-uuid').set('Authorization', 'Bearer token');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_group_id');
    expect(mockGetGroupDetail).not.toHaveBeenCalled();
  });

  it('includes the invite code and member list for an ADMIN caller', async () => {
    groupSession.membership.role = 'ADMIN';
    mockGetGroupDetail.mockResolvedValue({
      id: GROUP_ID,
      name: 'Household',
      createdAt: new Date('2026-01-01'),
      memberCount: 1,
      myRole: 'ADMIN',
      code: 'ABCD2345',
      autoShare: 'NONE',
      autoShareCategories: [],
      members: [{ userId: 'user-1', username: 'Jano', role: 'ADMIN', joinedAt: new Date('2026-01-01') }],
    });
    const res = await request(app).get(`/api/groups/${GROUP_ID}`).set('Authorization', 'Bearer token');
    expect(res.status).toBe(200);
    expect(res.body.code).toBe('ABCD2345');
    expect(res.body.members).toHaveLength(1);
    expect(mockGetGroupDetail).toHaveBeenCalledWith(GROUP_ID, {
      ...groupSession.membership,
      role: 'ADMIN',
      groupId: GROUP_ID,
    });
  });

  it('omits the invite code for a plain MEMBER caller', async () => {
    mockGetGroupDetail.mockResolvedValue({
      id: GROUP_ID,
      name: 'Household',
      createdAt: new Date('2026-01-01'),
      memberCount: 2,
      myRole: 'MEMBER',
      code: null,
      autoShare: 'NONE',
      autoShareCategories: [],
      members: [],
    });
    const res = await request(app).get(`/api/groups/${GROUP_ID}`).set('Authorization', 'Bearer token');
    expect(res.status).toBe(200);
    // fix-cycle-1 — omitted entirely, not sent as `code: null` (same
    // convention as `serializeProduct`'s `submittedByUserId`).
    expect(res.body).not.toHaveProperty('code');
    expect(mockGetGroupDetail).toHaveBeenCalledWith(GROUP_ID, {
      ...groupSession.membership,
      groupId: GROUP_ID,
    });
  });

  // fix-cycle-1 F6 — a group deleted between the guard's lookup and this
  // read now answers the same uniform 403 as a non-member, not a 404.
  it('returns 403 not_a_group_member when the group was deleted in the race window', async () => {
    mockGetGroupDetail.mockRejectedValue(new NotGroupMemberError());
    const res = await request(app).get(`/api/groups/${GROUP_ID}`).set('Authorization', 'Bearer token');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'not_a_group_member', message: 'You are not a member of this group' });
  });
});

describe('PATCH /api/groups/:id', () => {
  it('renames the group', async () => {
    mockRenameGroup.mockResolvedValue({
      id: GROUP_ID,
      name: 'New Name',
      createdAt: new Date('2026-01-01'),
      memberCount: 1,
      myRole: 'ADMIN',
    });
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ name: 'New Name' });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('New Name');
    expect(mockRenameGroup).toHaveBeenCalledWith(GROUP_ID, 'user-1', 'New Name');
  });

  it('returns 400 for an unknown field', async () => {
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ name: 'New Name', autoShareCategories: [] });
    expect(res.status).toBe(400);
    expect(mockRenameGroup).not.toHaveBeenCalled();
  });

  // fix-cycle-1 F1 — the service re-checks the actor's own role inside its
  // locked transaction, since the router guard's check predates the lock.
  it('returns 403 group_admin_required when the service\'s in-transaction re-check fails', async () => {
    mockRenameGroup.mockRejectedValue(new NotGroupAdminError());
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ name: 'New Name' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'group_admin_required', message: 'Only a group admin can do that' });
  });
});

describe('DELETE /api/groups/:id', () => {
  it('deletes the group and returns 204', async () => {
    mockDeleteGroup.mockResolvedValue(undefined);
    const res = await request(app).delete(`/api/groups/${GROUP_ID}`).set('Authorization', 'Bearer token');
    expect(res.status).toBe(204);
    expect(mockDeleteGroup).toHaveBeenCalledWith(GROUP_ID, 'user-1');
  });

  // fix-cycle-1 F1
  it('returns 403 group_admin_required when the service\'s in-transaction re-check fails', async () => {
    mockDeleteGroup.mockRejectedValue(new NotGroupAdminError());
    const res = await request(app).delete(`/api/groups/${GROUP_ID}`).set('Authorization', 'Bearer token');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'group_admin_required', message: 'Only a group admin can do that' });
  });
});

describe('POST /api/groups/join', () => {
  it('joins and returns the group summary', async () => {
    mockJoinGroup.mockResolvedValue({
      id: GROUP_ID,
      name: 'Household',
      createdAt: new Date('2026-01-01'),
      memberCount: 2,
      myRole: 'MEMBER',
    });
    const res = await request(app)
      .post('/api/groups/join')
      .set('Authorization', 'Bearer token')
      .send({ code: 'abcd-2345' });
    expect(res.status).toBe(200);
    expect(res.body.group.myRole).toBe('MEMBER');
    expect(mockJoinGroup).toHaveBeenCalledWith('user-1', 'abcd-2345');
  });

  it('returns 404 group_not_found for an unknown code', async () => {
    mockJoinGroup.mockRejectedValue(new GroupNotFoundError());
    const res = await request(app)
      .post('/api/groups/join')
      .set('Authorization', 'Bearer token')
      .send({ code: 'ZZZZZZZZ' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('group_not_found');
  });

  it('returns 409 already_member', async () => {
    mockJoinGroup.mockRejectedValue(new AlreadyMemberError());
    const res = await request(app)
      .post('/api/groups/join')
      .set('Authorization', 'Bearer token')
      .send({ code: 'ABCD2345' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('already_member');
  });

  it('returns 409 group_full', async () => {
    mockJoinGroup.mockRejectedValue(new GroupFullError());
    const res = await request(app)
      .post('/api/groups/join')
      .set('Authorization', 'Bearer token')
      .send({ code: 'ABCD2345' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('group_full');
  });

  it('returns 409 username_required', async () => {
    mockJoinGroup.mockRejectedValue(new UsernameRequiredError());
    const res = await request(app)
      .post('/api/groups/join')
      .set('Authorization', 'Bearer token')
      .send({ code: 'ABCD2345' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('username_required');
  });
});

describe('DELETE /api/groups/:id/members/me', () => {
  it('leaves the group and returns 204', async () => {
    mockLeaveGroup.mockResolvedValue({ groupDeleted: false });
    const res = await request(app)
      .delete(`/api/groups/${GROUP_ID}/members/me`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(204);
    expect(mockLeaveGroup).toHaveBeenCalledWith(GROUP_ID, 'user-1');
  });

  it('returns 409 last_admin', async () => {
    mockLeaveGroup.mockRejectedValue(new LastAdminError('promote someone first'));
    const res = await request(app)
      .delete(`/api/groups/${GROUP_ID}/members/me`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('last_admin');
  });
});

describe('DELETE /api/groups/:id/members/:userId', () => {
  it('kicks the member and returns 204', async () => {
    mockKickMember.mockResolvedValue(undefined);
    const res = await request(app)
      .delete(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(204);
    expect(mockKickMember).toHaveBeenCalledWith(GROUP_ID, 'user-1', TARGET_USER_ID);
  });

  it('returns 400 for a non-UUID target id', async () => {
    const res = await request(app)
      .delete(`/api/groups/${GROUP_ID}/members/not-a-uuid`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_user_id');
    expect(mockKickMember).not.toHaveBeenCalled();
  });

  it('returns 400 cannot_kick_self (a shape error, not an authorization failure)', async () => {
    mockKickMember.mockRejectedValue(new CannotKickSelfError());
    const res = await request(app)
      .delete(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('cannot_kick_self');
  });

  it('returns 404 member_not_found', async () => {
    mockKickMember.mockRejectedValue(new MemberNotFoundError());
    const res = await request(app)
      .delete(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('member_not_found');
  });

  // fix-cycle-1 F1
  it('returns 403 group_admin_required when the service\'s in-transaction re-check fails', async () => {
    mockKickMember.mockRejectedValue(new NotGroupAdminError());
    const res = await request(app)
      .delete(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'group_admin_required', message: 'Only a group admin can do that' });
  });
});

describe('PATCH /api/groups/:id/members/:userId', () => {
  it('changes the role and returns the serialized member', async () => {
    mockChangeMemberRole.mockResolvedValue({
      userId: TARGET_USER_ID,
      username: 'Alex',
      role: 'ADMIN',
      joinedAt: new Date('2026-01-01'),
    });
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ role: 'ADMIN' });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('ADMIN');
    expect(mockChangeMemberRole).toHaveBeenCalledWith(GROUP_ID, 'user-1', TARGET_USER_ID, 'ADMIN');
  });

  it('returns 400 for an invalid role value', async () => {
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ role: 'OWNER' });
    expect(res.status).toBe(400);
    expect(mockChangeMemberRole).not.toHaveBeenCalled();
  });

  it('returns 409 last_admin on a blocked demotion', async () => {
    mockChangeMemberRole.mockRejectedValue(new LastAdminError('promote someone first'));
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ role: 'MEMBER' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('last_admin');
  });

  it('returns 404 member_not_found', async () => {
    mockChangeMemberRole.mockRejectedValue(new MemberNotFoundError());
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ role: 'ADMIN' });
    expect(res.status).toBe(404);
  });

  // fix-cycle-1 F1
  it('returns 403 group_admin_required when the service\'s in-transaction re-check fails', async () => {
    mockChangeMemberRole.mockRejectedValue(new NotGroupAdminError());
    const res = await request(app)
      .patch(`/api/groups/${GROUP_ID}/members/${TARGET_USER_ID}`)
      .set('Authorization', 'Bearer token')
      .send({ role: 'ADMIN' });
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'group_admin_required', message: 'Only a group admin can do that' });
  });
});

describe('POST /api/groups/:id/code/regenerate', () => {
  it('returns the new code', async () => {
    mockRegenerateInviteCode.mockResolvedValue('NEWCODE1');
    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/code/regenerate`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ code: 'NEWCODE1' });
    expect(mockRegenerateInviteCode).toHaveBeenCalledWith(GROUP_ID, 'user-1');
  });

  // fix-cycle-1 F1
  it('returns 403 group_admin_required when the service\'s in-transaction re-check fails', async () => {
    mockRegenerateInviteCode.mockRejectedValue(new NotGroupAdminError());
    const res = await request(app)
      .post(`/api/groups/${GROUP_ID}/code/regenerate`)
      .set('Authorization', 'Bearer token');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'group_admin_required', message: 'Only a group admin can do that' });
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const mockFindUnique = vi.hoisted(() => vi.fn());
vi.mock('../db.js', () => ({ default: { groupMember: { findUnique: mockFindUnique } } }));

import { requireGroupAdmin, requireGroupMember } from './groupAuth.js';

function buildApp(guard: typeof requireGroupMember) {
  const app = express();
  app.use((req: any, _res, next) => {
    req.user = { id: 'caller-1', isAnonymous: false };
    next();
  });
  app.get('/groups/:id', guard, (req: any, res) => {
    res.status(200).json({ ok: true, membership: req.groupMembership });
  });
  return app;
}

beforeEach(() => {
  mockFindUnique.mockReset();
});

describe('requireGroupMember', () => {
  const app = buildApp(requireGroupMember);

  it('attaches the membership row and calls next() for a member', async () => {
    mockFindUnique.mockResolvedValue({
      id: 'm1',
      userId: 'caller-1',
      groupId: 'g1',
      role: 'MEMBER',
      autoShare: 'NONE',
      autoShareCategories: [],
    });
    const res = await request(app).get('/groups/g1');
    expect(res.status).toBe(200);
    expect(res.body.membership).toEqual({
      id: 'm1',
      userId: 'caller-1',
      groupId: 'g1',
      role: 'MEMBER',
      autoShare: 'NONE',
      autoShareCategories: [],
    });
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { userId_groupId: { userId: 'caller-1', groupId: 'g1' } },
      select: { id: true, userId: true, groupId: true, role: true, autoShare: true, autoShareCategories: true },
    });
  });

  it('returns 403 not_a_group_member when no membership row exists', async () => {
    mockFindUnique.mockResolvedValue(null);
    const res = await request(app).get('/groups/g1');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'not_a_group_member', message: 'You are not a member of this group' });
  });

  // fix-cycle-1 F9 — the earlier version of this test set the SAME mock
  // return (`null`) for both halves, which freezes exactly the state that
  // would distinguish "non-member of a real group" from "no such group" —
  // it could not fail against any implementation. The real, DB-backed proof
  // (distinct membership rows vs. no group row at all, asserting
  // byte-identical bodies) lives in
  // `__tests__/integration/group.integration.test.ts`'s
  // `requireGroupMember / requireGroupAdmin against real rows` block; this
  // unit test only confirms the guard's OWN 403 body is the single constant
  // `NOT_A_MEMBER_BODY` regardless of which `groupId` was looked up, which a
  // mocked `db.js` genuinely can assert.
  it('answers with the exact same 403 body regardless of which groupId was looked up', async () => {
    mockFindUnique.mockResolvedValue(null);
    const resA = await request(app).get('/groups/a-real-group-caller-is-not-in');
    mockFindUnique.mockResolvedValue(null);
    const resB = await request(app).get('/groups/does-not-exist-at-all');
    expect(resA.status).toBe(403);
    expect(resB.status).toBe(403);
    expect(resA.body).toEqual({ code: 'not_a_group_member', message: 'You are not a member of this group' });
    expect(resB.body).toEqual(resA.body);
  });

  it('propagates a lookup failure to the error handler instead of hanging', async () => {
    mockFindUnique.mockRejectedValue(new Error('db down'));
    const app2 = express();
    app2.use((req: any, _res, next) => {
      req.user = { id: 'caller-1', isAnonymous: false };
      next();
    });
    app2.get('/groups/:id', requireGroupMember, (_req, res) => res.status(200).json({ ok: true }));
    app2.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: 'boom' }));
    const res = await request(app2).get('/groups/g1');
    expect(res.status).toBe(500);
  });
});

describe('requireGroupAdmin', () => {
  const app = buildApp(requireGroupAdmin);

  it('calls next() for an ADMIN and attaches the membership row', async () => {
    mockFindUnique.mockResolvedValue({ id: 'm1', userId: 'caller-1', groupId: 'g1', role: 'ADMIN' });
    const res = await request(app).get('/groups/g1');
    expect(res.status).toBe(200);
    expect(res.body.membership.role).toBe('ADMIN');
  });

  it('returns 403 group_admin_required for a plain MEMBER', async () => {
    mockFindUnique.mockResolvedValue({ id: 'm1', userId: 'caller-1', groupId: 'g1', role: 'MEMBER' });
    const res = await request(app).get('/groups/g1');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'group_admin_required', message: 'Only a group admin can do that' });
  });

  it('returns the same 403 not_a_group_member body as requireGroupMember for a non-member', async () => {
    mockFindUnique.mockResolvedValue(null);
    const res = await request(app).get('/groups/g1');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 'not_a_group_member', message: 'You are not a member of this group' });
  });
});

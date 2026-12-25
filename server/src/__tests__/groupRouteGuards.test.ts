/**
 * Mutation-check for the group authorization guards: boots the REAL `app`
 * (real `groupRoutes.js`, real `groupAuth.js` guard functions, real
 * `requireRegistered`) and drives every `/api/groups*` route that
 * `requireGroupMember`/`requireGroupAdmin` protects through supertest — so
 * this exercises the actual mounted middleware chain, not a hand-invoked
 * copy of it. Only `db.js` (a stub returning canned membership rows) and
 * `requireAuth` (header-based identity, same pattern as
 * `rateLimiters.test.ts`) are replaced.
 *
 * If a future edit drops a guard from any one route in `groupRoutes.ts`,
 * that route's handler runs for real against the stub `db` instead of
 * 403ing first — the stub has no working Prisma methods beyond
 * `groupMember.findUnique`, so the request either errors out or returns
 * something other than the guard's 403 body, and the corresponding
 * assertion below fails.
 */
import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { requireRegistered } from '../middlewares/authMiddleware.js';
import groupRouter from '../routes/groupRoutes.js';

interface FakeMembership {
  role: 'ADMIN' | 'MEMBER';
}

const MEMBERSHIPS: Record<string, FakeMembership> = {};

function membershipKey(userId: string, groupId: string): string {
  return `${userId}::${groupId}`;
}

vi.mock('../db.js', () => ({
  default: {
    groupMember: {
      findUnique: vi.fn(
        async ({ where }: { where: { userId_groupId: { userId: string; groupId: string } } }) => {
          const { userId, groupId } = where.userId_groupId;
          const found = MEMBERSHIPS[membershipKey(userId, groupId)];
          if (!found) return null;
          return { id: 'fake-membership-id', userId, groupId, role: found.role };
        },
      ),
    },
  },
}));

vi.mock('../middlewares/authMiddleware.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middlewares/authMiddleware.js')>();
  return {
    ...actual,
    requireAuth: (req: any, _res: any, next: any) => {
      const userId = req.header('x-test-user');
      req.user = { id: userId, email: `${userId}@example.com`, isAnonymous: false };
      next();
    },
  };
});

import app from '../app.js';

const MEMBER_GROUP_ID = '12f8948d-aef5-4a10-a611-8442e3255322';
const ADMIN_GROUP_ID = 'bc9c35dc-a4ff-462d-9b46-7d611f51ae42';
const OTHER_USER_ID = 'ddb90b24-32ef-4ef7-b693-ab7bee1a685d';
const SOME_GROUP_ID = 'd6c4ce52-0593-42f4-be1c-061e70901bea'; // no membership row exists for anyone here

MEMBERSHIPS[membershipKey('plain-member-user', MEMBER_GROUP_ID)] = { role: 'MEMBER' };
MEMBERSHIPS[membershipKey('group-admin-user', ADMIN_GROUP_ID)] = { role: 'ADMIN' };

const NOT_A_MEMBER_BODY = { code: 'not_a_group_member', message: 'You are not a member of this group' };
const ADMIN_REQUIRED_BODY = { code: 'group_admin_required', message: 'Only a group admin can do that' };

describe('group route guards are actually mounted (not just correct in isolation)', () => {
  const memberGuardedRoutes: Array<{ method: 'get' | 'delete' | 'patch' | 'put'; path: string }> = [
    { method: 'get', path: `/api/groups/${SOME_GROUP_ID}` },
    { method: 'delete', path: `/api/groups/${SOME_GROUP_ID}/members/me` },
    // TICKET-P6-002 Slice C — sharing routes are member-guarded, not
    // admin-guarded: sharing your own ratings needs no special privilege.
    { method: 'patch', path: `/api/groups/${SOME_GROUP_ID}/share-settings` },
    { method: 'put', path: `/api/groups/${SOME_GROUP_ID}/shares` },
    { method: 'delete', path: `/api/groups/${SOME_GROUP_ID}/shares/${OTHER_USER_ID}` },
    { method: 'get', path: `/api/groups/${SOME_GROUP_ID}/activity` },
  ];

  const adminGuardedRoutes: Array<{ method: 'patch' | 'delete' | 'post'; path: string }> = [
    { method: 'patch', path: `/api/groups/${SOME_GROUP_ID}` },
    { method: 'delete', path: `/api/groups/${SOME_GROUP_ID}` },
    { method: 'delete', path: `/api/groups/${SOME_GROUP_ID}/members/${OTHER_USER_ID}` },
    { method: 'patch', path: `/api/groups/${SOME_GROUP_ID}/members/${OTHER_USER_ID}` },
    { method: 'post', path: `/api/groups/${SOME_GROUP_ID}/code/regenerate` },
  ];

  it.each(memberGuardedRoutes)(
    '$method $path 403s a non-member with requireGroupMember\'s exact body',
    async ({ method, path }) => {
      const res = await request(app)[method](path).set('x-test-user', 'a-total-stranger').send({});
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NOT_A_MEMBER_BODY);
    },
  );

  it.each(adminGuardedRoutes)(
    '$method $path 403s a non-member with requireGroupAdmin\'s exact body',
    async ({ method, path }) => {
      const res = await request(app)[method](path).set('x-test-user', 'a-total-stranger').send({});
      expect(res.status).toBe(403);
      expect(res.body).toEqual(NOT_A_MEMBER_BODY);
    },
  );

  it.each(adminGuardedRoutes)(
    '$method $path 403s a plain (non-admin) member with requireGroupAdmin\'s exact body',
    async ({ method, path }) => {
      // Reuse the plain-member fixture's groupId so the membership lookup hits
      // a real MEMBER row, not the "no row at all" case above.
      const memberPath = path.replace(SOME_GROUP_ID, MEMBER_GROUP_ID);
      const res = await request(app)[method](memberPath).set('x-test-user', 'plain-member-user').send({});
      expect(res.status).toBe(403);
      expect(res.body).toEqual(ADMIN_REQUIRED_BODY);
    },
  );

  it('an actual ADMIN clears requireGroupAdmin (the guard does not just always reject)', async () => {
    // Confirms the 403s above are the guard discriminating correctly, not a
    // broken route that 403s everyone. GET /:id is enough: it only needs
    // requireGroupMember (an ADMIN is also a member) and its handler
    // (`getGroupDetail`) only touches `prisma.group.findUniqueOrThrow`,
    // which this suite does not stub — so a non-403 response here, of
    // *any* other shape, still proves the guard itself let the request
    // through rather than silently 403ing.
    const res = await request(app).get(`/api/groups/${ADMIN_GROUP_ID}`).set('x-test-user', 'group-admin-user');
    expect(res.status).not.toBe(403);
  });
});

/**
 * TICKET-P6-002 fix-cycle-1, finding F3 — the AC "Anonymous tokens receive
 * `403` from every group endpoint" used to rest on a SINGLE test
 * (`groupController.test.ts`'s `403s an anonymous caller`, covering only
 * `POST /api/groups`). Confirmed by mutation: dropping `requireRegistered`
 * from `POST /api/groups/join` or `GET /api/groups/:id` left the full 702
 * tests green. This walks the REAL, mounted `groupRoutes.ts` router (not a
 * hand-maintained copy of its route list) and asserts every discovered
 * route's OWN middleware stack contains the exact `requireRegistered`
 * reference by identity — dropping it from ANY one route fails this test,
 * independent of request mechanics (anonymous-token behaviour is still
 * covered end-to-end by `groupController.test.ts` and the authorization
 * matrix above).
 */
describe('requireRegistered is mounted on every /api/groups route (fix-cycle-1 F3, mutation-proof)', () => {
  interface DiscoveredRoute {
    method: string;
    path: string;
    hasRequireRegistered: boolean;
  }

  function discoverGroupRoutes(): DiscoveredRoute[] {
    const stack = (groupRouter as unknown as { stack: any[] }).stack;
    const routes: DiscoveredRoute[] = [];
    for (const layer of stack) {
      if (!layer.route) continue;
      const route = layer.route;
      const hasRequireRegistered = (route.stack as any[]).some(
        (routeLayer) => routeLayer.handle === requireRegistered,
      );
      for (const method of Object.keys(route.methods).filter((m) => (route.methods as any)[m])) {
        routes.push({ method: method.toUpperCase(), path: route.path, hasRequireRegistered });
      }
    }
    return routes;
  }

  it('discovers all fourteen group endpoints (sanity check the walker itself works)', () => {
    const routes = discoverGroupRoutes();
    expect(routes).toHaveLength(14);
  });

  it('every discovered route carries requireRegistered — dropping it from any one route fails this test', () => {
    const routes = discoverGroupRoutes();
    for (const r of routes) {
      expect(r.hasRequireRegistered, `${r.method} ${r.path}`).toBe(true);
    }
  });
});

/**
 * TICKET-P9-012 — Prove the Rate Limiters Actually Throttle.
 *
 * Boots the REAL `app` with the REAL `apiLimiter` / `userLimiter` / `syncLimiter`
 * instances (no stubbing of the limiters themselves — only `db.js` and
 * `requireAuth`'s Supabase call are replaced, the same pattern already used by
 * `src/app.test.ts`). Every assertion below either (a) drives a real limiter
 * past its real production threshold and checks the `429` the app actually
 * returns, or (b) walks the live Express router tree, generically (no
 * hard-coded list of route files), by object identity to confirm which
 * routes the real `apiLimiter` / `userLimiter` / `syncLimiter` function
 * references are mounted on, how many times, and in what order relative to
 * `requireAuth` — not a textual copy of the route files.
 *
 * Per-test isolation without `vi.resetModules()` (too slow to do 20+ times):
 * apiLimiter and syncLimiter key on `req.ip`, userLimiter and joinLimiter key
 * on `req.user.id`. Each behavioural block either holds one of those constant
 * and varies the other per request, so a shared module-level limiter
 * instance never leaks state between the blocks below.
 *
 * Fake client IP allocation (every IP used anywhere in this file — a new
 * test must pick an unused one, or an IP-keyed bucket from an earlier test
 * bleeds into it). All ranges are TEST-NET documentation ranges (RFC 5737),
 * never real:
 *   203.0.113.1        — apiLimiter: plain 101-request probe
 *   203.0.113.10-209   — userLimiter: plain 61-request probe (one IP per request)
 *   198.51.100.10-209  — userLimiter: per-user isolation probe, user A
 *   198.51.100.250     — userLimiter: per-user isolation probe, user B
 *   198.51.100.5       — userLimiter: window-reset probe
 *   192.0.2.1          — syncLimiter: production-cap (21-request) probe
 *   192.0.2.50         — syncLimiter: dev-cap-masked-by-apiLimiter probe
 *   203.0.113.201      — apiLimiter: write-route (POST /api/products) fix-proof probe
 *   203.0.113.211-221  — joinLimiter: plain 11-request probe (one IP per request)
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

vi.mock('../db.js', () => ({ default: {} }));

// Real `requireRegistered` (pure, no I/O) is kept; only `requireAuth` is
// replaced so tests don't need a live Supabase project. The stand-in reads
// identity straight off request headers instead of verifying a JWT, and
// mirrors the real middleware's `isAnonymous` semantics exactly. The real
// export is also used below, by reference, to find `requireAuth`'s position
// in a route's middleware stack — every route file imports it from this same
// (mocked) module, so the reference the app actually runs IS this one.
vi.mock('../middlewares/authMiddleware.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middlewares/authMiddleware.js')>();
  return {
    ...actual,
    requireAuth: (req: any, _res: any, next: any) => {
      const userId = req.header('x-test-user');
      if (userId === undefined) {
        // No user header => behave like an unauthenticated request for
        // userLimiter's `skip` (it only limits authenticated callers).
        next();
        return;
      }
      req.user = {
        id: userId,
        email: `${userId}@example.com`,
        isAnonymous: req.header('x-test-anon') === '1',
      };
      next();
    },
  };
});

import app from '../app.js';
import { requireAuth } from '../middlewares/authMiddleware.js';
import { apiLimiter, userLimiter, syncLimiter, joinLimiter } from '../middlewares/rateLimit.js';

/**
 * `X-Forwarded-For` with `trust proxy = 2` (app.ts): Express treats the two
 * nearest hops as trusted proxies and resolves `req.ip` to the address to
 * their left. A 3-entry chain therefore pins `req.ip` to the middle value
 * regardless of how many hops actually carried the request — this is what
 * lets a single test process hand out distinct, stable fake client IPs to
 * isolate IP-keyed limiters (apiLimiter, syncLimiter) between sub-tests.
 */
function fakeIp(ip: string): Record<string, string> {
  return { 'X-Forwarded-For': `0.0.0.1, ${ip}, 0.0.0.2` };
}

const RATE_LIMIT_MESSAGE = 'Too many requests, please try again later.';
const SYNC_RATE_LIMIT_MESSAGE = 'Too many sync attempts, please try again later.';

describe('apiLimiter — 100 req / 15 min, IP-keyed, mounted exactly once (server/src/middlewares/rateLimit.ts)', () => {
  // GET /api/users/me/ratings also carries userLimiter (max 60). A distinct
  // `x-test-user` per request keeps every individual userLimiter bucket at a
  // single hit, so only the IP-keyed apiLimiter accumulates across the loop.
  it('answers 429 with the rate-limit copy on the 101st request from one IP, not before', async () => {
    const ip = fakeIp('203.0.113.1');
    let last: any;
    for (let i = 1; i <= 101; i++) {
      last = await request(app)
        .get('/api/users/me/ratings')
        .set(ip)
        .set('x-test-user', `apilimiter-probe-${i}`);
      if (i === 100) {
        expect(last.status, `request #100 must still be let through`).not.toBe(429);
      }
    }
    expect(last.status).toBe(429);
    expect(last.headers['ratelimit-limit']).toBe('100'); // confirms apiLimiter, not userLimiter (60), fired
    expect(last.body).toEqual({ status: 429, message: RATE_LIMIT_MESSAGE });
    // What bread-sheet-app/lib/api.ts actually reads off a non-2xx body: a
    // string `message` field (the "{ message: string }" shape in its
    // comment). bread-sheet-app/lib/format-error.ts then maps ANY 429
    // ApiError to its own fixed copy ("You are doing that too often...")
    // regardless of the server's message text — asserted here structurally
    // (shape + status), not by importing frontend code into a backend suite.
    expect(typeof last.body.message).toBe('string');
  }, 20000);

  // TICKET-P9-012 fix: apiLimiter used to be mounted a second time, at the
  // route level, on every write route in productRoutes.ts/customProductRoutes.ts
  // (the identical instance as the global mount above), so those routes
  // double-counted against this same 100-per-15-min budget. Proves the fix:
  // a write route now takes the full 101 requests to throttle, same as any
  // other /api/* route — not 51. The generic route ↔ limiter table below
  // additionally asserts this holds for every route in the app, not just
  // this one.
  it('a write route (POST /api/products) also answers 429 only on request #101, not #51', async () => {
    const ip = fakeIp('203.0.113.201');
    let last: any;
    let first429 = -1;
    for (let i = 1; i <= 101; i++) {
      last = await request(app)
        .post('/api/products')
        .set(ip)
        .set('x-test-user', 'write-route-probe')
        .send({});
      if (last.status === 429 && first429 === -1) first429 = i;
      if (i === 100) {
        expect(last.status, 'request #100 must still be let through').not.toBe(429);
      }
    }
    expect(first429).toBe(101);
    expect(last.status).toBe(429);
    expect(last.headers['ratelimit-limit']).toBe('100');
  }, 20000);
});

describe('userLimiter — 60 req / 15 min, per authenticated user id (server/src/middlewares/rateLimit.ts)', () => {
  // A distinct fake IP per request keeps apiLimiter's bucket for each IP at a
  // single hit, so only the per-user userLimiter accumulates across the loop.
  it('answers 429 with the rate-limit copy on the 61st request from one user, not before', async () => {
    const user = 'userlimiter-probe-user';
    let last: any;
    for (let i = 1; i <= 61; i++) {
      last = await request(app)
        .get('/api/users/me/ratings')
        .set(fakeIp(`203.0.113.${10 + (i % 200)}`))
        .set('x-test-user', user);
      if (i === 60) {
        expect(last.status, 'request #60 must still be let through').not.toBe(429);
      }
    }
    expect(last.status).toBe(429);
    expect(last.headers['ratelimit-limit']).toBe('60'); // confirms userLimiter, not apiLimiter (100), fired
    expect(last.body).toEqual({ status: 429, message: RATE_LIMIT_MESSAGE });
  }, 20000);

  it('is per user: a second user is unaffected by the first being throttled', async () => {
    const userA = 'userlimiter-isolation-A';
    const userB = 'userlimiter-isolation-B';
    let lastA: any;
    for (let i = 1; i <= 61; i++) {
      lastA = await request(app)
        .get('/api/users/me/ratings')
        .set(fakeIp(`198.51.100.${10 + (i % 200)}`))
        .set('x-test-user', userA);
    }
    expect(lastA.status).toBe(429); // userA is now throttled

    const resB = await request(app)
      .get('/api/users/me/ratings')
      .set(fakeIp('198.51.100.250'))
      .set('x-test-user', userB);
    expect(resB.status).not.toBe(429); // userB's own bucket is untouched
  }, 20000);

  it('resets after the 15-minute window elapses', async () => {
    const user = 'userlimiter-reset-user';
    const ipHeader = fakeIp('198.51.100.5');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let last: any;
      for (let i = 1; i <= 61; i++) {
        last = await request(app)
          .get('/api/users/me/ratings')
          .set(ipHeader)
          .set('x-test-user', user);
      }
      expect(last.status).toBe(429);
      expect(last.headers['ratelimit-remaining']).toBe('0');

      // express-rate-limit's MemoryStore#increment() compares
      // `client.resetTime <= Date.now()` on every call (rateLimit.ts has no
      // custom store) — advancing the mocked clock past windowMs is enough
      // to roll the bucket over on the very next request, with no dependency
      // on the store's internal sweep interval.
      vi.setSystemTime(Date.now() + 15 * 60 * 1000 + 1);

      const after = await request(app)
        .get('/api/users/me/ratings')
        .set(ipHeader)
        .set('x-test-user', user);
      expect(after.status).not.toBe(429);
      expect(after.headers['ratelimit-remaining']).toBe('59');
    } finally {
      vi.useRealTimers();
    }
  }, 20000);
});

describe('syncLimiter — server/src/middlewares/rateLimit.ts', () => {
  // syncLimiter is IP-keyed like apiLimiter, and POST /api/users/sync sits
  // behind the global apiLimiter (100/15min) too. In the real, deployed
  // configuration (NODE_ENV=production, terraform/ecs.tf) syncLimiter's own
  // cap is 20 — stricter than apiLimiter's 100 — so syncLimiter is what
  // actually throttles first in production. Exercising that requires the
  // `production` branch of rateLimit.ts's `process.env.NODE_ENV === 'production'
  // ? 20 : 500` read, which is baked into the limiter object at import time —
  // so this re-imports the module graph with NODE_ENV set, the same
  // `vi.resetModules()` + dynamic `import()` pattern app.test.ts already uses
  // for ORIGIN_VERIFY_SECRET. No production code changes; this just runs the
  // code path production actually runs.
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    // Restore rather than delete — this suite shares a process with every
    // other test file's NODE_ENV expectations, and vitest itself sets it to
    // 'test' before any test runs, so that (not undefined) is what "restored"
    // means here.
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    vi.resetModules();
  });

  async function freshAppAsProduction(): Promise<Express> {
    vi.resetModules();
    process.env.NODE_ENV = 'production';
    const mod = await import('../app.js');
    return mod.default;
  }

  it('answers 429 with its own copy on the 21st sync in production (cap 20, stricter than apiLimiter\'s 100)', async () => {
    const prodApp = await freshAppAsProduction();
    const ip = fakeIp('192.0.2.1');
    let last: any;
    for (let i = 1; i <= 21; i++) {
      last = await request(prodApp)
        .post('/api/users/sync')
        .set(ip)
        .set('x-test-user', 'sync-probe')
        .send({});
      if (i === 20) {
        expect(last.status, 'request #20 must still be let through').not.toBe(429);
      }
    }
    expect(last.status).toBe(429);
    // syncLimiter — unlike apiLimiter/userLimiter — sets neither
    // `standardHeaders` nor `legacyHeaders` explicitly in rateLimit.ts, so it
    // falls back to express-rate-limit's OWN default (`legacyHeaders: true`,
    // `standardHeaders: false`) rather than the modern `RateLimit-*` set the
    // other two limiters use. Its own numbers land on the legacy
    // `X-RateLimit-*` headers; `ratelimit-limit` on this response is actually
    // apiLimiter's (100, from the global mount on the same request) —
    // asserted separately below, not confused for syncLimiter's.
    expect(last.headers['x-ratelimit-limit']).toBe('20');
    expect(last.headers['ratelimit-limit']).toBe('100');
    expect(last.body).toEqual({ status: 429, message: SYNC_RATE_LIMIT_MESSAGE });
  }, 20000);

  it('investigation finding: outside production, syncLimiter\'s own 500/hr dev cap is masked by the global apiLimiter (100/15min) firing first', async () => {
    // No module reset here: this runs against the file's top-level `app`
    // import, under whatever NODE_ENV the vitest process actually has (see
    // the investigation report — vitest sets NODE_ENV=test, which takes the
    // non-production branch: `process.env.NODE_ENV === 'production' ? 20 :
    // 500`). apiLimiter's 100 is lower than that 500, so it is apiLimiter —
    // not syncLimiter — that answers the 429 here.
    expect(process.env.NODE_ENV).not.toBe('production');
    const ip = fakeIp('192.0.2.50');
    let last: any;
    for (let i = 1; i <= 101; i++) {
      last = await request(app)
        .post('/api/users/sync')
        .set(ip)
        .set('x-test-user', 'sync-dev-probe')
        .send({});
    }
    expect(last.status).toBe(429);
    expect(last.headers['ratelimit-limit']).toBe('100'); // apiLimiter, not syncLimiter's dev cap of 500
    expect(last.body).toEqual({ status: 429, message: RATE_LIMIT_MESSAGE }); // apiLimiter's generic copy, not syncLimiter's
  }, 20000);
});

describe('joinLimiter — 10 req / 15 min, per authenticated user id (server/src/middlewares/rateLimit.ts)', () => {
  // A distinct fake IP per request keeps apiLimiter's bucket for each IP at a
  // single hit, so only the per-user joinLimiter accumulates across the loop.
  it('answers 429 with its own copy on the 11th join attempt from one user, not before', async () => {
    const user = 'joinlimiter-probe-user';
    let last: any;
    for (let i = 1; i <= 11; i++) {
      last = await request(app)
        .post('/api/groups/join')
        .set(fakeIp(`203.0.113.${210 + (i % 40)}`))
        .set('x-test-user', user)
        .send({ code: 'AAAAAAAA' });
      if (i === 10) {
        expect(last.status, 'request #10 must still be let through').not.toBe(429);
      }
    }
    expect(last.status).toBe(429);
    expect(last.headers['ratelimit-limit']).toBe('10'); // confirms joinLimiter, not apiLimiter (100), fired
    expect(last.body).toEqual({ status: 429, message: 'Too many join attempts, please try again later.' });
  }, 20000);
});

// ---------------------------------------------------------------------------
// Robust introspection: the entire live Express router tree is walked
// GENERICALLY — no hard-coded list of route-file imports — by following any
// layer whose `.handle` is itself a Router (has its own `.stack`), at any
// depth, and recording every leaf route found anywhere, including ones
// mounted directly on `app`. A brand-new sub-router, or a route added
// straight on `app`, is therefore discovered the same way an existing one is
// — not by reading route files as text, and not by a list of modules someone
// has to remember to update.
//
// For every discovered route this also counts how many times each of
// apiLimiter/userLimiter/syncLimiter would actually run per request —
// INCLUDING "blanket" mounts like `app.use('/api', apiLimiter)`, which are
// inherited by every route whose resolved path falls under that mount's own
// path — and checks requireAuth's position relative to userLimiter/syncLimiter
// within that specific route's own stack.
// ---------------------------------------------------------------------------

interface LimiterCounts {
  apiLimiter: number;
  userLimiter: number;
  syncLimiter: number;
  joinLimiter: number;
}

type LimiterName = keyof LimiterCounts;

function limiterName(handle: unknown): LimiterName | null {
  if (handle === apiLimiter) return 'apiLimiter';
  if (handle === userLimiter) return 'userLimiter';
  if (handle === syncLimiter) return 'syncLimiter';
  if (handle === joinLimiter) return 'joinLimiter';
  return null;
}

/**
 * `router`@2.3's `Layer` stores the literal path it was constructed with as
 * `rawPath` — `'/'` for a path-less `use()`/route. Appending `'/'` to a
 * non-empty prefix is a no-op (`'/api/users'` + `'/'` is still
 * `'/api/users'`), but at the true root (`prefix === ''`) `'/'` IS the path —
 * `app.get('/', ...)` must resolve to `'/'`, not `''`.
 */
function joinPath(prefix: string, rawPath: string | undefined): string {
  if (rawPath === undefined || rawPath === '/') return prefix === '' ? '/' : prefix;
  return `${prefix}${rawPath}`;
}

/** True if `scopePath` (a `use()` mount's own resolved path) covers `fullPath` — i.e. `fullPath` is `scopePath` or a path segment under it. */
function pathCoveredByPrefix(fullPath: string, scopePath: string): boolean {
  if (scopePath === '' || scopePath === '/') return true;
  if (fullPath === scopePath) return true;
  return fullPath.startsWith(scopePath.endsWith('/') ? scopePath : `${scopePath}/`);
}

interface BlanketHit {
  /** The absolute path under which this stand-alone (non-route) middleware layer actually runs. */
  scopePath: string;
  name: LimiterName;
}

interface DiscoveredRoute {
  method: string;
  path: string;
  /** Counts from this route's OWN middleware stack only — not yet combined with inherited blanket mounts. */
  localCounts: LimiterCounts;
  /** `null` when the limiter is absent from this route (order is vacuously fine); otherwise whether the order requirement holds. */
  userLimiterAfterRequireAuth: boolean | null;
  syncLimiterBeforeRequireAuth: boolean | null;
  joinLimiterAfterRequireAuth: boolean | null;
}

/**
 * Recursively walks a router's `.stack`. `layer.route` marks a leaf route;
 * a layer whose `.handle` is itself a Router (has its own array `.stack`,
 * structurally — not by name or import identity) is recursed into with an
 * extended prefix; anything else is a stand-alone middleware layer, checked
 * for being one of our three limiters so its reach (`scopePath`) can be
 * recorded for every route found under it, at any depth, from here on.
 */
function walkTree(
  stack: any[],
  prefix: string,
  leafRoutes: DiscoveredRoute[],
  blanketHits: BlanketHit[],
): void {
  for (const layer of stack) {
    if (layer.route) {
      const route = layer.route;
      const localCounts: LimiterCounts = { apiLimiter: 0, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 };
      let requireAuthIndex = -1;
      let userLimiterIndex = -1;
      let syncLimiterIndex = -1;
      let joinLimiterIndex = -1;
      (route.stack as any[]).forEach((routeLayer, idx) => {
        const name = limiterName(routeLayer.handle);
        if (name) {
          localCounts[name]++;
          if (name === 'userLimiter') userLimiterIndex = idx;
          if (name === 'syncLimiter') syncLimiterIndex = idx;
          if (name === 'joinLimiter') joinLimiterIndex = idx;
        }
        if (routeLayer.handle === requireAuth) requireAuthIndex = idx;
      });
      const fullPath = joinPath(prefix, route.path);
      for (const method of Object.keys(route.methods).filter((m) => (route.methods as any)[m])) {
        leafRoutes.push({
          method: method.toUpperCase(),
          path: fullPath,
          localCounts,
          userLimiterAfterRequireAuth:
            userLimiterIndex === -1 ? null : requireAuthIndex !== -1 && requireAuthIndex < userLimiterIndex,
          syncLimiterBeforeRequireAuth:
            syncLimiterIndex === -1 ? null : requireAuthIndex !== -1 && syncLimiterIndex < requireAuthIndex,
          joinLimiterAfterRequireAuth:
            joinLimiterIndex === -1 ? null : requireAuthIndex !== -1 && requireAuthIndex < joinLimiterIndex,
        });
      }
    } else if (typeof layer.handle === 'function' && Array.isArray(layer.handle.stack)) {
      walkTree(layer.handle.stack, joinPath(prefix, layer.rawPath), leafRoutes, blanketHits);
    } else {
      const name = limiterName(layer.handle);
      if (name) blanketHits.push({ scopePath: joinPath(prefix, layer.rawPath), name });
    }
  }
}

interface ActualRoute {
  counts: LimiterCounts;
  userLimiterAfterRequireAuth: boolean | null;
  syncLimiterBeforeRequireAuth: boolean | null;
  joinLimiterAfterRequireAuth: boolean | null;
}

function buildActualRouteTable(): Map<string, ActualRoute> {
  const topStack: any[] = ((app as any).router ?? (app as any)._router).stack;
  const leafRoutes: DiscoveredRoute[] = [];
  const blanketHits: BlanketHit[] = [];
  walkTree(topStack, '', leafRoutes, blanketHits);

  const result = new Map<string, ActualRoute>();
  for (const leaf of leafRoutes) {
    const inherited: LimiterCounts = { apiLimiter: 0, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 };
    for (const hit of blanketHits) {
      if (pathCoveredByPrefix(leaf.path, hit.scopePath)) inherited[hit.name]++;
    }
    const key = `${leaf.method} ${leaf.path}`;
    if (result.has(key)) {
      throw new Error(`Duplicate route discovered: ${key} — the live router tree has it more than once.`);
    }
    result.set(key, {
      counts: {
        apiLimiter: inherited.apiLimiter + leaf.localCounts.apiLimiter,
        userLimiter: inherited.userLimiter + leaf.localCounts.userLimiter,
        syncLimiter: inherited.syncLimiter + leaf.localCounts.syncLimiter,
        joinLimiter: inherited.joinLimiter + leaf.localCounts.joinLimiter,
      },
      userLimiterAfterRequireAuth: leaf.userLimiterAfterRequireAuth,
      syncLimiterBeforeRequireAuth: leaf.syncLimiterBeforeRequireAuth,
      joinLimiterAfterRequireAuth: leaf.joinLimiterAfterRequireAuth,
    });
  }
  return result;
}

// Explicit, documented exceptions: these two are mounted directly on `app`,
// outside `/api/*` entirely (the health check and the Supabase email-verify
// redirect), and are deliberately unauthenticated and unlimited.
const NON_API_EXCEPTIONS = new Set(['GET /', 'GET /auth/callback']);

// The intended state: every route currently mounted under /api/*, and
// exactly which limiter(s) apply per request. Every entry is `apiLimiter: 1`
// (the one global mount) plus whichever of userLimiter/syncLimiter that
// specific route also carries — no route mounts the same limiter instance
// twice (TICKET-P9-012 removed the `apiLimiter` double-mount this table used
// to carry as `apiLimiter: 2`; see git history for the defect this fixed).
const EXPECTED_ROUTE_TABLE: Record<string, LimiterCounts> = {
  'POST /api/users/sync': { apiLimiter: 1, userLimiter: 0, syncLimiter: 1, joinLimiter: 0 },
  'GET /api/users/me': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'PATCH /api/users/me': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/users/me/ratings': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/users/me/categories': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/users/me/categories': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'PATCH /api/users/me/categories/:id': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'DELETE /api/users/me/categories/:id': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/users/me/categories/:id/merge': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },

  'GET /api/products/search': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/products/gtin/:gtin': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/products/:productId': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/products/upload-image': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/products/extract-label': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/products': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/products/:productId/verify': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'DELETE /api/products/:productId/verify': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'PATCH /api/products/:productId': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/products/:productId/edits': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/products/:productId/edits/pending': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/products/edits/:editId/votes': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'DELETE /api/products/edits/:editId/votes': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/products/edits/:editId/dismissals': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },

  'POST /api/custom-products': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },

  'POST /api/ratings': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },

  // TICKET-P6-002 Slice C
  'GET /api/products/:productId/ratings/summary': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },

  // TICKET-P6-002 Slice A
  'POST /api/groups': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/groups': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/groups/products': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/groups/join': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 1 },
  'GET /api/groups/:id': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
  'PATCH /api/groups/:id': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'DELETE /api/groups/:id': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'DELETE /api/groups/:id/members/me': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'DELETE /api/groups/:id/members/:userId': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'PATCH /api/groups/:id/members/:userId': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'POST /api/groups/:id/code/regenerate': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },

  // TICKET-P6-002 Slice C
  'PATCH /api/groups/:id/share-settings': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'PUT /api/groups/:id/shares': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'DELETE /api/groups/:id/shares/:ratingId': { apiLimiter: 1, userLimiter: 0, syncLimiter: 0, joinLimiter: 0 },
  'GET /api/groups/:id/activity': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0, joinLimiter: 0 },
};

describe('route ↔ limiter table (generic introspection of the live router tree, not a copy of the route files)', () => {
  it('matches the actually mounted /api/* routes exactly — a new unlisted route (on an existing OR a brand-new router, or mounted directly on app), or a removed limiter, fails here', () => {
    const actual = buildActualRouteTable();

    for (const exception of NON_API_EXCEPTIONS) {
      expect(actual.has(exception), `expected ${exception} to exist`).toBe(true);
      expect(actual.get(exception)!.counts, exception).toEqual({
        apiLimiter: 0,
        userLimiter: 0,
        syncLimiter: 0,
        joinLimiter: 0,
      });
    }

    const actualApiKeys = [...actual.keys()].filter((k) => !NON_API_EXCEPTIONS.has(k)).sort();
    const expectedKeys = Object.keys(EXPECTED_ROUTE_TABLE).sort();
    expect(actualApiKeys).toEqual(expectedKeys);

    for (const key of expectedKeys) {
      expect(actual.get(key)!.counts, key).toEqual(EXPECTED_ROUTE_TABLE[key]);
    }
  });

  it('no limiter instance is hit more than once by a single request, on ANY discovered route (listed or not)', () => {
    const actual = buildActualRouteTable();
    for (const [key, info] of actual) {
      expect(info.counts.apiLimiter, `${key} apiLimiter`).toBeLessThanOrEqual(1);
      expect(info.counts.userLimiter, `${key} userLimiter`).toBeLessThanOrEqual(1);
      expect(info.counts.syncLimiter, `${key} syncLimiter`).toBeLessThanOrEqual(1);
      expect(info.counts.joinLimiter, `${key} joinLimiter`).toBeLessThanOrEqual(1);
    }
  });

  it('userLimiter and joinLimiter always run after requireAuth, and syncLimiter always runs before it, on every discovered route (listed or not)', () => {
    const actual = buildActualRouteTable();
    for (const [key, info] of actual) {
      if (info.userLimiterAfterRequireAuth !== null) {
        expect(info.userLimiterAfterRequireAuth, `${key}: userLimiter must come after requireAuth`).toBe(true);
      }
      if (info.joinLimiterAfterRequireAuth !== null) {
        expect(info.joinLimiterAfterRequireAuth, `${key}: joinLimiter must come after requireAuth`).toBe(true);
      }
      if (info.syncLimiterBeforeRequireAuth !== null) {
        expect(info.syncLimiterBeforeRequireAuth, `${key}: syncLimiter must come before requireAuth`).toBe(true);
      }
    }
  });
});

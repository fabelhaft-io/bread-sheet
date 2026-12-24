/**
 * TICKET-P9-012 — Prove the Rate Limiters Actually Throttle.
 *
 * Boots the REAL `app` with the REAL `apiLimiter` / `userLimiter` / `syncLimiter`
 * instances (no stubbing of the limiters themselves — only `db.js` and
 * `requireAuth`'s Supabase call are replaced, the same pattern already used by
 * `src/app.test.ts`). Every assertion below either (a) drives a real limiter
 * past its real production threshold and checks the `429` the app actually
 * returns, or (b) walks the live Express router tree by object identity to
 * confirm which routes the real `apiLimiter` / `userLimiter` / `syncLimiter`
 * function references are mounted on — not a textual copy of the route files.
 *
 * Per-test isolation without `vi.resetModules()` (too slow to do 20+ times):
 * apiLimiter and syncLimiter key on `req.ip`, userLimiter keys on
 * `req.user.id`. Each behavioural block either holds one of those constant
 * and varies the other per request, so a shared module-level limiter
 * instance never leaks state between the three blocks below.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';

vi.mock('../db.js', () => ({ default: {} }));

// Real `requireRegistered` (pure, no I/O) is kept; only `requireAuth` is
// replaced so tests don't need a live Supabase project. The stand-in reads
// identity straight off request headers instead of verifying a JWT, and
// mirrors the real middleware's `isAnonymous` semantics exactly.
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
import userRoutes from '../routes/userRoutes.js';
import productRoutes from '../routes/productRoutes.js';
import customProductRoutes from '../routes/customProductRoutes.js';
import ratingRoutes from '../routes/ratingRoutes.js';
import { apiLimiter, userLimiter, syncLimiter } from '../middlewares/rateLimit.js';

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

describe('apiLimiter — 100 req / 15 min, IP-keyed (server/src/middlewares/rateLimit.ts)', () => {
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
  afterEach(() => {
    delete process.env.NODE_ENV;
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
    // apiLimiter's (100, from the earlier pass in the same request) —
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

describe('investigation finding: apiLimiter mounted globally AND again on several write routes double-counts', () => {
  // productRoutes.ts and customProductRoutes.ts import the SAME `apiLimiter`
  // singleton app.ts already mounted globally on all of /api/* and mount it
  // again at the route level. Because it is the identical limiter instance
  // (identical MemoryStore, identical IP key for one request), both passes
  // increment the same counter: a contributor's real budget on these routes
  // is ~50 requests, not the 100 apiLimiter is configured for.
  it('POST /api/products answers 429 on the 51st request, not the 101st', async () => {
    const ip = fakeIp('203.0.113.77');
    let last: any;
    let first429 = -1;
    for (let i = 1; i <= 60; i++) {
      last = await request(app)
        .post('/api/products')
        .set(ip)
        .set('x-test-user', 'double-mount-probe')
        .send({});
      if (last.status === 429 && first429 === -1) first429 = i;
    }
    expect(first429).toBe(51);
    expect(last.status).toBe(429);
    expect(last.headers['ratelimit-limit']).toBe('100'); // one apiLimiter instance, used twice per request
  }, 20000);
});

// ---------------------------------------------------------------------------
// Robust introspection: every (method, path) under /api/* gets its limiters
// checked by WALKING THE LIVE EXPRESS ROUTER TREE and comparing middleware
// FUNCTION REFERENCES — not by reading the route files as text. A route
// added without an entry here, or a limiter silently dropped from an
// existing route, changes what this walk finds and fails the comparison
// below. See the mutation-check section of the findings report for proof.
// ---------------------------------------------------------------------------

interface LimiterCounts {
  apiLimiter: number;
  userLimiter: number;
  syncLimiter: number;
}

function joinPath(prefix: string, routePath: string): string {
  if (routePath === '/') return prefix;
  return `${prefix}${routePath}`;
}

/** Walks one mounted sub-router's own `.stack`, keyed by `METHOD fullPath`. */
function walkRouterRoutes(router: any, prefix: string): Map<string, LimiterCounts> {
  const found = new Map<string, LimiterCounts>();
  for (const layer of router.stack as any[]) {
    const route = layer.route;
    if (!route) continue;
    const counts: LimiterCounts = { apiLimiter: 0, userLimiter: 0, syncLimiter: 0 };
    for (const routeLayer of route.stack as any[]) {
      if (routeLayer.handle === apiLimiter) counts.apiLimiter++;
      if (routeLayer.handle === userLimiter) counts.userLimiter++;
      if (routeLayer.handle === syncLimiter) counts.syncLimiter++;
    }
    const fullPath = joinPath(prefix, route.path as string);
    for (const method of Object.keys(route.methods).filter((m) => (route.methods as any)[m])) {
      found.set(`${method.toUpperCase()} ${fullPath}`, counts);
    }
  }
  return found;
}

/**
 * Finds the live mount prefix for a known sub-router by reference identity
 * (`layer.handle === theImportedRouterModule`), then confirms that prefix
 * using the router package's OWN `Layer#match()` against a short candidate
 * list — exercising the real path-matching algorithm rather than comparing
 * strings copied out of app.ts.
 */
function findMountPrefix(topStack: any[], routerModule: unknown, candidates: string[]): string {
  const layer = topStack.find((l) => l.handle === routerModule);
  if (!layer) throw new Error('Expected sub-router is not mounted on the app at all.');
  const matching = candidates.filter((c) => layer.match(`${c}/__rate_limit_probe__`) || layer.match(c));
  if (matching.length !== 1) {
    throw new Error(
      `Expected exactly one candidate prefix to match this router's mount point, got: ${JSON.stringify(matching)}`,
    );
  }
  return matching[0];
}

function buildActualRouteTable(): Map<string, LimiterCounts> {
  const topStack: any[] = ((app as any).router ?? (app as any)._router).stack;

  const globalApiLimiterLayers = topStack.filter((l) => l.handle === apiLimiter && !l.route);
  expect(globalApiLimiterLayers.length).toBe(1); // exactly one global app.use('/api', apiLimiter)

  const candidates = ['/api/users', '/api/products', '/api/custom-products', '/api/ratings'];
  const groups: Array<{ module: unknown; prefix: string }> = [
    { module: userRoutes, prefix: findMountPrefix(topStack, userRoutes, candidates) },
    { module: productRoutes, prefix: findMountPrefix(topStack, productRoutes, candidates) },
    { module: customProductRoutes, prefix: findMountPrefix(topStack, customProductRoutes, candidates) },
    { module: ratingRoutes, prefix: findMountPrefix(topStack, ratingRoutes, candidates) },
  ];

  const combined = new Map<string, LimiterCounts>();
  for (const { module, prefix } of groups) {
    for (const [key, counts] of walkRouterRoutes(module, prefix)) {
      // Every /api/* request also passes through the one global apiLimiter
      // mount found above, in addition to whatever the route itself adds.
      combined.set(key, { ...counts, apiLimiter: counts.apiLimiter + 1 });
    }
  }
  return combined;
}

// The intended state: every route currently mounted under /api/*, and
// exactly which limiter(s) — and how many TIMES each — should be hit per
// request. `apiLimiter: 1` means "the global mount only"; `apiLimiter: 2`
// marks the known double-mount (global + route-level, same instance).
const EXPECTED_ROUTE_TABLE: Record<string, LimiterCounts> = {
  'POST /api/users/sync': { apiLimiter: 1, userLimiter: 0, syncLimiter: 1 },
  'GET /api/users/me/ratings': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'GET /api/users/me/categories': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'POST /api/users/me/categories': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'PATCH /api/users/me/categories/:id': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'DELETE /api/users/me/categories/:id': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'POST /api/users/me/categories/:id/merge': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },

  'GET /api/products/search': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'GET /api/products/gtin/:gtin': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'GET /api/products/:productId': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'POST /api/products/upload-image': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'POST /api/products/extract-label': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'POST /api/products': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'POST /api/products/:productId/verify': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'DELETE /api/products/:productId/verify': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'PATCH /api/products/:productId': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'POST /api/products/:productId/edits': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'GET /api/products/:productId/edits/pending': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
  'POST /api/products/edits/:editId/votes': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'DELETE /api/products/edits/:editId/votes': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },
  'POST /api/products/edits/:editId/dismissals': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },

  'POST /api/custom-products': { apiLimiter: 2, userLimiter: 0, syncLimiter: 0 },

  'POST /api/ratings': { apiLimiter: 1, userLimiter: 1, syncLimiter: 0 },
};

describe('route ↔ limiter table (robust introspection, not a copy of the route files)', () => {
  it('matches the actually mounted routes exactly — a new unlisted route, or a removed limiter, fails here', () => {
    const actual = buildActualRouteTable();
    const actualKeys = [...actual.keys()].sort();
    const expectedKeys = Object.keys(EXPECTED_ROUTE_TABLE).sort();

    expect(actualKeys).toEqual(expectedKeys);

    for (const key of expectedKeys) {
      expect(actual.get(key), key).toEqual(EXPECTED_ROUTE_TABLE[key]);
    }
  });
});

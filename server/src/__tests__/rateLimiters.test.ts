/** Real limiters and router; only Supabase authentication and the database are mocked. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';

vi.mock('../db.js', () => ({ default: {} }));
vi.mock('../middlewares/authMiddleware.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middlewares/authMiddleware.js')>();
  return {
    ...actual,
    requireAuth: (req: any, res: any, next: any) => {
      const id = req.header('x-test-user');
      if (!id) return res.status(401).json({ error: 'unauthorized' });
      req.user = { id, email: `${id}@example.com`, isAnonymous: false };
      next();
    },
  };
});

import app from '../app.js';
import { requireAuth } from '../middlewares/authMiddleware.js';
import { apiLimiter, userLimiter, syncLimiter, joinLimiter } from '../middlewares/rateLimit.js';

const ip = (address: string) => ({ 'X-Forwarded-For': `0.0.0.1, ${address}, 0.0.0.2` });
const generic = { status: 429, message: 'Too many requests, please try again later.' };

describe('IP barrier', () => {
  it.each([false, true])('limits an unauthenticated flood or account cycling (cycling=%s)', async (cycling) => {
    const address = ip(cycling ? '203.0.113.1' : '203.0.113.2');
    for (let i = 0; i <= 600; i++) {
      const req = request(app).get('/api/users/me').set(address);
      if (cycling) req.set('x-test-user', `cycling-${i}`);
      const res = await req;
      if (i < 600) expect(res.status).not.toBe(429);
      else {
        expect(res.status).toBe(429);
        expect(res.body).toEqual(generic);
        expect(res.headers['ratelimit-limit']).toBe('600');
        expect(res.headers['ratelimit-remaining']).toBe('0');
        expect(res.headers['retry-after']).toBeDefined();
      }
    }
  }, 30000);
});

describe('shared user budget', () => {
  it('gives two people on one IP 100 requests each', async () => {
    const address = ip('203.0.113.3');
    for (const user of ['household-a', 'household-b']) {
      for (let i = 0; i <= 100; i++) {
        const res = await request(app).get('/api/users/me').set(address).set('x-test-user', user);
        if (i < 100) expect(res.status).not.toBe(429);
        else {
          expect(res.status).toBe(429);
          expect(res.body).toEqual(generic);
          expect(res.headers['ratelimit-limit']).toBe('100');
          expect(res.headers['retry-after']).toBeDefined();
        }
      }
    }
  }, 30000);

  it('limits one person across IPs and resets after 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let i = 0; i <= 100; i++) {
        const res = await request(app).get('/api/users/me').set(ip(`198.51.100.${i + 1}`)).set('x-test-user', 'traveler');
        expect(res.status === 429).toBe(i === 100);
        if (i === 100) expect(res.headers['ratelimit-remaining']).toBe('0');
      }
      vi.setSystemTime(Date.now() + 15 * 60 * 1000 + 1);
      const res = await request(app).get('/api/users/me').set(ip('198.51.100.1')).set('x-test-user', 'traveler');
      expect(res.status).not.toBe(429);
      expect(res.headers['ratelimit-remaining']).toBe('99');
    } finally {
      vi.useRealTimers();
    }
  }, 30000);
});

describe('stricter endpoint limits', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = env; vi.resetModules(); });

  it('limits sync per user in production, independent of IP and other household members', async () => {
    vi.resetModules();
    process.env.NODE_ENV = 'production';
    const { default: prod } = await import('../app.js');
    for (const user of ['sync-a', 'sync-b']) {
      for (let i = 0; i <= 20; i++) {
        const res = await request(prod).post('/api/users/sync').set(ip(`192.0.2.${i + 1}`)).set('x-test-user', user).send({});
        if (i < 20) expect(res.status).not.toBe(429);
        else {
          expect(res.status).toBe(429);
          expect(res.body).toEqual({ status: 429, message: 'Too many sync attempts, please try again later.' });
          expect(res.headers['x-ratelimit-limit']).toBe('20');
          expect(res.headers['ratelimit-limit']).toBe('100');
          expect(res.headers['retry-after']).toBeDefined();
        }
      }
    }
  }, 30000);

  it('limits joining independently', async () => {
    for (let i = 0; i <= 10; i++) {
      const res = await request(app).post('/api/groups/join').set(ip('203.0.113.4')).set('x-test-user', 'join-user').send({ code: 'AAAAAAAA' });
      if (i < 10) expect(res.status).not.toBe(429);
      else {
        expect(res.status).toBe(429);
        expect(res.body).toEqual({ status: 429, message: 'Too many join attempts, please try again later.' });
        expect(res.headers['ratelimit-limit']).toBe('10');
        expect(res.headers['retry-after']).toBeDefined();
      }
    }
  });
});

const tracked = [apiLimiter, requireAuth, userLimiter, syncLimiter, joinLimiter];
type Route = { method: string; path: string; handlers: unknown[] };
const join = (prefix: string, path?: string) => !path || path === '/' ? prefix || '/' : prefix + path;
const covers = (path: string, prefix: string) => prefix === '/' || path === prefix || path.startsWith(`${prefix}/`);

// Accumulate only preceding middleware, including mounts on ancestor routers.
function routes(stack: any[], prefix = '', inherited: { path: string; handler: unknown }[] = []): Route[] {
  const found: Route[] = [];
  const preceding = [...inherited];
  for (const layer of stack) {
    if (layer.route) {
      const path = join(prefix, layer.route.path);
      const handlers = [
        ...preceding.filter((item) => covers(path, item.path)).map((item) => item.handler),
        ...layer.route.stack.map((item: any) => item.handle),
      ];
      for (const method of Object.keys(layer.route.methods)) found.push({ method, path, handlers });
    } else if (Array.isArray(layer.handle?.stack)) {
      found.push(...routes(layer.handle.stack, join(prefix, layer.rawPath), preceding));
    } else if (tracked.includes(layer.handle)) {
      preceding.push({ path: join(prefix, layer.rawPath), handler: layer.handle });
    }
  }
  return found;
}

describe('live router', () => {
  const discovered = routes((app as any).router.stack);
  const apiRoutes = discovered.filter((route) => route.path.startsWith('/api/'));

  it('mounts auth and each applicable limiter exactly once in order on every API route', () => {
    expect(apiRoutes.length).toBeGreaterThan(0);
    for (const route of apiRoutes) {
      const { handlers, method, path } = route;
      const label = `${method.toUpperCase()} ${path}`;
      for (const handler of [apiLimiter, requireAuth, userLimiter]) {
        expect(handlers.filter((h) => h === handler), label).toHaveLength(1);
      }
      expect(handlers.indexOf(apiLimiter), label).toBeLessThan(handlers.indexOf(requireAuth));
      expect(handlers.indexOf(requireAuth), label).toBeLessThan(handlers.indexOf(userLimiter));
      for (const [handler, expected] of [[syncLimiter, path === '/api/users/sync' && method === 'post'], [joinLimiter, path === '/api/groups/join' && method === 'post']] as const) {
        expect(handlers.filter((h) => h === handler), label).toHaveLength(expected ? 1 : 0);
        if (expected) expect(handlers.indexOf(userLimiter), label).toBeLessThan(handlers.indexOf(handler));
      }
    }
  });

  it('actually charges each route once, including rejected requests', async () => {
    for (const [i, route] of apiRoutes.entries()) {
      const path = route.path.replace(/:[^/]+/g, '11111111-1111-4111-8111-111111111111');
      const user = `route-${i}`;
      const req = request(app)[route.method as 'get'](path).set(ip('203.0.113.5')).set('x-test-user', user);
      await req;
      const probe = await request(app).get('/api/users/me').set(ip('203.0.113.5')).set('x-test-user', user);
      expect(probe.headers['ratelimit-remaining'], `${route.method} ${route.path}`).toBe('98');
    }
  }, 30000);
});

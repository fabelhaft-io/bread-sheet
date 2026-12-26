import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const mockUserUpsert = vi.hoisted(() => vi.fn());
const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockRatingFindMany = vi.hoisted(() => vi.fn());
const authUser = vi.hoisted(() => ({
  current: { id: 'user-1', email: 'test@test.com', isAnonymous: false } as {
    id: string;
    email?: string;
    isAnonymous: boolean;
  },
}));

vi.mock('../db.js', () => ({
  default: {
    user: { upsert: mockUserUpsert, findUnique: mockUserFindUnique },
    rating: { findMany: mockRatingFindMany },
  },
}));

vi.mock('../middlewares/authMiddleware.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    req.user = { ...authUser.current };
    next();
  },
  requireRegistered: (_req: any, _res: any, next: any) => next(),
}));

vi.mock('../middlewares/rateLimit.js', () => ({
  apiLimiter: (_req: any, _res: any, next: any) => next(),
  userLimiter: (_req: any, _res: any, next: any) => next(),
  syncLimiter: (_req: any, _res: any, next: any) => next(),
  joinLimiter: (_req: any, _res: any, next: any) => next(),
}));

import app from '../app.js';

describe('POST /api/users/sync', () => {
  beforeEach(() => {
    mockUserUpsert.mockReset();
    authUser.current = { id: 'user-1', email: 'test@test.com', isAnonymous: false };
  });

  it('upserts the user and returns 200 with the user record', async () => {
    const user = { id: 'user-1', email: 'test@test.com', username: null, avatar: null };
    mockUserUpsert.mockResolvedValue(user);

    const res = await request(app)
      .post('/api/users/sync')
      .set('Authorization', 'Bearer token')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual(user);
    expect(mockUserUpsert).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      update: { email: 'test@test.com' },
      create: { id: 'user-1', email: 'test@test.com' },
    });
  });

  it('normalises the empty-string email of anonymous users to null', async () => {
    // Supabase anonymous sessions carry email: '' — writing that as-is would
    // collide on the unique email constraint for a second anonymous user.
    authUser.current = { id: 'anon-1', email: '', isAnonymous: true };
    const user = { id: 'anon-1', email: null, username: null, avatar: null };
    mockUserUpsert.mockResolvedValue(user);

    const res = await request(app)
      .post('/api/users/sync')
      .set('Authorization', 'Bearer token')
      .send({});

    expect(res.status).toBe(200);
    expect(mockUserUpsert).toHaveBeenCalledWith({
      where: { id: 'anon-1' },
      update: { email: null },
      create: { id: 'anon-1', email: null },
    });
  });
});

// TICKET-P6-002 fix-cycle-1 — lets a client know whether a display name is
// set without guessing from a create/join 409.
describe('GET /api/users/me', () => {
  beforeEach(() => {
    mockUserFindUnique.mockReset();
    authUser.current = { id: 'user-1', email: 'test@test.com', isAnonymous: false };
  });

  it('returns the caller\'s own id/username/isAnonymous, never the email', async () => {
    mockUserFindUnique.mockResolvedValue({ username: 'Jano' });

    const res = await request(app).get('/api/users/me').set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'user-1', username: 'Jano', isAnonymous: false });
    expect(res.body.email).toBeUndefined();
    expect(mockUserFindUnique).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      select: { username: true },
    });
  });

  it('returns username: null when no display name has been set yet', async () => {
    mockUserFindUnique.mockResolvedValue({ username: null });

    const res = await request(app).get('/api/users/me').set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'user-1', username: null, isAnonymous: false });
  });

  it('degrades to username: null rather than erroring if the User row does not exist yet', async () => {
    mockUserFindUnique.mockResolvedValue(null);

    const res = await request(app).get('/api/users/me').set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'user-1', username: null, isAnonymous: false });
  });

  it('reflects isAnonymous: true for a guest session', async () => {
    authUser.current = { id: 'anon-1', email: '', isAnonymous: true };
    mockUserFindUnique.mockResolvedValue({ username: null });

    const res = await request(app).get('/api/users/me').set('Authorization', 'Bearer anon-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'anon-1', username: null, isAnonymous: true });
  });
});

describe('GET /api/users/me/ratings', () => {
  beforeEach(() => {
    mockRatingFindMany.mockReset();
    authUser.current = { id: 'user-1', email: 'test@test.com', isAnonymous: false };
  });

  it('returns the authenticated user\'s ratings ordered by newest first', async () => {
    const ratings = [
      { id: 2, taste: 9, product: { name: 'Baguette', image: null }, createdAt: '2026-04-05' },
      { id: 1, taste: 7, product: { name: 'Rye Bread', image: null }, createdAt: '2026-04-01' },
    ];
    mockRatingFindMany.mockResolvedValue([
      { ...ratings[0], shares: [{ groupId: 'group-1' }] },
      { ...ratings[1], shares: [] },
    ]);

    const res = await request(app)
      .get('/api/users/me/ratings')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { ...ratings[0], product: { ...ratings[0]!.product, gtin: null }, sharedGroupIds: ['group-1'] },
      { ...ratings[1], product: { ...ratings[1]!.product, gtin: null }, sharedGroupIds: [] },
    ]);

    // Stored S3 keys on the included product resolve to public URLs
    mockRatingFindMany.mockResolvedValue([
      { id: 3, taste: 8, product: { name: 'Ciabatta', image: 'processed/abc.jpg' }, createdAt: '2026-04-06', shares: [] },
    ]);
    const res2 = await request(app)
      .get('/api/users/me/ratings')
      .set('Authorization', 'Bearer token');
    expect(res2.body[0].product.image).toBe('http://assets.test/test-bucket/processed/abc.jpg');
    expect(mockRatingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1' },
        orderBy: { createdAt: 'desc' },
        include: expect.objectContaining({ shares: { select: { groupId: true } } }),
      })
    );
  });

  // TICKET-P6-003
  it('includes each entry\'s category as { id, name } | null', async () => {
    mockRatingFindMany.mockResolvedValue([
      {
        id: 4,
        taste: 6,
        product: { name: 'Chianti', image: null },
        createdAt: '2026-04-07',
        category: { id: 'cat-1', name: 'Wine' },
        shares: [],
      },
      {
        id: 5,
        taste: 5,
        product: { name: 'Water', image: null },
        createdAt: '2026-04-06',
        category: null,
        shares: [],
      },
    ]);

    const res = await request(app)
      .get('/api/users/me/ratings')
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(res.body[0].category).toEqual({ id: 'cat-1', name: 'Wine' });
    expect(res.body[1].category).toBeNull();
    expect(mockRatingFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          category: { select: { id: true, name: true } },
        }),
      }),
    );
  });
});

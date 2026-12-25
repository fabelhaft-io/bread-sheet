import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const mockProductFindFirst = vi.hoisted(() => vi.fn());
const mockRatingUpsert = vi.hoisted(() => vi.fn());
const mockRatingFindMany = vi.hoisted(() => vi.fn());
const mockRatingFindUnique = vi.hoisted(() => vi.fn());
const mockResolveRatingCategory = vi.hoisted(() => vi.fn());
// TICKET-P6-002 Slice C — `createRating` wraps its pre-check/upsert/auto-share
// evaluation in one `prisma.$transaction`. Default: run the callback against a
// `tx` wired to the same rating mocks, with no auto-shareable memberships, so
// every pre-existing test here (none of which are about sharing) still
// exercises the real upsert/pre-check logic unchanged.
const mockTransaction = vi.hoisted(() => vi.fn());
const mockGroupMemberFindMany = vi.hoisted(() => vi.fn());

vi.mock('../db.js', () => ({
  default: {
    product: { findFirst: mockProductFindFirst },
    rating: {
      upsert: mockRatingUpsert,
      findMany: mockRatingFindMany,
      findUnique: mockRatingFindUnique,
    },
    groupMember: { findMany: mockGroupMemberFindMany },
    $transaction: mockTransaction,
  },
}));

// Category resolution (TICKET-P6-003) is unit-tested on its own in
// categoryService.test.ts; here it's mocked so these tests stay about the
// rating write path's own concerns (taste validation, upsert semantics).
vi.mock('../services/categoryService.js', async () => {
  const actual = await vi.importActual<typeof import('../services/categoryService.js')>(
    '../services/categoryService.js',
  );
  return { ...actual, resolveRatingCategory: mockResolveRatingCategory };
});

// Mutable per-test "session" so a test can switch to an anonymous caller
// without re-mocking the module (same pattern as productController.test.ts).
const session = vi.hoisted(() => ({
  user: { id: 'user-1', email: 'test@test.com', isAnonymous: false },
}));

vi.mock('../middlewares/authMiddleware.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => {
    req.user = session.user;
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
import { ProductKind, ProductStatus } from '../generated/prisma_client/enums.js';

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const PRODUCT = { id: PRODUCT_ID, kind: ProductKind.PACKAGED, name: 'Rye Bread', brand: null, image: null };

describe('POST /api/ratings', () => {
  beforeEach(() => {
    mockProductFindFirst.mockReset();
    mockRatingUpsert.mockReset();
    mockRatingFindUnique.mockReset();
    mockResolveRatingCategory.mockReset();
    mockResolveRatingCategory.mockResolvedValue({ kind: 'unset' });
    mockGroupMemberFindMany.mockReset();
    mockGroupMemberFindMany.mockResolvedValue([]);
    mockTransaction.mockReset();
    mockTransaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn({
        rating: { findUnique: mockRatingFindUnique, upsert: mockRatingUpsert },
        groupMember: { findMany: mockGroupMemberFindMany },
      }),
    );
    session.user = { id: 'user-1', email: 'test@test.com', isAnonymous: false };
  });

  it('returns 400 when productId is missing', async () => {
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ taste: 7.5 });
    expect(res.status).toBe(400);
  });

  it('returns 400 when productId is not a valid UUID', async () => {
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: '1234567890123', taste: 7.5 });
    expect(res.status).toBe(400);
    expect(mockProductFindFirst).not.toHaveBeenCalled();
  });

  it('returns 400 when taste is missing', async () => {
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID });
    expect(res.status).toBe(400);
  });

  it('returns 400 when taste is out of range (above 10)', async () => {
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 10.5 });
    expect(res.status).toBe(400);
  });

  it('returns 400 when taste is out of range (below 0)', async () => {
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: -0.5 });
    expect(res.status).toBe(400);
  });

  it('returns 400 when taste is not on a 0.5 boundary', async () => {
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 7.3 });
    expect(res.status).toBe(400);
  });

  it('returns 404 when the product does not exist in the DB', async () => {
    mockProductFindFirst.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 7.5 });
    expect(res.status).toBe(404);
  });

  it('returns 404 for a REJECTED product (visibility rule filters it out of the query)', async () => {
    // visibleProductWhere is baked into the findFirst `where`, so a REJECTED
    // row is indistinguishable here from a missing one.
    mockProductFindFirst.mockResolvedValue(null);
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 7.5 });
    expect(res.status).toBe(404);
    expect(mockProductFindFirst).toHaveBeenCalledWith({
      where: { id: PRODUCT_ID, status: { not: ProductStatus.REJECTED } },
    });
  });

  it('lets an anonymous caller rate a PENDING_REVIEW CUSTOM product (TICKET-P6-007)', async () => {
    session.user = { id: 'anon-1', email: undefined as unknown as string, isAnonymous: true };
    const customProduct = {
      id: PRODUCT_ID,
      kind: ProductKind.CUSTOM,
      name: 'Negroni',
      brand: null,
      image: null,
      status: ProductStatus.PENDING_REVIEW,
    };
    mockProductFindFirst.mockResolvedValue(customProduct);
    mockRatingFindUnique.mockResolvedValue(null);
    mockRatingUpsert.mockResolvedValue({
      id: 1,
      userId: 'anon-1',
      productId: PRODUCT_ID,
      taste: 8,
      score: 8,
      comment: null,
      product: customProduct,
    });

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer anon-token')
      .send({ productId: PRODUCT_ID, taste: 8 });

    expect(res.status).toBe(201);
    expect(res.body.productId).toBe(PRODUCT_ID);
  });

  it('creates a new rating and returns 201 when none existed yet', async () => {
    const rating = { id: 1, userId: 'user-1', productId: PRODUCT_ID, taste: 7.5, score: 7.5, comment: null, product: PRODUCT };
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue(null);
    mockRatingUpsert.mockResolvedValue(rating);

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 7.5 });

    expect(res.status).toBe(201);
    expect(res.body.id).toBe(1);
    expect(mockRatingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId_productId: { userId: 'user-1', productId: PRODUCT_ID } },
      }),
    );
  });

  it('updates the existing rating in place and returns 200 on re-rating', async () => {
    const updated = { id: 1, userId: 'user-1', productId: PRODUCT_ID, taste: 9, score: 9, comment: 'Better than I thought', product: PRODUCT };
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue({ id: 1 });
    mockRatingUpsert.mockResolvedValue(updated);

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 9, comment: 'Better than I thought' });

    expect(res.status).toBe(200);
    expect(res.body.taste).toBe(9);
    // Same row updated — no second insert
    expect(mockRatingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ taste: 9, score: 9, comment: 'Better than I thought' }),
      }),
    );
  });

  it('stores score equal to taste', async () => {
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue(null);
    mockRatingUpsert.mockResolvedValue({ id: 2, score: 8.5, product: PRODUCT });

    await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 8.5 });

    expect(mockRatingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ taste: 8.5, score: 8.5 }),
        update: expect.objectContaining({ taste: 8.5, score: 8.5 }),
      })
    );
  });

  it('accepts taste at the boundaries (0 and 10)', async () => {
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue(null);
    mockRatingUpsert.mockResolvedValue({ id: 3, taste: 0, score: 0, product: PRODUCT });

    const resMin = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 0 });
    expect(resMin.status).toBe(201);

    mockRatingUpsert.mockResolvedValue({ id: 4, taste: 10, score: 10, product: PRODUCT });
    const resMax = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 10 });
    expect(resMax.status).toBe(201);
  });

  it('includes an optional comment when provided', async () => {
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue(null);
    mockRatingUpsert.mockResolvedValue({ id: 5, comment: 'Tasty!', product: PRODUCT });

    await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 9, comment: 'Tasty!' });

    expect(mockRatingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ comment: 'Tasty!' }),
        update: expect.objectContaining({ comment: 'Tasty!' }),
      })
    );
  });

  // ── Categories (TICKET-P6-003) ──────────────────────────────────────────

  it('omitting categoryId/seedSlug leaves an existing category untouched (outbox-safe replay)', async () => {
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue({ id: 1 });
    mockResolveRatingCategory.mockResolvedValue({ kind: 'unset' });
    mockRatingUpsert.mockResolvedValue({ id: 1, taste: 8, score: 8, product: PRODUCT, category: null });

    await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 8 });

    const call = mockRatingUpsert.mock.calls[0][0];
    expect(call.create).not.toHaveProperty('categoryId');
    expect(call.update).not.toHaveProperty('categoryId');
  });

  it('categoryId: null explicitly clears the category', async () => {
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue({ id: 1 });
    mockResolveRatingCategory.mockResolvedValue({ kind: 'set', categoryId: null });
    mockRatingUpsert.mockResolvedValue({ id: 1, taste: 8, score: 8, product: PRODUCT, category: null });

    await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 8, categoryId: null });

    const call = mockRatingUpsert.mock.calls[0][0];
    expect(call.create.categoryId).toBeNull();
    expect(call.update.categoryId).toBeNull();
  });

  it('a valid categoryId is applied to both create and update', async () => {
    const CATEGORY_ID = '33333333-3333-4333-8333-333333333333';
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue(null);
    mockResolveRatingCategory.mockResolvedValue({ kind: 'set', categoryId: CATEGORY_ID });
    mockRatingUpsert.mockResolvedValue({
      id: 6,
      taste: 7,
      score: 7,
      product: PRODUCT,
      category: { id: CATEGORY_ID, name: 'Wine' },
    });

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 7, categoryId: CATEGORY_ID });

    expect(res.status).toBe(201);
    expect(res.body.category).toEqual({ id: CATEGORY_ID, name: 'Wine' });
    expect(mockRatingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ categoryId: CATEGORY_ID }),
        update: expect.objectContaining({ categoryId: CATEGORY_ID }),
      }),
    );
  });

  it('seedSlug find-or-creates the seed and assigns it in the same request', async () => {
    mockProductFindFirst.mockResolvedValue(PRODUCT);
    mockRatingFindUnique.mockResolvedValue(null);
    mockResolveRatingCategory.mockResolvedValue({ kind: 'set', categoryId: 'cat-wine' });
    mockRatingUpsert.mockResolvedValue({
      id: 7,
      taste: 9,
      score: 9,
      product: PRODUCT,
      category: { id: 'cat-wine', name: 'Wine' },
    });

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 9, seedSlug: 'wine' });

    expect(res.status).toBe(201);
    expect(mockResolveRatingCategory).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ kind: 'seed', seedSlug: 'wine' }),
    );
    expect(mockRatingUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ categoryId: 'cat-wine' }),
      }),
    );
  });

  it('returns 400 when both categoryId and seedSlug are provided', async () => {
    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 9, categoryId: 'cat-1', seedSlug: 'wine' });

    // Validation runs for real (only resolveRatingCategory is mocked), so this
    // 400 comes from validateRatingCategoryFields itself.
    expect(res.status).toBe(400);
    expect(mockProductFindFirst).not.toHaveBeenCalled();
  });

  it("returns 404 when categoryId doesn't belong to any category", async () => {
    const { CategoryNotFoundError } = await import('../services/categoryService.js');
    mockResolveRatingCategory.mockRejectedValue(new CategoryNotFoundError('cat-missing'));

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 9, categoryId: '22222222-2222-4222-8222-222222222222' });

    expect(res.status).toBe(404);
    expect(mockProductFindFirst).not.toHaveBeenCalled();
  });

  it('returns 403 when categoryId belongs to another user', async () => {
    const { CategoryForbiddenError } = await import('../services/categoryService.js');
    mockResolveRatingCategory.mockRejectedValue(new CategoryForbiddenError());

    const res = await request(app)
      .post('/api/ratings')
      .set('Authorization', 'Bearer token')
      .send({ productId: PRODUCT_ID, taste: 9, categoryId: '22222222-2222-4222-8222-222222222222' });

    expect(res.status).toBe(403);
    expect(mockProductFindFirst).not.toHaveBeenCalled();
  });
});

// Removed ahead of TICKET-P6-002: it returned every rater's id, username, avatar and
// comment to any signed-in caller, guests included.
describe('GET /api/ratings/product/:productId (removed)', () => {
  it('is 404 and never queries ratings', async () => {
    mockRatingFindMany.mockReset();
    mockProductFindFirst.mockReset();
    mockProductFindFirst.mockResolvedValue(PRODUCT);

    const res = await request(app)
      .get(`/api/ratings/product/${PRODUCT_ID}`)
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(404);
    expect(mockRatingFindMany).not.toHaveBeenCalled();
  });
});

// GET /api/ratings/me/:barcode was deleted (TICKET-P6-009) — unused by the app
// since Phase 8.

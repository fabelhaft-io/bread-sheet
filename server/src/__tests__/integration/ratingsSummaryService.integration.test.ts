import request from 'supertest';
import type { AuthRequest } from '../../middlewares/authMiddleware.js';
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';

vi.mock('../../middlewares/authMiddleware.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../middlewares/authMiddleware.js')>(),
  requireAuth: (req: AuthRequest, _res: unknown, next: () => void) => {
    req.user = { id: req.header('x-test-user')!, isAnonymous: req.header('x-test-guest') === 'true' };
    next();
  },
}));

describe.skipIf(!hasIntegrationDbEnv())('product ratings summary — real Postgres', () => {
  let app: typeof import('../../app.js')['default'];
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let getProductRatingsSummary: typeof import('../../services/ratingsSummaryService.js')['getProductRatingsSummary'];
  let createRating: typeof import('../../controllers/ratingController.js')['createRating'];
  let createGroup: typeof import('../../services/groupService.js')['createGroup'];
  let leaveGroup: typeof import('../../services/groupService.js')['leaveGroup'];
  let joinGroup: typeof import('../../services/groupService.js')['joinGroup'];
  let ProductNotFoundError: typeof import('../../services/productVisibility.js')['ProductNotFoundError'];
  let GroupAutoShare: typeof import('../../generated/prisma_client/enums.js')['GroupAutoShare'];
  let ProductKind: typeof import('../../generated/prisma_client/enums.js')['ProductKind'];
  let ProductStatus: typeof import('../../generated/prisma_client/enums.js')['ProductStatus'];

  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({ getProductRatingsSummary } = await import('../../services/ratingsSummaryService.js'));
    ({ createRating } = await import('../../controllers/ratingController.js'));
    ({ default: app } = await import('../../app.js'));
    ({ createGroup, joinGroup, leaveGroup } = await import('../../services/groupService.js'));
    ({ ProductNotFoundError } = await import('../../services/productVisibility.js'));
    ({ GroupAutoShare, ProductKind, ProductStatus } = await import('../../generated/prisma_client/enums.js'));
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function makeUser(username: string) {
    return prisma.user.create({ data: { username } });
  }

  async function makeProduct(name: string, status: (typeof ProductStatus)[keyof typeof ProductStatus] = 'VERIFIED' as never) {
    return prisma.product.create({ data: { kind: ProductKind.PACKAGED, name, status } });
  }

  async function rate(userId: string, productId: string, taste: number) {
    const req = { user: { id: userId, isAnonymous: false }, body: { productId, taste } } as any;
    const captured: { status?: number; body?: Record<string, unknown> } = {};
    const res = {
      status: (code: number) => {
        captured.status = code;
        return res;
      },
      json: (body: unknown) => {
        captured.body = body as Record<string, unknown>;
      },
    } as any;
    await createRating(req, res, (err: unknown) => {
      if (err) throw err;
    });
    return captured.body as { id: string };
  }

  test('404s a REJECTED product, same as every other product-reading endpoint', async () => {
    const user = await makeUser(`${tok}RejectedUser`);
    const product = await makeProduct(`${tok}RejectedProduct`, ProductStatus.REJECTED);
    await expect(getProductRatingsSummary(user.id, product.id)).rejects.toBeInstanceOf(
      ProductNotFoundError,
    );
  }, 30_000);

  test('404s a nonexistent product id', async () => {
    const user = await makeUser(`${tok}MissingUser`);
    await expect(
      getProductRatingsSummary(user.id, '99999999-9999-4999-8999-999999999999'),
    ).rejects.toBeInstanceOf(ProductNotFoundError);
  }, 30_000);

  test('mine is null when the caller hasn\'t rated, and reflects the caller\'s own rating when they have', async () => {
    const user = await makeUser(`${tok}MineUser`);
    const product = await makeProduct(`${tok}MineProduct`);

    const before = await getProductRatingsSummary(user.id, product.id);
    expect(before.mine).toBeNull();

    await rate(user.id, product.id, 7.5);
    const after = await getProductRatingsSummary(user.id, product.id);
    expect(after.mine?.taste).toBe(7.5);
  }, 30_000);

  test('global.count is omitted entirely below the suppression threshold, and present at/above it', async () => {
    const product = await makeProduct(`${tok}GlobalCountProduct`);
    const viewer = await makeUser(`${tok}GlobalCountViewer`);

    const raters1 = await Promise.all([1, 2].map((i) => makeUser(`${tok}GlobalCountR${i}`)));
    for (const r of raters1) await rate(r.id, product.id, 6);

    const below = await getProductRatingsSummary(viewer.id, product.id);
    expect(below.global.count).toBeUndefined();
    expect(below.global.average).toBeCloseTo(6);

    const rater3 = await makeUser(`${tok}GlobalCountR3`);
    await rate(rater3.id, product.id, 6);

    const atThreshold = await getProductRatingsSummary(viewer.id, product.id);
    expect(atThreshold.global.count).toBe(3);
  }, 30_000);

  test('global.average is null with zero ratings', async () => {
    const product = await makeProduct(`${tok}NoRatingsProduct`);
    const viewer = await makeUser(`${tok}NoRatingsViewer`);
    const summary = await getProductRatingsSummary(viewer.id, product.id);
    expect(summary.global.average).toBeNull();
    expect(summary.global.count).toBeUndefined();
  }, 30_000);

  test('a group aggregate counts only SHARED ratings — not every rating on the product', async () => {
    const admin = await makeUser(`${tok}ScopeAdmin`);
    const group = await createGroup(admin.id, `${tok}ScopeGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}ScopeProduct`);

    // admin's rating IS shared (ALL policy)
    await rate(admin.id, product.id, 8);
    // An outsider rates the SAME product but is not in the group — must not
    // leak into the group's aggregate.
    const outsider = await makeUser(`${tok}ScopeOutsider`);
    await rate(outsider.id, product.id, 0);

    const summary = await getProductRatingsSummary(admin.id, product.id);
    const groupSummary = summary.groups.find((g) => g.id === group.id);
    expect(groupSummary?.count).toBe(1);
    expect(groupSummary?.average).toBe(8);
  }, 30_000);

  test('a group the caller belongs to, with zero ratings shared for THIS product, is omitted entirely', async () => {
    const admin = await makeUser(`${tok}OmitAdmin`);
    const group = await createGroup(admin.id, `${tok}OmitGroup`); // autoShare NONE by default
    const product = await makeProduct(`${tok}OmitProduct`);
    await rate(admin.id, product.id, 5); // never shared — NONE policy

    const summary = await getProductRatingsSummary(admin.id, product.id);
    expect(summary.groups.some((g) => g.id === group.id)).toBe(false);
  }, 30_000);

  test('a caller never sees a group they don\'t belong to, even if ratings are shared there', async () => {
    const admin = await makeUser(`${tok}OutsideAdmin`);
    const group = await createGroup(admin.id, `${tok}OutsideGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}OutsideProduct`);
    await rate(admin.id, product.id, 9);

    const outsider = await makeUser(`${tok}OutsideViewer`);
    const summary = await getProductRatingsSummary(outsider.id, product.id);
    expect(summary.groups.some((g) => g.id === group.id)).toBe(false);
  }, 30_000);

  test('omits top for a single rating and for tied ratings', async () => {
    const admin = await makeUser(`${tok}TopEqualAdmin`);
    const group = await createGroup(admin.id, `${tok}TopEqualGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const member = await makeUser(`${tok}TopEqualMember`);
    await joinGroup(member.id, group.code);

    const { updateShareSettings } = await import('../../services/shareService.js');
    await updateShareSettings(group.id, member.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });

    const product = await makeProduct(`${tok}TopEqualProduct`);
    await rate(admin.id, product.id, 6);
    const single = await getProductRatingsSummary(admin.id, product.id);
    const singleGroup = single.groups.find((g) => g.id === group.id);
    expect(singleGroup?.count).toBe(1);
    expect(singleGroup).not.toHaveProperty('top');

    await rate(member.id, product.id, 6);

    const summary = await getProductRatingsSummary(admin.id, product.id);
    const groupSummary = summary.groups.find((g) => g.id === group.id);
    expect(groupSummary?.count).toBe(2);
    expect(groupSummary?.average).toBe(6);
    expect(groupSummary).not.toHaveProperty('top');
  }, 30_000);

  test('top is present when count >= 2 and the top score differs from the average, naming the top rater', async () => {
    const admin = await makeUser(`${tok}TopPresentAdmin`);
    const group = await createGroup(admin.id, `${tok}TopPresentGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const member = await makeUser(`${tok}TopPresentMember`);
    await joinGroup(member.id, group.code);
    const { updateShareSettings } = await import('../../services/shareService.js');
    await updateShareSettings(group.id, member.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });

    const product = await makeProduct(`${tok}TopPresentProduct`);
    await rate(admin.id, product.id, 4);
    await rate(member.id, product.id, 10);

    const summary = await getProductRatingsSummary(admin.id, product.id);
    const groupSummary = summary.groups.find((g) => g.id === group.id);
    expect(groupSummary?.count).toBe(2);
    expect(groupSummary?.average).toBe(7);
    expect(groupSummary?.top).toEqual({ taste: 10, userId: member.id, username: member.username });
  }, 30_000);

  test('lists only visible shared products in current groups, with the same group summary', async () => {
    const viewer = await makeUser(`${tok}ListViewer`);
    const other = await makeUser(`${tok}ListOther`);
    const firstGroup = await createGroup(viewer.id, `${tok} A`);
    const secondGroup = await createGroup(other.id, `${tok} B`);
    const hiddenGroup = await createGroup(other.id, `${tok} C`);
    await joinGroup(viewer.id, secondGroup.code);
    await joinGroup(other.id, firstGroup.code);
    const bread = await prisma.product.create({ data: {
      kind: ProductKind.PACKAGED, name: `${tok} Bread`, brand: 'Bakery', image: 'processed/bread.jpg',
      suggestedCategory: 'bread-bakery', packaged: { create: { gtin: '0123456789012' } },
    } });
    const custom = await prisma.product.create({ data: { kind: ProductKind.CUSTOM, name: `${tok} Custom` } });
    const rejected = await makeProduct(`${tok} Rejected`, ProductStatus.REJECTED);
    const privateProduct = await makeProduct(`${tok} Private`);
    const postRating = (productId: string, taste: number) => request(app).post('/api/ratings')
      .set('x-test-user', viewer.id).send({ productId, taste, seedSlug: 'wine' }).expect(201);
    const breadRating = (await postRating(bread.id, 4)).body;
    const customRating = (await postRating(custom.id, 7)).body;
    expect(breadRating.product).toMatchObject({ gtin: '0123456789012' });
    expect(breadRating.product).not.toHaveProperty('packaged');
    expect(customRating.product).toMatchObject({ gtin: null });
    const history = await request(app).get('/api/users/me/ratings').set('x-test-user', viewer.id).expect(200);
    expect(history.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: breadRating.id, product: breadRating.product }),
      expect.objectContaining({ id: customRating.id, product: customRating.product }),
    ]));
    const otherBread = await rate(other.id, bread.id, 10);
    const rejectedRating = await prisma.rating.create({ data: { userId: other.id, productId: rejected.id, taste: 10, score: 10 } });
    const privateRating = await rate(other.id, privateProduct.id, 3);
    const dates = [1, 2, 3, 4, 5, 6, 7].map((day) => new Date(Date.UTC(2026, 0, day)));
    await prisma.ratingShare.createMany({ data: [
      { ratingId: breadRating.id, groupId: firstGroup.id, createdAt: dates[0] },
      { ratingId: otherBread.id, groupId: firstGroup.id, createdAt: dates[1] },
      { ratingId: customRating.id, groupId: firstGroup.id, createdAt: dates[2] },
      { ratingId: otherBread.id, groupId: secondGroup.id, createdAt: dates[3] },
      { ratingId: rejectedRating.id, groupId: firstGroup.id, createdAt: dates[4] },
      { ratingId: privateRating.id, groupId: hiddenGroup.id, createdAt: dates[5] },
      { ratingId: otherBread.id, groupId: hiddenGroup.id, createdAt: dates[6] },
    ] });

    const list = () => request(app).get('/api/groups/products').set('x-test-user', viewer.id).expect(200);
    await request(app).get('/api/groups/products').set('x-test-user', viewer.id).set('x-test-guest', 'true').expect(403);
    const firstSummary = {
      id: firstGroup.id, name: firstGroup.name, average: 7, count: 2,
      top: { taste: 10, userId: other.id, username: other.username },
    };
    const { body } = await list();
    expect(body).toEqual({ products: [
      { id: bread.id, kind: 'PACKAGED', name: bread.name, brand: 'Bakery',
        image: 'http://assets.test/test-bucket/processed/bread.jpg', gtin: '0123456789012',
        suggestedCategory: 'bread-bakery', sharedAt: dates[3]!.toISOString(), groups: [
          firstSummary, { id: secondGroup.id, name: secondGroup.name, average: 10, count: 1 },
        ] },
      { id: custom.id, kind: 'CUSTOM', name: custom.name, brand: null, image: null,
        gtin: null, suggestedCategory: null, sharedAt: dates[2]!.toISOString(),
        groups: [{ id: firstGroup.id, name: firstGroup.name, average: 7, count: 1 }] },
    ] });
    for (const product of body.products) {
      expect(product.groups).toEqual((await getProductRatingsSummary(viewer.id, product.id)).groups);
    }

    await leaveGroup(secondGroup.id, viewer.id);
    const after = (await list()).body.products;
    expect(after.map(({ id }: { id: string }) => id)).toEqual([custom.id, bread.id]);
    expect(after[1]).toMatchObject({ sharedAt: dates[1]!.toISOString(), groups: [firstSummary] });
  }, 30_000);

  test('caps the list at the 1000 most recently shared products', async () => {
    const viewer = await makeUser(`${tok}LimitViewer`);
    const group = await createGroup(viewer.id, `${tok} Limit`);
    const productIds = Array.from({ length: 1001 }, (_, i) => `${tok}-limit-product-${i}`);
    await prisma.product.createMany({ data: productIds.map((id) => ({ id, name: id, kind: ProductKind.PACKAGED })) });
    await prisma.rating.createMany({ data: productIds.map((productId) => ({ id: productId, productId, userId: viewer.id, taste: 8, score: 8 })) });
    await prisma.ratingShare.createMany({ data: productIds.map((ratingId, i) => ({
      ratingId, groupId: group.id, createdAt: new Date(i * 1000),
    })) });

    const { body } = await request(app).get('/api/groups/products').set('x-test-user', viewer.id).expect(200);
    expect(body.products.map(({ id }: { id: string }) => id)).toEqual(productIds.slice(1).reverse());
  }, 30_000);
});

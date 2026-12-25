import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';

/**
 * TICKET-P6-002 Slice C — `GET /api/products/:productId/ratings/summary`.
 * Real-Postgres proofs for the aggregate/`top` logic, the `global.count`
 * suppression threshold, group scoping (only the caller's OWN groups, and
 * only ratings actually SHARED into them — never every rating on the
 * product), and the shared `productVisibility` 404 rule.
 */
describe.skipIf(!hasIntegrationDbEnv())('product ratings summary — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let getProductRatingsSummary: typeof import('../../services/ratingsSummaryService.js')['getProductRatingsSummary'];
  let createRating: typeof import('../../controllers/ratingController.js')['createRating'];
  let createGroup: typeof import('../../services/groupService.js')['createGroup'];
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
    ({ createGroup, joinGroup } = await import('../../services/groupService.js'));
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

  test('top is omitted when the group has fewer than 2 ratings', async () => {
    const admin = await makeUser(`${tok}TopFewAdmin`);
    const group = await createGroup(admin.id, `${tok}TopFewGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}TopFewProduct`);
    await rate(admin.id, product.id, 7);

    const summary = await getProductRatingsSummary(admin.id, product.id);
    const groupSummary = summary.groups.find((g) => g.id === group.id);
    expect(groupSummary?.count).toBe(1);
    expect(groupSummary?.top).toBeNull();
  }, 30_000);

  test('top is omitted when every rater scored exactly the group average (top would say nothing new)', async () => {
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
    await rate(member.id, product.id, 6);

    const summary = await getProductRatingsSummary(admin.id, product.id);
    const groupSummary = summary.groups.find((g) => g.id === group.id);
    expect(groupSummary?.count).toBe(2);
    expect(groupSummary?.average).toBe(6);
    expect(groupSummary?.top).toBeNull();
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
});

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import type { Response, NextFunction } from 'express';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';
import type { AuthRequest } from '../../middlewares/authMiddleware.js';

describe.skipIf(!hasIntegrationDbEnv())('sharing (TICKET-P6-002) — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let createRating: typeof import('../../controllers/ratingController.js')['createRating'];
  let getMyRatings: typeof import('../../controllers/ratingController.js')['getMyRatings'];
  let createGroup: typeof import('../../services/groupService.js')['createGroup'];
  let joinGroup: typeof import('../../services/groupService.js')['joinGroup'];
  let leaveGroup: typeof import('../../services/groupService.js')['leaveGroup'];
  let kickMember: typeof import('../../services/groupService.js')['kickMember'];
  let updateShareSettings: typeof import('../../services/shareService.js')['updateShareSettings'];
  let bulkShare: typeof import('../../services/shareService.js')['bulkShare'];
  let unshareRating: typeof import('../../services/shareService.js')['unshareRating'];
  let getGroupActivity: typeof import('../../services/shareService.js')['getGroupActivity'];
  let RatingNotFoundError: typeof import('../../services/shareService.js')['RatingNotFoundError'];
  let ActivityCursorError: typeof import('../../services/shareService.js')['ActivityCursorError'];
  let createCategory: typeof import('../../services/categoryService.js')['createCategory'];
  let deleteCategory: typeof import('../../services/categoryService.js')['deleteCategory'];
  let mergeCategory: typeof import('../../services/categoryService.js')['mergeCategory'];
  let GroupAutoShare: typeof import('../../generated/prisma_client/enums.js')['GroupAutoShare'];
  let ProductKind: typeof import('../../generated/prisma_client/enums.js')['ProductKind'];
  let ProductStatus: typeof import('../../generated/prisma_client/enums.js')['ProductStatus'];

  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({ createRating, getMyRatings } = await import('../../controllers/ratingController.js'));
    ({ createGroup, joinGroup, leaveGroup, kickMember } = await import('../../services/groupService.js'));
    ({
      updateShareSettings,
      bulkShare,
      unshareRating,
      getGroupActivity,
      RatingNotFoundError,
      ActivityCursorError,
    } = await import('../../services/shareService.js'));
    ({ createCategory, deleteCategory, mergeCategory } = await import('../../services/categoryService.js'));
    ({ GroupAutoShare, ProductKind, ProductStatus } = await import('../../generated/prisma_client/enums.js'));
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function makeUser(username: string) {
    return prisma.user.create({ data: { username } });
  }

  async function makeProduct(name: string, image?: string) {
    return prisma.product.create({
      data: { kind: ProductKind.PACKAGED, name, image, status: ProductStatus.VERIFIED },
    });
  }

  function invokeCreateRating(userId: string, body: Record<string, unknown>, isAnonymous = false) {
    return invokeRatingHandler<Record<string, unknown>>(createRating, userId, body, isAnonymous);
  }

  function invokeRatingHandler<T>(
    handler: (req: AuthRequest, res: Response, next: NextFunction) => Promise<unknown>,
    userId: string,
    body?: Record<string, unknown>,
    isAnonymous = false,
  ) {
    const req = { user: { id: userId, isAnonymous }, body } as unknown as AuthRequest;
    const captured: { status?: number; body?: T } = {};
    const res = {
      status: (code: number) => {
        captured.status = code;
        return res;
      },
      json: (body: unknown) => {
        captured.body = body as T;
      },
    } as unknown as Response;
    const next: NextFunction = (err) => {
      if (err) throw err;
    };
    return handler(req, res, next).then(() => captured);
  }

  async function sharedGroupIds(ratingId: string): Promise<string[]> {
    const rows = await prisma.ratingShare.findMany({ where: { ratingId }, select: { groupId: true } });
    return rows.map((r) => r.groupId).sort();
  }

  test('autoShare ALL shares every new rating; NONE shares none — same user, two groups', async () => {
    const admin = await makeUser(`${tok}AutoAllUser`);
    const groupAll = await createGroup(admin.id, `${tok}AutoAllGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    await createGroup(admin.id, `${tok}AutoNoneGroup`, {
      autoShare: GroupAutoShare.NONE,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}AutoAllProduct`);

    const res = await invokeCreateRating(admin.id, { productId: product.id, taste: 7 });
    expect(res.status).toBe(201);
    expect(res.body!.sharedGroupIds).toEqual([groupAll.id]);
    expect(res.body).not.toHaveProperty('shares');
    expect(await sharedGroupIds(res.body!.id as string)).toEqual([groupAll.id]);
  }, 30_000);

  test('rating history returns current shares on each of the caller’s ratings', async () => {
    const user = await makeUser(`${tok}HistoryUser`);
    const other = await makeUser(`${tok}HistoryOther`);
    const group = await createGroup(user.id, `${tok}HistoryGroup`);
    const product = await makeProduct(`${tok}HistoryProduct`);
    const plain = await makeProduct(`${tok}HistoryPlain`);
    const kept = await invokeCreateRating(user.id, { productId: product.id, taste: 7 });
    const ratingId = kept.body!.id as string;
    const unshared = await invokeCreateRating(user.id, { productId: plain.id, taste: 6 });
    await invokeCreateRating(other.id, { productId: product.id, taste: 8 });
    await bulkShare(group.id, user.id, { mode: 'SELECTED', ratingIds: [ratingId] });

    const { body } = await invokeRatingHandler<Record<string, unknown>[]>(getMyRatings, user.id);
    expect(body).toEqual([
      expect.objectContaining({ id: unshared.body!.id, sharedGroupIds: [] }),
      expect.objectContaining({ id: ratingId, sharedGroupIds: [group.id] }),
    ]);
    expect(body?.some((rating) => 'shares' in rating)).toBe(false);
  }, 30_000);

  test('an explicit selection replaces auto-share and silently ignores stale memberships', async () => {
    const user = await makeUser(`${tok}SelectUser`);
    const other = await makeUser(`${tok}SelectOther`);
    await createGroup(user.id, `${tok}SelectAuto`, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });
    const selected = await createGroup(user.id, `${tok}Selected`);
    const left = await createGroup(other.id, `${tok}SelectLeft`);
    await joinGroup(user.id, left.code);
    await leaveGroup(left.id, user.id);
    const gone = await createGroup(user.id, `${tok}SelectGone`);
    await leaveGroup(gone.id, user.id);
    const product = await makeProduct(`${tok}SelectProduct`);

    const res = await invokeCreateRating(user.id, {
      productId: product.id,
      taste: 7,
      shareGroupIds: [selected.id, selected.id.toUpperCase(), left.id, gone.id],
    });
    expect(res.status).toBe(201);
    expect(res.body!.sharedGroupIds).toEqual([selected.id]);
    expect(await sharedGroupIds(res.body!.id as string)).toEqual([selected.id]);
  }, 30_000);

  test('an empty selection opts out of all sharing on creation', async () => {
    const user = await makeUser(`${tok}OptOutUser`);
    await createGroup(user.id, `${tok}OptOutGroup`, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });
    const product = await makeProduct(`${tok}OptOutProduct`);

    const res = await invokeCreateRating(user.id, { productId: product.id, taste: 7, shareGroupIds: [] });
    expect(res.status).toBe(201);
    expect(res.body!.sharedGroupIds).toEqual([]);
    expect(await sharedGroupIds(res.body!.id as string)).toEqual([]);
  }, 30_000);

  test('only the insert winner applies its selection when first saves overlap', async () => {
    const user = await makeUser(`${tok}FirstSaveUser`);
    const groups = await Promise.all([
      createGroup(user.id, `${tok}FirstSaveA`),
      createGroup(user.id, `${tok}FirstSaveB`),
    ]);
    const product = await makeProduct(`${tok}FirstSaveProduct`);

    const results = await Promise.all(groups.map(({ id }) =>
      invokeCreateRating(user.id, { productId: product.id, taste: 7, shareGroupIds: [id] }),
    ));
    expect(results.map(({ status }) => status).sort()).toEqual([200, 201]);
    const winner = results.findIndex(({ status }) => status === 201);
    const expected = [groups[winner]!.id];
    expect(results.map(({ body }) => body!.sharedGroupIds)).toEqual([expected, expected]);
    expect(await sharedGroupIds(results[winner]!.body!.id as string)).toEqual(expected);
  }, 30_000);

  test('CATEGORIES mode shares only ratings whose FINAL category (after seedSlug/categoryId resolution) matches', async () => {
    const user = await makeUser(`${tok}AutoCatUser`);
    const wine = await createCategory(user.id, { name: `${tok}Wine` });
    const beer = await createCategory(user.id, { name: `${tok}Beer` });
    const group = await createGroup(user.id, `${tok}AutoCatGroup`, {
      autoShare: GroupAutoShare.CATEGORIES,
      autoShareCategories: [wine.id],
    });

    const wineProduct = await makeProduct(`${tok}WineProduct`);
    const beerProduct = await makeProduct(`${tok}BeerProduct`);
    const plainProduct = await makeProduct(`${tok}PlainProduct`);

    const wineRes = await invokeCreateRating(user.id, {
      productId: wineProduct.id,
      taste: 8,
      categoryId: wine.id,
    });
    const beerRes = await invokeCreateRating(user.id, {
      productId: beerProduct.id,
      taste: 6,
      categoryId: beer.id,
    });
    const plainRes = await invokeCreateRating(user.id, { productId: plainProduct.id, taste: 5 });

    expect(await sharedGroupIds(wineRes.body!.id as string)).toEqual([group.id]);
    expect(await sharedGroupIds(beerRes.body!.id as string)).toEqual([]);
    expect(await sharedGroupIds(plainRes.body!.id as string)).toEqual([]);
  }, 30_000);

  test('CATEGORIES mode matches a category resolved by seedSlug', async () => {
    const user = await makeUser(`${tok}AutoSeedUser`);
    const seedCat = await createCategory(user.id, { seedSlug: 'wine' });
    const group = await createGroup(user.id, `${tok}AutoSeedGroup`, {
      autoShare: GroupAutoShare.CATEGORIES,
      autoShareCategories: [seedCat.id],
    });
    const product = await makeProduct(`${tok}SeedProduct`);

    const res = await invokeCreateRating(user.id, { productId: product.id, taste: 9, seedSlug: 'wine' });
    expect(await sharedGroupIds(res.body!.id as string)).toEqual([group.id]);
  }, 30_000);

  test('an anonymous caller’s rating is never shared, even with an explicit selection', async () => {
    const admin = await makeUser(`${tok}AnonAutoUser`);
    const group = await createGroup(admin.id, `${tok}AnonAutoGroup`, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });
    const product = await makeProduct(`${tok}AnonAutoProduct`);

    const res = await invokeCreateRating(admin.id, { productId: product.id, taste: 4, shareGroupIds: [group.id] }, true);
    expect(res.status).toBe(201);
    expect(res.body!.sharedGroupIds).toEqual([]);
    expect(await sharedGroupIds(res.body!.id as string)).toEqual([]);
  }, 30_000);

  test('changing autoShare from ALL to NONE leaves an already-created share in place', async () => {
    const admin = await makeUser(`${tok}PolicyChangeUser`);
    const group = await createGroup(admin.id, `${tok}PolicyChangeGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}PolicyChangeProduct`);

    const res = await invokeCreateRating(admin.id, { productId: product.id, taste: 7 });
    const ratingId = res.body!.id as string;
    expect(await sharedGroupIds(ratingId)).toEqual([group.id]);

    await updateShareSettings(group.id, admin.id, { autoShare: GroupAutoShare.NONE, autoShareCategories: [] });

    expect(await sharedGroupIds(ratingId)).toEqual([group.id]);
  }, 30_000);

  test('a manual unshare survives a later rating UPDATE — updating never resurrects a share', async () => {
    const admin = await makeUser(`${tok}NoResurrectUser`);
    const group = await createGroup(admin.id, `${tok}NoResurrectGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}NoResurrectProduct`);

    const created = await invokeCreateRating(admin.id, { productId: product.id, taste: 6 });
    const ratingId = created.body!.id as string;
    expect(await sharedGroupIds(ratingId)).toEqual([group.id]);

    await unshareRating(group.id, admin.id, ratingId);
    expect(await sharedGroupIds(ratingId)).toEqual([]);

    const updated = await invokeCreateRating(admin.id, { productId: product.id, taste: 9 });
    expect(updated.status).toBe(200); // same row, updated — not a new 201
    expect(updated.body!.id).toBe(ratingId);
    expect(await sharedGroupIds(ratingId)).toEqual([]);
  }, 30_000);

  test('updating a shared rating ignores an empty selection and returns the existing shares', async () => {
    const admin = await makeUser(`${tok}KeepsSharedUser`);
    const group = await createGroup(admin.id, `${tok}KeepsSharedGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}KeepsSharedProduct`);

    const created = await invokeCreateRating(admin.id, { productId: product.id, taste: 4 });
    const ratingId = created.body!.id as string;

    const updated = await invokeCreateRating(admin.id, { productId: product.id, taste: 9, shareGroupIds: [] });
    expect(updated.status).toBe(200);
    expect(updated.body!.taste).toBe(9);
    expect(updated.body!.sharedGroupIds).toEqual([group.id]);
    expect(await sharedGroupIds(ratingId)).toEqual([group.id]);
  }, 30_000);

  test('bulkShare mode ALL shares every one of the caller\'s own ratings, and is additive only', async () => {
    const user = await makeUser(`${tok}BulkAllUser`);
    const group = await createGroup(user.id, `${tok}BulkAllGroup`);
    const productA = await makeProduct(`${tok}BulkAllA`);
    const productB = await makeProduct(`${tok}BulkAllB`);
    const ratingA = await invokeCreateRating(user.id, { productId: productA.id, taste: 5 });
    const ratingB = await invokeCreateRating(user.id, { productId: productB.id, taste: 8 });

    const result = await bulkShare(group.id, user.id, { mode: 'ALL' });
    expect(result.sharedCount).toBe(2);
    expect(await sharedGroupIds(ratingA.body!.id as string)).toEqual([group.id]);
    expect(await sharedGroupIds(ratingB.body!.id as string)).toEqual([group.id]);

    const again = await bulkShare(group.id, user.id, { mode: 'ALL' });
    expect(again.sharedCount).toBe(0);
  }, 30_000);

  test('bulkShare mode CATEGORIES shares only ratings in the named categories', async () => {
    const user = await makeUser(`${tok}BulkCatUser`);
    const wine = await createCategory(user.id, { name: `${tok}BulkWine` });
    const group = await createGroup(user.id, `${tok}BulkCatGroup`);
    const wineProduct = await makeProduct(`${tok}BulkCatWineP`);
    const plainProduct = await makeProduct(`${tok}BulkCatPlainP`);
    const wineRating = await invokeCreateRating(user.id, {
      productId: wineProduct.id,
      taste: 7,
      categoryId: wine.id,
    });
    const plainRating = await invokeCreateRating(user.id, { productId: plainProduct.id, taste: 7 });

    const result = await bulkShare(group.id, user.id, { mode: 'CATEGORIES', categories: [wine.id] });
    expect(result.sharedCount).toBe(1);
    expect(await sharedGroupIds(wineRating.body!.id as string)).toEqual([group.id]);
    expect(await sharedGroupIds(plainRating.body!.id as string)).toEqual([]);
  }, 30_000);

  test('bulkShare mode SELECTED shares exactly the named ratings, set-based (one write)', async () => {
    const user = await makeUser(`${tok}BulkSelUser`);
    const group = await createGroup(user.id, `${tok}BulkSelGroup`);
    const productA = await makeProduct(`${tok}BulkSelA`);
    const productB = await makeProduct(`${tok}BulkSelB`);
    const ratingA = await invokeCreateRating(user.id, { productId: productA.id, taste: 3 });
    const ratingB = await invokeCreateRating(user.id, { productId: productB.id, taste: 3 });

    const result = await bulkShare(group.id, user.id, {
      mode: 'SELECTED',
      ratingIds: [ratingA.body!.id as string],
    });
    expect(result.sharedCount).toBe(1);
    expect(await sharedGroupIds(ratingA.body!.id as string)).toEqual([group.id]);
    expect(await sharedGroupIds(ratingB.body!.id as string)).toEqual([]);
  }, 30_000);

  test('a foreign or unknown rating id gives the SAME RatingNotFoundError from bulkShare SELECTED and unshareRating — ids cannot be probed', async () => {
    const owner = await makeUser(`${tok}ProbeOwner`);
    const stranger = await makeUser(`${tok}ProbeStranger`);
    const group = await createGroup(stranger.id, `${tok}ProbeGroup`);
    const product = await makeProduct(`${tok}ProbeProduct`);
    const foreignRating = await invokeCreateRating(owner.id, { productId: product.id, taste: 5 });
    const foreignRatingId = foreignRating.body!.id as string;
    const unknownRatingId = '99999999-9999-4999-8999-999999999999';

    await expect(
      bulkShare(group.id, stranger.id, { mode: 'SELECTED', ratingIds: [foreignRatingId] }),
    ).rejects.toBeInstanceOf(RatingNotFoundError);
    await expect(
      bulkShare(group.id, stranger.id, { mode: 'SELECTED', ratingIds: [unknownRatingId] }),
    ).rejects.toBeInstanceOf(RatingNotFoundError);
    await expect(unshareRating(group.id, stranger.id, foreignRatingId)).rejects.toBeInstanceOf(
      RatingNotFoundError,
    );
    await expect(unshareRating(group.id, stranger.id, unknownRatingId)).rejects.toBeInstanceOf(
      RatingNotFoundError,
    );
  }, 30_000);

  test('unshareRating is idempotent — unsharing an already-unshared rating is a clean no-op success', async () => {
    const user = await makeUser(`${tok}IdempotentUnshareUser`);
    const group = await createGroup(user.id, `${tok}IdempotentUnshareGroup`);
    const product = await makeProduct(`${tok}IdempotentUnshareProduct`);
    const rating = await invokeCreateRating(user.id, { productId: product.id, taste: 6 });
    const ratingId = rating.body!.id as string;

    await expect(unshareRating(group.id, user.id, ratingId)).resolves.toBeUndefined();
    await expect(unshareRating(group.id, user.id, ratingId)).resolves.toBeUndefined();
  }, 30_000);

  test('leaving a group removes that member\'s shares for the group; rejoining starts unshared', async () => {
    const admin = await makeUser(`${tok}LeaveAdmin`);
    const group = await createGroup(admin.id, `${tok}LeaveGroup`);
    const member = await makeUser(`${tok}LeaveMember`);
    await joinGroup(member.id, group.code);
    await updateShareSettings(group.id, member.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });

    const product = await makeProduct(`${tok}LeaveProduct`);
    const rating = await invokeCreateRating(member.id, { productId: product.id, taste: 5 });
    const ratingId = rating.body!.id as string;
    expect(await sharedGroupIds(ratingId)).toEqual([group.id]);

    await leaveGroup(group.id, member.id);
    expect(await sharedGroupIds(ratingId)).toEqual([]);

    await joinGroup(member.id, group.code);
    const secondProduct = await makeProduct(`${tok}LeaveProduct2`);
    const secondRating = await invokeCreateRating(member.id, { productId: secondProduct.id, taste: 5 });
    expect(await sharedGroupIds(ratingId)).toEqual([]);
    expect(await sharedGroupIds(secondRating.body!.id as string)).toEqual([]);
  }, 30_000);

  test('kicking a member removes that member\'s shares from the group', async () => {
    const admin = await makeUser(`${tok}KickAdmin`);
    const group = await createGroup(admin.id, `${tok}KickGroup`);
    const member = await makeUser(`${tok}KickMember`);
    await joinGroup(member.id, group.code);
    await updateShareSettings(group.id, member.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });

    const product = await makeProduct(`${tok}KickProduct`);
    const rating = await invokeCreateRating(member.id, { productId: product.id, taste: 5 });
    const ratingId = rating.body!.id as string;
    expect(await sharedGroupIds(ratingId)).toEqual([group.id]);

    await kickMember(group.id, admin.id, member.id);
    expect(await sharedGroupIds(ratingId)).toEqual([]);
  }, 30_000);

  test('deleting a category drops it from every group\'s autoShareCategories policy', async () => {
    const user = await makeUser(`${tok}CatDropUser`);
    const wine = await createCategory(user.id, { name: `${tok}CatDropWine` });
    const group = await createGroup(user.id, `${tok}CatDropGroup`, {
      autoShare: GroupAutoShare.CATEGORIES,
      autoShareCategories: [wine.id],
    });

    await deleteCategory(user.id, wine.id);

    const membership = await prisma.groupMember.findUniqueOrThrow({
      where: { userId_groupId: { userId: user.id, groupId: group.id } },
    });
    expect(membership.autoShareCategories).toEqual([]);
  }, 30_000);

  test('merging a category moves the auto-share policy to the target category', async () => {
    const user = await makeUser(`${tok}CatMergeUser`);
    const source = await createCategory(user.id, { name: `${tok}CatMergeSource` });
    const target = await createCategory(user.id, { name: `${tok}CatMergeTarget` });
    const group = await createGroup(user.id, `${tok}CatMergeGroup`, {
      autoShare: GroupAutoShare.CATEGORIES,
      autoShareCategories: [source.id],
    });

    const both = await createGroup(user.id, `${tok}CatMergeBoth`, {
      autoShare: GroupAutoShare.CATEGORIES,
      autoShareCategories: [source.id, target.id],
    });

    await mergeCategory(user.id, source.id, target.id);

    const membership = await prisma.groupMember.findUniqueOrThrow({
      where: { userId_groupId: { userId: user.id, groupId: group.id } },
    });
    expect(membership.autoShareCategories).toEqual([target.id]);
    const bothMembership = await prisma.groupMember.findUniqueOrThrow({
      where: { userId_groupId: { userId: user.id, groupId: both.id } },
    });
    expect(bothMembership.autoShareCategories).toEqual([target.id]);

    const product = await makeProduct(`${tok}CatMergeProduct`);
    const res = await invokeCreateRating(user.id, { productId: product.id, taste: 8, categoryId: target.id });
    expect(await sharedGroupIds(res.body!.id as string)).toEqual([group.id, both.id].sort());
  }, 30_000);

  test('activity resolves uploaded product image keys', async () => {
    const user = await makeUser(`${tok}ActivityImageUser`);
    const group = await createGroup(user.id, `${tok}ActivityImageGroup`);
    const key = 'processed/example.jpg';
    const product = await makeProduct(`${tok}ActivityImageProduct`, key);
    await invokeCreateRating(user.id, { productId: product.id, taste: 7, shareGroupIds: [group.id] });

    const page = await getGroupActivity(group.id, undefined);
    expect(page.items[0]?.product.image).toBe(`${process.env.ASSET_BASE_URL}/${key}`);
  }, 30_000);

  test('activity is newest-share-first and keyset-paginates correctly past one page', async () => {
    const user = await makeUser(`${tok}ActivityUser`);
    const group = await createGroup(user.id, `${tok}ActivityGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });

    const PAGE_SIZE = 20;
    const TOTAL = PAGE_SIZE + 5;
    const ratingIds: string[] = [];
    for (let i = 0; i < TOTAL; i++) {
      const product = await makeProduct(`${tok}ActivityProduct${i}`);
      const res = await invokeCreateRating(user.id, { productId: product.id, taste: 5 });
      ratingIds.push(res.body!.id as string);
    }

    const page1 = await getGroupActivity(group.id, undefined);
    expect(page1.items).toHaveLength(PAGE_SIZE);
    expect(page1.nextCursor).not.toBeNull();

    expect(page1.items.map((i) => i.ratingId)).toEqual([...ratingIds].reverse().slice(0, PAGE_SIZE));

    const page2 = await getGroupActivity(group.id, page1.nextCursor);
    expect(page2.items).toHaveLength(TOTAL - PAGE_SIZE);
    expect(page2.nextCursor).toBeNull();
    expect(page2.items.map((i) => i.ratingId)).toEqual(
      [...ratingIds].reverse().slice(PAGE_SIZE),
    );

    const combined = [...page1.items, ...page2.items].map((i) => i.ratingId);
    expect(new Set(combined).size).toBe(TOTAL);
  }, 60_000);

  test('activity ordering is stable under a tie on createdAt (id DESC tiebreaker)', async () => {
    const user = await makeUser(`${tok}TieUser`);
    const group = await createGroup(user.id, `${tok}TieGroup`);
    const productA = await makeProduct(`${tok}TieA`);
    const productB = await makeProduct(`${tok}TieB`);
    const ratingA = await invokeCreateRating(user.id, { productId: productA.id, taste: 5 });
    const ratingB = await invokeCreateRating(user.id, { productId: productB.id, taste: 5 });

    const shareA = await prisma.ratingShare.create({
      data: { ratingId: ratingA.body!.id as string, groupId: group.id },
    });

    const tiedTimestamp = shareA.createdAt;
    const shareB = await prisma.ratingShare.create({
      data: { ratingId: ratingB.body!.id as string, groupId: group.id, createdAt: tiedTimestamp },
    });
    expect(shareB.createdAt.getTime()).toBe(tiedTimestamp.getTime());

    const page = await getGroupActivity(group.id, undefined);
    const ids = page.items.map((i) => i.ratingId);
    const expectedFirst = shareA.id > shareB.id ? ratingA.body!.id : ratingB.body!.id;
    expect(ids[0]).toBe(expectedFirst);
  }, 30_000);

  test('an invalid or foreign-group cursor is refused with ActivityCursorError', async () => {
    const user = await makeUser(`${tok}CursorUser`);
    const groupA = await createGroup(user.id, `${tok}CursorGroupA`);
    const groupB = await createGroup(user.id, `${tok}CursorGroupB`);

    await expect(getGroupActivity(groupA.id, 'not-even-base64url-json')).rejects.toBeInstanceOf(
      ActivityCursorError,
    );

    const product = await makeProduct(`${tok}CursorProduct`);
    await updateShareSettings(groupB.id, user.id, { autoShare: GroupAutoShare.ALL, autoShareCategories: [] });
    await invokeCreateRating(user.id, { productId: product.id, taste: 5 });

    for (let i = 0; i < 20; i++) {
      const p = await makeProduct(`${tok}CursorFiller${i}`);
      await invokeCreateRating(user.id, { productId: p.id, taste: 5 });
    }
    const pageB = await getGroupActivity(groupB.id, undefined);
    expect(pageB.nextCursor).not.toBeNull();

    await expect(getGroupActivity(groupA.id, pageB.nextCursor)).rejects.toBeInstanceOf(
      ActivityCursorError,
    );
  }, 60_000);

  test('activity excludes invisible products and exposes only the sharer’s username', async () => {
    const user = await makeUser(`${tok}PrivacyUser`);
    const group = await createGroup(user.id, `${tok}PrivacyGroup`, {
      autoShare: GroupAutoShare.ALL,
      autoShareCategories: [],
    });
    const product = await makeProduct(`${tok}PrivacyProduct`);
    await invokeCreateRating(user.id, { productId: product.id, taste: 5 });

    const page = await getGroupActivity(group.id, undefined);
    expect(page.items).toHaveLength(1);
    const item = page.items[0]!;
    expect(item).not.toHaveProperty('email');
    expect(item).not.toHaveProperty('userId');
    expect(item.username).toBe(user.username);

    await prisma.product.update({ where: { id: product.id }, data: { status: ProductStatus.REJECTED } });
    expect((await getGroupActivity(group.id, undefined)).items).toEqual([]);
  }, 30_000);
});

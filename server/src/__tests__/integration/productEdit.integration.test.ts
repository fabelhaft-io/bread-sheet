import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';

/**
 * TICKET-P9-011 — proves the hand-written partial unique index
 * `one_pending_edit_per_product` (migration `20260703120000_product_edits_peer_review`)
 * is what actually stops a second PENDING edit.
 *
 * Two separate proofs, since the concurrency test alone can't distinguish
 * "the database's constraint caught it" from "createEdit's own app-level
 * `findFirst` pre-check won the race" — both produce the same
 * `PendingEditExistsError`, and measured (review finding F4): with the
 * index removed, the concurrency test still passed ~1 run in 5 (the
 * pre-check winning on its own). So: the concurrency test below exercises
 * real concurrency against real Postgres (not a hand-staged `P2002` — the
 * gap `docs/P6-007-findings.md` F6 named for the sibling
 * `customProductService` "race" tests), and a second test inserts the
 * second PENDING row directly via Prisma, bypassing `createEdit` (and its
 * pre-check) entirely, so only the index can possibly reject it.
 */
describe.skipIf(!hasIntegrationDbEnv())('one_pending_edit_per_product — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let createEdit: typeof import('../../services/productEditService.js')['createEdit'];
  let PendingEditExistsError: typeof import('../../services/productEditService.js')['PendingEditExistsError'];
  let ProductStatus: typeof import('../../generated/prisma_client/enums.js')['ProductStatus'];
  let ProductKind: typeof import('../../generated/prisma_client/enums.js')['ProductKind'];
  let ProductEditStatus: typeof import('../../generated/prisma_client/enums.js')['ProductEditStatus'];

  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({ createEdit, PendingEditExistsError } = await import('../../services/productEditService.js'));
    ({ ProductStatus, ProductKind, ProductEditStatus } = await import(
      '../../generated/prisma_client/enums.js'
    ));
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  test('a second concurrent PENDING edit for the same product is refused by the database', async () => {
    const [userA, userB] = await Promise.all([
      prisma.user.create({ data: {} }),
      prisma.user.create({ data: {} }),
    ]);
    const product = await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name: `${tok}RaceProduct`,
        status: ProductStatus.VERIFIED,
        submittedByUserId: userA.id,
      },
    });

    const [a, b] = await Promise.allSettled([
      createEdit(product.id, userA.id, { name: `${tok}NameA` }),
      createEdit(product.id, userB.id, { name: `${tok}NameB` }),
    ]);

    const outcomes = [a, b];
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');

    // Exactly one of the two concurrent proposals wins; the loser is turned
    // into the same friendly 409 `createEdit` already maps a *sequential*
    // second attempt to — proving the mapping also covers the race, not
    // just the already-pending check.
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = (rejected[0] as PromiseRejectedResult).reason;
    expect(rejection).toBeInstanceOf(PendingEditExistsError);

    const pendingEdits = await prisma.productEdit.findMany({
      where: { productId: product.id, status: ProductEditStatus.PENDING },
    });
    expect(pendingEdits).toHaveLength(1);
  });

  test('the database refuses a second PENDING row on its own, independent of createEdit\'s pre-check', async () => {
    // Review finding F4: the concurrency test above can't tell `one_pending_edit_per_product`
    // apart from createEdit's app-level `findFirst` pre-check winning the race (both produce
    // the same error) — confirmed: with the index removed, that test still passed ~1 run in 5.
    // This inserts the second PENDING row directly via Prisma, bypassing createEdit (and its
    // pre-check) entirely, so only the database's own constraint can possibly reject it.
    const user = await prisma.user.create({ data: {} });
    const product = await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name: `${tok}DirectInsertProduct`,
        status: ProductStatus.VERIFIED,
        submittedByUserId: user.id,
      },
    });
    const expiresAt = new Date();
    expiresAt.setFullYear(expiresAt.getFullYear() + 2);

    await prisma.productEdit.create({
      data: {
        productId: product.id,
        authorUserId: user.id,
        status: ProductEditStatus.PENDING,
        originalValues: {},
        proposedChanges: { name: `${tok}First` },
        expiresAt,
      },
    });

    await expect(
      prisma.productEdit.create({
        data: {
          productId: product.id,
          authorUserId: user.id,
          status: ProductEditStatus.PENDING,
          originalValues: {},
          proposedChanges: { name: `${tok}Second` },
          expiresAt,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  test('once a PENDING edit resolves, a new one for the same product is allowed again', async () => {
    const user = await prisma.user.create({ data: {} });
    const product = await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name: `${tok}SequentialProduct`,
        status: ProductStatus.VERIFIED,
        submittedByUserId: user.id,
      },
    });

    const first = await createEdit(product.id, user.id, { name: `${tok}First` });
    await prisma.productEdit.update({
      where: { id: first.id },
      data: { status: ProductEditStatus.REJECTED },
    });

    const second = await createEdit(product.id, user.id, { name: `${tok}Second` });
    expect(second.id).not.toBe(first.id);
  });
});

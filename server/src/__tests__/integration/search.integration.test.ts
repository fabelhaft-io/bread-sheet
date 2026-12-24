import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import type { Response, NextFunction } from 'express';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';
import type { AuthRequest } from '../../middlewares/authMiddleware.js';

/**
 * TICKET-P9-011 — promotes the reviewer's uncommitted 22-check harness
 * (`docs/P6-008-findings.md`) into the repo: the behaviour that only exists
 * in the database (pg_trgm typo tolerance, the REJECTED/PENDING_REVIEW
 * visibility rule enforced in raw SQL, the GIN trigram index actually being
 * used, gapless/duplicate-free keyset paging) is checked on every PR, not
 * once by hand against a throwaway container.
 *
 * Runs only when `TEST_DATABASE_URL` is set — see `dbTestEnv.ts` and
 * `globalSetup.ts`. Without it, this whole suite reports as **skipped**
 * (not hidden) under plain `npm test`.
 */
describe.skipIf(!hasIntegrationDbEnv())('GET /api/products/search — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let searchProducts: typeof import('../../services/productSearchService.js')['searchProducts'];
  let searchProductsHandler: typeof import('../../controllers/productController.js')['searchProductsHandler'];
  let ProductStatus: typeof import('../../generated/prisma_client/enums.js')['ProductStatus'];
  let ProductKind: typeof import('../../generated/prisma_client/enums.js')['ProductKind'];

  let userId: string;
  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({ searchProducts } = await import('../../services/productSearchService.js'));
    ({ searchProductsHandler } = await import('../../controllers/productController.js'));
    ({ ProductStatus, ProductKind } = await import('../../generated/prisma_client/enums.js'));

    const user = await prisma.user.create({ data: {} });
    userId = user.id;
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  function invokeHandler(query: Record<string, string>) {
    const req = { user: { id: userId, isAnonymous: false }, query } as unknown as AuthRequest;
    const json = { value: undefined as unknown };
    const res = {
      json: (body: unknown) => {
        json.value = body;
      },
      status: () => res,
    } as unknown as Response;
    const next: NextFunction = (err) => {
      if (err) throw err;
    };
    return searchProductsHandler(req, res, next).then(() => json.value as {
      results: Array<{ id: string; name: string; unverified: boolean; similarity: number }>;
      nextCursor: string | null;
    });
  }

  test('typo tolerance: "nutela" finds "Nutella"', async () => {
    const name = `${tok}Nutella`;
    const product = await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name,
        brand: null,
        status: ProductStatus.VERIFIED,
        submittedByUserId: userId,
      },
    });

    const result = await invokeHandler({ q: `${tok}nutela` });

    expect(result.results.map((r) => r.id)).toContain(product.id);
    const hit = result.results.find((r) => r.id === product.id)!;
    expect(hit.similarity).toBeGreaterThan(0.3);
  });

  test('REJECTED is excluded, VERIFIED with the same name is not', async () => {
    const name = `${tok}ExcludeMe`;
    const verified = await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name,
        status: ProductStatus.VERIFIED,
        submittedByUserId: userId,
      },
    });
    const rejected = await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name,
        status: ProductStatus.REJECTED,
        submittedByUserId: userId,
      },
    });

    const result = await invokeHandler({ q: name });
    const ids = result.results.map((r) => r.id);

    expect(ids).toContain(verified.id);
    expect(ids).not.toContain(rejected.id);
  });

  test('PENDING_REVIEW is included and flagged unverified', async () => {
    const name = `${tok}PendingTea`;
    const pending = await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name,
        status: ProductStatus.PENDING_REVIEW,
        submittedByUserId: userId,
      },
    });

    const result = await invokeHandler({ q: name });
    const hit = result.results.find((r) => r.id === pending.id);

    expect(hit).toBeDefined();
    expect(hit!.unverified).toBe(true);
  });

  test('keyset paging over 25 matches: no gaps, no duplicates, exactly the 25', async () => {
    const name = `${tok}KeysetPaging`;
    const created = await Promise.all(
      Array.from({ length: 25 }, () =>
        prisma.product.create({
          data: {
            kind: ProductKind.PACKAGED,
            name,
            status: ProductStatus.VERIFIED,
            submittedByUserId: userId,
          },
        }),
      ),
    );
    const expectedIds = new Set(created.map((p) => p.id));

    const page1 = await searchProducts(undefined, name, undefined);
    expect(page1.results).toHaveLength(20);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await searchProducts(undefined, name, page1.nextCursor);
    expect(page2.results.length).toBeGreaterThanOrEqual(5);
    expect(page2.nextCursor).toBeNull();

    const page1Ids = page1.results.map((r) => r.id);
    const page2Ids = page2.results.map((r) => r.id);
    const allIds = [...page1Ids, ...page2Ids];

    // No duplicates across pages.
    expect(new Set(allIds).size).toBe(allIds.length);
    // No gaps: every fixture id was returned exactly once, nothing extra
    // from another test's fixtures leaked in (both pages only contain ids
    // from this test's own 25, since `name` is unique to this run+test).
    expect(new Set(allIds)).toEqual(expectedIds);
  });

  test('the GIN trigram index is actually used, not a sequential scan', async () => {
    const name = `${tok}GinIndexCheck`;
    await prisma.product.create({
      data: {
        kind: ProductKind.PACKAGED,
        name,
        status: ProductStatus.VERIFIED,
        submittedByUserId: userId,
      },
    });

    const plan = await prisma.$transaction(async (tx) => {
      // `SET LOCAL` and `EXPLAIN` must share one connection — `$transaction`
      // pins a single connection for the duration of the callback, unlike
      // two independent `$queryRaw` calls, which the pool could route to
      // different sessions.
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      return tx.$queryRaw<{ 'QUERY PLAN': string }[]>`
        EXPLAIN SELECT id FROM "Product" WHERE name % ${name.toLowerCase()}
      `;
    });
    const planText = plan.map((row) => row['QUERY PLAN']).join('\n');

    expect(planText).toMatch(/Product_name_idx/);
    expect(planText).toMatch(/Bitmap Index Scan|Index Scan/);
  });
});

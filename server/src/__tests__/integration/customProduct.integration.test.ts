import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import type { Response, NextFunction } from 'express';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, fixtureToken } from './testHarness.js';
import type { AuthRequest } from '../../middlewares/authMiddleware.js';

/**
 * TICKET-P9-011 — proves the hand-written partial unique index
 * `custom_product_name_unique` (migration `20261108204955_custom_products`)
 * against real concurrency on a real Postgres, closing the gap
 * `docs/P6-007-findings.md` F6 named: the existing
 * `customProductService.test.ts` "race" tests hand-stage a `P2002`, which
 * covers the error-mapping code but not the index itself.
 */
describe.skipIf(!hasIntegrationDbEnv())('custom_product_name_unique — real Postgres', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let createCustomProductHandler: typeof import('../../controllers/customProductController.js')['createCustomProductHandler'];
  let createCustomProduct: typeof import('../../services/customProductService.js')['createCustomProduct'];
  let createEdit: typeof import('../../services/productEditService.js')['createEdit'];
  let castEditVote: typeof import('../../services/productEditService.js')['castEditVote'];
  let ProductStatus: typeof import('../../generated/prisma_client/enums.js')['ProductStatus'];
  let ProductKind: typeof import('../../generated/prisma_client/enums.js')['ProductKind'];
  let ProductEditStatus: typeof import('../../generated/prisma_client/enums.js')['ProductEditStatus'];
  let VerificationVote: typeof import('../../generated/prisma_client/enums.js')['VerificationVote'];

  let userId: string;
  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({ createCustomProductHandler } = await import('../../controllers/customProductController.js'));
    ({ createCustomProduct } = await import('../../services/customProductService.js'));
    ({ createEdit, castEditVote } = await import('../../services/productEditService.js'));
    ({ ProductStatus, ProductKind, ProductEditStatus, VerificationVote } = await import(
      '../../generated/prisma_client/enums.js'
    ));

    const user = await prisma.user.create({ data: {} });
    userId = user.id;
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  function invokeCreate(name: string) {
    const req = {
      user: { id: userId, isAnonymous: false },
      body: { name },
    } as unknown as AuthRequest;
    const captured: { status?: number; body?: unknown } = {};
    const res = {
      status: (code: number) => {
        captured.status = code;
        return res;
      },
      json: (body: unknown) => {
        captured.body = body;
      },
    } as unknown as Response;
    const next: NextFunction = (err) => {
      if (err) throw err;
    };
    return Promise.resolve(createCustomProductHandler(req, res, next)).then(() => captured as {
      status: number;
      body: { id?: string; status?: string; code?: string; productId?: string; message?: string };
    });
  }

  test('concurrent creates of "Negroni" / "negroni" / "Négroni " leave one row, and the 409 carries the winner\'s id', async () => {
    // The three case/diacritic/whitespace variants the AC names, namespaced
    // with this run's token so they can never collide with another test's
    // fixtures: "<tok>Negroni", "<tok>negroni", "<tok>Négroni ".
    const names = [`${tok}Negroni`, `${tok}negroni`, `${tok}N\u00e9groni `];

    const responses = await Promise.all(names.map((name) => invokeCreate(name)));

    const created = responses.filter((r) => r.status === 201);
    const conflicted = responses.filter((r) => r.status === 409);

    expect(created).toHaveLength(1);
    expect(conflicted).toHaveLength(2);

    const winnerId = created[0]!.body.id;
    expect(winnerId).toBeTruthy();
    for (const c of conflicted) {
      expect(c.body.code).toBe('duplicate_name');
      expect(c.body.productId).toBe(winnerId);
    }

    const rows = await prisma.product.findMany({
      where: { kind: ProductKind.CUSTOM, nameKey: `${tok.toLowerCase()}negroni` },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(winnerId);
  });

  test('a REJECTED custom product does not block its name from being reused', async () => {
    const name = `${tok}RejectedName`;
    const first = await createCustomProduct({ name, imageKey: null }, userId);
    await prisma.product.update({
      where: { id: first.id },
      data: { status: ProductStatus.REJECTED },
    });

    const second = await createCustomProduct({ name, imageKey: null }, userId);
    expect(second.id).not.toBe(first.id);

    const nameKey = `${tok.toLowerCase()}rejectedname`;
    const nonRejectedRows = await prisma.product.findMany({
      where: { nameKey, status: { not: ProductStatus.REJECTED } },
    });
    expect(nonRejectedRows).toHaveLength(1);
    expect(nonRejectedRows[0]!.id).toBe(second.id);
  });

  test('apply-time rename collision: a name taken between proposal and the resolving vote auto-rejects the edit, not applies it', async () => {
    const [author, voter1, voter2, interloper] = await Promise.all([
      prisma.user.create({ data: {} }),
      prisma.user.create({ data: {} }),
      prisma.user.create({ data: {} }),
      prisma.user.create({ data: {} }),
    ]);

    const target = await createCustomProduct(
      { name: `${tok}OriginalName`, imageKey: null },
      author.id,
    );
    await prisma.product.update({
      where: { id: target.id },
      data: { status: ProductStatus.VERIFIED },
    });

    const renameTo = `${tok}ContestedName`;
    const edit = await createEdit(target.id, author.id, { name: renameTo });

    // First approval — no collision exists yet, so this just records a vote.
    const afterFirstVote = await castEditVote(edit.id, voter1.id, VerificationVote.APPROVE);
    expect(afterFirstVote.status).toBe(ProductEditStatus.PENDING);

    // Someone else takes the contested name in the meantime.
    const interloperProduct = await createCustomProduct(
      { name: renameTo, imageKey: null },
      interloper.id,
    );

    // Second (resolving) approval — the apply step must notice the
    // now-colliding name and REJECT the edit rather than applying it.
    const afterSecondVote = await castEditVote(edit.id, voter2.id, VerificationVote.APPROVE);
    expect(afterSecondVote.status).toBe(ProductEditStatus.REJECTED);

    const storedEdit = await prisma.productEdit.findUniqueOrThrow({ where: { id: edit.id } });
    expect(storedEdit.status).toBe(ProductEditStatus.REJECTED);

    const unchangedProduct = await prisma.product.findUniqueOrThrow({ where: { id: target.id } });
    expect(unchangedProduct.name).toBe(`${tok}OriginalName`);
    expect(unchangedProduct.nameKey).toBe(`${tok.toLowerCase()}originalname`);

    // The interloper's product is untouched and still holds the name.
    const interloperRow = await prisma.product.findUniqueOrThrow({
      where: { id: interloperProduct.id },
    });
    expect(interloperRow.name).toBe(renameTo);
  });
});

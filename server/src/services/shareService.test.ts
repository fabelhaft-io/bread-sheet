import { describe, it, expect, vi, beforeEach } from 'vitest';

// `evaluateAutoShareOnCreate` is the one piece of this file testable in
// isolation from a real Postgres connection: it takes its `tx` as a plain
// argument rather than reaching for the module-level `prisma` import, so a
// fully mocked `tx` exercises the REAL function body (the group-selection
// logic and, especially, the P2003-retry/swallow path) without a database.
//
// The P2003 retry path itself (brief point 8 — "the rating write must not
// fail because of a concurrent group deletion") is not reproducible
// deterministically against a real Postgres without a production-code test
// seam this ticket doesn't add one of: the race window is the few
// microseconds between this function's own `groupMember.findMany` read and
// its `ratingShare.createMany` write, both inside the SAME transaction, with
// no natural blocking point (unlike `groupService.ts`'s advisory locks,
// which `groupAuthzRace.integration.test.ts` parks real concurrent calls
// against). `shareService.integration.test.ts` instead proves the
// OBSERVABLE behaviour against a real database — a rating can still be
// created when one of the caller's auto-share groups is already gone — and
// this file proves the exact retry/fallback mechanics with a controlled
// double-failure sequence.
const mockGroupMemberFindMany = vi.hoisted(() => vi.fn());
const mockRatingShareCreateMany = vi.hoisted(() => vi.fn());
const mockGroupFindMany = vi.hoisted(() => vi.fn());

vi.mock('../db.js', () => ({ default: {} }));

// Minimal stand-in for `Prisma.PrismaClientKnownRequestError` so the service
// can `instanceof`-check a simulated FK violation — same pattern used
// throughout this codebase (see `customProductService.test.ts`).
const FakePrismaKnownRequestError = vi.hoisted(() => {
  return class FakePrismaKnownRequestError extends Error {
    code: string;
    constructor(message: string, opts: { code: string }) {
      super(message);
      this.code = opts.code;
    }
  };
});

vi.mock('../generated/prisma_client/client.js', () => ({
  Prisma: { PrismaClientKnownRequestError: FakePrismaKnownRequestError },
}));

import { evaluateAutoShareOnCreate } from './shareService.js';
import { GroupAutoShare } from '../generated/prisma_client/enums.js';
import type { Prisma } from '../generated/prisma_client/client.js';

const USER_ID = 'user-1';
const RATING_ID = 'rating-1';
const GROUP_A = 'group-a';
const GROUP_B = 'group-b';
const CAT_WINE = 'cat-wine';

function fakeTx() {
  return {
    groupMember: { findMany: mockGroupMemberFindMany },
    ratingShare: { createMany: mockRatingShareCreateMany },
    group: { findMany: mockGroupFindMany },
  } as unknown as Prisma.TransactionClient;
}

beforeEach(() => {
  mockGroupMemberFindMany.mockReset();
  mockRatingShareCreateMany.mockReset();
  mockGroupFindMany.mockReset();
});

describe('evaluateAutoShareOnCreate', () => {
  it('does nothing when the caller has no auto-share memberships', async () => {
    mockGroupMemberFindMany.mockResolvedValue([]);
    await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null);
    expect(mockRatingShareCreateMany).not.toHaveBeenCalled();
  });

  it('shares into every ALL-policy group, regardless of category', async () => {
    mockGroupMemberFindMany.mockResolvedValue([
      { groupId: GROUP_A, autoShare: GroupAutoShare.ALL, autoShareCategories: [] },
    ]);
    mockRatingShareCreateMany.mockResolvedValue({ count: 1 });

    await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null);

    expect(mockRatingShareCreateMany).toHaveBeenCalledWith({
      data: [{ ratingId: RATING_ID, groupId: GROUP_A }],
      skipDuplicates: true,
    });
  });

  it('shares into a CATEGORIES-policy group only when the final category matches', async () => {
    mockGroupMemberFindMany.mockResolvedValue([
      { groupId: GROUP_A, autoShare: GroupAutoShare.CATEGORIES, autoShareCategories: [CAT_WINE] },
    ]);
    mockRatingShareCreateMany.mockResolvedValue({ count: 0 });

    await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, 'cat-beer');
    expect(mockRatingShareCreateMany).not.toHaveBeenCalled();

    mockRatingShareCreateMany.mockResolvedValue({ count: 1 });
    await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, CAT_WINE);
    expect(mockRatingShareCreateMany).toHaveBeenCalledWith({
      data: [{ ratingId: RATING_ID, groupId: GROUP_A }],
      skipDuplicates: true,
    });
  });

  it('a CATEGORIES-policy group never matches when the rating has no category at all', async () => {
    mockGroupMemberFindMany.mockResolvedValue([
      { groupId: GROUP_A, autoShare: GroupAutoShare.CATEGORIES, autoShareCategories: [CAT_WINE] },
    ]);
    await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null);
    expect(mockRatingShareCreateMany).not.toHaveBeenCalled();
  });

  it('skips a NONE-policy row entirely (defence in depth — the caller already filters these out in SQL)', async () => {
    mockGroupMemberFindMany.mockResolvedValue([
      { groupId: GROUP_A, autoShare: GroupAutoShare.NONE, autoShareCategories: [] },
    ]);
    await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null);
    expect(mockRatingShareCreateMany).not.toHaveBeenCalled();
  });

  it(
    'on a P2003 (one target group vanished mid-transaction), retries with only the surviving groups ' +
      'rather than losing every other group\'s share too',
    async () => {
      mockGroupMemberFindMany.mockResolvedValue([
        { groupId: GROUP_A, autoShare: GroupAutoShare.ALL, autoShareCategories: [] },
        { groupId: GROUP_B, autoShare: GroupAutoShare.ALL, autoShareCategories: [] },
      ]);
      mockRatingShareCreateMany
        .mockRejectedValueOnce(new FakePrismaKnownRequestError('FK violation', { code: 'P2003' }))
        .mockResolvedValueOnce({ count: 1 });
      // GROUP_A vanished concurrently; only GROUP_B still exists by the time
      // the retry's survivor check runs.
      mockGroupFindMany.mockResolvedValue([{ id: GROUP_B }]);

      await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null);

      expect(mockGroupFindMany).toHaveBeenCalledWith({
        where: { id: { in: [GROUP_A, GROUP_B] } },
        select: { id: true },
      });
      expect(mockRatingShareCreateMany).toHaveBeenNthCalledWith(2, {
        data: [{ ratingId: RATING_ID, groupId: GROUP_B }],
        skipDuplicates: true,
      });
    },
  );

  it('on a P2003 where every candidate group vanished, returns cleanly with no retry insert at all', async () => {
    mockGroupMemberFindMany.mockResolvedValue([
      { groupId: GROUP_A, autoShare: GroupAutoShare.ALL, autoShareCategories: [] },
    ]);
    mockRatingShareCreateMany.mockRejectedValueOnce(
      new FakePrismaKnownRequestError('FK violation', { code: 'P2003' }),
    );
    mockGroupFindMany.mockResolvedValue([]);

    await evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null);

    expect(mockRatingShareCreateMany).toHaveBeenCalledTimes(1);
  });

  it(
    'swallows a second P2003 on the retry itself rather than ever failing the rating write ' +
      '("astronomically unlikely" double-vanish)',
    async () => {
      mockGroupMemberFindMany.mockResolvedValue([
        { groupId: GROUP_A, autoShare: GroupAutoShare.ALL, autoShareCategories: [] },
        { groupId: GROUP_B, autoShare: GroupAutoShare.ALL, autoShareCategories: [] },
      ]);
      mockRatingShareCreateMany
        .mockRejectedValueOnce(new FakePrismaKnownRequestError('FK violation', { code: 'P2003' }))
        .mockRejectedValueOnce(new FakePrismaKnownRequestError('FK violation again', { code: 'P2003' }));
      mockGroupFindMany.mockResolvedValue([{ id: GROUP_B }]);

      await expect(
        evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null),
      ).resolves.toBeUndefined();
    },
  );

  it('propagates any OTHER error from the insert unchanged (not every failure is a swallow-and-move-on)', async () => {
    mockGroupMemberFindMany.mockResolvedValue([
      { groupId: GROUP_A, autoShare: GroupAutoShare.ALL, autoShareCategories: [] },
    ]);
    const boom = new Error('connection reset');
    mockRatingShareCreateMany.mockRejectedValueOnce(boom);

    await expect(evaluateAutoShareOnCreate(fakeTx(), USER_ID, RATING_ID, null)).rejects.toBe(boom);
    expect(mockGroupFindMany).not.toHaveBeenCalled();
  });
});

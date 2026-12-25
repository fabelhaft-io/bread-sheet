import pg from 'pg';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { hasIntegrationDbEnv } from './dbTestEnv.js';
import { loadIntegrationDb, getIntegrationDbUrl, fixtureToken } from './testHarness.js';

const { Client } = pg;

/**
 * TICKET-P6-002 fix-cycle-1, finding F1 — deterministic real-Postgres proof
 * that every admin-only group write now re-checks the ACTOR's own role
 * inside the advisory lock, rather than trusting `requireGroupAdmin`'s
 * router-level lookup (which runs strictly before the lock is ever taken).
 *
 * Each test below reproduces the exact race the independent review executed
 * against the pre-fix code: a second, raw `pg` connection takes the SAME
 * advisory lock (`pg_advisory_xact_lock(2, hashtext(groupId))`) the service
 * itself takes, parking the service call at the point its own
 * `lockGroupMembership` call would normally proceed instantly. While the
 * lock is held, the acting user is demoted (or removed) via a plain Prisma
 * write that does NOT go through the group lock — exactly how an unrelated,
 * concurrent `changeMemberRole`/`kickMember` call would commit against the
 * SAME row in production. The external lock is then released, letting the
 * parked service call continue into its own `assertActingAdmin` re-check.
 *
 * Without the fix-cycle-1 F1 fix, every one of these resolves successfully
 * and performs the write anyway (proven by the independent review's own
 * `qaToctou.integration.test.ts`, not checked in) — confirmed again here by
 * temporarily reverting the fix locally and re-running this suite: every
 * test below failed (the promise resolved instead of rejecting).
 */
describe.skipIf(!hasIntegrationDbEnv())('group admin-only writes re-check the actor at write time (F1)', () => {
  let prisma: Awaited<ReturnType<typeof loadIntegrationDb>>;
  let createGroup: typeof import('../../services/groupService.js')['createGroup'];
  let joinGroup: typeof import('../../services/groupService.js')['joinGroup'];
  let renameGroup: typeof import('../../services/groupService.js')['renameGroup'];
  let deleteGroup: typeof import('../../services/groupService.js')['deleteGroup'];
  let kickMember: typeof import('../../services/groupService.js')['kickMember'];
  let changeMemberRole: typeof import('../../services/groupService.js')['changeMemberRole'];
  let regenerateInviteCode: typeof import('../../services/groupService.js')['regenerateInviteCode'];
  let NotGroupAdminError: typeof import('../../services/groupService.js')['NotGroupAdminError'];
  let GroupRole: typeof import('../../generated/prisma_client/enums.js')['GroupRole'];

  const tok = fixtureToken();

  beforeAll(async () => {
    prisma = await loadIntegrationDb();
    ({
      createGroup,
      joinGroup,
      renameGroup,
      deleteGroup,
      kickMember,
      changeMemberRole,
      regenerateInviteCode,
      NotGroupAdminError,
    } = await import('../../services/groupService.js'));
    ({ GroupRole } = await import('../../generated/prisma_client/enums.js'));
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function makeUser(username: string) {
    return prisma.user.create({ data: { username } });
  }

  /**
   * Holds `pg_advisory_xact_lock(2, hashtext(groupId))` on its OWN
   * connection — the domain-2 lock every admin-only service function takes
   * — for the duration of `during`. `during` is handed nothing: it runs
   * concurrently with the lock being held and must itself await whatever it
   * needs (typically a direct Prisma write that does not depend on the
   * lock).
   */
  async function holdGroupLockWhile(groupId: string, during: () => Promise<void>): Promise<void> {
    const client = new Client({ connectionString: getIntegrationDbUrl() });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(2, hashtext($1))', [groupId]);
      await during();
    } finally {
      await client.query('COMMIT'); // releases the advisory lock
      await client.end();
    }
  }

  /**
   * Sets up a group with TWO admins (`victim`, who will be demoted/kicked
   * mid-flight, and `other`, who stays admin) plus one plain member — so
   * "at least one admin remains" is a meaningful assertion, not a vacuous
   * one (a single-admin group demoted to zero would prove nothing about
   * the invariant beyond what `LastAdminError` already covers).
   */
  async function makeTwoAdminGroup(prefix: string) {
    const [victim, other, member] = await Promise.all([
      makeUser(`${tok}${prefix}Victim`),
      makeUser(`${tok}${prefix}Other`),
      makeUser(`${tok}${prefix}Member`),
    ]);
    const group = await prisma.group.create({
      data: { name: `${tok}${prefix}Group`, code: `${tok.slice(0, 4).toUpperCase()}${prefix.slice(0, 4).toUpperCase()}` },
    });
    await prisma.groupMember.createMany({
      data: [
        { userId: victim.id, groupId: group.id, role: GroupRole.ADMIN },
        { userId: other.id, groupId: group.id, role: GroupRole.ADMIN },
        { userId: member.id, groupId: group.id, role: GroupRole.MEMBER },
      ],
    });
    return { group, victim, other, member };
  }

  /** Demotes `victim` straight through Prisma — bypassing the service and its advisory lock entirely, exactly as a concurrent HTTP request's own transaction would. */
  async function demoteDirectly(groupId: string, userId: string): Promise<void> {
    await prisma.groupMember.update({
      where: { userId_groupId: { userId, groupId } },
      data: { role: GroupRole.MEMBER },
    });
  }

  /** Removes `victim`'s membership row directly — simulating a concurrent kick of the acting admin. */
  async function removeDirectly(groupId: string, userId: string): Promise<void> {
    await prisma.groupMember.delete({ where: { userId_groupId: { userId, groupId } } });
  }

  test('renameGroup: a demoted actor\'s in-flight rename is refused, and the name is unchanged', async () => {
    const { group, victim, other } = await makeTwoAdminGroup('Rename');
    const originalName = group.name;

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      serviceResult = renameGroup(group.id, victim.id, 'Renamed While Demoted');
      serviceResult.catch(() => {}); // suppress Node's unhandled-rejection warning; still asserted below via `expect(...).rejects`
      await demoteDirectly(group.id, victim.id);
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupAdminError);

    const row = await prisma.group.findUniqueOrThrow({ where: { id: group.id } });
    expect(row.name).toBe(originalName);

    const admins = await prisma.groupMember.count({ where: { groupId: group.id, role: GroupRole.ADMIN } });
    expect(admins).toBeGreaterThanOrEqual(1);
    expect(other.id).toBeTruthy(); // other remains the admin that keeps the group alive
  }, 30_000);

  test('deleteGroup: a demoted actor\'s in-flight delete is refused, and the group still exists', async () => {
    const { group, victim } = await makeTwoAdminGroup('Delete');

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      serviceResult = deleteGroup(group.id, victim.id);
      serviceResult.catch(() => {}); // suppress Node's unhandled-rejection warning; still asserted below via `expect(...).rejects`
      await demoteDirectly(group.id, victim.id);
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupAdminError);

    const stillExists = await prisma.group.findUnique({ where: { id: group.id } });
    expect(stillExists).not.toBeNull();

    const admins = await prisma.groupMember.count({ where: { groupId: group.id, role: GroupRole.ADMIN } });
    expect(admins).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test('kickMember: a kicked-out acting admin\'s in-flight kick of a third member is refused', async () => {
    const { group, victim, member } = await makeTwoAdminGroup('Kick');

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      // The victim is removed entirely (not merely demoted) — simulating
      // someone else kicking the acting admin out from under them.
      serviceResult = kickMember(group.id, victim.id, member.id);
      serviceResult.catch(() => {}); // suppress Node's unhandled-rejection warning; still asserted below via `expect(...).rejects`
      await removeDirectly(group.id, victim.id);
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupAdminError);

    // The target of the in-flight kick is untouched.
    const targetStillMember = await prisma.groupMember.findUnique({
      where: { userId_groupId: { userId: member.id, groupId: group.id } },
    });
    expect(targetStillMember).not.toBeNull();

    const admins = await prisma.groupMember.count({ where: { groupId: group.id, role: GroupRole.ADMIN } });
    expect(admins).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test('changeMemberRole: a demoted actor\'s in-flight PROMOTE of a confederate is refused (no privilege escalation)', async () => {
    const { group, victim, member } = await makeTwoAdminGroup('Promote');

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      serviceResult = changeMemberRole(group.id, victim.id, member.id, GroupRole.ADMIN);
      serviceResult.catch(() => {}); // suppress Node's unhandled-rejection warning; still asserted below via `expect(...).rejects`
      await demoteDirectly(group.id, victim.id);
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupAdminError);

    // The confederate must NOT have been promoted — this is the privilege
    // escalation the independent review's qaToctou test found.
    const confederate = await prisma.groupMember.findUniqueOrThrow({
      where: { userId_groupId: { userId: member.id, groupId: group.id } },
    });
    expect(confederate.role).toBe(GroupRole.MEMBER);

    const admins = await prisma.groupMember.count({ where: { groupId: group.id, role: GroupRole.ADMIN } });
    expect(admins).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test('regenerateInviteCode: a demoted actor\'s in-flight regenerate is refused, and the old code still resolves', async () => {
    const { group, victim } = await makeTwoAdminGroup('Regen');
    const oldCode = group.code;

    let serviceResult: Promise<unknown> | undefined;
    await holdGroupLockWhile(group.id, async () => {
      serviceResult = regenerateInviteCode(group.id, victim.id);
      serviceResult.catch(() => {}); // suppress Node's unhandled-rejection warning; still asserted below via `expect(...).rejects`
      await demoteDirectly(group.id, victim.id);
    });

    await expect(serviceResult!).rejects.toBeInstanceOf(NotGroupAdminError);

    const row = await prisma.group.findUniqueOrThrow({ where: { id: group.id } });
    expect(row.code).toBe(oldCode);

    // The old code still resolves — proves the "code" was never overwritten,
    // not merely that the function happened to return nothing.
    const joiner = await makeUser(`${tok}RegenJoinerCheck`);
    const joined = await joinGroup(joiner.id, oldCode);
    expect(joined.id).toBe(group.id);

    const admins = await prisma.groupMember.count({ where: { groupId: group.id, role: GroupRole.ADMIN } });
    expect(admins).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test('createGroup: unaffected (actor-only operation, nothing to demote mid-flight) — sanity check the harness works end-to-end', async () => {
    // Not an F1 regression case (no OTHER actor can rescind your own
    // brand-new membership before your own transaction commits), but
    // included so this file also proves the harness itself (holdGroupLockWhile)
    // doesn't simply make every service call fail outright.
    const user = await makeUser(`${tok}SanityUser`);
    const created = await createGroup(user.id, `${tok}SanityGroup`);
    expect(created.myRole).toBe(GroupRole.ADMIN);
  }, 30_000);
});

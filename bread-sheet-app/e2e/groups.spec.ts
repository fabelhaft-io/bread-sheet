import { test, expect } from '@playwright/test';

/**
 * TICKET-P6-002 Slice B — the Groups tab.
 *
 * The guest test only needs the real (local) Supabase auth flow — the
 * sign-up gate is a client-side screen *mode* keyed off `isAnonymous`, so no
 * `/api/groups*` request is ever made and nothing needs stubbing.
 *
 * The create → detail → copy/regenerate → leave flow needs a *registered*
 * session (every `/api/groups*` write is `requireRegistered` server-side),
 * so it signs up for real against local Supabase (`enable_confirmations =
 * false` in `supabase/config.toml` — signup returns a session immediately,
 * no email step) and stubs every `/api/groups*`/`/api/users/me` response at
 * the network layer, same as `add-custom-product.spec.ts` — this spec is
 * about the client's own behaviour, not a real backend's.
 */

async function signInAsGuest(page: import('@playwright/test').Page) {
  await page.route('**/api/users/me/ratings', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
  });
  await page.goto('/');
  await page.getByText('Continue as Guest').click();
  await expect(page.getByTestId('home-screen')).toBeVisible({ timeout: 15_000 });
}

async function signUpAsRegistered(page: import('@playwright/test').Page) {
  await page.route('**/api/users/me/ratings', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([]) });
  });
  const email = `p6002b-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  // Through the login screen, like a user: opening /signup directly puts the
  // tabs underneath it, and Home is then mounted twice.
  await page.goto('/');
  await page.getByText(/sign up/i).click();
  await expect(page.getByText('Create account')).toBeVisible();
  const visible = { visible: true };
  await page.getByPlaceholder('Email').filter(visible).fill(email);
  await page.getByPlaceholder('Password').filter(visible).fill('correct horse battery staple 1');
  await page.getByText('Sign Up', { exact: true }).filter(visible).click();
  await expect(page.getByTestId('home-screen')).toBeVisible({ timeout: 15_000 });
}

test('a guest sees the sign-up prompt instead of the groups list', async ({ page }) => {
  await signInAsGuest(page);

  await page.getByText('Groups', { exact: true }).click();
  await expect(page.getByTestId('groups-signup-gate')).toBeVisible();

  await page.getByTestId('groups-signup').click();
  await expect(page.getByText('Create account')).toBeVisible();
});

test('create a group, view its detail, copy/regenerate the invite code, and leave', async ({
  page,
  context,
}) => {
  await signUpAsRegistered(page);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  const group = {
    id: 'e2e-group-1',
    name: 'Household',
    createdAt: '2026-12-24T00:00:00.000Z',
    memberCount: 2,
    myRole: 'ADMIN',
  };
  const detail = {
    ...group,
    code: 'ABCD2345',
    members: [
      { userId: 'e2e-me', username: 'Me', role: 'ADMIN', joinedAt: '2026-12-24T00:00:00.000Z' },
      { userId: 'e2e-other', username: 'Other', role: 'ADMIN', joinedAt: '2026-12-24T00:00:00.000Z' },
    ],
  };
  let created = false;
  let code = detail.code;
  let left = false;

  await page.route('**/api/users/me', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'e2e-me', username: 'Me', isAnonymous: false }),
    });
  });

  await page.route('**/api/groups', async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(created ? [group] : []),
      });
    } else if (method === 'POST') {
      created = true;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ group, code }),
      });
    } else {
      await route.continue();
    }
  });

  await page.route('**/api/groups/e2e-group-1', async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      if (left) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ code: 'not_a_group_member', message: 'You are not a member of this group' }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...detail, code }) });
    } else {
      await route.continue();
    }
  });

  await page.route('**/api/users/me/categories', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/groups/e2e-group-1/activity', (route) => route.fulfill({ json: { items: [], nextCursor: null } }));

  await page.route('**/api/groups/e2e-group-1/code/regenerate', async (route) => {
    code = 'ZZZZ9999';
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code }) });
  });

  await page.route('**/api/groups/e2e-group-1/members/me', async (route) => {
    left = true;
    await route.fulfill({ status: 204, body: '' });
  });

  // ── Create ────────────────────────────────────────────────────────────
  await page.getByText('Groups', { exact: true }).click();
  await expect(page.getByTestId('groups-empty')).toBeVisible();

  await page.getByTestId('groups-create').click();
  await page.getByTestId('groups-create-name-input').fill('Household');
  await page.getByTestId('groups-create-submit').click();

  // ── Detail ───────────────────────────────────────────────────────────
  await page.getByTestId('group-tab-members').click();
  await expect(page.getByTestId('group-detail-screen')).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId('group-detail-name')).toHaveText('Household');
  await expect(page.getByTestId('group-detail-code')).toHaveText('ABCD2345');

  // ── Copy ─────────────────────────────────────────────────────────────
  await page.getByTestId('group-detail-share-code').click();
  await expect(page.getByTestId('group-detail-copy-feedback')).toBeVisible({ timeout: 5_000 });

  // ── Regenerate ───────────────────────────────────────────────────────
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByTestId('group-detail-regenerate').click();
  await expect(page.getByTestId('group-detail-code')).toHaveText('ZZZZ9999', { timeout: 10_000 });

  // ── Leave ────────────────────────────────────────────────────────────
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByTestId('group-detail-leave').click();

  await expect(page.getByTestId('groups-screen')).toBeVisible({ timeout: 10_000 });
});

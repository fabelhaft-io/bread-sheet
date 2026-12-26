import { expect, test } from '@playwright/test';

const household = { id: 'household', name: 'Household', createdAt: '2026-01-01', memberCount: 2, myRole: 'MEMBER' };
const groupProduct = (id: string, name: string, gtin: string, day: number, average: number, suggestedCategory: string) => ({
  id, name, gtin, kind: 'PACKAGED', brand: 'Market', image: null, suggestedCategory,
  sharedAt: `2026-01-0${day}T00:00:00Z`,
  groups: [{ id: household.id, name: household.name, average, count: 2 }],
});
const reserve = groupProduct('reserve', 'Reserve wine', '0049123456789', 1, 8.54, 'wine');
const beer = groupProduct('beer', 'Lager', '0048123456789', 2, 7, 'beer');
const user = { id: 'home-group-e2e', aud: 'authenticated', is_anonymous: false, email: 'shopper@example.com', app_metadata: {}, user_metadata: {} };

test('uses downloaded group ratings, Best, category and barcode filters after an offline reload', async ({ page }) => {
  let offline = false;
  let globalSearchRequests = 0;
  await page.route('**/auth/v1/token?*', (route) => route.fulfill({ json: {
    user, access_token: 'test-access-token', refresh_token: 'test-refresh-token', token_type: 'bearer', expires_in: 3600,
  } }));
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/products/search') globalSearchRequests++;
    if (offline) return route.abort('internetdisconnected');
    if (path === '/api/groups') return route.fulfill({ json: [household] });
    if (path === '/api/groups/products') return route.fulfill({ json: { products: [beer, reserve] } });
    if (path === '/api/users/me/ratings') return route.fulfill({ json: [{
      id: 'my-r1', score: 8.5, taste: 8.5, comment: null, createdAt: reserve.sharedAt,
      product: { id: reserve.id, name: reserve.name, brand: reserve.brand, kind: reserve.kind, image: null, gtin: reserve.gtin }, category: null,
    }] });
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto('/');
  await page.getByPlaceholder('Email').fill(user.email);
  await page.getByPlaceholder('Password').fill('e2e-password');
  await page.getByText('Sign In', { exact: true }).click();
  const query = page.getByTestId('home-search-input');
  const groupScope = page.getByTestId('home-search-scope-groups');
  const groupCards = page.getByTestId('home-groups-grid').getByRole('button');
  const best = page.getByTestId('home-sort-best');
  await query.fill('0049');
  await expect(page.getByTestId('home-ratings-grid').getByText(reserve.name)).toBeVisible();
  await query.clear();
  await groupScope.click();
  await expect(groupCards.first()).toHaveAccessibleName(/^Lager/);
  await best.click();
  await expect(groupCards.first()).toHaveAccessibleName(/^Reserve wine/);

  offline = true;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await groupScope.click();
  await expect(page.getByTestId('offline-indicator')).toBeVisible();
  await expect(groupCards.first()).toHaveAccessibleName(/^Reserve wine/);
  await page.getByTestId('category-chip-wine').click();
  await expect(groupCards).toHaveCount(1);
  await query.fill('0048');
  await expect(page.getByTestId('home-search-no-match')).toBeVisible();
  await query.fill('0049');
  await expect(groupCards.first()).toHaveAccessibleName(/^Reserve wine.*Household.*2 ratings/);
  expect(globalSearchRequests).toBe(0);
});

import { expect, test } from '@playwright/test';

const ratings = [{
  id: 'r1', score: 8, taste: 8, comment: null, createdAt: '2026-01-01T00:00:00Z',
  product: { id: 'p1', kind: 'PACKAGED', name: 'Cached Sourdough', brand: null, image: null },
}];

test('an expired guest login opens cached Home offline and recovers in place', async ({ page }) => {
  test.setTimeout(70_000);
  let offline = false;
  await page.route('**/auth/v1/**', route => offline ? route.abort() : route.continue());
  await page.route('**/api/**', route => {
    if (offline) return route.abort();
    if (new URL(route.request().url()).pathname === '/api/users/me/ratings') return route.fulfill({ json: ratings });
    return route.continue();
  });

  await page.goto('/');
  await page.getByText('Continue as Guest').click();
  const home = page.getByTestId('home-screen');
  const cachedRating = page.getByText('Cached Sourdough', { exact: true });
  await expect(cachedRating).toBeVisible({ timeout: 15_000 });

  offline = true;
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => /^sb-.*-auth-token$/.test(key));
    if (!key) throw new Error('No persisted Supabase session');
    const session = JSON.parse(localStorage.getItem(key)!);
    session.expires_at = 1;
    localStorage.setItem(key, JSON.stringify(session));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(home).toBeVisible({ timeout: 5_000 });
  await expect(cachedRating).toBeVisible({ timeout: 5_000 });
  const notice = page.getByTestId('offline-indicator');
  await expect(notice).toBeVisible({ timeout: 11_000 });

  offline = false;
  await expect(notice).not.toBeVisible({ timeout: 45_000 });
  await expect(home).toBeVisible();
  await expect(cachedRating).toBeVisible();
});

test('cached Home and rating stay usable while API and expired auth requests hang', async ({ page }) => {
  const hang = () => new Promise<never>(() => {});
  let hangApi = false;
  let hangAuth = false;
  let apiRequestsHeld = 0;
  let authRequestsHeld = 0;
  await page.route('**/auth/v1/**', route => {
    if (!hangAuth) return route.continue();
    authRequestsHeld++;
    return hang();
  });
  await page.route('**/api/**', route => {
    if (hangApi) {
      apiRequestsHeld++;
      return hang();
    }
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/users/me/ratings') return route.fulfill({ json: ratings });
    if (path === '/api/products/p1') {
      return route.fulfill({ json: { ...ratings[0].product, packaged: { gtin: '0000000000001' } } });
    }
    return route.fulfill({ json: {} });
  });

  await page.goto('/');
  await page.getByText('Continue as Guest').click();
  const home = page.getByTestId('home-screen');
  const cachedRating = home.getByTestId('home-ratings-grid').getByText('Cached Sourdough', { exact: true });
  await expect(cachedRating).toBeVisible({ timeout: 15_000 });
  await cachedRating.click();
  await expect(page.getByTestId('rating-submit-button')).toBeEnabled();
  await page.goBack();
  await expect(cachedRating).toBeVisible();

  hangApi = true;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(cachedRating).toBeVisible({ timeout: 3_000 });
  await expect.poll(() => apiRequestsHeld).toBeGreaterThan(0);

  hangAuth = true;
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => /^sb-.*-auth-token$/.test(key));
    if (!key) throw new Error('No persisted Supabase session');
    const session = JSON.parse(localStorage.getItem(key)!);
    session.expires_at = 1;
    localStorage.setItem(key, JSON.stringify(session));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(cachedRating).toBeVisible({ timeout: 3_000 });
  await expect.poll(() => authRequestsHeld).toBeGreaterThan(0);
  await cachedRating.click();
  await page.getByTestId('taste-step-plus').click({ timeout: 3_000 });
  await page.getByTestId('rating-submit-button').click();
  await expect(page.getByText('Saved on this device')).toBeVisible({ timeout: 3_000 });
  await page.getByTestId('rating-submitted-home').click();
  await expect(cachedRating).toBeVisible({ timeout: 3_000 });
});

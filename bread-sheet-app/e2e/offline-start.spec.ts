import { expect, test, type Route } from '@playwright/test';

// CI sets no API address, so the path there starts with "/undefined".
const apiPath = (route: Route) => new URL(route.request().url()).pathname.replace(/^.*(?=\/api\/)/, '');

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
    if (apiPath(route) === '/api/users/me/ratings') return route.fulfill({ json: ratings });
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
  test.setTimeout(85_000);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sent: { productId: string; comment: string }[] = [];
  let currentRatings = ratings;
  let hangApi = false;
  let hangAuth = false;
  let apiRequestsHeld = 0;
  let authRequestsHeld = 0;
  await page.route('**/auth/v1/**', async route => {
    if (!hangAuth) return route.continue();
    if (new URL(route.request().url()).pathname.endsWith('/token')) authRequestsHeld++;
    await held;
    await route.abort().catch(() => {}); // The client may already have aborted it.
  });
  await page.route('**/api/**', async route => {
    if (hangApi) {
      apiRequestsHeld++;
      await held;
      await route.abort().catch(() => {});
      return;
    }
    const path = apiPath(route);
    if (path === '/api/users/me/ratings') return route.fulfill({ json: currentRatings });
    if (path === '/api/ratings' && route.request().method() === 'POST') {
      const rating = route.request().postDataJSON();
      sent.push(rating);
      const saved = { ...ratings[0], taste: rating.taste, score: rating.taste };
      currentRatings = [saved];
      return route.fulfill({ json: saved });
    }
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
  await expect(page.getByText('Update my rating')).toBeVisible();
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
  await page.getByText('Update my rating').click({ timeout: 3_000 });
  await page.getByTestId('taste-step-plus').click();
  await page.getByTestId('rating-comment-input').fill('Queued while offline');
  await page.getByTestId('rating-submit-button').click();
  await expect(page.getByText('Saved on this device')).toBeVisible({ timeout: 3_000 });
  await page.getByTestId('rating-submitted-home').click();
  await expect(cachedRating).toBeVisible({ timeout: 3_000 });
  const notice = page.getByTestId('offline-indicator');
  await expect(notice).toBeVisible({ timeout: 11_000 });
  // A retry can only start once auth-js gives up the first held request.
  await expect.poll(() => authRequestsHeld, { timeout: 12_000 }).toBeGreaterThan(1);
  expect(sent).toEqual([]);
  const timeOrigin = await page.evaluate(() => performance.timeOrigin);

  hangAuth = false;
  hangApi = false;
  release();
  await expect(notice).not.toBeVisible({ timeout: 45_000 });
  await expect.poll(() => sent, { timeout: 45_000 }).toEqual([
    expect.objectContaining({ productId: 'p1', comment: 'Queued while offline' }),
  ]);
  await expect(home.getByTestId('rating-pending-sync-p1')).not.toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
});

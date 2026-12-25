import { test, expect } from '@playwright/test';

// Web resize checks React state; the Android plugin separately keeps the Activity alive.
const COMPACT = { width: 412, height: 915 };
const MEDIUM = { width: 673, height: 841 };

async function signInAsGuest(page: import('@playwright/test').Page, ratings: unknown[] = []) {
  await page.route('**/api/users/me/ratings', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ratings) });
  });

  await page.setViewportSize(COMPACT);
  await page.goto('/');
  await page.getByText('Continue as Guest').click();
  await expect(page.getByTestId('home-screen')).toBeVisible({ timeout: 15_000 });
}

test('a typed Home search query survives a compact → medium → compact resize', async ({ page }) => {
  await signInAsGuest(page, [
    {
      id: 'r1',
      score: 8,
      taste: 8,
      comment: null,
      createdAt: new Date().toISOString(),
      product: { id: 'p1', kind: 'PACKAGED', name: 'Coca-Cola', brand: 'Coca-Cola Company', image: null },
    },
  ]);

  const input = page.getByTestId('home-search-input');
  await input.fill('cola');
  await expect(input).toHaveValue('cola');

  await page.setViewportSize(MEDIUM);
  await expect(input).toHaveValue('cola');
  await expect(page.getByTestId('home-screen')).toBeVisible();

  await page.setViewportSize(COMPACT);
  await expect(input).toHaveValue('cola');
  await expect(page.getByTestId('home-screen')).toBeVisible();
});

test('an open sheet and its typed, not-yet-submitted text survive a compact → medium → compact resize', async ({
  page,
}) => {
  await signInAsGuest(page);

  await page.getByTestId('home-add-product').click();
  await expect(page.getByTestId('add-choice-sheet')).toBeVisible();
  await page.getByTestId('add-choice-barcode').click();
  await expect(page.getByTestId('manual-barcode-sheet')).toBeVisible();

  const codeInput = page.getByTestId('manual-barcode-input');
  await codeInput.fill('041331');
  await expect(codeInput).toHaveValue('041331');

  await page.setViewportSize(MEDIUM);
  await expect(page.getByTestId('manual-barcode-sheet')).toBeVisible();
  await expect(codeInput).toHaveValue('041331');

  await page.setViewportSize(COMPACT);
  await expect(page.getByTestId('manual-barcode-sheet')).toBeVisible();
  await expect(codeInput).toHaveValue('041331');
});

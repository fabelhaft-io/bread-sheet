import { test, expect } from '@playwright/test';

/**
 * TICKET-P9-017 — crossing a window-class boundary (compact ↔ medium, the
 * fold/unfold case) must restyle the screen in place, never remount it.
 * `useWindowClass()`'s whole contract is "change styles off `useWindowDimensions()`,
 * never swap the component tree" (see `hooks/use-window-class.ts` and
 * `docs/architecture/frontend.md`) — this spec is the end-to-end proof that
 * holds, on the one thing a remount would visibly destroy: in-progress state
 * a user hasn't submitted yet. A real Android fold/unfold is covered by the
 * `withFoldSafeConfigChanges` plugin (keeps the Activity itself alive); this
 * spec proves the React tree side of the same guarantee, on web, where a
 * resize is just `page.setViewportSize` and needs no native config-change
 * plumbing at all.
 *
 * Sizes below are two of the brief's required check sizes
 * (412×915 compact portrait, 673×841 medium portrait) — a resize between
 * them crosses the 600dp `WINDOW_CLASS_MEDIUM_MIN` boundary.
 */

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

  // Fold open: compact -> medium. A remount would reset the controlled
  // TextInput's value back to the component's initial state (empty).
  await page.setViewportSize(MEDIUM);
  await expect(input).toHaveValue('cola');
  // Home is still showing — not bounced to another tab/screen by a remount.
  await expect(page.getByTestId('home-screen')).toBeVisible();

  // Fold closed again: medium -> compact.
  await page.setViewportSize(COMPACT);
  await expect(input).toHaveValue('cola');
  await expect(page.getByTestId('home-screen')).toBeVisible();
});

test('an open sheet and its typed, not-yet-submitted text survive a compact → medium → compact resize', async ({
  page,
}) => {
  await signInAsGuest(page);

  // The manual-barcode sheet (components/manual-barcode-sheet.tsx) is one of
  // the three `useSheetDialogStyle()` centred-dialog sheets this ticket adds
  // a medium+ presentation for — a real case of "open form" state a remount
  // would destroy, reachable without registering (unlike the custom-product
  // create form, which is gated behind sign-up for a guest).
  await page.getByTestId('home-add-product').click();
  await expect(page.getByTestId('add-choice-sheet')).toBeVisible();
  await page.getByTestId('add-choice-barcode').click();
  await expect(page.getByTestId('manual-barcode-sheet')).toBeVisible();

  const codeInput = page.getByTestId('manual-barcode-input');
  await codeInput.fill('041331');
  await expect(codeInput).toHaveValue('041331');

  // Fold open: compact -> medium. A remount would have closed the sheet
  // (it's local component state) and lost the half-typed code.
  await page.setViewportSize(MEDIUM);
  await expect(page.getByTestId('manual-barcode-sheet')).toBeVisible();
  await expect(codeInput).toHaveValue('041331');

  // Fold closed again: medium -> compact.
  await page.setViewportSize(COMPACT);
  await expect(page.getByTestId('manual-barcode-sheet')).toBeVisible();
  await expect(codeInput).toHaveValue('041331');
});

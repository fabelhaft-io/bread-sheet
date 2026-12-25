import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ProductKind, ProductStatus } from '../generated/prisma_client/enums.js';
import prisma from '../db.js';
import { Prisma } from '../generated/prisma_client/client.js';
import { suggestCategoryFromOffTags } from './categorySuggestion.js';
import logger from '../logger.js';
import type { AppError } from '../middlewares/errorHandler.js';

const OFF_API = 'https://world.openfoodfacts.org/api/v2/product';
const OFF_USER_AGENT_BASE = 'BreadSheet';
const OFF_USER_AGENT_CONTACT = '(https://github.com/fabelhaft-io/bread-sheet)';

// Open Food Facts requires a custom User-Agent of the form
// `AppName/Version (contact)` and otherwise may degrade or reject requests —
// see https://openfoodfacts.github.io/openfoodfacts-server/api/#requests.
// Deliberately a repo URL, never an email address (TICKET-P9-014).
//
// `readFile` is injectable so a missing/unreadable `package.json` (review
// finding R6) is testable without `vi.resetModules()` gymnastics: the real
// `readFileSync` call happens once, at module load, wrapped so a startup
// crash there degrades to a version-less User-Agent instead of taking the
// whole server down with it (this module sits on the static import chain
// `server.ts → app.ts → routes → productController → productService`).
const __dirname = dirname(fileURLToPath(import.meta.url));

export function resolveOffUserAgent(
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf-8'),
): string {
  try {
    const raw = readFile(join(__dirname, '../../package.json'));
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version
      ? `${OFF_USER_AGENT_BASE}/${parsed.version} ${OFF_USER_AGENT_CONTACT}`
      : `${OFF_USER_AGENT_BASE} ${OFF_USER_AGENT_CONTACT}`;
  } catch {
    return `${OFF_USER_AGENT_BASE} ${OFF_USER_AGENT_CONTACT}`;
  }
}

export const OFF_USER_AGENT = resolveOffUserAgent();

// TICKET-P9-014 — intermittent OFF failures (observed ~5/11 lookups of
// uncached GTINs against the real dev server, failing back in well under 5 s)
// get one short bounded retry rather than a single shot. The total budget
// stays well inside the app's/API Gateway's own limits (30 s at the gateway).
//
// R1 (reviewer, fix cycle 1): the first attempt keeps the previous single-shot
// timeout of 5 s — anything shorter is a behaviour *regression* against `main`
// for an upstream that is merely slow (measured: a 4.5 s OFF response that
// succeeded on `main` was failing here when the first attempt was capped at
// 4 s). The retry, if one happens, gets whatever is left of the 8 s total
// budget rather than its own separate cap, so the branch is never worse than
// `main` on any latency band while the ~8 s ceiling still holds end to end.
const OFF_TOTAL_BUDGET_MS = 8_000;
const OFF_FIRST_ATTEMPT_TIMEOUT_MS = 5_000;
const OFF_MAX_ATTEMPTS = 2; // one retry
const OFF_RETRY_DELAY_MS = 300;
// A 429's Retry-After is honoured only if it is small AND fits the remaining
// budget — never hammered, and never allowed to blow the overall budget.
const OFF_MAX_RETRY_AFTER_MS = 2_000;

interface OFFResponse {
  status: number;
  product?: {
    product_name?: string;
    brands?: string;
    image_url?: string;
    generic_name?: string;
    categories_tags?: string[];
  };
}

export interface ProductData {
  gtin: string;
  name: string;
  brand: string | null;
  image: string | null;
  description: string | null;
  // TICKET-P6-003 — derived from OFF's own `categories_tags`, never from the
  // name. See `services/categorySuggestion.ts`.
  suggestedCategory: string | null;
}

/**
 * Raised when Open Food Facts could not be reached (network error, timeout,
 * repeated 5xx, or a 429 with no retry budget left). A dependency failing is
 * never a 4xx: this always carries a 5xx status so `errorHandler` collapses
 * the client-visible body to generic copy — only `code` is branchable.
 */
export class OpenFoodFactsUnavailableError extends Error implements AppError {
  readonly status = 503;
  readonly code = 'upstream_unavailable';

  constructor(
    readonly gtin: string,
    readonly attempts: number,
    readonly elapsedMs: number,
    options?: { cause?: unknown },
  ) {
    super(
      `Open Food Facts unavailable for GTIN ${gtin} after ${attempts} attempt(s) in ${elapsedMs}ms`,
      options,
    );
    this.name = 'OpenFoodFactsUnavailableError';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// R7 (reviewer): a failed response's body is otherwise never read. `undici`
// was measured to keep reusing the connection regardless (not a leak today),
// but explicitly draining it removes the reliance on that implementation
// detail and makes the intent — "we are done with this response" — explicit.
function discardBody(res: Response): void {
  res.body?.cancel().catch(() => {
    // Best-effort only; a failure to cancel an already-failed response's body
    // is not itself something this lookup should fail on.
  });
}

// Only a small, bounded delta-seconds Retry-After is honoured — no date-form
// parsing, no regex over the header value. Returns null for anything else
// (absent, non-numeric, negative, or past the hammering cap).
function boundedRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const ms = seconds * 1000;
  return ms > OFF_MAX_RETRY_AFTER_MS ? null : ms;
}

// Returns null if the GTIN does not exist in OFF (404 — never retried).
// Throws OpenFoodFactsUnavailableError if OFF is unreachable after a single
// short bounded retry on network error/timeout/5xx; a 403 and any other
// non-ok, non-404 status fail without a retry.
export async function fetchFromOpenFoodFacts(
  gtin: string,
): Promise<ProductData | null> {
  const url = `${OFF_API}/${gtin}?fields=product_name,brands,image_url,generic_name,categories_tags`;
  const startedAt = Date.now();
  let lastErr: unknown;
  // R5 (reviewer): incremented only once a request is actually about to be
  // made (after the budget check below passes), so a budget-exhausted exit
  // never reports an attempt that was never sent — the thrown error's
  // `attempts` and the number of `fetch` calls always agree.
  let attemptsMade = 0;

  while (attemptsMade < OFF_MAX_ATTEMPTS) {
    const remainingBudgetMs = OFF_TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (remainingBudgetMs <= 0) break;

    attemptsMade += 1;
    const attempt = attemptsMade;
    const attemptStartedAt = Date.now();
    // R1 (reviewer): the first attempt keeps the full previous single-shot
    // budget (5 s); only the retry, if one happens, is handed whatever is
    // left of the total 8 s rather than its own separate, shorter cap.
    const attemptTimeoutMs =
      attempt === 1
        ? Math.min(OFF_FIRST_ATTEMPT_TIMEOUT_MS, remainingBudgetMs)
        : remainingBudgetMs;

    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(attemptTimeoutMs),
        headers: { 'User-Agent': OFF_USER_AGENT },
      });

      // OFF returns 404 when the GTIN is not in its catalogue. That's an
      // expected outcome, not a failure — never retried, surfaced as `null` so
      // the caller falls through to the user-submission flow.
      if (res.status === 404) {
        discardBody(res);
        return null;
      }

      if (res.ok) {
        const data = (await res.json()) as OFFResponse;
        if (data.status !== 1 || !data.product) return null;

        const { product } = data;
        return {
          gtin,
          name: product.product_name?.trim() || 'Unknown Product',
          brand: product.brands?.trim() || null,
          image: product.image_url || null,
          description: product.generic_name?.trim() || null,
          suggestedCategory: suggestCategoryFromOffTags(product.categories_tags),
        };
      }

      discardBody(res);
      const durationMs = Date.now() - attemptStartedAt;
      logger.warn('off:lookup failed', {
        gtin,
        attempt,
        upstreamStatus: res.status,
        durationMs,
      });
      lastErr = new Error(`Open Food Facts API error: ${res.status} ${res.statusText}`);

      // 403 is never retried — it means OFF is actively refusing us (e.g. a
      // User-Agent problem), and retrying identically would just repeat it.
      if (res.status === 403) break;

      if (attemptsMade >= OFF_MAX_ATTEMPTS) break;

      if (res.status === 429) {
        const retryAfterMs = boundedRetryAfterMs(res.headers.get('retry-after'));
        const stillFits =
          retryAfterMs !== null &&
          retryAfterMs <= OFF_TOTAL_BUDGET_MS - (Date.now() - startedAt);
        if (!stillFits) break; // do not hammer past the cap or the budget
        await sleep(retryAfterMs!);
        continue;
      }

      if (res.status >= 500) {
        await sleep(OFF_RETRY_DELAY_MS);
        continue;
      }

      // Any other non-ok, non-404 status: not a shape we retry.
      break;
    } catch (err) {
      const durationMs = Date.now() - attemptStartedAt;
      logger.warn('off:lookup failed', {
        gtin,
        attempt,
        durationMs,
        errorName: (err as Error)?.name,
        errorMessage: (err as Error)?.message,
      });
      lastErr = err;
      if (attemptsMade >= OFF_MAX_ATTEMPTS) break;
      await sleep(OFF_RETRY_DELAY_MS);
    }
  }

  throw new OpenFoodFactsUnavailableError(gtin, attemptsMade, Date.now() - startedAt, {
    cause: lastErr,
  });
}

export interface ProductSubmissionInput {
  gtin: string;
  name: string;
  brand: string | null;
  genericName: string | null;
  energyKcal: number | null;
  fat: number | null;
  saturatedFat: number | null;
  carbohydrates: number | null;
  sugars: number | null;
  protein: number | null;
  salt: number | null;
  servingSize: string | null;
  /** S3 object key (`processed/{uuid}.jpg`) issued by POST /upload-image. */
  productImageKey: string;
  ingredients: string | null;
  // TICKET-P6-003 — the `kind=product` plausibility response's `category`
  // suggestion, echoed back by the client from `POST /upload-image` and
  // persisted as `Product.suggestedCategory`. Re-validated against the seed
  // list by the validator (`validateProductSubmission`), so this is always
  // either a known seed slug or `null` by the time it reaches here.
  suggestedCategory: string | null;
}

export type SubmissionAction = 'created' | 'updated';

export interface CreateSubmittedProductResult {
  action: SubmissionAction;
  product: {
    id: string;
    gtin: string;
    status: ProductStatus;
  };
}

export class ProductAlreadyVerifiedError extends Error {
  readonly code = 'product_already_verified';
  constructor(public readonly gtin: string) {
    super(`Product ${gtin} is already verified`);
  }
}

export class ProductPendingByAnotherUserError extends Error {
  readonly code = 'submission_pending';
  constructor(public readonly gtin: string) {
    super(`Product ${gtin} has a pending submission by another user`);
  }
}

export class ProductPreviouslyRejectedError extends Error {
  readonly code = 'product_previously_rejected';
  constructor(public readonly gtin: string) {
    super(`Product ${gtin} was rejected; original submitter cannot re-submit`);
  }
}

// Persist a user-generated PACKAGED product submission. Writes the `Product`
// and `PackagedProduct` rows in one transaction (ADR 0006): a failure leaves
// neither behind.
export async function createSubmittedProduct(
  payload: ProductSubmissionInput,
  userId: string,
): Promise<CreateSubmittedProductResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      const existingPackaged = await tx.packagedProduct.findUnique({
        where: { gtin: payload.gtin },
        include: { product: true },
      });
      const existing = existingPackaged?.product ?? null;

      if (existing && existing.status === ProductStatus.VERIFIED) {
        throw new ProductAlreadyVerifiedError(payload.gtin);
      }

      // Branch 2: GTIN was REJECTED by peers.
      // Other users may overwrite with a fresh submission; the original submitter is blocked
      if (existing && existing.status === ProductStatus.REJECTED) {
        if (existing.submittedByUserId === userId) {
          throw new ProductPreviouslyRejectedError(payload.gtin);
        }

        // reset votes
        await tx.productVerification.deleteMany({
          where: { productId: existing.id },
        });

        // Re-use the same Product row (preserves the `id` and any historical
        // ratings on it) but reset every other field to the new submitter's data.
        const resubmitted = await tx.product.update({
          where: { id: existing.id },
          data: {
            ...toProductData(payload),
            status: ProductStatus.PENDING_REVIEW,
            submittedByUserId: userId,
          },
        });
        await tx.packagedProduct.update({
          where: { productId: existing.id },
          data: toPackagedData(payload),
        });

        return {
          action: 'updated' as const,
          product: { id: resubmitted.id, gtin: payload.gtin, status: resubmitted.status },
        };
      }

      // Branch 3: GTIN has a pending submission from someone else → 409
      if (
        existing &&
        existing.status === ProductStatus.PENDING_REVIEW &&
        existing.submittedByUserId !== userId
      ) {
        throw new ProductPendingByAnotherUserError(payload.gtin);
      }

      // Branch 4: same user re-submitting their own pending product → UPDATE
      if (
        existing &&
        existing.status === ProductStatus.PENDING_REVIEW &&
        existing.submittedByUserId === userId
      ) {
        // reset votes
        await tx.productVerification.deleteMany({
          where: { productId: existing.id },
        });

        const updated = await tx.product.update({
          where: { id: existing.id },
          data: toProductData(payload),
        });
        await tx.packagedProduct.update({
          where: { productId: existing.id },
          data: toPackagedData(payload),
        });
        return {
          action: 'updated' as const,
          product: { id: updated.id, gtin: payload.gtin, status: updated.status },
        };
      }

      // Branch 5: brand-new GTIN → CREATE both rows
      const created = await tx.product.create({
        data: {
          kind: ProductKind.PACKAGED,
          ...toProductData(payload),
          status: ProductStatus.PENDING_REVIEW,
          submittedByUserId: userId,
        },
      });
      await tx.packagedProduct.create({
        data: {
          productId: created.id,
          gtin: payload.gtin,
          ...toPackagedData(payload),
        },
      });
      return {
        action: 'created' as const,
        product: { id: created.id, gtin: payload.gtin, status: created.status },
      };
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      throw new ProductPendingByAnotherUserError(payload.gtin);
    }
    throw err;
  }
}

function toProductData(payload: ProductSubmissionInput) {
  return {
    name: payload.name,
    brand: payload.brand,
    image: payload.productImageKey, // wire `productImageKey` → schema `image` (key, resolved to a URL at read time)
    suggestedCategory: payload.suggestedCategory ?? null,
  };
}

function toPackagedData(payload: ProductSubmissionInput) {
  return {
    genericName: payload.genericName,
    energyKcal: payload.energyKcal,
    fat: payload.fat,
    saturatedFat: payload.saturatedFat,
    carbohydrates: payload.carbohydrates,
    sugars: payload.sugars,
    protein: payload.protein,
    salt: payload.salt,
    servingSize: payload.servingSize,
    ingredients: payload.ingredients,
  };
}

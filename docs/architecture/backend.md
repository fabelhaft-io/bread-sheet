# Backend Architecture

Node.js / Express / TypeScript API server. Follows an MVC pattern: Routes → Controllers → Services → Database.

---

## Directory Structure

```
server/
├── src/
│   ├── app.ts                   # Express app setup: middleware stack, route mounting
│   ├── server.ts                # HTTP server entry point
│   ├── configs/                 # Environment variable loading and validation
│   ├── controllers/             # Request/response handlers — thin, delegate to services
│   ├── middlewares/             # Express middleware (auth, rate limiting, error handler)
│   ├── routes/                  # Route definitions — apply middleware, call controllers
│   ├── services/                # Business logic and external integrations
│   │   ├── imageService.ts      # sharp-based format conversion; upload to S3 raw/ prefix
│   │   └── imagePlausibilityService.ts # AI plausibility / abuse gate on uploads (Gemini)
│   └── generated/
│       └── prisma_client/       # Generated Prisma client — always import from here
├── prisma/
│   ├── schema.prisma            # Source of truth for the data model
│   └── migrations/              # Applied migration history
└── Dockerfile
```

---

## Middleware Stack

Applied in order in `app.ts`:

| Order | Middleware | Scope | Purpose |
|-------|-----------|-------|---------|
| 1 | `cors` | global | Origins from `ALLOWED_ORIGINS`, `credentials: true`. **Deliberately first** — see the note below the table |
| 2 | `requireOriginSecret` | `/api/*` | ADR 0005 Phase 2 — 403s any request lacking the `X-Origin-Verify` header the CloudFront distribution sends as an origin `custom_header`. No-op when `ORIGIN_VERIFY_SECRET` is unset (local dev, tests, any stage with no CloudFront front end) |
| 3 | `requestLogger` | global | Structured per-request log (`request:start` + `request:finish`) including method, path, status, duration, userId, isAnonymous, IP, and `x-request-id` |
| 4 | `apiLimiter` | every method, `/api/*` | 100 req / 15 min, IP-keyed. Mounted once, globally (`app.use('/api', apiLimiter)`) — no route also mounts it, so every `/api/*` request counts exactly once against this budget |
| 5 | `userLimiter` | per-user `/api/*` routes (ratings, categories, product search/reads, group reads) | 60 req / 15 min, keyed on `req.user.id`; `skip`s (no-ops) for an unauthenticated caller, who is still covered by `apiLimiter` above |
| 6 | `syncLimiter` | `POST /api/users/sync` only | IP-keyed, 1 hr window; cap is `20` in production, `500` otherwise (`NODE_ENV`-gated in `rateLimit.ts`). Mounted **before** `requireAuth` on this one route, so it applies regardless of auth outcome |
| 6b | `joinLimiter` | `POST /api/groups/join` only | Per-user, 10 req / 15 min (TICKET-P6-002 Slice A) — stricter than `userLimiter` and dedicated, since `join` is the one group write that takes caller-supplied, guessable input (the invite code); every other group write relies on the 20-group/100-member hard caps instead of a request-rate ceiling (see Groups below) |
| 7 | `requireAuth` | protected routes | Validates Supabase Bearer JWT; injects `req.user` |
| 8 | `requireRegistered` | contribution routes | Checks `is_anonymous !== true`; rejects guests with `403` |
| 9 | `requireSelf(param)` | user-scoped routes | **Not yet implemented** — planned by TICKET-P7-002, out of scope of TICKET-P6-002 Slice A |
| 10 | `requireGroupMember` | every `/api/groups/:id*` route | TICKET-P6-002 Slice A. Looks up the caller's `GroupMember` row for `:id`; `403 { code: 'not_a_group_member' }` if none — a non-existent group id answers with the identical body, so an outsider learns nothing about which case it was |
| 11 | `requireGroupAdmin` | admin-only `/api/groups/:id*` routes (rename, delete, kick, role change, code regenerate) | TICKET-P6-002 Slice A. Same lookup as above, plus asserts `role === 'ADMIN'`; `403 { code: 'group_admin_required' }` for a non-admin member, the same `not_a_group_member` body as above for a non-member. This is the fast path only — `groupService.ts` re-checks the actor's role again inside its own locked transaction (fix-cycle-1 F1), since this guard's lookup predates that lock and can be stale by the time the write runs. See Groups below |
| 12 | `requestDeadline()` | the two Gemini routes | 25 s handler deadline; `503 request_timeout` if nothing has responded by then |
| 13 | Controllers | — | Handle request, call service, send response |
| 14 | `errorHandler` | global | Two-channel sanitiser — full detail to logs, generic copy to client; returns early if the response already started |

Authorization guards (10–11) are composable and applied at the **router layer** (`src/routes/groupRoutes.ts`), not inside controllers — `src/middlewares/groupAuth.ts`. `server/src/__tests__/rateLimiters.test.ts` drives each rate limiter (rows 4–6b) to a real `429` and walks the live router tree to confirm no route carries a limiter more than once; `server/src/__tests__/groupRouteGuards.test.ts` does the equivalent for rows 10–11 — it boots the real app and asserts, route by route, that a non-member/non-admin caller is actually rejected by the mounted guard, so dropping a guard from one route definition fails that route's own assertion.

**Why `cors` is mounted first.** It only *adds* response headers, so its position grants no access — but
every middleware below it can reject a request, and a rejection without `Access-Control-Allow-Origin` is
opaque to a browser. `fetch` surfaces it as a bare `TypeError`, `bread-sheet-app/lib/api.ts` converts that
to `NetworkError`, and `formatApiError` renders `OFFLINE_MESSAGE`. That is not a hypothetical: while
`requireOriginSecret` sat above `cors`, the Phase 2 header mismatch returned `403` to *every* `/api/*`
request and the web client reported "you appear to be offline" on every screen — the status code was
never visible to it, while native (no CORS) showed the real `403`. Preflights are affected too: the
browser sends no `X-Origin-Verify` on an `OPTIONS` request, so a gate above `cors` rejects the preflight
and the real request is never attempted. Pinned by the `CORS runs ahead of the gates` block in
`src/app.test.ts`, which fails if the order is swapped back.

`app.ts` also sets `app.set('trust proxy', 2)` ahead of the stack (raised from `1` by ADR 0005 Phase 2). Two proxy hops sit in front of Express now: the **CloudFront distribution** (`../../terraform/dev-geo-restriction.tf`) adds the viewer's IP to `X-Forwarded-For` when it forwards to the API Gateway custom origin, and **API Gateway/the VPC Link** contribute the second — the VPC Link itself is just ENIs in the VPC and adds no hop of its own, so this "1" is the same one ADR 0003 already relied on when the ALB was removed, now with CloudFront's own hop added in front of it. Trusting both hops makes `req.ip` resolve to the actual client rather than CloudFront's edge IP, so the IP-keyed limiters (`apiLimiter`, `syncLimiter`) throttle per client rather than per edge location, and avoids `express-rate-limit`'s `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` error. The value is `2` (not `true`) so forged `X-Forwarded-For` headers can't be used to dodge limits; bump it only if another proxy is added in front of CloudFront.

---

## Logging

A single winston logger (`src/logger.ts`) drives all server output. Levels are chosen automatically by `NODE_ENV` and can be overridden with the `LOG_LEVEL` env var:

| `NODE_ENV` | Default level | Console output? |
|------------|---------------|-----------------|
| `production` | `info` | — file transports only (`combined.log`, `error.log`) |
| `test` | `warn` | — keeps the vitest output clean |
| anything else | `debug` | yes — colorised, timestamped, printf-style |

**Request logging.** `middlewares/requestLogger.ts` emits two structured lines per request:

- `request:start` (debug) when the request first hits the middleware — useful for spotting hangs that never reach `finish`.
- `request:finish` (info / warn / error depending on status) on the response `finish` event. The payload is:
  ```ts
  { method, path, status, durationMs, userId?, isAnonymous?, ip, requestId? }
  ```
  `userId` / `isAnonymous` are populated when `requireAuth` has already run for that request, which lets you grep the log for everything one user did. `requestId` is taken from the `x-request-id` header if the caller sets one.

Operationally this means a single rating attempt by an anonymous user produces lines like:

```
12:31:47.103 debug request:start {"method":"POST","path":"/api/ratings","ip":"::ffff:192.168.1.4"}
12:31:47.198 error unhandled error in request {"method":"POST","path":"/api/ratings","status":500,"userId":"anon-1","isAnonymous":true,"errorName":"PrismaClientKnownRequestError","prismaCode":"P2003","stack":"…"}
12:31:47.199 error request:finish {"method":"POST","path":"/api/ratings","status":500,"durationMs":96,"userId":"anon-1","isAnonymous":true,"ip":"::ffff:192.168.1.4"}
```

…while the client only ever sees `{ message: "A referenced item does not exist yet. Please refresh and try again.", code: "foreign_key_violation" }`.

---

## Error Handling

The global `errorHandler` has a strict two-channel design that keeps internal detail server-side:

1. **Server log channel** — winston `error` for 5xx, `warn` for handled 4xx. Payload includes the path, method, userId, error name, original message, Prisma `code` and `meta` (if any), and the full stack.
2. **Client response channel** — JSON body of shape `{ message: string, code?: string }`. The `message` is **never** the original `err.message` for 5xx responses; it is a fixed, generic string. For 4xx, the original message is forwarded unless the caller explicitly sets `expose: false` on the error.

**Prisma error mapping.** Any Prisma error (`PrismaClientKnownRequestError`, `PrismaClientValidationError`, `PrismaClientUnknownRequestError`, `PrismaClientInitializationError`, `PrismaClientRustPanicError`) is detected by `err.name` and translated:

| Prisma code | Status | Client `code` | Client `message` |
|-------------|--------|---------------|------------------|
| `P2002` | 409 | `unique_violation` | `That item already exists.` |
| `P2003` | 409 | `foreign_key_violation` | `A referenced item does not exist yet. Please refresh and try again.` |
| `P2025` | 404 | `not_found` | `Not found.` |
| _anything else_ | 500 | — | `Something went wrong on our end. Please try again.` |

The `P2003` mapping catches the common "anonymous user rates a product before `POST /api/users/sync` has run" case — the client now sees a recoverable message instead of a raw Prisma constraint dump.

**`AppError` interface** for controllers that want to throw structured errors:

```ts
interface AppError extends Error {
  status?: number;   // HTTP status; defaults to 500
  expose?: boolean;  // forward err.message to client? defaults to true for 4xx, false for 5xx
  code?: string;     // optional machine-readable code (e.g. "product_already_verified")
}
```

---

## Data Model

Full schema: `server/prisma/schema.prisma`. Summary of core models:

| Model | Key fields | Notes |
|-------|-----------|-------|
| `User` | `id`, `email?`, `username`, `avatarUrl` | `id` mirrors the Supabase user UUID |
| `Product` | `id` (PK, UUID), `kind`, `name`, `brand`, `image`, `description`, `status`, `submittedByUserId?`, `lastModifiedByUserId?`, `nameKey?`, `suggestedCategory?` | **TICKET-P6-009 / ADR 0006:** the slim, rateable thing. `kind`: `PACKAGED \| CUSTOM` (TICKET-P6-007 ships `CUSTOM`: barcode-less items — cocktails, dishes, loose-leaf tea). `status`: `VERIFIED \| PENDING_REVIEW \| REJECTED`. `submittedByUserId` never changes after creation; `lastModifiedByUserId` is set when a `ProductEdit` is APPLIED. No GTIN, nutrition, or ingredient columns — those moved to `PackagedProduct`, which a `CUSTOM` product has no row of. `nameKey` (TICKET-P6-007) is the normalised name — set for `CUSTOM` rows only, `null` for `PACKAGED` — backing the hand-written partial unique index `custom_product_name_unique` (see Custom Products below). `suggestedCategory` (TICKET-P6-003) is a machine-derived seed slug or `null` — see Categories below. GIN trigram indexes (`gin_trgm_ops`) on `name` and `brand` back `GET /api/products/search` (TICKET-P6-008 Slice B); the `pg_trgm` extension itself is created by the `product_search_trgm` migration, since Prisma's schema DSL has no concept of extensions |
| `PackagedProduct` | `productId` (PK, FK → `Product.id`, `onDelete: Cascade`), `gtin` (unique), `genericName`, nutrition fields, `servingSize`, `ingredients` | 1:1 with a `PACKAGED` `Product`; a `CUSTOM` product has no row here, so it structurally cannot hold nutrition or ingredient data. The invariant "`kind = PACKAGED` ⇔ exactly one `PackagedProduct` row" is enforced by writing both rows in one transaction (`productService.ts`), not a DB constraint |
| `Rating` | `userId`, `productId`, `taste` (Float 0–10, 0.5 steps), `comment?`, `categoryId?` (FK → `UserCategory`, `onDelete: SetNull`), `createdAt`, `updatedAt` | `@@unique([userId, productId])` — one rating per user per product; resubmission upserts the existing row (`createdAt` preserved, `updatedAt` advances). `categoryId` (TICKET-P6-003) is the user's own organisational label; `@@index([categoryId])` |
| `UserCategory` | `id` (PK, UUID), `userId` (FK → `User`, `onDelete: Cascade`), `name`, `slug`, `isSeed` (default `false`), `createdAt` | **TICKET-P6-003** — a private, user-owned label ("wine", "cigars"). `@@unique([userId, slug])`: the fragmentation guard, scoped per user. A seed (`constants/categorySeeds.ts`) and a custom category are the same row shape, distinguished only by `isSeed`; nothing is written until a user picks or creates one |
| `Group` | `id`, `name`, `code`, `createdByUserId?`, `createdAt` | **TICKET-P6-002 Slice A.** `code` is the 8-character invite code (`@unique`), replaced wholesale on regeneration. `createdByUserId` is recorded but not used for any access check — membership (`GroupMember`) is |
| `GroupMember` | `id`, `userId`, `groupId`, `role` (`GroupRole` enum), `joinedAt`, `autoShare` (`GroupAutoShare` enum, default `NONE`), `autoShareCategories` (`String[]`, default `[]`) | `role`: `ADMIN \| MEMBER` — promoted from a plain unvalidated `String` to a real enum in the same migration that added `joinedAt` (`20261224180645_group_management_roles_and_timestamps`, hand-written `ALTER COLUMN ... TYPE ... USING` cast, not Prisma's default drop-and-recreate, so existing rows survive). `@@unique([userId, groupId])`. Both FKs (`user`, `group`) are `onDelete: Cascade` — deleting a group or a user removes memberships, never `Rating` rows (no FK exists between them). `autoShare`/`autoShareCategories` (**TICKET-P6-002 Slice C**) are the MEMBER's own auto-share policy for THIS group — see Sharing below |
| `RatingShare` | `id`, `ratingId` (FK → `Rating.id`, `onDelete: Cascade`), `groupId` (FK → `Group.id`, `onDelete: Cascade`), `createdAt` | **TICKET-P6-002 Slice C.** The ONE source of truth for "can this group see this rating" — a group sees a rating **iff** this row exists, nothing else. `@@unique([ratingId, groupId])`, `@@index([groupId])`. Deleting a `Rating` or a `Group` cascades this row; deleting a `Group` has no effect on the `Rating` itself |
| `ProductVerification` | `productId`, `userId`, `vote`, `createdAt` | `@@unique([productId, userId])`; 2 net-approvals flip to `VERIFIED`; 2 net-rejections flip to `REJECTED` |
| `ProductEdit` | `id`, `productId` (FK → `Product.id`, renamed from `barcode` in P6-009), `authorUserId`, `originalValues` (JSON), `proposedChanges` (JSON), `status`, `createdAt`, `expiresAt` | `status`: `PENDING \| APPLIED \| REJECTED \| EXPIRED`. Partial unique index `one_pending_edit_per_product` (`productId` WHERE `status='PENDING'`) enforces one pending edit per product at the DB layer. `originalValues`/`proposedChanges` stay flat JSON keyed by field name regardless of which table (`Product` or `PackagedProduct`) the field lives on |
| `ProductEditVote` | `editId`, `userId`, `vote` | `vote`: `APPROVE \| REJECT`; composite unique `(editId, userId)` |
| `ProductEditDismissal` | `editId`, `userId` | Persists reviewer dismissals server-side |

**Prisma import:** Always import the client from `src/generated/prisma_client`, never from `@prisma/client` directly.

**Product visibility helper (`services/productVisibility.ts`, TICKET-P6-009).** `visibleProductWhere(user)` returns the P5-007 rule — `{ status: { not: REJECTED } }` — for both `PACKAGED` and `CUSTOM` kinds, and `assertProductVisible(user, id)` throws `ProductNotFoundError` (→ `404`) unless it resolves. Every product-reading path (`productController`, `productEditController`, `productVerificationService`, `productEditService`, `ratingController`) goes through one of these instead of re-typing the `where` clause. Catalogue-only queries (OFF sync, OFF backfill, not yet built) filter on `kind: PACKAGED` explicitly — that is a different axis (manufactured-article-ness) from visibility. The module also exports `INVISIBLE_PRODUCT_STATUS` (today: `REJECTED`) so a caller that can't use a Prisma `where` object — `productSearchService`'s raw `$queryRaw` query, which ranks by `pg_trgm` `similarity()` and a `Rating` count — stays pinned to the same rule instead of re-typing the predicate (TICKET-P6-008).

**Product serializer (`services/productSerializer.ts`, TICKET-P6-009).** `serializeProduct(product, user)` is an explicit allowlist, not a field spread — the pre-split `getProductByBarcode` spread the whole Prisma row, so a future internal column would have reached clients by accident. Emits `{ id, kind, name, brand, image (resolved), description, status, unverified, submittedByUserId? (registered callers only), suggestedCategory, packaged: {...} | null, submission? (unverified only, flat) }`. `suggestedCategory` (TICKET-P6-003) is always present (not gated by visibility/anonymity — it carries no user data) and never appears inside `submission` — see Categories below. Rating responses embed a smaller `{ id, kind, name, brand, image }` via an explicit Prisma `select`, not this serializer — the GTIN isn't needed there.

---

## API Endpoints

### Products

`:productId` is validated as a UUID by `router.param('productId', ...)` — a non-UUID value is `400 { code: 'invalid_product_id' }` before any controller runs (TICKET-P6-009).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/products/search?q=&cursor=` | Any | Name/brand search over the whole catalogue (TICKET-P6-008 Slice B). See the dedicated section below. Registered before both `/gtin/:gtin` and `/:productId` in the router — otherwise `/:productId`'s `router.param` would 400 "search" as a non-UUID id |
| `GET` | `/products/gtin/:gtin` | Any | The only way to resolve a GTIN to a product (TICKET-P6-009, replaces `GET /products/:barcode`). Validates `^\d{8,13}$` (`400`), looks up `PackagedProduct.gtin`, falls back to Open Food Facts on a miss and creates `Product` + `PackagedProduct` in one transaction. A concurrent first scan of the same new GTIN hits `P2002` on `gtin`; the controller catches it and re-reads instead of 409ing — two people scanning the same new product at once is normal. On a transient OFF failure, `503 { code: 'upstream_unavailable' }` (TICKET-P9-014, see below). Registered before `/:productId` in the router |
| `GET` | `/products/:productId` | Any | Fetch product by id. Adds `unverified`, `submittedByUserId`, and `submission` block for user-submitted products. `PENDING_REVIEW` products are visible to every caller (P5-007), but the anonymous copy omits `submittedByUserId`. `REJECTED` products return `404` for every caller (via `productVisibility`) |
| `POST` | `/products/upload-image` | Registered | Multipart image → plausibility/abuse gate → S3 upload. `422 { error: 'image_rejected', reason }` if rejected (nothing stored). For `kind=product` returns `{ imageKey, name, brand, genericName }`; for `kind=label` returns `{ imageKey }`. `imageKey` is the `processed/{uuid}.jpg` S3 object key — echoed back as `productImageKey` in the submission. `requireRegistered` since ADR 0005 L-1 — the plausibility gate runs a paid Gemini call before anything is persisted, so anonymous sessions are turned away before they can spend it |
| `POST` | `/products/extract-label` | Registered | Structure nutritional data from OCR text or label image; `VISION_MODE` selects the image pipeline (mock/live/llm) |
| `POST` | `/products` | Registered | Submit new product (`PENDING_REVIEW`). Body takes `gtin` (TICKET-P6-009, was `barcode`); returns `{ id, gtin, status }` |
| `PATCH` | `/products/:productId` | Registered | Correct a `PENDING_REVIEW` product (resets verifications). Writes `Product` and (for a `PACKAGED` product) `PackagedProduct` in one transaction |
| `POST` | `/products/:productId/verify` | Registered, non-submitter | Cast `APPROVE` vote; 2 net-approvals → `VERIFIED` |
| `DELETE` | `/products/:productId/verify` | Registered, non-submitter | Cast `REJECT` vote; 2 net-rejections → `REJECTED` |
| `POST` | `/products/:productId/edits` | Registered | Propose edit to `VERIFIED` product |
| `GET` | `/products/:productId/edits/pending` | Registered | Fetch pending edit + diff for reviewer |
| `POST` | `/products/edits/:editId/votes` | Registered, non-author | Vote `APPROVE` or `REJECT` on an edit; 2 approvals apply it to `Product` and/or `PackagedProduct` in one transaction (sets `lastModifiedByUserId`), 2 rejections discard it |
| `DELETE` | `/products/edits/:editId/votes` | Registered | Retract own edit vote (while still `PENDING`) |
| `POST` | `/products/edits/:editId/dismissals` | Registered | Dismiss the review banner for the caller (server-side, cross-device; not a vote) |

### Custom Products

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/custom-products` | Registered | Create a barcode-less custom product (TICKET-P6-007). See the dedicated section below |

Everything else about a custom product — `GET /products/:productId`, `POST`/`DELETE /products/:productId/verify`, `PATCH /products/:productId`, `POST /products/:productId/edits`, `POST /ratings` — goes through the **same** `/products/...` and `/ratings` routes as a packaged product, keyed by the same `Product.id`. There is no separate read/verify/edit/rate surface for `CUSTOM` — only creation gets its own endpoint, because creation is the one place the request shape (`{ name, imageKey? }`) is genuinely different from a packaged submission (`{ gtin, name, brand, ...nutrition, productImageKey }`).

### Users

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/users/me` | Auth (not `requireRegistered`) | TICKET-P6-002 fix-cycle-1. The caller's own minimal profile: `{ id, username: string \| null, isAnonymous }` — never the email. Lets a client learn whether a display name is already set without guessing from a create/join `409 username_required`; harmless for a guest session |
| `PATCH` | `/users/me` | Auth (not `requireRegistered`) | Set own display name — `{ username }`, 2–30 chars after trim and no control characters (`400` otherwise — fix-cycle-1 F4), any other body key `400`s. Returns `{ id, username }`, never the email. `requireAuth`-only since setting a display name is harmless for an anonymous session and is only ever consumed by the (separately `requireRegistered`-gated) group routes below (TICKET-P6-002 Slice A) |
| `GET` | `/users/me/ratings` | Self | Fetch own rating history. Each entry includes `category: { id, name } \| null` (TICKET-P6-003) |
| `GET` | `/users/me/categories` | Auth (not `requireRegistered`) | My categories + rating counts (TICKET-P6-003). See Categories below |
| `POST` | `/users/me/categories` | Auth | Find-or-create `{ name }` or `{ seedSlug }` |
| `PATCH` | `/users/me/categories/:id` | Auth, owner | Rename. `:id` validated as a UUID (`400 invalid_category_id`) |
| `DELETE` | `/users/me/categories/:id` | Auth, owner | Delete; ratings survive, uncategorised |
| `POST` | `/users/me/categories/:id/merge` | Auth, owner | `{ intoId }` — reassign the source's ratings to the target, then delete the source |

### Groups (TICKET-P6-002 Slice A, fix cycle 1; Slice C adds sharing below)

Every endpoint below is
`requireAuth` + `requireRegistered` (an anonymous token gets `403` everywhere — covered by a
mutation-proof test, `groupRouteGuards.test.ts`, that walks the live router and asserts
`requireRegistered` is on every discovered route by identity, not a hand-copied list); `:id` and
`:userId` are validated as UUIDs by `router.param` and lower-cased before use (`400`ing a non-UUID value
first — every id this app generates is already lower-case, and the columns are case-sensitive, so this
is what makes a well-formed-but-upper-case id behave identically to its lower-case form instead of an
avoidable `403`).

| Method | Path | Guard | Description |
|--------|------|-------|-------------|
| `POST` | `/groups` | — | `{ name, autoShare?, autoShareCategories? }` (1–40 raw chars, no control characters; no other key allowed). Creator becomes `ADMIN`. `201 { group, code }`. `409 { code: 'group_limit_reached' }` past 20 memberships (created + joined, combined); `409 { code: 'username_required' }` with no `User.username` set. `autoShare`/`autoShareCategories` (Slice C) are the founder's own share-settings, defaulting to `NONE`/`[]` when both are omitted — same validation as `PATCH /:id/share-settings` below |
| `GET` | `/groups` | — | `userLimiter`. Every group the caller belongs to, with `memberCount`, `myRole`, and the caller's own `autoShare`/`autoShareCategories` |
| `POST` | `/groups/join` | — | `joinLimiter` (10/15min, per user). `{ code }` — case/space/dash-insensitive; a code that normalises to the empty string is `400`, not a pointless lookup. `404 { code: 'group_not_found' }` for an unknown code (same body whether the code never existed or its group was since deleted); `409 already_member`; `409 { code: 'group_full' }` past 100 members; `409 username_required` as above. A new membership always starts `autoShare: NONE` — joining carries no share-settings body |
| `GET` | `/groups/:id` | Member | `userLimiter`. Members (name, role, joined date), own role, own `autoShare`/`autoShareCategories`; `code` key present only when the caller is an `ADMIN` (omitted entirely for a plain member, not sent as `null`) |
| `PATCH` | `/groups/:id` | Admin | `{ name }` rename, same validation as create |
| `DELETE` | `/groups/:id` | Admin | Cascades `GroupMember` AND `RatingShare` rows (via `Group`'s FK); `Rating` has no FK to either table, so ratings are untouched by construction |
| `DELETE` | `/groups/:id/members/me` | Member | Leave. `409 { code: 'last_admin' }` if the caller is the sole `ADMIN` and other members remain; a sole admin who is also the sole member leaving deletes the whole group. Also deletes the leaving member's `RatingShare` rows for this group (Slice C) — rejoining starts from nothing shared |
| `DELETE` | `/groups/:id/members/:userId` | Admin | Kick. `400 { code: 'cannot_kick_self' }` for `userId === caller` — a request-shape error (use leave instead), not an authorization failure, hence `400` rather than `403`. Also deletes the kicked member's `RatingShare` rows for this group (Slice C) |
| `PATCH` | `/groups/:id/members/:userId` | Admin | `{ role: 'ADMIN' \| 'MEMBER' }`. Demoting the sole `ADMIN` is always `409 last_admin`, regardless of member count — a demotion (unlike leaving) keeps the group alive, and a group with zero admins could never reach an admin-only route again, including this one |
| `POST` | `/groups/:id/code/regenerate` | Admin | Replaces the code wholesale (never edits it in place); the old code 404s immediately. A collision with the freshly generated code retries the whole request transparently |
| `PATCH` | `/groups/:id/share-settings` | Member | **Slice C.** `{ autoShare: 'NONE'\|'ALL'\|'CATEGORIES', autoShareCategories: string[] }` — the caller's own policy for THIS group, going forward only. See Sharing below |
| `PUT` | `/groups/:id/shares` | Member | **Slice C.** Bulk, additive share of the caller's own existing ratings: `{ mode: 'ALL' }` \| `{ mode: 'CATEGORIES', categories }` \| `{ mode: 'SELECTED', ratingIds }` → `200 { sharedCount }` |
| `DELETE` | `/groups/:id/shares/:ratingId` | Member | **Slice C.** Unshare one of the caller's own ratings from this group. Idempotent; `404 rating_not_found` for a foreign/unknown id (same body either way) |
| `GET` | `/groups/:id/activity` | Member | **Slice C.** `userLimiter`. Ratings shared into the group, newest first, keyset-paginated |

**Authorization is re-checked at write time, not just by the router guard.** `requireGroupAdmin`
looks up the actor's membership once, in the router, strictly BEFORE the service's transaction
even opens. Every admin-only service function (`renameGroup`, `deleteGroup`, `kickMember`,
`changeMemberRole`, `regenerateInviteCode`) therefore re-reads the ACTOR's own `GroupMember` row
*after* taking the group's advisory lock (`assertActingAdmin` in `groupService.ts`) and throws
`NotGroupAdminError` — mapped by the controller to the exact same `403 { code:
'group_admin_required' }` body the router guard itself answers with — if the actor is no longer an
`ADMIN`. Without this, an admin demoted (or kicked) while their own request was in flight could
still delete the group, kick members, regenerate the invite code, and even promote a confederate to
`ADMIN` — chainable into stranding a group with members and zero admins, the exact state the
last-admin invariant below exists to prevent. `kickMember`'s pre-existing self-kick refusal (it is
never its own target) is what then keeps kicking from EVER reducing the admin count to zero, once
the actor is confirmed to still be an admin. `leaveGroup`/`joinGroup` already re-derive every
invariant from a fresh, lock-protected read of the actor's own row rather than anything the router
computed, so neither needed an equivalent change. `GET /groups/:id` similarly re-reads the group
with a plain `findUnique` rather than `findUniqueOrThrow`, so a group deleted in the race window
between the guard and this read answers the same uniform `403 { code: 'not_a_group_member' }` as a
genuine non-member instead of leaking a stray `404`. Real-Postgres, deterministic proof (a second
`pg` connection holds the group's own advisory lock while the acting user is demoted/removed via a
direct write that bypasses it) lives in
`server/src/__tests__/integration/groupAuthzRace.integration.test.ts` — confirmed to fail (the
service resolved instead of rejecting, including the promote-a-confederate case) against the code
with `assertActingAdmin` temporarily neutralized.

**Race safety.** The 20-groups-per-user and 100-members-per-group caps, and the last-admin invariant, are
each enforced inside a transaction that first takes a Postgres advisory lock (`pg_advisory_xact_lock`,
auto-released at commit/rollback) scoped to the resource the invariant is about — domain `1` +
`hashtext(userId)` for the per-user cap, domain `2` + `hashtext(groupId)` for everything else on one group.
`joinGroup` is the only call site needing both, and always acquires domain 1 before domain 2, so lock
ordering can't deadlock. `renameGroup` now takes the domain-2 lock too, purely so its `assertActingAdmin`
re-check above is race-safe against a concurrent demotion (it has no cross-row invariant of its own). See
`server/src/services/groupService.ts`'s module docstring. Proved against real Postgres concurrency (not a
hand-staged conflict) in `server/src/__tests__/integration/group.integration.test.ts`: concurrent
creates/joins against a near-full quota never exceed it and never fall short, and two admins leaving a
group at the same instant never results in a group with a member but no admin.

**Non-member vs non-existent group.** `requireGroupMember`/`requireGroupAdmin` answer the identical `403`
body whether `:id` names a real group the caller isn't in or no group at all — the only lookup is
`GroupMember.findUnique({ userId, groupId })`, and a missing row means the same thing either way. An
outsider cannot use this API to learn whether a given group id is real.

**Invite codes.** 8 characters from a 30-symbol unambiguous alphabet (`A`–`Z`/`2`–`9` minus `I`, `L`, `O`,
`U`), drawn with `crypto.randomBytes` + rejection sampling (`server/src/services/inviteCode.ts`) so there is
no modulo bias. Unique, and a collision retries the WHOLE transaction with a freshly generated code
(`runWithFreshCodePerAttempt` in `groupService.ts`, up to 10 attempts) — **not** a statement inside one
transaction, which is dead code: a `P2002` aborts a Prisma interactive transaction outright (no
per-statement savepoints), so the next statement throws `P2039` ("transaction already closed") instead of
a second unique violation, and the caller used to see a bare `500` on the (astronomically rare) collision.
Forced-collision proof against real Postgres (`generateInviteCode` mocked to return an already-taken code
exactly once) for both `POST /groups` and `POST /groups/:id/code/regenerate` lives in
`group.integration.test.ts`. `normalizeInviteCode` strips whitespace/dashes and upper-cases before lookup,
so `ab-cd 23 45` and `ABCD2345` resolve identically; a code that normalises to the empty string is rejected
at validation.

**Display name.** Creating or joining a group requires a non-empty `User.username` (`409
username_required` otherwise) — see `PATCH /users/me` above. `GET /users/me` (fix-cycle-1) lets a client
check this up front instead of guessing from a `409`. Usernames are returned only inside
`GET /groups/:id`'s member list, i.e. only to a fellow member of a group the caller belongs to; no group
endpoint ever returns an email. Group name and username both reject a NUL byte or any other C0 control
character (`validators/controlCharacters.ts`) — previously reached Postgres unvalidated and surfaced as an
unexplained `500` (`text` columns can't store U+0000 at all).

**The enum migration is wrapped in `BEGIN`/`COMMIT`**
(`20261224180645_group_management_roles_and_timestamps`) so a failed `GroupMember.role` TEXT→enum cast —
unreachable against this repo's own data (no code wrote these tables before this ticket) but not against a
hand-seeded row — rolls back every statement in the file instead of leaving the two `DROP CONSTRAINT`s
applied with no referential integrity until someone ran `prisma migrate resolve` by hand. Confirmed
empirically against Prisma 7.10.1 (`migrate deploy`) on a disposable database: wrapped, a forced cast
failure now leaves `GroupMember` with its original FKs, original `role` type and no new columns; a clean
apply still succeeds identically to the unwrapped version. Postgres supports fully transactional DDL, so
this is safe for this file specifically — it would not be for one using `CREATE INDEX CONCURRENTLY`.

### Sharing (TICKET-P6-002 Slice C)

**One source of truth.** A group sees a rating **iff** a `RatingShare(ratingId, groupId)` row
exists — nothing else. Every write below only ever creates or removes rows in that table.

**Auto-share is evaluated once, at creation, never on update.** `GroupMember.autoShare`
(`NONE | ALL | CATEGORIES`) + `autoShareCategories` (the member's own `UserCategory` ids) is
checked inside `POST /api/ratings`'s own transaction, but **only on the branch where the upsert is
a true INSERT** (`services/shareService.ts#evaluateAutoShareOnCreate`, called from
`ratingController.ts#createRating`) — never when an existing `(userId, productId)` rating is merely
updated. `CATEGORIES` is matched against the rating's **final** category, after `categoryId`/`seedSlug`
resolution in that same request. This reading was a judgment call: the ticket text ("a rule for
future ratings only, evaluated when a rating is created or updated") is ambiguous about an UPDATE to
an *existing* rating, but `RatingShare`'s presence/absence is the only durable signal this schema
has — there is no "once shared, since revoked" tombstone — so "re-run the policy on update, but skip
groups the member already unshared by hand" cannot be implemented without adding exactly that
tombstone (out of scope for this slice). Evaluating only at creation is the one reading that (a)
can never resurrect a manual unshare (an update never touches `RatingShare` at all), and (b) makes
"updating a shared rating keeps it shared, with the new score" trivially true rather than true only
by coincidence of the policy not having changed since. **Changing `autoShare`/`autoShareCategories`
itself never adds or removes an existing `RatingShare` row either** — it only changes what happens
to the member's *next* newly-created rating.

**Manual and bulk sharing** (`PATCH .../share-settings`, `PUT .../shares`,
`DELETE .../shares/:ratingId`) are all member-guarded (not admin-guarded — sharing your own ratings,
or setting your own policy, needs no special privilege) and all re-check membership a SECOND time
*inside* the group's advisory lock (`assertActingMember`, the plain-member analogue of fix-cycle-1's
`assertActingAdmin`) — so a member kicked while one of these requests is in flight gets the
identical `403 not_a_group_member` the router guard itself would answer with, and the write never
lands. `PUT .../shares`'s three modes (`ALL` / `CATEGORIES` / `SELECTED`) each resolve to a flat
`string[]` of the caller's own rating ids via one `findMany`, then write them with one
`createMany({ skipDuplicates: true })` — never a per-rating query or write loop. It is always
**additive**: it shares ratings INTO the group and never removes a share the request didn't name.
`mode: 'SELECTED'` and the single-rating unshare both answer a foreign-or-unknown rating id with the
exact same `404 { code: 'rating_not_found' }`, so an id can't be probed for existence/ownership.
Unsharing is idempotent (a rating never shared, or already unshared, with this group is still a
clean `204`/success).

**Category ownership and sync.** `autoShareCategories` (on `POST /groups` and
`PATCH .../share-settings`) must be the caller's OWN `UserCategory` ids — checked by
`services/autoShareValidation.ts#assertOwnCategoryIds`, a tiny module with no dependency on
`groupService.ts`/`shareService.ts` in either direction, kept separate specifically to avoid an
import cycle between the two. Deleting a category (`DELETE /users/me/categories/:id`) drops its id
from every one of the user's own `autoShareCategories` policies; merging one category into another
(`POST /users/me/categories/:id/merge`) replaces the source id with the target id, deduplicating —
both via `shareService.ts#dropCategoryFromAutoShare`/`#replaceCategoryInAutoShare`, called from
`categoryService.ts`'s `deleteCategory`/`mergeCategory`.

**Leaving or being kicked deletes that member's shares for the group** (`leaveGroup`/`kickMember`,
inside the same locked transaction as the membership removal) — rejoining is a fresh membership,
`autoShare: NONE` by default, so nothing is shared again until the member opts back in. Deleting the
whole group cascades every `RatingShare` row for it via the FK, so none are ever orphaned.

**A concurrent group deletion can never fail the rating write.** `evaluateAutoShareOnCreate`'s
`createMany` targets every currently-auto-shareable group in one statement; Postgres fails a
multi-row `INSERT` atomically per statement, so if ONE target group is deleted in the narrow window
between this function's own membership read and its insert, a naive implementation would lose every
OTHER group's share in the same batch too. The function catches that specific `P2003` (foreign-key
violation), re-queries which of the candidate groups still exist, and retries the insert with only
the survivors; a second, near-impossible P2003 on the retry itself is swallowed rather than ever
propagating — the rating is simply not shared into whichever group vanished. Proved two ways:
`shareService.test.ts` exercises the exact retry/fallback/swallow logic against a mocked
transaction (the only way to force this specific few-microsecond race deterministically, since
there is no advisory lock or other natural point to park a concurrent call against — unlike every
lock-guarded write above); `shareRace.integration.test.ts` proves the resulting, real-Postgres
OBSERVABLE contract — a rating can still be created successfully when one of the caller's auto-share
groups is already gone by the time it's created, simply unshared into the one that's missing.

**Activity** (`GET /groups/:id/activity`) is keyset-paginated — an opaque cursor over
`(RatingShare.createdAt, RatingShare.id)` DESC, bound to the requesting group (a cursor issued for a
different group is rejected, same convention as `productSearchService.ts`'s product-search cursor) —
never `OFFSET`, so pagination stays correct under concurrent writes. A product that has since become
`REJECTED` is filtered out via the same `productVisibility` rule as every other product read. Items
carry the sharer's `username` and the product's basic fields, never an email or a raw `userId`.

**`GET /api/products/:productId/ratings/summary`** (mounted in `productRoutes.ts`, ahead of nothing
since `:productId` routes are matched by `router.param`) is `requireRegistered`, unlike every other
product-reading route — there is no meaningful `mine`/`groups` aggregate for a session with no
durable identity and no group memberships. One query computes `groups` for every group the caller
belongs to (never a per-group round trip): a raw SQL join `Group` → `GroupMember` (filtered to the
caller) → `RatingShare` → `Rating` (filtered to the product), with a `LEFT JOIN LATERAL` picking the
single top-scoring share per group. A group the caller belongs to with zero ratings shared for THIS
product is simply absent from the result (inner joins), which is what lets a zero-share group be
omitted with no client-side filter. `top` is included only when the group has ≥ 2 ratings and the
top score differs from the group average by more than a `1e-9` epsilon (defence in depth — taste
scores are multiples of 0.5, so summing N dyadic fractions and dividing by N is exact in IEEE-754
for every group size this app permits). `global` is a plain `prisma.rating.aggregate` over every
rating of the product regardless of sharing — an anonymous average attributes nothing, so it is
deliberately NOT filtered by group membership — with `count` omitted entirely (never `null`) below 3
ratings, so a small `global` count can't be differenced against a group's count to re-identify
someone.

### Ratings

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/ratings` | Auth | Upsert the caller's rating for a product. Body `{ productId, taste, comment?, categoryId?, seedSlug? }` (TICKET-P6-009, was `{ barcode, taste, comment? }`; `categoryId`/`seedSlug` added by TICKET-P6-003, see Categories below); `productId` must be a valid UUID (`400` otherwise). `201` on first submission, `200` on update of an existing `(userId, productId)` row. The pre-check, upsert and (TICKET-P6-002 Slice C, first-creation only) auto-share evaluation all run inside one `prisma.$transaction` — see Sharing above; a registered-only check skips the whole auto-share lookup for an anonymous caller, who can never be a group member anyway |
| `DELETE` | `/ratings/:id` | Owner | Delete own rating |
| `GET` | `/products/:productId/ratings/summary` | Auth + Registered | **TICKET-P6-002 Slice C.** `mine`/`global`/per-group aggregates — see Sharing above |

`GET /ratings/me/:barcode` was **deleted** in TICKET-P6-009 (unused by the app since P8-002 — the product screen reads "my rating" out of the cached `/users/me/ratings` payload instead), not re-keyed. `GET /ratings/product/:productId` was removed ahead of TICKET-P6-002 (it returned every rater's identity to any signed-in caller, guests included) and does not exist in this codebase.

---

## Open Food Facts Lookup Reliability (`GET /api/products/gtin/:gtin`, TICKET-P9-014)

Hands-on testing against the real dev server found `fetchFromOpenFoodFacts` (`services/productService.ts`) failing intermittently — 5 of 11 lookups of uncached GTINs, the same code failing then succeeding on a later attempt, each failure returning in well under the previous 5 s per-request timeout. The exact upstream status behind those failures was never confirmed (nothing was logged at the time); what's fixed here is the client's behaviour under that uncertainty, not a specific diagnosed cause.

- **User-Agent.** OFF's API requires a custom `User-Agent` of the form `AppName/Version (contact)`, or it may degrade or reject requests. `fetch` now sends `BreadSheet/<package version> (https://github.com/fabelhaft-io/bread-sheet)` (`OFF_USER_AGENT`, built once at module load by `resolveOffUserAgent()`) on every request — a fixed repo URL, deliberately never an email address. `resolveOffUserAgent` takes its file read as an injectable parameter and is wrapped in a `try`/`catch`: an unreadable or malformed `package.json` degrades to a version-less `BreadSheet (https://github.com/fabelhaft-io/bread-sheet)` rather than throwing at module load — this module sits on the static import chain (`server.ts → app.ts → routes → productController → productService`), so an unhandled throw here would have taken the whole process down on startup over a cosmetic string.
- **One short, bounded retry.** At most 2 attempts total, inside an **8 s** overall budget (well under the 30 s API Gateway integration timeout and the app's own expectations) — never on `404` (OFF's legitimate "not in catalogue" answer, returned as `null` to the caller unchanged) or `403` (OFF actively refusing the request; retrying identically would just repeat it). The **first** attempt keeps a full 5 s timeout (unchanged from the previous single-shot behaviour, so a merely-slow-but-successful OFF response is never turned into a failure by this ticket); the retry, if one happens, is given whatever remains of the 8 s total budget rather than its own separate cap. A `429` is never hammered: its `Retry-After` is honoured only if it is both small (≤ 2 s) and still fits the remaining budget, otherwise the lookup fails without a second attempt. Any other 5xx or a network error/timeout gets one retry after a short fixed delay, budget permitting. A failed response's body is explicitly drained (`res.body?.cancel()`, best-effort) rather than left unread.
- **Failure shape.** Retries exhausted (or no budget left) raises `OpenFoodFactsUnavailableError` — `503 { code: 'upstream_unavailable' }` via the same `AppError`/`errorHandler` contract as `services/geminiDeadline.ts`'s Gemini errors: a dependency failing is never a 4xx, and the 5xx collapses to generic client copy (never the raw upstream status or message) per `errorHandler`'s two-channel design. The error's `attempts` field always equals the number of `fetch` calls actually made — budget exhaustion is checked *before* an attempt is counted, not after, so a budget-exhausted exit never over-reports an attempt that never happened.
- **Logging.** Every failed *attempt* logs a structured `logger.warn('off:lookup failed', { gtin, attempt, upstreamStatus?, durationMs, errorName?, errorMessage? })` — no secrets, no User-Agent value. There is no separate log line for the final exhaustion itself: the thrown `OpenFoodFactsUnavailableError` is what the controller and `errorHandler` log (per their own, pre-existing logging, unchanged by this ticket) once it propagates. Between the per-attempt warns and that, a recurrence is diagnosable from CloudWatch instead of only from a client-side "please try again".
- **Client copy.** `app/(app)/product/gtin/[gtin].tsx`'s generic error state passes a specific fallback ("The product database isn't answering right now. Please try again in a moment.") to `formatApiError`, which still only shows it for a 5xx — the raw server message is never rendered, per `lib/format-error.ts`'s existing rule. The screen's title also swaps from `_layout.tsx`'s static "Looking up…" to "Product" once it lands on this (or any other non-resolving) state, via a `<Stack.Screen options={{ title }} />` rendered from the screen itself.
- **Open question, not changed by this ticket:** when OFF returns a product with an empty `product_name`, `fetchFromOpenFoodFacts` still persists a `VERIFIED` product named `"Unknown Product"` (unchanged fallback). That is a pre-existing data-quality gap, not a reliability one — left for a follow-up ticket.

---

## Product Submission (`POST /api/products`)

Submission flow for the Add Product screen (P5-002/P5-003):

| Layer | File | Responsibility |
|-------|------|----------------|
| Route | `routes/productRoutes.ts` | `requireAuth` → `requireRegistered` → `submitProduct` (`apiLimiter` applies via the global `/api/*` mount, not mounted again here — see the Middleware Stack table above) |
| Validator | `validators/productSubmissionValidator.ts` | Schema validation only — required fields, digit-only `gtin` (8–14 chars, TICKET-P6-009, was `barcode`), non-negative numerics < 10000, `productImageKey` must match `processed/{uuid}.jpg` exactly (i.e. must be a server-issued key from `POST /products/upload-image`; absolute URLs are rejected). Throws `SubmissionValidationError(field, message)`. The product image is plausibility-checked at upload time (P5-005, see Image Processing); nutritional-value plausibility (kcal ranges, macro sums) is still deferred to a follow-up ticket. |
| Controller | `controllers/productController.ts` | Maps validator errors → `422 { error, reason, field }`; maps service errors → `409 { error: <code> }`; otherwise delegates and returns `201` (created) or `200` (updated own submission) with `{ id, gtin, status }`. |
| Service | `services/productService.ts#createSubmittedProduct` | Single Prisma transaction writing `Product` and `PackagedProduct` together, encapsulating the resubmission branches below. |

**Resubmission semantics** (`createSubmittedProduct`, keyed on `gtin` via `PackagedProduct.gtin`):

| Existing row | Caller | Outcome |
|--------------|--------|---------|
| _none_ | — | `CREATE` both `Product` + `PackagedProduct` → `PENDING_REVIEW`, `submittedByUserId = caller` (201) |
| `VERIFIED` | any | `ProductAlreadyVerifiedError` → 409 `product_already_verified` |
| `REJECTED` | original submitter | `ProductPreviouslyRejectedError` → 409 `product_previously_rejected` |
| `REJECTED` | different user | `UPDATE` both tables in place (preserves `Product.id` + ratings), `submittedByUserId = caller`, status → `PENDING_REVIEW`, prior `ProductVerification` rows deleted (200) |
| `PENDING_REVIEW` | different user | `ProductPendingByAnotherUserError` → 409 `submission_pending` |
| `PENDING_REVIEW` | same submitter | `UPDATE` both tables, prior `ProductVerification` rows deleted, submitter unchanged (200) |

A Prisma `P2002` (unique-violation race on `PackagedProduct.gtin`) is caught at the service boundary and translated to `ProductPendingByAnotherUserError` so the controller's 409 mapping handles it uniformly. (This is distinct from the race handled in `getProductByGtin`/`GET /products/gtin/:gtin`, which re-reads instead of erroring — that path is two people *discovering* the same new product, not two people *submitting* corrections to it.)

The 422 body shape (`{ error, reason, field }`) is a wire contract with the client — the Add Product form keys field-level inline errors off `field`.

**Product visibility on `GET /products/:productId` (P5-007, helper added in P6-009).** Status decides who sees what:

| Status | Registered caller | Anonymous caller |
|--------|-------------------|------------------|
| `VERIFIED` | full record, `unverified: false` | same |
| `PENDING_REVIEW` | full record, `unverified: true`, `submission` block, `submittedByUserId` | same **minus `submittedByUserId`** |
| `REJECTED` | `404` | `404` |

Anonymous callers used to get a `404` for `PENDING_REVIEW` (P5-003). That traded one failure for a worse one: a guest scanning a barcode a neighbour had just submitted was told the product did not exist. Showing it behind the client's "Needs review" banner is honest about the data quality, and the abuse surface is unchanged because every write path (`POST`/`DELETE /products/:productId/verify`, `POST /products`, all edit routes) still runs through `requireRegistered`. `submittedByUserId` is withheld from anonymous callers because it links a user UUID to a piece of content (see `docs/architecture/data.md` §5.4) and only the registered client has a use for it — suppressing the banner on your own submission.

`REJECTED` products stay invisible to everyone: peer review has already thrown that data out, and the resubmission path in the table above is reached through the client's "not found → add this product" flow.

**Known side effect:** `POST /ratings` is guarded by `requireAuth` only, so anonymous users can rate anything they can see — which now includes pending products. This is accepted: the rating is attached to `Product.id`, which survives both the `PATCH` correction path and an applied `ProductEdit`, so it follows whatever the metadata settles on. Restricting it would be a change to the rating path, not to visibility.

---

## Peer Verification (`POST` / `DELETE /api/products/:productId/verify`)

Both endpoints call `castVote(productId, userId, vote)` in `services/productVerificationService.ts`, which runs inside a single Prisma transaction:

1. **Fetch** the `Product` by id, through `visibleProductWhere()` — `404` if not found *or* `REJECTED` (TICKET-P6-009: a vote on an already-rejected product now 404s via the visibility rule, rather than falling through to the "not pending" `409`).
2. **Guard** — `409` if status is not `PENDING_REVIEW`; `403` if the caller is the original submitter.
3. **Upsert** a `ProductVerification` row (`productId_userId` compound key) — a caller who already voted simply changes their vote.
4. **Recount** all votes for the product.
5. **Threshold flip** — if approvals ≥ 2 and approvals > rejections → `VERIFIED`; if rejections ≥ 2 and rejections > approvals → `REJECTED`. Otherwise status unchanged.
6. Return `{ verifications: <approval count> }`.

`DELETE /products/:productId/verify` casts a `REJECT` vote (it does **not** retract a prior approval — it is an overloaded REJECT channel).

`castVote` never reads `Product.kind` — the lifecycle is identical for a `CUSTOM` product (TICKET-P6-007): 2 net approvals → `VERIFIED`, 2 net rejections → `REJECTED` and hidden from everyone via `visibleProductWhere`, self-vote → `403`.

---

## Custom Products (`POST /api/custom-products`, TICKET-P6-007)

Lets a user rate something with no barcode — a cocktail, a home-cooked dish, loose-leaf tea — and lets everyone else find and rate the *same* thing instead of re-adding it. A custom product is a `Product` row with `kind: CUSTOM` and **no `PackagedProduct` row** (ADR 0006): it structurally cannot hold nutrition or allergen data, because nobody can know exactly what went into someone else's cocktail.

**Creation (`POST /custom-products`, `requireAuth` + `requireRegistered` — anonymous `403`).** Body `{ name, imageKey? }`:

| Layer | File | Responsibility |
|-------|------|-----------------|
| Route | `routes/customProductRoutes.ts` | Mounted at `/api/custom-products` (a top-level resource, not `/api/products/...`) — `requireAuth` → `requireRegistered` → `createCustomProductHandler` (`apiLimiter` applies via the global mount, same as `submitProduct` above) |
| Validator | `validators/customProductValidator.ts` | `validateCustomProductCreate` — strict allowlist (`name`, `imageKey` only; any other key, including every packaged-only field and `brand`, is a `400` via `PackagedFieldNotAllowedError`, not silently dropped). `name`: required, 1–80 characters after trimming, with the 80-char cap measured on the **raw, untrimmed** string (CLAUDE.md convention — padding can't rescue an over-long name). `imageKey`, if present, must match the server-issued `processed/{uuid}.jpg` shape |
| Controller | `controllers/customProductController.ts` | Maps `PackagedFieldNotAllowedError`/`SubmissionValidationError` → `400 { message }`; `DuplicateCustomProductNameError` → `409 { code: 'duplicate_name', productId, message }`; otherwise `201 { id, status: 'PENDING_REVIEW' }` |
| Service | `services/customProductService.ts#createCustomProduct` | Creates the `Product` row directly (`kind: CUSTOM`, `brand: null`, `status: PENDING_REVIEW`, `submittedByUserId`, `nameKey`) — no transaction needed, there is no second table to write |

**Identity is the name alone, enforced by the database.** `services/nameNormalization.ts#normalizeProductName` is the one shared normaliser (Unicode NFKD decomposition, strip combining-mark diacritics, lowercase, collapse internal whitespace, trim) — "Negroni", "negroni" and "Négroni " all produce `"negroni"`. The `custom_products` migration adds `Product.nameKey` (nullable, `CUSTOM`-only) and a hand-written partial unique index:

```sql
CREATE UNIQUE INDEX "custom_product_name_unique"
  ON "Product"("nameKey")
  WHERE "kind" = 'CUSTOM' AND "status" <> 'REJECTED';
```

(Prisma's schema DSL cannot express a partial index, same reason `one_pending_edit_per_product` is hand-written — see that migration.) Two concurrent creates of "Negroni" are race-safe at the database layer: one insert wins, the other's `P2002` is caught by `createCustomProduct` and re-queried (`findCustomProductNameCollision`) into a friendly `409 duplicate_name { productId }` pointing at the row that won. Scoping the index to `status <> 'REJECTED'` means a `REJECTED` custom product never blocks its name from being reused by a fresh, better submission.

**Editable fields: `name` and the photo only.** ADR 0006 decision 2 / the ticket's decision 2 — a custom product has no brand and no `PackagedProduct` row, so `PATCH /products/:productId` and `POST /products/:productId/edits` are **kind-aware**:

- `PATCH /products/:productId` — `productEditController#correctProduct` looks up the product's `kind` first (one extra `findFirst`) and dispatches to `correctCustomProduct` (body `{ name?, productImageKey? }`, validated by `validateCustomProductCorrection` with the same strict-allowlist/80-char-raw-cap rules as creation) instead of the full-payload `correctPendingProduct` used for `PACKAGED` products. Any packaged-only field in the body is `400`.
- `POST /products/:productId/edits` — `productEditService#createEdit` fetches the product (as it always did) and, when `kind === CUSTOM`, rejects any proposed field outside `CUSTOM_EDITABLE_FIELDS = ['name', 'image']` with `PackagedFieldNotAllowedError` (`400`) before the pending-edit/diff checks run.
- **A rename is checked for a `nameKey` collision at submit time** in both paths — a hit is `409 { code: 'duplicate_name', productId }` (the colliding row). **If a name collides only at apply time** — i.e. between a `POST .../edits` proposal and the second approving vote, another product took the name — `castEditVote`'s apply branch re-checks the collision right before writing, and on a hit marks the edit `REJECTED` (not `APPLIED`) and logs a `logger.warn`, rather than surfacing an error to whichever voter happened to cast the resolving vote. This is explicitly accepted as rare.

Every other part of the P5-006 edit/correction lifecycle (verifications reset, corrector becomes submitter on `PATCH`, 2-approval apply / 2-rejection discard on an edit proposal, the `one_pending_edit_per_product` partial index) is unchanged and shared with `PACKAGED` products.

**Verification, visibility, rating: all shared, unmodified.** `POST`/`DELETE /products/:productId/verify` (`castVote`), `GET /products/:productId` (`productVisibility` + `productSerializer`, which already emits `packaged: null` for any `CUSTOM` row), `GET /products/search`, and `POST /ratings` (`requireAuth` only — anonymous callers can rate a `PENDING_REVIEW` custom product, including their own) all operate on `Product.id` and never special-case `kind`. See the Peer Verification section above and `services/productSerializer.ts`.

**Photo upload — `kind=item`.** `POST /products/upload-image` accepts a third `kind` value, `item`, for a custom product's photo. It is gated by the same plausibility/abuse check (see Image Processing below) with a prompt tuned to "is this a real thing a person could have consumed, photographed in good faith" rather than "is this a photo of packaging" — a cocktail in a glass passes `item` but would fail `product`. Response on success is `{ imageKey, name }` — **no `brand`/`genericName`** (a custom product has neither). Storage path `raw/item/{uuid}.jpg`; the resizer Lambda (`server/lambda/imageResizer`) caps `item` at 1200 px / quality 85, identical to `product` — there is no reason a custom item's listing photo should be capped differently.

**OFF sync never applies.** `TODO(P6-005)` / `TODO(P5-003-followup)` markers at both call sites (`productEditService.ts`, `productVerificationService.ts`) are commented to gate on `kind === PACKAGED` once OFF sync is actually implemented — a `CUSTOM` product has no `PackagedProduct` row to sync, so there is nothing to enqueue regardless.

**Not built by this ticket:** the search-before-create UI flow is frontend-only / already covered by P6-008 Slice B's `GET /products/search`, which already returns both `ProductKind`s. (P6-003 categories, listed in the original ticket as a dependency, shipped separately — see Categories below.)

---

## Categories (`/api/users/me/categories`, TICKET-P6-003)

Lets a user organise *their own* ratings ("which wine was good", "which cigars", "which cocktails did we like") without that organisation being a fact about the product. Two deliberately separate concepts:

| | `UserCategory` + `Rating.categoryId` | `Product.suggestedCategory` |
|---|---|---|
| Owner | The user | Machine-derived |
| Authority | Authoritative for that user's own view | A suggestion; never shown as fact |
| Peer review | None | None — it's not a claim |
| Visible to | Only the owning user | Everyone (it carries no user data) |

**`UserCategory` CRUD (`services/categoryService.ts`, `controllers/categoryController.ts`, mounted in `routes/userRoutes.ts`).** Every route is `requireAuth` only — **not** `requireRegistered` — because a category is private by construction: it only ever touches the caller's own `Rating` rows and is never exposed to another user, so none of `requireRegistered`'s accountability reasoning applies (an anonymous user's ratings are already durable and visible per P8-003; their organisation of them should be too).

| Method | Path | Notes |
|---|---|---|
| `GET` | `/users/me/categories` | Every `UserCategory` row the caller has materialised, each as `{ id, name, slug, isSeed, createdAt, ratingCount }`. A seed the caller has never picked simply has no row — there is nothing to filter |
| `POST` | `/users/me/categories` | Body `{ name }` XOR `{ seedSlug }`. Find-or-create on `(userId, slug)`: returns the existing row, unchanged, if the slug already exists for this user. `name`: 1–24 chars after trim, raw-length cap measured before trimming (CLAUDE.md convention). `seedSlug` must be one of `constants/categorySeeds.ts`'s slugs (`400` otherwise). `409 { error: 'too_many_categories' }` past 40 categories for the user — checked only on the brand-new-row path, never on a find-or-create hit |
| `PATCH` | `/users/me/categories/:id` | Body `{ name }`. Free, retroactive rename — one row changes, no per-rating writes. A rename that re-slugifies to a slug the caller already has on a *different* category is `409 { error: 'duplicate_category', categoryId }` (the colliding row), not a silent merge |
| `DELETE` | `/users/me/categories/:id` | Deletes the row. Ratings filed under it are **not** touched here — `Rating.categoryId`'s `onDelete: SetNull` does that at the database layer, so a rating simply becomes uncategorised |
| `POST` | `/users/me/categories/:id/merge` | Body `{ intoId }`. Reassigns every rating from the source (`:id`) to the target (`intoId`), then deletes the source, in one transaction. `400 { error: 'self_merge' }` if `id === intoId` |

Every mutating route 404s with `{ error: 'category_not_found' }` for an unknown id and 403s with `{ error: 'category_forbidden' }` for a category that exists but belongs to someone else (ownership is checked by `categoryService.ts#getOwnedCategoryOrThrow` before any write) — this is what satisfies the ticket's "one user cannot read, assign or modify another user's categories" acceptance criterion. `:id` is validated as a UUID by `router.param('id', ...)` in `userRoutes.ts` (`400 { code: 'invalid_category_id' }` before any handler runs, same pattern as `:productId` in `productRoutes.ts`/`ratingRoutes.ts`).

**Seed labels (`constants/categorySeeds.ts`).** A shared, hand-maintained constant — 23 curated `{ slug, name }` pairs (`wine`, `beer`, `spirits`, `cocktails`, `cigars`, `coffee`, `tea`, `soft-drinks`, `water`, `bread-bakery`, `dairy`, `cheese`, `chocolate`, `sweets`, `snacks`, `cereals`, `meat`, `fish-seafood`, `fruit-vegetables`, `ready-meals`, `sauces-condiments`, `supplements`, `baby-food`) — deliberately **no `other`**: "uncategorised" is the absence of a category, and a second way to say the same thing would split the same ratings across two chips. Mirrored client-side (`bread-sheet-app`); the slugs and display names here are the wire contract. Nothing is written per user until they pick one — `isSeedSlug`/`getSeedBySlug` are the only things that read this constant at request time.

**Fragmentation guard (`services/categorySlug.ts#slugifyCategoryName`).** Unicode NFKD decomposition, strip combining-mark diacritics, lowercase, collapse non-`[a-z0-9]` runs into a single `-`, trim leading/trailing `-` — "Wine", "wine" and "WINE " all produce `wine`, matching the dash-joined shape of the seed slugs (`bread-bakery`, not `bread bakery`). Every quantifier is applied to a disjoint character class (CLAUDE.md ReDoS convention); callers cap the raw name at 24 chars before this ever runs. The near-match "Did you mean …?" nudge from the ticket is a **client-side-only** affordance (same pattern as P6-007's duplicate-product nudge) — there is no server-side gate blocking a near-duplicate custom category from being created; a user explicitly choosing to create "Wines" next to their existing "Wine" is allowed.

**`POST /api/ratings`'s category fields (`validators/categoryValidator.ts#validateRatingCategoryFields`, `services/categoryService.ts#resolveRatingCategory`).** Body gains two optional, mutually exclusive fields:

- `categoryId: "<uuid>"` — must be the caller's own category (`404` unknown id, `403` another user's).
- `categoryId: null` — explicitly clears the rating's category.
- `seedSlug: "<slug>"` — find-or-create that seed for the caller in the same request (one round trip to rate *and* categorise), then assign it.
- **Both fields omitted** — the rating's `categoryId` is left **untouched**. This is the semantics that matters for the offline rating outbox (`bread-sheet-app/lib/offline/outbox.ts`, TICKET-P8-004): a stale queued replay of `POST /api/ratings` that predates a category assignment must not silently wipe it on last-write-wins delivery. The controller only ever includes a `categoryId` key in the Prisma `upsert`'s `create`/`update` objects when the request actually said something about it (`resolveRatingCategory` returns a `{ kind: 'unset' } | { kind: 'set'; categoryId: string | null }` discriminated union specifically so "don't know" and "clear it" can never be confused) — omitting the key from a Prisma update leaves the column as-is, by construction, rather than relying on an extra read-modify-write.
- `categoryId` and `seedSlug` together is `400` (ambiguous).

A category is private to its own author, so it is only ever returned with the caller's own ratings. No endpoint lists other users' ratings: `GET /api/ratings/product/:productId`, which did, was removed ahead of TICKET-P6-002.

**`Product.suggestedCategory` (machine-derived, never a fact).** Filled from, in priority order:

1. **Open Food Facts' `categories_tags`** (`services/categorySuggestion.ts#suggestCategoryFromOffTags`) — an ordered rule list of OFF tag → seed-slug mappings, first match wins, applied the moment `GET /api/products/gtin/:gtin` creates a `Product` from an OFF response (`productService.ts#fetchFromOpenFoodFacts` now also requests the `categories_tags` field). Plain array/set lookups, no regex, no app-level fuzzy matching, and never looks at the product name.
2. **The `kind=product` image-plausibility response's own `category` field** (`services/imagePlausibilityService.ts`) — the same Gemini call that already returns front-of-pack `name`/`brand`/`genericName` suggestions gains a `category` guess, prompted with the exact seed-slug list so the model can't invent one; re-validated against `isSeedSlug` regardless of mode (mock mode returns a fixed valid slug too, so the "validate against the seed list" path is exercisable without a live Gemini key). `POST /products/upload-image`'s `kind=product` response gains `category` alongside `name`/`brand`/`genericName`; the client echoes it back as `suggestedCategory` on `POST /products` (validated again by `validateProductSubmission` — an unrecognised value silently becomes `null` rather than failing the submission, since it's a suggestion, not a claim). Not returned for `kind=label` or `kind=item` (an item has no packaging-derived category).
3. Otherwise `null`.

Deliberately **not** part of `PRODUCT_EDIT_FIELDS`/`CUSTOM_EDITABLE_FIELDS` (`productEditService.ts`) — it never goes through peer review or the correction/edit flow, and `validateProductCorrection`'s type explicitly excludes it. `serializeProduct` exposes it as a top-level `suggestedCategory` field (never inside `submission`), for the picker to pre-select — the product detail screen itself never renders it as "the" category.

**Custom category names are queryable across users for the seed-promotion review** (the ticket's "learning loop" — a name that keeps showing up gets promoted into `categorySeeds.ts`) without a cross-user API endpoint, which would leak one user's private labels to another. The intended query, run ad hoc (psql / a script), not exposed over HTTP:

```sql
SELECT slug, COUNT(DISTINCT "userId") AS user_count, MIN(name) AS example_name
FROM "UserCategory"
WHERE "isSeed" = false
GROUP BY slug
ORDER BY user_count DESC;
```

**Testing.** `categoryService.test.ts` / `categoryController.test.ts` / `categoryValidator.test.ts` / `categorySlug.test.ts` / `categorySeeds.test.ts` cover the CRUD + merge + ownership rules against a mocked Prisma client (same pattern as `customProductService.test.ts`); `categorySuggestion.test.ts` covers the OFF tag mapping; `ratingController.test.ts`/`userController.test.ts` cover the rating write-path semantics (including the omitted-field-preserves-category case) and `GET /users/me/ratings`'s embedded `category`; `imagePlausibilityService.test.ts`/`uploadImage.test.ts` cover the plausibility `category` field end to end in mock mode (a live-Gemini spot-check is out of scope here, same gap already tracked for `kind=item` by TICKET-P6-013).

**Known follow-up, not built by this ticket:** `Product.suggestedCategory` for `PACKAGED` products that were already cached from OFF *before* this ticket shipped stays `null` until they're re-fetched — there is no backfill script. TICKET-P6-001's `backfill-off-metadata.ts` (itself not yet built) is the natural place to add this re-fetch once it exists; see TICKET-P6-015 in `FEATURES.md`.

---

## Product Search (`GET /api/products/search`, TICKET-P6-008 Slice B)

`GET /api/products/search?q=<query>&cursor=<cursor>` is the global, server-backed name/brand search the P6-007 "create a custom product" screen's search-before-create flow is built on (this endpoint shipped ahead of P6-007's backend half so nothing duplicates the predicate it needs; both `ProductKind`s are searched, see Custom Products above). `requireAuth` only — no `requireRegistered` — so an anonymous session can search too, and `userLimiter` rate-limits it per authenticated id (falls back to per-IP via `apiLimiter`'s outer gate for the handful of unauthenticated-but-past-`requireAuth` cases, which don't apply here since `requireAuth` always populates `req.user` or 401s first).

**Route ordering is load-bearing.** `/search` and `/gtin/:gtin` are both registered in `productRoutes.ts` ahead of `/:productId`, whose `router.param('productId', ...)` 400s any non-UUID segment — without the ordering, a request for `/products/search` would never reach its own handler.

**Matching and ranking (`services/productSearchService.ts`).** The query is built once as a parameterised `$queryRaw` template (no string concatenation of user input into SQL text, ever — `q` and the visibility status are always bound parameters):

```sql
WITH matches AS (
  SELECT p.id, p.kind, p.name, p.brand, p.image, p.status,
    similarity(p.name, $query) AS similarity,
    (SELECT COUNT(*)::int FROM "Rating" r WHERE r."productId" = p.id) AS "ratingCount"
  FROM "Product" p
  WHERE p.status <> $invisibleStatus              -- INVISIBLE_PRODUCT_STATUS, from productVisibility.ts
    AND (p.name % $query OR (p.brand IS NOT NULL AND p.brand % $query))
)
SELECT * FROM matches m
WHERE /* keyset cursor predicate, see below */
ORDER BY m.similarity DESC, m."ratingCount" DESC, m.id ASC
LIMIT 21   -- SEARCH_PAGE_SIZE (20) + 1, to detect a next page without a COUNT
```

- **Matching** uses `pg_trgm`'s `%` operator (not `ILIKE`) against `name` and `brand`, backed by a GIN trigram index on each (see the migration below). `%` is governed by the session's `pg_trgm.similarity_threshold` GUC — default `0.3` — which is deliberately typo-tolerant: `similarity('nutela', 'nutella') ≈ 0.667`, comfortably above the floor, so "nutela" finds "Nutella" with no app-level fuzzy-matching code. Measured in this ticket's manual verification (no Postgres service exists in CI — see Testing below): `similarity('negroni', 'negroni sbagliato') ≈ 0.444`, also above the floor.
- **Ranking** is by the row's own `name`-vs-`query` similarity, descending, tie-broken by its `Rating` count (well-known products surface first on a tie), tie-broken by `id` for a total order. The `similarity` field in the response is always this same name-vs-query score — even for a row that only matched via `brand` — because P6-007's "Did you mean …?" gate compares it against the *name* a user is about to create.
- **Visibility**: `p.status <> $invisibleStatus` is the one line enforcing it, bound to `productVisibility.ts`'s `INVISIBLE_PRODUCT_STATUS` constant (today `REJECTED`) rather than a second hardcoded `'REJECTED'` — the same rule `GET /api/products/:productId` uses, just expressed as a raw-SQL-safe scalar instead of a Prisma `where` object (which can't express a `pg_trgm`-ranked, `Rating`-joined query). `PENDING_REVIEW` rows are not excluded, so they appear in results flagged `unverified: true`, for anonymous callers too — matching every other product read.
- Both `ProductKind`s are searched; a `CUSTOM` row (no `PackagedProduct`) matches and serializes identically to a `PACKAGED` one.

**Cursor pagination, not `OFFSET`.** The ordering (`similarity DESC, ratingCount DESC, id ASC`) is unstable under concurrent writes, so paging re-sorts and re-filters every time rather than skipping a row count. The opaque cursor is `base64url(JSON{ q, s, r, id })` — the exact `(similarity, ratingCount, id)` of the last row on the page, plus the query string it was issued for. The next page's `WHERE` clause is the standard keyset predicate for that mixed sort direction:

```
m.similarity < cursor.s
  OR (m.similarity = cursor.s AND m."ratingCount" < cursor.r)
  OR (m.similarity = cursor.s AND m."ratingCount" = cursor.r AND m.id > cursor.id)
```

A cursor is rejected with `400 { code: 'invalid_cursor' }` if it fails to base64url/JSON-decode, is missing a field, has a field of the wrong type, carries a non-UUID `id`, or was issued for a *different* `q` than the current request — reusing a cursor across queries would silently produce a nonsensical page, since the ranking values it encodes only mean anything for the query they came from.

**Input hygiene** (`parseSearchQuery`, same file): `q` is capped at 100 raw characters, measured **before** trimming (a request that is almost entirely whitespace must still `400`, not slip through because `.trim().length` is small), and must be at least 2 characters after trimming. Violations are `400 { code: 'query_required' | 'query_too_long' | 'query_too_short', message }`.

**Response**: `{ results: [{ id, kind, name, brand, image, unverified, similarity }], nextCursor: string | null }`. `image` is resolved through `resolveImageUrl` like every other product serialisation; `nextCursor: null` means this is the last page.

**Migration (`product_search_trgm`)**: `CREATE EXTENSION IF NOT EXISTS pg_trgm` (hand-written — Prisma's schema DSL has no concept of extensions), plus two `CREATE INDEX ... USING GIN (… gin_trgm_ops)` statements on `Product.name` and `Product.brand`. Unlike the `one_pending_edit_per_product` partial index, the `gin_trgm_ops` operator class *is* representable in the schema DSL (`@@index([name(ops: raw("gin_trgm_ops"))], type: Gin)` on the `Product` model), so `prisma migrate dev` generated those two statements unassisted — only the `CREATE EXTENSION` line was hand-added. Declaring the indexes in `schema.prisma` (rather than migration-only) means a later `prisma migrate dev` won't try to drop them as drift.

**Testing.** No suite in this repo runs against a real Postgres today — every test (including this ticket's) mocks at the `../db.js` boundary, consistent with the rest of `server/src`. `productSearchService.test.ts` covers `parseSearchQuery` and the cursor codec as pure functions, and asserts against the mocked `$queryRaw` call's *flattened* template arguments (reconstructed via `Prisma.sql(strings, ...values)`, which performs the same fragment-flattening whether called as a tag or a plain function) that: the visibility exclusion is always a bound parameter equal to `INVISIBLE_PRODUCT_STATUS`, never literal text in the query; a hostile `q` (e.g. containing `DROP TABLE`) never appears in the SQL text, only in `values`; row-to-response mapping and pagination/cursor math are correct. `productController.test.ts` covers the HTTP layer (401/400/200 shapes, the anonymous-allowed path, and the route-ordering regression test for `/search` vs `/:productId`). The `pg_trgm`-specific claims that a mock can't prove — the typo-tolerance threshold, `REJECTED` actually being filtered by Postgres, `PENDING_REVIEW` actually being included, cursor continuation covering every row with no gaps/dupes across a real multi-page result set — were verified manually against a throwaway local Postgres container during implementation (exact commands/output recorded in the implementing agent's handback report for this ticket). Follow-up: give the `server` CI job a Postgres service so this class of claim is continuously verified rather than only at implementation time (not done here — out of scope: this role may not edit `.github/workflows/*`).

---

## Image Processing

1. **API (synchronous):** Validates raw upload (size gate: 4 MB max via `multer` (`413`); format detection via magic bytes). Rejects unsupported formats (`415`).
2. **Plausibility / abuse gate (synchronous, P5-005; `item` added TICKET-P6-007):** `imagePlausibilityService.checkImage(buffer, mime, kind)` runs on the in-memory buffer **before** any S3 write. Gated by `PLAUSIBILITY_MODE` (`mock` accepts all; `gemini` runs a Gemini multimodal classification). Applies to `product`, `label`, **and `item`** (a custom product's photo — a cocktail, a dish) uploads, each with its own prompt. Verdicts:
   - `ok` → proceed. For `product` photos the same call also returns front-of-pack `name`/`brand`/`genericName` suggestions (pre-fills the Add Product form). For `item` photos it returns only a `name` suggestion (no brand/category — a custom product has neither); the prompt asks "is this a real thing a person could have consumed, photographed in good faith" rather than "is this packaging", so a cocktail in a glass passes `item` but would fail `product`.
   - `not_a_product` / `unusable` → `422 { error: 'image_rejected', reason }` with actionable copy; nothing stored, no record.
   - `abuse` → `422` with **generic** copy; a `UserAbuseFlag` row (`userId`, `reason`, `createdAt`) is recorded server-side — count + free-text reason only, no category. The model's specific reason is never returned to the client.
3. **Upload:** Converts the validated bytes to JPEG using `sharp` in `imageService.ts` and uploads to S3 at `raw/product/{uuid}.jpg`, `raw/label/{uuid}.jpg`, or `raw/item/{uuid}.jpg`. The S3 client's addressing style is selected by `S3_MODE` (`localstack` | `aws`, no default): `localstack` forces path-style addressing (`{endpoint}/{bucket}/…`) because LocalStack's bucket-prefixed virtual-host names (e.g. `breadsheet-images-local.localstack`) don't resolve inside the Docker network; `aws` uses the SDK default (virtual-hosted style).
4. **Lambda (async):** S3 `ObjectCreated` event triggers the resize Lambda. Writes to `processed/{uuid}.jpg` with the appropriate dimension cap (1200 px product, 1200 px item, 1600 px label — `item` deliberately shares `product`'s cap, see `server/lambda/imageResizer/src/index.ts`).
5. **Response:** API returns the predicted `processed/{uuid}.jpg` object **key** immediately (`{ imageKey }`) — does not wait for Lambda.

Because the gate runs before the S3 write, a rejected image is never persisted (no orphan objects to reap).

### Image URLs: keys in the DB, resolution at read time

`Product.image` stores either an **S3 object key** (`processed/{uuid}.jpg`, user uploads) or an **absolute external URL** (Open Food Facts catalogue images). Only keys are persisted for our own uploads — the environment-specific base is never frozen into rows.

`imageService.resolveImageUrl(image)` converts the stored value to a client-usable URL at serialization time: values starting with `http(s)://` pass through; keys are prefixed with `ASSET_BASE_URL`. Every endpoint that returns a product applies it — for product reads, via `productSerializer.ts#serializeProduct` (`GET /products/gtin/:gtin`, `GET /products/:productId`, `PATCH /products/:productId`); rating responses that embed a product resolve it directly in `ratingController.ts`.

`ASSET_BASE_URL` is the public base **including the bucket part**, so the path-style vs virtual-hosted addressing difference between LocalStack and AWS lives in configuration, not code:

- LocalStack: `http://<host-LAN-ip>:4566/breadsheet-images-local` (must be reachable from the *device* running the app — same host as `EXPO_PUBLIC_API_URL`)
- AWS: `https://<bucket>.s3.<region>.amazonaws.com` (or a CDN domain later — config change only, no data migration)

---

## Label Extraction

`POST /products/extract-label` has two paths:

| Input | Path | Status |
|-------|------|--------|
| `{ rawText: string }` (`MIN_OCR_LENGTH = 50` ≤ length ≤ `MAX_OCR_LENGTH = 20_000`) | Text path — hand-rolled regex parser (`labelExtractionService.ts`); English + German patterns | **Shipped (T5)** |
| Multipart image | Image path — implementation chosen by `VISION_MODE` (see below) | **Shipped** |

Out-of-range `rawText` is `400 { error: 'raw_text_too_short' | 'raw_text_too_long' }`. The upper bound is measured on the raw string, not `rawText.trim()` — trimming reports 0 for a body that is almost entirely whitespace, which is exactly the input the cap exists to reject.

**ReDoS: the parser's patterns must stay linear.** The regex table is run over client-supplied text, so any pattern where two quantifiers can match the *same* character lets an attacker pay O(n) bytes for O(n²) work. That happened: four German sub-nutrient patterns wrote the optional leading dash as `[ \t]*[-]?[ \t]*`, and both `[ \t]*` runs match a space. A single 97.7 KB request — legal, under `express.json()`'s 100 KB default cap, and past the `MIN_OCR_LENGTH` guard — blocked the event loop for **~27 seconds**, stalling the whole (single-threaded) API for every user. Flagged by CodeQL as `js/polynomial-redos`; fixed by rewriting the prefix as `[ \t]*(?:-[ \t]*)?`, which accepts identical input and runs in ~8 ms. Two rules keep it that way, documented at the top of `labelExtractionService.ts`:

- a `[^…]*` run must be disjoint from whatever follows it (`[^\d\n]*` before `\d+`);
- an optional separator goes *inside* one group (`(?:-[ \t]*)?`) rather than between two runs of the same class.

`labelExtractionService.test.ts` has a `ReDoS resistance` block that parses a 100 KB whitespace payload under a 2 s budget — four orders of magnitude below the pre-fix cost, so it cannot flake but fails loudly on a regression.

**Image-path modes (`VISION_MODE`):**

| Mode | Pipeline | Notes |
|------|----------|-------|
| `mock` | Returns a fixed `MOCK_OCR_TEXT` string → regex parser | Dev/test default |
| `live` | Google Cloud Vision `documentTextDetection` (ADC) → regex parser | Cheap, deterministic, fragile to multi-column layouts |
| `llm` | Gemini 2.5 Flash multimodal call → JSON conforming to `ExtractedLabel` schema | Handles column layouts and multi-language by understanding the image directly; requires `GEMINI_API_KEY` |

The controller (`labelExtractionController.ts`) branches on `getVisionMode()`: `llm` calls `extractLabelWithLlm(buffer, mimeType)` and returns its result directly; every other mode flows through `ocrLabelImage` → `extractFromText`.

**Extraction logging.** Each successful extraction emits one `info` line (`label-extract: <text|image> path`) carrying `path`, `mode` (`VISION_MODE`), `confidence`, `userId`, and — for OCR/image paths — `ocrTextLength` and `imageBytes`. This makes it visible in the server logs whether OCR actually ran, on which path, and how much text it produced (the per-request `requestLogger` line only shows that the endpoint was hit). The raw OCR text itself is only logged at `debug` level inside `visionService` (`live` mode) / `labelExtractionLlmService` (`llm` mode).

**Authentication (`live` mode):** No service-account JSON key. In production (ECS Fargate) the Vision client uses the keyless **Workload Identity Federation** client from `services/gcpWorkloadIdentity.ts` (passed as `authClient`): the **AWS task role** federates into GCP and impersonates the Vision/Vertex service account. AWS credentials come from the ECS container endpoint via the AWS SDK default provider chain — *not* EC2 IMDS (which doesn't serve task-role creds on Fargate) — so the standard `--aws` credential-config won't work; a programmatic credential supplier bridges that gap. Configured by `GCP_WORKLOAD_IDENTITY_AUDIENCE` + `GCP_SERVICE_ACCOUNT_EMAIL`; when unset, the client falls back to default ADC. For local `live` testing run `gcloud auth application-default login` and then `gcloud auth application-default set-quota-project <project>` (Vision requires an ADC quota project). See [`infrastructure.md`](infrastructure.md) § Keyless Google Cloud.

**`google-auth-library` is a direct dependency, pinned exactly.** `gcpWorkloadIdentity.ts` imports `AwsClient` from it, and that one client is handed to both `@google-cloud/vision` and `@google/genai`. `AwsClient` has private fields, so TypeScript only accepts it where the *same copy* of the library is expected; two copies in the tree means one of the two call sites stops type-checking. (Under Vision 5 that happened when a `@google/genai` bump pulled in a newer 10.x than `google-gax` 5's exact `10.5.0`.) Today `@google-cloud/vision` 6 → `google-gax` 6 wants `google-auth-library` `^11`, while `@google/genai` (still, as of genai 3.0.0) declares `^10.3.0`. `server/package.json` therefore carries an **npm `overrides` entry** forcing genai onto the root copy (`"@google/genai": { "google-auth-library": "$google-auth-library" }`), so there is exactly one copy and both clients accept the same `AwsClient`. This is safe because 11.0.0's only breaking change is a minimum Node version of 22 (the server runs on Node 24); the API is otherwise identical to 10.9.1. Check `npm ls google-auth-library` shows a single deduplicated version after any bump to vision, genai or the auth library, and drop the override once genai's own range includes 11. If an override is ever added or removed in place, delete the stale nested `node_modules/@google/genai/node_modules/google-auth-library` lockfile entry, or npm keeps the old copy and reports it `invalid`.

**Gemini authentication (`llm` mode + image plausibility gate):** Both Gemini callers — `labelExtractionLlmService.ts` and `imagePlausibilityService.ts` — share a single client factory, `services/geminiClient.ts` (`getGeminiClient()`). The auth method is chosen entirely by environment, so the calling code is identical in local dev and production:

- **Gemini Developer API** (local default): `GEMINI_API_KEY` from Google AI Studio, used directly by `@google/genai`; no GCP project / ADC plumbing.
- **Vertex AI** (production, keyless): set `GOOGLE_GENAI_USE_VERTEXAI=true` plus `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`. The SDK authenticates through the same keyless **Workload Identity Federation** `authClient` used by `live` Vision (`services/gcpWorkloadIdentity.ts`, configured by `GCP_WORKLOAD_IDENTITY_AUDIENCE` + `GCP_SERVICE_ACCOUNT_EMAIL`) — the AWS task role impersonates the GCP service account, no `GEMINI_API_KEY` needed. The service account requires `roles/aiplatform.user`.

`config.ts` validates the required combination at startup (Vertex needs project+location; otherwise a key is required). Schema validation is enforced by Gemini's `responseSchema` + `responseMimeType: 'application/json'`, so callers `JSON.parse` the response and cast directly. The full Gemini response is logged at `debug` level (`vision:llm raw response` / `plausibility:gemini raw response`).

**Thinking disabled (ADR 0005 § implementation step 2).** Both call sites set `config.thinkingConfig = { thinkingBudget: 0 }`. Gemini 3.x bills internal reasoning as output tokens at the full rate, and neither the plausibility gate (a four-field classification) nor label extraction (structured field reads) benefit from it — measured at ~\$0.0036/call with thinking off vs. ~\$0.0126/call at the model's default thinking budget, the ~3.5× difference the `GEMINI_DAILY_CALL_CAP` (ADR 0005 § L2) sizing is set against. Every Gemini response also runs through `services/geminiUsage.ts` (`logGeminiUsage`), which logs one `info` line (`gemini:usage`: `operation`, `inputTokens`, `outputTokens` — `candidatesTokenCount` + `thoughtsTokenCount` folded together — and `usdCost` at the \$1.50/\$9.00 per-M rates above) per call, independent of GCP billing console latency; a missing `usageMetadata` logs a `warn` rather than throwing.

**Timeout budget (ADR 0003 § step 0a).** Both Gemini callers run inside `withGeminiDeadline()` (`services/geminiDeadline.ts`), which hands the SDK an `AbortSignal` and maps a breach to a `503` with `code: 'upstream_timeout'`. The two routes that make those calls additionally carry `requestDeadline()` (`middlewares/requestDeadline.ts`), which answers with `503 request_timeout` if the whole handler — `sharp`, the S3 write, Prisma included — outlives its budget. The deadlines are nested so the innermost always fires first:

| Layer | Budget | Result on breach |
|---|---:|---|
| `withGeminiDeadline` on the model call | 20 s | `503 upstream_timeout`, call actually aborted |
| `withGeminiDeadline`, any other failure | — | `502 upstream_error`, upstream detail logged server-side only |
| `requestDeadline()` on the route | 25 s | `503 request_timeout` |
| API Gateway integration timeout (future ingress) | 30 s, fixed | opaque `504`, upload lost — must never be reached |

Two consequences worth knowing. `requestDeadline` cannot *cancel* the handler (Express has no mechanism for it), so the handler may finish afterwards and try to write to a response that has already been sent — which is why `errorHandler` returns early on `res.headersSent`. And the 5xx messages never reach the user: `errorHandler` collapses every 5xx to generic copy and the app's `formatApiError` does the same, so `code` is the only part of a timeout the client can branch on.

**Daily call cap (ADR 0005 § L2).** Both Gemini call sites reserve a slot against `GEMINI_DAILY_CALL_CAP` — a per-stage env var with no default, `services/geminiQuota.ts` (`reserveGeminiCall(operation)`) — **before** calling Gemini, not after: `imagePlausibilityService.checkGemini()` and `labelExtractionLlmService.extractLabelWithLlm()` both call it as their first line, so `mock`/non-`llm` modes never touch it (the reservation sits inside the Gemini-only code path, not the controller). The reservation is one atomic statement against a single-row-per-day table:

```sql
INSERT INTO "GeminiDailyUsage" (day, calls) VALUES (CURRENT_DATE, 1)
ON CONFLICT (day) DO UPDATE SET calls = "GeminiDailyUsage".calls + 1
  WHERE "GeminiDailyUsage".calls < $cap
RETURNING calls;
```

No returned row means the cap is reached for the day, and `reserveGeminiCall` throws `GeminiDailyQuotaExhaustedError` (`503 { code: 'daily_quota_exhausted' }`) without ever calling Gemini. Three rules, matching ADR 0005:

- **Reserve before calling, never count after** — the `WHERE calls < cap` guard on the conflict branch makes the increment-and-check one atomic statement, so concurrent requests can't both read "under cap" and both increment past it.
- **Timeouts and failures still count** — the reservation is made before `withGeminiDeadline` runs and is never rolled back, because Google bills input tokens it has already processed even if the call then times out or errors.
- **Fail closed** — if the query itself throws (DB unreachable, etc.), `reserveGeminiCall` logs the failure and raises the same `GeminiDailyQuotaExhaustedError` rather than letting the call through.

**Parser design (`labelExtractionService.ts`):**
- All patterns use the `m` flag so `^` anchors to the start of each line, preventing sub-entry rows ("of which saturates", "davon Zucker") from matching the parent-nutrient patterns.
- Decimal separators: both `.` (English) and `,` (German/European) are normalised to `.` before parsing.
- Fields parsed: `energyKcal`, `carbohydrates`, `fat`, `protein`, `salt`, `servingSize`, `ingredients`.
- `name`, `brand`, `genericName` are always `null` (not extractable from nutrition tables).
- `confidence`: `high` if ≥ 5 fields parsed, `medium` if 3–4, `low` if 0–2. Never throws on no-match — returns all-null with `confidence: 'low'`.

Response always includes a `confidence: 'low' | 'medium' | 'high'` field. The client **always pre-fills the form** with whatever was extracted, regardless of confidence — a low score never blanks the form (a spice with a clean ingredient list but no nutrition table legitimately reads as `low`, and that data is worth keeping). Confidence only drives a "please double-check each field" warning banner on `low`. The user can still switch fill mode (Manual / Pre-fill & edit / Accept all) manually.

> **Note on the LLM path (`labelExtractionLlmService.ts`):** its `confidence` is defined by the *legibility of the text actually read*, not by how many fields the label contains — so a product with no nutrition table is not automatically `low`. This differs from the regex text-path heuristic above (which counts parsed fields).

---

## Manual API Testing

A Postman collection covering every endpoint lives at `docs/postman/breadsheet.postman_collection.json` (with `breadsheet.postman_environment.json` for variables). Import both, fill in `supabaseUrl` / `supabaseAnonKey` / credentials, run the **Auth › Sign in with password** request once, and all subsequent requests will use the stored JWT automatically.

---

## Real-database integration tests (TICKET-P9-011)

Every other server test mocks `../db.js` — `pg_trgm` typo tolerance, the `REJECTED`/`PENDING_REVIEW`
visibility rule enforced in raw SQL, the GIN trigram index actually being used, and the two
hand-written partial unique indexes (`custom_product_name_unique`, `one_pending_edit_per_product`)
are behaviour that only exists in a real Postgres, previously proved only once by a reviewer's
uncommitted harness (`docs/P6-008-findings.md`). `server/src/__tests__/integration/` promotes that
harness into the repo and adds the partial-index invariants, so this now runs on every PR.

**Running locally.** Point `TEST_DATABASE_URL` at a disposable Postgres 18 instance — loopback host
only, database name ending in a disposable-looking word, no query parameters (see "Safety" below) —
and run:

```sh
TEST_DATABASE_URL="postgresql://ci:ci@localhost:5433/ci" npm run test:db
```

`npm run test:db` (`tsx scripts/run-db-tests.mjs`) checks `TEST_DATABASE_URL` is set and passes
the same disposability guard the suite itself uses (see "Safety" below) — **before vitest ever
starts**, so a missing or refused URL fails loudly with a plain, readable reason on the terminal,
never a hollow "0 tests" pass or vitest's own stack trace (review finding F3: vitest's error
reporter garbles an error thrown from inside `globalSetup`, so validating earlier, in the script
that owns the terminal, is what actually surfaces it). It then runs
`vitest run --config vitest.integration.config.ts src/__tests__/integration`, with
`INTEGRATION_DB_ACTIVE=1` set on that child process only.

Plain `vitest`/`npm test` uses `vitest.config.ts`, which **never wires up `globalSetup.ts` at
all** — so the destructive step is structurally unreachable from it, not merely gated by an env
var a shell could export by accident (review finding F2; an earlier version of this suite gated
purely on `INTEGRATION_DB_ACTIVE`, which a developer exporting both vars by hand could still trip).
The five `*.integration.test.ts` files are still collected under the default config: in the normal
case they self-skip via `describe.skipIf(!hasIntegrationDbEnv())` (both `TEST_DATABASE_URL` and
`INTEGRATION_DB_ACTIVE` required — visible as **skipped**, never silently excluded from the glob);
if both vars happen to be set anyway, they fail loudly instead, since with no `globalSetup` run
there is no migrated database URL to inject — never anything destructive.

**Safety.** The suite runs `DROP SCHEMA public CASCADE` against whatever `TEST_DATABASE_URL`
names. `dbTestEnv.ts#assertLooksDisposable` lives **inside** `globalSetup.ts`'s one
`wipePublicSchema` function — the only place that statement is issued — so no caller, now or added
later, can reach it without the check running first (review finding F1: the check used to be
called separately by each caller, and `teardown()` was one that skipped it). Three checks, all
must pass; none of this function's error messages ever include the raw URL or password:

1. **No query parameters at all.** `pg`/`pg-connection-string` honour several (`host`, `options`,
   …) that can silently point the real connection somewhere other than what the URL appears to
   name — simplest robust rule is to refuse all of them.
2. **Host must be exactly `localhost`, `127.0.0.1`, or `::1`** (case-insensitive), checked against
   `URL`'s own parsed `hostname` — which already collapses percent-encoding and multi-host
   `host1,host2` syntax into a string that can't equal a bare loopback literal — so
   `localhost.evil.com` and a comma-joined host list are both refused.
3. **The database name's last `_`/`-`-separated word** must be one of `ci`, `test`, `disposable`,
   `throwaway`, `ephemeral`, `scratch` — `breadsheet_test` passes, `breadsheet_ci_prod` does not
   (the word isn't last).

`globalSetup.ts#setup()` only ever sets a module-level `validatedUrl` **after** the guard and
`prisma migrate deploy` both succeed; `teardown()` acts on `validatedUrl` alone — never
`process.env`, never a file — so a `setup()` that threw (refused URL, failed migration, or never
ran at all) leaves `teardown()` a guaranteed no-op, even though Vitest still calls it (review
finding F1's actual trigger: a refused run's `teardown()` used to re-read the environment and wipe
the target anyway). `globalSetupSafety.integration.test.ts` reproduces this directly against a
real, disposable second database standing in for something a refused run must not touch.

Why the `public` schema is wiped rather than a fresh schema/database minted per run: a per-run
random schema was tried first and doesn't survive contact with this repo's driver stack —
`pg_trgm`'s operator class is only visible within the schema it was installed into, and (more
fundamentally) `src/db.ts`'s `@prisma/adapter-pg` client schema-qualifies every generated query
using a constructor option that **defaults to `public` regardless of the pool's `search_path`**,
so teaching it another schema would mean changing production code for a test-only concern. The
suite also never reads the app's own `DATABASE_URL`, only `TEST_DATABASE_URL`. The confirmed,
migrated URL is handed to test files via Vitest's own `provide`/`inject` (`testHarness.ts`'s
`getIntegrationDbUrl()`), never a file on disk — an earlier version wrote one, and review finding
F7 flagged that it carried the password with it.

**What CI needs** (`.github/workflows/test.yml`, maintained by the coordinator — out of scope for
this ticket's backend role): a `services: postgres:18-alpine` block on the `server` job with a
loopback-reachable, disposable-named database (e.g. `POSTGRES_DB: ci`), and
`TEST_DATABASE_URL=postgresql://<user>:<password>@localhost:<port>/<db>` (no query string) set for
the step that runs `npm run test:db` only — the existing `npm test`/`npm run typecheck`/
`npm run lint` steps need no database and must not carry that var. No other env var or separate
migration step is required; `globalSetup.ts` handles both.

**Coverage.** `src/__tests__/integration/`:

- `search.integration.test.ts` — "nutela" finds "Nutella" via `pg_trgm`, `REJECTED` excluded /
  `PENDING_REVIEW` included (via the real `searchProductsHandler` controller, not just the
  service), keyset paging over 25 matches with no gaps or duplicates, and the GIN trigram index
  actually being used (`EXPLAIN` with `enable_seqscan = off`, asserting `Product_name_idx` appears
  in the plan).
- `productEdit.integration.test.ts` — two concurrent `createEdit()` calls for the same product:
  exactly one succeeds, the other is turned into `PendingEditExistsError`. **Two separate proofs**
  (review finding F4): the concurrency test alone can't tell "the database's `P2002` on
  `one_pending_edit_per_product` caught it" apart from "`createEdit`'s own app-level `findFirst`
  pre-check won the race" — both produce the same error, and measured, with the index removed the
  concurrency test still passed ~1 run in 5. So a second test inserts the second `PENDING` row
  directly via Prisma, bypassing `createEdit` (and its pre-check) entirely — only the index can
  possibly reject that one.
- `customProduct.integration.test.ts` — three concurrent `createCustomProductHandler` calls for
  "Negroni" / "negroni" / "Négroni " leave exactly one row and two `409 duplicate_name` responses
  carrying the winner's id (`custom_product_name_unique`); a `REJECTED` custom product's name is
  free to reuse; and a name taken by another product between an edit's proposal and its resolving
  vote auto-`REJECTS` the edit at apply time (`castEditVote`) rather than applying it — the one
  path `docs/P6-007-findings.md` F6 flagged as unit-tested but never reproduced live.
- `migrationDrift.integration.test.ts` — `prisma migrate diff --from-config-datasource --to-schema
  prisma/schema.prisma` reports no difference. **Investigated finding, not papered over:** this
  comparison is structurally blind to `custom_product_name_unique` and
  `one_pending_edit_per_product` in *either* direction — dropping one by hand and re-running the
  diff still reports "No difference detected." (Prisma's schema-diff only compares what the Prisma
  schema language can represent; a partial index with no `@@index`/`@@unique` equivalent is simply
  invisible to it, confirmed empirically while building this suite.) So this file also queries
  `pg_indexes` directly for both hand-written indexes' exact definitions — that assertion, not
  `migrate diff`, is what actually proves they exist.
- `dbTestEnv.test.ts` — DB-free unit tests for `assertLooksDisposable`/`hasIntegrationDbEnv` (runs
  under plain `npm test`, not gated by `hasIntegrationDbEnv()`): every case in "Safety" above, plus
  an assertion that none of the guard's thrown messages ever contain the raw URL or password.
- `globalSetupSafety.integration.test.ts` — the F1 regression tests: a refused database name and a
  non-loopback host each reproduce "`setup()` throws, Vitest calls `teardown()` anyway" against a
  real, disposable second database, and assert it survives untouched.

---

## Environment Variable Policy

**No inline defaults for runtime-behaviour variables.** All environment variables that control runtime behaviour must be read and validated in `server/src/configs/config.ts` at startup. If a required variable is absent or has an unexpected value the process must throw a descriptive error — never fall back silently to a local-dev default in application code.

**Mode-style variables** (e.g. `VISION_MODE` = `'mock' | 'live' | 'llm'`, `PLAUSIBILITY_MODE` = `'mock' | 'gemini'`) must be validated against an explicit allowlist. Any value outside the allowlist — including an absent value — is a startup error. Conditional secrets that a mode requires (e.g. `GEMINI_API_KEY` when `VISION_MODE=llm` or `PLAUSIBILITY_MODE=gemini`) are also validated at startup in `config.ts`, and so is `GEMINI_DAILY_CALL_CAP` (ADR 0005 § L2) — a positive integer, required under the same condition, `null` in `config.ts` (and never consulted) otherwise.

**Required connection settings** follow the same rule. `SUPABASE_URL` (must be `http(s)://`) and `SUPABASE_PUBLISHABLE_DEFAULT_KEY` are read in `config.ts` (TICKET-P9-010), and `authMiddleware` builds its token-verifying Supabase client from `config`. They used to be read with `|| ''`, and the only error was supabase-js's own `supabaseUrl is required.`. Which project dev points at, and how to restore or rotate it: `infrastructure.md` § Hosted Supabase project.

**Local-dev values** belong in `.env` (git-ignored), not hardcoded in source.

This rule exists because silent defaults produce invisible misconfiguration: a server that assumes `mock` mode when `VISION_MODE` is unset will return fixture data in production without any log or alert.

---

## Background Jobs

Run inside the server process (started from `server.ts`):

| Job | Schedule | Status | Purpose |
|-----|----------|--------|---------|
| Edit expiry | Daily (plain `setInterval`, first run at boot; `src/jobs/editExpiryJob.ts`) | Live | Marks voteless `PENDING` `ProductEdit` records past `expiresAt` (**2 years**) as `EXPIRED`, freeing the one-pending-edit-per-product slot |
| OFF sync | Every 5 min (planned: node-cron) | Planned (P6-005) | Submits `VERIFIED` products/edits to Open Food Facts |

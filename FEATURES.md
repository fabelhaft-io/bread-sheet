# Project Backlog & Tickets
## Phase 1: Data Foundation & Authentication

### [TICKET-P1-001] Define Database Schema (Prisma)
**Goal:** Define the shape of data in `server/prisma/schema.prisma` and initialize the database.
**Key Models:**
- `User`: ID, email (optional), username, avatar.
- `Product`: Barcode (unique), name, brand, image_url, generic_name.
- `Rating`: UserID, ProductID, taste (Float 0–10 in 0.5 steps), comment.
- `Group`: Name, invite_code.
**Acceptance Criteria:**
- [x] Schema defined in `server/prisma/schema.prisma`.
- [x] Migration created and applied via `npx prisma migrate dev`.
- [x] Database tables exist in local PostgreSQL.
Goal: Define the shape of your data in server/prisma/schema.prisma.
Key Models:
- `User`: ID, email (optional), username, avatar.

### [TICKET-P1-002] Implement Authentication Strategy
**Goal:** Secure the app and link ratings to users using Supabase Auth with support for Anonymous Sign-In.
**Implementation:**
- **Backend:** Create middleware to verify tokens on protected API routes.
- **Frontend:** Create Login/Signup screens.
- **Backend:** Add `express-rate-limit` to prevent API abuse.
- **Frontend:** Implement "Continue as Guest" (Anonymous Auth) and "Sign Up" (Link Account).
- **Routing:** Modify `app/_layout.tsx` to conditionally render the main `(tabs)` or an `(auth)` stack based on login status.
- **Local and Cloud Setup of Supabase** Setup Supabase working for local development and for cloud deployment.
**Acceptance Criteria:**
- [x] User can use app immediately as "Guest" (Anonymous).
- [x] User can upgrade Guest account to Email account.
- [x] Backend rejects requests without valid tokens.
- [x] Rate limiting is active on API routes.
- [x] User identity is available in the app state.
- [x] Setup Supabase working for local development and for cloud deployment. -> Use DEV Supabase stage for development


## Phase 2: The "Scan & Discover" Loop

### [TICKET-P2-001] Open Food Facts Integration (Backend)
**Goal:** Retrieve product details via barcode, caching results locally.
**Logic:**
- Create endpoint `GET /products/:barcode`.
- Step 1: Check local DB for product.
- Step 2: If missing, fetch from Open Food Facts API.
- Step 3: Save to local DB (cache) and return to client.
**Acceptance Criteria:**
- [x] API returns product data for valid barcodes.
- [x] Data is cached in the `Product` table after the first fetch.

### [TICKET-P2-002] Barcode Scanner (Frontend)
**Goal:** Allow the user to scan a product using the device camera.
**Tech:** `expo-camera`.
**UI:** A dedicated tab or modal (accessible from FAB) that opens the camera.
**Acceptance Criteria:**
- [x] Camera permission handling.
- [x] Successful scan captures barcode string.
- [x] Navigation to **Product Detail** screen upon scan.

## Phase 3: The Rating Core

### [TICKET-P3-001] Product Detail & Rating UI
**Goal:** Display product info and allow users to submit a taste rating.
**UI:**
- Header with Product Image and Name.
- Custom `TasteSlider` component: draggable track 0–10 with 0.5-step snapping, large animated score badge (colour-coded amber → green), and −/+ stepper buttons.
- Optional comment field.
- "Submit" button.
**Acceptance Criteria:**
- [x] User can view product details.
- [x] User can set taste score 0–10 in 0.5 increments.
- [x] Submit button sends `POST` request to backend with `{ barcode, taste, comment? }`.
User History

## Phase 4: History

### [TICKET-P4-001] User History
**Goal:** Display a list of items the user has previously rated, and recently opened products.
**UI:** Home tab with two sections: "My Ratings" and "Recently Opened".
**Backend:** Endpoint `GET /users/me/ratings`.
**Implementation:**
- Home tab (`app/(tabs)/index.tsx`) fetches rating history via `GET /api/users/me/ratings` for registered users.
- Each rating card shows product thumbnail, name, brand, star score, optional comment, and relative timestamp.
- "Recently Opened" section is tracked in-memory via `RecentProductsProvider` context (`hooks/use-recent-products.tsx`). The product screen records a view whenever a product loads successfully.
- Guest users see a sign-up prompt instead of ratings; recently opened still works for guests.
- Pull-to-refresh reloads the ratings list.
**Acceptance Criteria:**
- [x] List displays product name, image, and user's score.
- [x] Clicking an item navigates to the product/rating screen.
- [x] Recently opened products are shown even before rating.
- [x] Guest users see a contextual prompt to create an account.

## Phase 5: Product Contributions

### [TICKET-P5-001] Missing Product Detection & Add-Product Entry Point
**Goal:** When a scanned barcode yields no result, surface a clear call-to-action so the user can contribute the missing product instead of hitting a dead end.
**Logic:**
- `GET /products/:barcode` already returns `404` for unknown barcodes.
- The product screen must distinguish between "loading", "found", and "not found" states.
- In the "not found" state, render a dedicated empty-state UI that differs by auth state:
  - **Registered user:** a message ("This product isn't in the database yet") and a prominent **"Add this product"** button that navigates to the Add Product screen (`app/(app)/add-product.tsx`), pre-filled with the scanned barcode.
  - **Anonymous/guest user:** the same "This product isn't in the database yet" message, a secondary explanation ("Sign up to help add it"), and a **"Sign up"** button. Do **not** redirect automatically — the user stays on the product-not-found screen and chooses whether to act.
**Post-signup navigation (deep-link return):**
- When a guest taps "Sign up" from this screen, navigate to `/(auth)/signup` and pass the current barcode as a route parameter: `/(auth)/signup?returnTo=/product/[barcode]`.
- The sign-up screen must immediately persist `returnTo` to on-disk storage under the key `pendingReturnTo` before initiating any auth call. This is necessary because email verification fires a magic link that relaunches the app as a cold deep link, destroying any in-memory navigation state.
- When the magic link returns the user to the app and `supabase.auth.onAuthStateChange` fires with a `SIGNED_IN` event, the auth completion logic in `app/_layout.tsx` reads `pendingReturnTo` from disk, clears it, and navigates there instead of the default `/(tabs)` redirect — landing the user back on the product-not-found screen, now authenticated, where the "Add this product" button is visible.
- If signup is abandoned or fails, `pendingReturnTo` is cleared and normal post-auth routing applies.
**Acceptance Criteria:**
- [x] Scanning an unknown barcode shows a "Product not found" state (not an error/crash).
- [x] Registered users see the "Add this product" button; tapping navigates to the Add Product screen with the barcode pre-filled.
- [x] Anonymous users see the product-not-found message and a "Sign up" button — they are not automatically redirected.
- [x] Tapping "Sign up" navigates to the sign-up screen with `returnTo=/product/[barcode]` in the route params.
- [x] After completing signup, the user is returned to the product-not-found screen for that barcode, now seeing the "Add this product" button.
- [x] Abandoning signup mid-flow does not navigate to the product screen; normal post-auth routing applies.
- [x] Known products continue to render normally — no regression.

**Implementation notes:**
- The 404 branch is driven off the typed `ApiError` class in `bread-sheet-app/lib/api.ts`, which carries the HTTP `status` so the product screen can distinguish "not found" from generic errors via `instanceof ApiError && err.status === 404`.
- `pendingReturnTo` is persisted on disk by `bread-sheet-app/lib/pending-return-to.ts`. The implementation uses `expo-file-system/legacy` (writing a small text file under `documentDirectory`) rather than `@react-native-async-storage/async-storage` — the behaviour is identical from the callsite's perspective, but this keeps us free of an additional native dependency.
- The signup screen persists `returnTo` *before* calling `signUp()` and clears it on failure; `app/_layout.tsx` reads and clears it on the post-signin redirect path (guarded by a ref so the async read cannot re-enter).
- The Add Product screen (`app/(app)/add-product.tsx`) currently ships as a stub for this ticket; the full flow is P5-002. It still enforces the registered-user guard described there as defence-in-depth if an anonymous user reaches it via a deep link.

### [TICKET-P5-002] Add Product Screen — Camera-Assisted & Manual Entry
**Goal:** Allow users to submit a new product with display image, nutritional label photo, and structured data, with on-device OCR + AI-assisted extraction reducing manual effort.
**UI Flow:**
1. **Photos step** — two capture slots:
   - *Product photo* — what appears in listings/ratings (front of packaging).
   - *Nutritional label photo* — used for extraction (ingredients/nutrition table).
   - Each slot shows a camera icon; tapping opens `expo-image-picker` or in-app camera.
2. **Extraction step** — after the label photo is captured:
   - Run `@react-native-ml-kit/text-recognition` on-device (no network call, works offline). This uses Google ML Kit on Android and Apple's Vision framework on iOS — both on-device, no image leaves the phone at this stage.
   - If the extracted raw text is sufficiently long (e.g. > 50 chars), POST only the text to `POST /products/extract-label` for AI structuring — no image upload needed.
   - If on-device OCR yields too little text (blurry photo, poor lighting), fall back to uploading the label image itself so the backend can run vision inference.
   - Show a loading indicator during the backend structuring call. If both paths fail, or the user skips, proceed with empty fields.
3. **Review & fill step** — structured form fields (name, brand, generic name, energy kcal, carbs, fat, protein, salt, serving size). Three modes selectable by the user:
   - **"Fill manually"** — all fields start blank; extraction result is discarded.
   - **"Pre-fill & edit"** (default when extraction succeeded) — fields are pre-populated from extracted result; user can correct any value.
   - **"Accept all"** — fields are locked and shown read-only; user can still switch back to pre-fill mode.
4. **Submit step** — "Submit product" button posts to backend.
5. **Post-submission:** On a `201` response, navigate to the product screen for the submitted barcode (which now renders the `PENDING_REVIEW` state with a "Needs review" badge) and show a toast: "Thanks! Your product is under review." On a `422` (AI plausibility rejection), stay on the form and display the rejection reason as an inline error beneath the relevant field(s) so the user can correct and resubmit.
**Reviewer flow (for registered users who encounter a `PENDING_REVIEW` product):**
- When a registered user scans or searches a product that returns `unverified: true`, the product screen shows a banner: "This product was added by a user — does it look correct?"
- Tapping the banner opens a **reviewer screen** (`app/(app)/review-product/[barcode].tsx`) that renders all submitted fields in the same visual layout as the regular product detail screen — product photo, name, brand, nutritional table — so the reviewer sees exactly what other users will see if the product is approved. Every submitted field is explicitly shown, including ones that are `null` (shown as "Not provided"), so the reviewer can judge completeness.
- Below the product card, two action buttons: **"Looks correct"** and **"Something looks wrong"**.
- Tapping either calls `POST /products/:barcode/verify` or `DELETE /products/:barcode/verify` respectively (see P5-003), then navigates back to the product screen.
- The banner is dismissed after the user acts and does not reappear for that product.
- Users who submitted the product do not see the reviewer banner.
**Access control:**
- The Add Product screen is only reachable by registered (non-anonymous) users. This is normally enforced upstream in P5-001, but as a safety net: if an anonymous user navigates directly to the route (e.g. via a deep link), show a full-screen prompt ("You need an account to add products") with a "Sign up" button. Pass the current route (including the barcode param) as `returnTo` so the same post-signup return flow from P5-001 applies.
- Check registration status via the session hook (`hooks/use-session.tsx`); Supabase anonymous sessions carry `is_anonymous: true` in their JWT claims.
**Technical notes:**
- `@react-native-ml-kit/text-recognition` is an on-device library; add to `bread-sheet-app/` dependencies. Requires no API key.
- Form validation: name and barcode are required; numeric nutrient fields must be non-negative.
- The product display photo is uploaded through `POST /products/upload-image` (the API streams it to S3 — see `imageService.ts`); the endpoint returns an object **key**, which the form echoes back as `productImageKey` on submit. The client never receives or persists an absolute URL — keys are resolved to URLs at read time. The label photo is only uploaded as a fallback if on-device OCR fails — not stored permanently.
- The OCR sufficiency threshold is `MIN_OCR_LENGTH = 50` characters, defined as a shared constant. The same value must be used on both client (to decide whether to send text or image) and referenced in the backend docs.
**Submission payload (`POST /products` request body):**
```json
{
  "barcode": "string (required, 8–14 digits)",
  "name": "string (required)",
  "brand": "string | null",
  "genericName": "string | null",
  "energyKcal": "number | null",
  "carbohydrates": "number | null",
  "sugars": "number | null",
  "fat": "number | null",
  "saturatedFat": "number | null",
  "protein": "number | null",
  "salt": "number | null",
  "servingSize": "string | null",
  "productImageKey": "string (required — the S3 object KEY issued by POST /products/upload-image, shape `processed/{uuid}.jpg`)",
  "ingredients": "string | null"
}
```
**Image processing (client-side, before any upload):**
- Use `expo-image-manipulator` to resize and compress every image before it leaves the device:
  - *Product display photo*: resize to max 1200 px on the longest side, compress to JPEG at 85% quality.
  - *Label photo (OCR fallback)*: resize to max 1600 px on the longest side (higher res aids OCR accuracy), compress to JPEG at 90% quality.
- Run manipulation after capture/selection, before showing the preview — the preview should already display the processed version.
- If the processed file still exceeds **2 MB** (`MAX_IMAGE_BYTES` in `features/products/constants.ts`), show an inline error ("Photo is too large — please try again in better lighting or closer to the subject") and block the upload.
**Acceptance Criteria:**
- [x] User can photograph the product and the nutritional label from within the screen. *(client skeleton — uses `expo-image-picker` with camera + library fallback)*
- [x] On-device OCR runs locally after the label photo is captured (no network request at this stage). *(client skeleton — `features/products/ocr.ts` gracefully degrades when the native module isn't installed)*
- [x] If OCR text is sufficient, only the raw text (not the image) is sent to the backend.
- [x] If OCR text is insufficient, the label image is sent as a fallback for backend vision inference.
- [x] All images are resized and compressed client-side before upload using `expo-image-manipulator`.
- [x] Images exceeding 2 MB after compression show an inline error and are not uploaded.
- [x] All three fill modes work correctly (manual, pre-fill+edit, accept-all).
- [x] Required-field validation prevents submission of incomplete data.
- [x] Product display photo uploads to S3; the returned object key is included in the submission payload as `productImageKey`.
- [x] On successful submission, the user is navigated to the product screen.
- [x] A `422` response displays the AI rejection reason inline on the form; the user can correct the data and resubmit. *(server-side image plausibility shipped in P5-004; nutritional-value plausibility still deferred)*
- [x] Registered users who scan a `PENDING_REVIEW` product see a reviewer banner and can cast an approval or rejection. *(banner + `app/(app)/review-product/[barcode].tsx`; `unverified` + `submittedByUserId` in the GET response)*
- [x] The submitter of a product does not see the reviewer banner for their own submission.

**Implementation status (client skeleton 2026-04-17; backend complete as of 2026-07-29):**
- Client-side multi-step flow and reviewer screen are shipped in `bread-sheet-app/app/(app)/add-product.tsx` and `app/(app)/review-product/[barcode].tsx`.
- Business logic lives in `features/products/` (`api.ts`, `extract.ts`, `ocr.ts`, `image-picker.ts`, `image-processing.ts`, `constants.ts`, `types.ts`) — screens stay UI-only per the `features/` convention.
- `MIN_OCR_LENGTH = 50` is exported from `features/products/constants.ts`; the backend (P5-003) must reference the same value.
- Native modules (`@react-native-ml-kit/text-recognition`, `expo-image-picker`, `expo-image-manipulator`) are consumed via guarded `require()` so jest-expo tests pass without them. The user must install them and rebuild the native client before the full flow works end-to-end.
- All backing endpoints are shipped: `POST /api/products` (T3), `POST /api/products/upload-image` (T4), `POST /api/products/extract-label` — both the text path (T5) and the image path (T6, Google Cloud Vision / Gemini), `POST/DELETE /api/products/:barcode/verify` (T7), and the `GET /api/products/:barcode` `unverified`/`submittedByUserId`/`submission` augmentation (T8).

### [TICKET-P5-003] Backend: Label Extraction, Submission, & Peer Verification
**Goal:** Provide three backend capabilities: (1) structure nutritional data from on-device OCR text (primary) or a label image (fallback); (2) validate and normalise incoming images server-side; (3) accept product submissions from registered users and gate promotion to `VERIFIED` behind peer review by a second registered user.
**Endpoints:**
- `POST /products/extract-label` — accepts either `{ rawText: string }` (primary path, from on-device OCR) or a multipart label image (fallback path, when OCR was insufficient). The text path runs a hand-rolled regex parser (`labelExtractionService.ts`, English + German) — no LLM call. The image path is selected by `VISION_MODE`: `live` runs Google Cloud Vision OCR and feeds the result through the same regex parser; `llm` sends the image to Gemini for one-shot structuring (`labelExtractionLlmService.ts`); `mock` returns fixtures. Returns best-effort partial results on low-confidence extractions; never blocks the user flow. Response shape:
  ```json
  {
    "name": "string | null",
    "brand": "string | null",
    "genericName": "string | null",
    "energyKcal": "number | null",
    "carbohydrates": "number | null",
    "sugars": "number | null",
    "fat": "number | null",
    "saturatedFat": "number | null",
    "protein": "number | null",
    "salt": "number | null",
    "servingSize": "string | null",
    "ingredients": "string | null",
    "confidence": "low | medium | high"
  }
  ```
  The `confidence` field lets the client decide whether to default to "pre-fill & edit" (`medium`/`high`) or "fill manually" (`low`).
- `POST /products` — accepts the payload defined in P5-002. Runs AI plausibility checks, persists the product as `status: PENDING_REVIEW`, returns `201` with the created product. Only registered users may call this endpoint (see registration gate below).
- `POST /products/:barcode/verify` — no request body. A registered user who is **not** the original submitter confirms the product data looks correct. Records a `ProductVerification` row (`userId`, `barcode`, `createdAt`). Once **2 distinct verifications** exist for a product, the backend automatically promotes it to `status: VERIFIED` and enqueues the Open Food Facts sync job. Submitters attempting to verify their own submission receive `403 Forbidden`.
- `DELETE /products/:barcode/verify` — no request body. Casts a **REJECT** vote (it is not a retraction — the DELETE verb carries the negative vote). Registered non-submitters only. 2 net-rejections flip the product to `status: REJECTED`.
**Visibility rules for `PENDING_REVIEW` products:**
- Visible immediately to the submitter in their own history.
- Visible to all other registered users in scan/search results, but flagged with an `unverified: true` field in the response so the client can render a "Needs review" badge and a "Looks correct" action.
- Hidden from anonymous users — `GET /products/:barcode` returns `404` when the only match is `PENDING_REVIEW`. **Superseded by P5-007** (2026-07-29): anonymous users now see the product and the "Needs review" banner, but cannot vote.
**Image validation & normalisation (API-side, applies to all image uploads):**
- **Registration gate:** `POST /products` and `POST /products/extract-label` must be protected by a `requireRegistered` middleware that checks the Supabase JWT claim `is_anonymous !== true`. Anonymous tokens are rejected with `403 Forbidden` and a message directing the user to create an account. This is a defence-in-depth measure alongside the client-side gate.
- **Size gate (pre-processing):** Reject any multipart image field exceeding **4 MB** raw with `413 Payload Too Large` before touching the bytes. Configured via `multer` `limits.fileSize` in `routes/productRoutes.ts`. This acts as a hard server-side ceiling even if the client-side 2 MB check is bypassed.
- **Format normalisation:** Inspect the actual file signature (magic bytes via `file-type` or `sharp` metadata), not just the `Content-Type` header. If the image is not already JPEG or WebP, convert it to JPEG in-process using `sharp` before uploading. Unsupported formats (SVG, PDF, etc.) are rejected with `415 Unsupported Media Type`. This conversion is intentionally kept in the API (not Lambda) so that format rejection happens synchronously and the client gets an immediate error.
- **Resize via Lambda (S3-triggered):** After validation and format normalisation, the API uploads the image to the `raw/` prefix in S3 (`raw/{kind}/{uuid}.jpg`) and immediately returns the predicted processed object **key** (`processed/{uuid}.jpg`) to the client — it does not wait for resizing to complete. A key, not a URL: the client echoes it back on submit, and it is resolved to a URL at read time via `ASSET_BASE_URL`. A Lambda function (defined in `terraform/`, triggered by S3 `ObjectCreated` events on the `raw/` prefix) handles the definitive resize:
  - Product display photos: capped at 1200 px on the longest side.
  - Label images (OCR fallback): capped at 1600 px on the longest side.
  - Output always written as JPEG to `processed/{uuid}.jpg`.
  - The path prefix (`raw/product/` vs `raw/label/`) tells the Lambda which size cap to apply.
  - If the Lambda fails, the raw image remains in S3; a dead-letter queue alerts ops. The `processed/` URL will 404 until the Lambda completes, which is acceptable given this is async background processing.
**Plausibility checks (AI-assisted):**
- Nutritional values within realistic ranges (e.g. calories per 100 g typically 0–900 kcal, protein + fat + carbs ≤ 100 g).
- Barcode format matches expected GS1 structure.
- Name/brand fields are not empty or clearly nonsensical (gibberish detection via LLM).
- Flag (but don't hard-reject) values that are unusual but plausible (e.g. very high fat content for butter/oil).
**Schema changes:**
- Add `status` enum to `Product`: `VERIFIED` (from Open Food Facts cache or peer-approved), `PENDING_REVIEW` (user-submitted, awaiting verification), `REJECTED`.
- Add `submittedByUserId: String?` to `Product` — references the registered user who created the submission.
- Add `plausibilityFlag: Boolean` to `Product` (default `false`) — set when AI considers data unusual but acceptable.
- Add new model `ProductVerification`: `productId`, `userId`, `vote` (`APPROVE | REJECT`), `createdAt` — composite unique key on `(productId, userId)` to prevent duplicate votes. (Keyed on `productId`, not `barcode`, so verifications cascade with the product row.)
**Acceptance Criteria:**
- [x] Anonymous users calling `POST /products` or `POST /products/extract-label` receive `403` (both the text and the image path).
- [x] Images larger than 4 MB are rejected with `413` before any processing occurs.
- [x] Images in unexpected formats are converted to JPEG via `sharp`; unsupported formats return `415`.
- [x] Format detection uses magic bytes, not `Content-Type`. *(`file-type`'s `fileTypeFromBuffer`)*
- [x] After upload, a Lambda automatically resizes images to the appropriate cap and writes to the `processed/` S3 prefix. *(`server/lambda/imageResizer`; wired up in `terraform/lambda.tf` and, locally, by `scripts/localstack-init.sh`)*
- [x] The API returns the predicted `processed/` object key immediately without waiting for the Lambda.
- [x] `POST /products/extract-label` accepts raw OCR text and returns structured nutritional fields. *(T5: hand-rolled regex parser, English + German; the original Claude-based approach was superseded — see implementation plan)*
- [x] `POST /products/extract-label` also accepts a label image as a fallback and runs Google Cloud Vision inference. *(T6; `VISION_MODE=llm` routes to Gemini instead)*
- [x] The text path is used whenever `rawText` is provided; the image path is only invoked when no text is present.
- [x] `POST /products` persists a user-submitted product with `status: PENDING_REVIEW`. *(P5-003/T3)*
- [x] `POST /products/:barcode/verify` casts an `APPROVE` vote from a registered non-submitter; returns `403` if the caller is the submitter. *(P5-003/T7)*
- [x] `DELETE /products/:barcode/verify` casts a `REJECT` vote (non-submitter only); 2 net-rejections flip status to `REJECTED`. *(P5-003/T7 — overloaded REJECT channel, not a retraction)*
- [x] `PENDING_REVIEW` products return `unverified: true` (with `submittedByUserId` and a `submission` block) in the response and are hidden from anonymous users (`404`). *(P5-003/T8 — the anonymous-`404` half is superseded by **P5-007**; the `unverified`/`submission` payload stays as-is.)*

> **Moved out of this ticket (2026-07-29).** A former AC here read *"`PENDING_REVIEW` products show for all users, with banner indicating unverified. Users that are logged in have button to review information."* It directly contradicted the AC above, and honouring it is a behaviour change to already-shipped code rather than an unfinished slice of P5-003. It is now specified in **[TICKET-P5-007]**.
- [x] A migration adds the `status` field with a default of `VERIFIED` for existing Open Food Facts-sourced products. *(P5-003/T1)*

### [TICKET-P5-004] Product Image Plausibility & Abuse Gating
**Goal:** Run an AI plausibility check on uploaded images so the app (1) rejects images that are not the expected subject (a chair, a pet, a selfie) with actionable feedback, (2) reads correct product identity (name/brand/generic name) off the product photo so the submission form pre-fills instead of showing confusingly empty fields, and (3) flags genuinely abusive uploads (sexual / graphic) server-side for moderation. Implementation plan: `docs/P5-005-implementation-plan.md`.
**Where it runs:** Inside `POST /api/products/upload-image`, on the in-memory buffer **before** the S3 write — so a rejected image is never persisted (no orphan objects). Both `kind=product` and `kind=label` uploads are gated.
**Provider / config:** New `imagePlausibilityService.ts` using Gemini multimodal, behind a dedicated `PLAUSIBILITY_MODE` env var (`mock | gemini`, no default — fail-fast). `mock` accepts all (local/test). Independent of `VISION_MODE`. (`tesseract` VISION_MODE was removed in this ticket.)
**Verdict contract:**
- `ok` → upload proceeds. For `product` photos the same call returns front-of-pack `name`/`brand`/`genericName` suggestions; these win those three fields over label OCR on the form (label fills them only if the photo left them blank). Nutrition fields still come from label extraction.
- `not_a_product` / `unusable` → `422 { error: 'image_rejected', reason }` with actionable copy; nothing stored, no record.
- `abuse` → `422` with **generic** copy; a `UserAbuseFlag` row (`userId`, `reason`, `createdAt`) is recorded server-side — count + free-text reason only, no category. The model's specific reason is never returned to the client.
**Client:** Product photo is uploaded at capture time (not at submit) so rejection feedback and identity suggestions arrive before the review step; the submit step reuses the already-uploaded URL.
**Schema:** New `UserAbuseFlag` model (`userId`, `reason?`, `createdAt`); `User.abuseFlags` relation. Deliberately no category enum — we only track the per-user count and a free-text reason. Record-only — a moderation dashboard / auto-ban threshold is a later ticket.
**Acceptance Criteria:**
- [x] A clearly non-product product photo is rejected (`422`) with actionable copy; nothing is written to S3.
- [x] A blurry/unusable photo is rejected (`422`) advising a retake; nothing is written.
- [x] A valid product photo returns `200` with `name`/`brand`/`genericName` suggestions and the `processed/` URL.
- [x] Abusive content on **either** `kind=product` or `kind=label` returns `422` and records a `UserAbuseFlag`; nothing is written to S3.
- [x] Non-abusive rejections do not create a `UserAbuseFlag`.
- [x] `PLAUSIBILITY_MODE` is validated at startup; `gemini` without `GEMINI_API_KEY` throws; an invalid value throws.
- [x] The client pre-fills the form from the upload suggestions (photo wins name/brand/genericName) and surfaces rejection reasons inline with a retake affordance; submit reuses the uploaded URL.
- [x] `tesseract` removed from `VISION_MODE`; no remaining references in code or docs (historical dated plan docs excepted).
- [x] Nutritional-value plausibility (kcal ranges, macro sums) on `POST /products` — still deferred to a follow-up.

### [TICKET-P5-005] Product Editing & Peer-Review of Changes
**Goal:** Allow registered users to propose corrections to existing product data. Changes are not applied immediately — two other registered users must review and confirm the diff before it takes effect. Verified edits are synced back to Open Food Facts.
**Key design decisions (resolved 2026-05-16):**
- **Everyone goes through the proposal flow for VERIFIED products, including the original submitter.** There is no special-case bypass for the user who originally created the product — once peer-verified, every change requires fresh peer review. The PENDING_REVIEW correction path (`PATCH /products/:barcode`) is the *only* shortcut, and it only applies while the product hasn't been verified yet.
- **Ratings persist across edits.** When an edit is APPLIED, the `Product.id` is preserved, so all existing `Rating` rows continue to reference the same product. This is intentional — the same physical product is being described, just with corrected metadata; tasters' opinions remain valid.
- **Track both original author and last modifier.** Keep `Product.submittedByUserId` pointing at whoever originally created the row (it never changes after creation). Add a new `Product.lastModifiedByUserId` that is updated whenever an edit is APPLIED. This gives audit clarity without losing original-author attribution.
- **The "one pending edit per barcode" rule is enforced at the database layer**, not only by an API-level 409. See the partial unique index in the schema section.
- **Ship the full proposal model in one go** — no smaller MVP cut. The `PATCH` reset-and-revote on PENDING_REVIEW is the only lite path; every change to a VERIFIED product goes through the explicit `ProductEdit` proposal.
**Frontend — Edit entry point:**
- On the Product Detail screen, show an **"Edit product"** icon/button for registered users. Hidden entirely for anonymous users (no tooltip, no disabled state — just absent).
- If the product has `status: PENDING_REVIEW`, the button label changes to **"Correct this submission"** to signal the different intent. Tapping it still opens the same edit form pre-filled with current data, but the submit path is different (see backend section below).
- If the product has `status: VERIFIED` but already has a `PENDING` edit, hide the edit button and show a small notice: "An edit is already under review."
- Tapping navigates to `app/(app)/edit-product/[barcode].tsx`, pre-filled with the current product values.
- The edit form is identical in layout to the Add Product screen (P5-002) but all fields start pre-populated. The barcode field is read-only.
- On submit, POST the changed fields to the backend. If the user has not changed anything, the submit button is disabled.
**Frontend — Reviewer diff screen:**
- When a registered user opens a product that has a `PENDING_EDIT`, show a non-intrusive banner: "Someone suggested a change to this product — want to review it?"
- Tapping opens a **diff screen** (`app/(app)/review-edit/[editId].tsx`). For every changed field, render a two-column row: the `originalValues` snapshot on the left (struck through, muted colour) and the `proposedChanges` value on the right (bold, accent colour). Unchanged fields are shown beneath in a collapsed "Unchanged fields" section so the reviewer can verify what was not touched. The `originalValues` come from the `ProductEdit` record — not the live product — so the baseline is always the state at the time the edit was proposed, even if the product has since been corrected via a PENDING_REVIEW reset.
- Three actions:
  - **"Looks correct"** — casts an approval vote.
  - **"Something's wrong"** — casts a rejection vote.
  - **"Dismiss"** — records a server-side `ProductEditDismissal` row (`userId`, `editId`) so the banner stays hidden across devices and reinstalls. Does not count as a vote. The edit remains pending for other users.
- The diff screen is only shown once per edit per user (until dismissed or voted). Users who authored the edit do not see the review banner for their own submission.
- Show the current vote tally (e.g. "1 of 2 approvals needed") to give context, but do not reveal who voted.
**Backend — Endpoints:**
- `PATCH /products/:barcode` (PENDING_REVIEW correction) — accepts a full product payload. Only valid when the product has `status: PENDING_REVIEW`; returns `409` if called on a `VERIFIED` product (use the edit flow instead). On success: updates the `Product` record in-place with the new data, deletes all existing `ProductVerification` rows for this barcode, sets `submittedByUserId` to the calling user, keeps `status: PENDING_REVIEW` so the review cycle restarts from zero. If the correcting user differs from the original submitter, sends an in-app notification to the original submitter: "Your product submission was corrected by another user." Returns the updated product.
- `POST /products/:barcode/edits` — accepts a partial product payload (only changed fields). Only valid when the product has `status: VERIFIED`; returns `409` if a `PENDING` edit already exists for this product. Creates a `ProductEdit` record with `status: PENDING`. Only registered users; returns `403` for anonymous tokens.
- `GET /products/:barcode/edits/pending` — returns the current pending edit for a product (fields: `editId`, `originalValues`, `proposedChanges` as a diff object, vote counts). Used by the client to decide whether to show the review banner and to populate the diff screen.
- `POST /products/edits/:editId/votes` — body `{ vote: "APPROVE" | "REJECT" }`. Records a `ProductEditVote`. Returns `403` if the caller is the edit author. Composite unique key on `(userId, editId)` prevents double-voting.
- `DELETE /products/edits/:editId/votes` — retracts the caller's vote if the edit is still `PENDING`.
**Edit resolution logic (triggered after each new vote):**
- **2 approvals** → apply the proposed changes to the `Product` record, mark edit `status: APPLIED`, enqueue OFF sync for the updated fields (including any new images). Notify the author (in-app).
- **2 rejections** → mark edit `status: REJECTED`, discard proposed changes. Notify the author.
- Tie-breaking: if votes are mixed (e.g. 1 approve + 1 reject), wait for a third voter to reach 2 on either side.
- Edits that receive no votes within **2 years** are automatically expired (`status: EXPIRED`) by a scheduled cleanup job. *(Was 30 days; widened 2026-07-03 for the current user-base size.)*
**OFF sync for edits:**
- Reuses the P6-005 sync infrastructure. On `APPLIED`, enqueue an OFF update for the changed fields only (partial update via the OFF product write API). Image fields are re-uploaded to OFF if they changed.
- Sync is idempotent — uses the barcode as the OFF product key, so repeated syncs update rather than duplicate.
**Schema additions:**
- Add to `Product`: `lastModifiedByUserId: String?` — references the user whose edit was most recently APPLIED. Set by the edit-resolution job at the moment a `ProductEdit` flips to APPLIED. Stays `null` until the first applied edit. `submittedByUserId` is intentionally left untouched on edit so the original-author attribution is preserved permanently.
- New model `ProductEdit`: `id`, `barcode` (FK → Product), `authorUserId`, `originalValues` (JSON — snapshot of the product fields at submission time), `proposedChanges` (JSON — field name → new value), `status` (`PENDING | APPLIED | REJECTED | EXPIRED`), `createdAt`, `expiresAt`. Capturing `originalValues` at submission time ensures the diff screen always shows the correct baseline even if the product record changes later.
- New model `ProductEditVote`: `id`, `editId` (FK → ProductEdit), `userId`, `vote` (`APPROVE | REJECT`), `createdAt`. Composite unique key on `(editId, userId)`.
- New model `ProductEditDismissal`: `id`, `editId` (FK → ProductEdit), `userId`, `createdAt`. Composite unique key on `(editId, userId)`. Used to persist dismissals server-side across devices.
- **DB-level "one pending edit per barcode" constraint.** Add a partial unique index in the migration: `CREATE UNIQUE INDEX one_pending_edit_per_product ON "ProductEdit" ("barcode") WHERE "status" = 'PENDING';`. This is the source of truth — the API's 409 response is a friendly mirror, but the database refuses the second insert even if two requests race. Prisma can declare this via `@@unique` does not support partial conditions directly, so use a raw migration step (`prisma migrate dev` will accept hand-written SQL inside the migration file).
**Scope adjustments (2026-07-03):**
- Expiry window is **2 years** (was 30 days) — chosen for the current user-base size.
- **In-app notifications are deferred** (no notification infrastructure exists yet); `TODO(P5-006-followup)` markers sit at the notification points in `productEditService.ts`.
- **OFF sync enqueueing is deferred to P6-005** entirely (no schema fields yet); a `TODO(P6-005)` marker sits at the apply-resolution point.
**Acceptance Criteria:**
- [x] Registered users see an "Edit product" button on the Product Detail screen; anonymous users do not.
- [x] For `PENDING_REVIEW` products, the button label is "Correct this submission" and submitting calls `PATCH /products/:barcode` (reset path).
- [x] For `VERIFIED` products with a `PENDING` edit, the button is hidden and a notice is shown.
- [x] The edit form is pre-populated with current product values; the barcode field is read-only.
- [x] Submitting unchanged data is blocked client-side (submit button disabled).
- [x] `PATCH /products/:barcode` on a `PENDING_REVIEW` product updates the data in-place, clears existing verifications, reassigns `submittedByUserId`. *(Notifying the original submitter: deferred — no notification infra yet.)*
- [x] `POST /products/:barcode/edits` returns `403` for anonymous users and `409` if a pending edit already exists or the product is `PENDING_REVIEW`.
- [x] A registered non-author user sees the review banner on a product with a pending edit.
- [x] The diff screen clearly shows old vs. new values for every changed field.
- [x] "Looks correct" and "Something's wrong" record votes; "Dismiss" records a server-side dismissal and hides the banner across all devices for that user.
- [x] A user cannot vote on their own edit (`403`).
- [x] A user cannot vote twice on the same edit (duplicate vote returns `409`).
- [x] 2 approvals apply the edit. *(Author notification + OFF sync enqueue: deferred, see scope adjustments.)*
- [x] 2 rejections discard the edit. *(Author notification: deferred.)*
- [x] Mixed votes (1–1) wait for a third voter rather than resolving early.
- [x] Pending edits with no votes after **2 years** are expired by a daily in-process cleanup job.
- [x] The original submitter of a VERIFIED product must use the same proposal flow as any other user — no bypass path exists.
- [x] When an edit is APPLIED, the existing `Rating` rows on the product remain attached and unchanged.
- [x] When an edit is APPLIED, `Product.lastModifiedByUserId` is set to the edit's `authorUserId`; `Product.submittedByUserId` is unchanged.
- [x] Attempting to create a second `PENDING` `ProductEdit` for the same barcode fails at the database level (partial unique index violation), not only at the API layer.

### [TICKET-P5-006] FE Fixes — Eliminate Marginal Scroll
**Goal:** When a screen overflows the viewport by only a small amount (~20 px), tighten vertical spacing so the content fits instead of leaving the user with a page that scrolls almost imperceptibly. A screen that "nearly fits" reads as broken: the scroll indicator flashes, the content rubber-bands, and there is nothing meaningful below the fold.

**Affected screens** (every current `ScrollView` host): `app/(app)/product/[barcode].tsx`, `app/(app)/add-product.tsx`, `app/(app)/edit-product/[barcode].tsx`, `app/(app)/review-product/[barcode].tsx`, `app/(app)/review-edit/[editId].tsx`, `app/(tabs)/index.tsx`, `app/(tabs)/profile.tsx`. Each currently hard-codes its vertical padding (e.g. `scrollContent: { paddingBottom: 40 }` at `product/[barcode].tsx:730`), so nothing adapts to viewport height.

**Approach — measure, then compact:**
- New hook `hooks/use-fit-to-screen.ts`. It takes the `ScrollView`'s `onLayout` height (viewport) and `onContentSizeChange` height (content) and returns `{ compact: boolean }`.
- `compact` is `true` only when `0 < overflow <= COMPACT_MAX_OVERFLOW` (default **32 px**, exported as a named constant). Above that, the screen genuinely has more content than fits and must scroll normally — leave it alone.
- Screens consume `compact` to swap a small set of **vertical spacing tokens** (section gaps, card padding, `paddingBottom`) for tightened values. Define these as a `SPACING` / `SPACING_COMPACT` pair rather than scattering conditionals through each stylesheet.

**The trap this must not fall into — oscillation.** Compacting removes the overflow, which makes the hook report "fits", which un-compacts, which re-introduces the overflow. The hook must **latch**: once `compact` is `true` it stays true, and only reverts when the *uncompacted* content would fit with at least 8 px of slack. Track the last measured uncompacted content height and compare against that, never against the compacted measurement. Any implementation that simply re-evaluates the current measurement each render will flicker.

**Accessibility guardrails (non-negotiable):**
- Never scale font sizes — only margins, padding, and gaps.
- Never shrink an interactive element below a 44×44 px touch target.
- Skip compaction entirely when `PixelRatio.getFontScale() > 1.3`. A user who has asked for large text is better served by scrolling than by cramped or clipped content.

**Complementary cheap fix (do this regardless):** set `alwaysBounceVertical={false}` and, on Android, `overScrollMode="never"` on these `ScrollView`s so a barely-overflowing screen does not rubber-band. This alone removes much of the "feels broken" sensation and is worth landing even if the measurement work is deferred.

**Out of scope:** any change to horizontal layout, font scaling, or the parallax header in `components/parallax-scroll-view.tsx` (its scroll is intentional).

**Acceptance Criteria:**
- [x] A screen overflowing by ≤ 32 px renders without scrolling, with vertical spacing tightened.
- [x] A screen overflowing by more than 32 px scrolls normally, with no spacing change.
- [x] A screen that already fits is visually unchanged. *(Base stylesheets are untouched; compaction lives in a separate `compactStyles` sheet applied only when `compact` is true.)*
- [x] Compaction does not oscillate: once applied it holds, and re-measurement on rotation or content change does not produce visible flicker.
- [x] No font size changes as a result of compaction.
- [x] No interactive element falls below a 44×44 px touch target when compacted. *(Structural: compact overrides never touch the padding inside a pressable — only container padding/gaps and the margins around controls.)*
- [x] With the OS font scale above 1.3, compaction is skipped and the screen scrolls normally.
- [x] `alwaysBounceVertical={false}` (and `overScrollMode="never"` on Android) is applied to the listed screens.

### [TICKET-P5-007] Anonymous Visibility of Pending Products
**Goal:** Let anonymous users see `PENDING_REVIEW` products instead of hitting a "Product not found" dead end. They get the same "Needs review" banner registered users get, so they understand *why* the data may be rough — but they cannot vote. In place of the review action they see a note telling them to log in.
**Supersedes:** the visibility rule in P5-003 that returns `404` to anonymous callers for `PENDING_REVIEW` products.
**Rationale:** the `404` was chosen so unverified, user-supplied content was only ever shown to accountable (registered) users. In practice it produces a worse failure than the problem it avoids: an anonymous user who scans a barcode a neighbour just submitted is told the product does not exist, and the app offers them nothing. Showing the product behind an explicit "unverified" banner is honest about the data quality while keeping every write path registered-only, which is where the abuse risk actually lives.

**Backend — `GET /products/:barcode`:**
- Drop the anonymous `PENDING_REVIEW` → `404` branch in `productController.getProductByBarcode`. Anonymous callers receive the product with `unverified: true` and the same `submission` block registered users get.
- **Do not** include `submittedByUserId` in responses to anonymous callers. Registered clients need it for the "don't show me a banner for my own submission" check; anonymous users cannot submit, so the field has no purpose for them and omitting it avoids handing a user UUID to an unauthenticated session (see `docs/architecture/data.md` §5.4 on that linkage).
- No change to any write path. `POST`/`DELETE /products/:barcode/verify` keep `requireRegistered`, so an anonymous token still gets `403`. The client-side gate below is UX, not the security boundary.
- `REJECTED` products remain invisible to everyone — this ticket only changes `PENDING_REVIEW`.

**Frontend — Product Detail screen (`app/(app)/product/[barcode].tsx`):**
- The "Needs review" banner currently renders only when `product.unverified && !isAnonymous && product.submittedByUserId !== userId`. Drop the `!isAnonymous` condition so anonymous users see it too.
- For anonymous users the banner is **informational, not interactive**: it must not be a `TouchableOpacity`, must not navigate to `app/(app)/review-product/[barcode].tsx`, and must carry a third line of copy — "Log in to review this product." — in place of the tap affordance.
- Keep the banner copy otherwise identical ("Needs review" / "This product was added by a user — does it look correct?") so both audiences read the same explanation of the product's state.
- Registered-user behaviour is unchanged, including the rule that submitters do not see the banner for their own submission.
- Out of scope: making the anonymous note tappable. The P5-001 `returnTo` deep-link pattern is available if we later want it to route into signup and return here, but this ticket ships a plain note.

**Frontend — Reviewer screen (`app/(app)/review-product/[barcode].tsx`):**
- Unchanged. It already refuses to render for `!session || isAnonymous`; that guard stays as defence-in-depth for deep links.

**Acceptance Criteria:**
- [x] `GET /products/:barcode` returns a `PENDING_REVIEW` product to an anonymous caller with `unverified: true` and the `submission` block, instead of `404`.
- [x] That response omits `submittedByUserId`; the registered-user response still includes it.
- [x] `REJECTED` products still return `404` for every caller. *(This was **not** the shipped behaviour — `getProductByBarcode` returned `REJECTED` products to everyone with `unverified: true`; only `PENDING_REVIEW` was gated. The `404` branch was added here to make the invariant real. Nothing in the app consumed a `REJECTED` product, and the `404` is what routes a second submitter into the documented "REJECTED / different user → UPDATE in place" resubmission path.)*
- [x] An anonymous user viewing a `PENDING_REVIEW` product sees the "Needs review" banner with the same title and explanation a registered user sees.
- [x] The anonymous banner additionally shows "Log in to review this product." and is not tappable — no navigation to the reviewer screen occurs on press. *(Rendered as a `View`, not a `TouchableOpacity`.)*
- [x] A registered non-submitter still sees the tappable banner and can still open the reviewer screen and vote.
- [x] A registered submitter still sees no banner for their own submission.
- [x] `POST`/`DELETE /products/:barcode/verify` still return `403` for anonymous tokens. *(Unchanged; covered by `verifyProduct.test.ts`.)*

**Side effect to confirm before building:** `POST /ratings` is guarded by `requireAuth` only, so anonymous users can already rate anything they can see. Making pending products visible therefore also makes them *ratable* by anonymous users — ratings attached to data that has not passed peer review yet. This ticket assumes that is acceptable (the rating survives whatever the product's metadata settles on, and the `Product.id` is preserved through both the P5-005 edit path and the `PATCH` reset path). If it is not, the fix is a `requireRegistered` — or a status check — on the rating path, and it should be its own ticket.

## Phase 6: Social

**Build order (2026-07-30, amended 2026-10-25).** Ticket numbers are historical; the dependency order is
**P6-006 → P6-009 → P6-001 → P6-003 → P6-008 slice B → (P6-007 + P6-008 slice A) → P6-002 → P6-004 → P6-005**.

Worth knowing before implementation starts:

- **Done (2026-12-24):** `GET /api/ratings/product/:productId`, which handed every rater's id, username and avatar to any
  authenticated caller, was removed ahead of P6-002. Nothing in the app called it.
- The seed category list is the thing I'd most expect to be wrong, and P6-003 is now built so being wrong is cheap: custom names are queryable across users, so seed promotion is a report rather than a guess. My suggestion stands — don't tune the list before
  there's real usage.

- **P6-006 first** because it is small and fixes a live dead end: the only route into the Add Product flow
  today is the 404 branch of a *successfully scanned* barcode, so a damaged label or an unsupported symbology
  leaves the user with nowhere to go.
- **P6-009 before P6-001** (ADR 0006): the product model split moves nutrition into `PackagedProduct`
  and re-keys every product route by `Product.id`. Every later ticket adds packaged-only columns
  (allergens, OFF sync) or new product routes, so the split never gets cheaper than it is now.
- **P6-003 before P6-002** because the per-group "share only these categories" policy selects over the
  user's own category rows, which do not exist until then. Categories are also the phase's cheapest source
  of product feedback — see the learning loop in P6-003.
- **P6-008 slice B before P6-007** (revised 2026-10-25). Custom products are public, and the only thing
  standing between a public, name-identified catalogue and a pile of duplicate "Negroni" rows is
  search-before-create, which is built on the global search endpoint.
- **P6-007 and P6-008 slice A ship together.** A custom product has no physical handle: once it falls off
  the recents list, searching your own ratings by name is how you get back to it. A barcoded product can
  always be re-found by scanning.
- P6-007 no longer depends on P6-002. Custom products are visible because they are public, not because a
  rating was shared.
- P6-004 is a presentation layer over the aggregate endpoint that P6-002 introduces.
- P6-005 (OFF sync) is independent of everything else and can slip.

**Cross-cutting decisions for this phase:**
- **Products are keyed by `Product.id` from P6-009 on** (ADR 0006). Wherever a later ticket in this
  phase writes `/api/products/:barcode/...`, read `/api/products/:productId/...`. A GTIN is only ever
  resolved through `GET /api/products/gtin/:gtin`. Label data (nutrition, ingredients, allergens, OFF
  sync state) lives on `PackagedProduct`, never on `Product`. Every product read goes through the
  `productVisibility` helper.
- **There is one public catalogue** (revised 2026-10-25). Custom products (P6-007) are public, peer
  reviewed and editable exactly like barcoded ones. The only private things in the app are a user's
  categories (P6-003) and, through P6-002, who can see whose ratings.
- **Social features are registered-only.** Every group route sits behind `requireRegistered`, matching
  every other contribution gate. Anonymous users see a sign-up prompt where the group UI would be.
  Allergens (P6-001) and categories (P6-003) are *read* features and stay visible to anonymous users;
  only the write paths (submitting/editing a product, setting a personal allergen list) are gated.
- **Identity becomes visible for the first time.** `User.username` exists in the schema but is never
  written by the client today. Groups display member names, so P6-002 introduces the display-name flow.
  Names are visible to fellow group members only — never in a global context.
- **Aggregates outside a group are anonymous.** A product's global average is a number and a count,
  never a list of who rated what. `GET /api/ratings/product/:productId`, which returned every rating
  row with the author's `id`/`username`/`avatar` to any authenticated caller, has been removed
  (2026-12-24). P6-002 adds a scoped summary endpoint.
- **Offline posture.** Group reads (my groups, group detail, product rating summary) join the Phase 8
  stale-while-revalidate caches. Group *writes* — create, join, leave, share toggles — are online-only,
  same reasoning as P8-004: they depend on server state that is invisible offline (code validity,
  member caps, membership).

### [TICKET-P6-001] Allergen Information
**Goal:** Record allergen information on products, and warn a user when a product contains something on
their personal allergen list. This is the first feature where wrong data has a physical consequence, so
the ticket is deliberately conservative: it distinguishes "no allergens declared" from "nobody has said",
never claims authority, and always tells the user to check the packaging.

**Canonical list:** the EU 14 major allergens, as a Prisma enum so the DB rejects anything else:
`GLUTEN`, `CRUSTACEANS`, `EGGS`, `FISH`, `PEANUTS`, `SOYBEANS`, `MILK`, `NUTS`, `CELERY`, `MUSTARD`,
`SESAME`, `SULPHITES`, `LUPIN`, `MOLLUSCS`. Labels and per-locale synonyms live in one shared constant
(`server/src/constants/allergens.ts`, mirrored in `bread-sheet-app/features/products/allergens.ts`).
No free-text allergens — an open vocabulary cannot be matched against a watchlist reliably.

**Schema additions to `PackagedProduct`** (ADR 0006, built in P6-009; never on `Product`):
- `allergens Allergen[]` — declared contents ("Contains: milk, gluten").
- `traces Allergen[]` — "may contain" / cross-contamination warnings.
- `allergensDeclared Boolean @default(false)` — flips to `true` the moment a human (submitter or editor)
  or a trusted OFF import has explicitly stated the list, *including* stating that there are none.
  Without this flag an empty array is ambiguous, and the ambiguity would be resolved on screen as the
  reassuring reading ("no allergens") — exactly the wrong default for this data.

**Where the data comes from:**
1. **Open Food Facts import** — map `allergens_tags` / `traces_tags` (`en:milk`, `en:gluten`) onto the
   enum; unmapped tags are dropped, not guessed. A non-empty OFF `allergens_tags` sets
   `allergensDeclared: true`.
2. **Label extraction** (`labelExtractionService.ts`) — detect allergens by matching the EN+DE synonym
   dictionary against the parsed ingredients text, and traces from the "may contain" / "kann Spuren von
   … enthalten" tail. Results are **suggestions only**: they pre-fill chips in the form and do not set
   `allergensDeclared` on their own. Extraction runs on client-supplied text, so it is bound by the
   project's regex convention — dictionary alternation with no ambiguous quantifiers, and the existing
   controller-level input cap.
3. **The user**, in the Add Product and Edit Product forms — the only path that can set
   `allergensDeclared: true` from within the app.
- No provenance field. Allergens are ordinary product fields and inherit the P5-005 peer-review
  machinery: a correction to a `VERIFIED` product's allergen list needs two approvals like any other.

**Custom items (P6-007) have no allergen data, by design.** Nobody knows the exact ingredients a bar or
restaurant used, so any allergen list on a cocktail would be a guess. A custom item has no
`PackagedProduct` row, so it can't hold allergens. The product screen renders **no allergen section at
all** for it (not even "No allergen information yet", which invites an edit that can't be made
honestly), and the watchlist check never evaluates it.

**Backfill for already-cached products.** The OFF payload is not persisted and cached products are never
re-fetched, so existing rows cannot be filled from local data. Add a maintenance script
`server/scripts/backfill-off-metadata.ts` that walks OFF-sourced products, re-fetches each barcode
(rate-limited to OFF's budget, resumable via a cursor, idempotent) and fills `allergens`, `traces`,
`allergensDeclared` — and, once P6-003 lands, `Product.suggestedCategory` in the same pass. It never
overwrites a user-supplied value.

**Frontend — product detail (`app/(app)/product/[barcode].tsx`):**
- An **Allergens** section below nutrition: `allergens` as solid chips, `traces` as muted chips prefixed
  "May contain". When `allergensDeclared` is false, render "No allergen information yet" plus the edit
  affordance — never "contains no allergens".
- A **watchlist warning card above the fold** (above the rating control, below the product header) when
  the user's watchlist intersects `allergens`: high-contrast, icon + "Contains milk — on your allergen
  list". A softer variant for a `traces`-only hit ("May contain nuts"). The card is informational; it
  never blocks rating.
- A standing disclaimer line in the allergens section: allergen data is community- and OFF-sourced and
  may be wrong or out of date — always check the packaging.

**Frontend — personal watchlist:**
- Profile tab → "My allergens", a multi-select over the 14. Stored server-side on
  `User.allergenWatchlist Allergen[]` so it follows the account across devices, and mirrored into the
  Phase 8 cache so the warning card renders offline.
- Endpoints: `GET /api/users/me/allergens`, `PUT /api/users/me/allergens { allergens: Allergen[] }`
  (`requireRegistered` — an anonymous session has nowhere durable to keep this).

**Forms:** the Add Product and Edit Product screens get an allergen chip picker (contains / may-contain /
neither, per allergen) and a "no allergens in this product" explicit affirmation that sets
`allergensDeclared` without listing anything. The P5-005 diff screen renders array fields as
added/removed chips rather than old-value/new-value text.

**Acceptance Criteria:**
- [ ] `PackagedProduct` carries `allergens`, `traces`, and `allergensDeclared`; the enum is the EU 14.
- [ ] A custom item (`kind: CUSTOM`) renders no allergen section and never triggers the watchlist card.
- [ ] OFF-sourced products import `allergens_tags`/`traces_tags`; unmapped tags are dropped, not guessed.
- [ ] Label extraction returns allergen and trace suggestions from ingredients text (EN + DE) and does
      not set `allergensDeclared`.
- [ ] The extraction regexes have no adjacent quantifiers matching the same character, and a timing
      regression test covers the allergen dictionary path.
- [ ] A product with no allergen information shows "No allergen information yet" — never "no allergens".
- [ ] A user can affirm "no allergens in this product", which sets `allergensDeclared` with empty arrays
      and renders as "No allergens declared".
- [ ] The product screen lists allergens and traces distinctly, with the check-the-packaging disclaimer.
- [ ] A user can set a personal allergen watchlist from the profile tab; it persists across devices.
- [ ] A product whose allergens intersect the watchlist shows a warning card above the rating control;
      a traces-only intersection shows the softer variant.
- [ ] The warning card renders offline from cached product + cached watchlist data.
- [ ] Allergen changes to a `VERIFIED` product go through the P5-005 edit flow, and the diff screen shows
      them as added/removed chips.
- [ ] Anonymous users can read allergen data; setting a watchlist returns `403`.
- [ ] The OFF backfill script is idempotent, resumable, rate-limited, and never overwrites a user-supplied
      value.

### [TICKET-P6-002] Group Management
**Goal:** Enable private sharing contexts — a household compares its ratings of everyday food while each
member keeps their own opinion, and nothing is shared outside the group unless the owner shares it.
**Depends on:** P6-003 (the category-scoped share policy needs the taxonomy).

**Slices** (2026-12-24, one PR each; a box is ticked by the slice that completes it):
- **A — membership, server:** schema for groups and roles, `requireGroupMember` / `requireGroupAdmin`, all
  `/api/groups` endpoints except shares and activity, `PATCH /api/users/me` for the display name.
- **B — membership, app:** the Explore tab becomes Groups: list, create, join by code, members and admin
  actions, display-name prompt, offline reads.
- **C — sharing, server:** `RatingShare`, `autoShare` and its settings, bulk share/unshare, activity, and
  `GET /api/products/:productId/ratings/summary`.
- **D — sharing, app:** share choice when joining and rating, "My sharing" and Activity tabs, group card on
  the product screen.

**Group identity & lifecycle:**
- Name 1–40 chars. Creator becomes `ADMIN`; `Group.createdByUserId` and `createdAt` are recorded.
- **Invite code:** 8 characters from a 30-symbol unambiguous alphabet (`A`–`Z` and `2`–`9` without `I`, `L`,
  `O`, `U`), uppercase, `@unique`, generated with a collision retry. Regenerating invalidates the
  previous code immediately. Codes do not expire. Join attempts are rate-limited per user.
- Only `ADMIN`s can see the invite code, rename the group, kick members, change roles, regenerate the
  code, or delete the group. Deleting a group cascades memberships and shares; the ratings themselves are
  untouched — they were always the member's own rows.
- **Limits:** 20 groups per user, 100 members per group. Both are configurable constants; exceeding them
  returns `409` with copy naming the limit.
- **Display name:** creating or joining requires `User.username` (2–30 chars). If it is unset, the flow
  prompts for it first and `PATCH /api/users/me` stores it. Names are only ever returned to fellow
  members of a group the caller belongs to.
- The last `ADMIN` of a group with other members cannot leave until they promote someone (`409`); the
  last member leaving deletes the group.

**Sharing model — one source of truth.** A group can see a rating **iff** a `RatingShare(ratingId,
groupId)` row exists. Everything else is a way of creating or removing those rows.
- `GroupMember.autoShare` (`NONE | ALL | CATEGORIES`) + `GroupMember.autoShareCategories String[]`
  is a rule for **future** ratings only, evaluated when a rating is created or updated. It is chosen at
  join time (and at create time by the founder) and editable later. The category list holds the *member's
  own* `UserCategory` ids (P6-003) — the policy is a statement about the sharer's labels, not a shared
  vocabulary. A category the member later deletes drops out of the policy silently.
- **Changing `autoShare` never retroactively adds or removes shares.** Keeping "what happens next" and
  "what is already shared" separate is what makes the model explainable in one sentence; a live rule would
  mean a policy edit silently retracting a rating a member deliberately shared, or resurrecting one they
  deliberately pulled.
- Retroactive sharing is explicit: the group detail screen has a **"My shared ratings"** tab listing the
  caller's ratings with per-rating toggles, plus bulk actions ("share all", "share all wine").
- Rating-time affordance: the rating control shows a compact "Shared with: Household, Office" line with
  the auto-share outcome pre-applied and a tap target to change it for this rating only. This is the
  "always for group or private" default from the original note, expressed per group.
- Updating a rating keeps its shares (the group sees the new score). Deleting a rating cascades its shares.
- **Leaving a group deletes the caller's `RatingShare` rows for it.** Rejoining starts from nothing shared.

**Aggregation & display rules:**
- New endpoint `GET /api/products/:productId/ratings/summary` — the single read path for "how is this product
  rated", consumed by the product screen and by P6-004:
  ```json
  {
    "mine": { "taste": 7.5, "comment": "string | null", "updatedAt": "iso" } ,
    "global": { "average": 6.5, "count": 42 },
    "groups": [
      { "id": "uuid", "name": "Household", "average": 7.0, "count": 3,
        "top": { "taste": 9, "userId": "uuid", "username": "Jano" } }
    ]
  }
  ```
- `groups` contains only groups the caller belongs to, and each aggregate counts only ratings shared into
  that group. The caller's own rating counts toward a group's aggregate only if they shared it there.
- **`top` is omitted when it would tell the reader nothing** — when `count < 2`, or when the top score
  equals the group average (every member rated the same). This is the "if the same, don't show highest
  vote" rule from the original note.
- `global` is an anonymous average over **all** ratings of the product, with no names and no per-user rows
  (**confirmed 2026-07-30**). It is not filtered by sharing: sharing controls attribution, and an average
  over 42 people attributes nothing. `count` is suppressed below 3 ratings so a small `global` can't be
  differenced against a group aggregate to re-identify someone. Names appear inside a group or nowhere —
  treat that as an invariant of the phase, not a per-endpoint choice.
- **Already removed (2026-12-24):** `GET /api/ratings/product/:productId` and its Bruno request, ahead of this
  ticket. This ticket adds the Bruno request for the summary endpoint.

**Endpoints** (all `requireAuth` + `requireRegistered`):

| Method | Path | Guard | Notes |
|---|---|---|---|
| `POST` | `/api/groups` | — | `{ name, autoShare?, autoShareCategories? }` → `201 { group, code }` |
| `GET` | `/api/groups` | — | my groups + `memberCount`, `myRole`, my share settings |
| `GET` | `/api/groups/:id` | member | members, my share settings; `code` only for `ADMIN` |
| `PATCH` | `/api/groups/:id` | admin | rename |
| `DELETE` | `/api/groups/:id` | admin | cascades memberships + shares |
| `POST` | `/api/groups/join` | — | `{ code }`; `404` unknown, `409` already a member, `409` group full |
| `DELETE` | `/api/groups/:id/members/me` | member | leave; `409` if last admin with members remaining |
| `DELETE` | `/api/groups/:id/members/:userId` | admin | kick; cannot target self |
| `PATCH` | `/api/groups/:id/members/:userId` | admin | role change |
| `POST` | `/api/groups/:id/code/regenerate` | admin | old code dies immediately |
| `PATCH` | `/api/groups/:id/share-settings` | member | `autoShare` + `autoShareCategories` |
| `PUT` | `/api/groups/:id/shares` | member | bulk: `{ mode: 'ALL' \| 'CATEGORIES' \| 'SELECTED', categories?, ratingIds? }` |
| `DELETE` | `/api/groups/:id/shares/:ratingId` | member | unshare one of my ratings |
| `GET` | `/api/groups/:id/activity` | member | ratings shared into the group, newest first, cursor-paginated |
| `GET` | `/api/products/:productId/ratings/summary` | — | see above |

- **Middleware pulled forward from P7-002:** `requireGroupMember` and `requireGroupAdmin` are built here,
  as composable router-level guards, because groups are unusable without them. P7-002 keeps the
  user-resource and rating-ownership scope (`requireSelf`) and inherits these two.

**Frontend:**
- The placeholder **Explore** tab (still the Expo starter template) becomes **Groups**:
  - *Group list* — my groups with member count and role, "Create group" and "Join with code" actions.
  - *Group detail* (`app/(app)/group/[id].tsx`) with three tabs: **Activity** (recent ratings shared into
    the group: product thumbnail, member name, score), **Members** (list, role, admin actions, invite code
    + share sheet for admins), **My sharing** (auto-share policy + per-rating toggles and bulk actions).
  - Anonymous users see the sign-up prompt in place of the list, reusing the P5-001 `returnTo` pattern.
- Product screen: a **group summary card** — one row per group with average, count, and the top rating
  with the member's name when the rule above says to show it; a global row underneath. Full presentation
  treatment is P6-004.
- Offline: group list, group detail and the per-product summary are `useCachedResource` reads with the
  standard offline banner. Create/join/leave/share are online-only — they surface `OFFLINE_MESSAGE` via
  `formatApiError` rather than queueing.

**Schema additions:**
- `Group`: `createdByUserId String?`, `createdAt DateTime @default(now())`.
- `GroupMember`: `joinedAt DateTime @default(now())`, `autoShare GroupAutoShare @default(NONE)`,
  `autoShareCategories String[]`. Also promote `role String` to an enum `GroupRole { ADMIN MEMBER }` —
  it is documented as an enum in a comment today and validated nowhere.
- New model `RatingShare`: `id`, `ratingId` (FK → Rating, cascade), `groupId` (FK → Group, cascade),
  `createdAt`, `@@unique([ratingId, groupId])`, `@@index([groupId])`.
- New enum `GroupAutoShare { NONE ALL CATEGORIES }`.
- `User.username` gains a length constraint at the API layer (2–30) — not `@unique`; two households may
  legitimately contain a "Mum".

**Acceptance Criteria:**
- [x] A registered user can create a group and gets an 8-character invite code from the unambiguous
      alphabet; the creator is `ADMIN`.
- [x] Another user can join with the code. An unknown code returns `404`, a second join `409`, and a full
      group `409` naming the limit.
- [x] Creating or joining without a display name prompts for one first and stores it on `User.username`.
- [x] Regenerating the code invalidates the previous one immediately.
- [x] Only admins see the invite code, rename, kick, change roles, regenerate, or delete.
- [x] The last admin of a group with other members cannot leave until they promote someone (`409`); the
      last member leaving deletes the group.
- [x] Anonymous tokens receive `403` from every group endpoint.
- [x] A non-member receives `403` (not `404`) from every endpoint of a group they do not belong to.
- [ ] `autoShare = ALL` shares each new rating with that group; `NONE` shares none; `CATEGORIES` shares
      only ratings of products in the selected categories.
- [ ] Changing `autoShare` leaves existing shares untouched — nothing is retroactively added or removed.
- [ ] A member can retroactively share and unshare individual ratings, and bulk-share all ratings or all
      ratings in chosen categories.
- [ ] Updating a shared rating keeps it shared and the group aggregate reflects the new score.
- [ ] Leaving a group removes that group's shares for the leaving member; rejoining starts with nothing
      shared.
- [ ] A group aggregate counts only ratings shared into that group — an unshared rating is invisible to it.
- [ ] `top` is present only when the group has ≥ 2 ratings and the top score differs from the average.
- [ ] `global` returns an average with no names or per-user rows, and suppresses `count` below 3 ratings.
- [ ] `GET /api/ratings/product/:productId` no longer exists; no endpoint returns another user's identity
      alongside their rating outside a shared group context.
- [x] `requireGroupMember` and `requireGroupAdmin` are composable router-level middleware, not inline
      controller checks, and are covered by integration tests.
- [x] Group reads render from cache offline with the offline indicator; group writes report being offline
      and are not queued.

### [TICKET-P6-003] Categories — User-Owned Labels for Organising Ratings
**Goal:** Let a user organise *their own* ratings by kind of thing — "which wine was good", "which cigars",
"which cocktails did we like" — so the rating screens are navigable once the history grows past a screenful.

**Design stance (revised 2026-07-30): a category is a label the user owns, not a fact about the product.**
The earlier draft of this ticket made `Product.category` the canonical field, peer-reviewed through the
P5-005 edit flow. That is the wrong shape for this problem:
- **The purpose is personal organisation.** The user's question is "what did *I* like", so the axis they
  browse by should be theirs. A household that files rosé under "wine" and a user who files it under
  "summer drinks" are both right about their own history.
- **The taxonomy is unknown and will move.** We do not yet know which categories people want; that only
  emerges from use. A user-owned label can be created, renamed and merged at will. A canonical product
  field cannot: every change to a `VERIFIED` product needs two approvals, so a disputed category would
  consume peer-review capacity that exists to protect nutrition and allergen data, and each taxonomy
  revision would need a migration.
- **It keeps categories out of the review machinery entirely.** Nobody should have to get two strangers to
  agree before they can find their wine.
- **It survives the barcode-less case.** People want to track things with no barcode (cocktails being the
  concrete example that prompted this). A label hanging off the *rating* keeps working when there is no
  product row to hang it off; a canonical product field would need the barcode-less item model to exist
  first. Building that model is still out of scope here (see *Non-barcode items* below) — this ticket only
  commits to not blocking it.

**Two distinct concepts, deliberately not merged:**

| | `UserCategory` + `Rating.categoryId` | `Product.suggestedCategory` |
|---|---|---|
| Owner | The user | Machine-derived |
| Answers | "How do *I* file this?" | "What is this, probably?" |
| Authority | Authoritative for that user's own views | A suggestion; never shown as fact |
| Peer review | None | None — it is not a claim, so there is nothing to review |
| Used by | Home-tab filter, per-user counts, the P6-002 share policy | Pre-selecting the picker; cross-user views (group activity filter, future search facets) where members must share a vocabulary |
| Changing it | Free, instant, no migration | Recomputable at any time; no user-visible history |

The rule: **anything one user sees about their own ratings uses their label; anything several users see at
once uses the suggestion.** That avoids a group activity list where the same bottle appears under three
different names, without forcing anyone onto a shared vocabulary for their own history.

**Suggestions (this is where the "give suggestions" requirement lands):**
- `Product.suggestedCategory String?`, filled from, in priority order:
  1. the Open Food Facts `categories_tags` mapping (an ordered rule list, first match wins);
  2. the product-photo plausibility call (`imagePlausibilityService.ts`), which already returns
     `name`/`brand`/`genericName` for `kind=product` and gains a `category` field in the same request —
     no extra call, no extra cost;
  3. otherwise `null`. Never guessed from the product name alone.
- The picker pre-selects the suggestion **mapped onto the user's own categories**: if the suggestion is
  `wine` and the user already has a "Wine" category, that is pre-selected; if they do not, the seed label
  is offered as a one-tap create.
- Ranking below the pre-selection is the user's own most-used categories first — after a few weeks the
  picker is mostly a one-tap confirmation.
- The suggestion is never displayed as the product's category on the detail screen. It exists to save taps.

**Seed labels — a starting point, explicitly expected to churn.** A curated list ships in a shared constant
(`server/src/constants/categorySeeds.ts`, mirrored client-side) purely as the initial contents of the
picker. Nothing is written per user until they pick one (find-or-create on the user's own list), so a user
who only rates chocolate never carries 24 unused rows or 24 filter chips.

Initial seeds (food and non-food, since rating cigars, wine and cocktails is an explicit goal): `wine`,
`beer`, `spirits`, `cocktails`, `cigars`, `coffee`, `tea`, `soft-drinks`, `water`, `bread-bakery`, `dairy`,
`cheese`, `chocolate`, `sweets`, `snacks`, `cereals`, `meat`, `fish-seafood`, `fruit-vegetables`,
`ready-meals`, `sauces-condiments`, `supplements`, `baby-food`.
There is no `other` seed — "uncategorised" is the absence of a category, and a second way to say the same
thing would split the same ratings across two chips.

**Custom categories are in scope from day one.** They are the mechanism that answers "which categories
actually make sense": we cannot design the taxonomy up front, so we ship a cheap way for users to name
what they need and then observe it.
- Created inline from the picker ("+ New category"), name 1–24 chars, max 40 per user.
- **Fragmentation guards**, or the data becomes unusable for learning: slugify + case-fold before storing,
  and before creating, near-match the input against the user's existing categories and the seed list
  (normalised edit distance) and offer "Did you mean *Wine*?" as the first option. Rejecting the suggestion
  still creates the new one — this is a nudge, not a gate.
- Rename is free and retroactive (the label lives in one row).
- Merge (`POST /api/users/me/categories/:id/merge { intoId }`) reassigns the source category's ratings and
  deletes the source — the escape hatch for a user who has fragmented their own list.
- Delete leaves the ratings intact and uncategorised; it never deletes ratings. Confirmation copy says so.

**The learning loop (why this shape was chosen):** custom category names are queryable across users, so
"what do people actually create" is a report, not a guess. A name that shows up repeatedly gets promoted
into the seed list; existing user rows keep working because a seed and a custom category are the same kind
of row, distinguished only by `isSeed`. A seed that nobody picks gets dropped from the constant with no
migration and no effect on users who already materialised it. Revisit the seed list once there is real
usage; do not tune it before then.

**Frontend:**
- **Rating screen** — a category row beneath the taste control: the pre-selected suggestion as a chip, tap
  to open the picker (own categories, most-used first; then unused seeds; then "+ New category"). Skipping
  is always allowed; a rating with no category is normal, not an error state.
- **Home tab** — a horizontal chip row above "My Ratings": "All", then one chip per category the user
  actually has ratings in with its count, then "Uncategorised" when any exist. Filtering is client-side
  over the already-cached ratings list, so it costs no request and works offline. The selected chip
  persists across restarts in the offline store (it is a view preference).
- **Product detail** — no category chip. The user's own label for a product is visible where their rating
  is; the machine suggestion is not worth screen space and would read as authoritative.
- **Manage categories** — a profile-tab screen listing the user's categories with rating counts, supporting
  rename, merge and delete.
- **Optional follow-up slice (do not block this ticket):** a "tidy up" affordance on the Home tab that
  walks uncategorised ratings with the suggestion pre-selected, one tap each. Worth building only once
  there are enough uncategorised ratings to make it feel necessary.

**Backend:**

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/users/me/categories` | my categories + rating counts; seeds I have not used are not included |
| `POST` | `/api/users/me/categories` | `{ name }` or `{ seedSlug }` — find-or-create, returns the existing row if the slug already exists |
| `PATCH` | `/api/users/me/categories/:id` | rename |
| `DELETE` | `/api/users/me/categories/:id` | ratings survive, uncategorised |
| `POST` | `/api/users/me/categories/:id/merge` | `{ intoId }` — reassign then delete the source |

- `POST /api/ratings` and the rating update path accept an optional `categoryId` (the caller's own
  category; `403` if it belongs to another user) or `seedSlug` (find-or-create in one round trip, so
  rating and categorising is a single request).
- `GET /api/users/me/ratings` includes `category: { id, name } | null` on each entry — this is what feeds
  the offline chip filter and its counts.
- All category routes are `requireAuth` only, **not** `requireRegistered` (**confirmed 2026-07-30**): an
  anonymous user's ratings are already durable and visible (P8-003), so their organisation of them should
  be too. This is a deliberate exception to the phase's registered-only stance, and the reason it is safe
  is that a category is private by construction — it touches only the caller's own ratings and is never
  visible to another user, so none of the accountability arguments behind `requireRegistered` apply.

**Schema additions:**
- New model `UserCategory`: `id`, `userId` (FK → User, cascade), `name String`, `slug String`,
  `isSeed Boolean @default(false)`, `createdAt`, `@@unique([userId, slug])`.
- `Rating.categoryId String?` → `UserCategory`, `onDelete: SetNull` (deleting a category must never delete
  a rating), `@@index([categoryId])`.
- `Product.suggestedCategory String?` — machine-derived, holds a seed slug, no FK, freely recomputable.
  Deliberately **not** part of the P5-005 editable field set.
- No backfill of `Rating.categoryId`: existing ratings start uncategorised and the user labels them as they
  go (or via the optional tidy-up slice). `Product.suggestedCategory` for already-cached OFF products is
  filled by the `backfill-off-metadata.ts` script introduced in P6-001, which re-fetches OFF anyway for
  allergens.

**Amendment to P6-002:** `GroupMember.autoShareCategories` references the member's **own** `UserCategory`
ids, not a global vocabulary. "Share my wine ratings with the household" is a statement about the sharer's
labels, so this is both simpler and more correct. Cross-user filtering of a group's activity list, if it is
built, uses `Product.suggestedCategory`.

**Non-barcode items — specified in P6-007, not here.** Tracking things with no barcode (cocktails, a
restaurant dish, loose-leaf tea) is **[TICKET-P6-007]**. Note the ordering consequence: *categories alone
do not deliver the cocktail use case*. A category organises ratings, a rating needs a product row, and
until P6-007 a product row needs a scannable barcode — so shipping P6-003 first gives barcoded goods a
filter, not cocktail tracking. This ticket only guarantees the category model does not stand in P6-007's
way: the label hangs off the `Rating`, so it works identically for an item with no barcode. Do not add a
"category-only item" path here.

**Closes a P6-008 box.** P6-008 shipped Home-tab search before the chips existed, so its Slice A box "It
composes with the category chips" is still open. `filterRatingsByQuery(entries, query, categoryPredicate?)`
in `bread-sheet-app/features/search/match.ts` is the composition point. Pass the selected chip as
`categoryPredicate`, and replace the deferred-AC comment in `app/(tabs)/home-search-mine.test.tsx` with a
real chip ∧ query test, then tick the P6-008 box.

**Acceptance Criteria:**
- [x] A user can assign a category to a rating, and change or remove it later.
- [x] A rating with no category is a supported state, filterable as "Uncategorised".
- [x] The picker pre-selects the machine suggestion, mapped to the user's existing category when one
      matches; otherwise it offers the seed label as a one-tap create.
- [x] Picking a seed label materialises exactly one `UserCategory` row for that user; nothing is written
      per user before that.
- [x] `Product.suggestedCategory` is filled from the OFF tag mapping and from the product-photo
      plausibility response, and is never rendered as the product's category.
- [x] Categories are never peer-reviewed and are absent from the P5-005 edit flow and diff screen.
- [x] A user can create a custom category from the picker (1–24 chars, max 40 per user).
- [x] Creating a name that near-matches an existing category or seed offers "Did you mean …?" first, but
      still allows the new category to be created.
- [x] Renaming a category updates it everywhere it appears, with no per-rating writes.
- [x] Merging a category reassigns its ratings and deletes the source.
- [x] Deleting a category leaves its ratings intact and uncategorised, and the confirmation copy says so.
- [x] One user cannot read, assign or modify another user's categories (`403`).
- [x] The Home tab shows a chip only for categories the user has ratings in, each with a count, plus
      "Uncategorised" when applicable.
- [x] Chip filtering issues no network request and works offline; the selected chip survives a restart.
- [x] `GET /api/users/me/ratings` includes each entry's category.
- [x] Rating and categorising in one step is possible in a single request (`categoryId` or `seedSlug` on
      the rating write).
- [x] Anonymous users can create and use categories (`requireAuth`, not `requireRegistered`).
- [x] Custom category names are queryable across users for the seed-promotion review.

### [TICKET-P6-004] Supermarket Lookup — Rating Overview Before Editor
**Goal:** The dominant in-store question is "have we already decided about this?", not "let me rate this".
When a product already carries the caller's rating or any rating in one of their groups, opening it must
answer that question first and offer the editor second.
**Depends on:** P6-002 (`GET /api/products/:productId/ratings/summary`).

**Behaviour:**
- **Overview state** (`mine` exists, or any group has `count > 0`): the rating control is replaced by an
  **overview card**:
  - *Your rating* — score badge, comment if any, and when it was last updated.
  - *Per group* — one row per group: average (to 0.5), count, and the top rating with the member's name
    when the P6-002 rule says to show it.
  - *Everyone* — the anonymous global average and count, visually subordinate to the group rows.
  - A primary **"Update my rating"** button (or **"Rate this product"** when only group data exists) that
    expands the existing `TasteSlider` inline. No navigation — the overview stays visible above it, so the
    user can see what the group thought while choosing their own score.
- **Empty state** (no rating anywhere): unchanged from today — the editor renders immediately.
- Group rows are ordered by group name for stability; a group the caller belongs to but which has no
  shared ratings for this product is omitted rather than shown as "no ratings".
- Offline: the overview renders from the cached summary alongside the cached rating, under the standard
  offline banner. A rating submitted offline shows its queued marker inside the overview card
  (P8-004 semantics unchanged).
- Aggregates are displayed as **means** rounded to the nearest 0.5, matching the rating granularity.
  (The original note said "median" in one place and "average" in another; mean is what P6-002 computes,
  and with group sizes in single digits the two rarely differ by more than the rounding step.)

**Acceptance Criteria:**
- [ ] Opening a product the caller has rated shows the overview card, not the editor, with their score,
      comment and last-updated time.
- [ ] Opening a product the caller has not rated but a group has shows the overview with group rows and a
      "Rate this product" button.
- [ ] Opening a product with no ratings anywhere shows today's editor-first screen unchanged.
- [ ] "Update my rating" expands the slider in place without navigating, leaving the overview visible.
- [ ] Group rows show average and count, and the top rating with the member's name only when P6-002's
      rule applies.
- [ ] The global row shows an anonymous average with no names.
- [ ] A group with no ratings shared for this product is omitted from the overview.
- [ ] The overview renders offline from cache; a rating queued offline is marked as not yet synced within
      the card.
- [ ] Averages are means rounded to 0.5.

### [TICKET-P6-005] Open Food Facts Contribution Sync
**Goal:** Automatically contribute user-verified product data back to the Open Food Facts (OFF) project using their write API, closing the loop between local submissions and the upstream open dataset.
**Logic:**
- Sync is triggered when a product or edit reaches `VERIFIED` status via peer review (not at submission time — plausibility checks gate quality, but peer approval gates OFF contribution).
- Sync runs as a **node-cron scheduled job inside the existing `server/` process**, polling every 5 minutes for queued items. This keeps the infra simple for now; the job can be extracted to a Lambda later without changing the queue contract.
- **New product sync:**
    1. Fetch all `VERIFIED` products with `offSyncStatus: QUEUED`.
    2. Submit to the OFF Product Add API (`POST https://world.openfoodfacts.org/cgi/product_jqm2.pl`) using the registered OFF bot account.
    3. Upload product image to OFF's image endpoint.
    4. On success: set `offSyncStatus: SYNCED`, store `offProductUrl`.
    5. On failure: increment `offSyncAttempts`, set `offRetryAt` (exponential back-off). After 5 failures: set `offSyncStatus: FAILED` and notify the submitter **in-app** (not email — keeps the notification infrastructure simple and consistent with the rest of the app).
- **Edit sync (triggered when a `ProductEdit` reaches `status: APPLIED`):**
    1. Fetch the `ProductEdit` record and its `proposedChanges` JSON.
    2. Submit only the changed fields to OFF using the same product write API (partial update — OFF uses the barcode to identify the existing entry and merges the provided fields).
    3. Re-upload image to OFF only if `productImageKey` is in `proposedChanges`.
    4. Same retry and failure logic as new product sync; failure notification goes to the edit author.
- Image assets (product photo) are pushed to OFF's image upload endpoint; the label photo is never stored or sent.
- All sync activity is idempotent — re-running on the same barcode updates the existing OFF entry rather than creating a duplicate.
  **Schema additions to `PackagedProduct`** (ADR 0006; custom items have no upstream entry, so the sync
  query only ever sees `PACKAGED` products and keys OFF by `PackagedProduct.gtin`):
- `offSyncStatus`: `QUEUED | SYNCING | SYNCED | FAILED`
- `offSyncAttempts: Int`
- `offRetryAt: DateTime?`
- `offProductUrl: String?`
  **Notes:**
- OFF requires an account with edit rights; credentials stored in server env vars (`OFF_USERNAME`, `OFF_PASSWORD`).
- Respect OFF's rate limits (no more than ~100 writes/hour for bot accounts).
- All sync activity should be idempotent — re-running on the same product must not create duplicates (use barcode as the OFF product key).
  **Acceptance Criteria:**
- [ ] Products promoted to `VERIFIED` via peer review are automatically submitted to Open Food Facts.
- [ ] Peer-verified product edits (from P5-005) are synced to OFF as updates to the existing product entry, not as new submissions.
- [ ] Product images are uploaded to OFF alongside structured data.
- [ ] Sync failures retry with exponential back-off and cap at 5 attempts.
- [ ] After 5 failed attempts, the product is marked `REJECTED` and the submitter is notified.
- [ ] Sync is idempotent — re-submitting the same barcode to OFF does not create a duplicate entry.
- [ ] `OFF_USERNAME` and `OFF_PASSWORD` are stored in env vars, never hard-coded.

### [TICKET-P6-006] Manual Barcode Entry & a Real "Add" Entry Point
**Goal:** Make adding a product reachable without a successful camera scan. Today the *only* navigation
into `app/(app)/add-product.tsx` is `app/(app)/product/[barcode].tsx:572` — the 404 branch of a barcode
the camera already read. If the label is damaged, the code is a format the scanner is not configured for
(`ean13`, `ean8`, `upc_a`, `upc_e` only), the lighting is bad, or the user is on web without a camera,
there is no way in at all.

**Scope:** barcoded products only. Items with no barcode are P6-007.

**Frontend:**
- **Scan screen** (`app/(tabs)/scan.tsx`) gains a persistent secondary action below the viewfinder:
  **"Enter code manually"**. It opens a small numeric-entry sheet (8–13 digits, live validation matching
  the server's `^\d{8,13}$`, digits-only keypad) and on submit navigates to `/(app)/product/<code>`,
  landing in exactly the flow a scan produces — found, pending, or the 404 "Add this product" state.
- **Home tab** gains a **"+"** action in the header opening the same sheet, so adding is discoverable
  without going through the camera tab at all. (P6-007 turns this into a two-choice sheet; ship the
  single-purpose version now.)
- Validation copy is specific: too short/too long and non-digit input are distinguishable errors, not one
  generic "invalid".
- No new backend surface. Manual entry reuses `GET /api/products/:barcode` and every downstream flow.

**Worth doing at the same time (cheap, same area):** widen the scanner's `barcodeTypes` to include
`ean13`, `ean8`, `upc_a`, `upc_e`, `code128` and `itf14` — case-packs and some non-grocery goods carry
ITF-14, and `code128` covers a lot of non-food. A code that scans but fails `^\d{8,13}$` must surface the
manual-entry sheet pre-filled rather than a bare "Invalid barcode format".

**Acceptance Criteria:**
- [x] The scan screen offers manual code entry, reachable without granting camera permission.
- [x] The Home tab offers an add entry point that does not route through the camera.
- [x] A manually entered code lands in the same product screen a scan produces, including the 404
      "Add this product" state for unknown codes.
- [x] Entry validates against `^\d{8,13}$` client-side with distinguishable errors for length vs.
      non-digit input.
- [x] The scanner recognises `itf14` and `code128` in addition to today's four types.
- [x] A scanned code that fails server validation opens the manual-entry sheet pre-filled instead of
      showing a raw error.
- [x] Anonymous users reaching the 404 state through manual entry still see the P5-001 sign-up gate, not
      the Add Product form.

**Implemented 2026-07-30.** `components/manual-barcode-sheet.tsx` + `features/products/barcode.ts`;
mounted from `app/(tabs)/scan.tsx`, `app/(tabs)/index.tsx` and the `400` branch of
`app/(app)/product/[barcode].tsx`. No backend change — the sheet routes to `/(app)/product/<code>`, so
the sign-up gate criterion is satisfied by the existing P5-001 branch rather than by new code. See
`docs/architecture/frontend.md#manual-barcode-entry-ticket-p6-006`.

### [TICKET-P6-007] Custom Products — Rate Things With No Barcode
**Goal:** Let a user rate something that has no barcode, such as a cocktail, a dish, loose-leaf tea or a
homemade lasagne, and let everyone else **find and rate that same thing** instead of adding it again.
This is impossible today: after P6-009, every product needs a `PackagedProduct` with a GTIN.
**Depends on:** P6-009 (slim `Product` with `kind: CUSTOM`), P6-008 slice B (global name search, which
the duplicate check is built on), P6-003 (categories, the main way to organise ratings of things that
have no brand or label).
**User-facing name:** "custom product". Internally these are `Product` rows with `kind: CUSTOM` and no
`PackagedProduct` row (ADR 0006).

**Decision history.** The 2026-07-30 draft made these *owner-scoped private items*, visible to others
only by sharing a rating into a group, and it explicitly declined a public catalogue. **That was
reversed on 2026-10-25: custom products are public, exactly like barcoded ones.** Reason: re-adding
"Negroni" for every user is overhead that defeats the point, and the cost the earlier draft feared
(name-based duplicates) is handled by search-before-create (Decision 3). There is no private option.
Something personal like "Mom's lasagne" being public, and rated by someone else's mom's lasagne fans,
is fine.

**Decision 1 — a custom product is a slim `Product` with no `PackagedProduct`** (ADR 0006). It gets a
UUID like every other product, and it carries **no nutrition and no allergen data**: nobody knows
exactly what went into a cocktail, so the schema makes that data impossible to store, not just hidden.
Its identity is the **name alone**. A producer or venue qualifier ("Negroni — Bar X") was considered and
deferred. It can be added later as an optional field without invalidating anything here.

**Decision 2 — the same lifecycle as a user-submitted packaged product.** No special cases:
- **Creation** → `status: PENDING_REVIEW`, with `submittedByUserId` set to the creator. Visible to every
  caller under the P5-007 rules, with the "Needs review" banner. Anyone signed in can rate it straight
  away, including the creator.
- **Peer verification** (P5-004) applies unchanged: 2 net approvals → `VERIFIED`, 2 net rejections →
  `REJECTED` (hidden from everyone). The same `/verify` endpoints are used, and a self-vote is still `403`.
- **Editing** (P5-006) applies unchanged. A `PENDING_REVIEW` custom product can be corrected in place
  with `PATCH` (verifications reset, the corrector becomes the submitter). A change to a `VERIFIED` one
  is proposed with `POST /products/:productId/edits` and needs 2 peer approvals. The **editable fields**
  for a custom product are `name` and the photo. A nutrition or allergen field in an edit or correction
  payload for a `CUSTOM` product is rejected with `400`, not silently dropped.
- **OFF sync** (P6-005) never applies: there is no `PackagedProduct` to queue.

**Decision 3 — duplicates: search before create, and exact names are unique.**
- The add-custom-product screen **opens as a search box**, backed by P6-008 slice B's
  `GET /api/products/search`. Results appear as the user types and include *both* kinds, so typing
  "Coca-Cola" finds the barcoded product too. Tapping a result opens that product to rate it.
- A **"Create '<query>'"** action appears only once the query is at least 2 trimmed characters and the
  results have loaded. If any result's trigram similarity to the query is ≥ `0.6`, creating needs one
  extra confirmation: *"Did you mean **Negroni**?"* → [Open Negroni] / [No, create "Negroni Sbagliato"].
  This soft gate lives on the client.
- **The hard gate lives on the server.** `Product.nameKey` is the normalised name: Unicode NFKD,
  diacritics stripped, lowercased, whitespace collapsed and trimmed, computed in one shared helper. It is
  set for `CUSTOM` rows only. A hand-written partial unique index `custom_product_name_unique ON
  "Product"("nameKey") WHERE kind = 'CUSTOM' AND status <> 'REJECTED'` makes "Negroni", "negroni" and
  "Négroni " the same product. This is also race-safe: two people creating "Negroni" at the same moment
  get one row and one `409`. A `REJECTED` row does not block the name, so a bad first attempt can be
  replaced.
- `POST /api/custom-products` hitting that index → `409 { code: 'duplicate_name', productId }`, and the
  client navigates to the existing product. A **rename** through `PATCH` or an edit proposal is checked
  the same way when submitted (`409 duplicate_name`). If a name collides only at apply time (someone
  created it in between), the edit is marked `REJECTED` and a warning is logged. That case is rare and
  acceptable.
- **Merging duplicates is out of scope.** Near-duplicates that slip past the soft gate ("Negroni" /
  "Classic Negroni") stay separate rows for now. A peer-voted merge flow is a backlog idea; see *Merge
  duplicate custom products* below.

**The abuse gate still applies.** A public, user-named product with a photo is exactly what
`imagePlausibilityService` exists for. Today's `kind=product` prompt asks "is this a photo of a packaged
product", which would reject a cocktail in a glass as `not_a_product`. Add `kind=item`, with a prompt
tuned to "is this a real thing a person could have consumed, photographed in good faith". The `abuse`
verdict, the `UserAbuseFlag` record and the never-return-the-reason rule are unchanged, and `mock` mode
still accepts everything. Names get the same protection as user-submitted product names today: peer
review plus edits.

**Frontend:**
- The P6-006 Home-tab "+" becomes a two-choice sheet: **"Scan or enter a barcode"** / **"Something with
  no barcode"**.
- New screen `app/(app)/add-custom-product.tsx`: search first (Decision 3), then a deliberately short
  create form with **name** (pre-filled from the query, required, 1–80 chars) and an optional **photo**.
  Submit creates the product and goes **straight to its product screen with the rating control focused**.
  The reason someone adds a cocktail is to rate it, so making them navigate again is pointless friction.
- The product screen renders a `CUSTOM` product with no barcode chip and no nutrition or allergen
  section. The "Needs review" banner, reviewer screen and edit affordances behave as they do for a
  packaged product.
- The edit and review screens show only name and photo for a `CUSTOM` product.
- Offline: creation is online-only, because it needs search, the plausibility gate and a server id. That
  matches every other contribution flow. Once created, a custom product reads from the `products` cache
  like any other, and rating it offline goes through the existing outbox unchanged.
- Anonymous users can search, open and rate custom products, as with packaged ones. Creating one is
  `requireRegistered`, and a guest sees the P5-001 sign-up gate on the create action.

**Backend:**

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/custom-products` | `{ name, imageKey? }` → `201 { id, status: 'PENDING_REVIEW' }`; `409 duplicate_name { productId }`; `400` for any packaged-only field; `requireRegistered`. Name is capped at 80 chars measured on the **raw** string before trimming |
| `GET` | `/api/products/search` | P6-008 slice B, unchanged; results carry `kind` |
| `PATCH` | `/api/products/:productId` | existing correction path; `CUSTOM`-aware field set + rename uniqueness check |
| `POST` | `/api/products/:productId/edits` | existing proposal path; `CUSTOM`-aware field set + rename uniqueness check |
| `POST` | `/api/products/upload-image` | accepts `kind=item` |

**Schema additions (this ticket's migration):**
- `Product.nameKey String?`, set for `CUSTOM` rows only and recomputed on every applied rename.
- The hand-written partial unique index `custom_product_name_unique` described above.

**Acceptance Criteria:**
- [x] A registered user can create a custom product with only a name and rate it straight away.
- [x] A new custom product is `PENDING_REVIEW`, visible to every caller (anonymous included) with the
      "Needs review" banner, and ratable by anyone signed in.
- [x] Two net peer approvals verify it; two net rejections hide it.
- [x] A `PENDING_REVIEW` custom product can be corrected in place; a change to a `VERIFIED` one goes
      through the P5-006 proposal flow with two approvals.
- [x] Only name and photo are editable; nutrition or allergen fields in a create, correction or edit
      payload for a `CUSTOM` product return `400`.
- [x] The add-custom-product screen searches before it offers creation, and its results include
      barcoded products.
- [x] A query whose top match has similarity ≥ 0.6 requires a "Did you mean …?" confirmation before
      creating.
- [x] Creating a name that normalises to an existing non-rejected custom product returns `409
      duplicate_name` with the existing `productId`, and the app opens that product. Concurrent creates
      of the same name produce exactly one row.
- [x] A rejected custom product does not block its name.
- [x] Renaming a custom product to an existing name is refused with `409 duplicate_name`.
- [x] The product, edit and review screens render no barcode, nutrition or allergen UI for a `CUSTOM`
      product.
- [ ] The image plausibility gate runs on custom-product photos via `kind=item`, accepts a plausible
      non-packaged subject (a cocktail in a glass), and still flags abusive uploads with a `UserAbuseFlag`.
      *(Built and routed; the `kind=item` path, the `422`, the no-leak rule and the kind-independent
      `UserAbuseFlag` write are covered. Left unticked because the model's own verdicts can only be
      exercised with `PLAUSIBILITY_MODE=gemini` — a paid live call. Needs one human spot-check; see
      `docs/P6-007-findings.md` F5, filed as **[TICKET-P6-013]**.)*
- [x] Creation is online-only and reports being offline via `formatApiError`; rating an existing custom
      product offline still queues in the outbox.
- [x] Anonymous users get `403` from `POST /api/custom-products` and see the sign-up gate on the create
      action; searching and rating work for them as for packaged products.
- [x] A custom product created here, then rated, is findable by name in the Home tab's **Mine** search.
      This closes P6-008's open Slice A box, so tick that one too. Today it's covered only by a
      `kind: 'CUSTOM'`, `brand: null` fixture in `features/search/match.test.ts`.

### [TICKET-P6-008] Search by Name — Personal Scope, then Global
**Goal:** Find a product or item by typing its name. **There is no search bar today** — nothing in
`bread-sheet-app/app/` renders a search input and no `/api` endpoint accepts a name query (every "search"
symbol in the app is `useLocalSearchParams`, i.e. route params). This ticket builds it.

**Why it is coupled to P6-007, in both directions** (revised 2026-10-25):
- **Slice B is a prerequisite of P6-007.** Custom products are public and identified by name, so P6-007's
  add screen is a search box first. Without global search, every user would create their own "Negroni".
- **Slice A was meant to ship with P6-007.** A barcoded product has a physical handle: you can re-find it by
  scanning the thing in your hand. A custom product has none. Once it falls off "Recently Opened", the only
  route back is scrolling "My Ratings" or filtering by category (P6-003), which works for the first weeks and
  stops working as history grows.

**Status (2026-11-08, PR #201):** both slices are built, ahead of P6-007 and P6-003. Two Slice A boxes were
left open until those tickets landed: chip composition (P6-003 — **closed 2026-11-09**, see
`docs/P6-003-findings.md`) and finding a P6-007 item (P6-007). Each of those tickets carries the note for
closing its box. Run record and follow-ups: `docs/P6-008-findings.md`.

**One bar, two scopes.** The same input serves both, with a scope toggle that defaults to **Mine**:
- **Mine** — my ratings. Instant, client-side, works offline.
- **All products** — the shared catalogue. Server-backed, needs network.

---

#### Slice A — Personal search (shipped in P6-008, PR #201)
- A search input in the Home tab header, above the P6-003 category chips. Typing filters the already-
  cached `/api/users/me/ratings` list in memory — **no endpoint, no request, works offline**, which is
  also what makes it feel instant.
- Matches on product/item `name` and `brand`, case- and diacritic-insensitive, substring (not prefix-only:
  "cola" must find "Coca-Cola"). Plain `String.includes` over normalised strings — no regex over user
  input, per the project's regex convention.
- Composes with the category chips (`category = cocktails` AND `query = "negroni"`), and with nothing else.
- Empty result copy distinguishes "no match in your ratings" from "nothing rated yet", and offers
  "Search all products" as the next step (Slice B when present, otherwise the scan/manual-entry path).
- The query is not persisted across restarts; the category chip selection is (P6-003). A stale search box
  on cold start is confusing in a way a stale filter chip is not.

**Slice A acceptance criteria:**
- [x] A search input on the Home tab filters my ratings as I type, with no network request.
- [x] Matching covers name and brand, case- and diacritic-insensitively, on substrings.
- [x] It works offline against cached ratings.
- [x] It composes with the category chips. *(Closed by TICKET-P6-003 — real chip ∧ query test in `app/(tabs)/home-search-mine.test.tsx`.)*
- [x] A barcode-less item created in P6-007 is findable by name. *(Closed by P6-007.)*
- [x] Matching uses plain string containment, not a regex built from user input.
- [x] The empty state distinguishes "no match" from "nothing rated yet".
- [x] The query does not survive an app restart.

---

#### Slice B — Global product search
**New endpoint** `GET /api/products/search?q=<query>&cursor=<cursor>` (`requireAuth`):
- Returns `{ results: [{ id, kind, name, brand, image, unverified, similarity }], nextCursor }`, images
  resolved through `resolveImageUrl` like every other product serialisation. `similarity` is the
  `pg_trgm` score of the name against the query (0–1). P6-007's "Did you mean …?" gate uses it, so it is
  part of the contract, not a debug field.
- **Visibility rules — the part to get right:**
  - `REJECTED` products are excluded entirely (matches P5-007's invariant).
  - `PENDING_REVIEW` products are included for every caller, anonymous included, flagged `unverified`
    (P5-007 already made them individually visible; hiding them from search would be inconsistent).
  - Both kinds are searched. `CUSTOM` products (P6-007) are public and follow exactly the same status
    rules as packaged ones.
  - The filter is the `productVisibility` helper (P6-009 / ADR 0006) that `GET /api/products/:productId`
    uses, not a second copy of the predicate. A raw `ILIKE` that forgets it would surface `REJECTED`
    rows, so the exclusion gets its own test.
- **Index:** `pg_trgm` with a GIN index on `name` (and `brand`), ranked by `similarity()`, tie-broken by
  rating count so well-known products surface first. Chosen over Postgres full-text (`tsvector`) because
  it tolerates typos and partial words on brand names — "nutela" finds "Nutella", which `tsvector` will
  not. The trade-off is worse multi-word phrase handling; acceptable, product names are short.
- **Input hygiene** (project convention): cap `q` at 100 raw characters measured **before** trimming,
  require ≥ 2 characters after trimming, no user input interpolated into a regex or raw SQL fragment,
  and the endpoint sits behind `userLimiter`.
- **Cursor pagination**, page size 20. Not offset — the ranking is unstable under concurrent writes.
- **Open Food Facts name search is out of scope.** OFF's `/cgi/search.pl` is slow and aggressively
  rate-limited; calling it inline would make our search feel broken and could get the bot account
  throttled. Local-first is the decision. If a "not finding it? search Open Food Facts" affordance is
  wanted later, it belongs behind an explicit second tap with its own loading state — never in the
  as-you-type path.

**Frontend:**
- The scope toggle switches to **All products**; results render as a list of product cards, `unverified`
  ones carrying the existing "Needs review" treatment. Tapping opens the product screen.
- Debounced at 300 ms; in-flight requests are cancelled on the next keystroke.
- Offline in the **All products** scope shows `OFFLINE_MESSAGE` via `formatApiError` and suggests
  switching back to **Mine**, which still works. Global results are not cached — a cached search result
  list ages badly and is not what the Phase 8 caches are for.
- A "can't scan this?" affordance on the scan screen (added in P6-006) offers search as well as manual
  code entry, so an unreadable label has two ways out.

**Slice B acceptance criteria:**
- [x] `GET /api/products/search` returns name/brand matches ranked by similarity, cursor-paginated at 20.
- [x] `REJECTED` products never appear.
- [x] `PENDING_REVIEW` products appear flagged `unverified`, for anonymous callers too.
- [x] Results include both `PACKAGED` and `CUSTOM` products, each carrying `kind` and `similarity`, filtered
      by the same visibility helper as `GET /api/products/:productId`.
- [x] Queries are capped at 100 raw characters (measured before trimming) and rejected below 2 trimmed
      characters; no user input reaches a regex or a raw SQL fragment.
- [x] A `pg_trgm` GIN index backs the query; the migration creates the extension and the index.
- [x] Typo tolerance works: "nutela" returns "Nutella".
- [x] The endpoint is rate-limited and covered by integration tests including the visibility matrix.
- [x] Input is debounced and superseded requests are cancelled.
- [x] The global scope reports being offline and points the user back to the working personal scope.

### [TICKET-P6-009] Product Model Split — Slim `Product` + `PackagedProduct`
**Goal:** Implement ADR 0006. `Product` becomes the slim, server-identified thing that gets rated.
Everything that describes a *manufactured article* (the GTIN, nutrition, ingredients, and later allergens
and OFF sync state) moves to a 1:1 `PackagedProduct`. Every product route, cache and queue re-keys from
`barcode` to `Product.id`. **No user-visible change**: this is the refactor that lets P6-001 put allergens
where custom items can't hold them, and lets P6-007 add custom items without a synthetic-barcode scheme.
**Depends on:** nothing. **Blocks:** P6-001, P6-005, P6-007 (all add to one side of the split).

**Schema** (full sketch in ADR 0006):
- `enum ProductKind { PACKAGED, CUSTOM }`; `Product.kind` (no default; the migration backfills every
  existing row as `PACKAGED`).
- `Product` keeps: `id`, `name`, `brand`, `image`, `description`, `status`, `plausibilityFlag`,
  `submittedByUserId`, `lastModifiedByUserId`, relations. There is no owner column: custom products are
  public (P6-007, revised 2026-10-25) and use `submittedByUserId` like any submission.
- New `PackagedProduct { productId @id → Product (onDelete: Cascade), gtin String @unique, genericName,
  energyKcal, fat, saturatedFat, carbohydrates, sugars, protein, salt, servingSize, ingredients }`.
- `Product.barcode` and the moved columns are dropped from `Product`.
- `ProductEdit.barcode` FK → `ProductEdit.productId` FK. The hand-written `one_pending_edit_per_product`
  partial unique index is rebuilt on `productId`, and `@@index([barcode, status])` becomes
  `@@index([productId, status])`.
- **One migration, data-preserving:** add `kind`; `INSERT INTO "PackagedProduct" SELECT id, barcode, …
  FROM "Product"`; backfill `ProductEdit.productId` from the barcode join; then drop the old columns.
  `Product.id`, and with it every `Rating`, `ProductVerification` and `ProductEdit`, is unchanged.

**Backend:**
- Routes: every `/api/products/:barcode/...` becomes `/api/products/:productId/...` (get, verify, `PATCH`
  correct, edits, pending edit). Validate `:productId` as a UUID and return `400` otherwise.
- New `GET /api/products/gtin/:gtin` (`requireAuth`, `userLimiter`). It takes over today's
  `getProductByBarcode` logic: validate `^\d{8,13}$` (`400`), look up `PackagedProduct.gtin`, fetch from
  OFF on a miss, and create `Product` + `PackagedProduct` in **one transaction**. It returns the same
  product body as `GET /api/products/:productId`, `id` included.
- Product serialisation: `{ id, kind, name, brand, image, …, packaged: { gtin, nutrition…, ingredients }
  | null }`. Nutrition no longer sits at the top level. `resolveImageUrl` is applied as before.
- `POST /api/products` (add product) takes `gtin` instead of `barcode` and writes both rows in one
  transaction. `PATCH` and the P5-005 edit apply update whichever table owns each changed field, in one
  transaction. `originalValues`/`proposedChanges` stay flat JSON keyed by field name, so already-stored
  edits keep working.
- `POST /api/ratings` takes `{ productId, taste, comment? }`. There is no legacy `{ barcode }` shape: there
  are no users yet, so this is a clean break with no compatibility layer anywhere.
- `GET /api/ratings/me/:barcode` (unused by the app since Phase 8) is deleted, not re-keyed.
  `GET /api/ratings/product/:barcode` is left alone; P6-002 deletes it. *(As built: re-keyed to
  `:productId`, because `Product.barcode` no longer exists. It's still unused, and P6-002 still deletes it.)*
- New `server/src/services/productVisibility.ts`: `visibleProductWhere(user)` and
  `assertProductVisible(user, id)`. The rule is the P5-007 one, for both kinds: `REJECTED` is invisible
  (`404`), and everything else is visible to every caller. **Every** product read goes through it, so the
  rule is never re-typed as a `where` clause. OFF-sync and backfill jobs filter `kind: PACKAGED`
  explicitly instead.
- Rating responses that embed a product use the new serialisation.

**Frontend:**
- `app/(app)/product/[barcode].tsx` → `app/(app)/product/[id].tsx`. New `app/(app)/product/gtin/[gtin].tsx`
  resolver: it calls the GTIN lookup and `router.replace`s into `product/<id>`. The not-found branch (add
  product) and the invalid-code branch (P6-006 manual sheet, pre-filled) move to the resolver. Scan,
  manual entry and every deep link that carries a code navigate to the resolver. Register both routes
  in `app/(app)/_layout.tsx`.
- The rate-limit gate, "Rating Submitted!" card and rescan suppression behave exactly as today. Update
  their tests for the new route.
- `products` cache: keyed by `Product.id`, plus a `gtin → id` index in the same document, so an
  **offline scan of a known product still paints** (the resolver checks the index before the network).
- `ratings` cache, `use-my-rating`, `RatingEntry` and the outbox key by `productId`. The add-product,
  edit-product and review-edit flows take an id.
- Bump `CACHE_SCHEMA_VERSION`; the existing wipe-on-mismatch drops every cached document, including the
  outbox. That's acceptable with no users.
- The product screen reads nutrition from `product.packaged`, and renders no nutrition section when it is
  `null`. Nothing produces `null` until P6-007, but the branch and its test land here.

**Docs:** CLAUDE.md (data model, routes, offline cache keys, the `(app)` route list), `backend.md`,
`frontend.md`, `data.md`, Bruno collection (re-keyed requests + the GTIN lookup). Flip ADR 0006's status
to implemented.

**Acceptance Criteria:**
- [x] `Product` holds no GTIN, nutrition or ingredient columns; `PackagedProduct` holds them, 1:1 by
      `productId`, with `gtin` unique.
- [x] The migration preserves every existing product, rating, verification and edit, and every existing
      row ends up `kind: PACKAGED` with exactly one `PackagedProduct`.
- [x] Creating a packaged product (OFF fetch or user submission) writes both rows in one transaction; a
      failure leaves neither.
- [x] Every product route is keyed by `Product.id`; `GET /api/products/gtin/:gtin` is the only way to
      resolve a GTIN, and keeps today's `400` / OFF-fetch / `404` behaviour.
- [x] `ProductEdit` references `productId`, and the one-pending-edit-per-product rule still holds at the
      database layer.
- [x] Every product read goes through `productVisibility`; a test asserts that a `REJECTED` product is
      `404` on every product-reading endpoint, for both kinds.
- [x] Scanning, manual entry, the add-product 404 path and the P6-006 invalid-code path all work through
      the GTIN resolver; an offline scan of a cached product paints from cache.
- [x] Backend and frontend suites pass; Playwright and Maestro scan flows pass against the new routes.

### [TICKET-P6-010] Consolidate `Product.description` and `PackagedProduct.genericName`
**Goal:** Store OFF's `generic_name` once. Today an OFF-sourced row writes it to both `Product.description` and `PackagedProduct.genericName`, so an edit to one leaves the other stale.
**Context:** This duplication predates P6-009, which kept it on purpose (see `docs/P6-009-implementation-plan.md` § migration and `docs/P6-009-findings.md` § follow-ups). It's cheapest to fix before P6-007 gives `description` a meaning for custom products, which have no `genericName`.
**Implementation:**
- Decide the split: `description` as free text on every product, and `genericName` as the packaged-only label field.
- `getProductByGtin` (OFF create) and `POST /api/products` stop copying one into the other. A data-preserving migration clears any `description` that only repeats `genericName`.
- The product and edit screens show each field from its owning table.
**Acceptance Criteria:**
- [ ] No code path writes the same OFF value to both columns.
- [ ] The migration preserves every distinct value; the before/after counts are recorded in the findings doc.
- [ ] Edit and peer-review flows change exactly one column per field.

### [TICKET-P6-011] Decide Whether a User's Own History Shows `REJECTED` Products
**Goal:** Make an explicit decision on `GET /api/users/me/ratings`, which still returns ratings of products that have since become `REJECTED`. Every other product read sends them through `productVisibility` and answers `404`.
**Context:** This is unchanged from before P6-009 and was flagged as N-7 in `docs/P6-009-findings.md`. It's arguably correct: it's the user's own data, and hiding it would make a rating silently vanish. But today that's an accident rather than a decision, and the Home tab links into a product screen that will `404`.
**Implementation:**
- Either filter through `visibleProductWhere`, or keep the rows and mark them (e.g. `product.status: REJECTED`) so the Home tab can render a "removed product" row instead of a dead link.
- Record the choice in `docs/architecture/backend.md` next to the P5-007 visibility rule.
**Acceptance Criteria:**
- [ ] The behaviour for a rated-then-`REJECTED` product is documented and covered by a server test.
- [ ] The Home tab never navigates into a product screen that `404`s for a listed rating.

### [TICKET-P6-012] Rank Brand Matches Fairly in Global Search
**Goal:** Searching for a brand ("Ferrero") surfaces that brand's products near the top of **All products**,
not below every weak name match.
**Context:** `GET /api/products/search` (P6-008) matches on name *or* brand, but ranks only by
`similarity(name, q)`. A row that matched purely on its brand scores near 0 (observed `0.038`) and sorts
last. That's deliberate for the *returned* `similarity` field, because P6-007's "Did you mean …?" gate
needs the name score. It's an accident for the *ordering*. Follow-up 6 in `docs/P6-008-findings.md`.
**Implementation:**
- Order by `GREATEST(similarity(name, q), similarity(brand, q))` in
  `server/src/services/productSearchService.ts`, and keep returning the name score as `similarity`.
- The keyset cursor encodes the ranking value, so it must encode the new key. A cursor issued before the
  change is rejected with `400 invalid_cursor`, which is fine (no users yet).
**Acceptance Criteria:**
- [ ] A brand-only match ranks by its brand similarity, not last.
- [ ] `similarity` in the response is still the name-vs-query score.
- [ ] Cursor pagination stays gap- and duplicate-free under the new ordering, verified against a real
      Postgres (see P9-011).

### [TICKET-P6-013] Spot-Check the `kind=item` Plausibility Prompt Against Live Gemini
**Goal:** Close P6-007's last open acceptance criterion: the `kind=item` prompt accepts a plausible
non-packaged subject and still flags abuse, observed with the real model rather than mock mode.
**Context:** P6-007 added `kind=item` to `imagePlausibilityService` with a prompt tuned to "a real thing a
person could have consumed, photographed in good faith". Everything around the model call is tested: the
routing, the `422`, the never-leak-the-reason rule and the kind-independent `UserAbuseFlag` write. The
model's own verdicts are not. `PLAUSIBILITY_MODE=mock` accepts everything by construction, and `gemini` is a
paid live call that needs credentials no agent has. Follow-up 2 / F5 in `docs/P6-007-findings.md`.
**Implementation:**
- One manual run with `PLAUSIBILITY_MODE=gemini` (local `GEMINI_API_KEY`, or against dev once it is
  resumed). Use a cocktail in a glass, a plated dish, and an abusive or clearly non-consumable image.
- Record the verdicts, latency and the `GeminiDailyUsage` increments in `docs/P6-007-findings.md`. If a
  plausible subject is rejected, tune the prompt and repeat.
- Optionally also check `REJECTION_MESSAGES` for `kind=item`. It reuses the "doesn't look like a food
  product" copy, which may read oddly for a cocktail (backend note in the P6-007 hand-back).
**Acceptance Criteria:**
- [ ] A cocktail-in-a-glass photo returns `ok` under `PLAUSIBILITY_MODE=gemini`.
- [ ] An abusive image returns `abuse`, writes a `UserAbuseFlag` row, and the client body carries no reason.
- [ ] P6-007's plausibility box is ticked, with the evidence in its findings doc.

### [TICKET-P6-014] Close P6-007's Test-Coverage Gaps
**Goal:** Each P6-007 behaviour that only a reviewer's one-off probe proved gets a committed test that
fails if it regresses.
**Context:** The P6-007 review (`docs/P6-007-findings.md`, follow-ups 5–7, F9, F10) found three small holes:
- **F9.** The `kind=item` abuse case in `server/src/controllers/uploadImage.test.ts` stages
  `mockAbuseFlagCreate` but never asserts it. The `product` and `label` cases do. This is the test that
  would catch a refactor that gates the flag write on `kind`.
- **F10.** `add-custom-product.test.tsx` leaves `mockSearch.mockResolvedValueOnce` values queued when a test
  fails, and `jest.clearAllMocks()` doesn't drain a once-queue. One failure then cascades into the next
  test.
- **Follow-up 7.** Nothing tests that the edit screen hides packaged-only fields for a `CUSTOM` product.
  Only `edit-form.ts`'s logic is covered; the rendered half was proved by a reviewer's browser probe.
**Implementation:**
- Add the `toHaveBeenCalledWith` assertion for `kind=item`, mirroring the other two kinds.
- Reset `mockSearch` in `beforeEach` (`mockReset()`, or `mockSearch.mockReset().mockResolvedValue(...)`).
- Add a `CUSTOM` case to `app/(app)/edit-product/edit-product.test.tsx` that asserts no packaged-only field
  `testID` renders, with a `PACKAGED` control in the same file.
**Acceptance Criteria:**
- [ ] Removing the `UserAbuseFlag` write for `kind=item` fails a server test.
- [ ] Deliberately failing one `add-custom-product` test leaves the others green.
- [ ] Rendering a packaged-only field for a `CUSTOM` product fails `edit-product.test.tsx`.

### [TICKET-P6-015] Backfill `Product.suggestedCategory` for Already-Cached OFF Products
**Goal:** `PACKAGED` products cached from Open Food Facts before TICKET-P6-003 shipped have
`suggestedCategory: null` forever unless something re-fetches them — the OFF tag → seed-slug mapping
(`services/categorySuggestion.ts`) only ever runs at the moment a GTIN is first resolved
(`GET /products/gtin/:gtin`), which a product that's already in the local DB never goes through again.
**Context:** P6-003's ticket text names exactly this gap and points at TICKET-P6-001's
`backfill-off-metadata.ts` script as the natural home for the fix, since that script already re-fetches
OFF (for allergens) for every cached `PACKAGED` product. TICKET-P6-001 itself is **not built** — this
ticket is blocked on it and should not be started first.
**Implementation:**
- Once `backfill-off-metadata.ts` (TICKET-P6-001) exists, extend its per-product OFF re-fetch to also call
  `suggestCategoryFromOffTags` on the response and write `Product.suggestedCategory` when it resolves to a
  non-null slug and the column is currently `null` (never overwrite a value a later run already set, in
  case the rule list has since been narrowed).
- Record a before/after count of how many cached products gained a suggestion, same reporting convention
  as TICKET-P6-010's migration.
**Acceptance Criteria:**
- [ ] Running the extended backfill script against a non-trivial local dataset sets `suggestedCategory` on
      every `PACKAGED` product whose current OFF `categories_tags` map to a seed slug.
- [ ] A product with no mapped tag is left `null`, not guessed from its name.
- [ ] The before/after counts are recorded in the findings doc for this ticket.

## Phase 7: Auth Enhancements

### [TICKET-P7-001] Social Login Providers (Google, Apple)
**Goal:** Allow users to sign in and upgrade guest accounts using OAuth providers, reducing friction compared to email/password.
**Implementation:**
- **Supabase:** Enable Google and Apple providers in the Supabase dashboard. Configure OAuth credentials from Google Cloud Console and Apple Developer Console.
- **Frontend (web):** Use `supabase.auth.signInWithOAuth()` for redirect-based flow — add to `features/auth/`.
- **Frontend (native):** Web redirect flow does not work on native. Use `expo-auth-session` (Google) and `expo-apple-authentication` (Apple) to obtain tokens natively, then exchange via `supabase.auth.signInWithIdToken()`.
- **Anonymous upgrade:** Extend the upgrade screen with provider buttons using `supabase.auth.linkIdentity()` as an alternative to the email/password path.
- **Platform branching:** `features/auth/` will need platform-aware logic (`Platform.OS`) for web vs native OAuth paths.
**Notes:**
- Apple Sign In is mandatory on iOS if any other third-party social login is offered (App Store guideline 4.8).
- Google and Apple must both ship together on iOS for compliance.
**Acceptance Criteria:**
- [ ] User can sign in with Google on web and native.
- [ ] User can sign in with Apple on iOS.
- [ ] Anonymous user can link a Google or Apple account from the upgrade screen.
- [ ] Linking a provider to an existing anonymous account preserves all user data.

### [TICKET-P7-002] API Authorization — Roles & Resource Ownership
**Goal:** Enforce that users can only access or modify resources they own or are permitted to reach via group membership/role, preventing horizontal privilege escalation.
**Scope:**
- **User resources:** `GET /users/:id`, `PATCH /users/:id`, and any user-scoped sub-resources (ratings, history) must only be accessible by the user themselves. No other user may read or mutate another user's private data.
- **Group resources:** All group endpoints (`GET/PATCH/DELETE /groups/:id`, member lists, invite codes) must verify the requesting user is a member of that group. Write/admin operations (rename, delete group, kick members, regenerate invite code) must additionally require the `ADMIN` role within that group.
- **Rating resources:** `PATCH` and `DELETE` on a rating must verify the rating belongs to the authenticated user.
- **Middleware pattern:** Implement reusable Express middleware / guard helpers (e.g. `requireSelf`, `requireGroupMember`, `requireGroupAdmin`) that can be composed on any route, rather than inlining ownership checks in every controller.
**Implementation:**
- Add `requireSelf(paramName)` middleware: compares `req.user.id` against the route param; throws `403 Forbidden` on mismatch.
- Add `requireGroupMember` middleware: looks up `GroupMember` record for `(req.user.id, groupId)`; throws `403` if not found.
- Add `requireGroupAdmin` middleware: same lookup but also asserts `role === 'ADMIN'`.
- Apply guards in the router layer so controllers receive only already-authorized requests.
- Return `403 Forbidden` (not `404`) when the resource exists but the user is not permitted — leaking resource existence to unauthorized users is a separate concern and can be addressed per-endpoint.
- Add integration tests covering: own resource access succeeds, cross-user access returns `403`, non-member group access returns `403`, member-only group admin action returns `403`.
**Acceptance Criteria:**
- [ ] A user cannot read or modify another user's profile, ratings, or history.
- [x] A non-member cannot read any data from a group they do not belong to.
- [x] A group `MEMBER` cannot perform admin-only actions (delete group, manage members, regenerate code).
- [x] A group `ADMIN` can perform all admin-only actions within their group.
- [ ] A Moderator or ADMIN can allow products directly
- [ ] Ownership guards are implemented as composable middleware, not adD-hoc per-controller checks.
- [ ] All new authorization rules are covered by integration tests.

## Phase 8: Offline & Performance

**Context (analysis 2026-07-29):** the app has no cache layer at all. Every screen calls `api.get` directly inside `useFocusEffect`, so re-focusing refetches and offline means spinner → error text. `RecentProductsProvider` (`hooks/use-recent-products.tsx`) holds its list in plain `useState`, so "Recently Opened" is empty on every cold start — that is most of the "not snappy" feeling. The product screen makes up to three round trips per open (product, my rating, pending edit). There are no storage or state dependencies in `bread-sheet-app/`: no react-query, AsyncStorage, MMKV, SQLite, or NetInfo. The only persistence primitive in the project is `expo-file-system`, used by `lib/pending-return-to.ts`.

**Substrate decision:** JSON files via `expo-file-system`, **not** SQLite. This follows the precedent P5-001 set (avoid another native module; jest-expo keeps passing without it) and the data is small — ~200 products and at most one rating per product. SQLite only earns its place if we add offline product *search by name*.

### [TICKET-P8-001] Persist the Supabase Session on Device
**Goal:** Keep users signed in across app restarts.
**Problem:** `lib/supabase.ts` calls `createClient` without a `storage` adapter. `persistSession` defaults to `true`, but auth-js resolves storage in the order explicit `storage` → `globalThis.localStorage` → in-memory fallback (`GoTrueClient.js:222-241`). React Native has no `localStorage`, so the session lives in memory and dies with the process. On web (`react-native-web`) `localStorage` exists, so this affects native only.
**Why this blocks the rest of Phase 8:** without a session, `authHeaders()` returns `{}` and every request 401s. An offline cold start cannot even establish *which user's* cache to read. This is a prerequisite, not a slice of the offline feature.
**Side effect worth noting:** anonymous users currently get a brand-new anon user id on every restart, silently orphaning their earlier ratings server-side. Fixing persistence resolves most of what **P5-006** is reaching for without any local rating store — see that ticket's findings.
**Implementation:**
- Pass a `storage` adapter to `createClient`. Recommended: `@react-native-async-storage/async-storage` — the path Supabase documents and tests. (`expo-file-system` would preserve the project's zero-new-native-deps streak, but auth is the wrong place to be clever.)
- Set `autoRefreshToken: true` and drive it off `AppState` so refresh pauses while backgrounded.
**Verification note:** the above was read from auth-js internals, not observed on a device. Confirm the symptom on a real cold start before building.
**Acceptance Criteria:**
- [x] A registered user who force-quits and relaunches lands authenticated, without a login screen.
- [x] An anonymous user keeps the same user id across a restart; ratings made before the restart are still theirs.
- [x] An expired token is refreshed on foreground without bouncing the user to login.
- [x] With no network at launch, a previously signed-in user is not logged out; requests fail but the session survives.
- [x] Signing out clears the persisted session and all user-namespaced caches.

### [TICKET-P8-002] Offline Read Cache & Snappy Startup
**Goal:** Products, the user's own ratings, and the recents list render instantly from disk on launch and stay readable with no connectivity — the supermarket case, where the user scans something they have already looked at.
**Depends on:** P8-001.
**Architecture:**
- `lib/offline/store.ts` — typed, versioned, **user-namespaced** JSON store (`v1/{userId}/…`) over `expo-file-system`. Namespacing is not optional: the anon→registered upgrade and account switching must never leak one user's votes into another's view. A schema-version mismatch wipes rather than migrates.
- `hooks/use-cached-resource.ts` — stale-while-revalidate. Paint from cache in the first frame (no spinner on a cache hit), revalidate in the background, swap on success, keep showing cache plus an "offline" indicator on failure. This is what actually delivers "snappy".
- Three caches: product-by-barcode (LRU-capped ~200), the `/api/users/me/ratings` payload, and the recents list (persist the existing provider's state).
- **Index the cached ratings list by barcode and have the product screen read "my rating" from it** instead of calling `/api/ratings/me/:barcode`. This removes a round trip per product open, online as well as off.
**Correctness trap to fix here:** `lib/api.ts` throws a raw `TypeError` from `fetch` on network failure, not an `ApiError`. P5-001's not-found branch checks `err.status === 404`, so it is safe today — but it is one refactor away from showing "This product isn't in the database yet — add it?" to someone who is merely offline. Introduce a typed `NetworkError` so "offline" and "the server said no" are structurally distinguishable.
**Acceptance Criteria:**
- [x] Recently Opened survives a cold start.
- [x] Opening a previously viewed product with no network renders name, brand, image, nutrition, and the user's own rating from cache — no spinner, no error screen.
- [x] The product image renders offline (`expo-image` with `cachePolicy="memory-disk"`).
- [x] Cached content paints before any network request resolves; fresh data swaps in when it arrives without a visible flash.
- [x] An "offline" indicator appears when revalidation fails and clears on success.
- [x] Scanning an *uncached* barcode offline shows an offline message — **not** the "Product not found / Add this product" state.
- [x] The Home tab renders the cached ratings list offline; pull-to-refresh surfaces the offline state rather than emptying the list.
- [x] The product screen sources "my rating" from the cached ratings list instead of a second request.
- [x] Caches are namespaced per user id; signing out or switching accounts never shows another user's data.
- [x] The product cache is LRU-capped (~200); a schema-version bump wipes rather than migrates.
- [x] `lib/api.ts` distinguishes network failure (`NetworkError`) from HTTP errors (`ApiError`).

### [TICKET-P8-003] Anonymous Ratings — Durable and Visible
**Goal:** Anonymous users can rate products and see those ratings, and the ratings survive both an app restart and the upgrade to a registered account.

**Findings (analysis 2026-07-29) — the original framing ("stored locally, then moved to the profile on register") is not the work this needs:**
- **Anonymous ratings are already stored server-side.** `POST /api/ratings` is guarded by `requireAuth` only (`routes/ratingRoutes.ts:12`), and Supabase anonymous sessions satisfy it. `syncUser` already creates the backing `User` row for an anonymous session, normalising the empty-string email to `null` so the `@unique` constraint isn't violated (`controllers/userController.ts:8-30`).
- **The upgrade path already preserves identity.** `upgradeAccount` calls `supabase.auth.updateUser({ email, password })` on the *existing* session (`features/auth/index.ts:27-29`) — Supabase's documented anonymous-upgrade path, which keeps the same user id. The ratings are therefore already attached to the right user the moment the upgrade completes. **No migration code is needed, and none should be written.**
- **What is actually broken is durability.** The session is not persisted on native (see **P8-001**), so every cold start mints a *new* anonymous user id and silently orphans the previous session's ratings. This is the entire "my votes disappeared" problem.
- **What is deliberately hidden is visibility.** Three UI gates keep anonymous users from seeing ratings they already own: the Home tab skips the fetch (`app/(tabs)/index.tsx:248`) and renders a sign-up empty state instead (`:318`), and the product screen skips the `/api/ratings/me/:barcode` lookup for anonymous sessions (`app/(app)/product/[barcode].tsx:390-393`), so a returning anonymous user never sees their own score pre-filled.

**Why not local storage:** a local store would need a merge strategy on upgrade (local vs. server, duplicate detection, clock skew between the two). The id-preserving upgrade above makes all of that unnecessary. Persisting the *session* solves the same user-visible problem with a fraction of the surface area.

**Depends on:** **P8-001** (persist the Supabase session). Without it, nothing else in this ticket is durable — do not start here.

**Implementation:**
- Land P8-001 first.
- Remove the anonymous gate in `fetchRatings` (`app/(tabs)/index.tsx:248`) and render the real ratings list for anonymous users. Keep a *softer* sign-up prompt above the list ("Create an account so these don't stay tied to this device") rather than replacing the list with it.
- Remove the `isAnonymous` short-circuit on the existing-rating lookup in the product screen so an anonymous user re-opening a product sees their previous score pre-filled and the button reads "Update rating".
- Leave every contribution gate exactly as it is. This ticket is about ratings only — `requireRegistered` still guards submissions, edits, verification votes, and label extraction.
- Update `docs/architecture/frontend.md` (the P4-001 note stating guest users see a prompt *instead of* ratings) once this ships.

**Edge case to handle:** if an anonymous user tries to upgrade to an email that already has an account, `updateUser` fails and their anonymous ratings stay on the anonymous id. Surface a clear error ("That email is already registered — sign in instead"). Merging two existing accounts is explicitly out of scope.

**Acceptance Criteria:**
- [x] An anonymous user can submit a rating and, after force-quitting and relaunching, still sees it (requires P8-001).
- [x] An anonymous user's Home tab lists their own ratings instead of the sign-in empty state.
- [x] A sign-up prompt still appears for anonymous users, alongside the list rather than in place of it.
- [x] Re-opening a previously rated product as an anonymous user pre-fills the existing score and the submit button reads as an update.
- [x] Upgrading an anonymous account to email/password keeps every previously submitted rating attached, with no migration step and no duplicates.
- [x] Upgrading to an email that already exists shows an actionable error and does not lose the anonymous ratings.
- [x] Anonymous users still cannot submit products, propose edits, or cast verification votes — all contribution gates unchanged.

### [TICKET-P8-004] Offline Rating Submission (Outbox)
**Goal:** Let a user rate a product with no connectivity and have it sync later.
**Depends on:** P8-002.
**Why ratings are safe to queue — and nothing else is:** a rating is solely owned by one user and `POST /api/ratings` upserts on `(userId, productId)` (`ratingController.ts:57`), so replay is idempotent and last-write-wins is *correct* — the local value is the user's latest intent. There is no genuine conflict to resolve. This does **not** hold for product submissions, edits, or peer votes: those depend on server state invisible offline (image plausibility checks, the one-pending-edit `409`, the self-vote `403`). Scope the outbox to ratings only; contribution flows stay online-only.
**Implementation:** `lib/offline/outbox.ts` — a persisted queue of `{ barcode, taste, comment, queuedAt }`, flushed on foreground or reconnect.
**Acceptance Criteria:**
- [x] Submitting a rating offline shows immediate success and the value persists locally.
- [x] Queued ratings flush automatically on reconnect or next foreground.
- [x] The queue survives an app restart.
- [x] Replay is safe: re-sending a rating for an already-rated product updates rather than duplicates.
- [x] Multiple offline edits to the same product collapse to a single queued write (latest wins).
- [x] A queued rating is visibly marked "not yet synced"; the marker clears on success.
- [x] A permanent failure (4xx that is not auth) drops the item with a user-visible message; transient failures retry with back-off.
- [x] Product submissions, edits, and peer votes are **not** queued — they show an offline message and remain online-only.

**Choices taken (2026-07-29, as shipped):**
- **Connectivity detection.** No `@react-native-community/netinfo`. `AppState` foreground plus failure-driven retry drives the offline banner and the outbox flush; pull-to-refresh drains the queue too. Revisit only if the UX proves sloppy in practice.
- **Session storage adapter (P8-001).** AsyncStorage — the path Supabase documents and tests. `@react-native-async-storage/async-storage` is a hard dependency now (a native rebuild is required); `jest.config.js` maps it to the package's in-memory jest mock.
- **Cache substrate.** JSON documents via `expo-file-system` (`lib/offline/store.ts`), with AsyncStorage as the fallback where there is no document directory (web, tests). Not SQLite — see the substrate decision above.

### [TICKET-P8-005] Close the Remaining Offline-Queue Timing Gaps
**Goal:** Switching accounts or restarting at an unlucky moment can never show, hide or misfile a queued rating.
**Context:** PR #249 fixed offline ratings that vanished or reverted. Its final review passed and left four narrow gaps, each reproduced with a probe or a surviving mutation.
**Implementation:**
- `runFlush` returns `remaining: []` both for "queue is empty" and "abandoned because the user changed". Give `FlushResult` an explicit `aborted` flag, so an abandoned pass can't clear the "Not synced yet" badges. The post-loop user check has no test today.
- `upsertCachedRating` re-reads the active user after its own disk read. Pass the flush's user down to it, so user A's rating can't land in user B's cache in that window.
- `flushOutbox`'s shared `inFlight` promise isn't per user: a flush requested by B while A's is running returns A's.
- `fallbackRatingBase` only looks at the in-memory products cache, so it doesn't help on a cold start. Read from disk, or correct `frontend.md`, which says "cached anywhere".
**Acceptance Criteria:**
- [ ] A user switch at any await during a flush leaves both users' caches, queues and badges correct, covered by tests.
- [ ] Removing any single active-user check fails a test.
- [ ] A queued rating whose product is only cached on disk still shows after a cold start.

## Phase 9: Agentic Dev Team Infrastructure

Follow-ups from setting up the agentic dev team (`docs/architecture/agent-dev-team.md`,
`docs/architecture-decision-records/0004-agentic-dev-workflow.md`) that were deliberately
documented rather than built as part of that change.

### [TICKET-P9-001] Implement ADR03 - Cheaper DEV/PROD
implement adr 0003, but make changes for dev - target is identical setup for dev and prod

### [TICKET-P9-002] Wire Supabase Test Secrets for E2E CI
**Goal:** Make the `e2e` job in `.github/workflows/test.yml` actually pass in CI instead of failing loudly for lack of config.
**Context:** `bread-sheet-app/e2e/*.spec.ts` exercises real Supabase auth (guest sign-in), same as manual testing — there is no mocked-auth path. The job reads `EXPO_PUBLIC_SUPABASE_URL` / `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY` from repository *variables* (not secrets — both are `EXPO_PUBLIC_*` values Expo bakes into the client bundle, so they're already public, same as in `bread-sheet-app/.env`).
**Implementation:**
- Decide whether CI points at a dedicated test Supabase project or the existing dev one; a dedicated project avoids E2E runs polluting real dev data (guest users, ratings).
- Add the two values in GitHub repo settings under Settings → Secrets and variables → Actions → **Variables** — a deliberate, human action, not something a dev-team run should do itself per its guardrails.
**Resolved differently (PR #199, 2026-11-08):** the hosted project became unreachable from 2026-11-06 and took the job down with it. So the job now starts a local Supabase stack inside CI from `supabase/config.toml`, and uses no project and no repo variables. See `docs/architecture/frontend.md` § Web E2E. The hosted project the Maestro job and the dev server still depend on is tracked in P9-010.
**Acceptance Criteria:**
- [x] `e2e` job in `.github/workflows/test.yml` passes on a PR.
- [x] The Supabase project used for CI is documented (which one, and why) in `docs/architecture/agent-dev-team.md`. None is used; the local stack and why it replaced the hosted one are documented there and in `frontend.md`.

### [TICKET-P9-003] Android Emulator + Maestro E2E Coverage
**Goal:** Cover the native-only flows (camera, barcode scan, on-device OCR) that Playwright/Expo-web structurally can't reach, per the "Follow-up: Android emulator + Maestro (not built)" section of `docs/architecture/agent-dev-team.md`.
**Context:** the reviewer test-matrix wiring (both harnesses — `.claude/agents/dev-reviewer.md` and `agent-team/src/agents/reviewer-agent.ts`, plus the shared contract in `agent-team/src/prompts/guardrails.md`) is already done, applied directly rather than through an agent run — it edits harness files outside every pillar's write scope, which is exactly what the OS-level sandboxing + coordinator-owned git (see `docs/architecture/agent-dev-team.md`) now exists to prevent any agent role from doing. It's a no-op today (conditional on a `test:maestro` script that doesn't exist yet) and will start running the moment this ticket adds one. This ticket is entirely `bread-sheet-app/`-pillar work now — a single implementer run should be able to complete it.
**Implementation:**
- Install Android SDK + create an AVD (locally and/or as a CI-hosted emulator action) and add the `test:maestro` script to `bread-sheet-app/package.json`.
- Install [Maestro](https://maestro.mobile.dev) and author its declarative YAML flows for the camera/scan paths.
**Acceptance Criteria:**
- [x] Android emulator runs locally (or in CI) without manual per-run setup.
- [x] At least one Maestro flow exercises barcode scanning end-to-end against a debug build.
- [x] The reviewer's already-wired conditional step actually runs (confirms `test:maestro` exists and the reviewer's test matrix picks it up — no reviewer-side code change needed).

### [TICKET-P9-004] Live Dry-Run of the Agentic Dev Team
**Goal:** Verify the `/dev-team` (Claude Code) and `agent-team` (Mastra) harnesses end-to-end against a real ticket and a real model, not just the config/ticket-parsing checks done while building them.
**Context:** The Mastra harness's config fail-fast behavior and ticket parsing were verified directly, but no full run happened — the environment it was built in has no outbound network to any LLM provider.
**Acceptance Criteria:**
- [ ] `npm run dev-team -- <TICKET-ID>` (from `agent-team/`, with a real `ANTHROPIC_API_KEY`) runs a small open ticket to a PR or a documented `BLOCKED` doc.
- [ ] `/dev-team <TICKET-ID>` does the same from a Claude Code session.
- [ ] Both runs' findings docs and guardrail behavior (worktree isolation, reviewer-only PR, bounded retry) are compared and any drift between the two harnesses is fixed or documented.

### [TICKET-P9-005] Agentic Exploratory QA Environment
**Goal:** An environment where an LLM agent drives the real app on an emulator, explores it against a charter rather than a script, and produces bug reports as GitHub issues — the surface neither Playwright (no camera, no backend behind it) nor the Maestro flows (pre-written assertions) can reach.
**Context:** Replaces the "E2E Testing Flow - Agents can run and control emulators" note that previously sat in Future Plans. Full design in `docs/P9-005-implementation-plan.md`. Two constraints drive it: the agent needs a perception/action loop (`maestro hierarchy` for structure, `adb exec-out screencap` for pixels, `adb shell input` + `breadsheet://` deep links to act), and per ADR 0004 the setup must not be Claude-specific. That rules out driving it through one harness's shell and image tools, so the driver is a library behind an **MCP stdio server** the coordinator spawns outside the agent's sandbox — the exposed tool list becomes the agent's whole capability list, with no generic shell tool. Reuses `bread-sheet-app/scripts/test-maestro.js` (P9-003) via a new `--session` mode rather than rewriting it. Blocked-ish on P9-006: it needs a throwaway Supabase, since `signInAnonymously()` is the only auth path and has no mock. P9-002 settled CI on a local stack (`supabase/config.toml`), which is the likely answer here too.
**Implementation:**
- Determinism first (`server/`): `OFF_MODE=live|mock` (the Open Food Facts call has no mode flag today), a `prisma/seed.ts` fixture set, `LOG_FORMAT=pretty|json` split from `NODE_ENV`, config-driven rate limits.
- `--session` / `--session-down` in `test-maestro.js`; extract its SDK/Java/adb resolution into `scripts/lib/android.js`.
- `scripts/qa-driver/` — library + MCP stdio server + CLI. `describe` (structured text of the screen) must complete a charter unaided; screenshots are evidence always, model input only under `QA_VISION=on`.
- `agent-team/`: `qa-guardrails.md`, `qa-handoff.ts` (Zod finding schema), `qa-agent.ts` via `@mastra/mcp`, `AGENT_MODEL_QA`, `npm run qa-team`. Claude Code gets `.mcp.json` + `/qa-run` as one consumer among several.
- Charters in `docs/qa/charters/`, seeded-defect evals in `docs/qa/evals/` (`npm run qa-eval`) scoring providers on found/missed/false-positive/cost.
- Hosts: self-hosted runner on the Mac mini (`.github/workflows/qa-explore.yml`, nightly), parity on the CachyOS PC. macOS gaps: JDK discovery under `/Library/Java/JavaVirtualMachines`, `-gpu host` on Apple silicon, and the Linux-only podman socket in `docker-compose.yml`.
**Acceptance Criteria:**
- [ ] A real session runs end to end: guest sign-in → deep-link a seeded barcode → product screen → rate → `reset` reproduces it.
- [ ] The same charter completes on two providers — one via the MCP server from a Claude Code session, one via `npm run qa-team` on a non-Anthropic model.
- [ ] `npm run qa-eval` finds the seeded defect and produces a working repro; at least one `QA_VISION=off` run passes.
- [ ] The QA agent needs no new sandbox binds (no Android SDK, no Maestro, no `~/.android`) and the server exposes no generic shell tool.
- [ ] A confirmed finding becomes a GitHub issue with a replayable repro, filed by the coordinator rather than the agent.
- [ ] Session and eval both run on the Mac mini and the CachyOS PC.
- [ ] `test:e2e` and `test:maestro` still green after the `scripts/lib/android.js` extraction.

### [TICKET-P9-006] Self-Contained E2E: Local Supabase + Runnable Worktrees
**Goal:** `npm run test:e2e` and `npm run test:maestro` run in a fresh `/dev-team` worktree with no human step and no real credentials.
**Context:** Every P6-009 agent hit "No Supabase config": a worktree has no gitignored env files, agents are forbidden to read, copy or symlink them, and the runs were only unblocked by the user handing the values over to be passed inline. A local Supabase stack, whose demo keys aren't secrets, removes the secret entirely and stops test runs creating anonymous users in the real project. A first attempt (`npx supabase start` on rootless podman) failed with "can't fork" in `supabase_db`; the cause is unconfirmed (`pids.max` was 2048), so capture `podman logs supabase_db_<project_id>` before the CLI removes the container. Overlaps P9-002 (CI) and P9-005 (QA sessions), which both want a throwaway Supabase.
**Progress (PR #199):** `supabase/config.toml` is committed (CLI 2.122.0 template plus `enable_anonymous_sign_ins = true`). Unused services are excluded with `supabase start --exclude …`, not in the config. CI's Playwright job runs on that stack, and README.md § Web E2E documents the local commands, including `DOCKER_HOST` for podman. That workflow has not yet been run on rootless podman, so the "can't fork" failure above is still open. The first bullet below is done except for that check; the rest is untouched.
**"can't fork" root cause found (P6-008, 2026-11-08):** the Supabase CLI's Docker SDK sends `PidsLimit: 0` (Docker: unlimited) and podman 6.1.4's compat API applies it literally as `pids.max = 0`, so every `fork` in the container gets `EAGAIN`. The P6-008 reviewers got `supabase start` working with a throwaway shim on the `DOCKER_HOST` socket that rewrites it to `-1`. Requirements learned the hard way: it must be a **raw byte relay** (`net.createServer`) patching only the `POST …/containers/create` body and its `Content-Length`. An HTTP re-serialising proxy breaks the SDK's attach/`Upgrade` hijack and hangs `gotrue migrate`. Keep-alive must be preserved (`Connection: close` → `unexpected EOF`), and the socket path must be short (unix sockets cap at ~108 bytes, and an agent's scratch dir is longer). Durable options, in order: report it upstream and pin the fix; run the stack under real Docker; or commit a dev-only shim under `scripts/`, documented in README § Web E2E. Details: `docs/P6-008-findings.md` § Resolution of all prior blockers and follow-up 2. Separately, `failed to open /dev/net/tun` or `overlay is not supported` from podman means the host is running a kernel whose modules were removed by an upgrade; reboot.
**Implementation:**
- Commit `supabase/config.toml` (`enable_anonymous_sign_ins = true`, unused services excluded) and document the podman socket (`DOCKER_HOST`) in README.md.
- Have `scripts/test-maestro.js` and the Playwright `webServer` default to the local stack's URL and demo key when nothing is exported (the emulator uses `10.0.2.2`).
- Have the `/dev-team` coordinator prepare the worktree before spawning agents: `npm ci` in both packages, Postgres up (with the `GCLOUD_ADC_PATH` podman-compose workaround), local Supabase up, non-secret local values from a checked-in template.
- **Two specs need a backend (P6-007 follow-up 4):** `e2e/auth.spec.ts` and `e2e/scan-tab.spec.ts` are the only Playwright specs that don't mock `GET /api/users/me/ratings`, and they're the two that fail locally with no server running, identically on `main`. Mock that call with `page.route()` like the other specs, or document that `test:e2e` needs the server up. Either way, a red result should mean a real failure.
**Acceptance Criteria:**
- [ ] In a fresh worktree, `test:e2e` and the full `test:maestro` pass with no env file present and no value supplied by the user.
- [ ] No real Supabase key appears in any committed file, findings doc or agent transcript.
- [ ] `docs/architecture/agent-dev-team.md` describes the worktree preparation.
- [ ] Rootless podman runs `supabase start` without a hand-built shim (upstream fix, real Docker, or a committed `scripts/` shim). The P6-007 reviewer hit the same `pids.max = 0` failure on 2026-11-09 and ran Playwright on a hand-built GoTrue instead.
- [ ] `auth.spec.ts` and `scan-tab.spec.ts` pass locally, or the README states which backend they need.

### [TICKET-P9-007] Playwright Spec for the GTIN Resolver
**Goal:** Make the web e2e suite cover the product flow, not just auth and the camera prompt.
**Context:** P6-009's Playwright run passed but never reached a product route (N-6 in `docs/P6-009-findings.md`). Only Maestro exercises the scan → `product/gtin/<gtin>` → `router.replace` → `product/<id>` hop, and Maestro needs an emulator. Expo web can deep-link straight into the resolver.
**Implementation:**
- A spec that signs in as guest, opens `/product/gtin/<seeded gtin>`, and asserts it lands on `product-screen` with an id URL.
- Cases for invalid code (`400` → manual sheet pre-filled) and unknown GTIN (`404` → add-product / guest gate), asserting the same `testID`s the Maestro flows use.
- Needs a deterministic backend (seeded product, mocked OFF — see P9-005's `OFF_MODE`); depends on P9-006 for config.
- Once that backend exists, also un-mock one assertion in `e2e/home-search.spec.ts` (P6-008). Today it mocks `/api/products/search` with `page.route()`, so no committed test hits the live endpoint (follow-up 7 in `docs/P6-008-findings.md`).
**Acceptance Criteria:**
- [ ] `npm run test:e2e` covers the resolver's found, `400` and `404` states.
- [ ] The spec fails if the resolver stops redirecting to `product/<id>`.

### [TICKET-P9-008] ESLint Coverage for Server Scripts and Lambda
**Goal:** Make `eslint .` in `server/` clean so whole-directory lint runs report real problems only.
**Context:** `npm run lint` only globs `src/**/*.ts`, but `eslint .` (which the `rtk` CLI proxy substitutes when lint runs interactively) reports ~97 pre-existing `no-undef` errors in `server/scripts/*.mjs` and `server/lambda/**`, which the flat config gives no Node globals. During P6-009 this read as a ticket failure until the reviewer traced it.
**Implementation:**
- Add a flat-config block with `globals.node` for `scripts/**/*.{js,mjs}` and `lambda/**/*.js`, or ignore build output explicitly.
- Optionally widen the `lint` script to the same scope so `npm run lint` and `eslint .` agree.
- **Also the app (P6-008 follow-up 8, again P6-007 follow-up 1):** `npm run lint` in `bread-sheet-app/` is
  red on `main`, with `scripts/test-maestro.js:1009` `'Buffer' is not defined`. Give `scripts/` Node globals
  there too. Every dev-team run since P6-008 has had to re-prove this error is pre-existing.
- **No workflow runs lint at all** (`grep -rn "run lint\|eslint" .github/workflows/` is empty), which is
  how both packages went red unnoticed. Add a lint step to the `server` and `app` jobs in `test.yml`.
**Acceptance Criteria:**
- [x] `npx eslint .` in `server/` exits 0.
- [x] `npm run lint` and `npx eslint .` report the same result.
- [x] `npm run lint` in `bread-sheet-app/` exits 0.
- [x] CI runs lint for both packages and fails the PR on an error.

### [TICKET-P9-009] Scheduled Tier 3 Teardown of the Dev Stack
**Goal:** A dev stack left running is torn down automatically after 3 days of uptime, so it can never quietly bill RDS + Fargate for weeks.
**Context:** Tier 3 (`infrastructure.md` § Pausing / Resuming) is the main dev cost lever, but it only runs when someone remembers. The first hand run (2026-11-07) also found a fifth cascaded resource (`aws_budgets_budget_action.stop_rds`) missing from the runbook table, a drifted `ecs.tf` image pin, and a three-month-old pause snapshot still billing. Full plan: `docs/P9-009-implementation-plan.md`.
**Implementation:**
- Daily scheduled GitHub Actions workflow running the runbook's Terraform steps under a new destroy-scoped OIDC role (`breadsheet-dev-teardown`), gated on RDS `InstanceCreateTime` ≥ 72 h, `DEV_AUTO_TEARDOWN=off|dry-run|on` (unset fails) and `DEV_KEEP_ALIVE_UNTIL`.
- Plan asserted in code (exactly five `delete`s) before snapshotting; snapshots tagged with the live image; automatic snapshots pruned to the newest two.
- `var.server_image` replaces the hardcoded pin; `scripts/dev-stack.sh resume` restores from the newest snapshot on its tagged image.
- `deploy-dev` skips while paused; Maestro fails fast with a "dev is paused" message.
**Acceptance Criteria:** see `docs/P9-009-implementation-plan.md` § Acceptance criteria.

### [TICKET-P9-010] Decide the Hosted Supabase Project's Future: Restore or Replace
**Goal:** A paused or deleted hosted Supabase project can no longer silently break dev sign-in and the Maestro job. That means a recorded decision on what the dev stage authenticates against, plus checks that name the failure when it happens.
**Context:** The dev server's `SUPABASE_URL` (SSM `/breadsheet/dev/SUPABASE_URL`, hand-set; `ssm.tf` ignores value changes) and the Maestro job's `EXPO_PUBLIC_SUPABASE_URL` / `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY` repo variables all point at the same free-tier project, `kxtkhyzrqkqeueovbwqi`. It was unreachable from 2026-11-06 and failed the Playwright job on every branch. By 2026-11-08 it was answering again (GoTrue `v2.197.0`, `/auth/v1/health` 200), but the cause was never confirmed, most likely an inactivity pause. PR #199 moved the Playwright job onto a local stack (P9-002), but Maestro can't follow it: its flows hit the deployed dev API, and that API validates tokens against `SUPABASE_URL`. So the dependency remains for dev sign-in, Maestro, and every manual test against dev. Dev is also paused by default (P9-009), so the project sees little traffic.
**Implementation:**
- Decide and record (an ADR, or `infrastructure.md` if it stays small). Options: keep the free project and document a restore runbook; move to a paid plan (weigh current pricing against ADR 0005's `budget_limit_usd = 45`); or replace it with a new project or self-hosted GoTrue on the dev stack. Replacing it means rotating the SSM parameters and repo variables together.
- Add a Supabase reachability check to the Maestro job's existing preflight (`test-native-e2e.yml`, "Preflight — is the dev API up?"). It should check `$EXPO_PUBLIC_SUPABASE_URL/auth/v1/health`, so an unreachable project fails with a named error instead of a timeout inside a flow.
- Fix the Maestro job's comment, which still cites "the same reasoning as the Playwright job in test.yml"; that job no longer uses repo variables.
- Optionally, report Supabase reachability from the dev server's own health check, so a paused project shows up in dev's monitoring and not just at sign-in.
- `server/src/middlewares/authMiddleware.ts` reads `process.env.SUPABASE_URL || ''` (and the key the same way). That breaks the fail-fast convention: move both into `configs/config.ts` and throw at startup when they are missing.
**Done (2026-11-08):**
- **Decision:** keep the free project and restore it by hand; revisit if it pauses again. Recorded in `infrastructure.md` § Hosted Supabase project, with a check command, the restore runbook and the rotation runbook.
- **Maestro preflight:** a new first step (`GET /auth/v1/health`, `Supabase project unreachable`).
- **Comment:** fixed.
- **Server config:** `SUPABASE_URL` and the key are validated in `config.ts` (`config.test.ts`).
- **Health check not changed:** the optional Supabase-reachability idea was rejected. The ECS container health check hits `GET /`, so tying that route to Supabase would let ECS restart a healthy task during a Supabase outage.
**Acceptance Criteria:**
- [x] The decision and the reason for it are written down, and `infrastructure.md` names the project the dev stage uses and how to restore or rotate it.
- [x] With the project unreachable, the Maestro job fails in preflight with an error naming Supabase. The `curl` / `case` logic was exercised against an unresolvable host (`000`, the error branch) and against the live project (`200`).
- [x] The Maestro workflow's comments describe its own Supabase dependency accurately.
- [x] The server refuses to start without `SUPABASE_URL` and its key.

### [TICKET-P9-011] Run Server Integration Tests Against a Real Postgres in CI
**Goal:** Behaviour that only exists in the database (trigram matching, partial unique indexes, raw-SQL
visibility filters) is checked on every PR, not once by hand during a review.
**Context:** Every server test mocks `../db.js`, and the CI `server` job has no Postgres. P6-008's
`pg_trgm` search was proved correct only by a reviewer's uncommitted 22-check harness against a throwaway
container: typo tolerance, `REJECTED` excluded in raw SQL, the GIN index actually used, cursor paging. A
refactor could silently regress all of it. P5-006's `one_pending_edit_per_product` partial index has the
same gap, and P6-007's `custom_product_name_unique` index will too. Follow-up 1 in
`docs/P6-008-findings.md`, which also describes the harness.
**Implementation:**
- A `services: postgres:18-alpine` block on the `server` job in `.github/workflows/test.yml`, with
  `npx prisma migrate deploy` against it.
- Integration tests under `server/src/__tests__/` that hit the real database, guarded on a dedicated env
  var so the default `npm test` stays DB-free locally. Start by promoting the P6-008 harness, then add the
  partial-index invariants.
- `prisma migrate diff` against the migrated database reports no drift.
**Acceptance Criteria:**
- [x] CI runs the real-DB suite on every PR touching `server/`, and it fails if `searchProducts` stops
      excluding `REJECTED` or stops matching "nutela" → "Nutella".
- [x] A second `PENDING` edit for one product is refused by the database in that suite.
- [x] `custom_product_name_unique` (P6-007): concurrent creates of "Negroni" / "negroni" / "Négroni " leave
      one row and `409 duplicate_name` carrying the winner's id, and a `REJECTED` row does not block the
      name. P6-007's unit "race" tests stage the `P2002` by hand, so they cover the error mapping, not the
      index; the reviewer proved the index once against a throwaway container (`docs/P6-007-findings.md`
      F6). Also cover the apply-time rename collision (edit auto-`REJECTED`), which P6-007 unit-tests but
      never reproduced live.
- [x] Locally, `npm test` without the guard var still needs no database.

### [TICKET-P9-015] Screen Improvements: No Accidental 5.0, Readable Score Colour, Smaller Photo, Search CTAs, Guest Wording, Home Chip Rows
**Goal:** Fix six concrete screen problems found in review: a product nobody has rated shows as
already rated at 5.0; the product photo pushes the submit button off screen on a typical phone; an
empty "All products" search is a dead end; the guest account copy claims ratings are "local only"
when they are stored server-side; Home's two chip-like rows (scope toggle, category filter) look
like a matching pair when only one of them changes what's searched; and the score badge's colour
is not checked for contrast against its background. Frontend only, no server change. Explore →
Groups (brief item 7) is explicitly out of scope — that's TICKET-P6-002 Slice B.
**Context:** `/home/claude/design-brief.md`, approved by the user 2026-12-25. Branches from
TICKET-P9-013 (keyboard/reconnect/scan tab), worked concurrently in a separate worktree — this
ticket avoids that agent's files (`app/(app)/product/gtin/[gtin].tsx`, `hooks/use-outbox.tsx`,
`hooks/use-cached-resource.ts`, `app/(tabs)/scan.tsx`) and keeps its own diff in
`app/(app)/product/[id].tsx` deliberately tight, extracting the taste slider and the score-colour
function into their own files instead of growing that one screen file further.
**Implementation:**
- `product/[id].tsx`'s taste state becomes `number | null` (never defaulted to `5`); `null` means
  "not chosen", and every check (`disabled`, the stepper's bounds, the badge) tests `=== null` /
  `!== null`, never truthiness, so `0.0` is a valid, distinct, chosen score. The slider (extracted
  to `components/taste-slider.tsx`) shows a grey `"–/10"` badge and a fully-hidden (not merely dim)
  filled track while unset, plus a `rating-score-hint` ("Choose a score first") next to a disabled
  Submit. Dragging, tapping the track, or the new `taste-step-minus`/`taste-step-plus` buttons set a
  value; − / + from the unset state jump straight to `5.0`. An existing rating still pre-fills.
  `accessibilityRole="adjustable"` with `accessibilityValue={{ min, max, now, text }}` (`text` is
  `"Not chosen"` while unset) plus `accessibilityActions` for increment/decrement. The offline
  submit path is unaffected — the Submit gate is independent of network state.
- The hero photo shrinks (260px → 140px) and switches `contentFit="cover"` → `"contain"` (whole
  pack visible, never cropped), in a tinted wrapper so the letterboxing doesn't show as bare
  background; the placeholder icon shrinks to match. Element order is unchanged — no floating/sticky
  submit bar, per the brief's explicit instruction; a product with extra lines (description, an
  "already rated" subtitle) can still require a small scroll, which the brief accepts.
- A zero-result "All products" search gains two actions — `home-search-add-custom` ("Add
  "\<query\>""`, routing to `/(app)/add-custom-product` with the query pre-filled via a
  consumed-once param) and `home-search-scan-barcode` (opens the existing manual-entry sheet) —
  gated on `hasSettled` for the *current* query (mirroring TICKET-P6-007's `hasSettled` fix for the
  "Create" button), never shown offline or on a failed search. The existing duplicate-name "Did you
  mean…?" gate and the guest sign-up gate on `add-custom-product.tsx` are unchanged.
- `app/(tabs)/profile.tsx`'s guest subtitle and `app/(tabs)/index.tsx`'s Home banner drop the "data
  is local only" / "don't stay tied to this device" wording (false — ratings are stored
  server-side under the anonymous user id) for copy describing the real limitation: no credential
  to sign back in with from another device. The sign-out confirmation warning is unchanged.
- Home's Mine/All scope toggle renders through a new, reusable `components/segmented-control.tsx`
  instead of two free-floating pill buttons, keeping the exact same
  `home-search-scope-mine`/`home-search-scope-all` testIDs. The category chip row
  (`category-chip-row`) moves from above "My Ratings" to below the heading, so it visually reads as
  filtering that list rather than as a second scope toggle.
- New `lib/score-color.ts`: `scoreFillColor(score)` is the pre-existing amber→green gradient,
  unchanged, kept for the slider's track fill/thumb only. `scoreTextColor(score, theme, size)` is
  the one shared function colouring a score as **text** (the badge, Home's `ScoreBadge`) — derived
  from the same gradient via an HSL lightness search until the WCAG contrast ratio against the real
  screen background (`#fff` light / `#151718` dark) clears 4.5:1 (small text) / 3:1 (large score),
  checked numerically for every 0.5-step score 0–10, both themes, both sizes.
**Acceptance Criteria:**
- [x] A product with no existing rating shows a `"–/10"` badge, an empty (not dimly-filled)
      slider track, and Submit disabled with a visible "Choose a score first" hint; dragging,
      tapping the track, or the step buttons set a value, and − / + from the unset state land on
      `5.0`. `0.0` is reachable and distinguishable from the unset state (verified via a test that
      does not rely on truthiness). An existing rating still pre-fills. The slider's
      `accessibilityValue.text` reads `"Not chosen"` while unset. The offline submit path is
      unaffected.
- [x] At 412×915 (a stand-in for 1080×2400@420dpi at font scale 1.0, the environment's actual
      rendering ceiling) a plain packaged product (no description) shows name, score and the
      Submit button with no scroll required; the hero photo uses `contentFit="contain"` (whole
      pack visible) at a reduced height; the placeholder icon is reduced to match; no floating or
      sticky submit bar was added.
- [x] A zero-result "All products" search — only once that exact query has settled, never while
      offline or on a failed search — offers `home-search-add-custom` (routes to
      `add-custom-product` with the query pre-filled) and `home-search-scan-barcode` (opens the
      manual-entry sheet); the duplicate-name gate and guest sign-up gate on the create screen
      still fire.
- [x] The guest subtitle (profile tab) and the Home guest banner no longer claim ratings are
      local-only/device-tied, and read consistently with each other; the sign-out confirmation
      copy is unchanged.
- [x] Home's Mine/All scope control is visually distinct from the category chip row (a segmented
      control vs. chips) and the chip row renders under the "My Ratings" heading, not above it;
      `home-search-scope-mine`/`home-search-scope-all` and `category-chip-row` testIDs are
      unchanged and every existing Playwright/Maestro flow that asserts on them still passes.
- [x] `scoreTextColor` clears 4.5:1 (small) / 3:1 (large) contrast against the real light and dark
      screen backgrounds for every 0.5-step score from 0 to 10, verified by a test that computes
      the ratio numerically (not by eye); the track fill colour is unchanged.
- [x] `npm run lint`, `npx tsc --noEmit`, `npm test` all pass in `bread-sheet-app/`.

### [TICKET-P9-014] Fix Unreliable Product Lookups (`GET /api/products/gtin/:gtin`)
**Goal:** A barcode scan or manual entry for a product not yet cached locally resolves reliably, instead
of intermittently telling the user "Could not look up this product. Please try again." for a product
that in fact exists.
**Context:** Hands-on testing against the real AWS dev server found `GET /api/products/gtin/:gtin`
failing on 5 of 11 lookups of uncached GTINs — including the same code failing, then succeeding, on a
later attempt. Each failure came back in about 2.5 s or less, so this is unlikely to be the previous 5 s
per-request timeout. The *exact* upstream (Open Food Facts) status behind these failures was never
confirmed — this ticket does not claim to know it. `services/productService.ts#fetchFromOpenFoodFacts`
had three structural gaps regardless of the exact cause: it sent no custom `User-Agent`, although Open
Food Facts requires one of the form `AppName/Version (contact)`; it made a single attempt with no retry;
and a non-ok response became a plain `Error`, which `errorHandler` turned into a generic `500` with no
`code` and no server-side record of what the upstream actually said (CLAUDE.md: a dependency failing
should be a `502`/`503` with a `code`, never a generic `500` — see `services/geminiDeadline.ts`). On the
app side, the GTIN resolver's `400`/`404`/offline states are already specific, but its generic `error`
state showed the same copy for every non-400/404/offline failure, including a 5xx that hides the "add
this product" path for an unknown barcode.
**Implementation:**
- Send a custom `User-Agent` on every Open Food Facts request: `BreadSheet/<package version>
  (https://github.com/fabelhaft-io/bread-sheet)` — a fixed constant, never an email address.
- One short, bounded retry: at most 2 attempts total inside a budget well inside the app's and API
  Gateway's own limits (30 s at the gateway; aim for at most ~8 s total). Retry only on a network
  error/timeout or a 5xx — never on `404` (OFF's legitimate "not in catalogue" answer) or `403`. A `429`
  must never be hammered: honour a small `Retry-After` only if it still fits the remaining budget,
  otherwise fail without a second attempt.
- On final failure, answer `503 { code: 'upstream_unavailable' }` (or `502`, consistent with the existing
  `services/geminiDeadline.ts` convention) instead of a generic `500`.
- Log a structured warning per failed attempt (upstream status, attempt number, duration, gtin — no
  secrets) so a recurrence is diagnosable from CloudWatch.
- `app/(app)/product/gtin/[gtin].tsx`'s generic error state shows plain, specific copy for this failure
  (e.g. "The product database isn't answering right now. Please try again in a moment.") through the
  existing `formatApiError` chokepoint (5xx never shows the raw server message), with the existing "Try
  again" button unchanged. The screen's title also moves off `_layout.tsx`'s static "Looking up…" once
  it lands on an error/not-found state.
- No other UI changes, and no change to the existing "empty OFF product name → persisted as `Unknown
  Product`" behaviour — that's a known, documented open question, not something this ticket fixes.
**Acceptance Criteria:**
- [x] `fetchFromOpenFoodFacts` sends the `BreadSheet/<version> (https://github.com/fabelhaft-io/bread-sheet)`
      User-Agent on every request.
- [x] A network error/timeout or 5xx triggers exactly one retry, then succeeds if the retried request
      succeeds (verified with a test using fake timers).
- [x] A `404` or `403` from Open Food Facts is never retried.
- [x] A `429`'s `Retry-After` is honoured only when small and within the remaining budget; otherwise the
      lookup fails without hammering OFF again. The total retry budget never exceeds ~8 s end to end.
- [x] Exhausting the retry answers `503 { code: 'upstream_unavailable' }` (or `502`, matching the
      existing convention) — never a generic `500` and never the raw upstream message.
- [x] A structured warning is logged for each failed attempt, naming the upstream status, attempt number,
      duration and gtin, with no secrets.
- [x] The GTIN resolver's error state shows the new plain copy for this failure (verified via
      `lib/format-error.ts`'s existing 5xx rule — the raw server message is never rendered) and the
      screen's title is no longer "Looking up…" once on that state.
- [x] `npm run typecheck`, `npm test` pass in both `server/` and `bread-sheet-app/`.

### [TICKET-P9-016] A Failed Sign-Out Must Not Delete Unsent Ratings
**Goal:** Signing out without a connection never costs the user data.
**Context:** Found in the P9-013 browser test. Supabase keeps the session when its sign-out request fails,
but `features/auth#signOut()` called `clearAllCaches()` regardless: the user stayed signed in and every
rating still waiting in the outbox was deleted without ever being sent.
**Implementation:** Clear the caches only once the session has ended; otherwise keep everything and say the
user is still signed in. Signing out keeps needing a connection (allowing it offline is a product decision).
**Acceptance Criteria:**
- [ ] Offline sign-out with a queued rating: still signed in, told why, and the rating is sent after reconnecting.
- [x] A server failure keeps the data too, without blaming the connection.
- [x] A successful sign-out still clears every cache and the outbox.
- [x] The message is visible on web as well as on native.

### [TICKET-P9-012] Prove the Rate Limiters Actually Throttle
**Goal:** "Rate-limited" in an acceptance criterion means a test saw a `429`, not that a middleware is
mounted.
**Context:** `userLimiter`, `apiLimiter` and `authLimiter` are stubbed in all seven controller suites, so
no test in the repo has ever driven one to `429`. P6-008 could only prove that `/api/products/search` mounts
`userLimiter`. Follow-up 5 in `docs/P6-008-findings.md`.
**Implementation:**
- One shared test that boots the real `app` with low limits (via config, not a code fork), drives each
  limiter past its window, and asserts `429` plus the rate-limit copy `formatApiError` expects.
- A table of `(method, path, limiter)` for every limited route, so a newly added route without its limiter
  fails the test.
**Acceptance Criteria:**
- [x] Each limiter is driven to `429` in a test.
- [x] Every route that should be rate-limited is listed, and removing a limiter from one fails the suite.

### [TICKET-P9-013] Fix Four Bugs Found in Hands-On Testing of the Real Release APK
**Goal:** Four bugs found by hand against the real release APK (Android, API 37 emulator, Expo SDK 58,
edge-to-edge) are fixed: the keyboard no longer covers an input field, a device that regains connectivity
while the app stays open self-heals its offline indicators and the rating outbox within ~30 s, denying
camera permission does not dead-end the scan tab, and the torch button no longer overlaps the manual-entry
dock.
**Context:** Hands-on testing surfaced these independently; none share a root cause, but all four were
found on the same pass and are tracked together.
**Implementation:**
- **Bug 1 (keyboard covers input):** several screens' `KeyboardAvoidingView` used `behavior={ios ?
  'padding' : undefined}` — an `undefined` `behavior` is a documented no-op on Android, and this app's
  edge-to-edge build no longer resizes the window around the keyboard the way `adjustResize` used to, so
  `KeyboardAvoidingView` is the only thing left raising the content. Two screens (`product/[id].tsx`,
  `manage-categories.tsx`) had no `KeyboardAvoidingView` at all. A new shared `components/
  keyboard-avoiding-screen.tsx` (`KeyboardAvoidingScreen` + `computeKeyboardAvoidingBehavior`/
  `computeKeyboardVerticalOffset`) is the one wrapper for every screen/sheet with a `TextInput`, applied
  across all affected screens and sheets; `hooks/use-fit-to-screen.ts` was updated to ignore
  keyboard-driven viewport shrinkage when deciding whether to compact.
- **Bug 2 (offline recovery doesn't self-heal):** after connectivity returns while the app stays open, the
  rating outbox must drain and every offline indicator must clear within ~30 s, without reintroducing the
  bugs PR #249 fixed, staying within the 100 req/15 min per-IP budget, and distinguishing `NetworkError`
  (must notice reconnection within ~30 s, never a long back-off) from 5xx/429 (must still back off).
  `hooks/use-outbox.tsx` grew a self-rescheduling `setTimeout` poll loop, gated on the app being active, a
  signed-in user, and either something queued or a screen reporting offline via a new `reportOffline(id,
  isOffline, onReconnect?)`; a successful `probeConnectivity()` also calls `clearOutboxBackoff()` (resets
  every queued item's `nextAttemptAt` so a stale 5xx/429 back-off doesn't outlive a confirmed
  reconnection) and every currently-registered screen's `onReconnect` callback. The Home tab, the product
  screen, and the gtin resolver each register their own id; the Home tab's resource (the ratings list) is
  covered by the existing `ratingsVersion`/`reseed()` mechanism, while the product screen's `onReconnect`
  re-runs its own cached-resource fetch and the resolver's re-runs its lookup (there is no stale value to
  reveal there, only a lookup that never ran). A `mountedRef` guard fixes a real timer-leak bug found while
  testing this: a consumer's `reportOffline(id, false)` unmount cleanup is not guaranteed to run before the
  provider's own unmount cleanup, and the late call could otherwise schedule a real timer with nothing left
  mounted to ever clear it.
- **Bug 3 (camera permission dead end):** `app/(tabs)/scan.tsx` now reads `canAskAgain` off
  `useCameraPermissions()`'s status: while true, unchanged ("Allow Camera" → `requestPermission()`); once
  Android stops offering its own dialog, the copy changes and the button opens the system Settings screen
  instead (`Linking.openSettings()`). The status is re-checked on every navigation focus (`useFocusEffect`)
  and now also on every `AppState` 'active' transition while the tab is focused — returning from Settings
  is an app-foreground event, not a navigation-focus event, so the focus-only recheck missed the case where
  the tab was already the focused one when the user backgrounded the app to grant the permission. Neither
  recheck mechanism can itself open a prompt or re-trigger a scan; both only read the current OS status.
- **Bug 4 (torch/manual-entry overlap):** the torch button and the manual-entry dock were two
  independently `position: 'absolute'`-ed views, each pinned by a guessed `bottom` offset sized against the
  other's assumed height. Merged into one flow-laid-out `bottomControls` container so Yoga stacks them by
  real measured height — they cannot overlap regardless of font scale or screen size.
**Acceptance Criteria:**
- [ ] On Android, every screen/sheet with a `TextInput` keeps the field (and, where relevant, the submit
      button) visible above the keyboard.
- [x] A device that goes offline with the app open and later regains connectivity sees the rating outbox
      drain and every visible offline indicator (Home tab, product screen, gtin resolver) clear within
      ~30 s, with no user action and no extra requests while nothing is queued or offline.
- [x] A struggling backend (429/5xx) still backs off per `backoffFor`; a plain loss of signal never grows
      past the base ~30 s cadence.
- [x] Denying camera permission until Android stops offering its own dialog shows a "turned off in
      settings" message and opens the system Settings screen; granting it there and returning to the app
      (with or without switching tabs) lets the scan tab work with no restart.
- [x] Neither permission recheck mechanism re-triggers a scan or a permission prompt by itself.
- [x] The torch button and manual-entry dock never overlap, verified structurally (shared flow-laid-out
      parent, neither independently absolute-positioned) since unit tests cannot measure real pixel layout.
- [x] `npm run lint`, `npx tsc --noEmit` and `npm test` all pass in `bread-sheet-app/`.
- [ ] The visual result of all four fixes is still confirmed on a real device/emulator — unit tests prove
      the logic, not the pixels.

### [TICKET-P9-017] Layouts for Foldables and Tablets
**Goal:** The app uses the extra width it's given — a folding phone unfolded, a tablet, a browser window —
instead of stretching the same single-column phone layout edge to edge, while staying pixel-identical on a
normal phone and never losing in-progress state (typed text, a chosen score, an open sheet, a scroll
position, a search query) when the window crosses a size boundary mid-session (the fold/unfold case).
**Context:** The brief specified window-width breakpoints (never device type or split-screen count, which
can't be queried reliably): compact <600dp, medium 600–839dp, expanded ≥840dp. `app.json` keeps
`"orientation": "portrait"` — this ticket is about layout at a given size, not rotation. Table-top/hinge
postures are explicitly out of scope.
**Implementation:**
- `hooks/use-window-class.ts` — `useWindowClass()` off `useWindowDimensions()` (never device sniffing),
  exporting the three breakpoints, `FORM_MAX_WIDTH` (560), `DIALOG_MAX_WIDTH` (480),
  `GRID_CONTENT_MAX_WIDTH` (900), `gridColumns(containerWidth, minCardWidth, maxColumns)`, and
  `useSideRail`/`useDialogPresentation` flags.
- `components/responsive/centered-column.tsx` (`CenteredColumn`) and `components/responsive/
  responsive-grid.tsx` (`ResponsiveGrid`) — pure style/layout wrappers, never swapping which component
  tree renders, so a resize restyles in place rather than remounting. `ResponsiveGrid` measures its own
  `onLayout` width (not the raw window width), since a grid beside a side rail or in a two-column screen
  is narrower than the window.
- Side rail (medium+): `app/(tabs)/_layout.tsx` sets `tabBarPosition: 'left'`. The bundled
  `expo-router`/`@react-navigation/bottom-tabs` fork's `getDefaultSidebarWidth()` hardcodes a 360dp
  Material "permanent drawer" width whenever the rail's labels are horizontal (the `uikit` variant's
  default) — found by measuring the Home grid's actual container width in a live browser render, not
  inferred. Fixed by setting `tabBarVariant: 'material'` + `tabBarLabelPosition: 'below-icon'` **only**
  while `useSideRail` is true (both throw if set unconditionally, in different direction-specific ways),
  which shrinks the rail to its intrinsic icon+short-label width (~80dp), matching the Material
  "navigation rail" spec and leaving the rest of the window for content.
- Home, groups list, custom-product search results: `ResponsiveGrid` (2 columns at medium, 3 at expanded,
  never below `minCardWidth`), wrapped in `CenteredColumn maxWidth={GRID_CONTENT_MAX_WIDTH}`.
- Product screen: photo+details left, rating form right from medium (`twoColRow`/`twoColRowWide`), so the
  form is visible without scrolling at medium+.
- Group detail: members list and the admin panel (invite code + leave/delete) render side by side only at
  `expanded` (≥840dp) — extracted once per render into two local JSX blocks, rendered either inside the
  `FlatList`'s header/footer (compact/medium, unchanged) or in a sibling `View` beside it (expanded). This
  is the one accepted exception to "never remount": crossing the 840dp boundary mid-interaction (e.g.
  while "Code copied" feedback is showing) remounts those two blocks specifically — documented in
  `docs/P9-017-findings.md`, nothing else on this screen remounts.
- Forms (login, signup, both verify-email screens, change-email, change-password, upgrade, add-product,
  edit-product, add-custom-product's create mode, manage-categories, groups' create/join/display-name
  modes) wrapped in `CenteredColumn` (max 560dp) — a no-op below the cap, so compact stays
  pixel-identical.
- Sheets (manual-barcode, add-choice, category-picker) — `components/responsive/sheet-dialog.ts`
  (`useSheetDialogStyle()`) renders them as a centred dialog (max 480dp) from medium up instead of a
  full-width bottom sheet.
- Scan tab: the viewfinder sizes off the window's shorter side (clamped, never below the existing default
  at compact); the torch/manual-entry controls move beside the frame (not below it) once the window is
  wider than it is tall and not compact.
- Taste slider (`components/taste-slider.tsx`): the track measures its own row's width via `onLayout`
  (clamped `[220, 420]`) instead of a hardcoded 280, so it uses the extra room a wider rating-form column
  provides; unchanged (literal 280, no `onLayout`) at compact.
- Android fold/unfold was destroying the Activity (confirmed via a real `expo prebuild` run: the base
  template's `MainActivity` `android:configChanges` was missing `density`, and a fold/unfold posture
  change can alter effective density) — `plugins/withFoldSafeConfigChanges.js` appends `density` to the
  generated manifest's `android:configChanges` if present, idempotently and without disturbing any other
  category; registered in `app.json`'s `plugins` array.
- `app/(app)/group/[id].tsx`'s `FlatList` gained `keyboardShouldPersistTaps="handled"` (every other form
  already had it) — found on a real Android emulator: the first tap on "Save" while renaming only closed
  the keyboard.
**Acceptance Criteria:**
- [ ] At <600dp window width every touched screen is pixel-identical to its pre-ticket layout (no new
      margins/padding from a no-op `CenteredColumn`/unselected grid column count).
- [ ] At ≥600dp, Home/search-results/groups-list/custom-product-search-results lay out as a 2-column (3 at
      ≥840dp) grid of cards, never narrower than `minCardWidth`, inside a width-capped centred column.
- [ ] At ≥600dp the product screen shows photo+details and the rating form side by side, with the form
      visible without scrolling (or as near as possible).
- [ ] At ≥840dp the group detail screen shows the members list and the admin panel (invite code,
      leave/delete) side by side.
- [ ] Every form screen (auth, account, add/edit product, add-custom-product's create mode,
      manage-categories, groups' create/join/display-name modes) renders as one centred column capped at
      560dp from medium up.
- [ ] Every modal sheet (manual-barcode, add-choice, category-picker) renders as a centred dialog capped at
      480dp from medium up, instead of a full-width bottom sheet.
- [ ] Navigation moves from bottom tabs to a side rail at ≥600dp, and the rail does not consume an
      unreasonable share of the window (not the 360dp Material permanent-drawer default).
- [ ] The scan frame sizes off the window's shorter side, and in a landscape, non-compact window the
      torch/manual-entry controls sit beside the frame rather than below it.
- [ ] Resizing the window across the 600dp boundary mid-session (the fold/unfold case) never remounts a
      screen: a typed Home search query and a half-typed, unsubmitted value in an open sheet both survive
      a compact → medium → compact round trip, proven end-to-end by a Playwright spec
      (`e2e/responsive-resize.spec.ts`) that resizes the browser window mid-test.
- [ ] A real Android fold/unfold (phone ↔ unfolded posture, and back) does not restart the Activity or lose
      in-app navigation state — `android:configChanges` carries `density` on the generated manifest,
      verified both by a unit test on the config plugin and (separately, by the coordinator) on a real
      foldable emulator.
- [ ] `npm run lint`, `npx tsc --noEmit`, `npm test` and `npm run test:e2e` all pass in `bread-sheet-app/`.

# Future Plans and Ideas

## ADR 003 - Improve operations cost!!!
50$ a month is to much for a hobby project with small load. How can we improve scalability and operations cost? e.g. move to GO?

## Evaluate if Gemma 4 is cheaper for image recognition (both api and self hosting)
see title

## Taskfiles for local setup on any OS
Create taskfiles for local setup and fixture example data set. Adapt readme (and shorten it - move info in apropriate docs and just link there)

## Please Release - Google Workflow
Add the please release workflow from google

## Review and improve APIs
https://opensource.zalando.com/restful-api-guidelines -- are we following
APIs should be based on the API as a Product principle: Treat your API as product and act like a product owner.
Put yourself into the place of your customers; be an advocate for their needs
Emphasize simplicity, comprehensibility, and usability of APIs to make them irresistible for client engineers
Actively improve and maintain API consistency over the long term
Make use of customer feedback and provide service level support
Embracing 'API as a Product' facilitates a service ecosystem, which can be evolved more easily and used to experiment quickly with new business ideas by recombining core capabilities. It makes the difference between agile, innovative product service business built on a platform of APIs and ordinary enterprise integration business where APIs are provided as "appendix" of existing products to support system integration and optimised for local server-side realization.
Understand the concrete use cases of your customers and carefully check the trade-offs of your API design variants with a product mindset. Avoid short-term implementation optimizations at the expense of unnecessary client side obligations, and have a high attention on API quality and client developer experience.
API as a Product is closely related to our API First principle (see next chapter) which is more focused on how we engineer high quality APIs.

## Suspicious-but-plausible submissions for nutrition info
Flagged (`plausibilityFlag: true`) but accepted. *(nutritional-value flagging not yet implemented)*

## If user added a product, go to home screen after rating and not back to scan screen
See title

## Tracing id and Idempotency
Help tracing the path of requests to different systems with tracing and span ids, detect duplicated requests with idempotency keys

## Data Classification
Well Architected Framework - Security / Data Protection: What data categories are used, what data is stored for how long, how must it be managed, how is it protected (at rest and in transit)

## Threat Modeling
Well Architected Framework - Security/ Application Security
in Pipeline and Security of the Pipeline (Static Code analysis SAST, Dynamic DAST, secrets scanning, and general security tests, dependency management)

## Release
- Create Terms and Conditions
- Create Data Protection Documentation
- GDPR info and endpoints (user info request, user deletion request)
- PlayStore Process
- iOS Appstore Process

## User Engagement
- Create User Role "Moderator" which (together with ADMIN) can review multiple products in a row and their vote (or that of an admin) finalizes review (so a single vote is enough to accept/decline)

## Non-ISBN Products
- *Promoted to **[TICKET-P6-007]** (2026-07-30)* as owner-scoped private items shared through groups. *Revised
  2026-10-25* to **public custom products**, with one "Negroni" row that everyone rates and duplicates
  handled by search-before-create plus a unique normalised name.

## Merge duplicate custom products
- Near-duplicates that slip past P6-007's "Did you mean …?" gate ("Negroni" / "Classic Negroni") stay
  separate rows. Idea: a peer-voted merge proposal (same two-approval rule as P5-006 edits) that moves all
  ratings to the surviving row. `Rating` is `@@unique([userId, productId])`, so a user who rated both keeps
  their most recently updated rating, and the other is deleted. Build it only once duplicates actually show
  up in real usage.
- The soft gate only looks at the first page of results (20) and only fires at `similarity ≥ 0.6`, so this
  residual is a known limit, not a bug (P6-007 findings, open question 3).

## Search by name
- *Promoted to **[TICKET-P6-008]** (2026-07-30).* Still an idea here: querying Open Food Facts by name for
  products we do not hold locally. Deliberately excluded from P6-008 — OFF's `/cgi/search.pl` is slow and
  aggressively rate-limited, so it can only ever sit behind an explicit second tap, never in the
  as-you-type path.

## Agentic Stakeholders
- https://martinelli.ch/code-is-no-longer-the-bottleneck-requirements-are/
- My answer is the AI Unified Process (AIUP). 
  - AIUP puts requirements engineering at the center and makes it usable for agents:  
    - Use cases instead of prose. Every use case has actors, preconditions, a main success scenario, alternative flows, postconditions, and business rules. 
    - An agent can derive code and tests from it. A human can review it because it has a known structure. An entity model before the code. Entities, relationships, data types, validation rules. 
    - The data model is the foundation of every business application, and it should not be a by-product of a prompt. Explicit non-functional requirements and constraints. Measurable, versioned, in the repository. 
    - Traceability from requirement to test. 
    - A @UseCase("UC-007") on a test is worth more than a commit SHA in Jira.


## Pro Users can set own pictures
- Low Prio, enable users to replace picture with a better one (at least for themselfs)

## Introduction of cloud front
CloudFront OAC — make bucket fully private, serve processed/* via CloudFront

## Infrastructure cost optimization
- Prod runs on ECS Fargate + RDS (see `docs/architecture/cheap-prod-fargate.md`). RDS `db.t4g.micro`
  is free for the first 12 months on the AWS free tier, then ~$13/mo.
- **After the free-tier year**, revisit the database to handle cost: migrate from managed RDS to a
  containerized Postgres (Postgres container + EBS volume, or a Postgres sidecar task) to push the DB
  cost toward ~$0. Trade-off: you take over backups (nightly `pg_dump` to S3) and lose managed
  failover — acceptable for a small private app.
- Other levers if needed: drop to a smaller Fargate task, or evaluate Aurora Serverless v2
  auto-pause. Keep the EKS sandbox branch destroyed when not actively learning.
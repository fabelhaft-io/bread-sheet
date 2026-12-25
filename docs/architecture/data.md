# Data Architecture

Covers what personal data is stored, why, how long it is kept, what leaves the system, user rights over their data and content, and GDPR obligations.

> **Status:** Living document. Sections marked `[TODO: Legal review]` require review by a qualified legal/DPO contact before going live in any market subject to GDPR or equivalent regulation.

---

## 1. Data Inventory

### 1.1 User Account Data

| Field | Model | PII? | Source | Retention |
|-------|-------|------|--------|-----------|
| Supabase user UUID | `User.id` | No (pseudonym) | Supabase Auth | Until account deletion |
| Email address | Managed by Supabase | Yes | User sign-up / upgrade | Until account deletion |
| Username | `User.username` | Yes (chosen by user) | User profile | Until account deletion. Set via `PATCH /api/users/me` (TICKET-P6-002 Slice A). Visible to the owner only, **except** inside `GET /api/groups/:id`'s member list — there it is returned to every fellow member of a group the user belongs to (never outside that context, and a group never exposes a member's email) |
| Avatar URL | `User.avatarUrl` | Yes (links to image) | User profile | Until account deletion |
| `is_anonymous` flag | Supabase JWT claim | No | Supabase Auth | Duration of session / until upgrade |
| Password hash | Managed by Supabase | Yes | User sign-up | Until account deletion; never stored in app DB |

Anonymous (guest) users have a Supabase UUID and session but no email or username. Their ratings and recently-opened history are linked to the UUID.

### 1.2 User-Generated Content

| Data | Model | PII? | Notes |
|------|-------|------|-------|
| Taste rating (0–10) | `Rating.taste` | Indirectly (linked to user) | |
| Rating comment | `Rating.comment` | Potentially | Free text; may contain personal info |
| Product photo | S3 `processed/product/` | No (product image, not selfie) | May be synced to Open Food Facts |
| Nutritional label photo | S3 `raw/label/` (temporary) | No | Used only for OCR; not permanently stored |
| Product submission fields | `Product.*` / `PackagedProduct.*` | No | Name, brand on `Product`; GTIN, nutritional data, ingredients on `PackagedProduct` (TICKET-P6-009) — not PII |
| `submittedByUserId` | `Product.submittedByUserId` | Pseudonymous | Links product to user UUID |
| Edit proposals | `ProductEdit.*` | No (content); pseudonymous (authorUserId) | |
| Edit votes | `ProductEditVote.*` | Pseudonymous | `userId` only; vote itself is not PII |
| Peer verification vote | `ProductVerification.vote` | Pseudonymous | `userId` links vote to user UUID; `vote` value (`APPROVE`/`REJECT`) is not PII |
| Category label | `UserCategory.name`/`.slug` | Potentially | TICKET-P6-003 — a free-text name the user picks for their own organisation ("Wine", "Dad's Cigars"); private to the owning `userId`, never exposed to another user. Seed-originated rows (`isSeed: true`) carry only a curated name and are not user-authored text |
| Rating category assignment | `Rating.categoryId` | Pseudonymous | Links a rating to one of the user's own `UserCategory` rows; never visible to another user (enforced by `requireAuth`-scoped routes, not peer-visible like a rating's score/comment) |
| Group membership | `GroupMember.userId`/`.groupId`/`.role`/`.joinedAt` | Pseudonymous (+ username, see above) | TICKET-P6-002 Slice A. Which groups a user is in, and their role, is visible only to fellow members of that same group (`requireGroupMember`/`requireGroupAdmin`) — never to an outsider or across groups. Deleting a group or the user cascades these rows; `Rating` has no FK to either, so ratings are never affected |
| Group identity | `Group.name`/`.code`/`.createdByUserId` | No (group metadata) | The invite code is visible only to a group's `ADMIN`s; regenerating it replaces the value wholesale, so the previous code stops working immediately |
| Auto-share policy | `GroupMember.autoShare`/`.autoShareCategories` | Pseudonymous | TICKET-P6-002 Slice C — a member's own standing rule for what THEIR future ratings share into this group; private to that `(userId, groupId)` row, never shown to another member. `autoShareCategories` holds the member's own `UserCategory` ids, dropped/replaced automatically if the referenced category is later deleted/merged |
| Shared rating | `RatingShare.ratingId`/`.groupId`/`.createdAt` | Pseudonymous (links to a `Rating`, which carries the sharer's identity to fellow members) | TICKET-P6-002 Slice C — exists **iff** the rating's owner chose (directly or via auto-share) to share that rating with that group. Visible only to fellow members, via `GET /groups/:id/activity` and `GET /products/:productId/ratings/summary`'s `top` field — never outside a shared group, and never as an anonymous/global statistic (the `global` aggregate on that same endpoint counts every rating regardless of sharing, but carries no names or per-user rows at all). Leaving or being kicked from a group deletes the member's own rows here for that group; deleting the group or the rating cascades them |

### 1.3 Behavioural / Derived Data

| Data | Where | PII? | Notes |
|------|-------|------|-------|
| Recently viewed products | `RecentProductsProvider` context | No | In-memory only; not persisted to DB or server |
| Plausibility flag | `Product.plausibilityFlag` | No | Internal moderation signal |
| Verification count | Derived from `ProductVerification` | No | |
| Suggested category | `Product.suggestedCategory` | No | TICKET-P6-003 — machine-derived (OFF `categories_tags` or the image-plausibility response), never user-authored, never a fact about who submitted it |

### 1.4 Infrastructure / Session Data

| Data | Where | Notes |
|------|-------|-------|
| Supabase JWT + refresh token | Supabase (managed) | Stored per Supabase's security practices |
| Server logs | Server process / ECS Fargate → CloudWatch Logs | May contain IP addresses and user UUIDs; `[TODO: Define retention period and log scrubbing policy]` |
| `pendingReturnTo` | App document directory (device, via `expo-file-system/legacy`) | Temporary; cleared after use |

---

## 2. Third-Party Data Flows

### 2.1 Supabase Auth

**Data sent:** Email address, password (hashed client-side before transmission), Supabase user UUID, anonymous session tokens.

**Purpose:** User authentication, session management, JWT issuance.

**Supabase's role:** Data processor. Supabase stores auth data in a PostgreSQL instance. For the DEV project, this is Supabase's managed cloud (EU or US region depending on project configuration). For production, consider configuring the Supabase project in an EU region if serving EU users.

**`[TODO: Legal review]`** Confirm Supabase's DPA (Data Processing Agreement) is signed and the project region aligns with your data residency requirements.

### 2.2 Google Cloud Vision API

**Data sent:**
- `POST /products/extract-label` (image path only, fallback): a compressed JPEG of a nutritional label. No PII if the user photographed the label correctly, but the user could inadvertently include background content.

**Not sent to any external API:**
- `POST /products/extract-label` (text path, primary): raw OCR text is structured entirely by a local regex parser (`labelExtractionService.ts`) — no data leaves the server.

**Purpose:** Extracting raw text from a nutritional label image when on-device OCR yields insufficient text (image fallback path only).

**Authentication:** Application Default Credentials (ADC) via Workload Identity Federation in production — no service account JSON key is stored.

**Retention:** Google's Cloud Vision API does not retain request data for model training by default. **`[TODO: Legal review]`** Verify Google's current DPA status and confirm the Cloud Vision data-processing terms align with your data residency requirements.

**Mitigation:** The image path is only called as a fallback when on-device OCR yields insufficient text (`rawText` length < `MIN_OCR_LENGTH = 50`). This minimises the volume of image data sent externally.

### 2.3 Open Food Facts (OFF)

**Data sent (read operations):** Barcode only (in the URL of a GET request). No user data.

**Data sent (write operations — product contribution sync):**
- Product fields: name, brand, generic name, nutritional values, ingredients.
- Product display image (JPEG).
- Contributor identifier: submissions are made under the **BreadSheet bot account**, not the individual user's identity. The user's UUID or email is **not** sent to OFF.

**License implication:** Open Food Facts is released under the [Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/). Product data and images contributed to OFF become part of that open dataset. Users who submit products should be informed that their submission may be published to OFF and made publicly available under ODbL.

**`[TODO: Legal review]`** Confirm that the "submitted under bot account" approach is sufficient to satisfy attribution requirements, or whether contributor identity must be disclosed to OFF.

### 2.4 Amazon S3

**Data sent:** Compressed JPEG images uploaded by users (product display photos). Image keys are UUIDs — no PII in the key or metadata.

**Purpose:** Persistent storage of product images for display in the app and for contribution to OFF.

**Retention:** Images persist until the associated product is deleted. **`[TODO: Define]`** Whether product images are deleted when a user account is deleted (if the product has been verified and synced to OFF, deletion may not be possible).

### 2.5 AWS Lambda

**Data sent:** Raw image bytes from the S3 `raw/` prefix (triggered by S3 event). No PII.

**Purpose:** Asynchronous image resizing.

---

## 3. User Rights over Submitted Content (Images)

When a registered user uploads a product photo:

1. **Storage:** The image is stored in BreadSheet's S3 bucket.
2. **Display:** The image is displayed to all app users (including anonymous ones) as part of the product record.
3. **OFF contribution:** If the product is peer-verified, the image is uploaded to Open Food Facts under the BreadSheet bot account and becomes part of the ODbL-licensed open dataset.

**Key consequence:** Once an image is contributed to OFF and indexed by third parties, it cannot be fully retracted — OFF may propagate it to mirror databases. Users should be clearly informed of this **before** they submit a product photo (ideally via a one-time consent prompt on first submission).

**`[TODO: Legal review]`** Determine whether the app's Terms of Service grant sufficient licence to:
- Store and display user-uploaded images.
- Contribute those images to OFF under ODbL on the user's behalf.

---

## 4. Database Layout (Entity Relationships)

```
User ──────────────────────────────────────────────┐
 │                                                  │
 ├─── Rating (userId, productId, taste, comment,    │
 │        categoryId? FK → UserCategory)            │
 │         │                                        │
 ├─── UserCategory (id PK, userId, name, slug,      │
 │        isSeed, createdAt) — private to userId     │
 │                                                  │
 ├─── GroupMember (id PK, userId, groupId,          │
 │        role GroupRole, joinedAt, autoShare,      │
 │        autoShareCategories String[]) — cascades  │
 │        on delete of either User or Group          │
 │         │                                        │
 │       Group (id, name, code unique,              │
 │         createdByUserId?, createdAt)              │
 │         │                                        │
 │       RatingShare (id PK, ratingId FK → Rating,  │
 │         groupId FK → Group, createdAt) — cascades │
 │         on delete of either Rating or Group; the  │
 │         ONE source of truth for "can this group   │
 │         see this rating"                          │
 │                                                  │
 ├─── ProductVerification (productId, userId, vote)  │
 │                                                  │
 ├─── ProductEdit (id, productId, authorUserId,     │
 │        originalValues, proposedChanges, status)  │
 │         │                                        │
 │         ├─── ProductEditVote (editId, userId)    │
 │         └─── ProductEditDismissal (editId, userId)
 │                                                  │
 └─── Product (id PK, kind PACKAGED|CUSTOM, name,  ◄┘
          brand, image, status, suggestedCategory?,
          submittedByUserId?)
               │
               └─── PackagedProduct (productId 1:1 FK, gtin unique,
                        genericName, nutrition fields, ingredients)
                        — PACKAGED only; a CUSTOM product has no row here.
                        offSyncStatus/offSyncAttempts/offRetryAt/offProductUrl
                        (P6-005, not yet built) will land here, not on Product.
```

TICKET-P6-009 (ADR 0006) split the single `Product` table above: the GTIN,
nutrition and ingredient fields moved to the 1:1 `PackagedProduct` table so
that a `CUSTOM` product (P6-007) cannot hold label data at all.
`submittedByUserId` and the peer-review / edit lifecycle are unchanged and
still live on `Product`.

TICKET-P6-003 added `UserCategory` (a private, user-owned organisational
label — never peer-reviewed, never visible to another user) and two new
columns: `Rating.categoryId` (the user's own label on their own rating,
`onDelete: SetNull`) and `Product.suggestedCategory` (machine-derived, never
user-authored, never a fact anyone claims — see §1.2/§1.3 above).

TICKET-P6-002 Slice A promoted `GroupMember.role` from a plain `String` to a
real `GroupRole` enum (hand-written migration, existing rows preserved) and
added `Group.createdByUserId`/`.createdAt` and `GroupMember.joinedAt`. Both
`GroupMember` foreign keys are `onDelete: Cascade` — deleting a `User` or a
`Group` removes memberships, never `Rating` rows (no FK exists between
`Rating` and either `Group` or `GroupMember`).

TICKET-P6-002 Slice C added sharing: `GroupMember.autoShare`
(`GroupAutoShare` enum: `NONE | ALL | CATEGORIES`, default `NONE`) and
`.autoShareCategories` (`String[]`, default `[]`) are a member's own standing
policy for their own future ratings; the new `RatingShare` model
(`ratingId` FK → `Rating.id`, `groupId` FK → `Group.id`, both
`onDelete: Cascade`, `@@unique([ratingId, groupId])`) is the single source of
truth for which ratings a group can actually see. Neither addition changes
any existing column, and the migration (`20261225182706_rating_sharing_groups`)
is pure `CREATE TYPE`/`ALTER TABLE ADD COLUMN`/`CREATE TABLE` — no drops, no
data loss.

Full schema with types and constraints: `server/prisma/schema.prisma`.

---

## 5. GDPR Obligations

**`[TODO: Legal review]`** — This section outlines the expected obligations; legal confirmation is required before launch in EU/EEA markets.

### 5.1 Legal Basis for Processing (Article 6)

| Data category | Legal basis | Notes |
|--------------|-------------|-------|
| Account data (email, username) | Contract (Art. 6(1)(b)) | Necessary to provide the service |
| Ratings and comments | Contract | Core app functionality |
| Anonymous session data | Legitimate interest (Art. 6(1)(f)) | Allows immediate app use without registration |
| Product submissions | Legitimate interest | Contributing to an open food database |
| OFF contribution | Legitimate interest | Improving public food data; user informed at submission |
| Label image sent to Google Cloud Vision | Legitimate interest | Fallback path only when on-device OCR yields insufficient text; no PII |

### 5.2 User Rights

| Right | Status | How to exercise |
|-------|--------|----------------|
| Right of access (Art. 15) | Partial | `GET /api/users/me` returns the caller's own id, display name and anonymity flag (TICKET-P6-002 fix cycle 1); a full export endpoint is still needed |
| Right to rectification (Art. 16) | Partial | Users can edit profile and ratings |
| Right to erasure (Art. 17) | `[TODO]` | Account deletion endpoint not yet implemented (in Future Plans) |
| Right to data portability (Art. 20) | `[TODO]` | Export endpoint needed |
| Right to object (Art. 21) | `[TODO]` | Applicable for legitimate-interest processing |

### 5.3 Data Retention

**`[TODO: Define]`** Specific retention periods for each data category. Suggested starting points:

| Data | Suggested retention |
|------|-------------------|
| Active user account | Until deletion request |
| Ratings | Until deletion request or account erasure |
| Product submissions | Indefinite (public contribution; see image note in §3) |
| Server logs | 30–90 days with automatic purge |
| `raw/` S3 images (label photos) | 24 hours after Lambda processing; delete automatically |

### 5.4 Data Minimisation

- Label photos sent to Google Cloud Vision (`VISION_MODE=live`) or Gemini (`VISION_MODE=llm`) should be the minimum crop needed (just the nutritional panel).
- The on-device OCR path (P5-002) means label images often never leave the device at all — this is the preferred path and should be documented as a privacy feature.
- `submittedByUserId` links a user UUID to a public product record. Consider whether this linkage needs to be disclosed in the privacy policy. Since P5-007 it is **withheld from anonymous callers** of the two product reads, `GET /products/:productId` and `GET /products/gtin/:gtin` (re-keyed in P6-009; both go through the single `serializeProduct` allowlist, which is where the field is dropped) — they can now see `PENDING_REVIEW` products, but cannot submit, so the field has no purpose for them and the linkage is not handed to an unauthenticated session.

---

## 6. Outstanding Action Items

- [ ] Sign Supabase DPA; confirm EU data residency for production project.
- [ ] Confirm Google Cloud Vision API data-use policy; obtain DPA if required.
- [ ] Add one-time consent prompt before first product photo submission, informing users of OFF contribution and ODbL licensing.
- [ ] Implement `GET /users/me/export` (data portability).
- [ ] Implement `DELETE /users/me` (right to erasure).
- [ ] Define and implement log retention and scrubbing policy.
- [ ] Define S3 lifecycle rule: auto-delete `raw/label/` objects after 24 hours.
- [ ] Legal review of Terms of Service image licence clause.
- [ ] Legal review of legitimate-interest balancing tests for OFF contribution and Google Cloud Vision / Gemini API calls.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';

const mockCorrectPendingProduct = vi.hoisted(() => vi.fn());
const mockCorrectCustomProduct = vi.hoisted(() => vi.fn());
const mockCreateEdit = vi.hoisted(() => vi.fn());
const mockGetPendingEdit = vi.hoisted(() => vi.fn());
const mockCastEditVote = vi.hoisted(() => vi.fn());
const mockRetractEditVote = vi.hoisted(() => vi.fn());
const mockDismissEdit = vi.hoisted(() => vi.fn());
// PATCH /:productId looks up the product's kind before dispatching
// (TICKET-P6-007) — defaults to a PACKAGED product so the pre-existing
// PACKAGED-flow tests below don't each need to stub this.
const mockProductFindFirst = vi.hoisted(() => vi.fn());

// Mutable per-test "session" (same pattern as productController.test.ts).
const session = vi.hoisted(() => ({
  user: { id: 'user-1', email: 'test@test.com', isAnonymous: false } as
    | { id: string; email: string | undefined; isAnonymous: boolean }
    | null,
}));

vi.mock('../services/productEditService.js', async () => {
  const actual = await vi.importActual<
    typeof import('./../services/productEditService.js')
  >('../services/productEditService.js');
  return {
    ...actual,
    correctPendingProduct: mockCorrectPendingProduct,
    correctCustomProduct: mockCorrectCustomProduct,
    createEdit: mockCreateEdit,
    getPendingEdit: mockGetPendingEdit,
    castEditVote: mockCastEditVote,
    retractEditVote: mockRetractEditVote,
    dismissEdit: mockDismissEdit,
  };
});

// The edit service (imported for its error classes above) must not drag the
// real prisma/db or S3 stack into this test.
vi.mock('../db.js', () => ({
  default: { product: { findFirst: mockProductFindFirst } },
}));
vi.mock('../services/imageService.js', () => ({
  resolveImageUrl: (v: string | null) => v,
  uploadImageToS3: vi.fn(),
}));

vi.mock('../middlewares/authMiddleware.js', () => ({
  requireAuth: (req: any, res: any, next: any) => {
    if (!session.user) {
      return res.status(401).json({ error: 'unauthorised' });
    }
    req.user = session.user;
    next();
  },
  requireRegistered: (req: any, res: any, next: any) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.user.isAnonymous) {
      return res.status(403).json({ error: 'Registration required' });
    }
    next();
  },
}));

vi.mock('../middlewares/rateLimit.js', () => ({
  apiLimiter: (_req: any, _res: any, next: any) => next(),
  userLimiter: (_req: any, _res: any, next: any) => next(),
  syncLimiter: (_req: any, _res: any, next: any) => next(),
  joinLimiter: (_req: any, _res: any, next: any) => next(),
}));

import app from '../app.js';
import {
  DuplicateCustomProductNameError,
  DuplicateEditVoteError,
  EditNotFoundError,
  PackagedFieldNotAllowedError,
  PendingEditExistsError,
  ProductIsVerifiedError,
  ProductNotVerifiedError,
  SelfEditVoteError,
} from '../services/productEditService.js';
import { ProductNotFoundError } from '../services/productVisibility.js';

const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const EDIT_ID = 'edit-1';

const CORRECTION_BODY = {
  name: 'Corrected Bread',
  brand: null,
  genericName: null,
  energyKcal: null,
  fat: null,
  saturatedFat: null,
  carbohydrates: null,
  sugars: null,
  protein: null,
  salt: null,
  servingSize: null,
  ingredients: null,
};

function resetSession() {
  session.user = { id: 'user-1', email: 'test@test.com', isAnonymous: false };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetSession();
  mockProductFindFirst.mockResolvedValue({ kind: 'PACKAGED' });
});

describe('PATCH /api/products/:productId', () => {
  it('returns 400 for a non-UUID productId', async () => {
    const res = await request(app).patch('/api/products/not-a-uuid').send(CORRECTION_BODY);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_product_id');
  });

  it('returns 403 for anonymous users', async () => {
    session.user = { id: 'anon-1', email: undefined, isAnonymous: true };
    const res = await request(app).patch(`/api/products/${PRODUCT_ID}`).send(CORRECTION_BODY);
    expect(res.status).toBe(403);
    expect(mockCorrectPendingProduct).not.toHaveBeenCalled();
  });

  it('returns 422 for an invalid payload', async () => {
    const res = await request(app).patch(`/api/products/${PRODUCT_ID}`).send({ name: '' });
    expect(res.status).toBe(422);
  });

  it('returns 409 (product_verified) on a VERIFIED product', async () => {
    mockCorrectPendingProduct.mockRejectedValue(new ProductIsVerifiedError(PRODUCT_ID));
    const res = await request(app).patch(`/api/products/${PRODUCT_ID}`).send(CORRECTION_BODY);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('product_verified');
  });

  it('returns 404 for an unknown product', async () => {
    // The controller looks up the product's kind before dispatching
    // (TICKET-P6-007); an unknown/invisible product never reaches the
    // service at all.
    mockProductFindFirst.mockResolvedValue(null);
    const res = await request(app).patch(`/api/products/${PRODUCT_ID}`).send(CORRECTION_BODY);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('product_not_found');
    expect(mockCorrectPendingProduct).not.toHaveBeenCalled();
  });

  it('returns 404 when the service reports the product missing after dispatch', async () => {
    mockCorrectPendingProduct.mockRejectedValue(new ProductNotFoundError(PRODUCT_ID));
    const res = await request(app).patch(`/api/products/${PRODUCT_ID}`).send(CORRECTION_BODY);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('product_not_found');
  });

  it('returns the corrected, serialized product on success', async () => {
    mockCorrectPendingProduct.mockResolvedValue({
      id: PRODUCT_ID,
      kind: 'PACKAGED',
      name: 'Corrected Bread',
      brand: null,
      image: null,
      description: null,
      status: 'PENDING_REVIEW',
      submittedByUserId: 'user-1',
      packaged: {
        gtin: '1234567890123',
        genericName: null,
        energyKcal: null,
        fat: null,
        saturatedFat: null,
        carbohydrates: null,
        sugars: null,
        protein: null,
        salt: null,
        servingSize: null,
        ingredients: null,
      },
    });
    const res = await request(app).patch(`/api/products/${PRODUCT_ID}`).send(CORRECTION_BODY);
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Corrected Bread');
    expect(res.body.id).toBe(PRODUCT_ID);
    expect(res.body.packaged.gtin).toBe('1234567890123');
    // productId comes from the URL, not the body.
    expect(mockCorrectPendingProduct.mock.calls[0][0].productId).toBe(PRODUCT_ID);
    expect(mockCorrectPendingProduct.mock.calls[0][1]).toBe('user-1');
  });

  describe('a CUSTOM product (TICKET-P6-007)', () => {
    beforeEach(() => {
      mockProductFindFirst.mockResolvedValue({ kind: 'CUSTOM' });
    });

    it('dispatches to correctCustomProduct, not correctPendingProduct', async () => {
      mockCorrectCustomProduct.mockResolvedValue({
        id: PRODUCT_ID,
        kind: 'CUSTOM',
        name: 'Negroni',
        brand: null,
        image: null,
        description: null,
        status: 'PENDING_REVIEW',
        submittedByUserId: 'user-1',
        packaged: null,
      });
      const res = await request(app)
        .patch(`/api/products/${PRODUCT_ID}`)
        .send({ name: 'Negroni' });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('Negroni');
      expect(res.body.packaged).toBeNull();
      expect(mockCorrectCustomProduct).toHaveBeenCalledWith(
        { productId: PRODUCT_ID, name: 'Negroni', imageKey: null },
        'user-1',
      );
      expect(mockCorrectPendingProduct).not.toHaveBeenCalled();
    });

    it('rejects a packaged-only field with 400', async () => {
      const res = await request(app)
        .patch(`/api/products/${PRODUCT_ID}`)
        .send({ name: 'Negroni', energyKcal: 120 });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/energyKcal/);
      expect(mockCorrectCustomProduct).not.toHaveBeenCalled();
    });

    it('maps a rename collision to 409 duplicate_name with the existing productId', async () => {
      mockCorrectCustomProduct.mockRejectedValue(
        new DuplicateCustomProductNameError('already exists', 'existing-id'),
      );
      const res = await request(app)
        .patch(`/api/products/${PRODUCT_ID}`)
        .send({ name: 'Negroni' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('duplicate_name');
      expect(res.body.productId).toBe('existing-id');
    });
  });
});

describe('POST /api/products/:productId/edits', () => {
  it('returns 403 for anonymous users', async () => {
    session.user = { id: 'anon-1', email: undefined, isAnonymous: true };
    const res = await request(app)
      .post(`/api/products/${PRODUCT_ID}/edits`)
      .send({ name: 'New Name' });
    expect(res.status).toBe(403);
  });

  it('returns 409 (edit_pending) when an edit is already under review', async () => {
    mockCreateEdit.mockRejectedValue(new PendingEditExistsError(PRODUCT_ID));
    const res = await request(app)
      .post(`/api/products/${PRODUCT_ID}/edits`)
      .send({ name: 'New Name' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('edit_pending');
  });

  it('returns 409 (product_not_verified) on a PENDING_REVIEW product', async () => {
    mockCreateEdit.mockRejectedValue(new ProductNotVerifiedError(PRODUCT_ID));
    const res = await request(app)
      .post(`/api/products/${PRODUCT_ID}/edits`)
      .send({ name: 'New Name' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('product_not_verified');
  });

  it('returns 404 for an unknown product', async () => {
    mockCreateEdit.mockRejectedValue(new ProductNotFoundError(PRODUCT_ID));
    const res = await request(app)
      .post(`/api/products/${PRODUCT_ID}/edits`)
      .send({ name: 'New Name' });
    expect(res.status).toBe(404);
  });

  it('returns 422 for a payload with no editable fields', async () => {
    const res = await request(app).post(`/api/products/${PRODUCT_ID}/edits`).send({});
    expect(res.status).toBe(422);
    expect(mockCreateEdit).not.toHaveBeenCalled();
  });

  it('creates the edit and returns 201', async () => {
    mockCreateEdit.mockResolvedValue({
      id: EDIT_ID,
      productId: PRODUCT_ID,
      status: 'PENDING',
      proposedChanges: { name: 'New Name' },
    });
    const res = await request(app)
      .post(`/api/products/${PRODUCT_ID}/edits`)
      .send({ name: 'New Name' });
    expect(res.status).toBe(201);
    expect(res.body.editId).toBe(EDIT_ID);
    expect(res.body.productId).toBe(PRODUCT_ID);
    expect(mockCreateEdit).toHaveBeenCalledWith(PRODUCT_ID, 'user-1', { name: 'New Name' });
  });

  it('maps PackagedFieldNotAllowedError to 400 (TICKET-P6-007)', async () => {
    mockCreateEdit.mockRejectedValue(new PackagedFieldNotAllowedError('energyKcal'));
    const res = await request(app)
      .post(`/api/products/${PRODUCT_ID}/edits`)
      .send({ energyKcal: 120 });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/energyKcal/);
  });

  it('maps DuplicateCustomProductNameError to 409 duplicate_name (TICKET-P6-007)', async () => {
    mockCreateEdit.mockRejectedValue(
      new DuplicateCustomProductNameError('already exists', 'existing-id'),
    );
    const res = await request(app)
      .post(`/api/products/${PRODUCT_ID}/edits`)
      .send({ name: 'Negroni' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('duplicate_name');
    expect(res.body.productId).toBe('existing-id');
  });
});

describe('GET /api/products/:productId/edits/pending', () => {
  it('returns 400 for a non-UUID productId', async () => {
    const res = await request(app).get('/api/products/not-a-uuid/edits/pending');
    expect(res.status).toBe(400);
    expect(mockGetPendingEdit).not.toHaveBeenCalled();
  });

  it('returns { edit: null } when nothing is pending', async () => {
    mockGetPendingEdit.mockResolvedValue(null);
    const res = await request(app).get(`/api/products/${PRODUCT_ID}/edits/pending`);
    expect(res.status).toBe(200);
    expect(res.body.edit).toBeNull();
  });

  // The service is mocked here, so this covers the controller's error
  // mapping only — it is not visibility coverage. The service itself
  // actually enforcing the REJECTED-is-invisible rule is asserted in
  // productEditService.test.ts (`getPendingEdit`'s `where`-clause check).
  it('maps the service ProductNotFoundError (raised for a REJECTED/invisible product) to 404', async () => {
    mockGetPendingEdit.mockRejectedValue(new ProductNotFoundError(PRODUCT_ID));
    const res = await request(app).get(`/api/products/${PRODUCT_ID}/edits/pending`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('product_not_found');
  });

  it('returns the pending edit view', async () => {
    mockGetPendingEdit.mockResolvedValue({
      editId: EDIT_ID,
      productId: PRODUCT_ID,
      originalValues: { name: 'Old' },
      proposedChanges: { name: 'New' },
      approvals: 1,
      rejections: 0,
      createdAt: new Date().toISOString(),
      viewer: { isAuthor: false, vote: null, dismissed: false },
    });
    const res = await request(app).get(`/api/products/${PRODUCT_ID}/edits/pending`);
    expect(res.status).toBe(200);
    expect(res.body.edit.editId).toBe(EDIT_ID);
    expect(res.body.edit.productId).toBe(PRODUCT_ID);
  });
});

describe('POST /api/products/edits/:editId/votes', () => {
  it('returns 400 for an invalid vote value', async () => {
    const res = await request(app)
      .post(`/api/products/edits/${EDIT_ID}/votes`)
      .send({ vote: 'MAYBE' });
    expect(res.status).toBe(400);
    expect(mockCastEditVote).not.toHaveBeenCalled();
  });

  it('returns 403 when the author votes on their own edit', async () => {
    mockCastEditVote.mockRejectedValue(new SelfEditVoteError());
    const res = await request(app)
      .post(`/api/products/edits/${EDIT_ID}/votes`)
      .send({ vote: 'APPROVE' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('self_edit_vote');
  });

  it('returns 409 on a duplicate vote', async () => {
    mockCastEditVote.mockRejectedValue(new DuplicateEditVoteError());
    const res = await request(app)
      .post(`/api/products/edits/${EDIT_ID}/votes`)
      .send({ vote: 'APPROVE' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('duplicate_vote');
  });

  it('returns the tally on success', async () => {
    mockCastEditVote.mockResolvedValue({ approvals: 2, rejections: 0, status: 'APPLIED' });
    const res = await request(app)
      .post(`/api/products/edits/${EDIT_ID}/votes`)
      .send({ vote: 'APPROVE' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ approvals: 2, rejections: 0, status: 'APPLIED' });
    expect(mockCastEditVote).toHaveBeenCalledWith(EDIT_ID, 'user-1', 'APPROVE');
  });
});

describe('DELETE /api/products/edits/:editId/votes', () => {
  it('returns 404 for an unknown edit', async () => {
    mockRetractEditVote.mockRejectedValue(new EditNotFoundError(EDIT_ID));
    const res = await request(app).delete(`/api/products/edits/${EDIT_ID}/votes`);
    expect(res.status).toBe(404);
  });

  it('returns the tally after retraction', async () => {
    mockRetractEditVote.mockResolvedValue({ approvals: 0, rejections: 0, status: 'PENDING' });
    const res = await request(app).delete(`/api/products/edits/${EDIT_ID}/votes`);
    expect(res.status).toBe(200);
    expect(mockRetractEditVote).toHaveBeenCalledWith(EDIT_ID, 'user-1');
  });
});

describe('POST /api/products/edits/:editId/dismissals', () => {
  it('returns 403 for anonymous users', async () => {
    session.user = { id: 'anon-1', email: undefined, isAnonymous: true };
    const res = await request(app).post(`/api/products/edits/${EDIT_ID}/dismissals`).send({});
    expect(res.status).toBe(403);
  });

  it('records the dismissal', async () => {
    mockDismissEdit.mockResolvedValue(undefined);
    const res = await request(app).post(`/api/products/edits/${EDIT_ID}/dismissals`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dismissed: true });
    expect(mockDismissEdit).toHaveBeenCalledWith(EDIT_ID, 'user-1');
  });
});

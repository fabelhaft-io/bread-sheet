import { AuthRetryableFetchError, type Session } from '@supabase/supabase-js';
import { ApiError, NetworkError, api } from './api';
import { supabase } from './supabase';

jest.mock('./supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn().mockResolvedValue({ data: { session: null } }),
    },
  },
}));

const originalFetch = global.fetch;

describe('api', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
  });
  afterAll(() => {
    global.fetch = originalFetch;
  });

  it('returns the parsed JSON body on a 2xx response', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: '1', name: 'Bread' }),
    });
    const product = await api.get<{ id: string; name: string }>('/api/products/123');
    expect(product).toEqual({ id: '1', name: 'Bread' });
  });

  it('does not send a queued POST if auth resolves with the newly active account', async () => {
    const getSession = jest.mocked(supabase.auth.getSession);
    const session = (id: string) => ({
      data: { session: { user: { id }, access_token: `token-${id}` } },
    } as Awaited<ReturnType<typeof supabase.auth.getSession>>);
    getSession.mockResolvedValueOnce(session('B'));
    await expect(api.post('/api/ratings', { taste: 8 }, { expectedUserId: 'A' }))
      .rejects.toMatchObject({ status: 401 });
    expect(global.fetch).not.toHaveBeenCalled();

    getSession.mockResolvedValueOnce(session('A'));
    jest.mocked(global.fetch).mockResolvedValueOnce({ ok: true, status: 204 } as Response);
    await api.post('/api/ratings', { taste: 8 }, { expectedUserId: 'A' });
    expect(global.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer token-A' }),
    }));
  });

  it('reports being offline, not an account change, when there is no session to compare', async () => {
    jest.mocked(supabase.auth.getSession).mockResolvedValueOnce(
      { data: { session: null } } as Awaited<ReturnType<typeof supabase.auth.getSession>>,
    );
    jest.mocked(global.fetch).mockRejectedValueOnce(new TypeError('Network request failed'));
    await expect(api.post('/api/ratings', {}, { expectedUserId: 'A' })).rejects.toBeInstanceOf(NetworkError);
  });

  it('bounds a pending refresh and treats its retryable failure as offline, then sends refreshed credentials', async () => {
    jest.useFakeTimers();
    try {
      const getSession = jest.mocked(supabase.auth.getSession);
      const error = new AuthRetryableFetchError('Offline', 0);
      let finishRefresh!: (result: Awaited<ReturnType<typeof getSession>>) => void;
      const refreshing = new Promise<Awaited<ReturnType<typeof getSession>>>(resolve => { finishRefresh = resolve; });
      getSession.mockReturnValueOnce(refreshing).mockReturnValueOnce(refreshing);

      const timedOut = expect(api.get('/api/users/me/ratings')).rejects.toBeInstanceOf(NetworkError);
      await jest.advanceTimersByTimeAsync(8_000);
      await timedOut;
      finishRefresh({ data: { session: null }, error });
      await expect(api.get('/api/users/me/ratings')).rejects.toMatchObject({ name: 'NetworkError', cause: error });
      expect(global.fetch).not.toHaveBeenCalled();

      const session = { user: { id: 'A' }, access_token: 'fresh' } as Session;
      getSession.mockResolvedValueOnce({ data: { session }, error: null });
      jest.mocked(global.fetch).mockResolvedValueOnce({ ok: true, status: 204 } as Response);
      await api.post('/api/ratings', {}, { expectedUserId: 'A' });
      expect(global.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer fresh' }),
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('throws ApiError carrying the HTTP status on a non-2xx response', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ message: 'Product not found' }),
    });

    expect.assertions(4);
    try {
      await api.get('/api/products/000');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(404);
      expect(apiErr.message).toBe('Product not found');
      expect(apiErr.body).toEqual({ message: 'Product not found' });
    }
  });

  // P8-002: `fetch` rejects with a bare TypeError when the request never left
  // the device. Screens must be able to tell that apart from an HTTP error —
  // otherwise an offline user gets "Product not found — add it?".
  it('throws NetworkError, not ApiError, when the request never reaches the server', async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new TypeError('Network request failed'));

    expect.assertions(3);
    try {
      await api.get('/api/products/123');
    } catch (err) {
      expect(err).toBeInstanceOf(NetworkError);
      expect(err).not.toBeInstanceOf(ApiError);
      expect((err as NetworkError).cause).toBeInstanceOf(TypeError);
    }
  });

  // TICKET-P6-003: `DELETE /api/users/me/categories/:id` is the first
  // endpoint to answer `204 No Content` — calling `.json()` on an empty
  // body throws, which would turn a successful delete into a thrown error.
  it('resolves to undefined on a 204, never calling .json()', async () => {
    const json = jest.fn().mockRejectedValue(new Error('Unexpected end of JSON input'));
    (global.fetch as jest.Mock).mockResolvedValue({ ok: true, status: 204, json });

    const result = await api.delete('/api/users/me/categories/c1');

    expect(result).toBeUndefined();
    expect(json).not.toHaveBeenCalled();
  });

  it('falls back to a generic message when the body is not JSON', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.reject(new Error('invalid json')),
    });

    try {
      await api.get('/api/products/000');
    } catch (err) {
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(500);
      expect(apiErr.message).toBe('Request failed with status 500');
    }
  });

  it('does not send X-Edge-Bypass when EXPO_PUBLIC_EDGE_BYPASS_SECRET is unset', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });
    await api.get('/api/products/123');

    const headers = (global.fetch as jest.Mock).mock.calls[0][1].headers;
    expect(headers).not.toHaveProperty('X-Edge-Bypass');
  });

  it('sends X-Edge-Bypass with the configured secret when set (CI only — never the release build)', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({}),
    });

    process.env.EXPO_PUBLIC_EDGE_BYPASS_SECRET = 'ci-secret';
    jest.resetModules();
    const { api: apiWithBypass } = require('./api') as typeof import('./api');
    delete process.env.EXPO_PUBLIC_EDGE_BYPASS_SECRET;

    await apiWithBypass.get('/api/products/123');

    const headers = (global.fetch as jest.Mock).mock.calls[0][1].headers;
    expect(headers['X-Edge-Bypass']).toBe('ci-secret');
  });

  it('propagates caller abort to fetch and never reports it as a timeout', async () => {
    jest.mocked(global.fetch).mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const request = expect(api.get('/api/products/search?q=cola', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await Promise.resolve();
    await Promise.resolve();
    const fetchSignal = jest.mocked(global.fetch).mock.calls[0][1]?.signal;
    expect(fetchSignal?.aborted).toBe(false);
    controller.abort();
    await request;
    expect(fetchSignal?.aborted).toBe(true);
  });

  it.each([['fetch', 8_000], ['body', 30_000]] as const)('bounds a hanging %s', async (stage, timeoutMs) => {
    jest.useFakeTimers();
    try {
      const hang = () => new Promise<never>(() => {});
      jest.mocked(global.fetch).mockImplementation(stage === 'fetch' ? hang : async () => ({ ok: true, json: hang }) as unknown as Response);
      const request = api.get('/api/products/123', stage === 'body' ? { timeoutMs } : undefined);
      const rejected = jest.fn();
      const result = request.catch(rejected);
      await jest.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(rejected).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await result;
      expect(rejected).toHaveBeenCalledWith(expect.any(NetworkError));
      expect(jest.mocked(global.fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  // An aborted request is deliberate cancellation, not a connectivity
  // failure — wrapping it as NetworkError would make `formatApiError` render
  // "you're offline" for a request nobody wanted answered anymore.
  it('rethrows an AbortError as-is, not as NetworkError', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError');
    (global.fetch as jest.Mock).mockRejectedValue(abortError);

    expect.assertions(3);
    try {
      await api.get('/api/products/search?q=cola');
    } catch (err) {
      expect(err).toBe(abortError);
      expect(err).not.toBeInstanceOf(NetworkError);
      expect((err as Error).name).toBe('AbortError');
    }
  });
});

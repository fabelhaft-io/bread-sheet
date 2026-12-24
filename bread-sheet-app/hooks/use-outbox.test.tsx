import { act, renderHook } from '@testing-library/react-native';

import { OutboxProvider, useOutbox } from './use-outbox';

const mockUseSession = jest.fn();
jest.mock('./use-session', () => ({ useSession: () => mockUseSession() }));

jest.mock('@/lib/offline/outbox', () => ({
  enqueueRating: jest.fn(),
  flushOutbox: jest.fn(),
  peekOutbox: jest.fn(() => []),
  readOutbox: jest.fn(async () => []),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const outbox = require('@/lib/offline/outbox');
const mockFlushOutbox = outbox.flushOutbox as jest.Mock;
const mockReadOutbox = outbox.readOutbox as jest.Mock;

function session(userId: string) {
  return { session: { user: { id: userId, is_anonymous: false } }, isAnonymous: false, isLoading: false };
}

describe('OutboxProvider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadOutbox.mockResolvedValue([]);
  });

  it('does not apply a flush’s result once the signed-in user has changed while it was in flight', async () => {
    mockUseSession.mockReturnValue(session('A'));
    let resolveFlush: (value: { synced: string[]; dropped: never[]; remaining: never[] }) => void = () => {};
    mockFlushOutbox.mockImplementation(
      () => new Promise((resolve) => { resolveFlush = resolve; }),
    );

    const { result, rerender } = await renderHook(() => useOutbox(), { wrapper: OutboxProvider });

    let flushPromise!: Promise<void>;
    await act(async () => {
      flushPromise = result.current.flush();
    });

    // The session changes to a different user while that flush is still
    // pending — a sign-out/sign-in, or an anonymous→registered upgrade.
    mockUseSession.mockReturnValue(session('B'));
    await act(async () => {
      rerender({});
    });

    await act(async () => {
      resolveFlush({ synced: ['111'], dropped: [], remaining: [] });
      await flushPromise;
    });

    // The result belonged to A's flush; it must not bump B's ratingsVersion
    // or otherwise touch state now that B is signed in.
    expect(result.current.ratingsVersion).toBe(0);
    expect(result.current.failures).toEqual([]);
  });
});

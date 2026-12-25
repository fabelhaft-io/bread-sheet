import { useState } from 'react';
import { shareRatings, unshareRating } from '@/features/groups/api';
import { formatGroupError, isNotGroupMemberAnymore } from '@/features/groups/errors';
import { autoShareGroupIds, cacheRatingShares, withRatingShare } from '@/features/groups/sharing';
import type { RatingEntry } from '@/features/ratings/types';
import { useMyGroups, invalidateMyGroups } from '@/hooks/use-my-groups';
import { dropGroupFromCaches } from '@/lib/offline/caches';
import { peekOutbox } from '@/lib/offline/outbox';
import { getActiveCacheUser } from '@/lib/offline/store';

export function useProductSharing({ userId, productId, categoryId, rating, applyLocalRating, refreshSummary }: {
  userId: string | null; productId: string; categoryId?: string; rating: RatingEntry | null;
  applyLocalRating: (rating: RatingEntry) => void; refreshSummary: () => Promise<void>;
}) {
  const { groups, refresh, reseed } = useMyGroups(userId);
  const [choice, setChoice] = useState<{ userId: string; productId: string; ids: string[] }>();
  const [pending, setPending] = useState<{ id: string; shared: boolean }>();
  const [error, setError] = useState<string>();
  const existing = !!rating && !rating.id.startsWith('local:');
  const queuedChoice = rating && !existing ? peekOutbox().find((item) => item.productId === productId)?.shareGroupIds : undefined;
  const explicitChoice = choice?.userId === userId && choice?.productId === productId ? choice.ids : queuedChoice;
  const shareGroupIds = userId && !existing ? explicitChoice : undefined;
  const selected = existing ? rating.sharedGroupIds ?? [] : shareGroupIds ?? autoShareGroupIds(groups, categoryId);
  const selectedIds = pending ? [...selected.filter((id) => id !== pending.id), ...(pending.shared ? [pending.id] : [])] : selected;

  const change = async (id: string, shared: boolean) => {
    if (!userId || pending) return;
    setError(undefined);
    if (!existing) {
      setChoice({ userId, productId, ids: shared ? [...selected, id] : selected.filter((value) => value !== id) });
      return;
    }
    setPending({ id, shared });
    try {
      if (shared) await shareRatings(id, { mode: 'SELECTED', ratingIds: [rating.id] });
      else await unshareRating(id, rating.id);
      await cacheRatingShares(userId, id, (entry) => entry.id === rating.id, shared);
      if (getActiveCacheUser() === userId) {
        applyLocalRating(withRatingShare(rating, id, shared));
        void refreshSummary();
      }
    } catch (err) {
      setError(formatGroupError(err, 'Could not change sharing.'));
      if (isNotGroupMemberAnymore(err) && getActiveCacheUser() === userId) {
        invalidateMyGroups();
        await dropGroupFromCaches(id);
        reseed();
        void refresh();
        void refreshSummary();
      }
    } finally {
      setPending(undefined);
    }
  };

  return { groups, refreshGroups: refresh, selectedIds, shareGroupIds, change, existing, error, busy: !!pending };
}

import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';

import { ManualBarcodeSheet } from '@/components/manual-barcode-sheet';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useOutbox } from '@/hooks/use-outbox';
import { useSession } from '@/hooks/use-session';
import { lookupProductByGtin } from '@/features/products/api';
import { sanitizeBarcodeInput } from '@/features/products/barcode';
import { ApiError, NetworkError } from '@/lib/api';
import { formatApiError } from '@/lib/format-error';
import { peekProductIdByGtin, productCache, readProductIdByGtin } from '@/lib/offline/caches';

/**
 * TICKET-P6-009 — the GTIN resolver.
 *
 * `Product.id` is the only key the rest of the app understands, but a scan or
 * a typed code only ever produces a GTIN. Every code-shaped entry point
 * (scan, manual entry, a deep link, the add-product 404 path) routes here
 * first; this screen's only successful outcome is `router.replace`-ing into
 * `/(app)/product/<id>` once it has one. The states that used to live on the
 * product screen when it was keyed by barcode — invalid code, not-found,
 * offline-with-nothing-cached — moved here verbatim (JSX and `testID`s
 * included) so the Maestro flows, which assert on those `testID`s, keep
 * matching.
 */
export default function ProductGtinResolverScreen() {
  const { gtin } = useLocalSearchParams<{ gtin: string }>();
  const colorScheme = useColorScheme();
  const colors = Colors[colorScheme];
  const router = useRouter();
  const { isAnonymous } = useSession();
  const { reportOffline } = useOutbox();

  const [state, setState] = useState<'resolving' | 'invalid' | 'not-found' | 'offline' | 'error'>(
    'resolving',
  );
  const [loadError, setLoadError] = useState<unknown>(null);
  const [manualDismissed, setManualDismissed] = useState(false);
  // Bumped by the "Try again" buttons to re-run the effect below.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  // P9-013: unlike a cached resource, this screen doesn't even have a stale
  // value to keep showing — "offline with nothing cached" means the lookup
  // simply never ran. Retrying it (not merely clearing a banner) is the only
  // thing that means anything here once connectivity returns; `retry` is the
  // exact same mechanism the "Try again" button already uses below.
  useEffect(() => {
    const reporterId = `gtin-${gtin}`;
    reportOffline(reporterId, state === 'offline', retry);
    return () => reportOffline(reporterId, false);
  }, [gtin, state, reportOffline, retry]);

  useEffect(() => {
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- resetting for a retry
    setState('resolving');
    setLoadError(null);
    setManualDismissed(false);

    (async () => {
      // Checked before any network call: an offline scan of a product
      // already known to this device must paint instantly, not wait on a
      // request that is about to fail.
      const cachedId = peekProductIdByGtin(gtin) ?? (await readProductIdByGtin(gtin));
      if (controller.signal.aborted) return;
      if (cachedId) {
        router.replace(`/(app)/product/${cachedId}`);
        return;
      }
      try {
        const product = await lookupProductByGtin(gtin, controller.signal);
        if (controller.signal.aborted) return;
        await productCache(product.id).write(product);
        if (controller.signal.aborted) return;
        router.replace(`/(app)/product/${product.id}`);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof NetworkError) {
          setState('offline');
        } else if (err instanceof ApiError && err.status === 400) {
          setState('invalid');
        } else if (err instanceof ApiError && err.status === 404) {
          setState('not-found');
        } else {
          setLoadError(err);
          setState('error');
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [gtin, router, attempt]);

  // `_layout.tsx` sets a static "Looking up…" title for this route. Once we
  // land on any other state there is nothing left to look up — reusing
  // `product/[id]`'s plain "Product" title (TICKET-P9-014) so a failed or
  // not-found lookup doesn't sit under a title that still promises progress.
  const title = state === 'resolving' ? 'Looking up…' : 'Product';

  if (state === 'resolving') {
    return (
      <ThemedView style={styles.center}>
        <Stack.Screen options={{ title }} />
        <ActivityIndicator size="large" color={colors.tint} />
        <ThemedText>Looking up…</ThemedText>
        <TouchableOpacity accessibilityRole="button" onPress={() => router.dismissTo('/(tabs)/scan')}>
          <ThemedText type="link">Back to Scan</ThemedText>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  // The server rejected the code itself (`^\d{8,13}$`). Reachable from a deep
  // link or a scan of an unsupported symbology; P6-006 answers it with the
  // manual-entry sheet pre-filled rather than a raw "Invalid barcode format".
  if (state === 'invalid') {
    return (
      <ThemedView style={styles.center} testID="product-invalid-barcode">
        <Stack.Screen options={{ title }} />
        <Text style={styles.successIcon}>🔢</Text>
        <ThemedText type="title" style={styles.successTitle}>
          That code doesn&apos;t look right
        </ThemedText>
        <ThemedText style={styles.notFoundBody}>
          Product barcodes are 8–13 digits. Check the number printed under the barcode.
        </ThemedText>
        <TouchableOpacity
          testID="product-invalid-barcode-retry"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={() => setManualDismissed(false)}
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>Enter code manually</Text>
        </TouchableOpacity>
        <ManualBarcodeSheet
          visible={!manualDismissed}
          onClose={() => setManualDismissed(true)}
          initialValue={sanitizeBarcodeInput(gtin)}
          subtitle="Product barcodes are 8–13 digits. Correct the number below."
          // `replace`, not `push`: the corrected code takes the place of the
          // broken resolver screen instead of stacking a second one behind it.
          onSubmit={(code) => router.replace(`/(app)/product/gtin/${code}`)}
        />
      </ThemedView>
    );
  }

  // Offline with nothing cached for this GTIN. Deliberately *not* the
  // not-found state: we have no idea whether this product exists (P8-002).
  if (state === 'offline') {
    return (
      <ThemedView style={styles.center} testID="product-offline">
        <Stack.Screen options={{ title }} />
        <Text style={styles.successIcon}>📴</Text>
        <ThemedText type="title" style={styles.successTitle}>
          You&apos;re offline
        </ThemedText>
        <ThemedText style={styles.notFoundBody}>
          We haven&apos;t saved this product on this device yet. Reconnect to look it up.
        </ThemedText>
        <ThemedText style={styles.barcodeChip}>{gtin}</ThemedText>
        <TouchableOpacity
          testID="product-offline-retry"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={retry}
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>Try again</Text>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  if (state === 'not-found') {
    return (
      <ThemedView style={styles.center} testID="product-not-found">
        <Stack.Screen options={{ title }} />
        <Text style={styles.successIcon}>🤔</Text>
        <ThemedText type="title" style={styles.successTitle}>
          Product not found
        </ThemedText>
        <ThemedText style={styles.notFoundBody}>
          This product isn&apos;t in the database yet.
        </ThemedText>
        <ThemedText style={styles.barcodeChip}>{gtin}</ThemedText>

        {isAnonymous ? (
          <>
            <ThemedText style={styles.notFoundHint}>
              Sign up to help add it.
            </ThemedText>
            <TouchableOpacity
              testID="product-not-found-signup"
              style={[styles.button, { backgroundColor: colors.tint }]}
              onPress={() =>
                router.push({
                  pathname: '/(auth)/signup',
                  params: { returnTo: `/product/gtin/${gtin}` },
                })
              }
            >
              <Text style={[styles.buttonText, { color: colors.background }]}>
                Sign up
              </Text>
            </TouchableOpacity>
          </>
        ) : (
          <TouchableOpacity
            testID="product-not-found-add"
            style={[styles.button, { backgroundColor: colors.tint }]}
            onPress={() =>
              router.replace({
                pathname: '/(app)/add-product',
                params: { gtin },
              })
            }
          >
            <Text style={[styles.buttonText, { color: colors.background }]}>
              Add this product
            </Text>
          </TouchableOpacity>
        )}
      </ThemedView>
    );
  }

  // `error`: a non-400/404 failure from the lookup (5xx, 429, …). Not a ticket
  // acceptance case, but the product screen always had this branch and losing
  // it would turn a transient backend hiccup into a dead end with no retry.
  // TICKET-P9-014: `formatApiError` collapses every 5xx to this `fallback`
  // string (never the raw server message — see `lib/format-error.ts`), so an
  // OFF outage (503 `upstream_unavailable`) reads as plain, specific copy
  // instead of the previous generic "Could not look up this product."
  return (
    <ThemedView style={styles.center} testID="product-error">
      <Stack.Screen options={{ title }} />
      <ThemedText style={styles.errorText}>
        {formatApiError(
          loadError,
          "The product database isn't answering right now. Please try again in a moment.",
        )}
      </ThemedText>
      <TouchableOpacity
        testID="product-error-retry"
        style={[styles.button, { backgroundColor: colors.tint }]}
        onPress={retry}
      >
        <Text style={[styles.buttonText, { color: colors.background }]}>Try again</Text>
      </TouchableOpacity>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  button: {
    alignSelf: 'stretch',
    marginTop: 20,
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
  },
  buttonText: {
    fontSize: 16,
    fontWeight: '700',
  },
  errorText: {
    color: '#e05c5c',
    fontSize: 14,
    textAlign: 'center',
    marginTop: 8,
  },
  successIcon: {
    fontSize: 60,
  },
  successTitle: {
    textAlign: 'center',
  },
  notFoundBody: {
    fontSize: 15,
    textAlign: 'center',
    opacity: 0.8,
    marginTop: 4,
  },
  notFoundHint: {
    fontSize: 14,
    textAlign: 'center',
    opacity: 0.6,
    marginTop: 8,
  },
  barcodeChip: {
    fontSize: 12,
    opacity: 0.4,
    marginTop: 6,
    letterSpacing: 0.5,
  },
});

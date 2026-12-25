import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { KeyboardAvoidingScreen } from '@/components/keyboard-avoiding-screen';
import { CenteredColumn } from '@/components/responsive/centered-column';
import { ResponsiveGrid } from '@/components/responsive/responsive-grid';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { SPACING_COMPACT } from '@/constants/spacing';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useFitToScreen } from '@/hooks/use-fit-to-screen';
import { useProductSearch } from '@/hooks/use-product-search';
import { useSession } from '@/hooks/use-session';
import { GRID_CONTENT_MAX_WIDTH } from '@/hooks/use-window-class';
import { formatApiError, OFFLINE_MESSAGE } from '@/lib/format-error';

import { createCustomProduct, uploadProductImage } from '@/features/products/api';
import {
  CUSTOM_PRODUCT_NAME_MAX_RAW_CHARS,
  canOfferCreate,
  findLikelyDuplicate,
  isDuplicateNameConflict,
  validateCustomProductName,
} from '@/features/products/custom';
import { captureImage, type CaptureSource } from '@/features/products/image-picker';
import { ImageTooLargeError, processCaptureForUpload } from '@/features/products/image-processing';
import type { ProductSearchResult } from '@/features/search/api';
import { supabase } from '@/lib/supabase';

/**
 * TICKET-P6-007 — Add Custom Product.
 *
 * Opens as a search box (Decision 3: search before create) — results carry
 * both `PACKAGED` and `CUSTOM` products, so typing "Coca-Cola" finds the
 * barcoded product instead of inviting a duplicate. "Create '<query>'" only
 * appears once the query is searchable and results have settled; if the best
 * match is a close name (similarity ≥ 0.6) a "Did you mean…?" confirmation
 * stands between the user and actually creating one. Creation itself is
 * `requireRegistered` server-side — search and browse stay open to guests,
 * only the create action gates on the P5-001 sign-up prompt.
 */

type Mode = 'search' | 'confirm' | 'create' | 'signup-gate';

export default function AddCustomProductScreen() {
  const router = useRouter();
  const { session, isAnonymous } = useSession();
  const colorScheme = useColorScheme();
  const colors = Colors[colorScheme];
  const { compact, scrollProps } = useFitToScreen();

  const [mode, setMode] = useState<Mode>('search');
  const [query, setQuery] = useState('');
  const trimmedQuery = query.trim();

  // TICKET-P9-015: Home's "All products: no results" state can land here
  // with the query the user already typed, so they don't have to retype it.
  // Consumed once per arrival (same pattern as the P9-003 scan-injection
  // seam and the P6-008 `focusSearch` hand-off) — trimmed and clamped to the
  // 80-char custom-product name cap, since that's what this query could end
  // up being submitted as. The existing `hasSettled` gate and duplicate
  // check below are unaffected — this only seeds the search box.
  const { query: queryParam } = useLocalSearchParams<{ query?: string }>();
  const consumedQueryParam = useRef<string | null>(null);
  useEffect(() => {
    if (typeof queryParam !== 'string' || queryParam.length === 0) {
      consumedQueryParam.current = null;
      return;
    }
    if (consumedQueryParam.current === queryParam) return;
    consumedQueryParam.current = queryParam;
    setQuery(queryParam.trim().slice(0, CUSTOM_PRODUCT_NAME_MAX_RAW_CHARS));
    router.setParams({ query: undefined });
  }, [queryParam, router]);

  const {
    results,
    isLoading: searchLoading,
    isLoadingMore: searchLoadingMore,
    isOffline: searchOffline,
    error: searchError,
    hasMore: searchHasMore,
    loadMore: searchLoadMore,
    hasSettled: searchHasSettled,
  } = useProductSearch(query, mode === 'search');

  const [duplicateCandidate, setDuplicateCandidate] = useState<ProductSearchResult | null>(null);

  // ─── Create-form state ──────────────────────────────────────────────────
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [imageKey, setImageKey] = useState<string | null>(null);
  const [photoProcessing, setPhotoProcessing] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // F1 (review finding): `!searchLoading` is true for the whole DEBOUNCE_MS
  // window after every keystroke too — `isLoading` is only set once the
  // debounced request actually starts, so gating on it let "Create" render
  // before any request for the current query had even been issued, against
  // stale (or empty) `results`, bypassing the "Did you mean…?" soft gate
  // entirely. `hasSettled` is true only once the *current* query's own
  // request has itself succeeded; a failed or offline search never counts
  // as settled, by design — creation is online-only anyway, and deciding
  // "no duplicate" from a search that didn't load is not a basis for
  // anything.
  const canOfferCreateAction = canOfferCreate(query) && searchHasSettled;

  const startCreate = useCallback((prefillName: string) => {
    setName(prefillName);
    setNameError(null);
    setPhotoUri(null);
    setImageKey(null);
    setPhotoError(null);
    setSubmitError(null);
    setMode('create');
  }, []);

  const handleCreatePress = useCallback(() => {
    // Defence in depth (F1): `results` is only guaranteed to belong to the
    // *current* query once `searchHasSettled` is true — the hook does not
    // clear `results` the instant `query` changes, only once a fetch for
    // the new query actually resolves. The button is hidden whenever this
    // is false, but a caller that somehow reached this handler anyway must
    // not run the similarity gate against a stale or empty list.
    if (!canOfferCreateAction) return;
    if (!session || isAnonymous) {
      setMode('signup-gate');
      return;
    }
    const duplicate = findLikelyDuplicate(results);
    if (duplicate) {
      setDuplicateCandidate(duplicate);
      setMode('confirm');
    } else {
      startCreate(trimmedQuery);
    }
  }, [canOfferCreateAction, session, isAnonymous, results, trimmedQuery, startCreate]);

  const handleCapturePhoto = useCallback(async (source: CaptureSource) => {
    setPhotoError(null);
    try {
      const { uri } = await captureImage(source);
      if (!uri) return;
      setPhotoProcessing(true);
      // Local resize profile ('product': 1200px longest edge) is independent
      // of the server-side upload classification below — a custom item's
      // photo is sized the same as a product photo, just tagged `item` so
      // the plausibility gate uses the "real thing someone could have
      // consumed" prompt instead of "packaged product" (ADR 0006).
      const processed = await processCaptureForUpload(uri, 'product');

      const {
        data: { session: currentSession },
      } = await supabase.auth.getSession();
      const authHeader = currentSession ? `Bearer ${currentSession.access_token}` : null;

      const uploaded = await uploadProductImage(processed.uri, 'item', authHeader);
      setPhotoUri(processed.uri);
      setImageKey(uploaded.imageKey);
    } catch (err) {
      if (err instanceof ImageTooLargeError) {
        setPhotoError(err.message);
      } else {
        setPhotoError(formatApiError(err, 'Could not use that photo. Please try again.'));
        setPhotoUri(null);
        setImageKey(null);
      }
    } finally {
      setPhotoProcessing(false);
    }
  }, []);

  const handleSubmit = useCallback(async () => {
    if (submitting) return;
    const validation = validateCustomProductName(name);
    if (!validation.valid) {
      setNameError(validation.message);
      return;
    }
    setNameError(null);
    setSubmitError(null);
    setSubmitting(true);
    try {
      const result = await createCustomProduct({
        name: validation.name,
        ...(imageKey ? { imageKey } : {}),
      });
      router.replace({
        pathname: '/(app)/product/[id]',
        params: { id: result.id, focusRating: '1' },
      });
    } catch (err) {
      if (isDuplicateNameConflict(err)) {
        // The hard server-side gate fired even though the soft client gate
        // didn't (e.g. someone else created the same name moments ago) —
        // open the product that already exists rather than erroring.
        router.replace({
          pathname: '/(app)/product/[id]',
          params: { id: err.body.productId },
        });
      } else {
        setSubmitError(formatApiError(err, 'Could not create this product. Please try again.'));
      }
    } finally {
      setSubmitting(false);
    }
  }, [submitting, name, imageKey, router]);

  // ─── Sign-up gate (P5-001) — only the create action is gated ───────────
  if (mode === 'signup-gate') {
    return (
      <ThemedView style={styles.center} testID="add-custom-product-signup-gate">
        <Text style={styles.icon}>🔒</Text>
        <ThemedText type="title" style={styles.title}>
          Sign up to add something new
        </ThemedText>
        <ThemedText style={styles.body}>
          Searching and rating are open to everyone — creating a new item needs an account.
        </ThemedText>
        <TouchableOpacity
          testID="add-custom-product-signup"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={() =>
            router.push({
              pathname: '/(auth)/signup',
              params: { returnTo: '/add-custom-product' },
            })
          }
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>Sign up</Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="add-custom-product-signup-back"
          style={styles.secondaryButton}
          onPress={() => setMode('search')}
        >
          <Text style={[styles.secondaryButtonText, { color: colors.tint }]}>
            Back to search
          </Text>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  // ─── "Did you mean…?" confirmation (Decision 3's soft duplicate gate) ──
  if (mode === 'confirm' && duplicateCandidate) {
    return (
      <ThemedView style={styles.center} testID="custom-product-duplicate-confirm">
        <Text style={styles.icon}>🤔</Text>
        <ThemedText type="title" style={styles.title}>
          Did you mean {duplicateCandidate.name}?
        </ThemedText>
        <ThemedText style={styles.body}>
          Something very similar already exists. Rating the existing one keeps everyone&apos;s
          ratings together.
        </ThemedText>
        <TouchableOpacity
          testID="custom-product-duplicate-open"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={() =>
            router.push({ pathname: '/(app)/product/[id]', params: { id: duplicateCandidate.id } })
          }
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>
            Open {duplicateCandidate.name}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="custom-product-duplicate-create-anyway"
          style={styles.secondaryButton}
          onPress={() => startCreate(trimmedQuery)}
        >
          <Text style={[styles.secondaryButtonText, { color: colors.tint }]}>
            No, create &quot;{trimmedQuery}&quot;
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="custom-product-duplicate-back"
          style={styles.secondaryButton}
          onPress={() => setMode('search')}
        >
          <Text style={[styles.secondaryButtonText, { color: colors.icon }]}>Back to search</Text>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  // ─── Short create form (Decision 1/2) ──────────────────────────────────
  if (mode === 'create') {
    const photoShown = photoUri;
    return (
      <KeyboardAvoidingScreen
        style={{ flex: 1, backgroundColor: colors.background }}
        headerShown
      >
        <ScrollView
          contentContainerStyle={[styles.scrollContent, compact && compactStyles.scrollContent]}
          keyboardShouldPersistTaps="handled"
          testID="custom-product-create-form"
          {...scrollProps}
        >
        <CenteredColumn>
          <View style={[styles.section, compact && compactStyles.section]}>
            <ThemedText type="subtitle">Add it</ThemedText>
            <ThemedText style={styles.body}>
              Just a name is enough — a photo is optional. It starts under review, same as any
              user-submitted product, and you can rate it right away.
            </ThemedText>

            <View style={styles.field}>
              <ThemedText style={styles.fieldLabel}>Name *</ThemedText>
              <TextInput
                testID="custom-product-name-input"
                value={name}
                onChangeText={(v) => {
                  setName(v);
                  setNameError(null);
                }}
                // One over the cap — a 81st character is how the user
                // discovers the limit, rather than the field swallowing it.
                maxLength={CUSTOM_PRODUCT_NAME_MAX_RAW_CHARS + 1}
                style={[
                  styles.fieldInput,
                  {
                    color: colors.text,
                    borderColor: nameError ? '#e05c5c' : colors.icon + '55',
                    backgroundColor: colors.icon + '11',
                  },
                ]}
                placeholder="e.g. Negroni"
                placeholderTextColor={colors.icon}
              />
              {nameError ? (
                <ThemedText style={styles.errorText} testID="custom-product-name-error">
                  {nameError}
                </ThemedText>
              ) : null}
            </View>

            {photoShown ? (
              <Image source={{ uri: photoShown }} style={styles.photoPreview} resizeMode="cover" />
            ) : null}
            <View style={styles.photoRow}>
              {photoProcessing ? (
                <ActivityIndicator color={colors.tint} testID="custom-product-photo-processing" />
              ) : (
                <>
                  <TouchableOpacity
                    testID="custom-product-photo-camera"
                    style={[styles.photoBtn, { borderColor: colors.tint }]}
                    onPress={() => handleCapturePhoto('camera')}
                  >
                    <Text style={[styles.photoBtnText, { color: colors.tint }]}>📷 Camera</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    testID="custom-product-photo-library"
                    style={[styles.photoBtn, { borderColor: colors.tint }]}
                    onPress={() => handleCapturePhoto('library')}
                  >
                    <Text style={[styles.photoBtnText, { color: colors.tint }]}>🖼 Library</Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
            {photoError ? (
              <ThemedText style={styles.errorText} testID="custom-product-photo-error">
                {photoError}
              </ThemedText>
            ) : null}

            {submitError ? (
              <ThemedText style={styles.errorText} testID="custom-product-submit-error">
                {submitError}
              </ThemedText>
            ) : null}

            <TouchableOpacity
              testID="custom-product-submit"
              style={[
                styles.button,
                compact && compactStyles.button,
                { backgroundColor: colors.tint },
                submitting && styles.buttonDisabled,
              ]}
              disabled={submitting}
              onPress={handleSubmit}
            >
              {submitting ? (
                <ActivityIndicator color={colors.background} size="small" />
              ) : (
                <Text style={[styles.buttonText, { color: colors.background }]}>Create & rate</Text>
              )}
            </TouchableOpacity>
            <TouchableOpacity
              testID="custom-product-back-to-search"
              style={styles.secondaryButton}
              onPress={() => setMode('search')}
            >
              <Text style={[styles.secondaryButtonText, { color: colors.tint }]}>
                Back to search
              </Text>
            </TouchableOpacity>
          </View>
        </CenteredColumn>
        </ScrollView>
      </KeyboardAvoidingScreen>
    );
  }

  // ─── Search (default mode) ─────────────────────────────────────────────
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.background }}
      contentContainerStyle={[styles.scrollContent, compact && compactStyles.scrollContent]}
      keyboardShouldPersistTaps="handled"
      testID="add-custom-product-screen"
      {...scrollProps}
    >
    <CenteredColumn maxWidth={GRID_CONTENT_MAX_WIDTH}>
      <View style={[styles.section, compact && compactStyles.section]}>
        <ThemedText type="subtitle">Add something with no barcode</ThemedText>
        <ThemedText style={styles.body}>
          A cocktail, a dish, loose-leaf tea… search first — someone may have already added it.
        </ThemedText>

        <TextInput
          testID="custom-product-search-input"
          value={query}
          onChangeText={setQuery}
          placeholder="Search by name"
          placeholderTextColor={colors.icon + '88'}
          style={[
            styles.fieldInput,
            { color: colors.text, borderColor: colors.icon + '33', backgroundColor: colors.icon + '11' },
          ]}
          autoCorrect={false}
          autoCapitalize="none"
          maxLength={100}
          returnKeyType="search"
        />
      </View>

      {searchLoading ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={colors.tint} />
        </View>
      ) : searchOffline ? (
        <View style={[styles.section, compact && compactStyles.section]}>
          <ThemedText testID="custom-product-search-offline" style={styles.body}>
            {OFFLINE_MESSAGE}
          </ThemedText>
        </View>
      ) : searchError ? (
        <View style={[styles.section, compact && compactStyles.section]}>
          <ThemedText testID="custom-product-search-error" style={styles.errorText}>
            {formatApiError(searchError, 'Could not search products.')}
          </ThemedText>
        </View>
      ) : (
        <View style={[styles.section, compact && compactStyles.section]} testID="custom-product-results">
          <ResponsiveGrid testID="custom-product-results-grid">
            {results.map((result) => (
              <TouchableOpacity
                key={result.id}
                testID={`custom-product-result-${result.id}`}
                style={[styles.resultRow, { borderColor: colors.icon + '22' }]}
                onPress={() => router.push({ pathname: '/(app)/product/[id]', params: { id: result.id } })}
              >
                <View style={styles.resultBody}>
                  <ThemedText style={styles.resultName}>{result.name}</ThemedText>
                  {result.brand ? (
                    <ThemedText style={styles.resultBrand}>{result.brand}</ThemedText>
                  ) : null}
                  {result.unverified ? (
                    <ThemedText
                      testID={`custom-product-result-unverified-${result.id}`}
                      style={[styles.resultUnverified, { color: colors.tint }]}
                    >
                      🔎 Needs review
                    </ThemedText>
                  ) : null}
                </View>
              </TouchableOpacity>
            ))}
          </ResponsiveGrid>
          {searchHasMore ? (
            <TouchableOpacity
              testID="custom-product-load-more"
              style={styles.secondaryButton}
              onPress={searchLoadMore}
              disabled={searchLoadingMore}
            >
              {searchLoadingMore ? (
                <ActivityIndicator size="small" color={colors.tint} />
              ) : (
                <Text style={[styles.secondaryButtonText, { color: colors.tint }]}>Load more</Text>
              )}
            </TouchableOpacity>
          ) : null}
        </View>
      )}

      {canOfferCreateAction ? (
        <View style={[styles.section, compact && compactStyles.section]}>
          <TouchableOpacity
            testID="custom-product-create"
            style={[styles.button, { backgroundColor: colors.tint }]}
            onPress={handleCreatePress}
          >
            <Text style={[styles.buttonText, { color: colors.background }]}>
              Create &quot;{trimmedQuery}&quot;
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </CenteredColumn>
    </ScrollView>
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
  scrollContent: {
    paddingBottom: 60,
  },
  section: {
    paddingHorizontal: 20,
    paddingTop: 16,
    gap: 12,
  },
  icon: {
    fontSize: 48,
  },
  title: {
    textAlign: 'center',
  },
  body: {
    fontSize: 14,
    opacity: 0.75,
    lineHeight: 20,
  },
  field: {
    gap: 4,
  },
  fieldLabel: {
    fontSize: 13,
    opacity: 0.7,
    letterSpacing: 0.3,
  },
  fieldInput: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
  },
  loadingRow: {
    paddingVertical: 24,
    alignItems: 'center',
  },
  resultRow: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    // TICKET-P9-017: previously spaced by the parent section's `gap: 12`;
    // now a direct child of `ResponsiveGrid`, which doesn't apply its own
    // gap (see that component's doc comment), so each row carries its own.
    marginBottom: 12,
  },
  resultBody: {
    gap: 2,
  },
  resultName: {
    fontSize: 15,
    fontWeight: '600',
  },
  resultBrand: {
    fontSize: 13,
    opacity: 0.6,
  },
  resultUnverified: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
  },
  photoPreview: {
    width: '100%',
    height: 180,
    borderRadius: 12,
  },
  photoRow: {
    flexDirection: 'row',
    gap: 10,
  },
  photoBtn: {
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  photoBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
  button: {
    alignSelf: 'stretch',
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  buttonText: {
    fontSize: 16,
    fontWeight: '700',
  },
  secondaryButton: {
    alignSelf: 'stretch',
    padding: 12,
    alignItems: 'center',
  },
  secondaryButtonText: {
    fontSize: 14,
    fontWeight: '600',
  },
  errorText: {
    color: '#e05c5c',
    fontSize: 13,
  },
});

/**
 * Tightened vertical spacing applied when `useFitToScreen()` reports `compact`
 * (P5-006 FE Fixes convention). Vertical margins/padding/gaps only.
 */
const compactStyles = StyleSheet.create({
  scrollContent: {
    paddingBottom: SPACING_COMPACT.screenBottom,
  },
  section: {
    paddingTop: SPACING_COMPACT.sectionPaddingV,
    gap: SPACING_COMPACT.sectionGap,
  },
  button: {
    marginTop: SPACING_COMPACT.tightGap,
  },
});

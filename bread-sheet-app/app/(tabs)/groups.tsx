import { setGroupExcluded } from '@/lib/offline/caches';
import { refreshGroupProducts } from '@/lib/offline/group-products';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';

import { KeyboardAvoidingScreen } from '@/components/keyboard-avoiding-screen';
import { CenteredColumn } from '@/components/responsive/centered-column';
import { ResponsiveGrid } from '@/components/responsive/responsive-grid';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { GRID_CONTENT_MAX_WIDTH } from '@/hooks/use-window-class';
import { SPACING, SPACING_COMPACT } from '@/constants/spacing';
import { Colors } from '@/constants/theme';
import { createGroup, getMyProfile, joinGroup, updateMyUsername } from '@/features/groups/api';
import { formatGroupError, isUsernameRequired } from '@/features/groups/errors';
import { validateGroupName, validateJoinCode, validateUsername } from '@/features/groups/validation';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useFitToScreen } from '@/hooks/use-fit-to-screen';
import { isMyGroupsFresh, useMyGroups } from '@/hooks/use-my-groups';
import { useOutbox } from '@/hooks/use-outbox';
import { useSession } from '@/hooks/use-session';
import { formatApiError } from '@/lib/format-error';

/**
 * TICKET-P6-002 Slice B — the Groups tab (was the Expo sample "Explore" tab).
 * Lists the caller's own groups; "Create group" and "Join with code" are
 * inline forms, not modals, following `add-custom-product.tsx`'s
 * mode-switching convention. New memberships open on My sharing.
 *
 * Creating or joining without a display name (`User.username`) is gated
 * behind a `display-name` step: the server's own `409 username_required` is
 * the ultimate source of truth (handled defensively on submit, in case the
 * profile read below is stale or failed), but `GET /api/users/me` is checked
 * proactively first so the common case — a name already set — never shows
 * the extra step at all. Either way, saving the name resumes the original
 * action with whatever the user had already typed, rather than discarding it.
 */

type Mode = 'list' | 'create' | 'join' | 'display-name';
type PendingIntent = { kind: 'create' | 'join'; value: string } | null;

export default function GroupsScreen() {
  const router = useRouter();
  const colorScheme = useColorScheme() ?? 'light';
  const colors = Colors[colorScheme];
  const { session, isAnonymous } = useSession();
  const userId = session?.user.id ?? null;
  const { compact, scrollProps } = useFitToScreen();
  const { reportOffline } = useOutbox();

  const { groups, isLoading, isOffline, error, refresh } = useMyGroups(isAnonymous ? null : userId);

  const [mode, setMode] = useState<Mode>('list');
  const [username, setUsername] = useState<string | null | undefined>(undefined);
  const pendingIntent = useRef<PendingIntent>(null);

  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);

  const [displayName, setDisplayName] = useState('');
  const [displayNameError, setDisplayNameError] = useState<string | null>(null);
  const [savingDisplayName, setSavingDisplayName] = useState(false);

  // Proactive display-name check (ticket: "GET /api/users/me tells you") —
  // best-effort, silent on failure. The submit handlers below still catch a
  // surprise 409 defensively, so a stale or failed read here never blocks
  // anything, it just means the extra step shows up one step later.
  useEffect(() => {
    if (!session || isAnonymous) return;
    let cancelled = false;
    getMyProfile()
      .then((profile) => {
        if (!cancelled) setUsername(profile.username);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, isAnonymous]);

  const reporterId = 'groups-list';
  useEffect(() => {
    reportOffline(reporterId, isOffline, () => void refresh());
    return () => reportOffline(reporterId, false);
  }, [isOffline, reportOffline, refresh]);

  // Reload on re-focus when the list is old or a group was changed. Not every
  // time: these requests share one limit with submitting ratings. The first
  // focus is skipped, the cached-resource hook already sent that request.
  const focusedBefore = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (!focusedBefore.current) {
        focusedBefore.current = true;
      } else if (!isMyGroupsFresh()) {
        void refresh();
      }
    }, [refresh]),
  );

  // Android's back button closes an open form instead of leaving the tab.
  useFocusEffect(
    useCallback(() => {
      if (mode === 'list') return;
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        pendingIntent.current = null;
        setMode('list');
        return true;
      });
      return () => subscription.remove();
    }, [mode]),
  );

  const resetForms = () => {
    setName('');
    setNameError(null);
    setCode('');
    setCodeError(null);
    setDisplayName('');
    setDisplayNameError(null);
  };

  const openCreate = () => {
    resetForms();
    if (username === null) {
      pendingIntent.current = { kind: 'create', value: '' };
      setMode('display-name');
    } else {
      setMode('create');
    }
  };

  const openJoin = () => {
    resetForms();
    if (username === null) {
      pendingIntent.current = { kind: 'join', value: '' };
      setMode('display-name');
    } else {
      setMode('join');
    }
  };

  const goToGroup = (id: string, section?: 'sharing') => {
    router.push({ pathname: '/(app)/group/[id]', params: section ? { id, section } : { id } });
  };

  const submitCreate = async () => {
    if (creating) return;
    const validation = validateGroupName(name);
    if (!validation.valid) {
      setNameError(validation.message);
      return;
    }
    setNameError(null);
    setCreating(true);
    try {
      const result = await createGroup(validation.name);
      await refresh();
      setMode('list');
      goToGroup(result.group.id, 'sharing');
    } catch (err) {
      if (isUsernameRequired(err)) {
        pendingIntent.current = { kind: 'create', value: validation.name };
        setUsername(null);
        setMode('display-name');
      } else {
        setNameError(formatGroupError(err, 'Could not create that group. Please try again.'));
      }
    } finally {
      setCreating(false);
    }
  };

  const submitJoin = async () => {
    if (joining) return;
    const validation = validateJoinCode(code);
    if (!validation.valid) {
      setCodeError(validation.message);
      return;
    }
    setCodeError(null);
    setJoining(true);
    try {
      const result = await joinGroup(validation.code);
      void setGroupExcluded(result.group.id, false, userId).then(() => refreshGroupProducts(userId, 'joined'));
      await refresh();
      setMode('list');
      goToGroup(result.group.id, 'sharing');
    } catch (err) {
      if (isUsernameRequired(err)) {
        pendingIntent.current = { kind: 'join', value: validation.code };
        setUsername(null);
        setMode('display-name');
      } else {
        setCodeError(formatGroupError(err, 'Could not join that group. Please try again.'));
      }
    } finally {
      setJoining(false);
    }
  };

  const submitDisplayName = async () => {
    if (savingDisplayName) return;
    const validation = validateUsername(displayName);
    if (!validation.valid) {
      setDisplayNameError(validation.message);
      return;
    }
    setDisplayNameError(null);
    setSavingDisplayName(true);
    try {
      await updateMyUsername(validation.username);
      setUsername(validation.username);
      const pending = pendingIntent.current;
      pendingIntent.current = null;
      if (pending?.kind === 'create') {
        setName(pending.value);
        setMode('create');
      } else if (pending?.kind === 'join') {
        setCode(pending.value);
        setMode('join');
      } else {
        setMode('list');
      }
    } catch (err) {
      setDisplayNameError(formatApiError(err, 'Could not save your name. Please try again.'));
    } finally {
      setSavingDisplayName(false);
    }
  };

  // ─── Guest — sign-up prompt in place of the list (P5-001 returnTo) ──────
  if (isAnonymous) {
    return (
      <ThemedView style={styles.center} testID="groups-signup-gate">
        <Text style={styles.icon}>👥</Text>
        <ThemedText type="title" style={styles.title}>
          Sign up to use Groups
        </ThemedText>
        <ThemedText style={styles.body}>
          A group brings together people you trust, like your household or flatmates.
          Creating or joining one needs an account.
        </ThemedText>
        <TouchableOpacity
          testID="groups-signup"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={() => router.push({ pathname: '/(auth)/signup', params: { returnTo: '/groups' } })}
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>Sign up</Text>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  // ─── Display-name step ───────────────────────────────────────────────────
  if (mode === 'display-name') {
    return (
      <KeyboardAvoidingScreen style={[styles.flex, { backgroundColor: colors.background }]} headerShown={false}>
        <ScrollView
          testID="groups-display-name-form"
          contentContainerStyle={[styles.section, compact && compactStyles.section]}
          keyboardShouldPersistTaps="handled"
          {...scrollProps}
        >
          <CenteredColumn style={[styles.sectionSpacing, compact && compactStyles.sectionSpacing]}>
          <ThemedText type="subtitle">Pick a display name</ThemedText>
          <ThemedText style={styles.body}>
            Group members will see this name — not your email. 2–30 characters.
          </ThemedText>
          <TextInput
            testID="groups-display-name-input"
            value={displayName}
            onChangeText={(v) => {
              setDisplayName(v);
              setDisplayNameError(null);
            }}
            placeholder="e.g. Jano"
            placeholderTextColor={colors.icon}
            maxLength={31}
            autoFocus
            style={[
              styles.input,
              { color: colors.text, borderColor: colors.icon + '55', backgroundColor: colors.icon + '11' },
            ]}
          />
          {displayNameError ? (
            <ThemedText testID="groups-display-name-error" style={styles.errorText}>
              {displayNameError}
            </ThemedText>
          ) : null}
          <TouchableOpacity
            testID="groups-display-name-submit"
            style={[styles.button, { backgroundColor: colors.tint }, savingDisplayName && styles.buttonDisabled]}
            disabled={savingDisplayName}
            onPress={() => void submitDisplayName()}
          >
            {savingDisplayName ? (
              <ActivityIndicator color={colors.background} size="small" />
            ) : (
              <Text style={[styles.buttonText, { color: colors.background }]}>Save and continue</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            testID="groups-display-name-cancel"
            style={styles.secondaryButton}
            onPress={() => {
              pendingIntent.current = null;
              setMode('list');
            }}
          >
            <Text style={[styles.secondaryButtonText, { color: colors.tint }]}>Cancel</Text>
          </TouchableOpacity>
          </CenteredColumn>
        </ScrollView>
      </KeyboardAvoidingScreen>
    );
  }

  // ─── Create group ────────────────────────────────────────────────────────
  if (mode === 'create') {
    return (
      <KeyboardAvoidingScreen style={[styles.flex, { backgroundColor: colors.background }]} headerShown={false}>
        <ScrollView
          testID="groups-create-form"
          contentContainerStyle={[styles.section, compact && compactStyles.section]}
          keyboardShouldPersistTaps="handled"
          {...scrollProps}
        >
          <CenteredColumn style={[styles.sectionSpacing, compact && compactStyles.sectionSpacing]}>
          <ThemedText type="subtitle">Create a group</ThemedText>
          <ThemedText style={styles.body}>
            You&apos;ll be its first admin and get an invite code to share.
          </ThemedText>
          <TextInput
            testID="groups-create-name-input"
            value={name}
            onChangeText={(v) => {
              setName(v);
              setNameError(null);
            }}
            placeholder="e.g. Household"
            placeholderTextColor={colors.icon}
            maxLength={41}
            autoFocus
            style={[
              styles.input,
              { color: colors.text, borderColor: colors.icon + '55', backgroundColor: colors.icon + '11' },
            ]}
          />
          {nameError ? (
            <ThemedText testID="groups-create-error" style={styles.errorText}>
              {nameError}
            </ThemedText>
          ) : null}
          <TouchableOpacity
            testID="groups-create-submit"
            style={[styles.button, { backgroundColor: colors.tint }, creating && styles.buttonDisabled]}
            disabled={creating}
            onPress={() => void submitCreate()}
          >
            {creating ? (
              <ActivityIndicator color={colors.background} size="small" />
            ) : (
              <Text style={[styles.buttonText, { color: colors.background }]}>Create group</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            testID="groups-create-cancel"
            style={styles.secondaryButton}
            onPress={() => setMode('list')}
          >
            <Text style={[styles.secondaryButtonText, { color: colors.tint }]}>Cancel</Text>
          </TouchableOpacity>
          </CenteredColumn>
        </ScrollView>
      </KeyboardAvoidingScreen>
    );
  }

  // ─── Join with code ──────────────────────────────────────────────────────
  if (mode === 'join') {
    return (
      <KeyboardAvoidingScreen style={[styles.flex, { backgroundColor: colors.background }]} headerShown={false}>
        <ScrollView
          testID="groups-join-form"
          contentContainerStyle={[styles.section, compact && compactStyles.section]}
          keyboardShouldPersistTaps="handled"
          {...scrollProps}
        >
          <CenteredColumn style={[styles.sectionSpacing, compact && compactStyles.sectionSpacing]}>
          <ThemedText type="subtitle">Join with a code</ThemedText>
          <ThemedText style={styles.body}>Ask one of the group&apos;s admins for the 8-character invite code.</ThemedText>
          <TextInput
            testID="groups-join-code-input"
            value={code}
            onChangeText={(v) => {
              setCode(v);
              setCodeError(null);
            }}
            placeholder="e.g. ABCD2345"
            placeholderTextColor={colors.icon}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={16}
            autoFocus
            style={[
              styles.input,
              { color: colors.text, borderColor: colors.icon + '55', backgroundColor: colors.icon + '11' },
            ]}
          />
          {codeError ? (
            <ThemedText testID="groups-join-error" style={styles.errorText}>
              {codeError}
            </ThemedText>
          ) : null}
          <TouchableOpacity
            testID="groups-join-submit"
            style={[styles.button, { backgroundColor: colors.tint }, joining && styles.buttonDisabled]}
            disabled={joining}
            onPress={() => void submitJoin()}
          >
            {joining ? (
              <ActivityIndicator color={colors.background} size="small" />
            ) : (
              <Text style={[styles.buttonText, { color: colors.background }]}>Join group</Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            testID="groups-join-cancel"
            style={styles.secondaryButton}
            onPress={() => setMode('list')}
          >
            <Text style={[styles.secondaryButtonText, { color: colors.tint }]}>Cancel</Text>
          </TouchableOpacity>
          </CenteredColumn>
        </ScrollView>
      </KeyboardAvoidingScreen>
    );
  }

  // ─── List (default) ──────────────────────────────────────────────────────
  return (
    <ScrollView
      testID="groups-screen"
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.section, compact && compactStyles.section]}
      {...scrollProps}
    >
      <CenteredColumn maxWidth={GRID_CONTENT_MAX_WIDTH} style={[styles.sectionSpacing, compact && compactStyles.sectionSpacing]}>
      <ThemedText type="title" style={styles.title}>
        Groups
      </ThemedText>

      <View style={styles.actionsRow}>
        <TouchableOpacity
          testID="groups-create"
          style={[styles.actionButton, { borderColor: colors.tint }]}
          onPress={openCreate}
        >
          <Text style={[styles.actionButtonText, { color: colors.tint }]}>+ Create group</Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="groups-join"
          style={[styles.actionButton, { borderColor: colors.tint }]}
          onPress={openJoin}
        >
          <Text style={[styles.actionButtonText, { color: colors.tint }]}>Join with code</Text>
        </TouchableOpacity>
      </View>

      {isLoading ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={colors.tint} />
        </View>
      ) : error && groups.length === 0 ? (
        <ThemedText testID="groups-error" style={styles.errorText}>
          {formatApiError(error, 'Could not load your groups.')}
        </ThemedText>
      ) : isOffline && groups.length === 0 ? (
        <ThemedText testID="groups-offline" style={styles.body}>
          You&apos;re offline and haven&apos;t opened Groups on this device yet.
        </ThemedText>
      ) : groups.length === 0 ? (
        <ThemedText testID="groups-empty" style={styles.body}>
          A group brings together people you trust, like your household or flatmates.
          Create one, or join with an invite code.
        </ThemedText>
      ) : (
        <View testID="groups-list">
          {isOffline ? (
            <View testID="groups-offline-indicator" style={styles.offlineStrip}>
              <Text style={styles.offlineStripText}>
                📴 Offline — showing the last groups saved on this device.
              </Text>
            </View>
          ) : null}
          <ResponsiveGrid testID="groups-list-grid" gap={compact ? SPACING_COMPACT.tightGap : SPACING.sectionGap}>
            {groups.map((group) => (
              <TouchableOpacity
                key={group.id}
                testID={`group-row-${group.id}`}
                style={[styles.row, compact && compactStyles.row, { borderColor: colors.icon + '22' }]}
                onPress={() => goToGroup(group.id)}
              >
                <View style={styles.rowInfo}>
                  <ThemedText style={styles.rowName}>{group.name}</ThemedText>
                  <ThemedText style={[styles.rowMeta, { color: colors.icon }]}>
                    {group.memberCount} member{group.memberCount === 1 ? '' : 's'}
                  </ThemedText>
                </View>
                <View
                  style={[
                    styles.roleBadge,
                    { backgroundColor: group.myRole === 'ADMIN' ? colors.tint + '22' : colors.icon + '22' },
                  ]}
                >
                  <Text style={[styles.roleBadgeText, { color: group.myRole === 'ADMIN' ? colors.tint : colors.icon }]}>
                    {group.myRole === 'ADMIN' ? 'Admin' : 'Member'}
                  </Text>
                </View>
              </TouchableOpacity>
            ))}
          </ResponsiveGrid>
        </View>
      )}

      <View style={[styles.bottomPad, compact && compactStyles.bottomPad]} />
      </CenteredColumn>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  section: {
    paddingHorizontal: 20,
    paddingTop: 60,
    paddingBottom: 40,
  },
  sectionSpacing: { gap: SPACING.sectionGap },
  icon: { fontSize: 48 },
  title: { textAlign: 'center' },
  body: { fontSize: 14, opacity: 0.75, lineHeight: 20 },
  offlineStrip: {
    marginBottom: 4,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#f0c04022',
  },
  offlineStripText: { fontSize: 13, color: '#a5761b', fontWeight: '500' },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15,
  },
  button: {
    alignSelf: 'stretch',
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
    minHeight: 44,
    justifyContent: 'center',
  },
  buttonDisabled: { opacity: 0.6 },
  buttonText: { fontSize: 16, fontWeight: '700' },
  secondaryButton: { alignSelf: 'stretch', padding: 12, alignItems: 'center', minHeight: 44, justifyContent: 'center' },
  secondaryButtonText: { fontSize: 14, fontWeight: '600' },
  errorText: { color: '#e05c5c', fontSize: 13 },
  loadingRow: { paddingVertical: 24, alignItems: 'center' },
  actionsRow: { flexDirection: 'row', gap: 10 },
  actionButton: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
    minHeight: 44,
    justifyContent: 'center',
  },
  actionButtonText: { fontSize: 14, fontWeight: '700' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 8,
    minHeight: 44,
  },
  rowInfo: { flex: 1, gap: 2 },
  rowName: { fontSize: 16, fontWeight: '600' },
  rowMeta: { fontSize: 13 },
  roleBadge: { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  roleBadgeText: { fontSize: 12, fontWeight: '700' },
  bottomPad: { height: 32 },
});

const compactStyles = StyleSheet.create({
  section: { paddingTop: SPACING_COMPACT.sectionPaddingV },
  sectionSpacing: { gap: SPACING_COMPACT.tightGap },
  row: { padding: SPACING_COMPACT.cardPaddingV },
  bottomPad: { height: SPACING_COMPACT.screenBottom },
});

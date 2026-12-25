import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { KeyboardAvoidingScreen } from '@/components/keyboard-avoiding-screen';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Colors } from '@/constants/theme';
import {
  changeMemberRole,
  deleteGroup,
  kickMember,
  leaveGroup,
  regenerateInviteCode,
  renameGroup,
} from '@/features/groups/api';
import { formatGroupError, groupErrorCode, isNotGroupMemberAnymore } from '@/features/groups/errors';
import type { GroupMemberView, GroupRole } from '@/features/groups/types';
import { validateGroupName } from '@/features/groups/validation';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useFitToScreen } from '@/hooks/use-fit-to-screen';
import { useGroupDetail } from '@/hooks/use-group-detail';
import { useWindowClass } from '@/hooks/use-window-class';
import { invalidateMyGroups } from '@/hooks/use-my-groups';
import { useOutbox } from '@/hooks/use-outbox';
import { useSession } from '@/hooks/use-session';
import { confirmAction } from '@/lib/confirm';
import { dropGroupFromCaches } from '@/lib/offline/caches';

/**
 * TICKET-P6-002 Slice B — group detail: members with role, admin actions
 * (invite code + share, regenerate, rename, make/remove admin, kick,
 * delete), and "Leave" for everyone. Sharing (`autoShare`, "My sharing",
 * Activity) is Slice C/D and is not rendered here — adding those tabs later
 * is why this screen is a single scrollable column today rather than a tab
 * view that would need restructuring.
 *
 * Every write here is online-only — the server has no offline path for any
 * of these (`formatApiError`/`formatGroupError` already render `NetworkError`
 * as the standard offline copy, so no separate branch is needed for that).
 */
export default function GroupDetailScreen() {
  const { id: rawId } = useLocalSearchParams<{ id: string }>();
  const id = typeof rawId === 'string' ? rawId : null;
  const router = useRouter();
  const colorScheme = useColorScheme() ?? 'light';
  const colors = Colors[colorScheme];
  const { session } = useSession();
  const myUserId = session?.user.id ?? null;
  const { compact, scrollProps } = useFitToScreen();
  // TICKET-P9-017 — members and admin actions (invite code, leave/delete) sit
  // side by side at `expanded` only (not `medium` — a 600-839dp column still
  // reads better as one list). Known, accepted limitation: the invite-code
  // box and the leave/delete buttons move between the FlatList's header/
  // footer and this sibling panel depending on `isExpanded`, which — unlike
  // every other screen this ticket touches — is a genuine remount of those
  // two blocks specifically if a fold/unfold crosses 840dp mid-interaction
  // (e.g. while "Code copied" is still showing). The member list itself,
  // the scroll position, and every other piece of this screen's state are
  // unaffected; see docs/P9-017-findings.md.
  const { windowClass } = useWindowClass();
  const isExpanded = windowClass === 'expanded';
  const { reportOffline } = useOutbox();

  const { group, isLoading, isOffline, error, refresh } = useGroupDetail(id);

  const reporterId = `group-${id ?? 'none'}`;
  useEffect(() => {
    reportOffline(reporterId, isOffline, () => void refresh());
    return () => reportOffline(reporterId, false);
  }, [reporterId, isOffline, reportOffline, refresh]);

  // fix-cycle-1 F1/F6's `403 not_a_group_member` (kicked, left on another
  // device, or the group was deleted) — drop the stale cache entry once so a
  // later visit doesn't resurrect it, and show a friendly state instead of a
  // generic error.
  const droppedRef = useRef(false);
  useEffect(() => {
    if (id && error && isNotGroupMemberAnymore(error) && !droppedRef.current) {
      droppedRef.current = true;
      invalidateMyGroups();
      void dropGroupFromCaches(id);
    }
  }, [id, error]);

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renamePending, setRenamePending] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const startRename = () => {
    if (!group) return;
    setRenameValue(group.name);
    setRenameError(null);
    setRenaming(true);
  };

  const submitRename = async () => {
    if (!id || renamePending) return;
    const validation = validateGroupName(renameValue);
    if (!validation.valid) {
      setRenameError(validation.message);
      return;
    }
    setRenameError(null);
    setRenamePending(true);
    try {
      await renameGroup(id, validation.name);
      invalidateMyGroups();
      await refresh();
      setRenaming(false);
    } catch (err) {
      const message = formatGroupError(err, 'Could not rename the group. Please try again.');
      if (groupErrorCode(err) === 'group_admin_required') {
        // No longer an admin: close the form and reload, or the screen would
        // go on offering admin actions and showing the invite code.
        setRenaming(false);
        setActionError(message);
        void refresh();
      } else {
        setRenameError(message);
      }
    } finally {
      setRenamePending(false);
    }
  };

  const runAction = async (key: string, action: () => Promise<void>) => {
    setActionError(null);
    setPendingAction(key);
    try {
      await action();
      invalidateMyGroups();
      await refresh();
    } catch (err) {
      setActionError(formatGroupError(err, 'Could not complete that action. Please try again.'));
      // The server re-checks admin status at write time (fix-cycle-1 F1) —
      // a `group_admin_required` here means the caller's own role changed
      // since this screen last loaded, so resync rather than leave stale
      // admin controls on screen.
      void refresh();
    } finally {
      setPendingAction(null);
    }
  };

  const handleMakeAdmin = (member: GroupMemberView) => {
    if (!id) return;
    confirmAction(
      {
        title: 'Make admin',
        message: `${member.username ?? 'This member'} will be able to manage members, rename the group, and see the invite code.`,
        confirmLabel: 'Make admin',
        destructive: false,
      },
      () => void runAction(`role:${member.userId}`, async () => {
        await changeMemberRole(id, member.userId, 'ADMIN' as GroupRole);
      }),
    );
  };

  const handleRemoveAdmin = (member: GroupMemberView) => {
    if (!id) return;
    confirmAction(
      {
        title: 'Remove admin',
        message: `${member.username ?? 'This member'} will keep their membership but lose admin permissions.`,
        confirmLabel: 'Remove admin',
        destructive: false,
      },
      () => void runAction(`role:${member.userId}`, async () => {
        await changeMemberRole(id, member.userId, 'MEMBER' as GroupRole);
      }),
    );
  };

  const handleKick = (member: GroupMemberView) => {
    if (!id) return;
    confirmAction(
      {
        title: 'Remove member',
        message: `${member.username ?? 'This member'} will be removed from the group. Their ratings are kept — only their membership here is removed. They can come back while the current invite code works.`,
        confirmLabel: 'Remove',
      },
      () => void runAction(`kick:${member.userId}`, async () => {
        await kickMember(id, member.userId);
      }),
    );
  };

  const handleRegenerate = () => {
    if (!id) return;
    confirmAction(
      {
        title: 'Create a new invite code?',
        message: "The current code will stop working immediately. Anyone who hasn't joined yet will need the new code.",
        confirmLabel: 'Create new code',
      },
      () => void runAction('regenerate', async () => {
        await regenerateInviteCode(id);
      }),
    );
  };

  // The list must not show the group again until its next refresh, and a deep
  // link may have opened this screen with nothing to go back to. `dismissTo`
  // returns to the open list; `navigate` would push a second copy on top.
  const closeGoneGroup = async (groupId: string) => {
    invalidateMyGroups();
    await dropGroupFromCaches(groupId);
    router.dismissTo('/(tabs)/groups');
  };

  const handleDelete = () => {
    if (!id) return;
    confirmAction(
      {
        title: 'Delete group',
        message: 'This deletes the group for everyone. Ratings are kept — only the group and its membership go away. This cannot be undone.',
        confirmLabel: 'Delete group',
      },
      () => {
        setDeleting(true);
        setActionError(null);
        deleteGroup(id)
          .then(() => closeGoneGroup(id))
          .catch((err) => {
            setActionError(formatGroupError(err, 'Could not delete the group. Please try again.'));
            void refresh();
          })
          .finally(() => setDeleting(false));
      },
    );
  };

  const handleLeave = () => {
    if (!id || !group) return;
    const adminCount = group.members.filter((m) => m.role === 'ADMIN').length;
    const isSoleAdmin = group.myRole === 'ADMIN' && adminCount <= 1;
    if (isSoleAdmin && group.members.length > 1) {
      confirmAction(
        {
          title: 'Promote someone first',
          message: 'You are the last admin. Promote another member to admin before you can leave.',
          confirmLabel: 'OK',
          destructive: false,
        },
        () => {},
      );
      return;
    }
    const sole = group.members.length === 1;
    confirmAction(
      {
        title: 'Leave group',
        message: sole
          ? "You're the only member. Leaving deletes this group for good — this can't be undone. Your ratings are kept; only the group goes away."
          : 'You will stop seeing this group. Your ratings are kept.',
        confirmLabel: sole ? 'Delete and leave' : 'Leave',
      },
      () => {
        setLeaving(true);
        setActionError(null);
        leaveGroup(id)
          .then(() => closeGoneGroup(id))
          .catch((err) => {
            setActionError(formatGroupError(err, 'Could not leave the group. Please try again.'));
            void refresh();
          })
          .finally(() => setLeaving(false));
      },
    );
  };

  const handleShareCode = async (code: string, groupName: string) => {
    const message = `Join "${groupName}" on BreadSheet with invite code ${code}`;
    if (Platform.OS === 'web') {
      const nav = navigator as Navigator & {
        share?: (data: { text: string }) => Promise<void>;
        clipboard?: { writeText: (text: string) => Promise<void> };
      };
      if (nav.share) {
        try {
          await nav.share({ text: message });
          return;
        } catch {
          // Cancelled or unsupported — fall through to clipboard.
        }
      }
      if (nav.clipboard?.writeText) {
        try {
          await nav.clipboard.writeText(code);
          setCopyFeedback('Code copied to clipboard');
          setTimeout(() => setCopyFeedback(null), 3000);
          return;
        } catch {
          // Fall through to the manual prompt.
        }
      }
      window.prompt('Copy this invite code', code);
      return;
    }
    try {
      // react-native's own `Share` — no new native dependency. On iOS the
      // share sheet itself offers "Copy", which is what "copy" means here.
      await Share.share({ message });
    } catch {
      // User dismissed the sheet — nothing to do.
    }
  };

  // ─── Loading ──────────────────────────────────────────────────────────
  if (isLoading && !group) {
    return (
      <ThemedView style={styles.center}>
        <ActivityIndicator size="large" color={colors.tint} testID="group-detail-loading" />
      </ThemedView>
    );
  }

  // ─── No longer a member (kicked / left elsewhere / group deleted) ─────
  // Checked ahead of `!group`: a *confirmed* 403 overrides stale cached data
  // too — continuing to show a group's member list after the server has
  // said you're not in it any more would be worse than losing the
  // stale-while-revalidate benefit for this one terminal case.
  if (error && isNotGroupMemberAnymore(error)) {
    return (
      <ThemedView style={styles.center} testID="group-detail-not-member">
        <Text style={styles.icon}>👋</Text>
        <ThemedText type="title" style={styles.title}>
          You&apos;re no longer in this group
        </ThemedText>
        <ThemedText style={styles.body}>
          It may have been deleted, or you may have been removed.
        </ThemedText>
        <TouchableOpacity
          testID="group-detail-back-to-groups"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={() => router.dismissTo('/(tabs)/groups')}
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>Back to Groups</Text>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  // ─── Offline, nothing cached for this group ────────────────────────────
  if (!group && isOffline) {
    return (
      <ThemedView style={styles.center} testID="group-detail-offline">
        <Text style={styles.icon}>📴</Text>
        <ThemedText type="title" style={styles.title}>
          You&apos;re offline
        </ThemedText>
        <ThemedText style={styles.body}>
          We haven&apos;t saved this group on this device yet. Reconnect to look it up.
        </ThemedText>
        <TouchableOpacity
          testID="group-detail-retry"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={() => void refresh()}
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>Try again</Text>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  // ─── Generic error ──────────────────────────────────────────────────────
  if (!group && error) {
    return (
      <ThemedView style={styles.center} testID="group-detail-error">
        <ThemedText style={styles.errorText}>{formatGroupError(error, 'Could not load this group.')}</ThemedText>
        <TouchableOpacity
          testID="group-detail-retry"
          style={[styles.button, { backgroundColor: colors.tint }]}
          onPress={() => void refresh()}
        >
          <Text style={[styles.buttonText, { color: colors.background }]}>Try again</Text>
        </TouchableOpacity>
      </ThemedView>
    );
  }

  if (!group) {
    return <ThemedView style={styles.center} />;
  }

  const isAdmin = group.myRole === 'ADMIN';

  const inviteCodeBox =
    isAdmin && group.code ? (
      <View style={[styles.codeBox, { borderColor: colors.icon + '33' }]}>
        <View style={styles.codeRow}>
          <ThemedText style={styles.codeLabel}>Invite code</ThemedText>
          <ThemedText testID="group-detail-code" style={[styles.codeValue, { color: colors.tint }]}>
            {group.code}
          </ThemedText>
        </View>
        <View style={styles.inlineActions}>
          <TouchableOpacity
            testID="group-detail-share-code"
            style={styles.tapTarget}
            onPress={() => void handleShareCode(group.code as string, group.name)}
          >
            <Text style={[styles.linkText, { color: colors.tint }]}>Share / copy code</Text>
          </TouchableOpacity>
          <TouchableOpacity
            testID="group-detail-regenerate"
            style={styles.tapTarget}
            onPress={handleRegenerate}
            disabled={pendingAction === 'regenerate'}
          >
            {pendingAction === 'regenerate' ? (
              <ActivityIndicator size="small" color={colors.tint} />
            ) : (
              <Text style={[styles.linkText, { color: colors.tint }]}>New code</Text>
            )}
          </TouchableOpacity>
        </View>
        {copyFeedback ? (
          <ThemedText testID="group-detail-copy-feedback" style={styles.subtleText}>
            {copyFeedback}
          </ThemedText>
        ) : null}
      </View>
    ) : null;

  const dangerZone = (
    <View style={[styles.footer, compact && compactStyles.footer, isExpanded && styles.footerInPanel]}>
      <TouchableOpacity
        testID="group-detail-leave"
        style={[styles.button, styles.secondaryDestructiveButton, { borderColor: '#c0392b' }]}
        onPress={handleLeave}
        disabled={leaving}
      >
        {leaving ? (
          <ActivityIndicator size="small" color="#c0392b" />
        ) : (
          <Text style={[styles.buttonText, { color: '#c0392b' }]}>Leave group</Text>
        )}
      </TouchableOpacity>
      {isAdmin ? (
        <TouchableOpacity testID="group-detail-delete" style={styles.button} onPress={handleDelete} disabled={deleting}>
          {deleting ? (
            <ActivityIndicator size="small" color="#c0392b" />
          ) : (
            <Text style={styles.deleteText}>Delete group for everyone</Text>
          )}
        </TouchableOpacity>
      ) : null}
    </View>
  );

  return (
    <KeyboardAvoidingScreen style={[styles.flex, { backgroundColor: colors.background }]} headerShown>
      <View style={[styles.detailRow, isExpanded && styles.detailRowWide]}>
      <FlatList
        testID="group-detail-screen"
        style={isExpanded ? styles.membersColWide : undefined}
        data={group.members}
        keyExtractor={(m) => m.userId}
        keyboardShouldPersistTaps="handled"
        {...scrollProps}
        ListHeaderComponent={
          <View style={[styles.header, compact && compactStyles.header]}>
            {isOffline ? (
              <View testID="group-detail-offline-indicator" style={styles.offlineStrip}>
                <Text style={styles.offlineStripText}>
                  📴 Offline — showing the last version saved on this device.
                </Text>
              </View>
            ) : null}

            {renaming ? (
              <View style={styles.renameBlock}>
                <TextInput
                  testID="group-detail-rename-input"
                  value={renameValue}
                  onChangeText={(v) => {
                    setRenameValue(v);
                    setRenameError(null);
                  }}
                  maxLength={41}
                  autoFocus
                  style={[styles.input, { color: colors.text, borderColor: colors.icon + '55' }]}
                />
                {renameError ? <Text style={styles.errorText}>{renameError}</Text> : null}
                <View style={styles.inlineActions}>
                  <TouchableOpacity
                    testID="group-detail-rename-save"
                    onPress={() => void submitRename()}
                    disabled={renamePending}
                    style={styles.tapTarget}
                  >
                    {renamePending ? (
                      <ActivityIndicator size="small" color={colors.tint} />
                    ) : (
                      <Text style={[styles.linkText, { color: colors.tint }]}>Save</Text>
                    )}
                  </TouchableOpacity>
                  <TouchableOpacity
                    testID="group-detail-rename-cancel"
                    onPress={() => setRenaming(false)}
                    style={styles.tapTarget}
                  >
                    <Text style={[styles.linkText, { color: colors.icon }]}>Cancel</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : (
              <View style={styles.titleRow}>
                <ThemedText testID="group-detail-name" type="title" style={styles.groupName}>
                  {group.name}
                </ThemedText>
                {isAdmin ? (
                  <TouchableOpacity
                    testID="group-detail-rename-start"
                    onPress={startRename}
                    style={styles.tapTarget}
                    accessibilityRole="button"
                    accessibilityLabel="Rename group"
                  >
                    <Text style={[styles.linkText, { color: colors.tint }]}>Rename</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            )}

            <ThemedText testID="group-detail-role" style={[styles.subtleText, { color: colors.icon }]}>
              {isAdmin ? "You're an admin" : "You're a member"} · {group.memberCount} member
              {group.memberCount === 1 ? '' : 's'}
            </ThemedText>

            {!isExpanded ? inviteCodeBox : null}

            {actionError ? (
              <ThemedText testID="group-detail-action-error" style={styles.errorText}>
                {actionError}
              </ThemedText>
            ) : null}

            <ThemedText style={styles.sectionLabel}>Members</ThemedText>
          </View>
        }
        renderItem={({ item: member }) => {
          const isSelf = member.userId === myUserId;
          const busyKey = pendingAction === `role:${member.userId}` || pendingAction === `kick:${member.userId}`;
          return (
            <View
              testID={`group-detail-member-row-${member.userId}`}
              style={[styles.memberRow, { borderColor: colors.icon + '22' }]}
            >
              <View style={styles.memberInfo}>
                <ThemedText testID={`group-detail-member-name-${member.userId}`} style={styles.memberName}>
                  {member.username ?? 'Unnamed member'}
                  {isSelf ? ' (You)' : ''}
                </ThemedText>
                <ThemedText
                  testID={`group-detail-member-role-${member.userId}`}
                  style={[styles.subtleText, { color: colors.icon }]}
                >
                  {member.role === 'ADMIN' ? 'Admin' : 'Member'}
                </ThemedText>
              </View>
              {isAdmin && !isSelf ? (
                <View style={styles.memberActions}>
                  {busyKey ? (
                    <ActivityIndicator size="small" color={colors.tint} />
                  ) : (
                    <>
                      {member.role === 'MEMBER' ? (
                        <TouchableOpacity
                          testID={`group-detail-make-admin-${member.userId}`}
                          style={styles.tapTarget}
                          accessibilityRole="button"
                          accessibilityLabel={`Make ${member.username ?? 'this member'} an admin`}
                          onPress={() => handleMakeAdmin(member)}
                        >
                          <Text style={[styles.linkText, { color: colors.tint }]}>Make admin</Text>
                        </TouchableOpacity>
                      ) : (
                        <TouchableOpacity
                          testID={`group-detail-remove-admin-${member.userId}`}
                          style={styles.tapTarget}
                          accessibilityRole="button"
                          accessibilityLabel={`Remove admin rights from ${member.username ?? 'this member'}`}
                          onPress={() => handleRemoveAdmin(member)}
                        >
                          <Text style={[styles.linkText, { color: colors.tint }]}>Remove admin</Text>
                        </TouchableOpacity>
                      )}
                      <TouchableOpacity
                        testID={`group-detail-kick-${member.userId}`}
                        style={styles.tapTarget}
                        accessibilityRole="button"
                        accessibilityLabel={`Remove ${member.username ?? 'this member'} from the group`}
                        onPress={() => handleKick(member)}
                      >
                        <Text style={styles.deleteText}>Remove</Text>
                      </TouchableOpacity>
                    </>
                  )}
                </View>
              ) : null}
            </View>
          );
        }}
        ListFooterComponent={!isExpanded ? dangerZone : undefined}
      />
      {isExpanded ? (
        <View testID="group-detail-admin-panel" style={styles.adminPanel}>
          {inviteCodeBox}
          {dangerZone}
        </View>
      ) : null}
      </View>
    </KeyboardAvoidingScreen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  // TICKET-P9-017 — transparent at compact/medium (same flat layout as
  // before this ticket); `detailRowWide` only applies at `expanded`.
  detailRow: {},
  detailRowWide: { flex: 1, flexDirection: 'row', alignItems: 'stretch' },
  membersColWide: { flex: 2 },
  adminPanel: { flex: 1, paddingHorizontal: 16, paddingTop: 16, gap: 16, maxWidth: 360 },
  footerInPanel: { paddingHorizontal: 0 },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  icon: { fontSize: 48 },
  title: { textAlign: 'center' },
  body: { fontSize: 14, opacity: 0.75, lineHeight: 20, textAlign: 'center' },
  errorText: { color: '#e05c5c', fontSize: 13 },
  header: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8, gap: 10 },
  footer: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 40, gap: 10 },
  titleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  groupName: { flexShrink: 1 },
  subtleText: { fontSize: 13 },
  sectionLabel: { fontSize: 13, fontWeight: '700', opacity: 0.6, marginTop: 6 },
  renameBlock: { gap: 8 },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
  },
  inlineActions: { flexDirection: 'row', gap: 20 },
  tapTarget: { minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'flex-start', paddingVertical: 10 },
  linkText: { fontSize: 14, fontWeight: '600' },
  deleteText: { fontSize: 14, fontWeight: '600', color: '#c0392b' },
  codeBox: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 8 },
  codeRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  codeLabel: { fontSize: 13, opacity: 0.7 },
  codeValue: { fontSize: 20, fontWeight: '800', letterSpacing: 2 },
  offlineStrip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#f0c04022',
  },
  offlineStripText: { fontSize: 13, color: '#a5761b', fontWeight: '500' },
  memberRow: {
    // Wraps the actions below the name when both don't fit.
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    marginHorizontal: 16,
    marginBottom: 8,
    minHeight: 44,
    gap: 10,
  },
  memberInfo: { flexGrow: 1, flexShrink: 1, flexBasis: 150, gap: 2 },
  memberName: { fontSize: 15, fontWeight: '600' },
  memberActions: { flexDirection: 'row', gap: 24, alignItems: 'center' },
  button: {
    alignSelf: 'stretch',
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
    minHeight: 44,
    justifyContent: 'center',
  },
  secondaryDestructiveButton: { borderWidth: 1 },
  buttonText: { fontSize: 16, fontWeight: '700' },
});

const compactStyles = StyleSheet.create({
  header: { paddingTop: 10, gap: 8 },
  footer: { paddingTop: 8, paddingBottom: 24, gap: 8 },
});

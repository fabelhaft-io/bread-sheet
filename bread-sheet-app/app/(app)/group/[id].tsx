import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { CenteredColumn } from '@/components/responsive/centered-column';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { KeyboardAvoidingScreen } from '@/components/keyboard-avoiding-screen';
import { GroupMembers, GroupTitle } from '@/components/groups/group-members';
import { GroupActivity } from '@/components/groups/group-activity';
import { GroupSharing } from '@/components/groups/group-sharing';
import { Colors } from '@/constants/theme';
import { formatGroupError, isNotGroupMemberAnymore } from '@/features/groups/errors';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useGroupDetail } from '@/hooks/use-group-detail';
import { GRID_CONTENT_MAX_WIDTH } from '@/hooks/use-window-class';
import { invalidateMyGroups } from '@/hooks/use-my-groups';
import { useOutbox } from '@/hooks/use-outbox';
import { dropGroupFromCaches } from '@/lib/offline/caches';

const sections = [
  { value: 'activity', label: 'Activity', testID: 'group-tab-activity' },
  { value: 'members', label: 'Members', testID: 'group-tab-members' },
  { value: 'sharing', label: 'My sharing', testID: 'group-tab-sharing' },
] as const;
type Section = typeof sections[number]['value'];

export default function GroupDetailScreen() {
  const { id, section } = useLocalSearchParams<{ id: string; section?: string }>();
  return <GroupPage key={id} id={typeof id === 'string' ? id : null} initial={section === 'sharing' ? 'sharing' : 'activity'} />;
}

function GroupPage({ id, initial }: { id: string | null; initial: Section }) {
  const router = useRouter();
  const colors = Colors[useColorScheme() ?? 'light'];
  const [section, select] = useState<Section>(initial);
  const [lostMembership, setLostMembership] = useState(false);
  const { group, isLoading, isOffline, error, refresh, reseed } = useGroupDetail(id);
  const { reportOffline } = useOutbox();
  const gone = lostMembership || isNotGroupMemberAnymore(error);
  useEffect(() => {
    if (!id || !gone) return;
    invalidateMyGroups();
    void dropGroupFromCaches(id);
  }, [id, gone]);
  useEffect(() => {
    const reporter = `group-${id}`;
    reportOffline(reporter, isOffline, refresh);
    return () => reportOffline(reporter, false);
  }, [id, isOffline, refresh, reportOffline]);

  const onMembershipLost = () => setLostMembership(true);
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
  if (gone) {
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

  return (
    <ThemedView style={{ flex: 1 }}>
      <KeyboardAvoidingScreen headerShown style={{ flex: 1 }}>
        <CenteredColumn maxWidth={GRID_CONTENT_MAX_WIDTH} style={{ flex: 1 }}>
          <View style={styles.tabs}>
            <GroupTitle group={group} refresh={refresh} />
            <SegmentedControl options={[...sections]} value={section} onChange={select}
              tint={colors.tint} iconColor={colors.icon} backgroundColor={colors.icon + '12'} />
          </View>
          {section === 'activity' && <GroupActivity id={group.id} openSharing={() => select('sharing')} onMembershipLost={onMembershipLost} />}
          {section === 'members' && <GroupMembers group={group} isOffline={isOffline} refresh={refresh} />}
          {section === 'sharing' && <GroupSharing group={group} onMembershipLost={onMembershipLost} onSettingsSaved={reseed} />}
        </CenteredColumn>
      </KeyboardAvoidingScreen>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  tabs: { padding: 16, gap: 12 },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 12,
  },
  icon: { fontSize: 48 },
  errorText: { color: "#e05c5c", fontSize: 13 },
  title: { textAlign: 'center' },
  body: { fontSize: 14, opacity: 0.75, lineHeight: 20, textAlign: 'center' },
  button: {
    alignSelf: 'stretch',
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
    minHeight: 44,
    justifyContent: 'center',
  },
  buttonText: { fontSize: 16, fontWeight: '700' },
});

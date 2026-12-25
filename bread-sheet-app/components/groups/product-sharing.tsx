import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSheetDialogStyle } from '@/components/responsive/sheet-dialog';
import { ThemedText } from '@/components/themed-text';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import type { useProductSharing } from '@/hooks/use-product-sharing';
import { SharingButton, SharingSwitch } from './sharing-controls';

export function ProductSharing({ sharing, submitting }: { sharing: ReturnType<typeof useProductSharing>; submitting: boolean }) {
  const { groups, selectedIds, change, existing, error, busy } = sharing;
  const dialog = useSheetDialogStyle();
  const colors = Colors[useColorScheme() ?? 'light'];
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  if (!groups.length) return error ? <ThemedText accessibilityRole="alert">{error}</ThemedText> : null;
  const names = groups.filter((group) => selectedIds.includes(group.id)).map((group) => group.name);
  const label = names.length ? `${existing ? 'Shared with' : 'Will be shared with'}: ${names.join(', ')}` : 'Not shared with a group';

  return (
    <>
      <SharingButton onPress={() => setOpen(true)} disabled={submitting}>{label}</SharingButton>
      {!open && error && <ThemedText accessibilityRole="alert">{error}</ThemedText>}
      <Modal visible={open} transparent animationType="fade" onRequestClose={close}>
        <View style={[styles.backdrop, dialog.backdrop]}>
          <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={close} />
          <View accessibilityViewIsModal style={[styles.sheet, { backgroundColor: colors.background }, dialog.sheet]}>
            <ThemedText type="subtitle">Share with groups</ThemedText>
            <ThemedText>A group sees a rating only if you share it there.</ThemedText>
            <ScrollView style={{ flexGrow: 0, flexShrink: 1 }}>
              {groups.map((group) => <SharingSwitch key={group.id} label={group.name}
                accessibilityLabel={`Share with ${group.name}`} disabled={busy || submitting}
                value={selectedIds.includes(group.id)} onChange={(shared) => void change(group.id, shared)} />)}
            </ScrollView>
            {error && <ThemedText accessibilityRole="alert">{error}</ThemedText>}
            <SharingButton onPress={close}>Done</SharingButton>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: '#0008' },
  sheet: { maxHeight: '80%', padding: 20, paddingBottom: 32, borderTopLeftRadius: 20, borderTopRightRadius: 20, gap: 8 },
});

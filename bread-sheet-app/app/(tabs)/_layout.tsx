import { Tabs } from 'expo-router';
import React from 'react';

import { HapticTab } from '@/components/haptic-tab';
import { IconSymbol } from '@/components/ui/icon-symbol';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useSession } from '@/hooks/use-session';
import { useWindowClass } from '@/hooks/use-window-class';
import { View, StyleSheet } from 'react-native';

export default function TabLayout() {
  const colorScheme = useColorScheme() ?? 'light';
  const { isAnonymous } = useSession();
  // TICKET-P9-017 — a side rail replaces the bottom tab bar from `medium` up.
  // The installed expo-router version bundles its own fork of
  // `@react-navigation/bottom-tabs` with a `tabBarPosition` option built in
  // (`node_modules/expo-router/build/react-navigation/bottom-tabs` — not a
  // separate dependency, and not hand-rolled here): 'left'/'right' flip the
  // tab bar to a vertical rail beside the screen content instead of writing a
  // custom rail component. This is a pure `screenOptions` change — the same
  // `Tabs`/`Tabs.Screen` tree renders regardless of window class, so
  // unfolding or resizing mid-navigation never remounts a tab's screen.
  //
  // Left at its defaults, `tabBarPosition: 'left'` renders a full Material
  // "navigation drawer" — `getDefaultSidebarWidth()` hardcodes 360dp (the M3
  // permanent-drawer spec width), discovered by measuring the rendered rail
  // in a browser, not from a doc comment — which ate more than 40% of an
  // 841dp window and was the actual cause of the Home grid rendering one
  // column instead of two at `expanded` (the grid had correctly measured
  // its *own* available width; that width was just wrong). `tabBarVariant:
  // 'material'` + `tabBarLabelPosition: 'below-icon'` is the fork's own
  // compact "navigation rail" shape (icon over a short label, ~80dp) instead
  // — `below-icon` throws for the default 'uikit' variant at left/right, so
  // the two options are set together, and only while the rail itself is
  // showing (compact's bottom bar keeps every default untouched).
  const { useSideRail } = useWindowClass();
  const tabBarPosition = useSideRail ? 'left' : 'bottom';

  return (
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: Colors[colorScheme].tint,
        headerShown: false,
        tabBarButton: HapticTab,
        tabBarPosition,
        ...(useSideRail ? { tabBarVariant: 'material', tabBarLabelPosition: 'below-icon' } : null),
      }}>
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarIcon: ({ color }) => <IconSymbol size={28} name="house.fill" color={color} />,
        }}
      />
      <Tabs.Screen
        name="groups"
        options={{
          title: 'Groups',
          tabBarIcon: ({ color }) => <IconSymbol size={28} name="person.3.fill" color={color} />,
        }}
      />
      <Tabs.Screen
        name="scan"
        options={{
          title: 'Scan',
          tabBarIcon: ({ color }) => <IconSymbol size={28} name="barcode.viewfinder" color={color} />,
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: 'Profile',
          headerShown: true,
          tabBarIcon: ({ color }) => (
            <View>
              <IconSymbol size={28} name="person.fill" color={color} />
              {isAnonymous && <View style={styles.badge} />}
            </View>
          ),
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  badge: {
    position: 'absolute',
    top: 0,
    right: -2,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#FF9500',
  },
});

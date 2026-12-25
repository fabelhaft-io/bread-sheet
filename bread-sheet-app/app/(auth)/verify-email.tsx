import { CenteredColumn } from '@/components/responsive/centered-column';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { StyleSheet, TouchableOpacity } from 'react-native';

export default function VerifyEmailScreen() {
  const colorScheme = useColorScheme() ?? 'light';
  const tint = Colors[colorScheme].tint;
  const bg = Colors[colorScheme].background;
  const router = useRouter();
  const { email } = useLocalSearchParams<{ email: string }>();

  return (
    <ThemedView style={styles.container}>
      <CenteredColumn style={styles.formGap}>
      <ThemedText style={styles.icon}>📬</ThemedText>
      <ThemedText type="title" style={styles.title}>Check your inbox</ThemedText>
      <ThemedText style={styles.body}>
        We sent a verification link to{'\n'}
        <ThemedText style={styles.email}>{email}</ThemedText>
      </ThemedText>
      <ThemedText style={styles.hint}>
        Click the link in the email to activate your account. It may take a minute to arrive.
      </ThemedText>

      <TouchableOpacity
        style={[styles.button, { backgroundColor: tint }]}
        onPress={() => router.replace('/(auth)/login')}
      >
        <ThemedText style={[styles.buttonText, { color: bg }]}>Back to Sign In</ThemedText>
      </TouchableOpacity>
      </CenteredColumn>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
  },
  // Moved off `container` (TICKET-P9-017) — see auth/login.tsx.
  formGap: {
    gap: 16,
  },
  icon: {
    fontSize: 56,
    marginBottom: 8,
  },
  title: {
    textAlign: 'center',
  },
  body: {
    textAlign: 'center',
    lineHeight: 24,
    opacity: 0.8,
  },
  email: {
    fontWeight: '600',
    opacity: 1,
  },
  hint: {
    textAlign: 'center',
    opacity: 0.5,
    fontSize: 14,
    lineHeight: 20,
  },
  button: {
    marginTop: 8,
    borderRadius: 8,
    paddingVertical: 14,
    paddingHorizontal: 32,
    alignItems: 'center',
    alignSelf: 'stretch',
  },
  buttonText: {
    fontWeight: '600',
    fontSize: 16,
  },
});

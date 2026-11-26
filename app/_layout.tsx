import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppText } from '@/components/AppText';
import { RecoveryScreen } from '@/components/RecoveryScreen';
import { LocalDatabaseProvider } from '@/db/LocalDatabaseProvider';
import { AuthProvider, useAuth } from '@/features/auth/AuthProvider';
import { AuthScreen } from '@/features/auth/AuthScreen';
import { LegacyDataGate } from '@/features/auth/LegacyDataGate';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import '@/services/initial-sync/development';
import { IncrementalSyncProvider } from '@/services/incremental-sync/IncrementalSyncProvider';
import { colors, spacing } from '@/theme/tokens';
import { motion } from '@/utils/animations';

import type { ErrorBoundaryProps } from 'expo-router';

const navigationTheme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    primary: colors.primary,
    background: colors.screenBackground,
    card: colors.surface,
    text: colors.text,
    border: colors.border,
    notification: colors.primary,
  },
};

export function ErrorBoundary({ retry }: ErrorBoundaryProps) {
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <RecoveryScreen title="Vamos tentar de novo" description="Não foi possível abrir esta tela ou seus dados locais. Tente novamente. Se continuar, feche e reabra o aplicativo e confira se ele está atualizado. Seus dados não serão apagados." onRetry={retry} />
    </SafeAreaProvider>
  );
}

export default function RootLayout() {
  const reducedMotion = useReducedMotion();
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <ThemeProvider value={navigationTheme}>
        <AuthProvider>
          <AuthenticatedRoutes reducedMotion={reducedMotion} />
        </AuthProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function AuthenticatedRoutes({ reducedMotion }: { reducedMotion: boolean }) {
  const { state } = useAuth();
  if (state.status === 'restoring') {
    return (
      <View style={styles.loading}>
        <ActivityIndicator color={colors.primary} />
        <AppText tone="secondary">Restaurando sua sessão…</AppText>
      </View>
    );
  }
  if (state.status !== 'signed-in') return <AuthScreen />;
  return (
    <LocalDatabaseProvider>
      <LegacyDataGate>
        <IncrementalSyncProvider>
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: colors.screenBackground },
              animation: reducedMotion ? 'none' : 'simple_push',
              animationDuration: motion.screen,
              animationMatchesGesture: true,
              gestureEnabled: true,
            }}
          >
            <Stack.Screen name="(tabs)" />
            <Stack.Screen name="workout-preview" />
            <Stack.Screen name="exercises/index" />
            <Stack.Screen name="exercises/new" />
            <Stack.Screen name="exercises/[id]" />
            <Stack.Screen name="workout/new" />
            <Stack.Screen name="workout/[id]/index" />
            <Stack.Screen name="workout/[id]/edit" />
            <Stack.Screen name="session/[id]" />
            <Stack.Screen name="session/[id]/exercise/[exerciseId]" />
            <Stack.Screen
              name="session/[id]/summary"
              options={{
                animation: reducedMotion ? 'none' : 'fade_from_bottom',
                animationDuration: motion.screen,
              }}
            />
            <Stack.Screen name="history/[id]" />
            <Stack.Screen name="stats" />
            <Stack.Screen name="stats/summary" />
          </Stack>
        </IncrementalSyncProvider>
      </LegacyDataGate>
    </LocalDatabaseProvider>
  );
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.lg,
    backgroundColor: colors.screenBackground,
  },
});

import { Feather, MaterialCommunityIcons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import * as Haptics from 'expo-haptics';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { useBridge, type BridgeStatus } from '@/context/BridgeContext';

const icon = require('../assets/images/icon.png');

function statusCopy(status: BridgeStatus) {
  switch (status) {
    case 'online':
      return { label: 'Połączono', colorKey: 'primary' as const, icon: 'check-circle' as const };
    case 'connecting':
      return { label: 'Łączenie', colorKey: 'accent' as const, icon: 'loader' as const };
    case 'offline':
      return { label: 'Offline', colorKey: 'destructive' as const, icon: 'wifi-off' as const };
    case 'error':
      return { label: 'Błąd', colorKey: 'destructive' as const, icon: 'alert-circle' as const };
    default:
      return { label: 'Nie skonfigurowano', colorKey: 'mutedForeground' as const, icon: 'minus-circle' as const };
  }
}

function formatTime(value: string | null) {
  if (!value) return 'Jeszcze nie wysłano';
  return new Intl.DateTimeFormat('pl-PL', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(value));
}

function CapabilityRow({ name, colors }: { name: string; colors: ReturnType<typeof useColors> }) {
  return (
    <View style={styles.capabilityRow}>
      <View style={[styles.capabilityDot, { backgroundColor: colors.primary }]} />
      <Text style={[styles.capabilityName, { color: colors.foreground }]}>{name}</Text>
      <Feather name="shield" size={14} color={colors.mutedForeground} />
    </View>
  );
}

export default function AndroidBridgeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { state, register, syncNow, forgetDevice } = useBridge();
  const [draftUrl, setDraftUrl] = useState<string | null>(null);
  const [draftName, setDraftName] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  const showForm = !state.deviceId || editing;
  const urlValue = draftUrl ?? state.serverUrl;
  const nameValue = draftName ?? state.deviceName;
  const status = statusCopy(state.status);
  const statusColor = colors[status.colorKey];

  async function submit() {
    setValidationError(null);
    if (!urlValue.trim()) {
      setValidationError('Podaj adres serwera.');
      return;
    }
    if (!nameValue.trim()) {
      setValidationError('Podaj nazwę urządzenia.');
      return;
    }
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      await register(urlValue, nameValue);
      setEditing(false);
      setDraftUrl(null);
      setDraftName(null);
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : 'Nie udało się połączyć.');
    }
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <LinearGradient
        colors={[colors.card, colors.background]}
        start={{ x: 0.1, y: 0 }}
        end={{ x: 0.9, y: 0.6 }}
        style={StyleSheet.absoluteFill}
      />
      <ScrollView
        contentContainerStyle={[
          styles.content,
          { paddingTop: insets.top + 18, paddingBottom: insets.bottom + 28 },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={state.busy}
            onRefresh={() => void syncNow()}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.topBar}>
          <Image source={icon} style={styles.appIcon} />
          <View style={styles.topBarCopy}>
            <Text style={[styles.eyebrow, { color: colors.primary }]}>MÓJ AGENT AI</Text>
            <Text style={[styles.title, { color: colors.foreground }]}>Android bridge</Text>
          </View>
          <View style={[styles.androidBadge, { backgroundColor: colors.secondary }]}>
            <MaterialCommunityIcons name="android" size={18} color={colors.primary} />
          </View>
        </View>

        <View style={styles.intro}>
          <Text style={[styles.headline, { color: colors.foreground }]}>
            Prywatna pomoc,{'\n'}
            <Text style={{ color: colors.primary }}>na Twoim urządzeniu.</Text>
          </Text>
          <Text style={[styles.description, { color: colors.mutedForeground }]}>
            Ten klient wykonuje wyłącznie jawnie dozwolone akcje lokalne. Bez chatu, bez śledzenia, bez dostępu do sekretów.
          </Text>
        </View>

        <View style={[styles.statusCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.statusHeader}>
            <View style={styles.statusTitleGroup}>
              <View style={[styles.statusIcon, { backgroundColor: `${statusColor}22` }]}>
                <Feather name={status.icon} size={19} color={statusColor} />
              </View>
              <View>
                <Text style={[styles.cardEyebrow, { color: colors.mutedForeground }]}>STATUS POŁĄCZENIA</Text>
                <Text style={[styles.statusTitle, { color: colors.foreground }]}>{status.label}</Text>
              </View>
            </View>
            {state.deviceId ? (
              <Pressable
                accessibilityLabel="Odłącz urządzenie"
                testID="forget-device"
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  void forgetDevice();
                }}
                style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
              >
                <Feather name="log-out" size={18} color={colors.mutedForeground} />
              </Pressable>
            ) : null}
          </View>

          {showForm ? (
            <View style={styles.form}>
              <View>
                <Text style={[styles.fieldLabel, { color: colors.foreground }]}>Adres serwera</Text>
                <TextInput
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://twoj-serwer.example"
                  placeholderTextColor={colors.mutedForeground}
                  value={urlValue}
                  onChangeText={setDraftUrl}
                  style={[styles.input, { color: colors.foreground, borderColor: colors.input, backgroundColor: colors.background }]}
                  testID="server-url-input"
                />
                <Text style={[styles.fieldHint, { color: colors.mutedForeground }]}>Podaj adres bazowy serwera, bez końcówki /api.</Text>
              </View>
              <View>
                <Text style={[styles.fieldLabel, { color: colors.foreground }]}>Nazwa urządzenia</Text>
                <TextInput
                  autoCapitalize="sentences"
                  placeholder="Mój telefon"
                  placeholderTextColor={colors.mutedForeground}
                  value={nameValue}
                  onChangeText={setDraftName}
                  style={[styles.input, { color: colors.foreground, borderColor: colors.input, backgroundColor: colors.background }]}
                  testID="device-name-input"
                />
              </View>
              {validationError || state.error ? (
                <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}18` }]}>
                  <Feather name="alert-triangle" size={15} color={colors.destructive} />
                  <Text style={[styles.errorText, { color: colors.destructive }]}>{validationError ?? state.error}</Text>
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                testID="connect-device"
                disabled={state.busy}
                onPress={() => void submit()}
                style={({ pressed }) => [
                  styles.primaryButton,
                  { backgroundColor: colors.primary },
                  state.busy && styles.disabled,
                  pressed && styles.pressed,
                ]}
              >
                {state.busy ? (
                  <ActivityIndicator color={colors.primaryForeground} />
                ) : (
                  <>
                    <Text style={[styles.primaryButtonText, { color: colors.primaryForeground }]}>
                      {state.deviceId ? 'Zapisz i połącz' : 'Zarejestruj urządzenie'}
                    </Text>
                    <Feather name="arrow-up-right" size={18} color={colors.primaryForeground} />
                  </>
                )}
              </Pressable>
            </View>
          ) : (
            <View style={styles.connectionDetails}>
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: colors.mutedForeground }]}>SERWER</Text>
                <Text numberOfLines={1} style={[styles.detailValue, { color: colors.foreground }]}>{state.serverUrl}</Text>
              </View>
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: colors.mutedForeground }]}>OSTATNI HEARTBEAT</Text>
                <Text style={[styles.detailValue, { color: colors.foreground }]}>{formatTime(state.lastHeartbeat)}</Text>
              </View>
              {state.error ? (
                <View style={[styles.errorBox, { backgroundColor: `${colors.destructive}18` }]}>
                  <Feather name="alert-triangle" size={15} color={colors.destructive} />
                  <Text style={[styles.errorText, { color: colors.destructive }]}>{state.error}</Text>
                </View>
              ) : null}
              <Pressable
                accessibilityRole="button"
                testID="edit-connection"
                onPress={() => setEditing(true)}
                style={({ pressed }) => [styles.secondaryButton, { borderColor: colors.border }, pressed && styles.pressed]}
              >
                <Feather name="sliders" size={16} color={colors.foreground} />
                <Text style={[styles.secondaryButtonText, { color: colors.foreground }]}>Edytuj połączenie</Text>
              </Pressable>
            </View>
          )}
        </View>

        <View style={styles.section}>
          <View style={styles.sectionHeading}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Capabilities</Text>
            <View style={[styles.countPill, { backgroundColor: colors.secondary }]}>
              <Text style={[styles.countText, { color: colors.primary }]}>{state.capabilities.length}</Text>
            </View>
          </View>
          <View style={[styles.capabilityCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {state.capabilities.map((capability) => (
              <CapabilityRow key={capability} name={capability} colors={colors} />
            ))}
          </View>
          <Text style={[styles.privacyNote, { color: colors.mutedForeground }]}>
            Uprawnienia są reklamowane dopiero po lokalnej weryfikacji możliwości telefonu.
          </Text>
        </View>

        <View style={styles.section}>
          <View style={styles.sectionHeading}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>Ostatnia akcja</Text>
            <Feather name="activity" size={17} color={colors.mutedForeground} />
          </View>
          <View style={[styles.actionCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {state.lastAction ? (
              <>
                <View style={styles.actionTopline}>
                  <View style={[styles.actionStatusDot, { backgroundColor: state.lastAction.status === 'COMPLETED' ? colors.primary : colors.destructive }]} />
                  <Text style={[styles.actionCapability, { color: colors.foreground }]}>{state.lastAction.capability}</Text>
                  <Text style={[styles.actionTime, { color: colors.mutedForeground }]}>{formatTime(state.lastAction.at)}</Text>
                </View>
                <Text style={[styles.actionDetail, { color: colors.mutedForeground }]}>{state.lastAction.detail}</Text>
              </>
            ) : (
              <View style={styles.emptyAction}>
                <View style={[styles.emptyIcon, { backgroundColor: colors.secondary }]}>
                  <Feather name="inbox" size={18} color={colors.mutedForeground} />
                </View>
                <View style={styles.emptyCopy}>
                  <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Kolejka jest pusta</Text>
                  <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>Klient czeka na akcję od orchestratora.</Text>
                </View>
              </View>
            )}
          </View>
        </View>

        <View style={styles.footer}>
          <Feather name="lock" size={13} color={colors.mutedForeground} />
          <Text style={[styles.footerText, { color: colors.mutedForeground }]}>Token urządzenia jest przechowywany w Android Keystore.</Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: 20 },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  appIcon: { width: 45, height: 45, borderRadius: 14 },
  topBarCopy: { flex: 1 },
  eyebrow: { fontFamily: 'Inter_700Bold', fontSize: 11, letterSpacing: 1.5 },
  title: { fontFamily: 'Inter_700Bold', fontSize: 18, marginTop: 2 },
  androidBadge: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  intro: { marginTop: 32, marginBottom: 25 },
  headline: { fontFamily: 'Inter_700Bold', fontSize: 32, lineHeight: 37, letterSpacing: -0.7 },
  description: { fontFamily: 'Inter_400Regular', fontSize: 14, lineHeight: 21, marginTop: 13, maxWidth: 350 },
  statusCard: { borderWidth: 1, borderRadius: 20, padding: 17 },
  statusHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  statusTitleGroup: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  statusIcon: { width: 38, height: 38, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
  cardEyebrow: { fontFamily: 'Inter_700Bold', fontSize: 9, letterSpacing: 1.1 },
  statusTitle: { fontFamily: 'Inter_700Bold', fontSize: 17, marginTop: 3 },
  iconButton: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  form: { marginTop: 21, gap: 17 },
  fieldLabel: { fontFamily: 'Inter_600SemiBold', fontSize: 13, marginBottom: 8 },
  input: { borderWidth: 1, borderRadius: 12, minHeight: 48, paddingHorizontal: 13, fontFamily: 'Inter_400Regular', fontSize: 14 },
  fieldHint: { fontFamily: 'Inter_400Regular', fontSize: 11, marginTop: 7 },
  errorBox: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, borderRadius: 11, padding: 11 },
  errorText: { flex: 1, fontFamily: 'Inter_500Medium', fontSize: 12, lineHeight: 17 },
  primaryButton: { minHeight: 49, borderRadius: 13, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 16 },
  primaryButtonText: { fontFamily: 'Inter_700Bold', fontSize: 14 },
  connectionDetails: { marginTop: 21, gap: 14 },
  detailRow: { gap: 4 },
  detailLabel: { fontFamily: 'Inter_700Bold', fontSize: 9, letterSpacing: 1.1 },
  detailValue: { fontFamily: 'Inter_500Medium', fontSize: 13 },
  secondaryButton: { minHeight: 43, borderWidth: 1, borderRadius: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  secondaryButtonText: { fontFamily: 'Inter_600SemiBold', fontSize: 13 },
  section: { marginTop: 28 },
  sectionHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 11 },
  sectionTitle: { fontFamily: 'Inter_700Bold', fontSize: 16 },
  countPill: { minWidth: 26, height: 23, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  countText: { fontFamily: 'Inter_700Bold', fontSize: 11 },
  capabilityCard: { borderWidth: 1, borderRadius: 16, paddingVertical: 5, paddingHorizontal: 14 },
  capabilityRow: { flexDirection: 'row', alignItems: 'center', minHeight: 45, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: 'rgba(128,128,128,0.18)', gap: 10 },
  capabilityDot: { width: 7, height: 7, borderRadius: 4 },
  capabilityName: { flex: 1, fontFamily: 'Inter_500Medium', fontSize: 13 },
  privacyNote: { fontFamily: 'Inter_400Regular', fontSize: 11, lineHeight: 16, marginTop: 8, paddingHorizontal: 2 },
  actionCard: { borderWidth: 1, borderRadius: 16, padding: 15 },
  actionTopline: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  actionStatusDot: { width: 7, height: 7, borderRadius: 4 },
  actionCapability: { flex: 1, fontFamily: 'Inter_600SemiBold', fontSize: 12 },
  actionTime: { fontFamily: 'Inter_400Regular', fontSize: 11 },
  actionDetail: { fontFamily: 'Inter_400Regular', fontSize: 12, lineHeight: 18, marginTop: 10, paddingLeft: 15 },
  emptyAction: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  emptyIcon: { width: 37, height: 37, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  emptyCopy: { flex: 1 },
  emptyTitle: { fontFamily: 'Inter_600SemiBold', fontSize: 13 },
  emptyText: { fontFamily: 'Inter_400Regular', fontSize: 11, lineHeight: 16, marginTop: 3 },
  footer: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 28 },
  footerText: { fontFamily: 'Inter_400Regular', fontSize: 10 },
  pressed: { opacity: 0.76 },
  disabled: { opacity: 0.62 },
});
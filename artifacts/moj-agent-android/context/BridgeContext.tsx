import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import * as Device from 'expo-device';
import * as SecureStore from 'expo-secure-store';
import * as Haptics from 'expo-haptics';
import { setBaseUrl } from '@workspace/api-client-react';
import {
  claimLocalAction,
  completeLocalAction,
  heartbeatLocalDevice,
  registerLocalDevice,
} from '@workspace/api-client-react';
import type {
  LocalActionClaim,
  LocalCapability,
} from '@workspace/api-client-react';
import { Platform, ToastAndroid } from 'react-native';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export const BRIDGE_TOKEN_KEY = 'moj-agent-android.bridge-token';

const CONFIG_KEY = 'moj-agent-android.bridge-config';
const POLL_INTERVAL_MS = 15_000;
const defaultServerUrl = process.env.EXPO_PUBLIC_DOMAIN
  ? `https://${process.env.EXPO_PUBLIC_DOMAIN}`
  : '';

export async function readBridgeToken() {
  return Platform.OS === 'web'
    ? AsyncStorage.getItem(BRIDGE_TOKEN_KEY)
    : SecureStore.getItemAsync(BRIDGE_TOKEN_KEY);
}

async function saveBridgeToken(token: string) {
  if (Platform.OS === 'web') {
    await AsyncStorage.setItem(BRIDGE_TOKEN_KEY, token);
  } else {
    await SecureStore.setItemAsync(BRIDGE_TOKEN_KEY, token);
  }
}

async function deleteBridgeToken() {
  if (Platform.OS === 'web') {
    await AsyncStorage.removeItem(BRIDGE_TOKEN_KEY);
  } else {
    await SecureStore.deleteItemAsync(BRIDGE_TOKEN_KEY);
  }
}

export type BridgeStatus =
  | 'not_configured'
  | 'connecting'
  | 'online'
  | 'offline'
  | 'error';

export interface LastAction {
  capability: string;
  status: 'COMPLETED' | 'FAILED';
  at: string;
  detail: string;
}

interface PersistedConfig {
  serverUrl: string;
  deviceName: string;
  deviceId: string;
  capabilities: LocalCapability[];
}

export interface BridgeState {
  ready: boolean;
  serverUrl: string;
  deviceName: string;
  deviceId: string | null;
  status: BridgeStatus;
  lastHeartbeat: string | null;
  capabilities: LocalCapability[];
  lastAction: LastAction | null;
  error: string | null;
  busy: boolean;
}

interface BridgeContextValue {
  state: BridgeState;
  register: (serverUrl: string, deviceName: string) => Promise<void>;
  syncNow: () => Promise<void>;
  forgetDevice: () => Promise<void>;
}

const BridgeContext = createContext<BridgeContextValue | null>(null);

function getAdvertisedCapabilities(): LocalCapability[] {
  const capabilities: LocalCapability[] = ['local.system_info'];
  if (Platform.OS === 'android') capabilities.push('local.notification');
  return capabilities;
}

function normalizeServerUrl(value: string) {
  const parsed = new URL(value.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must use http:// or https://');
  }
  const normalized = parsed.toString().replace(/\/+$/, '');
  return normalized.endsWith('/api')
    ? normalized.slice(0, -4).replace(/\/+$/, '')
    : normalized;
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Bridge request failed';
}

async function collectSystemInfo() {
  return {
    platform: 'android',
    androidVersion: Device.osVersion ?? 'unknown',
    model: Device.modelName ?? 'unknown',
    architecture: Device.supportedCpuArchitectures?.join(', ') ?? 'unknown',
    appVersion: Application.nativeApplicationVersion ?? 'unknown',
  };
}

async function executeClaim(action: LocalActionClaim) {
  switch (action.capability) {
    case 'local.system_info':
      return collectSystemInfo();
    case 'local.notification': {
      if (Platform.OS !== 'android') {
        throw new Error('local.notification is available only on Android');
      }
      const title =
        typeof action.input.title === 'string' ? action.input.title : 'Mój Agent AI';
      const message =
        typeof action.input.message === 'string'
          ? action.input.message
          : 'Nowa akcja lokalna';
      ToastAndroid.show(`${title}: ${message}`, ToastAndroid.LONG);
      return { delivered: true, presentation: 'android_toast' };
    }
    default:
      throw new Error(`Capability is not supported by this Android client: ${action.capability}`);
  }
}

export function BridgeProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<BridgeState>({
    ready: false,
    serverUrl: defaultServerUrl,
    deviceName: 'Mój telefon',
    deviceId: null,
    status: 'not_configured',
    lastHeartbeat: null,
    capabilities: getAdvertisedCapabilities(),
    lastAction: null,
    error: null,
    busy: false,
  });
  const pollInFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      AsyncStorage.getItem(CONFIG_KEY),
      readBridgeToken(),
    ])
      .then(([rawConfig, token]) => {
        if (cancelled) return;
        if (!rawConfig || !token) {
          setState((current) => ({ ...current, ready: true }));
          return;
        }
        try {
          const config = JSON.parse(rawConfig) as PersistedConfig;
          setBaseUrl(config.serverUrl);
          setState((current) => ({
            ...current,
            ready: true,
            serverUrl: config.serverUrl,
            deviceName: config.deviceName,
            deviceId: config.deviceId,
            capabilities: config.capabilities,
            status: 'connecting',
          }));
        } catch {
          setState((current) => ({
            ...current,
            ready: true,
            error: 'Saved bridge configuration is invalid',
          }));
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setState((current) => ({
            ...current,
            ready: true,
            status: 'error',
            error: getErrorMessage(error),
          }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const syncNow = useCallback(async () => {
    if (!state.ready || !state.deviceId || pollInFlight.current) return;
    pollInFlight.current = true;
    setState((current) => ({
      ...current,
      status: 'connecting',
      busy: true,
      error: null,
    }));
    try {
      const heartbeat = await heartbeatLocalDevice(state.deviceId, {
        platform: 'android',
        capabilities: state.capabilities,
      });
      const next = await claimLocalAction(state.deviceId);
      let lastAction: LastAction | null = null;
      if (next.action) {
        try {
          const result = await executeClaim(next.action);
          await completeLocalAction(state.deviceId, next.action.actionId, {
            claimToken: next.action.claimToken,
            status: 'COMPLETED',
            result: result as Record<string, unknown>,
          });
          lastAction = {
            capability: next.action.capability,
            status: 'COMPLETED',
            at: new Date().toISOString(),
            detail:
              next.action.capability === 'local.system_info'
                ? 'Bezpieczne dane urządzenia przekazane do Evidence'
                : 'Akcja wykonana na urządzeniu',
          };
        } catch (error) {
          const message = getErrorMessage(error);
          await completeLocalAction(state.deviceId, next.action.actionId, {
            claimToken: next.action.claimToken,
            status: 'FAILED',
            error: message,
          });
          lastAction = {
            capability: next.action.capability,
            status: 'FAILED',
            at: new Date().toISOString(),
            detail: message,
          };
        }
      }
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setState((current) => ({
        ...current,
        status: 'online',
        lastHeartbeat: heartbeat.lastSeenAt ?? new Date().toISOString(),
        lastAction: lastAction ?? current.lastAction,
        busy: false,
      }));
    } catch (error) {
      setState((current) => ({
        ...current,
        status: 'offline',
        busy: false,
        error: getErrorMessage(error),
      }));
    } finally {
      pollInFlight.current = false;
    }
  }, [state.capabilities, state.deviceId, state.ready]);

  useEffect(() => {
    if (!state.ready || !state.deviceId) return;
    void syncNow();
    const interval = setInterval(() => void syncNow(), POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [state.deviceId, state.ready, syncNow]);

  const register = useCallback(async (serverUrl: string, deviceName: string) => {
    const normalizedUrl = normalizeServerUrl(serverUrl);
    const normalizedName = deviceName.trim();
    if (!normalizedName) throw new Error('Device name is required');
    const capabilities = getAdvertisedCapabilities();
    setBaseUrl(normalizedUrl);
    setState((current) => ({
      ...current,
      serverUrl: normalizedUrl,
      deviceName: normalizedName,
      status: 'connecting',
      error: null,
      busy: true,
    }));
    try {
      const registration = await registerLocalDevice({
        name: normalizedName,
        platform: 'android',
        capabilities,
        ownerScope: 'anonymous',
      });
      const config: PersistedConfig = {
        serverUrl: normalizedUrl,
        deviceName: normalizedName,
        deviceId: registration.device.deviceId,
        capabilities,
      };
      await saveBridgeToken(registration.token);
      await AsyncStorage.setItem(CONFIG_KEY, JSON.stringify(config));
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setState((current) => ({
        ...current,
        ready: true,
        serverUrl: normalizedUrl,
        deviceName: normalizedName,
        deviceId: registration.device.deviceId,
        capabilities,
        status: 'connecting',
        busy: false,
      }));
    } catch (error) {
      setState((current) => ({
        ...current,
        status: 'error',
        busy: false,
        error: getErrorMessage(error),
      }));
      throw error;
    }
  }, []);

  const forgetDevice = useCallback(async () => {
    await Promise.all([
      deleteBridgeToken(),
      AsyncStorage.removeItem(CONFIG_KEY),
    ]);
    setState((current) => ({
      ...current,
      deviceId: null,
      status: 'not_configured',
      lastHeartbeat: null,
      lastAction: null,
      error: null,
      busy: false,
    }));
  }, []);

  const value = useMemo(
    () => ({ state, register, syncNow, forgetDevice }),
    [forgetDevice, register, state, syncNow],
  );

  return <BridgeContext.Provider value={value}>{children}</BridgeContext.Provider>;
}

export function useBridge() {
  const context = useContext(BridgeContext);
  if (!context) throw new Error('useBridge must be used inside BridgeProvider');
  return context;
}
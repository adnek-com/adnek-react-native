import { Dimensions, Platform } from 'react-native';
import { clip } from './limits';

/** Version of this SDK (kept equal to package.json by a test). */
export const sdkVersion = '0.1.0';

declare const require: (id: string) => unknown;

type OptionalName = 'expo-application' | 'expo-device' | 'react-native-device-info' | 'netinfo';
export type LoadOptional = (name: OptionalName) => unknown;

/**
 * An optional peer dependency, or undefined when it is not installed or its native module is missing (Expo modules
 * throw on import then). Each literal require sits directly in its own `try` block, which Metro treats as an optional
 * dependency (`allowOptionalDependencies`, on by default): a missing package is no bundling error but a runtime throw.
 */
export function loadOptional(name: OptionalName): unknown {
  if (name === 'expo-application') {
    try {
      return require('expo-application');
    } catch {}
  } else if (name === 'expo-device') {
    try {
      return require('expo-device');
    } catch {}
  } else if (name === 'netinfo') {
    try {
      return (require('@react-native-community/netinfo') as { default?: unknown }).default;
    } catch {}
  } else {
    try {
      return (require('react-native-device-info') as { default?: unknown }).default;
    } catch {}
  }
  return undefined;
}

/** What the SDK uses of `@react-native-community/netinfo`. */
export interface NetInfoLike {
  addEventListener(listener: (state: { type?: string; isConnected?: boolean | null }) => void): () => void;
}

/**
 * The wire value of a NetInfo state: `wifi`, `cellular`, `ethernet`, `other` (bluetooth, VPN, …) or `offline`; ""
 * while unknown.
 */
export function networkType(s: { type?: string; isConnected?: boolean | null }): string {
  if (s.type === 'none' || s.isConnected === false) return 'offline';
  if (s.type === 'wifi' || s.type === 'cellular' || s.type === 'ethernet') return s.type;
  return !s.type || s.type === 'unknown' ? '' : 'other';
}

/**
 * What the SDK reports about the app and the device: no identifiers, nothing that fingerprints a device beyond what a
 * browser user agent carries.
 */
export interface AppContext {
  /** Running in Expo Go: its own app id, version and build are never used. */
  expoGo?: boolean;
  appId: string;
  version: string;
  build: string;
  platform: string;
  os: string;
  osVersion: string;
  device: string;
  deviceType: string;
  /** Logical screen size (`390x844`) and locale (`de-DE`). */
  screen: string;
  lang: string;
}

export interface ContextOverrides {
  appId?: string;
  appVersion?: string;
  appBuild?: string;
}

type Fields = Partial<Omit<AppContext, 'screen' | 'lang' | 'expoGo'>>;

/** A trimmed string value; react-native-device-info's `'unknown'` (unsupported platform) counts as empty. */
const str = (v: unknown): string => {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  return s.toLowerCase() === 'unknown' ? '' : s;
};

function fromExpo(load: LoadOptional): Fields {
  const app = load('expo-application') as Record<string, unknown> | undefined;
  const dev = load('expo-device') as Record<string, unknown> | undefined;
  const types = ['', 'mobile', 'tablet', 'desktop', 'tv']; // Device.DeviceType: UNKNOWN, PHONE, TABLET, DESKTOP, TV
  return {
    appId: str(app?.applicationId),
    version: str(app?.nativeApplicationVersion),
    build: str(app?.nativeBuildVersion),
    os: str(dev?.osName),
    osVersion: str(dev?.osVersion),
    device: str(dev?.modelName) || str(dev?.modelId),
    deviceType: types[Number(dev?.deviceType)] ?? '',
  };
}

function fromDeviceInfo(load: LoadOptional): Fields {
  if (Platform.OS === 'web') return {}; // no web implementation: its getters answer 'unknown'
  const d = load('react-native-device-info') as Record<string, () => unknown> | undefined;
  if (!d) return {};
  const call = (f: string): string => {
    try {
      return str(d[f]?.());
    } catch {
      return '';
    }
  };
  const types: Record<string, string> = { Handset: 'mobile', Tablet: 'tablet', Tv: 'tv', Desktop: 'desktop' };
  return {
    appId: call('getBundleId'),
    version: call('getVersion'),
    build: call('getBuildNumber'),
    os: call('getSystemName'),
    osVersion: call('getSystemVersion'),
    device: call('getModel'),
    deviceType: types[call('getDeviceType')] ?? '',
  };
}

/** What react-native itself knows: OS and version, on Android the model, the device type from the idiom or size. */
function fromPlatform(shortest: number | undefined): Fields {
  const c = (Platform.constants ?? {}) as Record<string, unknown>;
  const bySize = shortest === undefined ? '' : shortest >= 600 ? 'tablet' : 'mobile';
  switch (Platform.OS) {
    case 'ios': {
      const p = Platform as { isPad?: boolean; isTV?: boolean };
      return {
        platform: 'ios',
        os: str(c.systemName) || 'iOS',
        osVersion: str(c.osVersion) || str(Platform.Version),
        deviceType: p.isTV ? 'tv' : p.isPad ? 'tablet' : 'mobile',
      };
    }
    case 'android':
      return {
        platform: 'android',
        os: 'Android',
        osVersion: str(c.Release),
        device: str(c.Model),
        deviceType: c.uiMode === 'tv' ? 'tv' : bySize,
      };
    case 'web':
      return { platform: 'web' }; // OS and device come from the browser's user agent
    case 'macos':
    case 'windows':
      return { platform: Platform.OS, os: Platform.OS === 'macos' ? 'macOS' : 'Windows', deviceType: 'desktop' };
    default:
      return {};
  }
}

/**
 * Reads the context: the config overrides, then expo-application + expo-device, then react-native-device-info, then
 * react-native's Platform. Never throws: what cannot be read stays empty.
 */
export function loadContext(overrides: ContextOverrides = {}, load: LoadOptional = loadOptional): AppContext {
  let screen = '';
  let shortest: number | undefined;
  try {
    const s = Dimensions.get('screen');
    const w = Math.round(s.width);
    const h = Math.round(s.height);
    if (w > 0 && h > 0 && w < 100_000 && h < 100_000) {
      screen = `${w}x${h}`;
      shortest = Math.min(w, h);
    }
  } catch {}
  let lang = '';
  try {
    lang = clip(Intl.DateTimeFormat().resolvedOptions().locale, 35);
  } catch {}

  const sources = [fromPlatform(shortest), fromDeviceInfo(load), fromExpo(load)]; // later wins
  const pick = (k: keyof Fields): string => {
    let v = '';
    for (const s of sources) v = s[k] || v;
    return v;
  };
  const web = Platform.OS === 'web' ? str((globalThis as { location?: { host?: unknown } }).location?.host) : '';
  // Expo Go reports its own id (host.exp.Exponent), version and build, never the app's: only the config counts there.
  const expoGo = /^host\.exp\.exponent$/i.test(pick('appId'));
  const native = (k: keyof Fields): string => (expoGo ? '' : pick(k));
  return {
    ...(expoGo ? { expoGo } : {}),
    appId: str(overrides.appId) || native('appId') || web,
    version: str(overrides.appVersion) || native('version'),
    build: str(overrides.appBuild) || native('build'),
    platform: pick('platform'),
    os: pick('os'),
    osVersion: pick('osVersion'),
    device: pick('device'),
    deviceType: pick('deviceType'),
    screen,
    lang,
  };
}

/** The `app` object of every event (empty values left out). */
export function appObject(c: AppContext): Record<string, string> {
  const out: Record<string, string> = {};
  const fields: [string, string, number][] = [
    ['version', c.version, 32],
    ['build', c.build, 32],
    ['platform', c.platform, 32],
    ['os', c.os, 32],
    ['os_version', c.osVersion, 32],
    ['device', c.device, 64],
    ['device_type', c.deviceType, 32],
    ['sdk', `react-native/${sdkVersion}`, 32],
  ];
  for (const [k, v, max] of fields) if (v) out[k] = clip(v, max);
  return out;
}

/**
 * `adnek-react-native/0.1.0 (Android 15; Pixel 8) com.example.app/1.2.0`, printable ASCII only. Always has ` (`: the
 * collector's bot check reads only the part before it.
 */
export function userAgent(c: AppContext): string {
  const a = (s: string) =>
    s
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/[()]/g, '')
      .trim();
  const os = a(`${c.os} ${c.osVersion}`);
  const dev = a(c.device);
  const inner = [os, dev].filter(Boolean).join('; ');
  return `adnek-react-native/${sdkVersion} (${inner || 'unknown'}) ${a(c.appId)}/${a(c.version)}`;
}

import { afterEach, describe, expect, test, vi } from 'vitest';
import { Adnek } from '../src/adnek';
import { type AppContext, appObject, loadContext, loadOptional, userAgent } from '../src/context';
import { AdnekErrorBoundary } from '../src/error-boundary';
import { createNavigationTracker, expoRouterScreen, type NavigationRoute } from '../src/navigation';
import { ctx } from './helpers';
import { Platform } from './mocks/react-native';

afterEach(() => {
  Platform.OS = 'android';
  Platform.constants = { Release: '15', Model: 'Pixel 8', uiMode: 'normal' };
  delete Platform.isPad;
});

describe('app context', () => {
  test('expo-application and expo-device win over react-native-device-info and Platform', () => {
    const c = loadContext({}, (name) =>
      name === 'expo-application'
        ? { applicationId: 'com.example.shop', nativeApplicationVersion: '2.4.1', nativeBuildVersion: '412' }
        : name === 'expo-device'
          ? { osName: 'Android', osVersion: '15', modelName: 'Pixel 8 Pro', deviceType: 2 }
          : { getBundleId: () => 'ignored', getModel: () => 'ignored', getDeviceType: () => 'Handset' },
    );
    expect(c).toMatchObject({
      appId: 'com.example.shop',
      version: '2.4.1',
      build: '412',
      platform: 'android',
      os: 'Android',
      osVersion: '15',
      device: 'Pixel 8 Pro',
      deviceType: 'tablet',
      screen: '411x914',
    });
  });

  test('react-native-device-info without Expo modules; throwing getters stay empty', () => {
    const c = loadContext({}, (name) =>
      name === 'react-native-device-info'
        ? {
            getBundleId: () => 'com.example.bare',
            getVersion: () => '1.0',
            getBuildNumber: () => {
              throw new Error('native module missing');
            },
            getSystemName: () => 'Android',
            getSystemVersion: () => '14',
            getModel: () => 'SM-S918B',
            getDeviceType: () => 'Tv',
          }
        : undefined,
    );
    expect(c).toMatchObject({
      appId: 'com.example.bare',
      version: '1.0',
      build: '',
      device: 'SM-S918B',
      deviceType: 'tv',
    });
  });

  test('Platform only: OS, version, model and device type from react-native; app id and version from the config', () => {
    const c = loadContext({ appId: 'com.example.shop', appVersion: '3.0' }, () => undefined);
    expect(c).toMatchObject({
      appId: 'com.example.shop',
      version: '3.0',
      build: '',
      platform: 'android',
      os: 'Android',
      osVersion: '15',
      device: 'Pixel 8',
      deviceType: 'mobile',
    });
    Platform.OS = 'ios';
    Platform.isPad = true;
    Platform.constants = { systemName: 'iPadOS', osVersion: '18.1' };
    expect(loadContext({}, () => undefined)).toMatchObject({
      appId: '',
      platform: 'ios',
      os: 'iPadOS',
      osVersion: '18.1',
      deviceType: 'tablet',
    });
  });

  test("react-native-device-info's 'unknown' (unsupported platform) counts as empty; on the web it is not used", () => {
    const unknown = (name: string) =>
      name === 'react-native-device-info'
        ? Object.fromEntries(
            ['getBundleId', 'getVersion', 'getBuildNumber', 'getSystemName', 'getModel', 'getDeviceType'].map((f) => [
              f,
              () => 'unknown',
            ]),
          )
        : undefined;
    Platform.OS = 'macos';
    expect(loadContext({}, unknown)).toMatchObject({ appId: '', version: '', build: '', os: 'macOS', device: '' });
    Platform.OS = 'web';
    const load = vi.fn(unknown);
    loadContext({ appId: 'shop.example.com' }, load);
    expect(load).not.toHaveBeenCalledWith('react-native-device-info');
  });

  test("Expo Go's own app id, version and build are never used", () => {
    const c = loadContext({ appId: 'com.example.shop' }, (name) =>
      name === 'expo-application'
        ? { applicationId: 'host.exp.Exponent', nativeApplicationVersion: '2.32.0', nativeBuildVersion: '300' }
        : undefined,
    );
    expect(c).toMatchObject({ expoGo: true, appId: 'com.example.shop', version: '', build: '' });
  });

  test('on the web the page host is the default app id', () => {
    Platform.OS = 'web';
    const g = globalThis as { location?: unknown };
    g.location = { host: 'shop.example.com' };
    try {
      expect(loadContext({}, () => undefined)).toMatchObject({ appId: 'shop.example.com', platform: 'web', os: '' });
    } finally {
      delete g.location;
    }
  });

  test('loadOptional returns undefined for packages that are not installed', () => {
    expect(loadOptional('expo-device')).toBeUndefined();
    expect(loadOptional('react-native-device-info')).toBeUndefined();
  });

  test('the user agent is printable ASCII and always has " ("; the app object drops empty values', () => {
    const c: AppContext = { ...ctx, device: 'Galaxy (5G) ☃', os: '', osVersion: '' };
    expect(userAgent(c)).toBe('adnek-react-native/0.1.0 (Galaxy 5G) com.example.shop/2.4.1');
    expect(userAgent({ ...c, device: '' })).toBe('adnek-react-native/0.1.0 (unknown) com.example.shop/2.4.1');
    expect(appObject({ ...ctx, build: '', device: 'x'.repeat(100) })).toEqual({
      version: '2.4.1',
      platform: 'android',
      os: 'Android',
      os_version: '15',
      device: 'x'.repeat(64),
      device_type: 'mobile',
      sdk: 'react-native/0.1.0',
    });
  });
});

describe('navigation', () => {
  function ref(routes: (NavigationRoute | undefined)[], ready = true) {
    let i = 0;
    return {
      isReady: () => ready,
      getCurrentRoute: () => routes[i],
      go: (n: number) => (i = n),
      setReady: (r: boolean) => (ready = r),
    };
  }

  test('tracks each new focused route once (onReady + onStateChange), not param updates', () => {
    const r = ref([
      { key: 'home-1', name: 'Home' },
      { key: 'product-1', name: 'Product', params: { id: 1 } },
      { key: 'product-1', name: 'Product', params: { id: 2 } },
      { key: 'product-2', name: 'Product' },
    ]);
    const tracked: string[] = [];
    const onNavigation = createNavigationTracker(r, {}, (n) => tracked.push(n));
    onNavigation(); // onReady
    onNavigation(); // a state change that kept the route
    for (const n of [1, 2, 3]) {
      r.go(n);
      onNavigation();
    }
    expect(tracked).toEqual(['Home', 'Product', 'Product']);
  });

  test('screenName maps or skips routes; a not-ready or throwing ref is ignored', () => {
    const r = ref([{ key: 'a', name: 'Modal' }], false);
    const tracked: string[] = [];
    const onNavigation = createNavigationTracker(
      r,
      { screenName: (x) => (x.name === 'Modal' ? undefined : x.name) },
      (n) => tracked.push(n),
    );
    onNavigation();
    r.setReady(true);
    onNavigation();
    const broken = createNavigationTracker({
      getCurrentRoute: () => {
        throw new Error('not mounted');
      },
    });
    expect(broken).not.toThrow();
    expect(tracked).toEqual([]);
  });

  test('Expo Router segments become the route pattern without groups', () => {
    expect(expoRouterScreen(['(tabs)', 'product', '[id]'])).toBe('/product/[id]');
    expect(expoRouterScreen([])).toBe('/');
  });
});

describe('AdnekErrorBoundary', () => {
  test('reports a render error as non-fatal and shows the fallback until reset', () => {
    const spy = vi.spyOn(Adnek, 'trackException').mockImplementation(() => {});
    const b = new AdnekErrorBoundary({ fallback: (e: unknown) => `failed: ${(e as Error).message}` });
    const error = new Error('render');
    b.state = AdnekErrorBoundary.getDerivedStateFromError(error);
    b.componentDidCatch(error);
    expect(spy).toHaveBeenCalledWith(error, { fatal: false });
    expect(b.render()).toBe('failed: render');
    expect(new AdnekErrorBoundary({ children: 'ok' }).render()).toBe('ok');
  });
});

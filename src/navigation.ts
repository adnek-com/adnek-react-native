import { useEffect, useMemo, useRef } from 'react';
import { Adnek } from './adnek';

declare const require: (id: string) => unknown;

/** A route as React Navigation reports it. */
export interface NavigationRoute {
  key: string;
  name: string;
  params?: object;
  path?: string;
}

/**
 * The part of a React Navigation container ref (`useNavigationContainerRef()`, `createNavigationContainerRef()`) the
 * SDK uses. Declared here, so the SDK does not depend on @react-navigation.
 */
export interface NavigationRefLike {
  getCurrentRoute(): NavigationRoute | undefined;
  isReady?(): boolean;
}

export interface NavigationOptions {
  /** The screen name of a route (default: `route.name`); return `undefined` to skip the route. */
  screenName?: (route: NavigationRoute) => string | undefined | null;
}

type Track = (name: string) => void;

/**
 * A function that tracks a screen view whenever the focused route changes (a new route key): pass it to
 * `NavigationContainer` as `onReady` and `onStateChange`. Param updates of the same route are no new screen view.
 */
export function createNavigationTracker(
  ref: NavigationRefLike,
  options: NavigationOptions = {},
  track: Track = (name) => Adnek.trackScreen(name),
): () => void {
  let lastKey: string | undefined;
  return () => {
    try {
      if (ref.isReady && !ref.isReady()) return;
      const route = ref.getCurrentRoute();
      if (!route || route.key === lastKey) return;
      lastKey = route.key;
      const name = options.screenName ? options.screenName(route) : route.name;
      if (name) track(name);
    } catch {} // a navigation tracker must never break navigation
  };
}

/**
 * React Navigation: returns a stable callback for `NavigationContainer`'s `onReady` and `onStateChange`.
 *
 * ```tsx
 * const navigationRef = useNavigationContainerRef();
 * const onNavigation = useAdnekNavigation(navigationRef);
 * <NavigationContainer ref={navigationRef} onReady={onNavigation} onStateChange={onNavigation}>
 * ```
 */
export function useAdnekNavigation(ref: NavigationRefLike, options?: NavigationOptions): () => void {
  const opts = useRef(options);
  opts.current = options;
  return useMemo(
    () => createNavigationTracker(ref, { screenName: (r) => (opts.current?.screenName ?? ((x) => x.name))(r) }),
    [ref],
  );
}

interface ExpoRouter {
  usePathname(): string;
  useSegments(): string[];
}

let expoRouter: ExpoRouter | null | undefined;

function loadExpoRouter(): ExpoRouter | null {
  if (expoRouter === undefined) {
    try {
      expoRouter = require('expo-router') as ExpoRouter;
    } catch {
      expoRouter = null;
    }
  }
  return expoRouter;
}

/** The screen of Expo Router segments: groups such as `(tabs)` left out, `['product', '[id]']` → `/product/[id]`. */
export function expoRouterScreen(segments: readonly string[]): string {
  return `/${segments.filter((s) => !/^\(.*\)$/.test(s)).join('/')}`;
}

/**
 * Expo Router: tracks a screen view on every route change. Call it once in the root layout (`app/_layout.tsx`). The
 * screen is the route pattern (`/product/[id]`, path `product/id`), so all products share one screen. Does nothing
 * (and warns in development) when expo-router is not installed.
 */
export function useAdnekExpoRouter(options?: { screenName?: (segments: string[], pathname: string) => string }): void {
  const router = loadExpoRouter();
  // Hooks run unconditionally per process: whether expo-router is installed never changes between renders.
  const pathname = router?.usePathname() ?? '';
  const segments = router?.useSegments() ?? [];
  const latest = useRef({ segments, options });
  latest.current = { segments, options };
  useEffect(() => {
    if (!router) {
      console.warn('[adnek] useAdnekExpoRouter needs expo-router; use useAdnekNavigation or trackScreen instead');
      return;
    }
    const { segments: s, options: o } = latest.current;
    const name = o?.screenName ? o.screenName(s, pathname) : expoRouterScreen(s);
    if (name) Adnek.trackScreen(name);
  }, [pathname, router]);
}

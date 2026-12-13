# Changelog

## 0.1.0

First release (wire protocol v1). Pure TypeScript: Expo Go, Expo dev builds, bare React Native and react-native-web.

- Screen views (`trackScreen`, `useAdnekNavigation` for React Navigation, `useAdnekExpoRouter` for Expo Router),
  custom events, manual goals, in-app search, outlinks, downloads, content impressions and interactions.
- Ecommerce: product views, cart updates, orders.
- Deep link campaigns (`trackDeepLink`, also with the `Linking.getInitialURL()` promise), automatic `app_install` and
  `app_update` with the first event of the launch.
- JavaScript errors: `trackException`, `captureErrors` (global handler and Hermes promise rejections, chained),
  `AdnekErrorBoundary`; scrubbing of e-mails, IPv4 addresses and long digit runs; 5 per type and minute.
- Cookieless by default; consent (stored queue rewritten on withdrawal), opt-out and user id.
- Persistent queue in AsyncStorage (1000 events, about 500 KB, 24 h), batches of up to 50 events and 60 KiB, `sent`
  per attempt for clock skew correction, `eid` per event for idempotent retries, per-event `400` handling, `413`
  split, `429` Retry-After, exponential backoff with jitter, `flush`, `debug`, `dryRun`.

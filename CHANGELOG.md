# Changelog

## 0.1.1 (2026-12-14)

- With `@react-native-community/netinfo` the queue is sent when the network comes back (like Android and iOS),
  ignoring a running backoff; without it nothing changes.
- `setDimension(key, value)`: a custom dimension added as a prop to every later event (`null` removes it).
- `webViewUrl(url)`: the URL with the consented visitor id (`adnek_xd`), so a web page in a WebView continues the
  visitor.
- With the optional peer `@react-native-community/netinfo` every event carries the network type in
  `app.network_type` (`wifi`, `cellular`, `ethernet`, `other`, `offline`; reported by adnek with its `network_type`
  dimension, older servers ignore it). React Native has no network API of its own; NetInfo is the community module
  (included in Expo Go).

## 0.1.0

First release (wire protocol v1). Pure TypeScript: Expo Go, Expo dev builds, bare React Native and react-native-web.

Hardened after review before the release:

- `storage` config option (AsyncStorage-compatible), for web bundlers other than Metro; web sends use
  `keepalive`, so the send when a tab is hidden is not cut off.
- react-native-device-info's `unknown` (web, macOS) no longer becomes the app id; on the web it is not used.
- Expo Go: its own app id, version and build are never used; warns when `appId` or `appVersion` is missing.
- Re-init (Fast Refresh): the new instance reads storage after the old one's final write and keeps the launch's
  visitor id and campaign.
- A fatal error is queued and written even while a launch link is awaited.
- `dryRun` writes nothing to storage.
- No call throws on odd arguments (circular props, non-string names); Retry-After waits at most 24 h; a fetch that
  never answers times out; the same screen tracked twice within a second (React StrictMode) counts once.

Features:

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

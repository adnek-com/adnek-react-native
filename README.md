# @adnek/react-native

Privacy-first app analytics for React Native and Expo, for [adnek](https://adnek.com): screen views, events, goals,
ecommerce, deep link campaigns, installs and updates, and error reports. Cookieless by default, no advertising id, no
device identifiers, no fingerprinting. Pure TypeScript with no native code of its own: works in Expo Go, Expo dev
builds, bare React Native (New Architecture) and react-native-web.

## Install

The package will be published to npm as `@adnek/react-native` (the npm organisation is not created yet). Until then,
install it from GitHub (`npm install github:adnek-com/adnek-react-native#v0.1.1`, the same with yarn or pnpm).
Once it is on npm:

```sh
npx expo install @adnek/react-native @react-native-async-storage/async-storage expo-application expo-device
```

Bare React Native, with any package manager:

```sh
pnpm add @adnek/react-native @react-native-async-storage/async-storage   # or npm install / yarn add
pnpm add react-native-device-info                                          # optional, see below
cd ios && pod install
```

| Package | Needed for |
| --- | --- |
| `@react-native-async-storage/async-storage` (1.21 or later) | required: the event queue, install/update detection, consent and opt-out |
| `expo-application` + `expo-device` | optional: app id, version, build, OS, device model and type |
| `react-native-device-info` | optional, the same for bare apps without Expo modules |
| `@react-native-community/netinfo` | optional: the network type (wifi, cellular, …) of every event, and a send as soon as the network returns |

Without either optional pair the SDK reads OS, OS version, device type (and on Android the model) from React Native
itself; then set `appId` and `appVersion` in the config, or the SDK warns and, without an app id, tracks nothing.
(`appVersion`, `appBuild` and `storage` exist only in this SDK: the native SDKs always read the app version, and
`storage` serves web bundlers other than Metro.)
Requires React Native 0.74 or later (Expo SDK 51 or later); promise rejections are captured on Hermes, the default
engine.

### Web

react-native-web is supported when bundled with Metro (Expo web, `npx expo start --web`): AsyncStorage is then
loaded as usual and keeps its data in `localStorage`. Other bundlers (webpack, Vite) cannot resolve the SDK's guarded
`require` calls, so pass a storage yourself, or the queue, consent and opt-out live in memory for the page load only:

```ts
Adnek.init({
  endpoint: 'https://analytics.example.com',
  siteId: 7,
  appId: 'shop.example.com',
  storage: {
    getItem: async (key) => localStorage.getItem(key),
    setItem: async (key, value) => localStorage.setItem(key, value),
    removeItem: async (key) => localStorage.removeItem(key),
  },
});
```

Any object with AsyncStorage's `getItem`, `setItem` and `removeItem` works (type `AdnekStorage`). On the web the SDK
sends with `fetch(…, { keepalive: true })`, so the send when the tab is hidden is not cut off.

In adnek, choose **Add app…** and enter your bundle id / package name (e.g. `com.example.shop`) as the app id. If
your iOS and Android ids differ, add the second one under Settings › Privacy › Allowed hosts; for a web build add the
page's host there too.

## Quick start

```tsx
import { Adnek } from '@adnek/react-native';
import { Linking } from 'react-native';

Adnek.init({ endpoint: 'https://analytics.example.com', siteId: 7 });
Adnek.captureErrors(); // optional: error reports
Adnek.trackDeepLink(Linking.getInitialURL()); // campaign of the launch link
Linking.addEventListener('url', ({ url }) => Adnek.trackDeepLink(url));

// Anywhere:
Adnek.trackScreen('Checkout');
Adnek.trackEvent('signup', { props: { plan: 'pro' } });
```

Call `init` once, at module scope of your entry file (`App.tsx`, or `app/_layout.tsx` with Expo Router). `endpoint`
is the origin of your adnek instance (the SDK posts to `<endpoint>/api/event`) and must be HTTPS. In development
(`__DEV__`) plain HTTP is allowed for `localhost`, `127.0.0.1`, `10.0.2.2` (Android emulator), private LAN addresses
and `*.local`, so a dev build can talk to adnek on your machine.

No method ever throws into your app. An invalid config is logged with `console.error` and leaves tracking off; if
AsyncStorage cannot be used, events are kept in memory for the launch. Calls made before the stored state is loaded
are kept and sent. A second `init` (Fast Refresh in development) replaces the first; it keeps the launch's visitor id
and does not apply the launch link's campaign twice.

Events are queued on the device and sent in batches: every 30 seconds, as soon as 20 are waiting, and when the app
goes to the background or comes back. Each request carries the device time at sending (`sent`), so adnek corrects
event times of devices whose clock is wrong.
With `@react-native-community/netinfo` installed it also sends as soon as the network returns, ignoring a running
backoff; without it the next send picks the queue up.

## Screens

```ts
Adnek.trackScreen('Order History'); // app://<app id>/order-history
Adnek.trackScreen('Payment', { path: 'checkout/payment' }); // app://<app id>/checkout/payment
```

A screen view is a pageview of `app://<app id>/<path>` with the screen name as title, so all page reports, funnels
and segments work for screens. Without `path`, the name becomes the path (lower case; characters other than letters,
digits, `.`, `_` and `-` become `-`).

### React Navigation

No dependency on React Navigation; pass its container ref:

```tsx
import { useAdnekNavigation } from '@adnek/react-native';
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';

export default function App() {
  const navigationRef = useNavigationContainerRef();
  const onNavigation = useAdnekNavigation(navigationRef);
  return (
    <NavigationContainer ref={navigationRef} onReady={onNavigation} onStateChange={onNavigation}>
      {/* … */}
    </NavigationContainer>
  );
}
```

Each newly focused route (a new route key) is one screen view named after the route; changing the params of the
same route is none. Rename or skip routes with `useAdnekNavigation(navigationRef, { screenName: (route) =>
route.name === 'Modal' ? undefined : route.name })`. Outside components, `createNavigationTracker(navigationRef)`
returns the same callback.

### Expo Router

```tsx
// app/_layout.tsx
import { Adnek, useAdnekExpoRouter } from '@adnek/react-native';
import { Stack } from 'expo-router';

Adnek.init({ endpoint: 'https://analytics.example.com', siteId: 7 });

export default function RootLayout() {
  useAdnekExpoRouter();
  return <Stack />;
}
```

Every route change is a screen view. The screen is the route pattern without groups (`app/(tabs)/product/[id].tsx` →
`/product/[id]`, path `product/id`), so all products share one screen; pass `screenName: (segments, pathname) => …`
to name them differently. The hook needs expo-router (it warns otherwise). The same in five lines of your own:

```tsx
const pathname = usePathname();
const segments = useSegments();
useEffect(() => {
  Adnek.trackScreen(`/${segments.filter((s) => !s.startsWith('(')).join('/')}`);
}, [pathname]);
```

## Events, goals, search, links, content

```ts
Adnek.trackEvent('purchase_click', { value: 49.9, props: { plan: 'pro', yearly: true } });
Adnek.trackGoal(3, { revenue: 10 }); // a goal of type "manual" (id from adnek)
Adnek.trackSearch('red mug', { category: 'Kitchen', count: 0 }); // 0 results: listed under "No results"
Adnek.trackOutlink('https://example.org/');
Adnek.trackDownload('https://example.org/catalog.pdf');
Adnek.trackContentImpression('Hero banner', { piece: 'winter-sale.png', target: 'https://example.org/sale' });
Adnek.trackContentInteraction('Hero banner', { piece: 'winter-sale.png' });
```

Event names have 1–200 characters. Props: up to 30, keys `[A-Za-z0-9_.-]{1,64}`, values become strings of at most 256
characters; invalid props are dropped. Never put personal data (e-mail addresses, names) into names or props. A call
that breaks a rule (empty name, negative price, …) is dropped with a console warning, so it never fails a batch.

**Custom dimensions.** `Adnek.setDimension('plan', 'pro')` adds the prop `plan=pro` to every event from then on
(screens, events, installs …), `Adnek.setDimension('plan', null)` removes it. Name the key in adnek under Settings ›
Custom dimensions: scope *action* reports each event's value, scope *visit* the visit's first value. Same key rules
as props; held in memory only, so set it again at each app start; an event's own props win.

## Web views

To continue the app's visitor on your website in a `react-native-webview` (one visitor, not two), load the page
through `webViewUrl`. It adds `adnek_xd=<install id>.<time>`, the hand-off of adnek's cross-domain linking:

```tsx
<WebView source={{ uri: Adnek.webViewUrl('https://shop.example.com/help') }} />
```

Only with consent (`setConsent(true)`) and once `init` has resolved; otherwise the URL comes back unchanged. The id is
valid for 2 minutes, so compute it right before the page loads. The page needs the tracker with `data-cross-domain`
and the visitor's consent there.

## Ecommerce

Amounts are in the site currency.

```ts
const mug = { sku: 'MUG-01', name: 'Stoneware mug', category: 'Kitchen', price: 14.9 };

Adnek.trackProductView(mug);
Adnek.trackCartUpdate([{ ...mug, quantity: 2 }], { total: 29.8 }); // the whole cart after the change
Adnek.trackOrder({
  orderId: 'A-10023',
  revenue: 34.7,
  subtotal: 29.8,
  tax: 4.76,
  shipping: 4.9,
  currency: 'EUR',
  items: [{ ...mug, quantity: 2 }],
});
```

## Deep links and campaigns

The next screen view after `trackDeepLink` carries the link's `utm_*`, `mtm_*` and `pk_*` parameters, so the visit
is attributed to the campaign. Other parameters are never sent.

For the link that **launched** the app, pass the promise of `Linking.getInitialURL()` right after `init`, as in the
quick start. Screen views tracked while it is pending wait for it (at most 2 seconds), so the first screen and the
install get the campaign no matter how fast your navigation renders. Links opened while the app runs come through
`Linking.addEventListener('url', …)` and reach the next screen view. A link with malformed percent-encoding is
ignored (logged with `debug: true`).

## Installs and updates

The first launch with the SDK sends `app_install`, the first launch of a new version `app_update` (with the previous
version). Both go out with the first event of the launch and take its screen, so an install via a deep link counts
for the link's campaign. Adding the SDK to an app that is already installed counts that first launch as an install.
Clearing the app's storage counts as a new install.

## Errors and crashes

```ts
try {
  await checkout();
} catch (e) {
  Adnek.trackException(e); // handled; { fatal: true } for unrecoverable ones
}
```

`Adnek.captureErrors()` reports uncaught JavaScript errors:

- **React Native's global error handler** (`ErrorUtils`): chained, the previous handler (LogBox in development, the
  native crash in release, other crash reporters) still runs and decides as before. For a fatal error it runs once
  the error is written to the queue (at most 1 second), so the crash is sent at the next launch.
- **Unhandled promise rejections** (Hermes), non-fatal. Hermes holds a single rejection tracker: React Native's own
  exists in development only and shows rejections in LogBox, which the SDK keeps doing via `console.error`. If
  another crash reporter installs its tracker after this call, it replaces the SDK's; turn the SDK's off with
  `captureErrors({ promiseRejections: false })`.
- **On the web**, the window's `error` and `unhandledrejection` events, non-fatal (the page keeps running).

`<AdnekErrorBoundary fallback={…}>` reports render errors of its children (non-fatal) and shows `fallback` instead
(a node, or `(error, reset) => node`).

What is sent: the error type (`TypeError`), its message (at most 256 characters) and the JavaScript stack (at most 16
KiB). E-mail addresses, IPv4 addresses and stand-alone runs of 8 or more digits are replaced before the event is
queued (the server scrubs again); hex addresses and frame offsets are kept. At most 5 errors per type and minute are
reported, and an error raised while reporting one is not reported, so a failing error path cannot flood adnek.

Limits of 0.1: **native crashes are not captured** (Objective-C/Swift/Java/Kotlin exceptions, signals, ANRs,
out-of-memory kills): that needs native code, which this package deliberately has none of. Use the
[iOS](https://github.com/adnek-com/adnek-ios) or [Android](https://github.com/adnek-com/adnek-android) SDK's crash
capture next to it if you need them. A fatal error is stored and sent at the next launch: if the app is not opened again within 24 hours, the
collector no longer accepts it and the report is lost. Release stacks point into the bundle (`index.android.bundle:1:12345`); they group
correctly, but symbolication with source maps is not available yet.

## Consent and GDPR

By default the SDK is cookieless: it sends a random visitor id that is new for every app launch and lives in memory
only (its only copies on the device are inside that launch's queued events until they are sent). adnek turns it into
a daily hash on the server, so visitors cannot be followed across days; visitors then count app launches per day.
Nothing that links launches or identifies the user is stored, so this mode needs no consent banner in most setups
(check with your privacy counsel).

```ts
Adnek.setConsent(true); // user agreed: a random install id is stored and sent with `consent: true`
Adnek.setConsent(false); // withdrawn: the id is deleted and the stored queue rewritten at once
Adnek.setOptOut(true); // nothing more is tracked or sent, the queue is deleted; persisted
Adnek.setUserId('customer-4711'); // only sent with consent; adnek stores a keyed hash, never the id
await Adnek.isOptedOut(); // for your settings screen (also Adnek.hasConsent())
```

Call `setUserId` after sign-in (and at app start when signed in) and `setUserId(null)` after sign-out. It is held in
memory and, with consent, inside queued events until they are sent. When consent is withdrawn, queued events lose the
install id, the user id and the consent flag and carry the per-launch id instead. The SDK never reads the
advertising id, IDFV, Android ID, IP address (the server anonymises it) or any other device identifier.

### What is stored on the device

In AsyncStorage (keys starting with `adnek.`):

| Key | Content | When |
| --- | --- | --- |
| `adnek.queue` | Events not sent yet, exactly as they will be sent (at most 1000 and about 500 KB; older than 24 h dropped). Each holds the visitor id (the per-launch id, or the install id with consent) and, with consent, the user id | until sent; emptied on opt-out; rewritten without install id and user id when consent is withdrawn |
| `adnek.version` | The app version of the last launch (install/update detection) | always |
| `adnek.optout` | `true` after `setOptOut(true)` | after an opt-out |
| `adnek.vid` | Random install id (16 hex characters) | only with consent |

The queue is written at most once a second, when the app goes to the background and before a fatal error ends the
app; a failed write is logged and never breaks the app.

### What is sent with every event

App version and build, platform, OS and version, device model, device type (mobile, tablet, desktop, tv), logical
screen size, locale, network type (wifi, cellular, ethernet, other or offline; only with
`@react-native-community/netinfo`), SDK version, the client time (`ts`), a random event id (`eid`) and the visitor
id described above. Natively the user agent is `adnek-react-native/0.1.1 (Android 15; Pixel 8) com.example.shop/2.4.1`; on the
web it is the browser's own (browsers do not let scripts set it). The server sees the IP address as with any request
and anonymises it.

## App Store and Google Play privacy answers

The SDK collects the same data as the native SDKs, so answer the questionnaires as described there:
**App Store** privacy labels in the [iOS SDK README](https://github.com/adnek-com/adnek-ios#app-store-privacy) and
**Google Play** data safety in the [Android SDK README](https://github.com/adnek-com/adnek-android#google-play-data-safety-form).
Differences: crash data here means JavaScript errors (only with `captureErrors`, `trackException` or
`AdnekErrorBoundary`), and the device model comes from expo-device or react-native-device-info. The package itself
ships no privacy manifest and reads no required-reason APIs; AsyncStorage and Expo modules declare their own.

## Troubleshooting

- **Nothing arrives.** Init with `debug: true` and watch the Metro console (`[adnek]`): every queued event and every
  response is logged. `dryRun: true` logs events without sending them and writes nothing to storage.
- **Send now.** `await Adnek.flush()` sends the queue immediately, ignoring a running backoff. After a `429` it still
  waits for the time the server asked for (`Retry-After`, at least 1 second).
- **Warning "running in Expo Go".** Expo Go reports its own app id (`host.exp.Exponent`), version and build, which the
  SDK never uses: set `appId` and `appVersion` in the config while you test in Expo Go (without `appId` nothing is
  tracked); dev builds and store builds report your own.
- **`console.error` about the endpoint.** It must be an `https://` origin (a path is fine, a query string is not);
  plain `http://` only for local hosts in development. iOS also blocks plain HTTP unless App Transport Security allows it (Expo dev builds allow
  local networking); Android 9+ needs a cleartext exception for the host.
- **`400` in the log.** The site id is wrong or the site is not an app.
- **`202` but no data.** The event was filtered on purpose: the app id (`app://<app id>/…`) is not one of the app's
  hosts in adnek (set `appId`, or add the id under Allowed hosts), or the app's exclusion lists matched.
- **An event counted twice.** Each event carries a random id (`eid`), so a retry after a timeout is stored once. In
  cookieless mode the visitor id changes at the app's midnight, so a retry that crosses it can count twice.
- **Randomness.** Ids come from `crypto.getRandomValues` where available (web, or with
  `react-native-get-random-values` installed) and from `Math.random` otherwise; they only need to be unique.
- **Bundling.** The optional packages are loaded with guarded `require` calls, which Metro treats as optional
  dependencies (`transformer.allowOptionalDependencies`, on by default). A Metro config that turns it off
  needs the optional packages installed.

## Example

[`example/`](example) is a small Expo app. Build the package first (`pnpm install && pnpm build` in the repository
root), then `cd example && npm install && npx expo start`.

## Licence

MIT, see [LICENSE](LICENSE).

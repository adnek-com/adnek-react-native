/// <reference types="node" />
// End-to-end run of the real SDK core (client, queue, dispatcher, Node's fetch) against a running adnek, launch by launch
// as an app would. Skipped unless ADNEK_E2E_URL (e.g. http://127.0.0.1:28080) and ADNEK_E2E_SITE (an app site with
// domain com.example.shop and a manual goal 1) are set. Run it once on a fresh site: the server-side numbers to expect
// are in the comments; this file checks what the client sees (answers, headers, stored queue).
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { Adnek, AdnekClient, captureErrors, type Deps, resetCaptureErrors } from '../src/adnek';
import type { AppContext } from '../src/context';
import { MemoryStorage } from './helpers';
import { Platform } from './mocks/react-native';

const base = process.env.ADNEK_E2E_URL ?? '';
const site = Number(process.env.ADNEK_E2E_SITE);
const nodeFetch = globalThis.fetch;
const browserUA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const pixel: AppContext = {
  appId: 'com.example.shop',
  version: '1.2.0',
  build: '42',
  platform: 'android',
  os: 'Android',
  osVersion: '15',
  device: 'Pixel 8',
  deviceType: 'mobile',
  screen: '411x914',
  lang: 'de-DE',
};
const iphone: AppContext = {
  ...pixel,
  version: '1.3.0',
  build: '50',
  platform: 'ios',
  os: 'iOS',
  osVersion: '18.1',
  device: 'iPhone 15 Pro',
  screen: '393x852',
};

// Hermes release stack: two crashes with it form one group.
const hermesStack = `TypeError: Cannot read property 'price' of undefined
    at renderItem (address at index.android.bundle:1:482113)
    at map (native)
    at CartScreen (address at index.android.bundle:1:479920)
    at renderWithHooks (address at index.android.bundle:1:203344)
    at beginWork (address at index.android.bundle:1:251002)`;
const hermesError = (message: string) => Object.assign(new TypeError(message), { stack: hermesStack });

interface Answer {
  status: number;
  headers: Record<string, string>;
  events: Record<string, unknown>[];
}

/** Node's fetch, recording what was sent and answered; `offline` fails like a phone without network. */
function network(o: { offline?: boolean; lose?: () => boolean; browser?: boolean } = {}) {
  const answers: Answer[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (o.offline) throw new TypeError('Network request failed');
    const headers = { ...(init.headers as Record<string, string>) };
    // A browser adds its own agent (react-native-web sends none).
    const res = await nodeFetch(url, o.browser ? { ...init, headers: { ...headers, 'user-agent': browserUA } } : init);
    answers.push({ status: res.status, headers, events: JSON.parse(String(init.body)) });
    if (o.lose?.()) throw new TypeError('Network request failed'); // stored, but the answer was lost
    return res;
  };
  return { fetch, answers, statuses: () => answers.map((a) => a.status) };
}

const launches: AdnekClient[] = [];
function launch(storage: MemoryStorage, context: AppContext, deps: Partial<Deps>): AdnekClient {
  const c = new AdnekClient({ endpoint: base, siteId: site }, `${base}/api/event`, {
    storage,
    fetch: network().fetch,
    context,
    appState: false,
    ...deps,
  });
  launches.push(c);
  return c;
}
const end = async (c: AdnekClient) => {
  await c.dispose();
  launches.splice(launches.indexOf(c), 1);
};

describe.skipIf(!base || !(site > 0))('end to end against adnek', () => {
  beforeAll(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(async () => {
    for (const c of launches.splice(0)) await c.dispose();
    Platform.OS = 'android';
    vi.restoreAllMocks();
  });

  const phone = new MemoryStorage();

  test('1. fresh install from a deep link: campaign on install and first screen, ecommerce, goal, search, handled error', async () => {
    const net = network();
    const c = launch(phone, pixel, { fetch: net.fetch });
    // Linking.getInitialURL() answers late: the first screen and the install wait for it. Only campaign params go out.
    c.trackDeepLink(
      new Promise((r) =>
        setTimeout(
          () => r('shop://product?utm_source=newsletter&utm_medium=email&utm_campaign=xmas&token=s3cret'),
          300,
        ),
      ),
    );
    c.trackScreen('Home');
    c.trackScreen('Product Detail', { path: '/products/detail' });
    c.trackEvent('add_to_wishlist', { props: { sku: 'MUG-1', color: 'red' } });
    c.trackGoal(1, { revenue: 10 });
    c.trackSearch('red mug', { count: 0 });
    c.trackProductView({ sku: 'MUG-1', name: 'Red mug', price: 12.9 });
    c.trackCartUpdate([{ sku: 'MUG-1', price: 12.9, quantity: 2 }], { total: 25.8 });
    c.trackScreen('Checkout');
    c.trackOrder({
      orderId: 'A-10023',
      revenue: 34.7,
      shipping: 8.9,
      currency: 'EUR',
      items: [{ sku: 'MUG-1', price: 12.9, quantity: 2 }],
    });
    c.trackException(new Error('payment failed for max@example.org card 4111111111111111'));
    await new Promise((r) => setTimeout(r, 400)); // calls are held until the link settles
    await c.flush();
    expect(net.statuses()).toEqual([202]);
    const events = net.answers[0]?.events ?? [];
    expect(events.map((e) => e.type)).toEqual([
      'app_install',
      'pageview',
      'pageview',
      'event',
      'event',
      'search',
      'product_view',
      'cart_update',
      'pageview',
      'order',
      'exception',
    ]);
    expect(events[0]?.url).toBe('app://com.example.shop/home?utm_source=newsletter&utm_medium=email&utm_campaign=xmas');
    expect(events[1]?.url).toBe(events[0]?.url);
    expect(net.answers[0]?.headers['user-agent']).toBe(
      'adnek-react-native/0.1.0 (Android 15; Pixel 8) com.example.shop/1.2.0',
    );
    expect(events[10]?.props).toMatchObject({ message: 'payment failed for <email> card <num>' });
    expect(events.every((e) => e.consent === undefined && e.uid === undefined)).toBe(true);
    await end(c);
    expect(phone.queue()).toEqual([]);
  });

  test('2. same phone 3 h earlier and offline: a fatal Hermes crash stays queued', async () => {
    const c = launch(phone, pixel, { fetch: network({ offline: true }).fetch, now: () => Date.now() - 3 * 3600_000 });
    c.trackScreen('Cart');
    for (let i = 0; i < 25; i++) c.trackEvent('scroll_item', { props: { i } });
    await c.reportFatal(hermesError('Cannot read property price of undefined (order 1)'));
    await c.flush();
    await end(c);
    expect(phone.queue().map((e) => e.type)).toEqual(['pageview', ...Array(25).fill('event'), 'exception']);
    expect(phone.queue().some((e) => e.type === 'app_install' || e.type === 'app_update')).toBe(false); // installed once
  });

  test('3. update to 1.3.0: the old queue goes out, an event the collector rejects is dropped (400 list), consent and user id', async () => {
    // An event the collector refuses (an older SDK, a broken write): the 400 names it, the rest is sent at once.
    const q = JSON.parse(phone.data.get('adnek.queue') ?? '[]') as string[];
    q.splice(
      3,
      0,
      `{"site":${site},"type":"bogus","url":"app://com.example.shop/x","ts":${Date.now()},"vid":"0123456789abcdef"}`,
    );
    phone.data.set('adnek.queue', JSON.stringify(q));
    const net = network();
    const c = launch(phone, { ...pixel, version: '1.3.0', build: '50' }, { fetch: net.fetch });
    await c.flush();
    const [first, ...rest] = net.answers;
    expect(first?.status).toBe(400);
    expect(rest.every((a) => a.status === 202)).toBe(true);
    const resent = rest.flatMap((a) => a.events);
    expect(resent).toHaveLength(28); // 27 queued + the update; the bogus one is dropped
    expect(resent.some((e) => e.type === 'bogus')).toBe(false);
    expect(resent.find((e) => e.type === 'app_update')).toMatchObject({ props: { prev_version: '1.2.0' } });
    c.setConsent(true);
    c.setUserId('user-42');
    c.trackScreen('Settings');
    await c.flush();
    expect(net.answers.at(-1)?.events[0]).toMatchObject({ consent: true, uid: 'user-42', vid: c.visitorId });
    expect(phone.data.get('adnek.vid')).toBe(c.visitorId);
    await end(c);
    expect(phone.queue()).toEqual([]);
  });

  test('4. next launch keeps consent; withdrawing it rewrites the stored queue; opt-out stops everything', async () => {
    const net = network();
    const offline = network({ offline: true });
    let online = true;
    const c = launch(
      phone,
      { ...pixel, version: '1.3.0', build: '50' },
      {
        fetch: (u, i) => (online ? net.fetch(u, i) : offline.fetch(u, i)),
      },
    );
    c.setUserId('user-42');
    c.trackScreen('Orders');
    await c.flush();
    expect(net.answers[0]?.events[0]).toMatchObject({ consent: true, vid: phone.data.get('adnek.vid') });
    online = false;
    c.trackScreen('Profile');
    await c.flush();
    c.setConsent(false);
    await new Promise((r) => setTimeout(r, 50));
    const stored = phone.queue();
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toHaveProperty('consent');
    expect(stored[0]).not.toHaveProperty('uid');
    expect(stored[0]?.vid).toBe(c.visitorId); // the per-launch id
    expect(phone.data.has('adnek.vid')).toBe(false);
    online = true;
    await c.flush();
    expect(net.answers[1]?.events[0]).toMatchObject({ url: 'app://com.example.shop/profile', vid: c.visitorId });
    c.setOptOut(true);
    c.trackScreen('Hidden');
    await c.flush();
    expect(net.answers).toHaveLength(2);
    await end(c);
  });

  test('5. opt-out is kept across launches; opting in again resumes', async () => {
    const net = network();
    const c = launch(phone, { ...pixel, version: '1.3.0', build: '50' }, { fetch: net.fetch });
    c.trackScreen('Hidden Too');
    await c.flush();
    expect(net.answers).toHaveLength(0);
    c.setOptOut(false);
    c.trackScreen('Back');
    await c.flush();
    expect(net.answers.map((a) => a.events.map((e) => e.url))).toEqual([['app://com.example.shop/back']]);
    await end(c);
  });

  test('6. iPhone: install and a handled error', async () => {
    const net = network();
    const c = launch(new MemoryStorage(), iphone, { fetch: net.fetch });
    c.trackScreen('Home');
    c.trackException(hermesError('Cannot read property price of undefined'));
    await c.flush();
    expect(net.statuses()).toEqual([202]);
    expect(net.answers[0]?.headers['user-agent']).toBe(
      'adnek-react-native/0.1.0 (iOS 18.1; iPhone 15 Pro) com.example.shop/1.3.0',
    );
    await end(c);
  });

  test('7. Adnek.init + captureErrors: fatal crash through ErrorUtils, non-fatal error, Hermes unhandled rejection', async () => {
    // AsyncStorage cannot load in Node: this launch keeps events in memory, so it reports no install.
    const g = globalThis as Record<string, unknown>;
    let handler: (e: unknown, fatal?: boolean) => void = () => {};
    let rejections: { onUnhandled: (id: number, r: unknown) => void } | undefined;
    const previous: string[] = [];
    g.__DEV__ = true; // plain http to a local host
    g.ErrorUtils = {
      getGlobalHandler: () => (e: unknown, fatal?: boolean) => previous.push(`${String(e)} ${fatal}`),
      setGlobalHandler: (h: typeof handler) => (handler = h),
    };
    g.HermesInternal = { enablePromiseRejectionTracker: (o: typeof rejections) => (rejections = o) };
    Platform.constants = { Release: '14', Model: 'SM-S918B', uiMode: 'normal' };
    const net = network();
    const realFetch = globalThis.fetch;
    globalThis.fetch = net.fetch as typeof fetch;
    try {
      await Adnek.init({
        endpoint: base,
        siteId: site,
        appId: 'com.example.shop',
        appVersion: '1.3.0',
        appBuild: '50',
      });
      captureErrors();
      Adnek.trackScreen('Cart');
      handler(new RangeError('soft'), false);
      rejections?.onUnhandled(1, new Error('request timed out'));
      handler(hermesError('Cannot read property price of undefined (order 2)'), true);
      await new Promise((r) => setTimeout(r, 50));
      expect(previous).toHaveLength(2); // the previous handler ran for both, after the queue write for the fatal one
      await Adnek.flush();
      const events = net.answers.flatMap((a) => a.events);
      expect(events.map((e) => [e.type, e.name, (e.props as Record<string, string> | undefined)?.fatal])).toEqual([
        ['pageview', undefined, undefined],
        ['exception', 'RangeError', '0'],
        ['exception', 'Error', '0'],
        ['exception', 'TypeError', '1'],
      ]);
      expect(net.statuses().every((s) => s === 202)).toBe(true);
      expect(net.answers[0]?.headers['user-agent']).toBe(
        'adnek-react-native/0.1.0 (Android 14; SM-S918B) com.example.shop/1.3.0',
      );
    } finally {
      await Adnek.init({ endpoint: '', siteId: 0 }); // disposes the client
      globalThis.fetch = realFetch;
      delete g.__DEV__;
      delete g.ErrorUtils;
      delete g.HermesInternal;
      resetCaptureErrors();
      Platform.constants = { Release: '15', Model: 'Pixel 8', uiMode: 'normal' };
    }
  });

  test('8. device clock 3 days behind: sent lets the collector date the screen now', async () => {
    const net = network();
    const c = launch(
      new MemoryStorage({ 'adnek.version': '1.3.0' }),
      { ...pixel, version: '1.3.0', build: '50' },
      {
        fetch: net.fetch,
        now: () => Date.now() - 3 * 86400_000,
      },
    );
    c.trackScreen('Skew');
    await c.flush();
    expect(net.statuses()).toEqual([202]);
    await end(c);
  });

  test('9. a lost answer is resent with the same eid, at once and after more than 30 s', {
    timeout: 60_000,
  }, async () => {
    let lose = true;
    const net = network({ lose: () => lose });
    const c = launch(
      new MemoryStorage({ 'adnek.version': '1.3.0' }),
      { ...pixel, version: '1.3.0', build: '50' },
      {
        fetch: net.fetch,
      },
    );
    c.trackScreen('Resend Fast');
    await c.flush();
    lose = false;
    await c.flush();
    lose = true;
    c.trackScreen('Resend Slow');
    await c.flush();
    lose = false;
    await new Promise((r) => setTimeout(r, 31_000));
    await c.flush();
    expect(net.statuses()).toEqual([202, 202, 202, 202]);
    const eids = net.answers.map((a) => a.events[0]?.eid);
    expect(eids[0]).toBe(eids[1]);
    expect(eids[2]).toBe(eids[3]);
    await end(c);
  });

  test('10. react-native-web: no custom user agent, the browser one is accepted', async () => {
    Platform.OS = 'web';
    const net = network({ browser: true });
    const c = launch(
      new MemoryStorage(),
      { ...pixel, platform: 'web', os: '', osVersion: '', device: '', deviceType: '' },
      {
        fetch: net.fetch,
      },
    );
    c.trackScreen('Web Home');
    await c.flush();
    expect(net.answers[0]?.headers['user-agent']).toBeUndefined();
    expect(net.statuses()).toEqual([202]);
    await end(c);
    Platform.OS = 'android';
  });
});

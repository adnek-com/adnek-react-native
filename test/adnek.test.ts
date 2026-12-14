/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Adnek, type AdnekClient, captureErrors, maxExceptionsPerMinute, resetCaptureErrors } from '../src/adnek';
import { sdkVersion } from '../src/context';
import { clock, ctx, fakeFetch, MemoryStorage, makeClient, res, tick } from './helpers';
import { AppState, Platform } from './mocks/react-native';

const clients: AdnekClient[] = [];
function client(o: Parameters<typeof makeClient>[0] = {}): AdnekClient {
  const c = makeClient(o);
  clients.push(c);
  return c;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.dispose();
  Platform.OS = 'android';
});

const sent = (f: ReturnType<typeof fakeFetch>) => f.requests.flatMap((r) => r.events);

describe('events', () => {
  test('a screen view is a pageview of the app URL with the context fields and the SDK user agent', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    c.trackScreen('Order History');
    await c.flush();
    expect(f.requests[0]?.url).toBe('https://analytics.example.com/api/event');
    expect(f.requests[0]?.headers['user-agent']).toBe(
      `adnek-react-native/${sdkVersion} (Android 15; Pixel 8) com.example.shop/2.4.1`,
    );
    const [e] = sent(f);
    expect(e).toMatchObject({
      site: 7,
      type: 'pageview',
      url: 'app://com.example.shop/order-history',
      title: 'Order History',
      vid: c.visitorId,
      screen: '411x914',
      lang: 'de-DE',
      app: {
        version: '2.4.1',
        build: '412',
        platform: 'android',
        os: 'Android',
        os_version: '15',
        device: 'Pixel 8',
        device_type: 'mobile',
        sdk: `react-native/${sdkVersion}`,
      },
    });
    expect(e?.consent).toBeUndefined();
    expect(e?.uid).toBeUndefined();
    expect(typeof e?.ts).toBe('number');
    expect(typeof e?.sent).toBe('number');
  });

  test('on the web no user-agent header is set (browsers forbid it; the browser agent is used)', async () => {
    Platform.OS = 'web';
    const f = fakeFetch();
    const c = client({ deps: { fetch: f.fetch } });
    c.trackEvent('x');
    await c.flush();
    expect(f.requests[0]?.headers).toEqual({ 'content-type': 'application/json' });
  });

  test('on the web sends use keepalive, so the send when the tab is hidden survives it; natively not', async () => {
    Platform.OS = 'web';
    const f = fakeFetch();
    const c = client({ deps: { fetch: f.fetch } });
    c.trackEvent('x');
    await c.flush();
    Platform.OS = 'android';
    const g = fakeFetch();
    const d = client({ deps: { fetch: g.fetch } });
    d.trackEvent('x');
    await d.flush();
    expect([f.requests[0]?.keepalive, g.requests[0]?.keepalive]).toEqual([true, undefined]);
  });

  test('the same screen again within a second is one view (React StrictMode mounts twice)', async () => {
    const c0 = clock();
    const f = fakeFetch();
    const c = client({
      storage: new MemoryStorage({ 'adnek.version': '2.4.1' }),
      deps: { fetch: f.fetch, now: c0.now },
    });
    c.trackScreen('Home');
    c.trackScreen('Home');
    c0.advance(1000);
    c.trackScreen('Home');
    await c.flush();
    expect(sent(f).map((e) => e.title)).toEqual(['Home', 'Home']);
  });

  test('odd argument types never throw and are coerced', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    c.trackScreen('Item', { path: 42 as never });
    c.trackSearch('mug', { category: 12 as never });
    c.trackProductView({ sku: 'A', name: 5 as never, category: true as never });
    c.trackEvent('props', { props: { circular, big: { n: 1n }, ok: { a: 1 } } });
    const throwing = {
      get props(): never {
        throw new Error('getter');
      },
    };
    expect(() => Adnek.trackEvent('x', throwing as never)).not.toThrow();
    await c.flush();
    expect(sent(f).map((e) => e.url ?? '')[0]).toBe('app://com.example.shop/42');
    expect(sent(f)[1]?.props).toMatchObject({ search_cat: '12' });
    expect(sent(f)[2]?.items).toEqual([{ sku: 'A', name: '5', category: 'true' }]);
    expect(sent(f)[3]?.props).toEqual({ ok: '{"a":1}' });
  });

  test('every event has a random UUID v4 eid, stored with it and unchanged on retries', async () => {
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const f = fakeFetch((_, n) => (n === 0 ? new Error('timeout') : res(202)));
    const c = client({ storage, deps: { fetch: f.fetch } });
    c.trackEvent('a');
    c.trackEvent('b');
    await c.flush();
    await c.flush();
    const [first, retry] = f.requests.map((r) => r.events.map((e) => e.eid));
    expect(first).toEqual(retry);
    expect(new Set(first).size).toBe(2);
    for (const id of first ?? [])
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('events carry the current screen URL; explicit paths are slugged', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    c.trackScreen('Payment', { path: '/Checkout/Payment' });
    c.trackEvent('pay');
    await c.flush();
    expect(sent(f).map((e) => e.url)).toEqual([
      'app://com.example.shop/checkout/payment',
      'app://com.example.shop/checkout/payment',
    ]);
  });

  test('a deep link puts its campaign parameters on the next screen view only', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    c.trackDeepLink('shop://sale?utm_source=newsletter&utm_campaign=xmas&token=secret');
    c.trackScreen('Sale');
    c.trackScreen('Cart');
    await c.flush();
    expect(sent(f).map((e) => e.url)).toEqual([
      'app://com.example.shop/sale?utm_source=newsletter&utm_campaign=xmas',
      'app://com.example.shop/cart',
    ]);
  });

  test('calls before ready are kept with their own time', async () => {
    const c0 = clock();
    const f = fakeFetch();
    const c = client({
      storage: new MemoryStorage({ 'adnek.version': '2.4.1' }),
      deps: { fetch: f.fetch, now: c0.now },
    });
    c.trackEvent('early');
    const early = c0.now();
    c0.advance(5000);
    await c.flush();
    expect(sent(f)[0]).toMatchObject({ name: 'early', ts: early });
  });

  test('invalid calls are dropped instead of failing a batch', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    c.trackScreen(' ');
    c.trackEvent('');
    c.trackGoal(0);
    c.trackGoal(1, { revenue: -1 });
    c.trackSearch(' ');
    c.trackOutlink('mailto:a@example.com');
    c.trackDownload('/relative.pdf');
    c.trackContentImpression('');
    c.trackProductView({ sku: '' });
    c.trackCartUpdate([{ sku: 'A', quantity: 0 }], { total: 1 });
    c.trackCartUpdate([{ sku: 'A' }], { total: Number.NaN });
    c.trackOrder({ orderId: '', revenue: 1 });
    c.trackOrder({ orderId: 'A1', revenue: 1e13 });
    c.trackOrder({ orderId: 'A1', revenue: 1, currency: 'euro' });
    c.trackOrder({ orderId: 'A1', revenue: 1, items: [{ sku: 'x', price: -2 }] });
    c.trackEvent('ok', { value: Number.NaN, props: { 'bad key': 1, good: 2 } });
    await c.flush();
    expect(sent(f)).toHaveLength(1);
    expect(sent(f)[0]).toMatchObject({ name: 'ok', props: { good: '2' } });
    expect(sent(f)[0]?.value).toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
  });

  test('goal, search, outlink, download, content and ecommerce use the collector fields', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    c.trackGoal(3, { revenue: 10 });
    c.trackSearch('red mug', { category: 'Kitchen', count: 0 });
    c.trackOutlink('https://example.org/');
    c.trackDownload('https://example.org/catalog.pdf');
    c.trackContentImpression('Hero', { piece: 'sale.png', target: 'https://example.org/sale' });
    c.trackContentInteraction('Hero', { piece: 'sale.png' });
    c.trackProductView({ sku: 'MUG-01', name: 'Mug', category: 'Kitchen', price: 14.9, quantity: 3 });
    c.trackCartUpdate([{ sku: 'MUG-01', price: 14.9, quantity: 2 }], { total: 29.8 });
    c.trackOrder({
      orderId: 'A-10023',
      revenue: 34.7,
      subtotal: 29.8,
      tax: 4.76,
      shipping: 4.9,
      currency: 'EUR',
      items: [{ sku: 'MUG-01', price: 14.9, quantity: 2 }],
    });
    await c.flush();
    const strip = ({
      type,
      name,
      value,
      props,
      items,
      revenue,
      order_id,
      subtotal,
      tax,
      shipping,
      currency,
    }: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries({
          type,
          name,
          value,
          props,
          items,
          revenue,
          order_id,
          subtotal,
          tax,
          shipping,
          currency,
        }).filter(([, v]) => v !== undefined),
      );
    expect(sent(f).map(strip)).toEqual([
      { type: 'event', name: 'goal:3', value: 10 },
      { type: 'search', props: { search: 'red mug', search_cat: 'Kitchen', search_count: '0' } },
      { type: 'outlink', name: 'https://example.org/' },
      { type: 'download', name: 'https://example.org/catalog.pdf' },
      {
        type: 'content_impression',
        props: { content_name: 'Hero', content_piece: 'sale.png', content_target: 'https://example.org/sale' },
      },
      { type: 'content_interaction', props: { content_name: 'Hero', content_piece: 'sale.png' } },
      { type: 'product_view', items: [{ sku: 'MUG-01', name: 'Mug', category: 'Kitchen', price: 14.9 }] },
      { type: 'cart_update', items: [{ sku: 'MUG-01', price: 14.9, quantity: 2 }], revenue: 29.8 },
      {
        type: 'order',
        order_id: 'A-10023',
        revenue: 34.7,
        subtotal: 29.8,
        tax: 4.76,
        shipping: 4.9,
        currency: 'EUR',
        items: [{ sku: 'MUG-01', price: 14.9, quantity: 2 }],
      },
    ]);
  });

  test('20 queued events trigger a send; AppState background writes the queue and sends', async () => {
    const f = fakeFetch();
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const c = client({ storage, deps: { fetch: f.fetch, appState: true } });
    await c.ready;
    for (let i = 0; i < 19; i++) c.trackEvent(`e${i}`);
    await tick();
    expect(f.requests).toHaveLength(0);
    c.trackEvent('e19');
    await tick();
    expect(f.requests).toHaveLength(1);

    const g = fakeFetch(() => new Promise<Response>(() => {})); // never answers
    const s2 = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const d = client({ storage: s2, deps: { fetch: g.fetch, appState: true } });
    await d.ready;
    d.trackEvent('bg');
    AppState.emit('background');
    await tick();
    expect(s2.queue().map((e) => e.name)).toEqual(['bg']);
    expect(g.requests).toHaveLength(1);
  });

  test('with NetInfo every event carries the network type of its time', async () => {
    let listener: ((s: { type?: string; isConnected?: boolean | null }) => void) | undefined;
    const unsubscribe = vi.fn();
    const netInfo = {
      addEventListener: (l: typeof listener) => {
        listener = l;
        return unsubscribe;
      },
    };
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch, netInfo } });
    await c.ready;
    c.trackEvent('unknown');
    listener?.({ type: 'wifi', isConnected: true });
    c.trackEvent('wifi');
    listener?.({ type: 'cellular', isConnected: false });
    c.trackEvent('offline');
    listener?.({ type: 'vpn', isConnected: true });
    c.trackEvent('vpn');
    await c.flush();
    expect(sent(f).map((e) => (e.app as Record<string, string>).network_type)).toEqual([
      undefined,
      'wifi',
      'offline',
      'other',
    ]);
    await c.dispose();
    expect(unsubscribe).toHaveBeenCalled();
  });

  test('with NetInfo the queue is sent when the network returns, ignoring a backoff; the update keeps waiting', async () => {
    let listener: ((s: { type?: string; isConnected?: boolean | null }) => void) | undefined;
    const netInfo = {
      addEventListener: (l: typeof listener) => {
        listener = l;
        return () => {};
      },
    };
    const stored = JSON.stringify([JSON.stringify({ site: 7, type: 'event', name: 'old', ts: Date.now() })]);
    const storage = new MemoryStorage({ 'adnek.queue': stored, 'adnek.version': '2.3.0' }); // app_update pending
    const f = fakeFetch((_, n) => res(n === 0 ? 503 : 202));
    const c = client({ storage, deps: { fetch: f.fetch, netInfo } });
    await c.ready;
    await tick();
    expect(f.requests).toHaveLength(1); // the backlog failed: backing off for seconds
    listener?.({ type: 'wifi', isConnected: true }); // not a return: it was not offline
    listener?.({ type: 'none', isConnected: false });
    await tick();
    expect(f.requests).toHaveLength(1);
    listener?.({ type: 'wifi', isConnected: true });
    await tick();
    expect(f.requests).toHaveLength(2);
    expect(sent(f).map((e) => e.name ?? e.type)).toEqual(['old', 'old']);
    await c.flush();
    expect(sent(f).map((e) => e.type)).toEqual(['event', 'event', 'app_update']);
  });

  test('a dimension goes with every later event until cleared; own props win', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    c.setDimension('plan', ' pro ');
    c.setDimension('bad key', 'x');
    c.trackScreen('Home');
    c.trackEvent('signup', { props: { plan: 'trial' } });
    c.trackEvent('many', { props: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])) });
    c.setDimension('plan', null);
    c.trackEvent('after');
    await c.flush();
    const [home, signup, many, after] = sent(f);
    expect(home?.props).toEqual({ plan: 'pro' });
    expect(signup?.props).toEqual({ plan: 'trial' });
    expect(many?.props).not.toHaveProperty('plan'); // at most 30 props
    expect(after?.props).toBeUndefined();
  });
});

describe('visitors, consent and opt-out', () => {
  test('webViewUrl carries the consented id only', async () => {
    const c0 = clock();
    const c = client({ deps: { now: c0.now } });
    await c.ready;
    const page = 'https://shop.example/a?x=a%20b&adnek_xd=old#top';
    expect(c.webViewUrl(page)).toBe('https://shop.example/a?x=a%20b#top');
    c.setConsent(true);
    const seconds = Math.floor(c0.now() / 1000).toString(36);
    expect(c.webViewUrl(page)).toBe(`https://shop.example/a?x=a%20b&adnek_xd=${c.visitorId}.${seconds}#top`);
    expect(c.webViewUrl('mailto:a@example.com')).toBe('mailto:a@example.com');
    c.setOptOut(true);
    expect(c.webViewUrl('https://shop.example/')).toBe('https://shop.example/');
  });

  test('cookieless by default: per-launch vid in memory, nothing identifying stored', async () => {
    const storage = new MemoryStorage();
    const c = client({ storage });
    await c.ready;
    expect(c.visitorId).toMatch(/^[0-9a-f]{16}$/);
    expect(c.hasConsent).toBe(false);
    await c.dispose();
    expect([...storage.data.keys()].sort()).toEqual(['adnek.queue', 'adnek.version']);
    const d = client({ storage });
    await d.ready;
    expect(d.visitorId).not.toBe(c.visitorId);
  });

  test('consent stores a random install id, kept by later launches; uid only with consent', async () => {
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const f = fakeFetch();
    const c = client({ storage, deps: { fetch: f.fetch } });
    c.setUserId('customer-4711');
    c.trackEvent('before');
    c.setConsent(true);
    c.trackEvent('after');
    await c.flush();
    const [before, after] = sent(f);
    expect(before?.uid).toBeUndefined();
    expect(before?.consent).toBeUndefined();
    expect(after).toMatchObject({ consent: true, uid: 'customer-4711', vid: c.visitorId });
    expect(storage.data.get('adnek.vid')).toBe(c.visitorId);
    await c.dispose();

    const d = client({ storage });
    await d.ready;
    expect(d.hasConsent).toBe(true);
    expect(d.visitorId).toBe(c.visitorId);
  });

  test('withdrawing consent deletes the install id and rewrites the stored queue at once', async () => {
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const c = client({ storage, deps: { fetch: fakeFetch(() => res(503)).fetch } });
    c.setConsent(true);
    c.setUserId('customer-4711');
    c.trackEvent('queued');
    await c.ready;
    const installId = c.visitorId;
    c.setConsent(false);
    await tick();
    expect(storage.data.has('adnek.vid')).toBe(false);
    const [e] = storage.queue();
    expect(e?.name).toBe('queued');
    expect(e?.consent).toBeUndefined();
    expect(e?.uid).toBeUndefined();
    expect(e?.vid).not.toBe(installId);
    expect(e?.vid).toBe(c.visitorId);
    expect(JSON.stringify(storage.queue())).not.toContain(installId);
  });

  test('opt-out clears the queue, stops tracking and is persisted', async () => {
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const f = fakeFetch();
    const c = client({ storage, deps: { fetch: f.fetch } });
    c.trackEvent('a');
    c.setOptOut(true);
    c.trackEvent('b');
    await c.flush();
    await tick();
    expect(f.requests).toHaveLength(0);
    expect(storage.queue()).toEqual([]);
    expect(storage.data.get('adnek.optout')).toBe('true');
    await c.dispose();

    const d = client({ storage, deps: { fetch: f.fetch } });
    d.trackEvent('c');
    await d.flush();
    expect(f.requests).toHaveLength(0);
    d.setOptOut(false);
    d.trackEvent('d');
    await d.flush();
    expect(sent(f).map((e) => e.name)).toEqual(['d']);
    expect(storage.data.has('adnek.optout')).toBe(false);
  });

  test('opting out while a batch is in flight stops the rest of the batch work', async () => {
    let c: AdnekClient | undefined;
    const f = fakeFetch((_, n) => {
      if (n === 0) {
        c?.setOptOut(true);
        return res(400, 'no list'); // would retry each event alone
      }
      return res(202);
    });
    c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    c.trackEvent('a');
    c.trackEvent('b');
    await c.flush();
    expect(f.requests).toHaveLength(1);
  });
});

describe('installs and updates', () => {
  test('app_install on the first launch, app_update with the previous version, nothing after', async () => {
    const storage = new MemoryStorage();
    const f = fakeFetch();
    const c = client({ storage, deps: { fetch: f.fetch } });
    c.trackScreen('Home');
    await c.flush();
    await c.dispose();
    expect(sent(f).map((e) => e.type)).toEqual(['app_install', 'pageview']);

    const g = fakeFetch();
    const d = client({ storage, deps: { fetch: g.fetch, context: { ...ctx, version: '2.5.0' } } });
    d.trackScreen('Home');
    await d.flush();
    await d.dispose();
    expect(sent(g).map((e) => e.type)).toEqual(['app_update', 'pageview']);
    expect(sent(g)[0]?.props).toEqual({ prev_version: '2.4.1' });

    const h = fakeFetch();
    const e = client({ storage, deps: { fetch: h.fetch, context: { ...ctx, version: '2.5.0' } } });
    e.trackScreen('Home');
    await e.flush();
    expect(sent(h).map((x) => x.type)).toEqual(['pageview']);
  });

  test('app_install waits for the first event and takes its URL and campaign', async () => {
    const f = fakeFetch();
    const c = client({ deps: { fetch: f.fetch } });
    c.trackDeepLink('https://example.com/x?utm_source=ad');
    c.trackScreen('Sale');
    await c.flush();
    const [install, view] = sent(f);
    expect(install?.type).toBe('app_install');
    expect(install?.url).toBe('app://com.example.shop/sale?utm_source=ad');
    expect(view?.url).toBe(install?.url);
    expect((install?.ts as number) <= (view?.ts as number)).toBe(true);
  });

  test('without an event the install goes out with the next flush', async () => {
    const f = fakeFetch();
    const c = client({ deps: { fetch: f.fetch } });
    await c.flush();
    expect(sent(f).map((e) => [e.type, e.url])).toEqual([['app_install', 'app://com.example.shop/']]);
  });
});

describe('exceptions', () => {
  test('type, scrubbed message, fatal flag, bounded stack', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    const err = new TypeError('no user a@b.example for card 4111111111111111');
    err.stack = `TypeError: no user a@b.example\n    at checkout (index.android.bundle:1:2345)\n${'x'.repeat(20_000)}`;
    c.trackException(err);
    c.trackException('plain string', { fatal: true });
    await c.flush();
    const [a, b] = sent(f);
    expect(a).toMatchObject({
      type: 'exception',
      name: 'TypeError',
      props: { message: 'no user <email> for card <num>', fatal: '0' },
    });
    expect(a?.stack).toMatch(/^TypeError: no user <email>\n {4}at checkout \(index.android.bundle:1:2345\)/);
    expect(String(a?.stack).length).toBe(16 * 1024);
    expect(b).toMatchObject({ name: 'string', props: { message: 'plain string', fatal: '1' } });
    expect(b?.stack).toBeUndefined();
  });

  test('at most 5 exceptions per type and minute', async () => {
    const c0 = clock();
    const f = fakeFetch();
    const c = client({
      storage: new MemoryStorage({ 'adnek.version': '2.4.1' }),
      deps: { fetch: f.fetch, now: c0.now },
    });
    for (let i = 0; i < 8; i++) c.trackException(new RangeError(`r${i}`));
    c.trackException(new TypeError('other type'));
    c0.advance(60_000);
    c.trackException(new RangeError('next minute'));
    await c.flush();
    const names = sent(f).map((e) => e.name);
    expect(names.filter((n) => n === 'RangeError')).toHaveLength(maxExceptionsPerMinute + 1);
    expect(names).toContain('TypeError');
  });

  test('an error raised while reporting an error is not reported', async () => {
    const f = fakeFetch();
    const c = client({ storage: new MemoryStorage({ 'adnek.version': '2.4.1' }), deps: { fetch: f.fetch } });
    const evil = {
      get constructor(): never {
        c.trackException(new Error('inner'));
        throw new Error('getter failed');
      },
    };
    expect(() => c.trackException(evil)).not.toThrow();
    await c.flush();
    expect(sent(f).filter((e) => e.type === 'exception')).toHaveLength(0);
  });

  test('failed storage writes are logged, never thrown, so captureErrors cannot loop', async () => {
    const storage = new MemoryStorage();
    storage.failWrites = true;
    const c = client({ storage, config: { debug: true } });
    c.trackException(new Error('x'), { fatal: true });
    c.setConsent(true);
    await c.flush();
    await expect(c.dispose()).resolves.toBeUndefined();
    expect(vi.mocked(console.log).mock.calls.some(([m]) => String(m).includes('could not store'))).toBe(true);
  });
});

describe('captureErrors', () => {
  const g = globalThis as Record<string, unknown>;
  afterEach(() => {
    delete g.ErrorUtils;
    delete g.HermesInternal;
    resetCaptureErrors();
  });

  function installErrorUtils(previous: (e: unknown, fatal?: boolean) => void) {
    let handler = previous;
    g.ErrorUtils = { getGlobalHandler: () => handler, setGlobalHandler: (h: typeof handler) => (handler = h) };
    return (e: unknown, fatal?: boolean) => handler(e, fatal);
  }

  const init = () =>
    Adnek.init({ endpoint: 'https://analytics.example.com', siteId: 7, appId: 'com.example.shop', appVersion: '1' });

  test('chains the previous global handler; fatal errors wait for the queue write first', async () => {
    const calls: string[] = [];
    const raise = installErrorUtils((e, fatal) => calls.push(`previous ${(e as Error).message} ${fatal}`));
    await init();
    captureErrors();
    captureErrors(); // once only
    raise(new Error('soft'), false);
    expect(calls).toEqual(['previous soft false']);
    raise(new Error('boom'), true);
    expect(calls).toHaveLength(1); // previous runs after the write
    await tick();
    expect(calls).toEqual(['previous soft false', 'previous boom true']);
  });

  test('the previous handler runs even when reporting fails', async () => {
    const calls: unknown[] = [];
    const raise = installErrorUtils((e) => calls.push(e));
    await init();
    captureErrors();
    const evil = {
      get constructor(): never {
        throw new Error('getter failed');
      },
    };
    raise(evil, false);
    raise(evil, true);
    await tick();
    expect(calls).toEqual([evil, evil]);
  });

  test('web: window errors and rejections are reported even where Metro defines ErrorUtils, each error once', async () => {
    Platform.OS = 'web';
    const listeners: Record<string, (ev: Record<string, unknown>) => void> = {};
    g.addEventListener = (type: string, l: (ev: Record<string, unknown>) => void) => (listeners[type] = l);
    const raise = installErrorUtils((e) => listeners.error?.({ error: e })); // Metro's web default rethrows
    try {
      await Adnek.init({ endpoint: 'https://a.example.com', siteId: 7, appId: 'shop.example.com', debug: true });
      captureErrors();
      listeners.unhandledrejection?.({ reason: new Error('rejected') });
      raise(new Error('thrown'), false);
      await tick();
      const queued = vi
        .mocked(console.log)
        .mock.calls.map(([m]) => String(m))
        .filter((m) => m.includes('"type":"exception"'));
      expect(queued.map((m) => /"message":"(\w+)"/.exec(m)?.[1])).toEqual(['rejected', 'thrown']);
    } finally {
      delete g.addEventListener;
    }
  });

  test('chains into Hermes rejection tracking', async () => {
    let options: { onUnhandled: (id: number, r: unknown) => void } | undefined;
    installErrorUtils(() => {});
    g.HermesInternal = { enablePromiseRejectionTracker: (o: typeof options) => (options = o) };
    captureErrors();
    expect(options).toBeDefined();
    expect(() => options?.onUnhandled(1, new Error('rejected'))).not.toThrow();

    resetCaptureErrors();
    options = undefined;
    captureErrors({ promiseRejections: false });
    expect(options).toBeUndefined();
  });

  test('a fatal error while a launch link is awaited is still written before reportFatal resolves', async () => {
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const c = client({ storage, deps: { linkWait: 60_000 } });
    c.trackDeepLink(new Promise<string>(() => {}));
    c.trackScreen('Home'); // held for the link
    await c.reportFatal(new Error('crash'));
    expect(storage.queue().map((e) => e.type)).toEqual(['exception']);
  });

  test('reportFatal resolves once the fatal exception is written to the queue', async () => {
    const f = fakeFetch();
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const c = client({ storage, deps: { fetch: f.fetch } });
    await c.reportFatal(new Error('crash'));
    expect(storage.queue().map((e) => [e.type, (e.props as Record<string, string>)?.fatal])).toContainEqual([
      'exception',
      '1',
    ]);
  });
});

describe('init and robustness', () => {
  test('Adnek.init never throws: invalid endpoint or site id leave tracking off', async () => {
    await expect(Adnek.init({ endpoint: 'http://analytics.example.com', siteId: 1 })).resolves.toBeUndefined();
    await expect(Adnek.init({ endpoint: 'https://analytics.example.com', siteId: 0 })).resolves.toBeUndefined();
    await expect(Adnek.init(undefined as never)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledTimes(3);
    expect(() => Adnek.trackEvent('x')).not.toThrow();
    await expect(Adnek.flush()).resolves.toBeUndefined();
  });

  test('Adnek.init without AsyncStorage keeps events in memory and resolves', async () => {
    await expect(
      Adnek.init({
        endpoint: 'https://analytics.example.com',
        siteId: 1,
        appId: 'com.example.shop',
        appVersion: '1.0',
      }),
    ).resolves.toBeUndefined();
    expect(vi.mocked(console.warn).mock.calls.some(([m]) => String(m).includes('in memory'))).toBe(true);
    expect(await Adnek.isOptedOut()).toBe(false);
  });

  test('unusable storage: start completes and events are sent from memory, no install event', async () => {
    const storage = new MemoryStorage();
    storage.failReads = true;
    const f = fakeFetch();
    const c = client({ storage, deps: { fetch: f.fetch } });
    c.trackEvent('x');
    await c.flush();
    expect(sent(f).map((e) => e.type)).toEqual(['event']);
  });

  test('a storage that never answers is given up after storageWait; calls and flush go on in memory', async () => {
    const hanging = {
      getItem: () => new Promise<string>(() => {}),
      setItem: async () => {},
      removeItem: async () => {},
    };
    const f = fakeFetch();
    const c = client({ storage: hanging, deps: { fetch: f.fetch, storageWait: 20 } });
    c.trackEvent('x');
    await c.flush();
    expect(sent(f).map((e) => e.name)).toEqual(['x']);
  });

  test('flush resolves when the network fails', async () => {
    const c = client({ deps: { fetch: fakeFetch(() => new Error('offline')).fetch } });
    c.trackEvent('x');
    await expect(c.flush()).resolves.toBeUndefined();
  });

  test('Expo Go without appVersion in the config warns', async () => {
    const c = client({ deps: { context: { ...ctx, expoGo: true, version: '' } } });
    await c.ready;
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Expo Go'));
  });

  test('no app id: warns and tracks nothing', async () => {
    const f = fakeFetch();
    const c = client({ deps: { fetch: f.fetch, context: { ...ctx, appId: '' } } });
    c.trackEvent('x');
    await c.flush();
    expect(f.requests).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('no app id'));
  });

  test('dry run sends nothing, not even events queued by an earlier launch, and keeps them', async () => {
    const stored = JSON.stringify([JSON.stringify({ type: 'event', name: 'old', ts: Date.now() })]);
    const storage = new MemoryStorage({ 'adnek.queue': stored, 'adnek.version': '2.4.1' });
    const f = fakeFetch();
    const c = client({ storage, config: { dryRun: true }, deps: { fetch: f.fetch } });
    c.trackEvent('new');
    await c.flush();
    await c.dispose();
    expect(f.requests).toHaveLength(0);
    expect(storage.data.get('adnek.queue')).toBe(stored);
    expect(
      vi.mocked(console.log).mock.calls.some(([m]) => String(m).includes('dry run: {"site":7,"type":"event"')),
    ).toBe(true);
  });

  test('a dry run writes nothing to storage: no version marker, install id or opt-out', async () => {
    const storage = new MemoryStorage();
    const c = client({ storage, config: { dryRun: true } });
    c.setConsent(true);
    c.setOptOut(true);
    c.setOptOut(false);
    c.trackEvent('x');
    await c.flush();
    await tick();
    await c.dispose();
    expect(storage.writes).toBe(0);
    expect([...storage.data.keys()]).toEqual([]);
  });

  test('the storage option is used (other bundlers, e.g. a localStorage adapter): an opt-out is kept', async () => {
    const storage = new MemoryStorage();
    await Adnek.init({ endpoint: 'https://a.example.com', siteId: 7, appId: 'shop', appVersion: '1', storage });
    Adnek.setOptOut(true);
    await tick();
    expect(storage.data.get('adnek.optout')).toBe('true');
    await Adnek.init(undefined as never); // disposes it
  });

  test('a re-init (Fast Refresh) reads storage after the old final write, keeps the vid and the launch campaign', async () => {
    const f = fakeFetch();
    vi.stubGlobal('fetch', f.fetch);
    try {
      const storage = new MemoryStorage({ 'adnek.version': '1' });
      const write = storage.setItem.bind(storage);
      storage.setItem = async (k, v) => {
        await tick(); // a native write takes a while
        return write(k, v);
      };
      const config = { endpoint: 'https://a.example.com', siteId: 7, appId: 'shop', appVersion: '1', storage };
      const link = 'shop://x?utm_source=reinit';
      await Adnek.init(config);
      Adnek.trackDeepLink(Promise.resolve(link));
      Adnek.trackEvent('before'); // in memory: the queue write is delayed
      await tick();
      const ready = Adnek.init(config); // as Fast Refresh does
      Adnek.trackDeepLink(Promise.resolve(link)); // the app passes the launch link again
      Adnek.trackScreen('Home');
      await ready;
      await tick();
      Adnek.init(config);
      Adnek.trackDeepLink(Promise.resolve(link));
      Adnek.trackScreen('Cart');
      await tick();
      await Adnek.flush();
      const events = sent(f);
      expect(events.map((e) => [e.name ?? e.title, e.url])).toEqual([
        ['before', 'app://shop/'],
        ['Home', 'app://shop/home?utm_source=reinit'],
        ['Cart', 'app://shop/cart'],
      ]);
      expect(new Set(events.map((e) => e.vid)).size).toBe(1);
    } finally {
      await Adnek.init(undefined as never);
      vi.unstubAllGlobals();
    }
  });

  test('a disposed instance ignores its send in flight and never writes its queue again', async () => {
    let answer: (r: Response) => void = () => {};
    const f = fakeFetch(() => new Promise<Response>((r) => (answer = r)));
    const storage = new MemoryStorage({ 'adnek.version': '2.4.1' });
    const c = client({ storage, deps: { fetch: f.fetch } });
    c.trackEvent('x');
    const flushing = c.flush();
    await tick();
    await c.dispose();
    const writes = storage.writes;
    answer(res(202));
    await flushing;
    c.trackEvent('y');
    await tick();
    expect(storage.writes).toBe(writes);
    expect(storage.queue().map((e) => e.name)).toEqual(['x']);
  });

  test('sdkVersion matches package.json', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { version: string };
    expect(sdkVersion).toBe(pkg.version);
  });
});

describe('launch links', () => {
  test('screens tracked while the launch link promise is pending wait for it and carry its campaign', async () => {
    const f = fakeFetch();
    const c = client({ deps: { fetch: f.fetch } });
    let resolve: (u: string | null) => void = () => {};
    c.trackDeepLink(new Promise<string | null>((r) => (resolve = r)));
    c.trackScreen('Home'); // the app renders before the link is known
    await c.ready;
    await c.flush(); // the install waits too
    expect(f.requests).toHaveLength(0);
    resolve('https://example.com/?utm_source=ad&utm_campaign=xmas');
    await tick();
    await c.flush();
    expect(sent(f).map((e) => [e.type, e.url])).toEqual([
      ['app_install', 'app://com.example.shop/home?utm_source=ad&utm_campaign=xmas'],
      ['pageview', 'app://com.example.shop/home?utm_source=ad&utm_campaign=xmas'],
    ]);
  });

  test('a launch link that never settles or fails holds events at most linkWait', async () => {
    const f = fakeFetch();
    const c = client({
      storage: new MemoryStorage({ 'adnek.version': '2.4.1' }),
      deps: { fetch: f.fetch, linkWait: 20 },
    });
    c.trackDeepLink(new Promise<string>(() => {}));
    c.trackDeepLink(Promise.reject(new Error('no link')));
    c.trackDeepLink(Promise.resolve(null));
    c.trackScreen('Home');
    await new Promise((r) => setTimeout(r, 40));
    await c.flush();
    expect(sent(f).map((e) => e.url)).toEqual(['app://com.example.shop/home']);
  });
});

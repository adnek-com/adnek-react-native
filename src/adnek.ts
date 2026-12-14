import { AppState, type NativeEventSubscription, Platform } from 'react-native';
import {
  type AppContext,
  appObject,
  loadContext,
  loadOptional,
  type NetInfoLike,
  networkType,
  userAgent,
} from './context';
import { Dispatcher, type Fetch } from './dispatcher';
import {
  cleanProps,
  clip,
  clipBytes,
  crossDomainUrl,
  finite,
  isCurrency,
  isHttpUrl,
  isMoney,
  isPropKey,
  maxItems,
  maxName,
  maxOrderId,
  maxProps,
  maxPropValue,
  maxQuantity,
  maxSku,
  maxStackBytes,
  maxTitle,
  maxUrl,
  maxUserId,
  scrub,
  slugPath,
  utf8Length,
} from './limits';
import { EventQueue, persist, type Storage } from './queue';
import type { AdnekConfig, AdnekItem, AdnekOrder } from './types';

declare const require: (id: string) => unknown;
declare const __DEV__: boolean | undefined;

/** Whether this is a development build (React Native's `__DEV__`; false where it is not defined). */
export const isDev = (): boolean => typeof __DEV__ !== 'undefined' && !!__DEV__;

const optOutKey = 'adnek.optout';
const installIdKey = 'adnek.vid';
const versionKey = 'adnek.version';

/** Queued events are sent at least this often, and as soon as `flushAt` are queued. */
export const flushInterval = 30_000;
export const flushAt = 20;
/** At most this many exceptions per type and minute are kept. */
export const maxExceptionsPerMinute = 5;
/** The same screen tracked again within this many ms is one view (React StrictMode's double mount). */
export const screenRepeatWindow = 1000;

type Fields = Record<string, unknown>;

/** Replaceable dependencies (tests). `storage: null` means unusable storage. */
export interface Deps {
  storage: Storage | null;
  fetch: Fetch;
  now?: () => number;
  random?: () => number;
  context?: AppContext;
  /** Whether AppState changes trigger sends (off in tests). */
  appState?: boolean;
  /** Bound on waiting for the queue write before a fatal error ends the app. */
  fatalWait?: number;
  /** Bound on waiting for a launch link promise passed to trackDeepLink. */
  linkWait?: number;
  /** Bound on waiting for the stored state at start. */
  storageWait?: number;
  /** Settles once the previous instance's final queue write is done (re-init); storage is read after it. */
  after?: Promise<unknown>;
  /** @react-native-community/netinfo, if installed: the network type of every event. */
  netInfo?: NetInfoLike;
  /** State shared by all instances of this JS runtime (Fast Refresh re-inits); a fresh one by default. */
  runtime?: Runtime;
}

/** What survives a re-init in the same JS runtime (Fast Refresh): one launch keeps one visitor and one campaign. */
export interface Runtime {
  /** The per-launch visitor id. */
  vid?: string;
  /** Campaign query of the last deep link, waiting for the next screen view. */
  campaign?: string;
  /** The launch link already applied: a re-init passing `Linking.getInitialURL()` again does not repeat it. */
  launchLink?: string;
}

/** A link, or the promise of one (`Linking.getInitialURL()`). */
export type DeepLink = string | null | undefined | PromiseLike<string | null | undefined>;

const warn = (m: string): undefined => {
  console.warn(`[adnek] ${m}`);
  return undefined;
};

/** One SDK instance. Apps use the `Adnek` object; this class is exported for tests. */
export class AdnekClient {
  /** Resolves once stored state is loaded; never rejects. */
  readonly ready: Promise<void>;

  private readonly now: () => number;
  private readonly launchVid: string;
  private storage: Storage | undefined;
  private ctx: AppContext | undefined;
  private queue = new EventQueue(undefined, null);
  private dispatcher: Dispatcher | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private appStateSub: NativeEventSubscription | undefined;
  private netSub: (() => void) | undefined;
  private network = ''; // app.network_type, from NetInfo

  private isReady = false;
  private disabled = false;
  private disposed = false;
  // Calls waiting for ready; `urgent` ones (fatal errors) do not wait for launch links.
  private readonly pending: { f: () => void; urgent: boolean }[] = [];
  private holds = 0; // launch links being awaited: calls wait in `pending` meanwhile

  private optOut = false;
  private installId: string | undefined; // set = consent given
  private userId: string | undefined;
  private readonly dimensions = new Map<string, string>(); // props added to every event (setDimension)
  private screenUrl = '';
  private lastScreen: { key: string; ts: number } | undefined;
  private readonly rt: Runtime;

  /**
   * app_install / app_update of this launch. It waits for the first event and takes its URL (with a deep link's
   * campaign), so the install shares the visit, entry screen and campaign of the first screen instead of opening a
   * visit of its own at `app://<app id>/`. Without an event it goes out with the next flush.
   */
  private launch: { type: string; fields: Fields; ts: number } | undefined;

  private reporting = false;
  private exceptionMinute = 0;
  private readonly exceptionCounts = new Map<string, number>();
  private readonly reported = new WeakSet<object>();

  constructor(
    readonly config: AdnekConfig,
    private readonly url: string,
    private readonly deps: Deps,
  ) {
    this.now = deps.now ?? Date.now;
    this.rt = deps.runtime ?? {};
    this.rt.vid ??= randomHex(deps.random);
    this.launchVid = this.rt.vid;
    try {
      this.netSub = deps.netInfo?.addEventListener((s) => {
        const wasOffline = this.network === 'offline';
        this.network = networkType(s);
        // Back online: send the queue now, ignoring a running backoff; app_install/app_update keep waiting.
        if (wasOffline && this.network !== 'offline') void this.dispatcher?.flush(true);
      });
    } catch {}
    this.ready = this.start().catch((e: unknown) => {
      this.disabled = true;
      this.isReady = true;
      this.pending.length = 0;
      warn(`could not start, tracking is off for this launch: ${String(e)}`);
    });
  }

  private async start(): Promise<void> {
    const { config, deps } = this;
    const ctx = deps.context ?? loadContext(config);
    this.ctx = ctx;
    if (ctx.expoGo && (!ctx.appId || !ctx.version)) {
      warn('running in Expo Go, whose own app id and version are not used: set appId and appVersion in the config');
    } else if (!ctx.appId) {
      warn('no app id: set appId in the config, or install expo-application or react-native-device-info');
    } else if (!ctx.version) {
      warn('no app version: set appVersion in the config, or install expo-application');
    }
    if (!ctx.appId) this.disabled = true;

    let prev: string | null;
    let stored: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const s = deps.storage;
      if (!s) {
        throw new Error(
          'AsyncStorage is not available: install @react-native-async-storage/async-storage or pass storage',
        );
      }
      // After a re-init (Fast Refresh) the previous instance's final queue write goes first, or it would be lost.
      const read = Promise.resolve(deps.after).then(() =>
        Promise.all([s.getItem(EventQueue.key), s.getItem(optOutKey), s.getItem(installIdKey), s.getItem(versionKey)]),
      );
      const [q, optOut, vid, version] = await Promise.race([
        read,
        new Promise<never>((_, reject) => {
          // A storage that never answers must not hold the app's calls (and flush) forever.
          timer = setTimeout(() => reject(new Error('AsyncStorage did not answer')), deps.storageWait ?? 5000);
        }),
      ]);
      clearTimeout(timer);
      this.storage = s;
      stored = q;
      this.optOut = optOut === 'true';
      this.installId = vid && /^[0-9a-f]{16}$/.test(vid) ? vid : undefined;
      prev = version;
    } catch (e) {
      clearTimeout(timer);
      warn(`storage unusable, events are kept in memory for this launch only: ${String(e)}`);
      prev = ctx.version; // unknown: no install or update event
    }
    if (this.disposed) return;
    // A dry run neither sends nor touches the stored queue.
    this.queue = new EventQueue(config.dryRun ? undefined : this.storage, config.dryRun ? null : stored, this.log);
    this.screenUrl = `app://${ctx.appId}/`;
    this.dispatcher = new Dispatcher({
      queue: this.queue,
      fetch: deps.fetch,
      url: this.url,
      // Browsers (react-native-web) forbid the header, and the collector's CORS allows only Content-Type: there the
      // browser's own agent is used, as for the web tracker. Natively it is required: React Native's default agent
      // on Android (okhttp/x) is dropped as a bot.
      headers: {
        'content-type': 'application/json',
        ...(Platform.OS === 'web' ? {} : { 'user-agent': userAgent(ctx) }),
      },
      // The send when the tab is hidden must outlive the page; one request at a time, batches stay under 64 KiB.
      keepalive: Platform.OS === 'web',
      log: this.log,
      now: this.now,
      random: deps.random,
    });
    if (this.optOut) this.queue.clear();

    const ts = this.now();
    if (prev === null) {
      this.launch = { type: 'app_install', fields: {}, ts };
    } else if (prev !== ctx.version) {
      this.launch = { type: 'app_update', fields: { props: { prev_version: clip(prev, maxPropValue) } }, ts };
    }
    if (prev !== ctx.version) this.store((s) => s.setItem(versionKey, ctx.version));

    this.isReady = true;
    this.drain();

    this.timer = setInterval(() => {
      this.releaseLaunch();
      void this.dispatcher?.flush();
    }, flushInterval);
    if (deps.appState !== false) {
      this.appStateSub = AppState.addEventListener('change', (state) => {
        if (state === 'background' || state === 'inactive') {
          this.releaseLaunch();
          void this.queue.save();
        }
        void this.dispatcher?.flush();
      });
    }
    if (this.queue.length > 0) void this.dispatcher.flush();
  }

  /** Stops timers and listeners. Queued events stay stored and are sent after the next init. */
  dispose(): Promise<void> {
    this.disposed = true;
    this.netSub?.();
    if (!this.dispatcher) return Promise.resolve();
    this.releaseLaunch();
    clearInterval(this.timer);
    this.appStateSub?.remove();
    this.dispatcher.dispose();
    return this.queue.close();
  }

  // --- privacy ---

  /** Whether the user consented (a stored install id is used). */
  get hasConsent(): boolean {
    return this.installId !== undefined;
  }

  get optedOut(): boolean {
    return this.optOut;
  }

  /** The visitor id sent now: the install id with consent, else the per-launch id. */
  get visitorId(): string {
    return this.installId ?? this.launchVid;
  }

  setConsent(granted: boolean): void {
    this.whenReady(() => {
      if (granted) {
        this.installId ??= randomHex(this.deps.random);
        const id = this.installId;
        this.store((s) => s.setItem(installIdKey, id));
      } else {
        this.installId = undefined;
        this.store((s) => s.removeItem(installIdKey));
        void this.queue.rewrite(this.withoutConsent);
      }
    });
  }

  setOptOut(optOut: boolean): void {
    this.whenReady(() => {
      this.optOut = optOut;
      this.store((s) => (optOut ? s.setItem(optOutKey, 'true') : s.removeItem(optOutKey)));
      if (optOut) {
        this.launch = undefined;
        this.queue.clear();
        void this.queue.save();
      }
    });
  }

  setUserId(userId: string | null | undefined): void {
    const id = typeof userId === 'string' ? userId.trim() : '';
    this.whenReady(() => {
      this.userId = id ? clip(id, maxUserId) : undefined;
    });
  }

  setDimension(key: string, value: string | null | undefined): void {
    if (!isPropKey(key)) {
      warn('setDimension needs a key of 1-64 letters, digits, _ . or -');
      return;
    }
    const v = typeof value === 'string' ? value.trim() : '';
    this.whenReady(() => {
      if (v) this.dimensions.set(key, clip(v, maxPropValue));
      else this.dimensions.delete(key);
    });
  }

  /** `url` with the install id as `adnek_xd` (consent only, see `Adnek.webViewUrl`). */
  webViewUrl(url: string): string {
    const id = this.isReady && !this.optOut ? this.installId : undefined;
    return crossDomainUrl(url, id, this.now());
  }

  // --- tracking ---

  trackScreen(name: string, options?: { path?: string }): void {
    const title = String(name ?? '').trim();
    const slug = slugPath(String(options?.path ?? title));
    if (!title && !slug) return void warn('trackScreen needs a name');
    // React StrictMode mounts twice in development: the same screen again within a second is that, not a new view.
    const key = `${slug}\n${title}`;
    const t = this.now();
    if (this.lastScreen?.key === key && t - this.lastScreen.ts < screenRepeatWindow) {
      return void this.log(`ignored a repeated screen view of ${title || slug}`);
    }
    this.lastScreen = { key, ts: t };
    this.track('pageview', () => {
      this.screenUrl = clipBytes(`app://${this.ctx?.appId}/${slug}`, maxUrl);
      const q = this.rt.campaign; // percent-encoded: length = bytes
      this.rt.campaign = undefined;
      const url = q && utf8Length(this.screenUrl) + q.length + 1 <= maxUrl ? `${this.screenUrl}?${q}` : this.screenUrl;
      return { url, title: clip(title || slug, maxTitle) };
    });
  }

  trackEvent(name: string, options?: { value?: number; props?: Record<string, unknown> }): void {
    const n = String(name ?? '').trim();
    if (!n) return void warn('trackEvent needs a name');
    const props = cleanProps(options?.props);
    const value = finite(options?.value);
    this.track('event', () => ({ name: clip(n, maxName), value, props }));
  }

  trackGoal(goalId: number, options?: { revenue?: number }): void {
    if (!Number.isInteger(goalId) || goalId <= 0) return void warn('trackGoal needs a positive goal id');
    const revenue = options?.revenue;
    if (revenue !== undefined && !isMoney(revenue)) return void warn('goal revenue must be 0 to 10^12');
    this.track('event', () => ({ name: `goal:${goalId}`, value: revenue }));
  }

  trackSearch(keyword: string, options?: { category?: string; count?: number }): void {
    const k = String(keyword ?? '').trim();
    if (!k) return void warn('trackSearch needs a keyword');
    const cat = String(options?.category ?? '').trim();
    const count = options?.count;
    const props: Record<string, string> = { search: clip(k, maxPropValue) };
    if (cat) props.search_cat = clip(cat, maxPropValue);
    if (Number.isInteger(count) && (count as number) >= 0) props.search_count = String(count);
    this.track('search', () => ({ props }));
  }

  trackOutlink(url: string): void {
    this.link('outlink', url);
  }

  trackDownload(url: string): void {
    this.link('download', url);
  }

  private link(type: string, url: string): void {
    if (typeof url !== 'string' || !isHttpUrl(url)) {
      return void warn(`${type} needs an absolute http(s) URL of at most ${maxUrl} bytes`);
    }
    this.track(type, () => ({ name: url }));
  }

  trackContentImpression(name: string, options?: { piece?: string; target?: string }): void {
    this.content('content_impression', name, options);
  }

  trackContentInteraction(name: string, options?: { piece?: string; target?: string }): void {
    this.content('content_interaction', name, options);
  }

  private content(type: string, name: string, o?: { piece?: string; target?: string }): void {
    const n = String(name ?? '').trim();
    if (!n) return void warn(`${type} needs a name`);
    const props = cleanProps({ content_name: n, content_piece: o?.piece, content_target: o?.target });
    this.track(type, () => ({ props }));
  }

  trackProductView(item: AdnekItem): void {
    const it = item ? itemFields(item, true) : warn('trackProductView needs an item');
    if (it) this.track('product_view', () => ({ items: [it] }));
  }

  trackCartUpdate(items: AdnekItem[], options: { total: number }): void {
    const its = itemList(items);
    if (!its) return;
    const total = options?.total;
    if (typeof total !== 'number' || !isMoney(total)) return void warn('cart total must be 0 to 10^12');
    this.track('cart_update', () => ({ items: its, revenue: total }));
  }

  trackOrder(order: AdnekOrder): void {
    const id = String(order?.orderId ?? '').trim();
    if (!id || Array.from(id).length > maxOrderId) return void warn(`orderId must be 1-${maxOrderId} characters`);
    const { revenue, subtotal, tax, shipping, discount, currency } = order;
    const money = { revenue, subtotal, tax, shipping, discount };
    if (typeof revenue !== 'number') return void warn('order revenue is required');
    for (const [k, v] of Object.entries(money)) {
      if (v !== undefined && (typeof v !== 'number' || !isMoney(v))) return void warn(`order ${k} must be 0 to 10^12`);
    }
    if (currency !== undefined && !isCurrency(currency)) {
      return void warn('currency must be an ISO 4217 code such as EUR');
    }
    const its = itemList(order.items ?? []);
    if (!its) return;
    this.track('order', () => ({ order_id: id, ...money, currency, items: its }));
  }

  /**
   * Remembers the campaign parameters (`utm_*`, `mtm_*`, `pk_*`) of a link that opened the app; the next
   * `trackScreen` carries them. Other parameters are never sent. Given a promise (`Linking.getInitialURL()`), calls
   * made meanwhile wait until it settles, at most `linkWait` ms, so the first screen and the install get the campaign.
   */
  trackDeepLink(url: DeepLink): void {
    if (url && typeof (url as PromiseLike<unknown>).then === 'function') {
      this.holds++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.deps.linkWait ?? 2000);
      });
      Promise.race([Promise.resolve(url as PromiseLike<string | null | undefined>), timeout])
        .then((u) => {
          // A re-init in the same runtime (Fast Refresh) passes the same launch link again: applied once.
          if (typeof u !== 'string' || u === this.rt.launchLink) return;
          this.rt.launchLink = u;
          // Set at once, ahead of the calls held meanwhile: they are the ones that should carry it.
          const q = campaignQuery(u, this.log);
          if (q) this.rt.campaign = q;
        })
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer);
          this.holds--;
          this.drain();
        });
      return;
    }
    if (typeof url !== 'string') return;
    const q = campaignQuery(url, this.log);
    if (q) {
      this.whenReady(() => {
        this.rt.campaign = q;
      });
    }
  }

  /**
   * A handled or unhandled error. At most `maxExceptionsPerMinute` per type are kept, and an error raised while
   * reporting one is not reported. A fatal error is sent at once.
   */
  trackException(error: unknown, options?: { fatal?: boolean }): void {
    if (this.reporting) return;
    this.reporting = true;
    try {
      if (typeof error === 'object' && error !== null) {
        if (this.reported.has(error)) return; // the same error seen by two handlers (web: ErrorUtils rethrows)
        this.reported.add(error);
      }
      const fatal = !!options?.fatal;
      const type = clip(errorType(error), maxName) || 'Error';
      const minute = Math.floor(this.now() / 60_000);
      if (minute !== this.exceptionMinute) {
        this.exceptionMinute = minute;
        this.exceptionCounts.clear();
      }
      const n = (this.exceptionCounts.get(type) ?? 0) + 1;
      this.exceptionCounts.set(type, n);
      if (n > maxExceptionsPerMinute) {
        this.log(`dropped a ${type}: more than ${maxExceptionsPerMinute} this minute`);
        return;
      }
      const message = clip(scrub(errorMessage(error)), maxPropValue);
      const raw = error instanceof Error && typeof error.stack === 'string' ? error.stack : '';
      const stack = raw ? clipBytes(scrub(raw), maxStackBytes) : undefined;
      const fields = () => ({ name: type, props: { message, fatal: fatal ? '1' : '0' }, stack });
      this.track('exception', fields, fatal);
      if (fatal) void this.flush();
    } catch (e) {
      warn(`could not track an exception: ${String(e)}`);
    } finally {
      this.reporting = false;
    }
  }

  /**
   * Reports an error that is about to end the app and waits (bounded) until the queue is written, so the error is sent
   * at the next launch if the process dies first. Never rejects.
   */
  async reportFatal(error: unknown): Promise<void> {
    this.trackException(error, { fatal: true });
    const wait = this.deps.fatalWait ?? 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.ready.then(() => this.queue.save()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, wait);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Sends queued events now, ignoring a running backoff (not a server's Retry-After). Never rejects. */
  async flush(): Promise<void> {
    await this.ready;
    this.releaseLaunch();
    await this.dispatcher?.flush(true);
  }

  // --- internals ---

  /** Runs `f` once ready and no launch link is awaited; `urgent` (a fatal error) does not wait for launch links. */
  private whenReady(f: () => void, urgent = false): void {
    if (this.isReady && (urgent || this.holds === 0)) f();
    else if (urgent || this.pending.length < 1000) this.pending.push({ f, urgent });
  }

  /** Runs the waiting calls in order; while a launch link is awaited only the urgent ones. */
  private drain(): void {
    if (!this.isReady) return;
    const held: typeof this.pending = [];
    for (const p of this.pending.splice(0)) {
      if (this.holds === 0 || p.urgent) p.f();
      else held.push(p);
    }
    this.pending.unshift(...held);
  }

  /** Queues an event; `fields` runs once the SDK is ready (undefined values are left out). */
  private track(type: string, fields: () => Fields, urgent = false): void {
    const ts = this.now();
    this.whenReady(() => {
      if (this.optOut || this.disabled || this.disposed) return;
      const e = this.event(type, fields(), ts);
      this.releaseLaunch(e.url, ts);
      this.enqueue(e);
    }, urgent);
  }

  /** Queues the pending install/update, with the first event's URL and never later than it (calls before ready). */
  private releaseLaunch(url?: unknown, ts?: number): void {
    const l = this.launch;
    if (!l || (url === undefined && this.holds > 0)) return; // a launch link is awaited: wait for its screen
    this.launch = undefined;
    if (this.optOut || this.disabled) return;
    const fields = url === undefined ? l.fields : { ...l.fields, url };
    this.enqueue(this.event(l.type, fields, Math.min(l.ts, ts ?? l.ts)));
  }

  private event(type: string, fields: Fields, ts: number): Fields {
    const ctx = this.ctx as AppContext;
    const consent = this.installId !== undefined;
    let props = fields.props as Record<string, unknown> | undefined;
    if (this.dimensions.size) {
      props = { ...props }; // an event's own props win
      for (const [k, v] of this.dimensions) {
        if (Object.keys(props).length < maxProps && !Object.hasOwn(props, k)) props[k] = v;
      }
    }
    return {
      site: this.config.siteId,
      type,
      url: this.screenUrl,
      ...fields,
      props,
      ts,
      eid: uuid4(this.deps.random), // kept with the queued event: every retry sends the same id
      vid: this.visitorId,
      consent: consent || undefined,
      uid: consent ? this.userId : undefined,
      app: this.network ? { ...appObject(ctx), network_type: this.network } : appObject(ctx),
      screen: ctx.screen || undefined,
      lang: ctx.lang || undefined,
    };
  }

  private enqueue(e: Fields): void {
    const json = JSON.stringify(e); // drops undefined values
    if (this.config.dryRun) {
      this.log(`dry run: ${json}`);
      return;
    }
    this.log(`queued: ${json}`);
    this.queue.add(json);
    if (this.queue.length >= flushAt) void this.dispatcher?.flush();
  }

  /** `event` without install id, user id and consent flag (consent withdrawn after it was queued). */
  private readonly withoutConsent = (event: string): string => {
    if (!event.includes('"consent":true')) return event;
    try {
      const { consent: _c, uid: _u, ...rest } = JSON.parse(event) as Fields;
      return JSON.stringify({ ...rest, vid: this.launchVid });
    } catch {
      return event;
    }
  };

  private store(write: (s: Storage) => Promise<unknown>): void {
    const s = this.storage;
    if (s && !this.config.dryRun) void persist(() => write(s), this.log); // a dry run writes nothing
  }

  private readonly log = (m: string): void => {
    if (this.config.debug || this.config.dryRun) console.log(`[adnek] ${m}`);
  };
}

function itemFields(i: AdnekItem, view: boolean): Fields | undefined {
  const sku = String(i?.sku ?? '').trim();
  if (!sku || Array.from(sku).length > maxSku) return warn(`item sku must be 1-${maxSku} characters`);
  const { price, quantity: q } = i;
  if (price !== undefined && (typeof price !== 'number' || !isMoney(price))) {
    return warn('item price must be 0 to 10^12');
  }
  if (!view && q !== undefined && (!Number.isInteger(q) || q < 1 || q > maxQuantity)) {
    return warn(`item quantity must be 1-${maxQuantity}`);
  }
  const name = String(i.name ?? '').trim();
  const category = String(i.category ?? '').trim();
  return {
    sku,
    name: name ? clip(name, maxName) : undefined,
    category: category ? clip(category, maxName) : undefined,
    price,
    quantity: view ? undefined : q,
  };
}

function itemList(items: AdnekItem[]): Fields[] | undefined {
  if (!Array.isArray(items)) return warn('items must be an array');
  if (items.length > maxItems) return warn(`at most ${maxItems} items`);
  const out: Fields[] = [];
  for (const i of items) {
    const it = itemFields(i, false);
    if (!it) return undefined;
    out.push(it);
  }
  return out;
}

const campaignParam = /^(utm|mtm|pk)_/i;

/**
 * The campaign parameters of `url` re-encoded as a query string, or undefined. Parsed by hand: React Native's URL
 * polyfill does not implement `searchParams`. A malformed escape ignores the link.
 */
export function campaignQuery(url: string, log: (m: string) => void = () => {}): string | undefined {
  const start = url.indexOf('?');
  if (start < 0) return undefined;
  const end = url.indexOf('#', start);
  const query = url.slice(start + 1, end < 0 ? undefined : end);
  const out: string[] = [];
  try {
    for (const part of query.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const key = decodeURIComponent((eq < 0 ? part : part.slice(0, eq)).replace(/\+/g, ' '));
      if (!campaignParam.test(key)) continue;
      const value = eq < 0 ? '' : decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' '));
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
  } catch (e) {
    log(`ignored a deep link with a malformed query: ${String(e)}`);
    return undefined;
  }
  return out.length ? out.join('&') : undefined;
}

function errorType(e: unknown): string {
  if (e instanceof Error) return e.name || e.constructor?.name || 'Error';
  if (e === null) return 'null';
  if (typeof e === 'object') return (e as object).constructor?.name || 'Object';
  return typeof e;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return String(e.message ?? '');
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e);
  }
}

function randomBytes(n: number, random?: () => number): number[] {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (!random && typeof c?.getRandomValues === 'function') return Array.from(c.getRandomValues(new Uint8Array(n)));
  // ponytail: Hermes has no crypto global; Math.random suffices for random, unguessable-enough anonymous ids that the
  // collector only ever hashes. Install react-native-get-random-values for a CSPRNG and it is used automatically.
  const r = random ?? Math.random;
  return Array.from({ length: n }, () => Math.floor(r() * 256) & 0xff);
}

const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('');

/** 16 lowercase hex characters (a visitor id). */
export const randomHex = (random?: () => number): string => hex(randomBytes(8, random));

/** A random UUID v4 in canonical form. */
export function uuid4(random?: () => number): string {
  const b = randomBytes(16, random);
  b[6] = ((b[6] as number) & 0x0f) | 0x40; // version 4
  b[8] = ((b[8] as number) & 0x3f) | 0x80; // variant 10
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const localHost =
  /^(?:localhost|\[::1\]|127(?:\.\d{1,3}){3}|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9-]+\.local)$/i;

/**
 * `<endpoint>/api/event`, or undefined for an endpoint that is not an https:// origin (plain http only for local and
 * LAN hosts in development).
 */
export function eventUrl(endpoint: string, dev: boolean): string | undefined {
  const m = /^(https?):\/\/([^/?#\s@]+)(\/[^?#\s]*)?$/i.exec(String(endpoint ?? '').trim());
  if (!m) return undefined;
  const scheme = (m[1] as string).toLowerCase();
  const authority = m[2] as string;
  const host = authority.startsWith('[') ? authority.slice(0, authority.indexOf(']') + 1) : authority.split(':')[0];
  if (!host || (scheme !== 'https' && !(dev && localHost.test(host)))) return undefined;
  return `${scheme}://${authority}${(m[3] ?? '').replace(/\/+$/, '')}/api/event`;
}

// --- the public singleton ---

let current: AdnekClient | undefined;
let warnedUninitialized = false;
const runtime: Runtime = {}; // one per JS runtime: a Fast Refresh re-init keeps the launch's visitor and campaign

/** Runs a public call; whatever it throws (odd arguments, a throwing getter) is logged, never thrown into the app. */
function safely(f: () => void): void {
  try {
    f();
  } catch (e) {
    warn(`ignored a failed call: ${String(e)}`);
  }
}

function client(): AdnekClient | undefined {
  if (!current && !warnedUninitialized) {
    warnedUninitialized = true;
    warn('call Adnek.init({ endpoint, siteId }) first; calls before it are dropped');
  }
  return current;
}

function defaultStorage(): Storage | null {
  try {
    const m = require('@react-native-async-storage/async-storage') as { default?: Storage };
    return m.default ?? (m as unknown as Storage);
  } catch {
    return null;
  }
}

let capturing = false;

/** Options for `Adnek.captureErrors`. */
export interface CaptureOptions {
  /**
   * Also report unhandled promise rejections (Hermes and browsers; default true). Hermes keeps a single rejection
   * tracker: if another crash reporter installs one later, it replaces this one.
   */
  promiseRejections?: boolean;
}

interface ErrorUtilsLike {
  getGlobalHandler?: () => ((error: unknown, isFatal?: boolean) => void) | undefined;
  setGlobalHandler: (handler: (error: unknown, isFatal?: boolean) => void) => void;
}

interface RejectionOptions {
  allRejections?: boolean;
  onUnhandled?: (id: number, rejection: unknown) => void;
  onHandled?: (id: number) => void;
}

function report(error: unknown, fatal: boolean): void {
  try {
    current?.trackException(error, { fatal });
  } catch {}
}

/**
 * Reports uncaught errors. Chains React Native's global error handler (`ErrorUtils`, fatal when React Native says so)
 * and, unless turned off, Hermes' unhandled promise rejection tracker (non-fatal); on the web, the window's `error`
 * and `unhandledrejection` events (non-fatal: the page keeps running). Existing handlers keep running and decide as
 * before; for a fatal error the previous handler runs once the queue is written (at most 1 s), so the crash is sent at
 * the next launch. Call once after `Adnek.init`; further calls do nothing.
 */
export function captureErrors(options: CaptureOptions = {}): void {
  if (capturing) return;
  capturing = true;
  const promiseRejections = options.promiseRejections ?? true;
  const g = globalThis as {
    ErrorUtils?: ErrorUtilsLike;
    HermesInternal?: { enablePromiseRejectionTracker?: (o: RejectionOptions) => void };
    addEventListener?: (
      type: string,
      listener: (ev: { error?: unknown; message?: unknown; reason?: unknown }) => void,
    ) => void;
  };
  const eu = g.ErrorUtils;
  if (eu && typeof eu.setGlobalHandler === 'function') {
    const previous = eu.getGlobalHandler?.();
    eu.setGlobalHandler((error, isFatal) => {
      const c = current;
      if (isFatal && c) {
        void c.reportFatal(error).then(() => previous?.(error, isFatal));
        return;
      }
      report(error, !!isFatal);
      previous?.(error, isFatal);
    });
  }
  // Metro bundles define ErrorUtils on the web too, but there uncaught errors and rejections reach only the window.
  if ((Platform.OS === 'web' || !eu) && typeof g.addEventListener === 'function') {
    g.addEventListener('error', (ev) => report(ev.error ?? ev.message, false));
    if (promiseRejections) g.addEventListener('unhandledrejection', (ev) => report(ev.reason, false));
  }
  const tracker = g.HermesInternal?.enablePromiseRejectionTracker;
  if (promiseRejections && eu && typeof tracker === 'function') {
    // Hermes holds one tracker. React Native installs its own in development only, to show rejections in LogBox; it
    // is not public API, so in development ours shows them the same way (console.error / console.warn).
    const dev = isDev();
    tracker.call(g.HermesInternal, {
      allRejections: true,
      onUnhandled: (id, rejection) => {
        report(rejection, false);
        if (dev) console.error(`Uncaught (in promise, id: ${id})`, rejection);
      },
      onHandled: (id) => {
        if (dev) console.warn(`Promise rejection handled (id: ${id})`);
      },
    });
  }
}

/** For tests: forget that captureErrors ran. */
export function resetCaptureErrors(): void {
  capturing = false;
}

/**
 * adnek app analytics. Call `Adnek.init` once at app start; every other method may be called from anywhere and never
 * throws. Privacy by default: without `setConsent(true)` the visitor id is random per app launch and kept in memory
 * only. Nothing is sent after `setOptOut(true)`.
 */
export const Adnek = {
  /**
   * Starts the SDK. Calls made before the returned promise resolves are kept and sent. Never throws or rejects: an
   * invalid config is logged as an error and leaves tracking off; without usable storage events are kept in memory.
   */
  init(config: AdnekConfig): Promise<void> {
    try {
      const previous = current;
      current = undefined;
      const after = previous?.dispose(); // the new instance reads storage after this final write
      const url = eventUrl(config?.endpoint, isDev());
      if (!url) {
        console.error(
          `[adnek] endpoint must be an https:// origin (http:// only for local hosts in development): ${config?.endpoint}`,
        );
        return Promise.resolve();
      }
      if (!Number.isInteger(config.siteId) || config.siteId <= 0) {
        console.error(`[adnek] siteId must be a positive integer: ${config.siteId}`);
        return Promise.resolve();
      }
      const fetch: Fetch = (u, init) => globalThis.fetch(u, init);
      current = new AdnekClient(config, url, {
        storage: config.storage ?? defaultStorage(),
        fetch,
        after,
        runtime,
        netInfo: loadOptional('netinfo') as NetInfoLike | undefined,
      });
      return current.ready;
    } catch (e) {
      console.error(`[adnek] init failed, tracking is off: ${String(e)}`);
      return Promise.resolve();
    }
  },

  /**
   * A screen view: a pageview of `app://<appId>/<path>` titled `name`. `path` defaults to `name` as a slug
   * (`"Order History"` → `order-history`). The first screen after `trackDeepLink` carries its campaign.
   */
  trackScreen(name: string, options?: { path?: string }): void {
    safely(() => client()?.trackScreen(name, options));
  },

  /** A custom event: `name` 1–200 characters, an optional numeric `value` and up to 30 `props`. */
  trackEvent(name: string, options?: { value?: number; props?: Record<string, unknown> }): void {
    safely(() => client()?.trackEvent(name, options));
  },

  /** A manual goal conversion (goal type "manual" in adnek) with optional revenue in the site currency. */
  trackGoal(goalId: number, options?: { revenue?: number }): void {
    safely(() => client()?.trackGoal(goalId, options));
  },

  /** An in-app search; `count` = number of results (0 shows under "No results"). */
  trackSearch(keyword: string, options?: { category?: string; count?: number }): void {
    safely(() => client()?.trackSearch(keyword, options));
  },

  /** A link that leaves the app (absolute http(s) URL). */
  trackOutlink(url: string): void {
    safely(() => client()?.trackOutlink(url));
  },

  /** A file download (absolute http(s) URL). */
  trackDownload(url: string): void {
    safely(() => client()?.trackDownload(url));
  },

  /** A content block was shown (`piece` e.g. the banner image, `target` e.g. the link). */
  trackContentImpression(name: string, options?: { piece?: string; target?: string }): void {
    safely(() => client()?.trackContentImpression(name, options));
  },

  /** A content block was tapped. */
  trackContentInteraction(name: string, options?: { piece?: string; target?: string }): void {
    safely(() => client()?.trackContentInteraction(name, options));
  },

  /** A product detail view. */
  trackProductView(item: AdnekItem): void {
    safely(() => client()?.trackProductView(item));
  },

  /** The whole cart after a change (not the change), with its total. */
  trackCartUpdate(items: AdnekItem[], options: { total: number }): void {
    safely(() => client()?.trackCartUpdate(items, options));
  },

  /** An order, once per `orderId`. */
  trackOrder(order: AdnekOrder): void {
    safely(() => client()?.trackOrder(order));
  },

  /**
   * A link that opened the app: its `utm_*`, `mtm_*` and `pk_*` parameters go with the next screen view. Pass
   * `Linking.getInitialURL()` itself (the promise) right after `init`: calls made meanwhile wait for it (at most 2 s),
   * so the first screen and the install get the launch link's campaign.
   */
  trackDeepLink(url: DeepLink): void {
    safely(() => client()?.trackDeepLink(url));
  },

  /**
   * A handled or unhandled error: its type, message (at most 256 characters) and stack (at most 16 KiB), with e-mail
   * addresses, IPv4 addresses and long digit runs removed. A fatal error is sent at once.
   */
  trackException(error: unknown, options?: { fatal?: boolean }): void {
    safely(() => client()?.trackException(error, options));
  },

  captureErrors,

  /**
   * `true` stores a random install id and sends it with `consent: true`, so later launches are linked. `false` deletes
   * it and rewrites the stored queue at once: queued events lose the install id, the user id and the consent flag.
   */
  setConsent(granted: boolean): void {
    safely(() => client()?.setConsent(granted));
  },

  /** `true` stops tracking and deletes queued events; stored until called with `false`. */
  setOptOut(optOut: boolean): void {
    safely(() => client()?.setOptOut(optOut));
  },

  /** The signed-in user's id (at most 200 characters), `null` after sign-out. Sent only with consent. */
  setUserId(userId: string | null): void {
    safely(() => client()?.setUserId(userId));
  },

  /**
   * A custom dimension: every event queued after this call carries the prop `key` = `value` (at most 256 characters)
   * until it is set again, or removed with `null`. Name the key in adnek under Settings › Custom dimensions: scope
   * *action* reports each event's value, scope *visit* the visit's first value. `key`: `[A-Za-z0-9_.-]{1,64}`. Held
   * in memory only; an event's own props win over a dimension with the same key, and an event carries at most 30.
   */
  setDimension(key: string, value: string | null): void {
    safely(() => client()?.setDimension(key, value));
  },

  /**
   * `url` for a web page in a WebView, with the app's visitor id in the parameter `adnek_xd`, so the page's adnek
   * tracker continues this visitor (the web tracker's cross-domain hand-off). Only with `setConsent(true)`: otherwise,
   * after `setOptOut(true)`, before `init`'s promise resolved or for a URL that is not http(s), `url` comes back
   * without the parameter. The id is valid for 2 minutes, so call this right before loading the page; the page needs
   * `data-cross-domain` and the visitor's consent there too.
   */
  webViewUrl(url: string): string {
    try {
      return client()?.webViewUrl(url) ?? url;
    } catch {
      return url;
    }
  },

  /** Whether the user consented, once stored state is loaded. */
  async hasConsent(): Promise<boolean> {
    await current?.ready;
    return current?.hasConsent ?? false;
  },

  /** Whether the user opted out, once stored state is loaded. */
  async isOptedOut(): Promise<boolean> {
    await current?.ready;
    return current?.optedOut ?? false;
  },

  /** Sends queued events now, ignoring a running backoff (not a server's Retry-After). Never rejects. */
  flush(): Promise<void> {
    return current ? current.flush() : Promise.resolve();
  },
};

/** Key-value storage with AsyncStorage's interface (the methods the SDK uses). */
export interface AdnekStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Settings for `Adnek.init`. */
export interface AdnekConfig {
  /**
   * Origin of your adnek instance, e.g. `https://analytics.example.com`. Events go to `<endpoint>/api/event`. Must be
   * HTTPS; in development (`__DEV__`) plain HTTP is allowed for `localhost`, `127.0.0.1`, `10.0.2.2` (Android
   * emulator), private LAN addresses and `*.local`.
   */
  endpoint: string;
  /** The app's site id in adnek. */
  siteId: number;
  /**
   * App id used as host of the screen URLs (`app://<appId>/<path>`); it must be the app's domain or an allowed host in
   * adnek. Defaults to the bundle id / package name (from expo-application or react-native-device-info), on the web to
   * the page's host. Required when neither library is installed.
   */
  appId?: string;
  /** App version (e.g. `2.4.1`). Defaults to the native version; required when neither library is installed. */
  appVersion?: string;
  /** Build number. Defaults to the native build number. */
  appBuild?: string;
  /** Logs every queued event and every response to the console (`[adnek]`). */
  debug?: boolean;
  /**
   * Logs events instead of queueing and sending them. Nothing is sent, also not events queued by earlier launches (they
   * stay stored).
   */
  dryRun?: boolean;
  /**
   * Where the queue, install id, opt-out and version marker are stored. Defaults to
   * `@react-native-async-storage/async-storage`, which the SDK loads with `require` (Metro and Expo, also on the web).
   * Pass a storage of your own for other bundlers (e.g. a `localStorage` adapter); without one, state is kept in memory
   * for the launch only and an opt-out is not remembered.
   */
  storage?: AdnekStorage;
}

/** A product in an ecommerce event: the viewed product, a cart line or an order line. */
export interface AdnekItem {
  /** Product id, 1–100 characters. */
  sku: string;
  /** At most 200 characters. */
  name?: string;
  /** At most 200 characters. */
  category?: string;
  /** Unit price in the site currency, 0 to 10^12. */
  price?: number;
  /** 1 to 1,000,000 (default 1). Ignored for product views. */
  quantity?: number;
}

export interface AdnekOrder {
  /** 1–100 characters; adnek counts each order id once. */
  orderId: string;
  /** Grand total. */
  revenue: number;
  items?: AdnekItem[];
  subtotal?: number;
  tax?: number;
  shipping?: number;
  discount?: number;
  /** ISO 4217 code; defaults to the site currency. */
  currency?: string;
}

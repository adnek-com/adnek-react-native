import { maxBatchBytes, maxBatchEvents, utf8Length } from './limits';

/** The part of AsyncStorage the SDK uses (the same in versions 1 to 3). */
export interface Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export type Log = (message: string) => void;

/**
 * Runs a storage write. A failure (storage full, blocked in the browser) is logged, never thrown or rejected: with
 * `captureErrors` an unhandled rejection would be reported as an exception event, whose write fails again.
 */
export function persist(write: () => Promise<unknown>, log: Log): Promise<void> {
  return Promise.resolve()
    .then(write)
    .then(
      () => undefined,
      (e: unknown) => {
        log(`could not store: ${String(e)}`);
      },
    );
}

/**
 * Bounded event queue: encoded events (JSON objects), oldest first, stored under one AsyncStorage key (in memory only
 * without storage). Over `maxEvents` or `maxBytes` the oldest events are dropped; events older than 24 h are dropped
 * before sending (the collector rejects them anyway). Changes are written at most once per second and on `save`.
 */
export class EventQueue {
  static readonly key = 'adnek.queue';
  static readonly maxAge = 24 * 60 * 60 * 1000;
  static readonly writeDelay = 1000;

  private items: string[];
  private bytes: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    private readonly storage: Storage | undefined,
    stored: string | null | undefined,
    private readonly log: Log = () => {},
    readonly maxEvents = 1000,
    /** Bound on the stored size in UTF-16 units (AsyncStorage keeps one value; Android caps rows near 2 MB). */
    readonly maxBytes = 500 * 1024,
  ) {
    this.items = EventQueue.parse(stored);
    this.bytes = this.items.reduce((n, s) => n + s.length, 0);
    this.trim();
  }

  get length(): number {
    return this.items.length;
  }

  snapshot(): readonly string[] {
    return [...this.items];
  }

  has(event: string): boolean {
    return this.items.includes(event);
  }

  add(event: string): void {
    this.items.push(event);
    this.bytes += event.length;
    this.trim();
    this.changed();
  }

  /**
   * The oldest events that fit one request: at most 50 events and 60 KiB. Drops stale events first; `now` must be the
   * device clock that wrote `ts`, so a wrong device clock does not expire events (the collector corrects it with
   * `sent`).
   */
  batch(now: number): string[] {
    const cutoff = now - EventQueue.maxAge;
    const fresh = this.items.filter((s) => EventQueue.ts(s) >= cutoff);
    if (fresh.length !== this.items.length) this.replace(fresh);
    const out: string[] = [];
    let bytes = 2;
    for (const s of this.items) {
      const n = utf8Length(s) + 1;
      if (out.length === maxBatchEvents || (out.length > 0 && bytes + n > maxBatchBytes)) break;
      out.push(s);
      bytes += n;
    }
    return out;
  }

  /** Removes sent (or dropped) events. Matches by value, so a queue cleared or trimmed meanwhile stays consistent. */
  remove(events: Iterable<string>): void {
    const gone = new Set(events);
    const rest = this.items.filter((e) => !gone.has(e));
    if (rest.length !== this.items.length) this.replace(rest);
  }

  clear(): void {
    this.replace([]);
  }

  /** Replaces every event by `f` of it and writes at once (consent withdrawn). */
  rewrite(f: (event: string) => string): Promise<void> {
    this.items = this.items.map(f);
    this.bytes = this.items.reduce((n, s) => n + s.length, 0);
    return this.save();
  }

  /** Writes the queue now (the app goes to the background, a fatal error). Never rejects. */
  save(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const storage = this.storage;
    if (this.closed || !storage) return Promise.resolve();
    const value = JSON.stringify(this.items);
    return persist(() => storage.setItem(EventQueue.key, value), this.log);
  }

  /** Writes pending changes; later changes are not written, so a disposed SDK never overwrites a newer one's queue. */
  close(): Promise<void> {
    const done = this.save();
    this.closed = true;
    return done;
  }

  private replace(items: string[]): void {
    this.items = items;
    this.bytes = items.reduce((n, s) => n + s.length, 0);
    this.changed();
  }

  private trim(): void {
    while (this.items.length > this.maxEvents || (this.bytes > this.maxBytes && this.items.length > 1)) {
      this.bytes -= (this.items.shift() as string).length;
    }
  }

  private changed(): void {
    this.timer ??= setTimeout(() => void this.save(), EventQueue.writeDelay);
  }

  private static parse(stored: string | null | undefined): string[] {
    try {
      const v: unknown = JSON.parse(stored ?? '[]');
      return Array.isArray(v) ? v.filter((e): e is string => typeof e === 'string' && e.startsWith('{')) : [];
    } catch {
      return []; // unreadable (a write cut off): start empty rather than fail
    }
  }

  // ponytail: parses every queued event per send (<= 1000, at most every few seconds); keep ts beside the event if
  // this ever shows in a profile.
  private static ts(s: string): number {
    try {
      const ts = (JSON.parse(s) as { ts?: unknown }).ts;
      return typeof ts === 'number' ? ts : 0;
    } catch {
      return 0; // unreadable: drop
    }
  }
}

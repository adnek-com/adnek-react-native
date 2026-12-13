import type { EventQueue, Log } from './queue';

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface DispatcherOptions {
  queue: EventQueue;
  fetch: Fetch;
  url: string;
  headers: Record<string, string>;
  /** `fetch(…, { keepalive: true })`: in browsers a send started as the page is hidden survives it (body ≤ 64 KiB). */
  keepalive?: boolean;
  log: Log;
  now?: () => number;
  random?: () => number;
}

interface Answer {
  status: number;
  body: string;
  retryAfter: string | null;
}

/**
 * Sends the queue in batches, one request at a time, and handles the collector's answers (wire protocol v1): 2xx done;
 * 400 drop the events the problem body lists as invalid and resend the rest at once (without that list: each event
 * once alone, then drop the failing ones); 413 split; 429 wait for Retry-After (at least 1 s); 5xx and network errors
 * keep the queue and back off exponentially (2 s to 5 min, with jitter). Events no longer queued when their turn comes
 * (opt-out, consent withdrawn) are not sent.
 */
export class Dispatcher {
  static readonly minBackoff = 2000;
  static readonly maxBackoff = 5 * 60 * 1000;
  static readonly timeout = 20_000;

  /** While set and in the future, automatic sends wait (backoff or Retry-After). */
  blockedUntil: number | undefined;

  private running: Promise<void> | undefined;
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private rateLimited = false;
  private disposed = false;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly o: DispatcherOptions) {
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
  }

  /**
   * Sends until the queue is empty or a request fails. `force` ignores a running backoff, not a 429's Retry-After.
   * Concurrent calls share the running send. Never rejects.
   */
  flush(force = false): Promise<void> {
    const b = this.blockedUntil;
    if (this.disposed || (b !== undefined && this.now() < b && (!force || this.rateLimited))) return Promise.resolve();
    this.running ??= this.run()
      .catch((e: unknown) => this.o.log(`send failed: ${String(e)}`))
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  /** Stops sending, also a send in flight (its answer is ignored). */
  dispose(): void {
    this.disposed = true;
    clearTimeout(this.retry);
  }

  private async run(): Promise<void> {
    while (!this.disposed) {
      const batch = this.o.queue.batch(this.now());
      if (batch.length === 0 || !(await this.send(batch))) return;
    }
  }

  /** Sends those of `events` that are still queued; false stops the run (the queue is kept, a retry is scheduled). */
  private async send(events: string[]): Promise<boolean> {
    const { queue, log } = this.o;
    const batch = events.filter((e) => queue.has(e));
    if (this.disposed) return false;
    if (batch.length === 0) return true;
    const res = await this.post(batch);
    if (this.disposed) return false;
    const status = res?.status ?? 0;
    if (status >= 200 && status < 300) {
      queue.remove(batch);
      this.failures = 0;
      this.blockedUntil = undefined;
      return true;
    }
    if (status === 400 && batch.length > 1) {
      const invalid = Dispatcher.invalid(res?.body, batch.length);
      if (!invalid) {
        log(`400 without a list of invalid events, sending them one by one: ${res?.body}`);
        for (const e of batch) if (!(await this.send([e]))) return false;
        return true;
      }
      // The whole request was rejected: drop the listed events, resend the others at once.
      for (const [i, detail] of invalid) log(`dropped an event the collector rejects: ${detail}\n${batch[i]}`);
      queue.remove(batch.filter((_, i) => invalid.has(i)));
      const rest = batch.filter((_, i) => !invalid.has(i));
      return rest.length === 0 || this.send(rest);
    }
    if (status === 400 || (status === 413 && batch.length === 1)) {
      log(`dropped an event the collector rejects (${status}): ${res?.body}\n${batch[0]}`);
      queue.remove(batch);
      return true;
    }
    if (status === 413) {
      const half = batch.length >> 1;
      return (await this.send(batch.slice(0, half))) && this.send(batch.slice(half));
    }
    if (status === 429) {
      const raw = res?.retryAfter?.trim() ?? '';
      const secs = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      // At most a day: longer timers overflow (setTimeout fires at once beyond 2^31 ms).
      this.block(Number.isFinite(secs) ? Math.min(Math.max(secs, 1), 86_400) * 1000 : this.backoff(), true);
      return false;
    }
    this.block(this.backoff(), false);
    return false;
  }

  /**
   * The `invalid` member of a 400 problem body (`[{index, detail}]`) as index → detail, or undefined when it is
   * missing, unreadable or names no event of this batch (then the caller retries one by one, so it cannot loop).
   */
  static invalid(body: string | undefined, length: number): Map<number, string> | undefined {
    try {
      const list = (JSON.parse(body ?? '') as { invalid?: unknown }).invalid;
      if (!Array.isArray(list)) return undefined;
      const out = new Map<number, string>();
      for (const entry of list as { index?: unknown; detail?: unknown }[]) {
        const i = entry?.index;
        if (Number.isInteger(i) && (i as number) >= 0 && (i as number) < length) {
          out.set(i as number, String(entry.detail ?? ''));
        }
      }
      return out.size === 0 ? undefined : out;
    } catch {
      return undefined;
    }
  }

  private async post(batch: string[]): Promise<Answer | undefined> {
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Raced as well as aborted: a fetch without abort support that never answers must not stop sending for good.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new Error(`no answer within ${Dispatcher.timeout} ms`));
      }, Dispatcher.timeout);
    });
    try {
      // `sent`: the device clock at this attempt (fresh per attempt, never queued). The collector shifts each `ts` by
      // server time − sent, so a wrong device clock does not misdate or drop events. Queued events are JSON objects
      // written by the SDK ("{...}"), so the field is put in front without re-encoding.
      const sent = this.now();
      const body = `[${batch.map((e) => `{"sent":${sent},${e.slice(1)}`).join(',')}]`;
      const init: RequestInit = { method: 'POST', headers: this.o.headers, body, signal: controller?.signal };
      if (this.o.keepalive) init.keepalive = true;
      const res = await Promise.race([this.o.fetch(this.o.url, init), timeout]);
      const text = res.status === 400 ? await Promise.race([res.text(), timeout]).catch(() => '') : '';
      this.o.log(`POST ${batch.length} event(s): ${res.status}`);
      return { status: res.status, body: text, retryAfter: res.headers?.get?.('retry-after') ?? null };
    } catch (e) {
      this.o.log(`POST failed: ${String(e)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private backoff(): number {
    this.failures++;
    const base = Math.min(Dispatcher.minBackoff * 2 ** Math.min(this.failures - 1, 20), Dispatcher.maxBackoff);
    return Math.round(base * (0.5 + this.random() * 0.5)); // equal jitter
  }

  private block(ms: number, rateLimited: boolean): void {
    this.blockedUntil = this.now() + ms;
    this.rateLimited = rateLimited;
    this.o.log(`retrying in ${ms} ms`);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.blockedUntil = undefined;
      void this.flush();
    }, ms);
  }
}

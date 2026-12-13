import { afterEach, describe, expect, test, vi } from 'vitest';
import { Dispatcher } from '../src/dispatcher';
import { EventQueue } from '../src/queue';
import { clock, fakeFetch, type Request, res } from './helpers';

const dispatchers: Dispatcher[] = [];
afterEach(() => {
  for (const d of dispatchers.splice(0)) d.dispose();
  vi.useRealTimers();
});

function setup(answer?: (req: Request, n: number) => Response | Error | Promise<Response>, n = 3) {
  const c = clock();
  const queue = new EventQueue(undefined, null);
  for (let i = 0; i < n; i++) queue.add(JSON.stringify({ type: 'event', name: `e${i}`, ts: c.now() }));
  const f = fakeFetch(answer);
  const logs: string[] = [];
  const d = new Dispatcher({
    queue,
    fetch: f.fetch,
    url: 'https://a.example.com/api/event',
    headers: { 'content-type': 'application/json' },
    log: (m) => logs.push(m),
    now: c.now,
    random: () => 1, // no jitter unless a test sets one
  });
  dispatchers.push(d);
  return { d, queue, ...f, clock: c, logs };
}

const names = (r: Request) => r.events.map((e) => e.name);

describe('Dispatcher', () => {
  test('every attempt carries a fresh `sent`, one value per request, never queued', async () => {
    const t = setup((_, n) => (n === 0 ? res(503) : res(202)));
    await t.d.flush();
    t.clock.advance(10_000);
    await t.d.flush(true);
    expect(t.requests).toHaveLength(2);
    const [a, b] = t.requests.map((r) => r.events.map((e) => e.sent));
    expect(new Set(a).size).toBe(1);
    expect(new Set(b).size).toBe(1);
    expect(b?.[0]).toBe((a?.[0] as number) + 10_000);
    expect(t.requests[0]?.events.map((e) => e.ts)).toEqual(t.requests[1]?.events.map((e) => e.ts));
    expect(t.queue.length).toBe(0);
  });

  test('202 empties the queue in batches of 50', async () => {
    const t = setup(undefined, 120);
    await t.d.flush();
    expect(t.requests.map((r) => r.events.length)).toEqual([50, 50, 20]);
    expect(t.queue.length).toBe(0);
  });

  test('5xx and network errors keep the queue and back off exponentially up to 5 min', async () => {
    const t = setup((_, n) => (n % 2 ? new Error('offline') : res(500)));
    const delays: number[] = [];
    for (let i = 0; i < 10; i++) {
      await t.d.flush(true);
      delays.push((t.d.blockedUntil as number) - t.clock.now());
    }
    expect(delays).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 300, 300].map((s) => s * 1000));
    expect(t.queue.length).toBe(3);
  });

  test('jitter keeps the delay between half and the full backoff', async () => {
    for (const r of [0, 0.5, 0.999]) {
      const t = setup(() => res(500));
      (t.d as unknown as { random: () => number }).random = () => r;
      await t.d.flush();
      const delay = (t.d.blockedUntil as number) - t.clock.now();
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(2000);
    }
  });

  test('automatic sends wait for the backoff, forced ones do not; success resets it', async () => {
    const t = setup((_, n) => (n === 0 ? res(500) : res(202)));
    await t.d.flush();
    await t.d.flush();
    expect(t.requests).toHaveLength(1);
    await t.d.flush(true);
    expect(t.requests).toHaveLength(2);
    expect(t.d.blockedUntil).toBeUndefined();
  });

  test('the retry timer sends again after the backoff', async () => {
    vi.useFakeTimers();
    const t = setup((_, n) => (n === 0 ? res(500) : res(202)));
    await t.d.flush();
    expect(t.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.requests).toHaveLength(2);
    expect(t.queue.length).toBe(0);
  });

  test('429 honours Retry-After, also for forced sends', async () => {
    const t = setup((_, n) => (n === 0 ? res(429, '', { 'Retry-After': '30' }) : res(202)));
    await t.d.flush();
    expect((t.d.blockedUntil as number) - t.clock.now()).toBe(30_000);
    await t.d.flush(true);
    expect(t.requests).toHaveLength(1);
    t.clock.advance(30_000);
    await t.d.flush(true);
    expect(t.requests).toHaveLength(2);
  });

  test('Retry-After: 0 waits at least a second; a date or garbage falls back to the backoff', async () => {
    const t = setup(() => res(429, '', { 'Retry-After': '0' }));
    await t.d.flush();
    expect((t.d.blockedUntil as number) - t.clock.now()).toBe(1000);
    const u = setup(() => res(429, '', { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }));
    await u.d.flush();
    expect((u.d.blockedUntil as number) - u.clock.now()).toBe(2000);
  });

  test('Retry-After waits at most a day (longer timers overflow)', async () => {
    const t = setup(() => res(429, '', { 'Retry-After': '999999999' }));
    await t.d.flush();
    expect((t.d.blockedUntil as number) - t.clock.now()).toBe(86_400_000);
  });

  test('a fetch that never answers and ignores the abort signal times out and backs off', async () => {
    vi.useFakeTimers();
    const t = setup(() => new Promise<Response>(() => {}));
    const running = t.d.flush();
    await vi.advanceTimersByTimeAsync(Dispatcher.timeout);
    await running;
    expect(t.d.blockedUntil).toBeDefined();
    expect(t.queue.length).toBe(3);
  });

  test('dispose stops a send in flight: its answer touches neither queue nor backoff', async () => {
    let answer: (r: Response) => void = () => {};
    const t = setup(() => new Promise<Response>((r) => (answer = r)));
    const running = t.d.flush();
    await Promise.resolve();
    t.d.dispose();
    answer(res(500));
    await running;
    expect(t.queue.length).toBe(3);
    expect(t.d.blockedUntil).toBeUndefined();
  });

  test('events removed meanwhile (opt-out) are not sent by a running 400 or 413 retry', async () => {
    const t = setup((_, n) => {
      if (n === 0) {
        t.queue.clear(); // opt-out while the first request is in flight
        return res(413);
      }
      return res(202);
    });
    await t.d.flush();
    expect(t.requests).toHaveLength(1);

    const u = setup((_, n) => {
      if (n === 0) return res(400, '{"title":"Invalid payload"}');
      u.queue.clear();
      return res(202);
    });
    await u.d.flush();
    expect(u.requests).toHaveLength(2); // the first single retry, then nothing
  });

  test('400 without an invalid list retries each event alone once and drops only the failing ones', async () => {
    const t = setup((r) => (r.events.length > 1 || r.events[0]?.name === 'e1' ? res(400, 'not json') : res(202)));
    await t.d.flush();
    expect(t.requests.map(names)).toEqual([['e0', 'e1', 'e2'], ['e0'], ['e1'], ['e2']]);
    expect(t.queue.length).toBe(0);
  });

  test('400 with an invalid list drops exactly those events and resends the rest at once', async () => {
    const body = JSON.stringify({
      title: 'Invalid payload',
      invalid: [
        { index: 1, detail: 'event 1: name is required' },
        { index: 7, detail: 'out of range' },
      ],
    });
    const t = setup((_, n) => (n === 0 ? res(400, body) : res(202)));
    await t.d.flush();
    expect(t.requests.map(names)).toEqual([
      ['e0', 'e1', 'e2'],
      ['e0', 'e2'],
    ]);
    expect(t.queue.length).toBe(0);
    expect(t.logs.some((l) => l.includes('event 1: name is required'))).toBe(true);
  });

  test('400 whose invalid list names no event of the batch falls back to one by one', async () => {
    const body = JSON.stringify({ invalid: [{ index: 9, detail: 'x' }, { index: '0' }] });
    const t = setup((r, n) => (n === 0 ? res(400, body) : r.events.length === 1 ? res(202) : res(500)));
    await t.d.flush();
    expect(t.requests.map(names)).toEqual([['e0', 'e1', 'e2'], ['e0'], ['e1'], ['e2']]);
  });

  test('400 for a single event drops it without a retry', async () => {
    const t = setup(() => res(400, '{}'), 1);
    await t.d.flush();
    expect(t.requests).toHaveLength(1);
    expect(t.queue.length).toBe(0);
  });

  test('413 splits the batch; a single event that is too large is dropped', async () => {
    const t = setup((r) => (r.events.length > 1 || r.events[0]?.name === 'e3' ? res(413) : res(202)), 4);
    await t.d.flush();
    expect(t.requests.map(names)).toEqual([
      ['e0', 'e1', 'e2', 'e3'],
      ['e0', 'e1'],
      ['e0'],
      ['e1'],
      ['e2', 'e3'],
      ['e2'],
      ['e3'],
    ]);
    expect(t.queue.length).toBe(0);
  });

  test('only one request is in flight; concurrent flushes share it', async () => {
    let inFlight = 0;
    let max = 0;
    const t = setup(async () => {
      max = Math.max(max, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return res(202);
    }, 120);
    const a = t.d.flush();
    const b = t.d.flush(true);
    expect(a).toBe(b);
    await Promise.all([a, b]);
    expect(max).toBe(1);
    expect(t.requests).toHaveLength(3);
  });

  test('sends the event JSON unchanged after `sent`', async () => {
    const t = setup(undefined, 1);
    await t.d.flush();
    expect(t.requests[0]?.raw).toMatch(/^\[\{"sent":\d+,"type":"event","name":"e0","ts":\d+\}\]$/);
    expect(t.requests[0]?.headers).toEqual({ 'content-type': 'application/json' });
  });
});

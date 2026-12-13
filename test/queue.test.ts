import { afterEach, describe, expect, test, vi } from 'vitest';
import { utf8Length } from '../src/limits';
import { EventQueue } from '../src/queue';
import { MemoryStorage } from './helpers';

const now = Date.UTC(2026, 11, 13, 12);
const ev = (i: number, ts = now, pad = '') => JSON.stringify({ i, ts, pad });

afterEach(() => {
  vi.useRealTimers();
});

describe('EventQueue', () => {
  test('drops the oldest events beyond maxEvents', () => {
    const q = new EventQueue(undefined, null, undefined, 3);
    for (let i = 0; i < 5; i++) q.add(ev(i));
    expect(q.snapshot().map((e) => JSON.parse(e).i)).toEqual([2, 3, 4]);
  });

  test('drops the oldest events beyond maxBytes, keeps the newest one', () => {
    const q = new EventQueue(undefined, null, undefined, 1000, 100);
    q.add(ev(1, now, 'x'.repeat(40)));
    q.add(ev(2, now, 'x'.repeat(40)));
    expect(q.snapshot().map((e) => JSON.parse(e).i)).toEqual([2]);
    q.add(ev(3, now, 'x'.repeat(200)));
    expect(q.snapshot().map((e) => JSON.parse(e).i)).toEqual([3]);
  });

  test('bounds a stored queue loaded at start', () => {
    const stored = JSON.stringify(Array.from({ length: 1200 }, (_, i) => ev(i)));
    const q = new EventQueue(undefined, stored);
    expect(q.length).toBe(1000);
    expect(JSON.parse(q.snapshot()[0] as string).i).toBe(200);
  });

  test('writes debounced, persists across instances; a closed queue writes no more', async () => {
    vi.useFakeTimers();
    const s = new MemoryStorage();
    const q = new EventQueue(s, null);
    q.add(ev(1));
    q.add(ev(2));
    expect(s.writes).toBe(0);
    await vi.advanceTimersByTimeAsync(EventQueue.writeDelay);
    expect(s.writes).toBe(1);
    const again = new EventQueue(s, await s.getItem(EventQueue.key));
    expect(again.length).toBe(2);

    await q.close();
    const writes = s.writes;
    q.add(ev(3));
    await q.save();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.writes).toBe(writes);
  });

  test('rewrite replaces every event and writes at once', async () => {
    const s = new MemoryStorage();
    const q = new EventQueue(s, null);
    q.add(ev(1));
    await q.rewrite((e) => e.replace('"i":1', '"i":9'));
    expect(s.queue()).toEqual([{ i: 9, ts: now, pad: '' }]);
  });

  test('a failing write is logged, never thrown or rejected', async () => {
    const s = new MemoryStorage();
    s.failWrites = true;
    const logs: string[] = [];
    const q = new EventQueue(s, null, (m) => logs.push(m));
    q.add(ev(1));
    await expect(q.save()).resolves.toBeUndefined();
    expect(logs).toEqual(['could not store: Error: disk full']);
    expect(q.length).toBe(1); // kept in memory
  });

  test('an unreadable stored queue starts empty', () => {
    expect(new EventQueue(undefined, '[{"cut off').length).toBe(0);
    expect(new EventQueue(undefined, '{"a":1}').length).toBe(0);
    expect(new EventQueue(undefined, '["{}", 3, "x"]').length).toBe(1);
  });

  test('batch drops events older than 24 h and unreadable ones', () => {
    const q = new EventQueue(undefined, null);
    q.add(ev(1, now - EventQueue.maxAge - 1));
    q.add('{broken');
    q.add(ev(2, now - EventQueue.maxAge));
    expect(q.batch(now).map((e) => JSON.parse(e).i)).toEqual([2]);
    expect(q.length).toBe(1);
  });

  test('expiry uses the device clock that wrote ts, so a wrong clock keeps events', () => {
    const q = new EventQueue(undefined, null);
    q.add(ev(1, Date.UTC(2020, 0, 1))); // device clock years behind
    expect(q.batch(Date.UTC(2020, 0, 1, 1))).toHaveLength(1);
  });

  test('batch holds at most 50 events and stays under the body limit', () => {
    const q = new EventQueue(undefined, null);
    for (let i = 0; i < 120; i++) q.add(ev(i));
    expect(q.batch(now)).toHaveLength(50);

    const big = new EventQueue(undefined, null, undefined, 1000, 10_000_000);
    for (let i = 0; i < 20; i++) big.add(ev(i, now, 'é'.repeat(5000))); // ~10 KB each in UTF-8
    const b = big.batch(now);
    expect(b.length).toBe(6);
    expect(b.reduce((n, e) => n + utf8Length(e) + 1, 2)).toBeLessThanOrEqual(60 * 1024);
  });

  test('remove matches by value', () => {
    const q = new EventQueue(undefined, null);
    q.add(ev(1));
    q.add(ev(2));
    q.remove([ev(1), ev(3)]);
    expect(q.snapshot()).toEqual([ev(2)]);
  });
});

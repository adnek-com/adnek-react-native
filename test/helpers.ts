import { AdnekClient, type Deps } from '../src/adnek';
import type { AppContext } from '../src/context';
import type { Storage } from '../src/queue';
import type { AdnekConfig } from '../src/types';

export class MemoryStorage implements Storage {
  data = new Map<string, string>();
  failReads = false;
  failWrites = false;
  writes = 0;

  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) this.data.set(k, v);
  }

  async getItem(key: string): Promise<string | null> {
    if (this.failReads) throw new Error('read failed');
    return this.data.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.writes++;
    if (this.failWrites) throw new Error('disk full');
    this.data.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    if (this.failWrites) throw new Error('disk full');
    this.data.delete(key);
  }

  /** The stored queue, decoded. */
  queue(): Record<string, unknown>[] {
    return (JSON.parse(this.data.get('adnek.queue') ?? '[]') as string[]).map((e) => JSON.parse(e));
  }
}

export interface Request {
  url: string;
  headers: Record<string, string>;
  events: Record<string, unknown>[];
  raw: string;
  keepalive?: boolean;
}

type Answer = Response | Error | Promise<Response>;

/** A fetch that records requests and answers with `answer` (default 202). */
export function fakeFetch(answer: (req: Request, n: number) => Answer = () => res(202)) {
  const requests: Request[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const raw = String(init.body);
    const req = {
      url,
      headers: init.headers as Record<string, string>,
      events: JSON.parse(raw),
      raw,
      keepalive: init.keepalive,
    };
    requests.push(req);
    const a = await answer(req, requests.length - 1);
    if (a instanceof Error) throw a;
    return a;
  };
  return { fetch, requests };
}

export const res = (status: number, body = '', headers: Record<string, string> = {}): Response =>
  new Response(body === '' ? null : body, { status, headers });

export const ctx: AppContext = {
  appId: 'com.example.shop',
  version: '2.4.1',
  build: '412',
  platform: 'android',
  os: 'Android',
  osVersion: '15',
  device: 'Pixel 8',
  deviceType: 'mobile',
  screen: '411x914',
  lang: 'de-DE',
};

/** A controllable clock. */
export function clock(start = Date.UTC(2026, 11, 13, 12, 0, 0)) {
  let t = start;
  const now = () => t;
  return { now, set: (v: number) => (t = v), advance: (ms: number) => (t += ms) };
}

export function makeClient(
  o: { config?: Partial<AdnekConfig>; deps?: Partial<Deps>; storage?: Storage | null } = {},
): AdnekClient {
  return new AdnekClient(
    { endpoint: 'https://analytics.example.com', siteId: 7, ...o.config },
    'https://analytics.example.com/api/event',
    {
      storage: o.storage === undefined ? new MemoryStorage() : o.storage,
      fetch: fakeFetch().fetch,
      context: ctx,
      appState: false,
      ...o.deps,
    },
  );
}

/** Lets pending promise callbacks run. */
export const tick = () => new Promise((r) => setTimeout(r, 0));

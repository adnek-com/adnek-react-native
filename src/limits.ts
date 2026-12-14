// Client-side mirror of the collector's limits (POST /api/event, wire protocol v1): an event that breaks a rule is
// fixed (cut) or dropped here, so one bad event never gets a whole batch rejected.

export const maxBatchEvents = 50;
export const maxBatchBytes = 60 * 1024; // the collector rejects bodies over 64 KiB; room for brackets and `sent`
export const maxUrl = 2048;
export const maxTitle = 512;
export const maxName = 200;
export const maxProps = 30;
export const maxPropValue = 256;
export const maxStackBytes = 16 * 1024;
export const maxUserId = 200;
export const maxItems = 100;
export const maxSku = 100;
export const maxOrderId = 100;
export const maxMoney = 1e12;
export const maxQuantity = 1_000_000;

/** UTF-8 length of `s` (the collector counts URL and body limits in bytes). No TextEncoder: older Hermes lacks it. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4; // surrogate pair
      i++;
    } else n += 3; // BMP, or a lone surrogate (encoded as U+FFFD)
  }
  return n;
}

/** `s` cut to at most `max` characters (Unicode code points, as the collector counts them). */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s; // UTF-16 units >= code points
  const cps = Array.from(s);
  return cps.length <= max ? s : cps.slice(0, max).join('');
}

/** `s` cut to at most `max` UTF-8 bytes, never inside a character. */
export function clipBytes(s: string, max: number): string {
  if (s.length * 3 <= max || utf8Length(s) <= max) return s;
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = utf8Length(ch);
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

const propKey = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Props as the collector accepts them: valid keys only, null and undefined dropped, values as strings of at most 256
 * characters, at most 30 entries. Like the web tracker, an invalid prop is dropped instead of failing the event.
 */
export function cleanProps(props?: Record<string, unknown> | null): Record<string, string> | undefined {
  if (!props) return undefined;
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of Object.entries(props)) {
    if (n === maxProps) break;
    if (v === null || v === undefined || !propKey.test(k)) continue;
    let s: string;
    try {
      s = typeof v === 'object' ? (JSON.stringify(v) ?? String(v)) : String(v);
    } catch {
      continue; // circular, BigInt inside, a throwing toJSON or toString: dropped like any invalid prop
    }
    out[k] = clip(s, maxPropValue);
    n++;
  }
  return n === 0 ? undefined : out;
}

const slugJunk = /[^\p{L}\p{N}._-]+/gu;
const edgeDashes = /^-+|-+$/g;

/**
 * A screen path from a screen name or path: lower case, segments separated by `/`, characters other than letters,
 * digits, `.`, `_` and `-` become `-`. `"/Products/Detail"` → `products/detail`, `"Order History"` → `order-history`.
 */
export const slugPath = (name: string): string =>
  name
    .toLowerCase()
    .split('/')
    .map((s) => s.replace(slugJunk, '-').replace(edgeDashes, ''))
    .filter((s) => s !== '')
    .join('/');

const email = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const ipv4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// Like the collector: the first alternatives match what must stay (hex addresses, Dart's abs/virt operands, the image
// offsets of Apple frames after "+ ") so the replacer keeps them; only stand-alone runs of 8+ digits become <num>.
const digits = /0[xX][0-9a-fA-F]+|\b(?:abs|virt) +[0-9a-fA-F]+|\+ \d+|\b\d{8,}\b/g;

/**
 * `s` with e-mail addresses, IPv4 addresses and stand-alone runs of 8 or more digits (phone, card, account numbers)
 * replaced. The collector scrubs as well; this keeps them off the wire and out of the device's queue.
 */
export const scrub = (s: string): string =>
  s
    .replace(email, '<email>')
    .replace(ipv4, '<ip>')
    .replace(digits, (m) => (/^\d+$/.test(m) ? '<num>' : m));

/** An absolute http(s) URL of at most 2048 UTF-8 bytes (the collector counts bytes). */
export const isHttpUrl = (s: string): boolean =>
  /^https?:\/\/[^\s/?#@]+(?:[/?#]\S*)?$/i.test(s) && utf8Length(s) <= maxUrl;

/** A valid amount: finite, 0 to 10^12. */
export const isMoney = (v: number): boolean => Number.isFinite(v) && v >= 0 && v <= maxMoney;

export const isCurrency = (s: string): boolean => /^[A-Z]{3}$/.test(s);

/** A finite number (JSON.stringify writes NaN and Infinity as null), else undefined. */
export const finite = (v: number | undefined | null): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** Whether `key` is a valid prop key (`[A-Za-z0-9_.-]{1,64}`). */
export const isPropKey = (key: unknown): key is string => typeof key === 'string' && propKey.test(key);

/**
 * `url` without an `adnek_xd` query parameter and, with `vid`, with `adnek_xd=<vid>.<unix seconds in base 36>`: the
 * web tracker's cross-domain hand-off, which it accepts for 2 minutes. A URL that is not http(s) comes back as is.
 * Parsed by hand: React Native's URL polyfill does not implement `searchParams`.
 */
export function crossDomainUrl(url: string, vid: string | undefined, nowMs: number): string {
  if (!/^https?:/i.test(url)) return url;
  const hash = url.indexOf('#');
  const base = hash < 0 ? url : url.slice(0, hash);
  const fragment = hash < 0 ? '' : url.slice(hash);
  const q = base.indexOf('?');
  const params =
    q < 0
      ? []
      : base
          .slice(q + 1)
          .split('&')
          .filter((p) => p && p.split('=')[0] !== 'adnek_xd');
  if (vid) params.push(`adnek_xd=${vid}.${Math.floor(nowMs / 1000).toString(36)}`);
  return (q < 0 ? base : base.slice(0, q)) + (params.length ? `?${params.join('&')}` : '') + fragment;
}

import { describe, expect, test } from 'vitest';
import { campaignQuery, eventUrl, randomHex, uuid4 } from '../src/adnek';
import {
  cleanProps,
  clip,
  clipBytes,
  finite,
  isCurrency,
  isHttpUrl,
  isMoney,
  scrub,
  slugPath,
  utf8Length,
} from '../src/limits';

describe('limits', () => {
  test('clip counts code points like the collector', () => {
    expect(clip('abcdef', 3)).toBe('abc');
    expect(clip('😀😀😀', 2)).toBe('😀😀');
    expect(clip('😀a', 2)).toBe('😀a');
  });

  test('utf8Length and clipBytes never cut inside a character', () => {
    expect(utf8Length('aé€😀')).toBe(1 + 2 + 3 + 4);
    expect(utf8Length('\ud800x')).toBe(4); // lone surrogate: 3 bytes as U+FFFD
    expect(clipBytes('aé€😀', 6)).toBe('aé€');
    expect(clipBytes('aé€😀', 9)).toBe('aé€');
    expect(clipBytes('aé€😀', 10)).toBe('aé€😀');
  });

  test('cleanProps drops invalid keys and nulls, stringifies and bounds values', () => {
    expect(cleanProps(undefined)).toBeUndefined();
    expect(cleanProps({ 'bad key': 'x', n: null, u: undefined })).toBeUndefined();
    expect(cleanProps({ plan: 'pro', yearly: true, n: 3, o: { a: 1 }, long: 'x'.repeat(300) })).toEqual({
      plan: 'pro',
      yearly: 'true',
      n: '3',
      o: '{"a":1}',
      long: 'x'.repeat(256),
    });
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(cleanProps(many) ?? {})).toHaveLength(30);
  });

  test('slugPath', () => {
    expect(slugPath('Order History')).toBe('order-history');
    expect(slugPath('/Products/Detail/')).toBe('products/detail');
    expect(slugPath('Bücher & Zeitschriften')).toBe('bücher-zeitschriften');
    expect(slugPath('/product/[id]')).toBe('product/id');
    expect(slugPath('  ')).toBe('');
  });

  test('scrub removes e-mails, IPv4 and long digit runs but keeps frame addresses and offsets', () => {
    expect(scrub('user a.b@example.com failed')).toBe('user <email> failed');
    expect(scrub('from 192.168.1.20')).toBe('from <ip>');
    expect(scrub('card 4111111111111111, phone 01701234567')).toBe('card <num>, phone <num>');
    expect(scrub('order 1234567 of 7')).toBe('order 1234567 of 7'); // under 8 digits
    expect(scrub('at 0x0000000104a3c2f8 in Shop + 12345678')).toBe('at 0x0000000104a3c2f8 in Shop + 12345678');
    expect(scrub('#0 abs 000000000123abcd virt 0000000012345678')).toBe(
      '#0 abs 000000000123abcd virt 0000000012345678',
    );
    expect(scrub('user12345678 kept')).toBe('user12345678 kept');
    expect(scrub('at f (index.android.bundle:1:1234)')).toBe('at f (index.android.bundle:1:1234)');
  });

  test('isHttpUrl, isMoney, isCurrency, finite', () => {
    expect(isHttpUrl('https://example.org/a?b=1')).toBe(true);
    expect(isHttpUrl('http://example.org')).toBe(true);
    expect(isHttpUrl('ftp://example.org')).toBe(false);
    expect(isHttpUrl('https:///x')).toBe(false);
    expect(isHttpUrl('https://example.org/a b')).toBe(false);
    expect(isHttpUrl(`https://example.org/${'é'.repeat(1014)}`)).toBe(true); // 20 + 2028 = 2048 bytes
    expect(isHttpUrl(`https://example.org/${'é'.repeat(1015)}`)).toBe(false); // 1035 characters, 2050 bytes
    expect(isMoney(0)).toBe(true);
    expect(isMoney(1e12)).toBe(true);
    expect(isMoney(-1)).toBe(false);
    expect(isMoney(Number.NaN)).toBe(false);
    expect(isCurrency('EUR')).toBe(true);
    expect(isCurrency('eur')).toBe(false);
    expect(finite(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(finite(2.5)).toBe(2.5);
  });

  test('eventUrl: https only, http for local and LAN hosts in development', () => {
    expect(eventUrl('https://analytics.example.com', false)).toBe('https://analytics.example.com/api/event');
    expect(eventUrl(' https://a.example.com/adnek/ ', false)).toBe('https://a.example.com/adnek/api/event');
    expect(eventUrl('https://a.example.com:8443', false)).toBe('https://a.example.com:8443/api/event');
    expect(eventUrl('http://analytics.example.com', true)).toBeUndefined();
    expect(eventUrl('http://localhost:8080', false)).toBeUndefined();
    for (const h of [
      'localhost:8080',
      '127.0.0.1',
      '10.0.2.2:8080',
      '192.168.1.5:8080',
      '172.20.0.3',
      '[::1]:80',
      'mac.local',
    ]) {
      expect(eventUrl(`http://${h}`, true)).toBe(`http://${h}/api/event`);
    }
    expect(eventUrl('http://172.32.0.1', true)).toBeUndefined();
    expect(eventUrl('https://a.example.com/?x=1', false)).toBeUndefined();
    expect(eventUrl('https://user@a.example.com', false)).toBeUndefined();
    expect(eventUrl('analytics.example.com', false)).toBeUndefined();
    expect(eventUrl(undefined as unknown as string, false)).toBeUndefined();
  });

  test('campaignQuery keeps only campaign parameters, decoded and re-encoded', () => {
    expect(campaignQuery('shop://sale?utm_source=news+letter&id=4&mtm_kwd=a%20b&PK_campaign=x#frag')).toBe(
      'utm_source=news%20letter&mtm_kwd=a%20b&PK_campaign=x',
    );
    expect(campaignQuery('https://example.com/sale?id=4')).toBeUndefined();
    expect(campaignQuery('https://example.com/sale')).toBeUndefined();
    const logs: string[] = [];
    expect(campaignQuery('shop://x?utm_source=%E0%A4%A', (m) => logs.push(m))).toBeUndefined();
    expect(logs[0]).toMatch(/malformed/);
  });

  test('uuid4 and randomHex', () => {
    const ids = new Set(Array.from({ length: 100 }, () => uuid4()));
    expect(ids.size).toBe(100);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(uuid4(() => 0.5)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(randomHex()).toMatch(/^[0-9a-f]{16}$/);
  });
});

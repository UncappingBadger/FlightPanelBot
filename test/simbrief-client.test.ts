import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { parseOfp, SIMBRIEF_FETCHER_URL, SimbriefClient } from '../src/simbrief/client.js';

interface Seen {
  url: string;
  headers: Record<string, string>;
  redirect?: string;
  hasSignal: boolean;
}

function fakeFetch(reply: (url: string) => { status?: number; raw?: string; headers?: Record<string, string> } | Error) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, redirect: init?.redirect, hasSignal: init?.signal !== undefined });
    const r = reply(String(url));
    if (r instanceof Error) throw r;
    return new Response(r.raw ?? '', { status: r.status ?? 200, ...(r.headers ? { headers: r.headers } : {}) });
  }) as unknown as typeof fetch;
  return { fetchFn, seen };
}

// Shaped like what fetcher.php?json=1 actually answers for a two-fix hop, trimmed to what parseOfp reads.
const OFP_JSON = JSON.stringify({
  fetch: { status: 'Success', userid: '12345' },
  origin: { icao_code: 'egll', pos_lat: '51.4706', pos_long: '-0.461941' },
  destination: { icao_code: 'EGKK', pos_lat: '51.148056', pos_long: '-0.190278' },
  general: { icao_airline: 'baw', flight_number: '123' },
  navlog: {
    fix: [
      { ident: 'WOD', pos_lat: '51.3', pos_long: '-0.3', distance: '20', wind_data: { level: [{ altitude: '10000', wind_dir: '250', wind_spd: '30', oat: '5' }] } },
      { ident: 'EGKK', pos_lat: '51.148056', pos_long: '-0.190278', distance: '10', wind_data: { level: [{ altitude: '5000', wind_dir: '260', wind_spd: '20', oat: '10' }] } },
    ],
  },
});

describe('reading a fetcher.php?json=1 response', () => {
  it('reads origin, destination, flight number and every navlog fix, upper-casing the airport codes', () => {
    const ofp = parseOfp(JSON.parse(OFP_JSON))!;
    assert.equal(ofp.originIcao, 'EGLL');
    assert.equal(ofp.originLatDeg, 51.4706);
    assert.equal(ofp.originLonDeg, -0.461941);
    assert.equal(ofp.destinationIcao, 'EGKK');
    assert.equal(ofp.flightNumber, 'BAW123');
    assert.equal(ofp.fixes.length, 2);
    assert.deepEqual(ofp.fixes[0], { ident: 'WOD', latDeg: 51.3, lonDeg: -0.3, legNm: 20, winds: [{ altitudeFt: 10000, dirDeg: 250, speedKt: 30 }] });
    assert.equal(ofp.fixes[1]!.ident, 'EGKK');
  });

  it('is null for anything not a successful fetch, or missing an airport', () => {
    assert.equal(parseOfp(null), null);
    assert.equal(parseOfp('not an object'), null);
    assert.equal(parseOfp({}), null);
    assert.equal(parseOfp({ fetch: { status: 'Error: Unknown UserID' } }), null);
    assert.equal(parseOfp({ fetch: { status: 'Success' }, origin: { icao_code: 'EGLL', pos_lat: '1', pos_long: '2' } }), null, 'no destination');
    assert.equal(parseOfp({ fetch: { status: 'Success' }, origin: {}, destination: { icao_code: 'EGKK', pos_lat: '1', pos_long: '2' } }), null, 'origin has no position');
  });

  it('skips a malformed fix, or a malformed wind level, rather than throwing', () => {
    const ofp = parseOfp({
      fetch: { status: 'Success' },
      origin: { icao_code: 'EGLL', pos_lat: '51', pos_long: '0' },
      destination: { icao_code: 'EGKK', pos_lat: '51', pos_long: '0' },
      navlog: { fix: ['not an object', { ident: 'OK', pos_lat: '51', pos_long: '0', distance: '10', wind_data: { level: ['bad', { altitude: '1000', wind_dir: '10', wind_spd: '5' }] } }, { ident: 'no position' }] },
    })!;
    assert.equal(ofp.fixes.length, 1);
    assert.equal(ofp.fixes[0]!.ident, 'OK');
    assert.equal(ofp.fixes[0]!.winds.length, 1);
  });

  it('is null when there is no flight number at all, rather than the empty string', () => {
    const ofp = parseOfp({ fetch: { status: 'Success' }, origin: { icao_code: 'EGLL', pos_lat: '51', pos_long: '0' }, destination: { icao_code: 'EGKK', pos_lat: '51', pos_long: '0' } })!;
    assert.equal(ofp.flightNumber, null);
  });
});

describe('asking SimBrief for a pilot\'s latest OFP', () => {
  let now: number;
  beforeEach(() => {
    now = 1_000_000;
  });
  const client = (f: ReturnType<typeof fakeFetch>, userAgent?: string) => new SimbriefClient({ fetchFn: f.fetchFn, now: () => now, userAgent });

  it('asks by numeric pilot ID, saying only what the app is, and does not follow a redirect', async () => {
    const f = fakeFetch(() => ({ raw: OFP_JSON }));
    const ofp = await client(f, 'FlightPanelBot/1.2.3').latestOfp(12345);
    assert.equal(ofp?.originIcao, 'EGLL');
    assert.equal(SIMBRIEF_FETCHER_URL, 'https://www.simbrief.com/api/xml.fetcher.php');
    assert.equal(f.seen.length, 1);
    assert.equal(f.seen[0]!.url, 'https://www.simbrief.com/api/xml.fetcher.php?userid=12345&json=1');
    assert.deepEqual(f.seen[0]!.headers, { accept: 'application/json', 'user-agent': 'FlightPanelBot/1.2.3' });
    assert.equal(f.seen[0]!.redirect, 'error');
    assert.equal(f.seen[0]!.hasSignal, true);
  });

  it('is null, not thrown, for an ID with no flight plan yet (HTTP 400)', async () => {
    const f = fakeFetch(() => ({ status: 400, raw: '{"fetch":{"status":"Error: Unknown UserID"}}' }));
    assert.equal(await client(f).latestOfp(999), null);
  });

  it('is null, not thrown, when SimBrief cannot be reached at all', async () => {
    const f = fakeFetch(() => new Error('ECONNRESET'));
    assert.equal(await client(f).latestOfp(12345), null);
  });

  it('is null, not thrown, for a body that is not JSON', async () => {
    const f = fakeFetch(() => ({ raw: '<xml>not json</xml>' }));
    assert.equal(await client(f).latestOfp(12345), null);
  });

  it('remembers the answer, and does not ask again within the cache window', async () => {
    const f = fakeFetch(() => ({ raw: OFP_JSON }));
    const c = client(f);
    await c.latestOfp(12345);
    await c.latestOfp(12345);
    assert.equal(f.seen.length, 1);
    now += 25 * 60_000; // past SIMBRIEF_TTL_MS (20 min)
    await c.latestOfp(12345);
    assert.equal(f.seen.length, 2);
  });

  it('asks only once for concurrent requests for the same pilot', async () => {
    const f = fakeFetch(() => ({ raw: OFP_JSON }));
    const c = client(f);
    const [a, b] = await Promise.all([c.latestOfp(12345), c.latestOfp(12345)]);
    assert.equal(f.seen.length, 1);
    assert.equal(a?.originIcao, b?.originIcao);
  });
});

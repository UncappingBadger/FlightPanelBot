import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AeroDaqClient, type AirportFuel, type Stock } from '../src/aerodaq/client.js';
import { renderFuel, renderMarket } from '../src/discord/aerodaqUi.js';

/* ------------------------------------------------------------------ fakes */

function fakeFetch(reply: (url: string) => { status?: number; body?: unknown } | Error) {
  const fetchFn = (async (url: string | URL | Request) => {
    const r = reply(String(url));
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as unknown as typeof fetch;
  return fetchFn;
}

const EGLL: AirportFuel = {
  icao: 'EGLL',
  name: 'Heathrow',
  city: 'London',
  country: 'GB',
  prices: [{ type: 'J', name: 'Jet A', currency: 'USD', perKg: 2.14, perLb: null, perGallon: null, perLitre: null, baseline: 2.26, stockPercent: 50, updatedAt: null }],
};

const stock = (symbol: string, o: Partial<Stock> = {}): Stock => ({
  symbol,
  name: `${symbol} Holdings`,
  sectorSlug: 'aircraft',
  sectorName: 'Aircraft Manufacturers',
  price: 100,
  changePercent: 0,
  updatedAt: 1_000,
  ...o,
});

/* ------------------------------------------------------------------ fuel cache eviction */

describe('AeroDaqClient fuel cache eviction', () => {
  it('FIXED: a FIFO eviction used to evict whichever airport was first inserted, however recently it was actually touched - now the least recently touched one goes instead', async () => {
    let now = 0;
    let calls = 0;
    const fetchFn = fakeFetch(() => {
      calls++;
      return { body: { data: { icao: 'EGLL', name: 'Heathrow', prices: [] } } };
    });
    const c = new AeroDaqClient({ fetchFn, now: () => now });

    // A is queried first - the oldest entry by insertion order, same as B000 will shortly become.
    await c.fuel('AAAA');
    assert.equal(calls, 1);

    // 200 other airports are added. Cache: AAAA, B000..B199 (201 of MAX_FUEL_CACHE=300), nothing evicted yet.
    for (let i = 0; i < 200; i++) await c.fuel(`B${String(i).padStart(3, '0')}`);
    assert.equal(calls, 201);

    // A is touched again, well within its TTL - a real cache hit, not a re-fetch. Under a plain FIFO (insertion order never
    // changes), this does nothing to protect it from eviction; under LRU, this is what should move it to the back of the
    // queue, ahead of B000 - which was inserted around the same time as A but, unlike A, has not been touched since.
    await c.fuel('AAAA');
    assert.equal(calls, 201, 'still a cache hit - no new fetch for touching A again inside its TTL');

    // Fill the cache past capacity with 100 more distinct airports: this alone already forces an eviction partway through
    // (300 distinct entries is MAX_FUEL_CACHE), and one more fresh code after it forces a second. A was bumped to the back
    // of the queue by the touch above, ahead of B000..B199 (never touched again after their own insertion) - under LRU,
    // one of those, not A, should be the one evicted either time.
    for (let i = 200; i < 300; i++) await c.fuel(`C${String(i).padStart(3, '0')}`);
    const callsAtCapacity = calls;
    await c.fuel('DXXX'); // one more fresh, never-seen code, forcing a further eviction

    // A should still be cached (no new fetch); B000, untouched since the very start, should have been the one evicted instead.
    const callsBeforeFinalChecks = calls;
    assert.equal(callsBeforeFinalChecks, callsAtCapacity + 1, 'exactly one new fetch so far, for the forcing airport itself');
    await c.fuel('AAAA');
    assert.equal(calls, callsBeforeFinalChecks, "FIXED: A, touched most recently among the original entries, is not the one evicted");
    await c.fuel('B000');
    assert.equal(calls, callsBeforeFinalChecks + 1, 'B000, never touched again after its own insertion, is correctly the one evicted instead');
  });
});

/* ------------------------------------------------------------------ concurrent fuel lookups */

describe('AeroDaqClient fuel concurrency', () => {
  it('two concurrent lookups for the same airport share one fetch, no torn read', async () => {
    let calls = 0;
    const fetchFn = fakeFetch(() => {
      calls++;
      return { body: { data: { icao: 'EGLL', name: 'Heathrow', prices: [] } } };
    });
    const c = new AeroDaqClient({ fetchFn, now: () => 0 });
    const [a, b] = await Promise.all([c.fuel('EGLL'), c.fuel('EGLL')]);
    assert.equal(calls, 1);
    assert.deepEqual(a, b);
  });
});

/* ------------------------------------------------------------------ extreme fuel price values */

describe('fuel price display under extreme values', () => {
  it('does not produce NaN/Infinity or crash with a vanishingly small positive baseline', () => {
    const tiny: AirportFuel = { ...EGLL, prices: [{ ...EGLL.prices[0]!, perKg: 1000, baseline: 0.0001 }] };
    const j = renderFuel(tiny).toJSON();
    const value = j.fields![0]!.value;
    assert.doesNotMatch(value, /NaN|Infinity/);
  });

  it('does not crash or misreport for a negative baseline or negative price (never real, but never trusted either)', () => {
    const neg: AirportFuel = { ...EGLL, prices: [{ ...EGLL.prices[0]!, perKg: -5, baseline: -2 }] };
    const j = renderFuel(neg).toJSON();
    const value = j.fields![0]!.value;
    assert.doesNotMatch(value, /NaN|Infinity/);
    // baseline <= 0 is guarded out of the comparison line entirely (aerodaqUi.ts:35) - confirm it is indeed skipped, not silently wrong.
    assert.doesNotMatch(value, /below its usual|above its usual/);
  });
});

/* ------------------------------------------------------------------ extreme market values */

describe('market board under extreme values', () => {
  it('still fits the 6000-character budget with absurdly large prices and many companies', () => {
    const many: Stock[] = [];
    for (let i = 0; i < 300; i++) many.push(stock(`S${String(i).padStart(3, '0')}`, { price: 1e14 + i, changePercent: (i % 7) - 3 }));
    const embeds = renderMarket(many, 2_000);
    const chars = embeds.reduce((n, e) => {
      const j = e.toJSON();
      return n + (j.title?.length ?? 0) + (j.description?.length ?? 0) + (j.footer?.text.length ?? 0);
    }, 0);
    assert.ok(chars <= 6000, `${chars} characters with huge prices`);
    assert.ok(embeds.length <= 10);
  });

  it('a near-zero but nonzero changePercent never rounds to "-0.00%"', () => {
    const s = stock('X', { changePercent: -0.0000001 });
    const embeds = renderMarket([s], 0);
    const all = embeds.map((e) => e.toJSON().description ?? '').join('\n');
    assert.doesNotMatch(all, /-0\.00%/);
  });

  it('an extremely large changePercent does not overflow toFixed into exponential notation', () => {
    const s = stock('X', { changePercent: 1e10 });
    const embeds = renderMarket([s], 0);
    const all = embeds.map((e) => e.toJSON().description ?? '').join('\n');
    assert.doesNotMatch(all, /e\+\d/i, 'exponential notation would break the fixed-width table columns');
  });
});

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LiveFeedError, type AirlineFlight } from '../src/fshub/liveFeed.js';
import { envelopeFor } from '../src/services/aircraftPerformance.js';
import { FlightAdvisor, stillClimbingOut, type Advisory } from '../src/services/flightAdvisor.js';
import { HOUR, T0, makeHarness, sj, type Harness } from './helpers.js';

const MIN = 60_000;
const NOW = T0 + 6 * HOUR;

/*
 * Adversarial stress tests for flightAdvisor.ts's climb-out suppression (`stillClimbingOut`), on top of the already-fixed false
 * "late" warning during climb. Each test either proves a real, reproducible gap against the current compiled code, or is left in
 * to document a case that turned out to already be handled correctly.
 */

class FakeFeed {
  flights: AirlineFlight[] = [];
  failing = false;
  calls: string[] = [];
  async airlineFlights(abbr: string) {
    this.calls.push(abbr);
    if (this.failing) throw new LiveFeedError('down');
    return this.flights;
  }
}

const flight = (over: Partial<AirlineFlight> = {}): AirlineFlight => ({
  flightId: 'f1', pilotId: 7001, callsign: 'TST123', dep: 'EGLL', arr: 'EGKK', phase: 'cruise', onGround: false, etaMinutes: 37,
  aircraftIcao: 'A320', speedKts: 450, distanceToGoNm: 278,
  ...over,
});

describe('STRESS: stillClimbingOut against aircraft types the envelope table does not really fit', () => {
  it('FIXED: a genuinely unrecognised, genuinely slow aircraft type now escapes "still climbing out" once settled, even with an ambiguous phase', () => {
    // A type neither aircraftPerformance.ts nor aircraftSpeeds.ts has ever heard of fell back to the "narrowbody" class
    // (440 kt) with classKnown:false - a reasonable guess for an airliner, but wildly wrong for anything that is not one. A
    // real, slow aircraft (an unlisted ultralight/glider/homebuilt type code, or a rotorcraft type not in the helicopter list)
    // cruising at its own genuine, settled speed used to always read as slower than 90% of that fallback band's minimum, so it
    // could never be read as having left the climb. `stillClimbingOut` now only trusts the speed side of the fallback when
    // `envelope.classKnown` - for a genuinely unrecognised type it is false, so only the altitude side (against the flight's
    // own filed cruise level, never a guess) is left to settle it.
    const unknown = envelopeFor('ZZZZ'); // not in CEILING_FT, CRUISE_TAS_RANGE, or any aircraftSpeeds.ts class list
    assert.equal(unknown.known, false);
    assert.equal(unknown.classKnown, false);
    // A genuinely settled cruise for this (hypothetical slow) type: steady speed and altitude for the last several polls.
    const settledCruise = { phase: 'cruise' as const, speedKts: 90, altitudeFt: 9000, cruiseLevel: 90 };
    assert.equal(
      stillClimbingOut(settledCruise, unknown),
      false,
      'with an explicit phase of cruise, this is at least correctly read as settled (phase short-circuits the fallback)',
    );
    // The moment FsHub reports `calculating` (or no phase at all - routine for a long time per the module's own doc comment)
    // instead of an explicit "cruise", this now still correctly reads as settled: the speed check is skipped for an unrecognised
    // type, and the altitude check sees 9000 ft against a 9000 ft filed cruise level - clearly at it, not below 90% of it.
    const sameCruiseButUnknownPhase = { phase: 'calculating' as const, speedKts: 90, altitudeFt: 9000, cruiseLevel: 90 };
    assert.equal(
      stillClimbingOut(sameCruiseButUnknownPhase, unknown),
      false,
      'FIXED: the same settled, steady 90kt/9000ft for a genuinely unrecognised type no longer reads as still climbing',
    );
  });

  it('confirms a recognised slow class (e.g. a listed piston or helicopter) still gets the speed check, just scaled to its own real cruise', () => {
    // Sanity check / contrast: a type aircraftSpeeds.ts does recognise, even though aircraftPerformance.ts's own precise table
    // does not, gets a correctly-centred (if wider) fallback band - classKnown is true, so the fix above does not weaken this
    // case: a genuine climb (slow AND low) for this type must still be caught.
    const c172 = envelopeFor('C172'); // piston, overridden to 105kt
    assert.equal(c172.known, false); // "known" only means the *type-specific* ceiling/cruise table
    assert.equal(c172.classKnown, true); // but aircraftSpeeds.ts does recognise it as a piston
    const settled = { phase: 'calculating' as const, speedKts: 100, altitudeFt: 6000, cruiseLevel: 60 };
    assert.equal(stillClimbingOut(settled, c172), false, 'a recognised slow class gets a band scaled to it, so a settled cruise correctly reads as settled');
    const climbing = { phase: 'calculating' as const, speedKts: 40, altitudeFt: 1500, cruiseLevel: 60 };
    assert.equal(stillClimbingOut(climbing, c172), true, 'a genuine climb (well below its own scaled band, and well below its filed cruise level) is still caught');
  });
});

describe('STRESS: a real "trending late" that gets masked because FsHub is still stuck on `calculating`', () => {
  let h: Harness;
  let feed: FakeFeed;
  let advisor: FlightAdvisor;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    advisor = new FlightAdvisor({ store: h.store, feed, now: () => h.clock.now });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW, deadline: NOW + 2 * HOUR, distanceNm: 500 })]);
  });
  afterEach(async () => {
    await h.close();
  });

  it('FIXED: a genuinely late, slow early-descent with phase stuck on `calculating`, well past the start of the route, is no longer suppressed as "still climbing out"', async () => {
    // Module doc: FsHub can report `calculating` for a long time even well after reaching cruise. The same ambiguity cuts the
    // other way too: nothing stops it being stuck on `calculating` into a slow, low early descent - and a slow, low early
    // descent is read by the speed/altitude fallback exactly the same as a slow, low climb. `stillClimbingOut` now also checks
    // `distanceToGoNm` against the job's own planned distance (500 nm here): 278 nm still to go is only 55% of the route left,
    // far past however much of it a real initial climb could ever cover, so this can only be a genuine early descent.
    feed.flights = [flight({ etaMinutes: 400, phase: 'calculating', speedKts: 200, altitudeFt: 8000, aircraftIcao: 'A320', distanceToGoNm: 278 })];
    await advisor.run();
    const duringClimbLookalike = advisor.forJob(idOf('a'));
    // Contrast: the exact same figures with an explicit `descending` phase ARE evaluated (existing test in flight-advisor.test.ts).
    feed.flights = [flight({ etaMinutes: 400, phase: 'descending', speedKts: 200, altitudeFt: 8000, aircraftIcao: 'A320', distanceToGoNm: 278 })];
    h.clock.advance(2 * MIN);
    await advisor.run();
    const withExplicitDescendingPhase = advisor.forJob(idOf('a'));
    assert.ok(withExplicitDescendingPhase, 'an explicit descending phase correctly gets a real, actionable late warning');
    assert.ok(duringClimbLookalike, 'the identical speed/altitude with an ambiguous `calculating` phase now also gets the same warning, since it is well past the start of the route');
  });

  it('still suppressed near the actual start of the route: an ambiguous `calculating` phase that is genuinely slow, low, and barely into the route reads as a climb, same as before', async () => {
    feed.flights = [flight({ etaMinutes: 400, phase: 'calculating', speedKts: 200, altitudeFt: 8000, aircraftIcao: 'A320', distanceToGoNm: 490 })]; // 490 of 500 nm still to go
    await advisor.run();
    assert.equal(advisor.forJob(idOf('a')), null, 'barely any of the route is behind it, so this is still read as the initial climb, not a descent');
  });
});

describe('STRESS: repeated DMs from a phase that flaps across the climb/settled boundary', () => {
  let h: Harness;
  let feed: FakeFeed;
  let advisor: FlightAdvisor;
  let sent: Array<{ to: string; content: string }>;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    sent = [];
    advisor = new FlightAdvisor({ store: h.store, feed, now: () => h.clock.now, send: async (to, content) => (sent.push({ to, content }), true) });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW, deadline: NOW + 2 * HOUR })]);
    h.jobs.reserve(idOf('a'), [1], { discordId: '999', username: 'flapper' });
  });
  afterEach(async () => {
    await h.close();
  });

  it('FIXED: a phase that flaps back into `climbing` between polls no longer re-arms the DM for the same still-ongoing lateness', async () => {
    // Same underlying episode throughout (etaMinutes: 400, badly late) - only the phase label flaps, as noisy live data can.
    feed.flights = [flight({ etaMinutes: 400, phase: 'cruise' })];
    await advisor.run();
    assert.equal(sent.length, 1, 'told once, as expected');
    h.clock.advance(2 * MIN);
    feed.flights = [flight({ etaMinutes: 400, phase: 'climbing', speedKts: 180 })]; // a single noisy poll reporting "climbing" again
    await advisor.run();
    h.clock.advance(2 * MIN);
    feed.flights = [flight({ etaMinutes: 400, phase: 'cruise' })]; // back to cruise, same still-unresolved lateness
    await advisor.run();
    assert.equal(
      sent.length,
      1,
      'FIXED: still the exact same ongoing episode (never resolved) - the noisy climbing reading in between no longer clears "already told" and re-sends',
    );
  });
});

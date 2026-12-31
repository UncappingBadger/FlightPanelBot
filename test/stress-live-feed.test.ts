import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isFlying, LiveFeed, type AirlineFlight, type LivePilot } from '../src/fshub/liveFeed.js';
import { LiveTracker, type LiveStatus } from '../src/services/liveTracker.js';
import { HOUR, T0, USER_A, makeHarness, sj, type Harness } from './helpers.js';
import { FakeFsHub, FakeUser, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';

/* Adversarial stress tests for src/fshub/liveFeed.ts and src/services/liveTracker.ts. Everything below is made up. */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('stress: LiveFeed.pilot()/pilotDetail() parsing under adversarial FsHub payloads', () => {
  let reply: (url: string) => Response;
  const fakeFetch: typeof fetch = async (input) => reply(String(input));
  const feed = () => new LiveFeed({ fetchFn: fakeFetch, userAgent: 'test', now: () => 1_000_000 });

  it('FIXED: a numeric callsign (plan.callsign as a JSON number) no longer fails the whole pilot, just reads as null', async () => {
    reply = () =>
      json({
        pilot_id: 7,
        is_airborne: true,
        active_flight: { id: 'a', phase: 'cruise', position: { on_ground: false }, plan: { callsign: 450, departure: 'EGLL', arrival: 'EGKK' } },
      });
    // A purely-numeric flight number plausibly round-trips through FsHub's own JSON as a number rather than a string.
    // Every other field here is perfectly valid; only callsign's type is off, and that alone must not cost the whole flight
    // (plan.callsign/flight_no now use the same lenient coerce-or-null transform as the airlineFlights() path below).
    const p = await feed().pilot(7);
    assert.equal(p?.flight?.callsign, null, 'the bad value is dropped to null, not thrown');
    assert.equal(p?.flight?.dep, 'EGLL', 'the rest of the flight is unaffected');
  });

  it('FIXED: flight_no as a JSON number no longer fails the whole pilot, via pilotDetail too', async () => {
    reply = () =>
      json({
        pilot_id: 7,
        is_airborne: true,
        active_flight: { id: 'a', phase: 'cruise', position: { on_ground: false }, plan: { flight_no: 450, departure: 'EGLL', arrival: 'EGKK' } },
      });
    const p = await feed().pilotDetail(7);
    assert.notEqual(p, null);
  });

  it('airlineFlights tolerates the exact same numeric callsign/flight_no without throwing or dropping the flight, same as pilot()/pilotDetail() now do', async () => {
    // AirlineFlightSchema's plan.callsign/flight_no, and PilotSchema/DetailSchema's, now all share the same lenient
    // `callsignOrNull` zod transform (coerce-or-null) - the same shape of bad input gets the same outcome regardless of
    // which of the three FsHub endpoints answers.
    let calls = 0;
    reply = () => {
      calls++;
      return json({ flights: [{ id: 'a', phase: 'cruise', position: { on_ground: false }, pilot: { id: 7 }, plan: { callsign: 450, flight_no: 450, departure: 'EGLL', arrival: 'EGKK' } }] });
    };
    const flights = await feed().airlineFlights('TST');
    assert.equal(flights.length, 1, 'the flight survives even though callsign/flight_no are numbers');
    assert.equal(flights[0]!.callsign, null, 'the bad value is simply dropped to null here, not thrown');
    assert.equal(calls, 1);
  });

  it('FIXED: callsign as an empty-but-present array or object rather than a string no longer fails the whole pilot', async () => {
    reply = () =>
      json({
        pilot_id: 7,
        is_airborne: true,
        active_flight: { id: 'a', phase: 'cruise', position: { on_ground: false }, plan: { callsign: [], departure: 'EGLL', arrival: 'EGKK' } },
      });
    const p = await feed().pilot(7);
    assert.equal(p?.flight?.callsign, null);
  });

  it('survives a callsign over the 12-character limit by reading it as null, not by throwing (plan.callsign IS a string, just long)', async () => {
    reply = () =>
      json({
        pilot_id: 7,
        is_airborne: true,
        active_flight: { id: 'a', phase: 'cruise', position: { on_ground: false }, plan: { callsign: 'WAY-TOO-LONG-CALLSIGN-123', departure: 'EGLL', arrival: 'EGKK' } },
      });
    const p = await feed().pilot(7);
    assert.equal(p!.flight!.callsign, null, 'too long to be a real callsign, read as none rather than truncated or kept');
  });

  it('reads a callsign containing characters normalizeFlightNumber would reject (spaces, punctuation) the same permissive way as a flight number', async () => {
    reply = () =>
      json({
        pilot_id: 7,
        is_airborne: true,
        active_flight: { id: 'a', phase: 'cruise', position: { on_ground: false }, plan: { callsign: 'BA 123!', departure: 'EGLL', arrival: 'EGKK' } },
      });
    const p = await feed().pilot(7);
    // liveFeed's own `code()` regex is /^[A-Z0-9-]{1,12}$/ - a space or `!` fails it, so this reads as null even though
    // it is a perfectly normal-looking callsign a pilot might file. Documented here so the two independent character
    // allow-lists (liveFeed's `code()` and jobs/types.ts's `normalizeFlightNumber`) don't silently drift apart.
    assert.equal(p!.flight!.callsign, null);
  });
});

describe('stress: isFlying() phase/onGround matrix, including phases FsHub has not documented yet', () => {
  it('a never-seen phase with no onGround flag at all defaults to not-flying (fails closed, not open)', () => {
    assert.equal(isFlying('some_future_phase_fshub_has_not_announced', undefined), false);
    assert.equal(isFlying('some_future_phase_fshub_has_not_announced', null), false);
  });

  it('an unknown phase still defers to onGround when it is known either way', () => {
    assert.equal(isFlying('some_future_phase', false), true, 'onGround:false wins when the phase itself is not recognised');
    assert.equal(isFlying('some_future_phase', true), false);
  });

  it('onGround:true overrides even a known airborne phase (defensive: the aircraft itself should never be wrong)', () => {
    assert.equal(isFlying('cruise', true), false);
    assert.equal(isFlying('climbing', true), false);
  });

  it('a known ground phase is not flying even if onGround incorrectly says false (phase wins over a stale ground flag)', () => {
    assert.equal(isFlying('arrived', false), false);
    assert.equal(isFlying('taxiing_to_gate', false), false);
  });

  it("'approach' (the old spelling) and 'on_approach' agree", () => {
    assert.equal(isFlying('approach', null), true);
    assert.equal(isFlying('on_approach', null), true);
  });

  it('phase null/undefined and onGround null/undefined together reads as not flying (nothing to go on)', () => {
    assert.equal(isFlying(null, null), false);
    assert.equal(isFlying(undefined, undefined), false);
  });
});

describe('stress: LiveTracker refile-race tie-break (pilotOf) when neither candidate has a usable timestamp', () => {
  let h: Harness;
  let d: DiscordHarness;
  let tracker: LiveTracker;
  let alice: FakeUser;
  let pid: number;

  class FakeAirlineFeed {
    airline = new Map<string, AirlineFlight[]>();
    calls: string[] = [];
    async onlinePilotIds() {
      return new Set<number>();
    }
    async pilot(): Promise<LivePilot | null> {
      return null;
    }
    async airlineFlights(code: string): Promise<AirlineFlight[]> {
      this.calls.push(code);
      return this.airline.get(code) ?? [];
    }
  }
  let feed: FakeAirlineFeed;

  const setupOne = async () => {
    h = await makeHarness();
    h.clock.now = T0 + 6 * HOUR;
    const fshub = new FakeFsHub();
    feed = new FakeAirlineFeed();
    d = makeDiscordHarness(h, { fshub });
    alice = d.client.user(new FakeUser(USER_A.discordId, USER_A.username));
    pid = h.panel.id;
    h.store.updatePanel(pid, { fshubAirlineId: 8123, fshubAirlineName: 'Test Air' });
    h.jobs.sync(pid, [sj('s', 'EGLL-EGKK', { availableFrom: T0, deadline: T0 + 12 * HOUR, aircraft: 'A320' })]);
    h.jobs.reserve(h.store.listJobs(pid).find((j) => j.sourceKey === 's')!.id, [1], { discordId: alice.id, username: alice.username });
    tracker = new LiveTracker({ store: h.store, feed: feed as unknown as any, complete: null, now: () => h.clock.now });
  };

  it('FIXED: a mid-flight refile with two simultaneously-airborne candidates and no timestamp on either picks the same one regardless of array order, rather than flapping', async () => {
    await setupOne();
    // Both records are airborne (flying.length > 1, the actual ambiguous branch), and neither has lastSeenAt/lastMovedAt -
    // exactly what a brand new refiled record looks like for the few seconds before FsHub attaches its first position
    // update. freshestOf has nothing to compare and returns null, so pilotOf now falls back to a deterministic (lexically
    // later flight ID) tie-break instead of the raw, unfiltered `flights[0]`.
    const old: AirlineFlight = { flightId: 'old', pilotId: 1001, callsign: 'TST-OLD', dep: 'EGLL', arr: 'EGKK', phase: 'cruise', onGround: false, etaMinutes: 40 };
    const refiled: AirlineFlight = { flightId: 'new', pilotId: 1001, callsign: 'TST-NEW', dep: 'EGLL', arr: 'EGKK', phase: 'cruise', onGround: false, etaMinutes: 40 };
    feed.airline.set('TST', [old, refiled]);
    await tracker.run();
    const first: LiveStatus | null = tracker.statusOf(alice.id);

    // Same two candidates, only the array order flipped (e.g. because FsHub's own listing order happened to differ this
    // poll) - a real client has no control over that order, and nothing here is actually different about the flight.
    h.clock.advance(60_000);
    feed.airline.set('TST', [refiled, old]);
    await tracker.run();
    const second: LiveStatus | null = tracker.statusOf(alice.id);
    assert.equal(second?.callsign, first?.callsign, 'the same candidate wins both times - the reported callsign must not flap poll to poll purely because of listing order');
  });
});

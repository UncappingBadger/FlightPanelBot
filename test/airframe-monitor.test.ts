import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AeroContract, AeroFlight } from '../src/aeroconomy/client.js';
import type { Panel } from '../src/db/store.js';
import { LiveFeedError, type AirlineFlight } from '../src/fshub/liveFeed.js';
import {
  AUTO_MANIFEST_RETRY_MS,
  AirframeMonitor,
  CACHE_REFRESH_MS,
  DETECTION_GRACE_MS,
  IDLE_MANIFEST_CHECK_MS,
  MANIFEST_GRACE_MS,
  airframeProblem,
  isOwnFlightEarly,
  manifestForNow,
  manifestForWindow,
  resolvedText,
  warningText,
  type AirframeProblem,
} from '../src/services/airframeMonitor.js';
import type { AeroAircraft } from '../src/aeroconomy/account.js';
import type { LoadManifestOutcome } from '../src/aeroconomy/manifestAssign.js';
import type { RefreshOutcome } from '../src/services/refresh.js';
import { DAY_MS, startOfUtcDay } from '../src/services/reminders.js';
import { HOUR, T0, USER_A, makeHarness, sj, type Harness } from './helpers.js';

const MIN = 60_000;
const NOW = T0 + 6 * HOUR;
const AIRLINE = 5169;

/* ------------------------------------------------------------------ airframeProblem (pure) */

describe('whether the aircraft and the manifest line up', () => {
  const detected = { aeroconomyDetected: true, aeroconomySerial: 619 };
  const notDetected = { aeroconomyDetected: false, aeroconomySerial: null };
  const assigned: AeroFlight = { number: 'WLF480', dep: 'KORD', arr: 'KLAX', start: 0, end: 1, status: 'assigned', aircraftSerial: 619 };

  it('says nothing is wrong when FsHub sees the right aircraft on a manifest assigned to it', () => {
    assert.equal(airframeProblem(detected, assigned), null);
  });

  it("flags it when FsHub does not see the pilot in one of the airline's own aircraft at all, manifest or not", () => {
    assert.deepEqual(airframeProblem(notDetected, assigned), { kind: 'not_detected' });
    assert.deepEqual(airframeProblem(notDetected, null), { kind: 'not_detected' });
  });

  it('flags no manifest when none covers this window, even with the right aircraft detected', () => {
    assert.deepEqual(airframeProblem(detected, null), { kind: 'no_manifest' });
  });

  it('flags not yet assigned when a manifest exists for the window but has no aircraft on it', () => {
    const planned: AeroFlight = { ...assigned, status: 'planned', aircraftSerial: undefined };
    assert.deepEqual(airframeProblem(detected, planned), { kind: 'not_assigned' });
  });

  it('flags the wrong aircraft when the manifest is assigned to a different serial than the one FsHub sees', () => {
    const someoneElses: AeroFlight = { ...assigned, aircraftSerial: 42 };
    assert.deepEqual(airframeProblem(detected, someoneElses), { kind: 'wrong_aircraft', manifestSerial: 42 });
  });
});

describe("which of a flight number's manifests (it recurs weekly) covers right now", () => {
  const m = (over: Partial<AeroFlight>): AeroFlight => ({ number: 'WLF480', dep: 'KORD', arr: 'KLAX', start: 0, end: 0, status: 'assigned', ...over });

  it('picks the one instance whose window covers now', () => {
    const past = m({ start: 0, end: 100, status: 'completed' });
    const live = m({ start: 100, end: 200, status: 'assigned', aircraftSerial: 619 });
    const future = m({ start: 200, end: 300, status: 'planned' });
    assert.deepEqual(manifestForNow([past, live, future], 150), live);
  });

  it('treats a completed, cancelled or failed manifest as no claim at all, even if its window covers now', () => {
    for (const status of ['completed', 'cancelled', 'failed']) {
      assert.equal(manifestForNow([m({ start: 0, end: 100, status })], 50), null, status);
    }
  });

  it('is null with no manifest at all, or none whose window covers now', () => {
    assert.equal(manifestForNow([], 50), null);
    assert.equal(manifestForNow([m({ start: 200, end: 300 })], 50), null);
  });

  it('picks the next upcoming window once given an ETA, for a long-haul flight checked before its own window opens', () => {
    const notYetOpen = m({ start: 200, end: 300, aircraftSerial: 619 });
    assert.equal(manifestForNow([notYetOpen], 50), null, 'without an ETA, still strictly by the clock');
    assert.deepEqual(manifestForNow([notYetOpen], 50, 250), notYetOpen, "with one, and it'll open before landing");
  });

  it('never reaches past the ETA into a later, unrelated weekly occurrence', () => {
    const tooFarOut = m({ start: 10_000, end: 10_100, aircraftSerial: 619 });
    assert.equal(manifestForNow([tooFarOut], 50, 500), null, 'ETA is long before this window would even open');
  });

  it('with several upcoming windows, picks the soonest one that will open before landing', () => {
    const soon = m({ start: 200, end: 300, aircraftSerial: 1 });
    const later = m({ start: 280, end: 380, aircraftSerial: 2 });
    assert.deepEqual(manifestForNow([later, soon], 50, 290), soon);
  });

  it('still prefers a window that already covers now over any upcoming one, ETA or not', () => {
    const live = m({ start: 100, end: 200, aircraftSerial: 619 });
    const upcoming = m({ start: 200, end: 300, aircraftSerial: 42 });
    assert.deepEqual(manifestForNow([upcoming, live], 150, 280), live);
  });
});

/* ------------------------------------------------------------------ manifestForWindow */

describe("matching a leg's own airports and window to a manifest, with no live flight to go by", () => {
  const m = (over: Partial<AeroFlight>): AeroFlight => ({ number: 'WLF480', dep: 'KORD', arr: 'KLAX', start: 1_000, end: 1_100, status: 'planned', ...over });

  it('finds the one manifest whose airports and window are this leg\'s, whatever its flight number', () => {
    const it1 = m({ number: 'WLF999' });
    assert.deepEqual(manifestForWindow([it1], 'KORD', 'KLAX', 1_000, 1_100), it1);
  });

  it('is null when nothing matches', () => {
    assert.equal(manifestForWindow([], 'KORD', 'KLAX', 1_000, 1_100), null);
    assert.equal(manifestForWindow([m({ dep: 'KJFK' })], 'KORD', 'KLAX', 1_000, 1_100), null, 'wrong departure airport');
    assert.equal(manifestForWindow([m({ start: 1_000 + 300_000, end: 1_100 + 300_000 })], 'KORD', 'KLAX', 1_000, 1_100), null, 'window far off');
  });

  it('is ambiguous when more than one manifest claims the same airports and window, and never guesses between them', () => {
    const a = m({ number: 'WLF001' });
    const b = m({ number: 'WLF002' });
    assert.equal(manifestForWindow([a, b], 'KORD', 'KLAX', 1_000, 1_100), 'ambiguous');
  });

  it('tolerates a window a couple of minutes either side, the same as the sheet\'s own Aeroconomy-number matching', () => {
    const close = m({ start: 1_000 + 90_000, end: 1_100 + 90_000 });
    assert.deepEqual(manifestForWindow([close], 'KORD', 'KLAX', 1_000, 1_100), close, 'within tolerance');
    const far = m({ start: 1_000 + 300_000, end: 1_100 + 300_000 });
    assert.equal(manifestForWindow([far], 'KORD', 'KLAX', 1_000, 1_100), null, 'outside it');
  });

  it('never matches a cancelled manifest, and is case/space-insensitive on the airports', () => {
    assert.equal(manifestForWindow([m({ status: 'cancelled' })], 'KORD', 'KLAX', 1_000, 1_100), null);
    assert.deepEqual(manifestForWindow([m({})], ' kord ', ' klax ', 1_000, 1_100), m({}));
  });
});

/* ------------------------------------------------------------------ isOwnFlightEarly */

describe("an airline's own flight, before it is flying or has an ETA", () => {
  const f = (over: Partial<AirlineFlight> = {}): AirlineFlight => ({
    flightId: 'f1', pilotId: 1, callsign: 'WLF480', dep: 'KORD', arr: 'KLAX', phase: 'awaiting_departure', onGround: true, etaMinutes: null,
    ...over,
  });

  it("counts a flight still on the ground under the airline's own callsign, with no ETA yet", () => {
    assert.equal(isOwnFlightEarly(f(), 'WLF'), true);
  });

  it('is false for another airline\'s callsign, or a flight with no route filed', () => {
    assert.equal(isOwnFlightEarly(f({ callsign: 'XYZ480' }), 'WLF'), false);
    assert.equal(isOwnFlightEarly(f({ dep: null }), 'WLF'), false);
    assert.equal(isOwnFlightEarly(f({ arr: null }), 'WLF'), false);
  });

  it('is counted by the flight number too, when the pilot flies under a callsign of their own', () => {
    assert.equal(isOwnFlightEarly(f({ callsign: 'MYMATE', flightNo: 'WLF480' }), 'WLF'), true);
  });
});

/* ------------------------------------------------------------------ warningText */

describe('what the warning DM says', () => {
  const panel = { airlineName: 'WolfAir Aviation' };
  const cases: Array<[AirframeProblem, RegExp]> = [
    [{ kind: 'not_detected' }, /FsHub does not see you in one of the airline's own Aeroconomy aircraft/],
    [{ kind: 'no_manifest' }, /Aeroconomy has no manifest for this leg right now/],
    [{ kind: 'not_assigned' }, /has not been assigned to an aircraft yet/],
    [{ kind: 'wrong_aircraft', manifestSerial: 42 }, /assigned to a different aircraft \(serial 42\)/],
  ];

  for (const [problem, re] of cases) {
    it(`says so for ${problem.kind}`, () => {
      const text = warningText(panel, 'WLF480', 'WLF480', 'KORD', 'KLAX', problem);
      assert.match(text, re);
      assert.match(text, /mandatory safety check and cannot be switched off/);
    });
  }

  it('names the callsign too when it differs from the flight number', () => {
    const text = warningText(panel, 'WLF480', 'MYMATE', 'KORD', 'KLAX', { kind: 'not_detected' });
    assert.match(text, /flying as MYMATE/);
  });
});

/* ------------------------------------------------------------------ resolvedText */

describe('what the all-clear DM says', () => {
  const panel = { airlineName: 'WolfAir Aviation' };

  it('says the problem has cleared', () => {
    const text = resolvedText(panel, 'WLF480', 'WLF480', 'KORD', 'KLAX');
    assert.match(text, /has cleared/);
    assert.match(text, /counting towards the airline's economy normally/);
  });

  it('names the callsign too when it differs from the flight number', () => {
    const text = resolvedText(panel, 'WLF480', 'MYMATE', 'KORD', 'KLAX');
    assert.match(text, /flying as MYMATE/);
  });
});

/* ------------------------------------------------------------------ AirframeMonitor (the polling wrapper) */

class FakeFeed {
  flights: AirlineFlight[] = [];
  failing = false;
  async airlineFlights(_abbr: string) {
    if (this.failing) throw new LiveFeedError('down');
    return this.flights;
  }
}

class FakeAero {
  contracts: AeroContract[] = [];
  manifestsByContract = new Map<number, AeroFlight[]>();
  manifestCalls: number[] = [];
  /** `null` (no lock), an owner, or a function to throw/compute one - the same shapes the real client's own callers handle. */
  lock: { airlineId: number; businessId: number } | null | (() => { airlineId: number; businessId: number } | null) = null;
  lockCalls: number[] = [];
  /** What `pilotAircraft` answers beyond `lock`'s own airline/business - null (unknown) by default, or a fixed value, or a
   *  function to compute one, the same shapes `lock` allows. Most tests only care about `lock` itself (the `not_detected`
   *  fast path), so leaving this unset makes `pilotAircraft`'s serial null, which never matches a manifest's own serial and
   *  so never falsely satisfies the `wrong_aircraft` fast path either. */
  aircraftExtra:
    | { serial?: number | null; registration?: string | null; icao?: string | null; model?: string | null; airborne?: boolean | null; contractId?: number | null }
    | null
    | (() => { serial?: number | null; registration?: string | null; icao?: string | null; model?: string | null; airborne?: boolean | null; contractId?: number | null } | null) = null;
  pilotAircraftCalls: number[] = [];
  async airlineContracts(_airlineId: number) {
    return this.contracts;
  }
  async manifests(contractId: number) {
    this.manifestCalls.push(contractId);
    return this.manifestsByContract.get(contractId) ?? [];
  }
  async pilotAircraftOwner(pilotId: number) {
    this.lockCalls.push(pilotId);
    return typeof this.lock === 'function' ? this.lock() : this.lock;
  }
  async pilotAircraft(pilotId: number) {
    this.pilotAircraftCalls.push(pilotId);
    const owner = typeof this.lock === 'function' ? this.lock() : this.lock;
    if (!owner) return null;
    const extra = typeof this.aircraftExtra === 'function' ? this.aircraftExtra() : this.aircraftExtra;
    return {
      airlineId: owner.airlineId,
      businessId: owner.businessId,
      serial: extra?.serial ?? null,
      registration: extra?.registration ?? null,
      icao: extra?.icao ?? null,
      model: extra?.model ?? null,
      airborne: extra?.airborne ?? null,
      contractId: extra?.contractId ?? null,
    };
  }
}

class FakeManifestWrite {
  /** `null` (no answer queued - a test that does not expect a call leaves this as the default) or a function to compute one,
   *  so a test can answer differently across attempts, or throw to simulate the request itself failing. */
  outcome: (() => LoadManifestOutcome) | null = null;
  calls: Array<{ airlineId: number; serial: number; contractManifestId: number }> = [];
  async loadManifest(airlineId: number, serial: number, contractManifestId: number): Promise<LoadManifestOutcome> {
    this.calls.push({ airlineId, serial, contractManifestId });
    if (!this.outcome) throw new Error('FakeManifestWrite: no outcome queued for this test');
    return this.outcome();
  }
}

class FakeRefresher {
  calls: number[] = [];
  fail = false;
  async refresh(panel: Panel): Promise<RefreshOutcome> {
    this.calls.push(panel.id);
    if (this.fail) throw new Error('simulated sheet read failure');
    return { added: 0, updated: 0, removed: 0, completed: 0, released: [], warnings: [] };
  }
}

const flight = (over: Partial<AirlineFlight> = {}): AirlineFlight => ({
  flightId: 'f1', pilotId: 7001, callsign: 'TST001', dep: 'EGLL', arr: 'EGKK', phase: 'cruise', onGround: false, etaMinutes: 37,
  aeroconomyDetected: true, aeroconomySerial: 619,
  ...over,
});

const manifest = (over: Partial<AeroFlight> = {}): AeroFlight => ({ number: 'TST001', dep: 'EGLL', arr: 'EGKK', start: NOW - HOUR, end: NOW + HOUR, status: 'assigned', aircraftSerial: 619, ...over });

describe('AirframeMonitor: following the panels that follow flights live', () => {
  let h: Harness;
  let feed: FakeFeed;
  let aero: FakeAero;
  let mon: AirframeMonitor;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;
  const minute = async (n = 1) => {
    h.clock.advance(n * MIN);
    await mon.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    aero = new FakeAero();
    mon = new AirframeMonitor({ store: h.store, feed, aero, now: () => h.clock.now });
    h.store.updatePanel(pid(), { fshubAirlineId: AIRLINE });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR })]);
  });
  afterEach(async () => {
    await h.close();
  });

  it('says nothing at all on the very first poll, before the manifest map has ever been read', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    await mon.run(); // kicks off the full read, but does not wait for it
    assert.equal(mon.forJob(idOf('a')), null, 'an empty cache must never read as "no manifest anywhere"');
  });

  it('warmupStatus: lists a followed airline from its very first poll until its manifest cache finishes reading', async () => {
    let unblock = () => {};
    const blocked = new Promise<void>((resolve) => { unblock = resolve; });
    aero.airlineContracts = async (id: number) => {
      await blocked;
      return id === AIRLINE ? [{ id: 1, status: 'active', total: 1 }] : [];
    };
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    assert.deepEqual(mon.warmupStatus(), [], 'nothing followed yet, nothing warming up');
    await mon.run(); // kicks off the full read, but does not wait for it - the fake read above is still blocked
    const [entry] = mon.warmupStatus();
    assert.equal(entry?.airline, h.panel.airlineName);
    assert.equal(entry?.elapsedMs, 0);
    h.clock.advance(2 * MIN);
    assert.equal(mon.warmupStatus()[0]?.elapsedMs, 2 * MIN, 'still warming up, longer now');
    unblock();
    await mon.idle();
    assert.deepEqual(mon.warmupStatus(), [], 'gone once the cache has finished its first read');
  });

  it('warmupStatus: never lists an airline whose cache was already warm before this process\'s first poll of it', async () => {
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    assert.deepEqual(mon.warmupStatus(), []);
    await minute(16); // past CACHE_REFRESH_MS: a background refresh, not a first-ever read
    assert.deepEqual(mon.warmupStatus(), [], 'a routine refresh is not a warm-up');
  });

  it('loads back whatever was last persisted for an airline, so a restart starts warm instead of blind', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle(); // the full read finishes and is persisted (db/store.ts's replaceAirframeManifests)

    // A brand new instance, sharing the same store as a restart would, with its own Aeroconomy client never yet asked anything.
    const freshAero = new FakeAero();
    const restarted = new AirframeMonitor({ store: h.store, feed, aero: freshAero, now: () => h.clock.now });
    await restarted.run();
    assert.equal(restarted.cacheWarm(AIRLINE), true, 'warm immediately, not blind for another ~5 minutes');
    assert.deepEqual(restarted.warmupStatus(), []);
    assert.equal(restarted.statusFor(idOf('a')), 'ok');
    assert.equal(freshAero.manifestCalls.length, 0, "used what was persisted, rather than rereading anything itself yet");
  });

  it('still rereads for real once the persisted data is overdue, while using it right away in the meantime', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    h.clock.advance(CACHE_REFRESH_MS + MIN); // as if the bot had been off for a while

    const freshAero = new FakeAero();
    freshAero.contracts = [{ id: 1, status: 'active', total: 1 }];
    freshAero.manifestsByContract.set(1, [manifest({ aircraftSerial: 42 })]); // the real world moved on while it was off
    const restarted = new AirframeMonitor({ store: h.store, feed, aero: freshAero, now: () => h.clock.now });
    await restarted.run();
    assert.equal(restarted.cacheWarm(AIRLINE), true, 'the stale data is used right away, not treated as cold');
    assert.equal(restarted.statusFor(idOf('a')), 'ok', 'checked clean against the stale (but still correct) data meanwhile');
    await restarted.idle();
    assert.equal(freshAero.manifestCalls.length, 1, 'a real reread was overdue, and happened in the background');
  });

  it("persists a taxi-out refresh of one flight number's own contract, without touching another contract's own persisted rows", async () => {
    aero.contracts = [
      { id: 1, status: 'active', total: 1 },
      { id: 2, status: 'active', total: 1 },
    ];
    aero.manifestsByContract.set(1, [manifest()]);
    aero.manifestsByContract.set(2, [manifest({ number: 'TST002', aircraftSerial: 42 })]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 777 })]); // changed since the full read, from contract 1 only
    feed.flights = [flight({ phase: 'taxiing_to_runway' })];
    await minute(2);
    await mon.idle();

    const persisted = h.store.loadAirframeManifests(AIRLINE);
    assert.equal(persisted?.manifests.find((m) => m.number === 'TST001')?.aircraftSerial, 777, "contract 1's own rows caught up");
    assert.equal(persisted?.manifests.find((m) => m.number === 'TST002')?.aircraftSerial, 42, "contract 2's own rows were left alone");
  });

  it('says nothing once the manifest map is read and the aircraft matches the assignment', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.forJob(idOf('a')), null);
  });

  it('flags no manifest, once past its own catch-up grace period, once the map is read and none covers this flight', async () => {
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'assigning', 'a fresh miss, still within its own grace period');
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'no_manifest' }, 'past the grace period, with no change in between');
  });

  it("reads 'assigning', not a problem, for a not_assigned miss still within MANIFEST_GRACE_MS of when it was first seen", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined })]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'assigning');
    assert.equal(mon.forJob(idOf('a')), null, 'not yet a problem worth reporting');
  });

  it('never reports anything for a not_assigned miss that resolves within its own grace period', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined })]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'assigning', 'a fresh not_assigned miss');
    aero.manifestsByContract.set(1, [manifest()]); // Aeroconomy assigns the aircraft before the grace period is out
    feed.flights = [flight({ phase: 'taxiing_to_runway' })]; // brings this flight number's own contract forward, same as a real taxi-out would
    await minute(1);
    await mon.idle();
    assert.equal(mon.forJob(idOf('a')), null, 'resolved before ever being reported, so no DM needed either way');
  });

  it("locks a long-haul flight's manifest even though its landing window has not opened yet, as long as this flight's own ETA reaches it", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    // The window opens 150 minutes from now; this flight (KORD-EGLL, say) is not due to land for another 400.
    aero.manifestsByContract.set(1, [manifest({ start: NOW + 150 * MIN, end: NOW + 160 * MIN })]);
    feed.flights = [flight({ etaMinutes: 400 })];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'ok', "not 'no manifest': this flight will still be in the air when the window opens");
  });

  it("reads 'not_departed', not 'assigning', for a not_assigned miss on a flight still sitting at the gate - and never counts it against the grace period no matter how long it sits there", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined })]);
    feed.flights = [flight({ phase: 'awaiting_departure', onGround: true })]; // cold and dark at the gate, not yet moving
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'not_departed');
    assert.equal(mon.forJob(idOf('a')), null, 'not a problem in the making');
    await minute(MANIFEST_GRACE_MS / MIN); // a long startup, well past what the grace period would otherwise allow
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(mon.statusFor(idOf('a')), 'not_departed', 'still nothing to check: it has not left the gate yet');
    assert.equal(mon.forJob(idOf('a')), null, 'never escalated while parked, however long it sits there');
  });

  it("starts the not_assigned grace period from departure, not from whenever the flight was first seen sitting at the gate", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined })]);
    feed.flights = [flight({ phase: 'awaiting_departure', onGround: true })];
    await mon.run();
    await mon.idle();
    await minute(MANIFEST_GRACE_MS / MIN); // sits at the gate for longer than the grace period itself
    assert.equal(mon.statusFor(idOf('a')), 'not_departed');
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true })]; // now it actually starts moving
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'assigning', 'the grace period starts fresh from departure');
    assert.equal(mon.forJob(idOf('a')), null, 'still within its own grace period, counted from departure');
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'not_assigned' }, 'escalates once MANIFEST_GRACE_MS has passed since it actually departed');
  });

  describe('the auto-manifest feature (off by default)', () => {
    let write: FakeManifestWrite;
    let on: boolean;
    let auto: AirframeMonitor;
    let fleetAircraft: AeroAircraft[];
    let fleetCalls: Panel[];
    const fleet = async (panel: Panel) => {
      fleetCalls.push(panel);
      return { aircraft: fleetAircraft };
    };
    const advance = async (n = 1) => {
      h.clock.advance(n * MIN);
      await auto.run();
    };

    beforeEach(() => {
      write = new FakeManifestWrite();
      on = true;
      fleetAircraft = [];
      fleetCalls = [];
      auto = new AirframeMonitor({ store: h.store, feed, aero, aeroWrite: write, fleet, now: () => h.clock.now, autoManifestEnabled: () => on });
      aero.contracts = [{ id: 1, status: 'active', total: 1 }];
      aero.lock = { airlineId: AIRLINE, businessId: 1 };
      // The sheet's own assigned tail number for this leg, and a pilot locked to exactly that aircraft - the default
      // happy-path case. Tests of the tail-number check itself override one or the other.
      h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR, tailNumber: 'N619WF' })]);
      aero.aircraftExtra = { serial: 619, registration: 'N619WF' };
      feed.flights = [flight()]; // aeroconomySerial 619, already departed (cruise) - see the module doc on `departed`
    });

    it("loads a still-unassigned manifest onto the pilot's own locked aircraft once switched on, and reflects it at once rather than waiting for the next manifest reread", async () => {
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.equal(auto.forJob(idOf('a')), null, 'resolved at once: no need to wait for a problem to ever be reported');
      assert.deepEqual(write.calls, [{ airlineId: AIRLINE, serial: 619, contractManifestId: 701 }]);
    });

    it('does nothing at all while switched off (the default), leaving the existing wait-and-warn behaviour exactly as it was', async () => {
      on = false;
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      await advance(MANIFEST_GRACE_MS / MIN);
      assert.deepEqual(auto.forJob(idOf('a')), { kind: 'not_assigned' }, 'escalates to the ordinary warning, exactly as without the feature');
      assert.deepEqual(write.calls, [], 'never even asked');
    });

    it('has nothing to apply for no_manifest: there is no manifest id to load, so it is never even tried', async () => {
      // No contracts at all: a genuine no_manifest, not an unassigned one.
      aero.contracts = [];
      await auto.run();
      await auto.idle();
      await advance(2);
      await advance(MANIFEST_GRACE_MS / MIN);
      assert.deepEqual(auto.forJob(idOf('a')), { kind: 'no_manifest' });
      assert.deepEqual(write.calls, []);
    });

    it("does not load anything, and does not crash the poll, when the pilot is not (yet) locked to an eligible aircraft of this airline", async () => {
      aero.lock = null;
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'nothing to load onto');
      assert.deepEqual(auto.forJob(idOf('a')), null, 'still within its own grace period either way');
    });

    it('tries again only once every AUTO_MANIFEST_RETRY_MS per job, not on every 60-second poll', async () => {
      let attempts = 0;
      write.outcome = () => (attempts++, { ok: false, status: 422, reason: 'Aeroconomy refused to load the manifest (unavailable or ineligible).' });
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.equal(write.calls.length, 1, 'the first attempt, right away');
      await advance(1);
      await advance(1);
      assert.equal(write.calls.length, 1, 'not tried again on the very next polls');
      await advance(AUTO_MANIFEST_RETRY_MS / MIN);
      assert.equal(write.calls.length, 2, 'tried again once the gate has elapsed');
    });

    it('never replaces a manifest already correctly assigned: only a genuine not_assigned miss is ever loaded', async () => {
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest()]); // already assigned to 619, same as the flight's own serial
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'nothing was wrong, so nothing was sent');
    });

    it("never loads onto whatever aircraft the pilot happens to be in - only the one the sheet assigns this leg", async () => {
      aero.aircraftExtra = { serial: 619, registration: 'N999ZZ' }; // locked to one of the airline's own, but not the one the sheet names for 'a'
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], "wrong tail number for this leg, even though it's an eligible aircraft of this airline");
      assert.deepEqual(auto.forJob(idOf('a')), null, 'still within its own grace period either way');
    });

    it('does nothing at all for a leg the sheet gives no tail number for - nothing specific to confirm the aircraft against', async () => {
      h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR, tailNumber: null })]);
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'no sheet-assigned tail number for this leg, so never even asked Aeroconomy');
    });

    it("matches the sheet's tail number regardless of case, dashes or spacing", async () => {
      h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR, tailNumber: ' n-619-wf ' })]);
      aero.aircraftExtra = { serial: 619, registration: 'N619WF' };
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [{ airlineId: AIRLINE, serial: 619, contractManifestId: 701 }], 'same tail number, just written differently');
    });

    it("does not try a load when Aeroconomy's own manifest departs from a different airport than the sheet's leg has it - a cancelled earlier leg may have left the aircraft elsewhere", async () => {
      // The sheet still expects this leg from EGLL (sj('a', 'EGLL-EGKK', ...) in the outer beforeEach), but Aeroconomy's
      // own manifest for this flight number now starts from KORD - as it might if an earlier positioning leg for this
      // tail number was cancelled and the aircraft never actually got to EGLL.
      aero.manifestsByContract.set(1, [manifest({ dep: 'KORD', aircraftSerial: undefined, id: 701 })]);
      write.outcome = () => ({ ok: true, serial: 619 });
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], "schedule and manifest disagree on the departure airport, so never even asked Aeroconomy to load it");
    });

    it('still loads once the sheet and Aeroconomy\'s manifest agree on the departure airport, regardless of case or spacing', async () => {
      aero.manifestsByContract.set(1, [manifest({ dep: ' egll ', aircraftSerial: undefined, id: 701 })]);
      write.outcome = () => ({ ok: true, serial: 619 });
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [{ airlineId: AIRLINE, serial: 619, contractManifestId: 701 }]);
    });

    it('never overrides a manifest already on the aircraft, however it got there, whether or not it looks right', async () => {
      // The aircraft already carries some manifest (contract 99) - a human could have placed it, or it could be left over
      // from something else entirely. Either way, this is not this bot's to touch, let alone replace.
      aero.aircraftExtra = { serial: 619, registration: 'N619WF', contractId: 99 };
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined, id: 701 })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'already has something loaded, so left alone regardless');
    });

    describe("the idle-aircraft half: pre-loading an empty aircraft's following day", () => {
    const TOMORROW = startOfUtcDay(NOW) + DAY_MS + HOUR;
    const ac = (over: Partial<AeroAircraft> = {}): AeroAircraft => ({ serial: 619, registration: 'N619WF', type: null, ownerType: 'airline', ownerAirlineId: AIRLINE, businessId: 1, contractId: null, ...over });

    beforeEach(() => {
      feed.flights = []; // nobody flying at all - the whole point of this half
      h.jobs.sync(pid(), [sj('b', 'EGLL-EGKK', { availableFrom: TOMORROW, deadline: TOMORROW + HOUR, tailNumber: 'N619WF' })]);
      fleetAircraft = [ac()];
    });

    it("loads the following day's first leg onto the matching idle aircraft, found by its own airports and window rather than a live flight", async () => {
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [{ airlineId: AIRLINE, serial: 619, contractManifestId: 701 }]);
      assert.equal(fleetCalls.length, 1, "read the fleet once to find the idle aircraft by its own tail number");
    });

    it('does nothing while switched off, the same as the reactive half', async () => {
      on = false;
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, []);
      assert.deepEqual(fleetCalls, [], 'never even reads the fleet while switched off');
    });

    it("leaves a tail number alone while it still has a job due today (or overdue), even though another tail is free for tomorrow", async () => {
      h.jobs.sync(pid(), [
        sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR, tailNumber: 'N619WF' }), // today's, still open
        sj('b', 'EGLL-EGKK', { availableFrom: TOMORROW, deadline: TOMORROW + HOUR, tailNumber: 'N619WF' }),
      ]);
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], "today's own job for this tail is not flown yet, so tomorrow's is left alone");
      assert.deepEqual(fleetCalls, [], 'nothing was due, so the fleet was never even read');
    });

    it('never loads onto an aircraft that already carries a manifest, found or not', async () => {
      fleetAircraft = [ac({ contractId: 99 })];
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'already has something loaded, so left alone regardless');
    });

    it('never assumes an aircraft has no manifest just because the fleet read did not say either way', async () => {
      fleetAircraft = [ac({ contractId: undefined })];
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'unknown is never treated as "none"');
    });

    it('does nothing when no aircraft in the fleet carries the sheet\'s own tail number', async () => {
      fleetAircraft = [ac({ registration: 'N999ZZ' })];
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, []);
    });

    it('never guesses when more than one manifest matches the same leg\'s airports and window', async () => {
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [
        manifest({ number: 'WLF998', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR }),
        manifest({ number: 'WLF999', aircraftSerial: undefined, id: 702, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR }),
      ]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'two manifests could both be it - never guessed between them');
    });

    it("leaves a multi-leg job alone: there is no live flight to say which of its legs is current", async () => {
      h.jobs.sync(pid(), [sj('b', 'EGLL-EGKK-EGCC', { availableFrom: TOMORROW, deadline: TOMORROW + 2 * HOUR, tailNumber: 'N619WF' })]);
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      await advance(2);
      assert.deepEqual(write.calls, [], 'more than one leg, so left to the reactive check once actually flown');
    });

    it('reads the fleet only once every IDLE_MANIFEST_CHECK_MS per airline, not on every 60-second poll', async () => {
      write.outcome = () => ({ ok: true, serial: 619 });
      aero.manifestsByContract.set(1, [manifest({ number: 'WLF999', aircraftSerial: undefined, id: 701, dep: 'EGLL', arr: 'EGKK', start: TOMORROW, end: TOMORROW + HOUR })]);
      await auto.run();
      await auto.idle();
      assert.equal(fleetCalls.length, 1, 'the first pass, right away');
      await advance(1);
      await advance(1);
      assert.equal(fleetCalls.length, 1, 'not read again on the very next polls');
      await advance(IDLE_MANIFEST_CHECK_MS / MIN);
      assert.equal(fleetCalls.length, 2, 'read again once the gate has elapsed');
    });
  });
});

  it("does not lock a landing window that will not open before this flight is due to land", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ start: NOW + 150 * MIN, end: NOW + 160 * MIN })]);
    feed.flights = [flight({ etaMinutes: 30 })]; // lands long before the window would even open
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'no_manifest' });
  });

  it("flags not detected, once past its own catch-up grace period, even before the manifest map is read: FsHub's own view of the aircraft needs no cache", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'detecting', 'a fresh miss, still within the grace period');
    assert.equal(mon.forJob(idOf('a')), null, "not yet a problem worth reporting");
    await minute(DETECTION_GRACE_MS / MIN);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'not_detected' }, 'past the grace period, with no change in between');
  });

  it("reads 'detecting', not a problem, for a not_detected miss still within DETECTION_GRACE_MS of when it was first seen", async () => {
    aero.contracts = [];
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(1);
    assert.equal(mon.statusFor(idOf('a')), 'detecting');
    await minute(5);
    assert.equal(mon.statusFor(idOf('a')), 'detecting', 'still well within the grace period');
  });

  it("confirms a not_detected miss straight away when Aeroconomy's own lock already has the pilot in one of this airline's aircraft, without waiting for the grace period", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    aero.lock = { airlineId: AIRLINE, businessId: 1 };
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(1);
    assert.equal(mon.statusFor(idOf('a')), 'ok', "the lock stands in for the feed's own miss, so the rest of the check runs as usual");
    assert.deepEqual(aero.lockCalls, [flight().pilotId]);
  });

  it('does not claim a confirmed lock also clears no_manifest: it only stands in for the feed\'s own miss, never for a missing manifest', async () => {
    aero.contracts = [];
    aero.lock = { airlineId: AIRLINE, businessId: 1 };
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(1);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'no_manifest' });
  });

  it('does not claim a confirmed lock also clears not_assigned, since the lock says nothing about which aircraft', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: undefined })]);
    aero.lock = { airlineId: AIRLINE, businessId: 1 };
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(1);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'not_assigned' }, 'this still needs the feed to say which aircraft it is');
  });

  it("does not let a lock with a DIFFERENT airline, or no lock at all, short-circuit a not_detected miss", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    aero.lock = { airlineId: AIRLINE + 1, businessId: 1 };
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(1);
    assert.equal(mon.statusFor(idOf('a')), 'detecting', "someone else's lock is not this airline's lock");
    aero.lock = null;
    await minute();
    assert.equal(mon.statusFor(idOf('a')), 'detecting', 'no lock at all is the same as not confirmed');
  });

  it('falls back to the grace period as before when the lock check itself fails, rather than erroring the whole poll out', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    aero.lock = () => {
      throw new Error('Aeroconomy is down');
    };
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(1);
    assert.equal(mon.statusFor(idOf('a')), 'detecting', 'the grace period still applies');
    await minute(DETECTION_GRACE_MS / MIN);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'not_detected' }, 'and the hard warning still fires once it passes');
  });

  it('does not try the lock check at all for a flight with no FsHub pilot ID to ask about', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    aero.lock = { airlineId: AIRLINE, businessId: 1 };
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null, pilotId: null })];
    await mon.run();
    await mon.idle();
    await minute(1);
    assert.equal(mon.statusFor(idOf('a')), 'detecting', 'nothing to ask Aeroconomy with, so the grace period alone applies');
    assert.deepEqual(aero.lockCalls, []);
  });

  it('flags the wrong aircraft once the map shows the manifest assigned elsewhere', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 42 })]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'wrong_aircraft', manifestSerial: 42 });
  });

  it("does not flag the wrong aircraft at all when Aeroconomy's own pilot page already agrees with the manifest's serial - the live feed is just slow to catch up", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 42 })]);
    aero.lock = { airlineId: AIRLINE, businessId: 1 };
    aero.aircraftExtra = { serial: 42 };
    feed.flights = [flight()]; // the feed's own aeroconomySerial (619) still disagrees
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.forJob(idOf('a')), null, "Aeroconomy's own record settles it sooner");
    assert.deepEqual(aero.pilotAircraftCalls, [7001]);
  });

  it("still flags the wrong aircraft when Aeroconomy's own pilot page disagrees too, is locked to another airline, or cannot be asked", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 42 })]);
    feed.flights = [flight()];

    aero.lock = { airlineId: AIRLINE, businessId: 1 };
    aero.aircraftExtra = { serial: 619 }; // agrees with the feed, not the manifest
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'wrong_aircraft', manifestSerial: 42 });

    aero.lock = { airlineId: 9999, businessId: 1 }; // locked, but to a different airline
    aero.aircraftExtra = { serial: 42 };
    await minute(1);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'wrong_aircraft', manifestSerial: 42 });

    aero.lock = null;
    await minute(1);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'wrong_aircraft', manifestSerial: 42 });

    aero.lock = () => {
      throw new Error('Aeroconomy is down');
    };
    await minute(1);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'wrong_aircraft', manifestSerial: 42 }, 'a failed check is the same as no match, not an error for the whole poll');
  });

  it('does not try the serial cross-check at all for a flight with no FsHub pilot ID to ask about', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 42 })]);
    aero.lock = { airlineId: AIRLINE, businessId: 1 };
    aero.aircraftExtra = { serial: 42 };
    feed.flights = [flight({ pilotId: null })];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.deepEqual(mon.forJob(idOf('a')), { kind: 'wrong_aircraft', manifestSerial: 42 });
    assert.deepEqual(aero.pilotAircraftCalls, []);
  });

  it('clears the problem once it is fixed', async () => {
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.ok(mon.forJob(idOf('a')));
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    await minute(16); // past CACHE_REFRESH_MS, so a fresh full read is due
    await mon.idle();
    await minute(2);
    assert.equal(mon.forJob(idOf('a')), null);
  });

  it('does not check a panel with live tracking off', async () => {
    h.store.updatePanel(pid(), { liveTracking: false });
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    assert.equal(mon.forJob(idOf('a')), null);
  });

  it('does not check a panel with no FsHub airline linked', async () => {
    h.store.updatePanel(pid(), { fshubAirlineId: null });
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    assert.equal(mon.forJob(idOf('a')), null);
  });

  it('does nothing at all, and clears what it knew, once the server owner switches the manifest check off', async () => {
    let on = true;
    const switchable = new AirframeMonitor({ store: h.store, feed, aero, now: () => h.clock.now, enabled: () => on });
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    await switchable.run();
    await switchable.idle();
    h.clock.advance(2 * MIN);
    await switchable.run();
    assert.equal(switchable.statusFor(idOf('a')), 'ok', 'checked clean before the switch');
    on = false;
    aero.manifestCalls = [];
    await switchable.run();
    assert.deepEqual(aero.manifestCalls, [], 'no Aeroconomy read at all while off');
    assert.equal(switchable.statusFor(idOf('a')), null, 'the stale status from before the switch is cleared, not left showing');
  });

  it('does not throw, and keeps nothing live, when the feed is down', async () => {
    feed.failing = true;
    await assert.doesNotReject(() => mon.run());
    assert.equal(mon.forJob(idOf('a')), null);
  });

  it('brings just that one flight number forward, not a full rescan, the moment it starts taxiing out', async () => {
    aero.contracts = [
      { id: 1, status: 'active', total: 1 },
      { id: 2, status: 'active', total: 1 },
    ];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 42 })]); // stale: about to change
    aero.manifestsByContract.set(2, [manifest({ number: 'TST999', aircraftSerial: 1 })]);
    feed.flights = [flight({ phase: 'awaiting_departure', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle(); // first full read: TST001 -> contract 1, assigned to serial 42 (not this aircraft, serial 619)
    aero.manifestCalls = [];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 619 })]); // corrected moments before taxi
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await minute(2);
    assert.deepEqual(aero.manifestCalls, [1], 'only the one contract already known for this flight number was re-read, not a full rescan');
    assert.equal(mon.forJob(idOf('a')), null, 'sees the corrected assignment without waiting for the next 15-minute cycle');
  });

  it("FIXED: also brings a new leg's own contract forward when FsHub's phase never cleanly shows taxiing_to_runway - confirmed live (WolfAir Aviation, 2026-12-31): a same-aircraft turnaround done entirely in the sim, with no restart, can leave the phase reading taxiing_to_gate (the previous leg's own arrival phase) right through to the next leg's departure", async () => {
    aero.contracts = [
      { id: 1, status: 'active', total: 1 },
      { id: 2, status: 'active', total: 1 },
    ];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 42 })]); // the previous leg's own contract - irrelevant to this test
    aero.manifestsByContract.set(2, [manifest({ number: 'TST002', aircraftSerial: 1 })]); // the new leg's contract, stale
    feed.flights = [flight({ callsign: 'TST001', phase: 'taxiing_to_gate', onGround: true, etaMinutes: null })]; // arriving from the previous leg
    await mon.run();
    await mon.idle();
    aero.manifestCalls = [];
    aero.manifestsByContract.set(2, [manifest({ number: 'TST002', aircraftSerial: 619 })]); // corrected moments before the new leg's departure
    // New leg, new flight number - but the phase itself never becomes taxiing_to_runway at all; it is still read as
    // taxiing_to_gate right through to departure, exactly as reported live.
    feed.flights = [flight({ callsign: 'TST002', phase: 'taxiing_to_gate', onGround: true, etaMinutes: null })];
    await minute(2);
    assert.deepEqual(aero.manifestCalls, [2], "the new flight number's own contract was brought forward despite the phase never becoming taxiing_to_runway");
    assert.equal(mon.forJob(idOf('a')), null, 'sees the corrected assignment without waiting for the next 15-minute cycle');
  });

  it("FIXED: also brings a flight's own contract forward when its position starts moving, even though FsHub's phase never becomes taxiing_to_runway and the flight number never changes either", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 1 })]); // stale
    // Parked at the gate: the feed keeps seeing it (lastSeenAt ticks forward), but the position itself has not moved in a while.
    feed.flights = [flight({ phase: 'awaiting_departure', onGround: true, etaMinutes: null, lastSeenAt: NOW, lastMovedAt: NOW - 10 * MIN })];
    await mon.run();
    await mon.idle();
    aero.manifestCalls = [];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 619 })]); // corrected moments before it starts rolling
    // Now genuinely moving - lastSeenAt and lastMovedAt are close together - but the phase itself never becomes
    // taxiing_to_runway, and it is still the same flight number throughout: neither of the other two signals would catch this.
    h.clock.advance(MIN);
    feed.flights = [flight({ phase: 'awaiting_departure', onGround: true, etaMinutes: null, lastSeenAt: h.clock.now, lastMovedAt: h.clock.now })];
    await mon.run();
    await mon.idle();
    assert.deepEqual(aero.manifestCalls, [1], 'the contract was brought forward the moment the position itself started moving');
    assert.equal(mon.forJob(idOf('a')), null, 'sees the corrected assignment without waiting for the next 15-minute cycle');
  });

  it('does not keep bringing a flight forward every poll through a long, slow taxi: only the transition into moving', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 619 })]);
    feed.flights = [flight({ phase: 'awaiting_departure', onGround: true, etaMinutes: null, lastSeenAt: NOW, lastMovedAt: NOW - 10 * MIN })];
    await mon.run();
    await mon.idle();
    aero.manifestCalls = [];
    for (let i = 1; i <= 3; i++) {
      h.clock.advance(MIN);
      // Still moving on every one of these polls - lastSeenAt and lastMovedAt stay close together throughout.
      feed.flights = [flight({ phase: 'awaiting_departure', onGround: true, etaMinutes: null, lastSeenAt: h.clock.now, lastMovedAt: h.clock.now })];
      await mon.run();
      await mon.idle();
    }
    assert.deepEqual(aero.manifestCalls, [1], 'only the one transition into moving brought the contract forward, not every poll of an ongoing taxi');
  });

  it('does not bring a flight forward for movement while it is airborne: the feed updating a climbing flight\'s position is not a new leg starting', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest({ aircraftSerial: 619 })]);
    feed.flights = [flight({ phase: 'climbing', onGround: false, lastSeenAt: NOW, lastMovedAt: NOW })];
    await mon.run();
    await mon.idle();
    aero.manifestCalls = [];
    h.clock.advance(MIN);
    feed.flights = [flight({ phase: 'cruise', onGround: false, lastSeenAt: h.clock.now, lastMovedAt: h.clock.now })];
    await mon.run();
    await mon.idle();
    assert.deepEqual(aero.manifestCalls, [], "an airborne flight's own position constantly moving is not a new leg beginning");
  });

  it('does not bring a flight forward twice for the same taxi-out: only the transition into it', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    aero.manifestCalls = [];
    await minute(2); // still taxiing_to_runway: no edge, no targeted re-read
    assert.deepEqual(aero.manifestCalls, []);
  });

  it("brings a sheet-linked panel's own schedule forward the moment a flight starts taxiing out", async () => {
    h.store.updatePanel(pid(), { sheetId: 'sheet-1' });
    const refresher = new FakeRefresher();
    mon = new AirframeMonitor({ store: h.store, feed, aero, refresher, now: () => h.clock.now });
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    assert.deepEqual(refresher.calls, [pid()]);
  });

  it('does not touch a panel with no linked sheet', async () => {
    const refresher = new FakeRefresher();
    mon = new AirframeMonitor({ store: h.store, feed, aero, refresher, now: () => h.clock.now });
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    assert.deepEqual(refresher.calls, [], 'nothing sheet-linked to read early');
  });

  it('does not read the sheet again for the same pilot taxiing out a different flight soon after', async () => {
    h.store.updatePanel(pid(), { sheetId: 'sheet-1' });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR }), sj('b', 'EGKK-EGCC', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR })]);
    const refresher = new FakeRefresher();
    mon = new AirframeMonitor({ store: h.store, feed, aero, refresher, now: () => h.clock.now });
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    // Same pilotId (7001) as before, flying a different flight on the same panel.
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null }), flight({ callsign: 'TST002', dep: 'EGKK', arr: 'EGCC', phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await minute(1);
    await mon.idle();
    assert.deepEqual(refresher.calls, [pid()], 'this pilot already covered the sheet, even for a different flight');
  });

  it('reads the sheet again for a different pilot taxiing out soon after, however soon that is', async () => {
    h.store.updatePanel(pid(), { sheetId: 'sheet-1' });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR }), sj('b', 'EGKK-EGCC', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR })]);
    const refresher = new FakeRefresher();
    mon = new AirframeMonitor({ store: h.store, feed, aero, refresher, now: () => h.clock.now });
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null }), flight({ callsign: 'TST002', dep: 'EGKK', arr: 'EGCC', pilotId: 7002, phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await minute(1);
    await mon.idle();
    assert.deepEqual(refresher.calls, [pid(), pid()], 'a pilot not yet covered still gets a read of its own, a minute after the last one or not');
  });

  it("still reads the sheet for a leg's new pilot once it is reflown, even though its first attempt already covered whoever tried it", async () => {
    h.store.updatePanel(pid(), { sheetId: 'sheet-1' });
    const refresher = new FakeRefresher();
    mon = new AirframeMonitor({ store: h.store, feed, aero, refresher, now: () => h.clock.now });
    feed.flights = [flight({ pilotId: 7001, phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    feed.flights = [flight({ pilotId: 7001, phase: 'awaiting_departure', onGround: true, etaMinutes: null })]; // the attempt failed, back at the gate
    await minute(1);
    feed.flights = [flight({ pilotId: 7002, phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })]; // the same leg, reflown by someone else
    await minute(1);
    await mon.idle();
    assert.deepEqual(refresher.calls, [pid(), pid()], 'the new pilot was never covered, even though this exact leg already triggered a read once');
  });

  it("still catches a reflown leg's new pilot even when FsHub's feed jumps straight from the first pilot's taxiing_to_runway to the new pilot's, with no other phase seen in between", async () => {
    h.store.updatePanel(pid(), { sheetId: 'sheet-1' });
    const refresher = new FakeRefresher();
    mon = new AirframeMonitor({ store: h.store, feed, aero, refresher, now: () => h.clock.now });
    feed.flights = [flight({ pilotId: 7001, phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    // No intervening poll at a different phase this time - the very next poll already shows a different pilot, still taxiing_to_runway.
    feed.flights = [flight({ pilotId: 7002, phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await minute(1);
    await mon.idle();
    assert.deepEqual(refresher.calls, [pid(), pid()], "the taxi-out edge is tracked per pilot, so the new pilot's own first sighting still counts as an edge");
  });

  it('gives a reflown leg\'s new pilot their own full grace period, rather than inheriting one already mostly elapsed for whoever tried it first', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight({ pilotId: 7001, aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute((DETECTION_GRACE_MS - MIN) / MIN); // the first pilot's own grace period is almost, but not quite, used up
    assert.equal(mon.statusFor(idOf('a')), 'detecting', 'sanity check: not yet past the first pilot\'s own grace period');
    feed.flights = [flight({ pilotId: 7002, aeroconomyDetected: false, aeroconomySerial: null })]; // reflown by someone else, same miss
    await minute(1);
    assert.equal(mon.statusFor(idOf('a')), 'detecting', "the new pilot's own grace period has barely started, not inherited as already-expired");
  });

  it("checks a job once, not twice, when two live records both match it at once (a mid-flight refile settling on FsHub's end)", async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle(); // warmed up; its own one contract read is already counted below
    aero.manifestCalls.length = 0;
    // The old and new record of the same real flight, both still listed together for a poll while FsHub's own rename settles.
    feed.flights = [flight({ flightId: 'old', phase: 'taxiing_to_runway' }), flight({ flightId: 'new', phase: 'taxiing_to_runway' })];
    await minute(1);
    await mon.idle();
    assert.equal(aero.manifestCalls.length, 1, 'the taxi-out trigger ran once for this job this poll, not once per live record matching it');
  });

  it('does not let a failed early sheet read stop the rest of the check', async () => {
    h.store.updatePanel(pid(), { sheetId: 'sheet-1' });
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    const refresher = new FakeRefresher();
    refresher.fail = true;
    mon = new AirframeMonitor({ store: h.store, feed, aero, refresher, now: () => h.clock.now });
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true, etaMinutes: null })];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(idOf('a')), 'ok', "the failed sheet read did not stop the flight's own check from completing");
  });

  it('keeps checking the rest of this poll\'s flights when one of them throws partway through', async () => {
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR }), sj('b', 'EGKK-EGCC', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR })]);
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest(), manifest({ number: 'TST002', dep: 'EGKK', arr: 'EGCC', aircraftSerial: 619 })]);
    const badId = idOf('a');
    const flaky = Object.create(Object.getPrototypeOf(h.store), Object.getOwnPropertyDescriptors(h.store));
    flaky.clearAirframeWarned = (jobId: number) => {
      if (jobId === badId) throw new Error('simulated failure for this one flight');
      return h.store.clearAirframeWarned(jobId);
    };
    mon = new AirframeMonitor({ store: flaky, feed, aero, now: () => h.clock.now });
    feed.flights = [flight(), flight({ callsign: 'TST002', dep: 'EGKK', arr: 'EGCC' })];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(mon.statusFor(badId), null, 'this one never resolved (the throw happened before next.set), so it reads as not-yet-checked, not just "no problem"');
    assert.equal(mon.statusFor(idOf('b')), 'ok', 'but the other flight was still checked clean, not skipped because of the first one\'s failure');
  });
});

/* ------------------------------------------------------------------ DMing the pilot */

describe('AirframeMonitor: telling the pilot', () => {
  let h: Harness;
  let feed: FakeFeed;
  let aero: FakeAero;
  let mon: AirframeMonitor;
  let sent: Array<{ to: string; content: string }>;
  let deliverable: boolean;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;
  const minute = async (n = 1) => {
    h.clock.advance(n * MIN);
    await mon.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    aero = new FakeAero();
    sent = [];
    deliverable = true;
    mon = new AirframeMonitor({
      store: h.store,
      feed,
      aero,
      now: () => h.clock.now,
      send: async (discordId, content) => {
        sent.push({ to: discordId, content });
        return deliverable;
      },
    });
    h.store.updatePanel(pid(), { fshubAirlineId: AIRLINE });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR })]);
    h.jobs.reserve(idOf('a'), [1], USER_A);
  });
  afterEach(async () => {
    await h.close();
  });

  it('DMs whoever holds the leg once the manifest map is read and shows a problem', async () => {
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, USER_A.discordId);
    assert.match(sent[0]!.content, /no manifest for this leg right now/);
  });

  it('never DMs about a missing manifest while the flight is still sitting at the gate, however long that takes', async () => {
    aero.contracts = [];
    feed.flights = [flight({ phase: 'awaiting_departure', onGround: true })];
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(sent.length, 0, 'nothing to warn about yet: it has not left the gate');
    feed.flights = [flight({ phase: 'taxiing_to_runway', onGround: true })]; // now it actually departs
    await minute(2);
    assert.equal(sent.length, 0, 'within its own grace period, counted from just now');
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(sent.length, 1, 'escalates once MANIFEST_GRACE_MS has passed since departure');
  });

  it('DMs a pilot named in the sheet who never reserved the flight, once the name is unambiguously theirs', async () => {
    h.jobs.release(idOf('a'), USER_A.discordId, [1]);
    h.store.setLegSheetHolder(idOf('a'), 1, 'Falcon');
    h.store.setPilotName(USER_A.discordId, 'Falcon', h.clock.now);
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, USER_A.discordId);
  });

  it('does not DM a sheet name the bot cannot tie to one Discord account', async () => {
    h.jobs.release(idOf('a'), USER_A.discordId, [1]);
    h.store.setLegSheetHolder(idOf('a'), 1, 'Nobody Knows');
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(sent.length, 0, 'does not guess');
  });

  it('does not DM twice for the same episode, even across many polls', async () => {
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(2);
    await minute(2);
    await minute(2); // past MANIFEST_GRACE_MS by now: this is where it escalates and sends
    await minute(2);
    await minute(2); // a couple more polls once it has already fired, still the same episode
    assert.equal(sent.length, 1);
    assert.equal(h.store.wasAirframeWarned(idOf('a'), USER_A.discordId), true);
  });

  it('DMs again once the episode clears and a new one starts, with an all-clear DM in between', async () => {
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(sent.length, 1);
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    await minute(16); // past the periodic refresh
    await mon.idle();
    await minute(2);
    assert.equal(h.store.wasAirframeWarned(idOf('a'), USER_A.discordId), false, 'cleared');
    assert.equal(sent.length, 2, 'the all-clear DM, since this pilot had been warned');
    assert.match(sent[1]!.content, /has cleared/);
    aero.contracts = [];
    await minute(16);
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(sent.length, 3);
  });

  it('sends no all-clear DM when the problem clears without this pilot ever having been warned', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(sent.length, 0, 'never had a problem to begin with');
  });

  it('does not mark it warned when delivery fails, and tries again after the retry window, not before', async () => {
    deliverable = false;
    aero.contracts = [];
    feed.flights = [flight()];
    await mon.run();
    await mon.idle();
    await minute(2);
    await minute(MANIFEST_GRACE_MS / MIN);
    assert.equal(sent.length, 1);
    assert.equal(h.store.wasAirframeWarned(idOf('a'), USER_A.discordId), false, 'a failed send is not marked as told');
    deliverable = true;
    await minute(2); // well inside the 10-minute retry window
    assert.equal(sent.length, 1, 'not retried yet');
    await minute(9); // past it
    assert.equal(sent.length, 2, 'retried once the window has passed');
    assert.equal(h.store.wasAirframeWarned(idOf('a'), USER_A.discordId), true);
  });

  it('does not DM a not_detected miss while still within its catch-up grace period, then does once it passes', async () => {
    aero.contracts = [];
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(sent.length, 0, 'still within the grace period');
    await minute(DETECTION_GRACE_MS / MIN);
    assert.equal(sent.length, 1, 'past it now');
    assert.match(sent[0]!.content, /does not see you in one of the airline/);
  });

  it('never DMs at all for a not_detected miss that resolves within its grace period', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [manifest()]);
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })];
    await mon.run();
    await mon.idle();
    await minute(2);
    assert.equal(sent.length, 0);
    feed.flights = [flight()]; // FsHub catches up before the grace period is out
    await minute(2);
    assert.equal(sent.length, 0, 'resolved before ever being warned, so nothing to DM about either way');
  });

  it('is only computed and logged, never sent, when no `send` is wired up', async () => {
    const logOnly = new AirframeMonitor({ store: h.store, feed, aero, now: () => h.clock.now });
    aero.contracts = [];
    feed.flights = [flight()];
    await logOnly.run();
    await logOnly.idle();
    h.clock.advance(2 * MIN);
    await logOnly.run();
    h.clock.advance(MANIFEST_GRACE_MS);
    await logOnly.run();
    assert.ok(logOnly.forJob(idOf('a')), 'the problem itself is still there');
    assert.equal(h.store.wasAirframeWarned(idOf('a'), USER_A.discordId), false);
  });
});

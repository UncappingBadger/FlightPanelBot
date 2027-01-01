import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AeroContract, AeroFlight } from '../src/aeroconomy/client.js';
import type { Panel } from '../src/db/store.js';
import { LiveFeedError, type AirlineFlight } from '../src/fshub/liveFeed.js';
import { AirframeMonitor, MANIFEST_GRACE_MS, DETECTION_GRACE_MS } from '../src/services/airframeMonitor.js';
import type { RefreshOutcome } from '../src/services/refresh.js';
import { HOUR, T0, USER_A, makeHarness, sj, type Harness } from './helpers.js';

const MIN = 60_000;
const NOW = T0 + 6 * HOUR;
const AIRLINE = 5169;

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
  lock: { airlineId: number; businessId: number } | null = null;
  async airlineContracts(_airlineId: number) {
    return this.contracts;
  }
  async manifests(contractId: number) {
    return this.manifestsByContract.get(contractId) ?? [];
  }
  async pilotAircraftOwner(_pilotId: number) {
    return this.lock;
  }
  async pilotAircraft(_pilotId: number) {
    return this.lock ? { ...this.lock, serial: null, registration: null, icao: null, model: null, airborne: null, contractId: null } : null;
  }
}

class FakeRefresher {
  async refresh(_panel: Panel): Promise<RefreshOutcome> {
    return { added: 0, updated: 0, removed: 0, completed: 0, released: [], warnings: [] };
  }
}

const flight = (over: Partial<AirlineFlight> = {}): AirlineFlight => ({
  flightId: 'f1', pilotId: 7001, callsign: 'TST001', dep: 'EGLL', arr: 'EGKK', phase: 'cruise', onGround: false, etaMinutes: 37,
  aeroconomyDetected: true, aeroconomySerial: 619,
  ...over,
});

describe('stress: a process that restarts more often than the grace period it is supposed to enforce', () => {
  let h: Harness;
  let feed: FakeFeed;
  let aero: FakeAero;
  let sent: Array<{ to: string; content: string }>;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    aero = new FakeAero();
    sent = [];
    h.store.updatePanel(pid(), { fshubAirlineId: AIRLINE });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW - HOUR, deadline: NOW + 2 * HOUR })]);
    h.jobs.reserve(idOf('a'), [1], USER_A);
  });
  afterEach(async () => {
    await h.close();
  });

  it('FIXED: still escalates a persistent no_manifest miss past its grace period, even if a new AirframeMonitor instance (a restart) is made before each poll', async () => {
    // no manifest at all, ever - aero.contracts stays empty throughout.
    feed.flights = [flight()];
    const send = async (discordId: string, content: string) => {
      sent.push({ to: discordId, content });
      return true;
    };
    // Simulate the process being restarted before *every single poll* (worse than reality, but shows the mechanism): a brand
    // new AirframeMonitor each time, sharing the same store (the only thing a real restart would actually share). The grace
    // clock itself (notDetectedSince/manifestGraceSince) is now also persisted in that same store (loadGraceSince/
    // setGraceSince), not just kept in an in-memory Map on the instance, so a restart no longer loses when the problem was
    // really first seen.
    for (let i = 0; i < 20; i++) {
      h.clock.advance(2 * MIN); // well past MANIFEST_GRACE_MS in total, many times over
      const mon = new AirframeMonitor({ store: h.store, feed, aero, now: () => h.clock.now, send });
      await mon.run();
      await mon.idle();
    }
    // Total elapsed: 40 minutes, vastly more than MANIFEST_GRACE_MS. A single long-lived process would have escalated
    // to a real warning a few polls in; now a process that restarts every poll does too, exactly once, since the
    // persisted grace clock survives each restart.
    assert.equal(sent.length, 1, 'FIXED: the mandatory manifest warning still fires once the real elapsed time passes its grace period, restarts or not');
  });

  it('for comparison: a single long-lived instance DOES escalate past the same grace period, given the same elapsed time', async () => {
    feed.flights = [flight()];
    const send = async (discordId: string, content: string) => {
      sent.push({ to: discordId, content });
      return true;
    };
    const mon = new AirframeMonitor({ store: h.store, feed, aero, now: () => h.clock.now, send });
    for (let i = 0; i < 20; i++) {
      h.clock.advance(2 * MIN);
      await mon.run();
      await mon.idle();
    }
    assert.equal(sent.length, 1, 'one long-lived process does warn, confirming the restart scenario above is what suppresses it, not the scenario itself being unreachable');
  });

  it('FIXED: the same persisted grace clock also covers not_detected (DETECTION_GRACE_MS), not just the manifest grace period', async () => {
    aero.contracts = [{ id: 1, status: 'active', total: 1 }];
    aero.manifestsByContract.set(1, [{ number: 'TST001', dep: 'EGLL', arr: 'EGKK', start: NOW - HOUR, end: NOW + 48 * HOUR, status: 'assigned', aircraftSerial: 619 }]);
    feed.flights = [flight({ aeroconomyDetected: false, aeroconomySerial: null })]; // never detected, ever
    const send = async (discordId: string, content: string) => {
      sent.push({ to: discordId, content });
      return true;
    };
    const restartEvery = DETECTION_GRACE_MS / 2; // restart twice as often as the grace period itself
    for (let i = 0; i < 6; i++) {
      h.clock.advance(restartEvery);
      const mon = new AirframeMonitor({ store: h.store, feed, aero, now: () => h.clock.now, send });
      await mon.run();
      await mon.idle();
    }
    // 6 * (DETECTION_GRACE_MS / 2) = 3 * DETECTION_GRACE_MS of real elapsed time with a permanent not_detected miss.
    assert.equal(sent.length, 1, 'FIXED: not_detected now also escalates to the mandatory warning once, regardless of restarts that outpace its own grace period');
  });
});


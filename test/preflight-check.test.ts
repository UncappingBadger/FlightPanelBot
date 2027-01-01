import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { activeJobIds, lockedLine, manifestLine, preflightStatus, radarLine, type PreflightDeps } from '../src/services/preflightCheck.js';
import type { LiveStatus } from '../src/services/liveTracker.js';
import type { AirlineFlight } from '../src/fshub/liveFeed.js';
import type { SimbriefOfp } from '../src/simbrief/client.js';
import { makeHarness, sj, T0, type Harness } from './helpers.js';

const PANEL = { liveTracking: true, fshubAirlineId: 9001 };
const noDeps: PreflightDeps = { live: null, aero: null, airframe: null };

describe('preflightStatus', () => {
  it('is null throughout with nothing wired up', async () => {
    const s = await preflightStatus(noDeps, PANEL, 1, 'd1', 55);
    assert.deepEqual(s, { radar: null, trackingOn: true, radarOn: true, locked: 'unknown', manifest: null });
  });

  it('reads radar straight from the live tracker, but only when live tracking is on', async () => {
    const status: LiveStatus = { state: 'airborne', phase: null, dep: null, arr: null, callsign: null, flightNo: null, flightId: null, lastSeenAt: null, lastMovedAt: null, speedKts: null, checkedAt: 0 };
    const live = { statusOf: () => status };
    assert.deepEqual((await preflightStatus({ ...noDeps, live }, PANEL, 1, 'd1', 55)).radar, status);
    assert.equal((await preflightStatus({ ...noDeps, live }, { ...PANEL, liveTracking: false }, 1, 'd1', 55)).radar, null);
  });

  it('says this_airline, other_airline or none from pilotAircraftOwner, matched against the panel\'s own FsHub airline', async () => {
    const aero = { pilotAircraftOwner: async (id: number) => (id === 1 ? { airlineId: 9001, businessId: 1 } : id === 2 ? { airlineId: 1234, businessId: 1 } : null) };
    assert.equal((await preflightStatus({ ...noDeps, aero }, PANEL, 1, 'd1', 1)).locked, 'this_airline');
    assert.equal((await preflightStatus({ ...noDeps, aero }, PANEL, 1, 'd1', 2)).locked, 'other_airline');
    assert.equal((await preflightStatus({ ...noDeps, aero }, PANEL, 1, 'd1', 3)).locked, 'none');
  });

  it('is unknown when there is no FsHub ID to ask with, or the client is not wired up', async () => {
    const aero = { pilotAircraftOwner: async () => ({ airlineId: 9001, businessId: 1 }) };
    assert.equal((await preflightStatus({ ...noDeps, aero }, PANEL, 1, 'd1', null)).locked, 'unknown');
    assert.equal((await preflightStatus(noDeps, PANEL, 1, 'd1', 55)).locked, 'unknown');
  });

  it('is unknown, not thrown, when the Aeroconomy request itself fails', async () => {
    const aero = { pilotAircraftOwner: async () => Promise.reject(new Error('503')) };
    const s = await preflightStatus({ ...noDeps, aero }, PANEL, 1, 'd1', 55);
    assert.equal(s.locked, 'unknown');
  });

  it('reads the manifest status straight from the airframe monitor\'s own statusFor, once its cache is warm', async () => {
    const airframe = { statusFor: (jobId: number) => (jobId === 7 ? ('ok' as const) : null), cacheWarm: () => true };
    assert.equal((await preflightStatus({ ...noDeps, airframe }, PANEL, 7, 'd1', null)).manifest, 'ok');
    assert.equal((await preflightStatus({ ...noDeps, airframe }, PANEL, 8, 'd1', null)).manifest, null);
  });

  it('reads as warming up, not as "not followed", right after a restart before the manifest cache has read once', async () => {
    const airframe = { statusFor: () => null, cacheWarm: () => false };
    assert.equal((await preflightStatus({ ...noDeps, airframe }, PANEL, 7, 'd1', null)).manifest, 'warming_up');
  });

  it('is not warming up when the airline has no FsHub link to warm up at all', async () => {
    const airframe = { statusFor: () => null, cacheWarm: () => false };
    assert.equal((await preflightStatus({ ...noDeps, airframe }, { ...PANEL, fshubAirlineId: null }, 7, 'd1', null)).manifest, null);
  });

  it('skips each check, and reads as off, once the server owner has switched it off - radar, lock and manifest independently', async () => {
    const status: LiveStatus = { state: 'airborne', phase: null, dep: null, arr: null, callsign: null, flightNo: null, flightId: null, lastSeenAt: null, lastMovedAt: null, speedKts: null, checkedAt: 0 };
    const live = { statusOf: () => status };
    const aero = { pilotAircraftOwner: async () => ({ airlineId: 9001, businessId: 1 }) };
    const airframe = { statusFor: () => 'ok' as const, cacheWarm: () => true };
    const allOn = await preflightStatus({ live, aero, airframe }, PANEL, 7, 'd1', 55);
    assert.deepEqual(allOn, { radar: status, trackingOn: true, radarOn: true, locked: 'this_airline', manifest: 'ok' });

    const radarOff = await preflightStatus({ live, aero, airframe, radarOn: () => false }, PANEL, 7, 'd1', 55);
    assert.equal(radarOff.radar, null);
    assert.equal(radarOff.radarOn, false);
    assert.equal(radarOff.locked, 'this_airline', 'the other two checks are unaffected');
    assert.equal(radarOff.manifest, 'ok');

    const lockedOff = await preflightStatus({ live, aero, airframe, lockedOn: () => false }, PANEL, 7, 'd1', 55);
    assert.equal(lockedOff.locked, 'unknown');
    assert.deepEqual(lockedOff.radar, status, 'unaffected');

    const manifestOff = await preflightStatus({ live, aero, airframe, manifestOn: () => false }, PANEL, 7, 'd1', 55);
    assert.equal(manifestOff.manifest, null);
    assert.equal(manifestOff.locked, 'this_airline', 'unaffected');
  });
});

describe('the lines a preflight check (or the radar-contact DM) can say', () => {
  it('radarLine: off, not checked yet, missing, confirmed, or nothing when the owner switched the check off', () => {
    assert.match(radarLine({ radar: null, trackingOn: false })!, /isn't checked/);
    assert.match(radarLine({ radar: null, trackingOn: true })!, /hasn't been checked yet/);
    assert.match(radarLine({ radar: { state: 'offline', phase: null, dep: null, arr: null, callsign: null, flightNo: null, flightId: null, lastSeenAt: null, lastMovedAt: null, speedKts: null, checkedAt: 0 }, trackingOn: true })!, /does not have radar contact/);
    assert.match(radarLine({ radar: { state: 'ground', phase: null, dep: null, arr: null, callsign: null, flightNo: null, flightId: null, lastSeenAt: null, lastMovedAt: null, speedKts: null, checkedAt: 0 }, trackingOn: true })!, /has radar contact/);
    assert.equal(radarLine({ radar: null, trackingOn: true, radarOn: false }), null);
  });

  it('lockedLine: a line for each known state, and null when unknown (nothing to say)', () => {
    assert.match(lockedLine('this_airline')!, /An aircraft is locked to you/);
    assert.match(lockedLine('other_airline')!, /different airline/);
    assert.match(lockedLine('none')!, /doesn't show you in the aircraft/);
    assert.match(lockedLine('none')!, /delay on Aeroconomy's side/, 'does not read as the pilot having done something wrong');
    assert.equal(lockedLine('unknown'), null);
  });

  it('manifestLine: ok, a problem in words, warming up, detecting, not yet departed, assigning, or null when not checked yet', () => {
    assert.match(manifestLine('ok')!, /correctly assigned/);
    assert.match(manifestLine({ kind: 'no_manifest' })!, /Aeroconomy has no manifest for this leg right now/);
    assert.match(manifestLine({ kind: 'wrong_aircraft', manifestSerial: 42 })!, /serial 42/);
    assert.match(manifestLine('warming_up')!, /hasn't finished its first read yet/);
    assert.match(manifestLine('detecting')!, /isn't instant/);
    assert.match(manifestLine('not_departed')!, /starts once you begin taxiing out/);
    assert.match(manifestLine('assigning')!, /hasn't assigned an aircraft to this leg yet/);
    assert.equal(manifestLine(null), null);
  });
});

/**
 * `activeJobIds`: of several legs a pilot holds on one panel, which is the one actually being flown right now, so the
 * Preflight Checklist does not report on a flight they have reserved but not yet started (see preflightCheck.ts's own doc).
 */
describe('activeJobIds: telling a pilot\'s current leg apart from one they only hold for later', () => {
  let h: Harness;
  const noDeps = { feed: null, simbrief: null };

  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const flight = (over: Partial<AirlineFlight> = {}): AirlineFlight => ({
    flightId: 'f1', pilotId: null, callsign: 'TST123', dep: 'EGLL', arr: 'EGKK', phase: 'cruise', onGround: false, etaMinutes: 37,
    ...over,
  });
  const ofp = (over: Partial<SimbriefOfp> = {}): SimbriefOfp => ({ originIcao: 'EGLL', originLatDeg: 0, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: null, fixes: [], ...over });

  it('returns every held leg unchanged when there is only one, without asking feed or simbrief at all', async () => {
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK')]);
    const views = h.store.listOpenJobViews(h.panel.id);
    const mine = [{ view: views[0]!, leg: views[0]!.legs[0]! }];
    const ids = await activeJobIds(noDeps, h.panel, views, mine, T0, null);
    assert.deepEqual(ids, new Set([views[0]!.job.id]));
  });

  it('narrows to the leg a live flight of the airline matches, among several held', async () => {
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC')]);
    const views = h.store.listOpenJobViews(h.panel.id);
    const mine = views.map((view) => ({ view, leg: view.legs[0]! }));
    const b = views.find((v) => v.job.code.includes('002'))!;
    const feed = { airlineFlights: async () => [flight({ dep: 'EGKK', arr: 'EGCC' })] };
    const ids = await activeJobIds({ feed, simbrief: null }, h.panel, views, mine, T0, null);
    assert.deepEqual(ids, new Set([b.job.id]));
  });

  it('falls back to the filed SimBrief plan once nothing is airborne yet', async () => {
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC')]);
    const views = h.store.listOpenJobViews(h.panel.id);
    const mine = views.map((view) => ({ view, leg: view.legs[0]! }));
    const b = views.find((v) => v.job.code.includes('002'))!;
    const simbrief = { latestOfp: async () => ofp({ originIcao: 'EGKK', destinationIcao: 'EGCC' }) };
    const ids = await activeJobIds({ feed: null, simbrief }, h.panel, views, mine, T0, 32411);
    assert.deepEqual(ids, new Set([b.job.id]));
  });

  it('prefers a live match over the filed plan when both are there', async () => {
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC')]);
    const views = h.store.listOpenJobViews(h.panel.id);
    const mine = views.map((view) => ({ view, leg: view.legs[0]! }));
    const a = views.find((v) => v.job.code.includes('001'))!;
    const feed = { airlineFlights: async () => [flight({ dep: 'EGLL', arr: 'EGKK' })] };
    const simbrief = { latestOfp: async () => ofp({ originIcao: 'EGKK', destinationIcao: 'EGCC' }) };
    const ids = await activeJobIds({ feed, simbrief }, h.panel, views, mine, T0, 32411);
    assert.deepEqual(ids, new Set([a.job.id]));
  });

  it('shows every held leg rather than none, when nothing is airborne and nothing is filed either', async () => {
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC')]);
    const views = h.store.listOpenJobViews(h.panel.id);
    const mine = views.map((view) => ({ view, leg: view.legs[0]! }));
    const feed = { airlineFlights: async () => [] };
    const simbrief = { latestOfp: async () => null };
    const ids = await activeJobIds({ feed, simbrief }, h.panel, views, mine, T0, 32411);
    assert.deepEqual(ids, new Set(mine.map((m) => m.view.job.id)));
  });

  it('falls back the same way when the feed or simbrief itself fails, rather than throwing', async () => {
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC')]);
    const views = h.store.listOpenJobViews(h.panel.id);
    const mine = views.map((view) => ({ view, leg: view.legs[0]! }));
    const feed = { airlineFlights: async () => Promise.reject(new Error('down')) };
    const simbrief = { latestOfp: async () => Promise.reject(new Error('down')) };
    const ids = await activeJobIds({ feed, simbrief }, h.panel, views, mine, T0, 32411);
    assert.deepEqual(ids, new Set(mine.map((m) => m.view.job.id)));
  });
});

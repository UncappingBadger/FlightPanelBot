import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { lockedLine, manifestLine, preflightStatus, radarLine, type PreflightDeps } from '../src/services/preflightCheck.js';
import type { LiveStatus } from '../src/services/liveTracker.js';

const PANEL = { liveTracking: true, fshubAirlineId: 9001 };
const noDeps: PreflightDeps = { live: null, aero: null, airframe: null };

describe('preflightStatus', () => {
  it('is null throughout with nothing wired up', async () => {
    const s = await preflightStatus(noDeps, PANEL, 1, 'd1', 55);
    assert.deepEqual(s, { radar: null, trackingOn: true, locked: 'unknown', manifest: null });
  });

  it('reads radar straight from the live tracker, but only when live tracking is on', async () => {
    const status: LiveStatus = { state: 'airborne', phase: null, dep: null, arr: null, flightId: null, checkedAt: 0 };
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

  it('reads the manifest status straight from the airframe monitor\'s own statusFor', async () => {
    const airframe = { statusFor: (jobId: number) => (jobId === 7 ? ('ok' as const) : null) };
    assert.equal((await preflightStatus({ ...noDeps, airframe }, PANEL, 7, 'd1', null)).manifest, 'ok');
    assert.equal((await preflightStatus({ ...noDeps, airframe }, PANEL, 8, 'd1', null)).manifest, null);
  });
});

describe('the lines a preflight check (or the radar-contact DM) can say', () => {
  it('radarLine: off, not checked yet, missing, or confirmed', () => {
    assert.match(radarLine({ radar: null, trackingOn: false }), /isn't checked/);
    assert.match(radarLine({ radar: null, trackingOn: true }), /hasn't been checked yet/);
    assert.match(radarLine({ radar: { state: 'offline', phase: null, dep: null, arr: null, flightId: null, checkedAt: 0 }, trackingOn: true }), /does not have radar contact/);
    assert.match(radarLine({ radar: { state: 'ground', phase: null, dep: null, arr: null, flightId: null, checkedAt: 0 }, trackingOn: true }), /has radar contact/);
  });

  it('lockedLine: a line for each known state, and null when unknown (nothing to say)', () => {
    assert.match(lockedLine('this_airline')!, /An aircraft is locked to you/);
    assert.match(lockedLine('other_airline')!, /different airline/);
    assert.match(lockedLine('none')!, /No aircraft is locked/);
    assert.equal(lockedLine('unknown'), null);
  });

  it('manifestLine: ok, a problem in words, or null when not checked yet', () => {
    assert.match(manifestLine('ok')!, /correctly assigned/);
    assert.match(manifestLine({ kind: 'no_manifest' })!, /Aeroconomy has no manifest for this leg right now/);
    assert.match(manifestLine({ kind: 'wrong_aircraft', manifestSerial: 42 })!, /serial 42/);
    assert.equal(manifestLine(null), null);
  });
});

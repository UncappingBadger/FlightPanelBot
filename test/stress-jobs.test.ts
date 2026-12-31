import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { SourceJob } from '../src/jobs/types.js';
import { normalizeFlightNumber } from '../src/jobs/types.js';
import { HOUR, makeHarness, sj, T0, USER_A, USER_B, USER_C, type Harness } from './helpers.js';

/**
 * Adversarial stress tests for the job/reservation engine (src/services/jobs.ts, src/jobs/types.ts,
 * src/services/flightPairing.ts, src/services/availability.ts). New file only - no production code touched.
 */

describe('stress: JobService.sync - leg reordering within one job', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(() => h.close());
  const pid = () => h.panel.id;

  it('FIXED: reversing the order of an unchanged two-leg job\'s legs (same key, same two routes, swapped order) no longer releases either reservation', () => {
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK-EGCC')]);
    const job = h.jobs.open(pid())[0]!.job;
    h.jobs.reserve(job.id, [1], USER_A); // EGLL-EGKK
    h.jobs.reserve(job.id, [2], USER_B); // EGKK-EGCC

    // Same key, same two legs, just listed in the other order - nothing about the actual flight has changed.
    const reordered: SourceJob = sj('a', 'EGLL-EGKK-EGCC');
    reordered.legs = [
      { dep: 'EGKK', arr: 'EGCC' },
      { dep: 'EGLL', arr: 'EGKK' },
    ];
    const r = h.jobs.sync(pid(), [reordered]);

    const legs = h.jobs.open(pid())[0]!.legs;
    // sync()'s leg diff now matches by route identity (dep/arr), not index, before falling back to treating a leg as
    // genuinely changed - so the same two routes, just reordered, keep both reservations rather than releasing them.
    assert.equal(r.released.length, 0, `expected no releases for a pure leg reorder, got ${JSON.stringify(r.released)}`);
    assert.equal(legs.find((l) => l.dep === 'EGLL')?.holder?.discordId, USER_A.discordId, "alice's EGLL-EGKK leg should survive the reorder");
    assert.equal(legs.find((l) => l.dep === 'EGKK')?.holder?.discordId, USER_B.discordId, "bob's EGKK-EGCC leg should survive the reorder");
  });
});

describe('stress: JobService.sync - flight-number collisions and code reuse', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(() => h.close());
  const pid = () => h.panel.id;
  const codes = () => h.jobs.open(pid()).map((v) => v.job.code);

  it('two new rows in the same sync batch claiming the identical flight number never end up with the same code', () => {
    const r = h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { flightNumber: 'WLF405' }), sj('b', 'EGKK-EGCC', { flightNumber: 'WLF405' })]);
    assert.equal(r.numberClashes?.length, 1, 'the clash should be reported to the admin');
    const cs = codes();
    assert.equal(new Set(cs).size, cs.length, `codes must be unique even after a clash: ${JSON.stringify(cs)}`);
  });

  it('a job retired (its number stolen by another) and a job newly created in the same batch never collide on the retired code', () => {
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { flightNumber: 'WLF405' })]);
    const oldA = h.jobs.open(pid())[0]!.job;
    // Flight 'a' keeps flying under a different key next sync, but a brand new, unrelated flight 'z' is introduced
    // whose source also happens to want the exact code 'a' is about to be retired to, if the dated fallback collides.
    const r = h.jobs.sync(pid(), [sj('z', 'EGLL-EGKK', { flightNumber: 'WLF405' }), sj('a2', 'EGKK-EGCC')]);
    const cs = codes();
    assert.equal(new Set(cs).size, cs.length, `codes must stay unique across a retirement + new-job batch: ${JSON.stringify(cs)}`);
    void oldA;
    void r;
  });

  it('a job that stays open but stops claiming its number, while a different still-open job claims it instead, never collides on that code (already handled correctly)', () => {
    // Checked against the real risk behind departureWarnings.ts's flyingThis()/normalizeFlightNumber number tie-break:
    // if two still-OPEN jobs ever ended up sharing one code, a live pilot's filed flight number could match the wrong
    // job. Confirmed this does NOT happen: 'a' keeps flying (same key, same route) but stops claiming WLF1 this sync,
    // while new job 'b' claims WLF1 instead - 'a' is correctly displaced to a fresh automatic code, not left colliding.
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { flightNumber: 'WLF1' })]);
    h.jobs.reserve(h.jobs.open(pid())[0]!.job.id, [1], USER_A);
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC', { flightNumber: 'WLF1' })]);
    const open = h.jobs.open(pid());
    const codeA = open.find((v) => v.job.sourceKey === 'a')!.job.code;
    const codeB = open.find((v) => v.job.sourceKey === 'b')!.job.code;
    assert.equal(codeB, 'WLF1');
    assert.notEqual(codeA, codeB, "'a' must be displaced to a different code, not left sharing 'b'\\'s");
    assert.equal(open.find((v) => v.job.sourceKey === 'a')!.legs[0]!.holder?.discordId, USER_A.discordId, "alice's reservation on 'a' should survive being displaced to a new code");
  });
});

describe('stress: JobService.reserve - adversarial windows and multi-pilot legs', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(() => h.close());
  const pid = () => h.panel.id;

  it('a job whose deadline is before its availableFrom (a malformed/contradictory window) can still be synced and reserved without throwing', () => {
    assert.doesNotThrow(() => h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: T0 + 10 * HOUR, deadline: T0 + 1 * HOUR })]));
    const job = h.jobs.open(pid())[0]?.job;
    // Document what actually happens rather than assume: does a backwards window even stay "open"?
    assert.ok(job, 'a job with availableFrom after deadline should still sync in as something, not vanish silently');
  });

  it('different pilots can independently reserve different legs of the same multi-leg job (a relay/crew-change) - confirm this is intentional, not a double-booking gap', () => {
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK-EGCC-EGPH')]);
    const job = h.jobs.open(pid())[0]!.job;
    const r1 = h.jobs.reserve(job.id, [1], USER_A);
    const r2 = h.jobs.reserve(job.id, [2], USER_B);
    const r3 = h.jobs.reserve(job.id, [3], USER_C);
    assert.deepEqual(r1.reserved, [1]);
    assert.deepEqual(r2.reserved, [2]);
    assert.deepEqual(r3.reserved, [3]);
    // Not asserting this is wrong - flagging it as a real behavior worth a human decision: three different pilots
    // now each hold one leg of what reads to FsHub/live-tracking as a single job/flight-number chain.
  });

  it('reserving a leg someone else holds does not silently overwrite them, even when requested together with free legs in the same call', () => {
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK-EGCC')]);
    const job = h.jobs.open(pid())[0]!.job;
    h.jobs.reserve(job.id, [1], USER_A);
    const r = h.jobs.reserve(job.id, [1, 2], USER_B);
    assert.deepEqual(r.reserved, [2]);
    assert.equal(r.taken.length, 1);
    assert.equal(r.taken[0]!.holder?.discordId, USER_A.discordId);
    const legs = h.jobs.open(pid())[0]!.legs;
    assert.equal(legs[0]!.holder?.discordId, USER_A.discordId, "alice's leg 1 must survive bob's combined reserve call");
  });
});

describe('stress: normalizeFlightNumber edge cases relevant to cross-job disambiguation', () => {
  it('is case- and whitespace-insensitive the same way departureWarnings.ts/flightEtas.ts expect for the number tie-break', () => {
    assert.equal(normalizeFlightNumber('wlf405'), 'WLF405');
    assert.equal(normalizeFlightNumber('  WLF 405 '), 'WLF405');
    assert.equal(normalizeFlightNumber('wlf-405'), 'WLF-405');
  });

  it('leading zeros are NOT normalized away, so "WLF0405" and "WLF405" are treated as different numbers', () => {
    assert.equal(normalizeFlightNumber('WLF0405'), 'WLF0405');
    assert.notEqual(normalizeFlightNumber('WLF0405'), normalizeFlightNumber('WLF405'));
    // Worth knowing: if a pilot's sim client pads a leading zero that the schedule's own code never has (or vice versa),
    // any exact-string number tie-break (flyingThis, matchFlight) will silently fail to match rather than erroring.
  });

  it('a 16-character boundary number is accepted, 17 is rejected (confirms the documented 16-char ID limit holds exactly)', () => {
    assert.equal(normalizeFlightNumber('A'.repeat(16)), 'A'.repeat(16));
    assert.equal(normalizeFlightNumber('A'.repeat(17)), null);
  });
});

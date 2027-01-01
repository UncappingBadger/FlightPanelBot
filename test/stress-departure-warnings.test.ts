import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { DepartureWarnings } from '../src/services/departureWarnings.js';
import { TAXI_OUT_PHASE } from '../src/services/airframeMonitor.js';
import type { LiveState, LiveStatus } from '../src/services/liveTracker.js';
import type { FlightTime } from '../src/services/flightTime.js';
import { HOUR, T0, USER_A, USER_B, makeHarness, sj, type Harness } from './helpers.js';

/* Adversarial stress tests for departureWarnings.ts's taxi-out override and its flyingThis() flight-number tie-break,
 * added after the 1.0.2.4 fix for the cross-job false preflight DM. Everything below is made up. */

const MIN = 60_000;

const learned = (minutes: number): FlightTime => ({ minutes, source: 'learned', basis: 'made up for the test' });

class FakeLive {
  statuses = new Map<string, LiveState>();
  phases = new Map<string, string>();
  routes = new Map<string, { dep: string; arr: string }>();
  numbers = new Map<string, { callsign?: string | null; flightNo?: string | null }>();
  moved = new Map<string, { lastSeenAt: number; lastMovedAt: number; speedKts?: number | null }>();
  statusOf(discordId: string): LiveStatus | null {
    const state = this.statuses.get(discordId);
    if (state === undefined) return null;
    const route = this.routes.get(discordId);
    const number = this.numbers.get(discordId);
    const moved = this.moved.get(discordId);
    return {
      state,
      phase: this.phases.get(discordId) ?? null,
      dep: route?.dep ?? null,
      arr: route?.arr ?? null,
      callsign: number?.callsign ?? null,
      flightNo: number?.flightNo ?? null,
      flightId: null,
      lastSeenAt: moved?.lastSeenAt ?? null,
      lastMovedAt: moved?.lastMovedAt ?? null,
      speedKts: moved?.speedKts ?? null,
      checkedAt: 0,
    };
  }
}

describe('departureWarnings.ts stress: the taxi-out override and its flight-number tie-break', () => {
  let h: Harness;
  let sent: Array<{ to: string; content: string }>;
  let live: FakeLive;
  let svc: DepartureWarnings;
  const pid = () => h.panel.id;
  const view = (key: string) => h.jobs.open(pid()).find((v) => v.job.sourceKey === key)!;
  const at = (hours: number) => T0 + hours * HOUR;
  const run = () => svc.run();
  const to = (user: { discordId: string }) => sent.filter((s) => s.to === user.discordId);
  const durations = new Map([['EGLL-EGKK', learned(120)]]);

  beforeEach(async () => {
    h = await makeHarness();
    sent = [];
    live = new FakeLive();
    svc = new DepartureWarnings(h.store, h.jobs, { forLeg: async (_panel, dep, arr) => durations.get(`${dep}-${arr}`) ?? null }, async (id, content) => (sent.push({ to: id, content }), true), {
      now: () => h.clock.now,
      live,
    });
  });
  afterEach(() => h.close());

  it('REGRESSION: still gives the mandatory radar check for the only open flight on a route, even when the pilot files a personal callsign that does not match the schedule\'s own flight number', async () => {
    // One open job, a real filed flight number ("WLF405" becomes the job's own code). The pilot taxis out well before
    // their own deadline (the override's whole point), but files their own personal callsign rather than the airline's
    // number - normal for many pilots. There is exactly one candidate on this route: no ambiguity for the number
    // tie-break to resolve, so it should never have been consulted at all.
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: at(-2), deadline: at(7), flightNumber: 'WLF405' })]);
    h.jobs.reserve(view('a').job.id, [1], USER_A);
    assert.equal(view('a').job.code, 'WLF405', 'the job really is known by that number');
    live.statuses.set(USER_A.discordId, 'ground');
    live.phases.set(USER_A.discordId, TAXI_OUT_PHASE);
    live.routes.set(USER_A.discordId, { dep: 'EGLL', arr: 'EGKK' });
    live.numbers.set(USER_A.discordId, { callsign: 'ABC123' }); // the pilot's own callsign, not the schedule's WLF405
    h.clock.now = at(1); // hours before the deadline-derived lead window: only the taxi-out override can fire this early
    await run();
    const radar = to(USER_A).find((s) => s.content.includes('📡'));
    assert.ok(radar, 'the only flight on this route should still get its mandatory radar-contact check on taxi-out, number mismatch or not');
  });

  it('REGRESSION: an old, still-open flight that lost its bare number to a newer one on the same route and pilot still gets its own false radar-contact DM', async () => {
    // "WLF405" was flown on this route before; today it is flown again, so the new row claims the bare number and the
    // old one (never completed) is left dated, exactly as jobs.ts's own retiredCode would leave it. Same pilot still
    // holds both (never gave the old one back). The pilot taxis out on today's (bare) WLF405 only.
    // Both still open as far as JobService is concerned (a new job whose deadline is already past is never even listed) -
    // the point is only that one is dated and the other bare, both on the same route, both still held by the same pilot.
    h.jobs.sync(pid(), [
      sj('today', 'EGLL-EGKK', { availableFrom: at(-2), deadline: at(7), flightNumber: 'WLF405' }),
      sj('yesterday', 'EGLL-EGKK', { availableFrom: at(-26), deadline: at(3), flightNumber: 'WLF405-11NOV' }),
    ]);
    h.jobs.reserve(view('today').job.id, [1], USER_A);
    h.jobs.reserve(view('yesterday').job.id, [1], USER_A);
    live.statuses.set(USER_A.discordId, 'ground');
    live.phases.set(USER_A.discordId, TAXI_OUT_PHASE);
    live.routes.set(USER_A.discordId, { dep: 'EGLL', arr: 'EGKK' });
    live.numbers.set(USER_A.discordId, { callsign: 'WLF405' }); // exactly today's number, no day suffix filed
    h.clock.now = at(1);
    await run();
    const radarToday = to(USER_A).find((s) => s.content.includes('📡') && s.content.includes(view('today').job.code));
    assert.ok(radarToday, "today's WLF405 still gets its own radar check");
    const radarYesterday = to(USER_A).find((s) => s.content.includes('📡') && s.content.includes(view('yesterday').job.code));
    assert.equal(radarYesterday, undefined, 'the old, dated WLF405-11NOV must not borrow a radar contact the pilot is not actually flying it for');
  });

  it('three open same-route reservations: the taxi-out override still singles out only the one with the matching flight number', async () => {
    h.jobs.sync(pid(), [
      sj('x', 'EGLL-EGKK', { availableFrom: at(-2), deadline: at(7), flightNumber: 'WLF401' }),
      sj('y', 'EGLL-EGKK', { availableFrom: at(10), deadline: at(17), flightNumber: 'WLF402' }),
      sj('z', 'EGLL-EGKK', { availableFrom: at(20), deadline: at(27), flightNumber: 'WLF403' }),
    ]);
    for (const k of ['x', 'y', 'z']) h.jobs.reserve(view(k).job.id, [1], USER_A);
    live.statuses.set(USER_A.discordId, 'ground');
    live.phases.set(USER_A.discordId, TAXI_OUT_PHASE);
    live.routes.set(USER_A.discordId, { dep: 'EGLL', arr: 'EGKK' });
    live.numbers.set(USER_A.discordId, { callsign: 'WLF402' });
    h.clock.now = at(1);
    await run();
    const hits = ['x', 'y', 'z'].map((k) => to(USER_A).some((s) => s.content.includes('📡') && s.content.includes(view(k).job.code)));
    assert.deepEqual(hits, [false, true, false], 'only WLF402 (y) should get a radar contact, not x or z');
  });

  it('a single candidate on the route is trusted on its own, even when a filed number looks like it could be a different job\'s code', async () => {
    // Deliberate design choice, matching flightEtas.ts's matchFlight: when only one of the pilot's own open reservations
    // matches the route at all, that alone settles it - the same as the personal-callsign case above. A filed number is
    // only ever consulted to break a tie between two or more of the pilot's own genuinely competing reservations; job 'b'
    // here is a different pilot's job on a different route entirely, so it is never a candidate to begin with.
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: at(-2), deadline: at(7), flightNumber: 'WLF40-AUX' }), sj('b', 'EGLL-EGCC', { availableFrom: at(10), deadline: at(17), flightNumber: 'WLF40' })]);
    h.jobs.reserve(view('a').job.id, [1], USER_A);
    live.statuses.set(USER_A.discordId, 'ground');
    live.phases.set(USER_A.discordId, TAXI_OUT_PHASE);
    live.routes.set(USER_A.discordId, { dep: 'EGLL', arr: 'EGKK' });
    live.numbers.set(USER_A.discordId, { callsign: 'WLF40' });
    h.clock.now = at(1);
    await run();
    const radar = to(USER_A).find((s) => s.content.includes('📡'));
    assert.ok(radar, 'the only flight on this route still gets its radar check, number mismatch or not');
  });

  it('a job code that is a different job\'s code plus a dash and something that is NOT a day suffix must not false-match, when the route genuinely is ambiguous', async () => {
    // Guards the startsWith(`${number}-`) + day-suffix-regex branch: a code like "WLF40-AUX" must not be treated as
    // "WLF40" with a day on the end just because it happens to start with "WLF40-". Both jobs on the same route and
    // both held by USER_A, so the number tie-break is genuinely in play this time (unlike the single-candidate case above).
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: at(-2), deadline: at(7), flightNumber: 'WLF40-AUX' }), sj('b', 'EGLL-EGKK', { availableFrom: at(10), deadline: at(17), flightNumber: 'WLF40' })]);
    h.jobs.reserve(view('a').job.id, [1], USER_A);
    h.jobs.reserve(view('b').job.id, [1], USER_A);
    live.statuses.set(USER_A.discordId, 'ground');
    live.phases.set(USER_A.discordId, TAXI_OUT_PHASE);
    live.routes.set(USER_A.discordId, { dep: 'EGLL', arr: 'EGKK' });
    live.numbers.set(USER_A.discordId, { callsign: 'WLF40' });
    h.clock.now = at(1);
    await run();
    const radarA = to(USER_A).find((s) => s.content.includes('📡') && s.content.includes(view('a').job.code));
    assert.equal(radarA, undefined, '"WLF40-AUX" is not "WLF40" with a day on the end, so this must not be read as a match');
    const radarB = to(USER_A).find((s) => s.content.includes('📡') && s.content.includes(view('b').job.code));
    assert.ok(radarB, 'the exact match, "WLF40" itself, still gets its own radar check');
  });

  it('a backup is never put through the number tie-break at all: only a pilot target gets the radar/lock check', async () => {
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: at(-2), deadline: at(7), flightNumber: 'WLF405' })]);
    h.jobs.reserve(view('a').job.id, [1], USER_A);
    h.jobs.addBackup(view('a').job.id, USER_B);
    live.statuses.set(USER_B.discordId, 'ground');
    live.phases.set(USER_B.discordId, TAXI_OUT_PHASE);
    live.routes.set(USER_B.discordId, { dep: 'EGLL', arr: 'EGKK' });
    live.numbers.set(USER_B.discordId, { callsign: 'WLF405' });
    h.clock.now = at(1);
    await run();
    assert.equal(to(USER_B).some((s) => s.content.includes('📡')), false, 'a backup is never checked for radar contact, by design');
  });
});

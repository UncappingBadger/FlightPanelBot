import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LiveFeedError, type AirlineFlight } from '../src/fshub/liveFeed.js';
import { envelopeFor } from '../src/services/aircraftPerformance.js';
import { ADVISORY_GRACE_DEFAULT_MS, adviceText, correctionFor, FlightAdvisor, impliedGroundspeed, stillClimbingOut, TARGET_BUFFER_MS, type Advisory } from '../src/services/flightAdvisor.js';
import type { SimbriefOfp } from '../src/simbrief/client.js';
import { HOUR, T0, USER_A, USER_B, makeHarness, sj, type Harness } from './helpers.js';

const MIN = 60_000;
const NOW = T0 + 6 * HOUR;

/* ------------------------------------------------------------------ impliedGroundspeed */

describe('the groundspeed FsHub\'s own distance/ETA imply', () => {
  it('is the speed that covers the distance in the time', () => {
    assert.equal(impliedGroundspeed(278, 37), (278 / 37) * 60);
    assert.equal(impliedGroundspeed(60, 60), 60);
  });

  it('is null without a real distance, a real ETA, or with an ETA too small to divide by meaningfully', () => {
    assert.equal(impliedGroundspeed(null, 37), null);
    assert.equal(impliedGroundspeed(278, null), null);
    assert.equal(impliedGroundspeed(278, 0), null);
    assert.equal(impliedGroundspeed(278, 0.5), null);
  });
});

/* ------------------------------------------------------------------ correctionFor (pure) */

describe('whether a flight is worth a word, and what speed would fix it', () => {
  const A320 = envelopeFor('A320'); // known: ceiling 39,000 ft, cruise 420-470 kt, typical 445 kt
  const windowFrom = NOW + 2 * HOUR;
  const windowTo = NOW + 4 * HOUR;

  it('says nothing for an ETA inside the window, or only just outside it (within grace)', () => {
    for (const liveEtaAt of [windowFrom, windowTo, windowFrom + HOUR, windowFrom - ADVISORY_GRACE_DEFAULT_MS, windowTo + ADVISORY_GRACE_DEFAULT_MS]) {
      assert.equal(correctionFor({ now: NOW, liveEtaAt, windowFrom, windowTo, distanceToGoNm: 500, tasKt: 450, impliedGroundspeedKt: 450, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS }), null);
    }
  });

  it('flags a deviation even with no distance or speed yet, with every figure after it null (it does not guess)', () => {
    const r = correctionFor({ now: NOW, liveEtaAt: windowFrom - HOUR, windowFrom, windowTo, distanceToGoNm: null, tasKt: null, impliedGroundspeedKt: null, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.early, true);
    assert.equal(r.deviationMinutes, -60);
    assert.equal(r.suggestedTasKt, null);
    assert.equal(r.reachableBySpeedAlone, null);
    assert.equal(r.windComponentKt, null);
  });

  it('aims a little inside the window, not right on the edge, and works out the speed that gets there against the implied wind', () => {
    // 1h early at 470 kt TAS with a 30kt tailwind (implied GS 500). Target: windowFrom + TARGET_BUFFER_MS.
    const liveEtaAt = windowFrom - HOUR;
    const r = correctionFor({ now: NOW, liveEtaAt, windowFrom, windowTo, distanceToGoNm: 1080, tasKt: 470, impliedGroundspeedKt: 500, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.targetAt, windowFrom + TARGET_BUFFER_MS);
    assert.equal(r.windComponentKt, 30, 'implied GS 500 vs TAS 470 is a 30kt tailwind component');
    // hoursToTarget = (windowFrom + 15min - NOW)/HOUR = 2.25h; requiredGs = 1080/2.25 = 480; requiredTas = 480-30 = 450.
    assert.equal(r.suggestedTasKt, 450);
    assert.equal(r.reachableBySpeedAlone, true, '450 kt is within A320\'s 420-470 kt band');
  });

  it('clamps to the cruise band and says so, when what is needed is outside what the aircraft can do', () => {
    // Needs to go much faster than the band allows to make up the time.
    const liveEtaAt = windowFrom - 3 * HOUR;
    const r = correctionFor({ now: NOW, liveEtaAt, windowFrom, windowTo, distanceToGoNm: 2000, tasKt: 450, impliedGroundspeedKt: 450, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.reachableBySpeedAlone, false);
    assert.equal(r.suggestedTasKt, A320.cruiseMaxKt, 'clamped at the top of the band');
  });

  it('assumes no wind rather than refusing a figure, when there is no groundspeed to compare TAS against yet', () => {
    const liveEtaAt = windowFrom - HOUR;
    const r = correctionFor({ now: NOW, liveEtaAt, windowFrom, windowTo, distanceToGoNm: 1080, tasKt: 450, impliedGroundspeedKt: null, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.windComponentKt, null, 'the assumption is visible: no wind component is reported');
    // requiredGs = 1080/2.25 = 480, no wind subtracted -> requiredTas 480, clamped to 470.
    assert.equal(r.suggestedTasKt, 470);
    assert.equal(r.reachableBySpeedAlone, false);
  });

  it('prefers SimBrief\'s own forecast wind over the implied one, when both are given', () => {
    // Same shape as the implied-wind case above, but the forecast says a 10kt headwind instead of the implied 30kt tailwind.
    const liveEtaAt = windowFrom - HOUR;
    const r = correctionFor({ now: NOW, liveEtaAt, windowFrom, windowTo, distanceToGoNm: 1080, tasKt: 470, impliedGroundspeedKt: 500, forecastWindComponentKt: -10, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.windComponentKt, 30, 'the implied figure is still reported as-is');
    assert.equal(r.forecastWindComponentKt, -10);
    // requiredGs = 480 as before; requiredTas = 480 - (-10) = 490, clamped to A320's 470kt ceiling.
    assert.equal(r.suggestedTasKt, A320.cruiseMaxKt);
  });

  it('leaves forecastWindComponentKt null when it is left out entirely, same as when it is explicitly null', () => {
    const liveEtaAt = windowFrom - HOUR;
    const r = correctionFor({ now: NOW, liveEtaAt, windowFrom, windowTo, distanceToGoNm: 1080, tasKt: 470, impliedGroundspeedKt: 500, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.forecastWindComponentKt, null);
    assert.equal(r.suggestedTasKt, 450, 'falls back to the implied wind exactly as before this was added');
  });

  it('a late flight aims to land a little before the deadline, not right on it', () => {
    const liveEtaAt = windowTo + HOUR;
    const r = correctionFor({ now: NOW, liveEtaAt, windowFrom, windowTo, distanceToGoNm: 300, tasKt: 450, impliedGroundspeedKt: 450, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.early, false);
    assert.equal(r.deviationMinutes, 60);
    assert.equal(r.targetAt, windowTo - TARGET_BUFFER_MS);
  });

  it('gives up on a figure, without crashing, once there is no real time left before the target', () => {
    const r = correctionFor({ now: windowTo, liveEtaAt: windowTo + 5 * HOUR, windowFrom, windowTo, distanceToGoNm: 300, tasKt: 450, impliedGroundspeedKt: 450, envelope: A320, graceMs: ADVISORY_GRACE_DEFAULT_MS })!;
    assert.equal(r.suggestedTasKt, null);
    assert.equal(r.reachableBySpeedAlone, null);
  });
});

/* ------------------------------------------------------------------ stillClimbingOut (pure) */

describe('whether a flight is still climbing out, not yet a reliable read', () => {
  const A320 = envelopeFor('A320'); // known: cruise 420-470 kt

  it('is true for take_off and climbing, whatever the speed and altitude say', () => {
    assert.equal(stillClimbingOut({ phase: 'take_off', speedKts: 450, altitudeFt: 37000, cruiseLevel: 370 }, A320), true);
    assert.equal(stillClimbingOut({ phase: 'climbing', speedKts: 450, altitudeFt: 37000, cruiseLevel: 370 }, A320), true);
  });

  it('is false for cruise, level_flight, descending and on_approach, whatever the speed and altitude say', () => {
    for (const phase of ['cruise', 'level_flight', 'descending', 'on_approach', 'approach']) {
      assert.equal(stillClimbingOut({ phase, speedKts: 150, altitudeFt: 2000, cruiseLevel: 370 }, A320), false, phase);
    }
  });

  it('falls back to speed and altitude for `calculating` or no phase at all, since FsHub can say calculating well past climb', () => {
    for (const phase of ['calculating', null]) {
      assert.equal(stillClimbingOut({ phase, speedKts: 200, altitudeFt: 10000, cruiseLevel: 370 }, A320), true, `${phase}: slow and low reads as still climbing`);
      assert.equal(stillClimbingOut({ phase, speedKts: 450, altitudeFt: 37000, cruiseLevel: 370 }, A320), false, `${phase}: at cruise speed and altitude reads as settled`);
    }
  });

  it('is false when speed and altitude are not known at all, rather than guessing', () => {
    assert.equal(stillClimbingOut({ phase: null, speedKts: null, altitudeFt: null, cruiseLevel: null }, A320), false);
  });

  it('only needs one of speed or altitude to look like climb, not both', () => {
    assert.equal(stillClimbingOut({ phase: 'calculating', speedKts: 200, altitudeFt: null, cruiseLevel: 370 }, A320), true, 'slow alone is enough');
    assert.equal(stillClimbingOut({ phase: 'calculating', speedKts: null, altitudeFt: 10000, cruiseLevel: 370 }, A320), true, 'low alone is enough');
  });
});

/* ------------------------------------------------------------------ FlightAdvisor (the polling wrapper) */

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

class FakeSimbrief {
  ofps = new Map<number, SimbriefOfp>();
  calls: number[] = [];
  async latestOfp(pilotId: number) {
    this.calls.push(pilotId);
    return this.ofps.get(pilotId) ?? null;
  }
}

// A plan for EGLL-EGKK, due south (same longitude) so the wind direction below resolves to a clean 20kt tailwind component.
const egllEgkkOfp = (): SimbriefOfp => ({
  originIcao: 'EGLL', originLatDeg: 52, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: 'TST123',
  fixes: [{ ident: 'EGKK', latDeg: 51, lonDeg: 0, legNm: 278, winds: [{ altitudeFt: 35000, dirDeg: 0, speedKt: 20 }] }],
});

describe('FlightAdvisor: following the panels that follow flights live', () => {
  let h: Harness;
  let feed: FakeFeed;
  let advisor: FlightAdvisor;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;
  const minute = async (n = 1) => {
    h.clock.advance(n * MIN);
    await advisor.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    advisor = new FlightAdvisor({ store: h.store, feed, now: () => h.clock.now });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW, deadline: NOW + 2 * HOUR })]);
  });
  afterEach(async () => {
    await h.close();
  });

  it('advises on a flight trending well outside its window, naming the right job', async () => {
    // ETA 400 min puts it over 4.5h past the deadline of +2h - well past grace.
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    const advisory = advisor.forJob(idOf('a')) as Advisory;
    assert.ok(advisory, 'an advisory is live for this job');
    assert.equal(advisory.early, false);
    assert.equal(advisory.code, h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === 'a')!.job.code);
    assert.equal(advisory.callsign, 'TST123');
    assert.equal(advisory.aircraftIcao, 'A320');
  });

  it('says nothing while a flight is still climbing out, even with an ETA that would otherwise read as badly late', async () => {
    // Climb-speed groundspeed over the whole remaining distance reads as hugely late, but it isn't a real trend yet.
    feed.flights = [flight({ etaMinutes: 400, phase: 'climbing', speedKts: 180 })];
    await advisor.run();
    assert.equal(advisor.forJob(idOf('a')), null);
    assert.deepEqual(advisor.all(), []);
  });

  it('picks the advisory up once a flight settles into cruise, having said nothing during the climb', async () => {
    feed.flights = [flight({ etaMinutes: 400, phase: 'climbing', speedKts: 180 })];
    await advisor.run();
    assert.equal(advisor.forJob(idOf('a')), null, 'nothing yet, still climbing');
    feed.flights = [flight({ etaMinutes: 400, phase: 'cruise', speedKts: 450 })];
    await minute(2);
    assert.ok(advisor.forJob(idOf('a')), 'now at cruise, the same lateness is worth a word');
  });

  it('still says nothing for a flight at `calculating` that is slow and low, same as an explicit climb phase', async () => {
    feed.flights = [flight({ etaMinutes: 400, phase: 'calculating', speedKts: 180, altitudeFt: 8000, aircraftIcao: 'A320' })];
    await advisor.run();
    assert.equal(advisor.forJob(idOf('a')), null);
  });

  it('does not suppress a descending or slow-on-approach flight, only the initial climb', async () => {
    feed.flights = [flight({ etaMinutes: 400, phase: 'descending', speedKts: 220, altitudeFt: 8000 })];
    await advisor.run();
    assert.ok(advisor.forJob(idOf('a')), 'descending is not climbing out, so it is still evaluated normally');
  });

  it('says nothing for a flight that fits its window', async () => {
    feed.flights = [flight({ etaMinutes: 60 })]; // lands at NOW+1h, well inside NOW..NOW+2h
    await advisor.run();
    assert.equal(advisor.forJob(idOf('a')), null);
    assert.deepEqual(advisor.all(), []);
  });

  it('drops the advisory once the flight is no longer trending outside the window', async () => {
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.ok(advisor.forJob(idOf('a')));
    feed.flights = [flight({ etaMinutes: 60 })];
    await minute(2); // past the 60s poll interval, so this pass actually re-checks the feed
    assert.equal(advisor.forJob(idOf('a')), null);
  });

  it('does not check a panel with live tracking off', async () => {
    h.store.updatePanel(pid(), { liveTracking: false });
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.deepEqual(feed.calls, []);
    assert.deepEqual(advisor.all(), []);
  });

  it('does nothing at all, and clears what it knew, once the server owner switches the advisory off', async () => {
    let on = true;
    const switchable = new FlightAdvisor({ store: h.store, feed, now: () => h.clock.now, enabled: () => on });
    feed.flights = [flight({ etaMinutes: 400 })];
    await switchable.run();
    assert.ok(switchable.forJob(idOf('a')), 'an advisory is live before the switch');
    on = false;
    feed.calls = [];
    await switchable.run();
    assert.deepEqual(feed.calls, [], 'no feed read at all while off');
    assert.equal(switchable.forJob(idOf('a')), null, 'the stale advisory from before the switch is cleared, not left showing');
  });

  it('does not ask the feed again inside its own poll interval, but does once enough time has passed', async () => {
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    await advisor.run();
    assert.equal(feed.calls.length, 1, 'the second call inside the same minute did not re-poll');
    await minute(2);
    assert.equal(feed.calls.length, 2);
  });

  it('does not throw, and keeps nothing live, when the feed is down', async () => {
    feed.failing = true;
    await assert.doesNotReject(() => advisor.run());
    assert.deepEqual(advisor.all(), []);
  });
});

/* ------------------------------------------------------------------ DMing the pilot */

describe('FlightAdvisor: telling the pilot', () => {
  let h: Harness;
  let feed: FakeFeed;
  let advisor: FlightAdvisor;
  let sent: Array<{ to: string; content: string }>;
  let deliverable: boolean;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;
  const minute = async (n = 1) => {
    h.clock.advance(n * MIN);
    await advisor.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    sent = [];
    deliverable = true;
    advisor = new FlightAdvisor({
      store: h.store,
      feed,
      now: () => h.clock.now,
      send: async (discordId, content) => {
        sent.push({ to: discordId, content });
        return deliverable;
      },
    });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW, deadline: NOW + 2 * HOUR })]);
    h.jobs.reserve(idOf('a'), [1], USER_A);
  });
  afterEach(async () => {
    await h.close();
  });

  it('DMs whoever holds the leg once it is trending well outside its window, with the hedges and the opt-out hint', async () => {
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, USER_A.discordId);
    const text = sent[0]!.content;
    assert.match(text, /is trending \*\*LATE\*\*/);
    assert.match(text, /not a measurement/);
    assert.match(text, /notifications` to switch them off/);
    assert.equal(text, adviceText(h.panel, advisor.forJob(idOf('a'))!), 'the DM is exactly adviceText\'s own rendering of the live advisory');
  });

  it('DMs a pilot named in the sheet who never reserved the flight, once the name is unambiguously theirs', async () => {
    h.jobs.release(idOf('a'), USER_A.discordId, [1]);
    h.store.setLegSheetHolder(idOf('a'), 1, 'Falcon');
    h.store.setPilotName(USER_A.discordId, 'Falcon', h.clock.now);
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, USER_A.discordId);
  });

  it('does not DM a sheet name the bot cannot tie to one Discord account', async () => {
    h.jobs.release(idOf('a'), USER_A.discordId, [1]);
    h.store.setLegSheetHolder(idOf('a'), 1, 'Nobody Knows');
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.equal(sent.length, 0, 'does not guess');
    assert.ok(advisor.forJob(idOf('a')), 'the advisory itself is still computed');
  });

  it('does not DM twice for the same episode, even across many polls', async () => {
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    await minute(2);
    await minute(2);
    assert.equal(sent.length, 1);
    assert.equal(h.store.wasAdvised(idOf('a'), USER_A.discordId), true);
  });

  it('DMs again once the episode clears and a new one starts', async () => {
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.equal(sent.length, 1);
    feed.flights = [flight({ etaMinutes: 60 })]; // back inside the window: the episode is over
    await minute(2);
    assert.equal(h.store.wasAdvised(idOf('a'), USER_A.discordId), false, 'cleared');
    feed.flights = [flight({ etaMinutes: 400 })]; // drifts out again: a new episode
    await minute(2);
    assert.equal(sent.length, 2);
  });

  it('does not DM someone who has switched advisories off, but still computes the advisory', async () => {
    h.store.setNotice(USER_A.discordId, 'advisory', false, NOW);
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.equal(sent.length, 0);
    assert.ok(advisor.forJob(idOf('a')), 'still tracked internally');
  });

  it('does not mark it sent when delivery fails, and tries again after the retry window, not before', async () => {
    deliverable = false;
    feed.flights = [flight({ etaMinutes: 400 })];
    await advisor.run();
    assert.equal(sent.length, 1);
    assert.equal(h.store.wasAdvised(idOf('a'), USER_A.discordId), false, 'a failed send is not marked as told');
    deliverable = true;
    await minute(2); // well inside the 10-minute retry window
    assert.equal(sent.length, 1, 'not retried yet');
    await minute(9); // past it
    assert.equal(sent.length, 2, 'retried once the window has passed');
    assert.equal(h.store.wasAdvised(idOf('a'), USER_A.discordId), true);
  });

  it('sends nothing at all, and marks nothing, for a job with no advisory', async () => {
    feed.flights = [flight({ etaMinutes: 60 })]; // inside the window
    await advisor.run();
    assert.equal(sent.length, 0);
  });

  it('is only computed and logged, never sent, when no `send` is wired up', async () => {
    const logOnly = new FlightAdvisor({ store: h.store, feed, now: () => h.clock.now });
    feed.flights = [flight({ etaMinutes: 400 })];
    await logOnly.run();
    assert.ok(logOnly.forJob(idOf('a')), 'the advisory itself is still there');
    assert.equal(h.store.wasAdvised(idOf('a'), USER_A.discordId), false);
  });
});

/* ------------------------------------------------------------------ the pilot's own filed plan, as a wind source */

describe('FlightAdvisor: a leg holder\'s own SimBrief plan as a forecast wind source', () => {
  let h: Harness;
  let feed: FakeFeed;
  let simbrief: FakeSimbrief;
  let advisor: FlightAdvisor;
  const pid = () => h.panel.id;
  const idOf = (key: string) => h.store.listOpenJobViews(pid()).find((v) => v.job.sourceKey === key)!.job.id;

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    feed = new FakeFeed();
    simbrief = new FakeSimbrief();
    advisor = new FlightAdvisor({ store: h.store, feed, simbrief, now: () => h.clock.now });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: NOW, deadline: NOW + 2 * HOUR })]);
    h.jobs.reserve(idOf('a'), [1], USER_A);
  });
  afterEach(async () => {
    await h.close();
  });

  it('uses the forecast wind from a plan the holder filed for this very leg', async () => {
    h.store.setPilotId(USER_A.discordId, 1, NOW);
    h.store.setSimbriefId(USER_A.discordId, 54321, NOW);
    simbrief.ofps.set(54321, egllEgkkOfp());
    feed.flights = [flight({ etaMinutes: 400, altitudeFt: 35000 })];
    await advisor.run();
    const advisory = advisor.forJob(idOf('a')) as Advisory;
    assert.equal(advisory.forecastWindComponentKt, 20);
    assert.deepEqual(simbrief.calls, [54321]);
  });

  it('ignores a plan filed for a different route, falling back to the implied wind', async () => {
    h.store.setPilotId(USER_A.discordId, 1, NOW);
    h.store.setSimbriefId(USER_A.discordId, 54321, NOW);
    simbrief.ofps.set(54321, { ...egllEgkkOfp(), destinationIcao: 'EGCC' });
    feed.flights = [flight({ etaMinutes: 400, altitudeFt: 35000 })];
    await advisor.run();
    const advisory = advisor.forJob(idOf('a')) as Advisory;
    assert.equal(advisory.forecastWindComponentKt, null);
  });

  it('uses the forecast wind from a plan filed by a pilot named in the sheet who never reserved the leg', async () => {
    h.jobs.release(idOf('a'), USER_A.discordId, [1]);
    h.store.setLegSheetHolder(idOf('a'), 1, 'Falcon');
    h.store.setPilotName(USER_A.discordId, 'Falcon', NOW);
    h.store.setPilotId(USER_A.discordId, 1, NOW);
    h.store.setSimbriefId(USER_A.discordId, 54321, NOW);
    simbrief.ofps.set(54321, egllEgkkOfp());
    feed.flights = [flight({ etaMinutes: 400, altitudeFt: 35000 })];
    await advisor.run();
    const advisory = advisor.forJob(idOf('a')) as Advisory;
    assert.equal(advisory.forecastWindComponentKt, 20);
  });

  it('does nothing when the holder has not given a SimBrief ID', async () => {
    feed.flights = [flight({ etaMinutes: 400, altitudeFt: 35000 })];
    await advisor.run();
    assert.equal((advisor.forJob(idOf('a')) as Advisory).forecastWindComponentKt, null);
    assert.deepEqual(simbrief.calls, []);
  });

  it('does nothing when the flight\'s own altitude is not known yet, even with an ID and a matching plan', async () => {
    h.store.setPilotId(USER_A.discordId, 1, NOW);
    h.store.setSimbriefId(USER_A.discordId, 54321, NOW);
    simbrief.ofps.set(54321, egllEgkkOfp());
    feed.flights = [flight({ etaMinutes: 400, altitudeFt: null })];
    await advisor.run();
    assert.equal((advisor.forJob(idOf('a')) as Advisory).forecastWindComponentKt, null);
  });

  it('is null throughout, same as before this was wired up, when no `simbrief` dependency is given at all', async () => {
    const noSimbrief = new FlightAdvisor({ store: h.store, feed, now: () => h.clock.now });
    h.store.setPilotId(USER_A.discordId, 1, NOW);
    h.store.setSimbriefId(USER_A.discordId, 54321, NOW);
    feed.flights = [flight({ etaMinutes: 400, altitudeFt: 35000 })];
    await noSimbrief.run();
    assert.equal((noSimbrief.forJob(idOf('a')) as Advisory).forecastWindComponentKt, null);
  });

  it('mentions the forecast, and its own provenance, in the DM text', async () => {
    h.store.setPilotId(USER_A.discordId, 1, NOW);
    h.store.setSimbriefId(USER_A.discordId, 54321, NOW);
    simbrief.ofps.set(54321, egllEgkkOfp());
    const sent: Array<{ to: string; content: string }> = [];
    const withSend = new FlightAdvisor({
      store: h.store, feed, simbrief, now: () => h.clock.now,
      send: async (to, content) => {
        sent.push({ to, content });
        return true;
      },
    });
    feed.flights = [flight({ etaMinutes: 400, altitudeFt: 35000 })];
    await withSend.run();
    assert.match(sent[0]!.content, /Your own filed flight plan forecasts a 20 kt tailwind component/);
  });
});

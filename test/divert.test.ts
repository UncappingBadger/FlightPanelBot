import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FlownFlight } from '../src/db/store.js';
import type { LogFlight } from '../src/aeroconomy/account.js';
import type { FsHubFlight } from '../src/fshub/client.js';
import { parseDivertAirports } from '../src/discord/divertOverride.js';
import { autoCompletedMessage, completedCard, completedLine } from '../src/discord/ui.js';
import { AutoCompleter } from '../src/services/autoComplete.js';
import { compareDeductions, compareProfits, pairRows, payoutOf, planPay } from '../src/services/airlineProfits.js';
import { divertChains, MAX_DIVERT_FLIGHTS, MAX_DIVERT_GAP_MS, type Hop } from '../src/services/divert.js';
import { divertChain, divertedVia, flightIdsOf } from '../src/services/flightMatch.js';
import { pilotPay } from '../src/services/pilotPay.js';
import { safetyPolicyOf } from '../src/services/safetyPay.js';
import type { SheetFlight } from '../src/services/contributions.js';
import { HOUR, T0, USER_A, USER_B, makeHarness, sj, type Harness } from './helpers.js';
import { FakeFsHub, FakeUser, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';

/* Everything below is made up. The pilots, airlines and flights are not real. */

const AIRLINE_ID = 8123;
const NOW = T0 + 6 * HOUR;

/* ------------------------------------------------------------------ the rule */

const hop = (f: FlownFlight): Hop => ({ id: f.flightId, dep: f.dep, arr: f.arr, landedAt: f.arrivedAt, tookOffAt: f.departedAt });
let next = 100;
/** One FsHub flight, landing at `at` hours after T0 and taking off `flightHours` earlier. */
const fl = (dep: string, arr: string, at: number, over: Partial<FlownFlight> = {}): FlownFlight => ({
  flightId: ++next,
  pilotId: 1001,
  pilotName: 'Alice Pilot',
  dep,
  arr,
  departedAt: T0 + (at - 2) * HOUR,
  arrivedAt: T0 + at * HOUR,
  aircraftIcao: 'A359',
  aircraftName: 'Airbus A350-900',
  scheduleStatus: null,
  ...over,
});
const route = (chain: FlownFlight[] | null) => (chain ? chain.map((f) => `${f.dep}-${f.arr}`).join(' ') : null);

describe('flights that join up into one diverted flight', () => {
  it('joins the flight to the airport it diverted to and the flight on from there', () => {
    const chain = divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 9)], 'KORD', 'VHHH');
    assert.equal(route(chain), 'KORD-RJTT RJTT-VHHH');
  });

  it('is not a diversion when one flight went the whole way: that is matched as it always was', () => {
    assert.equal(divertChain([fl('KORD', 'VHHH', 12)], 'KORD', 'VHHH'), null);
    assert.equal(divertChain([fl('KORD', 'VHHH', 12), fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 9)], 'KORD', 'VHHH')!.length, 2, 'a chain is still found beside a whole-way flight; the caller takes the whole-way flight first');
  });

  it('joins three flights, and no more than three', () => {
    assert.equal(MAX_DIVERT_FLIGHTS, 3);
    assert.equal(route(divertChain([fl('KORD', 'PANC', 3), fl('PANC', 'RJTT', 8), fl('RJTT', 'VHHH', 14)], 'KORD', 'VHHH')), 'KORD-PANC PANC-RJTT RJTT-VHHH');
    assert.equal(divertChain([fl('KORD', 'PANC', 3), fl('PANC', 'RJAA', 8), fl('RJAA', 'RJTT', 14), fl('RJTT', 'VHHH', 20)], 'KORD', 'VHHH'), null, 'four flights are not one flight');
  });

  it('needs the first to leave the scheduled departure and the last to land at the scheduled destination', () => {
    assert.equal(divertChain([fl('EGLL', 'RJTT', 3), fl('RJTT', 'VHHH', 9)], 'KORD', 'VHHH'), null, 'it did not start at KORD');
    assert.equal(divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'RJAA', 9)], 'KORD', 'VHHH'), null, 'it did not end at VHHH');
    assert.equal(divertChain([fl('KORD', 'RJTT', 3), fl('RJAA', 'VHHH', 9)], 'KORD', 'VHHH'), null, 'the second left from somewhere the first did not land');
  });

  it('needs each flight to leave after the one before landed', () => {
    assert.equal(divertChain([fl('KORD', 'RJTT', 9), fl('RJTT', 'VHHH', 6)], 'KORD', 'VHHH'), null, 'the second landed before the first');
    assert.equal(divertChain([fl('KORD', 'RJTT', 9), fl('RJTT', 'VHHH', 10, { departedAt: T0 + 5 * HOUR })], 'KORD', 'VHHH'), null, 'it took off before the first had landed');
    assert.equal(route(divertChain([fl('KORD', 'RJTT', 9), fl('RJTT', 'VHHH', 12, { departedAt: T0 + 9 * HOUR - 60_000 })], 'KORD', 'VHHH')), 'KORD-RJTT RJTT-VHHH', 'a clock a minute out does not matter');
  });

  it('allows a stop of up to three days and no longer', () => {
    assert.equal(MAX_DIVERT_GAP_MS, 72 * HOUR);
    assert.notEqual(divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 3 + 72)], 'KORD', 'VHHH'), null);
    assert.equal(divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 3 + 72.5)], 'KORD', 'VHHH'), null);
  });

  it('wants one type of aircraft, when each flight names one', () => {
    assert.equal(divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 9, { aircraftIcao: 'B77W' })], 'KORD', 'VHHH'), null);
    assert.notEqual(divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 9, { aircraftIcao: null })], 'KORD', 'VHHH'), null, 'a flight that names none is not held against it');
  });

  it('never goes through an airport twice, or leaves from the destination', () => {
    assert.equal(divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'KORD', 8), fl('KORD', 'VHHH', 14)], 'KORD', 'VHHH'), null, 'back to where it started is not a diversion');
    assert.equal(divertChain([fl('KORD', 'VHHH', 3), fl('VHHH', 'VHHH', 8)], 'KORD', 'VHHH'), null);
    assert.equal(divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'RJTT', 6), fl('RJTT', 'VHHH', 9)], 'KORD', 'VHHH')!.length, 2, 'a circuit at the airport is not a leg of it');
  });

  it('takes the flights that landed closest before the next one, and the chain that finished last', () => {
    const early = fl('KORD', 'RJTT', 2);
    const late = fl('KORD', 'RJTT', 20);
    const onward = fl('RJTT', 'VHHH', 26);
    assert.deepEqual(divertChain([early, late, onward], 'KORD', 'VHHH')!.map((f) => f.flightId), [late.flightId, onward.flightId]);
    const first = fl('KORD', 'RJTT', 2);
    const firstOn = fl('RJTT', 'VHHH', 8);
    const second = fl('KORD', 'RJTT', 30);
    const secondOn = fl('RJTT', 'VHHH', 36);
    assert.deepEqual(divertChain([first, firstOn, second, secondOn], 'KORD', 'VHHH')!.map((f) => f.flightId), [second.flightId, secondOn.flightId]);
  });

  it('gives every chain, one for each flight that could finish it, newest first', () => {
    const a = fl('KORD', 'RJTT', 2);
    const aOn = fl('RJTT', 'VHHH', 8);
    const b = fl('KORD', 'RJTT', 30);
    const bOn = fl('RJTT', 'VHHH', 36);
    const chains = divertChains([a, aOn, b, bOn], hop, 'KORD', 'VHHH');
    assert.deepEqual(chains.map((c) => c.map((f) => f.flightId)), [[b.flightId, bOn.flightId], [a.flightId, aOn.flightId]]);
    assert.deepEqual(divertChains([a, aOn, b, bOn], hop, 'KORD', 'VHHH', () => true, (last) => last.flightId === aOn.flightId).map((c) => c.length), [2], 'a last flight the caller refuses is skipped');
    assert.deepEqual(divertChains([a, aOn], hop, 'KORD', 'KORD'), []);
    assert.deepEqual(divertChains([a, aOn], hop, '', 'VHHH'), []);
  });

  it('says every FsHub flight of a diverted leg, and where it landed on the way', () => {
    const [first, last] = divertChain([fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 9)], 'KORD', 'VHHH')! as [FlownFlight, FlownFlight];
    const done = { ...last, via: [first] };
    assert.deepEqual(flightIdsOf(done), [first.flightId, last.flightId]);
    assert.deepEqual(divertedVia(done), ['RJTT']);
    assert.deepEqual(flightIdsOf(last), [last.flightId]);
    assert.deepEqual(divertedVia(last), []);
  });
});

/* ------------------------------------------------------------------ the pay of more than one hard landing */

describe('the pay after more than one hard landing', () => {
  const t1 = { tier: 'tier1' as const, minimumLoss: 0, share: 8 };
  const t2 = { tier: 'tier2' as const, minimumLoss: 0, share: 5 };

  it('is what it always was for one landing, alone or in a list of one', () => {
    for (const profit of [100_000, 20_000, 5_000]) {
      assert.deepEqual(pilotPay(profit, null, [t1]), pilotPay(profit, null, t1));
      assert.deepEqual(pilotPay(profit, null, [t2]), pilotPay(profit, null, t2));
    }
    assert.equal(pilotPay(100_000, null, t1)!.amount, 8000);
    assert.equal(pilotPay(100_000, null, [t1])!.safety!.cuts, undefined, 'one landing says nothing about cuts added');
  });

  it('takes the cuts off together: what each landing alone would take off, added up', () => {
    // $100,000: the usual pay is $15,000. One Tier 1 landing pays $8,000 (takes off $7,000); two take off $14,000, which leaves $1,000, under the $2,000 minimum.
    const two = pilotPay(100_000, null, [t1, t1])!;
    assert.deepEqual([two.amount, two.basis, two.safety!.normal, two.safety!.cuts, two.safety!.byMinimum], [2000, 'safety', 15_000, 2, true]);
    // A bigger profit: $400,000, usual pay $60,000. Tier 1 alone pays $32,000 (takes off $28,000); a Tier 2 alone pays $20,000 (takes off $40,000).
    assert.equal(pilotPay(400_000, null, [t1])!.amount, 32_000);
    assert.equal(pilotPay(400_000, null, [t1, t1])!.amount, 4_000, '$60,000 less $28,000 and $28,000');
    assert.equal(pilotPay(400_000, null, [t1, t2])!.amount, 2_000, '$60,000 less $28,000 and $40,000 is below the minimum');
    assert.equal(pilotPay(1_000_000, null, [t1, t2])!.amount, 2_000, '$150,000 less $70,000 and $100,000 is below the minimum');
  });

  it('keeps more than the minimum when the cuts do not use it up', () => {
    // $1,000,000: usual pay $150,000; Tier 1 alone takes off $70,000, so two of them leave $10,000.
    assert.equal(pilotPay(1_000_000, null, [t1, t1])!.amount, 10_000);
    assert.equal(pilotPay(1_000_000, null, [t1, t1])!.safety!.byMinimum, false);
  });

  it('adds up what is lost of the minimum, to all of it at the most', () => {
    const lose = (n: number) => ({ tier: 'tier1' as const, minimumLoss: n, share: 8 });
    assert.equal(pilotPay(100_000, null, [lose(25), lose(25)])!.amount, 1000, 'the minimum less 50%');
    assert.equal(pilotPay(100_000, null, [lose(25), lose(25)])!.safety!.minimumLoss, 50);
    assert.equal(pilotPay(100_000, null, [lose(60), lose(60)])!.amount, 1000, 'all of the minimum is gone, and what the share leaves is paid');
    assert.equal(pilotPay(100_000, null, [lose(60), lose(60)])!.safety!.minimumLoss, 100);
  });

  it('names the hardest landing and the smallest share', () => {
    const s = pilotPay(400_000, null, [t1, t2])!.safety!;
    assert.deepEqual([s.tier, s.share], ['tier2', 5]);
    assert.equal(pilotPay(400_000, null, [t2, t1])!.safety!.tier, 'tier2');
  });

  it('takes each landing\'s lost minimum off the distance pay of a flight that lost money', () => {
    const lose = (n: number) => ({ tier: 'tier1' as const, minimumLoss: n, share: 8 });
    assert.equal(pilotPay(-5000, 1502, [lose(10)])!.amount, 3600);
    assert.equal(pilotPay(-5000, 1502, [lose(10), lose(20)])!.amount, 2800);
  });

  it('is the usual pay with no landing to pay for', () => {
    assert.deepEqual(pilotPay(100_000, null, []), pilotPay(100_000, null, null));
    assert.deepEqual(pilotPay(100_000, null, undefined), pilotPay(100_000, null));
  });
});

/* ------------------------------------------------------------------ completing a diverted flight */

describe('completing a diverted flight from FsHub', () => {
  let h: Harness;
  let d: DiscordHarness;
  let fshub: FakeFsHub;
  let ac: AutoCompleter;
  let alice: FakeUser;
  let pid: number;
  let fid: number;

  const windowed = (key: string, chain: string) => sj(key, chain, { availableFrom: T0, deadline: T0 + 12 * HOUR, aircraft: 'A359' });
  /** An FsHub flight (Alice, FsHub 1001, an A350) that landed `at` hours after T0. */
  const flown = (dep: string, arr: string, at: number, over: Partial<FsHubFlight> = {}): FsHubFlight => {
    const f: FsHubFlight = {
      id: ++fid,
      pilotId: 1001,
      pilotName: 'Alice Pilot',
      dep,
      arr,
      departedAt: T0 + (at - 2) * HOUR,
      arrivedAt: T0 + at * HOUR,
      aircraftIcao: 'A359',
      aircraftName: 'Airbus A350-900',
      scheduleStatus: 'ON-TIME',
      ...over,
    };
    fshub.flights.set(AIRLINE_ID, [...(fshub.flights.get(AIRLINE_ID) ?? []), f]);
    return f;
  };
  const jobId = (key: string) => h.store.listJobs(pid).find((j) => j.sourceKey === key)!.id;
  const job = (key: string) => h.store.getJob(jobId(key))!;
  const hold = (key: string, legs = [1]) => h.jobs.reserve(jobId(key), legs, { discordId: alice.id, username: alice.username });
  const panel = () => h.store.getPanel(pid)!;

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    fshub = new FakeFsHub();
    fid = 4_900_000;
    d = makeDiscordHarness(h, { fshub });
    ac = d.ctx.autoComplete!;
    alice = d.client.user(new FakeUser(USER_A.discordId, USER_A.username));
    pid = h.panel.id;
    h.store.updatePanel(pid, { fshubAirlineId: AIRLINE_ID, fshubAirlineName: 'Test Air' });
    h.jobs.sync(pid, [windowed('d', 'KORD-VHHH')]);
    await d.panels.refresh(pid);
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  it('completes a flight FsHub shows as two flights that join up, and says where it diverted', async () => {
    hold('d');
    const first = flown('KORD', 'RJTT', 3);
    const second = flown('RJTT', 'VHHH', 5);
    const r = await ac.runPanel(panel());
    assert.equal(r.completed.length, 1);
    const j = job('d');
    assert.deepEqual([j.status, j.completedBy, j.completedVia], ['expired', alice.id, 'fshub']);
    assert.deepEqual([...h.store.listFshubUsed(pid).keys()].sort((x, y) => x - y), [first.id, second.id], 'both flights are noted as this flight\'s, so neither completes another');
    const done = r.completed[0]!;
    assert.deepEqual(flightIdsOf(done.flights.get(1)!), [first.id, second.id]);
    assert.match(autoCompletedMessage(r.completed), /diverted via RJTT/);
  });

  it('is not completed by the first flight alone, or by a second flight by another pilot', async () => {
    hold('d');
    flown('KORD', 'RJTT', 3);
    assert.equal((await ac.runPanel(panel())).completed.length, 0, 'it has not reached VHHH');
    flown('RJTT', 'VHHH', 5, { pilotId: 1002, pilotName: 'Bob Pilot' });
    h.clock.now = NOW + 2 * 60_000;
    assert.equal((await ac.runPanel(panel())).completed.length, 0, 'another pilot flew the rest');
    assert.equal(job('d').completedAt, null);
  });

  it('does not complete a flight for its holder with another pilot\'s landings', async () => {
    const bob = d.client.user(new FakeUser(USER_B.discordId, USER_B.username));
    h.jobs.reserve(jobId('d'), [1], { discordId: bob.id, username: bob.username });
    flown('KORD', 'RJTT', 3);
    flown('RJTT', 'VHHH', 5);
    const r = await ac.runPanel(panel());
    assert.equal(r.completed.length, 0, 'the flights are Alice\'s, and the flight is Bob\'s');
    assert.equal(job('d').completedAt, null);
  });

  it('still completes a flight flown as listed, and never uses a diversion where one flight went the whole way', async () => {
    hold('d');
    const whole = flown('KORD', 'VHHH', 5);
    flown('KORD', 'RJTT', 1);
    flown('RJTT', 'VHHH', 3);
    const r = await ac.runPanel(panel());
    assert.deepEqual([...r.completed[0]!.flights.values()].map((f) => f.flightId), [whole.id]);
    assert.equal(r.completed[0]!.flights.get(1)!.via, undefined);
  });

  it('never takes a landing from a flight that was flown as it was listed', async () => {
    h.jobs.sync(pid, [windowed('d', 'KORD-VHHH'), windowed('a', 'KORD-RJTT'), windowed('b', 'RJTT-VHHH')]);
    await d.panels.refresh(pid);
    hold('d');
    hold('a');
    hold('b');
    flown('KORD', 'RJTT', 3);
    flown('RJTT', 'VHHH', 5);
    const r = await ac.runPanel(panel());
    assert.deepEqual(r.completed.map((c) => c.view.job.sourceKey).sort(), ['a', 'b'], 'each of the two flights completes the flight it was');
    assert.equal(job('d').completedAt, null);
  });

  it('does not join flights in different types of aircraft', async () => {
    hold('d');
    flown('KORD', 'RJTT', 3);
    flown('RJTT', 'VHHH', 5, { aircraftIcao: 'B77W' });
    assert.equal((await ac.runPanel(panel())).completed.length, 0);
  });

  it('needs the last landing inside the flight\'s window', async () => {
    hold('d');
    flown('KORD', 'RJTT', 3);
    flown('RJTT', 'VHHH', 20);
    h.clock.now = T0 + 21 * HOUR;
    const r = await ac.runPanel(panel());
    assert.equal(r.completed.length, 0, 'it landed after the flight was due, by more than the grace');
  });

  it('completes the legs of a flight with several, one of them diverted', async () => {
    h.jobs.sync(pid, [windowed('m', 'EGLL-KORD-VHHH')]);
    await d.panels.refresh(pid);
    hold('m', [1, 2]);
    flown('EGLL', 'KORD', 1);
    assert.equal((await ac.runPanel(panel())).completed.length, 0, 'one leg of two is not enough');
    flown('KORD', 'RJTT', 3);
    flown('RJTT', 'VHHH', 5);
    h.clock.now = NOW + 2 * 60_000;
    const r = await ac.runPanel(panel());
    assert.equal(r.completed.length, 1);
    assert.deepEqual(flightIdsOf(r.completed[0]!.flights.get(2)!).length, 2);
    assert.equal(r.completed[0]!.flights.get(1)!.via, undefined);
  });
});

/* ------------------------------------------------------------------ the profit of a diverted flight */

const D12 = Date.UTC(2026, 10, 12);
const row = (over: Partial<SheetFlight> = {}): SheetFlight => ({
  row: 3,
  route: 'KORD → VHHH',
  sourceKey: 'KORD-VHHH@2026-11-12',
  flightNumber: null,
  day: D12,
  pilot: 'Alex Smith',
  completed: true,
  profit: null,
  profitRaw: '',
  payRaw: '',
  ...over,
});
let entry = 0;
const lf = (dep: string, arr: string, at: number, over: Partial<LogFlight> = {}): LogFlight => ({
  entryId: ++entry,
  flightId: 5000 + entry,
  callsign: 'TST101',
  dep,
  arr,
  pilotId: 7001,
  pilotName: 'Alex Smith',
  profit: 0,
  landedAt: D12 + at * HOUR,
  distanceNm: null,
  ...over,
});

describe('pairing a diverted flight with its logbook flights', () => {
  it('pairs the row with the flights that join up, the last one as the flight and the others as the way', () => {
    const a = lf('KORD', 'RJTT', 10);
    const b = lf('RJTT', 'VHHH', 20);
    const got = pairRows([row()], [a, b]);
    assert.equal(got.pairs.length, 1);
    assert.equal(got.pairs[0]!.flight, b);
    assert.deepEqual(got.pairs[0]!.via, [a]);
    assert.deepEqual([got.unmatched.length, got.ambiguous.length], [0, 0]);
  });

  it('wants one callsign, one pilot, and the pilot the sheet names', () => {
    const a = lf('KORD', 'RJTT', 10);
    assert.equal(pairRows([row()], [a, lf('RJTT', 'VHHH', 20, { callsign: 'TST202' })]).pairs.length, 0, 'another callsign');
    assert.equal(pairRows([row()], [a, lf('RJTT', 'VHHH', 20, { pilotId: 7002, pilotName: 'Sam Jones' })]).pairs.length, 0, 'another pilot');
    const other = [lf('KORD', 'RJTT', 10, { pilotId: 7002, pilotName: 'Sam Jones' }), lf('RJTT', 'VHHH', 20, { pilotId: 7002, pilotName: 'Sam Jones' })];
    assert.equal(pairRows([row()], other).pairs.length, 0, 'the sheet names Alex, and Sam flew it');
    assert.equal(pairRows([row({ pilot: '' })], [a, lf('RJTT', 'VHHH', 20)]).pairs.length, 0, 'a row with no pilot is not guessed at');
  });

  it('leaves a row that is not about two airports, and a flight that was flown whole, alone', () => {
    const a = lf('KORD', 'RJTT', 10);
    const b = lf('RJTT', 'VHHH', 20);
    assert.equal(pairRows([row({ route: 'KORD → RJTT → VHHH' })], [a, b]).pairs.length, 0);
    const whole = lf('KORD', 'VHHH', 15);
    const got = pairRows([row()], [whole, a, b]);
    assert.deepEqual(got.pairs.map((p) => [p.flight, p.via]), [[whole, undefined]], 'the flight that went the whole way is the row\'s');
  });

  it('uses only the flights no other row took, and gives each flight to one row', () => {
    const a = lf('KORD', 'RJTT', 10);
    const b = lf('RJTT', 'VHHH', 20);
    const got = pairRows([row({ row: 3 }), row({ row: 4, sourceKey: 'again' })], [a, b]);
    assert.equal(got.pairs.length, 0, 'two rows for one diversion: neither is guessed');
    assert.equal(got.ambiguous.length, 2);
    const direct = pairRows([row({ row: 3, route: 'KORD → RJTT' }), row({ row: 4, sourceKey: 'other', route: 'RJTT → VHHH' }), row({ row: 5, sourceKey: 'third' })], [a, b]);
    assert.deepEqual(direct.pairs.map((p) => p.row.row), [3, 4], 'each leg listed on its own keeps its flight; the diversion row finds nothing left');
    assert.deepEqual(direct.unmatched.map((r) => r.row), [5]);
  });

  it('wants the last landing inside the row\'s day, like any other flight', () => {
    assert.equal(pairRows([row()], [lf('KORD', 'RJTT', 10), lf('RJTT', 'VHHH', 20 + 30)]).pairs.length, 0);
    assert.equal(pairRows([row()], [lf('KORD', 'RJTT', -20), lf('RJTT', 'VHHH', -10)]).pairs.length, 0);
  });
});

describe('what a diverted flight made', () => {
  it('is what its manifest paid, from whichever flight names it, and the sum when both do', () => {
    assert.equal(payoutOf([lf('KORD', 'RJTT', 10, { payment: 63_000.4 }), lf('RJTT', 'VHHH', 20)]), 63_000.4);
    assert.equal(payoutOf([lf('KORD', 'RJTT', 10), lf('RJTT', 'VHHH', 20, { payment: 50_000 })]), 50_000);
    assert.equal(payoutOf([lf('KORD', 'RJTT', 10, { payment: 30_000.25 }), lf('RJTT', 'VHHH', 20, { payment: 20_000.5 })]), 50_000.75);
    assert.equal(payoutOf([lf('KORD', 'RJTT', 10), lf('RJTT', 'VHHH', 20)]), null);
    assert.equal(payoutOf([lf('KORD', 'RJTT', 10, { payment: 0 })]), null);
  });

  it('fills Profit Made with the payout rounded up, and the pay at the usual rate, never the profits of the legs added', () => {
    const logbook = [lf('KORD', 'RJTT', 10, { profit: -45_000, payment: 120_000.2 }), lf('RJTT', 'VHHH', 20, { profit: 30_000 })];
    const r = compareProfits([row()], logbook, 'TST');
    const [fill] = r.fills;
    assert.deepEqual([r.matched, r.fills.length, fill!.value, fill!.exact, fill!.via, fill!.pay], [1, 1, 120_001, 120_000.2, ['RJTT'], 18_001]);
    assert.equal(fill!.payPlan.basis, 'share');
    assert.equal(fill!.payPlan.cell, 'empty');
    assert.equal(fill!.callsign, 'TST101');
  });

  it('leaves a diverted flight alone when no logbook flight names a payout, and says so', () => {
    const r = compareProfits([row()], [lf('KORD', 'RJTT', 10, { profit: -45_000 }), lf('RJTT', 'VHHH', 20, { profit: 30_000 })], 'TST');
    assert.deepEqual([r.fills.length, r.noPayout, r.matched], [0, 1, 1]);
  });

  it('compares a profit that is already in the sheet with the payout, and reports a difference', () => {
    const logbook = [lf('KORD', 'RJTT', 10, { payment: 120_000 }), lf('RJTT', 'VHHH', 20)];
    assert.equal(compareProfits([row({ profit: 120_000, profitRaw: '$120,000' })], logbook, 'TST').agree, 1);
    const diff = compareProfits([row({ profit: 80_000, profitRaw: '$80,000' })], logbook, 'TST');
    assert.deepEqual(diff.different.map((d) => [d.sheet, d.aeroconomy]), [[80_000, 120_000]]);
  });

  it('is unchanged for a flight flown as listed: its profit, not a payout', () => {
    const r = compareProfits([row({ route: 'KORD → RJTT' })], [lf('KORD', 'RJTT', 10, { profit: 54_203.58, payment: 99_999 })], 'TST');
    assert.deepEqual([r.fills[0]!.value, r.fills[0]!.via, r.noPayout], [54_204, undefined, 0]);
  });
});

/* ------------------------------------------------------------------ the safety pay of a diverted flight */

describe('landing safety on a diverted flight', () => {
  const policy = (loss = 0) => safetyPolicyOf({ safetyPaySince: 1, safetyLossTier1: loss, safetyLossTier2: loss, safetyShareTier1: 8, safetyShareTier2: 5, safetyWarnFpm: 400, safetyTier1Fpm: 500, safetyTier2Fpm: 600 })!;
  /** The first leg (flight 1) landed at the diversion airport and the second (flight 2) at the destination. */
  const logbook = () => [lf('KORD', 'RJTT', 10, { flightId: 1, payment: 400_000 }), lf('RJTT', 'VHHH', 20, { flightId: 2 })];
  const rate = (a: number | null, b: number | null) => new Map<number, number | null>([[1, a], [2, b]]);
  const run = (landing: Map<number, number | null>, extra: Record<string, unknown> = {}, sheet: SheetFlight = row()) => compareProfits([sheet], logbook(), 'TST', new Map(), new Set(), { policy: policy(), landing, ...extra });

  it('asks FsHub about every landing of the flight', () => {
    const r = compareProfits([row()], logbook(), 'TST', new Map(), new Set(), { policy: policy(), landing: new Map() });
    assert.deepEqual(r.needFacts.sort(), [1, 2]);
    assert.equal(r.waiting, 1, 'and waits for the answer, profit and pay together');
    assert.equal(r.fills.length, 0);
  });

  it('cuts the pay by both hard landings together: the cuts are added and taken off once', () => {
    const r = run(rate(-520, -530));
    const f = r.fills[0]!;
    // $400,000: the usual pay is $60,000; each Tier 1 landing alone takes off $28,000; the two leave $4,000.
    assert.deepEqual([f.value, f.pay, f.payPlan.basis], [400_000, 4000, 'safety']);
    assert.deepEqual(f.payPlan.safety!.landings, [{ tier: 'tier1', fpm: 520 }, { tier: 'tier1', fpm: 530 }]);
    assert.equal(f.payPlan.safety!.fpm, 530, 'the harder landing is the one named');
  });

  it('counts a hard landing at the diversion airport alone, and one at the destination alone', () => {
    assert.deepEqual([run(rate(-520, -200)).fills[0]!.pay, run(rate(-200, -520)).fills[0]!.pay], [32_000, 32_000]);
    assert.equal(run(rate(-200, -250)).fills[0]!.pay, 60_000, 'no hard landing, no cut');
    assert.equal(run(rate(-200, -250)).fills[0]!.payPlan.safety, undefined);
  });

  it('counts a Tier 2 and a Tier 1 together', () => {
    const f = run(rate(-650, -520)).fills[0]!;
    assert.equal(f.pay, 2000, '$60,000 less $40,000 and $28,000 is under the minimum');
    assert.equal(f.payPlan.safety!.tier, 'tier2');
  });

  it('writes the total the cuts took off as the deduction', () => {
    const f = run(rate(-520, -520), { deductions: true }, row({ deductionRaw: '' })).fills[0]!;
    assert.equal(f.pay, 4000);
    assert.equal(f.deduction, 56_000, '$60,000 less $4,000');
    assert.equal(f.deductionCell, 'empty');
    assert.equal(run(rate(-520, -520), { deductions: true }).fills[0]!.deductionCell, 'missing', 'a sheet with no Safety Deductions column says so instead');
  });

  it('with the setting off judges only the landing at the destination', () => {
    assert.equal(run(rate(-520, -200), { divertLandings: false }).fills[0]!.pay, 60_000, 'the diversion landing does not count');
    assert.equal(run(rate(-200, -520), { divertLandings: false }).fills[0]!.pay, 32_000);
    assert.equal(run(rate(-520, -520), { divertLandings: false }).fills[0]!.pay, 32_000, 'one fine, not two');
    const asked = compareProfits([row()], logbook(), 'TST', new Map(), new Set(), { policy: policy(), landing: new Map(), divertLandings: false });
    assert.deepEqual(asked.needFacts, [2], 'FsHub is not even asked about the diversion landing');
  });

  it('leaves the flight alone, for the managers, when any landing\'s rate cannot be trusted', () => {
    const none = run(rate(null, -520));
    assert.deepEqual([none.fills.length, none.held!.map((x) => [x.reason, x.flightId])], [0, [['no-landing-rate', 1]]]);
    const odd = run(rate(-520, -9999));
    assert.deepEqual(odd.held!.map((x) => [x.reason, x.flightId, x.fpm]), [['landing-rate-not-believed', 2, 9999]]);
    const unsure = run(rate(-520, -520), { unsure: new Set([1]) });
    assert.deepEqual(unsure.held!.map((x) => [x.reason, x.flightId]), [['airline-flight-unsure', 1]]);
    const noId = compareProfits([row()], [lf('KORD', 'RJTT', 10, { flightId: null, payment: 400_000 }), lf('RJTT', 'VHHH', 20, { flightId: 2 })], 'TST', new Map(), new Set(), { policy: policy(), landing: rate(-100, -100) });
    assert.deepEqual(noId.held!.map((x) => x.reason), ['no-landing-rate']);
  });

  it('does not look at a diversion landing the setting leaves out, so its missing rate holds nothing', () => {
    const r = run(rate(null, -520), { divertLandings: false });
    assert.deepEqual([r.fills[0]!.pay, r.held!.length], [32_000, 0]);
  });

  it('only judges landings after safety pay was turned on', () => {
    const late = safetyPolicyOf({ safetyPaySince: D12 + 15 * HOUR, safetyLossTier1: 0, safetyLossTier2: 0, safetyShareTier1: 8, safetyShareTier2: 5, safetyWarnFpm: 400, safetyTier1Fpm: 500, safetyTier2Fpm: 600 })!;
    const r = compareProfits([row()], logbook(), 'TST', new Map(), new Set(), { policy: late, landing: rate(-520, -520) });
    assert.equal(r.fills[0]!.pay, 32_000, 'the first landing was before, so only the second counts');
    assert.deepEqual(r.needFacts, [2]);
  });

  it('plans the pay of a flight with one landing exactly as it did', () => {
    const fine = { tier: 'tier1' as const, fpm: 520, minimumLoss: 0, share: 8, limit: 500, aircraft: null };
    const a = planPay(400_000, row(), 1, null, new Map(), false, fine);
    const b = planPay(400_000, row(), 1, null, new Map(), false, [fine]);
    assert.deepEqual(a, b);
    assert.equal(a.safety!.landings, undefined);
  });
});

describe('missing deductions on a diverted flight', () => {
  const policy = safetyPolicyOf({ safetyPaySince: 1, safetyLossTier1: 0, safetyLossTier2: 0, safetyShareTier1: 8, safetyShareTier2: 5, safetyWarnFpm: 400, safetyTier1Fpm: 500, safetyTier2Fpm: 600 })!;
  const logbook = () => [lf('KORD', 'RJTT', 10, { flightId: 1 }), lf('RJTT', 'VHHH', 20, { flightId: 2 })];
  const paid = (pay: string) => row({ profit: 400_000, profitRaw: '$400,000', payRaw: pay, deductionRaw: '' });
  const landing = (a: number | null, b: number | null) => new Map<number, number | null>([[1, a], [2, b]]);

  it('adds up the cuts of both landings, and asks FsHub about both', () => {
    const asked = compareDeductions([paid('$4,000')], logbook(), 'TST', new Map(), new Map(), policy);
    assert.deepEqual([asked.needFacts, asked.waiting, asked.fills.length], [[1, 2], 1, 0]);
    const r = compareDeductions([paid('$4,000')], logbook(), 'TST', new Map(), landing(-520, -520), policy);
    assert.deepEqual(r.fills.map((f) => [f.row, f.pay, f.normal, f.deduction, f.tier]), [[3, 4000, 60_000, 56_000, 'tier1']]);
  });

  it('counts only the landing at the destination when the setting is off', () => {
    const r = compareDeductions([paid('$32,000')], logbook(), 'TST', new Map(), landing(-520, -520), policy, new Map(), 15, 2000, false);
    assert.deepEqual(r.fills.map((f) => f.deduction), [28_000]);
    const diff = compareDeductions([paid('$4,000')], logbook(), 'TST', new Map(), landing(-520, -520), policy, new Map(), 15, 2000, false);
    assert.deepEqual([diff.fills.length, diff.differs], [0, 1], 'a pay that is not what one fine gives is left alone');
  });

  it('says there is nothing to record when neither landing was hard, and counts a landing it has no rate for', () => {
    assert.equal(compareDeductions([paid('$60,000')], logbook(), 'TST', new Map(), landing(-100, -100), policy).uncut, 1);
    assert.equal(compareDeductions([paid('$60,000')], logbook(), 'TST', new Map(), landing(-100, null), policy).noRate, 1);
  });
});

describe('a manager completing a flight as a diversion', () => {
  let h: Harness;
  let pid: number;
  const KEY = 'm';
  const window = (over: Partial<Parameters<typeof sj>[2]> = {}, chain = 'KORD-VHHH') => sj(KEY, chain, { availableFrom: T0 - HOUR, deadline: T0 + 12 * HOUR, aircraft: 'A359', ...over });
  const jobId = () => h.store.listJobs(pid).find((j) => j.sourceKey === KEY)!.id;
  const holdAll = (chain = 'KORD-VHHH', who = USER_A) => {
    for (let n = 1; n < chain.split('-').length; n++) h.jobs.reserve(jobId(), [n], { discordId: who.discordId, username: who.username });
  };

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = NOW;
    pid = h.panel.id;
    h.jobs.sync(pid, [window()]);
  });
  afterEach(async () => {
    await h.close();
  });

  describe('which airports it takes', () => {
    it('reads one or two four-letter codes in any case, with spaces, commas or slashes between, and each once', () => {
      assert.deepEqual(parseDivertAirports('rjtt', 'VHHH'), ['RJTT']);
      assert.deepEqual(parseDivertAirports(' RJTT, rjaa ', 'VHHH'), ['RJTT', 'RJAA']);
      assert.deepEqual(parseDivertAirports('RJTT/RJAA', 'VHHH'), ['RJTT', 'RJAA']);
      assert.deepEqual(parseDivertAirports('RJTT RJTT', 'VHHH'), ['RJTT']);
    });

    it('refuses nothing, a name, three airports, and the airport the flight was to end at', () => {
      assert.throws(() => parseDivertAirports('  ', 'VHHH'), /Say which airport/);
      assert.throws(() => parseDivertAirports('Tokyo', 'VHHH'), /isn't an airport code/);
      assert.throws(() => parseDivertAirports('RJTT RJAA PANC', 'VHHH'), /at most 2 airports/);
      assert.throws(() => parseDivertAirports('rjtt vhhh', 'VHHH'), /VHHH is where the flight was to end/);
    });

    it('never puts what was typed into a message unchanged: a long or marked-up word is cut and made plain', () => {
      assert.throws(() => parseDivertAirports('*'.repeat(200), 'VHHH'), (e: Error) => e.message.length < 200 && !e.message.includes('*'.repeat(30)));
    });
  });

  describe('the flight', () => {
    it('completes a flight one pilot holds, pinned to the manager\'s word, with the airports kept', () => {
      holdAll();
      const view = h.jobs.completeDiverted(jobId(), ['RJTT']);
      assert.deepEqual([view.job.status, view.job.completedBy, view.job.completedVia, view.job.divertVia], ['expired', USER_A.discordId, 'manager', 'RJTT']);
      assert.equal(view.job.completedAt, NOW);
      assert.equal(h.store.listFshubUsed(pid).size, 0, 'no FsHub flight is noted as used');
      assert.equal(h.jobs.completed(pid).length, 1, 'it is listed with the completed flights');
      assert.ok(h.emitted.some((e) => e.type === 'changed' && e.panelId === pid));
    });

    it('completes a flight of several legs, and keeps both airports in order', () => {
      h.jobs.sync(pid, [window({}, 'KORD-PANC-VHHH')]);
      holdAll('KORD-PANC-VHHH');
      assert.equal(h.jobs.completeDiverted(jobId(), ['RJTT', 'RJAA']).job.divertVia, 'RJTT RJAA');
    });

    it('refuses a flight nobody holds, one held by two pilots, or one with a leg left open', () => {
      assert.throws(() => h.jobs.completeDiverted(jobId(), ['RJTT']), /not held by one pilot on every leg/);
      h.jobs.sync(pid, [window({}, 'KORD-PANC-VHHH')]);
      h.jobs.reserve(jobId(), [1], { discordId: USER_A.discordId, username: USER_A.username });
      assert.throws(() => h.jobs.completeDiverted(jobId(), ['RJTT']), /not held by one pilot on every leg/, 'leg 2 is open');
      h.jobs.reserve(jobId(), [2], { discordId: USER_B.discordId, username: USER_B.username });
      assert.throws(() => h.jobs.completeDiverted(jobId(), ['RJTT']), /not held by one pilot on every leg/, 'two pilots');
      assert.equal(h.store.getJob(jobId())!.completedAt, null);
    });

    it('refuses a flight that has not started, one with no airport, and one already completed', () => {
      h.jobs.sync(pid, [window({ availableFrom: NOW + HOUR })]);
      holdAll();
      assert.throws(() => h.jobs.completeDiverted(jobId(), ['RJTT']), /has not started yet/);
      h.jobs.sync(pid, [window()]);
      assert.throws(() => h.jobs.completeDiverted(jobId(), []), /Say which airport/);
      h.jobs.completeDiverted(jobId(), ['RJTT']);
      assert.throws(() => h.jobs.completeDiverted(jobId(), ['RJAA']), /no longer open/);
      assert.equal(h.store.getJob(jobId())!.divertVia, 'RJTT', 'the first answer stands');
    });

    it('can still be completed in the two days after its deadline, and not after', () => {
      holdAll();
      h.clock.now = T0 + 12 * HOUR + 47 * HOUR;
      h.jobs.sync(pid, [window()]);
      assert.equal(h.store.getJob(jobId())!.status, 'expired', 'the next read of the sheet has closed it');
      assert.equal(h.jobs.completeDiverted(jobId(), ['RJTT']).job.completedVia, 'manager');
    });

    it('is refused once the two days after its deadline are over', () => {
      holdAll();
      h.clock.now = T0 + 12 * HOUR + 49 * HOUR;
      h.jobs.sync(pid, [window()]);
      assert.throws(() => h.jobs.completeDiverted(jobId(), ['RJTT']), /no longer open/);
    });
  });

  describe('what happens to it afterwards', () => {
    const sheet = (completed?: boolean) => window(completed === undefined ? {} : { completed });

    it('is not undone by a schedule sheet that still shows the box empty, however long it has been', () => {
      holdAll();
      h.jobs.completeDiverted(jobId(), ['RJTT']);
      h.clock.now = NOW + 3 * HOUR;
      h.jobs.sync(pid, [sheet(false)]);
      const j = h.store.getJob(jobId())!;
      assert.deepEqual([j.status, j.completedBy, j.completedVia, j.divertVia], ['expired', USER_A.discordId, 'manager', 'RJTT']);
    });

    it('keeps the airports when the sheet is then ticked, or says nothing about completion', () => {
      holdAll();
      h.jobs.completeDiverted(jobId(), ['RJTT']);
      h.jobs.sync(pid, [sheet(true)]);
      h.jobs.sync(pid, [sheet()]);
      assert.deepEqual([h.store.getJob(jobId())!.completedVia, h.store.getJob(jobId())!.divertVia], ['manager', 'RJTT']);
    });

    it('a flight a pilot completed themselves is still given up by an empty box after a few minutes, as before', () => {
      holdAll();
      h.jobs.complete(jobId(), USER_A.discordId, null, []);
      h.clock.now = NOW + HOUR;
      h.jobs.sync(pid, [sheet(false)]);
      assert.equal(h.store.getJob(jobId())!.completedAt, null);
    });

    it('is shown on the completed card and in the list as a diversion a manager completed, and otherwise says nothing of it', () => {
      holdAll();
      const plain = JSON.stringify(completedCard(h.jobs.view(jobId())!).toJSON()) + completedLine(h.jobs.view(jobId())!);
      assert.doesNotMatch(plain, /diverted/);
      h.jobs.completeDiverted(jobId(), ['RJTT', 'RJAA']);
      const view = h.jobs.view(jobId())!;
      assert.match(JSON.stringify(completedCard(view).toJSON()), /diverted via RJTT, RJAA · completed by a manager/);
      assert.match(completedLine(view), /diverted via RJTT, RJAA \(completed by a manager\)/);
    });
  });
});

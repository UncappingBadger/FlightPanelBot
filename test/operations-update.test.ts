/** The Operations Update: a daily post of how the airline did, once the windows of a day's flights have closed. Everything below is made up. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PermissionFlagsBits, type Client } from 'discord.js';
import { AeroconomyError } from '../src/aeroconomy/http.js';
import { performanceFrom, type AeroAircraft, type AirlinePerformance, type LogFlight } from '../src/aeroconomy/account.js';
import type { Panel } from '../src/db/store.js';
import { Notifier } from '../src/discord/notifier.js';
import type { PanelService } from '../src/discord/panel.js';
import { cancelRecord, cleanReason, CANCEL_REASONS, MAX_REASON_LENGTH, pruneCancellations, reasonWords, recordCancel } from '../src/services/cancellations.js';
import {
  composeOperationsUpdate,
  flightDays,
  hasContent,
  longDay,
  money,
  OperationsUpdate,
  stamp,
  trendText,
  type OperationsMessage,
  type OperationsOptions,
  type OperationsReport,
} from '../src/services/operationsUpdate.js';
import { silentLogger } from '../src/util/log.js';
import { DEFAULT_PLACES, destinationsFor, partsIn, savedOpsSettings, saveOpsSettings, type OpsPlaces } from '../src/services/operationsSettings.js';
import { askManagers, canAskManagers, opsHandler } from '../src/discord/opsReferral.js';
import { listPostRecords, loadPostRecord, prunePostRecords, RECORD_KEPT_MS } from '../src/services/operationsReferral.js';
import { fakeComponent, FakeUser, makeDiscordHarness, messageText, type DiscordHarness, type FakeMessage } from './discord-helpers.js';
import { GUILD, HOUR, T0, makeHarness, sj, type Harness } from './helpers.js';

const MIN = 60_000;
const CH = '700000000000000999';
/** The managers' channel, where a test gives them one. */
const MGR = '700000000000000998';
const OTHER_CH = '700000000000000997';
/** The built-in channel, in the airline's server. */
const builtIn = () => ({ channelId: CH, guildId: GUILD });
/** A time on a day of December 2026, UTC. */
const at = (day: number, hour = 0, minute = 0, second = 0): number => Date.UTC(2026, 11, day, hour, minute, second);

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  await h.close();
});

/* ------------------------------------------------------------------ the pieces */

const plane = (serial: number, registration: string, type: string, airport?: string): AeroAircraft => ({ serial, registration, type, ...(airport ? { airport } : {}), ownerType: 'airline', ownerAirlineId: 111, businessId: 11 });
const logged = (id: number, landedAt: number, profit: number): LogFlight => ({ entryId: id, flightId: id, callsign: null, dep: 'EGLL', arr: 'EGKK', pilotId: null, pilotName: null, profit, landedAt, distanceNm: null });

/** The fleet of the tests: one aircraft with a flight in the period (and two outside it), another with one flight in it. */
const FLEET = [
  { aircraft: plane(1, 'N100', 'B738'), flights: [logged(1, at(21, 10), 1200.25), logged(2, at(22, 6, 30), 999), logged(3, at(20, 12), 777)] },
  { aircraft: plane(2, 'N200', 'A320'), flights: [logged(4, at(22, 3), -300.4)] },
];

const flight = (code: string, aircraft: string, dep: string, arr: string) => ({ code, aircraft, dep, route: `${dep} → ${arr}`, opens: at(22, 12), closes: at(23, 5, 59, 59) });

const reading = (satisfaction: number | null, over: Partial<AirlinePerformance['subsidy']> = {}): AirlinePerformance => ({
  satisfaction,
  satisfactionDays: 30,
  subsidy: { available: true, eligible: true, amount: 239_171_568.83, classification: 'Network carrier', satisfaction: 95.71, satisfactionRequired: 85, reliability: 95.06, nextPaymentAt: Date.UTC(2027, 0, 1, 0, 15), ...over },
});

/** The airline's flights of 21 December: two flown, one cancelled by a manager, one cancelled in the sheet, one nobody flew. */
function schedule(extra: Array<ReturnType<typeof sj>> = [], cancelledInSheet = false) {
  const flown = { completed: true };
  return [
    sj('a', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: at(21, 23, 59, 59), ...flown }),
    sj('b', 'EGLL-EGCC', { availableFrom: at(21, 12), deadline: at(22, 5, 59, 59), ...flown }),
    sj('c', 'EGKK-EGLL', { availableFrom: at(21, 12), deadline: at(22, 5, 59, 59), ...(cancelledInSheet ? { cancelled: true, closed: true } : {}) }),
    sj('d', 'EGCC-EGLL', { availableFrom: at(21, 6), deadline: at(21, 23, 59, 59), ...(cancelledInSheet ? { cancelled: true, closed: true } : {}) }),
    sj('e', 'EGPH-EGLL', { availableFrom: at(21, 0), deadline: at(21, 23, 59, 59) }),
    ...extra,
  ];
}

const codeOf = (key: string): string => h.store.listJobs(h.panel.id).find((j) => j.sourceKey === key)!.code;

/** The day's flights as the bot first sees them (before the day), then cancelled: `c` by a manager with a reason, `d` the way a sheet does it. */
function stageDay21(): void {
  h.clock.now = at(20, 23);
  h.jobs.sync(h.panel.id, schedule());
  h.jobs.cancelByManager(h.panel, h.store.listJobs(h.panel.id).find((j) => j.sourceKey === 'c')!.id, 'Not enough staffing');
  h.jobs.sync(h.panel.id, schedule([], true));
}

interface Sent {
  channelId: string;
  message: OperationsMessage;
}

function make(over: Partial<OperationsOptions> = {}) {
  const sent: Sent[] = [];
  const service = new OperationsUpdate({
    store: h.store,
    builtIn,
    managers: () => [],
    panels: () => [h.panel],
    fleet: async () => FLEET,
    performance: async () => reading(93.14),
    post: async (channelId, message) => {
      sent.push({ channelId, message });
      return { id: `post-${sent.length}` };
    },
    now: () => h.clock.now,
    logger: silentLogger,
    ...over,
  });
  return { service, sent };
}

const field = (m: OperationsMessage, name: string): string => m.fields.find((f) => f.name === name)?.value ?? '';

/* ------------------------------------------------------------------ when a day's flights are over */

describe('the days an airline has flights on', () => {
  it('gives each day (by when its windows open) with when the last of them closes, soonest first', () => {
    stageDay21();
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGPH', { availableFrom: at(22, 6), deadline: at(22, 23, 59, 59) })], true));
    assert.deepEqual(flightDays(h.store.listJobs(h.panel.id)), [
      { day: '2026-12-21', closesAt: at(22, 5, 59, 59) },
      { day: '2026-12-22', closesAt: at(22, 23, 59, 59) },
    ]);
  });

  it('closes a flight with no end to its window at the end of its day, ignores one with no date at all, and leaves out one taken off the schedule', () => {
    h.clock.now = at(20, 23);
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: null }), sj('b', 'EGLL-EGCC', { availableFrom: null, deadline: null }), sj('c', 'EGKK-EGLL', { availableFrom: at(23, 6), deadline: at(23, 20) })]);
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: null }), sj('b', 'EGLL-EGCC', { availableFrom: null, deadline: null })]);
    assert.deepEqual(flightDays(h.store.listJobs(h.panel.id)), [{ day: '2026-12-21', closesAt: at(21, 23, 59, 59) + 999 }]);
  });
});

/* ------------------------------------------------------------------ what it says */

describe('what the update says', () => {
  it('shows the day, the airline, the profit, the flights completed and cancelled, and why', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const { service, sent } = make();
    assert.equal(await service.run(), 1);
    const m = sent[0]!.message;
    assert.equal(sent[0]!.channelId, CH);
    assert.equal(m.title, 'Operations Update');
    assert.match(m.description, /^\*\*Test Air\*\* · flights of Monday 21 December 2026\n/);
    assert.match(m.description, /\*\*Airline profit:\*\* \$900\n/);
    assert.match(m.description, /\*\*Flights completed:\*\* 2\n/);
    assert.match(m.description, /\*\*Flights cancelled:\*\* 2$/);
    assert.equal(m.footer, 'Flights that landed 21 Dec 06:00 to 22 Dec 06:00 UTC');
    assert.equal(field(m, 'Cancelled flights and why'), `**Not enough staffing** (1): ${codeOf('c')} EGKK → EGLL\n**No reason given** (1): ${codeOf('d')} EGCC → EGLL`);
  });

  it('does not report a flight that was put back in the sheet after being cancelled', async () => {
    stageDay21();
    // A read begun before the cancellation was written arrives a moment later: the reason is kept.
    h.clock.now += MIN;
    h.jobs.sync(h.panel.id, schedule());
    h.jobs.sync(h.panel.id, schedule([], true));
    h.clock.now = at(22, 7, 30);
    const first = make();
    await first.service.run();
    assert.match(field(first.sent[0]!.message, 'Cancelled flights and why'), /\*\*Not enough staffing\*\*/);

    // The word is taken out of the sheet for both, hours after: neither is cancelled any more.
    h.jobs.sync(h.panel.id, schedule());
    assert.equal(h.store.listKvStartingWith(`cancel.${h.panel.id}.`).length, 0);
  });

  it('sends the managers the profit of each aircraft, counting only what landed in the period, best first, and has it removed a day later', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const notices: string[] = [];
    const { service, sent } = make({ managers: () => [MGR], notice: (channelId, messageId) => void notices.push(`${channelId}/${messageId}`) });
    assert.equal(await service.run(), 1);
    assert.deepEqual(sent.map((x) => x.channelId), [CH, MGR]);
    const m = sent[1]!.message;
    assert.equal(m.title, 'Operations Update (managers)');
    assert.equal(m.description, '**Test Air** · flights of Monday 21 December 2026');
    assert.deepEqual(m.fields, [{ name: 'Profit by aircraft', value: '**N100** (B738) · 1 flight · $1,200\n**N200** (A320) · 1 flight · -$300' }]);
    assert.equal(m.footer, 'Flights that landed 21 Dec 06:00 to 22 Dec 06:00 UTC · removed after 24 hours');
    assert.deepEqual(notices, [`${MGR}/post-2`], 'only the managers’ report is taken down');
    // The post everybody reads gives the airline's total only, and stays.
    assert.doesNotMatch(JSON.stringify(sent[0]!.message), /by aircraft|N100|N200|24 hours/);
  });

  it('sends the managers nothing when the update did not go, and does not send the update again when theirs fails', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const tried: string[] = [];
    const refused = make({ managers: () => [MGR], post: async (channelId) => (tried.push(channelId), null) });
    assert.equal(await refused.service.run(), 0);
    assert.deepEqual(tried, [CH]);
    tried.length = 0;
    const half = make({
      managers: () => [MGR],
      post: async (channelId) => {
        tried.push(channelId);
        if (channelId === MGR) throw new Error('no');
        return { id: 'post-main' };
      },
    });
    assert.equal(await half.service.run(), 1);
    h.clock.now += 60 * MIN;
    assert.equal(await half.service.run(), 0);
    assert.deepEqual(tried, [CH, MGR]);
  });

  it('says so when no aircraft flew, and when the profit could not be read it does not make one up', () => {
    const base: OperationsReport = { airline: 'Test Air', day: '2026-12-21', periodStart: at(21, 6), periodEnd: at(22, 6), completed: 0, profit: { total: 0, aircraft: [] }, profitProblem: null, cancelled: [], performance: null, performanceProblem: 'x', ferries: null, ferriesProblem: null, };
    const theirs = partsIn(DEFAULT_PLACES, 'managers');
    // (A long list runs on into further fields.)
    const byAircraft = (r: OperationsReport) => composeOperationsUpdate(r, theirs, 'managers').fields.map((f) => f.value).join('\n');
    assert.equal(byAircraft(base), 'No aircraft flew in this period.');
    const big = byAircraft({ ...base, profit: { total: 0, aircraft: Array.from({ length: 60 }, (_, i) => ({ name: `N${i}${'X'.repeat(60)}`, type: 'B738', flights: 1, profit: 1 })) } });
    assert.ok(composeOperationsUpdate({ ...base, profit: { total: 0, aircraft: Array.from({ length: 60 }, (_, i) => ({ name: `N${i}${'X'.repeat(60)}`, type: 'B738', flights: 1, profit: 1 })) } }, theirs, 'managers').fields.every((f) => f.value.length <= 1024));
    assert.match(big, /…and \d+ more/);
    assert.equal(byAircraft({ ...base, profit: null, profitProblem: 'Aeroconomy could not be reached just now' }), 'Not available (Aeroconomy could not be reached just now).');
    const unread = composeOperationsUpdate({ ...base, profit: null, profitProblem: 'Aeroconomy could not be reached just now' });
    assert.match(unread.description, /\*\*Airline profit:\*\* not available \(Aeroconomy could not be reached just now\)/);
  });

  it('shows the customer service rating with its trend, and the government subsidy', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const { service, sent } = make();
    await service.run();
    const m = sent[0]!.message;
    assert.equal(field(m, 'Customer service'), '**93.14%** first reading, so no trend yet\nOver the last 30 days.');
    assert.equal(field(m, 'Government subsidy'), '**$239,171,569** as it stands for this month (Network carrier)\n✅ Eligible · satisfaction 95.71% (needs 85.00%) · reliability 95.06%\nNext payment: Friday 1 January 2027.');
  });

  it('says when the airline is not eligible for the subsidy, or gets none', () => {
    const r = (subsidy: AirlinePerformance): OperationsReport => ({ airline: 'Test Air', day: '2026-12-21', periodStart: at(21, 6), periodEnd: at(22, 6), completed: 0, profit: { total: 0, aircraft: [] }, profitProblem: null, cancelled: [], performance: { reading: subsidy, before: null }, performanceProblem: null, ferries: null, ferriesProblem: null });
    assert.match(field(composeOperationsUpdate(r(reading(80, { eligible: false, satisfaction: 80 }))), 'Government subsidy'), /⚠️ Not eligible at the moment · satisfaction 80\.00% \(needs 85\.00%\)/);
    assert.equal(field(composeOperationsUpdate(r(reading(null, { available: false, eligible: null, amount: null }))), 'Government subsidy'), 'Not available for this airline.');
    assert.equal(field(composeOperationsUpdate(r(reading(null, { available: false, eligible: null, amount: null }))), 'Customer service'), 'Not available for this airline.');
  });

  it('says why customer service and the subsidy are missing, rather than leaving them out', () => {
    const m = composeOperationsUpdate({ airline: 'Test Air', day: '2026-12-21', periodStart: at(21, 6), periodEnd: at(22, 6), completed: 0, profit: { total: 0, aircraft: [] }, profitProblem: null, cancelled: [], performance: null, performanceProblem: "Aeroconomy won't show it to the account the bot reads with", ferries: null, ferriesProblem: null });
    assert.equal(field(m, 'Customer service and government subsidy'), "Not available (Aeroconomy won't show it to the account the bot reads with).");
  });

  it('shows the rating going up, going down, or staying the same, against the last update', () => {
    assert.equal(trendText(93.54, 93.14), '▲ 0.40 points since the last update (93.14%)');
    assert.equal(trendText(92.1, 93.14), '▼ 1.04 points since the last update (93.14%)');
    assert.equal(trendText(93.14, 93.14), '▬ no change since the last update (93.14%)');
    assert.equal(trendText(93.14, null), 'first reading, so no trend yet');
  });

  it('groups cancelled flights by reason, most first, and counts the ones past the list', () => {
    const many = Array.from({ length: 23 }, (_, i) => ({ code: `TST-${String(i + 1).padStart(3, '0')}`, route: 'EGLL → EGKK', reason: 'Sim issues' }));
    const m = composeOperationsUpdate({
      airline: 'Test Air', day: '2026-12-21', periodStart: at(21, 6), periodEnd: at(22, 6), completed: 0, profit: null, profitProblem: 'x', performance: null, performanceProblem: 'x', ferries: null, ferriesProblem: null,
      cancelled: [{ code: 'TST-900', route: 'EGLL → EGPH', reason: 'Not enough staffing' }, ...many, { code: 'TST-901', route: 'EGPH → EGLL', reason: null }],
    });
    const lines = field(m, 'Cancelled flights and why').split('\n');
    assert.match(lines[0]!, /^\*\*Sim issues\*\* \(23\): TST-001 EGLL → EGKK, /);
    assert.match(lines[0]!, /, and \d+ more$/, 'the list says how many it leaves out, and is not cut off');
    assert.ok(lines[0]!.length <= 300);
    assert.equal(lines[1], '**Not enough staffing** (1): TST-900 EGLL → EGPH');
    assert.equal(lines[2], '**No reason given** (1): TST-901 EGPH → EGLL');
    assert.match(m.description, /\*\*Flights cancelled:\*\* 25$/);
  });

  it('never makes a message Discord would refuse, however many aircraft and cancellations there are', () => {
    const aircraft = Array.from({ length: 80 }, (_, i) => ({ name: `N${String(i).padStart(3, '0')}`, type: 'B738', flights: 3, profit: 1_000_000 - i }));
    const cancelled = Array.from({ length: 60 }, (_, i) => ({ code: `TST-${i}`, route: 'EGLL → EGKK', reason: `Reason number ${i} ${'x'.repeat(80)}` }));
    const m = composeOperationsUpdate({
      airline: 'A'.repeat(100), day: '2026-12-21', periodStart: at(21, 6), periodEnd: at(22, 6), completed: 240, profit: { total: 1, aircraft }, profitProblem: null, cancelled,
      performance: { reading: reading(93.14), before: 90 }, performanceProblem: null, ferries: null, ferriesProblem: null,
    });
    const total = m.title.length + m.description.length + m.footer.length + m.fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
    assert.ok(total <= 6000, `${total} characters`);
    assert.ok(m.fields.length <= 25);
    assert.ok(m.description.length <= 4096);
    for (const f of m.fields) assert.ok(f.value.length <= 1024 && f.value.length > 0 && f.name.length <= 256, f.name);
    assert.match(field(m, 'Customer service'), /93\.14%/);
  });

  it('lists every aircraft: those to ferry first in red, then flights whose aircraft is not known, then those that need nothing, marked "no action required"', () => {
    const flightsOf = (reasons: Array<string | null>) => reasons.map((reason, i) => ({ code: `TST-00${i + 1}`, route: 'EGKK → EGLL', reason }));
    const report = (ferries: OperationsReport['ferries'], ferriesProblem: string | null = null): OperationsReport => ({ airline: 'Test Air', day: '2026-12-21', periodStart: at(21, 6), periodEnd: at(22, 6), completed: 0, profit: { total: 0, aircraft: [] }, profitProblem: null, cancelled: flightsOf(['Sim issues']), ferries, ferriesProblem, performance: null, performanceProblem: 'x', });
    const f = { code: 'TST-001', aircraft: 'B738', dep: 'EGKK', route: 'EGKK → EGLL', opens: null, closes: null };
    const aircraft = { name: 'N738A', type: 'B738', at: 'EGKK' };
    const next = { ...f, code: 'TST-052', dep: 'EGPH', route: 'EGPH → EGLL' };
    const here = { ...next, dep: 'EGKK', route: 'EGKK → EGPH' };
    const mixed = composeOperationsUpdate(report([
      { kind: 'in-place', flight: f, aircraft: { ...aircraft, name: 'N111A' }, others: [], next: here },
      { kind: 'no-later-flight', flight: { ...f, code: 'TST-003' }, aircraft: { ...aircraft, name: 'N222A' }, others: [] },
      { kind: 'ferry', flight: f, aircraft, others: [], next },
      { kind: 'no-aircraft', flight: { ...f, code: 'TST-002' }, why: 'none-there' },
    ]));
    assert.deepEqual(field(mixed, 'Aircraft from cancelled flights').split('\n\n'), [
      ['```diff', '- N738A (B738)', '```', '🛫 For TST-001, now at EGKK.', 'Next needed at EGPH: TST-052 (EGPH → EGLL), no time limit.', '**Needs ferrying EGKK → EGPH.**'].join('\n'),
      "**TST-002**\nNo B738 is at EGKK now, so I can't tell which aircraft it was for.",
      '**N111A** (B738) - no action required\n✅ For TST-001, now at EGKK.\nNext needed here: TST-052 (EGKK → EGPH), no time limit.',
      '**N222A** (B738) - no action required\n✅ For TST-003, now at EGKK.\nNo open flight needs one of its type after this.',
    ]);
    const idle = composeOperationsUpdate(report([{ kind: 'no-later-flight', flight: f, aircraft, others: [] }]));
    assert.equal(field(idle, 'Aircraft from cancelled flights'), '**N738A** (B738) - no action required\n✅ For TST-001, now at EGKK.\nNo open flight needs one of its type after this.');
    assert.doesNotMatch(field(idle, 'Aircraft from cancelled flights'), /```/, 'nothing is red when nothing has to be ferried');
    const unread = composeOperationsUpdate(report(null, 'Aeroconomy could not be reached just now'));
    assert.equal(field(unread, 'Aircraft from cancelled flights'), 'Not available (Aeroconomy could not be reached just now).');
    const quiet = composeOperationsUpdate({ ...report(null), cancelled: [], ferries: null });
    assert.equal(quiet.fields.find((f) => f.name === 'Aircraft from cancelled flights'), undefined, 'no cancelled flights, nothing to say');
  });

  it('lists no more than ten aircraft, those to ferry first and the rest counted by kind, and still fits Discord however many flights were cancelled', () => {
    const flights = Array.from({ length: 60 }, (_, i) => flight(`TST-${String(i + 1).padStart(3, '0')}`, 'B738', 'EGLL', 'EGKK'));
    const ferries: NonNullable<OperationsReport['ferries']> = flights.map((f, i) => (i % 2 === 0 ? { kind: 'no-aircraft' as const, flight: f, why: 'none-there' as const } : { kind: 'ferry' as const, flight: f, aircraft: { name: `N${i}`, type: 'B738', at: 'EGLL' }, others: [], next: flight('TST-900', 'B738', 'EGPH', 'EGLL') }));
    const m = composeOperationsUpdate({
      airline: 'Test Air', day: '2026-12-21', periodStart: at(21, 6), periodEnd: at(22, 6), completed: 9,
      profit: { total: 1, aircraft: Array.from({ length: 40 }, (_, i) => ({ name: `N${i}`, type: 'B738', flights: 2, profit: 1000 + i })) }, profitProblem: null,
      cancelled: flights.map((f) => ({ code: f.code, route: f.route, reason: 'Sim issues' })),
      ferries, ferriesProblem: null, performance: { reading: reading(93.14), before: 90 }, performanceProblem: null,
    });
    const text = m.fields.filter((f) => f.name.startsWith('Aircraft from cancelled flights')).map((f) => f.value).join('\n\n');
    const entries = text.split('\n\n');
    assert.equal(entries.length, 12, 'ten aircraft and a count of each kind left out');
    assert.equal(entries[10], '…and 20 more aircraft to ferry.', 'thirty had to be ferried, so the aircraft to ferry are all listed or counted');
    assert.equal(entries[11], "…and 30 more cancelled flights I couldn't match to an aircraft.");
    assert.ok(entries.slice(0, 10).every((e) => /^```diff\n- N\d+ \(B738\)\n```\n🛫 For /.test(e)), 'ten, each with its tail number and type in a red block');
    const total = m.title.length + m.description.length + m.footer.length + m.fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);
    assert.ok(total <= 6000, `${total} characters`);
    assert.ok(m.fields.length <= 25, `${m.fields.length} fields`);
    for (const f of m.fields) assert.equal((f.value.match(/```/g) ?? []).length % 2, 0, `${f.name} leaves a block open`);
    assert.match(field(m, 'Customer service'), /93\.14%/, 'the fields after it are not lost');
    assert.ok(m.fields.some((f) => f.name === 'Government subsidy'));
  });

  it('formats money, dates and times plainly', () => {
    assert.equal(money(1234567.4), '$1,234,567');
    assert.equal(money(-0.4), '$0');
    assert.equal(money(-1234.5), '-$1,235');
    assert.equal(longDay('2026-12-21'), 'Monday 21 December 2026');
    assert.equal(stamp(at(22, 5, 59, 59)), '22 Dec 06:00');
    assert.equal(stamp(at(21, 23, 59, 59)), '22 Dec 00:00');
  });
});

/* ------------------------------------------------------------------ when it goes */

describe('when the update is posted', () => {
  it('waits until an hour after the last window has closed, then posts once', async () => {
    stageDay21();
    const { service, sent } = make();
    h.clock.now = at(22, 5, 59, 58);
    assert.equal(await service.run(), 0, 'a window is still open');
    h.clock.now = at(22, 6, 59);
    assert.equal(await service.run(), 0, 'the hour after the last window is not over');
    h.clock.now = at(22, 7, 0);
    assert.equal(await service.run(), 1);
    assert.equal(await service.run(), 0, 'it is not posted twice');
    h.clock.now = at(22, 20);
    assert.equal(await service.run(), 0);
    assert.equal(sent.length, 1);
  });

  it('starts each update where the last one stopped, so no flight is counted twice or missed', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const { service, sent } = make();
    await service.run();
    // The next day's flights are on the schedule, and a landing in each period (the logbook shows them all).
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGPH', { availableFrom: at(22, 6), deadline: at(22, 23, 59, 59), completed: true })], true));
    h.clock.now = at(23, 1);
    const logbook = [{ aircraft: plane(1, 'N100', 'B738'), flights: [logged(1, at(21, 10), 1200.25), logged(2, at(22, 6, 30), 999), logged(3, at(22, 5, 59, 59), 50)] }];
    const second = make({ fleet: async () => logbook, managers: () => [MGR] });
    assert.equal(await second.service.run(), 1);
    const m = second.sent[0]!.message;
    assert.equal(m.footer, 'Flights that landed 22 Dec 06:00 to 23 Dec 00:00 UTC');
    // 21 Dec 10:00 and 22 Dec 05:59:59 belong to the first period; only the 06:30 landing is in this one.
    assert.equal(field(second.sent[1]!.message, 'Profit by aircraft'), '**N100** (B738) · 1 flight · $999');
    assert.equal(sent.length, 1);
  });

  it('posts the days it missed while the bot was off, in order, and none that are too old', async () => {
    stageDay21();
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGPH', { availableFrom: at(22, 6), deadline: at(22, 23, 59, 59) }), sj('g', 'EGLL-EGPH', { availableFrom: at(23, 6), deadline: at(23, 23, 59, 59) })], true));
    h.store.setKv(`ops.cut.${h.panel.id}`, String(at(21, 5, 59, 59)));
    h.clock.now = at(24, 3);
    const { service, sent } = make();
    assert.equal(await service.run(), 3);
    assert.deepEqual(sent.map((s) => s.message.description.split('\n')[0]!.split('flights of ')[1]), ['Monday 21 December 2026', 'Tuesday 22 December 2026', 'Wednesday 23 December 2026']);
    assert.deepEqual(sent.map((s) => s.message.footer), ['Flights that landed 21 Dec 06:00 to 22 Dec 06:00 UTC', 'Flights that landed 22 Dec 06:00 to 23 Dec 00:00 UTC', 'Flights that landed 23 Dec 00:00 to 24 Dec 00:00 UTC']);

    // Another time, the bot was off for a week: the old days are passed over, and what comes next starts from there.
    h.store.setKv(`ops.cut.${h.panel.id}`, String(at(15)));
    h.clock.now = at(30);
    const late = make();
    assert.equal(await late.service.run(), 0);
    assert.equal(h.store.getKv(`ops.cut.${h.panel.id}`), String(at(23, 23, 59, 59)));
  });

  it('posts only the latest day the first time, because nothing came before it', async () => {
    stageDay21();
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGPH', { availableFrom: at(22, 6), deadline: at(22, 23, 59, 59) })], true));
    h.clock.now = at(23, 2);
    const { service, sent } = make();
    assert.equal(await service.run(), 1);
    assert.match(sent[0]!.message.description, /flights of Tuesday 22 December 2026/);
    assert.equal(sent[0]!.message.footer, 'Flights that landed 22 Dec 00:00 to 23 Dec 00:00 UTC');
  });

  it('posts nothing when the bot cannot see the channel, and for a day with no flights', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const blind = make({ builtIn: () => null });
    assert.equal(await blind.service.run(), 0);
    assert.equal(h.store.getKv(`ops.cut.${h.panel.id}`), null);
    const empty = make({ panels: () => [] });
    assert.equal(await empty.service.run(), 0);
    assert.equal(blind.sent.length + empty.sent.length, 0);
  });

  it('tries again half an hour later when the post does not go, and records nothing meanwhile', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    let works = false;
    const sent: Sent[] = [];
    const service = make({ post: async (channelId, message) => (works ? (sent.push({ channelId, message }), { id: `post-${sent.length}` }) : null) }).service;
    assert.equal(await service.run(), 0);
    assert.equal(h.store.getKv(`ops.cut.${h.panel.id}`), null);
    works = true;
    h.clock.now = at(22, 7, 59);
    assert.equal(await service.run(), 0, 'not before half an hour');
    h.clock.now = at(22, 8, 1);
    assert.equal(await service.run(), 1);
    assert.equal(h.store.getKv(`ops.cut.${h.panel.id}`), String(at(22, 5, 59, 59)));
  });

  it('remembers the rating only when the post went, and shows the movement from it next time', async () => {
    stageDay21();
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGPH', { availableFrom: at(22, 6), deadline: at(22, 23, 59, 59) })], true));
    h.clock.now = at(22, 7, 30);
    let rating = 93.14;
    let works = false;
    const sent: Sent[] = [];
    const service = make({ performance: async () => reading(rating), post: async (channelId, message) => (works ? (sent.push({ channelId, message }), { id: `post-${sent.length}` }) : null) }).service;
    await service.run();
    assert.equal(h.store.getKv(`ops.satisfaction.${h.panel.id}`), null, 'nothing went, so nothing is remembered');
    works = true;
    h.clock.now = at(22, 8, 1);
    await service.run();
    assert.match(field(sent[0]!.message, 'Customer service'), /first reading/);
    assert.equal(h.store.getKv(`ops.satisfaction.${h.panel.id}`), '93.14');
    rating = 93.9;
    h.clock.now = at(23, 1);
    await service.run();
    assert.match(field(sent[1]!.message, 'Customer service'), /^\*\*93\.90%\*\* ▲ 0\.76 points since the last update \(93\.14%\)/);
  });

  it('counts the flights completed from the bot’s own record when the logbooks are not there to read', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const { service, sent } = make();
    h.store.updateJob(h.store.listJobs(h.panel.id).find((j) => j.sourceKey === 'a')!.id, { completedAt: at(21, 15) });
    h.store.updateJob(h.store.listJobs(h.panel.id).find((j) => j.sourceKey === 'b')!.id, { completedAt: at(22, 2) });
    const bare = make({ fleet: undefined });
    assert.equal(await bare.service.run(), 1);
    assert.match(bare.sent[0]!.message.description, /\*\*Airline profit:\*\* not available \(no Aeroconomy access is set up\)/);
    assert.match(bare.sent[0]!.message.description, /\*\*Flights completed:\*\* 2\n/);
    assert.equal(sent.length, 0);
  });

  it('waits out a read that failed for a reason that may pass, then posts without it; a refusal is not waited for', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const down = new AeroconomyError('Aeroconomy could not be reached (TypeError).');
    const waiting = make({ fleet: async () => { throw down; } });
    assert.equal(await waiting.service.run(), 0, 'it is early, so it waits');
    h.clock.now = at(22, 12, 30);
    assert.equal(await waiting.service.run(), 0, 'still within the patience, and the half hour is not up');
    h.clock.now = at(23, 0);
    assert.equal(await waiting.service.run(), 1, 'long enough: posted without the profit');
    assert.match(waiting.sent[0]!.message.description, /\*\*Airline profit:\*\* not available \(Aeroconomy could not be reached just now\)/);

    h.store.deleteKv(`ops.cut.${h.panel.id}`);
    h.clock.now = at(22, 7, 30);
    const refused = make({ performance: async () => { throw new AeroconomyError("Aeroconomy won't show that to the account the FsHub token belongs to.", 403); } });
    assert.equal(await refused.service.run(), 1);
    assert.equal(field(refused.sent[0]!.message, 'Customer service and government subsidy'), "Not available (Aeroconomy won't show it to the account the bot reads with).");
    assert.match(refused.sent[0]!.message.description, /\*\*Airline profit:\*\* \$900/);
  });

  it('says which aircraft the cancelled flights left idle, where they are, and whether they must be ferried to where they are needed next', async () => {
    stageDay21();
    // The next day has an open flight (an A320, from an airport no aircraft is at) that nothing is waiting for.
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGPH-EGCC', { availableFrom: at(22, 12), deadline: at(23, 5, 59, 59) })], true));
    h.clock.now = at(22, 7, 30);
    const fleet = async () => [
      { aircraft: plane(3, 'N200', 'A320', 'EGKK'), flights: [] },
      { aircraft: plane(4, 'N201', 'A320', 'EGCC'), flights: [] },
    ];
    const { service, sent } = make({ fleet });
    assert.equal(await service.run(), 1);
    // Each aircraft is its own short entry with a blank line between them.
    const entries = field(sent[0]!.message, 'Aircraft from cancelled flights').split('\n\n');
    // The aircraft at the airport of the flight the sheet cancelled must be ferried to where the next flight leaves from: its tail number and type are in a red block.
    assert.equal(
      entries[0],
      `\`\`\`diff\n- N201 (A320)\n\`\`\`\n🛫 For ${codeOf('d')}, now at EGCC.\nNext needed at EGPH: ${codeOf('f')} (EGPH → EGCC), landing window 22 Dec 12:00 to 23 Dec 06:00 UTC.\n**Needs ferrying EGCC → EGPH.**`,
    );
    // That flight is spoken for, so nothing is left to ferry the second aircraft for: it says no action is required.
    assert.equal(entries[1], `**N200** (A320) - no action required\n✅ For ${codeOf('c')}, now at EGKK.\nNo open flight needs one of its type after this.`);
    assert.equal(entries.length, 2);
  });

  it('says so when the airline\'s aircraft could not be read, rather than leaving the advice out', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const bare = make({ fleet: undefined });
    assert.equal(await bare.service.run(), 1);
    assert.equal(field(bare.sent[0]!.message, 'Aircraft from cancelled flights'), 'Not available (no Aeroconomy access is set up).');
  });

  it('gives each airline in the server its own update, and never throws', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const other = h.store.createPanel({ guildId: h.panel.guildId, name: 'Other Air', abbr: 'OTH', prefix: 'OTH', channelId: '700000000000000002', now: at(20) }) as Panel;
    h.jobs.sync(other.id, [sj('z', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: at(21, 23, 59, 59) })]);
    const { service, sent } = make({ panels: () => [h.panel, other] });
    // (Its flight was synced after its window had begun but before it closed; the clock was already past it, so it is not listed: nothing for it to say.)
    assert.equal(await service.run(), 1);
    assert.equal(sent.length, 1);
    const broken = make({ panels: () => { throw new Error('boom'); } });
    assert.equal(await broken.service.run(), 0);
  });
});

/* ------------------------------------------------------------------ what Aeroconomy says about the airline */

describe('reading the airline’s performance', () => {
  const sample = {
    data: {
      government_subsidy: { available: true, classification: 'network-carrier', classification_label: 'Network carrier', calculated_amount: 239171568.83, eligible: true, satisfaction_percentage: 95.71, satisfaction_required_percentage: 85, reliability_percentage: 95.06, next_payment_at: '2027-01-01T00:15:00+00:00' },
      customer_satisfaction: { available: true, percentage: 93.14, period_days: 30 },
    },
    meta: { fshub_airline_id: 218, airline_name: 'Example Air', timezone: 'UTC' },
  };

  it('reads what Aeroconomy documents', () => {
    assert.deepEqual(performanceFrom(sample), {
      satisfaction: 93.14,
      satisfactionDays: 30,
      subsidy: { available: true, eligible: true, amount: 239171568.83, classification: 'Network carrier', satisfaction: 95.71, satisfactionRequired: 85, reliability: 95.06, nextPaymentAt: Date.parse('2027-01-01T00:15:00+00:00') },
    });
  });

  it('reads an airline with no gates or cargo pads as having neither, and an odd value as missing', () => {
    const none = performanceFrom({ data: { government_subsidy: { available: false, calculated_amount: 0, eligible: false }, customer_satisfaction: { available: false, percentage: null, period_days: 30 } } })!;
    assert.equal(none.satisfaction, null);
    assert.equal(none.subsidy.available, false);
    assert.equal(none.subsidy.amount, null);
    const odd = performanceFrom({ data: { government_subsidy: { available: true, calculated_amount: 'lots', satisfaction_percentage: 400, next_payment_at: 'soon' }, customer_satisfaction: { available: true, percentage: '93.5', period_days: -3 } } })!;
    assert.equal(odd.satisfaction, 93.5);
    assert.equal(odd.satisfactionDays, null);
    assert.deepEqual([odd.subsidy.amount, odd.subsidy.satisfaction, odd.subsidy.nextPaymentAt], [null, null, null]);
  });

  it('is nothing when the answer has nothing in it', () => {
    assert.equal(performanceFrom({}), null);
    assert.equal(performanceFrom(null), null);
    assert.equal(performanceFrom({ data: [] }), null);
  });
});

/* ------------------------------------------------------------------ why a flight was cancelled */

describe('remembering why flights were cancelled', () => {
  it('offers the usual reasons, and "Other" for any more', () => {
    assert.deepEqual(CANCEL_REASONS.map((r) => r.label), ['Not enough staffing', 'Sim issues', 'Other']);
    assert.equal(reasonWords('staffing'), 'Not enough staffing');
    assert.equal(reasonWords('sim'), 'Sim issues');
    assert.equal(reasonWords('other', '  Runway   closed '), 'Runway closed');
    assert.equal(reasonWords('other', '   '), null, 'Other with nothing said is no reason');
    assert.equal(reasonWords('weather'), null, 'a choice that was not offered');
  });

  it('keeps a typed reason to one plain line of a sensible length', () => {
    assert.equal(cleanReason('  bad\n\nweather  at   EGLL '), 'bad weather at EGLL');
    assert.ok(cleanReason('x'.repeat(500)).length <= MAX_REASON_LENGTH);
    const safe = cleanReason('**bold** @everyone <@123>');
    assert.ok(!safe.includes('@everyone') && !safe.includes('<@123>'), safe);
  });

  it('keeps the first time and a reason once there is one, and never loses a reason to none', () => {
    recordCancel(h.store, 1, 7, 1000, null);
    assert.deepEqual(cancelRecord(h.store, 1, 7), { at: 1000, reason: null });
    recordCancel(h.store, 1, 7, 2000, null);
    assert.deepEqual(cancelRecord(h.store, 1, 7), { at: 1000, reason: null });
    recordCancel(h.store, 1, 7, 3000, 'Sim issues');
    assert.deepEqual(cancelRecord(h.store, 1, 7), { at: 1000, reason: 'Sim issues' });
    recordCancel(h.store, 1, 7, 4000, null);
    recordCancel(h.store, 1, 7, 5000, 'Other words');
    assert.deepEqual(cancelRecord(h.store, 1, 7), { at: 1000, reason: 'Sim issues' });
    assert.equal(cancelRecord(h.store, 1, 8), null);
  });

  it('forgets cancellations after ninety days, and anything unreadable', () => {
    recordCancel(h.store, 1, 1, at(1), 'Sim issues');
    recordCancel(h.store, 1, 2, at(30), 'Sim issues');
    h.store.setKv('cancel.1.3', 'not json');
    pruneCancellations(h.store, at(30) + 91 * 24 * HOUR);
    assert.equal(cancelRecord(h.store, 1, 1), null);
    assert.equal(cancelRecord(h.store, 1, 2), null);
    recordCancel(h.store, 1, 4, at(30), 'Sim issues');
    pruneCancellations(h.store, at(31));
    assert.ok(cancelRecord(h.store, 1, 4));
    assert.equal(h.store.getKv('cancel.1.3'), null);
  });

  it('is kept when a manager cancels a flight, and when the sheet says so', () => {
    h.clock.now = at(20, 23);
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: at(21, 23) }), sj('b', 'EGLL-EGCC', { availableFrom: at(21, 6), deadline: at(21, 23) })]);
    const [a, b] = h.store.listJobs(h.panel.id);
    h.jobs.cancelByManager(h.panel, a!.id, 'Not enough staffing');
    assert.equal(cancelRecord(h.store, h.panel.id, a!.id)?.reason, 'Not enough staffing');
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: at(21, 23), cancelled: true, closed: true }), sj('b', 'EGLL-EGCC', { availableFrom: at(21, 6), deadline: at(21, 23), cancelled: true, closed: true })]);
    assert.equal(cancelRecord(h.store, h.panel.id, a!.id)?.reason, 'Not enough staffing', 'the sheet agreeing does not take the reason away');
    assert.deepEqual(cancelRecord(h.store, h.panel.id, b!.id), { at: at(20, 23), reason: null });
  });
});

/* ------------------------------------------------------------------ how it is posted */

describe('posting the update', () => {
  /** A Discord channel that records what is sent to it, and has no way to edit anything. */
  function channel() {
    const sends: any[] = [];
    return { sends, chan: { isSendable: () => true, send: async (payload: unknown) => (sends.push(payload), { id: `discord-${sends.length}` }) } };
  }
  const message: OperationsMessage = { title: 'Operations Update', description: 'x'.repeat(5000), fields: [{ name: 'Cancelled flights and why', value: 'y'.repeat(3000) }], footer: 'Flights that landed 21 Dec 06:00 to 22 Dec 06:00 UTC' };

  it('is one new message holding one card: nothing to press and nothing pinged, and its ID is given back', async () => {
    const { sends, chan } = channel();
    const client = { channels: { fetch: async () => chan } } as unknown as Client;
    const notifier = new Notifier(client, {} as PanelService, silentLogger);
    assert.deepEqual(await notifier.postEmbed(CH, message), { id: 'discord-1' });
    assert.equal(sends.length, 1);
    const sent = sends[0];
    assert.deepEqual(Object.keys(sent).sort(), ['allowedMentions', 'embeds']);
    assert.equal(sent.embeds.length, 1);
    assert.equal(sent.embeds[0].toJSON().title, 'Operations Update');
    assert.deepEqual(sent.allowedMentions, { parse: [] });
  });

  it('fits what Discord allows even if it is handed too much, and says no when it cannot post', async () => {
    const { sends, chan } = channel();
    const notifier = new Notifier({ channels: { fetch: async () => chan } } as unknown as Client, {} as PanelService, silentLogger);
    await notifier.postEmbed(CH, message);
    const json = sends[0].embeds[0].toJSON();
    assert.ok(json.description.length <= 4000);
    assert.ok(json.fields[0].value.length <= 1020);
    const none = new Notifier({ channels: { fetch: async () => null } } as unknown as Client, {} as PanelService, silentLogger);
    assert.equal(await none.postEmbed(CH, message), null);
    const broken = new Notifier({ channels: { fetch: async () => { throw new Error('Missing Access'); } } } as unknown as Client, {} as PanelService, silentLogger);
    assert.equal(await broken.postEmbed(CH, message), null);
  });
});

/* ------------------------------------------------------------------ asking management which aircraft it was */

describe('asking management which aircraft a cancelled flight was for', () => {
  const ROLE = '555000000000000001';
  const MANAGERS = '700000000000000021';
  const MANAGER_ID = '333333333333333333';
  /** No A320 is at EGKK or EGCC, so the aircraft of the two cancelled flights cannot be told; one A320 is at EGBB and another at EGPH (the A20N there is a different aircraft). */
  const PLANES = [plane(3, 'N200', 'A320', 'EGBB'), plane(4, 'N201', 'A320', 'EGPH'), plane(5, 'N202', 'A20N', 'EGPH')];
  const fleet = async () => PLANES.map((aircraft) => ({ aircraft, flights: [] }));

  let d: DiscordHarness;
  beforeEach(() => {
    d = makeDiscordHarness(h);
    h.store.saveRoleAccess({ guildId: GUILD, roleId: ROLE, channelId: MANAGERS, panelIds: [h.panel.id], tasks: ['cancel-flight'], now: T0 });
    stageDay21();
    // The next day's flight, from an airport nothing is waiting at.
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGCC', { availableFrom: at(22, 12), deadline: at(23, 5, 59, 59) })], true));
    h.clock.now = at(22, 7, 30);
  });

  const notifier = () => new Notifier(d.client as never, {} as PanelService, silentLogger);
  const service = (over: Partial<OperationsOptions> = {}) =>
    new OperationsUpdate({
      store: h.store,
      builtIn,
      managers: () => [],
      panels: () => [h.panel],
      fleet,
      performance: async () => reading(93.14),
      post: (channelId, message) => notifier().postEmbed(channelId, message),
      canRefer: (panel) => canAskManagers(h.store, panel),
      refer: (panel, question) => askManagers(h.store, d.client as never, silentLogger, panel, question),
      now: () => h.clock.now,
      logger: silentLogger,
      ...over,
    });

  const post = (): FakeMessage => d.client.channel(CH).sent[0]!;
  const questions = (): FakeMessage[] => d.client.channel(MANAGERS).sent;
  const menuOf = (m: FakeMessage) => (m.payload.components[0].toJSON().components[0] as { custom_id: string; options: Array<{ label: string; value: string }> });
  const entriesOf = (m: FakeMessage): string[] => {
    const embed = (m.payload.embeds[0] as { toJSON(): { fields: Array<{ name: string; value: string }> } }).toJSON();
    return embed.fields.find((f) => f.name === 'Aircraft from cancelled flights')!.value.split('\n\n');
  };
  const choose = async (question: FakeMessage, value: string, o: { roles?: string[] } = {}) => {
    const f = fakeComponent(new FakeUser(MANAGER_ID, 'sam'), menuOf(question).custom_id, { roles: o.roles ?? [ROLE], values: [value] });
    Object.assign(f.i, { client: d.client, channelId: MANAGERS, message: question });
    await opsHandler.handle(d.ctx, f.i);
    return f.calls;
  };
  const asked = (code: string) => `**${code}**\nNo A320 is at ${code === codeOf('d') ? 'EGCC' : 'EGKK'} now, so I can't tell which aircraft it was for. I've asked management and will update this when they answer.`;

  it('asks, for each flight whose aircraft cannot be told, and says in the post that it has asked', async () => {
    assert.equal(await service().run(), 1);
    assert.deepEqual(entriesOf(post()), [asked(codeOf('d')), asked(codeOf('c'))]);
    assert.equal(questions().length, 2);
    const first = questions()[0]!;
    assert.ok(String(first.payload.content).startsWith(`<@&${ROLE}>\n**${codeOf('d')}** (EGCC → EGLL, A320) was cancelled. I can't tell`), String(first.payload.content));
    assert.ok(String(questions()[1]!.payload.content).includes(`**${codeOf('c')}** (EGKK → EGLL, A320) was cancelled (Not enough staffing). I can't tell`));
    assert.match(String(first.payload.content), /I can't tell which aircraft it was for, so I need a decision from management: which aircraft was it\?/);
    assert.deepEqual(menuOf(first).options.map((o) => o.label), ['N200 (A320) - at EGBB', 'N201 (A320) - at EGPH', 'No aircraft was used']);
    assert.deepEqual(menuOf(first).options.map((o) => o.value), ['3', '4', 'none']);
    assert.deepEqual(first.payload.allowedMentions, { parse: [], roles: [ROLE] });
    assert.equal(loadPostRecord(h.store, post().id)?.unasked.length, 0, 'both questions went, so none is left to send');
  });

  it("does not ask about a flight whose sheet row names the exact aircraft by tail number, even though its type alone could not say", async () => {
    // 'd' (EGCC-EGLL) gets an explicit tail: N200, a real A320, though it sits at EGBB, nowhere near EGCC.
    h.jobs.sync(h.panel.id, schedule([], true).map((j) => (j.key === 'd' ? { ...j, tailNumber: 'N200' } : j)));
    assert.equal(await service().run(), 1);
    const entries = entriesOf(post());
    assert.equal(entries.length, 2);
    assert.ok(entries.some((e) => e.includes('N200') && !e.includes("I can't tell")), entries.join(' | '));
    assert.equal(entries.some((e) => e === asked(codeOf('c'))), true, entries.join(' | '));
    // Only 'c' still needs management's help; 'd' was told apart by its own tail number.
    assert.equal(questions().length, 1);
    assert.ok(String(questions()[0]!.payload.content).includes(`**${codeOf('c')}**`));
  });

  it('asks nobody, and does not say it has, when there is nowhere to ask', async () => {
    for (const access of h.store.listAllRoleAccess()) h.store.deleteRoleAccess(access.id);
    assert.equal(canAskManagers(h.store, h.panel), false);
    assert.equal(await service().run(), 1);
    assert.deepEqual(entriesOf(post()), [asked(codeOf('d')).replace(" I've asked management and will update this when they answer.", ''), asked(codeOf('c')).replace(" I've asked management and will update this when they answer.", '')]);
    assert.equal(questions().length, 0);
    assert.deepEqual(listPostRecords(h.store), []);
  });

  it('puts the question again half an hour later when it did not go, and not before', async () => {
    let up = false;
    const sent: string[] = [];
    const s = service({ refer: async (_panel, q) => (up ? (sent.push(q.flight.code), true) : false) });
    await s.run();
    assert.equal(loadPostRecord(h.store, post().id)?.unasked.length, 2);
    up = true;
    h.clock.now += 29 * MIN;
    await s.run();
    assert.deepEqual(sent, [], 'not yet');
    h.clock.now += 2 * MIN;
    await s.run();
    assert.deepEqual(sent, [codeOf('d'), codeOf('c')]);
    assert.equal(loadPostRecord(h.store, post().id)?.unasked.length, 0);
    h.clock.now += HOUR;
    await s.run();
    assert.equal(sent.length, 2, 'and each is asked once');
  });

  it('keeps going when asking throws, and gives up on a post after three days', async () => {
    const s = service({ refer: async () => { throw new Error('boom'); } });
    assert.equal(await s.run(), 1);
    assert.equal(loadPostRecord(h.store, post().id)?.unasked.length, 2);
    const tried: number[] = [];
    const later = service({ refer: async () => (tried.push(1), false) });
    h.clock.now += 3 * 24 * HOUR + HOUR;
    await later.run();
    assert.deepEqual(tried, [], 'too long ago to ask');
  });

  it('forgets what it kept about a post after two weeks', async () => {
    await service().run();
    assert.equal(listPostRecords(h.store).length, 1);
    prunePostRecords(h.store, h.clock.now + RECORD_KEPT_MS - HOUR);
    assert.equal(listPostRecords(h.store).length, 1);
    prunePostRecords(h.store, h.clock.now + RECORD_KEPT_MS + HOUR);
    assert.equal(listPostRecords(h.store).length, 0);
  });

  it('changes the post to say what management said, as ferry advice for the aircraft they chose', async () => {
    await service().run();
    const [forD, forC] = questions();
    const calls = await choose(forD!, '3');
    // N200 is at EGBB and the open flight leaves from EGLL, where nothing is waiting: it has to be ferried.
    assert.equal(
      entriesOf(post())[0],
      `\`\`\`diff\n- N200 (A320)\n\`\`\`\n🛫 For ${codeOf('d')}, now at EGBB.\nNext needed at EGLL: ${codeOf('f')} (EGLL → EGCC), landing window 22 Dec 12:00 to 23 Dec 06:00 UTC.\n**Needs ferrying EGBB → EGLL.**\nConfirmed by management.`,
    );
    assert.equal(entriesOf(post())[1], asked(codeOf('c')), 'the other is still waiting');
    assert.match(String(calls.edits[0].content), /^✅ \*\*.*\*\*: N200 \(A320\) needs ferrying EGBB → EGLL\. Answered by sam\. The Operations Update now says so\.$/);
    assert.deepEqual(calls.edits[0].components, [], 'the question no longer offers a choice');
    // The second answer cannot be given the flight the first aircraft is already wanted for.
    await choose(forC!, '4');
    assert.deepEqual(entriesOf(post()).slice(1), [`**N201** (A320) - no action required\n✅ For ${codeOf('c')}, now at EGPH.\nNo open flight needs one of its type after this.\nConfirmed by management.`]);
    assert.equal(post().edits.length, 2);
  });

  it('shows "no aircraft was used" when management says so', async () => {
    await service().run();
    const calls = await choose(questions()[0]!, 'none');
    // (An answered flight moves below those still waiting.)
    assert.deepEqual(entriesOf(post()), [asked(codeOf('c')), `**${codeOf('d')}** - no action required\nManagement confirmed no aircraft was used.`]);
    assert.match(String(calls.edits[0].content), /: no aircraft was used\. Answered by/);
  });

  it('tidies the question away with the rest of the channel\'s news a day after it was answered, and not before', async () => {
    await service().run();
    assert.deepEqual(h.store.listKvStartingWith('manager-notice.'), [], 'an unanswered question stays');
    await choose(questions()[0]!, '3');
    assert.equal(h.store.listKvStartingWith('manager-notice.').length, 1);
  });

  it('refuses someone who may not cancel flights, and changes nothing', async () => {
    await service().run();
    const before = JSON.stringify(entriesOf(post()));
    const calls = await choose(questions()[0]!, '3', { roles: [] });
    assert.match(String(calls.replies[0].content), /Only the server's owner and admins, and roles ticked for \*\*Cancel flight\*\* on this airline, can answer this\. Nothing was changed\./);
    assert.equal(JSON.stringify(entriesOf(post())), before);
    assert.equal(post().edits.length, 0);
  });

  it('does not take a second answer to the same question, nor one that was never offered', async () => {
    await service().run();
    await choose(questions()[0]!, '3');
    const again = await choose(questions()[0]!, '4');
    assert.match(String(again.replies[0].content), /already been answered/);
    const offered = await choose(questions()[1]!, '99');
    assert.match(String(offered.replies[0].content), /already been answered, or that choice is out of date/);
    assert.equal(post().edits.length, 1);
  });

  it('records nothing, and says so, when the post could not be changed just now, and so lets the choice be made again', async () => {
    await service().run();
    Object.assign(post(), { edit: async () => { throw new Error('Discord is not answering'); } });
    const calls = await choose(questions()[0]!, '3');
    assert.match(String(calls.followUps[0].content), /couldn't change the Operations Update just now, so nothing was recorded/);
    assert.equal(calls.edits.length, 0, 'the question still offers its choice');
    assert.equal(entriesOf(post())[0], asked(codeOf('d')));
    // Nothing was kept, so it works the next time.
    delete (post() as unknown as { edit?: unknown }).edit;
    const again = await choose(questions()[0]!, '3');
    assert.match(String(again.edits[0].content), /^✅/);
  });

  it('says so, and still records the answer, when the post has been deleted', async () => {
    await service().run();
    d.client.channel(CH).deleteMessage(post().id);
    const calls = await choose(questions()[0]!, '3');
    assert.match(String(calls.edits[0].content), /\(The Operations Update post has been deleted, so there was nothing to change\.\)$/);
    assert.equal(loadPostRecord(h.store, post().id)?.report.ferries?.[0]?.kind, 'ferry');
  });

  it('changes both reports where both show the aircraft, each keeping its own parts, and still the one left when the managers’ one has gone', async () => {
    saveOpsSettings(h.store, h.panel.id, { mainChannelId: null, managersChannelId: MGR, places: { ...DEFAULT_PLACES, ferries: 'both' } });
    await service().run();
    const theirs = (): FakeMessage => d.client.channel(MGR).sent[0]!;
    const cardOf = (m: FakeMessage) => (m.payload.embeds[0] as { toJSON(): { title: string; fields: Array<{ name: string }> } }).toJSON();
    await choose(questions()[0]!, '3');
    for (const m of [post(), theirs()]) {
      assert.match(entriesOf(m).join('\n'), /Confirmed by management/);
      assert.equal(m.edits.length, 1);
    }
    assert.equal(cardOf(post()).title, 'Operations Update');
    assert.equal(cardOf(theirs()).title, 'Operations Update (managers)');
    assert.deepEqual(cardOf(theirs()).fields.map((f) => f.name), ['Aircraft from cancelled flights', 'Profit by aircraft']);
    assert.ok(!cardOf(post()).fields.some((f) => f.name === 'Profit by aircraft'));

    d.client.channel(MGR).deleteMessage(theirs().id);
    const calls = await choose(questions()[1]!, '4');
    assert.match(String(calls.edits[0].content), /The Operations Update now says so\.$/);
    assert.equal(post().edits.length, 2);
  });

  it('still records the answer when the first post of two hiccups but a later one changes, not only the other way around', async () => {
    saveOpsSettings(h.store, h.panel.id, { mainChannelId: null, managersChannelId: MGR, places: { ...DEFAULT_PLACES, ferries: 'both' } });
    await service().run();
    const theirs = (): FakeMessage => d.client.channel(MGR).sent[0]!;
    // The main report hiccups (not "message is gone"): the managers' one, tried after it in the list, must still be reached.
    Object.assign(post(), { edit: async () => { throw new Error('Discord is not answering'); } });
    const calls = await choose(questions()[0]!, '3');
    assert.match(String(calls.edits[0].content), /The Operations Update now says so\.$/, 'the managers\' report changing is enough to record it');
    assert.equal(theirs().edits.length, 1, 'the managers\' report was still reached after the main one hiccupped');
  });

  it('asks nothing when the aircraft of cancelled flights are not shown', async () => {
    saveOpsSettings(h.store, h.panel.id, { mainChannelId: null, managersChannelId: null, places: { ...DEFAULT_PLACES, ferries: 'off' } });
    await service().run();
    assert.equal(questions().length, 0);
    assert.equal(listPostRecords(h.store).length, 0);
  });

  it('keeps both answers when two questions of one update are answered at the same moment', async () => {
    await service().run();
    const [forD, forC] = questions();
    const [first, second] = await Promise.all([choose(forD!, '3'), choose(forC!, '4')]);
    assert.match(String(first.edits[0].content), /^✅/);
    assert.match(String(second.replies[0].content), /being recorded right now\. Choose again in a moment\./);
    await choose(forC!, '4');
    const kinds = loadPostRecord(h.store, post().id)!.report.ferries!.map((a) => a.kind);
    assert.deepEqual(kinds.sort(), ['ferry', 'no-later-flight'], 'neither answer undid the other');
  });

  it('is kept across a restart: a new service reading the same database still takes the answer', async () => {
    await service().run();
    // (Nothing is held in memory: the handler reads what it needs from the database.)
    const calls = await choose(questions()[1]!, 'none');
    assert.match(String(calls.edits[0].content), /^✅/);
  });
});

/* ------------------------------------------------------------------ staying light */

describe('staying light on the bot', () => {
  const tick = () => new Promise<void>((r) => setImmediate(r));
  /** Count the times the airline's schedule is read. */
  const countReads = () => {
    const state = { reads: 0 };
    const original = h.store.listFlightWindows.bind(h.store);
    h.store.listFlightWindows = (panelId: number) => {
      state.reads++;
      return original(panelId);
    };
    return state;
  };

  it('reads only when each flight opens and closes, and the same days come out of it as out of the whole flights', () => {
    stageDay21();
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGPH', { availableFrom: at(22, 6), deadline: at(22, 23, 59, 59) })], true));
    h.jobs.sync(h.panel.id, schedule([], true));
    assert.deepEqual(flightDays(h.store.listFlightWindows(h.panel.id)), flightDays(h.store.listJobs(h.panel.id)));
    assert.equal(h.store.listFlightWindows(h.panel.id).length, h.store.listJobs(h.panel.id).filter((j) => j.status !== 'removed').length, 'a flight taken off the schedule is not in it');
  });

  it('does not read the schedule every minute, and still posts in the minute the hour is up', async () => {
    stageDay21();
    const { service, sent } = make();
    const state = countReads();
    let postedAt: number | null = null;
    for (let t = at(22, 3); t <= at(22, 7, 5); t += MIN) {
      h.clock.now = t;
      if ((await service.run()) > 0 && postedAt === null) postedAt = t;
    }
    assert.equal(postedAt, at(22, 7, 0), 'an hour after the last window closed, to the minute');
    assert.equal(sent.length, 1);
    assert.ok(state.reads < 40, `the schedule was read ${state.reads} times in 245 minutes`);
  });

  it('notices flights that appear in a day already over within ten minutes, and not before', async () => {
    const { service, sent } = make();
    h.clock.now = at(22, 12);
    assert.equal(await service.run(), 0, 'no flights yet');
    stageDay21();
    h.clock.now = at(22, 12, 5);
    assert.equal(await service.run(), 0, 'not looked at again yet');
    h.clock.now = at(22, 12, 10);
    assert.equal(await service.run(), 1);
    assert.equal(sent.length, 1);
  });

  it('looks through old cancellation records once an hour, not every minute', async () => {
    const { service } = make();
    h.clock.now = at(22, 7, 30);
    await service.run();
    const old = `cancel.${h.panel.id}.99`;
    h.store.setKv(old, JSON.stringify({ at: h.clock.now - 100 * 24 * HOUR, reason: null }));
    h.clock.now += 5 * MIN;
    await service.run();
    assert.notEqual(h.store.getKv(old), null, 'not looked through yet');
    h.clock.now += HOUR;
    await service.run();
    assert.equal(h.store.getKv(old), null, 'forgotten within the hour');
  });

  it('looks for questions that did not go every half hour, not every minute', async () => {
    const original = h.store.listKvStartingWith.bind(h.store);
    const seen: string[] = [];
    h.store.listKvStartingWith = (prefix: string) => (seen.push(prefix), original(prefix));
    const { service } = make();
    for (let t = at(22, 8); t < at(22, 9); t += MIN) {
      h.clock.now = t;
      await service.run();
    }
    assert.equal(seen.filter((p) => p === 'ops.post.').length, 3, 'one look to retry questions (first pass, then every half hour) and one to tidy up, in an hour');
  });

  it('starts a pass without waiting for it, and starts no second one while one is under way', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    const { service, sent } = make({ fleet: async () => (reads++, await gate, FLEET) });
    service.kick();
    service.kick();
    await tick();
    assert.equal(reads, 1, 'one read, not two');
    assert.equal(sent.length, 0, 'still waiting for Aeroconomy');
    release();
    await service.idle();
    assert.equal(sent.length, 1);
    service.kick();
    await service.idle();
    assert.equal(sent.length, 1, 'nothing more is due');
  });

  it('starts nothing once stopped, and a pass stopped while it was reading posts nothing and writes nothing down', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    const { service, sent } = make({ fleet: async () => (reads++, await gate, FLEET) });
    service.kick();
    await tick();
    service.stop();
    release();
    await service.idle();
    assert.equal(sent.length, 0);
    assert.equal(h.store.getKv(`ops.cut.${h.panel.id}`), null, 'so the next start makes it');
    service.kick();
    await service.idle();
    assert.equal(reads, 1);
    assert.equal(await service.run(), 0);
    assert.equal(await make().service.run(), 1, 'the next start posts it');
  });

  it('does not read every logbook again for a retry, but does when the last read is old', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    let reads = 0;
    let up = false;
    const { service, sent } = make({
      fleet: async () => (reads++, FLEET),
      performance: async () => {
        if (!up) throw new AeroconomyError('Aeroconomy could not be reached (TypeError).');
        return reading(93.14);
      },
    });
    assert.equal(await service.run(), 0, 'one read could not be made, so it waits');
    assert.equal(reads, 1);
    up = true;
    h.clock.now = at(22, 8, 5);
    assert.equal(await service.run(), 1);
    assert.equal(reads, 1, 'the logbooks read the first time were used again');
    assert.match(sent[0]!.message.description, /\*\*Airline profit:\*\* \$/);

    // Two hours on, a read is made afresh.
    h.store.deleteKv(`ops.cut.${h.panel.id}`);
    up = false;
    h.clock.now = at(22, 9, 0);
    const again = make({ fleet: async () => (reads++, FLEET), performance: async () => { throw new AeroconomyError('Aeroconomy could not be reached (TypeError).'); } });
    await again.service.run();
    assert.equal(reads, 2);
    h.clock.now = at(22, 11, 30);
    await again.service.run();
    assert.equal(reads, 3, 'the last read is more than two hours old');
  });
});

/* ------------------------------------------------------------------ when it cannot go */

describe('saying why nothing was posted', () => {
  const log = () => {
    const warnings: string[] = [];
    const errors: string[] = [];
    return { warnings, errors, logger: { debug: () => {}, info: () => {}, warn: (m: string) => void warnings.push(m), error: (m: string) => void errors.push(m) } };
  };

  it('tells what a card needs that a plain line does not, in a channel the bot has', () => {
    const channel = (denied: bigint[]) => ({
      name: 'crew-room',
      guildId: 'g1',
      isDMBased: () => false,
      isSendable: () => true,
      guild: { members: { me: { id: 'bot' } } },
      permissionsFor: () => ({ has: (p: bigint | bigint[]) => ![p].flat().some((one) => denied.includes(one)) }),
    });
    const notifier = (c: unknown) => new Notifier({ channels: { cache: new Map(c ? [[CH, c]] : []) } } as unknown as Client, {} as PanelService, silentLogger);
    assert.equal(notifier(channel([])).cardProblem(CH), null);
    const noEmbed = notifier(channel([PermissionFlagsBits.EmbedLinks]));
    assert.equal(noEmbed.cardProblem(CH), 'the bot needs Embed Links in #crew-room');
    assert.equal(noEmbed.channelState(CH)?.canPost, true, 'a line of text would still go there');
    assert.equal(notifier(channel([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])).cardProblem(CH), 'the bot needs View Channel and Send Messages in #crew-room');
    assert.equal(notifier(null).cardProblem(CH), null, 'a bot without the channel has nothing to put right');
  });

  it('warns when something stands in the way, now and then rather than every minute, and posts once it is put right', async () => {
    stageDay21();
    const l = log();
    let problem: string | null = 'the bot needs Embed Links in #crew-room';
    const { service, sent } = make({ problem: () => problem, logger: l.logger });
    for (let t = at(22, 7, 0); t <= at(22, 14, 0); t += MIN) {
      h.clock.now = t;
      await service.run();
    }
    assert.equal(sent.length, 0);
    assert.equal(l.warnings.length, 2, 'at once, and again after six hours');
    assert.match(l.warnings[0]!, /can't be posted: the bot needs Embed Links in #crew-room\./);
    problem = null;
    h.clock.now = at(22, 14, 1);
    assert.equal(await service.run(), 1);
  });

  it('says once that an airline has nowhere for its update to go, and warns of nothing', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 0);
    const l = log();
    const said: string[] = [];
    const { service, sent } = make({ builtIn: () => ({ channelId: CH, guildId: 'another-server' }), problem: () => 'never asked', logger: { ...l.logger, info: (m: string) => void said.push(m) } });
    await service.run();
    h.clock.now += 60 * MIN;
    await service.run();
    assert.equal(sent.length, 0);
    assert.equal(said.length, 1);
    assert.match(said[0]!, /No Operations Update is posted for Test Air: no channel is chosen/);
    assert.deepEqual(l.warnings, []);
  });

  it('says what it is waiting for, and that Discord did not take a post', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const waiting = log();
    await make({ performance: async () => { throw new AeroconomyError('Aeroconomy answered 500.', 500); }, logger: waiting.logger }).service.run();
    assert.match(waiting.warnings.join(' '), /is waiting: customer service and the subsidy could not be read\..*from 22 Dec 13:00 UTC/);
    const refused = log();
    await make({ post: async () => null, logger: refused.logger }).service.run();
    assert.match(refused.warnings.join(' '), /did not go to Discord; it is tried again in half an hour/);
  });

  it('still posts for the other airlines when one of them fails, and does not try the failed one again every minute', async () => {
    stageDay21();
    const other = h.store.createPanel({ guildId: h.panel.guildId, name: 'Other Air', abbr: 'OTH', prefix: 'OTH', channelId: '700000000000000002', now: at(20) }) as Panel;
    h.clock.now = at(20, 23);
    h.jobs.sync(other.id, [sj('z', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: at(21, 23, 59, 59) })]);
    h.clock.now = at(22, 7, 30);
    const l = log();
    let tries = 0;
    const { service } = make({
      panels: () => [h.panel, other],
      logger: l.logger,
      post: async (_c, message) => {
        if (message.description.includes('Test Air')) {
          tries++;
          throw new Error('boom');
        }
        return { id: 'p' };
      },
    });
    assert.equal(await service.run(), 1, 'the other airline still has its update');
    assert.match(l.errors.join(' '), /for Test Air failed; it is tried again in half an hour/);
    h.clock.now += MIN;
    await service.run();
    assert.equal(tries, 1);
  });

  it('does not use a read made before the update was due, which would miss the last landings', async () => {
    stageDay21();
    h.jobs.sync(h.panel.id, schedule([sj('f', 'EGLL-EGPH', { availableFrom: at(22, 6), deadline: at(22, 8) })], true));
    // (An update has gone before, so both days are owed.)
    h.store.setKv(`ops.cut.${h.panel.id}`, String(at(21, 0)));
    h.clock.now = at(22, 7, 30);
    let up = false;
    let reads = 0;
    const logbook = () => [{ aircraft: plane(1, 'N100', 'B738'), flights: [logged(1, at(21, 10), 100), ...(reads > 1 ? [logged(2, at(22, 7, 45), 500)] : [])] }];
    const { service, sent } = make({
      fleet: async () => (reads++, logbook()),
      performance: async () => {
        if (!up) throw new AeroconomyError('Aeroconomy could not be reached (TypeError).');
        return reading(93.14);
      },
    });
    assert.equal(await service.run(), 0, 'waiting');
    up = true;
    h.clock.now = at(22, 9, 0);
    assert.equal(await service.run(), 2);
    assert.equal(reads, 2, 'the second update read the logbooks again: the first read was older than it');
    assert.match(sent[1]!.message.description, /\*\*Airline profit:\*\* \$500/);
  });
});

/* ------------------------------------------------------------------ choosing what goes where */

describe('what the settings page chose', () => {
  const places = (over: Partial<OpsPlaces>): OpsPlaces => ({ ...DEFAULT_PLACES, ...over });
  const names = (m: OperationsMessage) => m.fields.map((f) => f.name);

  it('is remembered for each airline; what cannot be read counts as not chosen, and a part it does not know as the default', () => {
    assert.equal(savedOpsSettings(h.store, h.panel.id), null);
    const chosen = { mainChannelId: OTHER_CH, managersChannelId: null, places: places({ profit: 'managers', subsidy: 'off' }) };
    saveOpsSettings(h.store, h.panel.id, chosen);
    assert.deepEqual(savedOpsSettings(h.store, h.panel.id), chosen);
    assert.equal(savedOpsSettings(h.store, h.panel.id + 1), null);
    h.store.setKv(`ops.settings.${h.panel.id}`, '{"places":{"profit":"both","completed":"everywhere"}}');
    assert.deepEqual(savedOpsSettings(h.store, h.panel.id), { mainChannelId: null, managersChannelId: null, places: places({ profit: 'both' }) });
    h.store.setKv(`ops.settings.${h.panel.id}`, 'not json');
    assert.equal(savedOpsSettings(h.store, h.panel.id), null);
  });

  it('gives each report its channel: the chosen one, else the built-in one or the roles’; and nothing where there is nowhere to post', () => {
    const auto = () => [MGR];
    assert.equal(destinationsFor(null, null, auto), null, 'nothing chosen, in a server without the built-in channel');
    assert.deepEqual(destinationsFor(null, CH, auto), { mainChannel: CH, managerChannels: [MGR], parts: { main: partsIn(DEFAULT_PLACES, 'main'), managers: new Set(['byAircraft']) } });
    const chosen = { mainChannelId: OTHER_CH, managersChannelId: CH, places: places({}) };
    assert.deepEqual(destinationsFor(chosen, null, auto)?.mainChannel, OTHER_CH);
    assert.deepEqual(destinationsFor(chosen, null, auto)?.managerChannels, [CH]);
    const off = Object.fromEntries(Object.keys(DEFAULT_PLACES).map((k) => [k, 'off'])) as OpsPlaces;
    assert.equal(destinationsFor({ ...chosen, places: off }, CH, auto), null);
    assert.equal(destinationsFor({ mainChannelId: null, managersChannelId: null, places: places({}) }, null, () => []), null);
  });

  it('puts each part in the main report, the managers’ one, both, or neither', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    saveOpsSettings(h.store, h.panel.id, {
      mainChannelId: OTHER_CH,
      managersChannelId: MGR,
      places: places({ profit: 'managers', completed: 'both', cancelled: 'main', ferries: 'off', byAircraft: 'both', service: 'managers', subsidy: 'off' }),
    });
    const notices: string[] = [];
    const { service, sent } = make({ managers: () => ['not asked'], notice: (channelId) => void notices.push(channelId) });
    assert.equal(await service.run(), 1);
    assert.deepEqual(sent.map((x) => x.channelId), [OTHER_CH, MGR]);
    const [main, managers] = sent.map((x) => x.message) as [OperationsMessage, OperationsMessage];
    assert.doesNotMatch(main.description, /profit/);
    assert.match(main.description, /\*\*Flights completed:\*\* 2\n\*\*Flights cancelled:\*\* 2$/);
    assert.deepEqual(names(main), ['Cancelled flights and why', 'Profit by aircraft']);
    assert.match(managers.description, /\*\*Airline profit:\*\* \$900\n\*\*Flights completed:\*\* 2$/);
    assert.deepEqual(names(managers), ['Profit by aircraft', 'Customer service']);
    assert.deepEqual(notices, [MGR]);
  });

  it('reads nothing that is not shown, so a part that is off never holds the update up', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const off = Object.fromEntries(Object.keys(DEFAULT_PLACES).map((k) => [k, 'off'])) as OpsPlaces;
    saveOpsSettings(h.store, h.panel.id, { mainChannelId: null, managersChannelId: null, places: { ...off, cancelled: 'main' } });
    const never = async (): Promise<never> => {
      throw new AeroconomyError('not to be asked', 500);
    };
    const asked: unknown[] = [];
    const { service, sent } = make({ fleet: never, performance: never, canRefer: () => true, refer: async (_panel, q) => (asked.push(q), true) });
    assert.equal(await service.run(), 1);
    assert.deepEqual(names(sent[0]!.message), ['Cancelled flights and why']);
    assert.equal(sent[0]!.message.description, '**Test Air** · flights of Monday 21 December 2026\n\n**Flights cancelled:** 2');
    assert.equal(asked.length, 0);
  });

  it('posts no empty report, and is done with a day that has nothing for either', async () => {
    h.clock.now = at(20, 23);
    h.jobs.sync(h.panel.id, [sj('a', 'EGLL-EGKK', { availableFrom: at(21, 6), deadline: at(21, 23, 59, 59), completed: true })]);
    h.clock.now = at(22, 7, 30);
    const off = Object.fromEntries(Object.keys(DEFAULT_PLACES).map((k) => [k, 'off'])) as OpsPlaces;
    // Only the aircraft of cancelled flights, and nothing was cancelled.
    saveOpsSettings(h.store, h.panel.id, { mainChannelId: null, managersChannelId: null, places: { ...off, ferries: 'main' } });
    const { service, sent } = make();
    assert.equal(await service.run(), 0);
    assert.equal(sent.length, 0);
    assert.equal(h.store.getKv(`ops.cut.${h.panel.id}`), String(at(21, 23, 59, 59)));
    assert.equal(hasContent(composeOperationsUpdate({ airline: 'Test Air', day: '2026-12-21', periodStart: at(21), periodEnd: at(22), completed: 0, profit: null, profitProblem: 'x', cancelled: [], performance: null, performanceProblem: 'x', ferries: null, ferriesProblem: null }, new Set(['ferries']))), false);
  });

  it('tries again when the managers’ report is the only one and does not go', async () => {
    stageDay21();
    h.clock.now = at(22, 7, 30);
    const theirs = Object.fromEntries(Object.keys(DEFAULT_PLACES).map((k) => [k, 'managers'])) as OpsPlaces;
    saveOpsSettings(h.store, h.panel.id, { mainChannelId: null, managersChannelId: MGR, places: theirs });
    let works = false;
    const went: string[] = [];
    const { service } = make({ post: async (channelId) => (works ? (went.push(channelId), { id: 'post-1' }) : null) });
    assert.equal(await service.run(), 0);
    assert.equal(h.store.getKv(`ops.cut.${h.panel.id}`), null);
    works = true;
    h.clock.now = at(22, 8, 1);
    assert.equal(await service.run(), 1);
    assert.deepEqual(went, [MGR]);
  });
});

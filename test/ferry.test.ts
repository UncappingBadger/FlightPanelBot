/** Ferry flights: the `ferry` DM, the Ferry Flights tab, a manager's approval, and what happens once it is flown. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ButtonInteraction, Client, Message, ModalSubmitInteraction } from 'discord.js';
import type { AeroAircraft } from '../src/aeroconomy/account.js';
import type { BotContext } from '../src/discord/context.js';
import { componentHandlers } from '../src/discord/commands/index.js';
import { handleDmMessage } from '../src/discord/dm.js';
import { ADD_FERRY_REQUEST, FERRY_REQUEST, FerryDesk, parseDeadline, REVENUE_FIRST, utcText } from '../src/discord/ferryUi.js';
import { ManagerNoticeCleanup, NOTICE_KEPT_MS } from '../src/discord/managerNotices.js';
import type { Cell, SheetsPort } from '../src/google/sheetsApi.js';
import type { SheetRef } from '../src/jobs/sheet.js';
import { FERRY_WINDOW_MS, FerryError, FerryService, type FlownAboard } from '../src/services/ferry.js';
import { ferryFlightsForPay, freeRow, fullUtc, newFerryCells, parseLandBy, readFerrySheet } from '../src/services/ferrySheet.js';
import { confirmationsFor } from '../src/services/flightMatch.js';
import type { FlightFacts } from '../src/services/fshubDistances.js';
import { Payroll } from '../src/services/payrollService.js';
import { evidenceFor, LOGBOOK_WAIT_MS, verdictOf } from '../src/services/landingCheck.js';
import { SheetWriteBack } from '../src/services/writeback.js';
import { silentLogger } from '../src/util/log.js';
import { FakeUser, fakeComponent, fakeDm, makeDiscordHarness, settle } from './discord-helpers.js';
import { HOUR, makeHarness, T0, type Harness } from './helpers.js';

/* Everything below is made up. */

const MIN = 60_000;
const PILOT = '200000000000000001';
const MANAGER = '200000000000000002';
const OWNER = '200000000000000003';
const OTHER = '200000000000000004';
const ROLE = '300000000000000001';
const CHANNEL = '400000000000000001';

const letters = (i: number) => String.fromCharCode(65 + i);

/** A sheet with a schedule tab (gid 0) and, usually, a Ferry Flights tab (gid 7), held as rows of text. */
class FakeSheet implements SheetsPort {
  readonly grids = new Map<string, string[][]>();
  titles = new Map<string, string>([
    ['0', 'Sign Up'],
    ['7', 'Ferry Flights'],
  ]);
  fail = false;
  /** Cells of the ferry tab that hold a formula, by address: a read that asks for formulas shows these. */
  readonly formulas = new Map<string, string>();
  constructor() {
    this.grids.set('0', [['Route', 'Date', 'Landing Window Zulu', 'Pilot', 'Flight Completed']]);
    this.grids.set('7', [['Pilot', 'Date', 'Route', 'Distance', 'Flight Completed', 'Pilot Pay', 'Pilot Paid'], ...Array.from({ length: 5 }, () => ['', '', '', '', 'FALSE', '', 'FALSE'])]);
  }
  private grid(ref: SheetRef): string[][] {
    if (this.fail) throw new Error('Google is down');
    return this.grids.get(ref.gid ?? '0')!;
  }
  async tabs() {
    return [...this.titles].map(([gid, title]) => ({ gid, title }));
  }
  async tabTitle(ref: SheetRef) {
    return this.titles.get(ref.gid ?? '0')!;
  }
  async readTab(ref: SheetRef, render?: 'FORMATTED_VALUE' | 'FORMULA') {
    const values = this.grid(ref).map((r) => [...r]);
    if (render === 'FORMULA' && ref.gid === '7') for (const [a1, f] of this.formulas) values[Number(a1.slice(1)) - 1]![a1.charCodeAt(0) - 65] = f;
    return { title: await this.tabTitle(ref), values };
  }
  async update(ref: SheetRef, _title: string, cells: Cell[]) {
    const grid = this.grid(ref);
    for (const c of cells) {
      const m = /^([A-Z])(\d+)$/.exec(c.a1)!;
      const col = m[1]!.charCodeAt(0) - 65;
      const row = Number(m[2]) - 1;
      while (grid.length <= row) grid.push([]);
      while (grid[row]!.length <= col) grid[row]!.push('');
      grid[row]![col] = typeof c.value === 'boolean' ? String(c.value).toUpperCase() : String(c.value);
    }
  }
  async columnNumberFormats() {
    return { sheetId: 7, types: new Map<number, string>() };
  }
  async setNumberFormat() {}
  /** A data row of the ferry tab as `heading: value`, empty cells left out. */
  row(n: number): Record<string, string> {
    const [head, ...rest] = this.grids.get('7')!;
    return Object.fromEntries(head!.map((h, i) => [h, rest[n - 2]?.[i] ?? '']).filter(([, v]) => v !== '' && v !== 'FALSE'));
  }
}

const aircraft = (serial: number, registration: string, type: string, airport: string): AeroAircraft => ({ serial, registration, type, airport, ownerType: 'airline', ownerAirlineId: 42, businessId: 1 });

interface World {
  h: Harness;
  sheet: FakeSheet;
  service: FerryService;
  told: Array<{ to: string; text: string }>;
  toManagers: string[];
  fleet: AeroAircraft[];
  books: FlownAboard | null;
  facts: FlightFacts | null;
}

async function world(): Promise<World> {
  const h = await makeHarness();
  h.store.updatePanel(h.panel.id, { fshubAirlineId: 42, sheetId: 'sheet1', sheetGid: '0', writeback: true, fshubConfirm: true });
  h.store.setPilotId(PILOT, 1001, T0);
  const sheet = new FakeSheet();
  const w = {
    h,
    sheet,
    told: [],
    toManagers: [],
    fleet: [aircraft(11, 'G-AAAA', 'A320', 'EGLL'), aircraft(12, 'G-BBBB', 'A320', 'LFPG'), aircraft(13, 'G-CCCC', 'B738', 'EGLL')],
    books: new Map(),
    facts: { distanceNm: 188, landingRate: -150 },
  } as unknown as World;
  w.service = new FerryService({
    store: h.store,
    writeback: new SheetWriteBack(sheet, 'bot@example.com', { logger: silentLogger, settleMs: 0, now: () => h.clock.now }),
    airports: { coords: async (codes) => new Map(codes.filter((c) => c !== 'ZZZZ').map((c) => [c, c === 'LSZH' ? { name: c, lat: 47.46, lon: 8.55 } : { name: c, lat: 51.47, lon: -0.45 }])) },
    aircraft: async () => w.fleet,
    logbooks: async () => w.books,
    facts: async () => w.facts,
    tell: async (to, text) => (w.told.push({ to, text }), true),
    toManagers: async (_p, text) => void w.toManagers.push(text),
    now: () => h.clock.now,
  });
  return w;
}

const panelOf = (w: World) => w.h.store.getPanel(w.h.panel.id)!;
const request = (over: Partial<Parameters<FerryService['create']>[1]> = {}) => ({ discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: 'G-AAAA', serial: 11, ...over });

/** FsHub has the pilot's flight of the ferry's route, landed at `arrivedAt`. */
function flown(w: World, over: Partial<{ id: number; pilot: number; type: string; arrivedAt: number; rate: number; callsign: string }> = {}) {
  const f = { id: 900, pilot: 1001, type: 'A320', arrivedAt: w.h.clock.now - HOUR, rate: -150, callsign: 'TST123', ...over };
  w.h.store.upsertFshubFlights(w.h.panel.id, [{ flightId: f.id, pilotId: f.pilot, pilotName: 'Alex', dep: 'EGLL', arr: 'LSZH', departedAt: f.arrivedAt - HOUR, arrivedAt: f.arrivedAt, aircraftIcao: f.type, aircraftName: null, scheduleStatus: null, landingRate: f.rate, callsign: f.callsign }]);
  return f;
}
const inBook = (serial: number, registration: string) => new Map([[900, { serial, type: 'A320', registration }]]);

describe('the Ferry Flights tab', () => {
  const values = () => new FakeSheet().grids.get('7')!.map((r) => [...r]);

  it('is read by its headings, and the Aircraft and Tail Number columns are added the first time', () => {
    const sheet = readFerrySheet(values())!;
    assert.equal(freeRow(values(), sheet), 2);
    const { cells } = newFerryCells(values(), sheet, { pilot: 'Alex', route: 'egll → lszh', aircraft: 'a320', tail: 'g-aaaa' });
    assert.deepEqual(cells.map((c) => `${c.a1}=${String(c.value)}`), ['H1=Aircraft', 'I1=Tail Number', 'A2=Alex', 'C2=EGLL-LSZH', 'H2=A320', 'I2=G-AAAA']);
  });

  it('gives the pay list its finished rows only', () => {
    const rows = [
      values()[0]!,
      ['Alex', '12/1/2026', 'EGLL-LSZH', '420', 'TRUE', '$2,000', 'FALSE'],
      ['Sam', '', 'EGLL-LSZH', '', 'FALSE', '', 'FALSE'],
      ['Kim', '12/1/2026', 'LFPG-LSZH', '250', 'TRUE', '2000', 'TRUE'],
    ];
    assert.deepEqual(ferryFlightsForPay(rows).map((f) => [f.pilot, f.paid, f.sourceKey]), [
      ['Alex', false, 'FERRY:EGLL-LSZH@2026-12-01#2'],
      ['Kim', true, 'FERRY:LFPG-LSZH@2026-12-01#4'],
    ]);
  });
});

describe('logging a ferry and having it approved', () => {
  let w: World;
  beforeEach(async () => (w = await world()));
  afterEach(() => w.h.close());

  it('writes it on the tab at once, waiting, with the day it was asked for and the straight-line distance', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    assert.equal(ferry.status, 'pending');
    const day = new Date(T0);
    const nm = await w.service.distance('EGLL', 'LSZH');
    assert.ok(nm !== null && nm > 100 && nm !== 188);
    assert.deepEqual(w.sheet.row(2), { Pilot: 'Alex', Date: `${day.getUTCMonth() + 1}/${day.getUTCDate()}/${day.getUTCFullYear()}`, Route: 'EGLL-LSZH', Distance: String(nm), Aircraft: 'A320', 'Tail Number': 'G-AAAA' });
  });

  it('leaves the distance blank, and still logs it, when the airports are not known', async () => {
    const ferry = await w.service.create(panelOf(w), request({ dep: 'EGLL', arr: 'ZZZZ' }));
    assert.equal(ferry.status, 'pending');
    assert.equal(w.sheet.row(2).Distance, undefined);
    assert.equal(w.sheet.row(2).Route, 'EGLL-ZZZZ');
  });

  it('leaves a cell the tab works out with a formula to the tab, and still logs the ferry', async () => {
    const grid = w.sheet.grids.get('7')!;
    w.sheet.formulas.set('D2', '=IF(C2="","",DistanceOf(C2))');
    await w.service.create(panelOf(w), request());
    assert.equal(w.sheet.row(2).Distance, undefined);
    assert.equal(w.sheet.row(2).Route, 'EGLL-LSZH');
    assert.ok(grid.length >= 2);
  });

  it('logs nothing when the sheet cannot be written', async () => {
    await w.service.ferryTab(panelOf(w));
    w.sheet.fail = true;
    await assert.rejects(w.service.create(panelOf(w), request()), FerryError);
    assert.deepEqual(w.h.store.listFerries(w.h.panel.id, ['pending']), []);
  });

  it('logs the same request only once, sent twice in the same moment', async () => {
    const [a, b] = await Promise.allSettled([w.service.create(panelOf(w), request()), w.service.create(panelOf(w), request())]);
    const outcomes = [a, b].map((r) => r.status);
    assert.deepEqual(outcomes.filter((s) => s === 'fulfilled').length, 1, 'exactly one went through');
    const refused = (a.status === 'rejected' ? a : b) as PromiseRejectedResult;
    assert.match(refused.reason.message, /still working on your last ferry request/);
    assert.equal(w.h.store.listFerriesOf(PILOT, ['pending', 'approved']).length, 1, 'only one was logged, not two');
  });

  it('refuses a second one on the route, or for the same aircraft', async () => {
    await w.service.create(panelOf(w), request());
    await assert.rejects(w.service.create(panelOf(w), request({ serial: null, tail: null })), /already have a ferry open/);
    await assert.rejects(w.service.create(panelOf(w), request({ discordId: OTHER, arr: 'LFPG' })), /G-AAAA already has a ferry waiting/);
  });

  it('adds a row at the end of a tab that has no empty one left, and it stays there', async () => {
    w.sheet.grids.set('7', [w.sheet.grids.get('7')![0]!, ['Sam', '11/1/2026', 'LFPG-EGLL', '188', 'TRUE', '2000', 'TRUE']]);
    await w.service.create(panelOf(w), request());
    assert.equal(w.sheet.row(3).Pilot, 'Alex');
    assert.equal(w.sheet.row(3).Route, 'EGLL-LSZH');
    assert.equal(w.sheet.row(2).Pilot, 'Sam', 'the row above is as it was');
    assert.deepEqual(w.sheet.row(4), {}, 'and nothing was moved further down');
  });

  it('keeps the row when approved, with 48 hours to fly it, and only once', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    const approved = w.service.approve(ferry.id, MANAGER)!;
    assert.equal(approved.status, 'approved');
    assert.equal(approved.deadline, w.h.clock.now + FERRY_WINDOW_MS, '48 hours on when none is given');
    assert.equal(w.service.approve(ferry.id, MANAGER), null);
    assert.equal(await w.service.deny(ferry.id, MANAGER), null);
    assert.equal(w.sheet.row(2).Pilot, 'Alex');
  });

  it('lets the manager set when it has to be landed by, within reason', async () => {
    const a = await w.service.create(panelOf(w), request());
    assert.throws(() => w.service.approve(a.id, MANAGER, w.h.clock.now - 1), /already passed/);
    assert.throws(() => w.service.approve(a.id, MANAGER, w.h.clock.now + 31 * 24 * HOUR), /more than 30 days/);
    assert.equal(w.h.store.getFerry(a.id)!.status, 'pending');
    const until = w.h.clock.now + 6 * 24 * HOUR;
    assert.equal(w.service.approve(a.id, MANAGER, until)!.deadline, until);
  });

  it('takes the row off when denied or cancelled', async () => {
    const a = await w.service.create(panelOf(w), request());
    assert.equal((await w.service.deny(a.id, MANAGER))!.status, 'denied');
    assert.deepEqual(w.sheet.row(2), {});
    const b = await w.service.create(panelOf(w), request());
    assert.equal(await w.service.cancel(b), 'cleared');
    assert.deepEqual(w.sheet.row(2), {});
    assert.deepEqual(w.toManagers, []);
  });

  it('offers the aircraft of the type that are at the departure airport, of the very type first', async () => {
    w.fleet = [aircraft(1, 'G-AAAA', 'A320', 'EGLL'), aircraft(2, 'G-DDDD', 'A320', 'EGLL'), aircraft(3, 'G-NEO', 'A20N', 'EGLL')];
    assert.deepEqual((await w.service.aircraftAt(panelOf(w), 'A320', 'EGLL'))!.here.map((a) => a.tail), ['G-AAAA', 'G-DDDD']);
    // An A20N will do where there is no A320, but a B738 is never offered for a B38M, nor counted as one the airline has.
    w.fleet = [aircraft(3, 'G-NEO', 'A20N', 'EGLL'), aircraft(13, 'G-CCCC', 'B738', 'EGLL')];
    assert.deepEqual((await w.service.aircraftAt(panelOf(w), 'A320', 'EGLL'))!.here.map((a) => a.tail), ['G-NEO']);
    assert.deepEqual(await w.service.aircraftAt(panelOf(w), 'B38M', 'EGLL'), { inFleet: false, here: [] });
    assert.deepEqual(await w.service.aircraftAt(panelOf(w), 'A320', 'LSZH'), { inFleet: true, here: [] });
    assert.equal((await w.service.aircraftAt(panelOf(w), 'C172', 'EGLL'))!.inFleet, false);
  });
});

describe('once an approved ferry is flown', () => {
  let w: World;
  let id: number;
  beforeEach(async () => {
    w = await world();
    const ferry = await w.service.create(panelOf(w), request());
    id = ferry.id;
    w.service.approve(id, MANAGER);
    w.h.clock.now += 5 * HOUR;
  });
  afterEach(() => w.h.close());
  const status = () => w.h.store.getFerry(id)!.status;

  it('fills in the day, distance, tick and pay, and tells the pilot', async () => {
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(status(), 'completed');
    assert.deepEqual(w.sheet.row(2), { Pilot: 'Alex', Date: '11/11/2026', Route: 'EGLL-LSZH', Distance: '188', 'Flight Completed': 'TRUE', 'Pilot Pay': '2000', Aircraft: 'A320', 'Tail Number': 'G-AAAA' });
    assert.match(w.told.at(-1)!.text, /logged as flown: 188 nm\. Pay: \*\*\$2,000\*\*/);
    await w.service.run();
    assert.equal(w.told.length, 1, 'once');
  });

  it('puts the day right when it was flown on another day than it was asked for', async () => {
    w.h.clock.now += 20 * HOUR;
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(status(), 'completed');
    assert.equal(w.sheet.row(2).Date, '11/12/2026');
    assert.equal(w.sheet.row(2).Distance, '188');
  });

  it('never replaces a day or a distance somebody else wrote', async () => {
    const grid = w.sheet.grids.get('7')!;
    grid[1]![grid[0]!.indexOf('Date')] = '11/9/2026';
    grid[1]![grid[0]!.indexOf('Distance')] = '999';
    w.h.clock.now += 20 * HOUR;
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(status(), 'completed');
    assert.deepEqual([w.sheet.row(2).Date, w.sheet.row(2).Distance, w.sheet.row(2)['Pilot Pay']], ['11/9/2026', '999', '2000']);
  });

  it('pays by distance, as a flight that earned nothing is', async () => {
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    w.facts = { distanceNm: 1600, landingRate: -150 };
    await w.service.run();
    assert.equal(w.sheet.row(2)['Pilot Pay'], '4000');
  });

  it('cuts the pay for a hard landing where safety pay is on, and leaves it blank without a rate to trust', async () => {
    w.h.store.updatePanel(w.h.panel.id, { safetyPaySince: T0 - HOUR, safetyLossTier1: 25 });
    flown(w, { rate: -550 });
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(w.sheet.row(2)['Pilot Pay'], '1500');
    assert.match(w.told.at(-1)!.text, /cut for a hard landing/);
  });

  it('writes what the landing took off in a Safety Deductions column, where the airline has that written down', async () => {
    w.h.store.updatePanel(w.h.panel.id, { safetyPaySince: T0 - HOUR, safetyLossTier1: 25, safetyDeductions: true });
    w.sheet.grids.get('7')![0]!.push('Aircraft', 'Tail Number', 'Safety Deductions');
    flown(w, { rate: -550 });
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(w.sheet.row(2)['Pilot Pay'], '1500');
    assert.equal(w.sheet.row(2)['Safety Deductions'], '500');
  });

  it('ticks it but leaves the pay to a manager when safety pay is on and there is no landing rate', async () => {
    w.h.store.updatePanel(w.h.panel.id, { safetyPaySince: T0 - HOUR });
    flown(w, { rate: 0 });
    w.books = inBook(11, 'G-AAAA');
    w.facts = { distanceNm: 188, landingRate: null };
    await w.service.run();
    assert.equal(w.sheet.row(2)['Flight Completed'], 'TRUE');
    assert.equal(w.sheet.row(2)['Pilot Pay'], undefined);
    assert.match(w.toManagers[0]!, /left the pay blank/);
  });

  it('goes on the pay list, and is ticked as paid on the ferry tab', async () => {
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    const SHEET = 'sheet1';
    w.sheet.grids.get('0')![0]!.push('Pilot Pay', 'Pilot Paid');
    w.sheet.grids.set('9', [
      ['Pilot', 'FSHUB ID', 'Bank Acct'],
      ['Alex', '1001', '2002-0001111'],
    ]);
    w.h.store.savePayrollSettings(w.h.panel.id, { sourceAccount: '9954-0000001', infoSheetId: SHEET, infoGid: '9' });
    const paid: number[] = [];
    const fetchFn = (async (url: string) => {
      const gid = /gid=(\d+)/.exec(String(url))![1]!;
      return new Response(w.sheet.grids.get(gid)!.map((r) => r.join(',')).join('\n'), { status: 200, headers: { 'content-type': 'text/csv' } });
    }) as unknown as typeof fetch;
    const writeback = new SheetWriteBack(w.sheet, 'bot@example.com', { logger: silentLogger, settleMs: 0, now: () => w.h.clock.now });
    const payroll = new Payroll({
      store: w.h.store,
      gateway: { connected: true, pay: async (r) => (paid.push(r.cents), { ok: true, reference: 'r1' }) },
      writeback,
      fetchFn,
      now: () => w.h.clock.now,
    });
    const settings = w.h.store.getPayrollSettings(w.h.panel.id)!;
    const draft = await payroll.prepare(panelOf(w), settings);
    assert.deepEqual(draft.lines.map((l) => [l.pilot, l.cents, l.flags, l.dep, l.arr, l.sourceKey]), [['Alex', 200000, [], 'EGLL', 'LSZH', 'FERRY:EGLL-LSZH@2026-11-11#2']]);
    const outcome = await payroll.pay(panelOf(w), settings, draft.lines);
    assert.deepEqual(paid, [200000]);
    assert.deepEqual(outcome.tick, { done: [2], already: [], left: [] });
    assert.equal(w.sheet.row(2)['Pilot Paid'], 'TRUE');
    assert.deepEqual((await payroll.prepare(panelOf(w), settings)).lines, []);
  });

  it('only counts a flight by that pilot, of that type, landed in time', async () => {
    flown(w, { id: 901, pilot: 7 });
    flown(w, { id: 902, type: 'B738' });
    flown(w, { id: 903, arrivedAt: T0 - 2 * HOUR });
    w.books = new Map([901, 902, 903].map((n) => [n, { serial: 11, type: 'A320', registration: 'G-AAAA' }]));
    await w.service.run();
    assert.equal(status(), 'approved');
  });

  it('does not count one flown in another tail, and says so once', async () => {
    flown(w);
    w.books = inBook(12, 'G-BBBB');
    await w.service.run();
    await w.service.run();
    assert.equal(status(), 'approved');
    assert.equal(w.toManagers.length, 1);
    assert.match(w.toManagers[0]!, /flown in G-BBBB, not G-AAAA/);
  });

  it('says each of two flights in the wrong tail once, not the two in turns', async () => {
    flown(w, { id: 900, arrivedAt: w.h.clock.now - 2 * HOUR });
    flown(w, { id: 901, arrivedAt: w.h.clock.now - HOUR });
    w.books = new Map([900, 901].map((id) => [id, { serial: 12, type: 'A320', registration: 'G-BBBB' }]));
    for (let pass = 0; pass < 4; pass++) await w.service.run();
    assert.equal(w.toManagers.length, 2);
    assert.equal(w.told.length, 2);
  });

  it('waits for the logbook, then says it is in none', async () => {
    flown(w, { arrivedAt: w.h.clock.now - 10 * MIN });
    await w.service.run();
    assert.deepEqual(w.toManagers, []);
    w.h.clock.now += LOGBOOK_WAIT_MS;
    await w.service.run();
    assert.match(w.toManagers[0]!, /not in the logbook/);
  });

  it('drops it once its time has passed unflown, off the sheet', async () => {
    w.h.clock.now += FERRY_WINDOW_MS + 2 * HOUR;
    w.h.store.updatePanel(w.h.panel.id, { fshubFlightsAt: w.h.clock.now, fshubFlightsNote: null });
    await w.service.run();
    assert.equal(status(), 'expired');
    assert.deepEqual(w.sheet.row(2), {});
    assert.match(w.told.at(-1)!.text, /was not flown by <t:\d+:F>/);
  });

  it('counts a flight landed inside the time the manager set, and drops it at that time and not 48 hours on', async () => {
    const later = await w.service.create(panelOf(w), request({ discordId: OTHER, arr: 'LFPG', tail: null, serial: null }));
    w.h.store.updatePanel(w.h.panel.id, { fshubFlightsAt: w.h.clock.now + 200 * HOUR, fshubFlightsNote: null });
    w.service.approve(later.id, MANAGER, w.h.clock.now + 10 * HOUR);
    w.h.clock.now += 12 * HOUR;
    await w.service.run();
    assert.equal(w.h.store.getFerry(later.id)!.status, 'expired', 'ten hours were given, not 48');
    assert.equal(status(), 'approved', 'the other one still has its 48 hours');
  });

  it('does not call it unflown until FsHub has been read after the window, and leaves the row if it never can be', async () => {
    w.h.clock.now += FERRY_WINDOW_MS + 2 * HOUR;
    // Never read, read before the window closed, a failed read, and reading switched off: none of these say it was not flown.
    const unread = [
      {},
      { fshubFlightsAt: w.h.clock.now - 10 * HOUR },
      { fshubFlightsAt: w.h.clock.now, fshubFlightsNote: 'FsHub is busy' },
      { fshubFlightsAt: w.h.clock.now, fshubFlightsNote: null, fshubConfirm: false },
    ];
    for (const patch of unread) {
      w.h.store.updatePanel(w.h.panel.id, patch);
      await w.service.run();
      assert.equal(status(), 'approved');
    }
    w.h.clock.now += 3 * 24 * HOUR;
    await w.service.run();
    assert.equal(status(), 'expired');
    assert.equal(w.sheet.row(2).Pilot, 'Alex', 'the row stays');
    assert.match(w.toManagers.at(-1)!, /couldn't confirm .* check it and fill it in by hand/);
  });

  it('is not offered where FsHub flights are not being read', () => {
    assert.equal(w.service.unavailable(panelOf(w)), null);
    w.h.store.updatePanel(w.h.panel.id, { fshubConfirm: false });
    assert.match(w.service.unavailable(panelOf(w))!, /switched off/);
  });

  it('keeps that landing to itself: it confirms no scheduled flight, and counts as scheduled for the landing check', async () => {
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    const landing = w.h.store.listFshubFlights(w.h.panel.id, 'EGLL', 'LSZH', 0, w.h.clock.now)[0]!;
    assert.equal(verdictOf(evidenceFor(w.h.store, panelOf(w), landing, { kind: 'company', type: 'A320' }, w.h.clock.now)), 'airline');
    await w.service.run();
    assert.ok(w.h.store.ferryFlightIds(w.h.panel.id).has(900));
    assert.equal(confirmationsFor(w.h.store, panelOf(w), [], w.h.clock.now).size, 0);
  });
});

/* ------------------------------------------------------------------ the DM conversation and the buttons */

interface Fakes {
  desk: FerryDesk;
  ctx: BotContext;
  dms: Map<string, string[]>;
  posts: Array<{ channel: string; id: string; content: string; roles: string[] }>;
  edits: Array<{ id: string; content: string }>;
}

function discord(w: World): Fakes {
  const dms = new Map<string, string[]>();
  const posts: Fakes['posts'] = [];
  const edits: Fakes['edits'] = [];
  const user = (id: string) => ({ id, send: async (m: { content: string }) => (dms.set(id, [...(dms.get(id) ?? []), m.content]), { id: `dm${dms.get(id)!.length}`, channelId: `dmc-${id}` }) });
  const member = (id: string) => ({ id, displayName: 'Alex', user: { globalName: 'Alex' }, permissions: { has: () => false }, roles: { cache: new Map(id === MANAGER || id === PILOT ? [[ROLE, {}]] : []) } });
  const guild = { id: w.h.panel.guildId, ownerId: OWNER, members: { fetch: async (id: string) => member(id) }, roles: { cache: new Map() } };
  const channel = {
    permissionsFor: () => ({ has: () => true }),
    send: async (m: { content: string; allowedMentions: { roles?: string[] } }) => {
      posts.push({ channel: CHANNEL, id: `m${posts.length + 1}`, content: m.content, roles: m.allowedMentions.roles ?? [] });
      return { id: `m${posts.length}` };
    },
    messages: { edit: async (id: string, m: { content: string }) => void edits.push({ id, content: m.content }) },
  };
  const client = { guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild }, channels: { fetch: async () => channel }, users: { fetch: async (id: string) => user(id) } } as unknown as Client;
  const desk = new FerryDesk(w.service, client, () => w.h.clock.now);
  const ctx = { store: w.h.store, log: silentLogger } as unknown as BotContext;
  return { desk, ctx, dms, posts, edits };
}

const dm = (f: Fakes, id: string) => ({ author: { id, username: 'alex', globalName: 'Alex', send: async (m: { content: string }) => void f.dms.set(id, [...(f.dms.get(id) ?? []), m.content]) } }) as unknown as Message;
const last = (f: Fakes, id: string) => f.dms.get(id)!.at(-1)!;
/** A button pressed: what was said, and the form it opened (its ID, title and the time it suggests). */
const click = async (f: Fakes, who: string, action: string, ferry: number) => {
  const answers: string[] = [];
  let form: { id: string; title: string; value: string } | null = null;
  const i: Record<string, unknown> = {
    customId: `ferry:${action}:${ferry}`,
    user: { id: who, username: 'sam', globalName: 'Sam' },
    member: { roles: { cache: new Map(who === MANAGER || who === PILOT ? [[ROLE, {}]] : []) } },
    memberPermissions: { has: () => false },
    deferred: false,
    replied: false,
    reply: async (m: { content: string }) => {
      i.replied = true;
      answers.push(m.content);
    },
    deferReply: async () => {
      i.deferred = true;
    },
    editReply: async (m: { content: string }) => void answers.push(m.content),
    isButton: () => true,
    isModalSubmit: () => false,
    showModal: async (m: { toJSON(): { custom_id: string; title: string; components: Array<{ components: Array<{ value: string }> }> } }) => {
      const j = m.toJSON();
      form = { id: j.custom_id, title: j.title, value: j.components[0]!.components[0]!.value };
    },
  };
  await f.desk.press(f.ctx, i as unknown as ButtonInteraction);
  return { text: answers.join('\n'), form };
};
const press = async (f: Fakes, who: string, action: string, ferry: number) => (await click(f, who, action, ferry)).text;
/** The approval form sent back with this time typed in. */
const answerForm = async (f: Fakes, who: string, ferry: number, text: string) => {
  const answers: string[] = [];
  const i: Record<string, unknown> = {
    customId: `ferry:until:${ferry}`,
    user: { id: who, username: 'sam', globalName: 'Sam' },
    member: { roles: { cache: new Map(who === MANAGER || who === PILOT ? [[ROLE, {}]] : []) } },
    memberPermissions: { has: () => false },
    deferred: false,
    replied: false,
    reply: async (m: { content: string }) => {
      i.replied = true;
      answers.push(m.content);
    },
    deferReply: async () => {
      i.deferred = true;
    },
    editReply: async (m: { content: string }) => void answers.push(m.content),
    isButton: () => false,
    isModalSubmit: () => true,
    fields: { getTextInputValue: () => text },
  };
  await f.desk.press(f.ctx, i as unknown as ModalSubmitInteraction);
  return answers.join('\n');
};

describe('the ferry direct message', () => {
  let w: World;
  let f: Fakes;
  beforeEach(async () => {
    w = await world();
    f = discord(w);
    w.h.store.saveRoleAccess({ guildId: w.h.panel.guildId, roleId: ROLE, channelId: CHANNEL, panelIds: [w.h.panel.id], tasks: ['ferry'], now: T0 });
  });
  afterEach(() => w.h.close());

  it('is the word ferry, with cancel', () => {
    for (const t of ['ferry', 'Ferry', '/ferry', 'ferry cancel', 'ferry cancel EGLL-LSZH']) assert.match(t, FERRY_REQUEST);
    assert.ok(!FERRY_REQUEST.test('ferryman'));
  });

  const say = (text: string) => f.desk.reply(f.ctx, dm(f, PILOT), text);

  it('asks for the airports and the type, logs the ferry and asks a manager', async () => {
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    assert.match(last(f, PILOT), /departure airport/);
    assert.match(last(f, PILOT), /All revenue-generating flights must be completed as a priority before you complete a ferry flight/);
    await say('egll');
    await say('zzzz');
    assert.match(last(f, PILOT), /don't know an airport/);
    await say('lszh');
    await say('a320');
    const [ferry] = w.h.store.listFerries(w.h.panel.id, ['pending']);
    assert.equal(ferry!.tail, 'G-AAAA', 'the only one at the airport');
    assert.match(last(f, PILOT), /Logged: \*\*EGLL → LSZH\*\*/);
    assert.ok(last(f, PILOT).includes(REVENUE_FIRST), 'the reminder comes with the confirmation too');
    assert.equal(f.posts.length, 1);
    assert.deepEqual(f.posts[0]!.roles, [ROLE]);
    assert.match(f.posts[0]!.content, /Ferry flight to approve[\s\S]*Aircraft:\*\* A320 G-AAAA[\s\S]*about \$2,000/);
    assert.equal(f.desk.hasDraft(PILOT), false);
  });

  describe('the approval request, in a channel that is tidied after a day', () => {
    const deleted: string[] = [];
    const tidy = () => new ManagerNoticeCleanup(w.h.store, { channels: { fetch: async () => ({ messages: { delete: async (id: string) => void deleted.push(id) } }) } }, silentLogger, () => w.h.clock.now).run();
    const ask = async () => {
      deleted.length = 0;
      await f.desk.command(f.ctx, dm(f, PILOT), '');
      for (const t of ['EGLL', 'LSZH', 'A320']) await say(t);
      return w.h.store.listFerries(w.h.panel.id, ['pending'])[0]!;
    };

    it('stays for as long as nobody has answered it, because its buttons are the only way to approve', async () => {
      await ask();
      w.h.clock.advance(10 * NOTICE_KEPT_MS);
      await tidy();
      assert.deepEqual(deleted, []);
    });

    it('goes once it has been answered and is a day old, not before', async () => {
      const ferry = await ask();
      await press(f, MANAGER, 'deny', ferry.id);
      w.h.clock.advance(NOTICE_KEPT_MS - 60_000);
      await tidy();
      assert.deepEqual(deleted, [], 'the answer stays readable for the rest of the day');
      w.h.clock.advance(2 * 60_000);
      await tidy();
      assert.deepEqual(deleted, ['m1']);
    });

    it('is not what a warning is: that one has an Acknowledge button and stays, while news of a sign-up goes', async () => {
      deleted.length = 0;
      await f.desk.toManagers(f.ctx, panelOf(w), 'please fill the pay in', { acknowledge: true });
      await f.desk.toManagers(f.ctx, panelOf(w), 'somebody signed up');
      assert.match(f.posts[0]!.content, /please fill the pay in\n-# Press \*\*Acknowledge\*\*/);
      assert.doesNotMatch(f.posts[1]!.content, /Acknowledge/);
      w.h.clock.advance(10 * NOTICE_KEPT_MS);
      await tidy();
      assert.deepEqual(deleted, ['m2']);
    });

    it('goes at once when it is answered after more than a day', async () => {
      const ferry = await ask();
      w.h.clock.advance(3 * NOTICE_KEPT_MS);
      await answerForm(f, MANAGER, ferry.id, utcText(w.h.clock.now + 48 * HOUR));
      assert.equal(w.h.store.getFerry(ferry.id)!.status, 'approved');
      await tidy();
      assert.deepEqual(deleted, ['m1']);
    });
  });

  it('asks which tail number when two of the type are at the airport', async () => {
    w.fleet = [aircraft(11, 'G-AAAA', 'A320', 'EGLL'), aircraft(14, 'G-DDDD', 'A320', 'EGLL')];
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    for (const t of ['EGLL', 'LSZH', 'A320']) await say(t);
    assert.match(last(f, PILOT), /There are 2 of those at \*\*EGLL\*\*[\s\S]*1\.\*\* G-AAAA[\s\S]*2\.\*\* G-DDDD/);
    assert.deepEqual(w.h.store.listFerries(w.h.panel.id, ['pending']), []);
    await say('G-ZZZZ');
    assert.match(last(f, PILOT), /not one of the aircraft/);
    await say('gdddd');
    assert.equal(w.h.store.listFerries(w.h.panel.id, ['pending'])[0]!.serial, 14);
  });

  it('refuses a type the airline does not have, and says when none is at the airport', async () => {
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    for (const t of ['EGLL', 'LSZH', 'C172']) await say(t);
    assert.match(last(f, PILOT), /has no C172/);
    w.fleet = [aircraft(12, 'G-BBBB', 'A320', 'LFPG')];
    await say('A320');
    assert.equal(w.h.store.listFerries(w.h.panel.id, ['pending'])[0]!.tail, null);
    assert.match(f.posts[0]!.content, /Aeroconomy shows no A320 of yours at EGLL/);
  });

  it('needs a FsHub pilot ID first, and a Ferry Flights tab', async () => {
    await f.desk.command(f.ctx, dm(f, OTHER), '');
    assert.match(last(f, OTHER), /FsHub pilot ID/);
    w.sheet.titles.delete('7');
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    assert.match(last(f, PILOT), /Ferry Flights/);
    assert.equal(f.desk.hasDraft(PILOT), false);
  });

  const log = async () => {
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    for (const t of ['EGLL', 'LSZH', 'A320']) await say(t);
    return w.h.store.listFerries(w.h.panel.id, ['pending'])[0]!.id;
  };

  it('lets a manager approve it, but not the pilot their own, nor anyone without the task', async () => {
    const id = await log();
    assert.match(await press(f, OTHER, 'approve', id), /can't approve ferry flights/);
    assert.match(await press(f, PILOT, 'approve', id), /your own ferry/);
    const opened = await click(f, MANAGER, 'approve', id);
    assert.equal(opened.text, '', 'the form comes first, so nothing is said yet');
    assert.equal(w.h.store.getFerry(id)!.status, 'pending');
    const until = w.h.clock.now + 3 * 24 * HOUR;
    assert.match(await answerForm(f, MANAGER, id, utcText(until)), /Approved, to be landed by <t:\d+:F>\. The pilot has been told/);
    assert.equal(w.h.store.getFerry(id)!.deadline, Math.floor(until / 60_000) * 60_000);
    assert.match(last(f, PILOT), /is approved\. Fly it and land by <t:\d+:F>/);
    assert.match(f.edits[0]!.content, /Approved\*\* by Sam.*To be landed by <t:\d+:F>/);
    assert.match(await press(f, MANAGER, 'deny', id), /already been dealt with \(approved\)/);
    assert.match(await answerForm(f, MANAGER, id, utcText(until)), /already been dealt with \(approved\)/);
  });

  it('asks when it has to be landed by, suggesting 48 hours on', async () => {
    const id = await log();
    const opened = await click(f, MANAGER, 'approve', id);
    assert.deepEqual(opened.form, { id: `ferry:until:${id}`, title: 'Approve EGLL → LSZH', value: utcText(w.h.clock.now + FERRY_WINDOW_MS) });
    assert.match(f.posts[0]!.content, /Approve\*\* asks for the date and time \(UTC\) it has to be landed by, and suggests 48 hours from now/);
  });

  it('keeps the form to people who may approve, and refuses a time it cannot use without changing anything', async () => {
    const id = await log();
    assert.match(await answerForm(f, OTHER, id, utcText(w.h.clock.now + 5 * HOUR)), /can't approve ferry flights/);
    const bad: Array<[string, RegExp]> = [
      ['tomorrow', /couldn't read `tomorrow`/],
      ['2026-13-40 10:00', /couldn't read|not a real date/],
      ['2026-02-30 10:00', /not a real date and time/],
      ['2026-11-11 25:00', /not a real date and time/],
      [utcText(w.h.clock.now - HOUR), /has already passed/],
      [utcText(w.h.clock.now + 31 * 24 * HOUR), /more than 30 days away/],
      ['2026-11-12 `x`', /couldn't read `2026-11-12 'x'`/],
    ];
    for (const [text, said] of bad) {
      assert.match(await answerForm(f, MANAGER, id, text), said, text);
      assert.equal(w.h.store.getFerry(id)!.status, 'pending', text);
    }
    assert.match(await answerForm(f, MANAGER, id, utcText(w.h.clock.now + 5 * HOUR)), /Approved, to be landed by/);
  });

  it('reads the times managers write', () => {
    const now = Date.UTC(2026, 10, 11, 10, 0);
    const at = (text: string) => parseDeadline(text, now);
    assert.deepEqual(at('2026-11-13 18:30'), { at: Date.UTC(2026, 10, 13, 18, 30) });
    assert.deepEqual(at(' 2026-11-13T18:30Z '), { at: Date.UTC(2026, 10, 13, 18, 30) });
    assert.deepEqual(at('2026-11-13 18:30 UTC'), { at: Date.UTC(2026, 10, 13, 18, 30) });
    assert.deepEqual(at('2026-12-3 6:05'), { at: Date.UTC(2026, 11, 3, 6, 5) }, 'a single digit is fine');
    assert.deepEqual(at('2026-11-13'), { at: Date.UTC(2026, 10, 13, 23, 59) }, 'a date alone means the end of that day');
    assert.ok('error' in at('2026-11-11 09:59'), 'passed');
    assert.equal(utcText(Date.UTC(2026, 10, 13, 8, 5)), '2026-11-13 08:05');
  });

  it('takes a denied one off the sheet and tells the pilot', async () => {
    const id = await log();
    assert.match(await press(f, MANAGER, 'deny', id), /Denied/);
    assert.match(last(f, PILOT), /denied by your airline's management/);
    assert.deepEqual(w.sheet.row(2), {});
    assert.equal(w.h.store.getFerry(id)!.status, 'denied');
  });

  it('lets the pilot cancel, and says so where the approval was asked', async () => {
    await log();
    await f.desk.command(f.ctx, dm(f, PILOT), 'cancel');
    assert.match(last(f, PILOT), /Cancelled your ferry EGLL → LSZH/);
    assert.match(f.edits[0]!.content, /Cancelled by the pilot/);
    assert.deepEqual(w.sheet.row(2), {});
  });

  it('asks the server owner by direct message when no role is ticked for it', async () => {
    const role = w.h.store.listRoleAccess(w.h.panel.guildId)[0]!;
    w.h.store.saveRoleAccess({ guildId: role.guildId, roleId: ROLE, channelId: CHANNEL, panelIds: [w.h.panel.id], tasks: ['reports'], now: T0 });
    await log();
    assert.equal(f.posts.length, 0);
    assert.match(last(f, OWNER), /Ferry flight to approve/);
  });
});

describe('adding the deductions missed on finished ferries', () => {
  let w: World;
  let writeback: SheetWriteBack;
  beforeEach(async () => {
    w = await world();
    writeback = new SheetWriteBack(w.sheet, 'bot@example.com', { logger: silentLogger, settleMs: 0, now: () => w.h.clock.now });
    // Safety pay on, but deductions not yet written down: a hard landing cuts the pay and records nothing.
    w.h.store.updatePanel(w.h.panel.id, { safetyPaySince: T0 - HOUR, safetyLossTier1: 25 });
    const ferry = await w.service.create(panelOf(w), request());
    w.service.approve(ferry.id, MANAGER);
    w.sheet.grids.get('7')![0]!.push('Safety Deductions');
    w.h.clock.now += 5 * HOUR;
    flown(w, { rate: -550 });
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    w.h.store.updatePanel(w.h.panel.id, { safetyDeductions: true });
  });
  afterEach(() => w.h.close());

  const look = async () => (await w.service.missingDeductions(panelOf(w)))!;
  const writes = (found: Awaited<ReturnType<typeof look>>) => found.fills.map((f) => ({ row: f.row, pilot: f.pilot, route: f.route, day: f.day, pay: f.pay, value: f.deduction }));
  const cell = (heading: string, value: string) => {
    const grid = w.sheet.grids.get('7')!;
    grid[1]![grid[0]!.indexOf(heading)] = value;
  };

  it('finds the one missed, writes it, and then says it is there', async () => {
    assert.equal(w.sheet.row(2)['Pilot Pay'], '1500');
    assert.equal(w.sheet.row(2)['Safety Deductions'], undefined);
    const found = await look();
    assert.deepEqual(found.fills.map((f) => [f.row, f.pilot, f.route, f.tier, f.fpm, f.pay, f.normal, f.deduction]), [[2, 'Alex', 'EGLL-LSZH', 'tier1', 550, 1500, 2000, 500]]);
    assert.deepEqual([found.matched, found.gid, found.problem], [1, '7', null]);
    const done = await writeback.fillFerryDeductions(panelOf(w), found.gid!, writes(found));
    assert.deepEqual([done.written.map((x) => x.value), done.skipped], [[500], []]);
    assert.equal(w.sheet.row(2)['Safety Deductions'], '500');
    assert.equal(w.sheet.row(2)['Pilot Pay'], '1500');
    const again = await look();
    assert.deepEqual([again.already, again.fills.length], [1, 0]);
  });

  it('leaves alone a pay the cut does not explain, one paid in full, an empty one and a soft landing', async () => {
    const counts = async () => {
      const f = await look();
      return { fills: f.fills.length, differs: f.differs, paidInFull: f.paidInFull, unpaid: f.unpaid, uncut: f.uncut };
    };
    const none = { fills: 0, differs: 0, paidInFull: 0, unpaid: 0, uncut: 0 };
    cell('Pilot Pay', '1999');
    assert.deepEqual(await counts(), { ...none, differs: 1 });
    cell('Pilot Pay', '$2,000');
    assert.deepEqual(await counts(), { ...none, paidInFull: 1 });
    cell('Pilot Pay', '');
    assert.deepEqual(await counts(), { ...none, unpaid: 1 });
    w.h.store.updateFerry(w.h.store.listFerries(w.h.panel.id, ['completed'])[0]!.id, { landingRate: -150 });
    assert.deepEqual(await counts(), { ...none, uncut: 1 });
  });

  it('writes nothing once the pay has changed since it looked', async () => {
    const found = await look();
    cell('Pilot Pay', '$9,999');
    const done = await writeback.fillFerryDeductions(panelOf(w), found.gid!, writes(found));
    assert.deepEqual([done.written, done.skipped.map((x) => x.reason)], [[], ['pay-changed']]);
    assert.equal(w.sheet.row(2)['Safety Deductions'], undefined);
  });

  it('says why when the tab has no Safety Deductions column', async () => {
    const grid = w.sheet.grids.get('7')!;
    grid[0]![grid[0]!.indexOf('Safety Deductions')] = 'Notes';
    assert.match((await look()).problem!, /no Safety Deductions column, so no ferry flight was looked at/);
  });

  it('has nothing to say while safety pay is off', async () => {
    w.h.store.updatePanel(w.h.panel.id, { safetyPaySince: null });
    assert.equal(await w.service.missingDeductions(panelOf(w)), null);
  });

  it('tells two alike flown the same day apart by their pay', async () => {
    const day = new Date(T0 + 4 * HOUR);
    const date = `${day.getUTCMonth() + 1}/${day.getUTCDate()}/${day.getUTCFullYear()}`;
    w.h.store.deleteFerry(w.h.store.listFerries(w.h.panel.id, ['completed'])[0]!.id);
    for (const landingRate of [-550, -150]) {
      const f = w.h.store.createFerry({ panelId: w.h.panel.id, discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: 'G-AAAA', serial: 11, requestedAt: T0 });
      w.h.store.updateFerry(f.id, { status: 'completed', flownAt: T0 + 4 * HOUR, flownType: 'A320', landingRate, distanceNm: 188 });
    }
    const row = (pay: string) => ['Alex', date, 'EGLL-LSZH', '188', 'TRUE', pay, 'FALSE', 'A320', 'G-AAAA', ''];
    w.sheet.grids.set('7', [['Pilot', 'Date', 'Route', 'Distance', 'Flight Completed', 'Pilot Pay', 'Pilot Paid', 'Aircraft', 'Tail Number', 'Safety Deductions'], row('2000'), row('1500')]);
    const found = await look();
    assert.deepEqual([found.fills.map((f) => f.row), found.uncut, found.differs, found.paidInFull], [[3], 1, 0, 0]);
  });

  it('does not call a pay cut when the airline takes nothing off', async () => {
    w.h.store.updatePanel(w.h.panel.id, { safetyLossTier1: 0 });
    const ferry = await w.service.create(panelOf(w), request({ discordId: OTHER, arr: 'LFPG', tail: null, serial: null }));
    w.service.approve(ferry.id, MANAGER);
    w.h.clock.now += 3 * HOUR;
    w.h.store.upsertFshubFlights(w.h.panel.id, [{ flightId: 950, pilotId: 1001, pilotName: 'Alex', dep: 'EGLL', arr: 'LFPG', departedAt: w.h.clock.now - 2 * HOUR, arrivedAt: w.h.clock.now - HOUR, aircraftIcao: 'A320', aircraftName: null, scheduleStatus: null, landingRate: -550, callsign: 'TST124' }]);
    w.books = new Map([[950, { serial: 11, type: 'A320', registration: 'G-AAAA' }]]);
    await w.service.run();
    assert.match(w.told.at(-1)!.text, /Pay: \*\*\$2,000\*\*\./);
  });
});

describe('ferry flights among the pilot\'s flights, and released from there', () => {
  let w: World;
  let f: Fakes;
  let d: ReturnType<typeof makeDiscordHarness>;
  let pilot: FakeUser;
  let other: FakeUser;
  const say = (user: FakeUser, t: string) => handleDmMessage(d.ctx, fakeDm(user, t));
  const tap = async (user: FakeUser, customId: string, o: { values?: string[]; guildId?: string | null } = {}) => {
    const c = fakeComponent(user, customId, o);
    await componentHandlers.find((x) => x.prefix === customId.split(':')[0])!.handle(d.ctx, c.i);
    return c.calls;
  };
  const pid = () => w.h.panel.id;

  beforeEach(async () => {
    w = await world();
    f = discord(w);
    d = makeDiscordHarness(w.h);
    d.ctx.ferries = f.desk;
    pilot = d.client.user(new FakeUser(PILOT, 'alex'));
    other = d.client.user(new FakeUser(OTHER, 'sam'));
    d.client.user(new FakeUser(MANAGER, 'mgr'));
    w.h.store.saveRoleAccess({ guildId: w.h.panel.guildId, roleId: ROLE, channelId: CHANNEL, panelIds: [pid()], tasks: ['ferry'], now: T0 });
  });
  afterEach(async () => {
    await settle(40);
    await w.h.close();
  });

  it('lists a waiting ferry with the other flights, and a way to drop it', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    await say(pilot, 'flights');
    const dmMessage = pilot.dms[0];
    assert.match(dmMessage.content, /^\*\*Test Air\*\*\n\*\*Your flights\*\*\n\*\*Ferry\*\* · EGLL → LSZH · A320 G-AAAA\n↳ ⏳ Waiting for a manager to approve it\./);
    const menu = dmMessage.components[0].toJSON().components[0];
    assert.equal(menu.custom_id, `panel:release:${pid()}`);
    assert.deepEqual(menu.options.map((o: any) => [o.value, o.label]), [[`f:${ferry.id}`, 'Ferry EGLL → LSZH · A320 G-AAAA · drop it']]);
    assert.equal(menu.placeholder, 'Release a flight or drop a ferry…');
    const button = await tap(pilot, `panel:mine:${pid()}`);
    assert.match(button.edits[0].content, /\*\*Ferry\*\* · EGLL → LSZH · A320 G-AAAA/, 'under the panel as well');
  });

  it('says when an approved ferry has to be landed by', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    const until = w.h.clock.now + 5 * 24 * HOUR;
    w.service.approve(ferry.id, MANAGER, until);
    await say(pilot, 'flights');
    assert.match(pilot.lastText, new RegExp(`↳ ✅ Approved: land by <t:${Math.floor(until / 1000)}:F> \\(<t:${Math.floor(until / 1000)}:R>\\)\\.`));
  });

  it('lists nothing for a ferry that was flown, denied or cancelled', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    await w.service.deny(ferry.id, MANAGER);
    await say(pilot, 'flights');
    assert.match(pilot.lastText, /haven't reserved any flights/);
  });

  it('drops a waiting ferry from the menu: it comes off the sheet, and the approval message says so', async () => {
    await f.desk.command(f.ctx, { author: { id: PILOT, username: 'alex', globalName: 'Alex', send: async () => ({}) } } as unknown as Message, '');
    for (const t of ['EGLL', 'LSZH', 'A320']) await f.desk.reply(f.ctx, { author: { id: PILOT, username: 'alex', globalName: 'Alex', send: async () => ({}) } } as unknown as Message, t);
    const ferry = w.h.store.listFerries(pid(), ['pending'])[0]!;
    assert.deepEqual(w.sheet.row(2).Pilot, 'Alex');
    const calls = await tap(pilot, `panel:release:${pid()}`, { values: [`f:${ferry.id}`], guildId: null });
    assert.match(calls.edits[0].content, /^Dropped the ferry EGLL → LSZH\. It is off the airline's sheet\./);
    assert.equal(w.h.store.getFerry(ferry.id)!.status, 'cancelled');
    assert.deepEqual(w.sheet.row(2), {});
    assert.match(f.edits[0]!.content, /Cancelled by the pilot/);
    await say(pilot, 'flights');
    assert.match(pilot.lastText, /haven't reserved any flights/);
  });

  it('drops an approved ferry too, and tells the managers', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    w.service.approve(ferry.id, MANAGER);
    const calls = await tap(pilot, `panel:release:${pid()}`, { values: [`f:${ferry.id}`], guildId: null });
    assert.match(calls.edits[0].content, /^Dropped the ferry EGLL → LSZH/);
    assert.equal(w.h.store.getFerry(ferry.id)!.status, 'cancelled');
    assert.match(f.posts.at(-1)!.content, /cancelled the approved ferry EGLL → LSZH/);
  });

  it('shows one taken from the sheet as theirs to fly, and gives it back as OPEN', async () => {
    w.sheet.grids.get('7')![1] = ['OPEN', '', 'EGLL-LSZH', '', 'FALSE', '', 'FALSE'];
    const mine = await w.service.claim(panelOf(w), { discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', open: { row: 2, dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: null, nm: null, landBy: null, lapsed: false }, aircraft: 'A320', tail: 'G-AAAA', serial: 11 });
    assert.equal(w.sheet.row(2).Pilot, 'Alex');
    await say(pilot, 'flights');
    assert.match(pilot.lastText, /\*\*Ferry\*\* · EGLL → LSZH · A320 G-AAAA\n↳ ✅ Yours to fly: land by <t:\d+:F>/);
    const calls = await tap(pilot, `panel:release:${pid()}`, { values: [`f:${mine.id}`], guildId: null });
    assert.match(calls.edits[0].content, /^Gave back the ferry EGLL → LSZH\. It is OPEN on the airline's sheet again\./);
    assert.equal(w.sheet.row(2).Pilot, 'OPEN');
    assert.equal(w.h.store.getFerry(mine.id)!.status, 'cancelled');
  });

  it("will not drop somebody else's ferry, or one that is already over", async () => {
    const ferry = await w.service.create(panelOf(w), request());
    const theirs = await tap(other, `panel:release:${pid()}`, { values: [`f:${ferry.id}`], guildId: null });
    assert.match(theirs.edits[0].content, /^Nothing to release/);
    assert.equal(w.h.store.getFerry(ferry.id)!.status, 'pending');
    await w.service.deny(ferry.id, MANAGER);
    const over = await tap(pilot, `panel:release:${pid()}`, { values: [`f:${ferry.id}`], guildId: null });
    assert.match(over.edits[0].content, /the ferry EGLL → LSZH has already finished, so there is nothing to give back/);
  });

  it('drops the ferries it can when dropping one of several at once fails', async () => {
    const bad = await w.service.create(panelOf(w), request());
    const good = await w.service.create(panelOf(w), request({ dep: 'KJFK', arr: 'KBOS', tail: 'G-BBBB', serial: 12 }));
    const original = w.service.cancel.bind(w.service);
    w.service.cancel = (async (f, by) => {
      if (f.id === bad.id) throw new Error('the sheet is down');
      return original(f, by);
    }) as typeof w.service.cancel;
    const calls = await tap(pilot, `panel:release:${pid()}`, { values: [`f:${bad.id}`, `f:${good.id}`], guildId: null });
    assert.match(calls.edits[0].content, /^Dropped the ferry KJFK → KBOS\. It is off the airline's sheet\./);
    assert.equal(w.h.store.getFerry(good.id)!.status, 'cancelled');
    assert.equal(w.h.store.getFerry(bad.id)!.status, 'pending', "the one that failed is left exactly as it was, so it can be tried again");
  });
});

describe('ferry flights the managers leave OPEN on the tab', () => {
  let w: World;
  let f: Fakes;
  const say = (text: string) => f.desk.reply(f.ctx, dm(f, PILOT), text);
  /** Write cells of a row of the ferry tab, by heading (row 2 is the first below the headings). */
  const put = (row: number, cells: Record<string, string>) => {
    const grid = w.sheet.grids.get('7')!;
    for (const [heading, value] of Object.entries(cells)) {
      let at = grid[0]!.indexOf(heading);
      if (at < 0) at = grid[0]!.push(heading) - 1;
      grid[row - 1]![at] = value;
    }
  };
  const ferry = () => w.h.store.listFerries(w.h.panel.id, ['pending', 'approved'])[0]!;
  const start = async () => f.desk.command(f.ctx, dm(f, PILOT), '');

  beforeEach(async () => {
    w = await world();
    f = discord(w);
    w.h.store.saveRoleAccess({ guildId: w.h.panel.guildId, roleId: ROLE, channelId: CHANNEL, panelIds: [w.h.panel.id], tasks: ['ferry'], now: T0 });
    // A tab has more empty rows below its first few, as the airline's does.
    for (let i = 0; i < 4; i++) w.sheet.grids.get('7')!.push(['', '', '', '', 'FALSE', '', 'FALSE']);
    put(2, { Pilot: 'OPEN', Route: 'EGLL-LSZH', Aircraft: 'A320', Distance: '340' });
    put(3, { Pilot: 'open', Route: 'LFPG → EGLL', Aircraft: 'B738' });
    put(4, { Pilot: 'Sam', Route: 'EGLL-LFPG', Aircraft: 'A320' });
    put(5, { Pilot: 'OPEN', Route: 'EGLL-LSZH-LFPG', Aircraft: 'A320' });
    put(6, { Pilot: 'OPEN', Route: 'LSZH-EGLL', 'Flight Completed': 'TRUE' });
  });
  afterEach(() => w.h.close());

  it('lists the open ones, and only those, when the pilot sends ferry, with the reminder about revenue flights', async () => {
    await start();
    const said = last(f, PILOT);
    assert.match(said, /Ferry flights\*\* for \*\*Test Air\*\*/);
    assert.ok(said.includes(REVENUE_FIRST));
    assert.match(said, /\*\*1\.\*\* EGLL → LSZH · A320 · 340 nm · 48 hours from when you take it\n\*\*2\.\*\* LFPG → EGLL · B738 · 48 hours from when you take it\n/, 'a name, a route of several legs and a flown row are not offered');
    assert.doesNotMatch(said, /\*\*3\./);
    assert.match(said, /Reply with the number of the one you want to fly, or say `new`/);
    assert.equal(f.desk.hasDraft(PILOT), true);
  });

  it('goes straight to the usual questions when nothing is open, with the reminder', async () => {
    put(2, { Pilot: 'Alex' });
    put(3, { Pilot: 'Kim' });
    await start();
    assert.match(last(f, PILOT), /departure airport/);
    assert.ok(last(f, PILOT).includes(REVENUE_FIRST));
  });

  it('puts the pilot on the open row at once, with 48 hours to fly it, and asks nobody', async () => {
    await start();
    await say('1');
    const taken = ferry();
    assert.deepEqual([taken.status, taken.decidedBy, taken.dep, taken.arr, taken.aircraft, taken.tail, taken.serial, taken.deadline], ['approved', 'sheet', 'EGLL', 'LSZH', 'A320', 'G-AAAA', 11, w.h.clock.now + FERRY_WINDOW_MS]);
    assert.deepEqual(w.sheet.row(2), { Pilot: 'Alex', Route: 'EGLL-LSZH', Aircraft: 'A320', Distance: '340' }, 'only the name changed');
    assert.match(last(f, PILOT), /is yours: your name is on its row of the Ferry Flights tab\. Fly it and land by <t:\d+:F> \(48 hours from now\)/);
    assert.ok(last(f, PILOT).includes(REVENUE_FIRST));
    assert.equal(f.posts.length, 1, 'a manager put it there, so no approval is asked, but the managers are told');
    assert.match(f.posts[0]!.content, /signed up for the open ferry flight/);
    assert.doesNotMatch(f.posts[0]!.content, /to approve/);
    assert.equal(f.desk.hasDraft(PILOT), false);
  });

  it('asks which tail number when two of the type are at the airport, and uses a tail the row names without asking', async () => {
    w.fleet = [aircraft(11, 'G-AAAA', 'A320', 'EGLL'), aircraft(14, 'G-DDDD', 'A320', 'EGLL'), aircraft(12, 'G-BBBB', 'A320', 'LFPG')];
    await start();
    await say('1');
    assert.match(last(f, PILOT), /There are 2 of those at \*\*EGLL\*\*/);
    await say('2');
    assert.equal(ferry().tail, 'G-DDDD');
    assert.equal(w.sheet.row(2).Pilot, 'Alex');
    await f.desk.command(f.ctx, dm(f, PILOT), 'cancel');
    put(2, { 'Tail Number': 'G-BBBB' });
    await start();
    await say('1');
    assert.deepEqual([ferry().tail, ferry().serial], ['G-BBBB', 12], 'the row says which aircraft, wherever it is');
  });

  it('asks for the type when the row does not give one, and refuses a type the airline has none of', async () => {
    put(2, { Aircraft: '' });
    await start();
    await say('1');
    assert.match(last(f, PILOT), /EGLL → LSZH\*\*\. Which \*\*aircraft type\*\*/);
    await say('c172');
    assert.match(last(f, PILOT), /has no C172/);
    await say('a320');
    assert.equal(ferry().aircraft, 'A320');
    put(3, { Aircraft: 'C172' });
    await f.desk.command(f.ctx, dm(f, PILOT), 'cancel');
    put(2, { Pilot: 'Sam' });
    await start();
    await say('1');
    assert.match(last(f, PILOT), /has no C172[\s\S]*I can't give you that ferry/);
    assert.equal(f.desk.hasDraft(PILOT), false);
    assert.equal(w.sheet.row(3).Pilot, 'open', 'and the row is left as it was');
  });

  it('goes on to the usual questions, and a manager is asked, when the pilot wants one that is not listed', async () => {
    await start();
    await say('new');
    assert.match(last(f, PILOT), /a ferry that isn't on the sheet\. What is the \*\*departure airport/);
    for (const t of ['EGLL', 'LFPG', 'A320']) await say(t);
    assert.equal(w.h.store.listFerries(w.h.panel.id, ['pending']).length, 1);
    assert.equal(f.posts.length, 1);
    assert.equal(w.sheet.row(2).Pilot, 'OPEN', 'the open rows are left alone');
    assert.equal(w.sheet.row(7).Pilot, 'Alex', 'a row of its own');
  });

  it('refuses a number that is not listed, and an open ferry somebody else has just taken', async () => {
    await start();
    await say('7');
    assert.match(last(f, PILOT), /not one of the numbers/);
    put(2, { Pilot: 'Sam' });
    await say('1');
    assert.match(last(f, PILOT), /Somebody else has just taken that one/);
    assert.deepEqual(w.h.store.listFerries(w.h.panel.id, ['pending', 'approved']), []);
    assert.equal(w.sheet.row(2).Pilot, 'Sam', 'their name stays');
  });

  it('puts OPEN back when the pilot gives it back, and the managers are told', async () => {
    await start();
    await say('1');
    await f.desk.command(f.ctx, dm(f, PILOT), 'cancel');
    assert.match(last(f, PILOT), /Gave back the ferry EGLL → LSZH\. It is OPEN on the sheet again for another pilot\./);
    assert.deepEqual(w.sheet.row(2), { Pilot: 'OPEN', Route: 'EGLL-LSZH', Aircraft: 'A320', Distance: '340' });
    assert.match(f.posts.at(-1)!.content, /gave back the ferry EGLL → LSZH: it is OPEN on the sheet again/);
    await start();
    assert.match(last(f, PILOT), /\*\*1\.\*\* EGLL → LSZH/, 'and it is on offer again');
  });

  it('puts OPEN back when a manager removes it, and when it lapses unflown', async () => {
    await start();
    await say('1');
    assert.equal(await f.desk.withdraw(f.ctx, ferry(), { id: MANAGER, name: 'Sam' }), 'reopened');
    assert.equal(w.sheet.row(2).Pilot, 'OPEN');
    assert.match(last(f, PILOT), /removed by your airline's management[\s\S]*it is OPEN on the sheet again/);
    await start();
    await say('1');
    w.h.clock.now += FERRY_WINDOW_MS + 2 * HOUR;
    w.h.store.updatePanel(w.h.panel.id, { fshubFlightsAt: w.h.clock.now, fshubFlightsNote: null });
    await w.service.run();
    assert.equal(w.sheet.row(2).Pilot, 'OPEN');
    assert.match(w.told.at(-1)!.text, /so you no longer have it: it is OPEN on the sheet again/);
  });

  it('ticks and pays it once flown, leaving the distance the manager wrote', async () => {
    await start();
    await say('1');
    w.h.clock.now += 5 * HOUR;
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(w.h.store.listFerries(w.h.panel.id, ['completed']).length, 1);
    const row = w.sheet.row(2);
    assert.deepEqual([row.Pilot, row.Distance, row['Flight Completed'], row['Pilot Pay'], row.Date], ['Alex', '340', 'TRUE', '2000', '11/11/2026']);
  });

  it('cannot be taken twice by one pilot on the same route', async () => {
    await start();
    await say('1');
    assert.equal(ferry().decidedBy, 'sheet');
    await assert.rejects(w.service.claim(panelOf(w), { discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', open: { row: 3, dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: null, nm: null, landBy: null, lapsed: false }, aircraft: 'A320', tail: null, serial: null }), /already have a ferry open from EGLL to LSZH/);
  });
});

describe('the ID column of the Ferry Flights tab', () => {
  let w: World;
  /** The tab as an airline with an ID column has it: the ID is headed just ID, and goes in the column after Pilot Paid. */
  beforeEach(async () => {
    w = await world();
    const grid = w.sheet.grids.get('7')!;
    grid[0]!.push('ID');
    for (let r = 1; r < grid.length; r++) grid[r]!.push('');
  });
  afterEach(() => w.h.close());
  const idCell = (row: number) => w.sheet.grids.get('7')![row - 1]![7] ?? '';

  it('puts the pilot\'s FsHub ID in the ID column beside their name when they log a ferry, and writes the name as a name', async () => {
    await w.service.create(panelOf(w), request());
    assert.equal(w.sheet.row(2).Pilot, 'Alex');
    assert.equal(w.sheet.row(2).ID, '1001');
  });

  it('empties the ID with the rest of the row when the ferry is denied or cancelled', async () => {
    const a = await w.service.create(panelOf(w), request());
    await w.service.deny(a.id, MANAGER);
    assert.deepEqual(w.sheet.row(2), {});
    assert.equal(idCell(2), '');
    const b = await w.service.create(panelOf(w), request());
    assert.equal(idCell(2), '1001');
    assert.equal(await w.service.cancel(b), 'cleared');
    assert.deepEqual(w.sheet.row(2), {});
  });

  it('puts the ID with the name when a pilot takes an open ferry, and takes it off again with the name when OPEN goes back', async () => {
    const grid = w.sheet.grids.get('7')!;
    grid[1] = ['OPEN', '', 'EGLL-LSZH', '', 'FALSE', '', 'FALSE', '', 'A320'];
    grid[0]!.push('Aircraft');
    const open = { row: 2, dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: null, nm: null, landBy: null, lapsed: false };
    const taken = await w.service.claim(panelOf(w), { discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', open, aircraft: 'A320', tail: null, serial: null });
    assert.deepEqual([w.sheet.row(2).Pilot, w.sheet.row(2).ID], ['Alex', '1001']);
    assert.equal(await w.service.cancel(taken), 'reopened');
    assert.deepEqual([w.sheet.row(2).Pilot, idCell(2)], ['OPEN', ''], 'OPEN has no pilot, so no ID');
  });

  it('fills the ID in when the ferry is flown, if the row was logged before the tab had the column', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    w.sheet.grids.get('7')![1]![7] = ''; // the column was added after the ferry was logged
    w.service.approve(ferry.id, MANAGER);
    w.h.clock.now += 5 * HOUR;
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(w.h.store.getFerry(ferry.id)!.status, 'completed');
    assert.deepEqual([w.sheet.row(2).Pilot, w.sheet.row(2).ID, w.sheet.row(2)['Flight Completed']], ['Alex', '1001', 'TRUE']);
  });

  it('leaves an ID somebody typed alone', async () => {
    const ferry = await w.service.create(panelOf(w), request());
    w.sheet.grids.get('7')![1]![7] = '4321';
    w.service.approve(ferry.id, MANAGER);
    w.h.clock.now += 5 * HOUR;
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(w.sheet.row(2).ID, '4321');
  });

  it('reads the column back with the row', () => {
    const sheet = readFerrySheet([['Pilot', 'Date', 'Route', 'Flight Completed', 'ID'], ['Alex', '', 'EGLL-LSZH', 'FALSE', '1001']])!;
    assert.equal(sheet.cols.pilotId, 4);
    assert.equal(sheet.rows[0]!.pilotId, '1001');
    assert.equal(readFerrySheet([['Pilot', 'Date', 'Route', 'Flight Completed'], ['Alex', '', 'EGLL-LSZH', 'FALSE']])!.cols.pilotId, -1);
  });
});

describe('times on the tab and from managers', () => {
  it('writes a time out in full, as the tab shows a time limit', () => {
    assert.equal(fullUtc(Date.UTC(2026, 11, 1, 22, 0)), 'Tuesday 1st December 2026 22:00z');
    const day = (d: number) => fullUtc(Date.UTC(2026, 0, d, 9, 5)).split(' ')[1];
    assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 24, 31].map(day), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '24th', '31st']);
    assert.equal(fullUtc(Date.UTC(2026, 11, 1, 9, 5)), 'Tuesday 1st December 2026 09:05z');
  });

  it('reads a time limit however it is written on the tab, and nothing else', () => {
    const want = Date.UTC(2026, 11, 1, 22, 0);
    for (const text of ['Tuesday 1st December 2026 22:00z', '1 December 2026 22:00', 'Tue, 1 Dec 2026 22:00 UTC', '2026-12-01 22:00', '2026-12-01T22:00:00Z', '12/1/2026 22:00', '12/1/2026 22:00:00']) assert.equal(parseLandBy(text), want, text);
    assert.equal(parseLandBy('2026-12-01'), Date.UTC(2026, 11, 1, 23, 59), 'a date alone is the end of that day');
    for (const text of ['', 'soon', '2026-02-30 10:00', '2026-12-01 25:00', '32 December 2026 10:00']) assert.equal(parseLandBy(text), null, text);
  });

  it('takes a length of time from a manager as well as a time in UTC', () => {
    const now = Date.UTC(2026, 10, 11, 10, 0);
    const at = (text: string) => (parseDeadline(text, now) as { at: number }).at;
    assert.equal(at('48h'), now + 48 * HOUR);
    assert.equal(at('3d'), now + 72 * HOUR);
    assert.equal(at('2 days 6 hours'), now + 54 * HOUR);
    assert.equal(at('in 36 hours'), now + 36 * HOUR);
    assert.equal(at('1d12h'), now + 36 * HOUR);
    assert.ok('error' in parseDeadline('0h', now), 'now is not ahead');
    assert.match((parseDeadline('31d', now) as { error: string }).error, /more than 30 days away/);
    assert.match((parseDeadline('soon', now) as { error: string }).error, /or how long from now like `48h` or `3d`/);
  });

  it('knows the manager\'s words', () => {
    for (const t of ['add ferry', 'Add Ferry', '/add ferry', 'add ferry flight', 'add ferry?']) assert.match(t, ADD_FERRY_REQUEST);
    for (const t of ['ferry', 'add ferrys', 'please add ferry']) assert.doesNotMatch(t, ADD_FERRY_REQUEST);
  });
});

describe('a manager adds a ferry flight with add ferry', () => {
  let w: World;
  let f: Fakes;
  const manager = (text: string) => f.desk.reply(f.ctx, dm(f, MANAGER), text);
  const pilot = (text: string) => f.desk.reply(f.ctx, dm(f, PILOT), text);
  const add = () => f.desk.addCommand(f.ctx, dm(f, MANAGER));
  const grid = () => w.sheet.grids.get('7')!;

  beforeEach(async () => {
    w = await world();
    f = discord(w);
    w.h.store.saveRoleAccess({ guildId: w.h.panel.guildId, roleId: ROLE, channelId: CHANNEL, panelIds: [w.h.panel.id], tasks: ['ferry'], now: T0 });
  });
  afterEach(() => w.h.close());

  it('asks for the route, the type and the time limit, shows the time back in the manager\'s own, and writes the row once told yes', async () => {
    await add();
    assert.match(last(f, MANAGER), /Add a ferry flight\*\* for \*\*Test Air\*\*[\s\S]*departure airport/);
    for (const t of ['EGLL', 'LSZH', 'A320']) await manager(t);
    assert.match(last(f, MANAGER), /By when must it be \*\*landed\*\*\? Give a date and time in UTC \(Zulu\) like `\d{4}-\d\d-\d\d \d\d:\d\d`, or how long from now like `48h` or `3d`/);
    await manager('3d');
    const at = Math.floor((w.h.clock.now + 72 * HOUR) / 1000);
    assert.match(last(f, MANAGER), new RegExp(`To be landed by \\*\\*<t:${at}:F>\\*\\* \\(<t:${at}:R>\\), in your own time\\. Reply \`yes\` to add it`));
    assert.equal(w.sheet.row(2).Pilot, undefined, 'nothing is written before yes');
    await manager('yes');
    const nm = await w.service.distance('EGLL', 'LSZH');
    assert.deepEqual(w.sheet.row(2), { Pilot: 'OPEN', Route: 'EGLL-LSZH', Distance: String(nm), Aircraft: 'A320', 'Tail Number': 'G-AAAA', 'Land By': fullUtc(w.h.clock.now + 72 * HOUR) });
    assert.match(last(f, MANAGER), new RegExp(`✅ Added \\*\\*EGLL → LSZH\\*\\* in the \\*\\*A320 G-AAAA\\*\\*.*until <t:${at}:F> \\(<t:${at}:R>\\)`));
    assert.equal(f.desk.hasDraft(MANAGER), false);
    assert.equal(w.h.store.listFerries(w.h.panel.id, ['pending', 'approved']).length, 0, 'nobody holds it yet');
  });

  it('lets the manager change the time before saying yes, and says what is wrong with one it cannot use', async () => {
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320']) await manager(t);
    await manager('tomorrow');
    assert.match(last(f, MANAGER), /couldn't read `tomorrow` as a time/);
    await manager('2d');
    await manager('4d');
    const at = Math.floor((w.h.clock.now + 96 * HOUR) / 1000);
    assert.match(last(f, MANAGER), new RegExp(`<t:${at}:F>`));
    await manager('yes');
    assert.equal(w.sheet.row(2)['Land By'], fullUtc(w.h.clock.now + 96 * HOUR));
  });

  it('gives up after three times that cannot be read, and on cancel, and writes nothing', async () => {
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320', 'x', 'y', 'z']) await manager(t);
    assert.match(last(f, MANAGER), /I've closed this, and nothing was added\. Send `add ferry` to start again\./);
    await add();
    await manager('EGLL');
    await manager('cancel');
    assert.match(last(f, MANAGER), /Okay, cancelled\. Nothing was added\./);
    assert.equal(w.sheet.row(2).Pilot, undefined);
  });

  it('asks which aircraft when two are at the airport, and `any` leaves that to the pilot', async () => {
    w.fleet = [aircraft(11, 'G-AAAA', 'A320', 'EGLL'), aircraft(14, 'G-DDDD', 'A320', 'EGLL')];
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320']) await manager(t);
    assert.match(last(f, MANAGER), /There are 2 of those at \*\*EGLL\*\*\. Which one is to be moved\?[\s\S]*or `any` to leave the choice to the pilot/);
    await manager('G-DDDD');
    await manager('48h');
    await manager('yes');
    assert.equal(w.sheet.row(2)['Tail Number'], 'G-DDDD');
    await add();
    for (const t of ['EGLL', 'LFPG', 'A320', 'any', '48h', 'yes']) await manager(t);
    assert.deepEqual([w.sheet.row(3)['Tail Number'], w.sheet.row(3).Pilot, w.sheet.row(3).Route], [undefined, 'OPEN', 'EGLL-LFPG']);
  });

  it('is for managers only, and for an airline that takes ferry flights', async () => {
    await f.desk.addCommand(f.ctx, dm(f, OTHER));
    assert.match(last(f, OTHER), /You can't add ferry flights for any airline here\. It needs \*\*Manage ferry flights\*\*/);
    await add();
    await manager('EGLL');
    await manager('LSZH');
    await manager('C172');
    assert.match(last(f, MANAGER), /has no C172/);
  });

  it('is offered to a pilot with its time limit in the pilot\'s own time, and the pilot has until then', async () => {
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320', '3d', 'yes']) await manager(t);
    const at = Math.floor((w.h.clock.now + 72 * HOUR) / 1000);
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    assert.match(last(f, PILOT), new RegExp(`\\*\\*1\\.\\*\\* EGLL → LSZH · A320 G-AAAA · \\d+ nm · land by <t:${at}:F>`));
    await pilot('1');
    assert.match(last(f, PILOT), new RegExp(`Fly it and land by <t:${at}:F>\\.`));
    assert.doesNotMatch(last(f, PILOT), /hours from now/);
    const taken = w.h.store.listFerries(w.h.panel.id, ['approved'])[0]!;
    assert.deepEqual([taken.deadline, taken.decidedBy, w.sheet.row(2).Pilot, w.sheet.row(2)['Land By']], [w.h.clock.now + 72 * HOUR, 'sheet', 'Alex', fullUtc(w.h.clock.now + 72 * HOUR)]);
  });

  it('is no longer offered, or taken, once its time has run out', async () => {
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320', '2h', 'yes']) await manager(t);
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    const stale = await w.service.openFerries(panelOf(w));
    assert.equal(stale!.length, 1);
    w.h.clock.now += 3 * HOUR;
    assert.deepEqual(await w.service.openFerries(panelOf(w)), []);
    await pilot('1');
    assert.match(last(f, PILOT), /time has already run out|Somebody else|no longer on the sheet|not one of the numbers/);
    await assert.rejects(w.service.claim(panelOf(w), { discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', open: stale![0]!, aircraft: 'A320', tail: null, serial: null }), /time has already run out/);
    assert.equal(w.sheet.row(2).Pilot, 'OPEN', 'and the row is left for a manager');
  });

  it('goes back to OPEN when given back with time left, and comes off the sheet once the time has run out', async () => {
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320', '10h', 'yes']) await manager(t);
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    await pilot('1');
    await f.desk.command(f.ctx, dm(f, PILOT), 'cancel');
    assert.match(last(f, PILOT), /It is OPEN on the sheet again/);
    assert.deepEqual([w.sheet.row(2).Pilot, w.sheet.row(2)['Land By'] !== undefined], ['OPEN', true]);
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    await pilot('1');
    w.h.clock.now += 11 * HOUR;
    await f.desk.command(f.ctx, dm(f, PILOT), 'cancel');
    assert.match(last(f, PILOT), /Cancelled your ferry EGLL → LSZH, and taken it off the sheet/);
    assert.deepEqual(w.sheet.row(2), {}, 'its time had gone, so there is nothing to leave open');
  });

  it('is taken off the sheet, not reopened, when it is not flown by its time', async () => {
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320', '10h', 'yes']) await manager(t);
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    await pilot('1');
    w.h.clock.now += 12 * HOUR;
    w.h.store.updatePanel(w.h.panel.id, { fshubFlightsAt: w.h.clock.now, fshubFlightsNote: null });
    await w.service.run();
    assert.equal(w.h.store.listFerries(w.h.panel.id, ['expired']).length, 1);
    assert.deepEqual(w.sheet.row(2), {});
    assert.match(w.told.at(-1)!.text, /was not flown by <t:\d+:F>, so it has been dropped and taken off the sheet/);
  });

  it('puts FsHub\'s distance where it wrote the estimate, once flown', async () => {
    await add();
    for (const t of ['EGLL', 'LSZH', 'A320', '3d', 'yes']) await manager(t);
    assert.notEqual(w.sheet.row(2).Distance, '188');
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    await pilot('1');
    w.h.clock.now += 5 * HOUR;
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    const row = w.sheet.row(2);
    assert.deepEqual([row.Pilot, row.Distance, row['Flight Completed'], row['Pilot Pay'], row['Land By'] !== undefined], ['Alex', '188', 'TRUE', '2000', true]);
  });
});

describe('a tab with no Date column, and ferries whose rows were changed by hand', () => {
  let w: World;
  let f: Fakes;
  const pilot = (text: string) => f.desk.reply(f.ctx, dm(f, PILOT), text);
  const grid = () => w.sheet.grids.get('7')!;

  beforeEach(async () => {
    w = await world();
    f = discord(w);
    w.h.store.saveRoleAccess({ guildId: w.h.panel.guildId, roleId: ROLE, channelId: CHANNEL, panelIds: [w.h.panel.id], tasks: ['ferry'], now: T0 });
    for (let i = 0; i < 4; i++) grid().push(['', '', '', '', 'FALSE', '', 'FALSE']);
  });
  afterEach(() => w.h.close());

  /** The Date heading changed to Land By, as a manager might, with an open ferry written on the first row. */
  const withoutDate = () => {
    grid()[0]![1] = 'Land By';
    grid()[0]!.push('Aircraft');
    grid()[1] = ['OPEN', fullUtc(w.h.clock.now + 72 * HOUR), 'EGLL-LSZH', '', 'FALSE', '', 'FALSE', 'A320'];
  };

  it('still reads the tab, offers the open ferry, and adds a Date column when it has been flown', async () => {
    withoutDate();
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    assert.match(last(f, PILOT), /\*\*1\.\*\* EGLL → LSZH · A320 · land by <t:\d+:F>/);
    await pilot('1');
    const mine = w.h.store.listFerries(w.h.panel.id, ['approved'])[0]!;
    assert.deepEqual([mine.decidedBy, mine.deadline, w.sheet.row(2).Pilot], ['sheet', w.h.clock.now + 72 * HOUR, 'Alex']);
    w.h.clock.now += 5 * HOUR;
    flown(w);
    w.books = inBook(11, 'G-AAAA');
    await w.service.run();
    assert.equal(w.h.store.getFerry(mine.id)!.status, 'completed');
    assert.deepEqual([grid()[0]!.at(-1), w.sheet.row(2).Date, w.sheet.row(2)['Flight Completed'], w.sheet.row(2)['Pilot Pay']], ['Date', '11/11/2026', 'TRUE', '2000']);
  });

  it('adds a Date column when a pilot asks for a ferry on such a tab', async () => {
    grid()[0]![1] = 'Land By';
    await w.service.create(panelOf(w), request());
    assert.equal(grid()[0]!.at(-1), 'Date');
    assert.match(w.sheet.row(2).Date ?? '', /^11\/11\/2026$/);
  });

  it('lets a pilot take an open row written over their own earlier request by hand', async () => {
    await w.service.create(panelOf(w), request());
    grid()[1]![0] = 'OPEN';
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    assert.match(last(f, PILOT), /\*\*1\.\*\* EGLL → LSZH/);
    await pilot('1');
    assert.doesNotMatch(last(f, PILOT), /already have a ferry open/);
    assert.equal(w.sheet.row(2).Pilot, 'Alex');
    const all = w.h.store.listFerries(w.h.panel.id, ['pending', 'approved', 'cancelled']);
    assert.deepEqual(all.map((x) => [x.status, x.decidedBy]), [['cancelled', 'gone'], ['approved', 'sheet']]);
  });

  it("lets go of another pilot's earlier request for the same aircraft once its row is gone from the tab", async () => {
    const stale = w.h.store.createFerry({ panelId: w.h.panel.id, discordId: OTHER, username: 'sam', fshubId: 1002, pilotName: 'Sam', dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: 'G-AAAA', serial: 11, requestedAt: w.h.clock.now });
    const made = await w.service.create(panelOf(w), request());
    assert.equal(made.status, 'pending');
    assert.deepEqual([w.h.store.getFerry(stale.id)!.status, w.h.store.getFerry(stale.id)!.decidedBy], ['cancelled', 'gone']);
  });

  it('still refuses while that other request has its row on the tab', async () => {
    await w.service.create(panelOf(w), request({ discordId: OTHER, pilotName: 'Sam', fshubId: 1002 }));
    await assert.rejects(w.service.create(panelOf(w), request({ arr: 'LFPG' })), /G-AAAA already has a ferry waiting/);
  });
});

describe('management of ferry flights: removing, changing the route, giving to a pilot, and the notice of a sign-up', () => {
  let w: World;
  let f: Fakes;
  const grid = () => w.sheet.grids.get('7')!;
  const open = (over: Partial<Parameters<FerryService['claim']>[1]['open']> = {}) => ({ row: 2, dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: null, nm: null, landBy: null, lapsed: false, ...over });
  /** An open row on the first line of the tab (Pilot, Date, Route, Distance, Flight Completed, Pilot Pay, Pilot Paid, Aircraft). */
  const openRow = (over: { route?: string; distance?: string; aircraft?: string; pilot?: string } = {}) => {
    if (!grid()[0]!.includes('Aircraft')) grid()[0]!.push('Aircraft');
    grid()[1] = [over.pilot ?? 'OPEN', '', over.route ?? 'EGLL-LSZH', over.distance ?? '', 'FALSE', '', 'FALSE', over.aircraft ?? 'A320'];
  };

  beforeEach(async () => {
    w = await world();
    f = discord(w);
    w.h.store.saveRoleAccess({ guildId: w.h.panel.guildId, roleId: ROLE, channelId: CHANNEL, panelIds: [w.h.panel.id], tasks: ['ferry'], now: T0 });
    for (let i = 0; i < 4; i++) grid().push(['', '', '', '', 'FALSE', '', 'FALSE']);
  });
  afterEach(() => w.h.close());

  it('tells the managers when a pilot signs up for an open ferry', async () => {
    openRow();
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    await f.desk.reply(f.ctx, dm(f, PILOT), '1');
    assert.equal(f.posts.length, 1);
    assert.deepEqual(f.posts[0]!.roles, [ROLE]);
    assert.match(f.posts[0]!.content, /✋ \*\*Alex\*\* signed up for the open ferry flight \*\*EGLL → LSZH\*\* in the \*\*A320 G-AAAA\*\*\. They must land it by <t:\d+:F>\./);
  });

  it('removes an open ferry nobody has taken, and says so when a pilot has taken it or its row has gone', async () => {
    openRow();
    await w.service.removeOpen(panelOf(w), { row: 2, dep: 'EGLL', arr: 'LSZH' });
    assert.deepEqual(w.sheet.row(2), {});
    await assert.rejects(w.service.removeOpen(panelOf(w), { row: 2, dep: 'EGLL', arr: 'LSZH' }), /no longer on the tab/);
    openRow({ pilot: 'Sam' });
    await assert.rejects(w.service.removeOpen(panelOf(w), { row: 2, dep: 'EGLL', arr: 'LSZH' }), /A pilot has taken that one/);
    assert.equal(w.sheet.row(2).Pilot, 'Sam', 'their row is left alone');
  });

  it('changes the route of an open ferry, and its distance only where that is the bot\'s own estimate', async () => {
    const old = await w.service.distance('EGLL', 'LSZH');
    const next = await w.service.distance('EGLL', 'LFPG');
    openRow({ distance: String(old) });
    await w.service.changeOpenRoute(panelOf(w), { row: 2, dep: 'EGLL', arr: 'LSZH' }, 'EGLL', 'LFPG');
    assert.deepEqual([w.sheet.row(2).Route, w.sheet.row(2).Distance], ['EGLL-LFPG', String(next)]);
    openRow({ distance: '999' });
    await w.service.changeOpenRoute(panelOf(w), { row: 2, dep: 'EGLL', arr: 'LSZH' }, 'EGLL', 'LFPG');
    assert.deepEqual([w.sheet.row(2).Route, w.sheet.row(2).Distance], ['EGLL-LFPG', '999']);
    await assert.rejects(w.service.changeOpenRoute(panelOf(w), { row: 2, dep: 'EGLL', arr: 'LSZH' }, 'EGLL', 'LFPG'), /no longer on the tab/);
    await assert.rejects(w.service.changeOpenRoute(panelOf(w), { row: 2, dep: 'EGLL', arr: 'LFPG' }, 'EGLL', 'EGLL'), /different airport/);
  });

  it('changes the route of a ferry a pilot holds: the row, the record and the flight that has to be flown, and the pilot is told', async () => {
    openRow();
    await f.desk.command(f.ctx, dm(f, PILOT), '');
    await f.desk.reply(f.ctx, dm(f, PILOT), '1');
    const mine = w.h.store.listFerries(w.h.panel.id, ['approved'])[0]!;
    const { ferry: changed, told } = await f.desk.changeHeldRoute(f.ctx, mine, 'EGLL', 'LFPG');
    assert.equal(told, true);
    assert.deepEqual([changed.dep, changed.arr, changed.deadline, w.sheet.row(2).Route, w.sheet.row(2).Pilot], ['EGLL', 'LFPG', mine.deadline, 'EGLL-LFPG', 'Alex']);
    assert.match(last(f, PILOT), /management changed your ferry flight \*\*EGLL → LSZH\*\*: it is now \*\*EGLL → LFPG\*\*[\s\S]*the old one will not count/);
    // The new route is the one that counts.
    w.h.clock.now += 5 * HOUR;
    w.h.store.upsertFshubFlights(w.h.panel.id, [{ flightId: 977, pilotId: 1001, pilotName: 'Alex', dep: 'EGLL', arr: 'LFPG', departedAt: w.h.clock.now - 2 * HOUR, arrivedAt: w.h.clock.now - HOUR, aircraftIcao: 'A320', aircraftName: null, scheduleStatus: null, landingRate: -150, callsign: 'TST123' }]);
    w.books = new Map([[977, { serial: 11, type: 'A320', registration: 'G-AAAA' }]]);
    await w.service.run();
    assert.equal(w.h.store.getFerry(mine.id)!.status, 'completed');
    assert.equal(w.sheet.row(2)['Flight Completed'], 'TRUE');
  });

  it('will not change the route of a ferry still waiting for approval, or one whose row has gone', async () => {
    const waiting = await w.service.create(panelOf(w), request());
    await assert.rejects(w.service.changeRoute(waiting, 'EGLL', 'LFPG'), /Only a ferry that is approved or taken/);
    w.service.approve(waiting.id, MANAGER);
    grid()[1]![2] = 'EGLL-EGKK';
    await assert.rejects(w.service.changeRoute(w.h.store.getFerry(waiting.id)!, 'EGLL', 'LFPG'), /row is not on the Ferry Flights tab any more/);
    assert.equal(w.h.store.getFerry(waiting.id)!.arr, 'LSZH');
  });

  it('gives an open ferry to a pilot: their name on the row, theirs at once, and they are told', async () => {
    openRow();
    const { ferry, told } = await f.desk.assignOpen(f.ctx, panelOf(w), open(), { id: PILOT, username: 'alex', globalName: 'Alex' }, 'Alex');
    assert.equal(told, true);
    assert.deepEqual([ferry.status, ferry.decidedBy, ferry.tail, ferry.serial, ferry.deadline, w.sheet.row(2).Pilot], ['approved', 'sheet', 'G-AAAA', 11, w.h.clock.now + FERRY_WINDOW_MS, 'Alex']);
    assert.match(last(f, PILOT), /A manager gave you the ferry flight \*\*EGLL → LSZH\*\* in the \*\*A320 G-AAAA\*\*\. It is yours[\s\S]*Fly it and land by <t:\d+:F>/);
    assert.ok(last(f, PILOT).includes(REVENUE_FIRST));
  });

  it('will not give it to a pilot with no FsHub ID, or when the row names no aircraft, and leaves the row as it was', async () => {
    openRow();
    await assert.rejects(f.desk.assignOpen(f.ctx, panelOf(w), open(), { id: OTHER, username: 'sam', globalName: null }, null), /has no FsHub pilot ID I can use/);
    openRow({ aircraft: '' });
    await assert.rejects(f.desk.assignOpen(f.ctx, panelOf(w), open({ aircraft: null }), { id: PILOT, username: 'alex', globalName: 'Alex' }, 'Alex'), /names no aircraft type/);
    assert.equal(w.sheet.row(2).Pilot, 'OPEN');
    assert.deepEqual(w.h.store.listFerries(w.h.panel.id, ['pending', 'approved']), []);
  });
});

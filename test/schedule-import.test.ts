import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { tokenProvider } from '../src/google/serviceAccount.js';
import { SheetsApi } from '../src/google/sheetsApi.js';
import { ImportError } from '../src/jobs/import.js';
import {
  centralWindowText,
  parseContractSchedule,
  planClear,
  planImport,
  sheetSerial,
  shownEnd,
  weekDays,
  weekStartOf,
  zuluWindowText,
  type ContractFlight,
  type SheetGrid,
} from '../src/services/scheduleImport.js';
import { SheetWriteBack, WriteBackError } from '../src/services/writeback.js';
import { FakeGoogle, makeServiceAccount, SHEET_ID, TAB_GID } from './fake-google.js';
import { makeHarness, T0, type Harness } from './helpers.js';

const HEADER = ['Flight No', 'Route', 'Distance (NM)', 'Date', 'Week #', 'Landing Window Zulu', 'Landing Window US Central', 'Pilot', 'Aircraft', 'Flight Completed (by Pilot)', 'Pilot Paid', 'Profit Made', 'Pilot Pay'];
const T = (iso: string): number => Date.parse(iso);
const NOW = T('2026-12-20T05:00:00Z');

/** The file as Aeroconomy gives it. */
const CSV = [
  'departure,arrival,landing_slot_start_time,landing_slot_end_time,payload_type,payload_amount,mid_point_payment,aircraft_notes,aircraft_extra',
  'KORD,KSFO,2026-12-19T12:00:00Z,2026-12-20T05:59:59Z,cargo,64100,307680.00,unrestricted,',
  'EFHK,EBBR,2026-12-20T06:00:00Z,2026-12-20T23:59:59Z,passengers,313,125215.65,unrestricted,',
  'LIRF,EGLL,2026-12-20T06:00:00Z,2026-12-20T23:59:59Z,passengers,189,66339.00,unrestricted,',
  'KMIA,KORD,2026-12-22T12:00:00Z,2026-12-23T05:59:59Z,passengers,200,90000.00,unrestricted,',
  'EGLL,LFPG,2026-12-27T06:00:00Z,2026-12-27T23:59:59Z,passengers,150,50000.00,unrestricted,',
  'EGLL,LFPG,2026-12-27T06:00:00Z,2026-12-27T23:59:59Z,cargo,12000,50000.00,unrestricted,',
  '',
].join('\n');

const flights = (): ContractFlight[] => parseContractSchedule(CSV);

/* The sheet as an airline keeps it: heading row 1, then a flight to a row. Columns: Flight No, Route, Distance, Date, Week #, Window Zulu, Window US Central, Pilot, Aircraft, Completed, Pilot Paid, Profit Made, Pilot Pay. */
const row = (route: string, date: string, week: string, pilot = '', paid = 'FALSE', profit = '', pay = ''): string[] => ['', route, '', date, week, '0600-2359z', 'Sun 0000 - Sun 1759 CT', pilot, 'A320', 'TRUE', paid, profit, pay];
const grid = (rows: string[][], stored: string[][] = rows): SheetGrid => ({ values: [HEADER, ...rows], stored: [HEADER, ...stored] });

const ready = (plan: ReturnType<typeof planImport>) => {
  assert.equal(plan.kind, 'ready', JSON.stringify(plan));
  return plan as Extract<typeof plan, { kind: 'ready' }>;
};

describe('the schedule file from Aeroconomy', () => {
  it('is read: the airports and the landing window of each flight', () => {
    const list = flights();
    assert.equal(list.length, 6);
    assert.deepEqual(list[0], { dep: 'KORD', arr: 'KSFO', start: T('2026-12-19T12:00:00Z'), end: T('2026-12-20T05:59:59Z'), payload: 'cargo' });
    assert.equal(list[1]?.payload, 'passengers');
  });

  it('is refused whole when a column is missing, a row is bad, or it is not a schedule at all', () => {
    assert.throws(() => parseContractSchedule('route,date\nKORD-KSFO,12/19/2026\n'), (e) => e instanceof ImportError && /landing_slot_start_time/.test(e.message));
    assert.throws(() => parseContractSchedule(''), /empty/);
    assert.throws(() => parseContractSchedule('departure,arrival,landing_slot_start_time,landing_slot_end_time\n'), /no flights/);
    const bad = 'departure,arrival,landing_slot_start_time,landing_slot_end_time\nKORD,KSFO,2026-12-19T12:00:00Z,2026-12-20T05:59:59Z\nKORD,KORD,2026-12-19T12:00:00Z,2026-12-20T05:59:59Z\nK,EGLL,soon,2026-12-20T05:59:59Z\nEGLL,EGKK,2026-12-21T12:00:00Z,2026-12-21T06:00:00Z\n';
    assert.throws(
      () => parseContractSchedule(bad),
      (e) => e instanceof ImportError && /Nothing was imported: 3 problems/.test(e.message) && e.problems.length === 3 && /row 3: .*same airport/.test(e.problems[0] ?? '') && /row 5: .*ends before it starts/.test(e.problems[2] ?? ''),
    );
  });
});

describe('weeks and windows, as the sheet writes them', () => {
  it('a week runs from Sunday to Saturday, as the sheet counts its weeks', () => {
    assert.equal(new Date(weekStartOf(T('2026-12-19T12:00:00Z'))).toISOString(), '2026-12-13T00:00:00.000Z'); // a Saturday
    assert.equal(new Date(weekStartOf(T('2026-12-20T00:00:00Z'))).toISOString(), '2026-12-20T00:00:00.000Z'); // the Sunday after
    assert.equal(new Date(weekStartOf(T('2026-12-26T23:59:59Z'))).toISOString(), '2026-12-20T00:00:00.000Z');
    assert.equal(weekDays(T('2026-12-20T00:00:00Z')), 'Sun 20 Dec to Sat 26 Dec');
  });

  it('a date is stored as the days since 30 December 1899, the way the sheet holds it', () => {
    assert.equal(sheetSerial(T('2026-12-19T12:00:00Z')), 46375); // the Block Key of the airline's real 19 December rows
    assert.equal(sheetSerial(T('2026-11-01T00:00:00Z')), 46327);
  });

  it('a window is written as the sheet does: 05:59:59 as 0600, 23:59:59 as 2359', () => {
    assert.equal(zuluWindowText(T('2026-12-19T12:00:00Z'), T('2026-12-20T05:59:59Z')), '1200-0600z');
    assert.equal(zuluWindowText(T('2026-12-20T06:00:00Z'), T('2026-12-20T23:59:59Z')), '0600-2359z');
    assert.equal(zuluWindowText(T('2026-12-20T00:00:00Z'), T('2026-12-20T23:59:59Z')), '0000-2359z');
    assert.equal(zuluWindowText(T('2026-12-20T06:00:00Z'), T('2026-12-21T05:59:59Z')), '0600-0600z');
    assert.equal(new Date(shownEnd(T('2026-12-20T23:59:59Z'))).toISOString(), '2026-12-20T23:59:00.000Z');
  });

  it('the US Central window comes out the way the airline types it (central standard time in winter)', () => {
    assert.equal(centralWindowText(T('2026-12-19T12:00:00Z'), T('2026-12-20T05:59:59Z')), 'Sat 0600 - Sun 0000 CT');
    assert.equal(centralWindowText(T('2026-12-20T06:00:00Z'), T('2026-12-20T23:59:59Z')), 'Sun 0000 - Sun 1759 CT');
    // in summer the same window is an hour earlier in the day, as US Central time is
    assert.equal(centralWindowText(T('2027-07-04T06:00:00Z'), T('2027-07-04T23:59:59Z')), 'Sun 0100 - Sun 1859 CT');
  });
});

describe('importing a week at a time', () => {
  it('adds the first week the sheet does not have, after the last flight, and counts its week on from the sheet', () => {
    // The sheet has Week 7 (13 to 19 December) already, so the file's week of 20 December is Week 8.
    const sheet = grid([row('KDEN-KSEA', '12/18/2026', 'Week 7'), row('KSEA-KDEN', '12/19/2026', 'Week 7')]);
    const plan = ready(planImport(flights(), sheet, NOW));
    assert.equal(new Date(plan.weekStart).toISOString(), '2026-12-20T00:00:00.000Z');
    assert.equal(plan.weekLabel, 'Week 8');
    assert.equal(plan.flights.length, 3); // the week of 20 December: three flights, not the whole file
    assert.equal(plan.firstRow, 4); // heading row 1, two flights on rows 2 and 3
    assert.equal(plan.lastRow, 6);
    assert.equal(plan.weeksLeft, 1);
    assert.equal(new Date(plan.nextWeekStart as number).toISOString(), '2026-12-27T00:00:00.000Z');
    assert.equal(plan.inSheet, 1, 'the straggler for 19 December belongs to a week the sheet has: it is not added');
    assert.equal(plan.passengers, 3);
    assert.deepEqual(plan.leftToSheet, []);
    const at = (a1: string) => plan.cells.find((c) => c.a1 === a1)?.value;
    assert.equal(at('B4'), 'EFHK-EBBR'); // route
    assert.equal(at('D4'), 46376); // date (20 December)
    assert.equal(at('E4'), 'Week 8');
    assert.equal(at('F4'), '0600-2359z');
    assert.equal(at('G4'), 'Sun 0000 - Sun 1759 CT');
    assert.equal(at('B6'), 'KMIA-KORD'); // the 22nd, after the two of the 20th: in the order the windows open
    assert.equal(at('F6'), '1200-0600z');
    // nothing else in a row is touched: no flight number, distance, pilot, aircraft, ticks or pay
    assert.deepEqual([...new Set(plan.cells.map((c) => c.a1.replace(/\d+/g, '')))].sort(), ['B', 'D', 'E', 'F', 'G']);
  });

  it('goes on to the next week when the sheet has the one before, and says the data is old once every week is in', () => {
    const list = flights();
    let sheet = grid([row('KDEN-KSEA', '12/19/2026', 'Week 7')]);
    const week8 = ready(planImport(list, sheet, NOW));
    // the week is written: the sheet now holds it
    const added = week8.flights.map((f, k) => row(`${f.dep}-${f.arr}`, `12/${new Date(f.start).getUTCDate()}/2026`, 'Week 8'));
    sheet = grid([row('KDEN-KSEA', '12/19/2026', 'Week 7'), ...added]);
    const week9 = ready(planImport(list, sheet, NOW));
    assert.equal(new Date(week9.weekStart).toISOString(), '2026-12-27T00:00:00.000Z');
    assert.equal(week9.weekLabel, 'Week 9');
    assert.equal(week9.flights.length, 2);
    assert.equal(week9.weeksLeft, 0);
    assert.equal(week9.nextWeekStart, null);
    assert.equal(week9.firstRow, 2 + added.length + 1);
    // …and with that written too, there is nothing left: the file is old
    sheet = grid([...sheet.values.slice(1), ...week9.flights.map((f) => row(`${f.dep}-${f.arr}`, '12/27/2026', 'Week 9'))]);
    const old = planImport(list, sheet, NOW);
    assert.equal(old.kind, 'old');
    if (old.kind === 'old') {
      assert.equal(old.flights, 6);
      assert.equal(old.inSheet, 6);
      assert.equal(old.over, 0);
      assert.equal(new Date(old.from).toISOString(), '2026-12-19T12:00:00.000Z');
      assert.equal(old.sheetThrough, Date.UTC(2026, 11, 27));
    }
  });

  it('starts at Week 1 in a sheet with no flights (after the sheet was cleared)', () => {
    const plan = ready(planImport(flights(), grid([]), NOW));
    // the week of the 13th holds only the straggler, and it is not over yet (its window closes at 05:59 on the 20th)
    assert.equal(plan.weekLabel, 'Week 1');
    assert.equal(plan.flights.length, 1);
    assert.equal(plan.firstRow, 2);
    assert.equal(plan.weeksLeft, 2);
  });

  it('skips weeks that are over, and calls a file old when nothing in it is still to come', () => {
    const later = T('2027-02-01T00:00:00Z');
    const old = planImport(flights(), grid([]), later);
    assert.equal(old.kind, 'old');
    if (old.kind === 'old') {
      assert.equal(old.over, 6);
      assert.equal(old.inSheet, 0);
      assert.equal(old.sheetThrough, null);
    }
    // the first week is over but the later ones are not: the first open week is the one that is added
    const mid = ready(planImport(flights(), grid([]), T('2026-12-21T00:00:00Z')));
    assert.equal(new Date(mid.weekStart).toISOString(), '2026-12-20T00:00:00.000Z');
  });

  it('leaves a column the sheet fills with a formula to the sheet, and says so', () => {
    const rows = [row('KDEN-KSEA', '12/19/2026', 'Week 7')];
    const stored = [row('KDEN-KSEA', '12/19/2026', '=ARRAYFORMULA(...)')];
    const plan = ready(planImport(flights(), { values: [HEADER, ...rows], stored: [HEADER, ...stored] }, NOW));
    assert.deepEqual(plan.leftToSheet, ['Week #']);
    assert.equal(plan.weekLabel, null);
    assert.ok(!plan.cells.some((c) => c.a1.startsWith('E')));
  });

  it('refuses a sheet whose routes, dates or windows are formulas, whose heading it cannot find, or whose next rows are not empty', () => {
    const formulaRoute = planImport(flights(), { values: [HEADER, row('KDEN-KSEA', '12/19/2026', 'Week 7')], stored: [HEADER, ['', '=A1', '', '12/19/2026', 'Week 7']] }, NOW);
    assert.equal(formulaRoute.kind, 'problem');
    assert.match((formulaRoute as { message: string }).message, /\*\*Route\*\* column is filled by a formula/);
    const noHeader = planImport(flights(), { values: [['a', 'b'], ['c', 'd']], stored: [['a', 'b'], ['c', 'd']] }, NOW);
    assert.equal(noHeader.kind, 'problem');
    const notes = [HEADER, row('KDEN-KSEA', '12/19/2026', 'Week 7'), ['', '', '', '', '', '', '', '', '', '', '', '', ''], ['', '', '', '12/20/2026']];
    const stray = planImport(flights(), { values: notes, stored: notes }, NOW);
    assert.equal(stray.kind, 'problem');
    assert.match((stray as { message: string }).message, /Row 4 .*Date/);
  });
});

describe('emptying the schedule', () => {
  const full: string[][] = [
    ['EXA1', 'KMIA-LIRF', '4000', '11/1/2026', 'Week 1', '0600-2359z', 'Sun 0000 - Sun 1759 CT', 'Alex Smith', 'A333', 'TRUE', 'TRUE', '$54,489.00', '$8,173.35'],
    ['EXA2', 'LIRF-EGLL', '500', '11/1/2026', 'Week 1', '0600-2359z', 'Sun 0000 - Sun 1759 CT', 'Sam Jones', 'B738', 'TRUE', 'FALSE', '$20,000.00', '$3,000.00'],
    ['EXA3', 'EGLL-EFHK', '900', '11/2/2026', 'Week 1', '0600-2359z', 'Mon 0000 - Mon 1759 CT', '', 'B738', 'FALSE', 'FALSE', '', ''],
  ];

  it('empties everything below the heading row that was typed, in runs of cells', () => {
    const plan = planClear(grid(full));
    assert.equal(plan.kind, 'ready');
    if (plan.kind !== 'ready') return;
    assert.equal(plan.headerRow, 1);
    assert.equal(plan.flights, 3);
    // every column holds something in rows 2 to 4 except Pilot, Profit Made and Pilot Pay (blank on row 4, an unflown flight); an unticked box (FALSE) is left,
    // and a ticked one (TRUE) is not emptied but set back to unticked
    assert.deepEqual(plan.ranges, ['A2:A4', 'B2:B4', 'C2:C4', 'D2:D4', 'E2:E4', 'F2:F4', 'G2:G4', 'H2:H3', 'I2:I4', 'L2:L3', 'M2:M3']);
    assert.deepEqual(plan.unticks, ['J2', 'J3', 'K2']);
  });

  it('counts the cells it would empty exactly', () => {
    const plan = planClear(grid(full));
    if (plan.kind !== 'ready') return assert.fail('not ready');
    const typed = full.flat().filter((c) => c !== '' && c !== 'FALSE').length;
    assert.equal(plan.cells, typed, 'typed cells and ticked boxes');
  });

  it('leaves the heading, anything above it, and every formula alone', () => {
    const rows = full.map((r) => [...r]);
    const stored = full.map((r) => [...r]);
    stored[0]![8] = '=VLOOKUP(B3,Types!A:B,2,FALSE)'; // a formula in one Aircraft cell (sheet row 3)
    stored[1]![12] = '=L4*0.15'; // and one in Pilot Pay (sheet row 4)
    const banner = ['Example Air schedule'];
    const plan = planClear({ values: [banner, HEADER, ...rows], stored: [banner, HEADER, ...stored] });
    if (plan.kind !== 'ready') return assert.fail('not ready');
    assert.equal(plan.headerRow, 2, 'the banner is above the heading row');
    // Aircraft: the formula's cell (row 3) is skipped, the two below it are emptied. Pilot Pay: row 3 is emptied, the formula's cell (row 4) is skipped.
    assert.ok(plan.ranges.includes('I4:I5'));
    assert.ok(!plan.ranges.includes('I3'));
    assert.ok(plan.ranges.includes('M3'));
    assert.deepEqual([...plan.formulaColumns].sort(), ['Aircraft', 'Pilot Pay']);
    const covered = (a1: string) => plan.ranges.some((r) => {
      const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(r)!;
      const [col, first, last] = [m[1]!, Number(m[2]), Number(m[4] ?? m[2])];
      const mine = /^([A-Z]+)(\d+)$/.exec(a1)!;
      return mine[1] === col && Number(mine[2]) >= first && Number(mine[2]) <= last;
    });
    assert.equal(covered('I3'), false, 'the cell with a formula is not emptied');
    assert.equal(covered('M4'), false);
    assert.equal(covered('B1'), false, 'the banner stays');
    assert.equal(covered('B2'), false, 'the heading row stays');
    assert.equal(covered('B3'), true);
  });

  it('leaves what a formula spreads into a cell (it shows something and stores nothing)', () => {
    const stored = full.map((r) => [...r]);
    for (const r of stored) r[4] = ''; // the Week # column is spread from one formula above: stored empty, shown filled
    const plan = planClear({ values: [HEADER, ...full], stored: [HEADER, ...stored] });
    if (plan.kind !== 'ready') return assert.fail('not ready');
    assert.ok(!plan.ranges.some((r) => r.startsWith('E')));
  });

  it('warns of pay that has not been paid out yet', () => {
    const plan = planClear(grid(full));
    if (plan.kind !== 'ready') return assert.fail('not ready');
    assert.equal(plan.unpaid, 1); // EXA2: $3,000 owed, Pilot Paid not ticked; EXA1 is paid and EXA3 has no pay
    const cancelled = full.map((r) => [...r]);
    cancelled[1]![7] = 'Cancelled';
    const again = planClear(grid(cancelled));
    if (again.kind !== 'ready') return assert.fail('not ready');
    assert.equal(again.unpaid, 0, 'a cancelled flight is not owed');
  });

  it('does nothing to a tab with no heading row', () => {
    const plan = planClear({ values: [['Notes'], ['Something']], stored: [['Notes'], ['Something']] });
    assert.equal(plan.kind, 'problem');
  });

  it('has nothing to empty on a sheet that holds no flights', () => {
    const plan = planClear(grid([]));
    if (plan.kind !== 'ready') return assert.fail('not ready');
    assert.equal(plan.cells, 0);
    assert.deepEqual(plan.ranges, []);
  });
});

/* ------------------------------------------------------------------ against the sheet itself */

const { account, publicKey } = makeServiceAccount();

/** The file as the sheet's own clock sees it: 2026-11-11, with the airline's Week 2 (8 to 14 November) in the sheet already. */
const NOV_CSV = [
  'departure,arrival,landing_slot_start_time,landing_slot_end_time,payload_type',
  'KORD,KSFO,2026-11-14T12:00:00Z,2026-11-15T05:59:59Z,cargo',
  'EFHK,EBBR,2026-11-15T06:00:00Z,2026-11-15T23:59:59Z,passengers',
  'LIRF,EGLL,2026-11-15T06:00:00Z,2026-11-15T23:59:59Z,passengers',
  'KMIA,KORD,2026-11-17T12:00:00Z,2026-11-18T05:59:59Z,passengers',
  'EGLL,LFPG,2026-11-22T06:00:00Z,2026-11-22T23:59:59Z,passengers',
  'EGLL,EGKK,2026-11-22T06:00:00Z,2026-11-22T23:59:59Z,cargo',
].join('\n');

const sheetRow = (route: string, date: string, week: string, o: { pilot?: string; done?: boolean; paid?: boolean; pay?: string } = {}): string[] => [
  '', route, '', date, week, '0600-2359z', 'Thu 0000 - Thu 1759 CT', o.pilot ?? '', 'A320', o.done ? 'TRUE' : 'FALSE', o.paid ? 'TRUE' : 'FALSE', '', o.pay ?? '',
];

describe('against the sheet', () => {
  let h: Harness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  const panel = () => h.store.getPanel(h.panel.id)!;
  const week = (iso: string, count: number) => ({ weekStart: Date.parse(iso), flights: count });

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    h.store.updatePanel(h.panel.id, { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
    g.values = [HEADER, sheetRow('EGLL-EGCC', '11/12/2026', 'Week 2', { pilot: 'Alex Smith', done: true, paid: true, pay: '$300.00' }), sheetRow('EGCC-EGLL', '11/13/2026', 'Week 2', { pilot: 'Sam Jones', done: true, pay: '$250.00' }), sheetRow('EGLL-EGKK', '11/13/2026', 'Week 2')];
  });
  afterEach(async () => {
    await h.close();
  });

  const failure = async (p: Promise<unknown>): Promise<WriteBackError> => {
    try {
      await p;
    } catch (e) {
      return e as WriteBackError;
    }
    throw new Error('expected a WriteBackError');
  };

  describe('adding a week', () => {
    it('writes the next week after the last flight, in one request, with the dates as dates', async () => {
      const flights = parseContractSchedule(NOV_CSV);
      const before = g.values.map((r) => [...r]);
      const { plan } = await wb.importWeek(panel(), flights, week('2026-11-15T00:00:00Z', 3));
      assert.equal(plan.weekLabel, 'Week 3');
      assert.equal(g.writes.length, 1, 'one request');
      assert.deepEqual([g.cell('B5'), g.cell('D5'), g.cell('E5'), g.cell('F5'), g.cell('G5')], ['EFHK-EBBR', '11/15/2026', 'Week 3', '0600-2359z', 'Sun 0000 - Sun 1759 CT']);
      assert.deepEqual([g.cell('B7'), g.cell('F7')], ['KMIA-KORD', '1200-0600z']);
      assert.deepEqual([g.cell('B8'), g.cell('D8')], ['', ''], 'only the week was added');
      assert.deepEqual(g.values.slice(0, 4), before, 'what was there is as it was');
      // the date cells had no date format, so they were given one (and nothing else about them was touched)
      assert.equal(g.formats.get('D5')?.type, 'DATE');
      assert.equal(g.formats.get('D7')?.type, 'DATE');
      for (const row of g.values.slice(4, 7)) assert.deepEqual([0, 2, 7, 8, 9, 10, 11, 12].map((col) => row[col] ?? ''), ['', '', '', '', '', '', '', ''], 'flight numbers, distances, pilots, aircraft, ticks and pay are left empty');
    });

    it('goes on with the next week, and then says the file is old', async () => {
      const flights = parseContractSchedule(NOV_CSV);
      await wb.importWeek(panel(), flights, week('2026-11-15T00:00:00Z', 3));
      const second = await wb.previewImport(panel(), flights);
      assert.equal(second.kind, 'ready');
      if (second.kind === 'ready') {
        assert.equal(second.weekLabel, 'Week 4');
        assert.equal(second.firstRow, 8);
        assert.equal(second.weeksLeft, 0);
      }
      await wb.importWeek(panel(), flights, week('2026-11-22T00:00:00Z', 2));
      assert.equal(g.cell('E8'), 'Week 4');
      const snapshot = JSON.stringify(g.values);
      const writes = g.writes.length;
      const old = await wb.previewImport(panel(), flights);
      assert.equal(old.kind, 'old');
      if (old.kind === 'old') assert.equal(old.inSheet, 6);
      const again = await failure(wb.importWeek(panel(), flights, week('2026-11-22T00:00:00Z', 2)));
      assert.equal(again.code, 'LAYOUT');
      assert.match(again.message, /nothing left in that file/);
      assert.equal(JSON.stringify(g.values), snapshot, 'importing the same file again changes nothing');
      assert.equal(g.writes.length, writes);
    });

    it('writes nothing if the sheet is not as the person saw it', async () => {
      const flights = parseContractSchedule(NOV_CSV);
      const e = await failure(wb.importWeek(panel(), flights, week('2026-11-22T00:00:00Z', 2)));
      assert.equal(e.code, 'LAYOUT');
      assert.match(e.message, /sheet changed after you looked/);
      assert.equal(g.writes.length, 0);
    });

    it('will not write over anything below the last flight', async () => {
      g.values.push(['', '', '', '11/30/2026', '', '', '', 'note: check the pay']);
      const flights = parseContractSchedule(NOV_CSV);
      const e = await failure(wb.importWeek(panel(), flights, week('2026-11-15T00:00:00Z', 3)));
      assert.equal(e.code, 'LAYOUT');
      assert.match(e.message, /Row 5 .*Date/);
      assert.equal(g.writes.length, 0);
    });

    it('will not write into a column that is a formula, and says so', async () => {
      g.formulas.set('D2', '=TODAY()');
      const e = await failure(wb.importWeek(panel(), parseContractSchedule(NOV_CSV), week('2026-11-15T00:00:00Z', 3)));
      assert.equal(e.code, 'LAYOUT');
      assert.match(e.message, /\*\*Date\*\* column is filled by a formula/);
      assert.equal(g.writes.length, 0);
    });

    it('says so when the flights did not land where they should (somebody changed the sheet while it was written)', async () => {
      // the reads are the two of the plan, then the check after the write: the sheet is changed just before that last one
      g.beforeNextRead = () => {
        g.beforeNextRead = () => {
          g.beforeNextRead = () => {
            g.values[4]![1] = 'SOMEONE-ELSE';
          };
        };
      };
      const e = await failure(wb.importWeek(panel(), parseContractSchedule(NOV_CSV), week('2026-11-15T00:00:00Z', 3)));
      assert.equal(e.code, 'NOT_APPLIED');
      assert.match(e.message, /check rows 5 to 7/i);
    });

    it('keeps a date format the cells already have', async () => {
      for (let r = 5; r <= 7; r++) g.formats.set(`D${r}`, { type: 'DATE', pattern: 'ddd m/d' });
      await wb.importWeek(panel(), parseContractSchedule(NOV_CSV), week('2026-11-15T00:00:00Z', 3));
      assert.equal(g.formatChanges.length, 0);
      assert.equal(g.formats.get('D5')?.pattern, 'ddd m/d');
    });

    it('says the tab is out of rows when Google will not take the flights, and adds nothing', async () => {
      g.maxRows = 4;
      const e = await failure(wb.importWeek(panel(), parseContractSchedule(NOV_CSV), week('2026-11-15T00:00:00Z', 3)));
      assert.equal(e.code, 'GOOGLE');
      assert.match(e.message, /nothing was added.*out of rows.*rows 5 to 7.*add some at the bottom/);
      assert.equal(g.values.length, 4);
    });

    it('is told by the sheet when the bot may not write to it', async () => {
      g.mode = 'view-only';
      const e = await failure(wb.importWeek(panel(), parseContractSchedule(NOV_CSV), week('2026-11-15T00:00:00Z', 3)));
      assert.equal(e.code, 'GOOGLE');
    });
  });

  describe('clearing the sheet', () => {
    it('empties what was typed, and leaves the headings, the formulas and what they show', async () => {
      g.formulas.set('M3', '=L3*0.15'); // the pay of one flight is worked out by the sheet
      g.formulas.set('H1', '=HEADINGFORMULA()');
      const { plan, backup, left } = await wb.clearSchedule(panel());
      assert.equal(left, 0);
      assert.equal(plan.flights, 3);
      assert.equal(plan.unpaid, 1, 'Sam Jones is owed $250.00 and is not marked paid');
      assert.equal(g.clears.length, 1);
      assert.ok(g.clears[0]!.ranges.every((r) => r.startsWith("'Example Air Sign Up'!")));
      assert.deepEqual(g.values[0], HEADER, 'the heading row is as it was');
      // an unticked box (FALSE) is as good as empty and is left; nothing else is, except the cell a formula fills
      for (const row of g.values.slice(1)) assert.ok(row.every((c, col) => c === '' || c === 'FALSE' || (row === g.values[2] && col === 12)), `nothing is left in ${JSON.stringify(row)}`);
      assert.equal(g.cell('M3'), '$250.00', 'the formula, and what it shows, stay');
      assert.deepEqual([g.cell('J2'), g.cell('J3'), g.cell('K2')], ['FALSE', 'FALSE', 'FALSE'], 'a ticked box is set back to unticked');
      assert.equal(g.formulas.get('M3'), '=L3*0.15');
      // the copy for the person is the sheet as it was
      assert.match(backup, /Route,/);
      assert.match(backup, /Alex Smith/);
      assert.match(backup, /\$250\.00/);
    });

    it('clears only what it found, in a few ranges', async () => {
      await wb.clearSchedule(panel());
      // thirteen columns, and the flights in rows 2 to 4: no more ranges than there are columns with something in them
      assert.ok(g.clears[0]!.ranges.length <= 13, g.clears[0]!.ranges.join(' '));
      assert.ok(g.clears[0]!.ranges.every((r) => /!([A-Z]+)(\d+)(:\1\d+)?$/.test(r)), g.clears[0]!.ranges.join(' '));
    });

    it('does not take what a formula spreads down a column for something that was not cleared', async () => {
      // Week # is one formula in E2 that fills the cells below it, which go on showing whatever it gives them.
      g.formulas.set('E2', '=ARRAYFORMULA(IF(ROW(E2:E4),"Week 1"))');
      g.spilled.add('E3');
      g.spilled.add('E4');
      const { left } = await wb.clearSchedule(panel());
      assert.equal(left, 0);
    });

    it('says when something was typed in the sheet while it was being cleared', async () => {
      // the two reads of the plan, then the two after the clearing: the second pair finds somebody typed
      g.beforeNextRead = () => {
        g.beforeNextRead = () => {
          g.beforeNextRead = () => {
            g.values.push(['', 'KJFK-KBOS', '', '11/20/2026']);
          };
        };
      };
      const { left } = await wb.clearSchedule(panel());
      assert.equal(left, 2);
    });

    it('asks nothing of Google when there is nothing to clear', async () => {
      g.values = [HEADER];
      const { plan, left } = await wb.clearSchedule(panel());
      assert.equal(plan.cells, 0);
      assert.equal(left, 0);
      assert.equal(g.clears.length, 0);
    });

    it('does nothing to a tab with no heading row, and says so', async () => {
      g.values = [['just notes'], ['more notes']];
      const e = await failure(wb.clearSchedule(panel()));
      assert.equal(e.code, 'LAYOUT');
      assert.equal(g.clears.length, 0);
      assert.deepEqual(g.values, [['just notes'], ['more notes']]);
    });

    it('is refused by Google when the bot may only view the sheet, and nothing is changed', async () => {
      g.mode = 'view-only';
      const e = await failure(wb.clearSchedule(panel()));
      assert.equal(e.code, 'GOOGLE');
      assert.equal(g.values.length, 4);
      assert.equal(g.cell('E2'), 'Week 2');
    });

    it('is taken in turn with the other writes to the tab', async () => {
      const [a, b] = await Promise.all([wb.clearSchedule(panel()), wb.clearSchedule(panel())]);
      assert.equal(a.plan.flights, 3);
      assert.equal(b.plan.flights, 0, 'the second finds it already empty');
      assert.equal(g.clears.length, 1);
    });
  });
});

void T0;

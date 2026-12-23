import type { Cell } from '../google/sheetsApi.js';
import { canon, ImportError, parseCsv, parseUtc } from '../jobs/import.js';
import { colLetter, findHeader, isCancelled, isTicked, PAID_COLUMNS, PAY_COLUMNS, parseSheetDate } from '../jobs/sheet.js';
import { parseMoney } from './contributions.js';

/**
 * Two things a manager does to the airline's schedule sheet, worked out here without touching anything: emptying it for a new schedule (`planClear`), and
 * adding a week of flights at a time from the schedule file Aeroconomy gives for a contract (`parseContractSchedule`, `planImport`). Nothing in this file
 * reads or writes a sheet: it is handed what the sheet holds (`SheetGrid`) and says what to do about it, so every rule can be tried on its own.
 */

const DAY = 86_400_000;
const MINUTE = 60_000;

/** What the sheet holds: each cell as it shows (`values`) and as it is stored (`stored`: a formula where there is one). Rows and trailing cells that are empty may be missing. */
export interface SheetGrid {
  values: string[][];
  stored: string[][];
}

/* ------------------------------------------------------------------ Aeroconomy's schedule file */

export const MAX_SCHEDULE_BYTES = 1024 * 1024;
export const MAX_SCHEDULE_FLIGHTS = 5000;

/** One flight of the file: where, and the landing window it has to be flown in (UTC, epoch milliseconds). */
export interface ContractFlight {
  dep: string;
  arr: string;
  start: number;
  end: number;
  /** `passengers` or `cargo`, as the file says. */
  payload: string | null;
}

const AIRPORT = /^[A-Z0-9]{3,4}$/;

/**
 * The schedule file from an Aeroconomy contract: a CSV with `departure`, `arrival`, `landing_slot_start_time` and `landing_slot_end_time` (UTC) for each
 * flight, and other columns (payload, payment) that are not used. The whole file is refused if any row is bad, so a typo cannot silently leave a flight out.
 */
export function parseContractSchedule(text: string): ContractFlight[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_SCHEDULE_BYTES) throw new ImportError(`The file is larger than ${MAX_SCHEDULE_BYTES / 1024} KB.`);
  const rows = parseCsv(text);
  const header = rows[0];
  if (!header) throw new ImportError('The file is empty.');
  const find = (...names: string[]): number => header.findIndex((h) => names.includes(canon(h)));
  const iDep = find('departure', 'departureairport');
  const iArr = find('arrival', 'arrivalairport');
  const iStart = find('landingslotstarttime', 'landingslotstart');
  const iEnd = find('landingslotendtime', 'landingslotend');
  const iPayload = find('payloadtype');
  if (iDep < 0 || iArr < 0 || iStart < 0 || iEnd < 0) {
    throw new ImportError("That doesn't look like the schedule file from Aeroconomy. I need these columns in its first row: departure, arrival, landing_slot_start_time and landing_slot_end_time.");
  }
  if (rows.length === 1) throw new ImportError('The file has headings but no flights in it.');
  if (rows.length - 1 > MAX_SCHEDULE_FLIGHTS) throw new ImportError(`More than ${MAX_SCHEDULE_FLIGHTS} flights in one file.`);

  const problems: string[] = [];
  const flights: ContractFlight[] = [];
  rows.slice(1).forEach((cells, i) => {
    const label = `row ${i + 2}`;
    const dep = (cells[iDep] ?? '').trim().toUpperCase();
    const arr = (cells[iArr] ?? '').trim().toUpperCase();
    const start = parseUtc(cells[iStart] ?? '');
    const end = parseUtc(cells[iEnd] ?? '');
    const errors: string[] = [];
    if (!AIRPORT.test(dep)) errors.push(`the departure "${dep.slice(0, 12)}" isn't an airport code`);
    if (!AIRPORT.test(arr)) errors.push(`the arrival "${arr.slice(0, 12)}" isn't an airport code`);
    if (AIRPORT.test(dep) && dep === arr) errors.push('it departs from and arrives at the same airport');
    if (start === null) errors.push(`the landing window start "${(cells[iStart] ?? '').slice(0, 30)}" isn't a time I can read`);
    if (end === null) errors.push(`the landing window end "${(cells[iEnd] ?? '').slice(0, 30)}" isn't a time I can read`);
    if (start !== null && end !== null && end <= start) errors.push('its landing window ends before it starts');
    if (errors.length > 0 || start === null || end === null) {
      problems.push(`${label}: ${errors.join('; ')}`);
      return;
    }
    const payload = iPayload >= 0 ? (cells[iPayload] ?? '').trim().toLowerCase().slice(0, 20) : '';
    flights.push({ dep, arr, start, end, payload: payload || null });
  });
  if (problems.length > 0) {
    const shown = problems.slice(0, 10);
    throw new ImportError(`Nothing was imported: ${problems.length} problem${problems.length === 1 ? '' : 's'} found in the file.`, [...shown, ...(problems.length > shown.length ? [`…and ${problems.length - shown.length} more`] : [])]);
  }
  return flights;
}

/* ------------------------------------------------------------------ weeks, and how the sheet writes a window */

/** The Sunday (UTC midnight) of the week a moment falls in. The airline's sheet counts its weeks from a Sunday: Week 1 began on 1 November 2026. */
export function weekStartOf(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - d.getUTCDay() * DAY;
}

/** A flight's date in the sheet: the day its landing window opens (UTC). */
const dayOf = (ms: number): number => Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate());

/** A date as the sheet stores it: days since 30 December 1899. */
export const sheetSerial = (ms: number): number => Math.round((dayOf(ms) - Date.UTC(1899, 11, 30)) / DAY);

/**
 * Where a window ends, as a sheet writes it: a window that ends at 05:59:59 is written as ending at 0600, and one that ends at 23:59:59 as 2359
 * (not 0000, which would read as the start of the day).
 */
export function shownEnd(end: number): number {
  const up = Math.ceil(end / MINUTE) * MINUTE;
  return up % DAY === 0 ? up - MINUTE : up;
}

const hhmm = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

/** `1200-0600z`: how the sheet's Landing Window Zulu column shows a window (an end earlier than the start means the next day). */
export const zuluWindowText = (start: number, end: number): string => `${hhmm(start)}-${hhmm(shownEnd(end))}z`;

const central = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const centralTime = (ms: number): string => {
  const p = Object.fromEntries(central.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.hour}${p.minute}`;
};

/** `Sat 0600 - Sun 0000 CT`: the same window in US Central time, as the sheet's Landing Window US Central column shows it. */
export const centralWindowText = (start: number, end: number): string => `${centralTime(start)} - ${centralTime(shownEnd(end))} CT`;

/* ------------------------------------------------------------------ reading the sheet */

/** The columns of the schedule tab the two tasks use, by position (zero-based; -1 where the tab has none). */
export interface ScheduleColumns {
  /** The heading row's index (zero-based). */
  header: number;
  route: number;
  date: number;
  window: number;
  week: number;
  central: number;
}

/** Where things are on the schedule tab, or null when it has no heading row with Route and Date. */
export function scheduleColumns(values: string[][]): ScheduleColumns | null {
  const header = findHeader(values);
  if (!header) return null;
  const at = (pred: (n: string) => boolean) => header.names.findIndex(pred);
  return {
    header: header.index,
    route: at((n) => n === 'route'),
    date: at((n) => n === 'date'),
    window: at((n) => n.includes('window') && (n.includes('zulu') || n.includes('utc'))),
    week: at((n) => n === 'week' || n === 'weekno' || n === 'weeknumber'),
    central: at((n) => n.includes('window') && n.includes('central')),
  };
}

const cellOf = (rows: string[][], row: number, col: number): string => (col >= 0 ? (rows[row]?.[col] ?? '') : '');

/** Does the column hold a formula anywhere from its heading down? Such a column is the sheet's own to fill. */
const hasFormula = (stored: string[][], header: number, col: number): boolean => col >= 0 && stored.slice(header).some((r) => (r[col] ?? '').startsWith('='));

const dayText = (ms: number): string => new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
/** `Sun 20 Dec`. */
export const shortDay = dayText;
/** `Sun 20 Dec - Sat 26 Dec`: the days of the week that begins at `weekStart`. */
export const weekDays = (weekStart: number): string => `${dayText(weekStart)} to ${dayText(weekStart + 6 * DAY)}`;

/* ------------------------------------------------------------------ importing a week */

export type ImportPlan =
  /** The sheet can't take an import as it is (no heading row, a formula where the flights go, something in the rows below the last flight). */
  | { kind: 'problem'; message: string }
  /** There is nothing to import: every week of the file is in the sheet already, or is over. */
  | { kind: 'old'; flights: number; from: number; to: number; inSheet: number; over: number; sheetThrough: number | null }
  | {
      kind: 'ready';
      weekStart: number;
      /** `Week 8`, or null where the sheet has no Week column, or its own formula fills it. */
      weekLabel: string | null;
      flights: ContractFlight[];
      /** The sheet row (1 is the first) of the first and last flight. */
      firstRow: number;
      lastRow: number;
      cells: Cell[];
      /** The column of the routes and of the dates (zero-based): a date cell that does not show a date gets the date format. */
      routeColumn: number;
      dateColumn: number;
      /** How many weeks of the file come after this one, and when the next begins. */
      weeksLeft: number;
      nextWeekStart: number | null;
      /** Flights of the file in weeks the sheet has already, or whose weeks are over: not imported. */
      inSheet: number;
      over: number;
      passengers: number;
      cargo: number;
      /** The headings of the columns the import fills in, and of those the sheet fills with formulas, which the import leaves. */
      columns: string[];
      leftToSheet: string[];
    };

/** What the Week # column says for the week beginning `weekStart`: counted on from the sheet's own weeks, or Week 1 for a sheet with none. */
function weekNumberFor(weekStart: number, known: Map<number, number>): number | null {
  if (known.size === 0) return 1;
  const starts = [...known.keys()].sort((a, b) => a - b);
  const anchor = [...starts].reverse().find((s) => s <= weekStart) ?? (starts[0] as number);
  const n = (known.get(anchor) as number) + Math.round((weekStart - anchor) / (7 * DAY));
  return n >= 1 ? n : null;
}

/**
 * The next week to add to the sheet from a schedule file. A week runs from Sunday to Saturday, by the day each flight's landing window opens. The weeks the
 * sheet has flights in already are done, and so are weeks whose flights are all over; the first of the rest is the one to import. The flights go in the rows
 * after the last flight in the sheet, in the order their windows open, with the route, the date, the window (and, where the sheet has them, the week and the
 * window in US Central time). Everything else in a row is left empty for the managers, and for the bot's own fills (flight numbers, distances).
 */
export function planImport(flights: readonly ContractFlight[], grid: SheetGrid, now: number): ImportPlan {
  const cols = scheduleColumns(grid.values);
  if (!cols || cols.route < 0 || cols.date < 0 || cols.window < 0) {
    return { kind: 'problem', message: "I can't find the schedule's heading row in the sheet (a row with Route, Date and Landing Window Zulu), so I don't know where the flights go." };
  }
  const name = (col: number): string => (grid.values[cols.header]?.[col] ?? '').trim() || colLetter(col);
  for (const col of [cols.route, cols.date, cols.window]) {
    if (hasFormula(grid.stored, cols.header, col)) return { kind: 'problem', message: `The **${name(col)}** column is filled by a formula in the sheet, so I can't write flights into it.` };
  }

  // What the sheet has: the weeks with a flight in them, how they are numbered, and the last row that holds a flight.
  const present = new Set<number>();
  const numbered = new Map<number, number>();
  let last = cols.header;
  let through: number | null = null;
  for (let r = cols.header + 1; r < grid.values.length; r++) {
    const route = cellOf(grid.values, r, cols.route).trim();
    if (!route) continue;
    last = r;
    if (/^week\b/i.test(route)) continue;
    const day = parseSheetDate(cellOf(grid.values, r, cols.date));
    if (!day) continue;
    const ms = Date.UTC(day.y, day.m - 1, day.d);
    const start = weekStartOf(ms);
    present.add(start);
    through = Math.max(through ?? ms, ms);
    const n = /(\d+)/.exec(cellOf(grid.values, r, cols.week));
    if (n && !numbered.has(start)) numbered.set(start, Number(n[1]));
  }

  const byWeek = new Map<number, ContractFlight[]>();
  for (const f of flights) byWeek.set(weekStartOf(f.start), [...(byWeek.get(weekStartOf(f.start)) ?? []), f]);
  const weeks = [...byWeek.keys()].sort((a, b) => a - b);
  let inSheet = 0;
  let over = 0;
  const open: number[] = [];
  for (const w of weeks) {
    const list = byWeek.get(w) as ContractFlight[];
    if (present.has(w)) inSheet += list.length;
    else if (list.every((f) => f.end < now)) over += list.length;
    else open.push(w);
  }
  if (open.length === 0) {
    return { kind: 'old', flights: flights.length, from: Math.min(...flights.map((f) => f.start)), to: Math.max(...flights.map((f) => f.end)), inSheet, over, sheetThrough: through };
  }

  const weekStart = open[0] as number;
  const chosen = (byWeek.get(weekStart) as ContractFlight[])
    .map((f, i) => ({ f, i }))
    .sort((a, b) => a.f.start - b.f.start || a.f.end - b.f.end || a.i - b.i)
    .map((x) => x.f);

  const weekFormula = hasFormula(grid.stored, cols.header, cols.week);
  const centralFormula = hasFormula(grid.stored, cols.header, cols.central);
  const number = cols.week >= 0 && !weekFormula ? weekNumberFor(weekStart, numbered) : null;
  const weekLabel = number === null ? null : `Week ${number}`;
  const writeCentral = cols.central >= 0 && !centralFormula;
  const leftToSheet = [cols.week >= 0 && weekFormula ? name(cols.week) : '', cols.central >= 0 && centralFormula ? name(cols.central) : ''].filter(Boolean);

  const firstIndex = last + 1;
  const cells: Cell[] = [];
  const written = [cols.route, cols.date, cols.window, ...(weekLabel !== null ? [cols.week] : []), ...(writeCentral ? [cols.central] : [])];
  for (let k = 0; k < chosen.length; k++) {
    const f = chosen[k] as ContractFlight;
    const r = firstIndex + k;
    // The rows a flight goes in have to be empty: nothing of the sheet's is written over.
    for (const col of written) {
      if (cellOf(grid.values, r, col) !== '' || cellOf(grid.stored, r, col) !== '') {
        return { kind: 'problem', message: `Row ${r + 1} of the sheet, where the next flight would go, already has something in its **${name(col)}** cell. Clear it, or move the notes below the flights, then try again.` };
      }
    }
    const row = r + 1;
    cells.push({ a1: `${colLetter(cols.route)}${row}`, value: `${f.dep}-${f.arr}` });
    cells.push({ a1: `${colLetter(cols.date)}${row}`, value: sheetSerial(f.start) });
    cells.push({ a1: `${colLetter(cols.window)}${row}`, value: zuluWindowText(f.start, f.end) });
    if (weekLabel !== null) cells.push({ a1: `${colLetter(cols.week)}${row}`, value: weekLabel });
    if (writeCentral) cells.push({ a1: `${colLetter(cols.central)}${row}`, value: centralWindowText(f.start, f.end) });
  }
  return {
    kind: 'ready',
    weekStart,
    weekLabel,
    flights: chosen,
    firstRow: firstIndex + 1,
    lastRow: firstIndex + chosen.length,
    cells,
    routeColumn: cols.route,
    dateColumn: cols.date,
    weeksLeft: open.length - 1,
    nextWeekStart: open[1] ?? null,
    inSheet,
    over,
    passengers: chosen.filter((f) => f.payload === 'passengers').length,
    cargo: chosen.filter((f) => f.payload === 'cargo').length,
    columns: written.map(name),
    leftToSheet,
  };
}

/* ------------------------------------------------------------------ clearing the sheet */

export type ClearPlan =
  | { kind: 'problem'; message: string }
  | {
      kind: 'ready';
      /** The heading row's number in the sheet (1 is the first row): it, and everything above it, stays. */
      headerRow: number;
      /** The ranges to empty (`E5:E40`): only cells with something typed in them, never a formula. */
      ranges: string[];
      /** The cells holding a ticked box (TRUE): they are set back to unticked (FALSE), the state of a box nobody has ticked, rather than emptied. */
      unticks: string[];
      /** How many cells hold something typed in them now (a ticked box counts), and how many rows have a flight. */
      cells: number;
      flights: number;
      /**
       * How many of `cells` are in columns with no formula anywhere. In a column with one, a cell that shows something may be spread there by the formula
       * (Google reads it back as if it had been typed), so only these say whether the clearing took.
       */
      typed: number;
      /** Flights with a pilot pay in the sheet that is not marked paid: null where the sheet has no Pilot Pay or no Pilot Paid column. */
      unpaid: number | null;
      /** The columns that hold a formula somewhere, which are emptied only where something was typed, and the formulas stay. */
      formulaColumns: string[];
    };

/**
 * What emptying the schedule would do. Everything below the heading row goes except formulas: a cell is emptied only where something was typed into it, so a
 * column the sheet fills itself (a helper, an ARRAYFORMULA) keeps working, and what a formula shows is not "emptied" into an error. A box that was ticked is set
 * back to unticked (FALSE, as the boxes of the rows below the flights are), so the column stays as the sheet's own formulas expect it, and nothing is done to
 * formatting, colours or the rows themselves.
 */
export function planClear(grid: SheetGrid): ClearPlan {
  const cols = scheduleColumns(grid.values);
  if (!cols || cols.route < 0 || cols.date < 0) {
    return { kind: 'problem', message: "I can't find the schedule's heading row in the sheet (a row with Route and Date), so I don't know what is a flight and what is a heading. Nothing was changed." };
  }
  const heading = grid.values[cols.header] ?? [];
  const rowsEnd = Math.max(grid.values.length, grid.stored.length);
  const width = Math.max(heading.length, ...grid.stored.map((r) => r.length), ...grid.values.map((r) => r.length));
  const ranges: string[] = [];
  const unticks: string[] = [];
  let cells = 0;
  let typed = 0;
  const formulaNames = new Set<string>();
  for (let c = 0; c < width; c++) {
    const before = cells;
    let runStart = -1;
    const close = (end: number) => {
      if (runStart < 0) return;
      ranges.push(runStart === end ? `${colLetter(c)}${runStart + 1}` : `${colLetter(c)}${runStart + 1}:${colLetter(c)}${end + 1}`);
      runStart = -1;
    };
    for (let r = cols.header + 1; r < rowsEnd; r++) {
      const kept = cellOf(grid.stored, r, c);
      if (kept.startsWith('=')) formulaNames.add((heading[c] ?? '').trim() || colLetter(c));
      // Typed means stored with something in it that is not a formula; a cell that shows something but stores nothing is spread there by a formula elsewhere.
      // An unticked box (FALSE) is already as good as empty, so it is left: a sheet has thousands of them below its last flight. A ticked one is unticked.
      const box = kept.toUpperCase();
      if (box === 'TRUE') {
        close(r - 1);
        unticks.push(`${colLetter(c)}${r + 1}`);
        cells++;
      } else if (kept !== '' && !kept.startsWith('=') && box !== 'FALSE') {
        if (runStart < 0) runStart = r;
        cells++;
      } else close(r - 1);
    }
    close(rowsEnd - 1);
    if (!hasFormula(grid.stored, cols.header, c)) typed += cells - before;
  }

  let flights = 0;
  const iPay = heading.findIndex((h) => PAY_COLUMNS.includes(canon(h)));
  const iPaid = heading.findIndex((h) => PAID_COLUMNS.includes(canon(h)));
  const iPilot = heading.findIndex((h) => canon(h) === 'pilot');
  let unpaid = 0;
  for (let r = cols.header + 1; r < grid.values.length; r++) {
    const route = cellOf(grid.values, r, cols.route).trim();
    if (!route || /^week\b/i.test(route)) continue;
    flights++;
    if (iPay >= 0 && iPaid >= 0) {
      const owed = parseMoney(cellOf(grid.values, r, iPay));
      const cancelled = iPilot >= 0 && isCancelled(cellOf(grid.values, r, iPilot));
      if (owed !== null && owed > 0 && !cancelled && !isTicked(cellOf(grid.values, r, iPaid))) unpaid++;
    }
  }
  return { kind: 'ready', headerRow: cols.header + 1, ranges, unticks, cells, typed, flights, unpaid: iPay >= 0 && iPaid >= 0 ? unpaid : null, formulaColumns: [...formulaNames] };
}

/**
 * The airline's "Ferry Flights" tab: one row per ferry flight, with the pilot, date, route, distance, the Flight Completed box, the Pilot Pay
 * and the Pilot Paid box (and the aircraft and its tail number, whose columns are added when the tab has none; a Safety Deductions column is
 * filled where there is one). Reading it, and working out
 * which cells to write.
 */
import type { Cell } from '../google/sheetsApi.js';
import { canon, parseLegChain } from '../jobs/import.js';
import { isUnsetPay } from './contributions.js';
import { colLetter, DEDUCTION_COLUMNS, DISTANCE_COLUMNS, findIdColumns, isTicked, PAID_COLUMNS, PAY_COLUMNS, parseSheetDate } from '../jobs/sheet.js';

/** The tab's name, matched whatever its capitals. */
export const FERRY_TAB = 'Ferry Flights';
export const isFerryTab = (title: string): boolean => title.trim().toLowerCase() === FERRY_TAB.toLowerCase();

export interface FerryColumns {
  pilot: number;
  /** The column headed ID (or FsHub ID): the FsHub ID of the pilot named beside it. -1 where the tab has none. */
  pilotId: number;
  date: number;
  route: number;
  distance: number;
  done: number;
  pay: number;
  paid: number;
  aircraft: number;
  tail: number;
  deduction: number;
  /** The time limit of an open ferry: when it has to be landed by. */
  landBy: number;
}

export interface FerryRow {
  /** The sheet's own row number (1 is the first). */
  row: number;
  pilot: string;
  /** What the ID cell says, or an empty string. */
  pilotId: string;
  date: string;
  /** `EGLL-LSZH`, as far as the cell can be read; otherwise what it says. */
  route: string;
  aircraft: string;
  tail: string;
  done: boolean;
  pay: string;
  paid: string;
  distance: string;
  deduction: string;
  /** What the Land By cell says (a time in UTC), or an empty string. */
  landBy: string;
}

export interface FerrySheet {
  /** The index of the heading row (0 is the first row). */
  header: number;
  headings: string[];
  cols: FerryColumns;
  rows: FerryRow[];
}

/** Column titles of the time limit of an open ferry. The bot adds one headed **Land By** when it writes one and the tab has none. */
export const LAND_BY_COLUMNS = ['landby', 'timelimit', 'deadline', 'flyby', 'completeby'];

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A time in UTC written out in full, as the tab shows a time limit: `Tuesday 1st December 2026 22:00z`. */
export function fullUtc(t: number): string {
  const d = new Date(t);
  const day = d.getUTCDate();
  const suffix = day % 100 >= 11 && day % 100 <= 13 ? 'th' : (({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[day % 10] ?? 'th');
  const two = (n: number) => String(n).padStart(2, '0');
  return `${WEEKDAYS[d.getUTCDay()]} ${day}${suffix} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}z`;
}

/**
 * A time limit as the Land By cell holds it, in UTC: the way the bot writes it (`Tuesday 1st December 2026 22:00z`), `2026-12-01 22:00`, or a date and time
 * as a sheet shows them (`12/1/2026 22:00`). A date alone means the end of that day. Null when it is nothing of the kind.
 */
export function parseLandBy(text: string): number | null {
  const t = text.trim();
  if (t === '') return null;
  const clock = String.raw`(?:(?:[ T,]+|\s+at\s+)(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?\s*(?:z|utc|gmt)?`;
  const tail = (h?: string, m?: string): [number, number] => [h === undefined ? 23 : Number(h), m === undefined ? 59 : Number(m)];
  let y: number;
  let mo: number;
  let d: number;
  let at: [number, number];
  let hit: RegExpExecArray | null;
  if ((hit = new RegExp(String.raw`^(\d{4})-(\d{1,2})-(\d{1,2})${clock}$`, 'i').exec(t))) {
    [y, mo, d] = [Number(hit[1]), Number(hit[2]), Number(hit[3])];
    at = tail(hit[4], hit[5]);
  } else if ((hit = new RegExp(String.raw`^(\d{1,2})/(\d{1,2})/(\d{2}|\d{4})${clock}$`, 'i').exec(t))) {
    const day = parseSheetDate(`${hit[1]}/${hit[2]}/${hit[3]}`);
    if (!day) return null;
    [y, mo, d] = [day.y, day.m, day.d];
    at = tail(hit[4], hit[5]);
  } else if ((hit = new RegExp(String.raw`^(?:[a-z]+,?\s+)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?\s+([a-z]{3,9}),?\s+(\d{4})${clock}$`, 'i').exec(t))) {
    const month = MONTHS.findIndex((m) => m.toLowerCase().startsWith((hit as RegExpExecArray)[2]!.toLowerCase().slice(0, 3)));
    if (month < 0) return null;
    [y, mo, d] = [Number(hit[3]), month + 1, Number(hit[1])];
    at = tail(hit[4], hit[5]);
  } else return null;
  const ms = Date.UTC(y, mo - 1, d, at[0], at[1]);
  const back = new Date(ms);
  if (at[0] > 23 || at[1] > 59 || back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return ms;
}

/** What a manager writes where the pilot's name goes to put a ferry flight on the tab for any pilot to take. */
export const OPEN_MARK = 'OPEN';
/** A row a manager has left open for a pilot to take: OPEN for the pilot, and not ticked as flown. */
export const isOpenFerry = (r: Pick<FerryRow, 'pilot' | 'done'>): boolean => !r.done && r.pilot.trim().toUpperCase() === OPEN_MARK;

/** `EGLL → LSZH` and `egll-lszh` as `EGLL-LSZH`. */
export function routeKey(text: string): string {
  const legs = parseLegChain(text.trim());
  return typeof legs === 'string' ? text.trim().toUpperCase() : legs.map((l, i) => (i === 0 ? `${l.dep}-${l.arr}` : l.arr)).join('-');
}

export function readFerrySheet(values: string[][]): FerrySheet | null {
  for (let i = 0; i < Math.min(values.length, 10); i++) {
    const headings = values[i] ?? [];
    const names = headings.map(canon);
    const at = (test: (n: string) => boolean) => names.findIndex(test);
    const cols: FerryColumns = {
      pilot: at((n) => n === 'pilot' || n === 'pilotname'),
      pilotId: findIdColumns(names, 'ferry').pilot,
      date: at((n) => n === 'date' || n === 'dateofferry'),
      route: at((n) => n === 'route'),
      distance: at((n) => DISTANCE_COLUMNS.includes(n)),
      done: at((n) => n.startsWith('flightcompleted') || n === 'completed'),
      pay: at((n) => PAY_COLUMNS.includes(n)),
      paid: at((n) => PAID_COLUMNS.includes(n)),
      aircraft: at((n) => n === 'aircraft' || n === 'aircrafttype'),
      tail: at((n) => n === 'tailnumber' || n === 'tail' || n === 'registration'),
      deduction: at((n) => DEDUCTION_COLUMNS.includes(n)),
      landBy: at((n) => LAND_BY_COLUMNS.includes(n)),
    };
    // A tab is a ferry tab with these three; the Date column (and the others) are added by the bot when they are missing.
    if (cols.pilot < 0 || cols.route < 0 || cols.done < 0) continue;
    const rows: FerryRow[] = [];
    for (let r = i + 1; r < values.length; r++) {
      const cells = values[r] ?? [];
      const cell = (c: number) => (c >= 0 ? (cells[c] ?? '').trim() : '');
      if (!cell(cols.pilot) && !cell(cols.route)) continue;
      rows.push({ row: r + 1, pilot: cell(cols.pilot), pilotId: cell(cols.pilotId), date: cell(cols.date), route: routeKey(cell(cols.route)), aircraft: cell(cols.aircraft).toUpperCase(), tail: cell(cols.tail).toUpperCase(), done: isTicked(cell(cols.done)), pay: cell(cols.pay), paid: cell(cols.paid), distance: cell(cols.distance), deduction: cell(cols.deduction), landBy: cell(cols.landBy) });
    }
    return { header: i, headings, cols, rows };
  }
  return null;
}

/** The first row below the headings with nothing in it but unticked boxes. */
export function freeRow(values: string[][], sheet: FerrySheet): number {
  const { cols } = sheet;
  const data = [cols.pilot, cols.pilotId, cols.date, cols.route, cols.distance, cols.pay, cols.aircraft, cols.tail].filter((c) => c >= 0);
  for (let r = sheet.header + 1; r < values.length; r++) {
    const cells = values[r] ?? [];
    if (data.every((c) => (cells[c] ?? '').trim() === '') && !isTicked(cells[cols.done] ?? '') && !(cols.paid >= 0 && isTicked(cells[cols.paid] ?? ''))) return r + 1;
  }
  return values.length + 1;
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Which ferry a row is, as far as the sheet can say. */
export interface FerryMatch {
  pilot: string;
  route: string;
  aircraft?: string;
  tail?: string | null;
  /** Only a row of this day (midnight Zulu) will do. */
  day?: number;
}

const dayOfCell = (text: string): number | null => {
  const d = parseSheetDate(text);
  return d ? Date.UTC(d.y, d.m - 1, d.d) : null;
};

export function matchingRows(sheet: FerrySheet, match: FerryMatch): FerryRow[] {
  return sheet.rows.filter(
    (r) =>
      sameName(r.pilot, match.pilot) &&
      r.route === routeKey(match.route) &&
      (match.aircraft === undefined || sheet.cols.aircraft < 0 || r.aircraft === '' || r.aircraft === match.aircraft.toUpperCase()) &&
      (!match.tail || sheet.cols.tail < 0 || r.tail === '' || r.tail === match.tail.toUpperCase()) &&
      (match.day === undefined || dayOfCell(r.date) === match.day),
  );
}

/**
 * The cells of a new ferry: who, the route, the aircraft, the day it was asked for and the straight-line distance, where the tab has those columns. The
 * day and the distance are put right once it is flown; its pay follows then.
 */
export function newFerryCells(values: string[][], sheet: FerrySheet, entry: { pilot: string; /** Their FsHub ID, for the ID column where the tab has one. */ pilotId?: number | null; route: string; aircraft: string; tail: string | null; date?: string; nm?: number | null; landBy?: number }): { row: number; cells: Cell[] } {
  const row = freeRow(values, sheet);
  const cells: Cell[] = [];
  // A column the tab does not have yet is added after the last heading.
  let last = sheet.headings.reduce((end, h, i) => (h.trim() ? i : end), -1);
  const column = (have: number, title: string): number => {
    if (have >= 0) return have;
    last++;
    cells.push({ a1: `${colLetter(last)}${sheet.header + 1}`, value: title });
    return last;
  };
  const aircraft = column(sheet.cols.aircraft, 'Aircraft');
  const tail = column(sheet.cols.tail, 'Tail Number');
  const landBy = entry.landBy === undefined ? -1 : column(sheet.cols.landBy, 'Land By');
  const date = entry.date ? column(sheet.cols.date, 'Date') : -1;
  cells.push({ a1: `${colLetter(sheet.cols.pilot)}${row}`, value: entry.pilot });
  if (sheet.cols.pilotId >= 0 && entry.pilotId) cells.push({ a1: `${colLetter(sheet.cols.pilotId)}${row}`, value: entry.pilotId });
  if (landBy >= 0 && entry.landBy !== undefined) cells.push({ a1: `${colLetter(landBy)}${row}`, value: fullUtc(entry.landBy) });
  cells.push({ a1: `${colLetter(sheet.cols.route)}${row}`, value: routeKey(entry.route) });
  cells.push({ a1: `${colLetter(aircraft)}${row}`, value: entry.aircraft.toUpperCase() });
  if (entry.tail) cells.push({ a1: `${colLetter(tail)}${row}`, value: entry.tail.toUpperCase() });
  if (date >= 0 && entry.date) cells.push({ a1: `${colLetter(date)}${row}`, value: entry.date });
  if (sheet.cols.distance >= 0 && entry.nm !== undefined && entry.nm !== null) cells.push({ a1: `${colLetter(sheet.cols.distance)}${row}`, value: Math.round(entry.nm) });
  return { row, cells };
}

/**
 * The cells that give a ferry's row a new route. Its distance follows only where it holds the bot's own estimate of the old route (a distance somebody
 * typed, or none, is left as it is).
 */
export function routeChangeCells(sheet: FerrySheet, row: FerryRow, to: string, oldNm: number | null, newNm: number | null): Cell[] {
  const { cols } = sheet;
  const cells: Cell[] = [{ a1: `${colLetter(cols.route)}${row.row}`, value: routeKey(to) }];
  const had = Number(row.distance.replace(/nm|[,\s]/gi, ''));
  if (cols.distance >= 0 && row.distance !== '' && oldNm !== null && newNm !== null && had === Math.round(oldNm)) cells.push({ a1: `${colLetter(cols.distance)}${row.row}`, value: Math.round(newNm) });
  return cells;
}

/** Empty a ferry's row again (its boxes are left unticked). */
export function clearFerryCells(sheet: FerrySheet, row: FerryRow): Cell[] {
  const { cols } = sheet;
  const cells: Cell[] = [
    { a1: `${colLetter(cols.pilot)}${row.row}`, value: '' },
    { a1: `${colLetter(cols.route)}${row.row}`, value: '' },
  ];
  if (cols.pilotId >= 0 && row.pilotId) cells.push({ a1: `${colLetter(cols.pilotId)}${row.row}`, value: '' });
  if (cols.aircraft >= 0 && row.aircraft) cells.push({ a1: `${colLetter(cols.aircraft)}${row.row}`, value: '' });
  if (cols.tail >= 0 && row.tail) cells.push({ a1: `${colLetter(cols.tail)}${row.row}`, value: '' });
  if (cols.date >= 0 && row.date) cells.push({ a1: `${colLetter(cols.date)}${row.row}`, value: '' });
  if (cols.distance >= 0 && row.distance) cells.push({ a1: `${colLetter(cols.distance)}${row.row}`, value: '' });
  if (cols.pay >= 0 && row.pay) cells.push({ a1: `${colLetter(cols.pay)}${row.row}`, value: '' });
  if (cols.landBy >= 0 && row.landBy) cells.push({ a1: `${colLetter(cols.landBy)}${row.row}`, value: '' });
  return cells;
}

/** What a flown ferry puts on the tab. `deduction` is what a hard landing took off the pay, where the airline has that written down. */
export interface FerryDone {
  /** The pilot's FsHub ID: put in the row's ID cell if that is empty (a ferry logged before the tab had an ID column). */
  pilotId?: number | null;
  date: string;
  nm: number | null;
  pay: number | null;
  deduction?: number | null;
  /** The day and distance the bot wrote when the ferry was logged: the only ones in those cells it may now put right. */
  logged?: { date: string; nm: number | null };
}

/**
 * What is written once a ferry has been flown: the day, the distance, the tick, the pay and any deduction. Each goes into an empty cell; the day and the distance
 * also replace what the bot wrote when it was logged (the day it was asked for, the straight-line distance), but never what somebody else typed.
 */
export function doneFerryCells(values: string[][], sheet: FerrySheet, row: FerryRow, done: FerryDone): Cell[] {
  const { cols } = sheet;
  const at = (c: number) => (values[row.row - 1]?.[c] ?? '').trim();
  const cells: Cell[] = [];
  if (cols.pilotId >= 0 && done.pilotId && at(cols.pilotId) === '') cells.push({ a1: `${colLetter(cols.pilotId)}${row.row}`, value: done.pilotId });
  // A tab with no Date column gets one, after the last heading: the pay list needs the day a ferry was flown.
  let dateCol = cols.date;
  if (dateCol < 0) {
    dateCol = sheet.headings.reduce((end, h, i) => (h.trim() ? i : end), -1) + 1;
    cells.push({ a1: `${colLetter(dateCol)}${sheet.header + 1}`, value: 'Date' });
  }
  const sameDay = (a: string, b: string | undefined) => {
    const x = parseSheetDate(a);
    const y = b === undefined ? null : parseSheetDate(b);
    return x !== null && y !== null && x.y === y.y && x.m === y.m && x.d === y.d;
  };
  const sameNm = (a: string, n: number | null | undefined) => n !== null && n !== undefined && a !== '' && Number(a.replace(/[,\s]/g, '')) === Math.round(n);
  const day = cols.date >= 0 ? at(cols.date) : '';
  if (day === '' || (sameDay(day, done.logged?.date) && !sameDay(day, done.date))) cells.push({ a1: `${colLetter(dateCol)}${row.row}`, value: done.date });
  const far = at(cols.distance);
  if (cols.distance >= 0 && done.nm !== null && (far === '' || (sameNm(far, done.logged?.nm) && !sameNm(far, done.nm)))) cells.push({ a1: `${colLetter(cols.distance)}${row.row}`, value: Math.round(done.nm) });
  if (!row.done) cells.push({ a1: `${colLetter(cols.done)}${row.row}`, value: true });
  if (cols.pay >= 0 && done.pay !== null && isUnsetPay(at(cols.pay))) {
    cells.push({ a1: `${colLetter(cols.pay)}${row.row}`, value: done.pay });
    if (cols.deduction >= 0 && done.deduction && isUnsetPay(at(cols.deduction))) cells.push({ a1: `${colLetter(cols.deduction)}${row.row}`, value: done.deduction });
  }
  return cells;
}

/** A ferry's key where the pay list keeps flights: its route and day, as a schedule row's key has them, and its row. */
export const ferryPayKey = (route: string, day: number, row: number): string => `FERRY:${routeKey(route)}@${new Date(day).toISOString().slice(0, 10)}#${row}`;
export const isFerryPayKey = (key: string): boolean => key.startsWith('FERRY:');

/** The finished ferries of the tab, as the pay list reads flights: a completed row with a pilot, a route and a day. */
export function ferryFlightsForPay(values: string[][]): Array<{ row: number; pilot: string; route: string; day: number; payRaw: string; paid: boolean | null; sourceKey: string }> {
  const sheet = readFerrySheet(values);
  if (!sheet || sheet.cols.pay < 0 || sheet.cols.paid < 0) return [];
  return sheet.rows.flatMap((r) => {
    const day = dayOfCell(r.date);
    if (!r.done || !r.pilot || day === null) return [];
    const paid = r.paid === '' || /^false$/i.test(r.paid) ? false : isTicked(r.paid) ? true : null;
    return [{ row: r.row, pilot: r.pilot, route: r.route, day, payRaw: r.pay, paid, sourceKey: ferryPayKey(r.route, day, r.row) }];
  });
}

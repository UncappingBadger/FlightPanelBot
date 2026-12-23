import type { Cell } from '../google/sheetsApi.js';
import { colLetter, findFlightNumberColumn, findHeader } from '../jobs/sheet.js';

/**
 * Google offers no way to write a cell only if its row is still where it was. So after a write the tab is read again, and this works out what
 * happened: whether the cells hold what was written, and whether somebody added, removed or moved rows in the moment between the bot reading the
 * tab and writing to it. A write that landed on another flight's row is undone there and made again where the flight is now.
 *
 * A row that merely reads differently has not moved: a cell of it edited, or a formula showing something else for a while. It is taken to be where
 * it was when the flight it was is nowhere else, and it and the rows around it still have their routes and days (`stayed`).
 */

/** The columns that say who holds a flight: used as well, where they are not being written, to tell two rows of the same flight apart. */
const NAME_HEADERS = ['pilot', 'backuppilot'];

/** The columns that rows are kept in order by. Rows added, taken out or moved shift these; a flight number or an aircraft is changed where it stands. */
const PLACE_HEADERS = ['route', 'date'];

/** How many rows each side of a row must still have their routes and days for it to be taken to be where it was. */
const NEARBY = 3;

export interface Target {
  /** The sheet's own row number (1 is the first). */
  row: number;
  /** Column index (0 is A). */
  col: number;
  value: Cell['value'];
  a1: string;
}

export function targetOf(cell: Cell): Target {
  const m = /^([A-Z]+)(\d+)$/.exec(cell.a1);
  if (!m) throw new Error(`Not a cell address: ${cell.a1}`);
  const col = [...(m[1] as string)].reduce((n, c) => n * 26 + (c.charCodeAt(0) - 64), 0) - 1;
  return { row: Number(m[2]), col, value: cell.value, a1: cell.a1 };
}

const at = (values: string[][], row: number, col: number): string => values[row - 1]?.[col] ?? '';

/** Whether a cell, as the sheet shows it, holds what was written to it. A number may be shown with a currency sign, commas or a unit. */
export function cellShows(shown: string, value: Cell['value']): boolean {
  const t = shown.trim();
  if (typeof value === 'boolean') return t.toUpperCase() === (value ? 'TRUE' : 'FALSE');
  if (typeof value === 'number') {
    const digits = t.replace(/[^0-9.-]/g, '');
    if (digits === '') return false;
    // A currency format may show a negative amount in brackets: ($1,234.00).
    return Math.abs(Number(digits) * (bracketed(t) ? -1 : 1) - value) < 0.005;
  }
  return t.toLowerCase() === value.trim().toLowerCase();
}

const bracketed = (t: string): boolean => /^\(.*\)$/.test(t) && !t.includes('-');

/** What to write to put a cell back as it was, given what was written over it: `before` is what the cell showed (or held) then. */
export function putBack(before: string, written: Cell['value'], a1: string): Cell {
  if (before.startsWith('=')) return { a1, value: before, entered: true };
  const t = before.trim();
  if (t === '') return { a1, value: '' };
  if (typeof written === 'boolean' || /^(true|false)$/i.test(t)) return { a1, value: t.toUpperCase() === 'TRUE' };
  if (typeof written === 'number') {
    const plain = t.replace(/[$,\s]/g, '').replace(/^\((\d+(?:\.\d+)?)\)$/, '-$1');
    if (/^-?\d+(\.\d+)?$/.test(plain)) return { a1, value: Number(plain) };
  }
  return { a1, value: before };
}

/**
 * Where each row of one reading of a tab is in a later one, and the other way round. Null where it can't be told. Rows added or taken out leave
 * everything above and below them recognisable; a row that was only edited stays where it is.
 */
export function rowMap(before: string[][], after: string[][], written: ReadonlySet<number>): { to: (row: number) => number | null; from: (row: number) => number | null } {
  // Which flight a row is: its route, day, window, aircraft and flight number. A tab with none of these is judged by every column not being written.
  const header = findHeader(before);
  const numberColumn = header ? findFlightNumberColumn(header.cells).index : -1;
  const named = (header?.names ?? []).flatMap((n, i) => (!written.has(i) && (n === 'route' || n === 'date' || n === 'aircraft' || n.startsWith('landingwindow') || i === numberColumn) ? [i] : []));
  const width = Math.max(0, ...before.map((r) => r.length), ...after.map((r) => r.length));
  const flight = named.length > 0 ? named : Array.from({ length: width }, (_, i) => i).filter((i) => !written.has(i));
  const full = [...flight, ...(header?.names ?? []).flatMap((n, i) => (NAME_HEADERS.includes(n) && !written.has(i) ? [i] : []))];
  const sign = (row: string[] | undefined, cols: number[]) => cols.map((c) => (row?.[c] ?? '').trim().toLowerCase()).join('\u0001');
  const b = before.map((r) => sign(r, full));
  const a = after.map((r) => sign(r, full));
  let head = 0;
  while (head < b.length && head < a.length && b[head] === a[head]) head++;
  let tail = 0;
  while (tail < b.length - head && tail < a.length - head && b[b.length - 1 - tail] === a[a.length - 1 - tail]) tail++;

  const place = (header?.names ?? []).flatMap((n, i) => (!written.has(i) && PLACE_HEADERS.includes(n) ? [i] : []));
  const routeColumn = header?.names.indexOf('route') ?? -1;
  /** Whether the row at `i` is still where it was: it has a route, and it and the rows around it have the routes and days they had. */
  const stayed = (from: string[][], to: string[][], i: number): boolean => {
    if (routeColumn < 0 || written.has(routeColumn) || (from[i]?.[routeColumn] ?? '').trim() === '') return false;
    for (let j = Math.max(0, i - NEARBY); j <= i + NEARBY; j++) if (sign(from[j], place) !== sign(to[j], place)) return false;
    return true;
  };

  const mapper = (from: string[][], to: string[][], fromSigns: string[], toSigns: string[]) => (row: number): number | null => {
    const i = row - 1;
    if (i < head) return row;
    if (i >= fromSigns.length - tail) return i - fromSigns.length + toSigns.length + 1;
    // A row only edited where it stands: the same flight, with the rows around it where they were.
    if (fromSigns.length === toSigns.length && sign(from[i], flight) === sign(to[i], flight) && head >= i && tail >= fromSigns.length - i - 1) return row;
    // Otherwise the one row that reads the same, by flight and holder, or failing that by flight alone.
    let several = false;
    for (const cols of [full, flight]) {
      const wanted = sign(from[i], cols);
      const found: number[] = [];
      for (let j = head; j < to.length - tail; j++) if (sign(to[j], cols) === wanted) found.push(j);
      if (found.length === 1) return (found[0] as number) + 1;
      several ||= found.length > 1;
    }
    // No row reads as this one did: its own details read differently now. That alone does not move it.
    return !several && stayed(from, to, i) ? row : null;
  };
  return { to: mapper(before, after, b, a), from: mapper(after, before, a, b) };
}

export interface Repair {
  /** What to write now: cells put back, and cells written again where their row is. Empty when all is as it should be. */
  cells: Cell[];
  /** Cells that will be right once `cells` are written, as targets to check. */
  expect: Target[];
  /** Why something could not be put right, or null. */
  lost: string | null;
  /** Cells for a person to look at: on a row that arrived with something already in it, so what the cell held can't be known. */
  unsure: string[];
}

/**
 * A tab is read without the empty rows at its end, so a row written just past the end is counted in as the empty row it was. Without this the
 * new row looks like one that has moved, and the write is "put back".
 */
const reaching = (values: string[][], row: number): string[][] => (values.length >= row ? values : [...values, ...Array.from({ length: row - values.length }, (): string[] => [])]);
const lastRow = (rows: number[]): number => rows.reduce((a, b) => Math.max(a, b), 0);

/**
 * What it takes to make the sheet say what was meant: `before` is the tab as read just before writing `targets` (by the row numbers it had then),
 * `after` the tab as read just afterwards. Only a cell that still holds what the bot put there is put back, and only a cell that still holds what
 * it held before is written again, so nothing somebody has typed since is touched.
 */
export function repair(before: string[][], after: string[][], targets: Target[], stored: string[][] = before): Repair {
  const last = lastRow(targets.map((t) => t.row));
  before = reaching(before, last);
  after = reaching(after, last);
  stored = reaching(stored, last);
  const map = rowMap(before, after, new Set(targets.map((t) => t.col)));
  const cells: Cell[] = [];
  const expect: Target[] = [];
  const unsure: string[] = [];
  let lost: string | null = null;
  const writtenCols = new Set(targets.map((t) => t.col));
  /** A row put in empty (unticked boxes aside), as inserting one does: nothing was in its cells before the bot's write. */
  const arrivedEmpty = (row: number) => (after[row - 1] ?? []).every((cell, col) => writtenCols.has(col) || cell.trim() === '' || cell.trim().toUpperCase() === 'FALSE');
  const letter = (t: Target) => t.a1.replace(/\d+$/, '');
  // The cells that are meant to be written, by where their rows are now, so that none of them is "put back" over.
  const meant = new Set(targets.flatMap((t) => {
    const row = map.to(t.row);
    return row === null ? [] : [`${row}:${t.col}`];
  }));
  for (const t of targets) {
    const row = map.to(t.row);
    if (row !== t.row && cellShows(at(after, t.row, t.col), t.value) && !meant.has(`${t.row}:${t.col}`)) {
      // The write landed on whatever is on that row now: give that cell back what it had.
      const was = map.from(t.row);
      // A row that was not there before is taken to have had nothing in the cell (an unticked box); where it arrived with things in it, that is only a guess.
      const had = was === null ? (typeof t.value === 'boolean' ? 'FALSE' : '') : at(stored, was, t.col);
      if (was === null && !arrivedEmpty(t.row)) unsure.push(`${letter(t)}${t.row}`);
      if (!cellShows(had, t.value)) cells.push(putBack(had, t.value, `${letter(t)}${t.row}`));
    }
    if (row === null) {
      lost = 'its row can no longer be told apart';
      continue;
    }
    const now = at(after, row, t.col);
    const there = { ...t, row, a1: `${letter(t)}${row}` };
    if (cellShows(now, t.value)) {
      expect.push(there);
    } else if (now.trim().toLowerCase() === at(before, t.row, t.col).trim().toLowerCase()) {
      cells.push({ a1: there.a1, value: t.value });
      expect.push(there);
    } else {
      lost = 'somebody else has changed that cell';
    }
  }
  return { cells, expect, lost, unsure };
}

/** Whether a check found nothing to do and nothing to ask about. */
export const isRight = (r: Repair): boolean => r.cells.length === 0 && r.lost === null && r.unsure.length === 0;

/** How many cells a line of the log names before it stops. */
const NAMED_IN_LOG = 8;

/**
 * How two readings of a tab differ, for the log: which cells on the rows written to (by address and column heading), whether the cells written show
 * what was written, and how much changed elsewhere. It never says what a cell holds: those are people's names.
 */
export function differences(before: string[][], after: string[][], targets: Target[]): string {
  const headings = findHeader(before)?.cells ?? [];
  const written = new Set(targets.map((t) => `${t.row}:${t.col}`));
  const rows = [...new Set(targets.map((t) => t.row))].sort((a, b) => a - b);
  const changed = rows.flatMap((row) => {
    const was = before[row - 1] ?? [];
    const now = after[row - 1] ?? [];
    return Array.from({ length: Math.max(was.length, now.length) }, (_, col) => col)
      .filter((col) => !written.has(`${row}:${col}`) && (was[col] ?? '').trim() !== (now[col] ?? '').trim())
      .map((col) => {
        const heading = (headings[col] ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
        return `${colLetter(col)}${row}${heading ? ` (${heading})` : ''}`;
      });
  });
  const unshown = targets.filter((t) => !cellShows(at(after, t.row, t.col), t.value)).map((t) => t.a1);
  const list = (cells: string[]) => `${cells.slice(0, NAMED_IN_LOG).join(', ')}${cells.length > NAMED_IN_LOG ? ` and ${cells.length - NAMED_IN_LOG} more` : ''}`;
  const onWritten = new Set(rows);
  let elsewhere = 0;
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    if (!onWritten.has(i + 1) && (before[i] ?? []).join('\u0001') !== (after[i] ?? []).join('\u0001')) elsewhere++;
  }
  return [
    changed.length > 0 ? `read differently on the rows written to: ${list(changed)}` : 'nothing else on the rows written to reads differently',
    ...(unshown.length > 0 ? [`not showing what was written: ${list(unshown)}`] : []),
    `${elsewhere} other row${elsewhere === 1 ? '' : 's'} differ`,
    `${before.length} rows before and ${after.length} after`,
  ].join('; ');
}

/**
 * Cells worked out against one reading of the tab (`then`), moved to where those rows are in a later one (`now`). A cell whose row can't be told
 * any more, or that holds something else by now, is left out and said to be lost.
 */
export function carry(cells: Cell[], then: string[][], now: string[][]): { cells: Cell[]; lost: string | null } {
  const last = lastRow(cells.map((c) => targetOf(c).row));
  then = reaching(then, last);
  now = reaching(now, last);
  const map = rowMap(then, now, new Set(cells.map((c) => targetOf(c).col)));
  let lost: string | null = null;
  const out = cells.flatMap((c) => {
    const t = targetOf(c);
    const row = map.to(t.row);
    if (row === null) lost ??= 'its row can no longer be told apart';
    else if (at(now, row, t.col).trim().toLowerCase() !== at(then, t.row, t.col).trim().toLowerCase()) lost ??= 'somebody else has changed that cell';
    else return [{ ...c, a1: `${c.a1.replace(/\d+$/, '')}${row}` }];
    return [];
  });
  return { cells: out, lost };
}

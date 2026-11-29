import type { Cell } from '../google/sheetsApi.js';
import { findFlightNumberColumn, findHeader } from '../jobs/sheet.js';

/**
 * Google offers no way to write a cell only if its row is still where it was. So after a write the tab is read again, and this works out what
 * happened: whether the cells hold what was written, and whether somebody added, removed or moved rows in the moment between the bot reading the
 * tab and writing to it. A write that landed on another flight's row is undone there and made again where the flight is now.
 */

/** The columns that say who holds a flight: used as well, where they are not being written, to tell two rows of the same flight apart. */
const NAME_HEADERS = ['pilot', 'backuppilot'];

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
    return digits !== '' && Math.abs(Number(digits) - value) < 0.005;
  }
  return t.toLowerCase() === value.trim().toLowerCase();
}

/** What to write to put a cell back as it was, given what was written over it: `before` is what the cell showed (or held) then. */
export function putBack(before: string, written: Cell['value'], a1: string): Cell {
  if (before.startsWith('=')) return { a1, value: before, entered: true };
  const t = before.trim();
  if (t === '') return { a1, value: '' };
  if (typeof written === 'boolean' || /^(true|false)$/i.test(t)) return { a1, value: t.toUpperCase() === 'TRUE' };
  if (typeof written === 'number') {
    const plain = t.replace(/[$,\s]/g, '');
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

  const mapper = (from: string[][], to: string[][], fromSigns: string[], toSigns: string[]) => (row: number): number | null => {
    const i = row - 1;
    if (i < head) return row;
    if (i >= fromSigns.length - tail) return i - fromSigns.length + toSigns.length + 1;
    // A row only edited where it stands: the same flight, with the rows around it where they were.
    if (fromSigns.length === toSigns.length && sign(from[i], flight) === sign(to[i], flight) && head >= i && tail >= fromSigns.length - i - 1) return row;
    // Otherwise the one row that reads the same, by flight and holder, or failing that by flight alone.
    for (const cols of [full, flight]) {
      const wanted = sign(from[i], cols);
      const found: number[] = [];
      for (let j = head; j < to.length - tail; j++) if (sign(to[j], cols) === wanted) found.push(j);
      if (found.length === 1) return (found[0] as number) + 1;
    }
    return null;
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
 * What it takes to make the sheet say what was meant: `before` is the tab as read just before writing `targets` (by the row numbers it had then),
 * `after` the tab as read just afterwards. Only a cell that still holds what the bot put there is put back, and only a cell that still holds what
 * it held before is written again, so nothing somebody has typed since is touched.
 */
export function repair(before: string[][], after: string[][], targets: Target[], stored: string[][] = before): Repair {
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

/**
 * Cells worked out against one reading of the tab (`then`), moved to where those rows are in a later one (`now`). A cell whose row can't be told
 * any more, or that holds something else by now, is left out and said to be lost.
 */
export function carry(cells: Cell[], then: string[][], now: string[][]): { cells: Cell[]; lost: string | null } {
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

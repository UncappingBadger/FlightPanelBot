import type { Cell } from '../google/sheetsApi.js';
import { canon } from '../jobs/import.js';
import { colLetter } from '../jobs/sheet.js';
import { cleanAccount, findPilotInfoColumns } from './payroll.js';
import { parsePilotId } from './pilotId.js';
import { nameKey } from './pilotNames.js';

/**
 * Where a pilot's own details go on the airline's Pilot Info tab: which row is theirs, and which cells to write. Only the name, FsHub ID and
 * bank account columns are ever written. A row that may be somebody else's is never touched: the pay run pays the account written beside a
 * name, so taking over a row would send another pilot's pay to the wrong place. Those cases are handed to a person instead.
 */

/** A tab of this name in the schedule's sheet is the Pilot Info tab, where pay settings do not name one. */
export const isPilotInfoTab = (title: string): boolean => ['pilotinfo', 'pilotinformation'].includes(canon(title));

/** What a pilot wants written. */
export interface PilotInfoEntry {
  name: string;
  /** Names the bot has known them by before, which their row may still carry. */
  formerNames: string[];
  fshubId: number | null;
  /** Null: leave whatever account is there. */
  account: string | null;
  /** The pilot has changed the account, rather than sending back what the bot showed them: only then is an account already in the sheet replaced. */
  accountChanged: boolean;
}

/** The row the bot last saved for this pilot, if it has saved one. */
export interface PilotInfoSavedRow {
  row: number;
  name: string;
  fshubId: number | null;
}

/** What other Discord users have: their FsHub IDs, their names (as `nameKey`), and the rows the bot has saved for them. */
export interface PilotInfoClaims {
  fshubIds: ReadonlySet<number>;
  names: ReadonlySet<string>;
  rows: ReadonlyArray<PilotInfoSavedRow>;
}

export type PilotInfoRefusal =
  /** The row that matches is another Discord user's. */
  | 'taken'
  /** Another Discord user has that FsHub ID or that name. */
  | 'claimed'
  /** The row with that name has a different FsHub ID in it. */
  | 'other-id'
  /** The name or FsHub ID is on more than one row, or on a second row besides the pilot's. */
  | 'duplicate';

export type PilotInfoPlan =
  | { kind: 'no-columns' }
  | { kind: 'refused'; why: PilotInfoRefusal; row: number | null }
  | {
      kind: 'save';
      row: number;
      /** A new row, not one that was there. */
      added: boolean;
      cells: Cell[];
      /** The account the row has afterwards ('' for none). */
      account: string;
      /** Set when an account was written: what was there before ('' for none). */
      accountWritten: { from: string } | null;
      /** The row was taken to be theirs by its name alone: it had no FsHub ID. Whoever is told about it should know that. */
      byNameOnly: boolean;
    };

interface Row {
  row: number;
  name: string;
  fshubId: number | null;
  account: string;
}

const isSameRow = (r: Row, saved: PilotInfoSavedRow): boolean => (saved.fshubId !== null && r.fshubId === saved.fshubId) || nameKey(r.name) === nameKey(saved.name);

export function planPilotInfo(values: string[][], entry: PilotInfoEntry, mine: PilotInfoSavedRow | null, others: PilotInfoClaims): PilotInfoPlan {
  const { columns } = findPilotInfoColumns(values);
  if (!columns) return { kind: 'no-columns' };

  const rows: Row[] = [];
  let last = columns.header + 1; // the last row with anything in the three columns (1 is the first row)
  for (let r = columns.header + 1; r < values.length; r++) {
    const cells = values[r] ?? [];
    const name = (cells[columns.name] ?? '').trim();
    const id = (cells[columns.fshubId] ?? '').trim();
    const account = (cells[columns.account] ?? '').trim();
    if (!name && !id && !account) continue;
    last = r + 1;
    rows.push({ row: r + 1, name, fshubId: parsePilotId(id), account: cleanAccount(account) });
  }

  const refused = (why: PilotInfoRefusal, row: number | null = null): PilotInfoPlan => ({ kind: 'refused', why, row });
  if (entry.fshubId !== null && others.fshubIds.has(entry.fshubId)) return refused('claimed');
  if (others.names.has(nameKey(entry.name))) return refused('claimed');

  // The row saved for them before is theirs wherever it has moved to; otherwise a row is theirs by its FsHub ID, then by its name.
  let target: Row | null = null;
  let byNameOnly = false;
  if (mine) {
    const kept = rows.filter((r) => isSameRow(r, mine));
    target = kept.find((r) => r.row === mine.row) ?? (kept.length === 1 ? (kept[0] as Row) : null);
  }
  const byId = entry.fshubId === null ? [] : rows.filter((r) => r.fshubId === entry.fshubId);
  if (!target) {
    if (byId.length > 1) return refused('duplicate', (byId[1] as Row).row);
    const names = new Set([entry.name, ...entry.formerNames].map(nameKey));
    const byName = rows.filter((r) => r.name !== '' && names.has(nameKey(r.name)));
    if (byId.length === 1) target = byId[0] as Row;
    else if (byName.length > 1) return refused('duplicate', (byName[1] as Row).row);
    else if (byName.length === 1) {
      const found = byName[0] as Row;
      if (found.fshubId !== null && found.fshubId !== entry.fshubId) return refused('other-id', found.row);
      target = found;
      byNameOnly = found.fshubId === null;
    }
  }
  if (target) {
    const held = target;
    if (others.rows.some((o) => isSameRow(held, o)) || (held.fshubId !== null && others.fshubIds.has(held.fshubId))) return refused('taken', held.row);
  }
  const second = rows.find((r) => r !== target && ((r.name !== '' && nameKey(r.name) === nameKey(entry.name)) || (entry.fshubId !== null && r.fshubId === entry.fshubId)));
  if (second) return refused('duplicate', second.row);

  const row = target ? target.row : last + 1;
  const at = (col: number) => `${colLetter(col)}${row}`;
  const cells: Cell[] = [];
  if (!target || target.name !== entry.name) cells.push({ a1: at(columns.name), value: entry.name });
  if (entry.fshubId !== null && target?.fshubId !== entry.fshubId) cells.push({ a1: at(columns.fshubId), value: entry.fshubId });
  const before = target?.account ?? '';
  const write = entry.account !== null && entry.account !== before && (entry.accountChanged || before === '');
  if (write) cells.push({ a1: at(columns.account), value: entry.account as string });
  return { kind: 'save', row, added: !target, cells, account: write ? (entry.account as string) : before, accountWritten: write ? { from: before } : null, byNameOnly };
}

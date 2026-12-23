import type { Panel } from '../db/store.js';
import { toCsv } from '../google/localSheet.js';
import { SheetsError, type Cell, type SheetsPort } from '../google/sheetsApi.js';
import { parseLegChain } from '../jobs/import.js';
import { normalizeFlightNumber, type NumberlessRow } from '../jobs/types.js';
import { isUnsetPay, parseMoney } from './contributions.js';
import { colLetter, findHeader, findIdColumns, isCancelled, isTicked, PAID_COLUMNS, parseScheduleValues, parseSheetDate, sheetRefOf, type ParsedSchedule, type SheetRef } from '../jobs/sheet.js';
import { plainNumber } from './flightPairing.js';
import { findPilotInfoColumns } from './payroll.js';
import { isPilotInfoTab, type PilotInfoPlan } from './pilotInfo.js';
import { clearFerryCells, doneFerryCells, ferryPayKey, isFerryTab, isOpenFerry, matchingRows, newFerryCells, OPEN_MARK, parseLandBy, readFerrySheet, routeChangeCells, routeKey, type FerryDone, type FerryMatch, type FerrySheet } from './ferrySheet.js';
import { carry, differences, isRight, repair, targetOf } from './sheetCheck.js';
import { planClear, planImport, type ClearPlan, type ContractFlight, type ImportPlan, type SheetGrid } from './scheduleImport.js';
import { DEBUG_BUILD, callerPath, dbg } from '../util/debugBuild.js';
import { silentLogger, type Logger } from '../util/log.js';
import { appNow, realMs } from '../util/clock.js';

export type WriteBackErrorCode =
  /** The panel has no Google Sheet linked. */
  | 'NO_SHEET'
  /** The tab has no Pilot or Flight Completed column. */
  | 'NO_COLUMNS'
  /** The flight's row can't be found any more. */
  | 'FLIGHT_NOT_FOUND'
  /** The rows of that route and day have changed since the last read, and which of them is the flight can't be told. */
  | 'ROWS_CHANGED'
  /** The name would be read by the sheet as something else (a name starting "cancel" cancels the flight). */
  | 'BAD_NAME'
  /** Someone else is already named against the flight in the sheet. */
  | 'CONFLICT'
  /** The sheet already shows the flight as completed or cancelled. */
  | 'CLOSED'
  /** Google refused or couldn't be reached. */
  | 'GOOGLE'
  /** The write was sent, but the tab couldn't be read again to see that it is there. */
  | 'UNCHECKED'
  /** The sheet changed while it was being written to, and could not be made to say what was meant. */
  | 'NOT_APPLIED'
  /** The tab's layout is not one the task can work with (no heading row, a formula where the flights go), or the sheet is not as it was when a person looked. */
  | 'LAYOUT';

/** The failures that may pass: such a write is worth making again a little later. */
export const RETRYABLE: ReadonlySet<WriteBackErrorCode> = new Set(['GOOGLE', 'UNCHECKED', 'NOT_APPLIED', 'NO_COLUMNS', 'ROWS_CHANGED', 'FLIGHT_NOT_FOUND']);

/** A write to the sheet that could not be done. `message` is safe to show to a pilot. */
export class WriteBackError extends Error {
  constructor(
    readonly code: WriteBackErrorCode,
    message: string,
    /** For CONFLICT: the name the sheet already has. */
    readonly existing: string | null = null,
  ) {
    super(message);
    this.name = 'WriteBackError';
  }
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Whether the cell a write is bound for holds a formula, in the tab as it is stored. */
const holdsFormula = (stored: string[][], cell: Cell): boolean => {
  const t = targetOf(cell);
  return (stored[t.row - 1]?.[t.col] ?? '').startsWith('=');
};

/** A pilot's FsHub ID, for the ID column beside their name. Null or missing: the bot does not know it. */
export type PilotId = number | null | undefined;

/** The FsHub ID an ID cell holds (`32411`, or `32,411` where the cell is formatted as a number), or null where it holds anything else. */
export function idIn(text: string | undefined): number | null {
  const m = /^\s*(\d{1,3}(?:,\d{3})+|\d{1,10})\s*$/.exec(text ?? '');
  return m ? Number((m[1] as string).replace(/,/g, '')) : null;
}

/**
 * The cells that put a pilot's FsHub ID beside a name the bot is writing now. The ID cell goes with the name: it takes the ID, and where the ID is not
 * known it is emptied, because whatever it holds belongs to whoever was named there before. Nothing where the sheet has no ID column.
 */
export function idFollowsName(cell: string | null, held: string, id: PilotId): Cell[] {
  if (cell === null) return [];
  if (id) return idIn(held) === id ? [] : [{ a1: cell, value: id }];
  return held === '' ? [] : [{ a1: cell, value: '' }];
}

/** The cells that put a pilot's FsHub ID in an ID cell that has nothing in it, beside a name that is already right. A cell with anything in it is left alone. */
export function idFillsBlank(cell: string | null, held: string, id: PilotId): Cell[] {
  return cell !== null && id && held === '' ? [{ a1: cell, value: id }] : [];
}

/** The cells that empty an ID cell when the bot takes its own name off a flight: an ID with no name beside it means nothing. */
export function idLeavesWithName(cell: string | null, held: string): Cell[] {
  return cell !== null && held !== '' ? [{ a1: cell, value: '' }] : [];
}

/**
 * Those of `columns` that the sheet fills itself: a column with a formula anywhere in it from its heading row down (`stored` is the tab as it is stored,
 * `header` the heading row's index, 0 for the first row). The bot writes no FsHub ID into such a column. A value typed where an ARRAYFORMULA spreads
 * stops the whole formula, and every ID in the column goes; and a cell whose formula shows nothing looks empty.
 */
export function formulaColumns(stored: string[][], columns: readonly number[], header: number): Set<number> {
  return new Set(columns.filter((c) => c >= 0 && stored.slice(header).some((row) => (row[c] ?? '').startsWith('='))));
}

/** A flight the bot has written names for, and the FsHub IDs that belong beside them (see `fillPilotIds`). */
export interface IdFill {
  sourceKey: string;
  pilot?: { name: string; id: number };
  backup?: { name: string; id: number };
}

/** What the bot knows of a flight, to find its row again when rows of its route and day have been re-ordered. */
export interface FlightHint {
  code: string;
  /** The ID is a flight number from the schedule, not one the bot made up. */
  ownNumber: boolean;
  availableFrom: number | null;
  deadline: number | null;
  aircraft: string | null;
  /** The flight has left the schedule: it has no row to write to. */
  removed: boolean;
  /** No row read as the flight at the last read (its own can't be read just now), so none of the others is it. */
  setAside: boolean;
  /** This flight and the others of its route and day still open, as far as the bot knows. */
  known: number;
  /** How many open flights, this one among them if it is open, share its route, day and window: their rows can only be told apart by place. */
  twins: number;
  /**
   * Names (lower case) the other flights of its route and day have in the Pilot and Backup Pilot cells: all of them, and those of the
   * flights that share its window too. A name another flight has does not say which row is this one, where its window could be taken for ours.
   */
  names: { pilots: ReadonlySet<string>; backups: ReadonlySet<string>; twinPilots: ReadonlySet<string>; twinBackups: ReadonlySet<string> };
}

/** The name an operation expects to find on the row it is to change. */
interface Named {
  pilot?: string;
  backup?: string;
}

/**
 * Formats that would show a distance as something else: a column copied from the Date column shows 392 as 1/26/1901, one copied from a money
 * column as $392.00. A cell with one of these is given a plain number format before a distance is written into it. A cell with no format, a
 * number format (plain, or one like `0 "NM"`) or a text format is left exactly as it is.
 */
const MISLEADING_FORMATS = new Set(['DATE', 'TIME', 'DATE_TIME', 'CURRENCY', 'PERCENT', 'SCIENTIFIC']);
const DISTANCE_FORMAT = { type: 'NUMBER', pattern: '#,##0' };

/** A distance to write into a flight's Distance cell. */
export interface DistanceWrite {
  sourceKey: string;
  /** Whole nautical miles. */
  nm: number;
  /** For a correction: the wrong figure the cell was read to hold. Without it, only a cell with nothing in it is written. */
  replaces?: number;
}

/** A profit to write into a blank Profit Made cell, and what the row looked like when the profit was worked out. */
export interface ProfitFill {
  sourceKey: string;
  /** Whole dollars, as the sheet is kept. */
  value: number;
  /** The row and the pilot's name it had a moment ago: if either has changed since, nothing is written to it. */
  row: number;
  pilot: string;
  /** What the pilot is paid for the flight, in whole dollars, for the row's Pilot Pay cell; written only if that cell has no pay in it (empty, or $0) too. Null or missing: none. */
  pay?: number | null;
  /** What a hard landing took off that pay, in whole dollars, for the row's Safety Deductions cell; written only if that cell is empty and the Pilot Pay cell has no pay in it. Null or missing: none. */
  deduction?: number | null;
}

export interface ProfitFillResult {
  written: Array<{ sourceKey: string; cell: string; value: number }>;
  /** Pilot Pay cells written beside the profits, and how many were asked for but left alone because the cell has something in it (or there is no such column). */
  paid: Array<{ sourceKey: string; cell: string; value: number }>;
  payLeft: number;
  /** Safety Deductions cells written beside the pay, and how many were asked for but left alone (the cell has something in it, the pay cell has a pay, or there is no such column). */
  deducted: Array<{ sourceKey: string; cell: string; value: number }>;
  deductionLeft: number;
  /** Fills not written, and why: the row is gone or has moved, its pilot changed, it is not ticked as completed, or the cell is no longer blank. */
  skipped: Array<{ sourceKey: string; reason: 'gone' | 'moved' | 'changed' | 'not-completed' | 'filled' }>;
}

/** A Safety Deductions cell to write beside a pay that is already in the sheet, and what the row looked like when it was worked out. */
export interface DeductionWrite {
  sourceKey: string;
  /** Whole dollars. */
  value: number;
  /** The row and the pilot's name it had a moment ago: if either has changed since, nothing is written to it. */
  row: number;
  pilot: string;
  /** The Pilot Pay the sheet had then, in whole dollars (nothing at all, or $0, is 0): if the cell says anything else now, nothing is written. */
  pay: number;
}

export interface DeductionWriteResult {
  written: Array<{ sourceKey: string; cell: string; value: number }>;
  /** Deductions not written, and why: the row is gone or has moved, its pilot changed, it is not ticked as completed, the Pilot Pay is not what it was, or the cell has something in it now. */
  skipped: Array<{ sourceKey: string; reason: 'gone' | 'moved' | 'changed' | 'not-completed' | 'pay-changed' | 'filled' }>;
}

/** A Safety Deductions cell to write on the Ferry Flights tab, and what its row looked like when this was worked out. */
export interface FerryDeductionWrite {
  row: number;
  pilot: string;
  /** `EGLL-LSZH`. */
  route: string;
  /** Midnight (Zulu) of the row's day. */
  day: number;
  /** The Pilot Pay the row had, in whole dollars: if the cell says anything else now, nothing is written. */
  pay: number;
  /** What to write, in whole dollars. */
  value: number;
}

/** A flight whose Pilot Paid box is to be ticked, and what its row looked like when the pilot was paid. */
export interface PaidTick {
  sourceKey: string;
  /** The row and the pilot's name it had: if either has changed since, nothing is written to it. */
  row: number;
  pilot: string;
}

export interface PaidTickResult {
  /** Boxes ticked just now. */
  ticked: Array<{ sourceKey: string; cell: string }>;
  /** Boxes that were already ticked (nothing was written). */
  already: string[];
  /** Boxes left alone, and why: the row is gone or is another flight now, its pilot changed, it is not ticked as completed, or the cell holds something other than an empty box. */
  skipped: Array<{ sourceKey: string; reason: 'gone' | 'moved' | 'changed' | 'not-completed' | 'filled' }>;
}

interface Located {
  ref: SheetRef;
  title: string;
  row: number;
  pilotCell: string;
  doneCell: string;
  pilot: string;
  ticked: boolean;
  /** The flight's *Backup Pilot* cell, and what is in it. Null where the sheet has no such column. */
  backupCell: string | null;
  backup: string;
  /** The cells that hold the FsHub ID of the pilot and of the backup (null where the sheet has no such column), and what is in them. */
  idCell: string | null;
  idText: string;
  backupIdCell: string | null;
  backupIdText: string;
  /** Where the ID columns are, and the heading row's index: a write into one of them first looks whether the sheet fills it itself. */
  idColumns: number[];
  header: number;
  /** The whole tab as it was just read, to check a write against. */
  values: string[][];
  panel: Panel;
}

/**
 * Keeps the airline's Google Sheet in step with what pilots do here. It only ever touches three cells
 * of a flight's own row: the Pilot cell, the Flight Completed box and (where the sheet has one) the Backup Pilot cell. Before every write it reads
 * the tab afresh and finds the row again by the flight's route and date, so a sheet that has been
 * edited or re-sorted in the meantime is never written to blindly.
 *
 * Besides those it can write a blank Profit Made cell, and the pilot's pay in a blank (or $0) Pilot Pay cell beside it (and, where the airline asked, what a hard
 * landing took off that pay in an empty Safety Deductions cell), and only when an
 * admin has asked for exactly that and confirmed it (`fillProfits`, from `/setup profit`); and blank Distance and Flight Number cells (`fillDistances`,
 * `fillFlightNumbers`, as a schedule is read). The one figure it replaces on its own is a Distance that is plainly wrong for its route (`fillDistances`).
 * It never changes any other cell that has anything in it.
 * The one more is the Pilot Paid box of a flight whose pilot has just been paid (`markPilotsPaid`, from `/payroll`), which it only ever ticks.
 *
 * Every write is read back (`checkedUpdate`): if a row was added or taken out between the read and the write, the cell it landed on is given back
 * what it had and the write is made on the right row.
 */
/** The most times a write is made, read back and put right before a person is asked to look. */
const WRITE_ROUNDS = 6;
/** How long the bot waits before putting something right (a little longer each time, up to three times this), so that whoever is editing the sheet can finish. */
const SETTLE_MS = 1_000;
/** A write to the sheet (its wait in line and its own time together) longer than this is noted in the log. */
const SLOW_WRITE_MS = 2_000;

export class SheetWriteBack {
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly settleMs: number;
  /**
   * Writes to one sheet's tab happen one at a time, so two pilots acting at once can't trample each other. Each tab has its own line: a pilot
   * of one airline is never kept waiting behind another airline's write, or behind a long fill of somebody else's sheet.
   */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** The ID columns already said (in the log) to be the sheet's own to fill: once is enough. */
  private readonly saidFormulaIds = new Set<string>();

  /** Says what the bot knows of the flight with a key. Without it a row is found by its key alone. */
  private readonly flightOf: ((panelId: number, sourceKey: string) => FlightHint | null) | null;
  /** Told of places a person should look at, after the sheet changed under a write (see `repair`). */
  onUnsure: ((panel: Panel, places: string[]) => void) | null = null;

  constructor(
    private readonly api: SheetsPort,
    /** The service account's address: what a sheet owner shares the sheet with. */
    readonly accountEmail: string,
    opts: { now?: () => number; logger?: Logger; flightOf?: (panelId: number, sourceKey: string) => FlightHint | null; settleMs?: number } = {},
  ) {
    this.settleMs = opts.settleMs ?? SETTLE_MS;
    this.now = opts.now ?? appNow;
    this.log = opts.logger ?? silentLogger;
    this.flightOf = opts.flightOf ?? null;
  }

  /** Taken when the write is asked for, not when its turn comes: the keys may have moved by then. */
  private hint(panel: Panel, sourceKey: string): FlightHint | null {
    return this.flightOf?.(panel.id, sourceKey) ?? null;
  }

  private usable(name: string): void {
    if (isCancelled(name)) throw new WriteBackError('BAD_NAME', `I can't write "${name}" in the sheet: a name starting "cancel" would cancel the flight.`);
  }

  /** Will writes for this panel be attempted? */
  enabledFor(panel: Pick<Panel, 'writeback' | 'sheetId'>): boolean {
    return panel.writeback && panel.sheetId !== null;
  }

  /** Can the bot open the panel's sheet at all? Throws a WriteBackError saying why not. */
  async check(panel: Panel): Promise<void> {
    const ref = this.refOf(panel);
    try {
      await this.api.tabTitle(ref);
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /**
   * Put a pilot's name against a flight, and their FsHub ID in the ID column beside it where the sheet has one. Refuses if the sheet already names
   * someone else. A name that is already there (the pilot's own) is left, and only a blank ID cell beside it is filled in.
   */
  claim(panel: Panel, sourceKey: string, name: string, id?: PilotId): Promise<void> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      this.usable(name);
      const at = await this.locate(panel, sourceKey, hint, { pilot: name });
      if (at.ticked || isCancelled(at.pilot)) throw new WriteBackError('CLOSED', 'The sheet already shows that flight as completed or cancelled.');
      if (at.pilot === '') await this.write(at, [{ a1: at.pilotCell, value: name }, ...idFollowsName(at.idCell, at.idText, id)]);
      else if (!same(at.pilot, name)) throw new WriteBackError('CONFLICT', `The sheet already names **${at.pilot}** for that flight.`, at.pilot);
      else await this.write(at, idFillsBlank(at.idCell, at.idText, id));
    });
  }

  /** Take a pilot's name (and the FsHub ID beside it) off a flight, but only if it is still the name we wrote. Returns whether it was cleared. */
  unclaim(panel: Panel, sourceKey: string, name: string): Promise<boolean> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      const at = await this.locate(panel, sourceKey, hint, { pilot: name });
      if (!same(at.pilot, name) || at.ticked) return false;
      await this.write(at, [{ a1: at.pilotCell, value: '' }, ...idLeavesWithName(at.idCell, at.idText)]);
      return true;
    });
  }

  /**
   * Change the name we wrote against a flight, but only if it is still the one we wrote; the FsHub ID beside it becomes `newId`. With the same name
   * and a new ID this is how a changed FsHub ID reaches the sheet. Returns whether it changed.
   */
  rename(panel: Panel, sourceKey: string, oldName: string, newName: string, newId?: PilotId): Promise<boolean> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      this.usable(newName);
      const at = await this.locate(panel, sourceKey, hint, { pilot: oldName });
      if (!same(at.pilot, oldName) || at.ticked) return false;
      const cells = [...(at.pilot === newName ? [] : [{ a1: at.pilotCell, value: newName }]), ...idFollowsName(at.idCell, at.idText, newId)];
      return (await this.write(at, cells)) > 0;
    });
  }

  /**
   * Put a backup pilot's name in the flight's *Backup Pilot* cell. Returns false, writing nothing, where the sheet has no such column. Refuses
   * if the flight is finished or cancelled, or if the cell already names someone else; a cell already holding this name is left as it is.
   */
  claimBackup(panel: Panel, sourceKey: string, name: string, id?: PilotId): Promise<boolean> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      this.usable(name);
      const at = await this.locate(panel, sourceKey, hint, { backup: name });
      if (at.backupCell === null) return false;
      if (at.ticked || isCancelled(at.pilot)) throw new WriteBackError('CLOSED', 'The sheet already shows that flight as completed or cancelled.');
      if (at.backup === '') await this.write(at, [{ a1: at.backupCell, value: name }, ...idFollowsName(at.backupIdCell, at.backupIdText, id)]);
      else if (!same(at.backup, name)) throw new WriteBackError('CONFLICT', `The sheet already names **${at.backup}** as the backup for that flight.`, at.backup);
      else await this.write(at, idFillsBlank(at.backupIdCell, at.backupIdText, id));
      return true;
    });
  }

  /** Take a backup pilot's name (and the FsHub ID beside it) off a flight, but only if it is still the name we wrote. Returns whether it was cleared. */
  unclaimBackup(panel: Panel, sourceKey: string, name: string): Promise<boolean> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      const at = await this.locate(panel, sourceKey, hint, { backup: name });
      if (at.backupCell === null || !same(at.backup, name) || at.ticked) return false;
      await this.write(at, [{ a1: at.backupCell, value: '' }, ...idLeavesWithName(at.backupIdCell, at.backupIdText)]);
      return true;
    });
  }

  /** Change the backup pilot's name we wrote against a flight, but only if it is still the one we wrote; the FsHub ID beside it becomes `newId`. Returns whether it changed. */
  renameBackup(panel: Panel, sourceKey: string, oldName: string, newName: string, newId?: PilotId): Promise<boolean> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      this.usable(newName);
      const at = await this.locate(panel, sourceKey, hint, { backup: oldName });
      if (at.backupCell === null || !same(at.backup, oldName) || at.ticked) return false;
      const cells = [...(at.backup === newName ? [] : [{ a1: at.backupCell, value: newName }]), ...idFollowsName(at.backupIdCell, at.backupIdText, newId)];
      return (await this.write(at, cells)) > 0;
    });
  }

  /**
   * Tick a flight as completed, putting the pilot's name against it first if it has none. Refuses if
   * the sheet names someone else, or shows the flight as cancelled. If the box is already ticked
   * there is nothing to write.
   */
  complete(panel: Panel, sourceKey: string, name: string, id?: PilotId): Promise<void> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      this.usable(name);
      const at = await this.locate(panel, sourceKey, hint, { pilot: name });
      if (isCancelled(at.pilot)) throw new WriteBackError('CLOSED', 'The sheet shows that flight as cancelled.');
      const cells: Cell[] = [];
      if (at.pilot === '') cells.push({ a1: at.pilotCell, value: name }, ...idFollowsName(at.idCell, at.idText, id));
      else if (!same(at.pilot, name)) throw new WriteBackError('CONFLICT', `The sheet names **${at.pilot}** for that flight, so I haven't ticked it.`, at.pilot);
      else cells.push(...idFillsBlank(at.idCell, at.idText, id));
      if (!at.ticked) cells.push({ a1: at.doneCell, value: true });
      await this.write(at, cells);
    });
  }

  /**
   * Cancel a flight in the sheet, as an airline marks one it will not fly: the Pilot cell becomes CANCELLED (whoever it named is replaced, and the FsHub ID
   * beside the name goes with it) and the Flight Completed box is ticked. `named` is what the bot knows is in the row, to find it among rows that look alike.
   * A flight the sheet already shows as cancelled only has its box ticked, if it is not; one it shows as flown (the box ticked beside a pilot's name) is never
   * cancelled: that is a record of a flight that took place. Returns whether anything was written.
   */
  cancelFlight(panel: Panel, sourceKey: string, named: { pilot?: string; backup?: string } = {}): Promise<boolean> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      const at = await this.locate(panel, sourceKey, hint, named);
      const cancelled = isCancelled(at.pilot);
      if (at.ticked && !cancelled) throw new WriteBackError('CLOSED', 'The sheet already shows that flight as completed, so I have not cancelled it.');
      const cells: Cell[] = [];
      if (!cancelled) cells.push({ a1: at.pilotCell, value: 'CANCELLED' }, ...idLeavesWithName(at.idCell, at.idText));
      if (!at.ticked) cells.push({ a1: at.doneCell, value: true });
      return (await this.write(at, cells)) > 0;
    });
  }

  /**
   * Complete a flight for its backup pilot, who flew it in place of the pilot: the Pilot cell takes the backup's name, the Flight Completed box is
   * ticked, and the backup's own name comes off the Backup Pilot cell, all in one write. The Pilot cell is only changed if it is empty or still holds
   * `from` (the name this bot wrote for the pilot); a cell that names anyone else is never replaced. Refuses if the flight is cancelled or already
   * shown as completed. Returns whether the backup's name was taken off the Backup Pilot cell (only where it still held `backupName`, the name this bot wrote).
   */
  completeAsBackup(panel: Panel, sourceKey: string, change: { from: string | null; to: string; backupName: string | null; /** The backup's FsHub ID: it goes in the pilot's ID cell, and comes out of the backup's. */ toId?: PilotId }): Promise<{ backupCleared: boolean }> {
    const hint = this.hint(panel, sourceKey);
    return this.serial(panel, async () => {
      this.usable(change.to);
      const at = await this.locate(panel, sourceKey, hint, { ...(change.from !== null ? { pilot: change.from } : {}), ...(change.backupName !== null ? { backup: change.backupName } : {}) });
      if (isCancelled(at.pilot)) throw new WriteBackError('CLOSED', 'The sheet shows that flight as cancelled.');
      if (at.ticked) throw new WriteBackError('CLOSED', 'The sheet already shows that flight as completed.');
      const cells: Cell[] = [];
      if (at.pilot === '' || (change.from !== null && same(at.pilot, change.from))) cells.push({ a1: at.pilotCell, value: change.to }, ...idFollowsName(at.idCell, at.idText, change.toId));
      else if (!same(at.pilot, change.to)) throw new WriteBackError('CONFLICT', `The sheet names **${at.pilot}** for that flight, so I haven't changed it.`, at.pilot);
      else cells.push(...idFillsBlank(at.idCell, at.idText, change.toId));
      cells.push({ a1: at.doneCell, value: true });
      const backupCleared = at.backupCell !== null && change.backupName !== null && same(at.backup, change.backupName);
      if (backupCleared) cells.push({ a1: at.backupCell as string, value: '' }, ...idLeavesWithName(at.backupIdCell, at.backupIdText));
      await this.write(at, cells);
      return { backupCleared };
    });
  }

  /**
   * Put the FsHub IDs of pilots the bot has named in the sheet into the ID cells beside their names, where those cells are empty: flights written before
   * the sheet had ID columns, or before a pilot's ID was known. The tab is read once. Each flight's row is found as for any write, and an ID goes in only if
   * the name beside it is still the pilot's and the ID cell has nothing in it. Nothing else is touched. Returns how many cells it wrote.
   */
  fillPilotIds(panel: Panel, wants: IdFill[]): Promise<{ written: number }> {
    const hints = wants.map((w) => this.hint(panel, w.sourceKey));
    return this.serial(panel, async () => {
      if (wants.length === 0) return { written: 0 };
      const ref = this.refOf(panel);
      try {
        const tab = await this.api.readTab(ref);
        const parsed = parseScheduleValues(tab.values, this.now());
        const header = findHeader(tab.values);
        if (!parsed || !header || parsed.cols.pilot < 0) return { written: 0 };
        const ids = findIdColumns(header.names, 'schedule');
        const iBackup = header.names.findIndex((n) => n === 'backuppilot');
        if (ids.pilot < 0 && (ids.backup < 0 || iBackup < 0)) return { written: 0 };
        const cells: Cell[] = [];
        wants.forEach((w, i) => {
          const row = this.rowFor(parsed, tab.values, w.sourceKey, hints[i] ?? null, { ...(w.pilot ? { pilot: w.pilot.name } : {}), ...(w.backup ? { backup: w.backup.name } : {}) }, iBackup);
          if (row === undefined) return;
          const at = tab.values[row - 1] ?? [];
          const blank = (c: number) => (at[c] ?? '').trim() === '';
          if (w.pilot && ids.pilot >= 0 && blank(ids.pilot) && same(at[parsed.cols.pilot] ?? '', w.pilot.name)) cells.push({ a1: `${colLetter(ids.pilot)}${row}`, value: w.pilot.id });
          if (w.backup && iBackup >= 0 && ids.backup >= 0 && blank(ids.backup) && same(at[iBackup] ?? '', w.backup.name)) cells.push({ a1: `${colLetter(ids.backup)}${row}`, value: w.backup.id });
        });
        const writing = await this.withoutFormulaIds(ref, cells, [ids.pilot, ids.backup], header.index);
        if (writing.length > 0) {
          await this.checkedUpdate(panel, ref, tab.title, tab.values, writing);
          this.log.info(`Wrote ${writing.length} FsHub ID${writing.length === 1 ? '' : 's'} beside pilots' names in the airline's sheet`);
        }
        return { written: writing.length };
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /**
   * Write profits into Profit Made cells, but only the blank ones. The tab is read afresh, and each flight is found again by its key; a
   * profit is written only if its row is where it was, still names the same pilot, is ticked as completed, and the cell is still empty.
   * Anything else is left alone and said so in the result. Nothing that is already in a cell is ever replaced.
   */
  fillProfits(panel: Panel, fills: ProfitFill[]): Promise<ProfitFillResult> {
    return this.serial(panel, async () => {
      const ref = this.refOf(panel);
      const result: ProfitFillResult = { written: [], paid: [], payLeft: 0, deducted: [], deductionLeft: 0, skipped: [] };
      try {
        const tab = await this.api.readTab(ref);
        // What is really in the cells as well as what they show: a cell with a formula that shows nothing is still filled in.
        const stored = await this.api.readTab(ref, 'FORMULA');
        // Every row of the tab, old ones included: the check that offered these fills read every row, and a flight a manager has not entered the
        // profit for yet is as likely to be last week's as yesterday's. (Without this, a row more than three days past its window was "gone".)
        const parsed = parseScheduleValues(tab.values, this.now(), true);
        if (!parsed || parsed.cols.pilot < 0 || parsed.cols.done < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find the Pilot and Flight Completed columns in that sheet.");
        if (parsed.cols.profit < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find a Profit Made column in that sheet.");
        const cells: Cell[] = [];
        for (const fill of fills) {
          const row = parsed.rowOf.get(fill.sourceKey);
          if (row === undefined) {
            result.skipped.push({ sourceKey: fill.sourceKey, reason: 'gone' });
            continue;
          }
          if (row !== fill.row) {
            result.skipped.push({ sourceKey: fill.sourceKey, reason: 'moved' });
            continue;
          }
          const values = tab.values[row - 1] ?? [];
          const pilot = (values[parsed.cols.pilot] ?? '').trim();
          if (!same(pilot, fill.pilot)) {
            result.skipped.push({ sourceKey: fill.sourceKey, reason: 'changed' });
            continue;
          }
          if (!isTicked(values[parsed.cols.done] ?? '') || isCancelled(pilot)) {
            result.skipped.push({ sourceKey: fill.sourceKey, reason: 'not-completed' });
            continue;
          }
          // Empty means empty: not a space, not a note, not a formula, not a zero. Anything at all in the cell, and it is left exactly as it is.
          if ((values[parsed.cols.profit] ?? '') !== '' || (stored.values[row - 1]?.[parsed.cols.profit] ?? '') !== '') {
            result.skipped.push({ sourceKey: fill.sourceKey, reason: 'filled' });
            continue;
          }
          const a1 = `${colLetter(parsed.cols.profit)}${row}`;
          cells.push({ a1, value: fill.value });
          result.written.push({ sourceKey: fill.sourceKey, cell: a1, value: fill.value });
          // The pilot's pay goes in beside it, but only into a Pilot Pay cell with no pay in it: nothing at all, or a plain zero (a column formatted
          // as money shows $0 for an empty cell). Both what it shows and what is stored in it must say so; a figure above zero, a note, a stray
          // space or a formula (even one that works out to zero) is somebody's and is left exactly as it is.
          const payEmpty = parsed.cols.pay >= 0 && isUnsetPay(values[parsed.cols.pay]) && isUnsetPay(stored.values[row - 1]?.[parsed.cols.pay]);
          if (fill.pay !== undefined && fill.pay !== null) {
            if (payEmpty) {
              const payCell = `${colLetter(parsed.cols.pay)}${row}`;
              cells.push({ a1: payCell, value: fill.pay });
              result.paid.push({ sourceKey: fill.sourceKey, cell: payCell, value: fill.pay });
            } else result.payLeft++;
          }
          // What the hard landing took off goes in the Safety Deductions cell beside it, on the same terms: only beside a Pilot Pay with no pay in it (the
          // deduction is the reason for the pay this bot works out, not something to put next to a pay somebody else set), and only into an empty cell.
          if (fill.deduction !== undefined && fill.deduction !== null && fill.deduction > 0) {
            const free = payEmpty && parsed.cols.deduction >= 0 && isUnsetPay(values[parsed.cols.deduction]) && isUnsetPay(stored.values[row - 1]?.[parsed.cols.deduction]);
            if (free) {
              const cell = `${colLetter(parsed.cols.deduction)}${row}`;
              cells.push({ a1: cell, value: fill.deduction });
              result.deducted.push({ sourceKey: fill.sourceKey, cell, value: fill.deduction });
            } else result.deductionLeft++;
          }
        }
        if (cells.length > 0) {
          await this.checkedUpdate(panel, ref, tab.title, tab.values, cells, stored.values);
          this.log.info(`Wrote ${result.written.length} blank Profit Made cell${result.written.length === 1 ? '' : 's'} and ${result.paid.length} blank Pilot Pay cell${result.paid.length === 1 ? '' : 's'} in the airline's sheet (asked for by an admin): ${cells.map((c) => c.a1).join(', ')}`);
        }
        return result;
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /**
   * Write Safety Deductions beside pay that is already in the sheet (for flights filled in before deductions were switched on). The tab is read afresh, twice
   * (what the cells show and what is stored in them), and each deduction is written only if its row is where it was, still names the same pilot, is ticked as
   * completed, still has the Pilot Pay it had (exactly: a deduction is only true beside that pay) and the Safety Deductions cell is empty (nothing, or $0).
   * Anything else is left alone and said so in the result. It touches no other cell, and replaces nothing.
   */
  fillDeductions(panel: Panel, writes: DeductionWrite[]): Promise<DeductionWriteResult> {
    return this.serial(panel, async () => {
      const result: DeductionWriteResult = { written: [], skipped: [] };
      if (writes.length === 0) return result;
      const ref = this.refOf(panel);
      try {
        const tab = await this.api.readTab(ref);
        const stored = await this.api.readTab(ref, 'FORMULA');
        const parsed = parseScheduleValues(tab.values, this.now(), true);
        if (!parsed || parsed.cols.pilot < 0 || parsed.cols.done < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find the Pilot and Flight Completed columns in that sheet.");
        if (parsed.cols.pay < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find a Pilot Pay column in that sheet.");
        if (parsed.cols.deduction < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find a Safety Deductions column in that sheet.");
        const cells: Cell[] = [];
        /** The dollars a pay cell holds, as it shows and as it is stored: nothing at all or $0 is 0; a note or a formula is no amount. */
        const payOf = (shown: string | undefined, kept: string | undefined): number | null => {
          const a = isUnsetPay(shown) ? 0 : parseMoney(shown);
          const b = isUnsetPay(kept) ? 0 : parseMoney(kept);
          return a !== null && a === b ? a : null;
        };
        for (const w of writes) {
          const row = parsed.rowOf.get(w.sourceKey);
          if (row === undefined) {
            result.skipped.push({ sourceKey: w.sourceKey, reason: 'gone' });
            continue;
          }
          if (row !== w.row) {
            result.skipped.push({ sourceKey: w.sourceKey, reason: 'moved' });
            continue;
          }
          const values = tab.values[row - 1] ?? [];
          const pilot = (values[parsed.cols.pilot] ?? '').trim();
          if (!same(pilot, w.pilot)) {
            result.skipped.push({ sourceKey: w.sourceKey, reason: 'changed' });
            continue;
          }
          if (!isTicked(values[parsed.cols.done] ?? '') || isCancelled(pilot)) {
            result.skipped.push({ sourceKey: w.sourceKey, reason: 'not-completed' });
            continue;
          }
          if (payOf(values[parsed.cols.pay], stored.values[row - 1]?.[parsed.cols.pay]) !== w.pay) {
            result.skipped.push({ sourceKey: w.sourceKey, reason: 'pay-changed' });
            continue;
          }
          if (!isUnsetPay(values[parsed.cols.deduction]) || !isUnsetPay(stored.values[row - 1]?.[parsed.cols.deduction])) {
            result.skipped.push({ sourceKey: w.sourceKey, reason: 'filled' });
            continue;
          }
          const a1 = `${colLetter(parsed.cols.deduction)}${row}`;
          cells.push({ a1, value: w.value });
          result.written.push({ sourceKey: w.sourceKey, cell: a1, value: w.value });
        }
        if (cells.length > 0) {
          await this.checkedUpdate(panel, ref, tab.title, tab.values, cells, stored.values);
          this.log.info(`Wrote ${result.written.length} blank Safety Deductions cell${result.written.length === 1 ? '' : 's'} in the airline's sheet (asked for by an admin)`);
        }
        return result;
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /**
   * Tick the Pilot Paid box of flights whose pilot has just been paid. The tab is read afresh, twice (what the cells show and what is stored
   * in them), and each row is checked before its box is touched: it is still the same flight (its route and date), still names the same pilot,
   * is ticked as completed, and the Pilot Paid cell is an empty box (nothing in it, or FALSE). A box that is already ticked is left as it is,
   * and a cell with anything else in it (a note, a formula) is never replaced. A box is only ever ticked: this never unticks one, and it
   * touches no other cell. Nothing is asked of Google when there is nothing to tick.
   */
  markPilotsPaid(panel: Panel, ticks: PaidTick[]): Promise<PaidTickResult> {
    return this.serial(panel, async () => {
      const result: PaidTickResult = { ticked: [], already: [], skipped: [] };
      if (ticks.length === 0) return result;
      const ref = this.refOf(panel);
      try {
        const tab = await this.api.readTab(ref);
        const stored = await this.api.readTab(ref, 'FORMULA');
        const header = findHeader(tab.values);
        const at = (pred: (n: string) => boolean) => (header ? header.names.findIndex(pred) : -1);
        const iRoute = at((n) => n === 'route');
        const iDate = at((n) => n === 'date');
        const iPilot = at((n) => n === 'pilot');
        const iDone = at((n) => n.startsWith('flightcompleted') || n === 'completed');
        const iPaid = at((n) => PAID_COLUMNS.includes(n));
        if (iRoute < 0 || iDate < 0 || iPilot < 0 || iDone < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find the Route, Date, Pilot and Flight Completed columns in that sheet.");
        if (iPaid < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find a Pilot Paid column in that sheet.");
        const cells: Cell[] = [];
        for (const t of ticks) {
          const values = tab.values[t.row - 1];
          if (!values) {
            result.skipped.push({ sourceKey: t.sourceKey, reason: 'gone' });
            continue;
          }
          // The same flight is still on that row: a key is the route and the date (a repeat of them on a later row only adds `#2`).
          const legs = parseLegChain((values[iRoute] ?? '').trim());
          const day = parseSheetDate(values[iDate] ?? '');
          const key = typeof legs !== 'string' && day ? `${legs.map((l) => `${l.dep}-${l.arr}`).join('+')}@${day.y}-${String(day.m).padStart(2, '0')}-${String(day.d).padStart(2, '0')}` : null;
          if (key !== t.sourceKey.split('#')[0]) {
            result.skipped.push({ sourceKey: t.sourceKey, reason: 'moved' });
            continue;
          }
          const pilot = (values[iPilot] ?? '').trim();
          if (!same(pilot, t.pilot)) {
            result.skipped.push({ sourceKey: t.sourceKey, reason: 'changed' });
            continue;
          }
          if (!isTicked(values[iDone] ?? '') || isCancelled(pilot)) {
            result.skipped.push({ sourceKey: t.sourceKey, reason: 'not-completed' });
            continue;
          }
          const shown = (values[iPaid] ?? '').trim();
          const kept = (stored.values[t.row - 1]?.[iPaid] ?? '').trim();
          if (isTicked(shown) && isTicked(kept)) {
            result.already.push(t.sourceKey);
            continue;
          }
          // An empty box is a cell with nothing in it or FALSE, as it shows and as it is stored. Anything else is somebody's, and is left alone.
          const empty = (v: string) => v === '' || v.toUpperCase() === 'FALSE';
          if (!empty(shown) || !empty(kept)) {
            result.skipped.push({ sourceKey: t.sourceKey, reason: 'filled' });
            continue;
          }
          const a1 = `${colLetter(iPaid)}${t.row}`;
          cells.push({ a1, value: true });
          result.ticked.push({ sourceKey: t.sourceKey, cell: a1 });
        }
        if (cells.length > 0) {
          await this.checkedUpdate(panel, ref, tab.title, tab.values, cells, stored.values);
          this.log.info(`Ticked ${cells.length} Pilot Paid box${cells.length === 1 ? '' : 'es'} in the airline's sheet (pilots were paid): ${cells.map((c) => c.a1).join(', ')}`);
        }
        return result;
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /**
   * Write distances (nautical miles, a number) into flights' Distance cells: into a cell with nothing in it, and, for an item that says which
   * wrong figure it `replaces`, over that figure. The tab is read afresh, twice (what the cells show and what is stored in them, so a formula
   * that shows nothing still counts as filled), and each flight is found again by its key; a flight that is gone is skipped. A figure is
   * replaced only while the cell still says it and has it typed in: never a formula, nor what a formula elsewhere spreads into the cell, and
   * not on a flight cancelled since. Nothing is asked of Google when there is nothing to write. Returns how many cells were written.
   */
  fillDistances(panel: Panel, plan: DistanceWrite[]): Promise<{ written: number }> {
    return this.serial(panel, async () => {
      if (plan.length === 0) return { written: 0 };
      const ref = this.refOf(panel);
      try {
        const tab = await this.api.readTab(ref);
        const stored = await this.api.readTab(ref, 'FORMULA');
        const parsed = parseScheduleValues(tab.values, this.now());
        if (!parsed || parsed.cols.distance < 0) return { written: 0 };
        const col = parsed.cols.distance;
        const flights = new Map(parsed.jobs.map((j) => [j.key, j]));
        /** The cells that can be written as far as the two readings say; `was` is what a corrected one showed. */
        const found: Array<{ row: number; nm: number; was: string | null }> = [];
        /** Wrong figures left where they are because a formula puts them there. */
        const formulas: number[] = [];
        let gone = 0;
        let filled = 0;
        for (const item of plan) {
          const row = parsed.rowOf.get(item.sourceKey);
          if (row === undefined) {
            gone++;
            continue;
          }
          const shown = tab.values[row - 1]?.[col] ?? '';
          const kept = stored.values[row - 1]?.[col] ?? '';
          if (item.replaces === undefined) {
            if (shown !== '' || kept !== '') filled++;
            else found.push({ row, nm: item.nm, was: null });
            continue;
          }
          const flight = flights.get(item.sourceKey);
          if (!flight || flight.cancelled || flight.distanceNm !== item.replaces) filled++;
          else if (kept.startsWith('=')) formulas.push(row);
          else found.push({ row, nm: item.nm, was: shown.trim() });
        }
        let writes = found;
        let misleading: number[] = [];
        if (found.length > 0) {
          // What a number looks like is up to the cell's format, so look at it first. This comes before the write: if it fails, nothing has been
          // written, and a distance never lands in a cell that would show it as a date.
          const rows = found.map((w) => w.row);
          const formats = await this.api.columnNumberFormats(ref, tab.title, col, Math.min(...rows), Math.max(...rows));
          // A figure that is not typed into its own cell is spread there by a formula elsewhere (ARRAYFORMULA, IMPORTRANGE...): writing over it
          // would break that formula for every row it fills.
          writes = found.filter((w) => w.was === null || formats.typed?.has(w.row));
          formulas.push(...found.filter((w) => !writes.includes(w)).map((w) => w.row));
          misleading = writes.map((w) => w.row).filter((r) => MISLEADING_FORMATS.has(formats.types.get(r) ?? ''));
          if (DEBUG_BUILD) dbg(this.log, `distances: number formats of the cells to write: ${[...new Set(writes.map((w) => formats.types.get(w.row) ?? 'none'))].join(', ')}; ${misleading.length} would show a distance as something else${misleading.length > 0 ? ' and get a plain number format' : ''}`);
          if (misleading.length > 0) await this.api.setNumberFormat(ref, formats.sheetId, col, misleading, DISTANCE_FORMAT);
        }
        if (DEBUG_BUILD) dbg(this.log, `distances: ${plan.length} planned; ${writes.length} cell(s) to write${gone > 0 ? `; ${gone} no longer in the sheet` : ''}${filled > 0 ? `; ${filled} no longer hold what was read` : ''}${formulas.length > 0 ? `; ${formulas.length} filled by a formula` : ''}`);
        const a1 = (row: number) => `${colLetter(col)}${row}`;
        if (formulas.length > 0) this.log.info(`Left ${formulas.length} wrong Distance cell${formulas.length === 1 ? '' : 's'} in the airline's sheet as ${formulas.length === 1 ? 'it is' : 'they are'}, because a formula fills ${formulas.length === 1 ? 'it' : 'them'}: ${formulas.map(a1).join(', ')}`);
        if (writes.length === 0) return { written: 0 };
        await this.checkedUpdate(panel, ref, tab.title, tab.values, writes.map((w) => ({ a1: a1(w.row), value: w.nm })), stored.values);
        const reformatted = (these: typeof writes) => {
          const n = these.filter((w) => misleading.includes(w.row)).length;
          return n > 0 ? ` (${n} of them were formatted as dates, money or the like, and were given a plain number format)` : '';
        };
        const blanks = writes.filter((w) => w.was === null);
        const corrected = writes.filter((w) => w.was !== null);
        if (blanks.length > 0) this.log.info(`Wrote ${blanks.length} blank Distance cell${blanks.length === 1 ? '' : 's'} in the airline's sheet: ${blanks.map((w) => a1(w.row)).join(', ')}${reformatted(blanks)}`);
        // What was there is said too, so that it can be put back (as can the sheet's own version history).
        if (corrected.length > 0) this.log.info(`Corrected ${corrected.length} wrong Distance cell${corrected.length === 1 ? '' : 's'} in the airline's sheet: ${corrected.map((w) => `${a1(w.row)} (was ${w.was}, now ${w.nm})`).join(', ')}${reformatted(corrected)}`);
        return { written: writes.length };
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /**
   * Write each flight's own flight number into its Flight Number cell, but only where that cell has nothing in it. The tab is read afresh, twice
   * (what the cells show and what is stored in them, so a formula that shows nothing still counts as filled), and every row of it is looked at, however
   * long ago it was flown. `numbersFor` is given the rows whose cell is empty and returns the number for each (null where it cannot say). A number is
   * never written to a row when another row for the same flight (the same two airports on the same day) already shows that number, and nothing that is
   * already in a cell is ever replaced. Nothing is asked of Google when there is nothing to write. Returns how many cells were written.
   */
  fillFlightNumbers(panel: Panel, numbersFor: (rows: NumberlessRow[]) => Array<string | null>): Promise<{ written: number }> {
    return this.serial(panel, async () => {
      const ref = this.refOf(panel);
      try {
        const tab = await this.api.readTab(ref);
        const stored = await this.api.readTab(ref, 'FORMULA');
        const parsed = parseScheduleValues(tab.values, this.now(), true);
        if (!parsed || parsed.cols.flightNo < 0) return { written: 0 };
        const col = parsed.cols.flightNo;
        const blank = (parsed.blankFlightNumbers ?? []).filter((r) => {
          const row = parsed.rowOf.get(r.key);
          return row !== undefined && (stored.values[row - 1]?.[col] ?? '') === '';
        });
        if (blank.length === 0) return { written: 0 };
        const shown = new Set<string>();
        for (const [key, row] of parsed.rowOf) {
          const number = normalizeFlightNumber(tab.values[row - 1]?.[col] ?? '');
          if (number) shown.add(`${key.split('#')[0]}|${number}`);
        }
        const numbers = numbersFor(blank);
        const cells: Cell[] = [];
        blank.forEach((r, i) => {
          const number = numbers[i];
          const row = parsed.rowOf.get(r.key);
          if (!number || row === undefined || shown.has(`${r.key.split('#')[0]}|${number}`)) return;
          cells.push({ a1: `${colLetter(col)}${row}`, value: number });
        });
        if (cells.length > 0) {
          await this.checkedUpdate(panel, ref, tab.title, tab.values, cells, stored.values);
          this.log.info(`Wrote ${cells.length} blank Flight Number cell${cells.length === 1 ? '' : 's'} in the airline's sheet: ${cells.map((c) => c.a1).join(', ')}`);
        }
        return { written: cells.length };
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /* ------------------------------------------------------------------ the Ferry Flights tab (services/ferry.ts) */

  /** The `gid` of the sheet's Ferry Flights tab, or null when it has none. */
  async ferryTab(panel: Panel): Promise<string | null> {
    const ref = this.refOf(panel);
    if (!this.api.tabs) return null;
    try {
      return (await this.api.tabs(ref)).find((t) => isFerryTab(t.title))?.gid ?? null;
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /** One read-then-write of the ferry tab, in its own line. `work` says which cells to write, from what the tab holds now. */
  private ferryWrite<T>(panel: Panel, gid: string, work: (values: string[][], sheet: FerrySheet) => { cells: Cell[]; result: T }): Promise<T> {
    const ref = { id: this.refOf(panel).id, gid };
    return this.serial({ sheetId: ref.id, sheetGid: gid }, async () => {
      try {
        const tab = await this.api.readTab(ref);
        const sheet = readFerrySheet(tab.values);
        if (!sheet) {
          this.api.forgetTab?.(ref);
          throw new WriteBackError('NO_COLUMNS', 'I couldn\'t find the Pilot, Date, Route and Flight Completed columns in the Ferry Flights tab.');
        }
        const { cells, result } = work(tab.values, sheet);
        const stored = cells.length > 0 ? (await this.api.readTab(ref, 'FORMULA')).values : tab.values;
        // A distance, date or pay the sheet works out itself is left to it. The pilot, route and boxes are what a ferry is: a formula there stops the write.
        const needed = new Set([sheet.cols.pilot, sheet.cols.route, sheet.cols.done, sheet.cols.paid]);
        const writing = (await this.withoutFormulaIds(ref, cells, [sheet.cols.pilotId], sheet.header, stored)).filter((c) => needed.has(targetOf(c).col) || !holdsFormula(stored, c));
        if (writing.length > 0) {
          this.refuseFormulas(writing, stored);
          await this.checkedUpdate(panel, ref, tab.title, tab.values, writing, stored);
          this.log.info(`Wrote ${writing.map((c) => c.a1).join(', ')} in the airline's Ferry Flights tab`);
        }
        return result;
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /** What the Ferry Flights tab holds now. */
  readFerries(panel: Panel, gid: string): Promise<FerrySheet> {
    return this.ferryWrite(panel, gid, (_values, sheet) => ({ cells: [], result: sheet }));
  }

  /**
   * Write Safety Deductions beside pay already on the Ferry Flights tab, as `fillDeductions` does for the schedule: the tab is read afresh, twice, and a
   * cell is written only if its row is where it was with the same pilot, route and day, is ticked, still has exactly that Pilot Pay, and the Safety
   * Deductions cell is empty (nothing, or $0). It touches no other cell.
   */
  fillFerryDeductions(panel: Panel, gid: string, writes: FerryDeductionWrite[]): Promise<DeductionWriteResult> {
    const ref = { id: this.refOf(panel).id, gid };
    return this.serial({ sheetId: ref.id, sheetGid: gid }, async () => {
      const result: DeductionWriteResult = { written: [], skipped: [] };
      if (writes.length === 0) return result;
      try {
        const tab = await this.api.readTab(ref);
        const stored = await this.api.readTab(ref, 'FORMULA');
        const sheet = readFerrySheet(tab.values);
        if (!sheet || sheet.cols.pay < 0 || sheet.cols.deduction < 0) throw new WriteBackError('NO_COLUMNS', "I couldn't find the Pilot Pay and Safety Deductions columns in the Ferry Flights tab.");
        const cells: Cell[] = [];
        const amount = (text: string | undefined): number | null => (isUnsetPay(text) ? 0 : parseMoney(text));
        for (const w of writes) {
          const sourceKey = ferryPayKey(w.route, w.day, w.row);
          const skip = (reason: DeductionWriteResult['skipped'][number]['reason']) => void result.skipped.push({ sourceKey, reason });
          const found = matchingRows(sheet, { pilot: w.pilot, route: w.route, day: w.day });
          const row = found.find((r) => r.row === w.row);
          if (!row) {
            skip(found.length > 0 ? 'moved' : sheet.rows.some((r) => r.row === w.row && r.route === routeKey(w.route)) ? 'changed' : 'gone');
            continue;
          }
          const shown = tab.values[row.row - 1] ?? [];
          const kept = stored.values[row.row - 1] ?? [];
          if (!row.done) skip('not-completed');
          else if (amount(shown[sheet.cols.pay]) !== w.pay || amount(kept[sheet.cols.pay]) !== w.pay) skip('pay-changed');
          else if (!isUnsetPay(shown[sheet.cols.deduction]) || !isUnsetPay(kept[sheet.cols.deduction])) skip('filled');
          else {
            const a1 = `${colLetter(sheet.cols.deduction)}${row.row}`;
            cells.push({ a1, value: w.value });
            result.written.push({ sourceKey, cell: a1, value: w.value });
          }
        }
        if (cells.length > 0) {
          await this.checkedUpdate(panel, ref, tab.title, tab.values, cells, stored.values);
          this.log.info(`Wrote ${result.written.length} blank Safety Deductions cell${result.written.length === 1 ? '' : 's'} on the airline's Ferry Flights tab (asked for by an admin)`);
        }
        return result;
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /** Put a new ferry on the tab. */
  addFerry(panel: Panel, gid: string, entry: { pilot: string; pilotId?: number | null; route: string; aircraft: string; tail: string | null; date?: string; nm?: number | null; landBy?: number }): Promise<{ row: number }> {
    this.usable(entry.pilot);
    return this.ferryWrite(panel, gid, (values, sheet) => {
      const { row, cells } = newFerryCells(values, sheet, entry);
      return { cells, result: { row } };
    });
  }

  /**
   * A pilot takes an OPEN row: their name goes in place of OPEN, if the row is still where it was (the same row number and route) and still open.
   * Read afresh first, so of two pilots taking it at once only one gets it. Nothing else on the row is touched.
   */
  claimFerry(panel: Panel, gid: string, claim: { row: number; route: string; pilot: string; /** Their FsHub ID, for the ID column where the tab has one. */ pilotId?: number | null }): Promise<'claimed' | 'taken' | 'gone'> {
    this.usable(claim.pilot);
    return this.ferryWrite(panel, gid, (_values, sheet): { cells: Cell[]; result: 'claimed' | 'taken' | 'gone' } => {
      const row = sheet.rows.find((r) => r.row === claim.row && r.route === routeKey(claim.route));
      if (!row) return { cells: [], result: 'gone' };
      if (!isOpenFerry(row)) return { cells: [], result: 'taken' };
      const idCell = sheet.cols.pilotId >= 0 ? `${colLetter(sheet.cols.pilotId)}${row.row}` : null;
      return { cells: [{ a1: `${colLetter(sheet.cols.pilot)}${row.row}`, value: claim.pilot }, ...idFollowsName(idCell, row.pilotId, claim.pilotId)], result: 'claimed' };
    });
  }

  /** A manager removes an open ferry nobody has taken: its row is emptied, if it is still where it was (the same row and route) and still open. */
  clearOpenFerry(panel: Panel, gid: string, target: { row: number; route: string }): Promise<'cleared' | 'taken' | 'gone'> {
    return this.ferryWrite(panel, gid, (_values, sheet): { cells: Cell[]; result: 'cleared' | 'taken' | 'gone' } => {
      const row = sheet.rows.find((r) => r.row === target.row && r.route === routeKey(target.route));
      if (!row) return { cells: [], result: 'gone' };
      if (!isOpenFerry(row)) return { cells: [], result: 'taken' };
      return { cells: clearFerryCells(sheet, row), result: 'cleared' };
    });
  }

  /** A manager gives an open ferry a new route (the row's distance follows if it is the bot's estimate), if it is still where it was and still open. */
  changeOpenFerryRoute(panel: Panel, gid: string, target: { row: number; route: string; to: string; oldNm: number | null; newNm: number | null }): Promise<'changed' | 'taken' | 'gone'> {
    return this.ferryWrite(panel, gid, (_values, sheet): { cells: Cell[]; result: 'changed' | 'taken' | 'gone' } => {
      const row = sheet.rows.find((r) => r.row === target.row && r.route === routeKey(target.route));
      if (!row) return { cells: [], result: 'gone' };
      if (!isOpenFerry(row)) return { cells: [], result: 'taken' };
      return { cells: routeChangeCells(sheet, row, target.to, target.oldNm, target.newNm), result: 'changed' };
    });
  }

  /** A manager gives a pilot's ferry a new route: its unticked row is found as for the rest, and its route (and the bot's own distance estimate) changed. False when it is not there. */
  changeFerryRoute(panel: Panel, gid: string, match: FerryMatch, to: string, oldNm: number | null, newNm: number | null): Promise<boolean> {
    return this.ferryWrite(panel, gid, (_values, sheet) => {
      const row = matchingRows(sheet, match).filter((r) => !r.done).at(-1);
      return { cells: row ? routeChangeCells(sheet, row, to, oldNm, newNm) : [], result: row !== undefined };
    });
  }

  /**
   * A ferry taken from an OPEN row is given up. While its time limit (the Land By cell) has not passed, or it has none, OPEN goes back where the pilot's name
   * was and nothing else on the row changes; once it has passed the row is emptied, as there is nothing left to fly. 'missing' when no unticked row of it is there.
   */
  giveBackFerry(panel: Panel, gid: string, match: FerryMatch): Promise<'reopened' | 'cleared' | 'missing'> {
    return this.ferryWrite(panel, gid, (_values, sheet): { cells: Cell[]; result: 'reopened' | 'cleared' | 'missing' } => {
      const row = matchingRows(sheet, match).filter((r) => !r.done).at(-1);
      if (!row) return { cells: [], result: 'missing' };
      const limit = parseLandBy(row.landBy);
      if (limit !== null && limit <= this.now()) return { cells: clearFerryCells(sheet, row), result: 'cleared' };
      const idCell = sheet.cols.pilotId >= 0 ? `${colLetter(sheet.cols.pilotId)}${row.row}` : null;
      return { cells: [{ a1: `${colLetter(sheet.cols.pilot)}${row.row}`, value: OPEN_MARK }, ...idLeavesWithName(idCell, row.pilotId)], result: 'reopened' };
    });
  }

  /** Take a ferry that was not flown off the tab again. False when no unticked row of it is there. */
  clearFerry(panel: Panel, gid: string, match: FerryMatch): Promise<boolean> {
    return this.ferryWrite(panel, gid, (_values, sheet) => {
      const row = matchingRows(sheet, match).filter((r) => !r.done).at(-1);
      return { cells: row ? clearFerryCells(sheet, row) : [], result: row !== undefined };
    });
  }

  /** Fill in a ferry that has been flown: its day, distance, the Flight Completed tick and the pay. Null when its row is not there. */
  completeFerry(panel: Panel, gid: string, match: FerryMatch, done: FerryDone): Promise<{ row: number } | null> {
    return this.ferryWrite(panel, gid, (values, sheet) => {
      // The row still waiting; failing that, one already ticked for the day (a write that was made but not seen).
      const rows = matchingRows(sheet, match);
      const written = parseSheetDate(done.date);
      const row = rows.find((r) => !r.done) ?? (written ? matchingRows(sheet, { ...match, day: Date.UTC(written.y, written.m - 1, written.d) }).at(-1) : undefined);
      return { cells: row ? doneFerryCells(values, sheet, row, done) : [], result: row ? { row: row.row } : null };
    });
  }

  /** Tick Pilot Paid for ferries just paid: the box only, and only where it is empty or unticked. */
  async markFerriesPaid(panel: Panel, gid: string, ticks: PaidTick[]): Promise<PaidTickResult> {
    return this.ferryWrite(panel, gid, (values, sheet) => {
      const result: PaidTickResult = { ticked: [], already: [], skipped: [] };
      const cells: Cell[] = [];
      for (const t of ticks) {
        const parts = /^FERRY:(.+)@(\d{4}-\d{2}-\d{2})#/.exec(t.sourceKey);
        const skip = (reason: PaidTickResult['skipped'][number]['reason']) => void result.skipped.push({ sourceKey: t.sourceKey, reason });
        if (!parts || sheet.cols.paid < 0) {
          skip('gone');
          continue;
        }
        const found = matchingRows(sheet, { pilot: t.pilot, route: parts[1] as string, day: Date.parse(parts[2] as string) });
        const row = found.find((r) => r.row === t.row) ?? (found.length === 1 ? found[0] : undefined);
        if (!row) skip(found.length > 1 ? 'moved' : 'gone');
        else if (!row.done) skip('not-completed');
        else if (isTicked(row.paid)) result.already.push(t.sourceKey);
        else if (row.paid !== '' && !/^false$/i.test(row.paid)) skip('filled');
        else {
          const a1 = `${colLetter(sheet.cols.paid)}${row.row}`;
          cells.push({ a1, value: true });
          result.ticked.push({ sourceKey: t.sourceKey, cell: a1 });
        }
      }
      return { cells, result };
    });
  }

  /* ------------------------------------------------------------------ the Pilot Info tab (services/pilotInfo.ts) */

  /** The Pilot Info tab of the panel's own sheet, or null when it has none. */
  async pilotInfoTab(panel: Panel): Promise<SheetRef | null> {
    const ref = this.refOf(panel);
    if (!this.api.tabs) return null;
    try {
      const tab = (await this.api.tabs(ref)).find((t) => isPilotInfoTab(t.title));
      return tab ? { id: ref.id, gid: tab.gid } : null;
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /**
   * Write a pilot's own details on the Pilot Info tab at `ref`. The tab is read afresh, `plan` says from what it holds now which row and cells
   * (or that nothing should be written), and the write is read back. One at a time for a tab, so two new pilots can't be given the same row.
   */
  writePilotInfo(panel: Panel, ref: SheetRef, plan: (values: string[][]) => PilotInfoPlan): Promise<PilotInfoPlan> {
    return this.serial({ sheetId: ref.id, sheetGid: ref.gid }, async () => {
      try {
        const tab = await this.api.readTab(ref);
        const made = plan(tab.values);
        if (made.kind === 'no-columns') this.api.forgetTab?.(ref);
        if (made.kind === 'save' && made.cells.length > 0) {
          const { columns } = findPilotInfoColumns(tab.values);
          const writing = columns ? await this.withoutFormulaIds(ref, made.cells, [columns.fshubId], columns.header) : made.cells;
          if (writing.length > 0) {
            await this.checkedUpdate(panel, ref, tab.title, tab.values, writing);
            this.log.info(`Wrote ${writing.map((c) => c.a1).join(', ')} in the airline's Pilot Info tab`);
          }
          return { ...made, cells: writing };
        }
        return made;
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /** Wait a moment (a few of them, if asked) for the sheet to finish what was written to it: the public copy of a tab a few seconds behind. */
  pause(times = 1): Promise<void> {
    return new Promise<void>((r) => setTimeout(r, this.settleMs * times));
  }

  /* ------------------------------------------------------------------ emptying the schedule, and adding a week of flights to it */

  /** The schedule tab as it shows and as it is stored (a formula where a cell has one). Nothing is changed. */
  private async gridOf(ref: SheetRef): Promise<{ title: string; grid: SheetGrid }> {
    const shown = await this.api.readTab(ref);
    const stored = await this.api.readTab(ref, 'FORMULA');
    return { title: shown.title, grid: { values: shown.values, stored: stored.values } };
  }

  /** What emptying the schedule would do to the sheet as it is now. Nothing is changed. */
  async previewClear(panel: Panel): Promise<ClearPlan> {
    const ref = this.refOf(panel);
    try {
      return planClear((await this.gridOf(ref)).grid);
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /** The week of `flights` that would be added to the sheet as it is now, or why none would be. Nothing is changed. */
  async previewImport(panel: Panel, flights: readonly ContractFlight[]): Promise<ImportPlan> {
    const ref = this.refOf(panel);
    try {
      return planImport(flights, (await this.gridOf(ref)).grid, this.now());
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /**
   * Empty the schedule: every cell below the heading row that has something typed in it, except where a formula is (see `planClear`). Headings, formatting,
   * colours, checkboxes and formulas stay. The tab is read again afterwards, and `left` is how many cells still hold something (someone typing while it was
   * emptied). A ticked box is set back to unticked. `backup` is the tab as it was, as CSV text, for the person who asked to keep. Nothing is asked of Google when there is nothing to empty.
   */
  clearSchedule(panel: Panel): Promise<{ plan: Extract<ClearPlan, { kind: 'ready' }>; backup: string; left: number }> {
    return this.serial(panel, async () => {
      const ref = this.refOf(panel);
      try {
        if (!this.api.clear) throw new WriteBackError('GOOGLE', "This connection to the sheet can't empty cells.");
        const { title, grid } = await this.gridOf(ref);
        const plan = planClear(grid);
        if (plan.kind === 'problem') throw new WriteBackError('LAYOUT', plan.message);
        const backup = toCsv(grid.values);
        if (plan.ranges.length === 0 && plan.unticks.length === 0) return { plan, backup, left: 0 };
        if (plan.ranges.length > 0) await this.api.clear(ref, title, plan.ranges);
        for (let i = 0; i < plan.unticks.length; i += 3000) await this.api.update(ref, title, plan.unticks.slice(i, i + 3000).map((a1) => ({ a1, value: false })));
        const again = planClear((await this.gridOf(ref)).grid);
        const left = again.kind === 'ready' ? again.typed : 0;
        this.log.info(`Emptied the airline's schedule: ${plan.cells} cell${plan.cells === 1 ? '' : 's'} (${plan.flights} flight${plan.flights === 1 ? '' : 's'}) in ${plan.ranges.length} range${plan.ranges.length === 1 ? '' : 's'}${left > 0 ? `; ${left} still held something afterwards` : ''}`);
        return { plan, backup, left };
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /**
   * Add the next week of `flights` to the end of the schedule (see `planImport`). The week is worked out again from the sheet as it is now, and what `expect`
   * says was shown to the person who asked (the week and how many flights) has to still be right: if the sheet changed since, nothing is written. The date
   * cells are given the date format where they have none, the cells are written, and the tab is read again to check every route is where it should be.
   */
  importWeek(panel: Panel, flights: readonly ContractFlight[], expect: { weekStart: number; flights: number }): Promise<{ plan: Extract<ImportPlan, { kind: 'ready' }> }> {
    return this.serial(panel, async () => {
      const ref = this.refOf(panel);
      try {
        const { title, grid } = await this.gridOf(ref);
        const plan = planImport(flights, grid, this.now());
        if (plan.kind === 'problem') throw new WriteBackError('LAYOUT', plan.message);
        if (plan.kind === 'old') throw new WriteBackError('LAYOUT', 'There is nothing left in that file to import: its weeks are in the sheet already, or are over.');
        if (plan.weekStart !== expect.weekStart || plan.flights.length !== expect.flights) {
          throw new WriteBackError('LAYOUT', 'The sheet changed after you looked at the week, so nothing was written. Start the import again to see the week as it is now.');
        }
        try {
          // A date typed into a cell that does not show dates would show as a number: those cells are given the date format first.
          const rows = plan.flights.map((_, k) => plan.firstRow + k);
          const formats = await this.api.columnNumberFormats(ref, title, plan.dateColumn, plan.firstRow, plan.lastRow);
          const plain = rows.filter((r) => !['DATE', 'DATE_TIME'].includes(formats.types.get(r) ?? ''));
          if (plain.length > 0) await this.api.setNumberFormat(ref, formats.sheetId, plan.dateColumn, plain, { type: 'DATE', pattern: 'm/d/yyyy' });
          // In one request where it can be: a week that stopped half written would look to the next import like a week that was already done.
          for (let i = 0; i < plan.cells.length; i += 3000) await this.api.update(ref, title, plan.cells.slice(i, i + 3000));
        } catch (e) {
          // Google answers "not found" for rows past the end of the tab, which is the usual reason the flights would not go in.
          if (e instanceof SheetsError && e.code === 'NOT_FOUND') {
            throw new WriteBackError('GOOGLE', `Google wouldn't take the flights, and nothing was added. The tab may be out of rows (it needs rows ${plan.firstRow} to ${plan.lastRow}): add some at the bottom of it and try again.`);
          }
          throw e;
        }
        // Every route is read back from where it was written.
        const after = await this.readBack(ref);
        const wrong = plan.flights.filter((f, k) => (after[plan.firstRow - 1 + k]?.[plan.routeColumn] ?? '').trim() !== `${f.dep}-${f.arr}`).length;
        if (wrong > 0) {
          throw new WriteBackError('NOT_APPLIED', `The sheet changed while I was writing the flights, so ${wrong} of them are not where they should be. Please check rows ${plan.firstRow} to ${plan.lastRow} of the sheet.`);
        }
        this.log.info(`Added a week of ${plan.flights.length} flight${plan.flights.length === 1 ? '' : 's'} to the airline's schedule (rows ${plan.firstRow} to ${plan.lastRow})`);
        return { plan };
      } catch (e) {
        throw this.wrap(e);
      }
    });
  }

  /* ------------------------------------------------------------------ internals */

  private serial<T>(panel: Pick<Panel, 'sheetId' | 'sheetGid'>, work: () => Promise<T>): Promise<T> {
    const key = `${panel.sheetId ?? ''}#${panel.sheetGid ?? ''}`;
    const queuedAt = realMs();
    let startedAt = queuedAt;
    const timed = async (): Promise<T> => {
      startedAt = realMs();
      try {
        return await work();
      } finally {
        // What a person waits for, said in the log when it was long: how much of it was waiting in line, and how much was the work itself.
        const waited = startedAt - queuedAt;
        const took = realMs() - startedAt;
        if (waited + took >= SLOW_WRITE_MS) this.log.info(`Slow: a write to the airline's sheet waited ${(waited / 1000).toFixed(1)} s in line and took ${(took / 1000).toFixed(1)} s`);
      }
    };
    const run = (this.queues.get(key) ?? Promise.resolve()).then(timed, timed);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    // A tab with nothing waiting leaves no entry behind.
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return run;
  }

  /** Resolves once every write that is under way or waiting has finished (for a tidy shutdown, so a write is not cut off half done, and for tests). */
  async idle(): Promise<void> {
    while (this.queues.size > 0) await Promise.all([...this.queues.values()]);
  }

  private refOf(panel: Panel): SheetRef {
    const ref = sheetRefOf(panel);
    if (!ref) throw new WriteBackError('NO_SHEET', "This panel isn't linked to a Google Sheet.");
    return ref;
  }

  private wrap(e: unknown): WriteBackError {
    if (e instanceof WriteBackError) return e;
    if (e instanceof SheetsError) return new WriteBackError('GOOGLE', e.message);
    this.log.warn('Unexpected error talking to Google Sheets', e);
    return new WriteBackError('GOOGLE', 'Something went wrong talking to Google Sheets.');
  }

  /**
   * The row this flight is on now. A flight's key is its route and day (with `#2` for a later row of the same two), so rows re-ordered, added or
   * taken out since the last read can leave the key on another flight. With more than one row of that route and day, the row is found by what
   * the flight is: its flight number and landing window first, then the name being looked for. Undefined when it cannot be told.
   */
  private rowFor(parsed: ParsedSchedule, values: string[][], sourceKey: string, hint: FlightHint | null, named: Named, iBackup: number): number | undefined {
    if (!hint) return parsed.rowOf.get(sourceKey);
    // A flight with no row of its own must not be given another flight's.
    if (hint.removed || hint.setAside) return undefined;
    const routeDay = sourceKey.replace(/#.*$/, '');
    const rows = parsed.jobs
      .filter((j) => j.key === routeDay || j.key.startsWith(`${routeDay}#`))
      .map((j) => {
        const row = parsed.rowOf.get(j.key) as number;
        const cells = values[row - 1] ?? [];
        const numbered = !!j.flightNumber && plainNumber(j.flightNumber) === plainNumber(hint.code);
        const timed = j.availableFrom === hint.availableFrom && j.deadline === hint.deadline;
        // A name on the row points to this flight only when no other flight has it that the row could belong to: among rows of this window,
        // one with the same window; on a row of another window, any other of the route and day.
        const says = (name: string | undefined, cell: string | undefined, elsewhere: ReadonlySet<string>) => name !== undefined && !elsewhere.has(name.trim().toLowerCase()) && same(cell ?? '', name);
        const carries =
          says(named.pilot, cells[parsed.cols.pilot], timed ? hint.names.twinPilots : hint.names.pilots) ||
          (iBackup >= 0 && says(named.backup, cells[iBackup], timed ? hint.names.twinBackups : hint.names.backups));
        return { key: j.key, row, numbered, other: !!j.flightNumber && !numbered, timed, carries, closed: j.closed === true, points: (numbered ? 16 : 0) + (timed ? 4 : 0) + (carries ? 2 : 0) + (j.aircraft === hint.aircraft ? 1 : 0) };
      });
    // The only row of its route and day, under the key it had, and the bot knows of no other flight it could be: it is that flight,
    // whatever has been edited in it.
    if (rows.length === 1 && rows[0]!.key === sourceKey && hint.known <= 1) return rows[0]!.row;
    // Flights that only their place in the sheet told apart, and now there are fewer rows to be had than there are flights: which one lost
    // its row can't be told. (A row closed to writes, cancelled or ticked, is not one to be had unless this flight's own name is on it.)
    if (hint.twins > 1 && rows.filter((r) => r.timed && (!r.closed || r.carries)).length < hint.twins && !rows.some((r) => r.numbered)) return undefined;
    // A flight known by its number whose number is on no row is not one of the rows that carry another number.
    const possible = hint.ownNumber && !rows.some((r) => r.numbered) ? rows.filter((r) => !r.other) : rows;
    const sure = possible.filter((r) => r.numbered || r.timed);
    const pool = sure.length > 0 ? sure : possible.filter((r) => r.carries);
    const best = Math.max(0, ...pool.map((r) => r.points));
    const top = pool.filter((r) => r.points === best);
    if (sure.length === 0 && top.length !== 1) return undefined;
    return (top.find((r) => r.key === sourceKey) ?? top[0])?.row;
  }

  /** Read the tab now and find the flight's row, its Pilot cell and its Completed box. */
  private async locate(panel: Panel, sourceKey: string, hint: FlightHint | null = null, named: Named = {}): Promise<Located> {
    const ref = this.refOf(panel);
    try {
      const tab = await this.api.readTab(ref);
      const parsed = parseScheduleValues(tab.values, this.now());
      if (!parsed || parsed.cols.pilot < 0 || parsed.cols.done < 0) {
        this.api.forgetTab?.(ref); // the sheet is not what was expected: do not trust the tab's name kept from before
        throw new WriteBackError('NO_COLUMNS', "I couldn't find the Pilot and Flight Completed columns in that sheet.");
      }
      const header = findHeader(tab.values);
      const iBackup = header?.names.findIndex((n) => n === 'backuppilot') ?? -1;
      const ids = header ? findIdColumns(header.names, 'schedule') : { pilot: -1, backup: -1 };
      const row = this.rowFor(parsed, tab.values, sourceKey, hint, named, iBackup);
      if (row === undefined) {
        this.api.forgetTab?.(ref);
        const routeDay = sourceKey.replace(/#.*$/, '');
        if (!hint?.removed && [...parsed.rowOf.keys()].some((k) => k === routeDay || k.startsWith(`${routeDay}#`))) {
          throw new WriteBackError('ROWS_CHANGED', "The rows for that route and day have changed since I last read the sheet, so I can't tell which of them is that flight.");
        }
        throw new WriteBackError('FLIGHT_NOT_FOUND', "I can't find that flight in the sheet any more. Its row may have been changed or removed.");
      }
      const cells = tab.values[row - 1] ?? [];
      return {
        ref,
        title: tab.title,
        row,
        pilotCell: `${colLetter(parsed.cols.pilot)}${row}`,
        doneCell: `${colLetter(parsed.cols.done)}${row}`,
        pilot: (cells[parsed.cols.pilot] ?? '').trim(),
        ticked: isTicked(cells[parsed.cols.done] ?? ''),
        backupCell: iBackup >= 0 ? `${colLetter(iBackup)}${row}` : null,
        backup: iBackup >= 0 ? (cells[iBackup] ?? '').trim() : '',
        idCell: ids.pilot >= 0 ? `${colLetter(ids.pilot)}${row}` : null,
        idText: ids.pilot >= 0 ? (cells[ids.pilot] ?? '').trim() : '',
        backupIdCell: iBackup >= 0 && ids.backup >= 0 ? `${colLetter(ids.backup)}${row}` : null,
        backupIdText: iBackup >= 0 && ids.backup >= 0 ? (cells[ids.backup] ?? '').trim() : '',
        idColumns: [ids.pilot, ids.backup],
        header: header?.index ?? 0,
        values: tab.values,
        panel,
      };
    } catch (e) {
      throw this.wrap(e);
    }
  }

  /**
   * Write cells, then read the tab again to see that the sheet says what was meant (see `repair`): a row added or taken out between the read and
   * the write would have put a value on another flight. Before anything is done about it the tab is read again after a wait, longer and more often
   * where the row can't be placed at all: a sheet that is being worked on can read oddly for a moment. What is still wrong is put right, and looked
   * at again. `before` is the tab as read just before; `stored` the same with formulas as they are stored, where a cell put back might hold one.
   */
  private async checkedUpdate(panel: Panel, ref: SheetRef, title: string, before: string[][], cells: Cell[], stored: string[][] = before): Promise<void> {
    let snapshot = before;
    let held = stored;
    let writing = cells;
    let lost: string | null = null;
    /** Something was found wrong: from then on, giving up means a person has to look. */
    let troubled = false;
    const touched = new Set<number>();
    const unsure = new Set<string>();
    // A person is asked to look at that part of the sheet. A little wider than what was written to: the rows have been moving.
    const askToLook = (): void => {
      const rows = [...touched].sort((a, b) => a - b);
      const where = `rows ${Math.max(1, (rows[0] as number) - 2)} to ${(rows.at(-1) as number) + 2}`;
      this.log.warn(`I could not put the airline's sheet right after it changed under a write; please check ${where}`);
      this.onUnsure?.(panel, [where]);
    };
    try {
      // Every write is read back, the ones that put things right among them: the sheet may be edited under those too.
      for (let round = 0; round < WRITE_ROUNDS && writing.length > 0; round++) {
        for (const c of writing) touched.add(targetOf(c).row);
        await this.api.update(ref, title, writing);
        let after = await this.readBack(ref);
        const targets = writing.map(targetOf);
        const fix = repair(snapshot, after, targets, held);
        const written = writing.map((c) => c.a1).join(', ');
        /** What read differently, said in the log with whatever is said about it. */
        let seen = '';
        if (fix.cells.length > 0 || fix.lost !== null) {
          // Something looks wrong. Wait a moment (for whoever is editing, or for the sheet to finish working itself out) and look again before
          // touching anything. A row that can't be placed at all is given longer: undoing the write on a passing oddity would be the damage.
          seen = differences(snapshot, after, targets);
          const wasTroubled: boolean = troubled;
          troubled = true;
          const waits = [Math.min(round + 1, 3), ...(fix.lost === null ? [] : [3, 6])];
          let later = after;
          let passed = false;
          for (let look = 0; look < waits.length && !passed; look++) {
            await new Promise<void>((r) => setTimeout(r, this.settleMs * (waits[look] as number)));
            later = await this.readBack(ref);
            passed = isRight(repair(snapshot, later, targets, held));
          }
          if (passed) {
            this.log.info(`The airline's sheet read oddly for a moment after I wrote ${written}; read again, it is as it should be (at first: ${seen})`);
            troubled = wasTroubled;
            snapshot = later;
            held = later;
            writing = [];
            continue;
          }
          // Something is wrong: carry what is to be done to wherever those rows are by now.
          if (fix.cells.length > 0) {
            const carried = carry(fix.cells, after, later);
            fix.cells = carried.cells;
            fix.lost ??= carried.lost;
            after = later;
          }
        }
        for (const cell of fix.unsure) unsure.add(cell);
        lost ??= fix.lost;
        if (fix.cells.length > 0 || fix.lost) {
          this.log.warn(`The airline's sheet changed while I was writing ${written} to it${fix.cells.length > 0 ? `; putting right ${fix.cells.map((c) => c.a1).join(', ')}` : ''}${fix.lost ? ` (${fix.lost})` : ''} [${seen}]`);
        }
        snapshot = after;
        held = after;
        writing = fix.cells;
      }
    } catch (e) {
      if (troubled) askToLook(); // Google failed with a repair half done: what is out of place stays until somebody sees to it
      throw e;
    }
    if (lost === null && writing.length === 0) {
      if (unsure.size > 0) this.onUnsure?.(panel, [...unsure].map((c) => `cell ${c}`));
      return;
    }
    // Not put right: a person is asked to look, and whoever asked for the write is told it may not be there.
    askToLook();
    throw new WriteBackError('NOT_APPLIED', 'The sheet changed while I was writing to it, so my change may not be in it.');
  }

  /** The tab, read again after a write; tried twice. */
  private async readBack(ref: SheetRef): Promise<string[][]> {
    for (let attempt = 0; ; attempt++) {
      try {
        return (await this.api.readTab(ref)).values;
      } catch (e) {
        if (attempt >= 1) {
          this.log.warn(`Wrote to the sheet but could not read it again to check: ${e instanceof Error ? e.message : e}`);
          throw new WriteBackError('UNCHECKED', "I couldn't read the sheet back to check the change.");
        }
      }
    }
  }

  /**
   * `cells` without those bound for an FsHub ID column the sheet fills with formulas (see `formulaColumns`). The formulas are read only when an ID is
   * about to be written; a heading the bot is adding is not an ID.
   */
  private async withoutFormulaIds(ref: SheetRef, cells: Cell[], idColumns: readonly number[], header: number, read?: string[][]): Promise<Cell[]> {
    const isId = (c: Cell, columns: ReadonlySet<number>) => {
      const t = targetOf(c);
      return t.row > header + 1 && columns.has(t.col);
    };
    const wanted = new Set(idColumns.filter((col) => col >= 0));
    const bound = [...new Set(cells.filter((c) => isId(c, wanted)).map((c) => targetOf(c).col))];
    if (bound.length === 0) return cells;
    const filled = formulaColumns(read ?? (await this.api.readTab(ref, 'FORMULA')).values, bound, header);
    if (filled.size === 0) return cells;
    const said = `${ref.id}#${ref.gid ?? ''}#${[...filled].join(',')}`;
    if (!this.saidFormulaIds.has(said)) {
      this.saidFormulaIds.add(said);
      this.log.info(`The airline's sheet fills column ${[...filled].map(colLetter).join(' and ')} with formulas, so I leave the FsHub IDs there to it`);
    }
    return cells.filter((c) => !isId(c, filled));
  }

  /**
   * Refuse a write that would replace a formula. A cell whose formula shows nothing reads as an empty cell, so it is the tab as stored (`stored`)
   * that says whether a cell is free to write in.
   */
  private refuseFormulas(cells: Cell[], stored: string[][]): void {
    const computed = cells.filter((c) => holdsFormula(stored, c));
    if (computed.length === 0) return;
    const where = computed.map((c) => c.a1).join(' and ');
    throw new WriteBackError('LAYOUT', `The airline's sheet has a formula in ${where}, so I have not written over it.`);
  }

  /** Write a flight's cells, leaving out any FsHub ID the sheet fills in itself. Returns how many cells were written. */
  private async write(at: Located, cells: Cell[]): Promise<number> {
    if (cells.length === 0) return 0;
    try {
      const stored = (await this.api.readTab(at.ref, 'FORMULA')).values;
      const writing = await this.withoutFormulaIds(at.ref, cells, at.idColumns, at.header, stored);
      if (writing.length === 0) return 0;
      this.refuseFormulas(writing, stored);
      await this.checkedUpdate(at.panel, at.ref, at.title, at.values, writing, stored);
      this.log.info(`Wrote ${writing.map((c) => c.a1).join(', ')} in the airline's sheet`);
      if (DEBUG_BUILD) dbg(this.log, `write-back: ${at.title} ${writing.map((c) => `${c.a1}=${JSON.stringify(c.value)}`).join(', ')} (was pilot "${at.pilot}", ticked ${at.ticked}) via ${callerPath(2, 5)}`);
      return writing.length;
    } catch (e) {
      throw this.wrap(e);
    }
  }
}

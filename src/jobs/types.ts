/** The airline a source is asked about: just how it is named on the panel. */
export interface SourceAirline {
  name: string;
  abbr: string | null;
}

/** One hop of a job: fly from `dep` to `arr`. A job has one or more, flown in order. */
export interface SourceLeg {
  dep: string;
  arr: string;
  /**
   * Who the source itself says is flying this leg (for example a name typed into a schedule sheet).
   * Shown on the panel and treated as taken, but it is only a name: it has no Discord account.
   */
  heldBy?: string | null;
}

/**
 * A job as a source describes it, before the bot gives it an ID. This is the seam where a real
 * Aeroconomy feed plugs in: anything that can produce these (and an airline to fetch them for)
 * can drive a panel.
 */
export interface SourceJob {
  /** The source's own stable identifier. Re-importing the same key keeps the same bot ID. */
  key: string;
  /**
   * The airline's own number for this flight (a schedule sheet's Flight Number column), already tidied by
   * `normalizeFlightNumber`. When it is there the bot uses it as the flight's ID, in place of its own `PREFIX-NNN`
   * one; when it is missing, or cannot be used, the flight gets the automatic ID as before.
   */
  flightNumber?: string | null;
  /** What the sheet's flight number cell says, when it says anything: such a row takes no other number, even if what it says cannot be used. */
  numberCell?: string | null;
  /** Set when the number was filled in from Aeroconomy, because the source gave none: the source's own numbers come first. */
  numberFrom?: 'aeroconomy';
  title: string | null;
  legs: SourceLeg[];
  /** Required airframe, e.g. "A20N" or "Boeing 737-800". */
  aircraft: string | null;
  /** The exact aircraft the source names for this job (a schedule sheet's Tail Number column), when it has one. */
  tailNumber?: string | null;
  /** Epoch ms (UTC) from which the job can be flown, if it has a start. */
  availableFrom: number | null;
  /** Epoch ms (UTC) by which the flight must be completed. */
  deadline: number | null;
  pay: string | null;
  notes: string | null;
  /** How far the flight is, in nautical miles, when the source says (a schedule sheet's Distance column) or the bot has worked it out. */
  distanceNm?: number | null;
  /**
   * The source says this job is finished or cancelled. It leaves the panel without telling anyone who
   * held it that it was "removed" (a cancelled one says so itself, see `cancelled`).
   */
  closed?: boolean;
  /** The airline cancelled the flight. Whoever holds it, or stands by for it, is let go and told. Implies `closed`. */
  cancelled?: boolean;
  /**
   * The source says the flight was flown. It is closed like any other, but the panel keeps showing it,
   * marked completed, for a day. Implies `closed`.
   */
  completed?: boolean;
}

/** A schedule row that could not be read as a flight (a half-typed date or route, say): what of it could be. */
export interface UnreadableRow {
  /** The sheet row (1 = the first row). */
  row: number;
  /** The route as a flight's key has it (`EGLL-EGPH`), when it could be read. */
  route: string | null;
  /** The day (`2026-11-12`), when it could be read. */
  day: string | null;
  /** What the Pilot cell says, when it names somebody. */
  pilot: string | null;
}

/** A flight row of a schedule sheet whose Flight Number cell is empty: what is needed to find the flight's number. */
export interface NumberlessRow {
  /** The row's key, the same as a `SourceJob`'s. */
  key: string;
  legs: Array<{ dep: string; arr: string }>;
  availableFrom: number | null;
  deadline: number | null;
}

/** What a source returns: the jobs, plus anything an admin should hear about (rows it had to skip). */
export interface FetchedJobs {
  jobs: SourceJob[];
  warnings: string[];
  /**
   * A schedule sheet that has a Flight Number column: every flight row in it (however long ago it was flown, and whether or not the flight
   * is cancelled) whose Flight Number cell is empty, which is what the bot can fill in. Missing when the sheet has no such column.
   */
  blankFlightNumbers?: NumberlessRow[];
  /**
   * A schedule sheet that has a Distance column: the keys of the flights whose Distance cell is empty (a cancelled flight is not one),
   * which is what the bot can fill in. Missing when the sheet has no such column.
   */
  blankDistances?: string[];
  /** Rows that could not be read as a flight: a flight somebody holds that may be one of them is not taken for gone. */
  unreadable?: UnreadableRow[];
  /** A schedule sheet: the row (1 = the first row) each flight's key was read from, so a message can say where to look. */
  rowOf?: ReadonlyMap<string, number>;
}

/** Something that can list the current jobs for an airline. Polled once every 24 hours. */
export interface JobSource {
  readonly kind: string;
  fetch(airline: SourceAirline, now: number): Promise<SourceJob[] | FetchedJobs>;
}

export function normalizeFetched(result: SourceJob[] | FetchedJobs): FetchedJobs {
  return Array.isArray(result) ? { jobs: result, warnings: [] } : result;
}

/**
 * A flight number as an ID: letters, numbers and dashes, up to 16 characters, upper-cased with no spaces, or null when
 * it is empty or has anything else in it. The ID is typed by pilots and put in messages, so nothing that could be
 * formatting or a mention is allowed.
 */
export function normalizeFlightNumber(raw: string): string | null {
  const t = raw.trim().toUpperCase().replace(/\s+/g, '');
  return /^[A-Z0-9][A-Z0-9-]{0,15}$/.test(t) ? t : null;
}

export const MAX_LEGS = 12;
export const MAX_JOBS = 1000;

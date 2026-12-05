import type { AirportCoord, Panel } from '../db/store.js';
import type { FetchedJobs, SourceJob, SourceLeg } from '../jobs/types.js';
import { DEBUG_BUILD, dbg } from '../util/debugBuild.js';
import { silentLogger, type Logger } from '../util/log.js';
import { greatCircleNm, type AirportDirectory } from './airports.js';
import type { DistanceWrite, SheetWriteBack } from './writeback.js';

/**
 * The **Distance (NM)** of a flight in an airline's schedule sheet. The distance of a flight is known before it is flown, so it is worked
 * out when the bot reads the schedule: the great-circle distance between the airports of each leg (their positions come from the public
 * OurAirports list the bot already keeps for its flight-time estimates), added up for a flight of several legs, in whole nautical miles.
 *
 * Two things are done with it, for a sheet that has such a column:
 *
 * - `enrich`: a flight whose Distance cell is blank, or holds a distance that is plainly wrong (`isWrongDistance`), has the distance worked
 *   out from the airports the bot already knows, so the flight's card can show it at once. Any other distance the sheet gives is kept.
 * - `run`: those distances are written into the sheet, in the background, where the panel's write-back is on: into a cell with nothing in
 *   it, and over a plainly wrong distance typed into one (a row copied for another route keeps the old figure). The sheet is read afresh
 *   when it is written, so a manager who typed something meanwhile is never overwritten, and a formula, a note or a distance near enough to
 *   the straight line is never touched. A flight whose airports are not in the list is left for the next read. Nothing here can fail a
 *   refresh: what goes wrong is logged.
 */
export interface DistanceFillDeps {
  /** Writes to the airline's sheet; null when the bot has no Google credentials. */
  writeback: Pick<SheetWriteBack, 'enabledFor' | 'fillDistances'> | null;
  /** Finds airports' positions, reading the public airport list when it has to (slow, so only used in the background). */
  airports: Pick<AirportDirectory, 'coords'>;
  /** The positions of the airports the bot already has, at once. Without it a flight's distance is not worked out for the card. */
  positions?: (codes: string[]) => Map<string, AirportCoord>;
  /** Runs something a while from now (a timer that does not keep the program alive). Tests supply their own. */
  later?: (run: () => void, ms: number) => void;
  /** The panel as it is now, so a later attempt does not write to a sheet that has since been changed or unlinked. */
  getPanel?: (id: number) => Panel | null;
  logger?: Logger;
}

/**
 * The airport list is never read twice within ten minutes, so a flight whose airports were not known when the schedule was read (another part
 * of the bot read the list a moment before, for an airport of its own) is tried again a little after that, rather than at the next hourly read.
 */
const RETRY_AFTER_MS = 11 * 60_000;
const MAX_RETRIES = 3;

const defaultLater = (run: () => void, ms: number): void => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
};

/** An airport code as the position tables have it. */
const tidy = (code: string): string => code.trim().toUpperCase();

/**
 * A sheet's distance is taken to be wrong only when it is further from the straight-line distance than both of these: this many nautical
 * miles, and this share of the straight-line distance. A planned route is normally a little longer than a straight line (and a short one by
 * a good share, though by only a few miles), and that is not an error.
 */
export const WRONG_BY_NM = 50;
export const WRONG_BY_SHARE = 0.15;
export const isWrongDistance = (sheetNm: number, straightNm: number): boolean => Math.abs(sheetNm - straightNm) > Math.max(WRONG_BY_NM, straightNm * WRONG_BY_SHARE);

const lacksDistance = (j: SourceJob): boolean => j.distanceNm === null || j.distanceNm === undefined;

/**
 * A flight whose own distance can be checked against its airports: not a cancelled one, and only where every airport is a four-character
 * code. A three-letter code, as an airline may well write one (LHR), is not what the public list goes by, and could be some other field there.
 */
const checkable = (j: SourceJob): boolean => !lacksDistance(j) && !j.cancelled && j.legs.every((l) => tidy(l.dep).length === 4 && tidy(l.arr).length === 4);

/** The distance of a flight, in whole nautical miles: its legs' great-circle distances added up. Null when an airport has no known position. */
export function routeDistanceNm(legs: SourceLeg[], coords: ReadonlyMap<string, AirportCoord>): number | null {
  let total = 0;
  for (const leg of legs) {
    const from = coords.get(tidy(leg.dep));
    const to = coords.get(tidy(leg.arr));
    if (!from || !to) return null;
    total += greatCircleNm(from, to);
  }
  return Math.round(total) > 0 ? Math.round(total) : null;
}

const airportsOf = (jobs: SourceJob[]): string[] => jobs.flatMap((j) => j.legs.flatMap((l) => [tidy(l.dep), tidy(l.arr)]));

export class DistanceFiller {
  /** Panels being filled right now: a slow read of the airport list must not be started twice. */
  private readonly running = new Set<number>();

  constructor(private readonly d: DistanceFillDeps) {}

  private get log(): Logger {
    return this.d.logger ?? silentLogger;
  }

  /**
   * The flights of a schedule read from a sheet with a Distance column, each with its distance: the sheet's own, or else (where the sheet has
   * none, or a plainly wrong one) the one worked out from the airports the bot already knows. Other sources (and a sheet with no such column)
   * are returned as they are.
   */
  enrich(_panel: Panel, jobs: SourceJob[], fetched: FetchedJobs): SourceJob[] {
    if (fetched.blankDistances === undefined || !this.d.positions) return jobs;
    const looked = jobs.filter((j) => lacksDistance(j) || checkable(j));
    if (looked.length === 0) return jobs;
    const coords = this.d.positions(airportsOf(looked));
    let worked = 0;
    let wrong = 0;
    const out = jobs.map((j) => {
      const lacks = lacksDistance(j);
      if (!lacks && !checkable(j)) return j;
      const nm = routeDistanceNm(j.legs, coords);
      if (nm === null || (!lacks && !isWrongDistance(j.distanceNm as number, nm))) return j;
      if (lacks) worked++;
      else wrong++;
      return { ...j, distanceNm: nm };
    });
    if (DEBUG_BUILD) dbg(this.log, `distances (for the cards): ${worked} flight(s) without a distance and ${wrong} with a wrong one in the sheet were given the one worked out from known airports`);
    return out;
  }

  private tryAgainLater(panel: Panel, fetched: FetchedJobs, attempt: number): void {
    if (DEBUG_BUILD) dbg(this.log, `distances: some flights still lack an airport position; trying again in ${RETRY_AFTER_MS / 60_000} minutes (attempt ${attempt} of ${MAX_RETRIES} more)`);
    (this.d.later ?? defaultLater)(() => {
      const current = this.d.getPanel ? this.d.getPanel(panel.id) : panel;
      if (!current || current.sheetId !== panel.sheetId || current.sheetGid !== panel.sheetGid) return;
      void this.run(current, fetched, attempt);
    }, RETRY_AFTER_MS);
  }

  /** Work out and write the distances the schedule just read is missing or has plainly wrong. Returns how many cells were written; never throws. */
  async run(panel: Panel, fetched: FetchedJobs, attempt = 0): Promise<number> {
    const blank = new Set(fetched.blankDistances ?? []);
    const jobs = fetched.blankDistances === undefined ? [] : fetched.jobs.filter((j) => blank.has(j.key) || checkable(j));
    if (DEBUG_BUILD) dbg(this.log, `distances: ${panel.airlineName}: the schedule has ${fetched.jobs.length} flight(s); ${fetched.blankDistances === undefined ? 'the sheet has no Distance column' : `${blank.size} have a blank Distance cell and ${jobs.length - blank.size} a distance to check`}; sheet ${panel.sheetId ? 'linked' : 'not linked'}; write-back ${this.d.writeback?.enabledFor(panel) ? 'on' : 'off'}; attempt ${attempt}`);
    if (jobs.length === 0 || !panel.sheetId || !this.d.writeback?.enabledFor(panel)) return 0;
    if (this.running.has(panel.id)) {
      if (DEBUG_BUILD) dbg(this.log, 'distances: another fill of this panel is still going, so this one stands aside');
      return 0;
    }
    this.running.add(panel.id);
    try {
      const coords = await this.d.airports.coords(airportsOf(jobs));
      const plan: DistanceWrite[] = [];
      /** Blank cells whose flight cannot be worked out yet. */
      let waiting = 0;
      for (const job of jobs) {
        const nm = routeDistanceNm(job.legs, coords);
        if (blank.has(job.key)) {
          if (nm === null) waiting++;
          else plan.push({ sourceKey: job.key, nm });
        } else if (nm !== null && isWrongDistance(job.distanceNm as number, nm)) {
          plan.push({ sourceKey: job.key, nm, replaces: job.distanceNm as number });
        }
      }
      if (DEBUG_BUILD) {
        const unknown = [...new Set(airportsOf(jobs).filter((c) => !coords.has(c)))];
        dbg(this.log, `distances: ${plan.filter((p) => p.replaces === undefined).length} blank cell(s) to fill and ${plan.filter((p) => p.replaces !== undefined).length} wrong one(s) to correct${unknown.length > 0 ? `; no position yet for ${unknown.length} airport(s): ${unknown.slice(0, 30).join(' ')}${unknown.length > 30 ? ' ...' : ''}` : ''}`);
      }
      // Flights whose airports are still not known are tried again shortly, a few times (an airport that is not in the list at all gives up).
      if (waiting > 0 && attempt < MAX_RETRIES) this.tryAgainLater(panel, fetched, attempt + 1);
      if (plan.length === 0) return 0;
      const written = (await this.d.writeback.fillDistances(panel, plan)).written;
      if (DEBUG_BUILD) dbg(this.log, `distances: ${written} cell(s) written of ${plan.length} planned`);
      return written;
    } catch (e) {
      this.log.warn(`Could not fill in the distances of ${panel.airlineName}: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    } finally {
      this.running.delete(panel.id);
    }
  }
}

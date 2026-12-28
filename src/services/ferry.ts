/**
 * Ferry flights: a flight a pilot logs with the `ferry` DM, outside the schedule. It goes on the airline's Ferry Flights tab at once and waits
 * for a manager, who also sets the date and time it has to be landed by (48 hours on is what is suggested). The bot ticks it when FsHub shows that
 * pilot flew that route in that type, and the flight is in the logbook of the aircraft (the tail) being moved, and writes the day, distance and pay.
 * Denied, cancelled, removed or not flown in time, its row is taken off the tab again. This module has no Discord in it (see discord/ferryUi.ts).
 */
import type { AeroAircraft } from '../aeroconomy/account.js';
import type { Ferry, FlownFlight, Panel, Store } from '../db/store.js';
import { appNow, since } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';
import { greatCircleNm, type AirportDirectory } from './airports.js';
import { isUnsetPay, parseMoney } from './contributions.js';
import { isOpenFerry, matchingRows, OPEN_MARK, parseLandBy, routeKey, type FerryRow, type FerrySheet } from './ferrySheet.js';
import { canUse, sameAircraft } from './flightMatch.js';
import type { FlightFacts } from './fshubDistances.js';
import { LOGBOOK_WAIT_MS } from './landingCheck.js';
import { pilotPay } from './pilotPay.js';
import { fineFor, limitsFor, readLanding, type FineTier, type SafetyFine, type SafetyPolicy } from './safetyPay.js';
import type { SheetWriteBack } from './writeback.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const FERRY_HOURS = 48;
/** What is suggested to the manager as the time to land by, from the moment of approval. */
export const FERRY_WINDOW_MS = FERRY_HOURS * HOUR;
/** The furthest ahead a manager may set the time to land by. */
export const FERRY_MAX_DAYS = 30;
export const FERRY_MAX_MS = FERRY_MAX_DAYS * DAY;
/** A flight a little either side (a clock a little out) still counts, as for a scheduled one. */
export const FERRY_GRACE_MS = HOUR;
/** A flight that still cannot be confirmed this long after the deadline is left to a manager. */
const GIVE_UP_MS = 3 * DAY;
/** One read of the logbooks serves every ferry looked at within this long. */
const BOOKS_KEPT_MS = 3 * 60_000;

const kvTab = (panelId: number) => `ferry.tab.${panelId}`;

/** A refusal in words a pilot can act on. */
export class FerryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FerryError';
  }
}

export type FerrySheetWriter = Pick<SheetWriteBack, 'enabledFor' | 'ferryTab' | 'addFerry' | 'clearFerry' | 'completeFerry' | 'readFerries' | 'claimFerry' | 'giveBackFerry' | 'clearOpenFerry' | 'changeOpenFerryRoute' | 'changeFerryRoute'>;

/**
 * `decidedBy` of a ferry a pilot took from an OPEN row of the tab: no manager approved it, because a manager put it there. Such a ferry is given
 * back to the tab as OPEN, not taken off it, when it is dropped, removed or lapses, unless the row's time limit has passed.
 */
export const FERRY_FROM_SHEET = 'sheet';
export const isFromSheet = (f: Pick<Ferry, 'decidedBy'>): boolean => f.decidedBy === FERRY_FROM_SHEET;

/** A ferry flight a manager put on the Ferry Flights tab with OPEN where the pilot's name goes: any pilot may take it. */
export interface OpenFerry {
  /** The tab's own row number. */
  row: number;
  dep: string;
  arr: string;
  /** What the row says of the aircraft, if anything. */
  aircraft: string | null;
  tail: string | null;
  /** The distance the row gives, in nautical miles. */
  nm: number | null;
  /** The time it has to be landed by (the row's Land By), or null when the row gives none: then the pilot has 48 hours from taking it. */
  landBy: number | null;
  /** Its time limit has passed, so it is no longer offered to pilots. */
  lapsed: boolean;
}

export interface FerryAircraft {
  serial: number;
  /** The tail number (registration), or the serial where Aeroconomy gives no registration. */
  tail: string;
  type: string;
}

export type FlownAboard = ReadonlyMap<number, { serial: number; type: string | null; registration: string | null }>;

export interface FerryDeps {
  store: Store;
  writeback: FerrySheetWriter | null;
  airports: Pick<AirportDirectory, 'coords'>;
  /** The airline's aircraft, owned and leased; null when there is nothing to read them with. */
  aircraft: ((panel: Panel) => Promise<AeroAircraft[] | null>) | null;
  /** Which of the airline's aircraft flew each flight in their logbooks. */
  logbooks: ((panel: Panel) => Promise<FlownAboard | null>) | null;
  /** FsHub's distance and landing rate of a flight; null when it could not be asked just now. */
  facts: ((panel: Panel, flightId: number) => Promise<FlightFacts | null>) | null;
  /** A direct message to a pilot. */
  tell: (discordId: string, content: string) => Promise<boolean>;
  /** Something the airline's managers should look at. */
  toManagers: (panel: Panel, content: string) => Promise<void>;
  now?: () => number;
  logger?: Logger;
}

const money = (n: number) => `$${n.toLocaleString('en-US')}`;
export const ferryRoute = (f: Pick<Ferry, 'dep' | 'arr'>): string => `${f.dep} → ${f.arr}`;
export const ferryAircraftText = (f: Pick<Ferry, 'aircraft' | 'tail'>): string => (f.tail ? `${f.aircraft} ${f.tail}` : f.aircraft);
/** `12/1/2026`: the day as the airline's sheet writes dates. */
const sheetDate = (t: number) => `${new Date(t).getUTCMonth() + 1}/${new Date(t).getUTCDate()}/${new Date(t).getUTCFullYear()}`;
const matchOf = (f: Ferry) => ({ pilot: f.pilotName, route: routeKey(`${f.dep}-${f.arr}`), aircraft: f.aircraft, tail: f.tail });

/**
 * A flown ferry's pay. It earns nothing, so it is paid as a flight that lost money is, by its distance; where safety pay was on when it landed, a hard
 * landing cuts that. `normal` is what it would have paid without the cut. Or why it cannot be worked out.
 */
export function ferryPay(
  panel: Panel,
  policy: SafetyPolicy | null,
  flown: { landedAt: number; type: string | null; landingRate: number | null; nm: number | null },
): { amount: number; normal: number; fine: SafetyFine | null } | { problem: 'no-distance' | 'no-rate' } {
  if (flown.nm === null) return { problem: 'no-distance' };
  let fine: SafetyFine | null = null;
  if (policy && flown.landedAt >= policy.since) {
    const read = readLanding(flown.landingRate, limitsFor(policy, flown.type));
    if (read.kind !== 'ok') return { problem: 'no-rate' };
    fine = fineFor(read, flown.landedAt, policy, flown.type);
  }
  const normal = pilotPay(-1, flown.nm, null, panel.payShare, panel.payMinimum);
  const worked = pilotPay(-1, flown.nm, fine, panel.payShare, panel.payMinimum);
  return normal && worked ? { amount: worked.amount, normal: normal.amount, fine } : { problem: 'no-distance' };
}

/** A Safety Deductions cell of the Ferry Flights tab that can be written beside a pay already there. */
export interface FerryDeductionFill {
  ferryId: number;
  /** The row, with the pilot, route and day it had when this was worked out: all are checked again when it is written. */
  row: number;
  pilot: string;
  /** `EGLL-LSZH`. */
  route: string;
  /** Midnight (Zulu) of the row's day. */
  day: number;
  /** The Pilot Pay the row has: exactly what the cut gives. */
  pay: number;
  normal: number;
  deduction: number;
  tier: FineTier;
  fpm: number;
}

/** What a look for deductions missing from finished ferries found; the counts mean what they do for scheduled flights. */
export interface FerryDeductions {
  gid: string | null;
  /** Finished ferries whose row was found. */
  matched: number;
  fills: FerryDeductionFill[];
  already: number;
  uncut: number;
  paidInFull: number;
  differs: number;
  unpaid: number;
  noRate: number;
  /** Why no ferry could be looked at, or null. */
  problem: string | null;
}

export class FerryService {
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly books = new Map<number, { at: number; flights: Promise<FlownAboard | null> }>();
  /** One look for flown ferries at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  /** A pilot logging or taking a ferry, between the check for one already open and the sheet write landing: a second request of theirs in that
   *  gap must not slip past the same check twice (sent twice in a moment, say) and end up with two ferries logged for one request. */
  private readonly busy = new Set<string>();

  constructor(private readonly d: FerryDeps) {
    this.now = d.now ?? appNow;
    this.log = d.logger ?? silentLogger;
  }

  /** The `gid` of a panel's Ferry Flights tab, or null: no such tab, or the bot does not write to the sheet. Remembered for the pay list. */
  async ferryTab(panel: Panel): Promise<string | null> {
    if (!this.d.writeback?.enabledFor(panel)) return null;
    const gid = await this.d.writeback.ferryTab(panel);
    if (gid === null) this.d.store.deleteKv(kvTab(panel.id));
    else this.d.store.setKv(kvTab(panel.id), gid);
    return gid;
  }

  /** Why ferries can't be logged for a panel, or null when they can. */
  unavailable(panel: Panel): string | null {
    if (!this.d.facts) return 'the bot has no FsHub token';
    if (panel.fshubAirlineId === null) return 'the panel is not linked to its airline on FsHub';
    if (!panel.fshubConfirm) return "reading the airline's FsHub flights is switched off";
    if (!this.d.writeback?.enabledFor(panel)) return 'the bot does not write to its sheet';
    return null;
  }

  /** Of these airport codes, those the public airport list does not have. Empty when the list itself cannot be read. */
  async unknownAirports(codes: string[]): Promise<string[]> {
    const known = await this.d.airports.coords([...codes, 'EGLL']);
    if (!known.has('EGLL')) return [];
    return codes.filter((c) => !known.has(c.toUpperCase()));
  }

  /** The straight-line distance between two airports in nautical miles, or null when a position is not known. */
  async distance(dep: string, arr: string): Promise<number | null> {
    const known = await this.d.airports.coords([dep, arr]);
    const a = known.get(dep.toUpperCase());
    const b = known.get(arr.toUpperCase());
    return a && b ? Math.round(greatCircleNm(a, b)) : null;
  }

  /**
   * The airline's aircraft of this type that Aeroconomy shows at the airport (`here`): of the very type, or failing that of a type FsHub counts as
   * the same (but never a B738 for a B38M, or the other way round). `inFleet` says whether the airline has any such aircraft at all. Null when the fleet could not be read.
   */
  async aircraftAt(panel: Panel, type: string, airport: string): Promise<{ here: FerryAircraft[]; inFleet: boolean } | null> {
    if (!this.d.aircraft) return null;
    let fleet: AeroAircraft[] | null;
    try {
      fleet = await this.d.aircraft(panel);
    } catch (e) {
      this.log.warn(`Could not read the aircraft of ${panel.airlineName}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    if (!fleet) return null;
    const want = type.toUpperCase();
    const such = fleet.filter((a) => a.type !== null && (a.type.toUpperCase() === want || canUse(want, a.type)));
    const here = such.filter((a) => a.airport === airport.toUpperCase());
    const exact = here.filter((a) => a.type!.toUpperCase() === want);
    const pool = exact.length > 0 ? exact : here;
    return { inFleet: such.length > 0, here: pool.map((a) => ({ serial: a.serial, tail: (a.registration ?? '').trim().toUpperCase() || `#${a.serial}`, type: a.type!.toUpperCase() })).sort((a, b) => a.tail.localeCompare(b.tail)) };
  }

  /**
   * The aircraft of the airline that this tail number is (its type and Aeroconomy serial), wherever it is now. Null when the fleet could not be read or
   * has no such registration.
   */
  async aircraftNamed(panel: Panel, tail: string): Promise<FerryAircraft | null> {
    if (!this.d.aircraft) return null;
    let fleet: AeroAircraft[] | null;
    try {
      fleet = await this.d.aircraft(panel);
    } catch (e) {
      this.log.warn(`Could not read the aircraft of ${panel.airlineName}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    const bare = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const found = (fleet ?? []).find((a) => a.type !== null && a.registration !== null && bare(a.registration) === bare(tail));
    return found ? { serial: found.serial, tail: (found.registration ?? '').trim().toUpperCase(), type: found.type!.toUpperCase() } : null;
  }

  /**
   * The ferry flights a manager has left open on the tab (OPEN where the pilot's name goes; `add ferry` writes them): a direct flight between two airports,
   * not yet flown, and with time left on its limit when it has one. Null when the tab can't be read just now, in which case a pilot is simply asked for a
   * ferry of their own.
   */
  async openFerries(panel: Panel, includeLapsed = false): Promise<OpenFerry[] | null> {
    try {
      const gid = await this.ferryTab(panel);
      if (gid === null) return null;
      const sheet = await this.d.writeback!.readFerries(panel, gid);
      const now = this.now();
      return sheet.rows.filter(isOpenFerry).flatMap((r) => {
        const legs = /^([A-Z]{4})-([A-Z]{4})$/.exec(r.route);
        if (!legs || legs[1] === legs[2]) return [];
        const landBy = parseLandBy(r.landBy);
        const lapsed = landBy !== null && landBy <= now;
        if (lapsed && !includeLapsed) return [];
        const nm = Number(r.distance.replace(/nm|[,\s]/gi, ''));
        return [{ row: r.row, dep: legs[1] as string, arr: legs[2] as string, aircraft: r.aircraft || null, tail: r.tail || null, nm: Number.isFinite(nm) && nm > 0 ? nm : null, landBy, lapsed }];
      });
    } catch (e) {
      this.log.warn(`Could not look for open ferry flights of ${panel.airlineName}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** A manager removes an open ferry nobody has taken: its row is emptied. Refused, in words, when a pilot has taken it or its row has gone. */
  async removeOpen(panel: Panel, open: Pick<OpenFerry, 'row' | 'dep' | 'arr'>): Promise<void> {
    const gid = await this.ferryTab(panel);
    if (gid === null) throw new FerryError("Your airline's sheet has no **Ferry Flights** tab I can write to.");
    let result: 'cleared' | 'taken' | 'gone';
    try {
      result = await this.d.writeback!.clearOpenFerry(panel, gid, { row: open.row, route: `${open.dep}-${open.arr}` });
    } catch (e) {
      throw new FerryError(`I couldn't change the sheet (${e instanceof Error ? e.message : 'something went wrong'}). Nothing was changed.`);
    }
    if (result === 'taken') throw new FerryError('A pilot has taken that one in the meantime. Open the list again.');
    if (result === 'gone') throw new FerryError('That row is no longer on the tab. Open the list again.');
  }

  /** A manager gives an open ferry a new route. */
  async changeOpenRoute(panel: Panel, open: Pick<OpenFerry, 'row' | 'dep' | 'arr'>, dep: string, arr: string): Promise<void> {
    if (dep === arr) throw new FerryError('The destination has to be a different airport.');
    const gid = await this.ferryTab(panel);
    if (gid === null) throw new FerryError("Your airline's sheet has no **Ferry Flights** tab I can write to.");
    const [oldNm, newNm] = await Promise.all([this.distance(open.dep, open.arr).catch(() => null), this.distance(dep, arr).catch(() => null)]);
    let result: 'changed' | 'taken' | 'gone';
    try {
      result = await this.d.writeback!.changeOpenFerryRoute(panel, gid, { row: open.row, route: `${open.dep}-${open.arr}`, to: `${dep}-${arr}`, oldNm, newNm });
    } catch (e) {
      throw new FerryError(`I couldn't change the sheet (${e instanceof Error ? e.message : 'something went wrong'}). Nothing was changed.`);
    }
    if (result === 'taken') throw new FerryError('A pilot has taken that one in the meantime. Open the list again.');
    if (result === 'gone') throw new FerryError('That row is no longer on the tab. Open the list again.');
  }

  /** A manager gives a pilot's ferry (approved, or taken from the sheet) a new route: its row and the record both change, and its time limit stays. */
  async changeRoute(ferry: Ferry, dep: string, arr: string): Promise<Ferry> {
    if (ferry.status !== 'approved') throw new FerryError('Only a ferry that is approved or taken can have its route changed.');
    if (dep === arr) throw new FerryError('The destination has to be a different airport.');
    const panel = this.d.store.getPanel(ferry.panelId);
    const gid = panel ? await this.ferryTab(panel) : null;
    if (!panel || gid === null) throw new FerryError("Your airline's sheet has no **Ferry Flights** tab I can write to.");
    const [oldNm, newNm] = await Promise.all([this.distance(ferry.dep, ferry.arr).catch(() => null), this.distance(dep, arr).catch(() => null)]);
    let changed: boolean;
    try {
      changed = await this.d.writeback!.changeFerryRoute(panel, gid, matchOf(ferry), `${dep}-${arr}`, oldNm, newNm);
    } catch (e) {
      throw new FerryError(`I couldn't change the sheet (${e instanceof Error ? e.message : 'something went wrong'}). Nothing was changed.`);
    }
    if (!changed) throw new FerryError("Its row is not on the Ferry Flights tab any more (somebody has changed or removed it), so nothing was changed.");
    this.d.store.updateFerry(ferry.id, { dep, arr }, 'approved');
    return this.d.store.getFerry(ferry.id) as Ferry;
  }

  /**
   * A manager adds a ferry flight for any pilot to take: a row with OPEN where the pilot's name goes, the route, the aircraft, the straight-line distance and
   * the time it has to be landed by (`until`, in the row's Land By cell, which the bot adds to the tab when it has none).
   */
  async addOpen(panel: Panel, entry: { dep: string; arr: string; aircraft: string; tail: string | null; until: number }): Promise<{ row: number; nm: number | null }> {
    const now = this.now();
    if (entry.until <= now) throw new FerryError('That time has already passed.');
    if (entry.until > now + FERRY_MAX_MS) throw new FerryError(`That is more than ${FERRY_MAX_DAYS} days away.`);
    const gid = await this.ferryTab(panel);
    if (gid === null) throw new FerryError("Your airline's sheet has no **Ferry Flights** tab I can write to.");
    const nm = await this.distance(entry.dep, entry.arr).catch(() => null);
    try {
      const { row } = await this.d.writeback!.addFerry(panel, gid, { pilot: OPEN_MARK, route: `${entry.dep}-${entry.arr}`, aircraft: entry.aircraft, tail: entry.tail, nm, landBy: entry.until });
      return { row, nm };
    } catch (e) {
      throw new FerryError(`I couldn't write it into the sheet (${e instanceof Error ? e.message : 'something went wrong'}), so nothing was added. Please try again.`);
    }
  }

  /**
   * A pilot takes a ferry flight a manager left open: their name goes on its row in place of OPEN, and it is theirs to fly at once (a manager put it there,
   * so nobody is asked), until the time the row gives, or for 48 hours when it gives none. Refused when somebody else got there first.
   */
  async claim(panel: Panel, entry: { discordId: string; username: string; fshubId: number; pilotName: string; open: OpenFerry; aircraft: string; tail: string | null; serial: number | null }): Promise<Ferry> {
    return this.onePilotAtATime(entry.discordId, async () => {
      const { open } = entry;
      const blocked = await this.blockedBy(panel, entry.discordId, open.dep, open.arr, entry.tail, entry.serial);
      if (blocked) throw new FerryError(blocked);
      const gid = await this.ferryTab(panel);
      if (gid === null) throw new FerryError("Your airline's sheet has no **Ferry Flights** tab I can write to.");
      const now = this.now();
      const deadline = open.landBy ?? now + FERRY_WINDOW_MS;
      if (deadline <= now) throw new FerryError("That ferry's time has already run out, so it can't be flown. Send `ferry` to see what is still open.");
      const ferry = this.d.store.createFerry({ panelId: panel.id, discordId: entry.discordId, username: entry.username, fshubId: entry.fshubId, pilotName: entry.pilotName, dep: open.dep, arr: open.arr, aircraft: entry.aircraft, tail: entry.tail, serial: entry.serial, requestedAt: now });
      let outcome: 'claimed' | 'taken' | 'gone';
      try {
        outcome = await this.d.writeback!.claimFerry(panel, gid, { row: open.row, route: `${open.dep}-${open.arr}`, pilot: ferry.pilotName, pilotId: ferry.fshubId });
      } catch (e) {
        this.d.store.deleteFerry(ferry.id);
        throw new FerryError(`I couldn't write your name on the sheet (${e instanceof Error ? e.message : 'something went wrong'}), so nothing was changed. Please try again.`);
      }
      if (outcome !== 'claimed') {
        this.d.store.deleteFerry(ferry.id);
        throw new FerryError(outcome === 'taken' ? 'Somebody else has just taken that one. Send `ferry` to see what is still open.' : 'That ferry is no longer on the sheet. Send `ferry` to see what is open.');
      }
      this.d.store.updateFerry(ferry.id, { status: 'approved', decidedAt: now, decidedBy: FERRY_FROM_SHEET, deadline }, 'pending');
      return this.d.store.getFerry(ferry.id) as Ferry;
    });
  }

  /**
   * A ferry on record whose row is no longer on the tab (a manager deleted it, or wrote OPEN over it, by hand) can never be flown, so it is let go: marked
   * cancelled, so it stops blocking a pilot or an aircraft. True when it was let go; false when its row is there, or the tab can't be read just now.
   */
  private async letGoIfGone(panel: Panel, ferry: Ferry): Promise<boolean> {
    try {
      const gid = await this.ferryTab(panel);
      if (gid === null) return false;
      const sheet = await this.d.writeback!.readFerries(panel, gid);
      if (matchingRows(sheet, matchOf(ferry)).some((r) => !r.done)) return false;
      const gone = this.d.store.updateFerry(ferry.id, { status: 'cancelled', decidedAt: this.now(), decidedBy: 'gone' }, ferry.status === 'approved' ? 'approved' : 'pending');
      if (gone) this.log.info(`Let go of ferry ${ferry.id} of ${panel.airlineName}: its row is no longer on the Ferry Flights tab`);
      return gone;
    } catch (e) {
      this.log.warn(`Could not look for the row of ferry ${ferry.id}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** The reason a pilot may not take or ask for a ferry on this route in this aircraft right now, or null. Ferries whose rows have gone from the tab don't count. */
  private async blockedBy(panel: Panel, discordId: string, dep: string, arr: string, tail: string | null, serial: number | null): Promise<string | null> {
    const same = this.openOn(panel.id, discordId, dep, arr);
    if (same && !(await this.letGoIfGone(panel, same))) return `You already have a ferry open from ${dep} to ${arr}. Send \`ferry cancel ${dep}-${arr}\` first.`;
    const held = serial === null ? undefined : this.d.store.listFerries(panel.id, ['pending', 'approved']).find((f) => f.serial === serial);
    if (held && !(await this.letGoIfGone(panel, held))) return `${tail} already has a ferry waiting. It has to be flown or cancelled first.`;
    return null;
  }

  /** A ferry of this pilot on this route that is still open. */
  openOn(panelId: number, discordId: string, dep: string, arr: string): Ferry | undefined {
    return this.d.store.listFerriesOf(discordId, ['pending', 'approved']).find((f) => f.panelId === panelId && f.dep === dep && f.arr === arr);
  }

  /** Log a ferry: on record and on the sheet, waiting for a manager. */
  async create(panel: Panel, entry: { discordId: string; username: string; fshubId: number; pilotName: string; dep: string; arr: string; aircraft: string; tail: string | null; serial: number | null }): Promise<Ferry> {
    return this.onePilotAtATime(entry.discordId, async () => {
      const blocked = await this.blockedBy(panel, entry.discordId, entry.dep, entry.arr, entry.tail, entry.serial);
      if (blocked) throw new FerryError(blocked);
      const gid = await this.ferryTab(panel);
      if (gid === null) throw new FerryError("Your airline's sheet has no **Ferry Flights** tab I can write to.");
      const nm = await this.distance(entry.dep, entry.arr).catch(() => null);
      const ferry = this.d.store.createFerry({ ...entry, panelId: panel.id, requestedAt: this.now() });
      try {
        // The day it was asked for and the straight-line distance go in at once; both are put right once it is flown.
        await this.d.writeback!.addFerry(panel, gid, { pilot: ferry.pilotName, pilotId: ferry.fshubId, route: `${ferry.dep}-${ferry.arr}`, aircraft: ferry.aircraft, tail: ferry.tail, date: sheetDate(ferry.requestedAt), nm });
      } catch (e) {
        this.d.store.deleteFerry(ferry.id);
        throw new FerryError(`I couldn't write your ferry into the sheet (${e instanceof Error ? e.message : 'something went wrong'}), so nothing was logged. Please try again.`);
      }
      return ferry;
    });
  }

  /**
   * Only one `create` or `claim` of this pilot's at a time: both check for a ferry already open (or an aircraft already taken) before writing
   * one, and two requests sent in the same moment could both pass that check before either has written theirs, logging the same ferry twice.
   */
  private async onePilotAtATime<T>(discordId: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(discordId)) throw new FerryError("I'm still working on your last ferry request. Please wait a moment and try again.");
    this.busy.add(discordId);
    try {
      return await fn();
    } finally {
      this.busy.delete(discordId);
    }
  }

  /**
   * Take an open ferry's row off the tab, or, for one taken from an OPEN row, put OPEN back where the pilot's name was (the row is emptied instead once its
   * time limit has passed). Says which it did. The managers are told if it can't be done.
   */
  private async clearRow(ferry: Ferry): Promise<'reopened' | 'cleared'> {
    const reopen = isFromSheet(ferry);
    const panel = this.d.store.getPanel(ferry.panelId);
    if (!panel) return 'cleared';
    let why = 'its row is not there';
    try {
      const gid = await this.ferryTab(panel);
      const writer = this.d.writeback!;
      if (gid === null) why = 'I could not find the tab';
      else if (reopen) {
        const result = await writer.giveBackFerry(panel, gid, matchOf(ferry));
        if (result !== 'missing') return result;
      } else if (await writer.clearFerry(panel, gid, matchOf(ferry))) return 'cleared';
    } catch (e) {
      why = e instanceof Error ? e.message : 'something went wrong';
    }
    await this.d.toManagers(
      panel,
      reopen
        ? `⚠️ I couldn't put ${ferry.pilotName}'s ferry ${ferryRoute(ferry)} back to OPEN on the **Ferry Flights** tab (${why}). Please check the tab.`
        : `⚠️ I couldn't remove ${ferry.pilotName}'s ferry ${ferryRoute(ferry)} from the **Ferry Flights** tab (${why}). Please check the tab.`,
    );
    return reopen ? 'reopened' : 'cleared';
  }

  /**
   * A ferry that has not been flown is dropped: by the pilot, or (`by` is the manager's Discord ID) removed by management. Says whether its row went back to
   * OPEN or was emptied, and false when it is no longer open.
   */
  async cancel(ferry: Ferry, by?: string): Promise<false | 'reopened' | 'cleared'> {
    const patch = { status: 'cancelled' as const, decidedAt: this.now(), ...(by ? { decidedBy: by } : {}) };
    const done = this.d.store.updateFerry(ferry.id, patch, 'pending') || this.d.store.updateFerry(ferry.id, patch, 'approved');
    return done ? this.clearRow(ferry) : false;
  }

  /** A manager allows a waiting ferry, to be landed by `until` (48 hours on, when none is given). Null when it is no longer waiting. */
  approve(ferryId: number, by: string, until?: number): Ferry | null {
    const now = this.now();
    const deadline = until ?? now + FERRY_WINDOW_MS;
    if (deadline <= now) throw new FerryError('That time has already passed.');
    if (deadline > now + FERRY_MAX_MS) throw new FerryError(`That is more than ${FERRY_MAX_DAYS} days away.`);
    if (!this.d.store.updateFerry(ferryId, { status: 'approved', decidedAt: now, decidedBy: by, deadline }, 'pending')) return null;
    return this.d.store.getFerry(ferryId);
  }

  /** A manager refuses a waiting ferry: its row comes off the sheet. Null when it is no longer waiting. */
  async deny(ferryId: number, by: string): Promise<Ferry | null> {
    if (!this.d.store.updateFerry(ferryId, { status: 'denied', decidedAt: this.now(), decidedBy: by }, 'pending')) return null;
    const ferry = this.d.store.getFerry(ferryId) as Ferry;
    await this.clearRow(ferry);
    return ferry;
  }

  /**
   * The Safety Deductions missing from ferries already flown, for **Add missing deductions** (`/setup profit action:deductions`): a ferry whose cell is
   * empty and whose Pilot Pay is exactly what the cut gives, worked out afresh from the flight as it was recorded and the airline's settings now. Reads
   * only, and never throws. Null when there is nothing to look at: safety pay off, or no finished ferry.
   */
  async missingDeductions(panel: Panel): Promise<FerryDeductions | null> {
    const policy = this.d.store.safetyPolicy(panel);
    const finished = this.d.store.listFerries(panel.id, ['completed']);
    if (!policy || finished.length === 0 || !this.d.writeback?.enabledFor(panel)) return null;
    const out: FerryDeductions = { gid: null, matched: 0, fills: [], already: 0, uncut: 0, paidInFull: 0, differs: 0, unpaid: 0, noRate: 0, problem: null };
    let sheet: FerrySheet;
    try {
      out.gid = await this.ferryTab(panel);
      if (out.gid === null) return { ...out, problem: 'The sheet has no Ferry Flights tab, so no ferry flight was looked at.' };
      sheet = await this.d.writeback.readFerries(panel, out.gid);
    } catch (e) {
      return { ...out, problem: `I couldn't read the Ferry Flights tab, so no ferry flight was looked at: ${e instanceof Error ? e.message : 'something went wrong'}` };
    }
    const missing = sheet.cols.pay < 0 ? 'Pilot Pay' : sheet.cols.deduction < 0 ? 'Safety Deductions' : null;
    if (missing) return { ...out, problem: `The Ferry Flights tab has no ${missing} column, so no ferry flight was looked at. Add one (headed **${missing}**) and run this again.` };

    const used = new Set<number>();
    const payIn = (r: FerryRow) => (isUnsetPay(r.pay) ? 0 : parseMoney(r.pay));
    for (const ferry of finished) {
      const landedAt = ferry.flownAt;
      if (landedAt === null) continue;
      const date = new Date(landedAt);
      const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
      const rows = matchingRows(sheet, { ...matchOf(ferry), day }).filter((r) => r.done && !used.has(r.row));
      if (rows.length === 0) continue;
      const nm = ferry.distanceNm;
      const worked = ferryPay(panel, policy, { landedAt, type: ferry.flownType, landingRate: ferry.landingRate, nm });
      // Where two rows look alike (the same flight flown twice in a day), this one is the row with its pay, then the row with its distance.
      const fit = (r: FerryRow) => (!('problem' in worked) && payIn(r) === worked.amount ? 2 : 0) + (nm !== null && Number(r.distance.replace(/,/g, '')) === Math.round(nm) ? 1 : 0);
      const row = [...rows].sort((a, b) => fit(b) - fit(a) || a.row - b.row)[0] as FerryRow;
      used.add(row.row);
      out.matched++;
      if (!isUnsetPay(row.deduction)) out.already++;
      else if (landedAt < policy.since) out.uncut++;
      else if ('problem' in worked) out.noRate++;
      else if (!worked.fine) out.uncut++;
      else {
        const taken = worked.normal - worked.amount;
        const sheetPay = payIn(row);
        if (sheetPay === worked.amount) {
          if (taken > 0) out.fills.push({ ferryId: ferry.id, row: row.row, pilot: row.pilot, route: row.route, day, pay: worked.amount, normal: worked.normal, deduction: taken, tier: worked.fine.tier, fpm: worked.fine.fpm });
          else out.uncut++;
        } else if (sheetPay === 0) out.unpaid++;
        else if (sheetPay === worked.normal) out.paidInFull++;
        else out.differs++;
      }
    }
    out.fills.sort((a, b) => a.row - b.row);
    return out;
  }

  /** One pass over every panel's approved ferries. Never throws. Resolves to whether any panel had an approved ferry to check. */
  run(): Promise<boolean> {
    const mine = this.turn.then(async () => {
      let did = false;
      for (const panel of this.d.store.listAllPanels()) {
        try {
          if (await this.check(panel)) did = true;
        } catch (e) {
          this.log.warn(`Checking the ferry flights of ${panel.airlineName} failed`, e);
        }
      }
      return did;
    });
    this.turn = mine.then(
      () => undefined,
      () => undefined,
    );
    return mine;
  }

  private aboard(panel: Panel): Promise<FlownAboard | null> {
    const now = this.now();
    let kept = this.books.get(panel.id);
    if (!kept || since(kept.at, now) >= BOOKS_KEPT_MS) {
      const read = this.d.logbooks;
      const flights = read
        ? (async () => read(panel))().catch((e: unknown) => {
            this.log.warn(`Could not read the aircraft logbooks of ${panel.airlineName}: ${e instanceof Error ? e.message : String(e)}`);
            return null;
          })
        : Promise.resolve(null);
      kept = { at: now, flights };
      this.books.set(panel.id, kept);
    }
    return kept.flights;
  }

  /** Tell the pilot and the managers of something once. Everything already told is kept: two flights with something wrong must not take turns. */
  private async note(panel: Panel, ferry: Ferry, about: string, text: string): Promise<void> {
    const told = (this.d.store.getFerry(ferry.id)?.noted ?? '').split(' ').filter(Boolean);
    if (told.includes(about)) return;
    this.d.store.updateFerry(ferry.id, { noted: [...told, about].join(' ') });
    await this.d.tell(ferry.discordId, `⚠️ Your ferry ${ferryRoute(ferry)}: ${text}`).catch(() => false);
    await this.d.toManagers(panel, `⚠️ ${ferry.pilotName}'s ferry ${ferryRoute(ferry)} (${ferryAircraftText(ferry)}): ${text}`);
  }

  /** Whether this panel had at least one approved ferry to check, as opposed to none at all right now. */
  private async check(panel: Panel): Promise<boolean> {
    const approved = this.d.store.listFerries(panel.id, ['approved']);
    if (approved.length === 0) return false;
    const now = this.now();
    const used = new Set<number>([...this.d.store.listFshubUsed(panel.id).keys(), ...this.d.store.ferryFlightIds(panel.id)]);
    for (const ferry of approved) {
      const deadline = ferry.deadline ?? ferry.requestedAt + FERRY_WINDOW_MS;
      const flown = this.d.store
        .listFshubFlights(panel.id, ferry.dep, ferry.arr, ferry.requestedAt, deadline + FERRY_GRACE_MS)
        .filter((f) => f.pilotId === ferry.fshubId && !used.has(f.flightId) && (f.departedAt === null || f.departedAt >= ferry.requestedAt - FERRY_GRACE_MS) && sameAircraft(ferry.aircraft, f.aircraftIcao) === true);
      let waiting = false;
      let completed = false;
      for (const f of flown) {
        const books = await this.aboard(panel);
        const entry = books?.get(f.flightId);
        if (!entry) {
          if (!books || since(f.arrivedAt, now) < LOGBOOK_WAIT_MS) waiting = true;
          else await this.note(panel, ferry, `logbook:${f.flightId}`, `FsHub shows flight #${f.flightId}, but it is not in the logbook of any of the airline's aircraft, so I haven't counted it.`);
          continue;
        }
        if (ferry.serial !== null && entry.serial !== ferry.serial) {
          await this.note(panel, ferry, `tail:${f.flightId}`, `flight #${f.flightId} was flown in ${entry.registration ?? `aircraft #${entry.serial}`}, not ${ferry.tail}, so I haven't counted it.`);
          continue;
        }
        if (await this.complete(panel, ferry, f, entry)) {
          used.add(f.flightId);
          completed = true;
          break;
        }
        waiting = true;
      }
      if (completed) continue;
      // "Not flown" is only said once FsHub's flights have been read, successfully, after the window closed.
      const read = panel.fshubConfirm && panel.fshubFlightsNote === null && panel.fshubFlightsAt !== null && panel.fshubFlightsAt > deadline + FERRY_GRACE_MS;
      if (!waiting && read && now > deadline + FERRY_GRACE_MS) {
        if (this.d.store.updateFerry(ferry.id, { status: 'expired' }, 'approved')) {
          const outcome = await this.clearRow(ferry);
          await this.d.tell(ferry.discordId, `⌛ Your ferry ${ferryRoute(ferry)} was not flown by <t:${Math.floor(deadline / 1000)}:F>, ${outcome === 'reopened' ? 'so you no longer have it: it is OPEN on the sheet again. Send `ferry` to see what is open.' : 'so it has been dropped and taken off the sheet. Send `ferry` to ask again.'}`).catch(() => false);
        }
      } else if ((waiting || !read) && now > deadline + GIVE_UP_MS) {
        if (this.d.store.updateFerry(ferry.id, { status: 'expired' }, 'approved')) {
          await this.d.toManagers(panel, `⚠️ I couldn't confirm ${ferry.pilotName}'s ferry ${ferryRoute(ferry)} (${ferryAircraftText(ferry)}) from FsHub, the logbooks or the sheet. Its row is still on the **Ferry Flights** tab: please check it and fill it in by hand.`);
        }
      }
    }
    return true;
  }

  /** Fill in a flown ferry. False when it has to be tried again (FsHub or the sheet could not be reached). */
  private async complete(panel: Panel, ferry: Ferry, f: FlownFlight, entry: { serial: number; registration: string | null }): Promise<boolean> {
    const facts = this.d.facts ? await this.d.facts(panel, f.flightId).catch(() => null) : null;
    if (!facts) return false;
    const nm = facts.distanceNm;
    const landingRate = f.landingRate ?? facts.landingRate;
    const worked = ferryPay(panel, this.d.store.safetyPolicy(panel), { landedAt: f.arrivedAt, type: f.aircraftIcao, landingRate, nm });
    const pay = 'problem' in worked ? null : worked.amount;
    const cut = 'problem' in worked ? 0 : worked.normal - worked.amount;
    const unpaid = !('problem' in worked) ? null : worked.problem === 'no-distance' ? 'FsHub gave no distance for it' : 'safety pay is on and FsHub gave no landing rate I can trust';
    // What the hard landing took off, for the Safety Deductions column, where the airline has that written down.
    const deduction = panel.safetyDeductions && cut > 0 ? cut : null;
    let written: { row: number } | null;
    try {
      const gid = await this.ferryTab(panel);
      if (gid === null) return false;
      // What the bot wrote when it logged the ferry may be put right now: the day it was asked for and the straight-line distance. A ferry taken from an OPEN
      // row has no day of the bot's, and a distance only where `add ferry` wrote it (a distance a manager typed is left as it is).
      const logged = { date: isFromSheet(ferry) ? '' : sheetDate(ferry.requestedAt), nm: await this.distance(ferry.dep, ferry.arr).catch(() => null) };
      written = await this.d.writeback!.completeFerry(panel, gid, matchOf(ferry), { pilotId: ferry.fshubId, date: sheetDate(f.arrivedAt), nm, pay, deduction, logged });
    } catch (e) {
      this.log.warn(`Could not fill in a flown ferry of ${panel.airlineName}; it is tried again: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    const completed = this.d.store.updateFerry(ferry.id, { status: 'completed', flightId: f.flightId, completedAt: this.now(), flownAt: f.arrivedAt, flownType: f.aircraftIcao, landingRate, distanceNm: nm, serial: ferry.serial ?? entry.serial, tail: ferry.tail ?? entry.registration }, 'approved');
    const distance = nm === null ? '' : `: ${Math.round(nm).toLocaleString('en-US')} nm`;
    const paid = pay === null ? 'Your managers will fill in the pay.' : `Pay: **${money(pay)}**${cut > 0 ? ' (cut for a hard landing)' : ''}.`;
    if (!completed) {
      // It was cancelled (or denied) while this was being worked out: left as cancelled rather than overwritten, but the sheet write (or the lack of
      // one) already happened and still needs a manager's eyes, which the usual branches below give it. The pilot is not told it is "logged as
      // flown": by now the ferry itself says otherwise.
      this.log.info(`Ferry ${ferry.id} of ${panel.airlineName} was flown (FsHub flight ${f.flightId}), but it was no longer approved by the time I got to it (cancelled or denied meanwhile); left as is`);
    } else {
      this.log.info(`Completed ferry ${ferry.id} of ${panel.airlineName} from FsHub flight ${f.flightId}`);
      await this.d.tell(ferry.discordId, `✅ Your ferry ${ferryRoute(ferry)} is logged as flown${distance}. ${paid}`).catch(() => false);
    }
    if (!written) await this.d.toManagers(panel, `⚠️ ${ferry.pilotName} flew the ferry ${ferryRoute(ferry)} (${ferryAircraftText(ferry)}), but its row is no longer on the **Ferry Flights** tab. Please add it by hand${pay === null ? '' : `: pay ${money(pay)}`}.`);
    else if (unpaid) await this.d.toManagers(panel, `⚠️ ${ferry.pilotName}'s ferry ${ferryRoute(ferry)} is ticked on the **Ferry Flights** tab, but I left the pay blank because ${unpaid}. Please fill it in.`);
    else if (!completed) await this.d.toManagers(panel, `⚠️ ${ferry.pilotName} flew the ferry ${ferryRoute(ferry)} (${ferryAircraftText(ferry)}) and the **Ferry Flights** tab has been filled in${pay === null ? '' : ` (pay ${money(pay)})`}, but it was cancelled or denied here before I could mark it flown. Please check it against what actually happened.`);
    return true;
  }
}

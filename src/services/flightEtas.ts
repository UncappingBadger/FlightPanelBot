import type { JobView, Panel, Store } from '../db/store.js';
import { isFlying, type AirlineFlight, type LiveFeed } from '../fshub/liveFeed.js';
import { normalizeFlightNumber } from '../jobs/types.js';
import { legHolderId, type SheetNameLookup } from './pilotNames.js';
import { silentLogger, type Logger } from '../util/log.js';
import { appNow, since } from '../util/clock.js';

/** When an airline's flight that is in the air is expected to land, as FsHub's live feed says. */
export interface FlightEta {
  panelId: number;
  jobId: number;
  /** The flight's ID on the panel (the one pilots type). */
  code: string;
  /** Which leg of the flight is being flown (1 for a flight of one leg). */
  legNo: number;
  legs: number;
  dep: string;
  arr: string;
  /** The callsign it is flying under. */
  callsign: string;
  /** The landing time the panel shows: it only moves when the estimate has moved by a few minutes, so the panel is not redrawn every minute. */
  etaAt: number;
  /** The newest estimate, for someone who asks. */
  liveEtaAt: number;
}

/** The feed is asked at most this often for one airline. */
const POLL_MS = 55_000;
/** An estimate is only moved on the panel when it has changed by this much... */
const MOVE_BY_MS = 3 * 60_000;
/** ...and at most this often (a flight coming in often gets its estimate nudged a minute at a time). */
const MOVE_EVERY_MS = 5 * 60_000;
/** A flight the feed stops showing for this many looks in a row is taken off. */
const MISSES_TO_DROP = 2;
/** What was read is not trusted after this long without a good read. */
const STALE_MS = 4 * 60_000;
/** The estimate the feed gives is believed within these bounds, in minutes. */
const MAX_ETA_MIN = 24 * 60;
/** A landing this far outside a flight's window still counts as that flight (people are early and late). */
const EARLY_MS = 3 * 3_600_000;
const LATE_MS = 6 * 3_600_000;

/**
 * The letters an airline's callsigns start with (`SKY` for `SKY290`), which is also what FsHub's live feed lists its flights under. A panel
 * has no setting for it; it is the airline's short name when the panel has one, otherwise the prefix of its flight IDs (`SKY-001`).
 */
export function callsignCode(panel: Pick<Panel, 'airlineAbbr' | 'prefix'>): string {
  return (panel.airlineAbbr?.trim() || panel.prefix).trim().toUpperCase();
}

/** The names a live flight goes by: its callsign, and the flight number of its plan (a pilot may fly under a callsign of their own and file the airline's number). */
/** Exported for services/airframeMonitor.ts, which needs an airline's own flights before `isOwnFlight` would count them (while still on the ground). */
export const namesOf = (f: AirlineFlight): string[] => [f.callsign, f.flightNo ?? null].filter((n): n is string => typeof n === 'string' && n !== '');

/** How close `lastSeenAt` and `lastMovedAt` have to be for `isMoving` to call that moving: a little slack beyond one poll cycle's
 *  worth of reporting jitter, not an exact match. */
export const MOVING_SLACK_MS = 2 * 60_000;

/** A reported groundspeed below this reads as stationary even when the `lastSeenAt`/`lastMovedAt` gap alone says "moving": FsHub
 *  can stamp `lastMovedAt` once, coincidentally, the moment it first has any position at all for a flight (nothing earlier to
 *  compare against yet), which then reads exactly like a flight that just started rolling for one whole slack window after -
 *  even though it is sitting dead still at the gate (confirmed live: WLF484, 0 kts, phase `awaiting_departure`, `lastMovedAt`
 *  fixed at the instant the feed first picked up its position, well before anyone touched the throttles). */
const MOVING_MIN_KTS = 2;

/**
 * Whether this flight's own reported position is changing right now, rather than sitting still while the feed merely keeps
 * seeing it: FsHub pairs a `lastSeenAt` (whenever it last had a position report at all) with a `lastMovedAt` (whenever that
 * position last actually changed) for exactly this - a parked aircraft's `lastSeenAt` keeps ticking forward every poll while
 * `lastMovedAt` stays stuck at whenever it last genuinely moved, so the gap between them grows while stationary and collapses
 * back to (near) zero the moment it starts rolling again. Used by `airframeMonitor.ts` and `departureWarnings.ts` as a second,
 * independent way to catch a flight starting to move from the gate, for when FsHub's own phase does not cleanly say so (see
 * `airframeMonitor.ts`'s `lastNames`, confirmed against the same WLF406 case this was written for). Null (not false) when
 * either timestamp is missing: nothing to say either way yet, the same as every other FsHub field that can simply not be there.
 * Corroborated against groundspeed (`MOVING_MIN_KTS`) when the feed has one, since the gap by itself cannot tell a flight
 * truly rolling apart from one merely caught within that first-position stamp's own slack window.
 */
export function isMoving(f: Pick<AirlineFlight, 'lastSeenAt' | 'lastMovedAt' | 'speedKts'>): boolean | null {
  if (f.lastSeenAt == null || f.lastMovedAt == null) return null;
  if (f.lastSeenAt - f.lastMovedAt > MOVING_SLACK_MS) return false;
  return f.speedKts == null || f.speedKts >= MOVING_MIN_KTS;
}

/**
 * Whether this live flight is one of the airline's own that the bot may follow. An airline's flights are flown under its own callsign (its
 * abbreviation and a number, like `SKY290`), or filed with its number as the plan's flight number, with a flight plan filed, and the aircraft
 * has to be in the air (see `isFlying`) with an estimate that is believable. Anything else a pilot of the airline is flying (another
 * callsign, no plan) is not one of its flights and is ignored.
 */
export function isOwnFlight(f: AirlineFlight, abbr: string): boolean {
  const code = abbr.trim().toUpperCase();
  if (!code || !namesOf(f).some((n) => n.startsWith(code) && /^\d/.test(n.slice(code.length)))) return false;
  if (!f.dep || !f.arr) return false;
  if (!isFlying(f.phase, f.onGround)) return false;
  return f.etaMinutes !== null && f.etaMinutes >= 0 && f.etaMinutes <= MAX_ETA_MIN;
}

interface Match {
  view: JobView;
  legNo: number;
}

/** What `legPilotId` needs from the store to settle a route tie-break by a sheet-named pilot: the account the name belongs to,
 *  and that account's own saved FsHub ID. */
export type LegPilotLookup = SheetNameLookup & Pick<Store, 'getPilotId'>;

/** The FsHub pilot ID a leg is confirmed for, for `matchFlight`'s own tie-break: a real Discord reservation's own `holder.fshubId`,
 *  or - when nobody has reserved the leg but the airline's own sheet names someone for it - whoever that name unambiguously
 *  resolves to (`pilotNames.ts`'s `legHolderId`) and their own saved FsHub ID, if they have one on file. Null when neither says
 *  anything usable: never a guess, same as `legHolderId` itself. `store` left out (as every caller before this tie-break existed
 *  did) means only an actual reservation counts, same as before. */
function legPilotId(store: LegPilotLookup | undefined, leg: Pick<JobView['legs'][number], 'holder' | 'sheetHolder'>): number | null {
  if (leg.holder) return leg.holder.fshubId;
  if (!store || !leg.sheetHolder) return null;
  const discordId = legHolderId(store, leg);
  return discordId ? store.getPilotId(discordId) : null;
}

/**
 * Which of a panel's open flights a live flight is: one with a leg between the same two airports as the flight plan. When several are,
 * the one whose number is the callsign wins, then the one whose landing window the landing falls in, and among those the one a pilot
 * who holds it (by FsHub ID) - or, failing that, whoever the airline's own sheet unambiguously names for it (`legPilotId`, when
 * `store` is given) - is flying. When that still leaves more than one, it is not guessed: null.
 */
export function matchFlight(f: AirlineFlight, views: JobView[], now: number, store?: LegPilotLookup): Match | null {
  if (!f.dep || !f.arr) return null;
  const [dep, arr] = [f.dep.toUpperCase(), f.arr.toUpperCase()];
  const route: Match[] = [];
  for (const view of views) {
    if (view.job.completedAt !== null) continue;
    const leg = view.legs.find((l) => l.dep.toUpperCase() === dep && l.arr.toUpperCase() === arr);
    if (leg) route.push({ view, legNo: leg.legNo });
  }
  if (route.length <= 1) return route[0] ?? null;

  // The callsign being the flight's number settles it: either as the flight's whole ID, or with the day on the end (`SKY330-17NOV`),
  // in which case the days that share the number are still told apart below.
  const numbers = namesOf(f).flatMap((n) => normalizeFlightNumber(n) ?? []);
  const numbered = route.filter((m) => numbers.some((number) => m.view.job.code === number || (m.view.job.code.startsWith(`${number}-`) && /^\d{2}[A-Z]{3}$/.test(m.view.job.code.slice(number.length + 1)))));
  if (numbered.length === 1) return numbered[0] as Match;
  if (numbered.length > 1) route.splice(0, route.length, ...numbered);

  const landing = now + (f.etaMinutes ?? 0) * 60_000;
  const fits = (m: Match) => (m.view.job.availableFrom === null || landing >= m.view.job.availableFrom - EARLY_MS) && (m.view.job.deadline === null || landing <= m.view.job.deadline + LATE_MS);
  const flownByHolder = (m: Match) => {
    if (f.pilotId === null) return false;
    const leg = m.view.legs.find((l) => l.legNo === m.legNo);
    return !!leg && legPilotId(store, leg) === f.pilotId;
  };

  const inWindow = route.filter(fits);
  const pool = inWindow.length > 0 ? inWindow : route;
  if (pool.length === 1) return pool[0] as Match;
  const theirs = pool.filter(flownByHolder);
  return theirs.length === 1 ? (theirs[0] as Match) : null;
}

interface Entry {
  eta: FlightEta;
  /** When the time shown on the panel last moved. */
  changedAt: number;
  /** How many looks in a row have not shown the flight. */
  misses: number;
}

export interface FlightEtasDeps {
  store: Store;
  feed: Pick<LiveFeed, 'airlineFlights'>;
  /** Asked to redraw a panel when what it shows about landing times changes. */
  panels: { schedule(panelId: number): void };
  logger?: Logger;
  now?: () => number;
}

/**
 * Follows an airline's flights that are in the air, using FsHub's public live feed, to say when each is expected to land: on the panel's
 * card for the flight, and to anyone who asks (`/eta`). It is asked once a minute for each airline, in a single request.
 *
 * Only flights the airline itself flies are used: callsign of the airline and a flight plan (see `isOwnFlight`), whose airports are a leg of
 * a flight on the panel. Nothing is kept on disk; after a restart the estimates come back with the first read.
 */
export class FlightEtas {
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly shown = new Map<number, Map<number, Entry>>();
  private readonly lastRead = new Map<string, { at: number; ok: boolean; goodAt: number | null }>();

  constructor(private readonly d: FlightEtasDeps) {
    this.now = d.now ?? appNow;
    this.log = d.logger ?? silentLogger;
  }

  /** The landing times shown for a panel's flights, by flight (job) ID. */
  forPanel(panelId: number): ReadonlyMap<number, FlightEta> {
    const out = new Map<number, FlightEta>();
    for (const [jobId, e] of this.shown.get(panelId) ?? []) out.set(jobId, e.eta);
    return out;
  }

  /** Every flight of a panel in the air that has an estimate, soonest landing first. */
  airborne(panelId: number): FlightEta[] {
    return [...(this.shown.get(panelId)?.values() ?? [])].map((e) => e.eta).sort((a, b) => a.liveEtaAt - b.liveEtaAt || a.code.localeCompare(b.code));
  }

  /** One pass: ask the feed for each airline that is due, and match what it says to the panels' flights. Returns whether at least one
   *  airline's feed was actually read this pass, as opposed to every one still being within its poll cooldown. */
  async run(): Promise<boolean> {
    let did = false;
    const now = this.now();
    const byAirline = new Map<string, Panel[]>();
    const active = new Set<number>();
    for (const panel of this.d.store.listAllPanels()) {
      const abbr = callsignCode(panel);
      if (!panel.liveTracking || !abbr) continue;
      active.add(panel.id);
      byAirline.set(abbr, [...(byAirline.get(abbr) ?? []), panel]);
    }
    // A panel that no longer follows flights (switched off, or its airline code removed) loses what it showed.
    for (const panelId of [...this.shown.keys()]) {
      if (active.has(panelId)) continue;
      this.shown.delete(panelId);
      this.d.panels.schedule(panelId);
    }

    const due = [...byAirline].filter(([abbr]) => {
      const seen = this.lastRead.get(abbr);
      return !seen || since(seen.at, now) >= POLL_MS;
    });
    if (due.length > 0) did = true;
    // Each airline's feed is its own request, independent of every other's (the live feed has no gap-enforcing queue, only a
    // per-minute budget it checks itself), so every one that is due is read together rather than one after another.
    const results = await Promise.allSettled(due.map(([abbr]) => this.d.feed.airlineFlights(abbr)));
    due.forEach(([abbr, panels], i) => {
      const seen = this.lastRead.get(abbr);
      const r = results[i]!;
      if (r.status === 'rejected') {
        const e = r.reason;
        this.log.debug(`Live feed (${abbr}): ${e instanceof Error ? e.message : e}`);
        this.lastRead.set(abbr, { at: now, ok: false, goodAt: seen?.goodAt ?? null });
        // What was read goes stale by itself: after a while without a good read the panels stop showing it.
        if (seen?.goodAt == null || now - seen.goodAt > STALE_MS) for (const p of panels) this.clear(p.id);
        return;
      }
      this.lastRead.set(abbr, { at: now, ok: true, goodAt: now });
      const own = r.value.filter((f) => isOwnFlight(f, abbr));
      for (const panel of panels) this.apply(panel, own, now);
    });
    return did;
  }

  private clear(panelId: number): void {
    if ((this.shown.get(panelId)?.size ?? 0) === 0) return;
    this.shown.delete(panelId);
    this.d.panels.schedule(panelId);
  }

  private apply(panel: Panel, own: AirlineFlight[], now: number): void {
    const views = this.d.store.listOpenJobViews(panel.id);
    // Each live flight to its flight on the panel; two live flights that want the same one are settled by who holds it, else neither is used.
    const wanted = new Map<number, Array<{ flight: AirlineFlight; match: Match }>>();
    for (const flight of own) {
      const match = matchFlight(flight, views, now, this.d.store);
      if (match) wanted.set(match.view.job.id, [...(wanted.get(match.view.job.id) ?? []), { flight, match }]);
    }
    const chosen = new Map<number, { flight: AirlineFlight; match: Match }>();
    for (const [jobId, list] of wanted) {
      if (list.length === 1) {
        chosen.set(jobId, list[0] as (typeof list)[number]);
        continue;
      }
      const theirs = list.filter(({ flight, match }) => flight.pilotId !== null && match.view.legs.some((l) => l.holder?.fshubId === flight.pilotId));
      if (theirs.length === 1) {
        chosen.set(jobId, theirs[0] as (typeof theirs)[number]);
      } else if (theirs.length > 1) {
        // More than one live record for the one already-identified holder at once is not really ambiguous about WHO is flying
        // it - every one of them is, by construction, flown by the pilot who holds this very leg - only about which
        // simultaneous record is the live truth: FsHub's own feed settling a mid-flight refile under a new callsign or flight
        // number, say, can list the old and new record together for a poll or more. Preferring whichever FsHub itself most
        // recently reported on fixes a flight staying shown under a stale callsign for as long as that settling takes, rather
        // than giving up on it (see docs/KNOWN-ISSUES.md's WLF576/WLF1984 case).
        const freshest = freshestOf(theirs);
        if (freshest) chosen.set(jobId, freshest);
        else this.log.debug(`Live feed: ${list.length} flights in the air could each be ${match0(list)}, so none is used`);
      } else {
        this.log.debug(`Live feed: ${list.length} flights in the air could each be ${match0(list)}, so none is used`);
      }
    }

    const current = this.shown.get(panel.id) ?? new Map<number, Entry>();
    let changed = false;

    for (const [jobId, { flight, match }] of chosen) {
      const liveEtaAt = Math.round((now + (flight.etaMinutes ?? 0) * 60_000) / 60_000) * 60_000;
      const have = current.get(jobId);
      const leg = match.view.legs.find((l) => l.legNo === match.legNo);
      const base = {
        panelId: panel.id,
        jobId,
        code: match.view.job.code,
        legNo: match.legNo,
        legs: match.view.legs.length,
        dep: leg?.dep.toUpperCase() ?? (flight.dep as string),
        arr: leg?.arr.toUpperCase() ?? (flight.arr as string),
        callsign: flight.callsign as string,
        liveEtaAt,
      };
      if (!have) {
        current.set(jobId, { eta: { ...base, etaAt: liveEtaAt }, changedAt: now, misses: 0 });
        changed = true;
        continue;
      }
      have.misses = 0;
      const moved = Math.abs(liveEtaAt - have.eta.etaAt) >= MOVE_BY_MS && now - have.changedAt >= MOVE_EVERY_MS;
      const differentLeg = have.eta.legNo !== match.legNo || have.eta.callsign !== base.callsign;
      if (moved || differentLeg) {
        have.eta = { ...base, etaAt: liveEtaAt };
        have.changedAt = now;
        changed = true;
      } else {
        have.eta = { ...have.eta, liveEtaAt };
      }
    }

    // A flight the feed has stopped showing (landed, or gone from the feed) is taken off after a second look.
    for (const [jobId, entry] of current) {
      if (chosen.has(jobId)) continue;
      entry.misses++;
      if (entry.misses >= MISSES_TO_DROP) {
        current.delete(jobId);
        changed = true;
      }
    }

    if (current.size === 0) this.shown.delete(panel.id);
    else this.shown.set(panel.id, current);
    if (changed) this.d.panels.schedule(panel.id);
  }
}

const match0 = (list: Array<{ match: Match }>): string => (list[0] ? list[0].match.view.job.code : 'the same flight');

/** Of several live-flight candidates for the same job, all already confirmed flown by the one pilot who holds it, the one
 *  FsHub itself most recently reported on - `lastSeenAt`, falling back to `lastMovedAt`. Null when neither has a usable
 *  timestamp, or two are tied, so nothing is guessed either way. Exported for airframeMonitor.ts and liveTracker.ts, which face
 *  the same "more than one live record for the same job/pilot while a mid-flight refile settles" ambiguity this was written for. */
export function freshestOf<T extends { flight: Pick<AirlineFlight, 'lastSeenAt' | 'lastMovedAt'> }>(list: readonly T[]): T | null {
  let best: T | null = null;
  let bestAt: number | null = null;
  let tie = false;
  for (const item of list) {
    const at = item.flight.lastSeenAt ?? item.flight.lastMovedAt ?? null;
    if (at === null) continue;
    if (bestAt === null || at > bestAt) {
      best = item;
      bestAt = at;
      tie = false;
    } else if (at === bestAt) {
      tie = true;
    }
  }
  return tie ? null : best;
}

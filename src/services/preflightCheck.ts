/**
 * A full, on-demand snapshot of everything 1.0's live safety net watches for one leg: whether FsHub's live feed has radar
 * contact with the pilot's aircraft, whether an aircraft is locked to them on Aeroconomy at all (and for the right airline),
 * and whether Aeroconomy's own manifest for this leg is correctly assigned to it (which is also where "is this flight even
 * logged as one of the airline's own Aeroconomy routes" shows up, as the `not_detected`/`no_manifest` kinds).
 *
 * Shared by two callers: the mandatory radar-contact message (departureWarnings.ts), sent once near departure, and the
 * on-demand "Preflight Checklist" button (dm.ts) a pilot can press any time - the whole point of the second is that nobody
 * should have to take off wondering whether the first is even working.
 */
import type { AeroconomyClient } from '../aeroconomy/client.js';
import type { JobView, LegView, Panel } from '../db/store.js';
import type { LiveFeed } from '../fshub/liveFeed.js';
import type { SimbriefClient } from '../simbrief/client.js';
import { airframeProblemText, type AirframeMonitor, type AirframeStatus } from './airframeMonitor.js';
import { callsignCode, isOwnFlight, matchFlight, type LegPilotLookup } from './flightEtas.js';
import type { LiveStatus, LiveTracker } from './liveTracker.js';
import { matchesLeg } from './simbriefWind.js';

/** Whether an aircraft is locked to the pilot on Aeroconomy right now: for this airline, a different one, none at all, or
 *  unknown (no Aeroconomy client wired up, no FsHub ID on file to ask with, or the request itself failed). */
export type LockStatus = 'this_airline' | 'other_airline' | 'none' | 'unknown';

export interface PreflightStatus {
  /** Null when the owner has switched this check off, live tracking is off for the panel, or nothing has been seen of this pilot yet. */
  radar: LiveStatus | null;
  trackingOn: boolean;
  /** False when the server owner has switched the "FsHub radar contact" check off on the Preflight options page: `radarLine`
   *  says nothing at all in that case, rather than the "live tracking is off" line `trackingOn: false` otherwise shows. */
  radarOn: boolean;
  locked: LockStatus;
  /** `'warming_up'` right after a restart, before this airline's manifest cache has completed its first read (which takes a
   *  few minutes - see airframeMonitor.ts); `'detecting'` for a fresh miss on FsHub's own aircraft detection that is still
   *  within its own catch-up grace period (airframeMonitor.ts's `DETECTION_GRACE_MS`); `'not_departed'` for a manifest miss
   *  on a leg that has not left the gate yet, so there is nothing for Aeroconomy to have assigned regardless; `'assigning'`
   *  for a fresh miss on Aeroconomy's own manifest assignment, once departed, that is still within its own, shorter grace
   *  period (airframeMonitor.ts's `MANIFEST_GRACE_MS`); null when nothing is known for some other reason (not followed, or
   *  the owner has switched the manifest check off, say). */
  manifest: AirframeStatus | 'warming_up' | null;
}

export interface PreflightDeps {
  live: Pick<LiveTracker, 'statusOf'> | null;
  aero: Pick<AeroconomyClient, 'pilotAircraftOwner'> | null;
  airframe: Pick<AirframeMonitor, 'statusFor' | 'cacheWarm'> | null;
  /** The server owner's own on/off switch for each check (the Preflight options page), read live so a flip takes effect
   *  without a restart - same idiom as Doris's and the daily backup's own switches. Left out, or returning anything but
   *  `false`, means on: that is how every install before this page existed keeps behaving. */
  radarOn?: () => boolean;
  lockedOn?: () => boolean;
  manifestOn?: () => boolean;
}

export async function preflightStatus(
  deps: PreflightDeps,
  panel: Pick<Panel, 'liveTracking' | 'fshubAirlineId'>,
  jobId: number,
  discordId: string,
  fshubId: number | null,
): Promise<PreflightStatus> {
  const radarOn = deps.radarOn?.() !== false;
  const lockedOn = deps.lockedOn?.() !== false;
  const manifestOn = deps.manifestOn?.() !== false;
  const radar = radarOn && panel.liveTracking && deps.live ? deps.live.statusOf(discordId) : null;
  let locked: LockStatus = 'unknown';
  if (lockedOn && deps.aero && fshubId !== null) {
    try {
      const owner = await deps.aero.pilotAircraftOwner(fshubId);
      locked = owner === null ? 'none' : owner.airlineId === panel.fshubAirlineId ? 'this_airline' : 'other_airline';
    } catch {
      locked = 'unknown';
    }
  }
  let manifest: PreflightStatus['manifest'] = manifestOn && deps.airframe ? deps.airframe.statusFor(jobId) : null;
  if (manifest === null && manifestOn && deps.airframe && panel.fshubAirlineId !== null && !deps.airframe.cacheWarm(panel.fshubAirlineId)) {
    manifest = 'warming_up';
  }
  return { radar, trackingOn: panel.liveTracking, radarOn, locked, manifest };
}

/** The radar-contact line: a plain statement, not the confirmed/missing split departureWarnings.ts's own DM uses. Null when
 *  the owner has switched this check off. */
export function radarLine(status: Pick<PreflightStatus, 'radar' | 'trackingOn'> & Partial<Pick<PreflightStatus, 'radarOn'>>): string | null {
  if (status.radarOn === false) return null;
  if (!status.trackingOn) return "ℹ️ Live tracking is off for this airline, so FsHub radar contact isn't checked.";
  if (!status.radar) return "ℹ️ FsHub radar contact hasn't been checked yet - give it a minute after taxiing out.";
  return status.radar.state === 'offline' ? '⚠️ FsHub does not have radar contact with your aircraft.' : '✅ FsHub has radar contact with your aircraft.';
}

/** The lock-status line, or null when nothing can be said (no Aeroconomy client wired up, or no FsHub ID on file to ask with). */
export function lockedLine(locked: LockStatus): string | null {
  if (locked === 'this_airline') return '✅ An aircraft is locked to you on Aeroconomy.';
  if (locked === 'other_airline') return '⚠️ You have an aircraft locked to you on Aeroconomy, but with a different airline.';
  if (locked === 'none')
    return "⚠️ FsHub doesn't show you in the aircraft for this flight yet. This could be a delay on Aeroconomy's side, or you've not placed yourself in the aircraft. Please manually confirm; if everything is set up correctly, continue with your flight as normal - Aeroconomy will eventually catch up.";
  return null;
}

/** The manifest-status line, or null when nothing can be said yet because this leg simply isn't followed. */
export function manifestLine(manifest: AirframeStatus | 'warming_up' | null): string | null {
  if (manifest === null) return null;
  if (manifest === 'warming_up') return "ℹ️ Aeroconomy's manifest check just restarted and hasn't finished its first read yet - give it a few minutes and try again.";
  if (manifest === 'not_departed') return "ℹ️ Nothing to check yet - the manifest check starts once you begin taxiing out.";
  if (manifest === 'detecting') return "ℹ️ FsHub hasn't confirmed you're in one of the airline's own Aeroconomy aircraft yet. Unlike radar contact, this one isn't instant - it can take several minutes (occasionally longer) right after taxiing out, so it may not finish confirming until after you're airborne. Try again in a bit.";
  if (manifest === 'assigning') return "ℹ️ Aeroconomy hasn't assigned an aircraft to this leg yet - this is usually quick right after taxiing out, so give it a moment and try again.";
  if (manifest === 'ok') return "✅ Aeroconomy's manifest for this leg is correctly assigned to your aircraft.";
  return `⚠️ ${airframeProblemText(manifest)}`;
}

export interface ActiveLegDeps {
  feed: Pick<LiveFeed, 'airlineFlights'> | null;
  simbrief: Pick<SimbriefClient, 'latestOfp'> | null;
  /** So `matchFlight`'s own route tie-break can also use whoever the airline's sheet unambiguously names for a leg, not only an
   *  actual Discord reservation. Left out, only a reservation counts, same as before this tie-break existed. */
  store?: LegPilotLookup;
}

/**
 * Of a pilot's own held legs on one panel, which one(s) they are actually flying right now, rather than just holding for
 * later - so a pilot who already holds their next leg too is not told about it before they have even started this one
 * (the "Preflight Checklist" is meant to be about the flight at hand).
 *
 * Picked by, in order: a live flight of the airline's own that matches it - the same route, callsign/flight number and
 * landing-window matching the mandatory radar-contact and flight-advisor checks already use (flightEtas.ts's
 * `matchFlight`); failing that (nothing is airborne yet), the pilot's own latest filed SimBrief plan, when it is for one
 * of these legs (simbriefWind.ts's `matchesLeg`, the same plan `flightAdvisor.ts` reads for wind). When there is only one
 * held leg to begin with, or neither signal picks anything out, every held leg is returned rather than none: showing too
 * much beats wrongly showing nothing at all.
 */
export async function activeJobIds(
  deps: ActiveLegDeps,
  panel: Pick<Panel, 'airlineAbbr' | 'prefix'>,
  views: JobView[],
  candidates: Array<{ view: JobView; leg: LegView }>,
  now: number,
  simbriefId: number | null,
): Promise<Set<number>> {
  const all = new Set(candidates.map((c) => c.view.job.id));
  if (all.size <= 1) return all;

  if (deps.feed) {
    const abbr = callsignCode(panel);
    if (abbr) {
      try {
        const flights = await deps.feed.airlineFlights(abbr);
        const live = new Set<number>();
        for (const f of flights.filter((x) => isOwnFlight(x, abbr))) {
          const m = matchFlight(f, views, now, deps.store);
          if (m && all.has(m.view.job.id)) live.add(m.view.job.id);
        }
        if (live.size > 0) return live;
      } catch {
        // Nothing live to go on; fall through to the filed plan, then the "show everything" default.
      }
    }
  }

  if (deps.simbrief && simbriefId !== null) {
    try {
      const ofp = await deps.simbrief.latestOfp(simbriefId);
      if (ofp) {
        const filed = new Set(candidates.filter((c) => matchesLeg(ofp, c.leg.dep, c.leg.arr)).map((c) => c.view.job.id));
        if (filed.size > 0) return filed;
      }
    } catch {
      // Nothing filed to go on either; fall through to the "show everything" default.
    }
  }

  return all;
}

/**
 * 1.0's airframe/manifest safety net: while a pilot is on one of the airline's own flights (from taxi-out onward), checks that FsHub's
 * live feed actually sees them in one of the airline's registered Aeroconomy aircraft, and that Aeroconomy's own manifest for that leg
 * right now is assigned to that same aircraft - so a pilot never flies a leg that will not count towards the airline's economy without
 * being told while there is still time to fix it. DMs whoever holds the leg once per such episode - by a real Discord reservation, or
 * by the airline's own sheet when the name on it is unambiguously theirs (`pilotNames.ts`'s `legHolderId`) - the same way
 * flightAdvisor.ts does; mandatorily, since this exists to catch the very case an opt-out could itself cause.
 *
 * Aeroconomy's contracts/manifests API is deliberately slow (a request every couple of seconds, so reading every one of an airline's
 * active contracts takes minutes), so the full flight-number -> manifest map is rebuilt in the background every `CACHE_REFRESH_MS`
 * rather than on every poll. The one thing that cannot wait that long is a flight that has just started moving: the moment a tracked
 * flight's phase first becomes `taxiing_to_runway`, this re-reads just that one flight's own contract (a couple of requests, not the
 * whole list) so the check has fresh data right when it matters most, without paying for a full rescan. The same moment also brings a
 * sheet-linked panel's own schedule forward, not just Aeroconomy's manifest - who holds the leg (`legHolderId`) comes from that
 * schedule, and a last-minute pilot change made in the sheet rather than through Discord would otherwise sit unread until the next
 * hourly sync, leaving nobody for this check (or the mandatory radar-contact DM) to warn. This is tracked per pilot, not per flight
 * (`sheetCoveredPilots`): a flight that fails and is reflown by someone else is a different pilot taxiing the same leg, and still
 * needs its own early read, even though this leg's own first attempt already had one. `lastPhase` (the taxi-out trigger itself)
 * and the two grace-period clocks below are kept per pilot the same way (`trackingKey`), for the same reason: a reflown leg's new
 * pilot must not inherit the first pilot's already-seen taxi-out phase or an already-elapsed grace period. Stale entries for jobs
 * no longer open are dropped each poll (`pruneTracking`) so a long-running process does not keep one forever per job and pilot.
 *
 * FsHub's own feed can briefly list two live records for the same job at once while a mid-flight refile settles on its end (the
 * old and new callsign/number both shown together - see flightEtas.ts's `freshestOf`, written for the same situation). `checkPanel`
 * picks only the one it most recently reported on to actually check, so the two records never race on this check's own per-job
 * state.
 *
 * Measured against WolfAir's own live bot (88 contracts) on 2026-12-30: two fresh-restart full reads took 4m15s and 4m13s - call it
 * ~5 minutes for planning purposes. This is `cacheWarm()`'s own warm-up window, not `CACHE_REFRESH_MS`'s steady-state cadence: right
 * after a restart, `cacheWarm(airlineId)` reads false for roughly this long, and the Preflight Checklist/radar-contact DM say so
 * (preflightCheck.ts's `'warming_up'`) rather than staying silent. Scales with the airline's own contract count (one request every
 * couple of seconds each), not a fixed constant - a bigger airline's first read takes proportionally longer, a smaller one's less;
 * the Status page's warm-up timer says so rather than promising one fixed number for every airline.
 *
 * The map itself is also persisted (db/store.ts's `replaceAirframeManifests`/`loadAirframeManifests`), so a restart is not blind for
 * that whole warm-up window every single time: `ensureCacheFresh` loads back whatever was last read for an airline it has not
 * touched yet this process, and treats it exactly as if the process had been running since its own `refreshedAt` - which, being
 * more than `CACHE_REFRESH_MS` old after any real gap, still kicks off a real background reread right away. The loaded data is used
 * immediately either way; this only ever shortens or removes the blind window, never adds one. There is still no way to ask
 * Aeroconomy for only what changed - every full reread rereads every contract - this just means a routine restart does not have to
 * pay for one before it can say anything.
 */
import type { JobView, LegView, Panel, Store } from '../db/store.js';
import { plainText, routeText, truncate } from '../util/format.js';
import type { SendDm } from './departureWarnings.js';
import { callsignCode, freshestOf, isMoving, matchFlight, namesOf } from './flightEtas.js';
import { isFlying, type AirlineFlight, type LiveFeed } from '../fshub/liveFeed.js';
import type { AeroconomyClient, AeroFlight } from '../aeroconomy/client.js';
import type { AeroconomyManifestClient } from '../aeroconomy/manifestAssign.js';
import type { AeroAircraft } from '../aeroconomy/account.js';
import { legHolderId } from './pilotNames.js';
import type { SourceRefresher } from './refresh.js';
import { DAY_MS, startOfUtcDay } from './reminders.js';
import { appNow, since } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';
import { RetryGate } from '../util/retryGate.js';

const MINUTE = 60_000;
/** How often the whole flight-number -> manifest map is rebuilt from Aeroconomy, per airline. */
export const CACHE_REFRESH_MS = 15 * MINUTE;
/** The feed is asked at most this often, same gate as flightAdvisor.ts; shares LiveFeed's own cache, so this does not mean extra requests to FsHub. */
const POLL_MS = 60_000;
/** After a warning DM could not be delivered (closed DMs), try again after this long, same as flightAdvisor's own retry. */
const RETRY_AFTER_FAILURE_MS = 10 * MINUTE;
/** How often the one-time "sheet name doesn't resolve" debug line (`loggedAmbiguousSheetName`) is allowed to repeat, once a
 *  day rather than never again - same reasoning and cadence as departureWarnings.ts's own `LOG_REMINDER_MS`. */
const LOG_REMINDER_MS = 24 * 3_600_000;
/** How often the auto-manifest feature (off by default - host/settings.ts's `autoManifest`) tries loading a still-unassigned
 *  manifest onto its pilot's own locked aircraft, per job - the cadence the owner asked for, not every 60-second poll. */
export const AUTO_MANIFEST_RETRY_MS = 5 * MINUTE;

/** How often the idle-aircraft half of the same feature (`checkIdleAircraft`) looks at an airline's whole fleet, per airline -
 *  coarser than `AUTO_MANIFEST_RETRY_MS` above, since this needs a fresh read of every aircraft (`AirframeMonitorDeps.fleet`,
 *  its own couple of Aeroconomy requests), not data already sitting in this service's own manifest cache. */
export const IDLE_MANIFEST_CHECK_MS = 15 * MINUTE;

/** How far a manifest's own landing window may disagree with a job's and still count as the same leg (`manifestForWindow`) -
 *  the same tolerance services/aeroNumbers.ts's own `matchNumbers` gives a sheet row and Aeroconomy's window to differ by.
 *  Kept as this file's own constant rather than imported, the same as `LOG_REMINDER_MS` above. */
const WINDOW_TOLERANCE_MS = 2 * MINUTE;
/** The phase FsHub reports the moment a flight starts rolling for departure (liveFeed.ts's GROUND_PHASES): the trigger to bring a flight's own manifest data forward, and (departureWarnings.ts) to fire the mandatory radar-contact check regardless of how far off the flight's own deadline still is. */
export const TAXI_OUT_PHASE = 'taxiing_to_runway';

/** How long a flight may read as `not_detected` before the mandatory warning actually fires, when nothing else has already
 *  cleared it sooner (see `checkFlight`'s own call to `aero.pilotAircraftOwner`). Confirmed against production logs
 *  (2026-12-30, WolfAir Aviation) that FsHub's own `aeroconomy.detected` flag can lag well behind radar contact and the lock
 *  itself - anywhere from a few minutes to the better part of an hour - before resolving itself with no change on the pilot's
 *  end at all. So a flight that has only just started taxiing, and whose very first read since then is a miss, is not yet
 *  treated as a problem worth a DM; see `checkFlight`'s use of `notDetectedSince`. Scoped to `not_detected` alone: the other
 *  problem kinds come from Aeroconomy's own manifest data, already sitting in the cache, not a live feed signal still catching
 *  up - there is no equivalent evidence those ones are transient the same way. */
export const DETECTION_GRACE_MS = 10 * MINUTE;

/** How long a flight may read `no_manifest` or `not_assigned` right after it starts taxiing before the mandatory warning
 *  actually fires - the same idea as `DETECTION_GRACE_MS`, for a different reason: confirmed against production logs
 *  (2026-12-31, WolfAir Aviation, WLF403 turning around as WLF404 in the same aircraft) that Aeroconomy's own manifest can
 *  still be mid-update for a leg that only just started - the new flight number's manifest entry exists (the per-flight-number
 *  read `refreshOneFlightNo` brings forward at taxi-out is already fresh), but its aircraft has not been assigned on
 *  Aeroconomy's end quite yet, clearing itself with no change on the pilot's end at all. Originally set to 60 seconds on the
 *  strength of that one case clearing within a poll or two - but a second case the same day (WLF406) took a full 4 minutes to
 *  clear, with the warning already sent and the poll interval itself (`POLL_MS`, also 60 seconds) leaving next to no real
 *  cushion beyond that first case's own lag. Widened to give Aeroconomy's manifest update a fair few minutes to actually
 *  finish, while staying well under `DETECTION_GRACE_MS`: unlike that one's FsHub feed lag (confirmed to run the better part
 *  of an hour), nothing so far has shown this side taking anywhere near that long. Not given to `wrong_aircraft`: that one is
 *  an actual mismatch, not a still-settling blank. */
export const MANIFEST_GRACE_MS = 5 * MINUTE;

/** What is wrong, if anything: never more than one of these for a flight at once. */
export type AirframeProblem =
  | { kind: 'not_detected' }
  | { kind: 'no_manifest' }
  | { kind: 'not_assigned' }
  | { kind: 'wrong_aircraft'; manifestSerial: number };

/** `current`'s own value for a flight: a real problem, `'ok'`, `'detecting'` - a `not_detected` miss still within
 *  `DETECTION_GRACE_MS` of when it was first seen, so FsHub's own detection has not yet had a fair chance to catch up -
 *  `'assigning'` - a `no_manifest`/`not_assigned` miss still within `MANIFEST_GRACE_MS`, so Aeroconomy's own manifest has not
 *  yet had a fair chance to catch up with a leg that only just started - or `'not_departed'` - a `no_manifest`/`not_assigned`
 *  miss for a leg that has not even left the gate yet (`departed`), so the grace period has not started counting against it
 *  at all: it is not that Aeroconomy is still catching up, there is simply nothing yet for it to have caught up on. */
export type AirframeStatus = AirframeProblem | 'ok' | 'detecting' | 'assigning' | 'not_departed';

/**
 * The pure decision: given what FsHub's live feed says about the aircraft a pilot is actually in, and the manifest (if any) Aeroconomy
 * has for this leg right now, is something wrong. `manifest` should already be narrowed to the one instance (if any) that applies to
 * this flight - not finished or dead, and either already in its own landing window or, for a long-haul flight checked before its
 * window opens, due to open before this flight lands (see `manifestForNow`): a flight number can recur weekly, each with its own manifest.
 */
export function airframeProblem(flight: Pick<AirlineFlight, 'aeroconomyDetected' | 'aeroconomySerial'>, manifest: AeroFlight | null): AirframeProblem | null {
  if (!flight.aeroconomyDetected) return { kind: 'not_detected' };
  if (!manifest) return { kind: 'no_manifest' };
  if (manifest.aircraftSerial === undefined) return { kind: 'not_assigned' };
  if (flight.aeroconomySerial !== manifest.aircraftSerial) return { kind: 'wrong_aircraft', manifestSerial: manifest.aircraftSerial };
  return null;
}

/** Statuses that are not a live claim on this window: a manifest that failed, was cancelled, or is already flown is the same as none. */
const DEAD_STATUSES = new Set(['completed', 'cancelled', 'failed']);

/**
 * Of every manifest Aeroconomy has ever had for a flight number (it recurs, one instance per landing window), the one that
 * applies right now: whichever one's own landing window already covers `now`, or - for a flight already under way whose
 * window has not opened yet (a long-haul flight checked soon after departure can easily be hours from its own landing
 * window) - the very next upcoming one, as long as it will open before `etaAt`, the flight's own expected landing time:
 * the window not being open *yet* is not the same as this flight having no manifest at all. Capping it at `etaAt` (rather
 * than taking whichever window is soonest regardless) keeps a flight number's next weekly occurrence from being picked up
 * early. `etaAt` is left out (or null) before FsHub has an ETA for this flight, such as while it is still on the ground;
 * only the strict same-moment match applies then.
 */
export function manifestForNow(manifests: readonly AeroFlight[], now: number, etaAt: number | null = null): AeroFlight | null {
  const live = manifests.filter((m) => !DEAD_STATUSES.has(m.status));
  const open = live.find((m) => m.start <= now && now <= m.end);
  if (open) return open;
  if (etaAt === null) return null;
  const upcoming = live.filter((m) => now < m.start && m.start <= etaAt).sort((a, b) => a.start - b.start);
  return upcoming[0] ?? null;
}

/**
 * The one manifest, of any flight number, whose own airports and landing window are this leg's - found without needing a live
 * flight at all, unlike `manifestForNow` above (which picks among one flight number's recurring weekly instances by where
 * *now* falls). Used by `checkIdleAircraft` for a job nobody is flying yet: its own dep/arr/availableFrom/deadline are all
 * Aeroconomy needs to be asked, the same facts services/aeroNumbers.ts's own `matchNumbers` already matches a sheet row
 * against to find its flight number. `'ambiguous'` when more than one manifest claims the same airports and window - never
 * guessed between, the same restraint `matchNumbers` already applies to a sheet row with no number of its own. A cancelled
 * earlier leg that left the real aircraft at the wrong airport shows up here as no match at all, rather than a mismatch to
 * check separately: the departure airport is part of what "the same leg" already means to this match.
 */
export function manifestForWindow(manifests: readonly AeroFlight[], dep: string, arr: string, availableFrom: number, deadline: number): AeroFlight | 'ambiguous' | null {
  const [d, a] = [dep.trim().toUpperCase(), arr.trim().toUpperCase()];
  const hits = manifests.filter(
    (m) => m.status !== 'cancelled' && m.dep === d && m.arr === a && Math.abs(m.start - availableFrom) <= WINDOW_TOLERANCE_MS && Math.abs(m.end - deadline) <= WINDOW_TOLERANCE_MS,
  );
  return hits.length === 0 ? null : hits.length > 1 ? 'ambiguous' : (hits[0] as AeroFlight);
}

/** Whether this live flight is one of the airline's own, before `isOwnFlight` would count it: no requirement to be flying or to have an ETA yet, since the whole point is to catch it from taxi-out. Still needs a filed route. */
export function isOwnFlightEarly(f: AirlineFlight, abbr: string): boolean {
  const code = abbr.trim().toUpperCase();
  return !!code && !!f.dep && !!f.arr && namesOf(f).some((n) => n.startsWith(code) && /^\d/.test(n.slice(code.length)));
}

/** `lastPhase`/`notDetectedSince`/`manifestGraceSince`'s own key: by job and by pilot, not job alone - so a leg that fails and is
 *  reflown by a different pilot does not inherit the first pilot's already-seen taxi-out phase, nor an already-elapsed grace
 *  clock, neither of which is this new pilot's own (the same reasoning `sheetCoveredPilots` already keys per pilot for). */
function trackingKey(jobId: number, pilotId: number | null): string {
  return `${jobId}:${pilotId ?? 'none'}`;
}

/** Loose equality for a tail number against Aeroconomy's own `registration` - see `tryAutoAssignManifest`. The sheet's own
 *  column (`Job.tailNumber`) is read verbatim (`jobs/sheet.ts`'s `str()`), with whatever casing, dashes or spacing the
 *  airline's own sheet happens to use, so only the letters and digits themselves are compared. */
function sameTailNumber(a: string, b: string): boolean {
  const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return norm(a) === norm(b);
}

/** Loose equality for an ICAO airport code - see `tryAutoAssignManifest`'s own check that the sheet's leg and
 *  Aeroconomy's manifest agree on which airport this leg departs from. */
function sameAirport(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

/** One flight-number's worth of manifests, and which contract they came from (so a later look at just this flight number is one contract's manifests, not every contract). */
interface Cached {
  byFlightNo: Map<string, AeroFlight[]>;
  contractOf: Map<string, number>;
}

export interface AirframeMonitorDeps {
  store: Store;
  feed: Pick<LiveFeed, 'airlineFlights'>;
  aero: Pick<AeroconomyClient, 'airlineContracts' | 'manifests' | 'pilotAircraftOwner' | 'pilotAircraft'>;
  /** Loads a still-unassigned manifest onto its pilot's own aircraft (`tryAutoAssignManifest`) - the one write this service
   *  makes, kept to its own narrow interface the same way `send` is, so a reader can see where a write is possible. Left out,
   *  the auto-manifest feature can never act even when switched on in settings (there is simply nothing to write with). */
  aeroWrite?: Pick<AeroconomyManifestClient, 'loadManifest'>;
  /** Every aircraft of the airline now, owned or leased (services/airlineProfits.ts's `fleetCondition`) - for the idle-aircraft
   *  half of the auto-manifest feature (`checkIdleAircraft`), which needs to find an aircraft nobody is flying by its own tail
   *  number, not only one a pilot happens to be locked to right now (`aero.pilotAircraft`, which the reactive half above uses
   *  instead). Left out, that half never runs; the reactive, pilot-locked half is unaffected either way. */
  fleet?: (panel: Panel) => Promise<{ aircraft: AeroAircraft[] }>;
  /** DMs the pilot holding the leg. Left out, problems are only computed and logged. */
  send?: SendDm;
  /** Brings a sheet-linked panel's own schedule forward the moment a pilot not already covered by an earlier such read starts
   *  taxiing out, so a last-minute pilot change made in the sheet, rather than through Discord, is not missed until the next
   *  hourly sync. Left out, nothing is done early: the panel still catches up at its usual hourly slot. */
  refresher?: Pick<SourceRefresher, 'refresh'>;
  logger?: Logger;
  now?: () => number;
  /** The server owner's own on/off switch for the manifest check (the Preflight options page), read live so a flip takes effect
   *  without a restart. Left out, or returning anything but `false`, means on. Off, `run()` does no feed or Aeroconomy reads at
   *  all for this check and clears whatever it last knew, rather than leaving stale statuses behind. */
  enabled?: () => boolean;
  /** The server owner's own on/off switch for the auto-manifest feature (the Auto-manifest settings page), read live. Off by
   *  default: left out, or returning anything but `true`, means off - `tryAutoAssignManifest` never writes anything. */
  autoManifestEnabled?: () => boolean;
}

/** The problem itself, in words, with no heading: shared by `warningText` and the preflight checklist (preflightCheck.ts). */
export function airframeProblemText(problem: AirframeProblem): string {
  return problem.kind === 'not_detected'
    ? "FsHub does not see you in one of the airline's own Aeroconomy aircraft right now. If you're in the right one, give it a minute to catch up; if not, this flight will not count towards the airline's economy as it stands."
    : problem.kind === 'no_manifest'
      ? "Aeroconomy has no manifest for this leg right now, so flying it will not count towards the airline's economy."
      : problem.kind === 'not_assigned'
        ? "Aeroconomy's manifest for this leg has not been assigned to an aircraft yet, so flying it will not count towards the airline's economy as it stands."
        : `Aeroconomy's manifest for this leg is assigned to a different aircraft (serial ${problem.manifestSerial}) than the one FsHub currently sees you in. If you're already in the right one, this is usually FsHub's own detection catching up rather than anything wrong, and can take a few minutes. Please double-check your loaded manifest manually; if the right one is loaded, continue your flight as normal - you'll get another DM once Aeroconomy has caught up confirming it.`;
}

/** What the bot says, DMed to whoever holds the leg. */
export function warningText(panel: Pick<Panel, 'airlineName'>, code: string, callsign: string, dep: string, arr: string, problem: AirframeProblem): string {
  const airline = plainText(truncate(panel.airlineName, 60));
  const route = routeText([{ dep, arr }]);
  const flownAs = callsign !== code ? ` (flying as ${callsign})` : '';
  const head = `✈️ **${airline}**: **${code}** (${route})${flownAs} - `;
  const lines = [
    head + airframeProblemText(problem),
    "This comes from FsHub's live feed and Aeroconomy's own manifest for the leg, not a measurement of anything in your sim - if it looks wrong, give it a minute, since either can lag a little right after a change.",
    'This is a mandatory safety check and cannot be switched off.',
  ];
  return lines.join('\n');
}

/** What the bot says, DMed to whoever was warned, once the problem that triggered it has cleared - so nobody is left wondering
 *  whether a flight they were told about ended up counting after all. */
export function resolvedText(panel: Pick<Panel, 'airlineName'>, code: string, callsign: string, dep: string, arr: string): string {
  const airline = plainText(truncate(panel.airlineName, 60));
  const route = routeText([{ dep, arr }]);
  const flownAs = callsign !== code ? ` (flying as ${callsign})` : '';
  return `✈️ **${airline}**: **${code}** (${route})${flownAs} - the aircraft/manifest problem flagged earlier for this leg has cleared; it's back to counting towards the airline's economy normally.`;
}

/**
 * Follows the same airlines' own in-air flights flightAdvisor.ts does, and for each checks the aircraft/manifest problem above. See the
 * module doc for the caching strategy; `forJob`/`run` otherwise mirror flightAdvisor.ts's own shape.
 */
export class AirframeMonitor {
  private readonly d: AirframeMonitorDeps;
  private readonly log: Logger;
  private readonly now: () => number;
  private lastPollAt: number | null = null;
  private current = new Map<number, AirframeStatus>();
  private readonly cache = new Map<number, Cached>();
  private readonly cacheRefreshedAt = new Map<number, number>();
  /** When each airline was first polled while its manifest cache was not yet warm - for `warmupStatus()`. Left in place once an
   *  airline warms up (harmless: `warmupStatus()` skips it by then), rather than cleared, since there are only ever as many
   *  entries as airlines this install has ever followed. */
  private readonly warmupStartedAt = new Map<number, number>();
  private readonly refreshing = new Map<number, Promise<void>>();
  /** The last phase seen for each job and pilot (`trackingKey`), to catch the moment a flight first starts taxiing out rather than
   *  every poll while it does. */
  private readonly lastPhase = new Map<string, string | null>();
  /** The last flight name(s) (`namesOf`, joined) seen for each job and pilot (`trackingKey`) - a second, independent way to catch
   *  a new leg beginning, for when FsHub's own phase does not cleanly say so. Confirmed live (WolfAir Aviation, 2026-12-31): a
   *  same-aircraft turnaround done entirely in the sim, with no restart, can have FsHub keep reporting the previous leg's
   *  `taxiing_to_gate` right up to the next leg's departure, so `lastPhase` alone never sees it become `TAXI_OUT_PHASE` for the
   *  new leg at all. The flight number itself changing is a reliable sign a new leg has begun regardless of what phase comes
   *  with it, so `checkFlight` treats either one as the taxi-out trigger. */
  private readonly lastNames = new Map<string, string>();
  /** Whether each job and pilot (`trackingKey`) was moving on the ground, last we looked - a third, independent way to catch a
   *  new leg beginning, alongside `lastPhase` and `lastNames`: FsHub's own position reporting pairs a `lastSeenAt` with a
   *  `lastMovedAt` (`flightEtas.ts`'s `isMoving`), so a flight that starts rolling for departure shows up here the moment it
   *  does regardless of what phase or flight number comes with it. Edge-triggered the same way `lastPhase` is (only the
   *  transition into moving counts), so a long, slow taxi does not bring the manifest/sheet forward again every single poll. */
  private readonly wasMoving = new Map<string, boolean>();
  /** Whether each job and pilot (`trackingKey`) has been seen to have actually left the gate at some point in its current
   *  episode - taxiing, already moving, or already airborne. A `no_manifest`/`not_assigned` miss never starts counting
   *  against `MANIFEST_GRACE_MS`, nor warns anyone, while this is still false: Aeroconomy has nothing to assign to a leg
   *  that has not begun yet, so a pilot who sits at the gate working through a long startup for longer than the grace
   *  period would otherwise be wrongly warned before ever moving. Once true, stays true for the rest of the episode (the
   *  same lifetime as `lastPhase`/`lastNames`/`wasMoving`, pruned together in `pruneTracking`). */
  private readonly departed = new Map<string, boolean>();
  /** The same fact as `departed`, but keyed by job id alone rather than `trackingKey(jobId, pilotId)` - for `hasDeparted`, the
   *  one piece of this that another service (departureWarnings.ts's mandatory radar-contact check) needs to know about a job
   *  whose own target list came up empty (nobody it can resolve to a Discord account to check `liveTracker.ts`'s own, separate,
   *  per-pilot status with) - so that check can at least log that it would have applied, rather than never even noticing the
   *  flight moved. Sound for that purpose because a job only ever has one pilot actually flying it at a time. */
  private readonly departedByJob = new Map<number, boolean>();
  /** Which pilots (FsHub pilot IDs) have already had a panel's schedule brought forward for them taxiing out, by panel id - kept
   *  per pilot rather than per flight, since a flight that fails and is reflown by someone else is a different pilot taxiing the
   *  same leg, and still needs its own early read even though that leg already had one for whoever flew it first. */
  private readonly sheetCoveredPilots = new Map<number, Set<number>>();
  /** Early sheet reads under way, so `idle()` can wait on them too. */
  private readonly sheetRefreshing = new Set<Promise<void>>();
  /** When each (job, pilot) first started reading `not_detected` since its current episode began - see `DETECTION_GRACE_MS`.
   *  Cleared once it reads anything else (ok, or a different problem kind). Keyed by `trackingKey`, not job alone, so a leg
   *  reflown by a new pilot gets its own fresh grace period rather than inheriting one already elapsed for whoever tried it first.
   *  Also persisted (`loadGraceSince`/`setGraceSince`/`clearGraceSince`, db/store.ts's generic `kv` table) the same way the
   *  manifest cache itself already is: a process that restarts more often than its own grace period would otherwise never
   *  escalate a persistent miss to the mandatory warning at all, since a brand new instance's in-memory map always starts
   *  empty and so always reads "first seen just now" regardless of how long the problem has really been going on. */
  private readonly notDetectedSince = new Map<string, number>();
  /** When each (job, pilot) first started reading `no_manifest` or `not_assigned` since its current episode began - see
   *  `MANIFEST_GRACE_MS`. Cleared once it reads anything else (ok, or a different problem kind). Keyed by `trackingKey`, same
   *  reasoning as `notDetectedSince`, including being persisted the same way. */
  private readonly manifestGraceSince = new Map<string, number>();
  /** Which (panel, sheet name) pairs got their debug line for not being tied to exactly one Discord account, so a name that
   *  stays wrong does not log again every poll - but, per `LOG_REMINDER_MS`, does still log again once a day, rather than
   *  only ever once for the life of the process: a name that stays wrong for days is still worth a reminder. */
  private readonly loggedAmbiguousSheetName = new RetryGate(LOG_REMINDER_MS);
  private readonly failedAt = new RetryGate(RETRY_AFTER_FAILURE_MS);
  /** Throttles the auto-manifest feature to trying a given job at most once every `AUTO_MANIFEST_RETRY_MS` - `ready`/`fail`
   *  read here as "may attempt now" / "just attempted", not literally "failed" (see `tryAutoAssignManifest`'s own doc comment):
   *  `RetryGate` is exactly the same back-off-per-key mechanism either way. */
  private readonly autoManifestGate = new RetryGate(AUTO_MANIFEST_RETRY_MS);
  /** Throttles the idle-aircraft half of the auto-manifest feature (`checkIdleAircraft`) to once every `IDLE_MANIFEST_CHECK_MS`
   *  per airline, not every 60-second poll - it needs a fresh read of the airline's whole fleet (`AirframeMonitorDeps.fleet`),
   *  not data already sitting in this service's own manifest cache. `ready`/`fail` read the same way `autoManifestGate` above
   *  does: "may attempt now" / "just attempted", regardless of what it found. */
  private readonly idleManifestGate = new RetryGate(IDLE_MANIFEST_CHECK_MS);

  constructor(deps: AirframeMonitorDeps) {
    this.d = deps;
    this.log = deps.logger ?? silentLogger;
    this.now = deps.now ?? appNow;
  }

  /** This flight's problem right now, or null when none is live (not followed, nothing wrong, or a `not_detected`/`no_manifest`/
   *  `not_assigned` miss still within its own grace period). */
  forJob(jobId: number): AirframeProblem | null {
    const status = this.current.get(jobId);
    return status && status !== 'ok' && status !== 'detecting' && status !== 'assigning' && status !== 'not_departed' ? status : null;
  }

  /**
   * This flight's full aircraft/manifest status, for the preflight checklist and the radar-contact message: the problem, `'ok'` once a
   * poll has found the aircraft and manifest both correct, `'detecting'` for a fresh `not_detected` miss still within its grace
   * period (see `DETECTION_GRACE_MS`), `'assigning'` for a fresh `no_manifest`/`not_assigned` miss still within its own, shorter
   * grace period (see `MANIFEST_GRACE_MS`), or null before anything is known at all (not followed, or this airline's manifest
   * cache has not completed its first read yet - see `checkPanel`, which is also the only place that writes `'ok'`).
   */
  statusFor(jobId: number): AirframeStatus | null {
    return this.current.get(jobId) ?? null;
  }

  /** Whether this job's flight has been seen to have actually left the gate at some point in its current episode - see
   *  `departedByJob`'s own doc comment. For departureWarnings.ts's mandatory radar-contact check, which otherwise has no way
   *  at all to tell whether a job it cannot resolve to a Discord account has started moving. */
  hasDeparted(jobId: number): boolean {
    return this.departedByJob.get(jobId) === true;
  }

  /** Whether this airline's manifest cache has completed its first full read since this process started - the preflight checklist
   *  uses this to tell "just restarted, give it a few minutes" apart from a flight that is genuinely not being followed at all,
   *  since `statusFor` reads as `null` either way. Takes several minutes right after a restart (see the module doc). */
  cacheWarm(airlineId: number): boolean {
    return this.cacheRefreshedAt.has(airlineId);
  }

  /** Every followed airline whose manifest cache has not finished its first full read yet, with its display name and how long
   *  it has been trying - for the Status page's warm-up timer (see the module doc: this scales with the airline's own contract
   *  count, so it is reported rather than promised as one fixed number). Empty once every followed airline is warm, which is
   *  the common case. */
  warmupStatus(): Array<{ airline: string; elapsedMs: number }> {
    const out: Array<{ airline: string; elapsedMs: number }> = [];
    const now = this.now();
    for (const [airlineId, startedAt] of this.warmupStartedAt) {
      if (this.cacheRefreshedAt.has(airlineId)) continue;
      const panel = this.d.store.listAllPanels().find((p) => p.fshubAirlineId === airlineId);
      out.push({ airline: panel?.airlineName ?? `airline ${airlineId}`, elapsedMs: since(startedAt, now) });
    }
    return out;
  }

  /** Waits for every manifest-map read currently under way (a full rebuild, or a flight number brought forward), and any sheet read a taxi-out brought forward. For tests: `run()` itself never waits for these. */
  async idle(): Promise<void> {
    while (this.refreshing.size > 0 || this.sheetRefreshing.size > 0) await Promise.allSettled([...this.refreshing.values(), ...this.sheetRefreshing]);
  }

  async run(): Promise<number> {
    if (this.d.enabled?.() === false) {
      this.current = new Map();
      return 0;
    }
    const now = this.now();
    if (this.lastPollAt !== null && since(this.lastPollAt, now) < POLL_MS) return this.current.size;
    this.lastPollAt = now;

    const byAirline = new Map<string, { abbr: string; airlineId: number; panels: Panel[] }>();
    for (const panel of this.d.store.listAllPanels()) {
      const abbr = callsignCode(panel);
      if (!panel.liveTracking || !abbr || !panel.fshubAirlineId) continue;
      const have = byAirline.get(abbr);
      if (have) have.panels.push(panel);
      else byAirline.set(abbr, { abbr, airlineId: panel.fshubAirlineId, panels: [panel] });
    }

    const next = new Map<number, AirframeStatus>();
    const entries = [...byAirline.values()];
    const results = await Promise.allSettled(entries.map((e) => this.d.feed.airlineFlights(e.abbr)));
    for (const [i, entry] of entries.entries()) {
      const r = results[i]!;
      if (r.status === 'rejected') {
        this.log.debug(`[airframeMonitor] live feed (${entry.abbr}): ${r.reason instanceof Error ? r.reason.message : r.reason}`);
        continue;
      }
      const own = r.value.filter((f) => isOwnFlightEarly(f, entry.abbr));
      this.log.debug(`[airframeMonitor] ${entry.abbr}: ${own.length} of ${r.value.length} live flight(s) are this airline's own`);
      this.loadPersistedCacheIfNeeded(entry.airlineId);
      if (!this.cacheRefreshedAt.has(entry.airlineId) && !this.warmupStartedAt.has(entry.airlineId)) this.warmupStartedAt.set(entry.airlineId, now);
      this.ensureCacheFresh(entry.airlineId, now);
      for (const panel of entry.panels) await this.checkPanel(panel, entry.airlineId, own, now, next);
      await this.checkIdleAircraft(entry, now);
    }

    this.current = next;
    this.pruneTracking(entries.flatMap((e) => e.panels));
    return next.size;
  }

  /** Drops `lastPhase`/`lastNames`/`notDetectedSince`/`manifestGraceSince` entries (and their persisted copies, see
   *  `setGraceSince`) for jobs that are no longer open on any panel this monitor still follows, so a long-running process - or
   *  the persisted `kv` rows themselves, across however many restarts - does not keep one entry forever for every job (and
   *  every pilot of each) it has ever checked. Worked out from the store directly, not from which flights actually matched live
   *  this particular poll, so a job that simply has nobody flying it right now - or whose airline's live feed just failed to
   *  read this once - never looks "closed" by mistake and loses a grace period or taxi-out history it still needs. */
  private pruneTracking(panels: readonly Panel[]): void {
    const open = new Set<number>();
    for (const panel of panels) for (const v of this.d.store.listOpenJobViews(panel.id)) open.add(v.job.id);
    for (const map of [this.lastPhase, this.lastNames, this.wasMoving, this.departed, this.notDetectedSince, this.manifestGraceSince]) {
      for (const key of [...map.keys()]) if (!open.has(Number(key.split(':')[0]))) map.delete(key);
    }
    for (const jobId of [...this.departedByJob.keys()]) if (!open.has(jobId)) this.departedByJob.delete(jobId);
    for (const kind of ['detect', 'manifest'] as const) {
      const prefix = `airframe_grace:${kind}:`;
      for (const { key } of this.d.store.listKvStartingWith(prefix)) {
        if (!open.has(Number(key.slice(prefix.length).split(':')[0]))) this.d.store.deleteKv(key);
      }
    }
  }

  /** The persisted half of `notDetectedSince`/`manifestGraceSince`: read back whatever this (job, pilot)'s grace clock last
   *  recorded, for a brand new instance (a restart) that has not seen this `trackKey` yet this process - so its own grace
   *  period is judged against when the problem was really first seen, not against this instance's own start time. */
  private loadGraceSince(kind: 'detect' | 'manifest', trackKey: string): number | null {
    const raw = this.d.store.getKv(`airframe_grace:${kind}:${trackKey}`);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  private setGraceSince(kind: 'detect' | 'manifest', trackKey: string, since: number): void {
    this.d.store.setKv(`airframe_grace:${kind}:${trackKey}`, String(since));
  }

  private clearGraceSince(kind: 'detect' | 'manifest', trackKey: string): void {
    this.d.store.deleteKv(`airframe_grace:${kind}:${trackKey}`);
  }

  private async checkPanel(panel: Panel, airlineId: number, own: AirlineFlight[], now: number, next: Map<number, AirframeStatus>): Promise<void> {
    const views = this.d.store.listOpenJobViews(panel.id);
    // More than one live record can match the same job for a while right after a mid-flight refile settles on FsHub's end (the
    // old and new callsign/number both listed together - see flightEtas.ts's own `freshestOf`, written for exactly this).
    // Checking the same job twice at once would race on this check's own per-job state (lastPhase, the DM-sent dedup), so only
    // the one FsHub itself most recently reported on is checked; a genuine tie falls back to whichever was listed first.
    const byJob = new Map<number, AirlineFlight[]>();
    const standalone: AirlineFlight[] = [];
    for (const flight of own) {
      const m = matchFlight(flight, views, now, this.d.store);
      if (m) byJob.set(m.view.job.id, [...(byJob.get(m.view.job.id) ?? []), flight]);
      else standalone.push(flight);
    }
    const chosen = [
      ...standalone,
      ...[...byJob.values()].map((flights) => (flights.length === 1 ? (flights[0] as AirlineFlight) : (freshestOf(flights.map((flight) => ({ flight })))?.flight ?? (flights[0] as AirlineFlight)))),
    ];
    // Each flight's own check (manifest lookup, maybe a DM) is independent of every other's, so they run together rather than
    // one at a time; the per-flight try/catch already keeps one flight's failure from stopping the rest.
    await Promise.all(
      chosen.map(async (flight) => {
        try {
          await this.checkFlight(panel, airlineId, flight, views, now, next);
        } catch (e) {
          this.log.debug(`[airframeMonitor] ${panel.airlineName}: checking ${namesOf(flight).join('/')} failed, leaving the rest of this poll's flights alone`, e);
        }
      }),
    );
  }

  private async checkFlight(panel: Panel, airlineId: number, flight: AirlineFlight, views: JobView[], now: number, next: Map<number, AirframeStatus>): Promise<void> {
    const m = matchFlight(flight, views, now, this.d.store);
    if (!m) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName}: ${namesOf(flight).join('/')} matches no open flight of this panel`);
      return;
    }
    const { view, legNo } = m;
    const jobId = view.job.id;
    const leg = view.legs.find((l) => l.legNo === legNo);
    const discordId = leg ? legHolderId(this.d.store, leg) : null;
    if (discordId === null && leg?.sheetHolder) {
      const key = `${panel.id}:${leg.sheetHolder}`;
      if (this.loggedAmbiguousSheetName.ready(key, now)) {
        this.loggedAmbiguousSheetName.fail(key, now);
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: the sheet names "${leg.sheetHolder}" for this leg, but that isn't tied to exactly one Discord account, so nobody can be told`);
      }
    }

    const trackKey = trackingKey(jobId, flight.pilotId);
    const lastPhase = this.lastPhase.get(trackKey) ?? null;
    const names = namesOf(flight);
    const namesKey = [...names].sort().join('|');
    const lastNamesKey = this.lastNames.get(trackKey);
    const wasMoving = this.wasMoving.get(trackKey) ?? false;
    const movingNow = !isFlying(flight.phase, flight.onGround) && isMoving(flight) === true;
    // Either FsHub's phase becoming TAXI_OUT_PHASE, the flight number itself changing, or the aircraft's own position starting
    // to move while still on the ground, counts as a new leg beginning - see `lastNames` and `wasMoving`'s own doc comments for
    // why the phase alone cannot always be trusted to say so.
    const newLeg =
      (flight.phase === TAXI_OUT_PHASE && lastPhase !== TAXI_OUT_PHASE) ||
      (lastNamesKey !== undefined && namesKey !== '' && namesKey !== lastNamesKey) ||
      (movingNow && !wasMoving);
    if (newLeg) {
      // Tried under both names: a pilot may file the airline's own flight number while flying under a callsign of their own, and
      // Aeroconomy's manifest is numbered by the airline's flight number, not necessarily whichever name FsHub lists first.
      await Promise.all(names.map((name) => this.refreshOneFlightNo(airlineId, name)));
      // Not awaited: a sheet read can take several seconds, and nothing here needs it to have landed before carrying on.
      if (flight.pilotId !== null) this.refreshSheetForTaxiOut(panel, flight.pilotId);
    }
    this.lastPhase.set(trackKey, flight.phase ?? null);
    if (namesKey !== '') this.lastNames.set(trackKey, namesKey);
    this.wasMoving.set(trackKey, movingNow);
    // Whether this (job, pilot) has left the gate at all yet, by any of the same signals `newLeg` already trusts, plus
    // simply already being airborne - see `departed`'s own doc comment.
    const departedNow = this.departed.get(trackKey) === true || movingNow || flight.phase === TAXI_OUT_PHASE || isFlying(flight.phase, flight.onGround);
    this.departed.set(trackKey, departedNow);
    this.departedByJob.set(jobId, departedNow);

    // Nothing said at all until this airline's manifest cache has completed at least one full read: an empty cache would otherwise
    // read as "no manifest anywhere", which is only true before the first read, never a real finding.
    if (!this.cacheRefreshedAt.has(airlineId)) return;

    const manifests = namesOf(flight).flatMap((n) => this.cache.get(airlineId)?.byFlightNo.get(n) ?? []);
    const etaAt = flight.etaMinutes !== null ? now + flight.etaMinutes * MINUTE : null;
    const manifest = manifestForNow(manifests, now, etaAt);
    let problem = airframeProblem(flight, manifest);

    // FsHub's own live feed can lag well behind Aeroconomy's actual lock (DETECTION_GRACE_MS's own doc) - so a `not_detected`
    // miss is also checked directly against Aeroconomy's own per-pilot lock (the same public endpoint the "locked" preflight
    // line already uses), which is not that feed and typically settles faster. Confirms sooner than the grace period alone
    // would when it can; the grace period and the eventual hard warning both still stand as the fallback when it can't. The
    // lock says nothing about which aircraft serial the pilot is in, only that it is one of this airline's - so it stands in
    // for `aeroconomyDetected` alone, not for the serial-matching `wrong_aircraft` check below, which still needs the feed's
    // own serial and so is left to catch up in its own time.
    if (problem?.kind === 'not_detected' && flight.pilotId !== null && (await this.isLockedToThisAirline(flight.pilotId, airlineId))) {
      problem = !manifest ? { kind: 'no_manifest' } : manifest.aircraftSerial === undefined ? { kind: 'not_assigned' } : null;
    } else if (problem?.kind === 'wrong_aircraft' && flight.pilotId !== null && (await this.matchesAssignedSerial(flight.pilotId, airlineId, problem.manifestSerial))) {
      // The live feed's own serial can lag behind Aeroconomy's own record of the aircraft the pilot is actually in by as much
      // as the better part of an hour (confirmed live, 2027-01-01, WolfAir Aviation, WLF484: Aeroconomy's own pilot page had
      // already settled on the correct aircraft while the feed still reported a different, stale one for the same flight) -
      // so a `wrong_aircraft` miss is also checked directly against that same record before being treated as real.
      problem = null;
    } else if (problem?.kind === 'not_assigned' && manifest) {
      // Aeroconomy's manifest exists but has not been assigned to an aircraft yet - if the owner has switched the
      // auto-manifest feature on, try to fix that directly rather than only wait and warn (see `tryAutoAssignManifest`).
      // Only ever onto the aircraft the airline's own sheet names for this leg (`view.job.tailNumber`) - never onto
      // whatever aircraft the pilot merely happens to be sitting in - and only once the sheet's own leg agrees with
      // Aeroconomy's own manifest about which airport this leg departs from (`leg?.dep`).
      await this.tryAutoAssignManifest(panel, airlineId, flight, manifest, jobId, view.job.code, view.job.tailNumber, leg?.dep ?? null, now);
      problem = airframeProblem(flight, manifest);
    }

    if (!problem) {
      this.notDetectedSince.delete(trackKey);
      this.manifestGraceSince.delete(trackKey);
      this.clearGraceSince('detect', trackKey);
      this.clearGraceSince('manifest', trackKey);
      if (leg && discordId) await this.tellResolved(panel, view, leg, jobId, discordId, flight, now);
      this.d.store.clearAirframeWarned(jobId);
      next.set(jobId, 'ok');
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: ok`);
      return;
    }

    if (problem.kind === 'not_detected') {
      this.manifestGraceSince.delete(trackKey);
      this.clearGraceSince('manifest', trackKey);
      const firstSeenAt = this.notDetectedSince.get(trackKey) ?? this.loadGraceSince('detect', trackKey) ?? now;
      this.notDetectedSince.set(trackKey, firstSeenAt);
      this.setGraceSince('detect', trackKey, firstSeenAt);
      if (since(firstSeenAt, now) < DETECTION_GRACE_MS) {
        next.set(jobId, 'detecting');
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: not_detected, still within the catch-up grace period`);
        return;
      }
    } else if (problem.kind === 'no_manifest' || problem.kind === 'not_assigned') {
      this.notDetectedSince.delete(trackKey);
      this.clearGraceSince('detect', trackKey);
      if (!departedNow) {
        // Still at the gate: Aeroconomy has nothing to assign to a leg that has not begun yet, so this is not a problem in
        // the making and the grace clock does not even start - see `departed`'s own doc comment.
        this.manifestGraceSince.delete(trackKey);
        this.clearGraceSince('manifest', trackKey);
        next.set(jobId, 'not_departed');
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: ${problem.kind}, but not departed yet - nothing to check`);
        return;
      }
      const firstSeenAt = this.manifestGraceSince.get(trackKey) ?? this.loadGraceSince('manifest', trackKey) ?? now;
      this.manifestGraceSince.set(trackKey, firstSeenAt);
      this.setGraceSince('manifest', trackKey, firstSeenAt);
      if (since(firstSeenAt, now) < MANIFEST_GRACE_MS) {
        next.set(jobId, 'assigning');
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: ${problem.kind}, still within the manifest catch-up grace period`);
        return;
      }
    } else {
      this.notDetectedSince.delete(trackKey);
      this.manifestGraceSince.delete(trackKey);
      this.clearGraceSince('detect', trackKey);
      this.clearGraceSince('manifest', trackKey);
    }

    next.set(jobId, problem);
    this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: ${problem.kind}`);
    if (leg && discordId) await this.tellPilot(panel, view, leg, jobId, discordId, now, flight, problem);
  }

  /** Whether Aeroconomy's own public per-pilot lock (not the live feed) already has this pilot in an aircraft of this airline's -
   *  see `checkFlight`'s use of this against a `not_detected` miss. False on anything short of a clear yes: no lock at all, a
   *  lock with a different airline, or the request itself failing - the existing grace period and warning are the fallback
   *  either way, so there is nothing to tell apart here between "asked and the answer was no" and "could not ask". */
  private async isLockedToThisAirline(pilotId: number, airlineId: number): Promise<boolean> {
    try {
      const owner = await this.d.aero.pilotAircraftOwner(pilotId);
      return owner !== null && owner.airlineId === airlineId;
    } catch (e) {
      this.log.debug(`[airframeMonitor] Could not check Aeroconomy's own lock for pilot ${pilotId}`, e);
      return false;
    }
  }

  /** Whether Aeroconomy's own public per-pilot aircraft record (not the live feed) already agrees the pilot is in the exact
   *  aircraft serial the leg's manifest has assigned - see `checkFlight`'s use of this against a `wrong_aircraft` miss. False
   *  on anything short of a clear match: no lock at all, a lock with a different airline, a serial the page did not give, or
   *  the request itself failing - the existing fallback (waiting for the live feed itself to catch up) still stands either way. */
  private async matchesAssignedSerial(pilotId: number, airlineId: number, manifestSerial: number): Promise<boolean> {
    try {
      const aircraft = await this.d.aero.pilotAircraft(pilotId);
      return aircraft !== null && aircraft.airlineId === airlineId && aircraft.serial === manifestSerial;
    } catch (e) {
      this.log.debug(`[airframeMonitor] Could not check Aeroconomy's own aircraft record for pilot ${pilotId}`, e);
      return false;
    }
  }

  /**
   * Silently loads this leg's own manifest onto the aircraft the pilot is currently confirmed to be in, when the owner has
   * switched the auto-manifest feature on (off by default - host/settings.ts's `autoManifest`) and Aeroconomy's manifest for
   * this leg exists but has not been assigned to an aircraft yet (`not_assigned`). There is nothing to apply for `no_manifest`
   * (no manifest id exists at all to load) - this is only ever reached for `not_assigned`, which already has one.
   *
   * Deliberately narrow about *which* aircraft: this only ever loads onto the one the airline's own sheet names for this leg
   * (`sheetTailNumber`, `Job.tailNumber`), matched against Aeroconomy's own `registration` for the aircraft the pilot is
   * locked to (`sameTailNumber` - casing/punctuation-insensitive, since the sheet and Aeroconomy need not agree on exactly
   * how a tail number is written). Never onto "whatever aircraft the pilot happens to be in" - being locked to one of the
   * airline's own aircraft is necessary but not sufficient; per instruction, assigning the wrong one would be worse than
   * leaving it for the ordinary wait-and-warn path. A leg the sheet gives no tail number for is left alone entirely (nothing
   * to confirm against), the same as a pilot not locked to an eligible aircraft at all.
   *
   * Never overrides an existing entry, either: if the aircraft already has *any* manifest loaded (`aircraft.contractId`,
   * from the same pilot-page read as the tail number check above - not the one this method is about to load, any manifest
   * at all), this leaves it alone regardless of whether it looks right or wrong - per instruction, a manually-placed entry
   * is never this bot's to second-guess, let alone replace. There is no reread-and-unload dance to "fix" it either; a
   * human put it there, a human takes it off.
   *
   * Also deliberately narrow about *where*: per instruction, a manifest is tied to its own departure airfield on
   * Aeroconomy's side - a manifest starting at KORD can only ever be loaded while the aircraft is actually at KORD, which
   * Aeroconomy itself refuses otherwise (a hard lock on their end, not something this bot could bypass even by mistake).
   * This still checks it up front anyway (`manifest.dep` against the sheet's own `legDep` for this leg), both to avoid
   * spending an attempt - and a slice of Aeroconomy's own tight rate limit - on a load this bot can already tell is doomed,
   * and to give a clearer reason in the log than Aeroconomy's own generic refusal would. The case this guards against: a
   * positioning leg for this same tail number got cancelled (or otherwise never flown) partway through the sheet's own
   * chain, leaving the aircraft sitting wherever it last actually was - not wherever the schedule now assumes it is - so
   * the next leg's own manifest, which Aeroconomy still expects to start from the *planned* departure airport, would
   * otherwise be tried (and refused) against an aircraft that was never there to begin with. Not a full position check -
   * there is no real telemetry for that here - just the cheapest signal already on hand that the schedule and
   * Aeroconomy's own manifest still agree on where this leg starts.
   *
   * Tried at most once every `AUTO_MANIFEST_RETRY_MS` per job (`autoManifestGate`, the user's own "check every 5 minutes"),
   * not on every 60-second poll - so a refusal (say, the pilot not actually locked to an eligible aircraft of this airline
   * yet) does not hammer Aeroconomy's own rate limit every poll. On success, patches the cached manifest's own
   * `aircraftSerial` in place so this and every poll before the next full/partial cache reread already sees it assigned,
   * rather than reporting `not_assigned` for several more minutes purely because Aeroconomy's own manifest list has not been
   * reread yet. Never throws: same as every other Aeroconomy read here, a failure is only logged and left for the next
   * attempt.
   */
  private async tryAutoAssignManifest(panel: Panel, airlineId: number, flight: AirlineFlight, manifest: AeroFlight, jobId: number, jobCode: string, sheetTailNumber: string | null, legDep: string | null, now: number): Promise<void> {
    const manifestId = manifest.id;
    const pilotId = flight.pilotId;
    if (this.d.autoManifestEnabled?.() !== true || !this.d.aeroWrite || pilotId === null || manifestId === undefined) return;
    if (!sheetTailNumber) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest - the sheet names no tail number for this leg, so there's no specific aircraft to confirm against; leaving it to the ordinary wait-and-warn path`);
      return;
    }
    if (!legDep || !sameAirport(manifest.dep, legDep)) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest - Aeroconomy's own manifest departs from ${manifest.dep}, not ${legDep ?? 'a known airport'} as the sheet's own leg has it; the aircraft may not actually be there yet (a cancelled or unflown earlier leg would do this), so leaving it alone rather than trying a load Aeroconomy would likely refuse anyway`);
      return;
    }
    const gateKey = String(jobId);
    if (!this.autoManifestGate.ready(gateKey, now)) return;
    this.autoManifestGate.fail(gateKey, now); // marks the attempt itself (succeed or not) - see this method's own doc comment.
    try {
      const aircraft = await this.d.aero.pilotAircraft(pilotId);
      if (!aircraft || aircraft.airlineId !== airlineId || aircraft.serial === null) {
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest - pilot is not (yet) locked to an aircraft of this airline, nothing to load onto`);
        return;
      }
      if (aircraft.contractId !== null) {
        // Never overrides whatever is already loaded, correct-looking or not - see this method's own doc comment.
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest - aircraft ${aircraft.registration ?? aircraft.serial} already has a manifest loaded (contract ${aircraft.contractId}), so leaving it alone rather than touching an existing entry`);
        return;
      }
      if (!aircraft.registration || !sameTailNumber(aircraft.registration, sheetTailNumber)) {
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest - pilot's own aircraft (${aircraft.registration ?? `serial ${aircraft.serial}`}) does not match the sheet's assigned tail number (${sheetTailNumber}) for this leg, leaving it alone`);
        return;
      }
      // Logged for verification, not used to decide anything here: Aeroconomy's own `airborne` flag alongside the live feed's
      // groundspeed/phase-based guess (flightEtas.ts's `isMoving`), so the two can be compared against real traffic - see
      // docs/KNOWN-ISSUES.md's "unused aircraft fields" finding, which proposed `airborne` as a possible second signal for
      // departure detection but stopped short of wiring it into any decision without first seeing whether it actually agrees.
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest - aircraft ${aircraft.serial} (${aircraft.registration}), Aeroconomy airborne=${String(aircraft.airborne)}, live feed moving=${String(isMoving(flight))}`);
      const outcome = await this.d.aeroWrite.loadManifest(airlineId, aircraft.serial, manifestId);
      if (!outcome.ok) {
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest - ${outcome.reason}`);
        return;
      }
      manifest.aircraftSerial = outcome.serial;
      this.log.info(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest loaded manifest ${manifest.id} onto aircraft ${outcome.serial} (${aircraft.registration}, matching the sheet's own tail number)`);
    } catch (e) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${jobCode}: auto-manifest attempt failed`, e);
    }
  }

  /**
   * The idle-aircraft half of the auto-manifest feature (off by default, the same switch as `tryAutoAssignManifest` above):
   * once a tail number's own open jobs for today are all flown - or it never had any - loads the following day's first open
   * job's own manifest onto that aircraft directly, so it is sitting there ready rather than waiting for a pilot to notice it
   * missing once they taxi out. Per instruction: "at the end of the day or when all that day's manifests have been flown for
   * that aircraft, ... load the first manifest for each aircraft for the following day" - the same three safeguards as the
   * reactive half (tail number match, departure airport agreeing, never overriding an existing manifest), just reached from
   * an aircraft sitting empty rather than a pilot already locked to one (see `tryIdleAutoAssignManifest`).
   *
   * "Today is done" is read the same way everywhere else here does a day (services/reminders.ts's `startOfUtcDay`/`DAY_MS`):
   * the earliest still-open job for a tail number, by its own `availableFrom` - if that is today or already overdue, this
   * tail number still has something due, so nothing is touched; only once the earliest open one is tomorrow or later is a
   * load even tried, onto that one job. A tail number with no open jobs left at all, or whose earliest one gives no date to
   * go by, is left alone too - nothing to act on, or nothing to safely tell which day it's for.
   *
   * Reads the airline's whole fleet (`AirframeMonitorDeps.fleet`) to find each aircraft by its own tail number - unlike the
   * reactive half, there is no pilot locked to it to ask Aeroconomy through instead. That read is its own couple of
   * Aeroconomy requests, so this whole pass is throttled to once every `IDLE_MANIFEST_CHECK_MS` per airline
   * (`idleManifestGate`), not tried on every 60-second poll, and only one fleet read is made per pass however many tail
   * numbers are due a look.
   */
  private async checkIdleAircraft(entry: { abbr: string; airlineId: number; panels: Panel[] }, now: number): Promise<void> {
    if (this.d.autoManifestEnabled?.() !== true || !this.d.aeroWrite || !this.d.fleet) return;
    if (!this.cacheRefreshedAt.has(entry.airlineId)) return; // nothing read yet to match a job's own window against
    const gateKey = String(entry.airlineId);
    if (!this.idleManifestGate.ready(gateKey, now)) return;
    this.idleManifestGate.fail(gateKey, now); // marks the attempt itself - see `idleManifestGate`'s own doc comment.

    const byTail = new Map<string, JobView[]>();
    for (const panel of entry.panels) {
      for (const view of this.d.store.listOpenJobViews(panel.id)) {
        if (view.job.tailNumber) byTail.set(view.job.tailNumber, [...(byTail.get(view.job.tailNumber) ?? []), view]);
      }
    }
    if (byTail.size === 0) return;

    // Of each tail number's own open jobs, the earliest by availableFrom - and only when that one is not due until tomorrow
    // or later is this tail number's "today" actually done; one with nothing dated to go on is left alone rather than guessed at.
    const dayStart = startOfUtcDay(now);
    const due: JobView[] = [];
    for (const views of byTail.values()) {
      const dated = views.filter((v) => v.job.availableFrom !== null).sort((a, b) => (a.job.availableFrom as number) - (b.job.availableFrom as number));
      const next = dated[0];
      if (next && (next.job.availableFrom as number) >= dayStart + DAY_MS) due.push(next);
    }
    if (due.length === 0) return;

    let fleet: AeroAircraft[];
    try {
      fleet = (await this.d.fleet(entry.panels[0] as Panel)).aircraft;
    } catch (e) {
      this.log.debug(`[airframeMonitor] ${entry.abbr}: could not read the fleet for the idle-aircraft auto-manifest pass`, e);
      return;
    }

    for (const view of due) {
      const panel = entry.panels.find((p) => p.id === view.job.panelId);
      if (!panel) continue;
      try {
        await this.tryIdleAutoAssignManifest(panel, entry.airlineId, fleet, view);
      } catch (e) {
        this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest attempt failed`, e);
      }
    }
  }

  /**
   * Loads a leg's own manifest onto the aircraft the airline's own sheet names for it (`view.job.tailNumber`), found in the
   * airline's whole fleet rather than through a pilot already locked to it - see `checkIdleAircraft`'s own doc comment for
   * why, and when this is even tried. Shares every safeguard `tryAutoAssignManifest` already applies for the reactive half
   * of this feature: never onto an aircraft carrying any manifest already (`aircraft.contractId`), never guessed at when more
   * than one manifest could be this leg's (`manifestForWindow`'s own `'ambiguous'`), and never for a leg whose matching
   * manifest already has another aircraft's serial on it (nothing to apply - the same restriction `tryAutoAssignManifest`
   * already has for `no_manifest`). Only for a job of exactly one leg: there is no live flight here to say which leg of a
   * multi-leg job is current, so a job with more than one is simply left to the reactive check once it is actually flown.
   */
  private async tryIdleAutoAssignManifest(panel: Panel, airlineId: number, fleet: readonly AeroAircraft[], view: JobView): Promise<void> {
    const tail = view.job.tailNumber;
    if (!tail || !this.d.aeroWrite || view.job.availableFrom === null || view.job.deadline === null) return;
    if (view.legs.length !== 1) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - more than one leg, so there is no live flight to say which one is current; leaving this to the reactive check once it is actually flown`);
      return;
    }
    const leg = view.legs[0]!;

    const aircraft = fleet.find((a) => a.registration && sameTailNumber(a.registration, tail));
    if (!aircraft) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - no aircraft in this airline's own fleet carries tail number ${tail}`);
      return;
    }
    if (typeof aircraft.contractId === 'number') {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - aircraft ${aircraft.registration ?? aircraft.serial} already has a manifest loaded (contract ${aircraft.contractId}), so leaving it alone rather than touching an existing entry`);
      return;
    }
    // `contractId` left out entirely (as opposed to read and found null) means this fleet read did not actually say whether
    // the aircraft already carries a manifest - not the same as confirming it has none. Never assumed safe either way.
    if (aircraft.contractId === undefined) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - this fleet read did not say whether aircraft ${aircraft.registration ?? aircraft.serial} already carries a manifest, so leaving it alone rather than assuming it does not`);
      return;
    }

    const manifests = [...(this.cache.get(airlineId)?.byFlightNo.values() ?? [])].flat();
    const manifest = manifestForWindow(manifests, leg.dep, leg.arr, view.job.availableFrom, view.job.deadline);
    if (manifest === null) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - no Aeroconomy manifest matches this leg's own airports and window`);
      return;
    }
    if (manifest === 'ambiguous') {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - more than one Aeroconomy manifest matches this leg's own airports and window; not guessing which`);
      return;
    }
    if (manifest.aircraftSerial !== undefined || manifest.id === undefined) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - the matching manifest is already assigned elsewhere, or has no id to load with`);
      return;
    }

    const outcome = await this.d.aeroWrite.loadManifest(airlineId, aircraft.serial, manifest.id);
    if (!outcome.ok) {
      this.log.debug(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest - ${outcome.reason}`);
      return;
    }
    manifest.aircraftSerial = outcome.serial;
    this.log.info(`[airframeMonitor] ${panel.airlineName} ${view.job.code}: idle-aircraft auto-manifest loaded manifest ${manifest.id} onto aircraft ${outcome.serial} (${aircraft.registration}, tail number ${tail}) ahead of the following day`);
  }

  /** DMs whoever holds this leg, mandatorily: unless they have already been told about this episode, or a recent attempt to reach them already failed. */
  private async tellPilot(panel: Panel, view: JobView, leg: LegView, jobId: number, discordId: string, now: number, flight: AirlineFlight, problem: AirframeProblem): Promise<void> {
    if (!this.d.send) return;
    if (this.d.store.wasAirframeWarned(jobId, discordId)) return;
    if (!this.failedAt.ready(`${jobId}:${discordId}`, now)) return;

    let ok = false;
    try {
      ok = await this.d.send(discordId, warningText(panel, view.job.code, flight.callsign ?? view.job.code, leg.dep, leg.arr, problem));
    } catch (e) {
      this.log.debug(`[airframeMonitor] Could not send a warning to ${discordId}`, e);
    }
    if (!ok) {
      this.failedAt.fail(`${jobId}:${discordId}`, now);
      return;
    }
    this.failedAt.clear(`${jobId}:${discordId}`);
    this.d.store.markAirframeWarned(jobId, discordId, now);
    this.log.info(`[airframeMonitor] Told ${discordId} about ${view.job.code}: ${problem.kind}`);
  }

  /** DMs whoever was warned about this leg's last episode, once it clears, so they are not left wondering whether it ended up
   *  counting - mirrors `tellPilot`'s own once-per-episode and retry-after-failure gating, under its own key so the two never
   *  interfere with each other. Does nothing if this pilot was never warned to begin with (nothing to say "never mind" about). */
  private async tellResolved(panel: Panel, view: JobView, leg: LegView, jobId: number, discordId: string, flight: AirlineFlight, now: number): Promise<void> {
    if (!this.d.send) return;
    if (!this.d.store.wasAirframeWarned(jobId, discordId)) return;
    if (!this.failedAt.ready(`resolved:${jobId}:${discordId}`, now)) return;

    let ok = false;
    try {
      ok = await this.d.send(discordId, resolvedText(panel, view.job.code, flight.callsign ?? view.job.code, leg.dep, leg.arr));
    } catch (e) {
      this.log.debug(`[airframeMonitor] Could not send the all-clear to ${discordId}`, e);
    }
    if (ok) this.failedAt.clear(`resolved:${jobId}:${discordId}`);
    else this.failedAt.fail(`resolved:${jobId}:${discordId}`, now);
  }

  /** The first time this process touches an airline, loads back whatever manifest map was last persisted for it (see the module
   *  doc), so a routine restart can use known-good data right away instead of starting blind. Does nothing once this process has
   *  either loaded or itself read something for this airline - never overwrites a fresher in-memory read with an older saved one. */
  private loadPersistedCacheIfNeeded(airlineId: number): void {
    if (this.cache.has(airlineId) || this.cacheRefreshedAt.has(airlineId)) return;
    const persisted = this.d.store.loadAirframeManifests(airlineId);
    if (!persisted) return;
    const byFlightNo = new Map<string, AeroFlight[]>();
    const contractOf = new Map<string, number>();
    for (const m of persisted.manifests) {
      byFlightNo.set(m.number, [...(byFlightNo.get(m.number) ?? []), m]);
      contractOf.set(m.number, m.contractId);
    }
    this.cache.set(airlineId, { byFlightNo, contractOf });
    this.cacheRefreshedAt.set(airlineId, persisted.refreshedAt);
    this.log.debug(`[airframeMonitor] Loaded the manifest map for airline ${airlineId} from what was last persisted (${persisted.manifests.length} flight(s), as of ${new Date(persisted.refreshedAt).toISOString()})`);
  }

  /** Kicks off a full rebuild of this airline's flight-number -> manifest map when it is due, without waiting for it: the next poll or two reads whatever is cached, stale or not. */
  private ensureCacheFresh(airlineId: number, now: number): void {
    if (this.refreshing.has(airlineId)) return;
    const refreshedAt = this.cacheRefreshedAt.get(airlineId);
    if (refreshedAt !== undefined && since(refreshedAt, now) < CACHE_REFRESH_MS) return;
    const p = this.fullRefresh(airlineId)
      .catch((e) => this.log.debug(`[airframeMonitor] Could not rebuild the manifest map for airline ${airlineId}`, e))
      .finally(() => this.refreshing.delete(airlineId));
    this.refreshing.set(airlineId, p);
  }

  private async fullRefresh(airlineId: number): Promise<void> {
    const contracts = await this.d.aero.airlineContracts(airlineId);
    const byFlightNo = new Map<string, AeroFlight[]>();
    const contractOf = new Map<string, number>();
    const flat: Array<AeroFlight & { contractId: number }> = [];
    for (const contract of contracts) {
      for (const flight of await this.d.aero.manifests(contract.id)) {
        byFlightNo.set(flight.number, [...(byFlightNo.get(flight.number) ?? []), flight]);
        contractOf.set(flight.number, contract.id);
        flat.push({ ...flight, contractId: contract.id });
      }
    }
    this.cache.set(airlineId, { byFlightNo, contractOf });
    const refreshedAt = this.now();
    this.cacheRefreshedAt.set(airlineId, refreshedAt);
    this.d.store.replaceAirframeManifests(airlineId, flat, refreshedAt);
    this.log.debug(`[airframeMonitor] Rebuilt the manifest map for airline ${airlineId}: ${contracts.length} contract(s), ${byFlightNo.size} flight number(s)`);
  }

  /** Re-reads just the one contract a flight number is already known to come from, so a flight that has just started taxiing gets fresh manifest data without a full rescan. Does nothing for a flight number the last full read never saw: that can only wait for the next one. */
  private async refreshOneFlightNo(airlineId: number, flightNo: string): Promise<void> {
    const contractId = this.cache.get(airlineId)?.contractOf.get(flightNo);
    if (contractId === undefined) return;
    try {
      const manifests = await this.d.aero.manifests(contractId);
      const cached = this.cache.get(airlineId);
      if (!cached) return;
      for (const [no, ms] of groupByFlightNo(manifests)) cached.byFlightNo.set(no, ms);
      this.d.store.replaceAirframeManifestsForContract(airlineId, contractId, manifests);
      this.log.debug(`[airframeMonitor] Brought the manifest read for ${flightNo} forward (contract ${contractId}) after it started taxiing out`);
    } catch (e) {
      this.log.debug(`[airframeMonitor] Could not bring the manifest read for ${flightNo} forward`, e);
    }
  }

  /** Kicks off an early read of a sheet-linked panel's own schedule when a pilot not already covered by an earlier one starts
   *  taxiing out, without waiting for it. Covers that pilot for this panel once asked, whether or not the read itself succeeds -
   *  a failed read is no more likely to succeed on an immediate second try, and the panel still catches up at its usual hourly
   *  slot regardless. */
  private refreshSheetForTaxiOut(panel: Panel, pilotId: number): void {
    if (panel.sheetId === null || !this.d.refresher) return;
    let covered = this.sheetCoveredPilots.get(panel.id);
    if (covered?.has(pilotId)) return;
    if (!covered) {
      covered = new Set();
      this.sheetCoveredPilots.set(panel.id, covered);
    }
    covered.add(pilotId);
    const p = this.d.refresher
      .refresh(panel)
      .then(() => this.log.debug(`[airframeMonitor] Brought ${panel.airlineName}'s own schedule forward after a flight started taxiing out`))
      .catch((e) => this.log.debug(`[airframeMonitor] Could not bring ${panel.airlineName}'s own schedule forward`, e))
      .finally(() => this.sheetRefreshing.delete(p));
    this.sheetRefreshing.add(p);
  }
}

function groupByFlightNo(manifests: readonly AeroFlight[]): Map<string, AeroFlight[]> {
  const out = new Map<string, AeroFlight[]>();
  for (const m of manifests) out.set(m.number, [...(out.get(m.number) ?? []), m]);
  return out;
}

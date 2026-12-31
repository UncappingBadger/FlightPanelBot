/**
 * 1.0's flight-plan safety net: while a flight is in the air, compares FsHub's live feed against the panel's own landing window
 * and, when the trajectory would land meaningfully too early or too late, works out whether a speed change alone (within what the
 * aircraft can actually do) would fix it, and DMs whoever holds that leg once per such episode - by a real Discord reservation, or
 * (`pilotNames.ts`'s `legHolderId`) by the airline's own sheet when nobody has reserved it but the name on it is unambiguously
 * theirs - (see `Advisory` for exactly what it does and does not know, and the altitude caveat in particular; see `adviceText`
 * for exactly what the DM says).
 *
 * A flight still climbing out is left alone entirely (`stillClimbingOut`): FsHub's own live ETA is worked out from the current
 * groundspeed, which during the climb is nowhere near cruise - projected over the whole remaining distance, that reads as a
 * dramatic false "late" within moments of take-off, not a real trend worth telling anyone about.
 */
import type { JobView, LegView, Panel, Store } from '../db/store.js';
import { plainText, routeText, truncate, ts } from '../util/format.js';
import { envelopeFor, type AircraftEnvelope } from './aircraftPerformance.js';
import type { SendDm } from './departureWarnings.js';
import { callsignCode, isOwnFlight, matchFlight } from './flightEtas.js';
import type { AirlineFlight, LiveFeed } from '../fshub/liveFeed.js';
import { NOTICE_HINT } from './notices.js';
import { appNow, since } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';
import type { SimbriefClient } from '../simbrief/client.js';
import { legHolderId } from './pilotNames.js';
import { matchesLeg, remainingWind } from './simbriefWind.js';
import { RetryGate } from '../util/retryGate.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** After an advisory DM could not be delivered (closed DMs), try again after this long, same as the departure warning's own retry. */
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;

/** How far inside the window a corrected landing should aim for, rather than straight at the edge: an estimate that drifts a
 *  little after the suggestion is followed should still land inside the window, not just outside it the other way. */
export const TARGET_BUFFER_MS = 15 * MINUTE;
/** How far outside the window a live ETA has to be before it is worth a word at all, by default (an owner setting to change
 *  this does not exist yet: see the module doc). Tighter than the hour of grace a completed flight is judged by elsewhere
 *  (flightMatch.ts's WINDOW_GRACE_MS) on purpose: this is meant to catch a developing problem while there is still time to fix
 *  it, not just confirm one that has already happened. */
export const ADVISORY_GRACE_DEFAULT_MS = 15 * MINUTE;
/** The feed is asked at most this often for one airline. Shares LiveFeed's own 20-second cache with FlightEtas/LiveTracker's
 *  polls of the very same endpoint, so running this alongside them does not mean extra requests to FsHub most of the time. */
const POLL_MS = 60_000;

/**
 * What the bot can say about one flight that is trending outside its window. Every figure here comes straight from FsHub's live
 * feed and the aircraft's known (or guessed) performance; none of it is measured on the ground, and in particular:
 *
 * - There is no fuel figure anywhere in the live feed, so a suggestion is never checked against how much fuel is left to burn.
 * - There is no wind-aloft figure either. `windComponentKt` is not measured; it is backed out from FsHub's own distance/ETA
 *   figures against the reported true airspeed (see `impliedGroundspeed`), so it carries whatever smoothing or lag FsHub's own
 *   tracker already has, and it only describes the wind on the current track at the current altitude, not a different one.
 *   When the pilot holding the leg has given a SimBrief pilot ID (see pilotForm.ts) and that account's latest filed plan is for
 *   this very leg, `forecastWindComponentKt` carries something better for the suggestion below: SimBrief's own per-waypoint
 *   forecast, averaged over whatever of the route is still ahead (see `simbriefWind.ts`'s `remainingWind`). It is still only
 *   a forecast, filed before departure, not a measurement either.
 * - There is no altitude-performance chart (by type and weight) or wind-aloft-by-level data, so a required speed the aircraft's
 *   own cruise band cannot reach is reported as exactly that (`reachableBySpeedAlone: false`) and nothing more: the bot does not
 *   guess whether climbing or descending would actually help, only that speed alone within the normal band would not.
 */
export interface Advisory {
  jobId: number;
  code: string;
  legNo: number;
  callsign: string;
  aircraftIcao: string | null;
  dep: string;
  arr: string;
  /** How the live trajectory compares with the window: negative means projected early, positive means projected late, in minutes. */
  deviationMinutes: number;
  early: boolean;
  liveEtaAt: number;
  windowFrom: number;
  windowTo: number;
  /** The point just inside the window the suggestion aims for, rather than straight at the edge (`TARGET_BUFFER_MS`). */
  targetAt: number;
  currentTasKt: number | null;
  distanceToGoNm: number | null;
  /** FsHub's own distance/ETA, turned into a groundspeed (see `impliedGroundspeed`). Null when either figure is missing. */
  impliedGroundspeedKt: number | null;
  /** Positive is a tailwind component, negative a headwind component, on the current track right now. Null without a groundspeed. */
  windComponentKt: number | null;
  /** SimBrief's own forecast tailwind component for whatever is left of the route, when the leg holder has filed one for this leg
   *  (see the caveat above); null otherwise, including when it is simply not known one way or the other. Preferred over
   *  `windComponentKt` for `suggestedTasKt` when present. */
  forecastWindComponentKt: number | null;
  envelope: AircraftEnvelope;
  /** The true airspeed that would land at `targetAt` instead, clamped to what the aircraft can do. Null when it could not be worked out at all (distance or TAS not known yet). */
  suggestedTasKt: number | null;
  /** Whether `suggestedTasKt` is actually enough on its own, or the unclamped figure needed was outside the aircraft's cruise band. Null alongside a null `suggestedTasKt`. */
  reachableBySpeedAlone: boolean | null;
}

/**
 * The groundspeed FsHub's own distance-to-go and ETA imply right now, in knots: not measured directly, just the speed that
 * would cover `distanceToGoNm` in `etaMinutes`. Null when either figure is missing, or the ETA is near enough zero (about to
 * land) that the division would be meaningless.
 */
export function impliedGroundspeed(distanceToGoNm: number | null, etaMinutes: number | null): number | null {
  if (distanceToGoNm === null || etaMinutes === null || etaMinutes < 1) return null;
  return (distanceToGoNm / etaMinutes) * 60;
}

export interface CorrectionInputs {
  now: number;
  liveEtaAt: number;
  windowFrom: number;
  windowTo: number;
  distanceToGoNm: number | null;
  /** True airspeed, in knots. */
  tasKt: number | null;
  /** From `impliedGroundspeed(distanceToGoNm, etaMinutes)`; passed in rather than worked out here, since this function is not
   *  given `etaMinutes` (only `liveEtaAt`, which already folds it in). */
  impliedGroundspeedKt: number | null;
  /** SimBrief's own forecast tailwind component for the route still ahead, already worked out by the caller (this function does
   *  no fetching of its own); null, or left out, when there is none to use. Preferred over the implied `windComponentKt` for
   *  `suggestedTasKt`. */
  forecastWindComponentKt?: number | null;
  envelope: AircraftEnvelope;
  /** How far outside the window counts as worth telling a pilot about, in ms. */
  graceMs: number;
}

/**
 * The pure decision: is this flight's live ETA enough outside its window to be worth a word, and if so what true airspeed (when
 * it can be worked out at all) would land it a little inside the edge instead of right on it (`TARGET_BUFFER_MS`), clamped to what
 * the aircraft can actually do.
 *
 * Returns null when the ETA is within grace of the window: there is nothing to say. Otherwise always returns an `Advisory` shape
 * (minus the four fields the caller fills in, which only it knows): even with no distance or TAS yet, the deviation itself is
 * still worth reporting, just with every figure after it null, because the bot does not guess at those.
 */
export function correctionFor(i: CorrectionInputs): Omit<Advisory, 'jobId' | 'code' | 'legNo' | 'callsign' | 'aircraftIcao' | 'dep' | 'arr'> | null {
  const early = i.liveEtaAt < i.windowFrom - i.graceMs;
  const late = i.liveEtaAt > i.windowTo + i.graceMs;
  if (!early && !late) return null;

  const deviationMinutes = Math.round((i.liveEtaAt - (early ? i.windowFrom : i.windowTo)) / MINUTE);
  const targetAt = early ? i.windowFrom + TARGET_BUFFER_MS : i.windowTo - TARGET_BUFFER_MS;

  const base = {
    deviationMinutes,
    early,
    liveEtaAt: i.liveEtaAt,
    windowFrom: i.windowFrom,
    windowTo: i.windowTo,
    targetAt,
    currentTasKt: i.tasKt,
    distanceToGoNm: i.distanceToGoNm,
    envelope: i.envelope,
    impliedGroundspeedKt: i.impliedGroundspeedKt,
    windComponentKt: i.tasKt !== null && i.impliedGroundspeedKt !== null ? i.impliedGroundspeedKt - i.tasKt : null,
    forecastWindComponentKt: i.forecastWindComponentKt ?? null,
    suggestedTasKt: null,
    reachableBySpeedAlone: null,
  };

  const hoursToTarget = (targetAt - i.now) / HOUR;
  // Without a known speed, a known distance, or any real time left before the target, a figure would only be a guess.
  if (i.tasKt === null || i.distanceToGoNm === null || hoursToTarget <= 0) return base;

  const requiredGs = i.distanceToGoNm / hoursToTarget;
  // SimBrief's own forecast for the rest of the route, when there is one, beats a wind backed out of FsHub's live feed for a
  // forward-looking figure like this one; failing that, no wind reading at all (the very first look at a flight) is assumed
  // zero rather than left out, so there is still something to suggest - windComponentKt stays null so that assumption is visible.
  const requiredTas = requiredGs - (base.forecastWindComponentKt ?? base.windComponentKt ?? 0);
  const clamped = Math.min(i.envelope.cruiseMaxKt, Math.max(i.envelope.cruiseMinKt, requiredTas));
  const reachable = Math.abs(clamped - requiredTas) < 1; // within rounding of what was actually needed

  return { ...base, suggestedTasKt: Math.round(clamped), reachableBySpeedAlone: reachable };
}

/**
 * Whether a flight is still climbing out, rather than far enough into the flight for its live ETA to mean anything: a trajectory
 * projected from climb-speed groundspeed reads as badly "late" within seconds of take-off, long before the aircraft is anywhere
 * near its cruise speed, so an advisory worked out from it would be a false alarm about the climb, not a real one about the
 * flight. FsHub's own phase settles this outright for `take_off`/`climbing` (definitely still climbing) and for any other named
 * phase (`cruise`, `descending`, `on_approach`, ...; definitely not), but it can also read `calculating` for a long time even
 * well after reaching cruise (a long-haul was seen at 37,000 ft and 494 knots still `calculating` hours in - see liveFeed.ts) -
 * for that, and for no phase at all yet, speed and altitude against the aircraft's own cruise band settle it instead, the speed
 * side only when `envelope.classKnown` - a type neither aircraftPerformance.ts nor its broader aircraftSpeeds.ts class table has
 * ever heard of falls back to a typical airliner's band regardless of how slow the real aircraft actually cruises, and
 * comparing a genuinely slow type's real speed against that wrong band would read as "still climbing" for the rest of the
 * flight, not just the first few minutes of it. The altitude side is unaffected either way: it compares against the flight's
 * own filed cruise level, never a guess.
 *
 * `trustAmbiguousPhase` (default on) gates only that `calculating`/no-phase fallback, never the definite `take_off`/`climbing`
 * phases above it: a caller that has already seen this same flight settle into a definite non-climb phase at least once passes
 * `false` so a later noisy `calculating` reading - slow and low exactly the way a genuine descent also is - is not mistaken for
 * a second climb, while a flight genuinely re-climbing (a go-around, reported as the definite phase `climbing` again) is still
 * always caught by the first check regardless.
 *
 * `nearRouteStart` (default on, since without a known route distance there is nothing to check it against) is the other half
 * of telling an ambiguous-phase climb from an ambiguous-phase early descent: a slow, low reading only looks like a climb when
 * barely any of the route has been covered yet. A caller that knows how much of the route is already behind the aircraft
 * (`distanceToGoNm` against the job's own planned distance) passes `false` once that is no longer true, so a flight that has
 * already flown a real fraction of its route is never read as still climbing out just because `calculating` came back again.
 */
export function stillClimbingOut(
  flight: Pick<AirlineFlight, 'phase' | 'speedKts' | 'altitudeFt' | 'cruiseLevel'>,
  envelope: AircraftEnvelope,
  trustAmbiguousPhase = true,
  nearRouteStart = true,
): boolean {
  if (flight.phase === 'take_off' || flight.phase === 'climbing') return true;
  if (flight.phase !== null && flight.phase !== 'calculating') return false;
  if (!trustAmbiguousPhase || !nearRouteStart) return false;
  if (envelope.classKnown && flight.speedKts != null && flight.speedKts < envelope.cruiseMinKt * 0.9) return true;
  if (flight.cruiseLevel != null && flight.altitudeFt != null && flight.altitudeFt < flight.cruiseLevel * 100 * 0.9) return true;
  return false;
}

interface MatchedFlight {
  flight: AirlineFlight;
  view: JobView;
  legNo: number;
  leg: LegView;
  windowFrom: number;
  windowTo: number;
}

/** What the DM says. Always hedges: this is FsHub's live feed turned into an estimate, never a measurement, and the pilot's own
 *  judgement and fuel state always come first. */
export function adviceText(panel: Pick<Panel, 'airlineName'>, advisory: Advisory): string {
  const airline = plainText(truncate(panel.airlineName, 60));
  const route = routeText([{ dep: advisory.dep, arr: advisory.arr }]);
  const flownAs = advisory.callsign !== advisory.code ? ` (flying as ${advisory.callsign})` : '';
  const windowLine = `Its window is ${ts(advisory.windowFrom, 't')} to ${ts(advisory.windowTo, 't')}; right now it looks like landing ${ts(advisory.liveEtaAt, 't')} (${ts(advisory.liveEtaAt, 'R')}).`;
  const lines = [
    `✈️ **${airline}**: **${advisory.code}** (${route})${flownAs} is trending **${advisory.early ? 'EARLY' : 'LATE'}** by about ${Math.abs(advisory.deviationMinutes)} min against its window.`,
    windowLine,
  ];
  if (advisory.currentTasKt !== null && advisory.impliedGroundspeedKt !== null) {
    const wind = advisory.windComponentKt === null ? null : advisory.windComponentKt >= 0 ? `a ${Math.round(advisory.windComponentKt)} kt tailwind component` : `a ${Math.round(-advisory.windComponentKt)} kt headwind component`;
    lines.push(`Flying at ${Math.round(advisory.currentTasKt)} kt TAS${advisory.aircraftIcao ? ` (${advisory.aircraftIcao})` : ''}, implying a groundspeed of about ${Math.round(advisory.impliedGroundspeedKt)} kt${wind ? ` - ${wind} on this track` : ''}.`);
  }
  if (advisory.forecastWindComponentKt !== null) {
    const forecast = advisory.forecastWindComponentKt >= 0 ? `a ${Math.round(advisory.forecastWindComponentKt)} kt tailwind` : `a ${Math.round(-advisory.forecastWindComponentKt)} kt headwind`;
    lines.push(`Your own filed flight plan forecasts ${forecast} component for the rest of the route - the suggestion below uses that instead of today's implied figure.`);
  }
  if (advisory.suggestedTasKt !== null) {
    const verb = advisory.early ? 'Slowing to' : 'Speeding up to';
    lines.push(`${verb} about **${advisory.suggestedTasKt} kt TAS** would be expected to land it a little inside the window instead of right on the edge.`);
    if (!advisory.reachableBySpeedAlone) {
      lines.push("That's about as far as this aircraft's normal cruise speed goes either way - a different altitude or route might help more than speed alone, but this doesn't have the data to work that out for you.");
    }
  } else {
    lines.push("There isn't yet enough of a read on your speed or distance to suggest a figure.");
  }
  lines.push("This is only an estimate from FsHub's live feed, not a measurement - it knows nothing of your fuel state, so always fly what's safe over what closes the gap.");
  lines.push(NOTICE_HINT);
  return lines.join('\n');
}

export interface FlightAdvisorDeps {
  store: Store;
  feed: Pick<LiveFeed, 'airlineFlights'>;
  /** DMs the pilot holding the leg. Left out, nothing is ever sent: advisories are only computed and logged (how `run()` behaved before this was wired up). */
  send?: SendDm;
  /** Reads a pilot's own filed OFP for `forecastWindComponentKt` (see the `Advisory` doc). Left out, every advisory falls back
   *  to the implied, algebraic wind component, exactly as before this was wired up. */
  simbrief?: Pick<SimbriefClient, 'latestOfp'>;
  logger?: Logger;
  now?: () => number;
  /** How far outside the window counts as worth an advisory, in ms; `ADVISORY_GRACE_DEFAULT_MS` when left out. */
  graceMs?: number;
  /** The server owner's own on/off switch for the early/late landing-time advisory (the Flight monitoring options page), read
   *  live so a flip takes effect without a restart. Left out, or returning anything but `false`, means on. Off, `run()` does no
   *  feed reads at all and clears whatever it last knew, rather than leaving stale advisories behind. */
  enabled?: () => boolean;
}

/**
 * Follows the same airlines' own in-air flights FlightEtas does (reusing its matching: `isOwnFlight`, `matchFlight`), and for
 * each one checks whether the live ETA is trending meaningfully outside the flight's landing window. See the module doc and
 * `Advisory` for exactly what each advisory does and does not know.
 */
export class FlightAdvisor {
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly graceMs: number;
  private lastPollAt: number | null = null;
  /** The advisories from the most recent pass, by job ID (one leg flown at a time, so one advisory per job is enough). */
  private current = new Map<number, Advisory>();
  private readonly failedAt = new RetryGate(RETRY_AFTER_FAILURE_MS);
  /** Job IDs that have been seen, at least once, in a phase that definitely is not a climb (`stillClimbingOut`'s own first two
   *  checks: anything named other than `take_off`/`climbing`). Once a job is in here, a later poll reading `calculating` or no
   *  phase at all - FsHub's own quirk, not a real regression into the climb - is never again read as still climbing out by
   *  `stillClimbingOut`'s speed/altitude fallback: without this, a flight already settled into descent that happens to be slow
   *  and below its filed cruise level (which a genuine descent always is) would otherwise look exactly like a climb and have its
   *  own, possibly genuinely late or early, advisory wrongly swallowed. Pruned to the jobs actually matched each pass, so a job
   *  that finishes or stops being followed does not linger here forever. */
  private readonly pastClimb = new Set<number>();

  constructor(private readonly d: FlightAdvisorDeps) {
    this.now = d.now ?? appNow;
    this.log = d.logger ?? silentLogger;
    this.graceMs = d.graceMs ?? ADVISORY_GRACE_DEFAULT_MS;
  }

  /** Every advisory live right now, across every panel. */
  all(): Advisory[] {
    return [...this.current.values()];
  }

  /** This flight's advisory right now, or null when it is not trending outside its window (or is not followed at all). */
  forJob(jobId: number): Advisory | null {
    return this.current.get(jobId) ?? null;
  }

  /** One pass over every panel that follows flights live. Returns how many advisories are live after this pass (not how many
   *  are new: see the debug log for that, while 1.0 is still being checked against real flights). */
  async run(): Promise<number> {
    if (this.d.enabled?.() === false) {
      this.current = new Map();
      return 0;
    }
    const now = this.now();
    if (this.lastPollAt !== null && since(this.lastPollAt, now) < POLL_MS) return this.current.size;
    this.lastPollAt = now;

    const byAirline = new Map<string, Panel[]>();
    for (const panel of this.d.store.listAllPanels()) {
      const abbr = callsignCode(panel);
      if (!panel.liveTracking || !abbr) continue;
      byAirline.set(abbr, [...(byAirline.get(abbr) ?? []), panel]);
    }

    const next = new Map<number, Advisory>();
    const seenJobs = new Set<number>();
    const codes = [...byAirline.keys()];
    const results = await Promise.allSettled(codes.map((abbr) => this.d.feed.airlineFlights(abbr)));
    for (const [i, abbr] of codes.entries()) {
      const panels = byAirline.get(abbr) as Panel[];
      const r = results[i]!;
      if (r.status === 'rejected') {
        this.log.debug(`[flightAdvisor] live feed (${abbr}): ${r.reason instanceof Error ? r.reason.message : r.reason}`);
        continue;
      }
      const own = r.value.filter((f) => isOwnFlight(f, abbr));
      this.log.debug(`[flightAdvisor] ${abbr}: ${own.length} of ${r.value.length} live flight(s) are this airline's own`);
      for (const panel of panels) await this.checkPanel(panel, own, now, next, seenJobs);
    }

    for (const jobId of this.pastClimb) if (!seenJobs.has(jobId)) this.pastClimb.delete(jobId);
    this.current = next;
    return next.size;
  }

  private async checkPanel(panel: Panel, own: AirlineFlight[], now: number, next: Map<number, Advisory>, seenJobs: Set<number>): Promise<void> {
    const views = this.d.store.listOpenJobViews(panel.id);
    const matched: MatchedFlight[] = [];
    for (const flight of own) {
      const m = matchFlight(flight, views, now, this.d.store);
      if (!m) continue;
      const windowFrom = m.view.job.availableFrom;
      const windowTo = m.view.job.deadline;
      if (windowFrom === null || windowTo === null || flight.etaMinutes === null) {
        this.log.debug(`[flightAdvisor] ${panel.airlineName} ${m.view.job.code}: no window or no ETA yet, nothing to check`);
        continue;
      }
      const leg = m.view.legs.find((l) => l.legNo === m.legNo)!;
      matched.push({ flight, view: m.view, legNo: m.legNo, leg, windowFrom, windowTo });
    }

    // Each flight's SimBrief lookup is independent of every other's, so they are worth asking for together rather than
    // one at a time - this is the only await in the loop below that isn't already resolved.
    const forecasts = await Promise.all(matched.map((m) => this.forecastWind(m.leg, m.flight)));

    for (const [i, { flight, view, legNo, leg, windowFrom, windowTo }] of matched.entries()) {
      const jobId = view.job.id;
      const code = view.job.code;
      seenJobs.add(jobId);
      if (flight.phase !== null && flight.phase !== 'calculating' && flight.phase !== 'take_off' && flight.phase !== 'climbing') this.pastClimb.add(jobId);
      const liveEtaAt = now + flight.etaMinutes! * MINUTE;
      const impliedGs = impliedGroundspeed(flight.distanceToGoNm ?? null, flight.etaMinutes);
      const envelope = envelopeFor(flight.aircraftIcao ?? null);
      // Barely any of the route behind it yet, within rounding - a real initial climb never gets far at all before reaching
      // cruise. Left true (trusted) without a known planned distance to check against: there is nothing to rule it out with.
      const totalNm = view.job.distanceNm;
      const nearRouteStart = totalNm === null || flight.distanceToGoNm == null || flight.distanceToGoNm >= totalNm * 0.85;
      if (stillClimbingOut(flight, envelope, !this.pastClimb.has(jobId), nearRouteStart)) {
        this.log.debug(
          `[flightAdvisor] ${panel.airlineName} ${code}: still climbing out (phase ${flight.phase ?? 'unknown'}${flight.speedKts != null ? `, ${Math.round(flight.speedKts)} kt` : ''}${flight.altitudeFt != null ? `, ${Math.round(flight.altitudeFt)} ft` : ''}), not a reliable read yet`,
        );
        // Unlike the in-grace case below, this is not a confirmed resolution of whatever episode may already be live - it is
        // only an inconclusive read (an ambiguous phase whose speed/altitude still looks like a climb). Left as it is, so a
        // single noisy poll reading `climbing` again mid-episode cannot clear an already-sent advisory and have it resend.
        continue;
      }
      const result = correctionFor({
        now, liveEtaAt, windowFrom, windowTo,
        distanceToGoNm: flight.distanceToGoNm ?? null, tasKt: flight.speedKts ?? null,
        impliedGroundspeedKt: impliedGs, forecastWindComponentKt: forecasts[i]!, envelope, graceMs: this.graceMs,
      });
      if (!result) {
        this.log.debug(`[flightAdvisor] ${panel.airlineName} ${code}: ETA ${new Date(liveEtaAt).toISOString()} is within grace of the window ${new Date(windowFrom).toISOString()}-${new Date(windowTo).toISOString()}`);
        // Back inside grace: this episode is over, so being told about it again counts as a new one.
        this.d.store.clearAdvised(jobId);
        continue;
      }
      const advisory: Advisory = { ...result, jobId, code, legNo, callsign: flight.callsign ?? code, aircraftIcao: flight.aircraftIcao ?? null, dep: leg.dep, arr: leg.arr };
      next.set(jobId, advisory);
      this.log.debug(
        `[flightAdvisor] ${panel.airlineName} ${code} (${flight.aircraftIcao ?? 'unknown type'}): projected ${advisory.early ? 'EARLY' : 'LATE'} by ${Math.abs(advisory.deviationMinutes)} min` +
          ` (TAS ${advisory.currentTasKt ?? '?'} kt, implied GS ${advisory.impliedGroundspeedKt?.toFixed(0) ?? '?'} kt, wind component ${advisory.windComponentKt?.toFixed(0) ?? 'unknown'} kt${advisory.forecastWindComponentKt !== null ? `, SimBrief forecast ${advisory.forecastWindComponentKt.toFixed(0)} kt` : ''}, envelope ${advisory.envelope.cruiseMinKt}-${advisory.envelope.cruiseMaxKt} kt${advisory.envelope.known ? '' : ' (class estimate)'})` +
          (advisory.suggestedTasKt === null
            ? ' -- no speed/distance yet, cannot suggest a figure'
            : ` -- suggest ${advisory.suggestedTasKt} kt TAS${advisory.reachableBySpeedAlone ? '' : ' (outside the normal cruise band: speed alone may not be enough)'}`),
      );
      await this.tellPilot(panel, view, legNo, jobId, now, advisory);
    }
  }

  /** SimBrief's own forecast tailwind component for whatever of `leg` is still ahead, when the leg's holder has given a SimBrief
   *  pilot ID (see pilotForm.ts) and that account's latest filed plan turns out to be for this very leg. Null whenever any of
   *  that does not hold - nobody holds the leg, they gave no ID, SimBrief has nothing for it, it is for a different route, or
   *  the flight's own altitude/distance are not known yet - never guessed at. */
  private async forecastWind(leg: LegView, flight: AirlineFlight): Promise<number | null> {
    if (!this.d.simbrief) return null;
    const discordId = legHolderId(this.d.store, leg);
    if (!discordId) return null;
    const simbriefId = this.d.store.getSimbriefId(discordId);
    if (simbriefId === null) return null;
    const ofp = await this.d.simbrief.latestOfp(simbriefId);
    if (!ofp || !matchesLeg(ofp, leg.dep, leg.arr)) return null;
    if (flight.distanceToGoNm == null || flight.altitudeFt == null) return null;
    return remainingWind(ofp, flight.distanceToGoNm, flight.altitudeFt)?.tailwindKt ?? null;
  }

  /** DMs whoever holds this leg, unless they have opted out, already been told about this episode, this advisory has no
   *  `send` wired up (log-only), or a recent attempt to reach them already failed. */
  private async tellPilot(panel: Panel, view: JobView, legNo: number, jobId: number, now: number, advisory: Advisory): Promise<void> {
    if (!this.d.send) return;
    const leg = view.legs.find((l) => l.legNo === legNo);
    const discordId = leg ? legHolderId(this.d.store, leg) : null;
    if (!discordId) {
      this.log.debug(`[flightAdvisor] ${panel.airlineName} ${advisory.code}: nobody holds this leg, nothing to DM`);
      return;
    }
    if (!this.d.store.wantsNotice(discordId, 'advisory')) return;
    if (this.d.store.wasAdvised(jobId, discordId)) return;
    if (!this.failedAt.ready(`${jobId}:${discordId}`, now)) return;

    let ok = false;
    try {
      ok = await this.d.send(discordId, adviceText(panel, advisory));
    } catch (e) {
      this.log.debug(`[flightAdvisor] Could not send an advisory to ${discordId}`, e);
    }
    if (!ok) {
      this.failedAt.fail(`${jobId}:${discordId}`, now);
      return;
    }
    this.failedAt.clear(`${jobId}:${discordId}`);
    this.d.store.markAdvised(jobId, discordId, now);
    this.log.info(`[flightAdvisor] Told ${discordId} that ${advisory.code} is trending ${advisory.early ? 'early' : 'late'} by ${Math.abs(advisory.deviationMinutes)} min`);
  }
}

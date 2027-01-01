import type { AeroconomyClient } from '../aeroconomy/client.js';
import type { JobView, Panel, Store } from '../db/store.js';
import { normalizeFlightNumber } from '../jobs/types.js';
import { durationText, mention, plainText, routeText, truncate, ts } from '../util/format.js';
import { silentLogger, type Logger } from '../util/log.js';
import { TAXI_OUT_PHASE, type AirframeMonitor } from './airframeMonitor.js';
import { trustedFshubId } from './autoComplete.js';
import { isMoving } from './flightEtas.js';
import { confirmationsFor } from './flightMatch.js';
import type { FlightTime, FlightTimes } from './flightTime.js';
import type { JobService } from './jobs.js';
import type { LiveStatus, LiveTracker } from './liveTracker.js';
import { NOTICE_HINT } from './notices.js';
import { legHolderId } from './pilotNames.js';
import { lockedLine, manifestLine, preflightStatus, type PreflightStatus } from './preflightCheck.js';
import { appNow } from '../util/clock.js';
import { RetryGate } from '../util/retryGate.js';

/** How many minutes before the latest take-off a pilot is warned, when the server has not chosen. */
export const DEPART_WARNING_DEFAULT_MINUTES = 30;
export const DEPART_WARNING_MIN_MINUTES = 5;
export const DEPART_WARNING_MAX_MINUTES = 180;

/** After a warning could not be delivered (closed DMs), try again after this long. */
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;
/** How often the one-time "sheet name doesn't resolve" debug lines (`loggedAmbiguousSheetName`,
 *  `loggedUnreachableRadarCheck`) are allowed to repeat, once a day rather than never again - a sheet name that
 *  stays wrong for days is still worth a reminder in the log, not just a single line the first time it was seen. */
const LOG_REMINDER_MS = 24 * 3_600_000;
/** Flight times learned from FsHub are kept this long. */
const ROUTE_TIME_KEEP_MS = 180 * 86_400_000;
const PRUNE_EVERY_MS = 24 * 3_600_000;

const MINUTE = 60_000;
/** The longest a flight (all its legs) is taken to last, so a deadline further off than this plus the warning time is not looked at yet. */
const MAX_FLIGHT_MS = 48 * 3_600_000;

/** One leg still to fly and how long it takes. */
export interface LegTime {
  legNo: number;
  dep: string;
  arr: string;
  time: FlightTime;
}

/** When a person has to take off, and what that was worked out from. */
export interface DeparturePlan {
  view: JobView;
  deadline: number;
  /** The latest take-off (epoch ms) that still lands inside the window, flying every leg from here on one after the other. */
  latest: number;
  legs: LegTime[];
  totalMinutes: number;
}

/** Sends one person a private message. Returns true if it went out. */
export type SendDm = (discordId: string, content: string) => Promise<boolean>;

type Target = { discordId: string; kind: 'pilot' | 'backup'; fromLeg: number; flownBy: string[] };

/**
 * Warns the pilot of a flight, and its backup, shortly before the latest moment they could take off and still land inside the
 * flight's window: the window's end less how long the flight takes. How long it takes comes from FsHub flights of the same route
 * where there are some, and from the distance between the airports otherwise (see flightTime.ts), and the warning says which.
 *
 * Where FsHub's live feed says a pilot is already in the air on this flight (or on one with no flight plan filed), they are not warned.
 * Without the feed it cannot see a pilot who is flying (FsHub shows a flight only once it has landed), so the warning says to ignore
 * it in that case. A flight whose legs FsHub already shows flown is counted from the first leg still to fly. Each person is warned once
 * per flight, and not at all once the latest take-off has passed. A flight whose time cannot be worked out (an airport with no
 * known position and no flight of that route seen) is not warned about: the bot does not guess.
 *
 * Who to warn is worked out by `pilotNames.ts`'s `legHolderId`: whoever holds the leg in Discord, or - for a flight nobody has
 * reserved, only named in the airline's own sheet - whoever that name unambiguously belongs to. A flight only named in the sheet
 * for someone the bot cannot tie to one Discord account is not warned about either, for the same reason: it does not guess.
 *
 * At the same moment, on a panel with live tracking on, the pilot about to fly (never the backup, who isn't expected to be connected
 * yet) is also told whether FsHub actually has radar contact with their aircraft - a confirmation it does, or a warning it does not
 * and so the flight will not track on Aeroconomy until it does. This one is mandatory: it has no notice preference to turn off, since
 * its entire point is to catch the case where nothing is watching. It also fires the moment FsHub's own feed shows the pilot
 * taxiing out (`TAXI_OUT_PHASE`), regardless of how far off the flight's own deadline still is: most pilots depart well ahead of
 * their own deadline, so gating this purely on that deadline (as it originally was) could miss the point entirely - a flight that
 * took off hours early would never have been checked at all before it was already in the air. That override still waits for the
 * flight's own window to open (`availableFrom`), though: "ahead of the deadline" means early within the flight's own life, not
 * before it is even flyable - a stray "taxiing" reading from FsHub the day before is not cause to send a mandatory message about
 * a flight nobody could have legitimately started yet.
 *
 * Once told at all, a later change is told too - especially contact confirmed once then lost, which is exactly as much a
 * developing problem as never having it in the first place, and the entire reason this check exists at all.
 */
export class DepartureWarnings {
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly failedAt = new RetryGate(RETRY_AFTER_FAILURE_MS);
  private readonly radarFailedAt = new RetryGate(RETRY_AFTER_FAILURE_MS);
  private lastPrune = 0;
  /** Which (panel, sheet name) pairs got their debug line for not being tied to exactly one Discord account, so a name that
   *  stays wrong does not log again every poll - but, per `LOG_REMINDER_MS`, does still log again once a day, rather than
   *  only ever once for the life of the process: a name that stays wrong for days is still worth a reminder. */
  private readonly loggedAmbiguousSheetName = new RetryGate(LOG_REMINDER_MS);
  /** Which (panel, sheet name) pairs got their debug line for the mandatory radar-contact check reaching its own trigger
   *  (the flight actually moving) with nobody to run it against - same reasoning and cadence as `loggedAmbiguousSheetName`. */
  private readonly loggedUnreachableRadarCheck = new RetryGate(LOG_REMINDER_MS);
  private readonly live: Pick<LiveTracker, 'statusOf'> | null;
  private readonly aero: Pick<AeroconomyClient, 'pilotAircraftOwner'> | null;
  private readonly airframe: Pick<AirframeMonitor, 'statusFor' | 'cacheWarm' | 'hasDeparted'> | null;
  private readonly radarOn?: () => boolean;
  private readonly lockedOn?: () => boolean;
  private readonly manifestOn?: () => boolean;

  constructor(
    private readonly store: Store,
    private readonly jobs: JobService,
    private readonly times: Pick<FlightTimes, 'forLeg'>,
    private readonly send: SendDm,
    opts: {
      now?: () => number;
      logger?: Logger;
      live?: Pick<LiveTracker, 'statusOf'>;
      aero?: Pick<AeroconomyClient, 'pilotAircraftOwner'>;
      airframe?: Pick<AirframeMonitor, 'statusFor' | 'cacheWarm' | 'hasDeparted'>;
      /** The server owner's own on/off switches for the three preflight checks (the Preflight options page), read live so a
       *  flip takes effect without a restart; left out, or returning anything but `false`, means on. `radarOn` gates the whole
       *  mandatory radar-contact DM, since that message exists to report radar contact in the first place. */
      radarOn?: () => boolean;
      lockedOn?: () => boolean;
      manifestOn?: () => boolean;
    } = {},
  ) {
    this.now = opts.now ?? appNow;
    this.log = opts.logger ?? silentLogger;
    this.live = opts.live ?? null;
    this.aero = opts.aero ?? null;
    this.airframe = opts.airframe ?? null;
    this.radarOn = opts.radarOn;
    this.lockedOn = opts.lockedOn;
    this.manifestOn = opts.manifestOn;
  }

  /**
   * What the live feed says about the people this warning is about: whether one of them is in the air on this flight now, and
   * whether every one of them is known not to be. (Someone with no flight plan filed counts as flying this flight if they are in the air.)
   */
  private seen(ids: string[], plan: DeparturePlan, openJobs: readonly JobView[], now: number): { flying: boolean; grounded: boolean } {
    const statuses = ids.map((id) => ({ id, status: this.live?.statusOf(id) ?? null }));
    const flying = statuses.some(({ id, status }) => status !== null && status.state === 'airborne' && flyingThis(status, plan, openJobs, id, now));
    const grounded = statuses.length > 0 && statuses.every(({ status }) => status !== null && status.state !== 'airborne');
    return { flying, grounded };
  }

  /**
   * Who may need warning about this flight, and from which leg each of them is flying on. `done` is this flight's own entry of
   * `confirmationsFor`'s result, when the caller already has it (computing it again for the same flight would repeat several
   * queries for nothing): left out, it is worked out here instead.
   */
  private targets(panel: Panel, view: JobView, now: number, done = confirmationsFor(this.store, panel, [view], now).get(view.job.id)): Target[] {
    const remaining = view.legs.filter((l) => !done?.has(l.legNo)).sort((a, b) => a.legNo - b.legNo);
    if (remaining.length === 0) return [];
    const out = new Map<string, Target>();
    for (const leg of remaining) {
      const discordId = legHolderId(this.store, leg);
      if (discordId && !out.has(discordId)) out.set(discordId, { discordId, kind: 'pilot', fromLeg: leg.legNo, flownBy: [] });
      else if (!discordId && leg.sheetHolder) {
        const key = `${panel.id}:${leg.sheetHolder}`;
        if (this.loggedAmbiguousSheetName.ready(key, now)) {
          this.loggedAmbiguousSheetName.fail(key, now);
          this.log.debug(`${panel.airlineName} ${view.job.code} leg ${leg.legNo}: the sheet names "${leg.sheetHolder}", but that isn't tied to exactly one Discord account, so nobody can be warned`);
        }
      }
    }
    const flyers = [...new Set(remaining.flatMap((l) => { const id = legHolderId(this.store, l); return id ? [id] : []; }))];
    const backup = view.backup;
    if (backup && !out.has(backup.discordId) && flyers.length > 0) {
      out.set(backup.discordId, { discordId: backup.discordId, kind: 'backup', fromLeg: (remaining[0] as { legNo: number }).legNo, flownBy: flyers });
    }
    return [...out.values()];
  }

  /**
   * The latest take-off for the flight from this leg on, or null when the flight has no end to its window or the time of a leg
   * cannot be worked out. `done` is this flight's own entry of `confirmationsFor`'s result, when the caller already has it
   * (computing it again for the same flight would repeat several queries for nothing): left out, it is worked out here instead.
   */
  async plan(panel: Panel, view: JobView, fromLeg: number, now: number, done = confirmationsFor(this.store, panel, [view], now).get(view.job.id)): Promise<DeparturePlan | null> {
    const deadline = view.job.deadline;
    if (deadline === null) return null;
    const legs: LegTime[] = [];
    for (const leg of [...view.legs].sort((a, b) => a.legNo - b.legNo)) {
      if (leg.legNo < fromLeg || done?.has(leg.legNo)) continue;
      const time = await this.times.forLeg(panel, leg.dep, leg.arr, view.job.aircraft);
      if (!time) return null;
      legs.push({ legNo: leg.legNo, dep: leg.dep, arr: leg.arr, time });
    }
    if (legs.length === 0) return null;
    const totalMinutes = legs.reduce((sum, l) => sum + l.time.minutes, 0);
    return { view, deadline, latest: deadline - totalMinutes * MINUTE, legs, totalMinutes };
  }

  /** One pass over every panel. Returns how many warnings went out. */
  async run(): Promise<number> {
    const now = this.now();
    if (now - this.lastPrune > PRUNE_EVERY_MS) {
      this.lastPrune = now;
      this.store.pruneRouteTimes(now - ROUTE_TIME_KEEP_MS);
    }
    let sent = 0;
    for (const panel of this.store.listAllPanels()) {
      if (panel.departWarningMinutes <= 0) continue;
      const lead = panel.departWarningMinutes * MINUTE;
      // The radar-contact check needs a real live tracker to tell offline from on: without one there is nothing to check, so it is
      // left out entirely rather than warning everyone on the panel that nothing can be seen.
      const radarEnabled = panel.liveTracking && this.live !== null && this.radarOn?.() !== false;
      // Shared by every flight of this panel checked below, rather than read again for each one (neither depends on which flight
      // it is). Worked out at most once, and only if a flight of this panel actually needs it.
      let panelLookups: { ferryFlightIds: Set<number>; used: Map<number, number> } | undefined;
      const lookups = () => (panelLookups ??= { ferryFlightIds: this.store.ferryFlightIds(panel.id), used: this.store.listFshubUsed(panel.id) });
      const openJobs = this.jobs.open(panel.id);
      for (const view of openJobs) {
        const job = view.job;
        try {
          // A deadline already passed does NOT skip the job: the mandatory radar-contact check below still has to catch a pilot
          // taxiing out late, cutting it close against (or past) their own deadline - which is exactly the case its own
          // taxi-out override exists for (see this class's doc comment). Only the ordinary, optional departure-time warning
          // needs the deadline still ahead, and that is gated per-target below, not here.
          if (job.completedAt !== null || job.deadline === null) continue;
          if (job.deadline - now > MAX_FLIGHT_MS + lead) continue; // no flight takes this long, so the time to warn is a long way off
          // Worked out once for this flight and passed to both `targets` and `plan` below, rather than each working it out again for itself.
          const done = confirmationsFor(this.store, panel, [view], now, panel.fshubConfirm && panel.fshubAirlineId !== null ? { panelLookups: lookups() } : undefined).get(job.id);
          const all = this.targets(panel, view, now, done);
          const pending = all.filter((t) => {
            // Someone who has turned these warnings off is left alone, and not marked as warned: if they turn them back on before the
            // latest take-off, they are still warned in time.
            if (!this.store.wantsNotice(t.discordId, 'takeoff')) return false;
            if (this.store.wasWarned(job.id, t.discordId)) return false;
            return this.failedAt.ready(`${job.id}:${t.discordId}`, now);
          });
          // Only whoever is about to fly it themselves has a connection of their own to check - a backup isn't expected to be
          // sitting in a cockpit yet. Mandatory, so no notice-preference filter here, unlike `pending` above. Not filtered by
          // whether this pilot was already told: once told at all, still watched for a later change - see the loop below. A flight
          // whose own window has not opened yet is left alone even if FsHub shows the pilot moving: that "taxiing out" override
          // exists to catch someone departing ahead of their own deadline, not ahead of the flight's own available-from date
          // (the same test `divertOverride.ts` uses for "not open yet").
          const notOpenYet = job.availableFrom !== null && job.availableFrom > now;
          const pendingRadar = radarEnabled && !notOpenYet ? all.filter((t) => t.kind === 'pilot' && this.radarFailedAt.ready(`${job.id}:${t.discordId}`, now)) : [];
          if (pending.length === 0 && pendingRadar.length === 0) {
            // `targets` above found nobody to check at all: every leg's sheet name, where it has one, isn't tied to exactly one
            // Discord account. The mandatory radar-contact check would otherwise silently never even notice this flight moving -
            // so once it actually does, log that it would have run, the same way `targets` already logs the name itself not
            // resolving. Uses `airframe`'s own, separate flight-matching (airframeMonitor.ts), since there is no Discord
            // account here to look up `live.statusOf` with in the first place.
            if (radarEnabled && all.length === 0 && this.airframe?.hasDeparted(job.id)) {
              const remaining = view.legs.filter((l) => !done?.has(l.legNo));
              const unresolved = remaining.find((l) => !legHolderId(this.store, l) && l.sheetHolder);
              if (unresolved) {
                const key = `${panel.id}:${unresolved.sheetHolder}`;
                if (this.loggedUnreachableRadarCheck.ready(key, now)) {
                  this.loggedUnreachableRadarCheck.fail(key, now);
                  this.log.debug(
                    `${panel.airlineName} ${job.code}: would check for radar contact now that it has started moving, but the sheet name "${unresolved.sheetHolder}" isn't tied to exactly one Discord account, so there is nobody to check`,
                  );
                }
              }
            }
            continue;
          }

          const plans = new Map<number, DeparturePlan | null>();
          const planFor = async (fromLeg: number): Promise<DeparturePlan | null> => {
            if (!plans.has(fromLeg)) plans.set(fromLeg, await this.plan(panel, view, fromLeg, now, done));
            return plans.get(fromLeg)!;
          };

          for (const target of pending) {
            const plan = await planFor(target.fromLeg);
            if (!plan || now >= plan.latest || now < plan.latest - lead) continue;

            const seen = this.seen(target.kind === 'pilot' ? [target.discordId] : target.flownBy, plan, openJobs, now);
            if (seen.flying) continue; // already in the air on it: nothing to warn about
            const content = target.kind === 'pilot' ? pilotWarning(panel, plan, seen.grounded) : backupWarning(panel, plan, target.flownBy, seen.grounded);
            let ok = false;
            try {
              ok = await this.send(target.discordId, content);
            } catch (e) {
              this.log.debug(`Could not send a departure warning to ${target.discordId}`, e);
            }
            if (!ok) {
              this.failedAt.fail(`${job.id}:${target.discordId}`, now);
              continue;
            }
            this.failedAt.clear(`${job.id}:${target.discordId}`);
            this.store.markWarned(job.id, target.discordId, now);
            this.log.info(`Warned a ${target.kind} that ${job.code} must take off by ${new Date(plan.latest).toISOString()}`);
            sent++;
          }

          for (const target of pendingRadar) {
            const plan = await planFor(target.fromLeg);
            if (!plan) continue;
            // Whoever this pilot actually is flying right now, but only if it is this very flight: without that check, a pilot
            // already taxiing out on one reservation would have this flight's own "regardless of deadline" override fire for
            // every other open job they hold too, reporting that unrelated flight's own radar contact and Aeroconomy lock as
            // if they were this one's.
            const raw = this.live!.statusOf(target.discordId);
            const status = raw && flyingThis(raw, plan, openJobs, target.discordId, now) ? raw : null;
            // Either FsHub's phase becoming TAXI_OUT_PHASE, or the aircraft's own position genuinely changing while still on the
            // ground, counts as taxiing out - the same two-signal reasoning airframeMonitor.ts's `newLeg` trigger uses, for the
            // same reason: FsHub's phase can sit stuck on a prior leg's own ground phase right through a departure it should have
            // caught (see `isMoving`'s own doc comment).
            const taxiingOut = status?.phase === TAXI_OUT_PHASE || (status !== null && status.state !== 'airborne' && isMoving(status) === true);
            const lastState = this.store.radarCheckState(job.id, target.discordId);
            // Before this pilot has ever been told anything, wait for the same trigger as above - taxiing out, or the deadline
            // window, whichever comes first. Once told at all, there is no longer a window to wait for: a later change is worth
            // catching the moment it happens, not only once some window (already behind it by then) reopens this check.
            if (lastState === undefined && !taxiingOut && (now >= plan.latest || now < plan.latest - lead)) continue;

            const confirmed = status !== null && status.state !== 'offline';
            if (lastState === null) {
              // Told before, under a build too old to have recorded which: caught up to the current state without a message
              // of its own, so upgrading to this build is never itself read as a change in contact - see `radarCheckState`'s
              // own doc comment. A real change from here on is told about the same as any other.
              this.store.setRadarCheckState(job.id, target.discordId, confirmed, now);
              continue;
            }
            if (lastState === confirmed) continue; // nothing has changed since this pilot was last told

            // Trusted, not just whatever is on file: a self-typed FsHub ID the airline's own roster says belongs to a
            // different Discord account should read as "unknown" here too, the same as it already does for radar contact
            // above (`this.live`, via `LiveTracker`'s own use of `trustedFshubId`) - not confidently check, or report, the
            // lock status of an aircraft that may not even be this person's.
            const extra = await preflightStatus({ live: this.live, aero: this.aero, airframe: this.airframe, radarOn: this.radarOn, lockedOn: this.lockedOn, manifestOn: this.manifestOn }, panel, job.id, target.discordId, trustedFshubId(this.store, target.discordId));
            const content = confirmed ? radarContactConfirmed(panel, plan, extra) : radarContactMissing(panel, plan, extra);
            let ok = false;
            try {
              ok = await this.send(target.discordId, content);
            } catch (e) {
              this.log.debug(`Could not send a radar-contact ${confirmed ? 'confirmation' : 'warning'} to ${target.discordId}`, e);
            }
            if (!ok) {
              this.radarFailedAt.fail(`${job.id}:${target.discordId}`, now);
              continue;
            }
            this.radarFailedAt.clear(`${job.id}:${target.discordId}`);
            this.store.setRadarCheckState(job.id, target.discordId, confirmed, now);
            this.log.info(`Told ${target.discordId} that ${job.code} ${confirmed ? 'has' : 'does not have'} radar contact`);
            sent++;
          }
        } catch (e) {
          // One flight's check must not stop every other flight, of this panel or any other, from being checked this pass.
          this.log.warn(`Could not check ${job.code} of ${panel.airlineName} for a departure warning`, e);
        }
      }
    }
    return sent;
  }
}

/** How far past its own deadline a day-suffixed sibling's own window may still sit and be trusted as the live flight's match,
 *  when nothing among the candidates matches more precisely (exactly) - the same kind of grace `flightEtas.ts`'s `matchFlight`
 *  gives a live ETA against a job's own window (`LATE_MS` there), used here as a fallback rather than the main disambiguator. */
const STALE_SIBLING_GRACE_MS = 6 * 3_600_000;

/**
 * Whether a pilot in the air is flying this flight: yes unless they filed a plan for different airports. When the route alone
 * settles it - no other of the pilot's own open reservations shares the exact same route - that is trusted on its own, the
 * same as `flightEtas.ts`'s `matchFlight` trusts a single route match without even looking at the number filed (so a pilot
 * who files their own personal callsign, rather than the schedule's number, is not wrongly read as flying something else).
 * Only when two or more of the pilot's own reservations genuinely share the route does a filed flight number step in to tell
 * them apart, matched against each candidate's own `job.code`: an exact match wins outright; a day-suffixed match
 * (`WLF405-17NOV`) only wins when no sibling matches exactly (a bare number always points at today's occurrence over a dated
 * one still open from losing it to a newer row) and, failing that too, only while its own deadline is still a plausible fit
 * for right now. Nothing filed to narrow by, while genuinely ambiguous, is not guessed either way.
 */
function flyingThis(status: LiveStatus, plan: DeparturePlan, openJobs: readonly JobView[], discordId: string, now: number): boolean {
  if (!status.dep || !status.arr) return true;
  if (!plan.legs.some((l) => l.dep.toUpperCase() === status.dep && l.arr.toUpperCase() === status.arr)) return false;
  const siblings = openJobs.filter(
    (v) => v.job.completedAt === null && v.legs.some((l) => l.holder?.discordId === discordId && l.dep.toUpperCase() === status.dep && l.arr.toUpperCase() === status.arr),
  );
  if (siblings.length <= 1) return true; // only this job matches by route: nothing to disambiguate from, so the route match stands alone
  const numbers = [status.callsign, status.flightNo].flatMap((n) => (n ? (normalizeFlightNumber(n) ?? []) : []));
  if (numbers.length === 0) return false; // genuinely ambiguous, and nothing filed to narrow by: do not guess which one
  const code = plan.view.job.code;
  if (numbers.includes(code)) return true;
  const daySuffixed = numbers.some((number) => code.startsWith(`${number}-`) && /^\d{2}[A-Z]{3}$/.test(code.slice(number.length + 1)));
  if (!daySuffixed) return false;
  if (siblings.some((v) => numbers.includes(v.job.code))) return false; // a sibling matches exactly: this dated one is not the one filed for
  return plan.deadline === null || now <= plan.deadline + STALE_SIBLING_GRACE_MS;
}

/** The flight times, and where each came from. */
function timeLines(plan: DeparturePlan): string {
  const [only] = plan.legs;
  if (plan.legs.length === 1 && only) return `Flight time used: **${durationText(only.time.minutes)}**, ${only.time.basis}.`;
  return [
    'Flight times used:',
    ...plan.legs.map((l) => `• ${l.dep} → ${l.arr}: **${durationText(l.time.minutes)}**, ${l.time.basis}`),
    `Together **${durationText(plan.totalMinutes)}**, not counting time on the ground between legs.`,
  ].join('\n');
}

function headline(panel: Panel, plan: DeparturePlan): string {
  const airline = plainText(truncate(panel.airlineName, 60));
  const route = routeText(plan.legs.map((l) => ({ dep: l.dep, arr: l.arr })));
  return `⏰ **${airline}**: **${plan.view.job.code}** (${route})`;
}

/** What the pilot of a flight is told. */
export function pilotWarning(panel: Panel, plan: DeparturePlan, notInAir = false): string {
  return [
    `${headline(panel, plan)}: to land inside its window you need to take off by **${ts(plan.latest, 't')}** (${ts(plan.latest, 'R')}).`,
    `It has to be down by ${ts(plan.deadline, 'f')}. ${timeLines(plan)}`,
    notInAir
      ? "This is only a heads-up. FsHub's live feed doesn't show you in the air right now. If you can't fly it any more, give it back from **My flights** on the panel so someone else can."
      : "This is only a heads-up. If you have already taken off, ignore it: I only see a flight once FsHub shows it landed. If you can't fly it any more, give it back from **My flights** on the panel so someone else can.",
    NOTICE_HINT,
  ].join('\n');
}

/** What the backup pilot of a flight is told. */
export function backupWarning(panel: Panel, plan: DeparturePlan, flownBy: string[], notInAir = false): string {
  const who = flownBy.length > 0 ? `, flown by ${flownBy.map(mention).join(' and ')}` : '';
  return [
    `${headline(panel, plan)}${who}: you are down as its backup, and to land inside its window it has to take off by **${ts(plan.latest, 't')}** (${ts(plan.latest, 'R')}).`,
    `It has to be down by ${ts(plan.deadline, 'f')}. ${timeLines(plan)}`,
    notInAir
      ? "FsHub's live feed doesn't show the pilot in the air yet, so this may be the moment to check they are on their way."
      : "I can't see whether the pilot has gone (FsHub shows a flight only once it has landed), so this may be the moment to check they are on their way.",
    NOTICE_HINT,
  ].join('\n');
}

function radarHeadline(panel: Panel, plan: DeparturePlan): string {
  const airline = plainText(truncate(panel.airlineName, 60));
  const route = routeText(plan.legs.map((l) => ({ dep: l.dep, arr: l.arr })));
  return `📡 **${airline}**: **${plan.view.job.code}** (${route})`;
}

/** The extra lines on whether an aircraft is locked to the pilot and the leg's manifest is correct, when there is anything to say. */
function extraLines(extra?: Pick<PreflightStatus, 'locked' | 'manifest'>): string[] {
  if (!extra) return [];
  return [lockedLine(extra.locked), manifestLine(extra.manifest)].filter((l): l is string => l !== null);
}

/** What the pilot is told once FsHub is confirmed to have radar contact with their aircraft. Mandatory: no `NOTICE_HINT`, since
 *  there is nothing to switch off. `extra` adds whether an aircraft is locked to them and their manifest is correct, from the
 *  same check the "Preflight Checklist" button runs on demand (preflightCheck.ts) - left out, those two lines are left out too. */
export function radarContactConfirmed(panel: Panel, plan: DeparturePlan, extra?: Pick<PreflightStatus, 'locked' | 'manifest'>): string {
  return [
    `${radarHeadline(panel, plan)}: FsHub has radar contact with your aircraft, so this flight is being followed.`,
    ...extraLines(extra),
    'This is a mandatory safety check and cannot be switched off.',
  ].join('\n');
}

/** What the pilot is told when FsHub cannot be confirmed to have radar contact with their aircraft. Mandatory: no `NOTICE_HINT`. */
export function radarContactMissing(panel: Panel, plan: DeparturePlan, extra?: Pick<PreflightStatus, 'locked' | 'manifest'>): string {
  return [
    `${radarHeadline(panel, plan)}: FsHub does not have radar contact with your aircraft, so this flight will not track on Aeroconomy until it does.`,
    'Check the FsHub Lite Client is running and connected - your FsHub dashboard shows **Radar contact** once it has caught up with you.',
    ...extraLines(extra),
    'This is a mandatory safety check and cannot be switched off.',
  ].join('\n');
}

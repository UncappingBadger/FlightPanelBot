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
import type { Panel } from '../db/store.js';
import { airframeProblemText, type AirframeMonitor, type AirframeProblem } from './airframeMonitor.js';
import type { LiveStatus, LiveTracker } from './liveTracker.js';

/** Whether an aircraft is locked to the pilot on Aeroconomy right now: for this airline, a different one, none at all, or
 *  unknown (no Aeroconomy client wired up, no FsHub ID on file to ask with, or the request itself failed). */
export type LockStatus = 'this_airline' | 'other_airline' | 'none' | 'unknown';

export interface PreflightStatus {
  /** Null when live tracking is off for the panel, or nothing has been seen of this pilot yet. */
  radar: LiveStatus | null;
  trackingOn: boolean;
  locked: LockStatus;
  /** Null when nothing is known yet (not followed, or this airline's manifest cache has not completed its first read). */
  manifest: AirframeProblem | 'ok' | null;
}

export interface PreflightDeps {
  live: Pick<LiveTracker, 'statusOf'> | null;
  aero: Pick<AeroconomyClient, 'pilotAircraftOwner'> | null;
  airframe: Pick<AirframeMonitor, 'statusFor'> | null;
}

export async function preflightStatus(
  deps: PreflightDeps,
  panel: Pick<Panel, 'liveTracking' | 'fshubAirlineId'>,
  jobId: number,
  discordId: string,
  fshubId: number | null,
): Promise<PreflightStatus> {
  const radar = panel.liveTracking && deps.live ? deps.live.statusOf(discordId) : null;
  let locked: LockStatus = 'unknown';
  if (deps.aero && fshubId !== null) {
    try {
      const owner = await deps.aero.pilotAircraftOwner(fshubId);
      locked = owner === null ? 'none' : owner.airlineId === panel.fshubAirlineId ? 'this_airline' : 'other_airline';
    } catch {
      locked = 'unknown';
    }
  }
  const manifest = deps.airframe ? deps.airframe.statusFor(jobId) : null;
  return { radar, trackingOn: panel.liveTracking, locked, manifest };
}

/** The radar-contact line: a plain statement, not the confirmed/missing split departureWarnings.ts's own DM uses. */
export function radarLine(status: Pick<PreflightStatus, 'radar' | 'trackingOn'>): string {
  if (!status.trackingOn) return "ℹ️ Live tracking is off for this airline, so FsHub radar contact isn't checked.";
  if (!status.radar) return "ℹ️ FsHub radar contact hasn't been checked yet - give it a minute after taxiing out.";
  return status.radar.state === 'offline' ? '⚠️ FsHub does not have radar contact with your aircraft.' : '✅ FsHub has radar contact with your aircraft.';
}

/** The lock-status line, or null when nothing can be said (no Aeroconomy client wired up, or no FsHub ID on file to ask with). */
export function lockedLine(locked: LockStatus): string | null {
  if (locked === 'this_airline') return '✅ An aircraft is locked to you on Aeroconomy.';
  if (locked === 'other_airline') return '⚠️ You have an aircraft locked to you on Aeroconomy, but with a different airline.';
  if (locked === 'none') return '⚠️ No aircraft is locked to you on Aeroconomy yet.';
  return null;
}

/** The manifest-status line, or null when nothing can be said yet (not checked, or the manifest cache has not read at all). */
export function manifestLine(manifest: AirframeProblem | 'ok' | null): string | null {
  if (manifest === null) return null;
  if (manifest === 'ok') return "✅ Aeroconomy's manifest for this leg is correctly assigned to your aircraft.";
  return `⚠️ ${airframeProblemText(manifest)}`;
}

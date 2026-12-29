import type { SimbriefFix, SimbriefOfp, SimbriefWindLevel } from '../simbrief/client.js';

/**
 * Turns a pilot's own filed OFP (see simbrief/client.ts) into one wind figure flightAdvisor.ts can use in place of its purely algebraic
 * one: a distance-weighted tailwind component for whatever is left of the route, taken from SimBrief's own per-waypoint forecast rather
 * than backed out of FsHub's live ETA. It only ever looks at the part of the plan still ahead, and only when that plan is actually for
 * the leg being flown - a pilot's SimBrief account holds their latest filed plan, for whatever flight that was, not necessarily this one.
 */

const toRad = (d: number): number => (d * Math.PI) / 180;

/** The initial great-circle bearing from one point to another, in degrees (0-360). */
export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) - Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/**
 * The tailwind component of a wind from `windDirDeg` at `windSpeedKt` on a track of `trackDeg`: positive helps (a tailwind), negative
 * hinders (a headwind) - the same sign convention flightAdvisor.ts's own algebraic `windComponentKt` already uses.
 */
export function tailwindComponent(trackDeg: number, windDirDeg: number, windSpeedKt: number): number {
  return -windSpeedKt * Math.cos(toRad(windDirDeg - trackDeg));
}

/** The wind level closest to `altitudeFt` among a fix's forecasts. Only called with a non-empty array. */
function closestLevel(winds: SimbriefWindLevel[], altitudeFt: number): SimbriefWindLevel {
  return winds.reduce((best, w) => (Math.abs(w.altitudeFt - altitudeFt) < Math.abs(best.altitudeFt - altitudeFt) ? w : best));
}

/** True when `ofp` is a flight plan for the leg actually being flown, by its departure and arrival airports (case-insensitive). */
export function matchesLeg(ofp: SimbriefOfp, depIcao: string, arrIcao: string): boolean {
  return ofp.originIcao === depIcao.toUpperCase() && ofp.destinationIcao === arrIcao.toUpperCase();
}

export interface RemainingWind {
  /** Distance-weighted average tailwind component for the route still ahead, in kt; negative is a net headwind. */
  tailwindKt: number;
  /** How much of the route ahead this was actually worked out from, in nm - at most `distanceToGoNm`, less when the plan's own fixes (or their wind data) run out first. */
  coveredNm: number;
}

/**
 * The forecast wind for whatever is left of a filed route, as one distance-weighted tailwind component: walks the navlog backwards from
 * the destination, picking up fixes until their legs add up to `distanceToGoNm`, and for each one takes the wind level closest to
 * `altitudeFt` and resolves it against that leg's own track (the bearing from the fix before it to this one). A leg with no wind data
 * of its own is skipped (neither its distance nor its wind count toward the average) rather than guessed at.
 *
 * Null when the plan has no fixes, `distanceToGoNm` is not a usable distance, or none of the legs it would use have wind data at all.
 */
export function remainingWind(ofp: SimbriefOfp, distanceToGoNm: number, altitudeFt: number): RemainingWind | null {
  if (ofp.fixes.length === 0 || !(distanceToGoNm > 0)) return null;
  // `walked` is the true distance stepped back over, so a leg with no wind data still correctly shifts how much of the leg
  // before it counts as "remaining"; `coveredNm` only grows for a leg that actually contributed to the average.
  let walked = 0;
  let coveredNm = 0;
  let weightedSum = 0;
  let weightTotal = 0;
  for (let i = ofp.fixes.length - 1; i >= 0 && walked < distanceToGoNm; i--) {
    const fix = ofp.fixes[i]!;
    const remainingOfLeg = Math.min(fix.legNm, distanceToGoNm - walked);
    walked += fix.legNm;
    if (fix.legNm <= 0 || fix.winds.length === 0 || remainingOfLeg <= 0) continue;
    const from: SimbriefFix | { latDeg: number; lonDeg: number } = i > 0 ? ofp.fixes[i - 1]! : { latDeg: ofp.originLatDeg, lonDeg: ofp.originLonDeg };
    const track = bearingDeg(from.latDeg, from.lonDeg, fix.latDeg, fix.lonDeg);
    const level = closestLevel(fix.winds, altitudeFt);
    weightedSum += tailwindComponent(track, level.dirDeg, level.speedKt) * remainingOfLeg;
    weightTotal += remainingOfLeg;
    coveredNm += remainingOfLeg;
  }
  if (weightTotal === 0) return null;
  return { tailwindKt: weightedSum / weightTotal, coveredNm };
}

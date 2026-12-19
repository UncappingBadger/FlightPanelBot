import type { FineTier, SafetyFine } from './safetyPay.js';

/**
 * What a pilot is paid for a flight, by the rule the airline's CEO gave:
 *
 *  - A flight that made a profit pays the pilot a share of it (15% unless the airline set another), rounded UP to the next whole dollar (Aeroconomy has no cents), and never
 *    less than $2,000. For example 15% of $54,204 is $8,130.60, which pays $8,131, and 15% of $54,203 is $8,130.45, which also pays $8,131.
 *  - A flight that lost money still pays the pilot: a base of $2,000 (which covers the first 1,000 nautical miles flown) and $1,000 more for
 *    every further 500 nautical miles, a started 500 counting as a whole one ("1,001 nm pays $3,000; 1,502 nm pays $4,000").
 *
 * The distance is the one FsHub recorded for the flight, and the profit is the figure that goes in the sheet (whole dollars). Nothing
 * here touches a sheet: it only works the amount out.
 */

/** The share of a profit that is the pilot's, in per cent, for an airline that has not set its own. */
export const PAY_SHARE_PERCENT = 15;
/**
 * The least a pilot is paid for a flight, for an airline that has not set its own. For a flight that lost money it is the base, which covers the first
 * `BASE_COVERS_NM` nautical miles.
 */
export const PAY_MINIMUM = 2000;
/** The most an airline can set the minimum to: no payment may be more. */
export const PAY_MINIMUM_MOST = 500_000;
export const BASE_COVERS_NM = 1000;
/** A flight that lost money: this much more for every further stretch of this many nautical miles, a started stretch counting as a whole one. */
export const PAY_PER_STRETCH = 1000;
export const STRETCH_NM = 500;

/** How the pay was worked out: a share of the profit, the minimum (the share was less), the rule for a flight that lost money, or a safety fine for a hard landing. */
export type PayBasis = 'share' | 'minimum' | 'distance' | 'safety';

export interface PilotPay {
  amount: number;
  basis: PayBasis;
  /**
   * For a flight whose pay was cut after a hard landing: the tier, the share of the profit it pays, what the flight would have paid without the cut, the
   * percentage of the minimum pay the pilot lost, and whether the (reduced) minimum is what decided the pay (a profit whose share came to less).
   */
  safety?: { tier: FineTier; share: number; normal: number; minimumLoss: number; byMinimum: boolean; cuts?: number };
}

/** What a hard landing changes about the pay: the tier, the share of the profit the pilot is paid and the percentage of the minimum pay lost. */
export type FineArg = Pick<SafetyFine, 'tier' | 'minimumLoss' | 'share'>;

/** Whether the pay of a flight with this profit depends on how far it was flown (it does when the flight lost money). */
export const paidByDistance = (profit: number): boolean => profit < 0;

/**
 * The pay for a flight that made `profit` dollars (negative for a loss) and was flown `distanceNm` nautical miles. A flight that lost
 * money needs its distance: without one (`null`, or anything that is not a distance) there is no pay to work out, and this says so with null.
 *
 * With a `fine` (a Tier 1 or Tier 2 landing, see `safetyPay.ts`) the pay is cut, and the airline has chosen the share of the profit the pilot is paid and what
 * percentage of the $2,000 minimum pay the pilot loses (`minimumLoss`, 0 to 100):
 *  - A flight that made a profit pays that tier's share of it (the airline's: 8% or 5% to start with, rounded up to the next whole dollar) instead of 15%, but never less than the
 *    minimum after the loss: $2,000 less `minimumLoss` per cent (rounded up). With no loss that is the whole $2,000; with all of it lost, there is no minimum.
 *  - A share of a loss makes no sense, so a flight that lost money is paid by its distance as usual, less `minimumLoss` per cent (rounded up).
 * Where the whole minimum is lost, a flight that made no profit, or lost money, pays nothing (0).
 *
 * A flight can have more than one hard landing to pay for: a diverted flight lands at the airport it diverted to as well as at its destination, and both landings
 * can be fined (`fine` is then a list). Each is worked out on its own, as above: what it alone would take off the usual pay. The cuts are added up and taken off the
 * usual pay once, and the pay is never less than the minimum less every landing's lost percentage added together (100 at the most). With one fine this is exactly
 * what it is for that fine alone.
 */
export function pilotPay(profit: number, distanceNm: number | null, fine?: FineArg | readonly FineArg[] | null, usualShare = PAY_SHARE_PERCENT, minimum = PAY_MINIMUM): PilotPay | null {
  const normal = normalPay(profit, distanceNm, usualShare, minimum);
  const fines: readonly FineArg[] = fine === null || fine === undefined ? [] : 'tier' in fine ? [fine] : fine;
  if (normal === null || fines.length === 0) return normal;
  const lost = paidByDistance(profit);
  const clamp = (v: number): number => Math.min(100, Math.max(0, v));
  // What each landing takes off on its own: the usual pay less what it alone would pay.
  const cut = (f: FineArg): number => {
    const kept = 100 - clamp(f.minimumLoss);
    const portion = lost ? 0 : Math.ceil((profit * clamp(f.share)) / 100);
    const floor = lost ? 0 : Math.ceil((minimum * kept) / 100);
    const alone = lost ? Math.ceil((normal.amount * kept) / 100) : Math.max(portion, floor);
    return Math.max(0, normal.amount - alone);
  };
  const loss = clamp(fines.reduce((sum, f) => sum + clamp(f.minimumLoss), 0));
  const kept = 100 - loss;
  const floor = lost ? 0 : Math.ceil((minimum * kept) / 100);
  // The tier named is the hardest landing's, and the share the lowest the pilot is paid by (the one that cut the most).
  const hardest = fines.reduce((a, b) => (b.tier === 'tier2' && a.tier !== 'tier2' ? b : a));
  const share = clamp(Math.min(...fines.map((f) => f.share)));
  const portion = lost ? 0 : Math.ceil((profit * share) / 100);
  if (fines.length === 1) {
    // One landing: its share of the profit, or the (reduced) minimum if that is more.
    const amount = lost ? Math.ceil((normal.amount * kept) / 100) : Math.max(portion, floor);
    return { amount, basis: 'safety', safety: { tier: hardest.tier, share, normal: normal.amount, minimumLoss: loss, byMinimum: !lost && floor > portion } };
  }
  const taken = fines.reduce((sum, f) => sum + cut(f), 0);
  const amount = lost ? Math.ceil((normal.amount * kept) / 100) : Math.max(normal.amount - taken, floor);
  return {
    amount,
    basis: 'safety',
    safety: { tier: hardest.tier, share, normal: normal.amount, minimumLoss: loss, byMinimum: !lost && normal.amount - taken < floor, cuts: fines.length },
  };
}

/** The pay by the airline's usual rule, with no safety fine. */
function normalPay(profit: number, distanceNm: number | null, usualShare: number, minimum: number): PilotPay | null {
  if (!Number.isFinite(profit)) return null;
  if (paidByDistance(profit)) {
    if (distanceNm === null || !Number.isFinite(distanceNm) || distanceNm < 0) return null;
    const stretches = Math.ceil(Math.max(0, distanceNm - BASE_COVERS_NM) / STRETCH_NM);
    return { amount: minimum + PAY_PER_STRETCH * stretches, basis: 'distance' };
  }
  // Up, not to the nearest: $8,130.45 is $8,131. A profit in whole dollars times a whole per cent is a whole number, so a share that comes out even stays as it is.
  const share = Math.ceil((profit * Math.min(100, Math.max(0, usualShare))) / 100);
  return share >= minimum ? { amount: share, basis: 'share' } : { amount: minimum, basis: 'minimum' };
}

/**
 * Diverted flights. A flight that lands somewhere it was not going (a fault, the weather, a sick passenger) and flies on later is two flights, or three, in
 * FsHub's records and in Aeroconomy's logbooks: none of them goes between the two airports the schedule names. This is the one rule both the completion check
 * (`flightMatch.ts`) and the profit check (`airlineProfits.ts`) use to see that those flights are one flight: they join up.
 *
 * Flights join up when the first leaves the airport the schedule says, each next one leaves the airport the one before landed at, and the last lands at the
 * airport the schedule says. Nothing here reads a sheet or a database: it is the rule.
 */

const HOUR = 3_600_000;

/** The most flights a diverted flight is flown in: one diversion makes two, a second makes three. */
export const MAX_DIVERT_FLIGHTS = 3;
/** The longest from one landing of a diverted flight to the next one: the time at the airport it diverted to, and the flight on. */
export const MAX_DIVERT_GAP_MS = 72 * HOUR;
/** A flight's recorded take-off may be this long before the landing of the flight it follows (clocks are not exact). */
const OVERLAP_MS = 10 * 60_000;

/** What the rule needs to know of one flight. */
export interface Hop {
  /** Any number that tells flights apart. */
  id: number;
  dep: string;
  arr: string;
  /** When it landed (epoch ms). */
  landedAt: number;
  /** When it took off, when that is known. */
  tookOffAt: number | null;
}

/**
 * The diverted flights from `dep` to `arr` that `flights` hold, each as the flights that make it up in the order they were flown. A flight that goes from `dep` to
 * `arr` by itself is not one of them. The flights of one chain join up as described above, never visit an airport twice, and are `joins` with each other (the
 * caller's own test: the same pilot, the same aircraft, the same callsign). A chain is only made for a last flight `ends` accepts (it landed inside the window).
 *
 * There is at most one chain for each possible last flight, the one made of the flights that landed latest before it, and the list starts with the chain that
 * finished last, as a single flight is picked by when it landed.
 */
export function divertChains<T>(
  flights: readonly T[],
  hop: (flight: T) => Hop,
  dep: string,
  arr: string,
  joins: (earlier: T, later: T) => boolean = () => true,
  ends: (last: T) => boolean = () => true,
): T[][] {
  if (dep === '' || arr === '' || dep === arr) return [];
  const sorted = [...flights].sort((a, b) => hop(a).landedAt - hop(b).landedAt || hop(a).id - hop(b).id);
  // Built backwards from the landing at the destination: the flight before this one landed where this one took off.
  const extend = (chain: T[]): T[] | null => {
    const first = hop(chain[0] as T);
    if (first.dep === dep) return chain.length >= 2 ? chain : null;
    if (chain.length >= MAX_DIVERT_FLIGHTS) return null;
    const earlier = sorted
      .filter((f) => {
        const h = hop(f);
        return (
          h.arr === first.dep &&
          h.dep !== h.arr &&
          !chain.some((c) => hop(c).arr === h.dep) && // no airport twice, and nothing leaves the destination
          h.landedAt < first.landedAt &&
          first.landedAt - h.landedAt <= MAX_DIVERT_GAP_MS &&
          (first.tookOffAt === null || first.tookOffAt >= h.landedAt - OVERLAP_MS) &&
          joins(f, chain[0] as T)
        );
      })
      .reverse(); // the one that landed closest to the next flight first
    for (const f of earlier) {
      const found = extend([f, ...chain]);
      if (found) return found;
    }
    return null;
  };
  const out: T[][] = [];
  for (const end of [...sorted].reverse()) {
    const h = hop(end);
    if (h.arr !== arr || h.dep === arr || !ends(end)) continue;
    const chain = extend([end]);
    if (chain) out.push(chain);
  }
  return out;
}

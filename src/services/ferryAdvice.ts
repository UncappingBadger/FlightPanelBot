import type { AeroAircraft } from '../aeroconomy/account.js';
import { exactType } from './flightMatch.js';

/**
 * For the Operations Update: which aircraft a cancelled flight left idle, where it is, where it is needed next, and so whether it has to be ferried.
 *
 * The schedule says only what *type* of aircraft a flight needs, not which one. A flight can only be flown by an aircraft sitting at its departure airport,
 * so the aircraft a cancelled flight was for is the one of the right type that Aeroconomy now shows at that airport. Cancelled flights that follow on from one
 * another (out and back, or a day's legs one after another) were one aircraft's work, and it is listed once. Where it is needed next is found by walking the open
 * flights in the order they are flown, each taking an aircraft from its departure to its arrival: the first one from where the aircraft already is, or that nothing
 * of the type will be at the airport of. If that is not where the aircraft is, it needs ferrying there. Where the aircraft cannot be told, management is asked
 * (services/operationsReferral.ts) and their answer is worked out here too. Pure: it reads nothing.
 */

/** A flight as the advice needs it. */
export interface AdviceFlight {
  code: string;
  /** The type of aircraft the schedule asks for, as written there (`B738`), or null when it says none. */
  aircraft: string | null;
  /** The exact aircraft the schedule names for this flight (a Tail Number column), when it has one and says so. */
  tail?: string | null;
  /** Where it departs from (its first leg), in upper case. */
  dep: string;
  /** Where it ends (its last leg), in upper case. Missing from what an older version of the bot wrote down about a post. */
  arr?: string;
  /** Its route in words (`EGLL → EGKK`). */
  route: string;
  /** The landing window, in epoch ms: when it opens and when it closes. Either may be missing. */
  opens: number | null;
  closes: number | null;
  /** Its place in its day's flying, where the sheet numbers them: a day's legs often share one window. */
  sequence?: number | null;
}

/** An aircraft of the airline, by its tail number, with its type and where it is. */
export interface AdviceAircraft {
  name: string;
  type: string | null;
  at: string;
  /** Aeroconomy's own number for it. Missing from what an older version of the bot wrote down about a post. */
  serial?: number;
}

/** What the advice needs to know of an aircraft: which it is, its type, where it is, and whom it is leased to. */
export type AdviceSource = Pick<AeroAircraft, 'serial' | 'registration' | 'type' | 'airport' | 'lessee'>;

/** What an entry is about: a cancelled flight, and any that follow on from it and so were the same aircraft's. */
interface About {
  flight: AdviceFlight;
  rest?: AdviceFlight[];
}

/** An entry that names an aircraft. `others`: more of the type waiting at the same airport. `confirmed`: management said it was this aircraft. */
type Named = About & { aircraft: AdviceAircraft; others: string[]; confirmed?: true };

export type FerryAdvice =
  /** The aircraft is not where it is needed next: it has to be ferried from `aircraft.at` to `next.dep`. */
  | (Named & { kind: 'ferry'; next: AdviceFlight })
  /** The aircraft is already at the airport the next flight needing it departs from. */
  | (Named & { kind: 'in-place'; next: AdviceFlight })
  /** The aircraft is found, and no open flight needs one of its type. */
  | (Named & { kind: 'no-later-flight' })
  /** The aircraft could not be found: the schedule names no type for the flight, or no aircraft of that type is at its departure airport. `asked`: management has been asked. */
  | (About & { kind: 'no-aircraft'; why: 'no-type' | 'none-there'; asked?: true })
  /** Management said no aircraft was used for the flight. */
  | (About & { kind: 'not-used' })
  /** Management named an aircraft that had an entry already, so these flights were added to that one. Nothing is shown for this. */
  | (About & { kind: 'joined' });

/**
 * Whether an aircraft is of a type a schedule asks for: `B738`, or several given at once (`A320/B738`). A type it names loosely is not guessed at. Only the type
 * itself counts: FsHub's aliases say what a pilot may fly in the sim (an A20N for an A320 job), but each of the airline's aircraft is one type or the other.
 */
export function fitsType(required: string | null, aircraft: Pick<AeroAircraft, 'type'>): boolean {
  if (!required || !aircraft.type) return false;
  return required
    .split(/[\s,;/&+]+/)
    .filter(Boolean)
    .some((word) => exactType(word, aircraft.type as string));
}

const nameOf = (a: Pick<AdviceSource, 'registration' | 'serial'>): string => a.registration ?? `#${a.serial}`;

const airframe = (type: string | null): string => (type ?? '').trim().toUpperCase();

/** The aircraft that are the airline's to move: those with a known position, and not leased out to another airline. */
const poolOf = (fleet: readonly AdviceSource[], airlineId: number | null): AdviceSource[] => fleet.filter((a) => a.airport !== undefined && (a.lessee === undefined || a.lessee.airlineId === airlineId));

/** The flights in the order they are flown: by landing window, then the sheet's flight sequence, then flight ID. */
const soonestFirst = (flights: readonly AdviceFlight[]): AdviceFlight[] =>
  [...flights].sort(
    (a, b) =>
      (a.opens ?? a.closes ?? Infinity) - (b.opens ?? b.closes ?? Infinity) ||
      (a.closes ?? Infinity) - (b.closes ?? Infinity) ||
      (a.sequence ?? Infinity) - (b.sequence ?? Infinity) ||
      a.code.localeCompare(b.code),
  );

/**
 * The cancelled flights as one aircraft's work each: a flight that leaves from where another would have arrived, asking for the same type, follows on from it.
 * In the order the flights were given.
 */
function runsOf(cancelled: readonly AdviceFlight[]): Array<[AdviceFlight, ...AdviceFlight[]]> {
  const runs: Array<[AdviceFlight, ...AdviceFlight[]]> = [];
  for (const flight of soonestFirst(cancelled)) {
    const leadingHere = runs.filter((run) => run[run.length - 1]!.arr === flight.dep && airframe(run[0].aircraft) === airframe(flight.aircraft));
    // (Where two aircraft pass through the same airport, the one this flight takes back to where it started.)
    const run = leadingHere.find((r) => r[0].dep === flight.arr) ?? leadingHere[0];
    if (run) run.push(flight);
    else runs.push([flight]);
  }
  const given = (run: AdviceFlight[]): number => Math.min(...run.map((f) => cancelled.indexOf(f)));
  return runs.sort((a, b) => given(a) - given(b));
}

/**
 * The first flight an aircraft is wanted for: one from where it already is, or one that nothing of the type will be at the airport of when it is flown. The open
 * flights are walked in order, each taking an aircraft from its departure to its arrival, so a flight out brings one for the flight back. `wanted` holds the
 * flights other aircraft in the update are already wanted for, by flight ID, each with its aircraft.
 */
function nextNeeded(aircraft: AdviceSource, soonest: readonly AdviceFlight[], pool: readonly AdviceSource[], wanted: ReadonlyMap<string, AdviceSource>): AdviceFlight | undefined {
  const spoken = new Set([...wanted.values()].map((a) => a.serial));
  const others = pool.filter((a) => a.serial !== aircraft.serial && !spoken.has(a.serial)).map((a) => ({ type: a.type, airport: a.airport as string }));
  for (const need of soonest) {
    const claimant = wanted.get(need.code);
    if (claimant) {
      if (need.arr) others.push({ type: claimant.type, airport: need.arr });
      continue;
    }
    const fits = fitsType(need.aircraft, aircraft);
    if (fits && need.dep === aircraft.airport) return need;
    const there = others.find((a) => a.airport === need.dep && fitsType(need.aircraft, a));
    if (there) {
      if (need.arr) there.airport = need.arr;
    } else if (fits) return need;
  }
  return undefined;
}

const describe = (a: AdviceSource): AdviceAircraft => ({ name: nameOf(a), type: a.type, at: a.airport ?? '', serial: a.serial });

/**
 * The advice for the cancelled flights, in the order they are given, one entry to an aircraft. `needs` is the airline's open flights still to be flown (not the cancelled
 * ones). `airlineId` is the airline's FsHub number: an aircraft it owns but has leased out to another airline is not its to move.
 */
export function adviseFerries(cancelled: readonly AdviceFlight[], needs: readonly AdviceFlight[], fleet: readonly AdviceSource[], airlineId: number | null): FerryAdvice[] {
  const pool = poolOf(fleet, airlineId);
  const soonest = soonestFirst(needs);
  const used = new Set<number>();
  const wanted = new Map<string, AdviceSource>();
  const out: FerryAdvice[] = [];

  for (const run of runsOf(cancelled)) {
    const [flight, ...later] = run;
    const about: About = { flight, ...(later.length > 0 ? { rest: later } : {}) };
    // The schedule's own Tail Number column, when it gives one and the fleet still has that aircraft, names it exactly: no need to guess by type and position.
    const tail = (flight.tail ?? '').trim();
    let aircraft = tail ? pool.find((a) => !used.has(a.serial) && a.registration !== null && a.registration.trim().toUpperCase() === tail.toUpperCase()) : undefined;
    let others: string[] = [];
    if (!aircraft) {
      if (!flight.aircraft) {
        out.push({ kind: 'no-aircraft', ...about, why: 'no-type' });
        continue;
      }
      // The aircraft of that type waiting where the flights would have started (or, failing that, where a later one of them leaves from).
      let here: AdviceSource[] = [];
      for (const leg of run) {
        here = pool
          .filter((a) => !used.has(a.serial) && a.airport === leg.dep && fitsType(flight.aircraft, a))
          .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
        if (here.length > 0) break;
      }
      aircraft = here[0];
      others = here.slice(1).map(nameOf);
    }
    if (!aircraft) {
      out.push({ kind: 'no-aircraft', ...about, why: 'none-there' });
      continue;
    }
    used.add(aircraft.serial);
    const named = describe(aircraft);
    const next = nextNeeded(aircraft, soonest, pool, wanted);
    if (!next) {
      out.push({ kind: 'no-later-flight', ...about, aircraft: named, others });
      continue;
    }
    wanted.set(next.code, aircraft);
    out.push({ kind: next.dep === named.at ? 'in-place' : 'ferry', ...about, aircraft: named, others, next });
  }
  return out;
}

/** The aircraft management can be asked to choose from for a flight whose aircraft could not be told: those of its type, those at its departure airport first. */
export function candidatesFor(flight: AdviceFlight, fleet: readonly AdviceSource[], airlineId: number | null, most = 24): AdviceSource[] {
  return poolOf(fleet, airlineId)
    .filter((a) => !flight.aircraft || fitsType(flight.aircraft, a))
    .sort((a, b) => Number(b.airport === flight.dep) - Number(a.airport === flight.dep) || nameOf(a).localeCompare(nameOf(b)))
    .slice(0, most);
}

/** Whether an entry is the one that names this aircraft. */
export function isNamed(entry: FerryAdvice, aircraft: Pick<AdviceSource, 'registration' | 'serial'>): boolean {
  if (!('aircraft' in entry)) return false;
  return entry.aircraft.serial !== undefined ? entry.aircraft.serial === aircraft.serial : entry.aircraft.name === nameOf(aircraft);
}

/** The flights the aircraft in the advice are already wanted for, each with its aircraft: not to be offered to another. */
export function takenFlights(advice: readonly FerryAdvice[], fleet: readonly AdviceSource[]): Map<string, AdviceSource> {
  const out = new Map<string, AdviceSource>();
  for (const entry of advice) {
    if (entry.kind !== 'ferry' && entry.kind !== 'in-place') continue;
    const aircraft = fleet.find((a) => isNamed(entry, a));
    if (aircraft) out.set(entry.next.code, aircraft);
  }
  return out;
}

/** The advice for a cancelled flight once management has said which aircraft it was for: where that aircraft is now, and where it is needed next. */
export function adviseChosen(flight: AdviceFlight, aircraft: AdviceSource, needs: readonly AdviceFlight[], fleet: readonly AdviceSource[], airlineId: number | null, wanted: ReadonlyMap<string, AdviceSource>): FerryAdvice {
  const named = describe(aircraft);
  const next = nextNeeded(aircraft, soonestFirst(needs), poolOf(fleet, airlineId), wanted);
  if (!next) return { kind: 'no-later-flight', flight, aircraft: named, others: [], confirmed: true };
  return { kind: next.dep === named.at ? 'in-place' : 'ferry', flight, aircraft: named, others: [], next, confirmed: true };
}

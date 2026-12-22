import type { AeroAircraft } from '../aeroconomy/account.js';
import { sameAircraft } from './flightMatch.js';

/**
 * For the Operations Update: which aircraft a cancelled flight left idle, where it is, where it is needed next, and so whether it has to be ferried.
 *
 * The schedule says only what *type* of aircraft a flight needs, not which one. A flight can only be flown by an aircraft sitting at its departure airport,
 * so the aircraft a cancelled flight was for is the one of the right type that Aeroconomy now shows at that airport. Where it is needed next is the soonest open
 * flight of that type that nothing of that type is waiting at the airport of. If that is not where the aircraft is, it needs ferrying there. Where the aircraft
 * cannot be told, management is asked (services/operationsReferral.ts) and their answer is worked out here too. Pure: it reads nothing.
 */

/** A flight as the advice needs it. */
export interface AdviceFlight {
  code: string;
  /** The type of aircraft the schedule asks for, as written there (`B738`), or null when it says none. */
  aircraft: string | null;
  /** Where it departs from (its first leg), in upper case. */
  dep: string;
  /** Its route in words (`EGLL → EGKK`). */
  route: string;
  /** The landing window, in epoch ms: when it opens and when it closes. Either may be missing. */
  opens: number | null;
  closes: number | null;
}

/** An aircraft of the airline, by its tail number, with its type and where it is. */
export interface AdviceAircraft {
  name: string;
  type: string | null;
  at: string;
}

/** What the advice needs to know of an aircraft: which it is, its type, where it is, and whom it is leased to. */
export type AdviceSource = Pick<AeroAircraft, 'serial' | 'registration' | 'type' | 'airport' | 'lessee'>;

export type FerryAdvice =
  /** The aircraft is not where it is needed next: it has to be ferried from `aircraft.at` to `next.dep`. `confirmed`: management said it was this aircraft. */
  | { kind: 'ferry'; flight: AdviceFlight; aircraft: AdviceAircraft; others: string[]; next: AdviceFlight; confirmed?: true }
  /** The aircraft is already at the airport the next flight needing it departs from. */
  | { kind: 'in-place'; flight: AdviceFlight; aircraft: AdviceAircraft; others: string[]; next: AdviceFlight; confirmed?: true }
  /** The aircraft is found, and no open flight needs one of its type. */
  | { kind: 'no-later-flight'; flight: AdviceFlight; aircraft: AdviceAircraft; others: string[]; confirmed?: true }
  /** The aircraft could not be found: the schedule names no type for the flight, or no aircraft of that type is at its departure airport. `asked`: management has been asked. */
  | { kind: 'no-aircraft'; flight: AdviceFlight; why: 'no-type' | 'none-there'; asked?: true }
  /** Management said no aircraft was used for the flight. */
  | { kind: 'not-used'; flight: AdviceFlight };

/** Whether an aircraft is of a type a schedule asks for: `B738`, or several given at once (`A320/B738`). A type it names loosely is not guessed at. */
export function fitsType(required: string | null, aircraft: Pick<AeroAircraft, 'type'>): boolean {
  if (!required || !aircraft.type) return false;
  return required
    .split(/[\s,;/&+]+/)
    .filter(Boolean)
    .some((word) => sameAircraft(word, aircraft.type) === true);
}

const nameOf = (a: Pick<AdviceSource, 'registration' | 'serial'>): string => a.registration ?? `#${a.serial}`;

/** The aircraft that are the airline's to move: those with a known position, and not leased out to another airline. */
const poolOf = (fleet: readonly AdviceSource[], airlineId: number | null): AdviceSource[] => fleet.filter((a) => a.airport !== undefined && (a.lessee === undefined || a.lessee.airlineId === airlineId));

/** The flights, soonest first. */
const soonestFirst = (needs: readonly AdviceFlight[]): AdviceFlight[] =>
  [...needs].sort((a, b) => (a.opens ?? a.closes ?? Infinity) - (b.opens ?? b.closes ?? Infinity) || (a.closes ?? Infinity) - (b.closes ?? Infinity) || a.code.localeCompare(b.code));

/** The next flight that needs an aircraft: one it is already at the airport of, or one nothing else of its type is waiting at. */
function nextNeeded(aircraft: AdviceSource, at: string, soonest: readonly AdviceFlight[], pool: readonly AdviceSource[], usedFlights: ReadonlySet<string>): AdviceFlight | undefined {
  for (const need of soonest) {
    if (usedFlights.has(need.code) || !fitsType(need.aircraft, aircraft)) continue;
    const covered = need.dep !== at && pool.some((b) => b.serial !== aircraft.serial && b.airport === need.dep && fitsType(need.aircraft, b));
    if (!covered) return need;
  }
  return undefined;
}

/**
 * The advice for each cancelled flight, in the order they are given. `needs` is the airline's open flights still to be flown (not the cancelled ones). `airlineId` is the
 * airline's FsHub number: an aircraft it owns but has leased out to another airline is not its to move.
 */
export function adviseFerries(cancelled: readonly AdviceFlight[], needs: readonly AdviceFlight[], fleet: readonly AdviceSource[], airlineId: number | null): FerryAdvice[] {
  const pool = poolOf(fleet, airlineId);
  const soonest = soonestFirst(needs);
  const usedAircraft = new Set<number>();
  const usedFlights = new Set<string>();
  const out: FerryAdvice[] = [];

  for (const flight of cancelled) {
    if (!flight.aircraft) {
      out.push({ kind: 'no-aircraft', flight, why: 'no-type' });
      continue;
    }
    // The aircraft of that type waiting where the flight would have left from, one to name and any others there too.
    const here = pool
      .filter((a) => !usedAircraft.has(a.serial) && a.airport === flight.dep && fitsType(flight.aircraft, a))
      .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    const aircraft = here[0];
    if (!aircraft) {
      out.push({ kind: 'no-aircraft', flight, why: 'none-there' });
      continue;
    }
    usedAircraft.add(aircraft.serial);
    const named: AdviceAircraft = { name: nameOf(aircraft), type: aircraft.type, at: aircraft.airport as string };
    const others = here.slice(1).map(nameOf);
    const next = nextNeeded(aircraft, named.at, soonest, pool, usedFlights);
    if (!next) {
      out.push({ kind: 'no-later-flight', flight, aircraft: named, others });
      continue;
    }
    usedFlights.add(next.code);
    out.push({ kind: next.dep === named.at ? 'in-place' : 'ferry', flight, aircraft: named, others, next });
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

/** The flights that other aircraft in the advice are already wanted for: not to be offered to another. */
export function takenFlights(advice: readonly FerryAdvice[]): Set<string> {
  return new Set(advice.flatMap((a) => (a.kind === 'ferry' || a.kind === 'in-place' ? [a.next.code] : [])));
}

/** The advice for a cancelled flight once management has said which aircraft it was for: where that aircraft is now, and where it is needed next. */
export function adviseChosen(flight: AdviceFlight, aircraft: AdviceSource, needs: readonly AdviceFlight[], fleet: readonly AdviceSource[], airlineId: number | null, taken: ReadonlySet<string>): FerryAdvice {
  const at = aircraft.airport ?? '';
  const named: AdviceAircraft = { name: nameOf(aircraft), type: aircraft.type, at };
  const next = nextNeeded(aircraft, at, soonestFirst(needs), poolOf(fleet, airlineId), taken);
  if (!next) return { kind: 'no-later-flight', flight, aircraft: named, others: [], confirmed: true };
  return { kind: next.dep === at ? 'in-place' : 'ferry', flight, aircraft: named, others: [], next, confirmed: true };
}

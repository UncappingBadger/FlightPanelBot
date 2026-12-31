/**
 * Service ceiling and a practical cruise-speed band for the world's most common airliners, for the 1.0 flight-plan advisory
 * (services/flightAdvisor.ts): working out whether a pilot who is running early or late could still make their window by flying a
 * little faster or slower, or a little higher or lower, within what the aircraft can actually do.
 *
 * Figures are rounded, public, type-certificate-level figures (ceiling, and a sensible true-airspeed band at normal cruise
 * altitudes), not any one airframe's own performance chart, and deliberately not broken down by Mach number or altitude: the live
 * feed already gives true airspeed directly (fshub/liveFeed.ts's `speedKts`), so working in TAS avoids a Mach/ISA-temperature
 * conversion the bot has no way to check. A type not listed here falls back to aircraftSpeeds.ts's broader class (narrowbody,
 * widebody, regional...), with a wider, more cautious band, so the advisory still has something to work from, just a vaguer one.
 */
import { speedFor, type Speed } from './aircraftSpeeds.js';

const key = (type: string): string => type.trim().toUpperCase();

/** Certified service ceiling, in feet. Rounded down to the nearest 1,000 ft of the type's own figure, never up: a suggestion must
 *  never tell a pilot to climb past what the aircraft can really do. */
const CEILING_FT: Record<string, number> = {
  A318: 39_000, A319: 39_000, A320: 39_000, A321: 39_000, A19N: 41_000, A20N: 41_000, A21N: 41_000,
  B736: 41_000, B737: 41_000, B738: 41_000, B739: 41_000, B37M: 41_000, B38M: 41_000, B39M: 41_000, B3XM: 41_000,
  BCS1: 41_000, BCS3: 41_000,
  A332: 41_000, A333: 41_000, A338: 41_000, A339: 43_000,
  A342: 41_000, A343: 41_000, A345: 41_000, A346: 41_000,
  A359: 41_000, A35K: 41_000, A388: 43_000,
  B744: 45_000, B748: 43_000, B752: 42_000, B753: 42_000, B763: 43_000, B764: 43_000,
  B772: 43_000, B77L: 43_000, B77W: 43_000, B778: 43_000, B779: 43_000,
  B788: 43_000, B789: 43_000, B78X: 43_000,
  MD11: 43_000,
  CRJ1: 41_000, CRJ2: 41_000, CRJ7: 41_000, CRJ9: 41_000, CRJX: 41_000,
  E170: 41_000, E175: 41_000, E75L: 41_000, E75S: 41_000, E190: 41_000, E195: 41_000, E290: 41_000, E295: 41_000,
};

/** A practical true-airspeed band at normal cruise altitudes (knots): the slowest and fastest a pilot could reasonably cruise at
 *  without an unusual altitude or configuration. The advisory never suggests outside this band. */
const CRUISE_TAS_RANGE: Record<string, [min: number, max: number]> = {
  A318: [410, 460], A319: [420, 470], A320: [420, 470], A321: [420, 470], A19N: [420, 475], A20N: [420, 475], A21N: [420, 475],
  B736: [410, 460], B737: [420, 465], B738: [420, 470], B739: [420, 470], B37M: [420, 475], B38M: [420, 475], B39M: [420, 475], B3XM: [420, 475],
  BCS1: [420, 470], BCS3: [420, 470],
  A332: [460, 510], A333: [460, 510], A338: [465, 515], A339: [465, 515],
  A342: [455, 500], A343: [460, 505], A345: [465, 510], A346: [465, 510],
  A359: [470, 520], A35K: [470, 520], A388: [470, 520],
  B744: [470, 520], B748: [470, 520], B752: [445, 495], B753: [450, 500], B763: [460, 505], B764: [460, 505],
  B772: [470, 520], B77L: [470, 520], B77W: [470, 520], B778: [470, 525], B779: [470, 525],
  B788: [470, 520], B789: [470, 520], B78X: [470, 520],
  MD11: [465, 510],
  CRJ1: [380, 430], CRJ2: [390, 440], CRJ7: [400, 445], CRJ9: [400, 450], CRJX: [400, 450],
  E170: [400, 445], E175: [405, 450], E75L: [405, 450], E75S: [405, 450], E190: [410, 455], E195: [415, 460], E290: [415, 460], E295: [420, 465],
};

/** The reference TAS a flight of this type is assumed to be aiming for when nothing else is known, the midpoint of its cruise band. */
const typicalCruiseKt = (t: string): number | null => {
  const r = CRUISE_TAS_RANGE[t];
  return r ? Math.round((r[0] + r[1]) / 2) : null;
};

export interface AircraftEnvelope {
  /** True when this is the type's own figures; false when it is only the broader class's (aircraftSpeeds.ts) typical speed, a
   *  wider and more cautious stand-in. */
  known: boolean;
  /** True whenever the type is recognised at all - either `known` above, or at least aircraftSpeeds.ts's broader class (a
   *  listed piston, helicopter, turboprop...). False only for a type neither system has ever heard of, where `cruiseMinKt`
   *  defaults to a typical airliner's band regardless of what kind of aircraft this actually is - not a wider, still roughly
   *  centred guess the way an unlisted member of a known class gets, but one that could be wildly off for anything that is
   *  not an airliner. A caller that leans on `cruiseMinKt`/`cruiseMaxKt` to tell a settled cruise from a climb should not trust
   *  that comparison when this is false. */
  classKnown: boolean;
  ceilingFt: number;
  cruiseMinKt: number;
  cruiseMaxKt: number;
  typicalCruiseKt: number;
}

/** A class's own typical speed is the centre of a fallback band this wide either side, for a type the precise table has no figures for. */
const FALLBACK_BAND_KT = 60;
/** A class with no ceiling figure of its own gets this, a safe, ordinary airliner cruise altitude. */
const FALLBACK_CEILING_FT = 37_000;

/** A reasonable ceiling and cruise-speed band for this aircraft type: its own figures when the table above has them, otherwise a
 *  wider, more cautious stand-in from its broad class (narrowbody, widebody...). Never null: every type aircraftSpeeds.ts knows
 *  the kind of, and every type it does not (treated as "a typical airliner"), gets some band to work from. */
export function envelopeFor(type: string | null | undefined): AircraftEnvelope {
  const t = key(type ?? '');
  const ceiling = CEILING_FT[t];
  const range = CRUISE_TAS_RANGE[t];
  if (ceiling !== undefined && range) {
    return { known: true, classKnown: true, ceilingFt: ceiling, cruiseMinKt: range[0], cruiseMaxKt: range[1], typicalCruiseKt: typicalCruiseKt(t) ?? Math.round((range[0] + range[1]) / 2) };
  }
  const cls: Speed = speedFor(t);
  return { known: false, classKnown: cls.known, ceilingFt: FALLBACK_CEILING_FT, cruiseMinKt: cls.kt - FALLBACK_BAND_KT, cruiseMaxKt: cls.kt + FALLBACK_BAND_KT, typicalCruiseKt: cls.kt };
}

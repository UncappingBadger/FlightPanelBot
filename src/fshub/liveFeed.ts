import { z } from 'zod';
import { readTextCapped } from '../util/http.js';
import { silentLogger, type Logger } from '../util/log.js';
import { since } from '../util/clock.js';

/**
 * A small, read-only client for FsHub's public live-flight feed (https://movements.api.fshub.io), which says who is flying right now
 * and what phase of the flight they are in. (It was at movements.fshub.io until FsHub moved it, and that name no longer exists.) It needs no account or token. It only ever sends GET requests, only to that host, and
 * the only thing in a request is a pilot's FsHub ID (a public number, the one in their FsHub profile address).
 *
 * Three calls are used: the list of pilots online (small), one pilot's current flight, and the flights of one airline (also small).
 * A pilot with no flight is a 404, which is "not flying", not an error.
 */
export const LIVE_FEED = 'https://movements.api.fshub.io';

const TIMEOUT_MS = 10_000;
/** A feed that is not answering is worth a line in the log, but not one a minute. */
const WARN_AGAIN_MS = 60 * 60_000;
const MAX_BODY_CHARS = 1_000_000;
/** The bot asks for a handful a minute; this is only a ceiling so a bug cannot hammer FsHub. */
const REQUESTS_PER_MINUTE = 90;

/** The feed could not be asked, or answered in a way that makes no sense. `message` is safe to show. */
export class LiveFeedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiveFeedError';
  }
}

/** A flight someone is flying now. */
export interface LiveFlight {
  flightId: string;
  /** FsHub's phase: `awaiting_departure`, `taxiing_to_runway`, `climbing`, `level_flight`, `cruise`, `descending`, `arrived`, `taxiing_to_gate`... */
  phase: string | null;
  onGround: boolean | null;
  /** The flight plan's airports (upper case), when the pilot filed one: most do not. */
  dep: string | null;
  arr: string | null;
  /** The flight plan's callsign and flight number (upper case), when the pilot filed one: most do not. Lets a caller tell apart
   *  two of the pilot's own reservations that happen to share a route (`departureWarnings.ts`'s `flyingThis`), the same way
   *  `flightEtas.ts`'s `matchFlight` already does for `AirlineFlight`. */
  callsign: string | null;
  flightNo: string | null;
  /** When the feed last had a position for this flight, and when that position last actually moved, in epoch ms - the same pair
   *  `AirlineFlight` carries (see its own doc comment), threaded through here too so `departureWarnings.ts`'s mandatory
   *  radar-contact override can tell a flight that is genuinely moving on the ground apart from one FsHub's phase merely hasn't
   *  caught up on yet (`flightEtas.ts`'s `isMoving`). */
  lastSeenAt: number | null;
  lastMovedAt: number | null;
  /** Reported groundspeed in knots, the same field `AirlineFlight` carries - threaded through here too so `isMoving` can tell a
   *  flight truly rolling apart from one merely caught within a stamp `last_moved` got once, coincidentally, when the feed
   *  first had a position for it at all (nothing earlier to compare against, so the gap alone briefly reads the same as
   *  genuine movement). */
  speedKts: number | null;
}

/** One pilot's flight as the live feed shows it right now, with the figures a viewer of their stream would ask about. */
export interface LiveDetail {
  flightId: string;
  /** FsHub's phase (`climbing`, `cruise`, `descending`, `taxiing_to_gate`, ...). */
  phase: string | null;
  airborne: boolean;
  onGround: boolean | null;
  aircraftIcao: string | null;
  callsign: string | null;
  /** The flight plan's airports, when one was filed. */
  dep: string | null;
  arr: string | null;
  altitudeFt: number | null;
  /** True airspeed, in knots. */
  speedKts: number | null;
  headingDeg: number | null;
  /** How far there is still to go, in nautical miles, and how far through the plan the flight is (0 to 100). */
  distanceToGoNm: number | null;
  progressPct: number | null;
  etaMinutes: number | null;
  /** FsHub's word for how the flight is running against its schedule (`ON-TIME`, `DELAYED`, ...). */
  flightStatus: string | null;
}

export interface LivePilot {
  pilotId: number;
  /** In the air right now. */
  airborne: boolean;
  flight: LiveFlight | null;
}

/**
 * Phases that mean the aircraft is flying, for when the feed does not say outright. (FsHub's list, from its November 2026 announcement:
 * calculating, awaiting_departure, taxiing_to_runway, take_off, climbing, cruise, level_flight, descending, on_approach, landed,
 * taxiing_to_gate, arrived. `approach` is an older spelling of `on_approach`.)
 */
const AIRBORNE_PHASES = new Set(['take_off', 'climbing', 'level_flight', 'cruise', 'descending', 'on_approach', 'approach']);
/** Phases that mean the aircraft is on the ground, or has just come down. */
const GROUND_PHASES = new Set(['awaiting_departure', 'taxiing_to_runway', 'landed', 'taxiing_to_gate', 'arrived']);

/**
 * Whether the aircraft is flying, from FsHub's phase and the aircraft's own on-ground flag. A phase of the ground, or an aircraft on the
 * ground, is not flying; a phase of the air is. Any other phase is not told by its name: FsHub's tracker says `calculating` until it has
 * worked the phase out, which can be well into the flight (a long-haul seen at 37,000 ft and 494 knots was still `calculating` hours in), and
 * a phase it adds later is no better known. For those the aircraft decides: flying only when it says it is off the ground.
 */
export function isFlying(phase: string | null | undefined, onGround: boolean | null | undefined): boolean {
  if (onGround === true) return false;
  if (phase != null && GROUND_PHASES.has(phase)) return false;
  if (phase != null && AIRBORNE_PHASES.has(phase)) return true;
  return onGround === false;
}

/** One flight in the list of an airline's flights, as far as the bot reads it. */
export interface AirlineFlight {
  flightId: string;
  /** The FsHub pilot flying it. */
  pilotId: number | null;
  /** The callsign of the flight plan (upper case), or its flight number when it has no usable callsign, or null when the pilot filed no plan. */
  callsign: string | null;
  /**
   * The flight plan's flight number (upper case), when it has one. A pilot may fly under a callsign of their own and still file the airline's
   * number here, so both are looked at to see whether a flight is the airline's.
   */
  flightNo?: string | null;
  dep: string | null;
  arr: string | null;
  phase: string | null;
  onGround: boolean | null;
  /** FsHub's own estimate of the minutes until it lands. Only meaningful while the aircraft is flying. */
  etaMinutes: number | null;
  /**
   * The rest of what `/airline/{code}` already sends for each flight, same richness as `pilotDetail`'s `position`/`plan`, left unparsed
   * until 1.0's flight-plan comparison needed it (see flightAdvisor.ts). Everything here can be missing: FsHub's tracker fills it in once
   * it has worked a flight out, and a pilot flying under no filed plan has none of the `plan.*` fields at all.
   */
  aircraftIcao?: string | null;
  altitudeFt?: number | null;
  /** True airspeed, in knots. */
  speedKts?: number | null;
  headingDeg?: number | null;
  distanceToGoNm?: number | null;
  /** 0 to 100. */
  progressPct?: number | null;
  /** FsHub's own word for how the flight is running against its schedule (`ON-TIME`, `DELAYED`, ...): its own judgement, not the sheet's. */
  flightStatus?: string | null;
  /** The flight plan's filed cruise level, in hundreds of feet (so `370` means FL370 / 37,000 ft), when one was filed. */
  cruiseLevel?: number | null;
  /** The flight plan's route string, as filed, verbatim. */
  route?: string | null;
  /** The flight plan's waypoints, in order, as filed. Empty when none were filed or none parsed. */
  waypoints?: string[];
  /** The flight plan's filed block-off/block-on times, Zulu, as a 4-digit 24-hour string (`"2125"`). Not the sheet's own times. */
  departureTimeHHMM?: string | null;
  arrivalTimeHHMM?: string | null;
  /** Whether FsHub's tracker has finished loading this flight's schedule/plan data; a flight just after take-off may still say false. */
  scheduleLoaded?: boolean | null;
  /** When the feed last had a position for this flight, and when that position last actually moved, in epoch ms. */
  lastSeenAt?: number | null;
  lastMovedAt?: number | null;
  /**
   * Whether FsHub itself has matched the aircraft actually in the simulator to one of this airline's registered Aeroconomy airframes
   * (services/airframeMonitor.ts): false when the sim's aircraft was not recognised as one of the airline's own, null when FsHub has not
   * worked this out yet (early in a flight, same as the other `plan.*`/position fields).
   */
  aeroconomyDetected?: boolean | null;
  /** The serial of the matched airframe (Aeroconomy's own aircraft number), when `aeroconomyDetected` is true. Null otherwise. */
  aeroconomySerial?: number | null;
}

/**
 * A part of a flight that is not an object counts as missing. FsHub sends `false`, not null, for a part a flight does not have: `plan`
 * when no flight plan was filed (most flights), `airline` for a pilot flying for none. Without this, those pilots failed to read at all.
 */
const objectOrMissing = (v: unknown): unknown => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined);

const airport = z.unknown().optional().transform((v) => {
  const code = (typeof v === 'string' ? v : '').trim().toUpperCase();
  return /^[A-Z0-9]{3,5}$/.test(code) ? code : null;
});

/** A callsign or flight number that is not a string (FsHub sends one as a plain number for a purely-numeric flight number, among
 *  other oddities) is missing rather than costing the whole flight, the same as every other field here. */
const callsignOrNull = z.unknown().optional().transform((v) => {
  const code = (typeof v === 'string' ? v : '').trim().toUpperCase();
  return /^[A-Z0-9-]{1,12}$/.test(code) ? code : null;
});

const PilotsSchema = z.object({ pilots: z.array(z.object({ id: z.number().int() }).passthrough()).default([]) }).passthrough();

/** A timestamp FsHub sends as an ISO string (`last_seen`, `last_moved`), in epoch ms, or null when it does not parse. */
const isoMsOrNull = z.unknown().optional().transform((v) => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
});

/** A figure that is not a plain number (a string, null, nonsense) counts as missing: an odd value must never cost the whole flight. */
const finiteOrNull = z.unknown().optional().transform((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null));

const PilotSchema = z
  .object({
    pilot_id: z.number().int(),
    is_airborne: z.boolean().nullish(),
    active_flight: z.preprocess(
      objectOrMissing,
      z
        .object({
          id: z.union([z.string(), z.number()]).transform(String),
          phase: z.string().nullish(),
          position: z.preprocess(objectOrMissing, z.object({ on_ground: z.boolean().nullish(), speed_tas_kts: finiteOrNull }).passthrough().optional()),
          plan: z.preprocess(objectOrMissing, z.object({ callsign: callsignOrNull, flight_no: callsignOrNull, departure: airport, arrival: airport }).passthrough().optional()),
          last_seen: isoMsOrNull,
          last_moved: isoMsOrNull,
        })
        .passthrough()
        .optional(),
    ),
  })
  .passthrough();

/** A filed block time as FsHub sends it: a 4-digit 24-hour Zulu time (`"2125"`). Anything else is not one. */
const hhmmOrNull = z.unknown().optional().transform((v) => (typeof v === 'string' && /^([01]\d|2[0-3])[0-5]\d$/.test(v.trim()) ? v.trim() : null));

/** A route's waypoint list: kept only when every entry is a short upper-case-able token, so one odd entry does not carry junk into a message. */
const waypointList = z.unknown().optional().transform((v) => (Array.isArray(v) ? v.filter((w): w is string => typeof w === 'string' && /^[A-Z0-9]{1,8}$/.test(w.trim().toUpperCase())).map((w) => w.trim().toUpperCase()) : []));

/** An aircraft type code (`A320`, `B738`), upper-cased; anything else is missing rather than carried through as junk. */
const icaoOrNull = z.unknown().optional().transform((v) => {
  const t = (typeof v === 'string' ? v : '').trim().toUpperCase();
  return /^[A-Z0-9]{2,5}$/.test(t) ? t : null;
});

const DetailSchema = z
  .object({
    pilot_id: z.number().int(),
    is_airborne: z.boolean().nullish(),
    active_flight: z.preprocess(
      objectOrMissing,
      z
        .object({
          id: z.union([z.string(), z.number()]).transform(String),
          phase: z.string().nullish(),
          position: z.preprocess(
            objectOrMissing,
            z.object({ on_ground: z.boolean().nullish(), altitude_ft: finiteOrNull, speed_tas_kts: finiteOrNull, heading: finiteOrNull }).passthrough().optional(),
          ),
          aircraft: z.preprocess(objectOrMissing, z.object({ icao: z.string().nullish() }).passthrough().optional()),
          plan: z.preprocess(objectOrMissing, z.object({ callsign: callsignOrNull, flight_no: callsignOrNull, departure: airport, arrival: airport }).passthrough().optional()),
          eta_minutes: finiteOrNull,
          distance_nm: finiteOrNull,
          progress: finiteOrNull,
          flight_status: z.string().nullish(),
        })
        .passthrough()
        .optional(),
    ),
  })
  .passthrough();

/** A part of a flight that is not the kind of value it should be is missing, so one odd value never costs the whole flight. (`optional` so that a part that is simply not there is fine too: in zod 4 a key whose schema is `unknown` is otherwise required.) */
const stringOrNull = z.unknown().optional().transform((v) => (typeof v === 'string' ? v : null));
const booleanOrNull = z.unknown().optional().transform((v) => (typeof v === 'boolean' ? v : null));
const integerOrNull = z.unknown().optional().transform((v) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null));

const AirlineSchema = z.object({ flights: z.array(z.unknown()).default([]) }).passthrough();

const AirlineFlightSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform(String),
    phase: stringOrNull,
    position: z.preprocess(
      objectOrMissing,
      z.object({ on_ground: booleanOrNull, altitude_ft: finiteOrNull, speed_tas_kts: finiteOrNull, heading: finiteOrNull }).passthrough().optional(),
    ),
    pilot: z.preprocess(objectOrMissing, z.object({ id: integerOrNull }).passthrough().optional()),
    aircraft: z.preprocess(objectOrMissing, z.object({ icao: icaoOrNull }).passthrough().optional()),
    aeroconomy: z.preprocess(objectOrMissing, z.object({ detected: booleanOrNull, ac_serial: integerOrNull }).passthrough().optional()),
    plan: z.preprocess(
      objectOrMissing,
      z
        .object({
          callsign: callsignOrNull,
          flight_no: callsignOrNull,
          departure: airport,
          arrival: airport,
          cruise_lvl: finiteOrNull,
          route: stringOrNull,
          waypoints: waypointList,
          departure_time: hhmmOrNull,
          arrival_time: hhmmOrNull,
          schedule_loaded: booleanOrNull,
        })
        .passthrough()
        .optional(),
    ),
    eta_minutes: finiteOrNull,
    distance_nm: finiteOrNull,
    progress: finiteOrNull,
    flight_status: stringOrNull,
    last_seen: isoMsOrNull,
    last_moved: isoMsOrNull,
  })
  .passthrough();

/** A short airline code as FsHub's feed takes it (the airline's abbreviation, such as `SKY`), or null when it is not one. */
const airlineCode = (raw: string): string | null => (/^[A-Za-z0-9]{2,6}$/.test(raw.trim()) ? raw.trim().toUpperCase() : null);

/**
 * What an airline's flights are remembered for, and shared by everything that asks (the landing estimates, `/monitor`, a person adding a monitor):
 * the feed is read once and they all use it. Short, because the estimates move by the minute; the callers ask about once a minute.
 */
const AIRLINE_CACHE_MS = 20_000;

export interface LiveFeedOptions {
  /** How long an airline's flights are shared between callers, in ms (default 20 seconds; 0 asks the feed every time). */
  airlineCacheMs?: number;
  fetchFn?: typeof fetch;
  logger?: Logger;
  userAgent?: string;
  baseUrl?: string;
  now?: () => number;
  /** Told of every request's outcome, for the Status page. Left out, nothing is recorded. A 404 counts as a success: the feed answered. */
  onResult?: (ok: boolean, detail: string | null) => void;
}

export class LiveFeed {
  private readonly fetchFn: typeof fetch;
  private readonly log: Logger;
  private readonly userAgent: string;
  private readonly base: string;
  private readonly now: () => number;
  private readonly sent: number[] = [];
  private lastWarnAt: number | null = null;
  /** Whether the outage going on now has been written to the log, so that its end is written too. */
  private warned = false;
  private readonly airlineCacheMs: number;
  /** An airline's flights as last read, and the read that is under way (callers that come while one is waiting share it). */
  private readonly airlines = new Map<string, { at: number; flights?: AirlineFlight[]; pending?: Promise<AirlineFlight[]> }>();
  private readonly onResult: NonNullable<LiveFeedOptions['onResult']>;

  constructor(opts: LiveFeedOptions = {}) {
    this.airlineCacheMs = opts.airlineCacheMs ?? AIRLINE_CACHE_MS;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.log = opts.logger ?? silentLogger;
    this.userAgent = opts.userAgent ?? 'FlightPanelBot';
    this.base = (opts.baseUrl ?? LIVE_FEED).replace(/\/+$/, '');
    this.now = opts.now ?? Date.now;
    this.onResult = opts.onResult ?? (() => undefined);
  }

  /** The FsHub IDs of the pilots online right now. */
  async onlinePilotIds(): Promise<Set<number>> {
    const body = await this.get('/pilots');
    if (body === null) throw new LiveFeedError('The live feed has no list of pilots.');
    const parsed = PilotsSchema.safeParse(body);
    if (!parsed.success) throw new LiveFeedError('The live feed sent a list of pilots in a form I do not understand.');
    return new Set(parsed.data.pilots.map((p) => p.id));
  }

  /** One pilot's flight, or null when they have no flight (not online, or not flying). */
  async pilot(pilotId: number): Promise<LivePilot | null> {
    if (!Number.isSafeInteger(pilotId) || pilotId <= 0) return null;
    const body = await this.get(`/pilot/${pilotId}`);
    if (body === null) return null;
    const parsed = PilotSchema.safeParse(body);
    if (!parsed.success) throw new LiveFeedError('The live feed sent a pilot in a form I do not understand.');
    const f = parsed.data.active_flight;
    const code = (v: string | null | undefined): string | null => {
      const t = (v ?? '').trim().toUpperCase();
      return /^[A-Z0-9-]{1,12}$/.test(t) ? t : null;
    };
    const flight: LiveFlight | null = f
      ? {
          flightId: f.id,
          phase: f.phase ?? null,
          onGround: f.position?.on_ground ?? null,
          dep: f.plan?.departure ?? null,
          arr: f.plan?.arrival ?? null,
          callsign: code(f.plan?.callsign),
          flightNo: code(f.plan?.flight_no),
          lastSeenAt: f.last_seen ?? null,
          lastMovedAt: f.last_moved ?? null,
          speedKts: f.position?.speed_tas_kts ?? null,
        }
      : null;
    const airborne = parsed.data.is_airborne ?? (flight !== null && isFlying(flight.phase, flight.onGround));
    return { pilotId: parsed.data.pilot_id, airborne: airborne === true && flight !== null, flight };
  }

  /** One pilot's flight in detail, or null when they have none (not online, or not flying). */
  async pilotDetail(pilotId: number): Promise<LiveDetail | null> {
    if (!Number.isSafeInteger(pilotId) || pilotId <= 0) return null;
    const body = await this.get(`/pilot/${pilotId}`);
    if (body === null) return null;
    const parsed = DetailSchema.safeParse(body);
    if (!parsed.success) throw new LiveFeedError('The live feed sent a pilot in a form I do not understand.');
    const f = parsed.data.active_flight;
    if (!f) return null;
    const code = (v: string | null | undefined, ok: RegExp): string | null => {
      const t = (v ?? '').trim().toUpperCase();
      return ok.test(t) ? t : null;
    };
    const onGround = f.position?.on_ground ?? null;
    const phase = f.phase ?? null;
    const airborne = parsed.data.is_airborne ?? isFlying(phase, onGround);
    return {
      flightId: f.id,
      phase,
      airborne: airborne === true,
      onGround,
      aircraftIcao: code(f.aircraft?.icao, /^[A-Z0-9]{2,5}$/),
      callsign: code(f.plan?.callsign ?? f.plan?.flight_no, /^[A-Z0-9-]{1,12}$/),
      dep: f.plan?.departure ?? null,
      arr: f.plan?.arrival ?? null,
      altitudeFt: f.position?.altitude_ft ?? null,
      speedKts: f.position?.speed_tas_kts ?? null,
      headingDeg: f.position?.heading ?? null,
      distanceToGoNm: f.distance_nm,
      progressPct: f.progress === null ? null : Math.min(100, Math.max(0, f.progress)),
      etaMinutes: f.eta_minutes,
      flightStatus: f.flight_status ? f.flight_status.toUpperCase().slice(0, 16) : null,
    };
  }

  /**
   * Every flight FsHub's live feed shows for an airline, in one request. A flight that cannot be read is left out (the others still are),
   * and an airline with nothing flying (or one the feed does not know) is an empty list.
   */
  async airlineFlights(abbr: string): Promise<AirlineFlight[]> {
    const code = airlineCode(abbr);
    if (code === null) return [];
    const now = this.now();
    const have = this.airlines.get(code);
    if (have?.pending) return have.pending;
    if (have?.flights && since(have.at, now) < this.airlineCacheMs) return have.flights;
    const pending = this.readAirline(code).then(
      (flights) => {
        this.airlines.set(code, { at: this.now(), flights });
        return flights;
      },
      (e: unknown) => {
        this.airlines.delete(code); // a failure is not remembered: the next caller asks again
        throw e;
      },
    );
    this.airlines.set(code, { at: have?.at ?? 0, ...(have?.flights ? { flights: have.flights } : {}), pending });
    return pending;
  }

  private async readAirline(code: string): Promise<AirlineFlight[]> {
    const body = await this.get(`/airline/${code}`);
    if (body === null) return [];
    const list = AirlineSchema.safeParse(body);
    if (!list.success) throw new LiveFeedError('The live feed sent an airline in a form I do not understand.');
    const out: AirlineFlight[] = [];
    for (const raw of list.data.flights) {
      const f = AirlineFlightSchema.safeParse(raw);
      if (!f.success) continue;
      const plan = f.data.plan;
      out.push({
        flightId: f.data.id,
        pilotId: f.data.pilot?.id ?? null,
        callsign: plan?.callsign ?? plan?.flight_no ?? null,
        flightNo: plan?.flight_no ?? null,
        dep: plan?.departure ?? null,
        arr: plan?.arrival ?? null,
        phase: f.data.phase ?? null,
        onGround: f.data.position?.on_ground ?? null,
        etaMinutes: f.data.eta_minutes ?? null,
        aircraftIcao: f.data.aircraft?.icao ?? null,
        altitudeFt: f.data.position?.altitude_ft ?? null,
        speedKts: f.data.position?.speed_tas_kts ?? null,
        headingDeg: f.data.position?.heading ?? null,
        distanceToGoNm: f.data.distance_nm,
        progressPct: f.data.progress === null ? null : Math.min(100, Math.max(0, f.data.progress)),
        flightStatus: f.data.flight_status ? f.data.flight_status.toUpperCase().slice(0, 16) : null,
        cruiseLevel: plan?.cruise_lvl ?? null,
        route: plan?.route ?? null,
        waypoints: plan?.waypoints ?? [],
        departureTimeHHMM: plan?.departure_time ?? null,
        arrivalTimeHHMM: plan?.arrival_time ?? null,
        scheduleLoaded: plan?.schedule_loaded ?? null,
        lastSeenAt: f.data.last_seen,
        lastMovedAt: f.data.last_moved,
        aeroconomyDetected: f.data.aeroconomy?.detected ?? null,
        aeroconomySerial: f.data.aeroconomy?.detected && f.data.aeroconomy.ac_serial ? f.data.aeroconomy.ac_serial : null,
      });
    }
    return out;
  }

  /** The JSON at a path, or null for a 404. Anything else that is not a good answer throws. */
  private async get(path: string): Promise<unknown | null> {
    const now = this.now();
    while (this.sent.length > 0 && since(this.sent[0] as number, now) > 60_000) this.sent.shift();
    if (this.sent.length >= REQUESTS_PER_MINUTE) throw new LiveFeedError('Too many requests to the live feed in a minute; waiting.');
    this.sent.push(now);

    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}${path}`, {
        headers: { accept: 'application/json', 'user-agent': this.userAgent },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw this.failed(`The live feed could not be reached (${e instanceof Error ? e.name : 'error'}).`);
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      this.answered();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw this.failed(`The live feed answered ${res.status}.`);
    }
    const text = await readTextCapped(res, MAX_BODY_CHARS);
    if (text === null) throw this.failed('The live feed sent far more than expected.');
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw this.failed('The live feed did not send JSON.');
    }
    this.answered();
    return body;
  }

  /** The error for a request that got no good answer. Whoever runs the bot is told in the log, at most once an hour. */
  private failed(message: string): LiveFeedError {
    this.onResult(false, message);
    const now = this.now();
    if (this.lastWarnAt === null || since(this.lastWarnAt, now) >= WARN_AGAIN_MS) {
      this.lastWarnAt = now;
      this.warned = true;
      this.log.warn(`${message} Until FsHub's live feed answers (${this.base}), landing times, /monitor and live tracking cannot see flights.`);
    }
    return new LiveFeedError(message);
  }

  private answered(): void {
    this.onResult(true, null);
    if (!this.warned) return;
    this.warned = false;
    this.log.info("FsHub's live feed is answering again");
  }
}

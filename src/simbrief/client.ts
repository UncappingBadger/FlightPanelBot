import { readTextCapped } from '../util/http.js';
import { silentLogger, type Logger } from '../util/log.js';
import { since } from '../util/clock.js';

/**
 * A pilot's own filed flight plan, from SimBrief's public fetcher API (developers.navigraph.com/docs/simbrief/fetching-ofp-data): no account
 * or key needed, just the numeric SimBrief pilot ID a pilot gives on the My details form (services/pilotId.ts's `parseSimbriefId`). Read-only,
 * and only ever asked for by that one number - nothing about a server or an airline.
 *
 * `GET https://www.simbrief.com/api/xml.fetcher.php?userid=<id>&json=1` answers the pilot's most recently filed OFP (operational flight plan)
 * as JSON, with HTTP 400 and a small body when that ID has filed none yet; there is no way to ask for an older one. Used by
 * flightAdvisor.ts for real wind-aloft data along a pilot's own filed route - see services/simbriefWind.ts for what is done with it.
 */
export const SIMBRIEF_FETCHER_URL = 'https://www.simbrief.com/api/xml.fetcher.php';

const TIMEOUT_MS = 10_000;
/** A full OFP in JSON, navlog and all, is well under this; a server sending far more than that is not one to read. */
const MAX_BODY_BYTES = 2_000_000;
/** How long a fetched OFP is reused before asking again: a flight plan does not change mid-flight, so there is no need to ask often. */
export const SIMBRIEF_TTL_MS = 20 * 60_000;

export interface SimbriefWindLevel {
  altitudeFt: number;
  dirDeg: number;
  speedKt: number;
}

export interface SimbriefFix {
  ident: string;
  latDeg: number;
  lonDeg: number;
  /** This fix's own leg length, in nm, from the fix (or the origin airport) before it. */
  legNm: number;
  /** The wind SimBrief forecasts at this fix, one for each altitude it was asked for. Empty when SimBrief gave none for it. */
  winds: SimbriefWindLevel[];
}

export interface SimbriefOfp {
  originIcao: string;
  originLatDeg: number;
  originLonDeg: number;
  destinationIcao: string;
  /** The flight number filed, upper-cased (the airline's own code first, where SimBrief has it); null when neither is given. */
  flightNumber: string | null;
  /** After the origin, in the order they are flown; the last is normally the destination airport itself. */
  fixes: SimbriefFix[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** One fetcher.php?json=1 response, read into what services/simbriefWind.ts needs. Null for anything not recognisable as one. */
export function parseOfp(json: unknown): SimbriefOfp | null {
  if (typeof json !== 'object' || json === null) return null;
  const j = json as Record<string, unknown>;
  const fetched = j.fetch as Record<string, unknown> | undefined;
  if (fetched?.status !== 'Success') return null;
  const origin = j.origin as Record<string, unknown> | undefined;
  const destination = j.destination as Record<string, unknown> | undefined;
  const originIcao = str(origin?.icao_code);
  const originLatDeg = num(origin?.pos_lat);
  const originLonDeg = num(origin?.pos_long);
  const destinationIcao = str(destination?.icao_code);
  if (!originIcao || originLatDeg === null || originLonDeg === null || !destinationIcao) return null;
  const general = j.general as Record<string, unknown> | undefined;
  const flightNumber = str(general?.icao_airline) && str(general?.flight_number) ? `${str(general!.icao_airline)}${str(general!.flight_number)}`.toUpperCase() : (str(general?.flight_number)?.toUpperCase() ?? null);
  const navlog = j.navlog as Record<string, unknown> | undefined;
  const rawFixes = Array.isArray(navlog?.fix) ? (navlog.fix as unknown[]) : [];
  const fixes: SimbriefFix[] = [];
  for (const raw of rawFixes) {
    if (typeof raw !== 'object' || raw === null) continue;
    const f = raw as Record<string, unknown>;
    const ident = str(f.ident);
    const latDeg = num(f.pos_lat);
    const lonDeg = num(f.pos_long);
    const legNm = num(f.distance);
    if (!ident || latDeg === null || lonDeg === null || legNm === null) continue;
    const windData = f.wind_data as Record<string, unknown> | undefined;
    const rawLevels = Array.isArray(windData?.level) ? (windData.level as unknown[]) : [];
    const winds: SimbriefWindLevel[] = [];
    for (const rawLevel of rawLevels) {
      if (typeof rawLevel !== 'object' || rawLevel === null) continue;
      const l = rawLevel as Record<string, unknown>;
      const altitudeFt = num(l.altitude);
      const dirDeg = num(l.wind_dir);
      const speedKt = num(l.wind_spd);
      if (altitudeFt === null || dirDeg === null || speedKt === null) continue;
      winds.push({ altitudeFt, dirDeg, speedKt });
    }
    fixes.push({ ident, latDeg, lonDeg, legNm, winds });
  }
  return { originIcao: originIcao.toUpperCase(), originLatDeg, originLonDeg, destinationIcao: destinationIcao.toUpperCase(), flightNumber, fixes };
}

export interface SimbriefClientOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  logger?: Logger;
  baseUrl?: string;
  /** Sent as the User-Agent so SimBrief can tell this app from a browser. Carries nothing about the pilot beyond the ID asked for. */
  userAgent?: string;
}

/** Asks SimBrief for a pilot's latest OFP, remembering the answer for a while so a flight followed closely does not ask again and again. */
export class SimbriefClient {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly base: string;
  private readonly userAgent: string;
  private readonly cache = new Map<number, { at: number; ofp: SimbriefOfp | null }>();
  private readonly inFlight = new Map<number, Promise<SimbriefOfp | null>>();

  constructor(opts: SimbriefClientOptions = {}) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? Date.now;
    this.log = opts.logger ?? silentLogger;
    this.base = opts.baseUrl ?? SIMBRIEF_FETCHER_URL;
    this.userAgent = opts.userAgent ?? 'FlightPanelBot';
  }

  /** The pilot's latest OFP, or null when they have none yet, it could not be asked for, or could not be read. Never throws. */
  async latestOfp(pilotId: number, maxAgeMs: number = SIMBRIEF_TTL_MS): Promise<SimbriefOfp | null> {
    const cached = this.cache.get(pilotId);
    if (cached && since(cached.at, this.now()) < maxAgeMs) return cached.ofp;
    const running = this.inFlight.get(pilotId);
    if (running) return running;
    const p = this.fetchOne(pilotId);
    this.inFlight.set(pilotId, p);
    try {
      return await p;
    } finally {
      this.inFlight.delete(pilotId);
    }
  }

  private async fetchOne(pilotId: number): Promise<SimbriefOfp | null> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}?userid=${pilotId}&json=1`, {
        headers: { accept: 'application/json', 'user-agent': this.userAgent },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (e) {
      this.log.debug(`SimBrief (pilot ${pilotId}) could not be asked: ${e instanceof Error ? e.message : e}`);
      return this.remember(pilotId, null);
    }
    if (!res.ok) {
      // HTTP 400 with a small body is simply "no OFP yet" (or an unknown ID); anything else is logged, but either way there is nothing to read.
      if (res.status !== 400) this.log.debug(`SimBrief (pilot ${pilotId}) answered HTTP ${res.status}`);
      await res.body?.cancel().catch(() => undefined);
      return this.remember(pilotId, null);
    }
    const body = await readTextCapped(res, MAX_BODY_BYTES).catch(() => null);
    if (body === null) return this.remember(pilotId, null);
    try {
      return this.remember(pilotId, parseOfp(JSON.parse(body)));
    } catch {
      return this.remember(pilotId, null);
    }
  }

  private remember(pilotId: number, ofp: SimbriefOfp | null): SimbriefOfp | null {
    this.cache.set(pilotId, { at: this.now(), ofp });
    return ofp;
  }
}

import { z } from 'zod';
import { AeroHttp, AEROCONOMY_API, AeroconomyError, type AeroHttpOptions } from './http.js';

export { AEROCONOMY_API, AeroconomyError };

/** Pages read at most for one list, so a server that never says "that was the last" cannot keep the bot reading. */
const MAX_PAGES = 20;
/** The contract list is filtered to these, since a finished or breached contract has no flights left to number. */
const LIVE_CONTRACT_STATUSES = ['active', 'awarded'] as const;
/** Contracts read for one airline, at most. */
export const MAX_CONTRACTS = 150;

/** A contract awarded to an airline. */
export interface AeroContract {
  id: number;
  status: string;
  /** How many flights (manifests) it has in all, when the list says. */
  total: number | null;
}

/** One flight of a contract, as far as the bot reads it. */
export interface AeroFlight {
  /** Aeroconomy's own id for this manifest - the `contract_manifest_id` the load/unload endpoints (see `manifestAssign.ts`) need - when the row said. */
  id?: number;
  /** The airline's own flight number, for example `SKY290`. */
  number: string;
  dep: string;
  arr: string;
  /** The landing window, in epoch ms. */
  start: number;
  end: number;
  /** `planned`, `available`, `assigned`, `completed`, `failed` or `cancelled`. */
  status: string;
  /** The serial of the aircraft attached to the flight (a flight that has been taken has one), when Aeroconomy says. */
  aircraftSerial?: number;
  /** What it carries: passengers, or kilograms of cargo. */
  payload?: { type: 'passengers' | 'cargo'; units: number };
  /** What it pays when landed in the middle of its window. */
  payment?: number;
}

/** What Aeroconomy's own public pilot page says about the aircraft a pilot is locked to right now - see `pilotAircraft`. */
export interface PilotAircraft {
  airlineId: number;
  businessId: number;
  /** The aircraft's own Aeroconomy serial, when the page said - the authoritative answer to "which aircraft", unlike the live
   *  feed's own serial (FsHub's Movements microservice), which can lag behind it by as much as the better part of an hour
   *  (see airframeMonitor.ts's `wrong_aircraft` and its own doc comment on `DETECTION_GRACE_MS`). */
  serial: number | null;
  registration: string | null;
  /** ICAO type code, e.g. `A359`. */
  icao: string | null;
  model: string | null;
  /** Whether Aeroconomy's own record currently has the aircraft airborne - not the live feed's groundspeed/phase heuristic
   *  (flightEtas.ts's `isMoving`), and not known to share its lag. */
  airborne: boolean | null;
  /** The contract this aircraft's currently loaded manifest belongs to, or null when it has none loaded. */
  contractId: number | null;
}

const ContractsPage = z
  .object({
    data: z.array(z.unknown()).default([]),
    meta: z.object({ next_cursor: z.string().nullish(), has_more: z.boolean().nullish() }).passthrough().nullish(),
  })
  .passthrough();

const objectOrMissing = (v: unknown): unknown => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined);

const ContractRow = z
  .object({
    id: z.number().int(),
    status: z.string().nullish(),
    awardee: z.preprocess(objectOrMissing, z.object({ type: z.string().nullish(), id: z.number().int().nullish() }).passthrough().optional()),
    progress: z.preprocess(objectOrMissing, z.object({ total: z.number().nullish() }).passthrough().optional()),
  })
  .passthrough();

const ManifestsPage = z
  .object({
    data: z.array(z.unknown()).default([]),
    meta: z.object({ last_page: z.number().int().nullish() }).passthrough().nullish(),
  })
  .passthrough();

/** `owner` and `lessee` are the same shape: who it is (a business owns outright; a lessee leases from someone else), and, when
 *  that someone is an airline, which one. */
const AircraftParty = z.object({ type: z.string().nullish(), fshub_airline_id: z.number().nullish(), business_id: z.number().nullish() }).passthrough().optional();

const Airframe = z.preprocess(objectOrMissing, z.object({ icao: z.string().nullish(), model: z.string().nullish() }).passthrough().optional());
const ContractManifestRef = z.preprocess(objectOrMissing, z.object({ contract_id: z.number().int().nullish() }).passthrough().optional());

const PilotPage = z
  .object({
    data: z
      .object({
        aircraft: z.preprocess(
          objectOrMissing,
          z
            .object({
              owner: z.preprocess(objectOrMissing, AircraftParty),
              lessee: z.preprocess(objectOrMissing, AircraftParty),
              serial: z.union([z.string(), z.number()]).nullish(),
              registration: z.string().nullish(),
              airborne: z.boolean().nullish(),
              airframe: Airframe,
              contract_manifest: ContractManifestRef,
            })
            .passthrough()
            .optional(),
        ),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const iso = z.string().transform((v, ctx) => {
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) ctx.addIssue({ code: 'custom', message: 'not a date' });
  return ms;
});

/** An aircraft serial as Aeroconomy writes it (`00000618`, or a plain number): the number, or null for anything else. */
function serialOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const ManifestRow = z
  .object({
    id: z.number().int().nullish(),
    flight_number: z.string(),
    origin_icao: z.string(),
    destination_icao: z.string(),
    status: z.string().nullish(),
    aircraft_serial: z.union([z.string(), z.number()]).nullish(),
    // Read by hand below: an odd value here must not cost the flight its place in the list.
    payload: z.unknown().optional(),
    midpoint_payment: z.unknown().optional(),
    arrival_window: z.object({ starts_at: iso, ends_at: iso }).passthrough(),
  })
  .passthrough();

/** A manifest's payload: how many passengers, or how many kilograms of cargo. Null when it says neither sensibly. */
function payloadOf(v: unknown): AeroFlight['payload'] | null {
  const p = v as { type?: unknown; count?: unknown; kg?: unknown } | null | undefined;
  const type = p?.type === 'passengers' || p?.type === 'cargo' ? p.type : null;
  const units = Number(type === 'passengers' ? p?.count : p?.kg);
  return type && Number.isFinite(units) && units > 0 ? { type, units } : null;
}

export type AeroconomyOptions = AeroHttpOptions;

/**
 * A small, read-only client for the PUBLIC parts of Aeroconomy's API (https://aeroconomy.com/docs/api-v1): the list of published
 * contracts, and one contract's manifests (its flights, each with the airline's own flight number). Neither needs an account or a token,
 * and nothing about any person is sent: the requests are plain GETs of public pages. It never sends a credential of any kind.
 *
 * Aeroconomy limits how fast it can be asked (a few dozen quick requests get a 429), so this client goes slowly on purpose: one request
 * every couple of seconds, and a wait for as long as a 429 says before trying again.
 */
export class AeroconomyClient extends AeroHttp {
  constructor(opts: AeroconomyOptions = {}) {
    super(opts);
  }

  /**
   * The contracts awarded to an airline (by its FsHub airline number) that still have flights to fly. The list of published contracts
   * is read a page at a time, filtered by Aeroconomy to the live ones, and the airline's are picked out here.
   */
  async airlineContracts(airlineId: number, statuses: readonly string[] = LIVE_CONTRACT_STATUSES): Promise<AeroContract[]> {
    if (!Number.isSafeInteger(airlineId) || airlineId <= 0) return [];
    const out: AeroContract[] = [];
    for (const status of statuses) {
      let cursor: string | null = null;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const body = await this.fetchJson(`/contracts?status=${status}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, undefined, 'the contracts list');
        const parsed = ContractsPage.safeParse(body);
        if (!parsed.success) throw new AeroconomyError('Aeroconomy sent a list of contracts in a form I do not understand.');
        for (const raw of parsed.data.data) {
          const row = ContractRow.safeParse(raw);
          if (!row.success) continue;
          const c = row.data;
          if (c.awardee?.type !== 'airline' || c.awardee.id !== airlineId) continue;
          out.push({ id: c.id, status: c.status ?? status, total: typeof c.progress?.total === 'number' ? c.progress.total : null });
        }
        cursor = parsed.data.meta?.has_more ? (parsed.data.meta.next_cursor ?? null) : null;
        if (!cursor) break;
      }
    }
    const seen = new Set<number>();
    return out.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true))).slice(0, MAX_CONTRACTS);
  }

  /** The first page of finished public contracts, whoever flew them: enough flights to see what a passenger or a kilogram of cargo pays. */
  async completedContracts(): Promise<number[]> {
    const parsed = ContractsPage.safeParse(await this.fetchJson('/contracts?status=completed&limit=100', undefined, 'the completed contracts'));
    if (!parsed.success) throw new AeroconomyError('Aeroconomy sent a list of contracts in a form I do not understand.');
    return parsed.data.data.flatMap((raw) => {
      const row = ContractRow.safeParse(raw);
      return row.success ? [row.data.id] : [];
    });
  }

  /**
   * Everything Aeroconomy's PUBLIC page for a pilot says about the aircraft they are locked to right now (nothing but the
   * pilot's public FsHub number is sent): which airline (and its backing business) controls it, its own serial/registration/
   * type, whether Aeroconomy itself currently has it airborne, and the contract its loaded manifest (if any) belongs to. An
   * airline-owned aircraft reports the airline as its `owner`; a leased one reports the owning business as `owner` but the
   * operating airline as `lessee` - Aeroconomy's own docs describe the pilot page as returning "airline owner or lessee
   * details" for exactly this reason, and only the lessee is "this airline" for a leased aircraft. Null when the page does
   * not exist, or the pilot has no aircraft locked to an airline either way.
   */
  async pilotAircraft(fshubPilotId: number): Promise<PilotAircraft | null> {
    if (!Number.isSafeInteger(fshubPilotId) || fshubPilotId <= 0) return null;
    const body = await this.fetchJson(`/pilots/${fshubPilotId}`, undefined, 'the pilot');
    const parsed = PilotPage.safeParse(body);
    const aircraft = parsed.success ? parsed.data.data?.aircraft : undefined;
    const party = aircraft?.owner?.type === 'airline' ? aircraft.owner : aircraft?.lessee?.type === 'airline' ? aircraft.lessee : undefined;
    if (!party || typeof party.fshub_airline_id !== 'number' || typeof party.business_id !== 'number') return null;
    return {
      airlineId: party.fshub_airline_id,
      businessId: party.business_id,
      serial: serialOf(aircraft?.serial),
      registration: aircraft?.registration ?? null,
      icao: aircraft?.airframe?.icao ?? null,
      model: aircraft?.airframe?.model ?? null,
      airborne: aircraft?.airborne ?? null,
      contractId: aircraft?.contract_manifest?.contract_id ?? null,
    };
  }

  /** The airline and business alone, from `pilotAircraft` - kept as its own method since it is by far the most-called shape
   *  (the "is this pilot locked to this airline" check several services share). */
  async pilotAircraftOwner(fshubPilotId: number): Promise<{ airlineId: number; businessId: number } | null> {
    const aircraft = await this.pilotAircraft(fshubPilotId);
    return aircraft ? { airlineId: aircraft.airlineId, businessId: aircraft.businessId } : null;
  }

  /** Every flight of one contract. A flight that cannot be read is left out; a contract that is gone is an empty list. */
  async manifests(contractId: number): Promise<AeroFlight[]> {
    if (!Number.isSafeInteger(contractId) || contractId <= 0) return [];
    const out: AeroFlight[] = [];
    let last = 1;
    for (let page = 1; page <= Math.min(last, MAX_PAGES); page++) {
      const body = await this.fetchJson(`/contracts/${contractId}/manifests?page=${page}`, undefined, "the contract's manifests");
      if (body === null) return out;
      const parsed = ManifestsPage.safeParse(body);
      if (!parsed.success) throw new AeroconomyError('Aeroconomy sent a contract in a form I do not understand.');
      last = parsed.data.meta?.last_page ?? 1;
      for (const raw of parsed.data.data) {
        const m = ManifestRow.safeParse(raw);
        if (!m.success) continue;
        out.push({
          ...(typeof m.data.id === 'number' ? { id: m.data.id } : {}),
          number: m.data.flight_number.trim().toUpperCase(),
          dep: m.data.origin_icao.trim().toUpperCase(),
          arr: m.data.destination_icao.trim().toUpperCase(),
          start: m.data.arrival_window.starts_at,
          end: m.data.arrival_window.ends_at,
          status: (m.data.status ?? '').toLowerCase(),
          ...(serialOf(m.data.aircraft_serial) !== null ? { aircraftSerial: serialOf(m.data.aircraft_serial) as number } : {}),
          ...(payloadOf(m.data.payload) ? { payload: payloadOf(m.data.payload)! } : {}),
          ...(Number(m.data.midpoint_payment) > 0 ? { payment: Number(m.data.midpoint_payment) } : {}),
        });
      }
    }
    return out;
  }
}

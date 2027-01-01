import { z } from 'zod';
import { AeroHttp, AeroconomyError, type AeroHttpOptions } from './http.js';

/**
 * Read-only access to the parts of Aeroconomy's API that need a token: an airline's aircraft (with how many hours each has flown since its last
 * 100-hour check and how worn it is) and each aircraft's logbook (every flight with the profit or loss Aeroconomy worked out for it). The token is the host's FsHub personal access token, which Aeroconomy accepts too.
 *
 * It only ever sends GET requests, only to Aeroconomy (the address is fixed, and a redirect is never followed, so the token cannot be sent
 * anywhere else), and it is only used when an admin asks for a profit check or the fleet, for the hourly look at the fleet's service, and for the daily
 * Operations Update (which also reads the airline's customer service and government subsidy). Nothing is ever written to Aeroconomy.
 */

/** An aircraft of an airline. */
export interface AeroAircraft {
  /** The numeric serial (`00000151` is 151). */
  serial: number;
  registration: string | null;
  type: string | null;
  /** The airport it is at now, by ICAO code, when Aeroconomy says. */
  airport?: string;
  /** `airline` or `business`, and the FsHub airline number when it is an airline's. */
  ownerType: string | null;
  ownerAirlineId: number | null;
  /** The business that backs an airline (what the aircraft list is asked by). */
  businessId: number | null;
  /**
   * The airline whose pilots may fly it (`pilot_access.airline`), when Aeroconomy names one. For an aircraft an airline leases this is the only way
   * to tell it is the airline's to fly, since its `owner` is whoever leases it out. Absent when the aircraft names no airline.
   */
  pilotAirlineId?: number | null;
  /** How many passengers and how much cargo (kg) it takes, and how it is fitted out, when Aeroconomy says. */
  maxPassengers?: number;
  maxCargoKg?: number;
  configuration?: 'pax' | 'cargo';
  /** The hours its engines have run since its last 100-hour check (`check_hours`: the check is due at 100, and can be booked from 90). Absent when Aeroconomy does not say. */
  checkHours?: number;
  /** Its internal wear and tear in percent (`wear`; an interior re-fit sets it back to 0), and its external wear and tear (`damage`; structural maintenance sets it back to 0). Absent when Aeroconomy does not say. */
  interiorWear?: number;
  exteriorWear?: number;
  /** Present when the aircraft is leased out to someone: the FsHub airline number of whoever has it, or null when that is not an airline. */
  lessee?: { airlineId: number | null };
  /**
   * Whether it is currently locked for its 100-hour check (`maintenance`: present and not null while locked, null once it is done). Present (true or
   * false) whenever Aeroconomy sends the field at all, which so far has been every aircraft; absent only if it stops sending it.
   */
  underMaintenance?: boolean;
  /**
   * When that lock is expected to lift, read from whatever Aeroconomy puts in `maintenance` while `underMaintenance` is true. Aeroconomy has never shown
   * us one locked, so the shape of that value is a guess (a timestamp, or an object holding one under a name like `until`): absent whenever it can't be
   * made out as a time, which it may well always be until this is checked against a real locked aircraft.
   */
  maintenanceUntil?: number;
  /** Whether Aeroconomy currently allows it to be flown (`is_flyable`). Absent when Aeroconomy does not say. */
  isFlyable?: boolean;
  /** Whether it currently has a systems failure needing attention (`systems_failure`). Absent when Aeroconomy does not say. */
  systemsFailure?: boolean;
  /** Whether it is airborne right now (`airborne`). Absent when Aeroconomy does not say. */
  airborne?: boolean;
  /** The contract this aircraft's currently loaded manifest belongs to, or null when it has none loaded - the same
   *  `contract_manifest.contract_id` field `client.ts`'s `pilotAircraft` reads off the very same aircraft object, just reached
   *  here without needing a pilot locked to it. Used by airframeMonitor.ts's idle-aircraft auto-manifest pass to tell an empty
   *  aircraft already carrying a manifest apart from one it may safely load onto. */
  contractId?: number | null;
}

/** One flight in an aircraft's logbook. */
export interface LogFlight {
  entryId: number;
  /** The FsHub flight ID of the flight, when the entry names one. */
  flightId: number | null;
  /** The callsign the flight was flown under (upper case), or null when it had none. */
  callsign: string | null;
  dep: string;
  arr: string;
  pilotId: number | null;
  pilotName: string | null;
  /** What Aeroconomy worked out the flight made (negative for a loss), in dollars, to the cent. */
  profit: number;
  /** When the flight landed, in epoch ms. */
  landedAt: number;
  /** The distance Aeroconomy logged for the flight, in nautical miles (it takes it from FsHub), or null when it gave none. */
  distanceNm: number | null;
  /** The type (ICAO code) of the aircraft whose logbook the entry is in, when known: set by whoever reads the logbook, not by Aeroconomy's entry. */
  aircraftType?: string | null;
  /** What the flight's manifest paid, when the entry says. */
  payment?: number;
  /** What the flight cost (fuel, landing fee, tie-down, slot fine and interest added up), when the entry names at least its fuel. */
  cost?: number;
}

/**
 * How Aeroconomy says an airline is doing (`GET /airlines/{id}/performance`): its customer satisfaction over the last 30 days, and the government subsidy it is
 * on course for this month. Aeroconomy answers only to an account that controls the airline.
 */
export interface AirlinePerformance {
  /** The airline's customer satisfaction in percent, or null when Aeroconomy has none for it (an airline with no gates or cargo pads has none). */
  satisfaction: number | null;
  /** How many days that rolling figure covers. */
  satisfactionDays: number | null;
  subsidy: {
    /** False when the airline gets no subsidy at all (it has no gates or cargo pads). */
    available: boolean;
    eligible: boolean | null;
    /** What this month's subsidy comes to as things stand, in dollars. */
    amount: number | null;
    /** What kind of airline Aeroconomy counts it as (`Network carrier`), when it says. */
    classification: string | null;
    /** The satisfaction and reliability the subsidy is judged by, and the satisfaction it needs, in percent. */
    satisfaction: number | null;
    satisfactionRequired: number | null;
    reliability: number | null;
    /** When the next subsidy is paid, in epoch ms. */
    nextPaymentAt: number | null;
  };
}

const objectOrMissing = (v: unknown): unknown => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined);

const AircraftRow = z
  .object({
    serial: z.union([z.string(), z.number()]),
    registration: z.string().nullish(),
    current_airport_icao: z.unknown().optional(),
    airframe: z.preprocess(objectOrMissing, z.object({ icao: z.string().nullish() }).passthrough().optional()),
    owner: z.preprocess(objectOrMissing, z.object({ type: z.string().nullish(), fshub_airline_id: z.number().nullish(), business_id: z.number().nullish() }).passthrough().optional()),
    // Read by hand below, never strictly: an odd value here must not cost an aircraft its place in the list.
    pilot_access: z.unknown().optional(),
    max_passengers: z.unknown().optional(),
    max_cargo_kg: z.unknown().optional(),
    configuration: z.unknown().optional(),
    check_hours: z.unknown().optional(),
    wear: z.unknown().optional(),
    damage: z.unknown().optional(),
    lessee: z.unknown().optional(),
    maintenance: z.unknown().optional(),
    is_flyable: z.unknown().optional(),
    systems_failure: z.unknown().optional(),
    airborne: z.unknown().optional(),
    contract_manifest: z.preprocess(objectOrMissing, z.object({ contract_id: z.number().nullish() }).passthrough().optional()),
  })
  .passthrough();

const ListPage = z.object({ data: z.array(z.unknown()).default([]) }).passthrough();
const OnePage = z.object({ data: z.unknown() }).passthrough();

const LogRow = z
  .object({
    id: z.number().int(),
    event_type: z.string(),
    description: z.string().nullish(),
    callsign: z.string().nullish(),
    source_flight_id: z.number().int().nullish(),
    pilot: z.preprocess(objectOrMissing, z.object({ fshub_user_id: z.number().int().nullish(), name: z.string().nullish() }).passthrough().optional()),
    profit_loss: z.union([z.string(), z.number()]).nullish(),
    distance_nm: z.unknown().optional(),
    occurred_at: z.string(),
  })
  .passthrough();

/** A sum of money or a capacity as Aeroconomy writes it (a number, or text like `1250.50`), or null when it is none. */
function amount(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Hours of engine time as Aeroconomy writes them (text like `85.58`), or null when they are not a sensible number. */
function hours(value: unknown): number | null {
  const n = amount(value);
  return n !== null && n >= 0 && n <= 1_000_000 ? n : null;
}

/** A wear figure as Aeroconomy writes it (text like `76.88`), or null when it is not between 0 and 100. */
function percent(value: unknown): number | null {
  const n = amount(value);
  return n !== null && n >= 0 && n <= 100 ? n : null;
}

/** Whether a value is there at all and says something, as opposed to Aeroconomy's way of saying "no": absent, null, false, empty or zero. */
const isSaid = (value: unknown): boolean => value !== null && value !== undefined && value !== false && value !== '' && value !== 0;

/** No lock lasts anywhere near this long: a value further out than this is a misread, not a real lift time. */
const MAINTENANCE_AHEAD_MS = 30 * 24 * 3_600_000;

/**
 * A guess at the time a maintenance lock lifts, from whatever shape Aeroconomy puts in `maintenance` (unconfirmed: see
 * `maintenanceUntil` on AeroAircraft). Capped to a sane window ahead of now: a malformed date, or a number misread as the wrong
 * unit, must not park the whole airline's Fleet Update on some implausible far-future date until then.
 */
function maintenanceUntil(value: unknown): number | null {
  if (!isSaid(value)) return null;
  const sane = (at: number): number | null => (Number.isFinite(at) && at <= Date.now() + MAINTENANCE_AHEAD_MS ? at : null);
  if (typeof value === 'string') return sane(Date.parse(value));
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e12) return sane(value); // looks like epoch milliseconds
    if (value > 1e9) return sane(value * 1000); // looks like epoch seconds
    return null; // too small to be a sensible timestamp (a countdown in minutes or seconds, perhaps)
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['until', 'unlock_after_ts', 'available_at', 'ends_at', 'locked_until']) {
      const at = maintenanceUntil((value as Record<string, unknown>)[key]);
      if (at !== null) return at;
    }
  }
  return null;
}

/** Whom an aircraft is leased out to (`lessee`), or null when it is leased to nobody. A lessee that is not an airline has no airline number. */
function lesseeOf(value: unknown): { airlineId: number | null } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = (value as { fshub_airline_id?: unknown }).fshub_airline_id;
  return { airlineId: typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null };
}

/** What a logbook entry says the flight cost: its fuel and its fees added up, or null when it does not even name the fuel. */
function costOf(entry: Record<string, unknown>): number | null {
  const fuel = amount(entry.fuel_cost);
  if (fuel === null) return null;
  return ['landing_fee', 'tie_down_fee', 'slot_fine', 'credit_interest'].reduce((sum, key) => sum + Math.abs(amount(entry[key]) ?? 0), Math.abs(fuel));
}

/** A distance as the logbook gives it (a number, or text like `392.00`), or null when it is not a sensible one. */
function nauticalMiles(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 100_000 ? n : null;
}

/** A percentage as Aeroconomy writes it (a number or text), or null when it is not one between 0 and 100. */
const percentage = (value: unknown): number | null => {
  const n = amount(value);
  return n !== null && n >= 0 && n <= 100 ? n : null;
};

const asRecord = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** What `GET /airlines/{id}/performance` says, read leniently: a figure that is missing or odd is null, never a failure. */
export function performanceFrom(body: unknown): AirlinePerformance | null {
  const data = asRecord(asRecord(body).data);
  if (Object.keys(data).length === 0) return null;
  const sat = asRecord(data.customer_satisfaction);
  const sub = asRecord(data.government_subsidy);
  const next = typeof sub.next_payment_at === 'string' ? Date.parse(sub.next_payment_at) : Number.NaN;
  const days = amount(sat.period_days);
  return {
    satisfaction: sat.available === false ? null : percentage(sat.percentage),
    satisfactionDays: days !== null && days > 0 && days <= 366 ? Math.round(days) : null,
    subsidy: {
      available: sub.available === true,
      eligible: typeof sub.eligible === 'boolean' ? sub.eligible : null,
      amount: sub.available === true && amount(sub.calculated_amount) !== null && (amount(sub.calculated_amount) as number) >= 0 ? (amount(sub.calculated_amount) as number) : null,
      classification: typeof sub.classification_label === 'string' && sub.classification_label.trim() ? sub.classification_label.trim().slice(0, 60) : null,
      satisfaction: percentage(sub.satisfaction_percentage),
      satisfactionRequired: percentage(sub.satisfaction_required_percentage),
      reliability: percentage(sub.reliability_percentage),
      nextPaymentAt: Number.isFinite(next) ? next : null,
    },
  };
}

const ROUTE = /^Flight \[([A-Za-z0-9]{3,5}) > ([A-Za-z0-9]{3,5})\]$/;

/** The FsHub airline whose pilots may fly an aircraft (`pilot_access.airline.fshub_airline_id`), or null when the aircraft names none or the value is not one. */
function pilotAirline(access: unknown): number | null {
  const airline = (access as { airline?: unknown } | null | undefined)?.airline;
  const id = (airline as { fshub_airline_id?: unknown } | null | undefined)?.fshub_airline_id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function aircraftFrom(raw: unknown): AeroAircraft | null {
  const row = AircraftRow.safeParse(raw);
  if (!row.success) return null;
  const serial = Number(row.data.serial);
  if (!Number.isSafeInteger(serial) || serial <= 0) return null;
  const maintenanceAt = maintenanceUntil(row.data.maintenance);
  return {
    serial,
    registration: row.data.registration ?? null,
    type: row.data.airframe?.icao ?? null,
    ...(typeof row.data.current_airport_icao === 'string' && /^[A-Za-z0-9]{3,4}$/.test(row.data.current_airport_icao) ? { airport: row.data.current_airport_icao.toUpperCase() } : {}),
    ownerType: row.data.owner?.type ?? null,
    ownerAirlineId: row.data.owner?.fshub_airline_id ?? null,
    businessId: row.data.owner?.business_id ?? null,
    ...(pilotAirline(row.data.pilot_access) !== null ? { pilotAirlineId: pilotAirline(row.data.pilot_access) } : {}),
    ...((amount(row.data.max_passengers) ?? 0) > 0 ? { maxPassengers: amount(row.data.max_passengers) as number } : {}),
    ...((amount(row.data.max_cargo_kg) ?? 0) > 0 ? { maxCargoKg: amount(row.data.max_cargo_kg) as number } : {}),
    ...(row.data.configuration === 'pax' || row.data.configuration === 'cargo' ? { configuration: row.data.configuration } : {}),
    ...(hours(row.data.check_hours) !== null ? { checkHours: hours(row.data.check_hours) as number } : {}),
    ...(percent(row.data.wear) !== null ? { interiorWear: percent(row.data.wear) as number } : {}),
    ...(percent(row.data.damage) !== null ? { exteriorWear: percent(row.data.damage) as number } : {}),
    ...(lesseeOf(row.data.lessee) !== null ? { lessee: lesseeOf(row.data.lessee) as { airlineId: number | null } } : {}),
    ...(row.data.maintenance !== undefined ? { underMaintenance: isSaid(row.data.maintenance), ...(maintenanceAt !== null ? { maintenanceUntil: maintenanceAt } : {}) } : {}),
    ...(typeof row.data.is_flyable === 'boolean' ? { isFlyable: row.data.is_flyable } : {}),
    ...(typeof row.data.systems_failure === 'boolean' ? { systemsFailure: row.data.systems_failure } : {}),
    ...(typeof row.data.airborne === 'boolean' ? { airborne: row.data.airborne } : {}),
    ...(row.data.contract_manifest !== undefined ? { contractId: row.data.contract_manifest?.contract_id ?? null } : {}),
  };
}

export class AeroconomyAccountClient extends AeroHttp {
  constructor(
    private readonly token: string,
    opts: AeroHttpOptions = {},
  ) {
    super(opts);
    if (!token.trim()) throw new AeroconomyError('There is no FsHub token to read Aeroconomy with.');
  }

  /** One aircraft, by serial; null when there is none. */
  async aircraft(serial: number): Promise<AeroAircraft | null> {
    if (!Number.isSafeInteger(serial) || serial <= 0) return null;
    const body = await this.fetchJson(`/aircraft/${serial}`, this.token, 'the aircraft');
    if (body === null) return null;
    const page = OnePage.safeParse(body);
    return page.success ? aircraftFrom(page.data.data) : null;
  }

  /**
   * How the airline is doing: its customer satisfaction and subsidy. Null when Aeroconomy has no such airline. Throws an `AeroconomyError` with status 403 when the
   * account the token belongs to does not control the airline.
   */
  async performance(fshubAirlineId: number): Promise<AirlinePerformance | null> {
    if (!Number.isSafeInteger(fshubAirlineId) || fshubAirlineId <= 0) return null;
    const body = await this.fetchJson(`/airlines/${fshubAirlineId}/performance`, this.token, "the airline's performance");
    if (body === null) return null;
    const read = performanceFrom(body);
    if (!read) throw new AeroconomyError('Aeroconomy sent the airline\'s performance in a form I do not understand.');
    return read;
  }

  /** The aircraft a business (an airline's backing business) owns. An aircraft that cannot be read is left out. */
  ownedAircraft(businessId: number): Promise<AeroAircraft[]> {
    return this.aircraftOf(businessId, 'owned');
  }

  /**
   * The aircraft a business leases (from another owner, or one it leases to itself). The same list as the owned one, with the aircraft's own `owner`
   * being whoever leases it out, so only `pilotAirlineId` says which airline's pilots fly it. An airline that leases nothing gets an empty list.
   */
  leasedAircraft(businessId: number): Promise<AeroAircraft[]> {
    return this.aircraftOf(businessId, 'leased');
  }

  private async aircraftOf(businessId: number, which: 'owned' | 'leased'): Promise<AeroAircraft[]> {
    if (!Number.isSafeInteger(businessId) || businessId <= 0) return [];
    const body = await this.fetchJson(`/businesses/${businessId}/aircraft/${which}`, this.token, `the business's ${which} aircraft`);
    if (body === null) return [];
    const page = ListPage.safeParse(body);
    if (!page.success) throw new AeroconomyError('Aeroconomy sent a list of aircraft in a form I do not understand.');
    const out: AeroAircraft[] = [];
    for (const raw of page.data.data) {
      const a = aircraftFrom(raw);
      if (a) out.push(a);
    }
    return out;
  }

  /**
   * The flights in an aircraft's logbook (the newest hundred entries Aeroconomy gives), each with its profit or loss. Entries that are not
   * flights (a registration, a check, a transfer), and flights that cannot be read, are left out.
   */
  async logbook(serial: number): Promise<LogFlight[]> {
    if (!Number.isSafeInteger(serial) || serial <= 0) return [];
    const body = await this.fetchJson(`/aircraft/${serial}/logbook`, this.token, "the aircraft's logbook");
    if (body === null) return [];
    const page = ListPage.safeParse(body);
    if (!page.success) throw new AeroconomyError('Aeroconomy sent a logbook in a form I do not understand.');
    const out: LogFlight[] = [];
    for (const raw of page.data.data) {
      const row = LogRow.safeParse(raw);
      if (!row.success || row.data.event_type !== 'flight') continue;
      const route = ROUTE.exec(row.data.description ?? '');
      const profit = row.data.profit_loss === null || row.data.profit_loss === undefined ? Number.NaN : Number(row.data.profit_loss);
      const landedAt = Date.parse(row.data.occurred_at);
      if (!route || !Number.isFinite(profit) || !Number.isFinite(landedAt)) continue;
      const callsign = (row.data.callsign ?? '').trim().toUpperCase();
      out.push({
        entryId: row.data.id,
        flightId: row.data.source_flight_id ?? null,
        callsign: callsign || null,
        dep: (route[1] as string).toUpperCase(),
        arr: (route[2] as string).toUpperCase(),
        pilotId: row.data.pilot?.fshub_user_id ?? null,
        pilotName: row.data.pilot?.name?.trim() || null,
        profit: Math.round(profit * 100) / 100,
        landedAt,
        distanceNm: nauticalMiles(row.data.distance_nm),
        ...(amount((row.data as Record<string, unknown>).midpoint_payment) !== null ? { payment: amount((row.data as Record<string, unknown>).midpoint_payment) as number } : {}),
        ...(costOf(row.data as Record<string, unknown>) !== null ? { cost: costOf(row.data as Record<string, unknown>) as number } : {}),
      });
    }
    return out;
  }
}

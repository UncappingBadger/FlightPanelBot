import { z } from 'zod';
import { AeroHttp, AeroconomyError, type AeroHttpOptions } from './http.js';

/**
 * What an airport generates and has, from Aeroconomy's PUBLIC airport answer (`GET /api/v1/airports/{ICAO}`, the figures on the airport's page on
 * Aeroconomy and on FsHub's Economy tab). It needs no account and no token, and nothing about any person is sent. It is not in Aeroconomy's published
 * list of endpoints, so it is read leniently: a figure that is missing counts as none.
 *
 * Aeroconomy answers zeros for a code that is no airport at all, so whether an airport exists is never decided from this.
 */
export interface AirportEconomy {
  icao: string;
  /** Aeroconomy's OGS score of the airport. */
  ogs: number;
  /** Passengers generated in an hour. */
  pax: number;
  /** Cargo generated in an hour, in tonnes. */
  cargoT: number;
  gates: number;
  gatesFree: number;
  pads: number;
  padsFree: number;
  fbos: number;
  fbosFree: number;
  houses: number;
  mansions: number;
  hotels: number;
}

const count = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((v) => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  });

const AirportPage = z.object({
  data: z
    .object({
      ogs_score: count,
      pax_per_hour: count,
      cargo_per_hour: count,
      total_gates: count,
      remaining_gates: count,
      total_cargo_pads: count,
      remaining_cargo_pads: count,
      total_fbos: count,
      remaining_fbos: count,
      houses_in_the_area: count,
      mansions_in_the_area: count,
      hotels_in_the_area: count,
    })
    .passthrough(),
});

export class AeroAirportClient extends AeroHttp {
  constructor(opts: AeroHttpOptions = {}) {
    super(opts);
  }

  /** One airport's figures; null when Aeroconomy has no page for it. */
  async airport(icao: string): Promise<AirportEconomy | null> {
    const code = icao.trim().toUpperCase();
    if (!/^[A-Z0-9]{3,4}$/.test(code)) return null;
    const body = await this.fetchJson(`/airports/${code}`, undefined, 'that airport');
    if (body === null) return null;
    const page = AirportPage.safeParse(body);
    // An answer without a single one of the figures is not an airport page: better to say so than to record an airport that generates nothing.
    const raw = (body as { data?: Record<string, unknown> }).data;
    if (!page.success || !raw || (raw.pax_per_hour === undefined && raw.cargo_per_hour === undefined)) throw new AeroconomyError('Aeroconomy sent an airport in a form I do not understand.');
    const d = page.data.data;
    return {
      icao: code,
      ogs: d.ogs_score,
      pax: d.pax_per_hour,
      cargoT: d.cargo_per_hour,
      gates: d.total_gates,
      gatesFree: d.remaining_gates,
      pads: d.total_cargo_pads,
      padsFree: d.remaining_cargo_pads,
      fbos: d.total_fbos,
      fbosFree: d.remaining_fbos,
      houses: d.houses_in_the_area,
      mansions: d.mansions_in_the_area,
      hotels: d.hotels_in_the_area,
    };
  }
}

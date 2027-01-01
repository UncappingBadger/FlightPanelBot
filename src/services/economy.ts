import type { AeroAircraft, LogFlight } from '../aeroconomy/account.js';
import type { AeroAirportClient } from '../aeroconomy/airports.js';
import type { AeroconomyClient, AeroContract, AeroFlight } from '../aeroconomy/client.js';
import type { Panel, Store, StoredAirport } from '../db/store.js';
import { parseCsv, parseLegChain } from '../jobs/import.js';
import { downloadSheetCsv, findHeader, isCancelled, sheetRefOf } from '../jobs/sheet.js';
import { since } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';
import { rangeFor, typicalCapacity } from './aircraftData.js';
import { greatCircleNm, type AirportDirectory } from './airports.js';
import { ProfitError } from './airlineProfits.js';
import {
  emptyModel,
  fitLine,
  flagAirports,
  MAX_ROUTE_HUBS,
  MODEL_VERSION,
  routeWith,
  suggestRoutes,
  visitedAirports,
  type AirlineModel,
  type AirportFlag,
  type FleetType,
  type LoadKind,
  type Observed,
  type RouteIdea,
  type ScheduledRoute,
} from './routePlanner.js';
import { normalizeAircraft } from './safetyPay.js';

/** An airport's figures, the airline's aircraft and past flights are all read again this long after they were last read. */
export const ECONOMY_REFRESH_MS = 24 * 3_600_000;
/** A read that failed is not tried again for this long. */
const RETRY_MS = 60 * 60_000;
/** Said of an airport Aeroconomy has no page for. That is an answer rather than trouble: it does not stop a pass, and is asked again after a day. */
const NO_PAGE = 'Aeroconomy has no page for it.';
/** How often the list of the world's airports is read again. */
const LIST_AGE_MS = 7 * ECONOMY_REFRESH_MS;
/** Airports read in one pass. A pass starts about once a minute and, at one request every three seconds, has to be over before the next is due. */
const BATCH = 18;
/** Airports this close to a hub are read before the rest of the world, nearest first. */
export const NEAR_HUB_NM = 1000;
/**
 * Airports read in one pass while there is a backlog near a hub that has never been read: one request every second and a half, two thirds of the 60 a
 * minute Aeroconomy allows, so that somebody's search still gets through.
 */
const NEAR_BATCH = 36;
/** Hubs read the moment they are added; any more are first in line for the daily reading. */
const HUBS_READ_AT_ONCE = 8;
/** After this many failures in a row Aeroconomy is taken to be down, and the pass stops. */
const FAILURES_IN_A_ROW = 3;
/** Contracts whose flights are read to learn what a load pays: the airline's newest, and (only if those say too little) other finished ones. */
const OWN_CONTRACTS = 60;
const OTHER_CONTRACTS = 25;
const ENOUGH_PAY_POINTS = 10;

const KV_LIST_AT = 'economy.list_at';
const KV_LIST_FAILED = 'economy.list_failed_at';
/** When every one of the world's daily airports had first been asked about. */
const KV_WORLD_READ = 'economy.world_read_at';
/** How many airports the lists of the most productive hold. */
export const TOP_AIRPORTS = 10;
/** Airports this close together are taken to serve the same city area: Aeroconomy's figures stay high out to about this far from a big city. */
export const SAME_AREA_NM = 75;

export interface EconomyDeps {
  store: Store;
  /** Reads the daily airports, slowly. */
  client: Pick<AeroAirportClient, 'airport'>;
  /** Reads the airports near the hubs the first time, faster. */
  near: Pick<AeroAirportClient, 'airport'>;
  /** Reads an airport somebody is waiting for. */
  quick: Pick<AeroAirportClient, 'airport'>;
  airports: Pick<AirportDirectory, 'coords' | 'majorAirports'>;
  publicClient: Partial<Pick<AeroconomyClient, 'airlineContracts' | 'manifests' | 'completedContracts'>>;
  /** The airline's aircraft and logbooks; null without the host's FsHub token. */
  profits: { companyHistory(panel: Panel): Promise<Array<{ aircraft: AeroAircraft; flights: LogFlight[] }>> } | null;
  download?: typeof downloadSheetCsv;
  fetchFn?: typeof fetch;
  now?: () => number;
  logger?: Logger;
}

/**
 * The airports that generate the most passengers, or the most cargo, one from each city area. Going down from the most productive, an airport is kept
 * only when it is clear of the places already taken (the hubs) and of every airport kept before it. Of airports that generate the same, the one with
 * the most room to build on stands for its area.
 */
export function bestByArea(airports: StoredAirport[], by: 'pax' | 'cargo', positions: Map<string, { lat: number; lon: number }>, taken: Array<{ lat: number; lon: number }>, limit: number): StoredAirport[] {
  const made = (a: StoredAirport): number => (by === 'pax' ? a.pax : a.cargoT);
  const room = (a: StoredAirport): number => (by === 'pax' ? a.gatesFree : a.padsFree);
  const ranked = airports.filter((a) => made(a) > 0).sort((a, b) => made(b) - made(a) || room(b) - room(a) || b.ogs - a.ogs || a.icao.localeCompare(b.icao));
  const near = [...taken];
  const kept: StoredAirport[] = [];
  for (const a of ranked) {
    if (kept.length >= limit) break;
    const at = positions.get(a.icao);
    if (!at || near.some((place) => greatCircleNm(place, at) <= SAME_AREA_NM)) continue;
    near.push(at);
    kept.push(a);
  }
  return kept;
}

/** The airports that generate the most, passengers and cargo apart. */
export interface TopAirports {
  pax: StoredAirport[];
  cargo: StoredAirport[];
  names: Map<string, string | null>;
}

/** An airport somebody asked about. */
export interface LookedUp {
  code: string;
  /** Its name, or null when the bot knows of no airport with that code. */
  name: string | null;
  known: boolean;
  airport: StoredAirport | null;
  /** Why there are no figures, or why they are old. */
  problem?: string;
}

export class EconomyService {
  private readonly log: Logger;
  private readonly now: () => number;
  private running = false;
  private stopped = false;
  private current: Promise<void> = Promise.resolve();
  private readonly building = new Map<string, Promise<AirlineModel>>();

  constructor(private readonly d: EconomyDeps) {
    this.log = d.logger ?? silentLogger;
    this.now = d.now ?? Date.now;
  }

  stop(): void {
    this.stopped = true;
  }

  /** One pass of the daily work, while some server has its hubs board on: the airport list, the airline, then the next airports that are due. */
  run(): Promise<void> {
    if (this.running) return this.current;
    this.running = true;
    this.current = this.pass().finally(() => {
      this.running = false;
    });
    return this.current;
  }

  private async pass(): Promise<void> {
    const boards = this.d.store.listHubBoards().filter((b) => b.channelId !== null);
    if (boards.length === 0 || this.stopped) return;
    await this.readAirportList();
    for (const board of boards) {
      if (this.stopped) return;
      if (board.modelAt !== null && since(board.modelAt, this.now()) < ECONOMY_REFRESH_MS && this.model(board.guildId)?.version === MODEL_VERSION) continue;
      await this.buildModel(board.guildId);
    }

    const now = this.now();
    const first = boards.flatMap((b) => {
      const board = this.d.store.getHubBoard(b.guildId);
      const model = this.model(b.guildId);
      return board ? [...board.hubs, ...[...visitedAirports(model?.routes ?? []).keys()].filter((c) => !model!.unknown.includes(c))] : [];
    });
    // After the named ones come the airports near a hub (those never read, then the rest, each nearest first), and only then the world.
    const near = this.nearHubs()
      .filter((a) => (a.checkedAt === null || a.checkedAt <= now - ECONOMY_REFRESH_MS) && (a.triedAt === null || a.triedAt <= now - RETRY_MS))
      .sort((a, b) => Number(a.checkedAt !== null) - Number(b.checkedAt !== null));
    // Many never read yet (a board just turned on, or a hub just added): this pass reads twice as many, twice as fast.
    const quickly = near.filter((a) => a.checkedAt === null).length >= BATCH;
    const client = quickly ? this.d.near : this.d.client;
    let failures = 0;
    for (const code of this.d.store.dueAirports(now - ECONOMY_REFRESH_MS, now - RETRY_MS, [...first, ...near.map((a) => a.icao)], quickly ? NEAR_BATCH : BATCH)) {
      if (this.stopped || failures >= FAILURES_IN_A_ROW) break;
      const why = await this.read(client, code);
      failures = why === null || why === NO_PAGE ? 0 : failures + 1;
    }
  }

  /** The daily airports within NEAR_HUB_NM of a hub on a board that is on, nearest first. */
  private nearHubs() {
    const hubs = this.d.store.listHubBoards().filter((b) => b.channelId !== null).flatMap((b) => b.hubs);
    const at = [...this.d.store.getAirportCoords(hubs).values()];
    if (at.length === 0) return [];
    return this.d.store
      .sweepPositions()
      .map((a) => ({ ...a, nm: Math.min(...at.map((hub) => greatCircleNm(hub, a))) }))
      .filter((a) => a.nm <= NEAR_HUB_NM)
      .sort((a, b) => a.nm - b.nm);
  }

  /** Read one airport and keep what it says. Returns why it could not be read, or null when it was. */
  private async read(client: Pick<AeroAirportClient, 'airport'>, code: string): Promise<string | null> {
    try {
      const a = await client.airport(code);
      if (!a) {
        // Noted as though asked later than now, so that the wait for the next try comes to a day.
        this.d.store.noteAirportTried(code, this.now() + ECONOMY_REFRESH_MS - RETRY_MS);
        return NO_PAGE;
      }
      this.d.store.saveAirportEconomy(a, this.now());
      return null;
    } catch (e) {
      this.d.store.noteAirportTried(code, this.now());
      const why = e instanceof Error ? e.message : String(e);
      this.log.debug(`Could not read airport ${code} from Aeroconomy: ${why}`);
      return why;
    }
  }

  /** Keep the list of airports that are read every day up to date. */
  private async readAirportList(): Promise<void> {
    const { store } = this.d;
    const now = this.now();
    const at = Number(store.getKv(KV_LIST_AT) ?? 0);
    if (at > 0 && since(at, now) < LIST_AGE_MS) return;
    const failed = Number(store.getKv(KV_LIST_FAILED) ?? 0);
    if (failed > 0 && since(failed, now) < RETRY_MS) return;
    const codes = await this.d.airports.majorAirports();
    if (!codes || codes.length === 0) {
      store.setKv(KV_LIST_FAILED, String(now));
      return;
    }
    store.setSweepAirports(codes);
    store.setKv(KV_LIST_AT, String(now));
    this.log.info(`${codes.length} airports will be read from Aeroconomy once a day`);
  }

  /** How far today's reading of the world's airports has got. */
  progress(): { total: number; read: number } {
    return this.d.store.sweepCounts(this.now() - ECONOMY_REFRESH_MS);
  }

  /** Whether every one of the world's daily airports has been asked about at least once. Once so it stays so, whatever is added to the list later. */
  worldRead(): boolean {
    if (this.d.store.getKv(KV_WORLD_READ)) return true;
    const { total, read } = this.d.store.sweepTried();
    if (total === 0 || read < total) return false;
    this.d.store.setKv(KV_WORLD_READ, String(this.now()));
    return true;
  }

  /** How far the first reading of the world has got. */
  worldProgress(): { total: number; read: number } {
    return this.d.store.sweepTried();
  }

  /** The city areas that generate the most passengers and the most cargo, leaving out those of the server's hubs: somewhere to grow to. */
  async top(guildId: string): Promise<TopAirports> {
    const hubs = this.d.store.getHubBoard(guildId)?.hubs ?? [];
    const airports = this.d.store.listGeneratingAirports();
    const positions = await this.d.airports.coords([...airports.map((a) => a.icao), ...hubs]);
    const taken = hubs.flatMap((hub) => positions.get(hub) ?? []);
    const pax = bestByArea(airports, 'pax', positions, taken, TOP_AIRPORTS);
    const cargo = bestByArea(airports, 'cargo', positions, taken, TOP_AIRPORTS);
    return { pax, cargo, names: await this.names([...pax, ...cargo].map((a) => a.icao)) };
  }

  /** How many of the airports near the hubs have been asked about at least once. */
  nearProgress(): { total: number; read: number } {
    const near = this.nearHubs();
    return { total: near.length, read: near.filter((a) => a.triedAt !== null).length };
  }

  /** What the last daily look at a server's airline found, or null before the first. */
  model(guildId: string): AirlineModel | null {
    const json = this.d.store.getHubBoard(guildId)?.model;
    if (!json) return null;
    try {
      const m = JSON.parse(json) as AirlineModel;
      return Array.isArray(m.fleet) && Array.isArray(m.routes) ? m : null;
    } catch {
      return null;
    }
  }

  /* ---------------------------------------------------------------- looking airports up */

  /** The figures of these airports: the stored ones if read within the day, else read now. */
  async lookup(codes: string[]): Promise<LookedUp[]> {
    const positions = await this.d.airports.coords(codes);
    const out: LookedUp[] = [];
    for (const code of codes) {
      const position = positions.get(code);
      let airport = this.d.store.getAirportEconomy([code]).get(code) ?? null;
      let problem: string | undefined;
      // Aeroconomy answers zeros for a code that is no airport, so only codes in the airport list (or already read) are asked about.
      if ((position || airport) && (!airport || since(airport.checkedAt, this.now()) >= ECONOMY_REFRESH_MS)) {
        const why = await this.read(this.d.quick, code);
        if (why === null) airport = this.d.store.getAirportEconomy([code]).get(code) ?? null;
        else problem = why;
      }
      out.push({ code, name: position?.name ?? null, known: Boolean(position || airport), airport, ...(problem ? { problem } : {}) });
    }
    return out;
  }

  /* ---------------------------------------------------------------- hubs */

  /** The names of these airports, as far as the bot knows them. */
  async names(codes: string[]): Promise<Map<string, string | null>> {
    const positions = await this.d.airports.coords(codes);
    return new Map(codes.map((c) => [c, positions.get(c)?.name ?? null]));
  }

  /** Add hubs to a server. A code that is no airport the bot knows is not added. The new ones are read at once (the first few; the rest come first in the daily reading). */
  async addHubs(guildId: string, codes: string[]): Promise<{ added: string[]; already: string[]; unknown: string[] }> {
    const positions = await this.d.airports.coords(codes);
    const board = this.d.store.ensureHubBoard(guildId, this.now());
    const unknown = codes.filter((c) => !positions.has(c));
    const already = codes.filter((c) => board.hubs.includes(c));
    const added = codes.filter((c) => positions.has(c) && !board.hubs.includes(c));
    if (added.length > 0) {
      this.d.store.updateHubBoard(guildId, { hubs: [...board.hubs, ...added] });
      await this.lookup(added.slice(0, HUBS_READ_AT_ONCE));
    }
    return { added, already, unknown };
  }

  removeHubs(guildId: string, codes: string[]): { removed: string[]; missing: string[] } {
    const board = this.d.store.getHubBoard(guildId);
    const hubs = board?.hubs ?? [];
    const removed = codes.filter((c) => hubs.includes(c));
    if (removed.length > 0) this.d.store.updateHubBoard(guildId, { hubs: hubs.filter((h) => !removed.includes(h)) });
    return { removed, missing: codes.filter((c) => !hubs.includes(c)) };
  }

  /* ---------------------------------------------------------------- flags and route ideas */

  /** The airline's airports that cannot fill a flight; null before the first look at the airline. */
  flags(guildId: string): { model: AirlineModel; flags: AirportFlag[]; unread: string[] } | null {
    const model = this.model(guildId);
    if (!model) return null;
    const airports = this.d.store.getAirportEconomy([...visitedAirports(model.routes).keys()]);
    return { model, ...flagAirports(model, airports) };
  }

  /** New routes from the server's hubs; null before the first look at the airline. */
  async suggestions(guildId: string): Promise<{ model: AirlineModel; hubs: string[]; ideas: Map<string, RouteIdea[]>; unread: string[] } | null> {
    const model = this.model(guildId);
    const board = this.d.store.getHubBoard(guildId);
    if (!model || !board) return null;
    const airports = new Map<string, StoredAirport>(this.d.store.listGeneratingAirports().map((a) => [a.icao, a]));
    const hubFigures = this.d.store.getAirportEconomy(board.hubs);
    for (const [code, a] of hubFigures) airports.set(code, a);
    const positions = await this.d.airports.coords([...airports.keys(), ...board.hubs]);
    // Every hub is listed (the answer counts those it has no room for), but ideas are worked out only for those that can be shown.
    return { model, hubs: board.hubs, ideas: suggestRoutes({ model, hubs: board.hubs.slice(0, MAX_ROUTE_HUBS), airports, positions }), unread: board.hubs.filter((h) => !hubFigures.has(h)) };
  }

  /** One route idea again, from the figures as they are now. Null when it would no longer pay, or the aircraft or an airport is not known any more. */
  async route(guildId: string, hub: string, dest: string, type: string, kind: LoadKind): Promise<{ idea: RouteIdea; there: StoredAirport } | null> {
    const model = this.model(guildId);
    const aircraft = model?.fleet.find((f) => f.type === type && f.kind === kind);
    const airports = this.d.store.getAirportEconomy([hub, dest]);
    const [home, there] = [airports.get(hub), airports.get(dest)];
    const positions = await this.d.airports.coords([hub, dest]);
    const [from, to] = [positions.get(hub), positions.get(dest)];
    if (!model || !aircraft || !home || !there || !from || !to) return null;
    const idea = routeWith(model, aircraft, { code: hub, airport: home }, { code: dest, airport: there }, greatCircleNm(from, to));
    return idea ? { idea, there } : null;
  }

  /* ---------------------------------------------------------------- the daily look at the airline */

  /** Read the server's sheets, aircraft, logbooks and contract flights, and keep what they show. Two asks at once share one reading. */
  buildModel(guildId: string): Promise<AirlineModel> {
    const already = this.building.get(guildId);
    if (already) return already;
    const run = this.readAirline(guildId).finally(() => this.building.delete(guildId));
    this.building.set(guildId, run);
    return run;
  }

  private async readAirline(guildId: string): Promise<AirlineModel> {
    const { store } = this.d;
    const model = emptyModel(this.now());
    try {
      const panels = store.listPanels(guildId);
      model.routes = await this.readRoutes(panels, model.problems);
      model.unknown = await this.unknownCodes(model.routes, model.problems);
      const history = await this.readFleet(panels, model.problems);
      const manifests = await this.readManifests(panels, model.problems);
      await this.learn(model, history, manifests);
      if (this.stopped) return model; // the bot is closing: nothing more is written
      store.updateHubBoard(guildId, { model: JSON.stringify(model), modelAt: this.now() });
    } catch (e) {
      this.log.warn(`Could not look over the airline of server ${guildId}`, e);
      // Try again in an hour, keeping what was found before.
      store.updateHubBoard(guildId, { modelAt: this.now() - ECONOMY_REFRESH_MS + RETRY_MS });
      return this.model(guildId) ?? model;
    }
    return model;
  }

  /** Every route on the schedule tabs, cancelled flights aside, with the aircraft types named for each. */
  private async readRoutes(panels: Panel[], problems: string[]): Promise<ScheduledRoute[]> {
    const download = this.d.download ?? downloadSheetCsv;
    const routes = new Map<string, Set<string>>();
    let sheets = 0;
    for (const panel of panels) {
      const ref = sheetRefOf(panel);
      if (!ref) continue;
      sheets++;
      try {
        readSheetRoutes(await download(ref, this.d.fetchFn), routes);
      } catch (e) {
        this.log.debug(`Could not read the sheet of panel ${panel.id}: ${e instanceof Error ? e.message : e}`);
        problems.push(`I couldn't read the ${panel.airlineName} sheet, so its airports are missing.`);
      }
    }
    if (sheets === 0) problems.push('No Google Sheet is linked to a panel (`/setup sheet`), so I have no airports flown to check.');
    return [...routes].map(([key, types]) => {
      const [dep, arr] = key.split('>') as [string, string];
      return { dep, arr, types: [...types].sort() };
    });
  }

  /**
   * The codes on the schedule that are no airport in the list. Aeroconomy answers zeros for any code, so one of these would read as an airport with
   * nothing built. When the list itself could not be read, none is called unknown.
   */
  private async unknownCodes(routes: ScheduledRoute[], problems: string[]): Promise<string[]> {
    const codes = [...new Set(routes.flatMap((r) => [r.dep, r.arr]))];
    const known = await this.d.airports.coords(codes);
    if (known.size === 0) return [];
    const unknown = codes.filter((c) => !known.has(c)).sort();
    if (unknown.length > 0) problems.push(`I don't know the airport code(s) ${unknown.join(' ')} on your schedule, so they aren't checked.`);
    return unknown;
  }

  private async readFleet(panels: Panel[], problems: string[]): Promise<Array<{ aircraft: AeroAircraft; flights: LogFlight[] }>> {
    const out = new Map<number, { aircraft: AeroAircraft; flights: LogFlight[] }>();
    if (!this.d.profits) {
      problems.push("The bot has no FsHub token, so I can't see the airline's aircraft or past flights: there are no route ideas.");
      return [];
    }
    const airlines = new Set<number>();
    for (const panel of panels) {
      if (panel.fshubAirlineId === null || airlines.has(panel.fshubAirlineId)) continue;
      airlines.add(panel.fshubAirlineId);
      try {
        for (const one of await this.d.profits.companyHistory(panel)) out.set(one.aircraft.serial, one);
      } catch (e) {
        this.log.debug(`Could not read the aircraft of panel ${panel.id}: ${e instanceof Error ? e.message : e}`);
        problems.push(e instanceof ProfitError ? e.message : `I couldn't read the ${panel.airlineName} aircraft on Aeroconomy.`);
      }
    }
    if (airlines.size === 0) problems.push("No panel is linked to its airline on FsHub (`/setup fshub`), so I can't see its aircraft or past flights: there are no route ideas.");
    return [...out.values()];
  }

  private async readManifests(panels: Panel[], problems: string[]): Promise<AeroFlight[]> {
    const client = this.d.publicClient;
    if (!client.airlineContracts || !client.manifests) return [];
    const out: AeroFlight[] = [];
    const read = async (ids: number[]) => {
      for (const id of ids) {
        if (this.stopped) return;
        out.push(...(await client.manifests!(id)).filter((m) => m.payload && m.payment));
      }
    };
    try {
      for (const airline of new Set(panels.flatMap((p) => (p.fshubAirlineId === null ? [] : [p.fshubAirlineId])))) {
        // Just the live statuses (client.ts's own default): Aeroconomy has no per-airline filter, so 'completed' would mean
        // paging through the platform's entire, ever-growing completed list looking for this one airline's own - slow, and
        // capped (MAX_PAGES) in a way that could silently miss them once the platform outgrows it. A flight already paid and
        // flown shows up here regardless, since a manifest's own status (not its contract's) is what carries that.
        const contracts: AeroContract[] = await client.airlineContracts(airline);
        await read(
          contracts
            .sort((a, b) => b.id - a.id)
            .slice(0, OWN_CONTRACTS)
            .map((c) => c.id),
        );
      }
      const short = (kind: LoadKind) => out.filter((m) => m.payload!.type === kind).length < ENOUGH_PAY_POINTS;
      if ((short('passengers') || short('cargo')) && client.completedContracts) await read((await client.completedContracts()).slice(0, OTHER_CONTRACTS));
    } catch (e) {
      this.log.debug(`Could not read contract flights: ${e instanceof Error ? e.message : e}`);
      problems.push("I couldn't read all of the contract flights on Aeroconomy.");
    }
    return out;
  }

  /** Work out the fleet, what flights cost and pay, and which loads have made money, from what was read. */
  private async learn(model: AirlineModel, history: Array<{ aircraft: AeroAircraft; flights: LogFlight[] }>, manifests: AeroFlight[]): Promise<void> {
    const codes = [...history.flatMap((h) => h.flights.flatMap((f) => [f.dep, f.arr])), ...manifests.flatMap((m) => [m.dep, m.arr])];
    const positions = codes.length > 0 ? await this.d.airports.coords(codes) : new Map<string, { lat: number; lon: number }>();
    const distance = (dep: string, arr: string): number | null => {
      const a = positions.get(dep);
      const b = positions.get(arr);
      const nm = a && b ? greatCircleNm(a, b) : null;
      return nm !== null && nm > 0 ? nm : null;
    };

    const payPoints: Record<LoadKind, Array<[number, number]>> = { passengers: [], cargo: [] };
    for (const m of manifests) {
      const nm = distance(m.dep, m.arr);
      if (nm !== null) payPoints[m.payload!.type].push([nm, m.payment! / m.payload!.units]);
    }
    model.pay = { passengers: fitLine(payPoints.passengers), cargo: fitLine(payPoints.cargo) };
    if (!model.pay.passengers && !model.pay.cargo && history.length > 0) model.problems.push("I found no contract flights with a load and a payment, so I can't tell what a flight earns: there are no route ideas yet.");

    const types = new Map<string, FleetType>();
    const costPoints = new Map<string, Array<[number, number]>>();
    const lengths = new Map<string, number[]>();
    const observed: Record<string, Observed> = {};
    const unknown = new Set<string>();
    for (const { aircraft, flights } of history) {
      const type = normalizeAircraft(aircraft.type);
      if (!type) continue;
      const kind: LoadKind = aircraft.configuration === 'cargo' || (!aircraft.configuration && !aircraft.maxPassengers && (aircraft.maxCargoKg ?? 0) > 0) ? 'cargo' : 'passengers';
      const capacity = (kind === 'cargo' ? aircraft.maxCargoKg : aircraft.maxPassengers) ?? typicalCapacity(type, kind);
      if (!capacity) unknown.add(type);
      else {
        const key = `${type}:${kind}`;
        const known = types.get(key);
        if (known) known.count++;
        else types.set(key, { type, kind, capacity, count: 1, rangeNm: rangeFor(type, kind) });
      }
      // A freighter and a passenger aircraft of one type carry different things, so their loads are kept apart.
      const seen = (observed[kind === 'cargo' ? `${type}:cargo` : type] ??= { profitable: 0, losing: 0, minProfitLoad: null, maxLossLoad: null, medianNm: null });
      for (const f of flights) {
        const nm = f.distanceNm && f.distanceNm > 0 ? f.distanceNm : distance(f.dep, f.arr);
        if (nm !== null) {
          (lengths.get(type) ?? lengths.set(type, []).get(type)!).push(nm);
          if (f.cost !== undefined && f.cost > 0) (costPoints.get(type) ?? costPoints.set(type, []).get(type)!).push([nm, f.cost]);
        }
        if (f.profit === 0) continue;
        if (f.profit > 0) seen.profitable++;
        else seen.losing++;
        // The load it carried: the contract flight between the same airports that paid the same, or that names this aircraft.
        const manifest = manifests.find((m) => m.dep === f.dep && m.arr === f.arr && (f.payment !== undefined ? Math.abs(m.payment! - f.payment) < 0.01 : m.aircraftSerial === aircraft.serial));
        if (!manifest) continue;
        const load = manifest.payload!.units;
        if (f.profit > 0) seen.minProfitLoad = Math.min(seen.minProfitLoad ?? load, load);
        else seen.maxLossLoad = Math.max(seen.maxLossLoad ?? load, load);
      }
    }
    for (const [type, list] of lengths) {
      list.sort((a, b) => a - b);
      for (const seen of [observed[type], observed[`${type}:cargo`]]) if (seen) seen.medianNm = Math.round(list[Math.floor(list.length / 2)]!);
    }
    // A type that has flown further than the table says it can, can.
    for (const t of types.values()) {
      const longest = Math.round(Math.max(0, ...(lengths.get(t.type) ?? [])));
      if (longest > (t.rangeNm ?? 0)) t.rangeNm = longest;
      if (!t.rangeNm) unknown.add(t.type);
    }
    // Without the fleet itself, the schedule's aircraft stand in, so that airports can still be checked against a full load.
    if (types.size === 0) {
      for (const type of new Set(model.routes.flatMap((r) => r.types))) {
        const capacity = typicalCapacity(type);
        if (capacity) types.set(`${type}:passengers`, { type, kind: 'passengers', capacity, count: 1, rangeNm: rangeFor(type) });
      }
    }
    model.fleet = [...types.values()].sort((a, b) => a.type.localeCompare(b.type) || a.kind.localeCompare(b.kind));
    for (const [type, points] of costPoints) {
      const line = fitLine(points);
      if (line) model.costs[type] = line;
    }
    model.observed = observed;
    if (unknown.size > 0) model.problems.push(`I don't know the capacity or range of ${[...unknown].sort().join(', ')}, so it is left out where that is needed.`);
  }
}

/** The routes of a schedule tab, added to `into` (`DEP>ARR` to the aircraft types named for it). Cancelled flights are left out. */
export function readSheetRoutes(csv: string, into: Map<string, Set<string>>): void {
  const rows = parseCsv(csv);
  const header = findHeader(rows);
  if (!header) throw new Error('no schedule headings');
  const at = (pred: (n: string) => boolean) => header.names.findIndex(pred);
  const iRoute = at((n) => n === 'route');
  const iPilot = at((n) => n === 'pilot');
  const iAircraft = at((n) => n === 'aircraft' || n === 'aircrafttype');
  for (const row of rows.slice(header.index + 1)) {
    const cell = (c: number) => (c >= 0 ? (row[c] ?? '').trim() : '');
    const route = cell(iRoute);
    if (!route || /^week\b/i.test(route) || isCancelled(cell(iPilot))) continue;
    const legs = parseLegChain(route);
    if (typeof legs === 'string') continue;
    // The cell may name more than one type ("A320 / B738") or say more than the type ("B738 (G-ABCD)"): every word that reads as a type code counts.
    const types = cell(iAircraft)
      .toUpperCase()
      .split(/[\s,/()|+&]+/)
      .filter((w) => /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{2,4}$/.test(w));
    for (const leg of legs) {
      const key = `${leg.dep}>${leg.arr}`;
      const set = into.get(key) ?? into.set(key, new Set()).get(key)!;
      for (const t of types) set.add(t);
    }
  }
}

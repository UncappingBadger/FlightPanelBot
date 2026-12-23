import type { StoredAirport } from '../db/store.js';
import { typicalCapacity } from './aircraftData.js';
import { isCompatible } from './aircraftAliases.js';
import { speedFor, speedKindOf } from './aircraftSpeeds.js';
import { greatCircleNm } from './airports.js';

/**
 * The rules behind the hubs board's airport flags and route ideas. Nothing here reads anything: it is given what the daily look at the airline found
 * (services/economy.ts) and the airport figures, and works out the answers, so they follow the hubs and the figures as they are now.
 *
 * A flight's manifest is drawn from what its departure airport generates: Aeroconomy gives an airport one hour's generation for a day, so an airport
 * fills an aircraft only if an hour's generation is at least what the aircraft takes.
 */

export type LoadKind = 'passengers' | 'cargo';

/** One kind of aircraft the airline can fly. */
export interface FleetType {
  type: string;
  kind: LoadKind;
  /** Passengers, or kilograms of cargo. */
  capacity: number;
  count: number;
  rangeNm: number | null;
}

/** A figure that grows with distance: `a + b × nautical miles`, fitted from `n` flights. */
export interface Line {
  a: number;
  b: number;
  n: number;
}

/** What the airline's own past flights of one type show. */
export interface Observed {
  profitable: number;
  losing: number;
  /** The smallest load that made money, and the largest that lost it, where the flight's manifest is known. */
  minProfitLoad: number | null;
  maxLossLoad: number | null;
  /** The middle distance this type flies, in nautical miles. */
  medianNm: number | null;
}

export interface ScheduledRoute {
  dep: string;
  arr: string;
  /** The aircraft types the schedule names for it (none when it names none). */
  types: string[];
}

/** How the look at an airline is put together. One stored by a build that did it differently is taken again. */
export const MODEL_VERSION = 2;

/** What the daily look at an airline found. */
export interface AirlineModel {
  version: number;
  at: number;
  fleet: FleetType[];
  routes: ScheduledRoute[];
  /** Codes on the schedule that are no airport the bot knows (a typing slip, a three-letter code): not asked about, and not flagged. */
  unknown: string[];
  /** What a flight costs, by type. */
  costs: Record<string, Line>;
  /** What one passenger, or one kilogram of cargo, pays. */
  pay: { passengers: Line | null; cargo: Line | null };
  /** By type; a freighter's flights are under `TYPE:cargo`, apart from the passenger aircraft of the same type. */
  observed: Record<string, Observed>;
  /** What could not be read, in words. */
  problems: string[];
}

export const emptyModel = (at: number): AirlineModel => ({ version: MODEL_VERSION, at, fleet: [], routes: [], unknown: [], costs: {}, pay: { passengers: null, cargo: null }, observed: {}, problems: [] });

/** The straight line through the points (distance, figure): least squares where there are enough different distances, else a rate per mile. Null with nothing to go on. */
export function fitLine(points: Array<[number, number]>): Line | null {
  const good = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && x > 0 && y >= 0);
  const n = good.length;
  if (n === 0) return null;
  const sx = good.reduce((s, [x]) => s + x, 0);
  const sy = good.reduce((s, [, y]) => s + y, 0);
  if (n >= 3 && new Set(good.map(([x]) => Math.round(x))).size >= 2) {
    const sxx = good.reduce((s, [x]) => s + x * x, 0);
    const sxy = good.reduce((s, [x, y]) => s + x * y, 0);
    const b = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    const a = (sy - b * sx) / n;
    // A line that falls with distance, or starts below nothing, is noise: a rate per mile says it better.
    if (Number.isFinite(a) && Number.isFinite(b) && b >= 0 && a >= 0) return { a, b, n };
  }
  return { a: 0, b: sy / sx, n };
}

export const valueAt = (line: Line, nm: number): number => Math.max(0, line.a + line.b * nm);

/** What a flight of this type costs over this distance: its own past flights, else those of the type nearest to it in size. Null with no past flights at all. */
export function costFor(model: AirlineModel, type: FleetType, nm: number): { cost: number; from: string } | null {
  const own = model.costs[type.type];
  if (own) return { cost: valueAt(own, nm), from: type.type };
  let best: { cost: number; from: string; gap: number } | null = null;
  for (const other of model.fleet) {
    const line = model.costs[other.type];
    if (!line || other.kind !== type.kind) continue;
    const gap = Math.abs(other.capacity - type.capacity);
    if (!best || gap < best.gap) best = { cost: valueAt(line, nm) * (type.capacity / other.capacity), from: other.type, gap };
  }
  return best ? { cost: best.cost, from: best.from } : null;
}

export const payPerUnit = (model: AirlineModel, kind: LoadKind, nm: number): number | null => {
  const line = model.pay[kind];
  return line ? valueAt(line, nm) : null;
};

/** How many passengers (or kilograms) a flight needs to pay for itself over this distance. Null when the past flights cannot say. */
export function breakEven(model: AirlineModel, type: FleetType, nm: number): number | null {
  const cost = costFor(model, type, nm);
  const pay = payPerUnit(model, type.kind, nm);
  if (!cost || !pay) return null;
  return Math.ceil(cost.cost / pay);
}

/** What an airport can put on one flight. */
export const supplyOf = (airport: Pick<StoredAirport, 'pax' | 'cargoT'>, kind: LoadKind): number => (kind === 'passengers' ? airport.pax : airport.cargoT * 1000);

/* ------------------------------------------------------------------ airports that cannot fill a flight */

export interface Shortfall {
  type: string;
  kind: LoadKind;
  need: number;
  has: number;
}

export interface AirportFlag {
  icao: string;
  /** `none`: it generates nothing at all. `short`: not enough for a full load of an aircraft the airline flies there. */
  reason: 'none' | 'short';
  shortFor: Shortfall[];
}

/** The aircraft a flight of the schedule would be flown with: the fleet's of the types it names (or compatible ones), else a typical one of that type. */
function loadsFor(model: AirlineModel, types: string[]): Array<{ type: string; kind: LoadKind; capacity: number }> {
  const out: Array<{ type: string; kind: LoadKind; capacity: number }> = [];
  for (const wanted of types) {
    const same = model.fleet.filter((f) => f.type === wanted);
    const fleet = same.length > 0 ? same : model.fleet.filter((f) => isCompatible(f.type, wanted));
    if (fleet.length > 0) out.push(...fleet);
    else {
      const capacity = typicalCapacity(wanted);
      if (capacity !== null) out.push({ type: wanted, kind: 'passengers', capacity });
    }
  }
  return out;
}

/** The airports of the schedule, each with the aircraft types it has to fill: those that leave it, or, where none does, those that come to it. */
export function visitedAirports(routes: ScheduledRoute[]): Map<string, string[]> {
  const out = new Map<string, { leaving: Set<string>; coming: Set<string>; leaves: boolean }>();
  const at = (code: string) => out.get(code) ?? (out.set(code, { leaving: new Set(), coming: new Set(), leaves: false }), out.get(code)!);
  for (const r of routes) {
    const dep = at(r.dep);
    dep.leaves = true;
    for (const t of r.types) dep.leaving.add(t);
    for (const t of r.types) at(r.arr).coming.add(t);
    at(r.arr);
  }
  return new Map([...out].map(([code, v]) => [code, [...(v.leaves ? v.leaving : v.coming)]]));
}

/** The airports the airline flies to that cannot fill a flight. An airport not read yet is in neither list. */
export function flagAirports(model: AirlineModel, airports: Map<string, StoredAirport>): { flags: AirportFlag[]; unread: string[] } {
  const flags: AirportFlag[] = [];
  const unread: string[] = [];
  for (const [icao, types] of visitedAirports(model.routes)) {
    if (model.unknown.includes(icao)) continue;
    const a = airports.get(icao);
    if (!a) {
      unread.push(icao);
      continue;
    }
    if (a.pax === 0 && a.cargoT === 0) {
      flags.push({ icao, reason: 'none', shortFor: [] });
      continue;
    }
    // Where the schedule names no aircraft, any of the airline's will do: the smallest of each fitting is what has to be filled.
    const loads = types.length > 0 ? loadsFor(model, types) : (['passengers', 'cargo'] as const).flatMap((k) => model.fleet.filter((f) => f.kind === k).sort((x, y) => x.capacity - y.capacity).slice(0, 1));
    const seen = new Set<string>();
    const shortFor: Shortfall[] = [];
    for (const l of loads) {
      const has = supplyOf(a, l.kind);
      if (has >= l.capacity || seen.has(`${l.type}:${l.kind}`)) continue;
      seen.add(`${l.type}:${l.kind}`);
      shortFor.push({ type: l.type, kind: l.kind, need: l.capacity, has });
    }
    if (shortFor.length > 0) flags.push({ icao, reason: 'short', shortFor });
  }
  const worst = (f: AirportFlag) => (f.reason === 'none' ? -1 : Math.min(...f.shortFor.map((s) => s.has / s.need)));
  flags.sort((a, b) => worst(a) - worst(b) || a.icao.localeCompare(b.icao));
  return { flags, unread: unread.sort() };
}

/* ------------------------------------------------------------------ new routes */

export interface RouteIdea {
  hub: string;
  dest: string;
  type: string;
  kind: LoadKind;
  nm: number;
  /** The load out of the hub, and back. */
  out: number;
  back: number;
  /** Both ways full. */
  full: boolean;
  /** The load a flight on this route needs to pay for itself. */
  breakEven: number;
  /** What the round trip is estimated to make, before gate rent. */
  profit: number;
  hours: number;
}

/** The most hubs one answer can show route ideas for: each takes at least one of its ten messages. Working out more would be time spent for nothing. */
export const MAX_ROUTE_HUBS = 10;

/** A route shorter than this is not worth proposing. */
export const MIN_ROUTE_NM = 80;

/**
 * Route ideas are spread over flights of these lengths, one way. Money an hour rises with the distance and with the size of the aircraft, so the best
 * earners alone would be all long hauls, and an airline's short flights are much of what it earns.
 */
export const ROUTE_LENGTHS = [
  { id: 'short', title: 'Short, up to 2½ hours', upToHours: 2.5 },
  { id: 'medium', title: '2½ to 5 hours', upToHours: 5 },
  { id: 'long', title: 'Over 5 hours', upToHours: Infinity },
] as const;

export type RouteLength = (typeof ROUTE_LENGTHS)[number]['id'];

/** Which of those a flight of this many hours, one way, belongs to. */
export const lengthOf = (oneWayHours: number): RouteLength => ROUTE_LENGTHS.find((l) => oneWayHours <= l.upToHours)!.id;

/**
 * The aircraft families a hub's route ideas are shared between, with the length of flight each of a family's places is for, in turn: twelve places for
 * the smaller aircraft and four for the widebodies, so three ideas in four are for what an airline mostly flies. The short places come first for the
 * smaller ones, so that each aircraft of a family has a short flight before a longer one; the long hauls are the widebodies'.
 */
export const ROUTE_FAMILIES = [
  { id: 'a320', lengths: ['short', 'short', 'short', 'medium', 'medium'] },
  { id: 'b737', lengths: ['short', 'short', 'short', 'medium', 'medium'] },
  { id: 'single', lengths: ['short', 'short'] },
  { id: 'wide', lengths: ['long', 'medium', 'short', 'long'] },
] as const satisfies ReadonlyArray<{ id: string; lengths: readonly RouteLength[] }>;

export type RouteFamily = (typeof ROUTE_FAMILIES)[number]['id'];

export function familyOf(type: string): RouteFamily {
  if (speedKindOf(type) === 'widebody') return 'wide';
  const code = type.trim().toUpperCase();
  if (/^A(318|319|320|321|19N|20N|21N)$/.test(code)) return 'a320';
  return /^B(73\d|3[789X]M)$/.test(code) ? 'b737' : 'single';
}

export interface SuggestInput {
  model: AirlineModel;
  hubs: string[];
  /** The hubs' own figures and every airport that generates something. */
  airports: Map<string, StoredAirport>;
  positions: Map<string, { lat: number; lon: number }>;
}

/** What flying one aircraft out to an airport and back would be worth. Null when it cannot reach, or either way would not pay. */
export function routeWith(
  model: AirlineModel,
  f: FleetType,
  from: { code: string; airport: Pick<StoredAirport, 'pax' | 'cargoT'> },
  to: { code: string; airport: Pick<StoredAirport, 'pax' | 'cargoT'> },
  nm: number,
): RouteIdea | null {
  if (f.rangeNm === null || nm > f.rangeNm) return null;
  const loadOut = Math.min(f.capacity, supplyOf(from.airport, f.kind));
  const loadBack = Math.min(f.capacity, supplyOf(to.airport, f.kind));
  const cost = costFor(model, f, nm);
  const pay = payPerUnit(model, f.kind, nm);
  if (!cost || !pay || loadBack <= 0) return null;
  const legOut = loadOut * pay - cost.cost;
  const legBack = loadBack * pay - cost.cost;
  if (legOut <= 0 || legBack <= 0) return null;
  const speed = speedFor(f.type);
  return {
    hub: from.code,
    dest: to.code,
    type: f.type,
    kind: f.kind,
    nm: Math.round(nm),
    out: loadOut,
    back: loadBack,
    full: loadOut === f.capacity && loadBack === f.capacity,
    breakEven: Math.ceil(cost.cost / pay),
    profit: Math.round(legOut + legBack),
    hours: 2 * (nm / speed.kt + speed.allowanceMin / 60),
  };
}

/**
 * New routes from each hub that would pay both ways: airports within an aircraft's range that are not on the schedule already. The hub's places are
 * shared between the aircraft families; within a length of flight, full loads both ways come first, then money an hour.
 */
export function suggestRoutes({ model, hubs, airports, positions }: SuggestInput): Map<string, RouteIdea[]> {
  const flown = new Set(model.routes.flatMap((r) => [`${r.dep}>${r.arr}`, `${r.arr}>${r.dep}`]));
  const out = new Map<string, RouteIdea[]>();
  for (const [turn, hub] of hubs.entries()) {
    out.set(hub, []);
    const home = airports.get(hub);
    const from = positions.get(hub);
    if (!home || !from) continue;
    const usable = model.fleet.filter((f) => f.rangeNm !== null && supplyOf(home, f.kind) > 0);
    if (usable.length === 0) continue;
    // Everything that would pay, by family and then by aircraft.
    const found = new Map<RouteFamily, Map<string, RouteIdea[]>>();
    for (const [dest, there] of airports) {
      if (dest === hub || flown.has(`${hub}>${dest}`) || (there.pax === 0 && there.cargoT === 0)) continue;
      const to = positions.get(dest);
      if (!to) continue;
      const nm = greatCircleNm(from, to);
      if (nm < MIN_ROUTE_NM) continue;
      for (const f of usable) {
        const idea = routeWith(model, f, { code: hub, airport: home }, { code: dest, airport: there }, nm);
        if (!idea) continue;
        const family = familyOf(f.type);
        const aircraft = found.get(family) ?? found.set(family, new Map()).get(family)!;
        const key = `${f.type}:${f.kind}`;
        (aircraft.get(key) ?? aircraft.set(key, []).get(key)!).push(idea);
      }
    }
    out.set(hub, shareOut(model, found, turn));
  }
  return out;
}

/** Fill a hub's places from what would pay: each family in turn, and within it each aircraft in turn. No airport is suggested twice. */
function shareOut(model: AirlineModel, found: Map<RouteFamily, Map<string, RouteIdea[]>>, turn: number): RouteIdea[] {
  const flights = (key: string): number => model.costs[key.split(':')[0]!]?.n ?? 0;
  // The most flown aircraft go first, and each hub starts one further along, so that every aircraft of a large fleet gets a place somewhere.
  const fleets = new Map(
    ROUTE_FAMILIES.map(({ id }) => {
      const list = [...(found.get(id) ?? [])].sort(([a], [b]) => flights(b) - flights(a) || a.localeCompare(b)).map(([, ideas]) => ({ ideas: ideas.sort(rank), places: 0 }));
      const start = list.length > 0 ? turn % list.length : 0;
      return [id, [...list.slice(start), ...list.slice(0, start)]] as const;
    }),
  );
  const taken = new Set<string>();
  const chosen: RouteIdea[] = [];
  const had = new Map<RouteFamily, number>();
  const familyNamed = (id: RouteFamily) => ROUTE_FAMILIES.find((f) => f.id === id)!;

  /** One more place for this family, of the length whose turn it is, or of another where nothing of that length pays. */
  const pick = (family: RouteFamily): boolean => {
    const n = had.get(family) ?? 0;
    const { lengths } = familyNamed(family);
    const wanted: RouteLength = lengths[n % lengths.length]!;
    const fewestFirst = [...fleets.get(family)!].sort((a, b) => a.places - b.places);
    for (const length of [wanted, ...ROUTE_LENGTHS.map((l) => l.id).filter((id) => id !== wanted)]) {
      for (const aircraft of fewestFirst) {
        const idea = aircraft.ideas.find((i) => !taken.has(i.dest) && lengthOf(i.hours / 2) === length);
        if (!idea) continue;
        taken.add(idea.dest);
        chosen.push(idea);
        aircraft.places += 1;
        had.set(family, n + 1);
        return true;
      }
    }
    return false;
  };

  const smaller = ROUTE_FAMILIES.filter((f) => f.id !== 'wide');
  const places = smaller.reduce((sum, f) => sum + f.lengths.length, 0);
  // Place by place, so that no family has first call on every airport.
  for (let i = 0; i < places; i++) for (const f of smaller) if (i < f.lengths.length) pick(f.id);
  // Places a family could not use go to the other smaller ones.
  for (let more = true; more && chosen.length < places; ) {
    more = false;
    for (const f of smaller) if (chosen.length < places && pick(f.id)) more = true;
  }
  // One widebody place for every three smaller ones; all of theirs where no smaller aircraft would pay.
  const most = familyNamed('wide').lengths.length;
  const wide = chosen.length === 0 ? most : Math.min(most, Math.max(1, Math.round(chosen.length / 3)));
  for (let i = 0; i < wide; i++) pick('wide');
  return chosen;
}

const rank = (a: RouteIdea, b: RouteIdea): number => Number(b.full) - Number(a.full) || b.profit / b.hours - a.profit / a.hours || a.dest.localeCompare(b.dest);

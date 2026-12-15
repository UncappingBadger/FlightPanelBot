import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AeroAirportClient, type AirportEconomy } from '../src/aeroconomy/airports.js';
import type { AeroAircraft, LogFlight } from '../src/aeroconomy/account.js';
import type { AeroFlight } from '../src/aeroconomy/client.js';
import { setupCommand } from '../src/discord/commands/setup.js';
import { hubsHandler, HUBS_REDRAW_MS } from '../src/discord/hubsBoard.js';
import { HUBS_PER_MESSAGE, LENGTH_DOT, MAX_ROUTE_MESSAGES, renderHubBoard, routeGrid } from '../src/discord/hubsUi.js';
import { bestByArea, ECONOMY_REFRESH_MS, readSheetRoutes, type EconomyDeps } from '../src/services/economy.js';
import { greatCircleNm, pickMajorAirports } from '../src/services/airports.js';
import { breakEven, emptyModel, familyOf, fitLine, flagAirports, lengthOf, suggestRoutes, type AirlineModel, type FleetType, type RouteIdea } from '../src/services/routePlanner.js';
import type { StoredAirport } from '../src/db/store.js';
import { GUILD, HOUR, makeHarness, T0, type Harness } from './helpers.js';
import { FakeAirportsApi, FakeUser, fakeComponent, fakeInteraction, fakeModal, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';

const BOARD = '700000000000000060';

// Real places, so distances come out as they would: London, Edinburgh, Paris, Courchevel (nothing built there) and New York.
const PLACES = [
  { code: 'EGLL', lat: 51.47, lon: -0.4543, name: 'London Heathrow Airport' },
  { code: 'EGPH', lat: 55.95, lon: -3.3725, name: 'Edinburgh Airport' },
  { code: 'LFPG', lat: 49.0097, lon: 2.5479, name: 'Paris Charles de Gaulle Airport' },
  { code: 'LFLJ', lat: 45.3967, lon: 6.6347, name: 'Courchevel Airport' },
  { code: 'KJFK', lat: 40.6398, lon: -73.7789, name: 'John F Kennedy International Airport' },
  { code: 'EHAM', lat: 52.3086, lon: 4.7639, name: 'Amsterdam Airport Schiphol' },
];

const figures = (icao: string, pax: number, cargoT: number, checkedAt = T0): StoredAirport => ({ icao, ogs: 100, pax, cargoT, gates: 4, gatesFree: 1, pads: 2, padsFree: 2, fbos: 1, fbosFree: 0, houses: 10, mansions: 2, hotels: 1, checkedAt });

const a320: FleetType = { type: 'A320', kind: 'passengers', capacity: 180, count: 1, rangeNm: 3300 };

/** A model whose flights cost $10 a mile and earn $0.20 a passenger a mile: a flight pays from 50 passengers at any distance. */
const model = (over: Partial<AirlineModel> = {}): AirlineModel => ({
  ...emptyModel(T0),
  fleet: [a320],
  costs: { A320: { a: 0, b: 10, n: 5 } },
  pay: { passengers: { a: 0, b: 0.2, n: 5 }, cargo: null },
  ...over,
});

describe('the world\'s large and medium airports', () => {
  it('are the ones with a four-letter code, each once', () => {
    const csv = [
      'ident,type,name,latitude_deg,longitude_deg,gps_code,icao_code',
      'EGLL,large_airport,Heathrow,51.47,-0.45,EGLL,EGLL',
      'EGBB,medium_airport,Birmingham,52.45,-1.74,EGBB,',
      'LFLJ,small_airport,Courchevel,45.39,6.63,LFLJ,LFLJ',
      'XX-0001,medium_airport,No code,1,1,,',
      'EGZZ,closed,Shut,1,1,EGZZ,EGZZ',
    ].join('\n');
    assert.deepEqual(pickMajorAirports(csv), ['EGLL', 'EGBB']);
    assert.equal(pickMajorAirports('<html>not the list</html>'), null);
  });
});

describe('reading an airport from Aeroconomy', () => {
  const page = { data: { ogs_score: 338, pax_per_hour: 2350, cargo_per_hour: 322, total_gates: 60, remaining_gates: 5, houses_in_the_area: 12, aircraft_at_the_airport: [] } };
  const client = (body: unknown, status = 200, seen: Array<{ url: string; headers: Record<string, string> }> = []) =>
    new AeroAirportClient({
      gapMs: 0,
      fetchFn: (async (url: string, init: { headers: Record<string, string> }) => {
        seen.push({ url, headers: init.headers });
        return new Response(JSON.stringify(body), { status });
      }) as unknown as typeof fetch,
    });

  it('reads the figures from the public page, sending no token', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const got = await client(page, 200, seen).airport(' egll ');
    assert.equal(seen[0]!.url, 'https://aeroconomy.com/api/v1/airports/EGLL');
    assert.equal(seen[0]!.headers.authorization, undefined);
    assert.deepEqual([got!.icao, got!.ogs, got!.pax, got!.cargoT, got!.gates, got!.gatesFree, got!.houses, got!.fbos], ['EGLL', 338, 2350, 322, 60, 5, 12, 0]);
  });

  it('has nothing for a page that is not there, and refuses an answer that is not an airport', async () => {
    assert.equal(await client({}, 404).airport('EGLL'), null);
    await assert.rejects(client({ data: { message: 'hello' } }).airport('EGLL'), /do not understand/);
    assert.equal(await client(page).airport('../x'), null, 'not a code: never asked');
  });
});

describe('what flights cost, earn and need', () => {
  it('fits a line over distance, or a rate a mile when there is too little for a line', () => {
    const line = fitLine([[100, 1500], [200, 2500], [300, 3500]])!;
    assert.deepEqual([Math.round(line.a), Math.round(line.b), line.n], [500, 10, 3]);
    assert.deepEqual(fitLine([[200, 3000]]), { a: 0, b: 15, n: 1 });
    assert.equal(fitLine([]), null);
  });

  it('works out the load that pays for a flight', () => {
    assert.equal(breakEven(model(), a320, 500), 50);
    assert.equal(breakEven(model({ pay: { passengers: null, cargo: null } }), a320, 500), null);
  });

  it('flags an airport with nothing, and one that cannot fill the aircraft that leaves it', () => {
    const m = model({ routes: [{ dep: 'EGLL', arr: 'LFLJ', types: ['A320'] }, { dep: 'EGPH', arr: 'EGLL', types: ['A320'] }] });
    const airports = new Map([figures('EGLL', 2000, 300), figures('LFLJ', 0, 0), figures('EGPH', 95, 8)].map((a) => [a.icao, a]));
    const { flags, unread } = flagAirports(m, airports);
    assert.deepEqual(flags.map((f) => [f.icao, f.reason]), [['LFLJ', 'none'], ['EGPH', 'short']]);
    assert.deepEqual(flags[1]!.shortFor, [{ type: 'A320', kind: 'passengers', need: 180, has: 95 }]);
    assert.deepEqual(unread, []);
  });

  it('lists an airport not read yet as unread, not as a problem', () => {
    const { flags, unread } = flagAirports(model({ routes: [{ dep: 'EGLL', arr: 'EGPH', types: [] }] }), new Map());
    assert.deepEqual([flags, unread], [[], ['EGLL', 'EGPH']]);
  });

  it('suggests routes within range that pay both ways and are not flown already', () => {
    const positions = new Map(PLACES.map((p) => [p.code, p]));
    const airports = new Map([figures('EGLL', 2000, 300), figures('EGPH', 500, 40), figures('LFPG', 1500, 200), figures('EHAM', 20, 0), figures('KJFK', 2000, 300), figures('LFLJ', 0, 0)].map((a) => [a.icao, a]));
    const m = model({ fleet: [{ ...a320, rangeNm: 1000 }], routes: [{ dep: 'LFPG', arr: 'EGLL', types: ['A320'] }] });
    const ideas = suggestRoutes({ model: m, hubs: ['EGLL'], airports, positions }).get('EGLL')!;
    // Paris is flown already, New York is out of range, Amsterdam generates too few to pay the way back, Courchevel nothing at all.
    assert.deepEqual(ideas.map((r) => r.dest), ['EGPH']);
    const idea = ideas[0]!;
    assert.deepEqual([idea.out, idea.back, idea.full, idea.breakEven], [180, 180, true, 50]);
    const nm = greatCircleNm(positions.get('EGLL')!, positions.get('EGPH')!);
    assert.equal(idea.profit, Math.round(2 * (180 * 0.2 * nm - 10 * nm)));
  });
});

describe('route ideas by length of flight and size of aircraft', () => {
  // Airports due east of a hub on the equator, 90 nm apart: for an A320 the first ten are short flights, the next twelve medium, the rest long.
  const places = Array.from({ length: 60 }, (_, i) => ({ code: `D${String(i).padStart(3, '0')}`, lat: 0, lon: i * 1.5 }));
  const positions = new Map(places.map((p) => [p.code, p]));
  const airports = new Map(places.map((p) => [p.code, figures(p.code, 2000, 300)]));
  const aircraft = (type: string, capacity = 180, rangeNm = 9000): FleetType => ({ type, kind: 'passengers', capacity, count: 1, rangeNm });
  const costs = { A320: { a: 0, b: 10, n: 5 }, B738: { a: 0, b: 10, n: 3 }, A359: { a: 0, b: 20, n: 1 } };
  const ideasFor = (fleet: FleetType[]) => suggestRoutes({ model: model({ fleet, costs }), hubs: ['D000'], airports, positions }).get('D000')!;
  const tally = (names: string[]) => names.reduce<Record<string, number>>((all, n) => ({ ...all, [n]: (all[n] ?? 0) + 1 }), {});

  it('keeps places for short flights, however much more an hour the long ones earn', () => {
    const ideas = ideasFor([aircraft('A320')]);
    assert.deepEqual(tally(ideas.map((r) => lengthOf(r.hours / 2))), { short: 8, medium: 4 });
    // The best of each length first: the farthest of a length earns the most an hour.
    assert.deepEqual([ideas[0]!.dest, ideas[3]!.dest], ['D010', 'D022']);
  });

  it('gives three places in four to the smaller aircraft, however much more the widebodies earn', () => {
    const fleet = [aircraft('A319'), aircraft('A320'), aircraft('B738'), aircraft('B38M'), aircraft('B752'), aircraft('A359', 440), aircraft('A333', 300)];
    const ideas = ideasFor(fleet);
    assert.deepEqual(tally(ideas.map((r) => familyOf(r.type))), { a320: 5, b737: 5, single: 2, wide: 4 });
    assert.deepEqual(new Set(ideas.map((r) => r.type)), new Set(fleet.map((f) => f.type)), 'every aircraft of the fleet has a route');
    assert.equal(new Set(ideas.map((r) => r.dest)).size, ideas.length, 'no airport is suggested twice');
    assert.deepEqual(tally(ideas.filter((r) => familyOf(r.type) === 'wide').map((r) => lengthOf(r.hours / 2))), { long: 2, medium: 1, short: 1 });
    assert.ok(ideas.every((r) => familyOf(r.type) === 'wide' || lengthOf(r.hours / 2) !== 'long'), 'the long hauls are the widebodies\'');
    for (const type of ['A319', 'A320', 'B738', 'B38M', 'B752']) assert.ok(ideas.some((r) => r.type === type && lengthOf(r.hours / 2) === 'short'), `${type} has a short flight`);
  });

  it('passes a missing family\'s places on, and keeps the widebodies to a quarter when little else pays', () => {
    assert.deepEqual(tally(ideasFor([aircraft('B738'), aircraft('A359', 440)]).map((r) => familyOf(r.type))), { b737: 12, wide: 4 });
    // An A320 that reaches only six airports: two widebody ideas go with its six.
    assert.deepEqual(tally(ideasFor([aircraft('A320', 180, 550), aircraft('A359', 440)]).map((r) => familyOf(r.type))), { a320: 6, wide: 2 });
    assert.deepEqual(tally(ideasFor([aircraft('A359', 440)]).map((r) => familyOf(r.type))), { wide: 4 });
  });

  it('knows which family an aircraft is', () => {
    assert.deepEqual(['A20N', 'A321', 'B38M', 'B737', 'B752', 'BCS3', 'A359', 'MD11'].map(familyOf), ['a320', 'a320', 'b737', 'b737', 'single', 'single', 'wide', 'wide']);
  });

  it('counts two and a half hours as short', () => {
    assert.deepEqual([lengthOf(2.5), lengthOf(2.51), lengthOf(5), lengthOf(5.01)], ['short', 'medium', 'medium', 'long']);
  });
});

describe('the route ideas as a grid', () => {
  const idea = (hub: string, dest: string, type: string, hoursOneWay: number, kind: RouteIdea['kind'] = 'passengers'): RouteIdea => ({
    hub, dest, type, kind, nm: Math.round(hoursOneWay * 400), out: 100, back: 100, full: false, breakEven: 50, profit: 1000, hours: hoursOneWay * 2,
  });
  type Json = { components: Array<{ custom_id: string; label: string; emoji?: { name: string } }> };
  const rowsOf = (m: { components: Array<{ toJSON(): unknown }> }) => m.components.map((r) => (r.toJSON() as Json).components);
  const view = (hubs: string[], ideas: Array<[string, RouteIdea[]]>) => ({ model: model({ observed: { A320: { profitable: 1, losing: 0, minProfitLoad: 90, maxLossLoad: null, medianNm: 500 } } }), hubs, ideas: new Map(ideas), unread: [] });

  it('gives each hub a message, each family of aircraft a row, by type and then the shortest flight first', () => {
    const list = [
      idea('EGLL', 'LEMD', 'A359', 2.2), idea('EGLL', 'EDDF', 'A320', 2.4), idea('EGLL', 'LFPG', 'A320', 1), idea('EGLL', 'KJFK', 'B772', 7, 'cargo'), idea('EGLL', 'EGPH', 'A319', 3),
      idea('EGLL', 'LIRF', 'B738', 2), idea('EGLL', 'EIDW', 'B752', 1.1),
    ];
    const [egll, egcc, past, ...rest] = routeGrid(view(['EGLL', 'EGCC'], [['EGLL', list], ['EGCC', []]]), new Map([['EGLL', 'London Heathrow Airport']]), { total: 0, read: 0 });
    assert.equal(rest.length, 0);
    const rows = rowsOf(egll!);
    assert.deepEqual(rows.map((r) => r.map((b) => b.label)), [
      ['A319 · EGLL✈EGPH · 3 h', 'A320 · EGLL✈LFPG · 1 h', 'A320 · EGLL✈EDDF · 2 h 24 min'],
      ['B738 · EGLL✈LIRF · 2 h'],
      ['B752 · EGLL✈EIDW · 1 h 6 min'],
      ['A359 · EGLL✈LEMD · 2 h 12 min', 'B772F · EGLL✈KJFK · 7 h'],
    ]);
    assert.deepEqual(rows.map((r) => r.map((b) => b.emoji!.name)), [[LENGTH_DOT.medium, LENGTH_DOT.short, LENGTH_DOT.short], [LENGTH_DOT.short], [LENGTH_DOT.short], [LENGTH_DOT.short, LENGTH_DOT.long]]);
    assert.equal(rows[3]![1]!.custom_id, 'hubs:route:EGLL:KJFK:B772:c');
    assert.match(JSON.stringify(egll!.embeds.map((e) => e.toJSON())), /From EGLL London Heathrow Airport.*Press a route.*Key:/);
    assert.deepEqual(egcc!.components, []);
    assert.match(egcc!.embeds[0]!.toJSON().description!, /Nothing I would expect to pay/);
    assert.match(past!.embeds[0]!.toJSON().description!, /smallest load that made money 90 pax/);
  });

  it('keeps within what Discord allows, however many hubs there are', () => {
    const hubs = Array.from({ length: 30 }, (_, i) => `E${String(i).padStart(3, '0')}`);
    // More ideas than one message holds.
    const list = (hub: string) => Array.from({ length: 27 }, (_, i) => idea(hub, `D${String(i).padStart(3, '0')}`, ['A319', 'A320', 'A321', 'A333', 'A359', 'B738', 'B752', 'B772', 'MD11'][i % 9]!, 2));
    const messages = routeGrid(view(hubs, hubs.map((hub) => [hub, list(hub)])), new Map(), { total: 100, read: 5 });
    assert.ok(messages.length <= MAX_ROUTE_MESSAGES + 1);
    for (const m of messages) assert.ok(m.components.length <= 5 && rowsOf(m).every((r) => r.length <= 5));
    assert.match(JSON.stringify(messages.at(-1)!.embeds.map((e) => e.toJSON())), /25 more hub\(s\) not shown/);
  });
});

describe('the routes on a schedule tab', () => {
  it('takes every leg with the aircraft named, leaving out cancelled flights and week rows', () => {
    const csv = ['Route,Date,Pilot,Aircraft', 'Week 2,,,', 'EGLL-EGPH,11/12/2026,,A320', 'EGLL → LFPG,11/12/2026,Alex Smith,B738 (G-ABCD) / A320', 'EGPH-EGLL-EHAM,11/13/2026,,', 'EGLL-KJFK,11/13/2026,CANCELLED,B77W'].join('\n');
    const routes = new Map<string, Set<string>>();
    readSheetRoutes(csv, routes);
    assert.deepEqual(
      [...routes].map(([k, v]) => [k, [...v].sort()]),
      [['EGLL>EGPH', ['A320']], ['EGLL>LFPG', ['A320', 'B738']], ['EGPH>EGLL', []], ['EGLL>EHAM', []]],
    );
  });
});

/* ------------------------------------------------------------------ the daily work */

const aircraft: AeroAircraft = { serial: 618, registration: 'G-TEST', type: 'A320', ownerType: 'airline', ownerAirlineId: 4242, businessId: 7, maxPassengers: 180, maxCargoKg: 2000, configuration: 'pax' };
const flown = (dep: string, arr: string, profit: number, payment: number, cost: number): LogFlight => ({ entryId: payment, flightId: payment, callsign: 'TST1', dep, arr, pilotId: 1, pilotName: null, profit, landedAt: T0, distanceNm: null, payment, cost });
const manifest = (dep: string, arr: string, units: number, payment: number): AeroFlight => ({ number: 'TST1', dep, arr, start: T0, end: T0 + HOUR, status: 'completed', payload: { type: 'passengers', units }, payment });

const nmBetween = (a: string, b: string) => greatCircleNm(PLACES.find((p) => p.code === a)!, PLACES.find((p) => p.code === b)!);

const SHEET = ['Route,Date,Pilot,Aircraft', 'EGLL-EGPH,11/12/2026,,A320', 'EGLL-LFLJ,11/12/2026,,A320'].join('\n');
/** The same with a three-letter code typed for Heathrow. */
const SLIP = `${SHEET}\nLHR-EGPH,11/13/2026,,A320`;

function deps(): Partial<EconomyDeps> {
  const out = Math.round(nmBetween('EGLL', 'EGPH') * 0.2 * 150 * 100) / 100;
  const paris = Math.round(nmBetween('EGLL', 'LFPG') * 0.2 * 40 * 100) / 100;
  return {
    download: async () => SHEET,
    profits: {
      companyHistory: async () => [
        { aircraft, flights: [flown('EGLL', 'EGPH', 3000, out, nmBetween('EGLL', 'EGPH') * 10), flown('EGLL', 'LFPG', -500, paris, nmBetween('EGLL', 'LFPG') * 10)] },
      ],
    },
    publicClient: {
      airlineContracts: async () => [{ id: 1, status: 'completed', total: 2 }],
      manifests: async () => [manifest('EGLL', 'EGPH', 150, out), manifest('EGLL', 'LFPG', 40, paris)],
      completedContracts: async () => [],
    },
  };
}

function linkPanel(h: Harness): void {
  h.store.updatePanel(h.panel.id, { sheetId: 'sheet', sheetGid: '0', fshubAirlineId: 4242 });
}

describe('the daily work', () => {
  let h: Harness;
  let d: DiscordHarness;
  const set = (icao: string, pax: number, cargoT: number) => d.airportsApi.figures.set(icao, { pax, cargoT, ogs: 50 } satisfies Partial<AirportEconomy>);

  beforeEach(async () => {
    h = await makeHarness();
    h.store.saveAirportCoords(PLACES);
    d = makeDiscordHarness(h, { economy: { ...deps(), airports: { coords: async (codes) => h.store.getAirportCoords(codes), majorAirports: async () => ['EGPH', 'EHAM', 'LFPG'] } } });
    linkPanel(h);
    set('EGLL', 2000, 300);
    set('EGPH', 500, 40);
    set('LFPG', 1500, 100);
  });
  afterEach(async () => {
    await settle(20);
    await h.close();
  });

  const turnOn = (hubs: string[] = ['EGLL']) => {
    h.store.ensureHubBoard(GUILD, h.clock.now);
    h.store.updateHubBoard(GUILD, { channelId: BOARD, hubs });
  };

  it('asks Aeroconomy for nothing while no server has its board on', async () => {
    h.store.ensureHubBoard(GUILD, h.clock.now);
    h.store.updateHubBoard(GUILD, { hubs: ['EGLL'] });
    await d.economy.run();
    assert.deepEqual(d.airportsApi.calls, []);
  });

  it('reads the hubs and the schedule airports first, then the world, and each again only after a day', async () => {
    turnOn();
    await d.economy.run();
    assert.deepEqual(d.airportsApi.calls, ['EGLL', 'EGPH', 'LFLJ', 'LFPG', 'EHAM'], 'then by distance from the hub: Paris is nearer than Amsterdam');
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 5, 'all read within the day');
    h.clock.advance(ECONOMY_REFRESH_MS);
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 10);
  });

  it('reads the airports near a hub before the world, nearest first, and counts them', async () => {
    // By code the far one would be read first: it is not within 1,000 nm of Heathrow, the other two are.
    h.store.saveAirportCoords([{ code: 'AAAA', lat: 40.6, lon: -73.8, name: 'Far' }]);
    d = makeDiscordHarness(h, { economy: { ...deps(), download: async () => 'Route,Date,Pilot,Aircraft', publicClient: {}, profits: null, airports: { coords: async (codes) => h.store.getAirportCoords(codes), majorAirports: async () => ['AAAA', 'EHAM', 'EGPH'] } } });
    turnOn();
    assert.deepEqual(d.economy.nearProgress(), { total: 0, read: 0 }, 'the list is not read yet');
    await d.economy.run();
    assert.deepEqual(d.airportsApi.calls, ['EGLL', 'EHAM', 'EGPH', 'AAAA']);
    assert.ok(nmBetween('EGLL', 'EHAM') < nmBetween('EGLL', 'EGPH'), 'Amsterdam is the nearer of the two');
    assert.deepEqual(d.economy.nearProgress(), { total: 2, read: 2 });
  });

  it('reads twice as many, on the faster reader, while many near a hub have never been read', async () => {
    const near = Array.from({ length: 50 }, (_, i) => ({ code: `EG${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`, lat: 52, lon: -1 + i / 100, name: null }));
    h.store.saveAirportCoords(near);
    const fast = new FakeAirportsApi();
    d = makeDiscordHarness(h, {
      economy: { ...deps(), near: fast, download: async () => 'Route,Date,Pilot,Aircraft', publicClient: {}, profits: null, airports: { coords: async (codes) => h.store.getAirportCoords(codes), majorAirports: async () => near.map((a) => a.code) } },
    });
    turnOn();
    await d.economy.run();
    assert.deepEqual([fast.calls.length, d.airportsApi.calls.length], [36, 0]);
    // Fifteen are left (the hub and fifty, less 36): few enough for the usual pace.
    await d.economy.run();
    assert.deepEqual([fast.calls.length, d.airportsApi.calls.length], [36, 15]);
    assert.deepEqual(d.economy.nearProgress(), { total: 50, read: 50 });
  });

  it('stops after a few failures, and waits an hour before asking again', async () => {
    turnOn();
    d.airportsApi.fail = new Error('down');
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 3);
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 5, 'the ones not tried yet');
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 5);
    h.clock.advance(HOUR);
    d.airportsApi.fail = null;
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 10);
  });

  it('takes "no page for it" as an answer: reads on past those airports, and asks about them again a day later', async () => {
    turnOn();
    for (const code of ['EGPH', 'LFLJ', 'LFPG']) d.airportsApi.missing.add(code);
    await d.economy.run();
    assert.deepEqual(d.airportsApi.calls, ['EGLL', 'EGPH', 'LFLJ', 'LFPG', 'EHAM'], 'three in a row do not stop the pass');
    h.clock.advance(HOUR);
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 5, 'not asked again after an hour, as a failed read would be');
    h.clock.advance(ECONOMY_REFRESH_MS - HOUR);
    await d.economy.run();
    assert.equal(d.airportsApi.calls.length, 10, 'all due again a day later');
  });

  it('looks the airline over: the fleet, what flights cost and pay, and which loads made money', async () => {
    turnOn();
    await d.economy.run();
    const m = d.economy.model(GUILD)!;
    assert.deepEqual(m.fleet, [{ type: 'A320', kind: 'passengers', capacity: 180, count: 1, rangeNm: 3300 }]);
    assert.equal(Math.round(m.costs.A320!.b), 10);
    assert.equal(Math.round(m.pay.passengers!.b * 100) / 100, 0.2);
    assert.deepEqual([m.observed.A320!.profitable, m.observed.A320!.losing, m.observed.A320!.minProfitLoad, m.observed.A320!.maxLossLoad], [1, 1, 150, 40]);
    assert.deepEqual(m.routes.map((r) => `${r.dep}>${r.arr}`), ['EGLL>EGPH', 'EGLL>LFLJ']);
    assert.deepEqual(m.problems, []);

    assert.deepEqual(d.economy.flags(GUILD)!.flags.map((f) => [f.icao, f.reason]), [['LFLJ', 'none']]);
    const ideas = (await d.economy.suggestions(GUILD))!.ideas.get('EGLL')!;
    assert.deepEqual(ideas.map((r) => r.dest), ['LFPG'], 'Edinburgh is flown already');
  });

  it('keeps the loads of a type\'s freighter apart from its passenger aircraft, and looks again after an older build', async () => {
    const people: AeroAircraft = { ...aircraft, type: 'B772', maxPassengers: 313, maxCargoKg: 0 };
    const freight: AeroAircraft = { ...aircraft, serial: 619, type: 'B772', maxPassengers: 0, maxCargoKg: 101_000, configuration: 'cargo' };
    d = makeDiscordHarness(h, {
      economy: {
        ...deps(),
        profits: { companyHistory: async () => [{ aircraft: people, flights: [flown('EGLL', 'EGPH', 900, 111, 50)] }, { aircraft: freight, flights: [flown('EGLL', 'LFPG', 900, 222, 50)] }] },
        publicClient: {
          airlineContracts: async () => [{ id: 1, status: 'completed', total: 2 }],
          manifests: async () => [manifest('EGLL', 'EGPH', 300, 111), { ...manifest('EGLL', 'LFPG', 0, 222), payload: { type: 'cargo' as const, units: 90_000 } }],
          completedContracts: async () => [],
        },
      },
    });
    turnOn();
    await d.economy.run();
    const m = d.economy.model(GUILD)!;
    assert.deepEqual([m.observed.B772!.minProfitLoad, m.observed['B772:cargo']!.minProfitLoad], [300, 90_000]);

    h.store.updateHubBoard(GUILD, { model: JSON.stringify({ ...m, version: undefined, observed: {} }) });
    await d.economy.run();
    assert.ok(d.economy.model(GUILD)!.observed['B772:cargo'], 'read again within the day');
  });

  it('names a code on the schedule that is no airport, instead of calling it an airport with nothing', async () => {
    d = makeDiscordHarness(h, { economy: { ...deps(), download: async () => SLIP } });
    set('EGLL', 2000, 300);
    set('EGPH', 500, 40);
    turnOn();
    await d.economy.run();
    assert.deepEqual(d.economy.model(GUILD)!.unknown, ['LHR']);
    assert.match(d.economy.model(GUILD)!.problems.join(' '), /LHR/);
    assert.ok(!d.airportsApi.calls.includes('LHR'));
    assert.deepEqual(d.economy.flags(GUILD)!.flags.map((f) => f.icao), ['LFLJ']);
  });

  it('says what it cannot do without a token', async () => {
    d = makeDiscordHarness(h, { economy: { ...deps(), profits: null } });
    turnOn();
    const m = await d.economy.buildModel(GUILD);
    assert.match(m.problems.join(' '), /no FsHub token/);
    assert.deepEqual(m.fleet.map((f) => [f.type, f.capacity]), [['A320', 180]], 'the schedule\'s aircraft stand in, so airports can still be checked');
    assert.deepEqual(m.costs, {});
  });

  it('looks an airport up once a day, and does not ask about a code that is no airport', async () => {
    const [first] = await d.economy.lookup(['EGLL']);
    assert.deepEqual([first!.known, first!.airport!.pax, first!.name], [true, 2000, 'London Heathrow Airport']);
    await d.economy.lookup(['EGLL']);
    assert.equal(d.airportsApi.calls.length, 1);
    const [none] = await d.economy.lookup(['ZZZZ']);
    assert.equal(none!.known, false);
    assert.equal(d.airportsApi.calls.length, 1);
    h.clock.advance(ECONOMY_REFRESH_MS);
    d.airportsApi.fail = new Error('Aeroconomy could not be reached.');
    const [old] = await d.economy.lookup(['EGLL']);
    assert.deepEqual([old!.airport!.pax, old!.problem], [2000, 'Aeroconomy could not be reached.']);
  });
});

/* ------------------------------------------------------------------ in Discord */

describe('/setup hubs and the board', () => {
  let h: Harness;
  let d: DiscordHarness;
  let counter = 0;
  const person = () => new FakeUser(`8${String(++counter).padStart(17, '0')}`, `pilot${counter}`);
  const guild = { channels: { fetch: async (id: string) => ({ id, permissionsFor: () => ({ has: () => true }) }) }, members: { me: {}, fetchMe: async () => ({}) } };
  const run = async (options: Record<string, unknown> = {}) => {
    const f = fakeInteraction({ sub: 'hubs', admin: true, guild, options });
    await setupCommand.execute(d.ctx, f.i);
    return String(f.calls.edits.at(-1)?.content ?? '');
  };
  const live = () => d.client.channel(BOARD).live;
  const boardText = () => JSON.stringify(live().map((m) => m.payload.embeds.map((e: { toJSON(): unknown }) => e.toJSON())));
  const buttonIds = () => live().flatMap((m) => m.payload.components.flatMap((r: { toJSON(): { components: Array<{ custom_id: string }> } }) => r.toJSON().components.map((c) => c.custom_id)));
  const answer = (calls: { edits: any[] }) => JSON.stringify(calls.edits.map((p) => ({ content: p.content, embeds: p.embeds?.map((e: { toJSON(): unknown }) => e.toJSON()) })));

  beforeEach(async () => {
    h = await makeHarness();
    h.store.saveAirportCoords(PLACES);
    d = makeDiscordHarness(h, { economy: deps() });
    linkPanel(h);
    d.airportsApi.figures.set('EGLL', { pax: 2000, cargoT: 300, ogs: 338, gates: 60 });
    d.airportsApi.figures.set('EGPH', { pax: 500, cargoT: 40 });
    d.airportsApi.figures.set('LFPG', { pax: 1500, cargoT: 100 });
  });
  afterEach(async () => {
    await settle(20);
    await h.close();
  });

  it('asks which airports are the hubs when there are none', async () => {
    const said = await run({ mode: 'on', channel: { id: BOARD } });
    assert.match(said, /Which airports are your hubs\?/);
    assert.match(boardText(), /Which airports are your hubs\?/);
    assert.deepEqual(buttonIds(), ['hubs:add', 'hubs:search', 'hubs:flags']);
  });

  it('shows each hub with what it generates, keeps them when the board is off, and takes any number', async () => {
    const said = await run({ mode: 'on', channel: { id: BOARD }, add: 'egll, egph zzzz' });
    assert.match(said, /Added `EGLL`, `EGPH`/);
    assert.match(said, /don't know an airport called `ZZZZ`/);
    assert.match(boardText(), /2,000/);
    assert.match(boardText(), /London Heathrow Airport/);
    assert.deepEqual(buttonIds(), ['hubs:show:EGLL', 'hubs:show:EGPH', 'hubs:add', 'hubs:search', 'hubs:flags', 'hubs:routes', 'hubs:remove']);

    await run({ remove: 'EGPH' });
    assert.deepEqual(h.store.getHubBoard(GUILD)!.hubs, ['EGLL']);
    assert.doesNotMatch(boardText(), /Edinburgh/);
    await run({ mode: 'off' });
    assert.equal(live().length, 0);
    assert.deepEqual(h.store.getHubBoard(GUILD)!.hubs, ['EGLL']);
  });

  it('splits many hubs over several messages, within what Discord allows', () => {
    const many = Array.from({ length: 65 }, (_, i) => ({ code: `E${String(i).padStart(3, '0')}`, name: 'A long airport name International Airport', airport: figures('EGLL', 99999, 9999) }));
    const messages = renderHubBoard(many);
    assert.equal(messages.length, Math.ceil(65 / HUBS_PER_MESSAGE));
    for (const m of messages) {
      assert.ok(m.components.length <= 5);
      assert.ok(m.embeds[0]!.toJSON().description!.length <= 4096);
    }
    assert.equal(messages.flatMap((m) => m.components.flatMap((r) => r.toJSON().components)).length, 65 + 5);
    // With the extra button a full last message still fits.
    const full = renderHubBoard(many.slice(0, 4 * HUBS_PER_MESSAGE), true);
    for (const m of full) assert.ok(m.components.length <= 5);
    assert.equal(full.at(-1)!.components.length, 5);
  });

  it('offers the most productive airports once the whole world has been read, the hubs left out', async () => {
    h.store.setSweepAirports(['LFPG', 'EGPH']);
    await run({ mode: 'on', channel: { id: BOARD }, add: 'EGLL' });
    assert.ok(!buttonIds().includes('hubs:top'), 'not before the world has been read');
    await assert.rejects(hubsHandler.handle(d.ctx, fakeComponent(person(), 'hubs:top').i), /still reading the world's airports \(0 of 2\)/);

    await d.economy.run();
    h.clock.advance(HUBS_REDRAW_MS);
    await d.hubs.run();
    assert.ok(buttonIds().includes('hubs:top'));
    // A list that grows later does not take the button away.
    h.store.setSweepAirports(['LFPG', 'EGPH', 'EHAM']);
    assert.equal(d.economy.worldRead(), true);

    const top = fakeComponent(person(), 'hubs:top'); // public figures, so anyone may ask
    await hubsHandler.handle(d.ctx, top.i);
    const sent = [...top.calls.edits, ...top.calls.followUps];
    assert.equal(sent.length, 2);
    const [pax, cargo] = sent.map((m) => m.embeds[0].toJSON().description as string);
    assert.match(pax!, /1\. LFPG\*\* Paris Charles de Gaulle Airport\n👤 \*\*1,500\*\* pax\/h[\s\S]*2\. EGPH/);
    assert.match(cargo!, /1\. LFPG[\s\S]*📦 \*\*100\*\* t cargo\/h/);
    assert.doesNotMatch(pax! + cargo!, /EGLL/, 'a hub is left out, however much it generates');
    const ids = sent.map((m) => m.components.flatMap((r: { toJSON(): { components: Array<{ custom_id: string }> } }) => r.toJSON().components.map((c) => c.custom_id)));
    assert.deepEqual(ids, [['hubs:show:LFPG:p', 'hubs:show:EGPH:p'], ['hubs:show:LFPG:c', 'hubs:show:EGPH:c']]);

    const opened = fakeComponent(person(), ids[0]![0]!);
    await hubsHandler.handle(d.ctx, opened.i);
    assert.match(answer(opened.calls), /Paris Charles de Gaulle/);
  });

  it('takes one airport from each city area, none near a hub, the one with most room where they are level', () => {
    // Places along the equator, a degree being 60 nm.
    const at = (icao: string, lon: number, pax: number, cargoT: number, gatesFree = 1, padsFree = 1): [StoredAirport, { lat: number; lon: number }] => [{ ...figures(icao, pax, cargoT), gatesFree, padsFree }, { lat: 0, lon }];
    const places = [
      at('NEAR', 0.5, 9000, 900), // beside the hub
      at('CITA', 5, 800, 10, 0, 3),
      at('CITB', 5.3, 800, 10, 7, 0), // level with CITA: more free gates, fewer free pads
      at('CITC', 5.6, 700, 10), // same area, less
      at('TOWN', 7, 600, 0), // far enough from CITB and CITA to be its own area
      at('PORT', 20, 100, 500),
    ];
    const airports = places.map(([a]) => a);
    const positions = new Map(places.map(([a, p]) => [a.icao, p]));
    const hub = [{ lat: 0, lon: 0 }];
    const codes = (by: 'pax' | 'cargo', limit = 10) => bestByArea(airports, by, positions, hub, limit).map((a) => a.icao);
    assert.deepEqual(codes('pax'), ['CITB', 'TOWN', 'PORT']);
    assert.deepEqual(codes('cargo'), ['PORT', 'CITA']);
    assert.deepEqual(codes('pax', 2), ['CITB', 'TOWN']);
  });

  it('redraws only when due, editing the same messages', async () => {
    await run({ mode: 'on', channel: { id: BOARD }, add: 'EGLL' });
    const id = live()[0]!.id;
    d.airportsApi.figures.set('EGLL', { pax: 2500, cargoT: 300 });
    h.clock.advance(ECONOMY_REFRESH_MS + HUBS_REDRAW_MS);
    await d.economy.run();
    await d.hubs.run();
    assert.equal(live()[0]!.id, id);
    assert.match(boardText(), /2,500/);
  });

  it('shows an airport, looks others up, and flags the ones that cannot fill a flight', async () => {
    await run({ mode: 'on', channel: { id: BOARD }, add: 'EGLL' });
    await d.economy.run();

    const shown = fakeComponent(person(), 'hubs:show:EGLL');
    await hubsHandler.handle(d.ctx, shown.i);
    assert.match(answer(shown.calls), /\*\*2000|\*\*2,000/);
    assert.match(answer(shown.calls), /Fills a full load for/);

    const search = fakeModal(person(), 'hubs:searchgo', { codes: 'lflj zzzz' });
    await hubsHandler.handle(d.ctx, search.i);
    assert.match(answer(search.calls), /Generates nothing/);
    assert.match(answer(search.calls), /don't know an airport/);

    const flags = fakeComponent(person(), 'hubs:flags');
    await hubsHandler.handle(d.ctx, flags.i);
    assert.match(answer(flags.calls), /LFLJ\*\* Courchevel Airport: \*\*no infrastructure/);
  });

  it('keeps hubs and route ideas to admins and roles allowed the board', async () => {
    h.store.setSweepAirports(['LFPG']); // one of the world's airports the airline does not fly to
    await run({ mode: 'on', channel: { id: BOARD }, add: 'EGLL' });
    await d.economy.run();
    for (const id of ['hubs:add', 'hubs:remove', 'hubs:routes']) await assert.rejects(hubsHandler.handle(d.ctx, fakeComponent(person(), id).i), /Only server admins/, id);
    await assert.rejects(hubsHandler.handle(d.ctx, fakeModal(person(), 'hubs:addgo', { codes: 'EGPH' }).i), /Only server admins/);
    assert.deepEqual(h.store.getHubBoard(GUILD)!.hubs, ['EGLL']);

    const role = '600000000000000001';
    h.store.saveRoleAccess({ guildId: GUILD, roleId: role, channelId: '700000000000000061', panelIds: [h.panel.id], tasks: ['hubs'], now: T0 });
    const add = fakeModal(person(), 'hubs:addgo', { codes: 'EGPH' }, { roles: [role] });
    await hubsHandler.handle(d.ctx, add.i);
    assert.deepEqual(h.store.getHubBoard(GUILD)!.hubs, ['EGLL', 'EGPH']);

    const routes = fakeComponent(person(), 'hubs:routes', { admin: true });
    await hubsHandler.handle(d.ctx, routes.i);
    const sent = [...routes.calls.edits, ...routes.calls.followUps];
    const everything = JSON.stringify(sent.map((p) => ({ embeds: p.embeds?.map((e: { toJSON(): unknown }) => e.toJSON()), components: p.components?.map((r: { toJSON(): unknown }) => r.toJSON()) })));
    assert.match(everything, /From EGLL/);
    assert.match(everything, /hubs:route:EGLL:LFPG:A320:p/);
    assert.match(everything, /smallest load that made money 150 pax/);

    await assert.rejects(hubsHandler.handle(d.ctx, fakeComponent(person(), 'hubs:route:EGLL:LFPG:A320:p').i), /Only server admins/);
    const one = fakeComponent(person(), 'hubs:route:EGLL:LFPG:A320:p', { admin: true });
    await hubsHandler.handle(d.ctx, one.i);
    assert.match(answer(one.calls), /EGLL ✈ LFPG · A320/);
    assert.match(answer(one.calls), /A flight pays from/);
    // A route that no longer pays says so instead of showing old figures.
    await assert.rejects(hubsHandler.handle(d.ctx, fakeComponent(person(), 'hubs:route:EGLL:LFLJ:A320:p', { admin: true }).i), /no longer expect/);
  });

  it('for the first look at the airline, says to come back', async () => {
    await run({ mode: 'on', channel: { id: BOARD } });
    await assert.rejects(hubsHandler.handle(d.ctx, fakeComponent(person(), 'hubs:flags').i), /first time/);
  });
});

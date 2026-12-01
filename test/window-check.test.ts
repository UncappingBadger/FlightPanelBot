/** A sheet row whose landing window is not Aeroconomy's: the managers are told, once. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AeroFlight } from '../src/aeroconomy/client.js';
import { parseSheetCsv } from '../src/jobs/sheet.js';
import type { SourceJob } from '../src/jobs/types.js';
import { WindowCheck, windowMessage, windowMismatches } from '../src/services/windowCheck.js';
import { HOUR, makeHarness, sj, T0, type Harness } from './helpers.js';

/* Everything below is made up. */

const DAY = 24 * HOUR;
/** 2026-11-11 00:00Z */
const DAY0 = T0 - 12 * HOUR;
const at = (day: number, hour: number, minute = 0) => DAY0 + day * DAY + hour * HOUR + minute * 60_000;

const flight = (number: string, route: string, from: number, to: number, status = 'available'): AeroFlight => {
  const [dep, arr] = route.split('-') as [string, string];
  return { number, dep, arr, start: from, end: to, status };
};
const row = (key: string, route: string, from: number, to: number, over: Partial<SourceJob> = {}): SourceJob => sj(key, route, { availableFrom: from, deadline: to, ...over });
const keys = (rows: SourceJob[], flights: AeroFlight[], now = at(0, 3)) => windowMismatches(rows, flights, now).map((m) => `${m.key}:${m.number}`);

describe('which rows disagree with Aeroconomy', () => {
  const published = [flight('SKY531', 'LSZH-EGLL', at(0, 6), at(0, 23, 59) + 59_000)];

  it('is one whose window differs for the same route starting the same day', () => {
    assert.deepEqual(keys([row('late', 'LSZH-EGLL', at(0, 12), at(1, 6))], published), ['late:SKY531']);
    assert.deepEqual(keys([row('short', 'LSZH-EGLL', at(0, 6), at(0, 17, 59))], published), ['short:SKY531']);
  });

  it('is not one that agrees, give or take two minutes', () => {
    assert.deepEqual(keys([row('ok', 'LSZH-EGLL', at(0, 6), at(0, 23, 59))], published), []);
  });

  it('says nothing about a route or a day Aeroconomy does not list, or a flight it has cancelled', () => {
    assert.deepEqual(keys([row('other', 'EGLL-LSZH', at(0, 12), at(1, 6))], published), []);
    assert.deepEqual(keys([row('nextday', 'LSZH-EGLL', at(1, 12), at(2, 6))], published), []);
    assert.deepEqual(keys([row('gone', 'LSZH-EGLL', at(0, 12), at(1, 6))], [flight('SKY531', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), 'cancelled')]), []);
  });

  it('leaves a published flight to the row that agrees with it, ticked or not', () => {
    const exact = row('exact', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), { completed: true, closed: true });
    const other = row('other', 'LSZH-EGLL', at(0, 18), at(1, 6));
    assert.deepEqual(keys([exact, other], published), []);
    assert.deepEqual(keys([other, exact], published), []);
  });

  it('compares a row that has a number of its own with that flight only', () => {
    assert.deepEqual(keys([row('mine', 'LSZH-EGLL', at(0, 12), at(1, 6), { flightNumber: 'SKY531', numberCell: 'sky 531' })], published), ['mine:SKY531']);
    assert.deepEqual(keys([row('theirs', 'LSZH-EGLL', at(0, 12), at(1, 6), { flightNumber: 'SKY900', numberCell: 'SKY900' })], published), []);
  });

  it('leaves alone rows that are ticked or cancelled, and ones long over', () => {
    const late = (over: Partial<SourceJob>) => row('r', 'LSZH-EGLL', at(0, 12), at(0, 18), over);
    assert.deepEqual(keys([late({ completed: true, closed: true })], published), []);
    assert.deepEqual(keys([late({ cancelled: true, closed: true })], published), []);
    assert.deepEqual(keys([late({})], published, at(1, 23)), ['r:SKY531'], 'a day after both closed it may still be waiting to be ticked');
    assert.deepEqual(keys([late({})], published, at(2, 1)), []);
  });
});

describe('what the managers are sent', () => {
  const found = windowMismatches([row('late', 'LSZH-EGLL', at(0, 12), at(1, 6))], [flight('SKY531', 'LSZH-EGLL', at(0, 6), at(0, 23, 59))], at(0, 3));

  it('names the row, both windows, and which landings would not count', () => {
    const text = windowMessage('Test Air', found, new Map([['late', 581]]));
    assert.match(text, /^🕘 \*\*Landing windows to check\*\* · Test Air\n/);
    assert.ok(text.includes('• Row 581 · **LSZH → EGLL** · 11 Nov · sheet 12:00–06:00 next day, Aeroconomy 06:00–23:59 (SKY531). I would not count a landing before 11:00.'), text);
    assert.ok(text.includes('correct the Landing Window cell'));
  });

  it('says so when it would be a late landing that is missed, and nothing when the hour of grace covers it', () => {
    const f = [flight('SKY1', 'LSZH-EGLL', at(0, 6), at(0, 23, 59))];
    assert.match(windowMessage('Test Air', windowMismatches([row('a', 'LSZH-EGLL', at(0, 6), at(0, 17, 59))], f, at(0, 3)), undefined), /after 18:59\./);
    assert.ok(!windowMessage('Test Air', windowMismatches([row('b', 'LSZH-EGLL', at(0, 6, 30), at(0, 23, 59))], f, at(0, 3)), undefined).includes('would not count'));
  });

  it('stays short however many there are', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...found[0]!, key: `k${i}` }));
    const text = windowMessage('Test Air', many, undefined);
    assert.ok(text.length < 2000, String(text.length));
    assert.ok(text.includes('…and 28 more.'));
  });

  it('can say the row because the sheet reader keeps it', () => {
    const csv = 'Route,Date,Landing Window Zulu,Pilot\nLSZH-EGLL,11/12/2026,1200-0600,\n';
    const fetched = parseSheetCsv(csv, T0);
    assert.equal(fetched.rowOf?.get(fetched.jobs[0]!.key), 2);
  });
});

describe('telling them', () => {
  let h: Harness;
  let sent: Array<{ to: string; text: string }>;
  let reachable: boolean;
  let people: string[];
  let published: AeroFlight[];
  let check: WindowCheck;
  const panel = () => h.store.getPanel(h.panel.id)!;
  const late = () => ({ jobs: [row('late', 'LSZH-EGLL', at(0, 12), at(1, 6))], warnings: [] });

  beforeEach(async () => {
    h = await makeHarness();
    h.store.updatePanel(h.panel.id, { flightNumbers: true, fshubAirlineId: 42 });
    sent = [];
    reachable = true;
    people = ['m1', 'm2'];
    published = [flight('SKY531', 'LSZH-EGLL', at(0, 6), at(0, 23, 59))];
    h.clock.now = at(0, 3);
    check = new WindowCheck({
      store: h.store,
      numbers: { cacheFor: (id) => (id === 42 ? { flights: published } : null) },
      send: async (to, text) => (reachable ? (sent.push({ to, text }), true) : false),
      managers: async () => people,
      now: () => h.clock.now,
    });
  });
  afterEach(() => h.close());

  it('tells each manager once about a row, however often the sheet is read', async () => {
    assert.equal(await check.run(panel(), late()), 2);
    assert.deepEqual(sent.map((s) => s.to), ['m1', 'm2']);
    h.clock.now += HOUR;
    assert.equal(await check.run(panel(), late()), 0);
    assert.equal(sent.length, 2);
  });

  it('tells them again when either window changes and still disagrees', async () => {
    await check.run(panel(), late());
    published = [flight('SKY531', 'LSZH-EGLL', at(0, 8), at(0, 23, 59))];
    assert.equal(await check.run(panel(), late()), 2);
  });

  it('does not forget to tell when nobody could be reached', async () => {
    reachable = false;
    assert.equal(await check.run(panel(), late()), 0);
    reachable = true;
    assert.equal(await check.run(panel(), late()), 2);
  });

  it('says nothing for a panel that does not take flight numbers from Aeroconomy', async () => {
    h.store.updatePanel(h.panel.id, { flightNumbers: false });
    assert.equal(await check.run(panel(), late()), 0);
    assert.deepEqual(sent, []);
  });

  it('does not tell twice when two reads come at once', async () => {
    const [a, b] = await Promise.all([check.run(panel(), late()), check.run(panel(), late())]);
    assert.equal(a + b, 2);
  });
});

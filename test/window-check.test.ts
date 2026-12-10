/** A sheet row whose landing window or flight number is not Aeroconomy's: the managers are told, once. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AeroFlight } from '../src/aeroconomy/client.js';
import { parseSheetCsv } from '../src/jobs/sheet.js';
import type { SourceJob } from '../src/jobs/types.js';
import { mismatchMessage, rowMismatches, WindowCheck } from '../src/services/windowCheck.js';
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
const keys = (rows: SourceJob[], flights: AeroFlight[], now = at(0, 3)) => rowMismatches(rows, flights, now).map((m) => `${m.key}:${m.aero.numbers.join('+')}`);
/** What is wrong with each row, as `key:number` and/or `key:window`. */
const wrong = (rows: SourceJob[], flights: AeroFlight[]) => rowMismatches(rows, flights, at(0, 3)).flatMap((m) => [...(m.numberDiffers ? [`${m.key}:number`] : []), ...(m.windowDiffers ? [`${m.key}:window`] : [])]);
const numbered = (number: string) => ({ flightNumber: number, numberCell: number });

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

  it('reports a number that differs, alone or with a window that differs too', () => {
    assert.deepEqual(wrong([row('num', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), numbered('SKY900'))], published), ['num:number']);
    assert.deepEqual(wrong([row('both', 'LSZH-EGLL', at(0, 12), at(1, 6), numbered('SKY900'))], published), ['both:number', 'both:window']);
    assert.deepEqual(wrong([row('win', 'LSZH-EGLL', at(0, 12), at(1, 6), numbered('sky-0531'))], published), ['win:window']);
    assert.deepEqual(wrong([row('ok', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), numbered('SKY 531'))], published), [], 'the same number however it is written');
    assert.deepEqual(wrong([row('note', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), { flightNumber: null, numberCell: 'TBD?' })], published), ['note:number']);
  });

  it('says nothing of a number where Aeroconomy lists nothing for that route and day', () => {
    assert.deepEqual(wrong([row('own', 'EGLL-LSZH', at(0, 6), at(0, 23, 59), numbered('SKY900'))], published), []);
  });

  it('compares a row with the flight that has its number, where there are several that day', () => {
    const two = [flight('SKY1', 'LSZH-EGLL', at(0, 6), at(0, 12)), flight('SKY2', 'LSZH-EGLL', at(0, 14), at(0, 22))];
    assert.deepEqual(keys([row('r2', 'LSZH-EGLL', at(0, 6), at(0, 12), numbered('SKY2'))], two), ['r2:SKY2']);
    assert.deepEqual(wrong([row('r2', 'LSZH-EGLL', at(0, 6), at(0, 12), numbered('SKY2')), row('r1', 'LSZH-EGLL', at(0, 14), at(0, 22), numbered('SKY1'))], two).sort(), ['r1:window', 'r2:window'], 'numbers swapped between rows');
  });

  it('names both when two flights share the window, and is content with either', () => {
    const twins = [flight('SKY4', 'KORD-KMIA', at(0, 12), at(1, 6)), flight('SKY5', 'KORD-KMIA', at(0, 12), at(1, 6))];
    assert.deepEqual(keys([row('t', 'KORD-KMIA', at(0, 12), at(1, 6), numbered('SKY9'))], twins), ['t:SKY4+SKY5']);
    assert.deepEqual(keys([row('t', 'KORD-KMIA', at(0, 12), at(1, 6), numbered('SKY5'))], twins), []);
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
  const found = rowMismatches([row('late', 'LSZH-EGLL', at(0, 12), at(1, 6))], [flight('SKY531', 'LSZH-EGLL', at(0, 6), at(0, 23, 59))], at(0, 3));

  it('names the row, both windows, and which landings would not count', () => {
    const { text } = mismatchMessage('Test Air', found, new Map([['late', 581]]));
    assert.match(text, /^🕘 \*\*Sheet rows to check\*\* · Test Air\n/);
    assert.ok(text.includes('• Row 581 · **LSZH → EGLL** · 11 Nov · **Window:** sheet 12:00–06:00 next day, Aeroconomy 06:00–23:59 (SKY531). I would not count a landing before 11:00.'), text);
    assert.ok(text.includes('If the sheet is right, there is nothing to do'));
  });

  it('gives both numbers for a number that differs, and the window as well when that does', () => {
    const f = [flight('SKY531', 'LSZH-EGLL', at(0, 6), at(0, 23, 59))];
    const say = (r: SourceJob) => mismatchMessage('Test Air', rowMismatches([r], f, at(0, 3)), undefined).text;
    assert.ok(say(row('a', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), numbered('SKY900'))).includes('• **LSZH → EGLL** · 11 Nov · **Flight number:** sheet SKY900, Aeroconomy SKY531.\n'));
    assert.ok(say(row('b', 'LSZH-EGLL', at(0, 12), at(1, 6), numbered('SKY900'))).includes('**Flight number:** sheet SKY900, Aeroconomy SKY531. **Window:** sheet 12:00–06:00 next day, Aeroconomy 06:00–23:59. I would not count a landing before 11:00.'));
  });

  it('says so when it would be a late landing that is missed, and nothing when the hour of grace covers it', () => {
    const f = [flight('SKY1', 'LSZH-EGLL', at(0, 6), at(0, 23, 59))];
    const say = (r: SourceJob) => mismatchMessage('Test Air', rowMismatches([r], f, at(0, 3)), undefined).text;
    assert.match(say(row('a', 'LSZH-EGLL', at(0, 6), at(0, 17, 59))), /after 18:59\./);
    assert.ok(!say(row('b', 'LSZH-EGLL', at(0, 6, 30), at(0, 23, 59))).includes('would not count'));
  });

  it('stays inside what Discord takes however many there are, and says how many are left', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...found[0]!, key: `k${i}`, numberDiffers: true, sheet: { ...found[0]!.sheet, number: 'SKY900' } }));
    const { text, listed } = mismatchMessage('Test Air', many, new Map(many.map((m, i) => [m.key, 1000 + i])));
    assert.ok(text.length < 2000, String(text.length));
    assert.ok(listed.length >= 5 && listed.length < 40, String(listed.length));
    assert.ok(text.includes(`…and ${40 - listed.length} more, which I will send when I next read the sheet.`));
  });

  it('says when a number looks copied from last week, what the panel shows instead, and how to put the sheet right', () => {
    const f = [flight('SKY1011', 'LSZH-EGLL', at(-7, 6), at(-7, 23, 59) + 59_000), flight('SKY531', 'LSZH-EGLL', at(0, 6), at(0, 23, 59) + 59_000)];
    const copied = rowMismatches([row('copy', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), numbered('SKY1011'))], f, at(0, 3));
    assert.equal(copied[0]?.copied, true);
    const { text } = mismatchMessage('Test Air', copied, undefined);
    assert.ok(
      text.includes("**Flight number:** sheet SKY1011, Aeroconomy SKY531. SKY1011 was this route's number a week earlier, so the row looks copied from last week: the panel shows SKY531 for this flight. To put the sheet right, type SKY531 in the cell, or empty it if I fill in your sheet's flight numbers."),
      text,
    );
    assert.match(text, /by its flight number \(unless it is last week's, copied forward\)/);

    const own = rowMismatches([row('own', 'LSZH-EGLL', at(0, 6), at(0, 23, 59), numbered('SKY900'))], f, at(0, 3));
    assert.equal(own[0]?.copied, undefined, 'a number that was not last week\'s is the airline\'s own');
    assert.doesNotMatch(mismatchMessage('Test Air', own, undefined).text, /copied/);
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

  it('sends the rows that did not fit the next time, and none of them twice', async () => {
    people = ['m1'];
    const days = Array.from({ length: 30 }, (_, i) => i);
    published = days.map((d) => flight(`SKY${d + 1}`, 'LSZH-EGLL', at(d, 6), at(d, 23, 59)));
    const read = () => ({ jobs: days.map((d) => row(`r${d}`, 'LSZH-EGLL', at(d, 12), at(d + 1, 6))), warnings: [], rowOf: new Map(days.map((d) => [`r${d}`, d + 2])) });
    for (let i = 0; i < 10; i++) await check.run(panel(), read());
    const told = sent.flatMap((s) => [...s.text.matchAll(/• Row (\d+)/g)].map((m) => Number(m[1])));
    assert.deepEqual([...told].sort((a, b) => a - b), days.map((d) => d + 2));
    assert.ok(sent.length > 1 && sent.every((s) => s.text.length < 2000));
  });

  it('does not tell twice when two reads come at once', async () => {
    const [a, b] = await Promise.all([check.run(panel(), late()), check.run(panel(), late())]);
    assert.equal(a + b, 2);
  });
});

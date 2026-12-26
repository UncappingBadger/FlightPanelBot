/** The Operations Update's ferry advice: which aircraft a cancelled flight left idle, and whether it has to be moved. Everything below is made up. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AeroAircraft } from '../src/aeroconomy/account.js';
import { adviseChosen, adviseFerries, candidatesFor, fitsType, takenFlights, type AdviceFlight, type FerryAdvice } from '../src/services/ferryAdvice.js';
import { answerReferral } from '../src/services/operationsReferral.js';
import { adviceLine, composeOperationsUpdate } from '../src/services/operationsUpdate.js';

const at = (day: number, hour = 0, minute = 0, second = 0): number => Date.UTC(2026, 11, day, hour, minute, second);

const plane = (serial: number, registration: string | null, type: string | null, airport?: string, over: Partial<AeroAircraft> = {}): AeroAircraft => ({
  serial,
  registration,
  type,
  ...(airport ? { airport } : {}),
  ownerType: 'airline',
  ownerAirlineId: 111,
  businessId: 11,
  ...over,
});

const flight = (code: string, aircraft: string | null, dep: string, arr: string, opens: number | null = at(22, 12), closes: number | null = at(23, 5, 59, 59), tail: string | null = null): AdviceFlight => ({
  code,
  aircraft,
  dep,
  arr,
  route: `${dep} → ${arr}`,
  opens,
  closes,
  ...(tail !== null ? { tail } : {}),
});

const FLEET = [
  plane(1, 'N100', 'B738', 'EGLL'),
  plane(2, 'N101', 'B738', 'EGLL'),
  plane(3, 'N200', 'A320', 'EGKK'),
  plane(4, 'N201', 'A20N', 'EGCC'),
  plane(5, 'N300', 'B738', 'EGLL', { lessee: { airlineId: 999 } }),
  plane(6, 'N400', 'B738'),
];

describe('which aircraft a type asks for', () => {
  it('matches a type as the schedule writes it, a list of types, and a compatible one', () => {
    assert.equal(fitsType('B738', plane(1, 'N1', 'B738')), true);
    assert.equal(fitsType('b738', plane(1, 'N1', 'B738')), true);
    assert.equal(fitsType('A320/B738', plane(1, 'N1', 'B738')), true);
    assert.equal(fitsType('A320', plane(1, 'N1', 'A20N')), false, 'a pilot may fly one for the other, but they are separate aircraft');
    assert.equal(fitsType('A320', plane(1, 'N1', 'B738')), false);
    assert.equal(fitsType(null, plane(1, 'N1', 'B738')), false);
    assert.equal(fitsType('B738', plane(1, 'N1', null)), false);
  });
});

describe('the advice for an aircraft a cancelled flight left idle', () => {
  it('says to ferry it when it is not where it is needed next', () => {
    const [a] = adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], [flight('TST-014', 'A320', 'EGPH', 'EGCC')], FLEET, 111);
    assert.ok(a && a.kind === 'ferry');
    assert.deepEqual(a.aircraft, { name: 'N200', type: 'A320', at: 'EGKK', serial: 3 });
    assert.equal(a.next.code, 'TST-014');
  });

  it('says no ferry is needed when it is already where it is needed next', () => {
    const [a] = adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], [flight('TST-014', 'A320', 'EGKK', 'EGPH')], FLEET, 111);
    assert.equal(a!.kind, 'in-place');
  });

  it('passes over a flight that another aircraft of the type is already waiting for, and moves on to the next', () => {
    // N202 is at EGCC, so the flight from EGCC is covered.
    const needs = [flight('TST-010', 'A320', 'EGCC', 'EGPH', at(22, 6)), flight('TST-014', 'A320', 'EGBB', 'EGCC', at(22, 12))];
    const [a] = adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], needs, [...FLEET, plane(7, 'N202', 'A320', 'EGCC')], 111);
    assert.equal(a!.kind, 'ferry');
    assert.equal((a as { next: AdviceFlight }).next.code, 'TST-014');
  });

  it('looks at the soonest flight first, whatever order they are given in', () => {
    const needs = [flight('TST-020', 'A320', 'EGPH', 'EGCC', at(23, 6)), flight('TST-014', 'A320', 'EGBB', 'EGCC', at(22, 12))];
    const [a] = adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], needs, FLEET, 111);
    assert.equal((a as { next: AdviceFlight }).next.code, 'TST-014');
  });

  it('says so when no open flight needs an aircraft of its type', () => {
    const [a] = adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], [flight('TST-014', 'B738', 'EGPH', 'EGCC')], FLEET, 111);
    assert.equal(a!.kind, 'no-later-flight');
  });

  it('names one aircraft and says which others are there too, and leaves out one leased to another airline or with no position', () => {
    const [a] = adviseFerries([flight('TST-003', 'B738', 'EGLL', 'EGKK')], [flight('TST-014', 'B738', 'EGPH', 'EGCC')], FLEET, 111);
    assert.ok(a && a.kind === 'ferry');
    assert.equal(a.aircraft.name, 'N100');
    assert.deepEqual(a.others, ['N101']);
  });

  it('gives each aircraft and each flight to one cancelled flight only', () => {
    const cancelled = [flight('TST-003', 'B738', 'EGLL', 'EGKK'), flight('TST-004', 'B738', 'EGLL', 'EGCC'), flight('TST-005', 'B738', 'EGLL', 'EGPH')];
    const out = adviseFerries(cancelled, [flight('TST-014', 'B738', 'EGPH', 'EGCC')], FLEET, 111);
    assert.deepEqual(out.map((a) => a.kind), ['ferry', 'no-later-flight', 'no-aircraft']);
    assert.deepEqual(out.map((a) => ('aircraft' in a ? a.aircraft.name : null)), ['N100', 'N101', null]);
  });

  it('cannot tell which aircraft it was when none of the type is at the departure airport, or the schedule names no type', () => {
    const [none, untyped] = adviseFerries([flight('TST-003', 'B738', 'EGPH', 'EGLL'), flight('TST-004', null, 'EGLL', 'EGKK')], [], FLEET, 111);
    assert.deepEqual(none, { kind: 'no-aircraft', flight: flight('TST-003', 'B738', 'EGPH', 'EGLL'), why: 'none-there' });
    assert.equal((untyped as { why: string }).why, 'no-type');
  });

  it('manages an airline whose own number is not known by using only aircraft that nobody has leased', () => {
    const out = adviseFerries([flight('TST-003', 'B738', 'EGLL', 'EGKK')], [], FLEET, null);
    assert.equal(out[0]!.kind, 'no-later-flight');
    assert.equal((out[0] as { aircraft: { name: string } }).aircraft.name, 'N100');
  });

  it("names the schedule's own tail number exactly, instead of guessing by type and position, when the sheet gives one", () => {
    // N101 is a B738 at EGLL (not EGPH): without a tail the flight would find nothing at its departure airport.
    const [a] = adviseFerries([flight('TST-003', 'B738', 'EGPH', 'EGLL', undefined, undefined, 'N101')], [], FLEET, 111);
    assert.ok(a && 'aircraft' in a);
    assert.deepEqual((a as { aircraft: { name: string } }).aircraft, { name: 'N101', type: 'B738', at: 'EGLL', serial: 2 });
  });

  it('is told apart by its tail number even when the schedule names no type for the flight', () => {
    const [a] = adviseFerries([flight('TST-004', null, 'EGPH', 'EGLL', undefined, undefined, 'N101')], [], FLEET, 111);
    assert.ok(a && a.kind !== 'no-aircraft');
    assert.equal((a as { aircraft: { name: string } }).aircraft.name, 'N101');
  });

  it("falls back to type and position when the sheet's tail number is not one of the fleet's (a typo, or the aircraft is gone)", () => {
    const [a] = adviseFerries([flight('TST-003', 'B738', 'EGLL', 'EGKK', undefined, undefined, 'N999')], [flight('TST-014', 'B738', 'EGPH', 'EGCC')], FLEET, 111);
    assert.ok(a && a.kind === 'ferry');
    assert.equal(a.aircraft.name, 'N100');
    assert.deepEqual(a.others, ['N101']);
  });

  it('still cannot tell, when the tail is not in the fleet and the schedule gives no type either', () => {
    const [a] = adviseFerries([flight('TST-005', null, 'EGLL', 'EGKK', undefined, undefined, 'N999')], [], FLEET, 111);
    assert.deepEqual(a, { kind: 'no-aircraft', flight: flight('TST-005', null, 'EGLL', 'EGKK', undefined, undefined, 'N999'), why: 'no-type' });
  });

  it('will not name an aircraft by tail twice: a second flight naming the same tail is told apart some other way', () => {
    // Flights that neither chain nor share a type pairing, so each is its own run: a dispatcher's mistaken double-assignment of one tail, not one aircraft's two legs.
    const cancelled = [flight('TST-003', 'B738', 'EGPH', 'EGCC', at(22, 6), at(22, 11, 59, 59), 'N101'), flight('TST-004', 'B738', 'EGLL', 'EGKK', at(22, 12), at(22, 17, 59, 59), 'N101')];
    const out = adviseFerries(cancelled, [], FLEET, 111);
    assert.equal((out[0] as { aircraft: { name: string } }).aircraft.name, 'N101');
    // The second flight's own tail is already taken, so it falls back to type and position: N100, the other B738 at EGLL.
    assert.equal((out[1] as { aircraft: { name: string } }).aircraft.name, 'N100');
  });
});

describe('how the advice reads', () => {
  const [ferry, inPlace, nothing] = [
    adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], [flight('TST-014', 'A320', 'EGPH', 'EGCC')], FLEET, 111)[0]!,
    adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], [flight('TST-014', 'A320', 'EGKK', 'EGPH')], FLEET, 111)[0]!,
    adviseFerries([flight('TST-003', 'A320', 'EGKK', 'EGLL')], [], FLEET, 111)[0]!,
  ];

  it('says what aircraft has to be ferried, which flight it was for, where it is, and where and when it is needed next', () => {
    assert.equal(
      adviceLine(ferry),
      ['```diff', '- N200 (A320)', '```', '🛫 For TST-003, now at EGKK.', 'Next needed at EGPH: TST-014 (EGPH → EGCC), landing window 22 Dec 12:00 to 23 Dec 06:00 UTC.', '**Needs ferrying EGKK → EGPH.**'].join('\n'),
    );
  });

  it('says "no action required" beside an aircraft that is where it is needed next, and one nothing needs', () => {
    assert.equal(adviceLine(inPlace), '**N200** (A320) - no action required\n✅ For TST-003, now at EGKK.\nNext needed here: TST-014 (EGKK → EGPH), landing window 22 Dec 12:00 to 23 Dec 06:00 UTC.');
    assert.equal(adviceLine(nothing), '**N200** (A320) - no action required\n✅ For TST-003, now at EGKK.\nNo open flight needs one of its type after this.');
  });

  it('says what it could not tell, and why, and does not call that "no action required"', () => {
    const none = adviceLine({ kind: 'no-aircraft', flight: flight('TST-003', 'B738', 'EGPH', 'EGLL'), why: 'none-there' });
    assert.equal(none, "**TST-003**\nNo B738 is at EGPH now, so I can't tell which aircraft it was for.");
    assert.equal(adviceLine({ kind: 'no-aircraft', flight: flight('TST-003', null, 'EGPH', 'EGLL'), why: 'no-type' }), "**TST-003**\nThe schedule does not say what type of aircraft it needs, so I can't tell which aircraft it was for.");
    assert.doesNotMatch(none, /no action required/);
  });

  it('mentions the other aircraft there, and a window that has only one end', () => {
    const [a] = adviseFerries([flight('TST-003', 'B738', 'EGLL', 'EGKK')], [flight('TST-014', 'B738', 'EGPH', 'EGCC', null, at(23, 5, 59, 59))], FLEET, 111);
    assert.match(adviceLine(a!), /now at EGLL \(N101 is there too\)\.\nNext needed at EGPH: TST-014 \(EGPH → EGCC\), to land by 23 Dec 06:00 UTC\./);
  });

  it('puts only the tail number and type of an aircraft that has to be ferried in a red block, and what is said about it under the block as ordinary text', () => {
    for (const a of [inPlace, nothing, adviseFerries([flight('TST-003', 'B738', 'EGPH', 'EGLL')], [], FLEET, 111)[0]!]) assert.doesNotMatch(adviceLine(a), /```|^- /m);
    const lines = adviceLine(ferry).split('\n');
    assert.deepEqual(lines.slice(0, 3), ['```diff', '- N200 (A320)', '```'], 'a block of one line');
    for (const line of lines.slice(3)) assert.doesNotMatch(line, /^- |```/, 'the rest is not in the block');
    assert.match(lines.at(-1)!, /^\*\*Needs ferrying EGKK → EGPH\.\*\*$/);
  });

  it('shows an aircraft that has to be ferried as it is named, with nothing escaped, and nothing in it able to close the block', () => {
    const odd = plane(9, 'N_1*`x`', 'B738', 'EGLL');
    const [a] = adviseFerries([flight('TST-`9`', 'B738', 'EGLL', 'EGKK')], [flight('TST-014', 'B738', 'EGPH', 'EGCC')], [odd], 111);
    const text = adviceLine(a!);
    assert.ok(text.startsWith('```diff\n- N_1* x  (B738)\n```\n🛫 For TST-\\`9\\`, now at EGLL.'), text);
    assert.equal((text.match(/```/g) ?? []).length, 2, 'one block, opened and closed');
    assert.ok(!text.split('\n```')[0]!.includes('\\'), 'a block shows backslashes as they are, so none is added inside it');
  });

  it('names no more than a few of the other aircraft at the same airport, and keeps an entry short however long the names are', () => {
    const crowd = ['N1', 'N2', 'N3', 'N4', 'N5', 'N6'].map((n, i) => plane(10 + i, n, 'B738', 'EGLL'));
    const [many] = adviseFerries([flight('TST-003', 'B738', 'EGLL', 'EGKK')], [flight('TST-014', 'B738', 'EGPH', 'EGCC')], crowd, 111);
    assert.match(adviceLine(many!), /now at EGLL \(N2, N3, N4 and 2 more are there too\)/);
    const long = 'X'.repeat(80);
    for (const needs of [[{ ...flight(long, 'B738', 'EGPH', 'EGCC'), route: long }], []]) {
      const [roomy] = adviseFerries([{ ...flight(long, 'B738', 'EGLL', 'EGKK'), route: long }], needs, [plane(1, long, 'B738', 'EGLL')], 111);
      assert.ok(adviceLine(roomy!).length < 600, `${adviceLine(roomy!).length} characters`);
    }
  });
});

describe('the aircraft management can choose from, and what their choice means', () => {
  const [n200, n201] = [FLEET[2]!, FLEET[3]!];

  it('offers the airline\'s aircraft of the type, those at the flight\'s airport first, and not those leased out or with no known position', () => {
    const withAnother = [...FLEET, plane(7, 'N202', 'A320', 'EGCC')];
    assert.deepEqual(candidatesFor(flight('TST-003', 'A320', 'EGCC', 'EGLL'), withAnother, 111).map((a) => a.registration), ['N202', 'N200'], 'N201, an A20N, is a different aircraft');
    assert.deepEqual(candidatesFor(flight('TST-003', 'A320', 'EGKK', 'EGLL'), withAnother, 111).map((a) => a.registration), ['N200', 'N202']);
    assert.deepEqual(candidatesFor(flight('TST-003', 'B738', 'EGPH', 'EGLL'), FLEET, 111).map((a) => a.registration), ['N100', 'N101'], 'N300 is leased to another airline, N400 has no position');
  });

  it('offers every aircraft with a position when the schedule names no type, and no more than the most asked for', () => {
    assert.deepEqual(candidatesFor(flight('TST-003', null, 'EGKK', 'EGLL'), FLEET, 111).map((a) => a.registration), ['N200', 'N100', 'N101', 'N201']);
    assert.equal(candidatesFor(flight('TST-003', null, 'EGKK', 'EGLL'), FLEET, 111, 2).length, 2);
  });

  it('says the chosen aircraft has to be ferried when it is not where it is needed next, and marks it as management\'s word', () => {
    const a = adviseChosen(flight('TST-003', 'A320', 'EGPH', 'EGLL'), n200, [flight('TST-014', 'A320', 'EGPH', 'EGCC')], FLEET, 111, new Map());
    assert.deepEqual(a, { kind: 'ferry', flight: flight('TST-003', 'A320', 'EGPH', 'EGLL'), aircraft: { name: 'N200', type: 'A320', at: 'EGKK', serial: 3 }, others: [], next: flight('TST-014', 'A320', 'EGPH', 'EGCC'), confirmed: true });
  });

  it('says no ferry is needed when it is already where it is needed, and that there is nothing to do when no flight needs it', () => {
    const here = adviseChosen(flight('TST-003', 'A320', 'EGPH', 'EGLL'), n200, [flight('TST-014', 'A320', 'EGKK', 'EGPH')], FLEET, 111, new Map());
    assert.equal(here.kind, 'in-place');
    assert.equal(adviseChosen(flight('TST-003', 'A320', 'EGPH', 'EGLL'), n201, [], FLEET, 111, new Map()).kind, 'no-later-flight');
  });

  it('does not give the chosen aircraft a flight that another aircraft is already wanted for', () => {
    const needs = [flight('TST-014', 'A320', 'EGPH', 'EGCC', at(22, 6)), flight('TST-015', 'A320', 'EGBB', 'EGCC', at(22, 12))];
    const first = adviseChosen(flight('TST-003', 'A320', 'EGPH', 'EGLL'), n200, needs, FLEET, 111, new Map());
    assert.equal((first as { next: AdviceFlight }).next.code, 'TST-014');
    const n202 = plane(7, 'N202', 'A320', 'EGCC');
    const second = adviseChosen(flight('TST-004', 'A320', 'EGPH', 'EGLL'), n202, needs, [...FLEET, n202], 111, takenFlights([first], FLEET));
    assert.equal((second as { next: AdviceFlight }).next.code, 'TST-015');
  });

  it('counts only the flights an aircraft is wanted for as taken', () => {
    const f = flight('TST-014', 'A320', 'EGPH', 'EGCC');
    const advice: FerryAdvice[] = [
      { kind: 'ferry', flight: f, aircraft: { name: 'N1', type: 'A320', at: 'EGKK' }, others: [], next: f },
      { kind: 'no-later-flight', flight: f, aircraft: { name: 'N2', type: 'A320', at: 'EGKK' }, others: [] },
      { kind: 'not-used', flight: f },
    ];
    assert.deepEqual([...takenFlights(advice, [plane(1, 'N1', 'A320', 'EGKK'), plane(2, 'N2', 'A320', 'EGKK')]).keys()], ['TST-014']);
  });
});

describe('types a pilot may fly in place of one another are separate aircraft', () => {
  const max = plane(20, 'N600', 'B38M', 'LFPG');
  const plain = plane(21, 'N700', 'B738', 'EGLL');

  it('none is of a type that asks for another, while a freighter the schedule names apart still is', () => {
    assert.equal(fitsType('B38M', plain), false);
    assert.equal(fitsType('B738', max), false);
    assert.equal(fitsType('A320', plane(1, 'N1', 'A20N')), false);
    assert.equal(fitsType('A20N', plane(1, 'N1', 'A320')), false);
    assert.equal(fitsType('A333', plane(1, 'N1', 'A339')), false);
    assert.equal(fitsType('MD1F', plane(1, 'N1', 'MD11')), true);
  });

  it('does not count an A20N for an A320 flight, or offer it to management', () => {
    const neo = plane(22, 'N800', 'A20N', 'EGLL');
    const ceo = plane(23, 'N900', 'A320', 'LFPG');
    const lost = flight('TST-003', 'A320', 'EGLL', 'EGKK');
    assert.equal(adviseFerries([lost], [], [neo, ceo], 111)[0]!.kind, 'no-aircraft');
    assert.deepEqual(candidatesFor(lost, [neo, ceo], 111).map((a) => a.registration), ['N900']);
  });

  it('does not send one to a flight asking for the other, even when the airline has no aircraft of that type', () => {
    const [a] = adviseFerries([flight('TST-003', 'B738', 'EGLL', 'EGKK')], [flight('TST-014', 'B38M', 'EGPH', 'EGCC')], [plain], 111);
    assert.equal(a!.kind, 'no-later-flight');
  });

  it('does not count one waiting at an airport as there for a flight asking for the other', () => {
    const [a] = adviseFerries([flight('TST-003', 'B38M', 'LFPG', 'EGKK')], [flight('TST-014', 'B38M', 'EGLL', 'EGCC')], [plain, max], 111);
    assert.ok(a && a.kind === 'ferry', 'the B738 at EGLL does not cover it');
    assert.equal(a.aircraft.name, 'N600');
  });

  it('does not take or offer one for a cancelled flight of the other', () => {
    const lost = flight('TST-003', 'B38M', 'EGLL', 'EGKK');
    assert.equal(adviseFerries([lost], [], [plain, max], 111)[0]!.kind, 'no-aircraft');
    assert.deepEqual(candidatesFor(lost, [plain, max], 111).map((a) => a.registration), ['N600']);
  });
});

describe('flights that follow on from one another', () => {
  const leg = (code: string, aircraft: string, dep: string, arr: string, sequence: number): AdviceFlight => ({ ...flight(code, aircraft, dep, arr), sequence });
  const fleet = [plane(1, 'N100', 'B738', 'EGLL'), plane(2, 'N500', 'B38M', 'LFPG')];
  const outAndBack = [leg('TST-101', 'B738', 'EGLL', 'EDDF', 2), leg('TST-102', 'B738', 'EDDF', 'EGLL', 3)];

  it('lists the aircraft once for a cancelled flight out and its cancelled flight back, and asks nobody about the one back', () => {
    const out = adviseFerries(outAndBack, [leg('TST-201', 'B738', 'EGPH', 'EGCC', 1)], fleet, 111);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.kind, 'ferry');
    assert.deepEqual(out[0]!.rest?.map((f) => f.code), ['TST-102']);
    assert.match(adviceLine(out[0]!), /For TST-101 and TST-102, now at EGLL\./);
  });

  it('takes the flights in the order the sheet numbers them, not the order of their IDs', () => {
    const out = adviseFerries([leg('TST-102', 'B738', 'EDDF', 'EGLL', 3), leg('TST-103', 'B738', 'EGLL', 'EDDF', 2)], [], fleet, 111);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.flight.code, 'TST-103');
    assert.deepEqual(out[0]!.rest?.map((f) => f.code), ['TST-102']);
  });

  it('asks once about a run whose aircraft cannot be told', () => {
    const [a, ...more] = adviseFerries([leg('TST-101', 'B738', 'EGPH', 'EDDF', 1), leg('TST-102', 'B738', 'EDDF', 'EGPH', 2)], [], fleet, 111);
    assert.equal(more.length, 0);
    assert.equal(adviceLine(a!), "**TST-101 and TST-102**\nNo B738 is at EGPH now, so I can't tell which aircraft they were for.");
  });

  it('does not send an aircraft to an airport that an earlier flight brings one to', () => {
    // The B38M flies in from LFPG, then out to LEMD and back: none of those three needs the B738, which is wanted where it already is.
    const needs = [leg('TST-301', 'B38M', 'LFPG', 'EGKK', 1), leg('TST-302', 'B38M', 'EGKK', 'LEMD', 2), leg('TST-303', 'B38M', 'LEMD', 'EGKK', 3), leg('TST-401', 'B738', 'EGLL', 'EGCC', 4)];
    const [a] = adviseFerries(outAndBack, needs, fleet, 111);
    assert.ok(a && a.kind === 'in-place');
    assert.equal(a.next.code, 'TST-401');
  });

  it('sends one aircraft to the start of an out and back that nothing will be at, and none to its far end', () => {
    const cancelled = [leg('TST-101', 'B738', 'EGLL', 'EDDF', 1), leg('TST-103', 'B738', 'EGLL', 'EGPH', 2)];
    const needs = [leg('TST-302', 'B738', 'EGKK', 'LEMD', 3), leg('TST-303', 'B738', 'LEMD', 'EGKK', 4)];
    const out = adviseFerries(cancelled, needs, [plane(1, 'N100', 'B738', 'EGLL'), plane(2, 'N101', 'B738', 'EGLL')], 111);
    assert.deepEqual(out.map((e) => e.kind), ['ferry', 'no-later-flight']);
    assert.equal((out[0] as { next: AdviceFlight }).next.code, 'TST-302');
  });

  it('adds a flight to the entry an aircraft already has when management names it, and gives it no second ferry', () => {
    const lone = leg('TST-109', 'B738', 'EGPH', 'EGCC', 4);
    const needs = [leg('TST-302', 'B738', 'EGKK', 'LEMD', 5), leg('TST-303', 'B738', 'LEMD', 'EGKK', 6)];
    const ferries = adviseFerries([...outAndBack, lone], needs, fleet, 111).map((e) => (e.kind === 'no-aircraft' ? { ...e, asked: true as const } : e));
    assert.deepEqual(ferries.map((e) => e.kind), ['ferry', 'no-aircraft']);
    const report = { airline: 'Test', day: '2026-12-22', periodStart: 0, periodEnd: 1, completed: 0, profit: null, profitProblem: null, cancelled: [{ code: 'TST-101', route: 'EGLL → EDDF', reason: null }], ferries, ferriesProblem: null, performance: null, performanceProblem: null };
    const answered = answerReferral({ panelId: 1, channelId: 'c', messageId: 'm', postedAt: 0, report, fleet, needs, unasked: [] }, 1, 1, 111)!;
    assert.equal(answered.flight.code, 'TST-109');
    assert.deepEqual(answered.record.report.ferries!.map((e) => e.kind), ['ferry', 'joined']);
    const text = composeOperationsUpdate(answered.record.report).fields.map((f) => f.value).join('\n');
    assert.equal(text.match(/N100/g)?.length, 1, text);
    assert.equal(text.match(/Needs ferrying/g)?.length, 1, text);
    assert.match(text, /For TST-101, TST-102 and TST-109, now at EGLL\./);
    assert.match(text, /Confirmed by management\./);
  });
});

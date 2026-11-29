/** Whose flight a hard landing was: callsign, schedule and the airline's aircraft logbooks, and what the bot does with each answer. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { FlownFlight } from '../src/db/store.js';
import { callsignOf, parseFlightPage } from '../src/fshub/client.js';
import { compareProfits, type HeldFlight } from '../src/services/airlineProfits.js';
import type { SheetFlight } from '../src/services/contributions.js';
import { sameAircraft } from '../src/services/flightMatch.js';
import { HardLandings } from '../src/services/hardLanding.js';
import { evidenceFor, evidenceLines, LandingCheck, LOGBOOK_WAIT_MS, verdictOf, type Aboard } from '../src/services/landingCheck.js';
import { HOUR, makeHarness, sj, T0, USER_A, type Harness } from './helpers.js';

const PILOT = 1001;
const MANAGER = '999999999999999999';

describe('whose flight a landing was', () => {
  let h: Harness;
  let logbook: Map<number, string | null>;
  let reads: number;

  const panel = () => h.store.getPanel(h.panel.id)!;
  /** A landing two hours ago on the schedule's EGLL-EGKK, under the airline's callsign, unless said otherwise. */
  const flight = (over: Partial<FlownFlight> = {}): FlownFlight => ({
    flightId: 5000,
    pilotId: PILOT,
    pilotName: 'Alice Pilot',
    dep: 'EGLL',
    arr: 'EGKK',
    departedAt: T0 - 3 * HOUR,
    arrivedAt: T0 - 2 * HOUR,
    aircraftIcao: 'A320',
    aircraftName: 'Airbus A320',
    scheduleStatus: 'ON-TIME',
    landingRate: -452,
    callsign: 'TST123',
    ...over,
  });
  const check = (read = true) =>
    new LandingCheck(
      h.store,
      read
        ? async () => {
            reads++;
            return logbook;
          }
        : null,
    );
  const company = (type: string | null = 'A320'): Aboard => ({ kind: 'company', type });
  const verdict = (over: Partial<FlownFlight>, aboard: Aboard) => verdictOf(evidenceFor(h.store, panel(), flight(over), aboard, T0));

  beforeEach(async () => {
    h = await makeHarness();
    h.jobs.sync(h.panel.id, [
      sj('A', 'EGLL-EGKK', { aircraft: 'A320', availableFrom: T0 - 6 * HOUR, deadline: T0 + 6 * HOUR }),
      sj('M', 'KORD-KMIA', { aircraft: 'MD1F', availableFrom: T0 - 6 * HOUR, deadline: T0 + 6 * HOUR }),
    ]);
    logbook = new Map();
    reads = 0;
  });
  afterEach(() => h.close());

  describe('the three things looked at', () => {
    it("is the airline's when the callsign, the schedule and the airline's aircraft all say so", () => {
      assert.equal(verdict({}, company()), 'airline');
      assert.equal(verdict({}, company('A20N')), 'airline', 'a type FsHub counts as the one asked for');
      assert.equal(verdict({ dep: 'KORD', arr: 'KMIA' }, company('MD11')), 'airline', 'the schedule writes the freighter MD1F');
    });

    it("is the pilot's own when it has not the callsign, is not on the schedule at that time, and was in no aircraft of the airline's", () => {
      assert.equal(verdict({ callsign: 'BAW621', dep: 'LFPG', arr: 'LIRF' }, { kind: 'none' }), 'personal');
      assert.equal(verdict({ callsign: null, arrivedAt: T0 - 30 * HOUR }, { kind: 'none' }), 'personal', 'the same route by chance, at another time');
    });

    it('is a manager’s to decide when only some of it says so', () => {
      assert.equal(verdict({ callsign: 'UAL790' }, company()), 'unsure', 'an airline flight under another callsign');
      assert.equal(verdict({ callsign: null }, company()), 'unsure');
      assert.equal(verdict({ callsign: null }, { kind: 'none' }), 'unsure', 'on the schedule at that time, though in no aircraft of the airline’s');
      assert.equal(verdict({}, { kind: 'none' }), 'unsure');
      assert.equal(verdict({}, company('B744')), 'unsure', 'the schedule asks for another type');
      assert.equal(verdict({ dep: 'LFPG', arr: 'LIRF' }, company()), 'unsure', 'the callsign, but not a route of the schedule');
      assert.equal(verdict({ arrivedAt: T0 - 30 * HOUR }, company()), 'unsure', 'the callsign and the route, but outside the window');
      assert.equal(verdict({ callsign: 'BAW621', dep: 'LFPG', arr: 'LIRF' }, company()), 'unsure', 'in the airline’s aircraft');
    });

    it('goes by the callsign and the schedule when the logbooks cannot be read', () => {
      assert.equal(verdict({}, { kind: 'unread' }), 'airline');
      assert.equal(verdict({ callsign: 'UAL790' }, { kind: 'unread' }), 'unsure');
      assert.equal(verdict({ callsign: 'UAL790', dep: 'LFPG', arr: 'LIRF' }, { kind: 'unread' }), 'personal');
    });

    it('tells a manager what each of them said', () => {
      const lines = evidenceLines(evidenceFor(h.store, panel(), flight({ callsign: null, dep: 'KORD', arr: 'KMIA' }), company('B752'), T0));
      assert.match(lines[0]!, /^❌ Callsign: none was filed/);
      assert.match(lines[1]!, /^✅ Schedule: \*\*TST-\d+\*\* is this route at this time/);
      assert.match(lines[2]!, /^❌ Aircraft: flown in the airline's B752, but the schedule asks for MD1F/);
    });

    it('takes MD1F and MD11 for the same airframe', () => {
      assert.equal(sameAircraft('MD1F', 'MD11'), true);
    });
  });

  describe('looking at the logbooks', () => {
    it('judges a flight once, and gives the same answer after', async () => {
      logbook.set(5000, 'A320');
      const c = check();
      const first = await c.judge(panel(), flight(), T0);
      assert.equal(first.verdict, 'airline');
      assert.ok(first.evidence);
      logbook.clear();
      assert.deepEqual(await c.judge(panel(), flight(), T0), { verdict: 'airline', evidence: null });
      assert.equal(reads, 1);
    });

    it('waits for the logbook entry of a flight that has only just landed', async () => {
      const f = flight({ arrivedAt: T0 - 10 * 60_000 });
      const c = check();
      assert.equal((await c.judge(panel(), f, T0)).verdict, 'wait');
      assert.equal(h.store.getLandingCheck(h.panel.id, 5000), null, 'nothing is settled');
      logbook.set(5000, 'A320');
      assert.equal((await c.judge(panel(), f, T0 + LOGBOOK_WAIT_MS)).verdict, 'airline');
    });

    it('reads them once for the landings looked at together', async () => {
      const c = check();
      await Promise.all([c.judge(panel(), flight(), T0), c.judge(panel(), flight({ flightId: 5001 }), T0)]);
      assert.equal(reads, 1);
    });

    it('does without them when they cannot be read', async () => {
      const failing = new LandingCheck(h.store, async () => {
        throw new Error('Aeroconomy answered 500.');
      });
      assert.equal((await failing.judge(panel(), flight(), T0)).verdict, 'airline');
    });
  });

  describe('what the bot then does', () => {
    let sent: Array<{ to: string; content: string }>;
    const service = () =>
      new HardLandings(h.store, async (to, content) => (sent.push({ to, content }), true), {
        now: () => h.clock.now,
        managers: async () => [MANAGER],
        landingCheck: check(),
        csvFile: null,
      });
    const toPilot = () => sent.filter((m) => m.to === USER_A.discordId).map((m) => m.content);
    const toManager = () => sent.filter((m) => m.to === MANAGER).map((m) => m.content);

    beforeEach(() => {
      sent = [];
      h.store.setPilotId(USER_A.discordId, PILOT, T0);
    });

    describe('with safety pay on', () => {
      beforeEach(() => h.store.updatePanel(h.panel.id, { safetyPaySince: T0 - 24 * HOUR }));

      it("sends the notice and the report for one of the airline's flights, as before", async () => {
        logbook.set(5000, 'A320');
        await service().check(panel(), [flight()]);
        assert.equal(toPilot().length, 1);
        assert.match(toManager()[0]!, /Safety violation/);
      });

      it('sends the pilot nothing, and asks the managers once, when it cannot be sure', async () => {
        logbook.set(5000, 'A320');
        const s = service();
        const f = flight({ callsign: 'UAL790' });
        await s.check(panel(), [f]);
        await s.check(panel(), [f]);
        assert.deepEqual(toPilot(), []);
        assert.equal(toManager().length, 1);
        assert.match(toManager()[0]!, /Hard landing to check/);
        assert.match(toManager()[0]!, /❌ Callsign: \*\*UAL790\*\* is not the airline's/);
        assert.match(toManager()[0]!, /I haven't messaged the pilot or cut their pay\./);
        assert.equal(h.store.getSafetyLanding(h.panel.id, 5000), null, 'no penalty is on record');
        assert.deepEqual([...h.store.unsureLandings(h.panel.id)], [5000]);
      });

      it("does nothing about a flight of the pilot's own", async () => {
        await service().check(panel(), [flight({ callsign: 'BAW621', dep: 'LFPG', arr: 'LIRF' })]);
        assert.deepEqual(sent, []);
      });

      it('asks once even when two reads bring the same flight at the same moment', async () => {
        logbook.set(5000, 'A320');
        const s = service();
        const f = flight({ callsign: null });
        await Promise.all([s.check(panel(), [f]), s.check(panel(), [f])]);
        assert.equal(toManager().length, 1);
      });

      it('does not read the logbooks for a landing that was soft', async () => {
        await service().check(panel(), [flight({ landingRate: -120 })]);
        assert.equal(reads, 0);
        assert.deepEqual(sent, []);
      });
    });

    describe('with safety pay off', () => {
      const hard = { landingRate: -650 };

      it("sends the light-hearted remark only for one of the airline's flights", async () => {
        logbook.set(5000, 'A320');
        await service().check(panel(), [flight({ ...hard, flightId: 5002, callsign: 'BAW621', dep: 'LFPG', arr: 'LIRF' })]);
        assert.deepEqual(sent, []);
        await service().check(panel(), [flight(hard)]);
        assert.equal(toPilot().length, 1);
      });

      it('asks the managers about one it cannot be sure of, saying nothing of pay', async () => {
        logbook.set(5000, 'A320');
        await service().check(panel(), [flight({ ...hard, callsign: null })]);
        assert.deepEqual(toPilot(), []);
        assert.match(toManager()[0]!, /I haven't messaged the pilot\. If it was an airline flight, please take it up with them yourself\.$/);
      });

      it('looks at nothing for a pilot who has switched the remarks off', async () => {
        h.store.setNotice(USER_A.discordId, 'landing', false, T0);
        await service().check(panel(), [flight({ ...hard, callsign: null })]);
        assert.equal(reads, 0);
        assert.deepEqual(sent, []);
      });
    });
  });

  describe('the pay', () => {
    const DAY12 = Date.UTC(2026, 10, 12);
    const row: SheetFlight = { row: 3, route: 'EGLL → EGKK', sourceKey: 'k', flightNumber: null, day: DAY12, pilot: 'Alex', completed: true, profit: null, profitRaw: '', payRaw: '' };
    const logged = { entryId: 1, flightId: 5000, callsign: 'TST123', dep: 'EGLL', arr: 'EGKK', pilotId: PILOT, pilotName: 'Alex', profit: 50000, landedAt: DAY12 + HOUR, distanceNm: 100, aircraftType: 'A320' };
    const compare = (unsure: number[], rate: number) =>
      compareProfits([row], [logged], 'TST', new Map(), new Set(), {
        policy: { since: 0, shareTier1: 8, shareTier2: 5, lossTier1: 0, lossTier2: 0, defaults: { warn: 375, tier1: 400, tier2: 600 }, byAircraft: new Map() },
        landing: new Map([[5000, rate]]),
        unsure: new Set(unsure),
      });

    it('is left alone for a landing a manager was asked about, when it would have been cut', () => {
      const held = compare([5000], -452).held as HeldFlight[];
      assert.deepEqual(held.map((x) => x.reason), ['airline-flight-unsure']);
      assert.equal(compare([5000], -452).fills.length, 0);
    });

    it('is filled as usual when the landing cuts nothing, or nobody was asked', () => {
      assert.equal(compare([5000], -120).fills.length, 1);
      assert.equal(compare([], -452).fills.length, 1);
    });
  });

  it('reads the callsign of the flight plan, and nothing else', () => {
    assert.equal(callsignOf({ callsign: 'tst 123' }), 'TST123');
    assert.equal(callsignOf({ callsign: '' }), null);
    assert.equal(callsignOf(null), null);
    assert.equal(callsignOf({ callsign: 42 }), null);
    const page = parseFlightPage([{ id: 1, user: { id: 2 }, departure: { icao: 'EGLL' }, arrival: { icao: 'EGKK', time: '2026-11-12T10:00:00Z' }, plan: { callsign: 'TST9' } }]);
    assert.equal(page.flights[0]!.callsign, 'TST9');
  });
});

/** What an airline pays its pilot: a share of the profit (15%) and a minimum ($2,000), unless the server owner sets others. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { LogFlight } from '../src/aeroconomy/account.js';
import { previewText } from '../src/discord/profitUi.js';
import { compareProfits, planPay } from '../src/services/airlineProfits.js';
import { AirlineSettings } from '../src/services/airlineSettings.js';
import type { SheetFlight } from '../src/services/contributions.js';
import { payAmount } from '../src/services/payroll.js';
import { pilotPay } from '../src/services/pilotPay.js';
import { safetyNotice } from '../src/services/safetyPay.js';
import { penaltyMessage } from '../src/services/safetyReport.js';
import { HOUR, makeHarness, T0, type Harness } from './helpers.js';

const DAY12 = Date.UTC(2026, 10, 12);
const row: SheetFlight = { row: 3, route: 'EGLL → EGCC', sourceKey: 'k', flightNumber: null, day: DAY12, pilot: 'Alex', completed: true, profit: null, profitRaw: '', payRaw: '' };
const logged: LogFlight = { entryId: 1, flightId: 5000, callsign: 'TST123', dep: 'EGLL', arr: 'EGCC', pilotId: 7, pilotName: 'Alex', profit: 50000, landedAt: DAY12 + HOUR, distanceNm: 100 };

describe("the pilot's share of the profit", () => {
  it('is 15% unless the airline says otherwise', () => {
    assert.equal(pilotPay(50000, null)!.amount, 7500);
    assert.equal(pilotPay(50000, null, null, 20)!.amount, 10000);
    assert.equal(pilotPay(50001, null, null, 20)!.amount, 10001, 'rounded up');
    assert.equal(pilotPay(50000, null, null, 100)!.amount, 50000);
  });

  it('leaves the $2,000 minimum and the pay of a loss as they are', () => {
    assert.deepEqual(pilotPay(50000, null, null, 0), { amount: 2000, basis: 'minimum' });
    assert.equal(pilotPay(-10, 1502, null, 40)!.amount, 4000);
  });

  it('gives way to the share after a hard landing', () => {
    const cut = pilotPay(100000, null, { tier: 'tier1', share: 8, minimumLoss: 0 }, 20)!;
    assert.deepEqual([cut.amount, cut.safety!.normal], [8000, 20000]);
  });

  it('marks a pay plan only when it is not the usual 15%', () => {
    assert.equal('usualShare' in planPay(50000, row, 5000, 100, new Map()), false);
    assert.equal(planPay(50000, row, 5000, 100, new Map(), false, null, 22).usualShare, 22);
  });

  it('is what a profit fill pays and says', () => {
    const fills = compareProfits([row], [logged], 'TST', new Map(), new Set(), { policy: null, landing: new Map(), usualShare: 22 }).fills;
    assert.equal(fills[0]!.pay, 11000);
    const text = previewText('Test Air', fills);
    assert.match(text, /22% of the profit, rounded up/);
    assert.match(text, /pilot pay \$11,000 \(22% of the profit\)/);
    assert.doesNotMatch(text, /15%/);
  });

  it('is named in the report of a hard landing', () => {
    const report = { airline: 'Test Air', tier: 'tier1' as const, share: 8, limit: 400, aircraft: 'A320', rate: -452, landedAt: T0, pilotName: 'Alex', fshubId: 7, fshubUsername: null, flightNumber: null, dep: 'EGLL', arr: 'EGCC', flightId: 5000 };
    assert.match(penaltyMessage(report, true, null), /8% of the profit instead of 15%/);
    assert.match(penaltyMessage({ ...report, usualShare: 22 }, true, null), /8% of the profit instead of 22%/);
  });

  describe('the minimum pay', () => {
    it('is $2,000 unless the airline says otherwise, and is what a loss starts from', () => {
      assert.equal(pilotPay(100, null)!.amount, 2000);
      assert.deepEqual(pilotPay(100, null, null, 15, 500), { amount: 500, basis: 'minimum' });
      assert.deepEqual(pilotPay(100, null, null, 15, 0), { amount: 15, basis: 'share' }, 'no minimum at all');
      assert.equal(pilotPay(-10, 900, null, 15, 500)!.amount, 500);
      assert.equal(pilotPay(-10, 1502, null, 15, 500)!.amount, 2500, '$1,000 more for each further 500 nm, as before');
    });

    it('is what a hard landing takes its percentage from', () => {
      assert.equal(pilotPay(1000, null, { tier: 'tier1', share: 8, minimumLoss: 25 }, 15, 4000)!.amount, 3000);
    });

    it('is what a profit fill pays and says', () => {
      const small = { ...logged, profit: 100 };
      const fills = compareProfits([row], [small], 'TST', new Map(), new Set(), { policy: null, landing: new Map(), usualMinimum: 750 }).fills;
      assert.equal(fills[0]!.pay, 750);
      const text = previewText('Test Air', fills);
      assert.match(text, /\(at least \$750\), or for a flight that lost money \$750 plus/);
      assert.match(text, /pilot pay \$750 \(the \$750 minimum\)/);
    });

    it('is what a payment is raised to', () => {
      assert.equal(payAmount({ payRaw: '$34', profit: 225 }, null)!.cents, 200_000);
      assert.equal(payAmount({ payRaw: '$34', profit: 225 }, null, false, 500)!.cents, 50_000);
      assert.equal(payAmount({ payRaw: '$34', profit: 225 }, null, false, 0)!.cents, 3_400);
      assert.equal(payAmount({ payRaw: '$900', profit: -1 }, 1502, false, 500)!.cents, 250_000);
      assert.equal(payAmount({ payRaw: '$0', profit: 225 }, null, false, 500), null, 'no pay is due yet');
    });

    it('is named to the pilot after a hard landing', () => {
      const subject = { tier: 'tier1' as const, fpm: 452, route: 'EGLL → EGCC', airline: 'Test Air', minimumLoss: 0, share: 8, limits: { warn: 375, tier1: 400, tier2: 600 }, aircraft: null };
      assert.match(safetyNotice(subject), /\$2,000 minimum pay still applies/);
      assert.match(safetyNotice({ ...subject, minimumPay: 750 }), /\$750 minimum pay still applies/);
    });
  });

  describe('set on the settings page', () => {
    let h: Harness;
    const settings = () => new AirlineSettings({ store: h.store, profits: null, fshub: true, now: () => h.clock.now });
    const panel = () => h.store.getPanel(h.panel.id)!;
    beforeEach(async () => {
      h = await makeHarness();
    });
    afterEach(() => h.close());

    it('starts at 15 and can be set to any whole per cent', () => {
      assert.equal(settings().safety(h.panel.id).payShare, 15);
      for (const share of [0, 12, 100]) assert.equal(settings().setSafety(h.panel.id, { payShare: share }).payShare, share);
      assert.equal(panel().payShare, 100);
    });

    it('refuses anything else, and changes nothing', () => {
      for (const bad of [101, -1, 12.5, null]) assert.throws(() => settings().setSafety(h.panel.id, { payShare: bad as number }), /whole number of per cent/);
      assert.equal(panel().payShare, 15);
    });

    it('keeps the minimum pay too: $2,000, or whole dollars up to the most a payment can be', () => {
      assert.equal(settings().safety(h.panel.id).payMinimum, 2000);
      for (const least of [0, 750, 500_000]) assert.equal(settings().setSafety(h.panel.id, { payMinimum: least }).payMinimum, least);
      for (const bad of [-1, 500_001, 99.5, null]) assert.throws(() => settings().setSafety(h.panel.id, { payMinimum: bad as number }), /whole number of dollars/);
      assert.equal(panel().payMinimum, 500_000);
    });

    it('holds the shares after a hard landing to it', () => {
      h.store.updatePanel(h.panel.id, { safetyPaySince: T0, safetyShareTier1: 8, safetyShareTier2: 5 });
      settings().setSafety(h.panel.id, { payShare: 6 });
      const policy = h.store.safetyPolicy(panel())!;
      assert.deepEqual([policy.shareTier1, policy.shareTier2], [6, 5]);
      assert.equal(panel().safetyShareTier1, 8, 'what was typed is kept for when the usual share is raised again');
    });
  });
});

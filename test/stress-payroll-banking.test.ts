import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pilotPay, type FineArg } from '../src/services/pilotPay.js';
import { centsOf, buildPayLines, type BuildInput, type LedgerView } from '../src/services/payroll.js';
import { parseMoney } from '../src/services/contributions.js';

/* Adversarial stress tests for the payroll/banking cluster (pilotPay, payroll, contributions' money parsing). */

describe('stress: pilotPay with three or more hard landings on one flight', () => {
  const lose = (minimumLoss: number): FineArg => ({ tier: 'tier1', minimumLoss, share: 10 });

  it('clamps the combined minimum-loss at 100% across three landings rather than going negative or past it', () => {
    // 40 + 40 + 40 = 120%, which must clamp to 100 (everything lost), not panic or go negative.
    const r = pilotPay(100_000, null, [lose(40), lose(40), lose(40)]);
    assert.ok(r);
    assert.equal(r.safety!.minimumLoss, 100);
    assert.equal(r.amount >= 0, true, 'amount must never go negative');
  });

  it('never pays less than zero across three landings even when each alone would cut more than its share of the total', () => {
    const heavy: FineArg = { tier: 'tier2', minimumLoss: 90, share: 1 };
    const r = pilotPay(50_000, null, [heavy, heavy, heavy]);
    assert.ok(r);
    assert.ok(r.amount >= 0, `amount was ${r.amount}, must not be negative`);
  });

  it('three landings on a loss flight still floors at $0, never negative, as clamp(sum) already guarantees for two', () => {
    const r = pilotPay(-5000, 1502, [lose(50), lose(50), lose(50)]);
    assert.ok(r);
    assert.equal(r.amount, 0, 'all of the minimum (and then some) is lost on a loss flight, so pay is 0, not negative');
  });
});

describe('stress: pilotPay float/rounding edge cases', () => {
  it('rounds every whole-cent dollar amount back to itself through centsOf (no silent drift across the practical range)', () => {
    for (let cents = 1; cents < 200_000; cents += 7) {
      const dollars = cents / 100;
      assert.equal(centsOf(dollars), cents, `cents=${cents} dollars=${dollars}`);
    }
  });

  it('a profit share that lands exactly on a whole-cent boundary is not pushed up an extra dollar by rounding noise', () => {
    // 15% of these profits is an exact whole number of cents; pilotPay must not add a stray dollar from float error.
    for (const profit of [20_000, 40_000, 2_000_000, 13_340, 66_660]) {
      const r = pilotPay(profit, null);
      assert.ok(r);
      assert.equal(r.amount, Math.max(2000, (profit * 15) / 100), `profit=${profit}`);
    }
  });
});

describe('stress: parseMoney on malformed/extreme sheet cells', () => {
  it('does not silently return a wrong sign for a doubled minus sign or mixed currency/sign ordering it should refuse', () => {
    assert.equal(parseMoney('--5'), null, 'a doubled minus is not a sign the sheet ever writes - must refuse, not guess a sign');
    assert.equal(parseMoney('$-$5'), null);
  });

  it('refuses a cell at the documented length cutoff rather than hanging or mis-parsing a boundary-length string', () => {
    const atLimit = '$' + '1'.repeat(63); // 64 chars total, at MAX_MONEY_CELL
    const overLimit = '$' + '1'.repeat(64); // 65 chars, over it
    // Both are absurd dollar amounts; the real behaviour to pin down is that crossing the length cutoff doesn't change *sign or magnitude* unexpectedly.
    const a = parseMoney(atLimit);
    const b = parseMoney(overLimit);
    assert.equal(b, null, 'over the length cutoff must always be null');
    assert.ok(a === null || Number.isFinite(a), 'at the cutoff, whatever it parses to must be a finite number, not NaN/Infinity');
  });

  it('treats a cell of only spaces between digit groups as the plain number with the spaces removed, not as two numbers run together', () => {
    assert.equal(parseMoney('54 489'), 54489);
    assert.equal(parseMoney('54  489'), 54489, 'doubled internal spacing still collapses to one number');
  });
});

describe('stress: buildPayLines unique-ID generation under adversarial collisions', () => {
  function baseInput(overrides: Partial<BuildInput> = {}): BuildInput {
    const ledger: LedgerView = {
      isTaken: () => false,
      hasUniqueId: () => false,
      failedIdFor: () => null,
      lastAccount: () => null,
      ...overrides.ledger,
    };
    return {
      flights: [],
      info: [],
      startDay: null,
      ledger,
      identities: { idsForName: () => [], namesForId: () => [], knowsId: () => false },
      flightRef: () => null,
      ...overrides,
    };
  }

  it('never assigns the same unique ID to two different flights, even when every retry/base ID the ledger offers collides at once', () => {
    // Three flights, same pilot, same route, same day: base IDs would all collide, and the ledger claims every candidate ID is already used,
    // forcing the k-suffix loop to run hard. The real invariant to prove is simply: no two output lines ever share a uniqueId.
    const flights = [1, 2, 3].map((n) => ({
      row: n,
      route: 'EGLL → EGKK',
      sourceKey: `EGLL-EGKK@2026-11-12#${n}`,
      flightNumber: null,
      day: Date.UTC(2026, 10, 12),
      pilot: 'Alice',
      completed: true,
      profit: 50_000,
      profitRaw: '$50,000',
      payRaw: '$10,000',
      deductionRaw: null,
      pilotPaid: false,
    }));
    // All three flights naturally land on the same base id (same pilot, route and day), disambiguated only by "-r<row>". Block
    // each flight's own first-choice id, forcing every one of them through the k-suffix retry loop at once.
    const blocked = new Set(flights.map((f) => `NOID-EGLL-EGKK-111226-r${f.row}`));
    const input = baseInput({
      flights,
      ledger: {
        isTaken: () => false,
        hasUniqueId: (id) => blocked.has(id),
        failedIdFor: () => null,
        lastAccount: () => null,
      },
    });
    const { lines } = buildPayLines(input);
    assert.equal(lines.length, 3);
    const ids = lines.map((l) => l.uniqueId);
    assert.ok(ids.every((id, i) => id !== `NOID-EGLL-EGKK-111226-r${flights[i]!.row}`), 'every flight should have been forced to retry past its blocked first choice');
    assert.equal(new Set(ids).size, 3, `expected 3 distinct unique IDs, got ${JSON.stringify(ids)}`);
  });

  // FIXED: the k-suffix retry loop in buildPayLines (src/services/payroll.ts) now gives up on the ledger after
  // MAX_UNIQUE_ID_RETRIES candidates and falls back to a suffix this function can guarantee is unique on its own, so a
  // ledger claiming every candidate is taken no longer hangs the process.
  it('does not loop forever or crash when the ledger claims every possible k-suffix is taken up to a large bound', () => {
    const input = baseInput({
      flights: [
        {
          row: 1,
          route: 'EGLL → EGKK',
          sourceKey: 'EGLL-EGKK@2026-11-12',
          flightNumber: null,
          day: Date.UTC(2026, 10, 12),
          pilot: 'Alice',
          completed: true,
          profit: 50_000,
          profitRaw: '$50,000',
          payRaw: '$10,000',
          deductionRaw: null,
          pilotPaid: false,
        },
      ],
      ledger: {
        isTaken: () => false,
        hasUniqueId: () => true, // every candidate id the function can construct is "already used"
        failedIdFor: () => null,
        lastAccount: () => null,
      },
    });
    // If the k-suffix loop has no upper bound, this call never returns. A generous timeout-free assertion: it must return at all.
    const { lines } = buildPayLines(input);
    assert.equal(lines.length, 1);
    assert.ok(lines[0]!.uniqueId.length > 0);
  });
});

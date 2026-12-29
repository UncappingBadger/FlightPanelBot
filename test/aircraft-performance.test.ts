import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { envelopeFor } from '../src/services/aircraftPerformance.js';
import { speedFor } from '../src/services/aircraftSpeeds.js';

describe('aircraft performance envelopes', () => {
  it('gives a type the table knows its own ceiling and cruise band, lower-case or upper, with or without spaces', () => {
    for (const t of ['A320', 'a320', ' A320 ']) {
      const e = envelopeFor(t);
      assert.equal(e.known, true);
      assert.equal(e.ceilingFt, 39_000);
      assert.deepEqual([e.cruiseMinKt, e.cruiseMaxKt], [420, 470]);
      assert.equal(e.typicalCruiseKt, 445);
    }
  });

  it("never claims a ceiling above the type's own certified figure", () => {
    // A spot check across the table: no entry's ceiling is some suspiciously round, unsourced number above 45,000 ft (today's
    // highest-cruising common airliner, the 747), and every ceiling is a multiple of 1,000 ft as the table promises.
    for (const t of ['A320', 'A321', 'A333', 'A359', 'B738', 'B744', 'B77W', 'B788', 'E190', 'CRJ9']) {
      const e = envelopeFor(t);
      assert.ok(e.ceilingFt <= 45_000, `${t}'s ceiling ${e.ceilingFt} looks too high`);
      assert.equal(e.ceilingFt % 1000, 0);
    }
  });

  it("gives a widebody a faster cruise band than a narrowbody's, and a regional jet a slower one than either", () => {
    const narrowbody = envelopeFor('A320');
    const widebody = envelopeFor('B77W');
    const regional = envelopeFor('E190');
    assert.ok(regional.typicalCruiseKt < narrowbody.typicalCruiseKt, 'regional vs narrowbody');
    assert.ok(narrowbody.typicalCruiseKt < widebody.typicalCruiseKt, 'narrowbody vs widebody');
  });

  it('falls back to the broad class (aircraftSpeeds.ts) for a type the precise table has no figures for, known but wider', () => {
    // DC10 is a widebody in aircraftSpeeds.ts but has no entry of its own in the precise table.
    const cls = speedFor('DC10');
    const e = envelopeFor('DC10');
    assert.equal(e.known, false);
    assert.equal(e.typicalCruiseKt, cls.kt);
    assert.ok(e.cruiseMinKt < cls.kt && e.cruiseMaxKt > cls.kt, 'the fallback band straddles the class speed');
    assert.equal(e.ceilingFt, 37_000, 'a safe, ordinary cruise altitude when there is no ceiling figure of its own');
  });

  it('gives the MD-11 its own ceiling and cruise band, not the widebody fallback', () => {
    const e = envelopeFor('MD11');
    assert.equal(e.known, true);
    assert.equal(e.ceilingFt, 43_000);
    assert.deepEqual([e.cruiseMinKt, e.cruiseMaxKt], [465, 510]);
  });

  it('still returns a usable envelope for a type nobody has heard of, as "a typical airliner"', () => {
    const e = envelopeFor('ZZZZ');
    assert.equal(e.known, false);
    assert.ok(e.cruiseMinKt > 0 && e.cruiseMaxKt > e.cruiseMinKt);
    assert.ok(e.ceilingFt > 0);
  });

  it('treats a missing or blank type the same as an unknown one, rather than throwing', () => {
    for (const bad of [null, undefined, '', '   ']) assert.doesNotThrow(() => envelopeFor(bad));
  });
});

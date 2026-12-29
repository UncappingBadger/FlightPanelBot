import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SimbriefFix, SimbriefOfp } from '../src/simbrief/client.js';
import { bearingDeg, matchesLeg, remainingWind, tailwindComponent } from '../src/services/simbriefWind.js';

describe('great-circle bearing between two points', () => {
  it('is 0 due north, 90 due east, 180 due south, 270 due west', () => {
    assert.equal(Math.round(bearingDeg(0, 0, 1, 0)), 0);
    assert.equal(Math.round(bearingDeg(0, 0, 0, 1)), 90);
    assert.equal(Math.round(bearingDeg(0, 0, -1, 0)), 180);
    assert.equal(Math.round(bearingDeg(0, 0, 0, -1)), 270);
  });
});

describe('the tailwind component of a wind on a track', () => {
  it('is the full speed, negative, for a wind dead on the nose', () => {
    assert.equal(Math.round(tailwindComponent(0, 0, 20)), -20, 'heading north, wind from the north');
    assert.equal(Math.round(tailwindComponent(90, 90, 20)), -20, 'heading east, wind from the east');
  });

  it('is the full speed, positive, for a wind dead from behind', () => {
    assert.equal(Math.round(tailwindComponent(0, 180, 20)), 20);
  });

  it('is about zero for a pure crosswind', () => {
    assert.ok(Math.abs(tailwindComponent(0, 90, 20)) < 1e-9);
  });
});

describe('matching an OFP to the leg actually being flown', () => {
  const ofp = (over: Partial<SimbriefOfp> = {}): SimbriefOfp => ({ originIcao: 'EGLL', originLatDeg: 51, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: null, fixes: [], ...over });

  it('matches dep/arr, case-insensitively', () => {
    assert.equal(matchesLeg(ofp(), 'egll', 'egkk'), true);
    assert.equal(matchesLeg(ofp(), 'EGLL', 'EGKK'), true);
  });

  it('refuses a plan filed for a different route', () => {
    assert.equal(matchesLeg(ofp(), 'EGLL', 'EGCC'), false);
    assert.equal(matchesLeg(ofp(), 'EGCC', 'EGKK'), false);
  });
});

/* ------------------------------------------------------------------ remainingWind */

const fix = (over: Partial<SimbriefFix> = {}): SimbriefFix => ({ ident: 'FIX', latDeg: 0, lonDeg: 0, legNm: 100, winds: [{ altitudeFt: 35000, dirDeg: 0, speedKt: 0 }], ...over });

describe('the forecast wind for whatever of the route is still ahead', () => {
  it('distance-weights each remaining leg\'s own component, stopping once the distance-to-go is covered', () => {
    // origin (0,0) -> fix1 (1,0), a 100nm leg heading due north with a 20kt tailwind (wind from the south).
    // fix1 (1,0) -> fix2/destination (2,0), another 100nm leg due north, now with a 10kt headwind (wind from the north).
    // 150nm to go: all of the second leg (100nm, -10kt) plus half of the first (50nm, +20kt) -> (100*-10 + 50*20)/150 = 0.
    const ofp: SimbriefOfp = {
      originIcao: 'EGLL', originLatDeg: 0, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: null,
      fixes: [
        fix({ ident: 'FIX1', latDeg: 1, lonDeg: 0, legNm: 100, winds: [{ altitudeFt: 35000, dirDeg: 180, speedKt: 20 }] }),
        fix({ ident: 'EGKK', latDeg: 2, lonDeg: 0, legNm: 100, winds: [{ altitudeFt: 35000, dirDeg: 0, speedKt: 10 }] }),
      ],
    };
    const r = remainingWind(ofp, 150, 35000)!;
    assert.equal(Math.round(r.tailwindKt * 1000) / 1000, 0);
    assert.equal(r.coveredNm, 150);
  });

  it('picks the wind level closest to the given altitude', () => {
    const ofp: SimbriefOfp = {
      originIcao: 'EGLL', originLatDeg: 0, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: null,
      fixes: [fix({ latDeg: 1, lonDeg: 0, legNm: 100, winds: [{ altitudeFt: 10000, dirDeg: 180, speedKt: 99 }, { altitudeFt: 35000, dirDeg: 180, speedKt: 20 }] })],
    };
    const r = remainingWind(ofp, 100, 36000)!;
    assert.equal(r.tailwindKt, 20, 'the 35,000ft level is far closer to 36,000ft than the 10,000ft one');
  });

  it('skips a leg with no wind data, neither its distance nor its wind counting toward the average', () => {
    const ofp: SimbriefOfp = {
      originIcao: 'EGLL', originLatDeg: 0, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: null,
      fixes: [fix({ latDeg: 1, lonDeg: 0, legNm: 100, winds: [] }), fix({ ident: 'EGKK', latDeg: 2, lonDeg: 0, legNm: 100, winds: [{ altitudeFt: 35000, dirDeg: 180, speedKt: 20 }] })],
    };
    const r = remainingWind(ofp, 200, 35000)!;
    assert.equal(r.tailwindKt, 20, 'only the leg with wind data counts');
    assert.equal(r.coveredNm, 100, 'the leg with no wind data does not count toward how much was covered either');
  });

  it('uses the origin\'s own position for the very first leg\'s bearing', () => {
    const ofp: SimbriefOfp = {
      originIcao: 'EGLL', originLatDeg: 0, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: null,
      fixes: [fix({ latDeg: 1, lonDeg: 0, legNm: 50, winds: [{ altitudeFt: 35000, dirDeg: 180, speedKt: 20 }] })],
    };
    assert.equal(remainingWind(ofp, 50, 35000)!.tailwindKt, 20, 'heading north (origin to the only fix) with wind from the south is a tailwind');
  });

  it('is null for an empty navlog, a non-positive distance-to-go, or when nothing it would use has wind data', () => {
    const empty: SimbriefOfp = { originIcao: 'EGLL', originLatDeg: 0, originLonDeg: 0, destinationIcao: 'EGKK', flightNumber: null, fixes: [] };
    assert.equal(remainingWind(empty, 100, 35000), null);
    const withFixes: SimbriefOfp = { ...empty, fixes: [fix()] };
    assert.equal(remainingWind(withFixes, 0, 35000), null);
    assert.equal(remainingWind(withFixes, -10, 35000), null);
    const noWind: SimbriefOfp = { ...empty, fixes: [fix({ winds: [] })] };
    assert.equal(remainingWind(noWind, 100, 35000), null);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { FlownFlight } from '../src/db/store.js';
import { divertChains, type Hop } from '../src/services/divert.js';
import { divertChain } from '../src/services/flightMatch.js';
import { HOUR, T0 } from './helpers.js';

/* Everything below is made up. The pilots, airlines and flights are not real. */

let next = 100;
const fl = (dep: string, arr: string, at: number, over: Partial<FlownFlight> = {}): FlownFlight => ({
  flightId: ++next,
  pilotId: 1001,
  pilotName: 'Alice Pilot',
  dep,
  arr,
  departedAt: T0 + (at - 2) * HOUR,
  arrivedAt: T0 + at * HOUR,
  aircraftIcao: 'A359',
  aircraftName: 'Airbus A350-900',
  scheduleStatus: null,
  ...over,
});
const route = (chain: FlownFlight[] | null) => (chain ? chain.map((f) => `${f.dep}-${f.arr}`).join(' ') : null);

describe('stress: divertChains with a clock that cannot tell two landings apart', () => {
  it('BUG(?): two hops that land at the exact same millisecond are never joined, even though every other rule for a divert is met', () => {
    // FsHub timestamps flights to the second (or coarser); two legs of a genuine divert chain landing in the same tick is not far-fetched,
    // especially for a short diversion hop. divert.ts's `extend` requires `h.landedAt < first.landedAt` (strict), so a tie can never chain.
    const sameTick = T0 + 3 * HOUR;
    const first = fl('KORD', 'RJTT', 3, { arrivedAt: sameTick, departedAt: sameTick - 2 * HOUR });
    const second = fl('RJTT', 'VHHH', 3, { arrivedAt: sameTick, departedAt: sameTick }); // takes off the instant the first lands - same tick
    const chain = divertChain([first, second], 'KORD', 'VHHH');
    // What a human reading the two rows would call a diversion is not found:
    assert.equal(chain, null, 'documents the gap: a tie on landedAt defeats the chain even though dep/arr/order/aircraft all line up');
  });

  it('is found as soon as the second hop lands even one millisecond later', () => {
    const sameTick = T0 + 3 * HOUR;
    const first = fl('KORD', 'RJTT', 3, { arrivedAt: sameTick, departedAt: sameTick - 2 * HOUR });
    const second = fl('RJTT', 'VHHH', 3, { arrivedAt: sameTick + 1, departedAt: sameTick });
    assert.equal(route(divertChain([first, second], 'KORD', 'VHHH')), 'KORD-RJTT RJTT-VHHH', 'one extra millisecond is all it takes - confirms the strict `<` is exactly where the gap is');
  });
});

describe('stress: divertChains with joins()/ends() callbacks that throw or disagree with each other', () => {
  it('propagates an exception from `joins` rather than silently dropping the chain', () => {
    const boom = () => {
      throw new Error('boom');
    };
    assert.throws(() => divertChains([fl('KORD', 'RJTT', 3), fl('RJTT', 'VHHH', 9)], (f) => ({ id: f.flightId, dep: f.dep, arr: f.arr, landedAt: f.arrivedAt, tookOffAt: f.departedAt }) as Hop, 'KORD', 'VHHH', boom), /boom/, 'documented for the caller: a throwing joins() is not caught internally, so any caller must be ready for it');
  });

  it('never calls `ends` on a candidate whose own arr is not the schedule\'s destination, so ends() cannot accidentally veto an unrelated flight', () => {
    const seen: number[] = [];
    const ends = (f: FlownFlight) => {
      seen.push(f.flightId);
      return true;
    };
    const a = fl('KORD', 'RJTT', 3);
    const b = fl('RJTT', 'VHHH', 9); // the only flight that actually lands at VHHH
    const c = fl('VHHH', 'NZAA', 20); // lands somewhere else entirely - should never be offered to ends()
    divertChains([a, b, c], (f) => ({ id: f.flightId, dep: f.dep, arr: f.arr, landedAt: f.arrivedAt, tookOffAt: f.departedAt }), 'KORD', 'VHHH', () => true, ends);
    assert.deepEqual(seen, [b.flightId], 'confirmed fine: ends() is only ever asked about a flight that actually lands at the destination');
  });
});

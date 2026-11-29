/** A PC's clock put back must not stop the bot: Discord's waits are let go, and the bot's own pauses are not stretched. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REST } from 'discord.js';
import { watchClock } from '../src/discord/clockWatch.js';
import { HourlySlot } from '../src/services/hourlySlot.js';
import { since } from '../src/util/clock.js';

test('a stamp from the future counts as long ago; ordinary drift does not', () => {
  assert.equal(since(1_000, 4_000), 3_000);
  assert.equal(since(10_000, 8_000), -2_000);
  assert.equal(since(7_200_000, 0), Number.POSITIVE_INFINITY);
});

test("the Discord library still has the rate-limit state the clock watch resets (a library update that renames it is caught here)", () => {
  const rest = new REST();
  for (const key of ['globalReset', 'globalRemaining', 'globalDelay', 'handlers'] as const) assert.ok(key in rest, key);
  assert.equal(typeof rest.options.globalRequestsPerSecond, 'number');
  rest.clearHashSweeper();
  rest.clearHandlerSweeper();
});

test('a clock put back lets go of the waits; a clock that only moves on does not', async () => {
  const rest = new REST();
  let t = 10_000_000;
  const said: string[] = [];
  const stop = watchClock(rest, { info: () => undefined, warn: (m: string) => said.push(m), error: () => undefined, debug: () => undefined }, () => t, 5);
  const wait = () => new Promise((r) => setTimeout(r, 25));
  try {
    rest.globalReset = t + 7_200_000;
    rest.globalRemaining = 0;
    t += 60_000;
    await wait();
    assert.equal(rest.globalRemaining, 0, 'moving forward changes nothing');
    t -= 7_200_000;
    await wait();
    assert.ok(rest.globalRemaining > 0);
    assert.equal(rest.globalReset, -1);
    assert.equal(said.length, 1);
  } finally {
    stop();
    rest.clearHashSweeper();
    rest.clearHandlerSweeper();
  }
});

test('the hourly checks are due again when the clock was put back', () => {
  const slot = new HourlySlot(10);
  const now = Date.UTC(2026, 10, 28, 12, 30);
  assert.equal(slot.due(now - 60_000, now), false);
  assert.equal(slot.due(now + 3 * 3_600_000, now), true);
  assert.equal(slot.due(now + 60_000, now), false, 'a little drift is not a correction');
});

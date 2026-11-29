import type { REST } from 'discord.js';
import type { Logger } from '../util/log.js';

/** A clock set back by more than this is a correction, not drift. */
const JUMP_MS = 10_000;
const LOOK_EVERY_MS = 1_000;

/**
 * The Discord library keeps "wait until" times by the PC's clock. If the clock is put back (a correction after Windows starts, another
 * operating system on the same PC), it would hold every request for as long as the clock was out: the bot shows as online and says nothing,
 * for hours. When that happens its waits are forgotten and it starts afresh; Discord itself still says so if it really must wait.
 */
export function forgetRateLimits(rest: REST): void {
  rest.globalReset = -1;
  rest.globalRemaining = Math.max(1, rest.options.globalRequestsPerSecond);
  rest.globalDelay = null;
  rest.handlers.clear();
}

/** Watch for the clock being put back, and let go of Discord's waits when it is. Returns what stops the watching. */
export function watchClock(rest: REST, log: Logger, now: () => number = Date.now, every = LOOK_EVERY_MS): () => void {
  let seen = now();
  const timer = setInterval(() => {
    const at = now();
    if (at < seen - JUMP_MS) {
      log.warn(`This PC's clock was put back by about ${Math.round((seen - at) / 1000)} seconds. Starting Discord's rate limits afresh so that nothing waits for the old time.`);
      forgetRateLimits(rest);
    }
    seen = at;
  }, every);
  timer.unref?.();
  return () => clearInterval(timer);
}

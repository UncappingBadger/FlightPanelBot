import { since } from '../util/clock.js';
import type { Logger } from '../util/log.js';

/**
 * Discord lets the same bot be connected twice (a second PC, a second copy of the program). Both are then sent every press and message, and the
 * one that answers a press second is told it was already answered. That is the only sign either copy gets, so it is watched for and said out loud.
 */

/** How long such an answer is remembered. */
const WINDOW_MS = 30 * 60_000;
/** One alone can be the bot's own request, sent again after Discord was slow to confirm it: this many make it another copy. */
const ENOUGH = 3;

export const SECOND_COPY_WARNING =
  'This bot also seems to be running somewhere else with the same bot token (another PC, or a second copy of this program): pilots can get two replies, or wrong ones. Close every copy but one.';

export class SecondCopyWatch {
  private seen: number[] = [];
  private warned = false;

  constructor(
    private readonly now: () => number,
    private readonly log: Logger,
    private readonly changed: () => void = () => undefined,
  ) {}

  /** Discord said a press had already been answered. */
  answeredElsewhere(): void {
    const now = this.now();
    this.seen = [...this.seen.filter((at) => since(at, now) < WINDOW_MS), now].slice(-ENOUGH);
    const warning = this.warning() !== null;
    if (warning && !this.warned) {
      this.log.warn(SECOND_COPY_WARNING);
      this.changed();
    }
    this.warned = warning;
  }

  warning(): string | null {
    const now = this.now();
    return this.seen.filter((at) => since(at, now) < WINDOW_MS).length >= ENOUGH ? SECOND_COPY_WARNING : null;
  }
}

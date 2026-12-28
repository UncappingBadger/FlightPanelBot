import { appNow } from '../util/clock.js';

/** One thing the bot keeps an eye on, as the Status page last saw it. */
export interface HealthEntry {
  /** When real scheduled work was last actually done, or it last failed, or it was switched off. Never looked at yet, or looked at every
   *  pass but never with anything due so far: null. Shown as "X ago" on the Status page; a pass that finds nothing due never touches this,
   *  so it is not to be used to tell a healthy, merely idle check apart from one the scheduler has stopped reaching (see `seenAt`). */
  at: number | null;
  /** Whether the last real outcome succeeded. Never looked at yet, or switched off for this install: null. A pass that finds nothing due
   *  leaves this exactly as it was, good or bad, since it proves neither that whatever failed before is fixed nor that it still is. */
  ok: boolean | null;
  /** Why it failed, or why it is off, in words safe to show; null when it succeeded or has never been looked at. */
  detail: string | null;
  /** The word the Status page shows for this when it is off ('OFF' for a plain switch, 'NOT CONFIGURED' for one that still
   *  needs real setup); null the rest of the time, including "never looked at". */
  offLabel: string | null;
  /** The last time the scheduler reached this at all - whether anything was due or not, and whether it succeeded or failed. This is what
   *  "late" is judged against, never `at`: a check that is only ever due once a day, or that nobody has used yet, is reached every pass
   *  regardless and so stays current here, while one the scheduler has truly stopped reaching (stuck on an earlier step, say) falls behind.
   *  Null before the first time it is ever reached. */
  seenAt: number | null;
}

/**
 * What the Status page shows: when each scheduled check last ran, and whether it succeeded, and the same for each
 * outside connection the bot depends on (Aeroconomy, FsHub, Google Sheets). Kept only in memory - it starts empty
 * each time the bot starts, which is right: "never looked at yet" is the true answer until the first look.
 */
export class HealthLog {
  private readonly entries = new Map<string, HealthEntry>();
  /** True until the bot's own start-up test of every outside connection (services/bitTest.ts) has finished once. */
  private bitDone = false;

  constructor(private readonly now: () => number = appNow) {}

  mark(id: string, ok: boolean, detail: string | null = null): void {
    const at = this.now();
    this.entries.set(id, { at, ok, detail: ok ? null : detail, offLabel: null, seenAt: at });
  }

  /**
   * The scheduler reached `id` and found nothing due this pass: there is no fresh outcome to `mark`, but it is not stuck either, so only
   * `seenAt` moves. A past failure (or "never looked at") is left exactly as it was - this alone never turns a check OK or off.
   */
  seen(id: string): void {
    const existing = this.entries.get(id) ?? { at: null, ok: null, detail: null, offLabel: null, seenAt: null };
    this.entries.set(id, { ...existing, seenAt: this.now() });
  }

  /**
   * Not a failure: this install has not set up `id` (or has switched it off), so it was never tried. `label` is the exact
   * word the Status page shows ('OFF' for a plain on/off switch, 'NOT CONFIGURED' for one that needs real setup, such as
   * a token or a key); `why` is the reason, shown on hover.
   */
  off(id: string, label: string, why: string): void {
    const at = this.now();
    this.entries.set(id, { at, ok: null, detail: why, offLabel: label, seenAt: at });
  }

  get(id: string): HealthEntry {
    return this.entries.get(id) ?? { at: null, ok: null, detail: null, offLabel: null, seenAt: null };
  }

  /** Every id marked so far, for the Status page: ids never marked are simply absent, and read as "never checked". */
  all(): Record<string, HealthEntry> {
    return Object.fromEntries(this.entries);
  }

  /** True until `bitFinished` is called; always true again after a restart, since a fresh `HealthLog` is made each time the bot starts. */
  bitInProgress(): boolean {
    return !this.bitDone;
  }

  /** The start-up test (services/bitTest.ts) has finished, however it went: the Status page can stop saying it is running. */
  bitFinished(): void {
    this.bitDone = true;
  }
}

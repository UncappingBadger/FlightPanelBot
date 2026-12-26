import { appNow } from '../util/clock.js';

/** One thing the bot keeps an eye on, as the Status page last saw it. */
export interface HealthEntry {
  /** When it was last looked at (a check) or last tried (a connection), or marked off. Never looked at yet: null. */
  at: number | null;
  /** Whether that look succeeded. Never looked at yet, or switched off for this install: null. */
  ok: boolean | null;
  /** Why it failed, or why it is off, in words safe to show; null when it succeeded or has never been looked at. */
  detail: string | null;
  /** The word the Status page shows for this when it is off ('OFF' for a plain switch, 'NOT CONFIGURED' for one that still
   *  needs real setup); null the rest of the time, including "never looked at". */
  offLabel: string | null;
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
    this.entries.set(id, { at: this.now(), ok, detail: ok ? null : detail, offLabel: null });
  }

  /**
   * Not a failure: this install has not set up `id` (or has switched it off), so it was never tried. `label` is the exact
   * word the Status page shows ('OFF' for a plain on/off switch, 'NOT CONFIGURED' for one that needs real setup, such as
   * a token or a key); `why` is the reason, shown on hover.
   */
  off(id: string, label: string, why: string): void {
    this.entries.set(id, { at: this.now(), ok: null, detail: why, offLabel: label });
  }

  get(id: string): HealthEntry {
    return this.entries.get(id) ?? { at: null, ok: null, detail: null, offLabel: null };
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

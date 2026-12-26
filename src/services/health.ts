import { appNow } from '../util/clock.js';

/** One thing the bot keeps an eye on, as the Status page last saw it. */
export interface HealthEntry {
  /** When it was last looked at (a check) or last tried (a connection). Never looked at yet: null. */
  at: number | null;
  /** Whether that look succeeded. Never looked at yet: null. */
  ok: boolean | null;
  /** Why it failed, in words safe to show; null when it succeeded or has never been looked at. */
  detail: string | null;
}

/**
 * What the Status page shows: when each scheduled check last ran, and whether it succeeded, and the same for each
 * outside connection the bot depends on (Aeroconomy, FsHub, Google Sheets). Kept only in memory - it starts empty
 * each time the bot starts, which is right: "never looked at yet" is the true answer until the first look.
 */
export class HealthLog {
  private readonly entries = new Map<string, HealthEntry>();

  constructor(private readonly now: () => number = appNow) {}

  mark(id: string, ok: boolean, detail: string | null = null): void {
    this.entries.set(id, { at: this.now(), ok, detail: ok ? null : detail });
  }

  get(id: string): HealthEntry {
    return this.entries.get(id) ?? { at: null, ok: null, detail: null };
  }

  /** Every id marked so far, for the Status page: ids never marked are simply absent, and read as "never checked". */
  all(): Record<string, HealthEntry> {
    return Object.fromEntries(this.entries);
  }
}

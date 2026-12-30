import { since } from './clock.js';

/**
 * Whether a failed delivery to someone, keyed by any string (a job+recipient pair, say), is still within its own
 * back-off window - so a flaky DM is retried a little later rather than hammered every poll. Shared by the several
 * "DM once, retry after a failure" checks (departureWarnings.ts, flightAdvisor.ts, airframeMonitor.ts) that used to
 * each keep their own `Map<string, number>` and `since(...) < retryAfterMs` check.
 */
export class RetryGate {
  private readonly failedAt = new Map<string, number>();

  constructor(private readonly retryAfterMs: number) {}

  /** True when `key` has no recent failure recorded, or its back-off window has elapsed. */
  ready(key: string, now: number): boolean {
    const failed = this.failedAt.get(key);
    return failed === undefined || since(failed, now) >= this.retryAfterMs;
  }

  fail(key: string, now: number): void {
    this.failedAt.set(key, now);
  }

  clear(key: string): void {
    this.failedAt.delete(key);
  }
}

import type { HealthLog } from './health.js';

/** What `runBit` needs to try each outside connection once. */
export interface BitTestDeps {
  health: HealthLog;
  /** Aeroconomy's public API: no account is needed, so this is always tried. */
  aeroconomy: { completedContracts(): Promise<unknown> };
  /** FsHub's own API, with the bot's token; null when none is saved. */
  fshub: { account(): Promise<unknown> } | null;
  /** FsHub's public live feed: no token is needed, so this is always tried. */
  liveFeed: { onlinePilotIds(): Promise<unknown> };
  /** Gets a fresh Google access token; null when no service-account key is saved. */
  googleToken: (() => Promise<unknown>) | null;
  /** True once some panel can actually use Google Sheets write-back (a sheet linked, write-back switched on). */
  sheetsInUse: () => boolean;
}

/**
 * The bot's own built-in test of everything outside it depends on, run once each time it starts (bot.ts, once
 * Discord is ready): so the Status page has a real answer for every connection the moment the host opens it,
 * instead of "not tried yet" for however long it takes the first scheduled job to get around to it. A connection
 * this install has not set up is never tried, and is marked off rather than failed (`HealthLog.off`).
 *
 * Aeroconomy and FsHub's live feed need no account, so they are always tried. FsHub's own API and Google Sheets
 * write-back are only tried when this install has what each needs; otherwise they are marked off at once.
 */
export async function runBit(deps: BitTestDeps): Promise<void> {
  const { health } = deps;
  await Promise.allSettled([
    deps.aeroconomy.completedContracts(),
    deps.fshub ? deps.fshub.account() : Promise.resolve(health.off('conn-fshub', 'NOT CONFIGURED', 'No FsHub token is saved.')),
    deps.liveFeed.onlinePilotIds(),
    (async () => {
      if (!deps.googleToken) {
        health.off('conn-sheets', 'NOT CONFIGURED', 'No Google key is saved.');
        return;
      }
      if (!deps.sheetsInUse()) {
        health.off('conn-sheets', 'OFF', 'No panel has a sheet linked with write-back switched on.');
        return;
      }
      try {
        await deps.googleToken();
        health.mark('conn-sheets', true);
      } catch (e) {
        health.mark('conn-sheets', false, e instanceof Error ? e.message : String(e));
      }
    })(),
  ]);
  health.bitFinished();
}

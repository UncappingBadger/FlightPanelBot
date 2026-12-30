import type { Store } from '../db/store.js';
import type { Logger } from '../util/log.js';
import type { SendDm } from './departureWarnings.js';

const KV_SENT = 'simbrief_reminder.sent';

const REMINDER_TEXT =
  "👋 You don't have a SimBrief pilot ID on file with this bot yet. Adding one lets it read your own filed flight plan and " +
  'weather for the leg you fly - used by the preflight checklist and the early/late landing advisory. Press **My details** ' +
  "🪪 on any of this airline's panels and add it; your SimBrief pilot ID is under **Your SimBrief Data** on SimBrief's " +
  "Account Settings page. It's optional, but worth doing if you file with SimBrief.";

export interface SimbriefReminderDeps {
  store: Pick<Store, 'listPilotIdsMissingSimbrief' | 'getKv' | 'setKv'>;
  send: SendDm;
  logger?: Logger;
}

/**
 * Once ever, not on every restart (a `kv` flag marks it done - the same bookkeeping-table idiom services/doris.ts's own
 * daily state uses): DMs every pilot already on file with no SimBrief pilot ID saved, so existing pilots catch up with
 * what the pilot details form now asks new ones for. A pilot the DM fails to reach (DMs closed, left every server) is
 * not retried later - this is a one-time nudge the first time this feature runs, not a guaranteed delivery. Returns how
 * many were actually sent; 0 both when nobody was missing one and when it had already run before.
 */
export async function sendSimbriefReminders(d: SimbriefReminderDeps): Promise<number> {
  if (d.store.getKv(KV_SENT) !== null) return 0;
  // Marked done before the DMs go out, not after: a restart while this very loop is still sending (many pilots on file, or a
  // slow DM round-trip) must not see the flag still unset and start a second, duplicate round of the same one-time nudge.
  d.store.setKv(KV_SENT, '0');
  let sent = 0;
  for (const discordId of d.store.listPilotIdsMissingSimbrief()) {
    try {
      if (await d.send(discordId, REMINDER_TEXT)) sent++;
    } catch (e) {
      d.logger?.debug(`[simbriefReminder] could not DM ${discordId}`, e);
    }
  }
  d.store.setKv(KV_SENT, String(sent));
  return sent;
}

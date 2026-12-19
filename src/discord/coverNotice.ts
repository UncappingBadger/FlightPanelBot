import type { Panel, Store } from '../db/store.js';
import type { Logger } from '../util/log.js';
import { noPings } from './ui.js';
import { taskChannels } from './taskChannels.js';
import { actionNotice } from './acknowledge.js';
import type { NoticeClient } from './payrollUi.js';

/** What is added when the notice goes to the server's owner in a direct message, because no channel is set up for it. */
const OWNER_HINT = "\n_You are sent this because no channel is set up for it. On the settings page, under **Who can do what**, give the owner and admins entry a channel, or tick **Be told when a pilot gives up a flight** for a role._";

/** The channels set up to be told when a pilot gives up one of this airline's flights, with the roles to ping in each. */
export function coverChannels(store: Store, panel: Panel): Map<string, string[]> {
  return taskChannels(store, panel, 'cover');
}

/**
 * Tell an airline's managers that a pilot gave up a flight: post in each channel set up for it, pinging its role, or else send the server's owner a
 * direct message, so it is never lost. True if anybody was told.
 */
export async function tellCoverTeam(store: Store, client: NoticeClient, log: Logger, panel: Panel, text: string): Promise<boolean> {
  let told = false;
  for (const [channelId, roles] of coverChannels(store, panel)) {
    try {
      const channel = (await client.channels.fetch(channelId)) as { send(p: unknown): Promise<unknown> } | null;
      if (!channel) continue;
      const ping = roles.map((r) => `<@&${r}>`).join(' ');
      // Somebody has to find a pilot for it: the notice stays until a manager acknowledges it.
      await channel.send({ ...actionNotice(ping ? `${ping}\n${text}` : text, 'cover', panel.id), allowedMentions: { parse: [], roles } });
      told = true;
    } catch (e) {
      log.warn(`Could not tell the managers of ${panel.airlineName} that a pilot gave up a flight (channel ${channelId})`, e);
    }
  }
  if (told) return true;
  try {
    const guild = await client.guilds.fetch(panel.guildId);
    const owner = await client.users.fetch(guild.ownerId);
    await owner.send({ content: `${text}${OWNER_HINT}`, allowedMentions: noPings });
    return true;
  } catch (e) {
    log.warn(`Nobody of ${panel.airlineName} could be told that a pilot gave up a flight`, e);
    return false;
  }
}

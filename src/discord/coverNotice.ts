import type { Panel, Store } from '../db/store.js';
import type { Logger } from '../util/log.js';
import { noPings } from './ui.js';
import { rolesFor } from './roleAccess.js';
import { actionNotice } from './acknowledge.js';
import type { NoticeClient } from './payrollUi.js';

/** What is added when the notice goes to the server's owner in a direct message, because no channel is set up for it. */
const OWNER_HINT = "\n_You are sent this because no channel is set up for it. On the settings page, under **Who can do what**, give the owner and admins entry a channel, or tick **Be told when a pilot gives up a flight** for a role._";

/**
 * The channels set up to be told when a pilot gives up one of this airline's flights, with the roles to ping in each: the channel of every role
 * ticked for it on this airline, or, where no role is, the channel of the server's owner and admins (which covers every task).
 */
export function coverChannels(store: Store, panel: Panel): Map<string, string[]> {
  const channels = new Map<string, string[]>();
  for (const a of store.listRoleAccess(panel.guildId)) {
    if (!a.channelId || !a.tasks.includes('cover') || !a.panelIds.includes(panel.id)) continue;
    const roles = channels.get(a.channelId) ?? [];
    if (a.roleId !== null) roles.push(a.roleId);
    channels.set(a.channelId, roles);
  }
  // Where a role is asked, the owner's own channel is not asked as well.
  if (rolesFor(store, panel.guildId, 'cover', panel.id).length > 0) for (const [id, roles] of channels) if (roles.length === 0) channels.delete(id);
  return channels;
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

import type { Panel, Store } from '../db/store.js';
import type { ServicePost } from '../services/serviceWatch.js';
import type { Logger } from '../util/log.js';
import { actionNotice } from './acknowledge.js';
import { discordErrorCode, isMissingAccess, isUnknownMessage } from './errors.js';
import type { NoticeClient } from './payrollUi.js';
import { taskChannels } from './taskChannels.js';

/** The channels set up to be told that one of this airline's aircraft needs servicing, with the roles to ping in each. */
export function serviceChannels(store: Store, panel: Panel): Map<string, string[]> {
  return taskChannels(store, panel, 'service');
}

/**
 * Post a warning that an aircraft needs servicing in each channel set up for it, pinging its role. It is a notice somebody has to act on (book the
 * check or the work), so it carries an Acknowledge button and stays until a manager presses it (discord/acknowledge.ts) or the aircraft is serviced.
 * Returns where it landed; nothing when it reached nobody.
 */
export async function postServiceNotice(store: Store, client: NoticeClient, log: Logger, panel: Panel, text: string): Promise<ServicePost[]> {
  const posts: ServicePost[] = [];
  for (const [channelId, roles] of serviceChannels(store, panel)) {
    try {
      const channel = (await client.channels.fetch(channelId)) as { send(p: unknown): Promise<unknown> } | null;
      if (!channel) continue;
      const ping = roles.map((r) => `<@&${r}>`).join(' ');
      const message = (await channel.send({ ...actionNotice(ping ? `${ping}\n${text}` : text, 'service', panel.id), allowedMentions: { parse: [], roles } })) as { id?: unknown } | null | undefined;
      if (typeof message?.id === 'string' && message.id) posts.push({ channelId, messageId: message.id });
    } catch (e) {
      log.warn(`Could not tell the managers of ${panel.airlineName} that an aircraft needs servicing (channel ${channelId})`, e);
    }
  }
  return posts;
}

/** Take a warning down. One already deleted (by an Acknowledge, or by hand), or in a channel that is gone or closed to the bot, is nothing to retry. */
export async function removeServiceNotice(client: Pick<NoticeClient, 'channels'>, post: ServicePost): Promise<void> {
  try {
    const channel = (await client.channels.fetch(post.channelId)) as { messages?: { delete(id: string): Promise<unknown> } } | null;
    await channel?.messages?.delete(post.messageId);
  } catch (e) {
    if (isUnknownMessage(e) || isMissingAccess(e) || discordErrorCode(e) === 10003) return;
    throw e;
  }
}

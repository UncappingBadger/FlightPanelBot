import type { Panel } from '../db/store.js';
import type { Logger } from '../util/log.js';
import { noPings } from './ui.js';
import { actionNotice } from './acknowledge.js';
import type { NoticeClient } from './payrollUi.js';

/** What is added when the notice goes to the server's owner in a direct message, because Doris has no channel here to post it alongside her own lines. */
const OWNER_HINT = "\n_You are sent this because there is no channel here for Doris, the flight attendant, to post it in._";

/**
 * Tell an airline's managers that a pilot gave up a flight: posted alongside Doris's own daily lines (services/doris.ts), pinging the pilot who
 * gave it up and, if the flight had one, its backup pilot - no role is pinged. Falls back to a direct message to the server's owner, so it is
 * never lost, when Doris has no channel in this server (or it cannot be posted to). True if anybody was told.
 */
export async function tellCoverTeam(client: NoticeClient, log: Logger, panel: Panel, dorisChannelId: string | null, text: string, pingIds: readonly string[]): Promise<boolean> {
  if (dorisChannelId) {
    try {
      const channel = (await client.channels.fetch(dorisChannelId)) as { send(p: unknown): Promise<unknown>; guildId?: string } | null;
      if (channel && channel.guildId === panel.guildId) {
        await channel.send({ ...actionNotice(text, 'cover', panel.id), allowedMentions: { users: [...pingIds] } });
        return true;
      }
    } catch (e) {
      log.warn(`Could not tell ${panel.airlineName}'s managers, alongside Doris, that a pilot gave up a flight`, e);
    }
  }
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

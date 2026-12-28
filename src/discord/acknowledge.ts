/**
 * A notice in a managers' channel that asks them to do something is not tidied away by itself. It carries an Acknowledge button: pressing it
 * writes down who did and what the notice said (services/ackLog.ts), and takes the message down.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type Client } from 'discord.js';
import { utcStamp } from '../services/ackLog.js';
import { truncate } from '../util/format.js';
import type { ComponentHandler } from './context.js';
import { isUnknownMessage } from './errors.js';
import { mayDo, standingOfInteraction } from './roleAccess.js';
import { noPings } from './ui.js';

/** What a notice is about, which is also the task a person needs to acknowledge it. */
const TASKS = { cover: 'Be told when a pilot gives up a flight', service: 'Be told when an aircraft needs servicing', pay: 'Pay pilots', ferry: 'Manage ferry flights' } as const;
export type AckTask = keyof typeof TASKS;

export const ACK_NOTE = '-# Press **Acknowledge** once this has been dealt with. It removes the message and records who pressed it.';

/** The words and the button of a notice that waits to be acknowledged. */
export function actionNotice(content: string, task: AckTask, panelId: number): { content: string; components: ActionRowBuilder<ButtonBuilder>[] } {
  return {
    content: `${truncate(content, 1990 - ACK_NOTE.length)}\n${ACK_NOTE}`,
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(`ack:${task}:${panelId}`).setLabel('Acknowledge').setStyle(ButtonStyle.Primary))],
  };
}

/** A notice as it reads in a file: without the pings and the formatting, with names for mentions and real times for Discord's own. */
async function inWords(client: Client, content: string, ownerId: string | null): Promise<string> {
  let text = content
    .replace(ACK_NOTE, '')
    .replace(/<@&\d+>/g, '')
    .replace(/<t:(\d+)(?::[a-zA-Z])?>/g, (_, seconds: string) => utcStamp(Number(seconds) * 1000))
    .replace(/\*\*/g, '')
    .trim();
  // With no role to ping, a pay notice starts by pinging the server's owner: that is not part of what it says.
  if (ownerId && text.startsWith(`<@${ownerId}>`)) text = text.slice(`<@${ownerId}>`.length).trim();
  for (const id of new Set([...text.matchAll(/<@!?(\d+)>/g)].map((m) => m[1] as string))) {
    const name = await client.users.fetch(id).then(
      (u) => `@${u.username} (${id})`,
      () => `Discord user ${id}`,
    );
    text = text.replace(new RegExp(`<@!?${id}>`, 'g'), () => name);
  }
  return text;
}

/** Messages whose acknowledgement is being, or has been, dealt with: a second person pressing at the same moment adds nothing. */
const taken = new Set<string>();

export const ackHandler: ComponentHandler = {
  prefix: 'ack',
  async handle(ctx, interaction) {
    if (!interaction.isButton() || !interaction.guildId) return;
    const [, task, raw] = interaction.customId.split(':');
    const refuse = async (content: string) => void (await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: noPings }));
    if (!task || !Object.hasOwn(TASKS, task)) return refuse('That button is out of date. Nothing was done.');
    const found = ctx.store.getPanel(Number(raw));
    const panel = found && found.guildId === interaction.guildId ? found : null;
    if (!mayDo(ctx.store, interaction.guildId, standingOfInteraction(interaction), task as AckTask, panel?.id)) {
      return refuse(`Only the server's owner and admins, and roles ticked for **${TASKS[task as AckTask]}** on this airline, can acknowledge this. Nothing was done.`);
    }
    await interaction.deferUpdate();
    const { message, user } = interaction;
    if (taken.has(message.id)) return;
    taken.add(message.id);
    // Taken out again however this ends, so a notice dealt with (or one still open for a retry) never lingers in memory forever.
    try {
      try {
        const what = await inWords(interaction.client, message.content, interaction.guild?.ownerId ?? null);
        const shown = (interaction.member as { displayName?: string } | null)?.displayName ?? user.globalName ?? user.username;
        ctx.ackLog?.add({ at: ctx.now(), by: `${shown} (@${user.username}, ${user.id})`, airline: panel?.airlineName ?? 'a panel since removed', postedAt: message.createdTimestamp ?? null, what });
      } catch (e) {
        ctx.log.warn('Could not write to the acknowledgement log, so the notice stays', e);
        await interaction.followUp({ content: "⚠️ I couldn't write that down, so the message stays. Press **Acknowledge** again in a moment.", flags: MessageFlags.Ephemeral, allowedMentions: noPings });
        return;
      }
      ctx.log.info(`A notice of ${panel?.airlineName ?? 'a removed panel'} was acknowledged by @${user.username} (${user.id}); the acknowledgements log has what it said`);
      try {
        await interaction.deleteReply();
      } catch (e) {
        if (isUnknownMessage(e)) return;
        throw e;
      }
    } finally {
      taken.delete(message.id);
    }
  },
};

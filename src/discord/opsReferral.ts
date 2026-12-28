/**
 * When the Operations Update cannot tell which aircraft a cancelled flight was for, it asks management here: a message in the channels of the people who may
 * cancel flights, with a drop-down of the airline's aircraft of that type (and "No aircraft was used"). Their answer changes the Operations Update post to say it.
 * What the post needs for that is kept by services/operationsReferral.ts.
 */
import { ActionRowBuilder, MessageFlags, StringSelectMenuBuilder, type Client } from 'discord.js';
import type { Panel, Store } from '../db/store.js';
import type { FerryAdvice } from '../services/ferryAdvice.js';
import { answerReferral, loadPostRecord, savePostRecord, type PostRecord, type Referral } from '../services/operationsReferral.js';
import { OPS_SECTIONS } from '../services/operationsSettings.js';
import { composeOperationsUpdate } from '../services/operationsUpdate.js';
import { plainText, truncate } from '../util/format.js';
import type { Logger } from '../util/log.js';
import type { ComponentHandler } from './context.js';
import { discordErrorCode, isUnknownMessage } from './errors.js';
import { rememberNotice } from './managerNotices.js';
import { embedOf } from './notifier.js';
import { mayDo, standingOfInteraction } from './roleAccess.js';
import { taskChannels } from './taskChannels.js';
import { noPings } from './ui.js';

/** Whoever may cancel a flight may say which aircraft it was. */
const TASK = 'cancel-flight';
const TASK_LABEL = 'Cancel flight';

/** Whether there is anywhere to ask: a channel set up for the people who cancel this airline's flights (or the owner's). */
export function canAskManagers(store: Store, panel: Panel): boolean {
  return taskChannels(store, panel, TASK).size > 0;
}

/** The question as it is put in a channel. */
export function questionFor(q: Referral): { content: (ping: string) => string; menu: StringSelectMenuBuilder } {
  const flights = [q.flight, ...(q.rest ?? [])];
  const one = flights.length === 1;
  const type = q.flight.aircraft ? plainText(truncate(q.flight.aircraft, 24)) : '';
  const named = flights.slice(0, 4).map((f) => `**${plainText(truncate(f.code, 24))}** (${plainText(truncate(f.route, 40))}${one && type ? `, ${type}` : ''})`);
  const what = one ? (named[0] as string) : `${named.join(' and ')}${flights.length > named.length ? ` and ${flights.length - named.length} more` : ''}${type ? `, ${type},` : ''}`;
  const why = q.reason ? ` (${plainText(truncate(q.reason, 100))})` : '';
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`opsq:${q.postMessageId}:${q.index}`)
    .setPlaceholder('Choose the aircraft')
    .addOptions([
      ...q.options.map((a) => ({
        label: truncate(`${a.registration ?? `#${a.serial}`}${a.type ? ` (${a.type})` : ''} - at ${a.airport ?? 'unknown'}`, 100),
        value: String(a.serial),
      })),
      { label: 'No aircraft was used', description: 'Nothing needs to be moved', value: 'none' },
    ]);
  return {
    menu,
    content: (ping) => truncate(`${ping ? `${ping}\n` : ''}${what} ${one ? 'was' : 'were'} cancelled${why}. I can't tell which aircraft ${one ? 'it was' : 'they were'} for, so I need a decision from management: which aircraft was it?\n-# Your answer goes into the airline's Operations Update.`, 1990),
  };
}

/** Put a question in each channel set up for it, pinging its roles. True once it has reached somebody. */
export async function askManagers(store: Store, client: { channels: { fetch(id: string): Promise<unknown> } }, log: Logger, panel: Panel, q: Referral): Promise<boolean> {
  const { menu, content } = questionFor(q);
  let sent = false;
  for (const [channelId, roles] of taskChannels(store, panel, TASK)) {
    try {
      const channel = (await client.channels.fetch(channelId)) as { send(p: unknown): Promise<unknown> } | null;
      if (!channel) continue;
      const ping = roles.map((r) => `<@&${r}>`).join(' ');
      await channel.send({ content: content(ping), components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)], allowedMentions: { parse: [], roles } });
      sent = true;
    } catch (e) {
      log.warn(`Could not ask the managers of ${panel.airlineName} which aircraft ${q.flight.code} was for (channel ${channelId})`, e);
    }
  }
  return sent;
}

/** What management's answer comes to, in a few words. */
function summary(a: FerryAdvice): string {
  if (a.kind === 'not-used') return 'no aircraft was used';
  if (a.kind === 'joined') return 'added to an aircraft already listed';
  if (a.kind === 'no-aircraft') return 'not answered';
  const plane = `${plainText(a.aircraft.name)}${a.aircraft.type ? ` (${plainText(a.aircraft.type)})` : ''}`;
  return a.kind === 'ferry' ? `${plane} needs ferrying ${plainText(a.aircraft.at)} → ${plainText(a.next.dep)}` : `${plane} needs nothing doing`;
}

/**
 * Change each Operations Update post that shows the aircraft to say what the record says. `gone` when none of them exists any more (the managers' report is taken
 * down after a day); `failed` for a hiccup worth another try. The main report comes first in the list: once one post says it, a managers' copy that can't be
 * changed does not stop the answer being recorded.
 */
async function editPosts(client: Client, record: PostRecord): Promise<'ok' | 'gone' | 'failed'> {
  // A record from an older version is of its one post, which showed everything.
  const posts = record.posts ?? [{ channelId: record.channelId, messageId: record.messageId, view: 'main' as const, parts: OPS_SECTIONS.map((s) => s.id) }];
  let changed = false;
  let hiccup = false;
  for (const p of posts) {
    try {
      const channel = (await client.channels.fetch(p.channelId)) as { messages?: { fetch(id: string): Promise<{ edit(m: unknown): Promise<unknown> }> } } | null;
      const post = await channel?.messages?.fetch(p.messageId);
      if (!post) continue;
      await post.edit({ embeds: [embedOf(composeOperationsUpdate(record.report, new Set(p.parts), p.view))], allowedMentions: noPings });
      changed = true;
    } catch (e) {
      // Kept, not returned at once: a hiccup on one post (a managers' copy, say) must not stop the rest of the list being tried too.
      if (!isUnknownMessage(e) && discordErrorCode(e) !== 10003) hiccup = true;
    }
  }
  if (changed) return 'ok';
  return hiccup ? 'failed' : 'gone';
}

/** Posts with an answer being recorded: one at a time, so two answers given at the same moment do not undo each other. */
const answering = new Set<string>();

export const opsHandler: ComponentHandler = {
  prefix: 'opsq',
  async handle(ctx, interaction) {
    if (!interaction.isStringSelectMenu() || !interaction.guildId) return;
    const [, postId, rawIndex] = interaction.customId.split(':');
    const refuse = async (content: string) => void (await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: noPings }));
    const record = postId ? loadPostRecord(ctx.store, postId) : null;
    const found = record ? ctx.store.getPanel(record.panelId) : null;
    const panel = found && found.guildId === interaction.guildId ? found : null;
    if (!record || !panel) return refuse('That question is out of date. Nothing was changed.');
    if (!mayDo(ctx.store, interaction.guildId, standingOfInteraction(interaction), TASK, panel.id)) {
      return refuse(`Only the server's owner and admins, and roles ticked for **${TASK_LABEL}** on this airline, can answer this. Nothing was changed.`);
    }
    const index = Number(rawIndex);
    const picked = interaction.values[0] ?? '';
    const choice = picked === 'none' ? 'none' : Number(picked);
    const key = String(postId);
    if (answering.has(key)) return refuse('An answer for that update is being recorded right now. Choose again in a moment.');
    answering.add(key);
    try {
      const result = Number.isInteger(index) && (choice === 'none' || Number.isInteger(choice)) ? answerReferral(record, index, choice, panel.fshubAirlineId) : null;
      if (!result) return refuse('This has already been answered, or that choice is out of date. Nothing was changed.');
      await interaction.deferUpdate();
      const edited = await editPosts(interaction.client, result.record);
      if (edited === 'failed') {
        ctx.log.warn(`Could not change the Operations Update of ${panel.airlineName} to say which aircraft ${result.flight.code} was for`);
        await interaction.followUp({ content: "⚠️ I couldn't change the Operations Update just now, so nothing was recorded. Choose again in a moment.", flags: MessageFlags.Ephemeral, allowedMentions: noPings });
        return;
      }
      // (A question that went out while the post was being changed stays marked as sent.)
      const unasked = (loadPostRecord(ctx.store, record.messageId) ?? result.record).unasked.filter((i) => i !== index);
      savePostRecord(ctx.store, { ...result.record, unasked });
      const user = interaction.user;
      const shown = (interaction.member as { displayName?: string } | null)?.displayName ?? user.globalName ?? user.username;
      ctx.log.info(`@${user.username} (${user.id}) said which aircraft ${result.flight.code} was for: ${summary(result.advice)}`);
      await interaction.editReply({
        content: `✅ **${plainText(result.flight.code)}**: ${summary(result.advice)}. Answered by ${plainText(shown)}.${edited === 'gone' ? ' (The Operations Update post has been deleted, so there was nothing to change.)' : ' The Operations Update now says so.'}`,
        components: [],
        allowedMentions: noPings,
      });
      // The question has done its work: it is tidied away with the rest of the channel's news.
      rememberNotice(ctx.store, interaction.channelId, interaction.message, ctx.now());
    } finally {
      answering.delete(key);
    }
  },
};

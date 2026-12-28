import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, type AttachmentBuilder, type ButtonInteraction, type EmbedBuilder, type MessageActionRowComponentBuilder } from 'discord.js';
import type { JobView, Panel } from '../db/store.js';
import { confirmationsFor } from '../services/flightMatch.js';
import type { BotContext, ComponentInteraction } from './context.js';
import { UserError } from './errors.js';
import { memberHasRole } from './guard.js';
import { avatarIdsOf, completedCard, noPings, openCard, stampFiles } from './ui.js';

/** A flight's card, shown privately, goes away by itself after this long. */
export const DETAILS_SHOWN_MS = 90_000;

/** The card each person has open on each panel, so pressing another flight (or waiting) takes the old one away. */
const showing = new Map<string, { interaction: ButtonInteraction; timer: NodeJS.Timeout }>();
/** The most recent press for each person and panel, so that if an earlier press's card is still being put together when a later one for the
 * same key lands, the earlier one knows to leave its own reply alone rather than show or register a card the later press has superseded. */
const latestPress = new Map<string, number>();

/** Take a person's open card away, if they have one. Never throws: it may have been dismissed already. */
function closeDetails(key: string): void {
  const open = showing.get(key);
  if (!open) return;
  clearTimeout(open.timer);
  showing.delete(key);
  void Promise.resolve()
    .then(() => open.interaction.deleteReply())
    .catch(() => undefined);
}

/**
 * Whether a flight's card offers its Reserve button to this person: the flight is still open and can be booked now (the panel lists it), no
 * leg of it is anybody's (in Discord or in the airline's schedule), and the person may reserve this panel's flights. Reserving checks all
 * of it again when the button is pressed, so a card that has gone stale cannot reserve what it should not.
 */
function offersReserve(ctx: BotContext, panel: Panel, view: JobView, interaction: ComponentInteraction): boolean {
  if (view.job.status !== 'open' || view.job.completedAt !== null || !ctx.jobs.isListed(panel, view)) return false;
  if (view.legs.some((l) => l.holder || l.sheetHolder)) return false;
  return !panel.requiredRoleId || memberHasRole(interaction, panel.requiredRoleId);
}

/** The Reserve button on a flight's card: it reserves the whole flight at once, with no DM conversation (see `bookFromCard` in dm.ts). */
const reserveButton = (panelId: number, view: JobView): ButtonBuilder =>
  new ButtonBuilder()
    .setCustomId(`panel:book:${panelId}:${view.job.id}`)
    .setLabel(view.legs.length > 1 ? 'Reserve all legs' : 'Reserve')
    .setEmoji('🛫')
    .setStyle(ButtonStyle.Primary);

/** A flight's card as it stands, shown privately to the person who pressed it: the card, its picture, and the Reserve button when it offers one. */
export async function flightCard(
  ctx: BotContext,
  panel: Panel,
  view: JobView,
  interaction: ComponentInteraction,
): Promise<{ embeds: EmbedBuilder[]; files: AttachmentBuilder[]; components: Array<ActionRowBuilder<MessageActionRowComponentBuilder>>; allowedMentions: typeof noPings }> {
  const now = ctx.now();
  const embeds =
    view.job.completedAt !== null
      ? [completedCard(view, confirmationsFor(ctx.store, panel, [view], now).get(view.job.id))]
      : [openCard(view, now, await ctx.panels.avatarsFor(avatarIdsOf([view])), { showOpened: true, eta: ctx.etas?.forPanel(panel.id).get(view.job.id) ?? null })];
  const components = offersReserve(ctx, panel, view, interaction) ? [new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(reserveButton(panel.id, view))] : [];
  return { embeds, files: stampFiles(embeds), components, allowedMentions: noPings };
}

/**
 * The buttons of a grid panel that are not the panel's own: a flight (shows its card privately, closing the last one the person
 * opened), and the fold buttons (anyone may fold or unfold; it is the same message for everyone). Each fold redraws the panel.
 */
export async function handleGridAction(ctx: BotContext, interaction: ComponentInteraction, action: string, panelId: number, extra: string | undefined): Promise<void> {
  if (!interaction.isButton()) throw new UserError('That button is out of date.');
  const panel = ctx.store.getPanel(panelId);
  if (!panel || (interaction.guildId !== null && interaction.guildId !== panel.guildId)) throw new UserError('That panel is gone.');
  if (panel.layout !== 'grid') throw new UserError('That button is out of date: this panel is drawn as cards now.');

  if (action === 'fold' || action === 'foldall' || action === 'unfoldall') {
    if (action === 'foldall') ctx.panels.setAllFolds(panelId, true);
    else if (action === 'unfoldall') ctx.panels.setAllFolds(panelId, false);
    else {
      const part = Number(extra);
      if (!Number.isInteger(part) || part < 0) throw new UserError('That button is out of date.');
      ctx.panels.setFold(panelId, part, !ctx.panels.foldsOf(panelId).has(part));
    }
    await interaction.deferUpdate();
    await ctx.panels.refresh(panelId);
    return;
  }

  // A flight: show its card to the person who pressed it, and no one else.
  const jobId = Number(extra);
  if (!Number.isInteger(jobId)) throw new UserError('That button is out of date.');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  // Claimed as the latest press for this person and panel right away, before the slow part below: if another press for the same key gets
  // here first, whichever of the two finishes last is the one that is shown, and the other leaves nothing open.
  const key = `${interaction.user.id}:${panelId}`;
  const press = (latestPress.get(key) ?? 0) + 1;
  latestPress.set(key, press);
  const view = ctx.jobs.view(jobId);
  if (!view || view.job.panelId !== panelId || (view.job.status !== 'open' && view.job.completedAt === null)) {
    await interaction.editReply({ content: 'That flight is no longer on the panel. The panel will update in a moment.', allowedMentions: noPings });
    ctx.panels.schedule(panelId);
    return;
  }
  const card = await flightCard(ctx, panel, view, interaction);
  if (latestPress.get(key) !== press) {
    // A later press for the same person and panel landed first: this one is stale, so its own reply is cleared rather than left open.
    await interaction.deleteReply().catch(() => undefined);
    return;
  }
  closeDetails(key);
  await interaction.editReply(card);
  const timer = setTimeout(() => closeDetails(key), DETAILS_SHOWN_MS);
  timer.unref?.();
  showing.set(key, { interaction, timer });
}

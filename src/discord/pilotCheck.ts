import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type MessageActionRowComponentBuilder } from 'discord.js';
import { plainText, truncate } from '../util/format.js';
import type { BotContext } from './context.js';

/**
 * A FsHub pilot ID somebody gives the bot is looked up on FsHub, and they are shown whose it is and asked "is that you?" before it is saved.
 * An ID FsHub has no pilot for is refused with a request to double-check it. This is the part the DM conversation and the My details form share.
 *
 * A person is asked for their ID once. One they have given and not yet said yes or no to is remembered, and wherever the bot would otherwise ask
 * for the ID again it only asks whether that one is theirs.
 */

/**
 * What FsHub says about an ID someone typed.
 * - `found`: a pilot with that ID exists; the name (and base and country, where FsHub has them) are theirs
 * - `missing`: FsHub has no such pilot, so it was most likely mistyped
 * - `unchecked`: FsHub could not be asked (no token saved, offline, busy). The person is asked to double-check it themselves.
 */
export type PilotCheck = { status: 'found'; name: string; base?: string | null; country?: string | null } | { status: 'missing' } | { status: 'unchecked' };

export async function checkPilotId(ctx: BotContext, id: number): Promise<PilotCheck> {
  if (!ctx.fshub) return { status: 'unchecked' };
  try {
    const pilot = await ctx.fshub.pilot(id);
    return pilot ? { status: 'found', name: pilot.name, base: pilot.base, country: pilot.country } : { status: 'missing' };
  } catch (e) {
    // A FsHub hiccup must never stop someone reserving a flight.
    ctx.log.warn(`Could not check FsHub pilot ${id}: ${e instanceof Error ? e.message : e}`);
    return { status: 'unchecked' };
  }
}

export const noSuchPilotText = (id: number) =>
  `FsHub has no pilot with the ID **${id}**. Please double-check your ID: it is the number in your profile address, fshub.io/pilot/**1234**/overview.`;

/** "**1234** (Name on FsHub)" or just "**1234**". */
export const pilotLabel = (id: number, name: string | null) => (name ? `**${id}** (${plainText(truncate(name, 40))} on FsHub)` : `**${id}**`);

/** The "is that you?" question about an ID that FsHub has, or could not be asked about. */
export function confirmIdText(id: number, check: Exclude<PilotCheck, { status: 'missing' }>): string {
  // The address is in angle brackets so Discord does not unfold a preview of it.
  const link = `<https://fshub.io/pilot/${id}/overview>`;
  if (check.status === 'unchecked') {
    return [`I couldn't look **${id}** up on FsHub, so please double-check it yourself. This should be your profile:`, link, '**Is that your FsHub ID?**'].join('\n');
  }
  const from = [check.base ? `base ${plainText(truncate(check.base, 10))}` : '', check.country ? plainText(truncate(check.country, 40)) : ''].filter(Boolean).join(', ');
  return [`FsHub says pilot **${id}** is **${plainText(truncate(check.name, 40))}**${from ? ` (${from})` : ''}.`, link, '**Is that you?**'].join('\n');
}

export const yesNoRow = (yesId: string, noId: string, noLabel: string): ActionRowBuilder<MessageActionRowComponentBuilder> =>
  new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder().setCustomId(yesId).setLabel("Yes, that's me").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(noId).setLabel(noLabel).setStyle(ButtonStyle.Secondary),
  );

/* ------------------------------------------------------------------ the question waiting in a DM */

/** An ID typed in a DM, waiting for the person to say it is theirs. One each: a later ID takes its place. */
export interface PilotAsk {
  id: number;
  /** The name FsHub has for it; null when FsHub could not be asked. */
  name: string | null;
  /** A typed `yes` or `no` answers it: nothing else has been said since it was asked. (The buttons answer it either way.) */
  typed: boolean;
  at: number;
}

/** How long a given and unanswered ID is remembered. */
export const ASK_TTL_MS = 30 * 24 * 3600_000;
const askKey = (discordId: string) => `fshub.ask.${discordId}`;

export function pendingAsk(ctx: BotContext, discordId: string): PilotAsk | null {
  const raw = ctx.store.getKv(askKey(discordId));
  if (!raw) return null;
  try {
    const ask = JSON.parse(raw) as PilotAsk;
    if (Number.isSafeInteger(ask.id) && ctx.now() - ask.at < ASK_TTL_MS) return ask;
  } catch {
    /* unreadable: treated as not there */
  }
  ctx.store.deleteKv(askKey(discordId));
  return null;
}

export function noteAsk(ctx: BotContext, discordId: string, ask: PilotAsk): void {
  ctx.store.setKv(askKey(discordId), JSON.stringify(ask));
}

export const clearAsk = (ctx: BotContext, discordId: string): void => ctx.store.deleteKv(askKey(discordId));

/**
 * The question to put in place of asking for the ID a second time, or null when none was given. In a DM a typed `yes` or `no` answers it as
 * well as the buttons.
 */
export function askAgain(ctx: BotContext, discordId: string, where: 'dm' | 'channel'): { content: string; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] } | null {
  const ask = pendingAsk(ctx, discordId);
  if (!ask) return null;
  if (where === 'dm') noteAsk(ctx, discordId, { ...ask, typed: true });
  return {
    content: [
      "You've already given me your FsHub ID; I just need to know it is yours.",
      confirmIdText(ask.id, ask.name ? { status: 'found', name: ask.name } : { status: 'unchecked' }),
      where === 'dm' ? 'Press a button, or reply `yes` or `no`.' : 'Press a button.',
    ].join('\n'),
    components: [yesNoRow(`pilot:yes:${ask.id}`, `pilot:no:${ask.id}`, "No, that's wrong")],
  };
}

export const YES_ANSWER = /^(?:y|yes)(?:,?\s+that'?s\s+me)?\s*[.!]*$/i;
export const NO_ANSWER = /^(?:n|no)(?:,?\s+that'?s\s+(?:wrong|not\s+me))?\s*[.!]*$/i;

/* ------------------------------------------------------------------ saving */

/** Save a FsHub pilot ID (and the name FsHub has for it, if that was looked up), and redraw the panels that show it. */
export function rememberPilotId(ctx: BotContext, discordId: string, fshubId: number, name: string | null = null): void {
  ctx.store.setPilotId(discordId, fshubId, ctx.now(), name);
  clearAsk(ctx, discordId);
  for (const panelId of ctx.store.listPanelIdsHeldBy(discordId)) ctx.panels.schedule(panelId);
}

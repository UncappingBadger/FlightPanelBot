import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, type ButtonInteraction, type MessageActionRowComponentBuilder } from 'discord.js';
import type { Panel } from '../db/store.js';
import { str } from '../jobs/import.js';
import { OPEN_MARK } from '../services/ferrySheet.js';
import { isAccount } from '../services/payroll.js';
import { parsePilotId, parseSimbriefId } from '../services/pilotId.js';
import { sheetNameOf, usableSheetName } from '../services/pilotNames.js';
import { plainText, truncate } from '../util/format.js';
import type { BotContext } from './context.js';
import { confirmIdText, pendingAsk, yesNoRow } from './pilotCheck.js';
import { savedPilotInfo } from './pilotRecord.js';

/** The My details form: one small form for a pilot's FsHub ID, the name the schedule shows, and the account their pay goes into. */

/**
 * What opened the form: the My details button; a first Reserve or Backup pilot, which carries on by DM once the form is saved; or the Reserve
 * button on a flight's card (`f` and the flight's id), which reserves that flight once the form is saved.
 */
export type FormOrigin = 'me' | 'reserve' | 'backup' | `f${number}`;

export const formOrigin = (raw: string | undefined): FormOrigin => (raw === 'reserve' || raw === 'backup' ? raw : raw !== undefined && /^f\d{1,15}$/.test(raw) ? (raw as `f${number}`) : 'me');

/** Whether the form was opened by the Reserve button on a flight's card (see `FormOrigin`). */
export const isCardOrigin = (origin: FormOrigin): origin is `f${number}` => /^f\d+$/.test(origin);

export interface FormValues {
  fshub: string;
  name: string;
  account: string;
  /** Optional: a SimBrief pilot ID. Lets the preflight checklist (services/preflightCheck.ts's activeJobIds) and the
   *  early/late landing advisory (services/flightAdvisor.ts) use a pilot's own filed flight plan as a fallback. */
  simbrief: string;
}

export function formModal(panelId: number, origin: FormOrigin, values: FormValues): ModalBuilder {
  const input = (id: keyof FormValues, label: string, placeholder: string, required: boolean, max: number) => {
    const box = new TextInputBuilder().setCustomId(id).setLabel(label).setPlaceholder(placeholder).setStyle(TextInputStyle.Short).setRequired(required).setMaxLength(max);
    const value = values[id].slice(0, max);
    if (value) box.setValue(value);
    return new ActionRowBuilder<TextInputBuilder>().addComponents(box);
  };
  return new ModalBuilder()
    .setCustomId(`pilot:form:${panelId}:${origin}`)
    .setTitle('Your pilot details')
    .addComponents(
      input('fshub', 'FsHub pilot ID or profile link', '1234, or the link to your FsHub profile', true, 120),
      input('name', 'Your name, as the schedule should show it', 'Alex Smith', true, 40),
      input('account', 'Pay account (empty keeps the one on file)', '9954-0000123', false, 40),
      input('simbrief', 'SimBrief pilot ID (optional)', 'From SimBrief Account Settings', false, 20),
    );
}

/* ------------------------------------------------------------------ what was typed, kept while it is confirmed or put right */

export interface Draft extends FormValues {
  /** The account the form showed when it was sent: sent back unchanged, it does not replace what the sheet holds by now. */
  shown: string;
  /** The name FsHub has for the ID, once it has been looked up. */
  fshubName: string | null;
  at: number;
}

/** Kept this long, so that nothing has to be typed a second time. */
const DRAFT_TTL_MS = 30 * 24 * 3600_000;
export const draftKey = (panelId: number, discordId: string) => `pilot.draft.${panelId}.${discordId}`;

export function readDraft(ctx: BotContext, panelId: number, discordId: string): Draft | null {
  const raw = ctx.store.getKv(draftKey(panelId, discordId));
  if (!raw) return null;
  try {
    const draft = JSON.parse(raw) as Draft;
    if (typeof draft.fshub === 'string' && ctx.now() - draft.at < DRAFT_TTL_MS) return draft;
  } catch {
    /* unreadable: treated as not there */
  }
  return null;
}

export const saveDraft = (ctx: BotContext, panelId: number, discordId: string, draft: Draft): void => ctx.store.setKv(draftKey(panelId, discordId), JSON.stringify(draft));

/** Why what was typed cannot be saved, or null when it can. */
export function problemWith(values: FormValues): string | null {
  if (parsePilotId(values.fshub) === null) {
    return "I couldn't read that as a FsHub pilot ID. Please double-check it: give the number from your profile address (fshub.io/pilot/**1234**/profile), or the link to your profile.";
  }
  if (!usableSheetName(values.name) || values.name.toUpperCase() === OPEN_MARK) {
    return `I can't use that name: a sheet reads a name starting "cancel" as a cancelled flight, and ${OPEN_MARK} as a flight nobody has. Give the name the schedule should show.`;
  }
  if (values.account && !isAccount(values.account)) return "That isn't an account number. It looks like `9954-0000123`. Leave the box empty to keep the account on file.";
  if (values.simbrief && parseSimbriefId(values.simbrief) === null) {
    return "I couldn't read that as a SimBrief pilot ID. It's the number under **Your SimBrief Data** on SimBrief's Account Settings page. Leave the box empty if you don't use SimBrief.";
  }
  return null;
}

/* ------------------------------------------------------------------ what opening it shows */

type Presser = Pick<ButtonInteraction, 'user' | 'member'>;

/** What the bot knows of the person who pressed, or has been given by them and not saved yet. */
function knownValues(ctx: BotContext, panel: Panel, interaction: Presser): FormValues {
  const user = interaction.user;
  const member = interaction.member;
  const nickname = member && 'displayName' in member ? (member.displayName as string) : null;
  const simbriefId = ctx.store.getSimbriefId(user.id);
  const saved: FormValues = {
    fshub: '',
    name: ctx.store.getPilotName(user.id) ?? sheetNameOf(str(nickname, 40), str(user.globalName, 40), user.username),
    account: savedPilotInfo(ctx.store, panel.id, user.id)?.account ?? '',
    simbrief: simbriefId !== null ? String(simbriefId) : '',
  };
  const id = ctx.store.getPilotId(user.id);
  if (id !== null) return { ...saved, fshub: String(id) };
  // No ID saved yet: whatever they typed before is there again.
  const typed = readDraft(ctx, panel.id, user.id);
  const asked = pendingAsk(ctx, user.id);
  const values = typed ? { fshub: typed.fshub, name: typed.name, account: typed.account, simbrief: typed.simbrief } : saved;
  return asked ? { ...values, fshub: String(asked.id) } : values;
}

/** The form filled in. Nothing is looked up: a form has to answer a press at once. */
export function pilotFormModal(ctx: BotContext, panel: Panel, interaction: Presser, origin: FormOrigin): ModalBuilder {
  const values = knownValues(ctx, panel, interaction);
  // What the account box shows is captured now, at the moment the form opens, so that submitting it back unchanged can be told apart from an
  // explicit change even if the sheet's own account changes while the form sits open (see Draft.shown).
  saveDraft(ctx, panel.id, interaction.user.id, { ...values, shown: savedPilotInfo(ctx.store, panel.id, interaction.user.id)?.account ?? '', fshubName: null, at: ctx.now() });
  return formModal(panel.id, origin, values);
}

/**
 * For a Reserve or Backup pilot press by someone who has given their FsHub ID and not said whether it is theirs: that question, in place of a
 * form asking for it again. Everything a yes would save is shown. Null when there is no such ID, or something else needs putting right first.
 */
export function confirmAgain(ctx: BotContext, panel: Panel, interaction: Presser, origin: FormOrigin): { content: string; components: ActionRowBuilder<MessageActionRowComponentBuilder>[] } | null {
  const userId = interaction.user.id;
  const ask = pendingAsk(ctx, userId);
  if (!ask || ctx.store.getPilotId(userId) !== null) return null;
  const draft: Draft = {
    ...(readDraft(ctx, panel.id, userId) ?? { ...knownValues(ctx, panel, interaction), shown: savedPilotInfo(ctx.store, panel.id, userId)?.account ?? '' }),
    fshub: String(ask.id),
    fshubName: ask.name,
    at: ctx.now(),
  };
  if (problemWith(draft)) return null;
  saveDraft(ctx, panel.id, userId, draft);
  return {
    content: [
      "You've already given me your FsHub ID; I just need to know it is yours.",
      confirmIdText(ask.id, ask.name ? { status: 'found', name: ask.name } : { status: 'unchecked' }),
      `A yes saves it with the name **${plainText(draft.name)}**${draft.account ? ` and pay account \`${truncate(draft.account, 40).replace(/`/g, "'")}\`` : ''}.`,
    ].join('\n'),
    components: [yesNoRow(`pilot:formyes:${panel.id}:${origin}`, `pilot:formno:${panel.id}:${origin}`, 'No, fix it')],
  };
}

/** The button that opens the form again after something could not be saved. */
export const fixButton = (panelId: number, origin: FormOrigin, label: string): ButtonBuilder => new ButtonBuilder().setCustomId(`pilot:formfix:${panelId}:${origin}`).setLabel(label).setStyle(ButtonStyle.Primary);

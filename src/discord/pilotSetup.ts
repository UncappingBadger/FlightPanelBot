import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle, type ButtonInteraction, type MessageActionRowComponentBuilder, type ModalSubmitInteraction } from 'discord.js';
import type { Panel } from '../db/store.js';
import { str } from '../jobs/import.js';
import { cleanAccount } from '../services/payroll.js';
import { parsePilotId, parseSimbriefId } from '../services/pilotId.js';
import { RETRY_PROMISE } from '../services/sheetRetries.js';
import { plainText, truncate } from '../util/format.js';
import { BANKING_FORM_INTRO, tokenFromForm } from './banking.js';
import type { BotContext, ComponentHandler, ComponentInteraction } from './context.js';
import { answerPilotAsk, carryOnWaitingDm, continueAfterForm, reserveFromCard } from './dm.js';
import { UserError } from './errors.js';
import { memberHasRole } from './guard.js';
import { checkPilotId, clearAsk, confirmIdText, noSuchPilotText, noteAsk, pendingAsk, pilotLabel, rememberPilotId, yesNoRow } from './pilotCheck.js';
import { draftKey, fixButton, formModal, formOrigin, isCardOrigin, pilotFormModal, problemWith, readDraft, saveDraft, type Draft, type FormOrigin, type FormValues } from './pilotForm.js';
import { applyPilotId, applyPilotName, REFUSAL_TEXT, savedPilotInfo, savePilotInfo, syncPilotInfo, type PilotInfoOutcome } from './pilotRecord.js';
import { noPings } from './ui.js';

/**
 * The My details form after it is sent: the FsHub ID is looked up and confirmed, everything is saved (with the bot and on the airline's Pilot
 * Info tab), and the pilot is shown a private card of what is now on file. Also the yes and no buttons of the same question asked in a DM, and
 * the private box for the payment-messages token.
 */

type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;
const button = (id: string, label: string, style: ButtonStyle) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const row = (...b: ButtonBuilder[]): Row => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(b);

/** The panel a press or form belongs to, if this person may use it: the same people who may reserve on it. */
function allowedPanel(ctx: BotContext, interaction: ComponentInteraction, panelId: number): Panel {
  const panel = ctx.store.getPanel(panelId);
  if (!panel || panel.guildId !== interaction.guildId) throw new UserError('That panel is no longer active.');
  if (panel.requiredRoleId && !memberHasRole(interaction, panel.requiredRoleId)) {
    throw new UserError(`Pilot details for **${panel.airlineName}** are for members with the <@&${panel.requiredRoleId}> role.`);
  }
  return panel;
}

/* ------------------------------------------------------------------ sending the form */

async function submitForm(ctx: BotContext, interaction: ModalSubmitInteraction, panelId: number, origin: FormOrigin): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const panel = allowedPanel(ctx, interaction, panelId);
  const user = interaction.user;
  const field = (id: keyof FormValues) => interaction.fields.getTextInputValue(id).trim();
  // What the account box showed when this form was opened (pilotForm.ts's pilotFormModal saves it then): not what the sheet holds now, which may
  // have moved on while the form sat open.
  const shownWhenOpened = readDraft(ctx, panel.id, user.id)?.shown;
  const draft: Draft = {
    fshub: field('fshub'),
    name: str(field('name'), 40) ?? '',
    account: cleanAccount(field('account')),
    simbrief: field('simbrief'),
    shown: shownWhenOpened ?? savedPilotInfo(ctx.store, panel.id, user.id)?.account ?? '',
    fshubName: null,
    at: ctx.now(),
  };
  saveDraft(ctx, panel.id, user.id, draft);

  const refuse = (why: string) => interaction.editReply({ content: `⚠️ ${why} Nothing has been saved.`, components: [row(fixButton(panel.id, origin, 'Fix it'))], allowedMentions: noPings });
  // An ID the bot does not have for them yet is looked up first, and remembered from here on even if something else is wrong with the form.
  const id = parsePilotId(draft.fshub);
  const isNew = id !== null && id !== ctx.store.getPilotId(user.id);
  const check = isNew ? await checkPilotId(ctx, id) : null;
  if (check?.status === 'missing') {
    clearAsk(ctx, user.id);
    await refuse(noSuchPilotText(id as number));
    return;
  }
  if (check) {
    const fshubName = check.status === 'found' ? check.name : null;
    noteAsk(ctx, user.id, { id: id as number, name: fshubName, typed: false, at: ctx.now() });
    saveDraft(ctx, panel.id, user.id, { ...draft, fshubName });
  }
  const problem = problemWith(draft);
  if (problem) {
    await refuse(problem);
    return;
  }
  // They say whether a new ID is theirs before anything is saved.
  if (check) {
    await interaction.editReply({
      content: `${confirmIdText(id as number, check)}\nNothing is saved until you say yes.`,
      components: [yesNoRow(`pilot:formyes:${panel.id}:${origin}`, `pilot:formno:${panel.id}:${origin}`, 'No, fix it')],
      allowedMentions: noPings,
    });
    return;
  }
  await finish(ctx, interaction, panel, origin, draft);
}

async function confirmForm(ctx: BotContext, interaction: ButtonInteraction, panelId: number, origin: FormOrigin): Promise<void> {
  await interaction.deferUpdate();
  const panel = allowedPanel(ctx, interaction, panelId);
  const draft = readDraft(ctx, panel.id, interaction.user.id);
  if (!draft || problemWith(draft)) {
    await interaction.editReply({ content: 'That has expired. Press **My details** on the panel to fill it in again.', components: [] });
    return;
  }
  await finish(ctx, interaction, panel, origin, draft);
}

/** Save what the form holds, and answer with the card of what is now on file. */
async function finish(ctx: BotContext, interaction: ButtonInteraction | ModalSubmitInteraction, panel: Panel, origin: FormOrigin, draft: Draft): Promise<void> {
  const user = interaction.user;
  const id = parsePilotId(draft.fshub) as number;
  const idChanged = ctx.store.getPilotId(user.id) !== id;
  if (idChanged) rememberPilotId(ctx, user.id, id, draft.fshubName);
  clearAsk(ctx, user.id);
  ctx.store.setSimbriefId(user.id, draft.simbrief ? (parseSimbriefId(draft.simbrief) as number) : null, ctx.now());
  // Flights they already hold show the new ID in the sheet's ID columns too.
  if (idChanged) await applyPilotId(ctx, user.id);

  const notes: string[] = [];
  const before = ctx.store.getPilotName(user.id);
  const formerNames = before && before !== draft.name ? [before] : [];
  if (before !== draft.name) {
    const { moved, later, failed } = await applyPilotName(ctx, user.id, draft.name);
    const flights = (n: number) => `${n} flight${n === 1 ? '' : 's'}`;
    if (moved > 0) notes.push(`I've changed your name on ${flights(moved)} you already had in the sheet.`);
    if (later > 0) notes.push(`⚠️ I couldn't change your name on ${flights(later)} yet. ${RETRY_PROMISE}`);
    if (failed > 0) notes.push(`⚠️ I couldn't change your name on ${flights(failed)}; please ask a manager.`);
  }
  const outcome = await savePilotInfo(ctx, panel, user, { account: draft.account || null, accountChanged: draft.account !== '' && draft.account !== draft.shown, formerNames });
  notes.push(...(await syncPilotInfo(ctx, user, null, formerNames, panel.id)));

  // What did not reach the sheet is kept, so that "Try again" opens the form as it was filled in.
  if (outcome.status !== 'failed') ctx.store.deleteKv(draftKey(panel.id, user.id));
  // A DM conversation that was waiting for the ID has it now, and goes on to the flight.
  const waiting = ctx.store.getSession(user.id, ctx.now());
  const same = origin === 'me' || (waiting?.panelId === panel.id && (waiting.purpose ?? 'reserve') === origin);
  if (same && (await carryOnWaitingDm(ctx, user))) notes.push("📬 I've carried on in our DM.");
  else if (isCardOrigin(origin)) notes.push(await reserveFromCard(ctx, user, panel, Number(origin.slice(1))));
  else if (origin !== 'me') notes.push(await continueAfterForm(ctx, user, panel, origin));

  const payments = ctx.banking?.link(user.id)?.step === 'active';
  const buttons = [
    ...(outcome.status === 'failed' ? [fixButton(panel.id, 'me', 'Try again')] : [button(`pilot:edit:${panel.id}`, 'Edit details', ButtonStyle.Secondary)]),
    ...(payments || !ctx.banking ? [] : [button('pilot:payments', 'Turn on payment messages', ButtonStyle.Secondary)]),
  ];
  await interaction.editReply({
    content: [cardText(ctx, panel, user.id, draft, outcome, payments), ...(notes.length > 0 ? ['', ...notes] : [])].join('\n'),
    components: [row(...buttons)],
    allowedMentions: noPings,
  });
}

/** What is now on file, said to the pilot. */
function cardText(ctx: BotContext, panel: Panel, discordId: string, draft: Draft, outcome: PilotInfoOutcome, payments: boolean): string {
  const link = ctx.store.getPilotLink(discordId);
  const simbriefId = ctx.store.getSimbriefId(discordId);
  const account =
    outcome.status === 'saved'
      ? outcome.account
        ? `\`${truncate(outcome.account, 40).replace(/`/g, "'")}\``
        : 'none on file yet'
      : 'not saved';
  const sheet =
    outcome.status === 'saved'
      ? '✅ Saved to the Pilot Info tab.'
      : outcome.status === 'no-tab'
        ? `ℹ️ Your airline's sheet has no Pilot Info tab I write to, so I've kept your FsHub ID and name with me.${draft.account ? ' The account was **not** saved: give it to a manager.' : ''}`
        : outcome.status === 'refused'
          ? `⚠️ **Not written to the Pilot Info tab:** ${REFUSAL_TEXT[outcome.why]}. ${outcome.told ? 'I have asked a manager to look.' : 'Please ask a manager to look.'}`
          : `⚠️ I couldn't write to the Pilot Info tab (${outcome.why}). Your FsHub ID and name are saved with me. Press **Try again** in a moment.`;
  return [
    `**Your pilot details** · ${plainText(truncate(panel.airlineName, 60))}`,
    ...(link ? [`FsHub ID: ${pilotLabel(link.fshubId, link.name)}`] : []),
    ...(simbriefId !== null ? [`SimBrief ID: ${simbriefId}`] : []),
    `Name: **${plainText(draft.name)}**`,
    ...(outcome.status === 'saved' && outcome.account && draft.account && outcome.account !== draft.account
      ? [`Pay account: ${account} (the tab already had this; to replace it, change the account and send again)`]
      : [`Pay account: ${account}`]),
    `Payment messages: ${payments ? 'on' : 'off (optional: a private message when money reaches your account)'}`,
    '',
    sheet,
  ].join('\n');
}

/* ------------------------------------------------------------------ the yes and no of the question asked in a DM */

async function answerDm(ctx: BotContext, interaction: ButtonInteraction, id: number, yes: boolean): Promise<void> {
  const ask = pendingAsk(ctx, interaction.user.id);
  if (!ask || ask.id !== id) {
    await interaction.update({ content: 'That question is out of date. Send me `fshub <your ID>` again.', components: [] });
    return;
  }
  await interaction.update({ components: [] });
  await answerPilotAsk(ctx, interaction.user, ask, yes);
}

/* ------------------------------------------------------------------ the payment-messages token */

const tokenButtons = () => row(button('pilot:tokenopen', 'Enter my token', ButtonStyle.Primary), button('pilot:tokencancel', 'Cancel', ButtonStyle.Secondary));

function tokenModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId('pilot:token')
    .setTitle('Payment messages')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId('token').setLabel('Your FsHub personal access token').setPlaceholder('From fshub.io/settings/integrations').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(300),
      ),
    );
}

async function takeToken(ctx: BotContext, interaction: ModalSubmitInteraction): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await tokenFromForm(ctx, interaction.user.id, interaction.fields.getTextInputValue('token'));
  await interaction.editReply({ content: result.content, components: result.again ? [tokenButtons()] : result.components, allowedMentions: noPings });
}

/* ------------------------------------------------------------------ the handler */

/** `pilot:…`: the My details form and card, the DM's yes and no, and the token box. */
export const pilotHandler: ComponentHandler = {
  prefix: 'pilot',
  async handle(ctx, interaction) {
    const [, action, a, b] = interaction.customId.split(':');
    if (interaction.isModalSubmit()) {
      if (action === 'form') return submitForm(ctx, interaction, Number(a), formOrigin(b));
      if (action === 'token') return takeToken(ctx, interaction);
    } else if (interaction.isButton()) {
      if (action === 'yes' || action === 'no') return answerDm(ctx, interaction, Number(a), action === 'yes');
      if (action === 'formyes') return confirmForm(ctx, interaction, Number(a), formOrigin(b));
      if (action === 'formfix' || action === 'formno') {
        const panel = allowedPanel(ctx, interaction, Number(a));
        // "No, fix it": that ID is not theirs, so it is forgotten.
        if (action === 'formno') clearAsk(ctx, interaction.user.id);
        const draft = readDraft(ctx, panel.id, interaction.user.id);
        await interaction.showModal(draft ? formModal(panel.id, formOrigin(b), draft) : pilotFormModal(ctx, panel, interaction, formOrigin(b)));
        return;
      }
      if (action === 'edit') {
        await interaction.showModal(pilotFormModal(ctx, allowedPanel(ctx, interaction, Number(a)), interaction, 'me'));
        return;
      }
      if (action === 'payments') {
        await interaction.reply({ content: BANKING_FORM_INTRO, components: [tokenButtons()], flags: MessageFlags.Ephemeral, allowedMentions: noPings });
        return;
      }
      if (action === 'tokenopen') {
        await interaction.showModal(tokenModal());
        return;
      }
      if (action === 'tokencancel') {
        ctx.banking.cancelSetup(interaction.user.id);
        await interaction.update({ content: 'Okay, cancelled. I saved nothing.', components: [] });
        return;
      }
    }
    throw new UserError('That button is out of date.');
  },
};

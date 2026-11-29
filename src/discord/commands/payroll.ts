import { InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type AutocompleteInteraction } from 'discord.js';
import { AeroconomyError } from '../../aeroconomy/http.js';
import type { BankAccount } from '../../aeroconomy/banking.js';
import type { Panel, PayrollSettings } from '../../db/store.js';
import { sheetViewUrl } from '../../jobs/sheet.js';
import { NOT_CONNECTED_TEXT } from '../../services/payGateway.js';
import { PayrollError, type Payroll } from '../../services/payrollService.js';
import { planTestTransfer, TEST_MAX_CENTS, TestTransferError } from '../../services/payTest.js';
import { airlineLabel, plainText, truncate, ts } from '../../util/format.js';
import type { BotContext, Command } from '../context.js';
import { UserError } from '../errors.js';
import { requireAdmin } from '../guard.js';
import { askTest } from '../payTestUi.js';
import { historyText, openList, runTimeText } from '../payrollUi.js';
import { planPayrollSettings } from '../payrollSettings.js';
import { noPings } from '../ui.js';
import { pickPanel } from './setup.js';

/** The accounts the bot's FsHub token can see, or an error an admin can read. */
async function seeAccounts(payroll: Payroll): Promise<BankAccount[]> {
  try {
    return await payroll.listAccounts();
  } catch (e) {
    if (e instanceof PayrollError || e instanceof AeroconomyError) throw new UserError(e.message);
    throw e;
  }
}

/** What is set up, in words, and what is still missing. */
export function payrollSettingsText(ctx: BotContext, panel: Panel, s: PayrollSettings | null): string {
  const connected = ctx.payroll?.gateway.connected ?? false;
  return [
    `💷 **Paying pilots: ${plainText(panel.airlineName)}** is **${s?.enabled ? 'on' : 'off'}**.`,
    `• The pay comes out of account: ${s?.sourceAccount ? `\`${s.sourceAccount}\`` : '**not set** (`source-account:`)'}`,
    `• The pilots' accounts are read from: ${s?.infoSheetId && s.infoGid ? `[the Pilot Info tab](${sheetViewUrl({ id: s.infoSheetId, gid: s.infoGid })})` : '**not set** (`pilot-info:`, the link of that tab)'}`,
    `• Flights are paid from: ${s?.startDay != null ? `**${new Date(s.startDay).toISOString().slice(0, 10)}** on (earlier flights are never put on a list)` : '**not set**: the day it is switched on'}`,
    `• Every day at **${runTimeText(s?.runAtMinute ?? 720)}**, if anything is due, a notice is posted in the task menu channels that pay this airline. Nothing is paid until someone confirms it.`,
    s?.lastRunDay != null ? `• The last list was made for ${ts(s.lastRunDay, 'D')}.` : '• No list has been made yet.',
    ctx.writeback?.enabledFor(panel)
      ? '• After a payment goes through, I tick **Pilot Paid** on its row in the sheet (only an empty box is ever ticked).'
      : "• After a payment goes through, **Pilot Paid** can't be ticked for you: writing to the sheet isn't switched on for this panel (the **Sheet write-back** tab of the bot's settings page), so the Pay result lists the rows to tick by hand.",
    connected ? '• The bank connection is **on**. Before the first real payment, send a test payment between two of your accounts to prove it works.' : "• ⚠️ **Paying isn't connected to Aeroconomy yet** (the bot has no access to the airline's bank account). You get the list and can check and change it, but **Pay** stops there: nothing is sent and nothing is recorded as paid.",
    "• A payment is only ever made once: each has a unique ID that is kept. The pay is taken from the sheet's Pilot Pay column, but never less than **$${panel.payMinimum.toLocaleString('en-US')}** a flight, and a flight that lost money gets $${panel.payMinimum.toLocaleString('en-US')} for its first 1,000 nm and $1,000 more for every further 500 nm, by the distance FsHub recorded.",
  ].join('\n');
}

export const payrollCommand: Command = {
  data: new SlashCommandBuilder()
    .setName('payroll')
    .setDescription('Server admins: pay pilots from the sheet, after checking the list')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) =>
      s
        .setName('settings')
        .setDescription('Show how pilots are paid, or change it (nothing is paid by changing it)')
        .addStringOption((o) =>
          o
            .setName('enabled')
            .setDescription('Make a list of what is due every day')
            .addChoices({ name: 'On: make a list every day', value: 'on' }, { name: 'Off: only when I use /payroll run', value: 'off' }),
        )
        .addStringOption((o) => o.setName('source-account').setDescription("The airline's account the pay comes out of, like 9954-0000123").setMaxLength(40))
        .addStringOption((o) => o.setName('pilot-info').setDescription('The link of the Pilot Info tab (names, FsHub IDs, bank accounts)').setMaxLength(300))
        .addStringOption((o) => o.setName('start-from').setDescription('The first flight day to pay, like 2026-11-19 (earlier flights are never put on a list)').setMaxLength(10))
        .addStringOption((o) => o.setName('at').setDescription('The time of day (Zulu) the list is made, like 12:00').setMaxLength(5))
        .addStringOption((o) => o.setName('airline').setDescription('Which panel (optional if there is only one)').setAutocomplete(true)),
    )
    .addSubcommand((s) =>
      s
        .setName('run')
        .setDescription('Make the list of what is due now, and send it to be checked (nothing is paid until Pay is pressed)')
        .addStringOption((o) => o.setName('airline').setDescription('Which panel (optional if there is only one)').setAutocomplete(true)),
    )
    .addSubcommand((s) =>
      s
        .setName('history')
        .setDescription('The latest payments the bot has made or tried')
        .addStringOption((o) => o.setName('airline').setDescription('Which panel (optional if there is only one)').setAutocomplete(true)),
    )
    .addSubcommand((s) =>
      s
        .setName('accounts')
        .setDescription('The Aeroconomy bank accounts the bot can see (to find the source account, or for a test transfer)')
        .addStringOption((o) => o.setName('airline').setDescription('Which panel (optional if there is only one)').setAutocomplete(true)),
    )
    .addSubcommand((s) =>
      s
        .setName('test-transfer')
        .setDescription('Send a small test payment between two accounts the bot can see, to prove paying works')
        .addStringOption((o) => o.setName('from').setDescription('The account the money comes from: its number, or its name').setRequired(true).setMaxLength(60))
        .addStringOption((o) => o.setName('to').setDescription('The account it goes to: its number, or its name').setRequired(true).setMaxLength(60))
        .addNumberOption((o) => o.setName('amount').setDescription(`In dollars, $0.01 to $${TEST_MAX_CENTS / 100} (a dollar if left out)`).setMinValue(0.01).setMaxValue(TEST_MAX_CENTS / 100))
        .addStringOption((o) => o.setName('airline').setDescription('Which panel (optional if there is only one)').setAutocomplete(true)),
    ),

  async execute(ctx, interaction) {
    const sub = interaction.options.getSubcommand();
    const guildId = requireAdmin(interaction);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const panel = pickPanel(ctx, guildId, interaction.options.getString('airline'));
    const payroll = ctx.payroll;
    if (!payroll) throw new UserError('Paying pilots is not available in this copy of the bot.');
    const settings = ctx.store.getPayrollSettings(panel.id);

    switch (sub) {
      case 'settings': {
        const enabled = interaction.options.getString('enabled');
        const input = {
          enabled: enabled === 'on' || enabled === 'off' ? enabled : null,
          source: interaction.options.getString('source-account'),
          pilotInfo: interaction.options.getString('pilot-info'),
          startFrom: interaction.options.getString('start-from'),
          at: interaction.options.getString('at'),
        } as const;
        if (enabled !== null && input.enabled === null) throw new UserError('Choose on or off.');
        if (Object.values(input).every((v) => v === null)) {
          await interaction.editReply({ content: payrollSettingsText(ctx, panel, settings), allowedMentions: noPings });
          return;
        }
        const saved = ctx.store.savePayrollSettings(panel.id, { ...planPayrollSettings(panel, settings, input, ctx.now()), ownerId: interaction.user.id });
        await interaction.editReply({ content: `Done. Nothing was paid.\n${payrollSettingsText(ctx, panel, saved)}`, allowedMentions: noPings });
        return;
      }

      case 'run': {
        if (!settings) throw new UserError('Set it up first with `/payroll settings`.');
        const draft = await payroll.prepare(panel, settings);
        if (draft.lines.length === 0) {
          await interaction.editReply({
            content: [
              `💷 **${plainText(panel.airlineName)}**: nothing is due to be paid right now.`,
              ...(draft.waiting > 0 ? [`⏳ ${draft.waiting} completed flight${draft.waiting === 1 ? ' has' : 's have'} no Pilot Pay yet.`] : []),
              ...(draft.unsettled > 0 ? [`⛔ ${draft.unsettled} earlier payment${draft.unsettled === 1 ? '' : 's'} never got an answer from the bank. Check ${draft.unsettled === 1 ? 'it' : 'them'} there.`] : []),
            ].join('\n'),
            allowedMentions: noPings,
          });
          return;
        }
        await interaction.editReply(openList(ctx, panel, draft, interaction.user.id));
        return;
      }

      case 'accounts': {
        const accounts = await seeAccounts(payroll);
        if (accounts.length === 0) {
          await interaction.editReply({ content: "I can't see any Aeroconomy bank accounts with the FsHub token.", allowedMentions: noPings });
          return;
        }
        const shown = accounts.slice(0, 25);
        await interaction.editReply({
          content: [
            '💷 **The accounts the bot can see** (with the FsHub token it was given)',
            ...shown.map((a) => `• **${plainText(truncate(a.name, 50))}**${a.type ? ` · ${plainText(a.type)}` : ''} · \`${a.number}\``),
            ...(accounts.length > shown.length ? [`…and ${accounts.length - shown.length} more.`] : []),
            'Use one as the `source-account` of `/payroll settings`, or in `/payroll test-transfer`.',
          ].join('\n'),
          allowedMentions: noPings,
        });
        return;
      }

      case 'test-transfer': {
        if (!payroll.gateway.connected) throw new UserError(NOT_CONNECTED_TEXT);
        const accounts = await seeAccounts(payroll);
        let transfer;
        try {
          transfer = planTestTransfer(accounts, interaction.options.getString('from', true), interaction.options.getString('to', true), interaction.options.getNumber('amount'));
        } catch (e) {
          if (e instanceof TestTransferError) throw new UserError(e.message);
          throw e;
        }
        await interaction.editReply({ ...askTest(ctx, interaction.user.id, guildId, panel.airlineName, transfer, panel.id), allowedMentions: noPings });
        return;
      }

      case 'history': {
        await interaction.editReply({ content: historyText(ctx, panel), allowedMentions: noPings });
        return;
      }
    }
  },

  async autocomplete(ctx, interaction: AutocompleteInteraction) {
    const q = interaction.options.getFocused().trim().toLowerCase();
    const panels = interaction.guildId ? ctx.store.listPanels(interaction.guildId) : [];
    await interaction.respond(
      panels
        .filter((p) => !q || p.airlineName.toLowerCase().includes(q) || p.airlineAbbr?.toLowerCase().includes(q) || p.prefix.toLowerCase().includes(q))
        .slice(0, 25)
        .map((p) => ({ name: truncate(airlineLabel({ name: p.airlineName, abbr: p.airlineAbbr }), 100), value: truncate(p.prefix, 100) })),
    );
  },
};

import { randomBytes } from 'node:crypto';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  FileUploadBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  RoleSelectMenuBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type AnySelectMenuInteraction,
  type ButtonInteraction,
  type Guild,
  type MessageActionRowComponentBuilder,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { AeroconomyError } from '../../aeroconomy/http.js';
import type { BankAccount } from '../../aeroconomy/banking.js';
import type { JobView, Panel, RoleAccess } from '../../db/store.js';
import { sheetViewUrl } from '../../jobs/sheet.js';
import { ImportError } from '../../jobs/import.js';
import { AirlineSettings, SettingsError, type FleetView, type SafetyView } from '../../services/airlineSettings.js';
import { DEPART_WARNING_DEFAULT_MINUTES, DEPART_WARNING_MAX_MINUTES, DEPART_WARNING_MIN_MINUTES } from '../../services/departureWarnings.js';
import { PANEL_DAYS_MAX, PANEL_DAYS_MIN } from '../../services/jobs.js';
import { PayrollError } from '../../services/payrollService.js';
import { planTestTransfer, TEST_MAX_CENTS, TestTransferError } from '../../services/payTest.js';
import { CANCEL_REASONS, MAX_REASON_LENGTH, reasonWords } from '../../services/cancellations.js';
import { MAX_SCHEDULE_BYTES, parseContractSchedule, shortDay, weekDays, type ContractFlight } from '../../services/scheduleImport.js';
import { WriteBackError, type SheetWriteBack } from '../../services/writeback.js';
import { taskOf, type TaskDef, type TaskId } from '../../services/roleTasks.js';
import { DEFAULT_WEATHER_AIRPORTS } from '../../services/weatherAirports.js';
import { plainText, routeText, truncate } from '../../util/format.js';
import { commandInteraction, type CommandReply } from '../commandRun.js';
import { setupCommand } from '../commands/setup.js';
import type { BotContext, ComponentHandler } from '../context.js';
import { FerryError, ferryAircraftText, ferryRoute, isFromSheet, type OpenFerry } from '../../services/ferry.js';
import { cancelFlightByManager, cancelProblem, cancelSummary, flightTyped } from '../cancelFlight.js';
import { completeAsDiversion, divertable, parseDivertAirports } from '../divertOverride.js';
import { downloadAttachment } from '../attachments.js';
import { answerOrPutBack, describeError, UserError } from '../errors.js';
import { askTest } from '../payTestUi.js';
import { historyText, openList, runTimeText } from '../payrollUi.js';
import { planPayrollSettings, type PayrollInput } from '../payrollSettings.js';
import { holdsEntry, standingOfInteraction } from '../roleAccess.js';
import { noPings } from '../ui.js';
import { menuMessage } from './menu.js';
import { menuWords } from './words.js';

/**
 * The screens behind a role's task menu. Choosing a task opens a screen that only the person who chose it sees: how things stand, and buttons for what
 * can be changed. Anything that changes something is shown back first and done only when **Apply** is pressed (or a button that says what it does).
 * Permissions are read again on every press, so unticking a box takes effect on screens that are already open.
 *
 * The work itself is the same code the settings page runs, so the two cannot drift apart.
 */

type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;

interface View {
  content: string;
  components: Row[];
  files?: AttachmentBuilder[];
}

/** What a change came to. */
interface Result {
  content: string;
  components?: Row[];
  files?: AttachmentBuilder[];
  /** The thing the task works on is gone, so there is nothing to go back to. */
  final?: boolean;
}

/** A button, a drop-down of any kind, or a pop-up form that was sent. */
type Pressed = ButtonInteraction | AnySelectMenuInteraction | ModalSubmitInteraction;

interface Session {
  token: string;
  userId: string;
  guildId: string;
  accessId: number;
  task: TaskId;
  panelId: number | null;
  expires: number;
  /** What the Apply button will do, once a change has been chosen and shown. */
  pending: ((i: Pressed) => Promise<Result>) | null;
  /** What a screen remembers between presses. */
  data: { accounts?: BankAccount[]; accountsProblem?: string; fleet?: FleetView; aircraft?: string; movingId?: number; divertPick?: { jobId: number }; ferryPick?: { value: string; open?: OpenFerry; ferryId?: number }; schedule?: { name: string; flights: ContractFlight[] } | undefined };
}

/** Everything a screen needs. */
interface Cx {
  ctx: BotContext;
  s: Session;
  access: RoleAccess;
  guild: Guild;
  panel: Panel | null;
  task: TaskDef;
}

/** A button or a drop-down of any kind. */
type Clicked = ButtonInteraction | AnySelectMenuInteraction;

interface Screen {
  home(c: Cx, i: Pressed): Promise<View>;
  press?(c: Cx, action: string, i: Clicked): Promise<void>;
  submit?(c: Cx, form: string, i: ModalSubmitInteraction): Promise<void>;
}

const SESSION_MS = 30 * 60_000;
const sessions = new Map<string, Session>();

const EXPIRED = 'This screen has expired. Choose the task again from the menu. Nothing was changed.';
const WORKING = '⏳ Working…';

/* ------------------------------------------------------------------ building blocks */

const bid = (c: Cx, action: string): string => `mgr:b:${c.s.token}:${action}`;
const mid = (c: Cx, form: string): string => `mgr:m:${c.s.token}:${form}`;

const button = (c: Cx, action: string, label: string, style: ButtonStyle = ButtonStyle.Secondary, disabled = false) =>
  new ButtonBuilder().setCustomId(bid(c, action)).setLabel(label).setStyle(style).setDisabled(disabled);

const row = (...items: MessageActionRowComponentBuilder[]): Row => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...items);

const closeButton = (c: Cx, label = 'Close') => button(c, 'close', label);

const title = (c: Cx, extra?: string): string => `**${c.task.label}${c.panel ? ` · ${plainText(c.panel.airlineName)}` : ''}**${extra ? ` — ${extra}` : ''}`;

const view = (c: Cx, lines: Array<string | null | undefined>, components: Row[]): View => ({
  content: truncate([title(c), ...lines.filter((l): l is string => Boolean(l))].join('\n'), 1990),
  components,
});

const onOff = (on: boolean): string => (on ? '**On**' : '**Off**');

const select = (c: Cx, action: string, placeholder: string, options: Array<{ label: string; value: string; description?: string }>) =>
  new StringSelectMenuBuilder()
    .setCustomId(bid(c, action))
    .setPlaceholder(placeholder)
    .addOptions(options.map((o) => ({ label: truncate(o.label, 100), value: o.value, ...(o.description ? { description: truncate(o.description, 100) } : {}) })));

/* pop-up forms */

const modal = (c: Cx, form: string, heading: string, ...labels: LabelBuilder[]): ModalBuilder => new ModalBuilder().setCustomId(mid(c, form)).setTitle(truncate(heading, 45)).addLabelComponents(...labels);

function textField(id: string, label: string, o: { value?: string; placeholder?: string; required?: boolean; max?: number } = {}): LabelBuilder {
  const input = new TextInputBuilder().setCustomId(id).setStyle(TextInputStyle.Short).setRequired(o.required ?? true).setMaxLength(o.max ?? 400);
  if (o.value) input.setValue(o.value);
  if (o.placeholder) input.setPlaceholder(truncate(o.placeholder, 100));
  return new LabelBuilder().setLabel(truncate(label, 45)).setTextInputComponent(input);
}

function choiceField(id: string, label: string, options: Array<{ label: string; value: string }>, current?: string): LabelBuilder {
  const menu = new StringSelectMenuBuilder().setCustomId(id).addOptions(options.map((o) => ({ label: truncate(o.label, 100), value: o.value, default: o.value === current })));
  return new LabelBuilder().setLabel(truncate(label, 45)).setStringSelectMenuComponent(menu);
}

function channelField(id: string, label: string, required = true, current?: string | null): LabelBuilder {
  const menu = new ChannelSelectMenuBuilder().setCustomId(id).setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(required);
  if (!required) menu.setMinValues(0); // a box that may be left empty
  if (current) menu.setDefaultChannels(current);
  return new LabelBuilder().setLabel(truncate(label, 45)).setChannelSelectMenuComponent(menu);
}

function roleField(id: string, label: string, current?: string | null): LabelBuilder {
  const menu = new RoleSelectMenuBuilder().setCustomId(id).setRequired(false).setMinValues(0);
  if (current) menu.setDefaultRoles(current);
  return new LabelBuilder().setLabel(truncate(label, 45)).setRoleSelectMenuComponent(menu);
}

const textOf = (i: ModalSubmitInteraction, id: string): string => i.fields.getTextInputValue(id).trim();
const choiceOf = (i: ModalSubmitInteraction, id: string): string => i.fields.getStringSelectValues(id)[0] ?? '';
const channelOf = (i: ModalSubmitInteraction, id: string): { id: string } | null => {
  const picked = i.fields.getSelectedChannels(id)?.first() as { id: string } | null | undefined;
  return picked ? { id: picked.id } : null;
};
const roleOf = (i: ModalSubmitInteraction, id: string): { id: string } | null => {
  const picked = i.fields.getSelectedRoles(id)?.first() as { id: string } | null | undefined;
  return picked ? { id: picked.id } : null;
};

/** A whole number somebody typed, or a refusal naming the box. */
function wholeNumber(text: string, what: string): number {
  const n = Number(text.trim());
  if (text.trim() === '' || !Number.isInteger(n)) throw new UserError(`${what} has to be a whole number.`);
  return n;
}

/* ------------------------------------------------------------------ answering */

/** Show a screen in place of the one that was pressed (or privately, when a form was not opened from one). */
async function show(i: Pressed, v: View): Promise<void> {
  const payload = { content: v.content, components: v.components, files: v.files ?? [], allowedMentions: noPings };
  if (i.deferred || i.replied) {
    await i.editReply(payload);
  } else if (i.isModalSubmit() && !i.isFromMessage()) {
    await i.reply({ ...payload, flags: MessageFlags.Ephemeral });
  } else {
    await (i as ButtonInteraction).update(payload);
  }
}

/** Something that takes a moment: say so at once, and replace it with the answer. */
async function working(i: Pressed, text = WORKING): Promise<void> {
  if (!i.deferred && !i.replied) {
    if (i.isModalSubmit() && !i.isFromMessage()) await i.deferReply({ flags: MessageFlags.Ephemeral });
    else await (i as ButtonInteraction).deferUpdate();
  }
  await i.editReply({ content: text, components: [], files: [], allowedMentions: noPings });
}

/** Show a change back before it is made. */
async function ask(c: Cx, i: Pressed, lines: string[], run: (i: Pressed) => Promise<Result>, o: { label?: string; danger?: boolean; /** The button that leaves without changing anything, where "Cancel" would be confusing. */ dismiss?: string } = {}): Promise<void> {
  c.s.pending = run;
  await show(i, view(c, ['**Check before applying**', ...lines], [row(button(c, 'apply', o.label ?? 'Apply', o.danger ? ButtonStyle.Danger : ButtonStyle.Primary), button(c, 'home', 'Go back'), closeButton(c, o.dismiss ?? 'Cancel'))]));
}

const afterRows = (c: Cx, final = false): Row => (final ? row(closeButton(c, 'Done')) : row(button(c, 'home', 'Back'), closeButton(c, 'Done')));

/** The words of a refusal or failure a person can act on, or null for something unexpected. */
function refusalText(e: unknown): string | null {
  if (e instanceof UserError) return menuWords(e.message, false);
  if (e instanceof SettingsError) return e.message.replace(/\bthis page\b/g, 'the settings page').replace(/\bof the settings page\b/g, 'on the settings page');
  if (e instanceof PayrollError || e instanceof TestTransferError || e instanceof AeroconomyError || e instanceof WriteBackError) return menuWords(e.message, false);
  return null;
}

/* ------------------------------------------------------------------ the `/setup` code, run for this person */

interface Ran {
  ok: boolean;
  text: string;
  components: Row[];
  files: AttachmentBuilder[];
}

async function runSetup(c: Cx, i: Pressed, sub: string, values: Record<string, unknown> = {}): Promise<Ran> {
  const options = new Map<string, unknown>();
  if (c.panel && sub !== 'panel-add') options.set('airline', c.panel.prefix);
  for (const [name, value] of Object.entries(values)) if (value !== null && value !== undefined && value !== '') options.set(name, value);
  const { interaction, replies } = commandInteraction({ sub, guild: c.guild, user: i.user, channelId: c.panel?.channelId ?? null, values: options });
  try {
    await setupCommand.execute(c.ctx, interaction);
  } catch (e) {
    const text = refusalText(e) ?? describeError(e, c.ctx.log);
    return { ok: false, text, components: [], files: [] };
  }
  const last: CommandReply | undefined = replies.at(-1);
  c.ctx.log.info(`Task menu: ${sub} by ${i.user.id}`);
  return { ok: true, text: menuWords(last?.content ?? 'Done.'), components: (last?.components ?? []) as Row[], files: (last?.files ?? []) as AttachmentBuilder[] };
}

/** Show what a command said, whole. */
async function fullResult(c: Cx, i: Pressed, sub: string, values: Record<string, unknown> = {}): Promise<Result> {
  const r = await runSetup(c, i, sub, values);
  return { content: r.ok ? r.text : `⚠️ ${r.text}`, components: r.components, files: r.files };
}

/** After a simple setting: "Saved", how it stands now, and any warning the command gave. */
async function savedResult(c: Cx, i: Pressed, sub: string, values: Record<string, unknown>, now: (panel: Panel) => string[]): Promise<Result> {
  const r = await runSetup(c, i, sub, values);
  if (!r.ok) return { content: `⚠️ ${r.text}` };
  const warnings = r.text.split('\n').filter((l) => l.trimStart().startsWith('⚠️'));
  const panel = c.panel ? c.ctx.store.getPanel(c.panel.id) : null;
  return { content: ['✅ **Saved.**', ...(panel ? now(panel) : []), ...warnings].join('\n') };
}

/* ------------------------------------------------------------------ flights */

const refreshScreen: Screen = {
  async home(c) {
    c.s.pending = (i) => fullResult(c, i, 'refresh');
    return view(c, ['Reads the flights again and redraws the panel now.'], [row(button(c, 'apply', 'Apply', ButtonStyle.Primary), closeButton(c, 'Cancel'))]);
  },
};

interface Held {
  value: string;
  label: string;
  who: string;
  code: string;
  leg: number | null;
  /** Set for a ferry flight (`code` is then its route). */
  ferryId?: number;
}

function heldFlights(c: Cx): Held[] {
  const out: Held[] = [];
  for (const v of c.ctx.jobs.open((c.panel as Panel).id)) {
    const taken = v.legs.filter((l) => l.holder);
    if (taken.length === 0) continue;
    const route = `${v.legs[0]?.dep} → ${v.legs.at(-1)?.arr}`;
    const holders = new Set(taken.map((l) => l.holder!.discordId));
    if (holders.size === 1) {
      const h = taken[0]!.holder!;
      out.push({ value: `${v.job.code}|all`, label: `${v.job.code} · ${route} · ${h.username}`, who: h.discordId, code: v.job.code, leg: null });
    } else {
      for (const l of taken) out.push({ value: `${v.job.code}|${l.legNo}`, label: `${v.job.code} leg ${l.legNo} · ${l.dep} → ${l.arr} · ${l.holder!.username}`, who: l.holder!.discordId, code: v.job.code, leg: l.legNo });
    }
  }
  // Ferry flights asked for and not yet flown.
  for (const f of c.ctx.store.listFerries((c.panel as Panel).id, ['pending', 'approved'])) {
    out.push({ value: `ferry|${f.id}`, label: `Ferry ${ferryRoute(f)} · ${ferryAircraftText(f)} · ${f.username} · ${f.status === 'pending' ? 'waiting' : isFromSheet(f) ? 'taken' : 'approved'}`, who: f.discordId, code: ferryRoute(f), leg: null, ferryId: f.id });
  }
  return out;
}

/** A drop-down of airlines, with pages when there are more than Discord's 25 to a drop-down. */
function airlinePicker(c: Cx, panels: Panel[], page: number, pick: string, turn: string, back: boolean): View {
  const pages = Math.max(1, Math.ceil(panels.length / 25));
  const at = Math.min(Math.max(0, page), pages - 1);
  const shown = panels.slice(at * 25, at * 25 + 25);
  const nav = pages > 1 ? [button(c, `${turn}:${at - 1}`, '◀', ButtonStyle.Secondary, at === 0), button(c, `${turn}:${at + 1}`, '▶', ButtonStyle.Secondary, at >= pages - 1)] : [];
  return view(c, ['Which airline?', pages > 1 ? `Page ${at + 1} of ${pages}` : null], [
    row(select(c, pick, 'Choose the airline', shown.map((p) => ({ label: p.airlineName, value: String(p.id) })))),
    row(...nav, ...(back ? [button(c, 'home', 'Go back')] : []), closeButton(c, 'Cancel')),
  ]);
}

const airlinesOf = (c: Pick<Cx, 'ctx' | 'access' | 'guild'>): Panel[] => c.access.panelIds.map((id) => c.ctx.store.getPanel(id)).filter((p): p is Panel => p !== null && p.guildId === c.guild.id);

function releaseView(c: Cx, page: number): View {
  const all = heldFlights(c);
  if (all.length === 0) return view(c, ['Nobody holds a flight right now, and no ferry flight is waiting or approved.'], [row(closeButton(c))]);
  const pages = Math.ceil(all.length / 25);
  const at = Math.min(Math.max(0, page), pages - 1);
  const rows = [row(select(c, 'pick', 'Choose the flight', all.slice(at * 25, at * 25 + 25).map((h) => ({ label: h.label, value: h.value }))))];
  const nav = pages > 1 ? [button(c, `page:${at - 1}`, '◀', ButtonStyle.Secondary, at === 0), button(c, `page:${at + 1}`, '▶', ButtonStyle.Secondary, at >= pages - 1)] : [];
  rows.push(row(...nav, closeButton(c, 'Cancel')));
  return view(c, ['Choose the flight, or the ferry flight, to take a pilot off.', pages > 1 ? `Page ${at + 1} of ${pages}` : null], rows);
}

const releaseScreen: Screen = {
  async home(c) {
    return releaseView(c, 0);
  },
  async press(c, action, i) {
    if (action.startsWith('page:')) return show(i, releaseView(c, Number(action.slice(5))));
    if (action !== 'pick' || !i.isStringSelectMenu()) return;
    const held = heldFlights(c).find((h) => h.value === i.values[0]);
    if (!held) return show(i, releaseView(c, 0));
    if (held.ferryId !== undefined) {
      const id = held.ferryId;
      const back = isFromSheet(c.ctx.store.getFerry(id) ?? { decidedBy: null });
      await ask(
        c,
        i,
        [`Remove <@${held.who}>'s ferry flight **${held.code}**?`, back ? 'It goes back to OPEN on the Ferry Flights tab (or comes off it, if its time limit has passed), and they are told in a private message.' : 'The row comes off the Ferry Flights tab, and they are told in a private message.'],
        async (p) => {
          const ferry = c.ctx.store.getFerry(id);
          const desk = c.ctx.ferries;
          if (!desk || !ferry || ferry.panelId !== (c.panel as Panel).id || (ferry.status !== 'pending' && ferry.status !== 'approved')) return { content: 'That ferry flight is no longer open, so nothing was changed.' };
          const removed = await desk.withdraw(c.ctx, ferry, { id: p.user.id, name: p.user.globalName ?? p.user.username });
          return { content: removed ? (removed === 'reopened' ? `✅ Took the pilot off the ferry flight **${held.code}**. It is OPEN on the sheet again, and the pilot has been told.` : `✅ Removed the ferry flight **${held.code}**. It is off the sheet, and the pilot has been told.`) : 'That ferry flight is no longer open, so nothing was changed.' };
        },
        { danger: true },
      );
      return;
    }
    await ask(c, i, [`Remove <@${held.who}> from **${held.code}**${held.leg === null ? '' : ` (leg ${held.leg})`}?`, 'They are told in a private message, and the flight opens again.'], (p) => fullResult(c, p, 'release', { code: held.code, leg: held.leg }));
  },
};

/* ------------------------------------------------------------------ cancelling a flight */

/** Flights with a pilot or a backup, soonest first: the ones whose cancelling someone has to be told about. Any other open flight is cancelled by typing its ID. */
function cancelView(c: Cx, page: number): View {
  const panel = c.panel as Panel;
  const problem = cancelProblem(c.ctx, panel);
  if (problem) return view(c, [problem], [row(closeButton(c))]);
  const held = c.ctx.jobs.open(panel.id).filter((v) => v.legs.some((l) => l.holder) || v.backup);
  const pages = Math.max(1, Math.ceil(held.length / 25));
  const at = Math.min(Math.max(0, page), pages - 1);
  const rows: Row[] = [];
  if (held.length > 0) {
    rows.push(row(select(c, 'pick', 'A flight with a pilot', held.slice(at * 25, at * 25 + 25).map((v) => ({ label: `${v.job.code} · ${routeText(v.legs)} · ${[...new Set(v.legs.flatMap((l) => (l.holder ? [l.holder.username] : [])))].join(', ') || `backup ${v.backup?.username ?? ''}`}`, value: String(v.job.id) })))));
  }
  const nav = pages > 1 ? [button(c, `page:${at - 1}`, '◀', ButtonStyle.Secondary, at === 0), button(c, `page:${at + 1}`, '▶', ButtonStyle.Secondary, at >= pages - 1)] : [];
  rows.push(row(...nav, button(c, 'type', 'Type a flight ID', ButtonStyle.Primary), closeButton(c, 'Close')));
  return view(
    c,
    [
      'Choose the flight to cancel, or type its ID. The pilot (if any) is taken off it and told in a private message that management cancelled it and to contact them. In the sheet its Pilot cell becomes CANCELLED and its Flight Completed box is ticked.',
      held.length === 0 ? 'No flight has a pilot or a backup right now, so type the ID of the flight.' : pages > 1 ? `Page ${at + 1} of ${pages}` : null,
    ],
    rows,
  );
}

/** Why the flight is being cancelled: a drop-down of the usual reasons, and "Other", which asks what it was. */
async function askWhy(c: Cx, i: Pressed, flight: JobView): Promise<void> {
  await show(
    i,
    view(
      c,
      [`Why is **${flight.job.code}** (${routeText(flight.legs)}) being cancelled?`, "The reason goes in the airline's next Operations Update."],
      [row(select(c, `why:${flight.job.id}`, 'Choose the reason', CANCEL_REASONS.map((r) => ({ label: r.label, value: r.value, description: r.description })))), row(button(c, 'home', 'Go back'), closeButton(c, 'Keep the flight'))],
    ),
  );
}

/** The flight a reason is being asked for: still open on this panel, or null (and the list is shown again). */
function openFlight(c: Cx, jobId: number): JobView | null {
  const flight = c.ctx.store.getJobView(jobId);
  return flight && flight.job.panelId === (c.panel as Panel).id && flight.job.status === 'open' && flight.job.completedAt === null ? flight : null;
}

async function askToCancel(c: Cx, i: Pressed, flight: JobView, reason: string): Promise<void> {
  const panel = c.panel as Panel;
  const jobId = flight.job.id;
  await ask(c, i, cancelSummary(c.ctx, panel, flight, reason), async (p) => ({ content: await cancelFlightByManager(c.ctx, panel, jobId, { id: p.user.id }, reason) }), { label: 'Cancel the flight', danger: true, dismiss: 'Keep the flight' });
}

const cancelFlightScreen: Screen = {
  async home(c) {
    return cancelView(c, 0);
  },
  async press(c, action, i) {
    if (action.startsWith('page:')) return show(i, cancelView(c, Number(action.slice(5))));
    if (action === 'type') {
      await i.showModal(modal(c, 'id', 'Which flight?', textField('code', 'Flight ID', { placeholder: 'As on the panel, e.g. SKY123 or SKY123-17NOV', max: 40 })));
      return;
    }
    if (action === 'pick' && i.isStringSelectMenu()) {
      const flight = openFlight(c, Number(i.values[0]));
      if (!flight) return show(i, cancelView(c, 0));
      return askWhy(c, i, flight);
    }
    if (action.startsWith('why:') && i.isStringSelectMenu()) {
      const jobId = Number(action.slice(4));
      const flight = openFlight(c, jobId);
      if (!flight) return show(i, cancelView(c, 0));
      const value = i.values[0] ?? '';
      // "Other" asks what it was; the others are the words they are.
      if (value === 'other') {
        await i.showModal(modal(c, `other:${jobId}`, 'Why is it cancelled?', textField('why', 'The reason', { placeholder: 'e.g. Aircraft unserviceable', max: MAX_REASON_LENGTH })));
        return;
      }
      const reason = reasonWords(value);
      if (!reason) return askWhy(c, i, flight);
      await askToCancel(c, i, flight, reason);
    }
  },
  async submit(c, form, i) {
    if (form.startsWith('other:')) {
      const flight = openFlight(c, Number(form.slice(6)));
      if (!flight) return show(i, cancelView(c, 0));
      const reason = reasonWords('other', textOf(i, 'why'));
      if (!reason) throw new UserError('Say what the reason is, in a few words.');
      await askToCancel(c, i, flight, reason);
      return;
    }
    await askWhy(c, i, flightTyped(c.ctx, c.panel as Panel, textOf(i, 'code')));
  },
};

/* ------------------------------------------------------------------ a flight that diverted */

function divertView(c: Cx, page: number): View {
  const all = divertable(c.ctx, (c.panel as Panel).id);
  if (all.length === 0) {
    return view(c, ['No flight is waiting to be completed. A flight is listed here when one pilot holds every leg of it, it has started, and it is not completed yet.', 'A flight only the airline\'s sheet names a pilot for is not listed: the pilot has to reserve it first.'], [row(closeButton(c))]);
  }
  const pages = Math.ceil(all.length / 25);
  const at = Math.min(Math.max(0, page), pages - 1);
  const options = all.slice(at * 25, at * 25 + 25).map((v) => ({ label: `${v.job.code} · ${routeText(v.legs)} · ${v.legs[0]?.holder?.username ?? ''}`, value: String(v.job.id) }));
  const nav = pages > 1 ? [button(c, `page:${at - 1}`, '◀', ButtonStyle.Secondary, at === 0), button(c, `page:${at + 1}`, '▶', ButtonStyle.Secondary, at >= pages - 1)] : [];
  return view(c, ['Choose the flight that diverted. FsHub does not have to show it: your word is taken for it, and you say which airport it diverted to.', pages > 1 ? `Page ${at + 1} of ${pages}` : null], [row(select(c, 'pick', 'Choose the flight', options)), row(...nav, closeButton(c, 'Cancel'))]);
}

const divertScreen: Screen = {
  async home(c) {
    c.s.data.divertPick = undefined;
    return divertView(c, 0);
  },
  async press(c, action, i) {
    if (action.startsWith('page:')) return show(i, divertView(c, Number(action.slice(5))));
    if (action !== 'pick' || !i.isStringSelectMenu()) return;
    const flight = divertable(c.ctx, (c.panel as Panel).id).find((v) => String(v.job.id) === i.values[0]);
    if (!flight) return show(i, divertView(c, 0));
    c.s.data.divertPick = { jobId: flight.job.id };
    await i.showModal(modal(c, 'airport', 'Where did it divert to?', textField('airports', 'Airport it diverted to (ICAO)', { placeholder: 'RJTT, or two codes: RJTT RJAA', max: 30 })));
  },
  async submit(c, _form, i) {
    const flight = c.s.data.divertPick ? divertable(c.ctx, (c.panel as Panel).id).find((v) => v.job.id === c.s.data.divertPick?.jobId) : undefined;
    if (!flight) throw new UserError("That flight can't be completed this way any more. Choose it again.");
    const airports = parseDivertAirports(textOf(i, 'airports'), flight.legs.at(-1)?.arr ?? '');
    const holder = flight.legs[0]?.holder;
    await ask(
      c,
      i,
      [
        `Complete **${flight.job.code}** (${routeText(flight.legs)}) for <@${holder?.discordId}> as a flight that diverted via **${airports.join(', ')}**?`,
        'Your word is taken for it: nothing is checked against FsHub. It is ticked in the airline\'s sheet where the bot writes to it, shown as completed on the panel, and the pilot is told.',
      ],
      async (p) => ({ content: await completeAsDiversion(c.ctx, c.panel as Panel, flight.job.id, airports, { id: p.user.id, client: p.client }) }),
      { label: 'Complete it' },
    );
  },
};

/* ------------------------------------------------------------------ ferry flights */

interface FerryItem {
  value: string;
  label: string;
  open?: OpenFerry;
  ferryId?: number;
}

/** Every ferry flight on the airline's tab or on record for it: the open rows (OPEN), and those a pilot has asked for or taken. */
async function ferryItems(c: Cx): Promise<{ items: FerryItem[]; unreadable: boolean }> {
  const panel = c.panel as Panel;
  const open = c.ctx.ferries ? await c.ctx.ferries.service.openFerries(panel, true) : null;
  const items: FerryItem[] = [];
  for (const o of open ?? []) {
    const what = [o.aircraft, o.tail].filter(Boolean).join(' ');
    items.push({ value: `open|${o.row}|${o.dep}-${o.arr}`, open: o, label: `OPEN · ${o.dep} → ${o.arr}${what ? ` · ${what}` : ''}${o.lapsed ? ' · time passed' : ''}` });
  }
  for (const f of c.ctx.store.listFerries(panel.id, ['pending', 'approved'])) {
    items.push({ value: `ferry|${f.id}`, ferryId: f.id, label: `${f.username} · ${ferryRoute(f)} · ${ferryAircraftText(f)} · ${f.status === 'pending' ? 'waiting' : isFromSheet(f) ? 'taken' : 'approved'}` });
  }
  return { items, unreadable: open === null };
}

async function ferryHome(c: Cx, page: number): Promise<View> {
  const desk = c.ctx.ferries;
  const panel = c.panel as Panel;
  if (!desk) return view(c, ['Ferry flights are not available in this copy of the bot.'], [row(closeButton(c))]);
  const why = desk.service.unavailable(panel);
  if (why) return view(c, [`Ferry flights are not set up for this airline: ${why}.`], [row(closeButton(c))]);
  const { items, unreadable } = await ferryItems(c);
  const warning = unreadable ? "⚠️ I couldn't read the Ferry Flights tab just now, so its open ferry flights are not listed." : null;
  if (items.length === 0) return view(c, [warning, 'There are no ferry flights to manage. Send me `add ferry` in a direct message to add one.'], [row(closeButton(c))]);
  const pages = Math.ceil(items.length / 25);
  const at = Math.min(Math.max(0, page), pages - 1);
  const nav = pages > 1 ? [button(c, `page:${at - 1}`, '◀', ButtonStyle.Secondary, at === 0), button(c, `page:${at + 1}`, '▶', ButtonStyle.Secondary, at >= pages - 1)] : [];
  return view(c, ['Choose the ferry flight.', warning, pages > 1 ? `Page ${at + 1} of ${pages}` : null], [
    row(select(c, 'pick', 'Choose the ferry flight', items.slice(at * 25, at * 25 + 25).map((x) => ({ label: x.label, value: x.value })))),
    row(...nav, closeButton(c, 'Cancel')),
  ]);
}

function ferryDetail(c: Cx, pick: NonNullable<Session['data']['ferryPick']>): View {
  const f = pick.ferryId === undefined ? null : c.ctx.store.getFerry(pick.ferryId);
  const buttons: ButtonBuilder[] = [];
  const lines: string[] = [];
  if (pick.open) {
    const o = pick.open;
    const what = [o.aircraft, o.tail].filter(Boolean).join(' ');
    lines.push(`**OPEN** ferry flight **${o.dep} → ${o.arr}**${what ? ` in the **${plainText(what)}**` : ''}${o.nm === null ? '' : `, ${Math.round(o.nm).toLocaleString('en-US')} nm`}. Nobody has taken it.`);
    lines.push(o.landBy === null ? 'Its row has no time limit: a pilot who takes it has 48 hours.' : `${o.lapsed ? 'Its time limit passed' : 'It has to be landed by'} <t:${Math.floor(o.landBy / 1000)}:F>.`);
    if (!o.lapsed) buttons.push(button(c, 'assign', 'Give to a pilot', ButtonStyle.Primary));
    buttons.push(button(c, 'route', 'Change route'));
  } else if (f) {
    lines.push(`**${ferryRoute(f)}** in the **${plainText(ferryAircraftText(f))}**, ${f.status === 'pending' ? 'asked for by' : 'held by'} <@${f.discordId}> (${plainText(f.pilotName)}).`);
    lines.push(f.status === 'pending' ? 'It is waiting for a manager to approve it.' : f.deadline === null ? '' : `It has to be landed by <t:${Math.floor(f.deadline / 1000)}:F>.`);
    if (f.status === 'approved') buttons.push(button(c, 'route', 'Change route'));
  } else lines.push('That ferry flight is gone.');
  if (pick.open || f) buttons.push(button(c, 'remove', 'Remove', ButtonStyle.Danger));
  buttons.push(button(c, 'home', 'Back'));
  if (buttons.length < 5) buttons.push(closeButton(c, 'Close'));
  return view(c, lines, [row(...buttons)]);
}

const ferryScreen: Screen = {
  async home(c) {
    c.s.data.ferryPick = undefined;
    return ferryHome(c, 0);
  },
  async press(c, action, i) {
    const desk = c.ctx.ferries;
    const panel = c.panel as Panel;
    if (action.startsWith('page:')) return show(i, await ferryHome(c, Number(action.slice(5))));
    if (action === 'pick' && i.isStringSelectMenu()) {
      const item = (await ferryItems(c)).items.find((x) => x.value === i.values[0]);
      if (!item) return show(i, await ferryHome(c, 0));
      c.s.data.ferryPick = { value: item.value, ...(item.open ? { open: item.open } : {}), ...(item.ferryId === undefined ? {} : { ferryId: item.ferryId }) };
      return show(i, ferryDetail(c, c.s.data.ferryPick));
    }
    const pick = c.s.data.ferryPick;
    if (!desk || !pick) return show(i, await ferryHome(c, 0));
    if (action === 'assign') {
      const who = new LabelBuilder().setLabel('Pilot').setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('user'));
      await i.showModal(modal(c, 'assign', 'Give the ferry to a pilot', who));
      return;
    }
    if (action === 'route') {
      const now = pick.open ?? (pick.ferryId === undefined ? null : c.ctx.store.getFerry(pick.ferryId));
      if (!now) return show(i, await ferryHome(c, 0));
      await i.showModal(modal(c, 'route', 'Change the route', textField('dep', 'Departure airport (ICAO)', { value: now.dep, max: 4 }), textField('arr', 'Destination airport (ICAO)', { value: now.arr, max: 4 })));
      return;
    }
    if (action !== 'remove') return;
    const held = pick.ferryId === undefined ? null : c.ctx.store.getFerry(pick.ferryId);
    const what = pick.open ? `the open ferry flight **${pick.open.dep} → ${pick.open.arr}**` : held ? `<@${held.discordId}>'s ferry flight **${ferryRoute(held)}**` : 'that ferry flight';
    await ask(
      c,
      i,
      [`Remove ${what}?`, pick.open ? 'Its row on the Ferry Flights tab is emptied. Nobody has taken it, so nobody is told.' : held && isFromSheet(held) ? 'It goes back to OPEN on the Ferry Flights tab (or comes off it, if its time limit has passed), and the pilot is told in a private message.' : 'The row comes off the Ferry Flights tab, and the pilot is told in a private message.'],
      async (p) => {
        try {
          if (pick.open) {
            await desk.service.removeOpen(panel, pick.open);
            return { content: `✅ Removed the open ferry flight **${pick.open.dep} → ${pick.open.arr}**. Its row is empty again.` };
          }
          const ferry = pick.ferryId === undefined ? null : c.ctx.store.getFerry(pick.ferryId);
          if (!ferry || ferry.panelId !== panel.id || (ferry.status !== 'pending' && ferry.status !== 'approved')) return { content: 'That ferry flight is no longer open, so nothing was changed.' };
          const removed = await desk.withdraw(c.ctx, ferry, { id: p.user.id, name: p.user.globalName ?? p.user.username });
          if (!removed) return { content: 'That ferry flight is no longer open, so nothing was changed.' };
          return { content: removed === 'reopened' ? `✅ Took the pilot off the ferry flight **${ferryRoute(ferry)}**. It is OPEN on the sheet again, and the pilot has been told.` : `✅ Removed the ferry flight **${ferryRoute(ferry)}**. It is off the sheet, and the pilot has been told.` };
        } catch (e) {
          if (e instanceof FerryError) return { content: `⚠️ ${e.message}` };
          throw e;
        }
      },
      { danger: true },
    );
  },
  async submit(c, form, i) {
    const desk = c.ctx.ferries;
    const panel = c.panel as Panel;
    const pick = c.s.data.ferryPick;
    if (!desk || !pick) throw new UserError('Choose the ferry flight first.');
    if (form === 'assign') {
      const open = pick.open;
      if (!open) throw new UserError('Only an open ferry flight can be given to a pilot.');
      const user = i.fields.getSelectedUsers('user')?.first();
      if (!user) throw new UserError('Choose the pilot.');
      await ask(
        c,
        i,
        [`Give the open ferry flight **${open.dep} → ${open.arr}** to <@${user.id}>?`, 'Their name goes on its row of the Ferry Flights tab, it is theirs at once, and they are told in a private message.'],
        async () => {
          try {
            // Their server name is only used for the sheet, if the bot has no name for them yet; without it their Discord name is used.
            const member = await Promise.resolve().then(() => c.guild.members.fetch(user.id)).catch(() => null);
            const { ferry, told } = await desk.assignOpen(c.ctx, panel, open, user, member?.displayName ?? null);
            return { content: `✅ **${ferryRoute(ferry)}** is now <@${user.id}>'s. ${told ? 'They have been told.' : "⚠️ I couldn't message them: please tell them."}` };
          } catch (e) {
            if (e instanceof FerryError) return { content: `⚠️ ${e.message}` };
            throw e;
          }
        },
      );
      return;
    }
    if (form !== 'route') return;
    const dep = textOf(i, 'dep').toUpperCase();
    const arr = textOf(i, 'arr').toUpperCase();
    if (!/^[A-Z]{4}$/.test(dep) || !/^[A-Z]{4}$/.test(arr)) throw new UserError('An airport code is four letters, like `EGLL`.');
    if (dep === arr) throw new UserError('The destination has to be a different airport.');
    const unknown = await desk.service.unknownAirports([dep, arr]);
    if (unknown.length > 0) throw new UserError(`I don't know an airport called ${unknown.join(' or ')}.`);
    const now = pick.open ?? (pick.ferryId === undefined ? null : c.ctx.store.getFerry(pick.ferryId));
    if (!now) throw new UserError('That ferry flight is gone.');
    const held = pick.open ? null : c.ctx.store.getFerry(pick.ferryId as number);
    await ask(
      c,
      i,
      [`Change the ferry flight **${now.dep} → ${now.arr}** to **${dep} → ${arr}**?`, held ? 'The row and the pilot\'s record change, and the pilot is told: they have to fly the new route.' : 'Its row on the Ferry Flights tab changes. Nobody has taken it, so nobody is told.'],
      async () => {
        try {
          if (pick.open) {
            await desk.service.changeOpenRoute(panel, pick.open, dep, arr);
            return { content: `✅ The open ferry flight is now **${dep} → ${arr}**. Open the list again to see it.` };
          }
          const ferry = c.ctx.store.getFerry(pick.ferryId as number);
          if (!ferry || ferry.panelId !== panel.id) return { content: 'That ferry flight is gone, so nothing was changed.' };
          const { ferry: changed, told } = await desk.changeHeldRoute(c.ctx, ferry, dep, arr);
          return { content: `✅ The ferry flight is now **${ferryRoute(changed)}**. ${told ? 'The pilot has been told.' : "⚠️ I couldn't message the pilot: please tell them."}` };
        } catch (e) {
          if (e instanceof FerryError) return { content: `⚠️ ${e.message}` };
          throw e;
        }
      },
    );
  },
};

const importScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    if (panel.sheetId) return view(c, ['This airline reads its flights from a Google Sheet, so a file would be overwritten. To use a file, stop using the sheet first (**Change the Google Sheet connection**).'], [row(closeButton(c))]);
    return view(c, ['Upload the **full** list of flights (CSV or JSON). Flights that are not in the file are closed.'], [row(button(c, 'upload', 'Upload a file', ButtonStyle.Primary), button(c, 'example', 'Get an example file'), closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    if (action === 'upload') {
      const field = new LabelBuilder().setLabel('Flight list file').setDescription('CSV or JSON, up to 256 KB').setFileUploadComponent(new FileUploadBuilder().setCustomId('file').setRequired(true));
      return void (await i.showModal(modal(c, 'upload', 'Upload a flight list', field)));
    }
    if (action === 'example') {
      await working(i);
      const r = await fullResult(c, i, 'template');
      await show(i, { content: r.content, components: [afterRows(c)], ...(r.files ? { files: r.files } : {}) });
    }
  },
  async submit(c, _form, i) {
    const file = i.fields.getUploadedFiles('file')?.first();
    if (!file) throw new UserError('Attach a file first.');
    const attached = { name: file.name, size: file.size, url: file.url };
    await ask(c, i, [`Load **${plainText(truncate(file.name, 60))}** into this airline?`, 'Flights that are not in the file are closed, and anyone holding one is told.'], (p) => fullResult(c, p, 'import', { file: attached }));
  },
};

/* ------------------------------------------------------------------ clearing the sheet, and importing a week of flights */

/** Why the airline's schedule sheet can't be changed from here, or null when it can. */
function sheetWriteProblem(c: Cx, panel: Panel): string | null {
  if (!panel.sheetId) return "This airline doesn't read its flights from a Google Sheet, so there is no sheet to change. (**Change the Google Sheet connection** links one.)";
  if (!c.ctx.writeback) return "I can't change the sheet: this bot has no Google key. Whoever runs the bot sets that up once (the Google Sheet write-back guide explains how).";
  if (!panel.writeback) return 'Writing into the sheet is turned off for this airline, so I will not change it. Turn it on under **Change the Google Sheet connection** first.';
  return null;
}

const dateStamp = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const countOf = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** After the sheet has changed: read it again now (Google's public copy of a tab can be a few seconds behind what was written), and redraw the panel. */
async function readAgain(c: Cx, panel: Panel, expectNew: number): Promise<{ added: number; updated: number; warnings: string[]; problem: string | null }> {
  let added = 0;
  let updated = 0;
  let warnings: string[] = [];
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await (c.ctx.writeback as SheetWriteBack).pause(3);
      const r = await c.ctx.refresher.refresh(panel);
      added += r.added;
      updated += r.updated;
      warnings = r.warnings;
      if (added >= expectNew) break;
    }
    await c.ctx.panels.refresh(panel.id);
    return { added, updated, warnings, problem: null };
  } catch (e) {
    c.ctx.log.warn(`Reading ${panel.airlineName}'s sheet again after a change from the task menu failed: ${e instanceof Error ? e.message : String(e)}`);
    return { added, updated, warnings, problem: "I couldn't read the sheet again just now, so the panel will catch up with the next hourly check (or use **Update the flight list now**)." };
  }
}

const clearSheetScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    const problem = sheetWriteProblem(c, panel);
    if (problem) return view(c, [problem], [row(closeButton(c))]);
    const plan = await (c.ctx.writeback as SheetWriteBack).previewClear(panel);
    if (plan.kind === 'problem') return view(c, [`⚠️ ${plan.message}`], [row(closeButton(c))]);
    const open = c.ctx.store.listOpenJobViews(panel.id);
    return view(
      c,
      [
        `Sheet: [open it](${sheetViewUrl({ id: panel.sheetId as string, gid: panel.sheetGid })})`,
        'This takes **every flight and everything typed against it** (pilots, aircraft, ticks, profit, pay and deductions) out of the schedule tab, ready for a new schedule.',
        'The heading row, the formatting and colours, and any formulas stay as they are.',
        plan.flights === 0 ? 'The sheet has **no flights** in it now.' : `The sheet has **${countOf(plan.flights, 'flight')}** in it now.`,
        open.length > 0 ? `The panel has ${countOf(open.length, 'open flight')}, and ${open.length === 1 ? 'it is' : 'they are'} closed too.` : '',
      ],
      [row(button(c, 'clear', 'Clear the sheet…', ButtonStyle.Danger), closeButton(c, 'Cancel'))],
    );
  },
  async press(c, action, i) {
    if (action !== 'clear') return;
    await working(i);
    const panel = c.panel as Panel;
    const problem = sheetWriteProblem(c, panel);
    if (problem) return void (await show(i, view(c, [problem], [row(closeButton(c))])));
    const wb = c.ctx.writeback as SheetWriteBack;
    const plan = await wb.previewClear(panel);
    if (plan.kind === 'problem') return void (await show(i, view(c, [`⚠️ ${plan.message}`], [row(closeButton(c))])));
    const open = c.ctx.store.listOpenJobViews(panel.id);
    const held = new Set(open.flatMap((v) => v.legs.filter((l) => l.holder).map((l) => l.holder?.discordId))).size;
    await ask(
      c,
      i,
      [
        `Clear the schedule sheet of the **${plainText(panel.airlineName)}** airline?`,
        `**${countOf(plan.flights, 'flight')}** will be removed from the sheet with everything typed against them (${countOf(plan.cells, 'cell')}), pay included.`,
        plan.unpaid !== null && plan.unpaid > 0 ? `⚠️ **${countOf(plan.unpaid, 'flight')}** ${plan.unpaid === 1 ? 'has' : 'have'} a pilot pay in the sheet that is **not ticked as paid**. That pay is gone from the sheet once it is cleared.` : '',
        'The heading row, formatting, colours and formulas stay. A copy of the sheet as it is now is attached to the answer.',
        open.length > 0 ? `The panel's ${countOf(open.length, 'open flight')} are closed${held > 0 ? `, and the ${countOf(held, 'pilot')} holding a flight ${held === 1 ? 'is' : 'are'} told` : ''}.` : '',
        '**This cannot be undone from here.**',
      ],
      async () => {
        const fresh = c.ctx.store.getPanel(panel.id) ?? panel;
        const stopped = sheetWriteProblem(c, fresh);
        if (stopped) return { content: `⚠️ ${stopped} Nothing was changed.` };
        const { plan: done, backup, left } = await wb.clearSchedule(fresh);
        const file = new AttachmentBuilder(Buffer.from(backup, 'utf8'), { name: `schedule-before-clear-${dateStamp(c.ctx.now())}.csv` });
        if (left > 0) {
          return {
            content: [
              `⚠️ The sheet was cleared, but ${countOf(left, 'cell')} still held something afterwards (somebody may have been typing in it). The panel has **not** been changed. Run **Clear sheet** again to finish.`,
              'A copy of the sheet from before is attached.',
            ].join('\n'),
            files: [file],
          };
        }
        // The sheet is empty now, so the panel's flights are closed here: reading an empty sheet is refused while flights are still to come (it is
        // usually a mistake), and these are not.
        const r = c.ctx.jobs.sync(fresh.id, []);
        c.ctx.store.updatePanel(fresh.id, { lastRefreshAt: c.ctx.now(), lastRefreshError: null, lastRefreshNote: null });
        let redrawn = true;
        try {
          await c.ctx.panels.refresh(fresh.id);
        } catch (e) {
          redrawn = false;
          c.ctx.log.warn(`Redrawing ${fresh.airlineName}'s panel after clearing its sheet failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        c.ctx.log.info(`Task menu: clear-sheet on ${fresh.airlineName} by ${i.user.id}: ${done.flights} flight(s), ${done.cells} cell(s); ${r.removed} panel flight(s) closed`);
        return {
          content: [
            done.cells === 0 ? '✅ The sheet had nothing in it to clear.' : `✅ **Sheet cleared.** ${countOf(done.flights, 'flight')} removed (${countOf(done.cells, 'cell')}); the headings, formatting, colours and formulas are as they were.`,
            r.removed > 0 ? `The panel's ${countOf(r.removed, 'open flight')} ${r.removed === 1 ? 'was' : 'were'} closed${r.released.length > 0 ? `, and ${countOf(r.released.length, 'pilot')} told their reservation was released` : ''}.` : '',
            !redrawn ? "⚠️ I couldn't redraw the panel just now; it will catch up shortly." : '',
            done.cells > 0 ? 'A copy of the sheet from before is attached. Keep it if the pay in it has not all been sent.' : '',
            'To fill it again, use **Import schedule**.',
          ]
            .filter(Boolean)
            .join('\n'),
          files: done.cells > 0 ? [file] : [],
        };
      },
      { label: 'Clear the sheet', danger: true },
    );
  },
};

/** The preview of the next week of the schedule file this person uploaded: what would be added, or why nothing would be. */
async function weekPreview(c: Cx): Promise<View> {
  const panel = c.panel as Panel;
  const file = c.s.data.schedule;
  const problem = sheetWriteProblem(c, panel);
  if (problem) return view(c, [problem], [row(closeButton(c))]);
  if (!file) return view(c, ['Upload the schedule file first.'], [row(button(c, 'upload', 'Upload the CSV file', ButtonStyle.Primary), closeButton(c))]);
  const wb = c.ctx.writeback as SheetWriteBack;
  const plan = await wb.previewImport(panel, file.flights);
  const another = button(c, 'upload', 'Use a different file');
  const name = `**${plainText(truncate(file.name, 60))}**`;
  if (plan.kind === 'problem') return view(c, [`⚠️ ${plan.message}`, 'Nothing was changed.'], [row(another, closeButton(c))]);
  if (plan.kind === 'old') {
    return view(
      c,
      [
        `⚠️ **This schedule is old.** Every week in ${name} is already in the sheet, or is over, so there is nothing new to import. Nothing was changed.`,
        `The file has ${countOf(plan.flights, 'flight')}, with landing windows from ${shortDay(plan.from)} to ${shortDay(plan.to)}.`,
        plan.sheetThrough !== null ? `The sheet already has flights up to ${shortDay(plan.sheetThrough)}.` : '',
        plan.inSheet > 0 ? `${countOf(plan.inSheet, 'flight')} of the file ${plan.inSheet === 1 ? 'is' : 'are'} in weeks the sheet already has.` : '',
        plan.over > 0 ? `${countOf(plan.over, 'flight')} ${plan.over === 1 ? 'is' : 'are'} in weeks that are already over.` : '',
        '**Please check the CSV file:** it may be one you have already imported, or an old download. Get the latest schedule from Aeroconomy and upload that.',
      ],
      [row(button(c, 'upload', 'Upload a different file', ButtonStyle.Primary), closeButton(c))],
    );
  }
  const week = `**${weekDays(plan.weekStart)}**${plan.weekLabel ? ` (${plan.weekLabel})` : ''}`;
  c.s.pending = async () => {
    const fresh = c.ctx.store.getPanel(panel.id) ?? panel;
    const stopped = sheetWriteProblem(c, fresh);
    if (stopped) return { content: `⚠️ ${stopped} Nothing was changed.` };
    const done = await wb.importWeek(fresh, file.flights, { weekStart: plan.weekStart, flights: plan.flights.length });
    const now = c.ctx.now();
    const after = await readAgain(c, fresh, done.plan.flights.filter((f) => f.end > now).length);
    c.ctx.log.info(`Task menu: import-schedule on ${fresh.airlineName}: ${done.plan.flights.length} flight(s) for the week of ${dateStamp(done.plan.weekStart)}, rows ${done.plan.firstRow}-${done.plan.lastRow}`);
    const more = done.plan.weeksLeft;
    if (more === 0) c.s.data.schedule = undefined;
    return {
      content: [
        `✅ **Added ${countOf(done.plan.flights.length, 'flight')}** for ${week} to rows ${done.plan.firstRow} to ${done.plan.lastRow} of the sheet.`,
        after.problem ?? `The panel has them now (${after.added} new).`,
        after.warnings.length > 0 ? `⚠️ ${truncate(after.warnings.join('; '), 400)}` : '',
        more > 0 && done.plan.nextWeekStart !== null ? `${countOf(more, 'more week')} in the file, the next starting ${shortDay(done.plan.nextWeekStart)}.` : 'That was the last week in the file.',
        'Flight numbers, distances, aircraft and pilots are for you to fill in (the bot fills in flight numbers and distances itself if those are turned on).',
      ]
        .filter(Boolean)
        .join('\n'),
      components: more > 0 ? [row(button(c, 'next', 'Import the next week', ButtonStyle.Primary))] : [],
      final: more === 0,
    };
  };
  return view(
    c,
    [
      '**Check before applying**',
      `Add ${week} from ${name} to the sheet?`,
      `**${countOf(plan.flights.length, 'flight')}** (${plan.passengers} passenger, ${plan.cargo} cargo), in the order their landing windows open, go in rows ${plan.firstRow} to ${plan.lastRow}, after the last flight already there.`,
      `Filled in: ${plan.columns.map((n) => `**${n}**`).join(', ')}. ${plan.leftToSheet.length > 0 ? `Left to the sheet's own formulas: ${plan.leftToSheet.map((n) => `**${n}**`).join(', ')}. ` : ''}Everything else in those rows is left empty.`,
      plan.inSheet > 0 ? `${countOf(plan.inSheet, 'flight')} in the file ${plan.inSheet === 1 ? 'belongs' : 'belong'} to weeks the sheet already has, and ${plan.inSheet === 1 ? 'is' : 'are'} not added.` : '',
      plan.over > 0 ? `${countOf(plan.over, 'flight')} in weeks that are over ${plan.over === 1 ? 'is' : 'are'} not added.` : '',
      plan.weeksLeft > 0 && plan.nextWeekStart !== null ? `${countOf(plan.weeksLeft, 'more week')} in the file after this one, starting ${shortDay(plan.nextWeekStart)}: import them one at a time afterwards.` : 'This is the last week in the file.',
    ],
    [row(button(c, 'apply', 'Import this week', ButtonStyle.Primary), another, closeButton(c, 'Cancel'))],
  );
}

const importScheduleScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    const problem = sheetWriteProblem(c, panel);
    if (problem) return view(c, [problem], [row(closeButton(c))]);
    if (c.s.data.schedule) return weekPreview(c);
    return view(
      c,
      [
        'Upload the **CSV file** you downloaded from Aeroconomy for the contract (the future contract schedule). I add **one week** of its flights to the end of the sheet at a time, Sunday to Saturday, and ask you first.',
        'Each flight gets its route, date and landing window. Flight numbers, distances, aircraft and pilots are left for you.',
        'If every week in the file is in the sheet already, I tell you the file is old, and change nothing.',
      ],
      [row(button(c, 'upload', 'Upload the CSV file', ButtonStyle.Primary), closeButton(c))],
    );
  },
  async press(c, action, i) {
    if (action === 'upload') {
      const field = new LabelBuilder().setLabel('Schedule file (CSV)').setDescription('The CSV from Aeroconomy, up to 1 MB').setFileUploadComponent(new FileUploadBuilder().setCustomId('file').setRequired(true));
      return void (await i.showModal(modal(c, 'upload', 'Import a schedule', field)));
    }
    if (action === 'next') {
      await working(i);
      return void (await show(i, await weekPreview(c)));
    }
  },
  async submit(c, _form, i) {
    const file = i.fields.getUploadedFiles('file')?.first();
    if (!file) throw new UserError('Attach a file first.');
    await working(i);
    let flights: ContractFlight[];
    try {
      flights = parseContractSchedule(await downloadAttachment(c.ctx.fetchFn, file, MAX_SCHEDULE_BYTES));
    } catch (e) {
      if (e instanceof ImportError) {
        return void (await show(i, view(c, [`⚠️ ${e.message}`, ...e.problems.map((p) => `• ${truncate(p, 160)}`), 'Nothing was changed.'], [row(button(c, 'upload', 'Try another file', ButtonStyle.Primary), closeButton(c))])));
      }
      throw e;
    }
    c.s.data.schedule = { name: file.name ?? 'schedule.csv', flights };
    await show(i, await weekPreview(c));
  },
};

const sheetNow = (c: Cx, panel: Panel): string[] => [
  `Google Sheet: ${panel.sheetId ? `**linked** ([open it](${sheetViewUrl({ id: panel.sheetId, gid: panel.sheetGid })}))` : '**none**'}`,
  panel.sheetId ? `Writing pilots' names and completions into it: ${c.ctx.writeback ? onOff(panel.writeback) : '**not available** (the bot has no Google key)'}` : '',
];

const sheetScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    const buttons = [button(c, 'link', panel.sheetId ? 'Link a different sheet' : 'Link a sheet', ButtonStyle.Primary)];
    if (panel.sheetId) {
      buttons.push(button(c, panel.writeback ? 'wb-off' : 'wb-on', panel.writeback ? 'Stop writing to it' : 'Write names to it'), button(c, 'unlink', 'Stop using the sheet'));
    }
    return view(c, sheetNow(c, panel), [row(...buttons), row(closeButton(c))]);
  },
  async press(c, action, i) {
    if (action === 'link') return void (await i.showModal(modal(c, 'link', 'Link a Google Sheet', textField('link', 'Link to the sheet tab', { placeholder: 'https://docs.google.com/spreadsheets/d/…' }))));
    if (action === 'unlink') return ask(c, i, ['Stop reading flights from the Google Sheet? The panel keeps the flights it has.'], (p) => fullResult(c, p, 'sheet', { link: 'none' }));
    if (action === 'wb-on' || action === 'wb-off') {
      const mode = action === 'wb-on' ? 'on' : 'off';
      return ask(c, i, [mode === 'on' ? "Write pilots' names and completions into the sheet?" : 'Stop writing into the sheet? It is still read.'], (p) => savedResult(c, p, 'writeback', { mode }, (panel) => sheetNow(c, panel)));
    }
  },
  async submit(c, _form, i) {
    const link = textOf(i, 'link');
    await ask(c, i, ['Read this airline’s flights from this sheet?', `<${truncate(link, 300)}>`], (p) => fullResult(c, p, 'sheet', { link }));
  },
};

/** A setting that is only on or off. */
function toggleScreen(o: { sub: string; current: (p: Panel) => boolean; now: (p: Panel) => string[]; question: (turningOn: boolean) => string }): Screen {
  return {
    async home(c) {
      const on = o.current(c.panel as Panel);
      return view(c, o.now(c.panel as Panel), [row(button(c, on ? 'off' : 'on', on ? 'Turn off' : 'Turn on', ButtonStyle.Primary), closeButton(c, 'Cancel'))]);
    },
    async press(c, action, i) {
      if (action !== 'on' && action !== 'off') return;
      await ask(c, i, [o.question(action === 'on')], (p) => savedResult(c, p, o.sub, { mode: action }, o.now));
    },
  };
}

const numbersScreen = toggleScreen({
  sub: 'flight-numbers',
  current: (p) => p.flightNumbers,
  now: (p) => [`Automatic flight numbers from Aeroconomy: ${onOff(p.flightNumbers)}`],
  question: (on) => (on ? "Give flights Aeroconomy's own flight numbers where the sheet has none?" : 'Stop taking flight numbers from Aeroconomy?'),
});

/* ------------------------------------------------------------------ flight panels */

const panelAddScreen: Screen = {
  async home(c) {
    const mine = c.access.panelIds.map((id) => c.ctx.store.getPanel(id)).filter((p): p is Panel => p !== null);
    const buttons = [button(c, 'new', 'Add a new panel', ButtonStyle.Primary)];
    if (mine.length > 0) buttons.push(button(c, 'move', 'Move a panel'));
    return view(c, ['Add a flight panel for a new airline, or move one of yours to another channel.'], [row(...buttons, closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    const mine = c.access.panelIds.map((id) => c.ctx.store.getPanel(id)).filter((p): p is Panel => p !== null);
    if (action === 'new') {
      return void (await i.showModal(
        modal(c, 'new', 'Add a flight panel', textField('name', "Airline's name", { max: 60 }), channelField('channel', 'Channel for the panel'), textField('prefix', 'Flight ID letters (optional)', { required: false, max: 6, placeholder: 'For example DMO. Empty: made from the name' }), roleField('role', 'Who can reserve (empty: everyone)')),
      ));
    }
    if (action === 'move' || action.startsWith('move-page:')) return show(i, airlinePicker(c, mine, Number(action.split(':')[1] ?? 0), 'move-pick', 'move-page', true));
    if (action === 'move-pick' && i.isStringSelectMenu()) {
      c.s.data.movingId = Number(i.values[0]);
      const menu = new ChannelSelectMenuBuilder().setCustomId(bid(c, 'move-to')).setPlaceholder('Choose the new channel').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
      return show(i, view(c, ['Move it to which channel?'], [row(menu), row(button(c, 'home', 'Go back'), closeButton(c, 'Cancel'))]));
    }
    if (action === 'move-to' && i.isChannelSelectMenu()) {
      const channelId = i.values[0] as string;
      const panel = mine.find((p) => p.id === c.s.data.movingId);
      if (!panel) throw new UserError('Choose the panel again.');
      return ask(c, i, [`Move the **${plainText(panel.airlineName)}** panel to <#${channelId}>?`], async (p) => {
        if (!c.access.panelIds.includes(panel.id) || !c.ctx.store.getPanel(panel.id)) throw new UserError('That panel is no longer one of yours.');
        const r = await fullResult(c, p, 'panel-add', { airline: panel.airlineName, channel: { id: channelId } });
        await c.ctx.menus?.restore();
        return r;
      });
    }
  },
  async submit(c, _form, i) {
    const name = textOf(i, 'name');
    const channel = channelOf(i, 'channel');
    const prefix = textOf(i, 'prefix');
    const role = roleOf(i, 'role');
    if (!channel) throw new UserError('Choose the channel for the panel.');
    const taken = () => {
      if (c.ctx.store.getPanelByName(c.guild.id, name)) throw new UserError(`There is already a panel called ${plainText(truncate(name, 60))}. To change its channel, use **Move a panel**.`);
    };
    taken();
    await ask(c, i, [`Create a flight panel for **${plainText(truncate(name, 60))}** in <#${channel.id}>.`, `Who can reserve: ${role ? `<@&${role.id}>` : 'everyone who can see the channel'}.`], async (p) => {
      taken();
      const r = await fullResult(c, p, 'panel-add', { airline: name, channel, prefix, role });
      const made = c.ctx.store.getPanelByName(c.guild.id, name);
      // A panel a role adds is one of that role's airlines from then on.
      if (made && c.access.roleId !== null) c.ctx.store.addRoleAirline(c.access.id, made.id);
      await c.ctx.menus?.restore();
      return r;
    });
  },
};

const panelRemoveScreen: Screen = {
  async home(c) {
    return view(c, ['Deletes this flight panel from Discord, with its flights and reservations. **This cannot be undone.**'], [row(button(c, 'delete', 'Delete this panel', ButtonStyle.Danger), closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    if (action !== 'delete') return;
    await ask(
      c,
      i,
      [`Delete the **${plainText((c.panel as Panel).airlineName)}** panel, its flights and reservations? This cannot be undone.`],
      async (p) => {
        const r = await fullResult(c, p, 'panel-remove');
        await c.ctx.menus?.restore();
        return { ...r, final: true };
      },
      { label: 'Yes, delete it', danger: true },
    );
  },
};

const lookNow = (panel: Panel): string[] => [
  `Layout: **${panel.layout === 'grid' ? 'Grid' : 'Cards'}**${panel.layout === 'grid' ? ` · dates ${panel.gridDates === 'mdy' ? 'month first' : 'day first'}` : ''}`,
  `Days of flights shown: **${panel.showDays}**`,
  `Completed flights: ${panel.completedChannelId ? `posted in <#${panel.completedChannelId}>` : '**shown on the panel**'}`,
];

const panelLookScreen: Screen = {
  async home(c) {
    return view(c, lookNow(c.panel as Panel), [row(button(c, 'layout', 'Layout', ButtonStyle.Primary), button(c, 'days', 'Days shown', ButtonStyle.Primary), button(c, 'completed', 'Completed flights', ButtonStyle.Primary)), row(closeButton(c))]);
  },
  async press(c, action, i) {
    const panel = c.panel as Panel;
    if (action === 'layout') {
      return void (await i.showModal(
        modal(c, 'layout', 'Panel layout', choiceField('mode', 'Layout', [{ label: 'Cards: one card for each flight', value: 'cards' }, { label: 'Grid: one button for each flight', value: 'grid' }], panel.layout), choiceField('dates', 'Dates on the grid', [{ label: 'Day first (16/11)', value: 'dmy' }, { label: 'Month first (11/16)', value: 'mdy' }], panel.gridDates)),
      ));
    }
    if (action === 'days') {
      const days = Array.from({ length: PANEL_DAYS_MAX - PANEL_DAYS_MIN + 1 }, (_x, n) => PANEL_DAYS_MIN + n);
      return void (await i.showModal(modal(c, 'days', 'Days shown', choiceField('days', 'Days of flights on the panel', days.map((d) => ({ label: `${d} day${d === 1 ? '' : 's'}`, value: String(d) })), String(panel.showDays)))));
    }
    if (action === 'completed') {
      return void (await i.showModal(
        modal(c, 'completed', 'Completed flights', choiceField('where', 'Where are they shown?', [{ label: 'On the panel', value: 'panel' }, { label: 'In a channel of their own', value: 'channel' }], panel.completedChannelId ? 'channel' : 'panel'), channelField('channel', 'Channel (only for their own channel)', false, panel.completedChannelId)),
      ));
    }
  },
  async submit(c, form, i) {
    if (form === 'layout') {
      const mode = choiceOf(i, 'mode');
      const dates = choiceOf(i, 'dates');
      return ask(c, i, [`Layout: **${mode === 'grid' ? 'Grid' : 'Cards'}**, dates ${dates === 'mdy' ? 'month first' : 'day first'}.`], (p) => savedResult(c, p, 'layout', { mode, dates }, lookNow));
    }
    if (form === 'days') {
      const days = Number(choiceOf(i, 'days'));
      return ask(c, i, [`Show **${days}** day${days === 1 ? '' : 's'} of flights on the panel.`], (p) => savedResult(c, p, 'window', { days }, lookNow));
    }
    if (form === 'completed') {
      const where = choiceOf(i, 'where');
      const channel = channelOf(i, 'channel');
      if (where === 'channel' && !channel) throw new UserError('Choose the channel for completed flights.');
      return ask(c, i, [where === 'channel' ? `Post completed flights in <#${channel!.id}>.` : 'Show completed flights on the panel itself.'], (p) => savedResult(c, p, 'completed', where === 'channel' ? { channel } : { mode: 'panel' }, lookNow));
    }
  },
};

const whoNow = (panel: Panel): string[] => [`Who can reserve flights: ${panel.requiredRoleId ? `<@&${panel.requiredRoleId}>` : '**everyone who can see the panel**'} (server admins always can)`];

const panelWhoScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    return view(c, whoNow(panel), [row(button(c, 'role', 'Choose a role', ButtonStyle.Primary), button(c, 'everyone', 'Let everyone reserve', ButtonStyle.Secondary, panel.requiredRoleId === null)), row(closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    if (action === 'role') {
      const menu = new RoleSelectMenuBuilder().setCustomId(bid(c, 'role-pick')).setPlaceholder('Which role may reserve?');
      return show(i, view(c, ['Which role may reserve?'], [row(menu), row(button(c, 'home', 'Go back'), closeButton(c, 'Cancel'))]));
    }
    if (action === 'everyone') return ask(c, i, ['Let **everyone who can see the panel** reserve flights?'], (p) => savedResult(c, p, 'panel-role', {}, whoNow));
    if (action === 'role-pick' && i.isRoleSelectMenu()) {
      const id = i.values[0] as string;
      return ask(c, i, [id === c.guild.id ? 'Let **everyone who can see the panel** reserve flights?' : `Only <@&${id}> may reserve flights.`], (p) => savedResult(c, p, 'panel-role', { role: { id } }, whoNow));
    }
  },
};

/* ------------------------------------------------------------------ pilots */

const pilotIdScreen: Screen = {
  async home(c) {
    return view(c, ["Set a pilot's FsHub ID when theirs is wrong. The pilot is told."], [row(button(c, 'open', 'Choose the pilot', ButtonStyle.Primary), closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    if (action !== 'open') return;
    const who = new LabelBuilder().setLabel('Pilot').setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId('user'));
    await i.showModal(modal(c, 'id', "Correct a pilot's FsHub ID", who, textField('id', 'Correct FsHub ID, or profile link', { max: 100 })));
  },
  async submit(c, _form, i) {
    const user = i.fields.getSelectedUsers('user')?.first();
    if (!user) throw new UserError('Choose the pilot.');
    const id = textOf(i, 'id');
    await ask(c, i, [`Set the FsHub ID of <@${user.id}> to \`${plainText(truncate(id, 80))}\`. They are told.`], (p) => fullResult(c, p, 'id-add', { user, id }));
  },
};

const fshubNow = (panel: Panel): string[] => [
  `Linked to FsHub: ${panel.fshubAirlineId === null ? '**no**' : `**${plainText(truncate(panel.fshubAirlineName ?? `airline ${panel.fshubAirlineId}`, 60))}**`}`,
  ...(panel.fshubAirlineId === null ? [] : [`Reading the airline's FsHub flights: ${onOff(panel.fshubConfirm)}`, `Completing flown flights automatically: ${onOff(panel.fshubConfirm && panel.fshubAutoComplete)}`]),
];

const fshubScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    const first = [button(c, 'link', panel.fshubAirlineId === null ? 'Link to FsHub' : 'Link to a different airline', ButtonStyle.Primary)];
    const rows = [row(...first)];
    if (panel.fshubAirlineId !== null) {
      first.push(button(c, 'read', 'Read from FsHub now'), button(c, 'unlink', 'Unlink'));
      rows[0] = row(...first);
      rows.push(row(button(c, panel.fshubConfirm ? 'confirm-off' : 'confirm-on', panel.fshubConfirm ? 'Stop reading flights' : 'Read flights'), button(c, panel.fshubAutoComplete ? 'auto-off' : 'auto-on', panel.fshubAutoComplete ? 'Stop automatic completion' : 'Complete flights automatically')));
    }
    rows.push(row(closeButton(c)));
    return view(c, fshubNow(panel), rows);
  },
  async press(c, action, i) {
    if (action === 'link') return void (await i.showModal(modal(c, 'link', 'Link to FsHub', textField('link', "The airline's FsHub short name or link", { placeholder: 'For example SKY, or its fshub.io page', max: 200 }))));
    if (action === 'read') {
      await working(i, '⏳ Reading FsHub…');
      const r = await fullResult(c, i, 'fshub');
      return show(i, { content: r.content, components: [afterRows(c)] });
    }
    const changes: Record<string, { question: string; values: Record<string, unknown> }> = {
      unlink: { question: 'Unlink this airline from FsHub?', values: { link: 'none' } },
      'confirm-on': { question: "Read the airline's FsHub flights?", values: { confirm: 'on' } },
      'confirm-off': { question: "Stop reading the airline's FsHub flights? The ones kept are deleted.", values: { confirm: 'off' } },
      'auto-on': { question: 'Complete flown flights automatically, once an hour?', values: { autocomplete: 'on' } },
      'auto-off': { question: 'Stop completing flown flights automatically?', values: { autocomplete: 'off' } },
    };
    const change = changes[action];
    if (change) await ask(c, i, [change.question], (p) => fullResult(c, p, 'fshub', change.values));
  },
  async submit(c, _form, i) {
    const link = textOf(i, 'link');
    await ask(c, i, [`Link this airline to **${plainText(truncate(link, 80))}** on FsHub?`], (p) => fullResult(c, p, 'fshub', { link }));
  },
};

const liveScreen = toggleScreen({
  sub: 'live-tracking',
  current: (p) => p.liveTracking,
  now: (p) => [`Live flight tracking: ${onOff(p.liveTracking)}`],
  question: (on) => (on ? "Follow pilots' flights while they are in the air?" : 'Stop following flights live?'),
});

const departNow = (panel: Panel): string[] => [panel.departWarningMinutes === 0 ? 'Late departure warning: **Off**' : `Late departure warning: **${panel.departWarningMinutes} minutes** before the latest take-off that still makes the flight`];

const departuresScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    const buttons = [button(c, 'set', 'Set the time', ButtonStyle.Primary), panel.departWarningMinutes === 0 ? button(c, 'on', `Turn on (${DEPART_WARNING_DEFAULT_MINUTES} minutes)`) : button(c, 'off', 'Turn off')];
    return view(c, departNow(panel), [row(...buttons), row(closeButton(c))]);
  },
  async press(c, action, i) {
    if (action === 'set') {
      const current = (c.panel as Panel).departWarningMinutes;
      return void (await i.showModal(modal(c, 'set', 'Late departure warning', textField('minutes', `Minutes before (${DEPART_WARNING_MIN_MINUTES} to ${DEPART_WARNING_MAX_MINUTES})`, { value: current ? String(current) : '', max: 3 }))));
    }
    if (action === 'on' || action === 'off') return ask(c, i, [action === 'on' ? `Warn pilots ${DEPART_WARNING_DEFAULT_MINUTES} minutes before?` : 'Turn the late departure warning off?'], (p) => savedResult(c, p, 'depart-warning', { mode: action }, departNow));
  },
  async submit(c, _form, i) {
    const minutes = wholeNumber(textOf(i, 'minutes'), 'The number of minutes');
    if (minutes < DEPART_WARNING_MIN_MINUTES || minutes > DEPART_WARNING_MAX_MINUTES) throw new UserError(`Choose a number of minutes from ${DEPART_WARNING_MIN_MINUTES} to ${DEPART_WARNING_MAX_MINUTES}.`);
    await ask(c, i, [`Warn pilots **${minutes} minutes** before the latest take-off.`], (p) => savedResult(c, p, 'depart-warning', { minutes }, departNow));
  },
};

const remindersNow = (panel: Panel): string[] => [
  `Daily reminder of flights with no pilot: ${panel.reminderMode === 'off' ? '**Off**' : panel.reminderMode === 'role' ? `pings <@&${panel.reminderRoleId}>` : panel.requiredRoleId ? `pings <@&${panel.requiredRoleId}>` : 'pings **@here**'}`,
  ...(panel.reminderMode === 'off' ? [] : [`Each reminder is deleted at 23:59 UTC: **${panel.reminderCleanup ? 'Yes' : 'No'}**`]),
];

const remindersScreen: Screen = {
  async home(c) {
    return view(c, remindersNow(c.panel as Panel), [row(button(c, 'change', 'Change', ButtonStyle.Primary), closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    if (action !== 'change') return;
    const panel = c.panel as Panel;
    await i.showModal(
      modal(
        c,
        'set',
        'Daily reminders',
        choiceField('mode', 'Who is pinged?', [{ label: 'The role that can reserve, or @here', value: 'auto' }, { label: 'A role I choose', value: 'role' }, { label: 'Nobody: no daily reminder', value: 'off' }], panel.reminderMode),
        roleField('role', "Role (only for 'A role I choose')", panel.reminderRoleId),
        choiceField('cleanup', 'Delete each reminder at 23:59 UTC?', [{ label: 'Yes', value: 'on' }, { label: 'No', value: 'off' }], panel.reminderCleanup ? 'on' : 'off'),
      ),
    );
  },
  async submit(c, _form, i) {
    const mode = choiceOf(i, 'mode');
    const role = roleOf(i, 'role');
    const cleanup = choiceOf(i, 'cleanup');
    if (mode === 'role' && !role && !(c.panel as Panel).reminderRoleId) throw new UserError('Choose which role to ping.');
    const who = mode === 'off' ? 'Nobody: no daily reminder' : mode === 'role' ? `<@&${role?.id ?? (c.panel as Panel).reminderRoleId}>` : 'The role that can reserve, or @here';
    await ask(c, i, [`Who is pinged: ${who}.`, `Delete each reminder at 23:59 UTC: ${cleanup === 'on' ? 'Yes' : 'No'}.`], (p) => savedResult(c, p, 'reminders', { mode, cleanup, ...(mode === 'role' && role ? { role } : {}) }, remindersNow));
  },
};

/* ------------------------------------------------------------------ server boards */

const marketScreen: Screen = {
  async home(c) {
    const board = c.ctx.store.getMarketBoard(c.guild.id);
    const buttons = [button(c, 'set', board ? 'Move it' : 'Turn on', ButtonStyle.Primary)];
    if (board) buttons.push(button(c, 'off', 'Turn off'));
    return view(c, [board ? `Market price board: **On**, in <#${board.channelId}>` : 'Market price board: **Off**'], [row(...buttons, closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    if (action === 'set') return void (await i.showModal(modal(c, 'set', 'Market price board', channelField('channel', 'Channel for the board', true, c.ctx.store.getMarketBoard(c.guild.id)?.channelId))));
    if (action === 'off') return ask(c, i, ['Remove the market price board?'], (p) => fullResult(c, p, 'market', { mode: 'off' }));
  },
  async submit(c, _form, i) {
    const channel = channelOf(i, 'channel');
    if (!channel) throw new UserError('Choose the channel for the board.');
    await ask(c, i, [`Show the market price board in <#${channel.id}>.`], (p) => fullResult(c, p, 'market', { mode: 'on', channel }));
  },
};

const weatherScreen: Screen = {
  async home(c) {
    const board = c.ctx.store.getWeatherBoard(c.guild.id);
    const buttons = [button(c, 'set', board ? 'Change it' : 'Turn on', ButtonStyle.Primary)];
    if (board) buttons.push(button(c, 'off', 'Turn off'));
    return view(c, [board ? `Weather board: **On**, in <#${board.channelId}> · airports: ${(board.airports.length > 0 ? board.airports : DEFAULT_WEATHER_AIRPORTS).join(' ')}` : 'Weather board: **Off**'], [row(...buttons, closeButton(c, 'Cancel'))]);
  },
  async press(c, action, i) {
    const board = c.ctx.store.getWeatherBoard(c.guild.id);
    if (action === 'set') {
      return void (await i.showModal(modal(c, 'set', 'Airport weather board', channelField('channel', 'Channel for the board', !board, board?.channelId), textField('airports', 'Airports (optional)', { required: false, max: 100, value: board?.airports.join(' ') ?? '', placeholder: 'Four-letter codes, up to 8, like KBOS EGLL' }))));
    }
    if (action === 'off') return ask(c, i, ['Remove the weather board?'], (p) => fullResult(c, p, 'weather', { mode: 'off' }));
  },
  async submit(c, _form, i) {
    const channel = channelOf(i, 'channel');
    const airports = textOf(i, 'airports');
    const board = c.ctx.store.getWeatherBoard(c.guild.id);
    if (!channel && !board) throw new UserError('Choose the channel for the board.');
    await ask(c, i, [`Show the weather board in <#${channel?.id ?? board!.channelId}>.`, airports ? `Airports: ${plainText(truncate(airports, 100))}` : null].filter((l): l is string => l !== null), (p) => fullResult(c, p, 'weather', { mode: 'on', channel, airports }));
  },
};

const hubsScreen: Screen = {
  async home(c) {
    const board = c.ctx.store.getHubBoard(c.guild.id);
    const on = board !== null && board.channelId !== null;
    const hubs = board?.hubs ?? [];
    const buttons = [button(c, 'set', on ? 'Change it' : 'Turn on', ButtonStyle.Primary), button(c, 'edit', 'Add or remove hubs')];
    if (on) buttons.push(button(c, 'off', 'Turn off'));
    return view(
      c,
      [on ? `Hubs board: **On**, in <#${board.channelId}>` : 'Hubs board: **Off**', hubs.length > 0 ? `Hubs (${hubs.length}): ${truncate(hubs.join(' '), 600)}` : 'Which airports are your hubs? None are set yet.'],
      [row(...buttons, closeButton(c, 'Cancel'))],
    );
  },
  async press(c, action, i) {
    const board = c.ctx.store.getHubBoard(c.guild.id);
    if (action === 'set') return void (await i.showModal(modal(c, 'set', 'Hubs board', channelField('channel', 'Channel for the board', !board?.channelId, board?.channelId))));
    if (action === 'edit') {
      return void (await i.showModal(modal(c, 'edit', 'Hubs', textField('add', 'Hubs to add (optional)', { required: false, max: 1000, placeholder: 'Four-letter codes, like EGLL KJFK' }), textField('remove', 'Hubs to remove (optional)', { required: false, max: 1000 }))));
    }
    if (action === 'off') return ask(c, i, ['Remove the hubs board? Your hubs are kept.'], (p) => fullResult(c, p, 'hubs', { mode: 'off' }));
  },
  async submit(c, form, i) {
    if (form === 'edit') {
      const add = textOf(i, 'add');
      const remove = textOf(i, 'remove');
      if (!add && !remove) throw new UserError('Type at least one airport code.');
      const lines = [add ? `Add: ${plainText(truncate(add, 300))}` : null, remove ? `Remove: ${plainText(truncate(remove, 300))}` : null].filter((l): l is string => l !== null);
      return ask(c, i, lines, (p) => fullResult(c, p, 'hubs', { add, remove }));
    }
    const channel = channelOf(i, 'channel');
    const current = c.ctx.store.getHubBoard(c.guild.id)?.channelId;
    if (!channel && !current) throw new UserError('Choose the channel for the board.');
    await ask(c, i, [`Show the hubs board in <#${channel?.id ?? current}>.`], (p) => fullResult(c, p, 'hubs', { mode: 'on', channel }));
  },
};

/* ------------------------------------------------------------------ landing safety */

const safetySettings = (c: Cx): AirlineSettings => new AirlineSettings({ store: c.ctx.store, profits: c.ctx.profits ?? null, fshub: c.ctx.fshub !== null, now: c.ctx.now });

const safetyLines = (v: SafetyView): string[] => [
  `Pay cuts for hard landings: ${onOff(v.on)}`,
  `Landing limits (feet per minute): warning **-${v.defaults.warn}**, Tier 1 **-${v.defaults.tier1}**, Tier 2 **-${v.defaults.tier2}**`,
  `Pilots are usually paid **${v.payShare}%** of a flight's profit, and at least **$${v.payMinimum.toLocaleString('en-US')}** (the server owner sets both on the settings page).`,
  `After a Tier 1 landing the pilot is paid **${Math.min(v.shareTier1, v.payShare)}%** of the profit and loses **${v.lossTier1}%** of the minimum pay.`,
  `After a Tier 2 landing the pilot is paid **${Math.min(v.shareTier2, v.payShare)}%** of the profit and loses **${v.lossTier2}%** of the minimum pay.`,
  `Cuts written in the sheet's Safety Deductions column: **${v.deductions ? 'Yes' : 'No'}**`,
  `A hard landing at an airport a flight diverted to counts: **${v.divertLandings ? 'Yes' : 'No, only the landing at the destination'}**`,
  `Aircraft types with limits of their own: **${v.ownCount}**`,
];

/** Make a change to landing safety and say how it stands. */
const safetyChange = (c: Cx, change: (settings: AirlineSettings) => unknown): ((i: Pressed) => Promise<Result>) => async (i) => {
  const settings = safetySettings(c);
  await change(settings);
  c.ctx.log.info(`Task menu: landing safety changed by ${i.user.id}`);
  return { content: ['✅ **Saved.** It applies to flights that land from now on.', ...safetyLines(settings.safety((c.panel as Panel).id))].join('\n') };
};

function fleetView(c: Cx, page: number): View {
  const fleet = c.s.data.fleet as FleetView;
  const pages = Math.max(1, Math.ceil(fleet.rows.length / 25));
  const at = Math.min(Math.max(0, page), pages - 1);
  const shown = fleet.rows.slice(at * 25, at * 25 + 25);
  const rows: Row[] = [];
  if (shown.length > 0) {
    rows.push(row(select(c, 'air', 'Choose an aircraft type', shown.map((r) => ({ label: `${r.code}${r.own ? ' (its own limits)' : ''}`, value: r.code, description: `warning -${r.limits.warn} · Tier 1 -${r.limits.tier1} · Tier 2 -${r.limits.tier2}` })))));
  }
  const nav = pages > 1 ? [button(c, `fleet-page:${at - 1}`, '◀', ButtonStyle.Secondary, at === 0), button(c, `fleet-page:${at + 1}`, '▶', ButtonStyle.Secondary, at >= pages - 1)] : [];
  rows.push(row(...nav, button(c, 'air-add', 'Add another type'), button(c, 'home', 'Go back'), closeButton(c)));
  return view(c, ['**Limits by aircraft**', shown.length === 0 ? 'No aircraft types are known yet. Add one by its code.' : 'A type without limits of its own uses the airline’s limits.', pages > 1 ? `Page ${at + 1} of ${pages}` : null], rows);
}

const limitFields = (l: { warn: number; tier1: number; tier2: number }): LabelBuilder[] => [
  textField('warn', 'Warning from (feet per minute)', { value: String(l.warn), max: 4 }),
  textField('tier1', 'Tier 1 from (feet per minute)', { value: String(l.tier1), max: 4 }),
  textField('tier2', 'Tier 2 from (feet per minute)', { value: String(l.tier2), max: 4 }),
];

const limitsFrom = (i: ModalSubmitInteraction) => ({ warn: wholeNumber(textOf(i, 'warn'), 'The warning limit'), tier1: wholeNumber(textOf(i, 'tier1'), 'The Tier 1 limit'), tier2: wholeNumber(textOf(i, 'tier2'), 'The Tier 2 limit') });

const safetyScreen: Screen = {
  async home(c) {
    const v = safetySettings(c).safety((c.panel as Panel).id);
    return view(c, [...safetyLines(v), !v.on && v.cannotTurnOn ? `⚠️ ${v.cannotTurnOn.replace(/\bthis page\b/g, 'the settings page')}` : null], [
      row(
        button(c, v.on ? 'off' : 'on', v.on ? 'Turn off' : 'Turn on', ButtonStyle.Primary, !v.on && v.cannotTurnOn !== null),
        button(c, 'limits', 'Landing limits'),
        button(c, 'pay', 'Pay after a hard landing'),
        button(c, 'ded', v.deductions ? 'Stop writing cuts to sheet' : 'Write cuts to the sheet'),
      ),
      row(button(c, 'fleet', 'Limits by aircraft'), button(c, 'divert', v.divertLandings ? 'Ignore diversion landings' : 'Count diversion landings'), closeButton(c)),
    ]);
  },
  async press(c, action, i) {
    const panel = c.panel as Panel;
    const settings = safetySettings(c);
    const v = settings.safety(panel.id);
    if (action === 'on' || action === 'off') return ask(c, i, [action === 'on' ? 'Cut pay for hard landings, for flights that land from now on?' : 'Stop cutting pay for hard landings?'], safetyChange(c, (s) => s.setSafety(panel.id, { on: action === 'on' })));
    if (action === 'ded') return ask(c, i, [v.deductions ? 'Stop writing the cuts in the sheet?' : "Write each cut in the sheet's Safety Deductions column?"], safetyChange(c, (s) => s.setSafety(panel.id, { deductions: !v.deductions })));
    if (action === 'divert') return ask(c, i, [v.divertLandings ? 'Stop counting a hard landing at an airport a flight diverted to? Only the landing at the flight’s destination would count.' : 'Count a hard landing at an airport a flight diverted to? The cuts of all its landings are added together.'], safetyChange(c, (s) => s.setSafety(panel.id, { divertLandings: !v.divertLandings })));
    if (action === 'limits') return void (await i.showModal(modal(c, 'limits', 'Landing limits', ...limitFields(v.defaults))));
    if (action === 'pay') {
      return void (await i.showModal(
        modal(
          c,
          'pay',
          'Pay after a hard landing',
          textField('s1', 'Tier 1: % of the profit paid', { value: String(v.shareTier1), max: 3 }),
          textField('s2', 'Tier 2: % of the profit paid', { value: String(v.shareTier2), max: 3 }),
          textField('l1', 'Tier 1: % of the minimum pay lost', { value: String(v.lossTier1), max: 3 }),
          textField('l2', 'Tier 2: % of the minimum pay lost', { value: String(v.lossTier2), max: 3 }),
        ),
      ));
    }
    if (action === 'fleet') {
      await working(i, '⏳ Reading the airline’s aircraft…');
      c.s.data.fleet = await settings.fleet(panel.id);
      return show(i, fleetView(c, 0));
    }
    if (action.startsWith('fleet-page:') && c.s.data.fleet) return show(i, fleetView(c, Number(action.slice('fleet-page:'.length))));
    if (action === 'air' && i.isStringSelectMenu()) {
      const found = c.s.data.fleet?.rows.find((r) => r.code === i.values[0]);
      if (!found) throw new UserError('Open **Limits by aircraft** again.');
      c.s.data.aircraft = found.code;
      return show(
        i,
        view(c, [`**${found.code}**: warning -${found.limits.warn}, Tier 1 -${found.limits.tier1}, Tier 2 -${found.limits.tier2} (${found.own ? 'its own limits' : 'the airline’s limits'})`], [
          row(button(c, 'air-edit', 'Change', ButtonStyle.Primary), button(c, 'air-reset', 'Use the airline’s limits', ButtonStyle.Secondary, !found.own), button(c, 'fleet', 'Go back'), closeButton(c, 'Cancel')),
        ]),
      );
    }
    if (action === 'air-edit') {
      const found = c.s.data.fleet?.rows.find((r) => r.code === c.s.data.aircraft);
      if (!found) throw new UserError('Open **Limits by aircraft** again.');
      return void (await i.showModal(modal(c, 'aircraft', `Limits for the ${found.code}`, ...limitFields(found.limits))));
    }
    if (action === 'air-reset') {
      const code = c.s.data.aircraft as string;
      return ask(c, i, [`Put the **${code}** back on the airline’s limits?`], safetyChange(c, (s) => s.setLimits(panel.id, [{ aircraft: code, limits: null }])));
    }
    if (action === 'air-add') return void (await i.showModal(modal(c, 'new-aircraft', 'Add an aircraft type', textField('code', 'Aircraft code (like A320 or B738)', { max: 8 }), ...limitFields(v.defaults))));
  },
  async submit(c, form, i) {
    const panel = c.panel as Panel;
    if (form === 'limits') {
      const defaults = limitsFrom(i);
      return ask(c, i, [`Landing limits: warning -${defaults.warn}, Tier 1 -${defaults.tier1}, Tier 2 -${defaults.tier2}.`], safetyChange(c, (s) => s.setSafety(panel.id, { defaults })));
    }
    if (form === 'pay') {
      const patch = { shareTier1: wholeNumber(textOf(i, 's1'), 'The Tier 1 share'), shareTier2: wholeNumber(textOf(i, 's2'), 'The Tier 2 share'), lossTier1: wholeNumber(textOf(i, 'l1'), 'The Tier 1 loss'), lossTier2: wholeNumber(textOf(i, 'l2'), 'The Tier 2 loss') };
      return ask(c, i, [`Tier 1: paid ${patch.shareTier1}% of the profit, loses ${patch.lossTier1}% of the minimum.`, `Tier 2: paid ${patch.shareTier2}% of the profit, loses ${patch.lossTier2}% of the minimum.`], safetyChange(c, (s) => s.setSafety(panel.id, patch)));
    }
    if (form === 'aircraft' || form === 'new-aircraft') {
      const code = (form === 'new-aircraft' ? textOf(i, 'code') : (c.s.data.aircraft ?? '')).toUpperCase();
      const limits = limitsFrom(i);
      return ask(c, i, [`Limits for the **${plainText(truncate(code, 8))}**: warning -${limits.warn}, Tier 1 -${limits.tier1}, Tier 2 -${limits.tier2}.`], safetyChange(c, (s) => s.setLimits(panel.id, [{ aircraft: code, limits }])));
    }
  },
};

/* ------------------------------------------------------------------ pay */

const writeScreen: Screen = {
  async home(c) {
    const panel = c.panel as Panel;
    const buttons = [button(c, 'fill', 'Fill in profit and pay', ButtonStyle.Primary), button(c, 'check', 'Only check')];
    if (panel.safetyPaySince !== null && panel.safetyDeductions) buttons.push(button(c, 'deductions', 'Add missing deductions'));
    return view(
      c,
      ['**Fill in** shows the empty cells it would write. Nothing is written until you press **Write**.', '**Only check** compares the sheet with Aeroconomy and changes nothing.'],
      [row(...buttons), row(closeButton(c, 'Cancel'))],
    );
  },
  async press(c, action, i) {
    if (action !== 'fill' && action !== 'check' && action !== 'deductions') return;
    await working(i, '⏳ Reading Aeroconomy and your sheet. This can take a few minutes.');
    const r = await runSetup(c, i, 'profit', { action });
    await show(i, { content: r.ok ? r.text : `⚠️ ${r.text}`, components: [...r.components, afterRows(c)].slice(0, 5) });
  },
};

const payScreen: Screen = {
  async home(c, i) {
    const panel = c.panel as Panel;
    const payroll = c.ctx.payroll;
    if (!payroll) return view(c, ['Paying pilots is not available in this copy of the bot.'], [row(closeButton(c))]);
    const settings = c.ctx.store.getPayrollSettings(panel.id);
    if (!settings?.sourceAccount || !settings.infoSheetId) return view(c, ["Paying pilots isn't set up for this airline yet. It is set up under **Change how pay works**."], [row(closeButton(c))]);
    const draft = await payroll.prepare(panel, settings);
    if (draft.lines.length === 0) {
      return view(
        c,
        [
          'Nothing is due to be paid right now.',
          draft.waiting > 0 ? `⏳ ${draft.waiting} completed flight${draft.waiting === 1 ? ' has' : 's have'} no Pilot Pay yet.` : null,
          draft.unsettled > 0 ? `⛔ ${draft.unsettled} earlier payment${draft.unsettled === 1 ? '' : 's'} never got an answer from the bank. Check ${draft.unsettled === 1 ? 'it' : 'them'} there.` : null,
        ],
        [row(button(c, 'history', 'Payment history'), closeButton(c))],
      );
    }
    return openList(c.ctx, panel, draft, i.user.id);
  },
  async press(c, action, i) {
    if (action === 'history') await show(i, { content: historyText(c.ctx, c.panel as Panel), components: [afterRows(c)] });
  },
};

function payLines(c: Cx): string[] {
  const s = c.ctx.store.getPayrollSettings((c.panel as Panel).id);
  return [
    `Daily pay list: ${s?.enabled ? `**On**, at ${runTimeText(s.runAtMinute)}` : '**Off**'}`,
    `Pay comes from account: ${s?.sourceAccount ? `\`${s.sourceAccount}\`` : '**not set**'}`,
    `Pilots' bank accounts are read from: ${s?.infoSheetId && s.infoGid ? `[the Pilot Info tab](${sheetViewUrl({ id: s.infoSheetId, gid: s.infoGid })})` : '**not set**'}`,
    // With no first day, nothing is left out for being old: say so plainly, so nobody finds out from a pay list.
    `Flights are paid from: ${s?.startDay != null ? `**${new Date(s.startDay).toISOString().slice(0, 10)}**` : '**no first day set**. Until one is, a pay list holds every completed flight not marked paid. Switching the daily list on sets it to that day.'}`,
  ];
}

const accountLabel = (a: BankAccount): string => truncate(`${a.name} · ${a.number}`, 100);

const paySetupScreen: Screen = {
  async home(c) {
    const payroll = c.ctx.payroll;
    if (!payroll) return view(c, ['Paying pilots is not available in this copy of the bot.'], [row(closeButton(c))]);
    c.s.data.accounts = [];
    c.s.data.accountsProblem = undefined;
    try {
      c.s.data.accounts = await payroll.listAccounts();
    } catch (e) {
      if (!(e instanceof PayrollError || e instanceof AeroconomyError)) throw e;
      c.s.data.accountsProblem = e.message;
    }
    const connected = payroll.gateway.connected;
    return view(
      c,
      [...payLines(c), connected ? null : "⚠️ Paying isn't connected to Aeroconomy yet, so nothing can be sent.", c.s.data.accountsProblem ? `⚠️ ${c.s.data.accountsProblem}` : null],
      [row(button(c, 'change', 'Change settings', ButtonStyle.Primary), button(c, 'test', 'Send a test payment', ButtonStyle.Secondary, !connected || (c.s.data.accounts?.length ?? 0) < 2)), row(closeButton(c))],
    );
  },
  async press(c, action, i) {
    const accounts = c.s.data.accounts ?? [];
    const s = c.ctx.store.getPayrollSettings((c.panel as Panel).id);
    if (action === 'change') {
      const account =
        accounts.length > 0 && accounts.length <= 25
          ? choiceField('source', 'Account the pay comes from', accounts.map((a) => ({ label: accountLabel(a), value: a.number })), s?.sourceAccount ?? undefined)
          : textField('source', 'Account the pay comes from', { value: s?.sourceAccount ?? '', placeholder: '9954-0000123', required: false, max: 40 });
      return void (await i.showModal(
        modal(
          c,
          accounts.length > 0 && accounts.length <= 25 ? 'change-pick' : 'change-type',
          'How pay works',
          account,
          textField('info', 'Pilot Info tab link (empty: keep)', { required: false, max: 300, placeholder: 'Link of the tab with pilots’ bank accounts' }),
          textField('from', 'First flight day to pay (YYYY-MM-DD)', { required: false, max: 10, value: s?.startDay != null ? new Date(s.startDay).toISOString().slice(0, 10) : '' }),
          choiceField('daily', 'Make a pay list every day?', [{ label: 'Yes', value: 'on' }, { label: 'No', value: 'off' }], s?.enabled ? 'on' : 'off'),
          textField('at', 'Time the list is made, Zulu (HH:MM)', { required: false, max: 5, value: runTimeText(s?.runAtMinute ?? 720).slice(0, 5) }),
        ),
      ));
    }
    if (action === 'test') {
      if (accounts.length < 2) throw new UserError('A test needs two accounts the bot can see.');
      const options = accounts.slice(0, 25).map((a) => ({ label: accountLabel(a), value: a.number }));
      return void (await i.showModal(modal(c, 'test', 'Send a test payment', choiceField('from', 'From', options), choiceField('to', 'To', options), textField('amount', `Dollars (up to $${TEST_MAX_CENTS / 100}, empty: $1)`, { required: false, max: 8 }))));
    }
  },
  async submit(c, form, i) {
    const panel = c.panel as Panel;
    if (form === 'test') {
      const amountText = textOf(i, 'amount').replace(/^\$/, '');
      const amount = amountText === '' ? null : Number(amountText);
      if (amount !== null && !Number.isFinite(amount)) throw new UserError('Write the amount as a number of dollars.');
      const transfer = planTestTransfer(c.s.data.accounts ?? [], choiceOf(i, 'from'), choiceOf(i, 'to'), amount);
      const asked = askTest(c.ctx, i.user.id, c.guild.id, panel.airlineName, transfer, panel.id);
      return show(i, { content: asked.content, components: [...asked.components, afterRows(c)] });
    }
    const source = form === 'change-pick' ? choiceOf(i, 'source') : textOf(i, 'source');
    const input: PayrollInput = { source: source || null, pilotInfo: textOf(i, 'info') || null, startFrom: textOf(i, 'from') || null, enabled: choiceOf(i, 'daily') === 'on' ? 'on' : 'off', at: textOf(i, 'at') || null };
    const plan = () => planPayrollSettings(panel, c.ctx.store.getPayrollSettings(panel.id), input, c.ctx.now());
    const patch = plan();
    await ask(
      c,
      i,
      [
        `Daily pay list: **${patch.enabled ? 'On' : 'Off'}**${patch.runAtMinute === undefined ? '' : `, at ${runTimeText(patch.runAtMinute)}`}`,
        ...(patch.sourceAccount ? [`Pay comes from account \`${patch.sourceAccount}\``] : []),
        ...(patch.infoSheetId ? ['Pilot bank accounts: the new Pilot Info link'] : []),
        ...(patch.startDay === undefined || patch.startDay === null ? [] : [`Flights paid from ${new Date(patch.startDay).toISOString().slice(0, 10)}`]),
        'Nothing is paid by changing these.',
      ],
      async (p) => {
        c.ctx.store.savePayrollSettings(panel.id, { ...plan(), ownerId: p.user.id });
        c.ctx.log.info(`Task menu: pay settings changed by ${p.user.id}`);
        return { content: ['✅ **Saved.** Nothing was paid.', ...payLines(c)].join('\n') };
      },
    );
  },
};

const SCREENS: Partial<Record<TaskId, Screen>> = {
  pay: payScreen,
  write: writeScreen,
  'pay-setup': paySetupScreen,
  safety: safetyScreen,
  refresh: refreshScreen,
  release: releaseScreen,
  'cancel-flight': cancelFlightScreen,
  divert: divertScreen,
  ferry: ferryScreen,
  import: importScreen,
  sheet: sheetScreen,
  'clear-sheet': clearSheetScreen,
  'import-schedule': importScheduleScreen,
  numbers: numbersScreen,
  'panel-add': panelAddScreen,
  'panel-remove': panelRemoveScreen,
  'panel-look': panelLookScreen,
  'panel-who': panelWhoScreen,
  'pilot-id': pilotIdScreen,
  fshub: fshubScreen,
  live: liveScreen,
  departures: departuresScreen,
  reminders: remindersScreen,
  market: marketScreen,
  weather: weatherScreen,
  hubs: hubsScreen,
};

/* ------------------------------------------------------------------ opening and routing */

/** Why this person can't do this (any more), or the screen context. Read afresh on every press. */
function contextFor(ctx: BotContext, s: Session, i: Pressed): Cx | string {
  const guild = i.guild;
  if (!guild || guild.id !== s.guildId) return 'This only works in the server it was opened in.';
  const access = ctx.store.getRoleAccess(s.accessId);
  const task = taskOf(s.task);
  if (!access || !task || access.guildId !== guild.id || !holdsEntry(access, standingOfInteraction(i))) return "You can't use this menu.";
  if (!access.tasks.includes(s.task)) return `You aren't allowed to do “${task.label}” any more.`;
  let panel: Panel | null = null;
  if (s.panelId !== null) {
    panel = ctx.store.getPanel(s.panelId);
    if (!panel || panel.guildId !== guild.id || !access.panelIds.includes(panel.id)) return 'You can no longer work on that airline.';
  }
  return { ctx, s, access, guild, panel, task };
}

async function openHome(c: Cx, i: Pressed): Promise<void> {
  c.s.pending = null;
  const screen = SCREENS[c.s.task] as Screen;
  await show(i, await screen.home(c, i));
}

/** Somebody chose a task from a menu: show them, and only them, its first screen. */
async function start(ctx: BotContext, i: StringSelectMenuInteraction, accessId: number): Promise<void> {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const access = ctx.store.getRoleAccess(accessId);
  // The drop-down is put back as it was, so the same task can be chosen again straight away.
  if (access) {
    const menu = menuMessage(ctx.store, access);
    if (menu) void Promise.resolve(i.message?.edit(menu)).catch(() => undefined);
  }
  const say = (content: string) => i.editReply({ content, components: [], allowedMentions: noPings });
  const guild = i.guild;
  if (!guild || !access || access.guildId !== guild.id) return void (await say('This menu is no longer in use.'));
  if (!holdsEntry(access, standingOfInteraction(i))) {
    return void (await say(access.roleId === null ? 'This menu is for the server owner and admins.' : `This menu is for <@&${access.roleId}>.`));
  }
  const task = taskOf(i.values[0] ?? '');
  if (!task || !task.menu || !access.tasks.includes(task.id)) return void (await say('That task is not on this menu any more.'));
  const now = ctx.now();
  for (const [key, s] of sessions) if (s.expires <= now) sessions.delete(key);
  const s: Session = { token: randomBytes(9).toString('hex'), userId: i.user.id, guildId: guild.id, accessId, task: task.id, panelId: null, expires: now + SESSION_MS, pending: null, data: {} };
  sessions.set(s.token, s);

  if (task.scope === 'airline') {
    const panels = access.panelIds.map((id) => ctx.store.getPanel(id)).filter((p): p is Panel => p !== null && p.guildId === guild.id);
    if (panels.length === 0) return void (await say('There is no airline for you to work on. The server owner chooses it on the settings page, under Who can do what.'));
    if (panels.length > 1) {
      const c: Cx = { ctx, s, access, guild, panel: null, task };
      return show(i, airlinePicker(c, panels, 0, 'airline', 'airlines', false));
    }
    s.panelId = (panels[0] as Panel).id;
  }
  const c = contextFor(ctx, s, i);
  if (typeof c === 'string') return void (await say(c));
  try {
    await openHome(c, i);
  } catch (e) {
    const text = refusalText(e);
    if (text === null) throw e;
    await show(i, { content: `⚠️ ${text}`, components: [row(closeButton(c))] });
  }
}

export const managerHandler: ComponentHandler = {
  prefix: 'mgr',
  async handle(ctx, given) {
    const interaction = given as Pressed;
    const [, kind, key = '', ...rest] = interaction.customId.split(':');
    if (kind === 'menu') {
      if (interaction.isStringSelectMenu()) await start(ctx, interaction, Number(key));
      return;
    }
    const action = rest.join(':');
    const s = sessions.get(key);
    if (!s || s.expires <= ctx.now() || s.userId !== interaction.user.id) {
      await show(interaction, { content: EXPIRED, components: [] });
      return;
    }
    s.expires = ctx.now() + SESSION_MS;
    if (kind === 'b' && action === 'close') {
      sessions.delete(s.token);
      await show(interaction, { content: 'Closed.', components: [] });
      return;
    }
    if (kind === 'b' && action === 'airline' && interaction.isStringSelectMenu()) s.panelId = Number(interaction.values[0]);

    const c = contextFor(ctx, s, interaction);
    if (typeof c === 'string') {
      sessions.delete(s.token);
      await show(interaction, { content: `⚠️ ${c} Nothing was changed.`, components: [] });
      return;
    }
    if (kind === 'b' && action.startsWith('airlines:')) {
      await show(interaction, airlinePicker(c, airlinesOf(c), Number(action.slice('airlines:'.length)), 'airline', 'airlines', false));
      return;
    }
    const screen = SCREENS[s.task] as Screen;
    try {
      if (kind === 'm' && interaction.isModalSubmit()) {
        await screen.submit?.(c, action, interaction);
      } else if (action === 'airline' || action === 'home') {
        await working(interaction);
        await openHome(c, interaction);
      } else if (action === 'apply') {
        const run = s.pending;
        // Taken before anything is waited for, so pressing twice does it once.
        s.pending = null;
        if (!run) {
          await show(interaction, { content: 'That was already done, or is no longer waiting. Nothing more was changed.', components: [afterRows(c)] });
          return;
        }
        await answerOrPutBack(() => working(interaction), () => (s.pending ??= run));
        const done = await run(interaction);
        await show(interaction, { content: truncate(done.content, 1990), components: [...(done.components ?? []), afterRows(c, done.final)].slice(0, 5), ...(done.files ? { files: done.files } : {}) });
      } else if (!interaction.isModalSubmit()) {
        await screen.press?.(c, action, interaction);
      }
    } catch (e) {
      const text = refusalText(e);
      if (text === null) throw e;
      await show(interaction, { content: `⚠️ ${text}`, components: [afterRows(c)] });
    }
  },
};

/** For tests: forget every open screen. */
export const forgetScreens = (): void => sessions.clear();

import { randomBytes } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  PermissionsBitField,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageActionRowComponentBuilder,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import type { Panel } from '../db/store.js';
import type { TaskId } from '../services/roleTasks.js';
import { dayName, formatMoney } from '../services/contributions.js';
import type { DeductionAnalysis, DeductionFill, HeldFlight, PayPlan, PayProblem, ProfitAnalysis, ProfitFillPlan } from '../services/airlineProfits.js';
import type { FerryDeductionFill, FerryDeductions } from '../services/ferry.js';
import { PAY_MINIMUM, PAY_SHARE_PERCENT } from '../services/pilotPay.js';
import { tierName } from '../services/safetyPay.js';
import { WriteBackError, type DeductionWriteResult } from '../services/writeback.js';
import { plainText, ts } from '../util/format.js';
import type { BotContext, ComponentHandler } from './context.js';
import { answerOrPutBack, isDmClosed } from './errors.js';
import { mayDo, standingOfInteraction } from './roleAccess.js';
import { noPings } from './ui.js';

/** A preview shown only to the admin who asked waits this long for them to confirm it (their reply goes away by itself soon after). */
const PENDING_TTL_MS = 10 * 60_000;
/** A preview sent to a DM waits longer: the person who confirms it may not be at their screen. Every cell is checked again when Write is pressed. */
const SHARED_TTL_MS = 60 * 60_000;

/** Where a preview was shown: to whoever asked, in the reply, or (asked for on the settings page) in the owner's DMs. */
type ProfitSendTo = 'here' | 'dm';
/** How many lines of each kind a message shows. */
const SHOWN_DIFFERENT = 8;
const SHOWN_FILLS = 8;
/** What a report may take of Discord's 2000 characters (a closing note is added after it), and what a preview may. */
const REPORT_BUDGET = 1650;
const PREVIEW_BUDGET = 1850;

interface Pending {
  /** Who asked. */
  userId: string;
  guildId: string;
  panelId: number;
  fills: ProfitFillPlan[];
  /** Set when the preview is of Safety Deductions to add beside pay already in the sheet (`fills` is then empty). */
  deductions?: DeductionFill[];
  /** The same on the Ferry Flights tab, when the preview has any. */
  ferry?: { gid: string; fills: FerryDeductionFill[] };
  /** Where the preview was shown. */
  where: ProfitSendTo;
  expiresAt: number;
}
const pending = new Map<string, Pending>();

/** Remember what an admin was shown, so pressing the button writes exactly that; returns the button's token. */
export function rememberFills(p: Omit<Pending, 'expiresAt' | 'where'> & { where?: ProfitSendTo }, now: number, ttlMs = PENDING_TTL_MS): string {
  for (const [k, v] of pending) if (v.expiresAt < now) pending.delete(k);
  const token = randomBytes(6).toString('hex');
  pending.set(token, { ...p, where: p.where ?? 'here', expiresAt: now + ttlMs });
  return token;
}

const PROBLEM_TEXT: Record<PayProblem, string> = {
  'no-flight-id': "the logbook names no FsHub flight, so the distance can't be checked",
  'no-distance': "FsHub gave no distance, so it isn't worked out",
  'distance-differs': "FsHub and Aeroconomy don't agree on the distance, so it isn't worked out",
};

/** Why a flight was left alone (safety pay is on), said briefly. */
const HELD_TEXT: Record<HeldFlight['reason'], (h: HeldFlight) => string> = {
  'no-landing-rate': () => 'FsHub has no landing rate for it',
  'landing-rate-not-believed': (h) => `FsHub's landing rate for it (-${h.fpm ?? '?'} fpm) is too hard to believe as a touchdown`,
  'airline-flight-unsure': () => "your managers were asked to check it was one of the airline's flights",
};

/** How a pay that was cut for a hard landing came about, in words. */
function safetyHow(p: PayPlan): string {
  const s = p.safety as NonNullable<PayPlan['safety']>;
  // A diverted flight with more than one hard landing: each landing's cut is added up and taken off once.
  if (s.landings && s.landings.length > 1) {
    const landed = s.landings.map((l) => `${tierName(l.tier)} at -${l.fpm} fpm`).join(', ');
    return `${s.landings.length} hard landings (${landed}), their cuts added together${s.minimumLoss > 0 ? `, the minimum less ${s.minimumLoss}% at the least` : ''}; ${formatMoney(s.normal)} without the cuts`;
  }
  const cut =
    p.distanceNm !== null
      ? `the usual loss pay for ${Math.round(p.distanceNm).toLocaleString('en-US')} nm${s.minimumLoss > 0 ? `, less ${s.minimumLoss}%` : ', with no cut'}`
      : s.byMinimum
        ? `the ${formatMoney(p.usualMinimum ?? PAY_MINIMUM)} minimum${s.minimumLoss > 0 ? `, less ${s.minimumLoss}%` : ' kept'}`
        : `${s.share}% of the profit`;
  return `${tierName(s.tier)} safety: landed at -${s.fpm} fpm, ${cut}; ${formatMoney(s.normal)} without the cut`;
}

/** Said on a row that was flown as two or three logbook flights: where it landed on the way, and that its figure is what the manifest paid. */
const divertText = (f: ProfitFillPlan): string => (f.via && f.via.length > 0 ? ` · ✈️ diverted via ${f.via.map((a) => plainText(a.slice(0, 8))).join(', ')}: the manifest's payout` : '');

/** Said on a row whose logbook flight is under another name than the sheet's. */
const otherNameText = (f: ProfitFillPlan): string => (f.logbookPilot ? ` · ⚠️ the logbook says ${plainText(f.logbookPilot.slice(0, 40))} flew it, the sheet says ${plainText(f.pilot.slice(0, 40))}` : '');

/** The pilot's pay for a row, in words and how it was worked out, or why there is none. Empty when its cell isn't going to be filled anyway. */
function payText(p: PayPlan): string {
  if (p.cell === 'zeroed') return ' · pilot pay: left at $0 (it was set back to $0 after I wrote one)';
  if (p.cell !== 'empty') return '';
  if (p.problem !== null) return ` · pilot pay: ${PROBLEM_TEXT[p.problem]}`;
  if (p.amount === null) return p.basis === 'safety' && p.safety ? ` · pilot pay: nothing to write (${safetyHow(p)})` : ' · pilot pay: not worked out';
  const how =
    p.basis === 'safety'
      ? safetyHow(p)
      : p.basis === 'share'
        ? `${p.usualShare ?? PAY_SHARE_PERCENT}% of the profit`
        : p.basis === 'minimum'
          ? `the ${formatMoney(p.usualMinimum ?? PAY_MINIMUM)} minimum`
          : `loss, ${Math.round(p.distanceNm ?? 0).toLocaleString('en-US')} nm flown`;
  return ` · pilot pay ${formatMoney(p.amount)} (${how})`;
}

/** What would go in the row's Safety Deductions cell, or why nothing would (the airline asked for deductions and this flight's pay is cut). */
function deductionText(f: ProfitFillPlan): string {
  if (f.deduction) return ` · deduction ${formatMoney(f.deduction)}`;
  return f.deductionCell === 'filled' ? ' · deduction: the Safety Deductions cell already has something (left alone)' : '';
}

/** How the pay of the blank rows stands: to be filled, already filled in or set back to $0 on purpose (left alone), or not worked out. */
function paySummary(fills: ProfitFillPlan[]): { fill: number; kept: number; zeroed: number; none: number; noColumn: number } {
  return {
    fill: fills.filter((f) => f.payPlan.cell === 'empty' && f.payPlan.amount !== null).length,
    kept: fills.filter((f) => f.payPlan.cell === 'filled').length,
    zeroed: fills.filter((f) => f.payPlan.cell === 'zeroed').length,
    none: fills.filter((f) => f.payPlan.cell === 'empty' && f.payPlan.amount === null).length,
    noColumn: fills.filter((f) => f.payPlan.cell === 'missing').length,
  };
}

const row = (n: number, text: string) => `row ${n} · ${text}`;
const flight = (callsign: string, route: string, day: number) => `${callsign ? `${plainText(callsign)} ` : ''}${route} · ${dayName(day)}`;

/** Add as many of `items` to `lines` as fit in `budget` characters in all, and say how many were left out. */
function addWithin(lines: string[], items: string[], budget: number, total = items.length): void {
  let shown = 0;
  for (const item of items) {
    if ([...lines, item, `…and ${total - shown - 1} more.`].join('\n').length > budget) break;
    lines.push(item);
    shown++;
  }
  if (shown < total) lines.push(`…and ${total - shown} more.`);
}

/** The counts of what the deductions would do (the airline asked for them to be written): to be written, already something in the cell, or no such column. */
function deductionSummary(fills: ProfitFillPlan[]): { write: number; filled: number; missing: number } {
  return {
    write: fills.filter((f) => f.deduction).length,
    filled: fills.filter((f) => f.deductionCell === 'filled').length,
    missing: fills.filter((f) => f.deductionCell === 'missing').length,
  };
}

/** One line on the Safety Deductions column, only where the airline asked for deductions and some flight's pay is cut. */
function deductionBullet(fills: ProfitFillPlan[]): string[] {
  const s = deductionSummary(fills);
  if (s.write + s.filled + s.missing === 0) return [];
  if (s.missing > 0 && s.write + s.filled === 0) return ['• 🧾 The sheet has no **Safety Deductions** column, so what the hard landings take off would not be written'];
  const parts = [
    ...(s.write > 0 ? [`**${s.write}** would be written (what the pay would have been, less what it is)`] : []),
    ...(s.filled > 0 ? [`**${s.filled}** already have something in them (left exactly as they are)`] : []),
  ];
  return [`• 🧾 Safety Deductions beside those: ${parts.join(', ')}`];
}

/** Lines on landing safety, when it touches the rows: pay cut, flights left alone for want of a trustworthy reading, and flights held for a later run. */
function safetyBullets(fills: ProfitFillPlan[], waiting: number, held: HeldFlight[]): string[] {
  const cut = fills.filter((f) => f.payPlan.cell === 'empty' && f.payPlan.safety).length;
  const unsure = held.filter((h) => h.reason === 'airline-flight-unsure').length;
  const noRate = held.length - unsure;
  return [
    ...(cut > 0 ? [`• ⚖️ **${cut}** have their pilot pay cut for a hard landing (safety pay)`] : []),
    ...deductionBullet(fills),
    ...(noRate > 0 ? [`• ⏸️ **${noRate}** are left alone, profit and pay both, because safety pay is on and FsHub's landing rate for ${noRate === 1 ? 'it' : 'them'} can't be trusted: your managers are told, and can fill ${noRate === 1 ? 'it' : 'them'} in by hand`] : []),
    ...(unsure > 0 ? [`• ⏸️ **${unsure}** are left alone, profit and pay both, because a hard landing there may not have been on one of the airline's flights: your managers are asked to check, and can fill ${unsure === 1 ? 'it' : 'them'} in by hand`] : []),
    ...(waiting > 0 ? [`• ⏳ **${waiting}** would be filled, but FsHub's landing rate for ${waiting === 1 ? 'it' : 'them'} couldn't be read yet, so ${waiting === 1 ? 'it waits' : 'they wait'} for the next run (safety pay is on)`] : []),
  ];
}

/** One line on the pilots' pay beside the blank profits. */
function payBullet(fills: ProfitFillPlan[]): string {
  const s = paySummary(fills);
  if (s.noColumn === fills.length) return '• 💵 The sheet has no Pilot Pay column, so only Profit Made would be filled';
  const parts = [
    ...(s.fill > 0 ? [`**${s.fill}** empty or $0, with a pay I can work out`] : []),
    ...(s.none > 0 ? [`**${s.none}** empty or $0, with a pay I can't work out yet`] : []),
    ...(s.kept > 0 ? [`**${s.kept}** already have a pay in them (left exactly as they are)`] : []),
    ...(s.zeroed > 0 ? [`**${s.zeroed}** set back to $0 after I wrote one (left alone)`] : []),
  ];
  return `• 💵 Pilot Pay beside those: ${parts.join(', ')}`;
}

/** What was found, in words. Reading only: nothing in it has been changed. */
export function profitReport(airline: string, a: ProfitAnalysis): string {
  const lines = [
    `💰 **Profit check: ${plainText(airline)}**`,
    `I read ${a.aircraft} aircraft logbook${a.aircraft === 1 ? '' : 's'} from Aeroconomy${a.leased > 0 ? ` (${a.aircraft - a.leased} owned, ${a.leased} leased)` : ''} (${a.logbookFlights} flights, ${a.usableFlights} flown under the airline's own callsign) and compared them with the ${a.sheetCompleted} flights ticked as completed in the sheet.`,
    ...(a.leasedProblem ? [`• ⚠️ I couldn't list the airline's leased aircraft (${a.leasedProblem.replace(/\.$/, '')}), so only the aircraft it owns are in this.`] : []),
    ...(a.leasedHidden > 0 ? [`• ⚠️ Aeroconomy wouldn't show **${a.leasedHidden}** leased aircraft logbook${a.leasedHidden === 1 ? '' : 's'} to this account, so ${a.leasedHidden === 1 ? 'its' : 'their'} flights are left out.`] : []),
    `• ✅ **${a.agree}** have a Profit Made that agrees with Aeroconomy (within a dollar)`,
    `• ✏️ **${a.different.length}** have a Profit Made that is not what Aeroconomy says`,
    `• ⬜ **${a.fills.length}** have a blank Profit Made that Aeroconomy can fill in`,
    ...(a.fills.length > 0 ? [payBullet(a.fills)] : []),
    ...(a.others ? [`• 👤 **${a.others}** ${a.others === 1 ? 'is' : 'are'} left alone: the only flight that fits was flown by another pilot the sheet names`] : []),
    ...safetyBullets(a.fills, a.waiting ?? 0, a.held ?? []),
    ...(a.unreadable > 0 ? [`• 🔒 **${a.unreadable}** have something in Profit Made that is not an amount (like TBD): left exactly as it is`] : []),
    ...(a.noPayout ? [`• ✈️ **${a.noPayout}** ${a.noPayout === 1 ? 'was' : 'were'} diverted (flown as more than one logbook flight) and ${a.noPayout === 1 ? 'shows' : 'show'} no manifest payout in the logbook, so there is nothing to fill in: left alone`] : []),
    `• ❔ **${a.unmatched}** I found no logbook flight for${a.unmatched > 0 ? " (Aeroconomy only lets me read the newest 100 entries of each aircraft's logbook, so older flights are out of reach)" : ''}, and **${a.ambiguous}** could be more than one flight (left alone)`,
  ];
  if (a.different.length > 0) {
    lines.push('', '**Different** (the sheet is not changed; a manager should look):');
    const shown = a.different.slice(0, SHOWN_DIFFERENT).map((d) => `• ${row(d.row, `${flight(d.callsign, d.route, d.day)} · sheet ${formatMoney(d.sheet)} · Aeroconomy ${formatMoney(d.aeroconomy)}`)}`);
    addWithin(lines, shown, Math.round(REPORT_BUDGET * 0.6), a.different.length);
  }
  if (a.fills.length > 0) {
    lines.push('', '**Blank, could be filled in:**');
    const shown = a.fills.slice(0, SHOWN_FILLS).map((f) => `• ${row(f.row, `${flight(f.callsign, f.route, f.day)} · ${formatMoney(f.value)}${divertText(f)}${payText(f.payPlan)}${deductionText(f)}${otherNameText(f)}`)}`);
    addWithin(lines, shown, REPORT_BUDGET, a.fills.length);
  }
  if (a.held && a.held.length > 0) {
    lines.push('', '**Left alone (safety pay):**');
    const shown = a.held.slice(0, SHOWN_FILLS).map((h) => `• ${row(h.row, `${flight(h.callsign, h.route, h.day)} · ${HELD_TEXT[h.reason](h)}`)}`);
    addWithin(lines, shown, 1900, a.held.length);
  }
  return lines.join('\n');
}

/**
 * What pressing the button would write, for the admin to read first. A `note` (who asked, who may press, or why it is not where it was
 * meant to be) goes after the closing words, and is counted in the budget so the message always fits.
 */
export function previewText(airline: string, fills: ProfitFillPlan[], note = ''): string {
  // Said in the closing words, which are never cut off: the rows concerned may be further down than the lines that are shown.
  const other = fills.filter((f) => f.logbookPilot !== undefined);
  const check = other.length > 0 ? `⚠️ On ${other.length === 1 ? 'row' : 'rows'} ${other.slice(0, 15).map((f) => f.row).join(', ')}${other.length > 15 ? ' and more' : ''} the logbook's pilot is not the name in the sheet: check ${other.length === 1 ? 'it' : 'them'} before pressing **Write**.\n` : '';
  const diverted = fills.filter((f) => f.via && f.via.length > 0);
  const divertNote = diverted.length > 0 ? `✈️ On ${diverted.length === 1 ? 'row' : 'rows'} ${diverted.slice(0, 15).map((f) => f.row).join(', ')}${diverted.length > 15 ? ' and more' : ''} the flight was diverted and flown as more than one logbook flight: the figure is what its manifest paid, not the profits of its flights added up.\n` : '';
  const closing = `${check}${divertNote}Each one is checked again against the sheet as it is when you press the button, and skipped if its row has moved, its pilot or box has changed, or the cell is no longer empty. Nothing is written unless you press **Write**.${note ? `\n${note}` : ''}`;
  const lines = [
    `✍️ **Fill blank Profit Made cells: ${plainText(airline)}**`,
    `I would write the profit Aeroconomy gives, rounded up to a whole dollar (Aeroconomy has no cents), into **${fills.length}** Profit Made cell${fills.length === 1 ? '' : 's'} that ${fills.length === 1 ? 'is' : 'are'} empty today${payIntro(fills)}`,
    '',
  ];
  const shown = fills.slice(0, SHOWN_FILLS).map((f) => `• ${row(f.row, `${flight(f.callsign, f.route, f.day)} · ${formatMoney(f.value)} (Aeroconomy: ${formatMoney(f.exact)})${divertText(f)}${payText(f.payPlan)}${deductionText(f)}${otherNameText(f)}`)}`);
  addWithin(lines, shown, PREVIEW_BUDGET - closing.length - 2, fills.length);
  lines.push('', closing);
  return lines.join('\n');
}

/** The rest of the preview's opening sentence: what would go in the Pilot Pay cells, and what would not. */
function payIntro(fills: ProfitFillPlan[]): string {
  const s = paySummary(fills);
  const left = [
    ...(s.kept > 0 ? [`**${s.kept}** already have a pay in Pilot Pay`] : []),
    ...(s.zeroed > 0 ? [`**${s.zeroed}** were set back to $0 after I wrote a pay`] : []),
    ...(s.none > 0 ? [`**${s.none}** have a pay I can't work out`] : []),
  ];
  const tail = left.length > 0 ? ` (${left.join('; ')}: left as they are)` : '';
  const d = deductionSummary(fills);
  const deductions =
    d.write > 0
      ? ` I would also write what the hard landing takes off the pay (what it would have paid, less what it pays) into **${d.write}** empty Safety Deductions cell${d.write === 1 ? '' : 's'}.`
      : d.missing > 0 && d.filled === 0
        ? ' The sheet has no Safety Deductions column, so no deductions would be written.'
        : '';
  const nothingElse = `${deductions} I would change nothing else, and no other cell that has anything in it.`;
  if (s.noColumn === fills.length) return `. The sheet has no Pilot Pay column.${nothingElse}`;
  if (s.fill === 0) return `${tail}.${nothingElse}`;
  const share = fills.find((f) => f.payPlan.usualShare !== undefined)?.payPlan.usualShare ?? PAY_SHARE_PERCENT;
  const least = formatMoney(fills.find((f) => f.payPlan.usualMinimum !== undefined)?.payPlan.usualMinimum ?? PAY_MINIMUM);
  const rule = `${share}% of the profit, rounded up to a whole dollar (at least ${least}), or for a flight that lost money ${least} plus $1,000 per 500 nm beyond the first 1,000, by FsHub's distance`;
  return `, and the pilot's pay into **${s.fill}** Pilot Pay cell${s.fill === 1 ? '' : 's'} that ${s.fill === 1 ? 'is' : 'are'} empty or $0: ${rule}${tail}.${nothingElse}`;
}

/* ------------------------------------------------------------------ deductions for flights already filled in */

type DeductionCounts = Pick<DeductionAnalysis, 'already' | 'uncut' | 'paidInFull' | 'differs' | 'unpaid' | 'noRate' | 'waiting'> & { fills: { length: number } };

/** The schedule's flights and the finished ferries, counted together. */
function withFerries(a: DeductionAnalysis, f: FerryDeductions | null): DeductionCounts {
  if (!f) return a;
  return {
    fills: { length: a.fills.length + f.fills.length },
    already: a.already + f.already,
    uncut: a.uncut + f.uncut,
    paidInFull: a.paidInFull + f.paidInFull,
    differs: a.differs + f.differs,
    unpaid: a.unpaid + f.unpaid,
    noRate: a.noRate + f.noRate,
    waiting: a.waiting,
  };
}

/** The lines that say what a look for missing deductions found, besides the ones it could write. Only the kinds that have any are said. */
function deductionCounts(a: DeductionCounts): string[] {
  const n = (count: number, one: string, many: string = one) => `**${count}** ${count === 1 ? one : many}`;
  return [
    `• ✍️ ${n(a.fills.length, 'can have its deduction written: the Pilot Pay in the sheet is exactly what the cut gives', 'can have their deduction written: the Pilot Pay in the sheet is exactly what the cut gives')}`,
    ...(a.paidInFull > 0 ? [`• 💵 ${n(a.paidInFull, 'landed hard but was paid in full in the sheet, so nothing was taken off and nothing is recorded', 'landed hard but were paid in full in the sheet, so nothing was taken off and nothing is recorded')}`] : []),
    ...(a.differs > 0 ? [`• ✋ ${n(a.differs, 'has a Pilot Pay that is not what the cut gives (somebody changed it, or the percentages changed since): left alone', 'have a Pilot Pay that is not what the cut gives (somebody changed it, or the percentages changed since): left alone')}`] : []),
    ...(a.unpaid > 0 ? [`• 💤 ${n(a.unpaid, 'has no Pilot Pay yet, so there is nothing to record a deduction against', 'have no Pilot Pay yet, so there is nothing to record a deduction against')}`] : []),
    ...(a.already > 0 ? [`• 🔒 ${n(a.already, 'already has something in Safety Deductions (left exactly as it is)', 'already have something in Safety Deductions (left exactly as they are)')}`] : []),
    ...(a.uncut > 0 ? [`• ➖ ${n(a.uncut, 'was not cut: it landed before safety pay was turned on, more gently than Tier 2, or the cut took nothing off', 'were not cut: they landed before safety pay was turned on, more gently than Tier 2, or the cut took nothing off')}`] : []),
    ...(a.noRate > 0 ? [`• ❔ ${n(a.noRate, "has no landing rate (or distance) from FsHub that I can use, so I can't tell", "have no landing rate (or distance) from FsHub that I can use, so I can't tell")}`] : []),
    ...(a.waiting > 0 ? [`• ⏳ ${n(a.waiting, "I haven't been able to ask FsHub about yet (I ask about at most 50 a run): run this again", "I haven't been able to ask FsHub about yet (I ask about at most 50 a run): run this again")}`] : []),
  ];
}

/** What a look for missing deductions found, in words. Reading only. */
export function deductionReport(airline: string, a: DeductionAnalysis, ferry: FerryDeductions | null = null): string {
  const lines = [
    `🧾 **Missing Safety Deductions: ${plainText(airline)}**`,
    `I read ${a.aircraft} aircraft logbook${a.aircraft === 1 ? '' : 's'} from Aeroconomy and the sheet, and matched **${a.matched}** completed flights to the logbooks.`,
    ...(ferry && ferry.matched > 0 ? [`I also looked at **${ferry.matched}** finished ferry flight${ferry.matched === 1 ? '' : 's'} on the Ferry Flights tab; ${ferry.matched === 1 ? 'it is' : 'they are'} counted below.`] : []),
    ...(ferry?.problem ? [`• ⚠️ ${ferry.problem}`] : []),
    ...(a.leasedProblem ? [`• ⚠️ I couldn't list the airline's leased aircraft (${a.leasedProblem.replace(/\.$/, '')}), so only the aircraft it owns are in this.`] : []),
    ...(a.leasedHidden > 0 ? [`• ⚠️ Aeroconomy wouldn't show **${a.leasedHidden}** leased aircraft logbook${a.leasedHidden === 1 ? '' : 's'} to this account, so ${a.leasedHidden === 1 ? 'its' : 'their'} flights are left out.`] : []),
    ...deductionCounts(withFerries(a, ferry)),
  ];
  return lines.join('\n');
}

/** The same for a ferry. */
function ferryDeductionLine(f: FerryDeductionFill): string {
  return `• Ferry Flights ${row(f.row, `${plainText(f.route.replace(/-/g, ' → '))} · ${dayName(f.day)} · ${tierName(f.tier)} (-${f.fpm} fpm) · paid ${formatMoney(f.pay)}, ${formatMoney(f.normal)} without the cut · deduction ${formatMoney(f.deduction)}`)}`;
}

/** One flight to be given its deduction, as a line. */
function deductionLine(f: DeductionFill): string {
  return `• ${row(f.row, `${flight(f.callsign, f.route, f.day)} · ${tierName(f.tier)} (-${f.fpm} fpm) · paid ${formatMoney(f.pay)}, ${formatMoney(f.normal)} without the cut · deduction ${formatMoney(f.deduction)}`)}`;
}

/**
 * What pressing the button would write, for the admin to read first. A `note` (who asked, who may press, or why it is not where it was meant to be) goes after
 * the closing words, and is counted in the budget so the message always fits.
 */
export function deductionPreviewText(airline: string, a: DeductionAnalysis, note = '', ferry: FerryDeductions | null = null): string {
  const closing = `Each one is checked again against the sheet as it is when you press the button, and skipped if its row has moved, its pilot or box has changed, its Pilot Pay is not what it is now, or the cell is no longer empty. Nothing is written unless you press **Write**.${note ? `\n${note}` : ''}`;
  const ferries = ferry?.fills ?? [];
  const total = a.fills.length + ferries.length;
  const where = ferries.length === 0 ? '' : a.fills.length === 0 ? ' on the Ferry Flights tab' : ` (${ferries.length} of them on the Ferry Flights tab)`;
  const lines = [
    `✍️ **Add missing Safety Deductions: ${plainText(airline)}**`,
    `I would write what each hard landing took off (what the flight would have paid, less what it was paid) into **${total}** empty Safety Deductions cell${total === 1 ? '' : 's'}${where}, beside Pilot Pay that already matches the cut. I would change nothing else.`,
    ...(ferry?.problem ? [`• ⚠️ ${ferry.problem}`] : []),
    ...deductionCounts(withFerries(a, ferry)).slice(1),
    '',
  ];
  addWithin(lines, [...a.fills.map(deductionLine), ...ferries.map(ferryDeductionLine)].slice(0, SHOWN_FILLS), PREVIEW_BUDGET - closing.length - 2, total);
  lines.push('', closing);
  return lines.join('\n');
}

export function profitButtons(token: string, count: number): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
  return [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`profit:go:${token}`).setLabel(`Write ${count} cell${count === 1 ? '' : 's'}`).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`profit:no:${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

/* ------------------------------------------------------------------ showing the preview, and who may confirm it */

/**
 * Show the cells that filling in would write, with Write and Cancel: in the reply to whoever asked, or in the owner's DMs when it was asked for on
 * the settings page (which has no buttons of its own). If the DM does not work, it is shown in the reply with a line saying why.
 */
export async function showPreview(ctx: BotContext, interaction: ChatInputCommandInteraction, panel: Panel, fills: ProfitFillPlan[]): Promise<void> {
  const now = ctx.now();
  const count = fills.length + fills.filter((f) => f.pay !== null && f.pay !== undefined).length + fills.filter((f) => f.deduction).length;
  const asker = interaction.user.id;
  await deliverPreview(ctx, interaction, (where, note) => {
    const token = rememberFills({ userId: asker, guildId: panel.guildId, panelId: panel.id, fills, where }, now, where === 'here' ? PENDING_TTL_MS : SHARED_TTL_MS);
    return { token, message: { content: previewText(panel.airlineName, fills, note), components: profitButtons(token, count), allowedMentions: noPings } };
  });
}

/** The same for the Safety Deductions to add beside pay that is already in the sheet (`/setup profit action:deductions`). */
export async function showDeductionPreview(ctx: BotContext, interaction: ChatInputCommandInteraction, panel: Panel, found: DeductionAnalysis, ferry: FerryDeductions | null = null): Promise<void> {
  const now = ctx.now();
  const asker = interaction.user.id;
  await deliverPreview(ctx, interaction, (where, note) => {
    const onFerries = ferry?.gid && ferry.fills.length > 0 ? { ferry: { gid: ferry.gid, fills: ferry.fills } } : {};
    const token = rememberFills({ userId: asker, guildId: panel.guildId, panelId: panel.id, fills: [], deductions: found.fills, ...onFerries, where }, now, where === 'here' ? PENDING_TTL_MS : SHARED_TTL_MS);
    return { token, message: { content: deductionPreviewText(panel.airlineName, found, note, ferry), components: profitButtons(token, found.fills.length + (ferry?.fills.length ?? 0)), allowedMentions: noPings } };
  });
}

/** Show a preview in the reply, or in the DMs of whoever asked when the reply cannot hold its buttons. */
async function deliverPreview(
  ctx: BotContext,
  interaction: ChatInputCommandInteraction,
  make: (where: ProfitSendTo, note: string) => { token: string; message: { content: string; components: ActionRowBuilder<MessageActionRowComponentBuilder>[]; allowedMentions: typeof noPings } },
): Promise<void> {
  let instead = '';
  if ((interaction as { previewTo?: 'dm' }).previewTo === 'dm') {
    const { token, message } = make('dm', '');
    try {
      await interaction.user.send(message);
      await interaction.editReply({ content: '📬 I sent the preview to your Discord direct messages. Nothing is written until you press **Write** there.', allowedMentions: noPings });
      return;
    } catch (e) {
      pending.delete(token);
      if (!isDmClosed(e)) ctx.log.warn('Could not DM the profit preview', e);
      instead = `⚠️ I couldn't send it to your DMs (${isDmClosed(e) ? 'your DMs from this server are closed' : 'something went wrong, it is in my log'}), so it is here instead.`;
    }
  }
  const { message } = make('here', instead);
  await interaction.editReply(message);
}

const REASON_TEXT: Record<string, string> = {
  gone: 'the row is no longer in the sheet',
  moved: 'the row has moved',
  changed: 'the pilot named on the row changed',
  'not-completed': 'the row is no longer ticked as completed',
  filled: 'the cell has something in it now',
  'pay-changed': 'the Pilot Pay is not what it was',
};

/**
 * May this person press this button? Anyone allowed to do the task for that airline, as things stand now. In a DM nobody but the person it was sent
 * to is there, and who they are in the server is asked of Discord.
 */
export async function mayConfirm(ctx: BotContext, interaction: ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction, wanted: { userId: string; guildId: string; panelId?: number }, task: TaskId): Promise<boolean> {
  if (interaction.guildId === null) {
    if (interaction.user.id !== wanted.userId) return false;
    try {
      const guild = await interaction.client.guilds.fetch(wanted.guildId);
      const member = await guild.members.fetch({ user: wanted.userId, force: true }); // who may write to the airline's sheet is asked of Discord, not read from an old copy
      return mayDo(ctx.store, wanted.guildId, { admin: member.permissions.has(PermissionFlagsBits.ManageGuild), hasRole: (id) => member.roles.cache.has(id) }, task, wanted.panelId);
    } catch {
      return false; // no longer in the server, or the bot no longer is
    }
  }
  if (interaction.guildId !== wanted.guildId) return false;
  return mayDo(ctx.store, wanted.guildId, standingOfInteraction(interaction), task, wanted.panelId);
}

/** The buttons of the preview: `profit:go:<token>` writes it, `profit:no:<token>` drops it. Only someone allowed to add profit and pay for that airline can press them. */
export const profitHandler: ComponentHandler = {
  prefix: 'profit',
  async handle(ctx, interaction) {
    if (!interaction.isButton()) return;
    const [, way, token] = interaction.customId.split(':');
    const wanted = token ? pending.get(token) : undefined;
    const now = ctx.now();
    if (!wanted || wanted.expiresAt < now || (way !== 'go' && way !== 'no')) {
      if (token) pending.delete(token);
      await interaction.update({ content: 'That preview has expired or was already used, and nothing was written. Make a new preview to see the cells again.', components: [], allowedMentions: noPings });
      return;
    }
    // Read now and not when the preview was made, so unticking a box takes effect on previews that are already open.
    if (!(await mayConfirm(ctx, interaction, wanted, 'write'))) {
      await interaction.reply({ content: "You aren't allowed to add profit and pay for this airline.", flags: MessageFlags.Ephemeral, allowedMentions: noPings });
      return;
    }
    // Nothing is awaited between that check and taking the preview off the list, so when two people press at once only one of them gets it.
    if (!pending.delete(token as string)) {
      await interaction.reply({ content: 'Someone else pressed this a moment ago, so nothing more was written.', flags: MessageFlags.Ephemeral, allowedMentions: noPings });
      return;
    }
    if (way === 'no') {
      await interaction.update({ content: 'Cancelled. Nothing was written to the sheet.', components: [], allowedMentions: noPings });
      return;
    }

    await answerOrPutBack(() => interaction.deferUpdate(), () => pending.set(token as string, wanted));
    const panel = ctx.store.getPanel(wanted.panelId);
    if (!panel || !ctx.writeback || !ctx.writeback.enabledFor(panel)) {
      await interaction.editReply({ content: "I can't write to that sheet any more (the panel is gone, or writing to it was switched off), so nothing was written.", components: [], allowedMentions: noPings });
      return;
    }
    try {
      if (wanted.deductions) {
        const said = (done: DeductionWriteResult, where: string): string[] => {
          const left = new Map<string, number>();
          for (const x of done.skipped) left.set(x.reason, (left.get(x.reason) ?? 0) + 1);
          return [
            `✅ Wrote **${done.written.length}** Safety Deductions cell${done.written.length === 1 ? '' : 's'} ${where} at ${ts(now, 't')}${done.written.length > 0 ? `: ${done.written.slice(0, 12).map((w) => w.cell).join(', ')}${done.written.length > 12 ? '…' : ''}` : '.'}`,
            ...(done.skipped.length > 0 ? [`Left alone, because they changed since the preview: ${[...left].map(([r, n]) => `${n} (${REASON_TEXT[r] ?? r})`).join('; ')}.`] : []),
          ];
        };
        const text: string[] = [];
        if (wanted.deductions.length > 0) {
          const done = await ctx.writeback.fillDeductions(
            panel,
            wanted.deductions.map((d) => ({ sourceKey: d.sourceKey, value: d.deduction, row: d.row, pilot: d.pilot, pay: d.pay })),
          );
          text.push(...said(done, 'in the sheet'));
        }
        if (wanted.ferry) {
          // Said apart: by now the schedule's cells may be written, so a failure here is not "nothing was written".
          try {
            const done = await ctx.writeback.fillFerryDeductions(panel, wanted.ferry.gid, wanted.ferry.fills.map((f) => ({ row: f.row, pilot: f.pilot, route: f.route, day: f.day, pay: f.pay, value: f.deduction })));
            text.push(...said(done, 'on the Ferry Flights tab'));
          } catch (e) {
            if (!(e instanceof WriteBackError)) throw e;
            text.push(`⚠️ I couldn't write to the Ferry Flights tab, so no ferry flight was given its deduction: ${e.message}`);
          }
        }
        await interaction.editReply({ content: text.join('\n'), components: [], allowedMentions: noPings });
        return;
      }
      const result = await ctx.writeback.fillProfits(panel, wanted.fills);
      // Remember which pay cells were written by this bot: one that is later set back to $0 is then known to be somebody's own choice.
      if (result.paid.length > 0) ctx.store.recordPayWrites(panel.id, result.paid.map((p) => ({ sourceKey: p.sourceKey, cents: Math.round(p.value * 100) })), now);
      const skipped = new Map<string, number>();
      for (const s of result.skipped) skipped.set(s.reason, (skipped.get(s.reason) ?? 0) + 1);
      const lines = [
        `✅ Wrote **${result.written.length}** Profit Made cell${result.written.length === 1 ? '' : 's'} in the sheet at ${ts(now, 't')}${result.written.length > 0 ? `: ${result.written.slice(0, 12).map((w) => w.cell).join(', ')}${result.written.length > 12 ? '…' : ''}` : '.'}`,
        ...(result.paid.length > 0 ? [`💵 And **${result.paid.length}** Pilot Pay cell${result.paid.length === 1 ? '' : 's'}: ${result.paid.slice(0, 12).map((w) => w.cell).join(', ')}${result.paid.length > 12 ? '…' : ''}`] : []),
        ...(result.deducted.length > 0 ? [`🧾 And **${result.deducted.length}** Safety Deductions cell${result.deducted.length === 1 ? '' : 's'}: ${result.deducted.slice(0, 12).map((w) => w.cell).join(', ')}${result.deducted.length > 12 ? '…' : ''}`] : []),
        ...(result.deductionLeft > 0 ? [`Left alone: **${result.deductionLeft}** Safety Deductions cell${result.deductionLeft === 1 ? '' : 's'} could not be written (${result.deductionLeft === 1 ? 'it has' : 'they have'} something in ${result.deductionLeft === 1 ? 'it' : 'them'}, the Pilot Pay beside ${result.deductionLeft === 1 ? 'it has' : 'them has'} a pay, or the column is gone).`] : []),
        ...(result.payLeft > 0 ? [`Left alone: **${result.payLeft}** Pilot Pay cell${result.payLeft === 1 ? '' : 's'} had something in ${result.payLeft === 1 ? 'it' : 'them'} by then.`] : []),
        ...(result.skipped.length > 0 ? [`Left alone, because they changed since the preview: ${[...skipped].map(([r, n]) => `${n} (${REASON_TEXT[r] ?? r})`).join('; ')}.`] : []),
      ];
      await interaction.editReply({ content: lines.join('\n'), components: [], allowedMentions: noPings });
    } catch (e) {
      if (!(e instanceof WriteBackError)) throw e;
      await interaction.editReply({ content: `I couldn't write to the sheet, so nothing was written: ${e.message}`, components: [], allowedMentions: noPings });
    }
  },
};

import type { AeroAircraft, AirlinePerformance, LogFlight } from '../aeroconomy/account.js';
import { AeroconomyError } from '../aeroconomy/http.js';
import type { Job, Panel, Store } from '../db/store.js';
import { appNow } from '../util/clock.js';
import { plainText, routeText, truncate } from '../util/format.js';
import { silentLogger, type Logger } from '../util/log.js';
import { cancelRecord, pruneCancellations } from './cancellations.js';
import { ProfitError } from './airlineProfits.js';
import { adviseFerries, candidatesFor, type AdviceFlight, type AdviceSource, type FerryAdvice } from './ferryAdvice.js';
import { listPostRecords, loadPostRecord, prunePostRecords, referralFor, savePostRecord, type PostRecord, type Referral } from './operationsReferral.js';

/**
 * The Operations Update: once a day, when the landing windows of a day's flights have closed, a plain post in one channel saying how the airline did: its profit,
 * the flights completed and cancelled (and why), where the aircraft those cancelled flights were for are now and whether they have to be ferried to where they are
 * needed next, what each aircraft that flew earned, its customer service rating with a trend, and its government subsidy.
 * It is from the bot, in no one's voice, and pings nobody.
 *
 * A *period* is what one update covers: from the end of the one before to the moment the last window of a day's flights closed. Because one update starts exactly
 * where the last stopped, no flight is counted in two of them or in none. Flights are counted by when they landed (from the aircraft's logbook, which is also where
 * the profit comes from), and a cancelled flight by when its window would have closed. The first update covers the 24 hours before the window closed.
 */

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The update waits this long after the last window closes, so the landings made at the very end have been recorded. */
const GRACE_MS = HOUR;
/** A read that failed for a reason that may pass (Aeroconomy busy or out of reach) is waited out this long after the update was due, and then left out of it. */
const PATIENCE_MS = 6 * HOUR;
/** After a post or a read that did not go, try again after this long. */
const RETRY_MS = 30 * MIN;
/** A window that closed longer ago than this is not reported (the bot was off), so it never posts a pile of old days. */
const LOOKBACK_MS = 72 * HOUR;
/** The most updates one run posts (after the bot was off for a day or two). */
const MAX_PER_RUN = 3;
/** Old bookkeeping (cancellations, the records kept to change a post) is looked through this often, not every minute. */
const HOUSEKEEPING_MS = HOUR;
/** With nothing due, the schedule is looked at again after this long at the latest (it may have changed), and sooner if a day's windows close before then. */
const LOOK_MS = 10 * MIN;
/** While something stands in the way of posting, the log says so again this often. */
const REMIND_MS = 6 * HOUR;
/** What was read from Aeroconomy for an update is used again for a retry this soon after, instead of reading every logbook again. */
const REUSE_MS = 2 * HOUR;

const KV = { cut: 'ops.cut.', satisfaction: 'ops.satisfaction.' } as const;

const startOfUtcDay = (ms: number): number => ms - (((ms % DAY) + DAY) % DAY);
const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/* ------------------------------------------------------------------ when an update is due */

/** A day of the airline's flights, by the day their landing window opens, and when the last of those windows closes. */
export interface FlightDay {
  day: string;
  closesAt: number;
}

/**
 * The days the airline has flights on, soonest first, each with when its last window closes. A flight with no window end closes at the end of its day; a flight
 * that has been taken off the schedule is not counted.
 */
export function flightDays(jobs: ReadonlyArray<Pick<Job, 'availableFrom' | 'deadline'> & { status?: Job['status'] }>): FlightDay[] {
  const closes = new Map<string, number>();
  for (const job of jobs) {
    if (job.status === 'removed') continue;
    const opens = job.availableFrom ?? job.deadline;
    if (opens === null) continue;
    const closesAt = Math.max(opens, job.deadline ?? startOfUtcDay(opens) + DAY - 1);
    const day = dayKey(opens);
    closes.set(day, Math.max(closes.get(day) ?? 0, closesAt));
  }
  return [...closes].map(([day, closesAt]) => ({ day, closesAt })).sort((a, b) => a.closesAt - b.closesAt);
}

/* ------------------------------------------------------------------ what it says */

/** What an update says, before it is dressed for Discord. Everything the airline's managers see in it is here. */
export interface OperationsReport {
  airline: string;
  /** The day of the flights the update is about (`2026-12-21`), and the period it covers. */
  day: string;
  periodStart: number;
  periodEnd: number;
  completed: number;
  /** What the aircraft made, or null (with `profitProblem` saying why) when that could not be read. */
  profit: { total: number; aircraft: Array<{ name: string; type: string | null; flights: number; profit: number }> } | null;
  profitProblem: string | null;
  cancelled: Array<{ code: string; route: string; reason: string | null }>;
  /** For each cancelled flight, the aircraft it was for and whether it has to be ferried; null (with `ferriesProblem`) when the fleet could not be read. */
  ferries: FerryAdvice[] | null;
  ferriesProblem: string | null;
  /** Customer service and subsidy as Aeroconomy gives them, the customer service as it was at the last update, or null when they could not be read. */
  performance: { reading: AirlinePerformance; before: number | null } | null;
  performanceProblem: string | null;
}

/** An update as a message: a title, a description and some fields, with a line at the foot. */
export interface OperationsMessage {
  title: string;
  description: string;
  fields: Array<{ name: string; value: string }>;
  footer: string;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** `Monday 21 December 2026`. */
export function longDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** `21 Dec 06:00`, UTC; a moment a second short of a minute is rounded up, so a window that closes at 05:59:59 reads 06:00. */
export function stamp(ms: number): string {
  const d = new Date(Math.ceil(ms / MIN) * MIN);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCDate()} ${(MONTHS[d.getUTCMonth()] as string).slice(0, 3)} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

/** `$1,234,567`, or `-$1,234` for a loss. Whole dollars. */
export function money(n: number): string {
  const whole = Math.round(Math.abs(n)); // half a dollar rounds the same way whichever side of nothing it is on
  return `${n < 0 && whole !== 0 ? '-' : ''}$${whole.toLocaleString('en-US')}`;
}

const pct = (n: number): string => `${n.toFixed(2)}%`;

/** How the customer service rating has moved since the last update: an arrow and by how many points, or that there is nothing to compare with. */
export function trendText(now: number, before: number | null): string {
  if (before === null) return 'first reading, so no trend yet';
  const diff = Math.round((now - before) * 100) / 100;
  if (diff === 0) return `▬ no change since the last update (${pct(before)})`;
  return `${diff > 0 ? '▲' : '▼'} ${Math.abs(diff).toFixed(2)} points since the last update (${pct(before)})`;
}

/**
 * Lines into fields of at most about 1,000 characters, so one field never passes Discord's limit. `gap` is what goes between two lines (a blank line spaces them out),
 * and `maxLine` the longest a line may be before it is cut short.
 */
function fieldsOf(name: string, lines: readonly string[], gap = '\n', maxLine = 300): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = [];
  let current: string[] = [];
  let size = 0;
  for (const line of lines) {
    const text = truncate(line, maxLine);
    if (size + text.length + gap.length > 1000 && current.length > 0) {
      out.push({ name: out.length === 0 ? name : `${name} (continued)`, value: current.join(gap) });
      current = [];
      size = 0;
    }
    current.push(text);
    size += text.length + gap.length;
  }
  if (current.length > 0) out.push({ name: out.length === 0 ? name : `${name} (continued)`, value: current.join(gap) });
  return out;
}

/** The most cancelled flights listed one by one under a reason; any more are counted. */
const MAX_LISTED = 20;
/** The most aircraft listed one by one; any more are counted. */
const MAX_AIRCRAFT = 30;
/** The most cancelled flights whose aircraft are spoken of one by one (those that must be ferried first); any more are counted. */
const MAX_ADVICE = 10;
/** The most other aircraft named as being at the same airport. */
const MAX_ALSO = 3;
/** The longest an aircraft's entry may be, so the code block around a ferry is never cut open. */
const ENTRY_LIMIT = 600;
/** Discord refuses a message whose title, description, fields and footer come to more than 6,000 characters; this is kept well inside it. */
const EMBED_BUDGET = 5600;

const sizeOf = (m: OperationsMessage): number => m.title.length + m.description.length + m.footer.length + m.fields.reduce((sum, f) => sum + f.name.length + f.value.length, 0);

/** Shorten a message that is too long to post: the longest field loses its last line (or, if it has only one, its end) until it fits. Nothing else changes. */
function fit(m: OperationsMessage): OperationsMessage {
  const fields = m.fields.map((f) => ({ ...f }));
  const out = { ...m, fields };
  for (let guard = 0; sizeOf(out) > EMBED_BUDGET && guard < 500; guard++) {
    const longest = fields.reduce((a, b) => (b.value.length > a.value.length ? b : a));
    // Entries spaced by a blank line (the aircraft of cancelled flights) are trimmed whole; the others a line at a time.
    const gap = longest.value.includes('\n\n') ? '\n\n' : '\n';
    const lines = longest.value.split(gap);
    longest.value = lines.length > 1 ? [...lines.slice(0, -2), '…'].join(gap) : truncate(longest.value, Math.max(20, longest.value.length - 200));
    if ((longest.value.match(/```/g) ?? []).length % 2 === 1) longest.value += '\n```';
  }
  return out;
}

const NO_REASON = 'No reason given';
/** The longest a line about one reason may be, so none is cut off in the middle of its list. */
const LINE_LIMIT = 280;

/** The cancelled flights, grouped by reason, the reasons with most flights first (the flights nobody gave a reason for last among equals). */
function cancelledLines(cancelled: OperationsReport['cancelled']): string[] {
  const groups = new Map<string, string[]>();
  for (const f of cancelled) {
    const reason = f.reason ?? NO_REASON;
    groups.set(reason, [...(groups.get(reason) ?? []), `${f.code} ${f.route}`]);
  }
  return [...groups]
    .sort((a, b) => b[1].length - a[1].length || Number(a[0] === NO_REASON) - Number(b[0] === NO_REASON) || a[0].localeCompare(b[0]))
    .map(([reason, flights]) => {
      const head = `**${plainText(reason)}** (${flights.length})`;
      // As many flights as fit on the line (and no more than MAX_LISTED); the rest are counted.
      for (let shown = Math.min(flights.length, MAX_LISTED); shown > 0; shown--) {
        const line = `${head}: ${flights.slice(0, shown).join(', ')}${shown < flights.length ? `, and ${flights.length - shown} more` : ''}`;
        if (line.length <= LINE_LIMIT) return line;
      }
      return head;
    });
}

/** When a flight's landing window is open, in words. */
function windowText(f: Pick<AdviceFlight, 'opens' | 'closes'>): string {
  if (f.opens !== null && f.closes !== null) return `landing window ${stamp(f.opens)} to ${stamp(f.closes)} UTC`;
  if (f.closes !== null) return `to land by ${stamp(f.closes)} UTC`;
  if (f.opens !== null) return `landing window from ${stamp(f.opens)} UTC`;
  return 'no time limit';
}

/** Text for inside a code block: no backtick (it would close the block) and no line breaks. */
const codeText = (s: string): string => s.replace(/[`\r\n]+/g, ' ');

/**
 * What is said about the aircraft a cancelled flight left idle: a few short lines. One that has to be ferried has its tail number and type in a one-line `diff` block
 * with a minus sign, which Discord shows in red (it has no other way to colour text), and what is said about it is ordinary text under the block. One that needs
 * nothing done says "no action required" beside its name.
 */
export function adviceLine(a: FerryAdvice): string {
  const text = adviceText(a);
  return (a.kind === 'ferry' || a.kind === 'in-place' || a.kind === 'no-later-flight') && a.confirmed ? `${text}\nConfirmed by management.` : text;
}

function adviceText(a: FerryAdvice): string {
  const md = (s: string, max: number): string => plainText(truncate(s, max));
  const code = md(a.flight.code, 24);
  if (a.kind === 'no-aircraft') {
    const cannot =
      a.why === 'no-type'
        ? "The schedule does not say what type of aircraft it needs, so I can't tell which aircraft it was for."
        : `No ${md(a.flight.aircraft ?? 'aircraft', 24)} is at ${md(a.flight.dep, 8)} now, so I can't tell which aircraft it was for.`;
    return `**${code}**\n${cannot}${a.asked ? " I've asked management and will update this when they answer." : ''}`;
  }
  if (a.kind === 'not-used') return `**${code}** - no action required\nManagement confirmed no aircraft was used.`;
  const registration = truncate(a.aircraft.name, 24);
  const type = a.aircraft.type ? truncate(a.aircraft.type, 8) : null;
  const others = a.others.slice(0, MAX_ALSO).map((o) => md(o, 24)).join(', ') + (a.others.length > MAX_ALSO ? ` and ${a.others.length - MAX_ALSO} more` : '');
  const also = a.others.length > 0 ? ` (${others} ${a.others.length === 1 ? 'is' : 'are'} there too)` : '';
  const at = md(a.aircraft.at, 8);
  if (a.kind === 'ferry') {
    const dep = md(a.next.dep, 8);
    const next = `${md(a.next.code, 24)} (${md(a.next.route, 40)}), ${windowText(a.next)}`;
    // Only the tail number and type are in the block: nothing in it is escaped (a block shows a backslash as it is), and nothing in it can close the block.
    const red = `\`\`\`diff\n- ${codeText(`${registration}${type ? ` (${type})` : ''}`)}\n\`\`\``;
    return `${red}\n🛫 For ${code}, now at ${at}${also}.\nNext needed at ${dep}: ${next}.\n**Needs ferrying ${at} → ${dep}.**`;
  }
  const head = `**${plainText(registration)}**${type ? ` (${plainText(type)})` : ''} - no action required`;
  const where = `✅ For ${code}, now at ${at}${also}.`;
  return a.kind === 'in-place'
    ? `${head}\n${where}\nNext needed here: ${md(a.next.code, 24)} (${md(a.next.route, 40)}), ${windowText(a.next)}.`
    : `${head}\n${where}\nNo open flight needs one of its type after this.`;
}

/**
 * The entries about the aircraft of cancelled flights, those that have to be ferried first, then the flights whose aircraft could not be told, then the rest. At most
 * MAX_ADVICE are given in full, and what is left over is counted by kind.
 */
function adviceEntries(ferries: readonly FerryAdvice[]): string[] {
  const rank = (a: FerryAdvice): number => (a.kind === 'ferry' ? 0 : a.kind === 'no-aircraft' ? 1 : 2);
  const ordered = [...ferries].sort((a, b) => rank(a) - rank(b));
  const entries = ordered.slice(0, MAX_ADVICE).map(adviceLine);
  const rest = ordered.slice(MAX_ADVICE);
  const more = (kind: (a: FerryAdvice) => boolean): number => rest.filter(kind).length;
  const ferry = more((a) => a.kind === 'ferry');
  const unknown = more((a) => a.kind === 'no-aircraft');
  if (ferry > 0) entries.push(`…and ${ferry} more aircraft to ferry.`);
  if (unknown > 0) entries.push(`…and ${unknown} more cancelled flights I couldn't match to an aircraft.`);
  if (rest.length - ferry - unknown > 0) entries.push(`…and ${rest.length - ferry - unknown} more aircraft, no action required.`);
  return entries;
}

/** The message for an update. Pure: the same report always gives the same message. */
export function composeOperationsUpdate(r: OperationsReport): OperationsMessage {
  const lines = [`**${plainText(r.airline)}** · flights of ${longDay(r.day)}`, ''];
  lines.push(r.profit ? `**Airline profit:** ${money(r.profit.total)}` : `**Airline profit:** not available (${r.profitProblem ?? 'it could not be read'})`);
  lines.push(`**Flights completed:** ${r.completed}`);
  lines.push(`**Flights cancelled:** ${r.cancelled.length}`);
  const fields: OperationsMessage['fields'] = [];

  if (r.cancelled.length > 0) {
    fields.push(...fieldsOf('Cancelled flights and why', cancelledLines(r.cancelled)));
    // Every aircraft is listed, so a reader sees at once that those without a ferry were looked at. (When the aircraft could not be read nobody can tell, and that is said.)
    if (r.ferries) fields.push(...fieldsOf('Aircraft from cancelled flights', adviceEntries(r.ferries), '\n\n', ENTRY_LIMIT));
    else fields.push({ name: 'Aircraft from cancelled flights', value: `Not available (${r.ferriesProblem ?? 'the airline\'s aircraft could not be read'}).` });
  }

  if (r.profit) {
    const aircraft = r.profit.aircraft.slice(0, MAX_AIRCRAFT).map((a) => `**${plainText(a.name)}**${a.type ? ` (${plainText(a.type)})` : ''} · ${a.flights} ${a.flights === 1 ? 'flight' : 'flights'} · ${money(a.profit)}`);
    if (r.profit.aircraft.length > MAX_AIRCRAFT) aircraft.push(`…and ${r.profit.aircraft.length - MAX_AIRCRAFT} more aircraft`);
    fields.push(...fieldsOf('Profit by aircraft', aircraft.length > 0 ? aircraft : ['No aircraft flew in this period.']));
  }

  if (r.performance) {
    const { reading, before } = r.performance;
    fields.push({
      name: 'Customer service',
      value: reading.satisfaction === null ? 'Not available for this airline.' : `**${pct(reading.satisfaction)}** ${trendText(reading.satisfaction, before)}\nOver the last ${reading.satisfactionDays ?? 30} days.`,
    });
    const s = reading.subsidy;
    if (!s.available) {
      fields.push({ name: 'Government subsidy', value: 'Not available for this airline.' });
    } else {
      const judged = [
        s.satisfaction !== null ? `satisfaction ${pct(s.satisfaction)}${s.satisfactionRequired !== null ? ` (needs ${pct(s.satisfactionRequired)})` : ''}` : null,
        s.reliability !== null ? `reliability ${pct(s.reliability)}` : null,
      ].filter(Boolean);
      const when = s.nextPaymentAt !== null ? `Next payment: ${longDay(dayKey(s.nextPaymentAt))}.` : null;
      fields.push({
        name: 'Government subsidy',
        value: [
          `${s.amount !== null ? `**${money(s.amount)}** as it stands for this month` : 'This month\'s amount is not available'}${s.classification ? ` (${plainText(s.classification)})` : ''}`,
          `${s.eligible === null ? '' : s.eligible ? '✅ Eligible' : '⚠️ Not eligible at the moment'}${judged.length > 0 ? `${s.eligible === null ? '' : ' · '}${judged.join(' · ')}` : ''}`.trim(),
          when,
        ]
          .filter((l): l is string => !!l)
          .join('\n'),
      });
    }
  } else {
    fields.push({ name: 'Customer service and government subsidy', value: `Not available (${r.performanceProblem ?? 'they could not be read'}).` });
  }

  return fit({
    title: 'Operations Update',
    description: lines.join('\n'),
    fields: fields.slice(0, 25),
    footer: `Flights that landed ${stamp(r.periodStart)} to ${stamp(r.periodEnd)} UTC`,
  });
}

/* ------------------------------------------------------------------ the service */

export interface OperationsOptions {
  store: Store;
  /** The channel the updates go in. */
  channelId: string;
  /** Whether the bot can see that channel (it is in the server). */
  reachable: (channelId: string) => boolean;
  /** Why the update can't be posted there although the bot has the channel (a permission is missing), in words; null when nothing is in the way. */
  problem?: (channelId: string) => string | null;
  /** The airlines whose updates go in it: the panels of the server the channel is in. */
  panels: () => Panel[];
  /** Each of an airline's aircraft with the flights in its logbook. Without it the update has no profit. */
  fleet?: (panel: Panel) => Promise<Array<{ aircraft: AeroAircraft; flights: LogFlight[] }>>;
  /** The airline's customer service and subsidy. Without it the update has neither. */
  performance?: (panel: Panel) => Promise<AirlinePerformance | null>;
  /** Post an update in the channel: the message it landed as (its ID may be unknown), or null when it did not go. */
  post: (channelId: string, message: OperationsMessage) => Promise<{ id: string | null } | null>;
  /** Whether there is anybody to ask which aircraft a cancelled flight was for (managers with somewhere to be told). Without it nobody is asked. */
  canRefer?: (panel: Panel) => boolean;
  /** Put a question to management: which of these aircraft was it? True once it has gone to somebody. Their answer comes back through discord/opsReferral.ts. */
  refer?: (panel: Panel, question: Referral) => Promise<boolean>;
  now?: () => number;
  logger?: Logger;
}

/** An update worked out: what it says, and the aircraft and flights it was worked out from (kept, so an answer from management can change it). */
interface Built {
  report: OperationsReport;
  fleet: AdviceSource[];
  needs: AdviceFlight[];
}

/** Why a read failed, in words for the channel, and whether trying again later may help. */
function failure(e: unknown): { text: string; temporary: boolean } {
  if (e instanceof AeroconomyError && (e.status === 401 || e.status === 403)) return { text: "Aeroconomy won't show it to the account the bot reads with", temporary: false };
  if (e instanceof ProfitError) return { text: "the airline's aircraft could not be found", temporary: false };
  return { text: 'Aeroconomy could not be reached just now', temporary: true };
}

export class OperationsUpdate {
  private readonly store: Store;
  private readonly now: () => number;
  private readonly log: Logger;
  private retryAt = 0;
  /** Not before this are questions to management that did not go put again. */
  private referRetryAt = 0;
  /** Not before this is old bookkeeping looked through again. */
  private housekeepAt = 0;
  /** The logbooks and aircraft last read for each airline, kept for a retry (an update is read once; a failed one is not read again from the start). */
  private readonly lastRead = new Map<number, { at: number; read: Array<{ aircraft: AeroAircraft; flights: LogFlight[] }> }>();
  /** Not before this is an airline's schedule looked at again: it was looked at, and nothing was due. */
  private readonly lookAt = new Map<number, number>();
  /** The pass under way, if one is (see `kick`). */
  private working: Promise<number> | null = null;
  private stopped = false;
  /** What the log was last told stands in the way of posting, and when. */
  private told: { problem: string; at: number } | null = null;

  constructor(private readonly o: OperationsOptions) {
    this.store = o.store;
    this.now = o.now ?? appNow;
    this.log = o.logger ?? silentLogger;
  }

  private num(key: string): number | null {
    const v = this.store.getKv(key);
    if (v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Start a pass without waiting for it, unless one is under way. The scheduler uses this: a pass that has an update to make reads the airline's logbooks from
   * Aeroconomy, which can take minutes (a request every two and a half seconds), and the scheduler's lane has live tracking and the warnings behind it.
   */
  kick(): void {
    if (this.stopped || this.working) return;
    this.working = this.run().finally(() => {
      this.working = null;
    });
  }

  /** Start nothing more: a pass under way ends at its next step (an update already posted is still written down). */
  stop(): void {
    this.stopped = true;
  }

  /** Resolves once no pass is under way. */
  async idle(): Promise<void> {
    await this.working?.catch(() => undefined);
  }

  /** One pass: post each update that is due. Returns how many went. Never throws. */
  async run(): Promise<number> {
    try {
      const now = this.now();
      // (No such channel: a copy of the bot that is not in the server it belongs to, which has nothing to be told about.)
      if (this.stopped || now < this.retryAt || !this.o.reachable(this.o.channelId)) return 0;
      const panels = this.o.panels();
      const problem = this.o.problem?.(this.o.channelId) ?? (panels.length === 0 ? 'no airline has a panel in the server its channel is in' : null);
      if (problem) {
        this.cannotPost(problem, now);
        return 0;
      }
      this.told = null;
      let posted = 0;
      for (const panel of panels) {
        // One airline's fault is not another's, and is not repeated every minute.
        try {
          posted += await this.runPanel(panel, now);
        } catch (e) {
          this.retryAt = now + RETRY_MS;
          this.log.error(`The Operations Update for ${panel.airlineName} failed; it is tried again in half an hour`, e);
        }
      }
      await this.retryQuestions(now);
      // Old bookkeeping is looked through now and then, not every minute: it means reading every record kept.
      if (now >= this.housekeepAt) {
        this.housekeepAt = now + HOUSEKEEPING_MS;
        pruneCancellations(this.store, now);
        prunePostRecords(this.store, now);
      }
      return posted;
    } catch (e) {
      this.log.error('The Operations Update failed', e);
      return 0;
    }
  }

  /** Something stands in the way of posting: say so where the person running the bot can see it, when it starts and every few hours after. */
  private cannotPost(problem: string, now: number): void {
    if (this.told?.problem === problem && now - this.told.at < REMIND_MS) return;
    this.told = { problem, at: now };
    this.log.warn(`The Operations Update can't be posted: ${problem}. Once that is put right, any update from the last three days still goes.`);
  }

  /** A read that may work later: say what is being waited for, and until when. */
  private waitFor(panel: Panel, what: string, end: number, e: unknown): 'later' {
    this.log.warn(`The Operations Update for ${panel.airlineName} is waiting: ${what} could not be read. It is tried again every half hour, and goes without that from ${stamp(end + GRACE_MS + PATIENCE_MS)} UTC.`, e);
    return 'later';
  }

  private async runPanel(panel: Panel, now: number): Promise<number> {
    // The schedule is looked at when something may be due, not every minute: the flights an airline has had pile up, and reading them all is the cost.
    if (now < (this.lookAt.get(panel.id) ?? 0)) return 0;
    const cutKey = `${KV.cut}${panel.id}`;
    let before = this.num(cutKey);
    const days = flightDays(this.store.listFlightWindows(panel.id));
    let due = days.filter((d) => (before === null || d.closesAt > before) && now >= d.closesAt + GRACE_MS);
    const dueCount = due.length;
    // The first time, only the latest: there is no earlier update for the rest to follow.
    if (before === null) due = due.slice(-1);
    let posted = 0;
    for (const day of due) {
      if (posted >= MAX_PER_RUN || this.stopped) break;
      if (now - day.closesAt > LOOKBACK_MS) {
        before = day.closesAt;
        this.store.setKv(cutKey, String(before));
        continue;
      }
      const built = await this.build(panel, day, before ?? day.closesAt - DAY, now);
      // (Stopped while the logbooks were being read: nothing is posted, and the update is made at the next start.)
      if (this.stopped) break;
      const message = built === 'later' ? null : await this.o.post(this.o.channelId, composeOperationsUpdate(built.report));
      if (built === 'later' || !message) {
        this.retryAt = now + RETRY_MS;
        if (built !== 'later') this.log.warn(`The Operations Update for ${panel.airlineName} did not go to Discord; it is tried again in half an hour`);
        break;
      }
      this.store.setKv(cutKey, String(day.closesAt));
      before = day.closesAt;
      const satisfaction = built.report.performance?.reading.satisfaction;
      if (satisfaction !== null && satisfaction !== undefined) this.store.setKv(`${KV.satisfaction}${panel.id}`, String(satisfaction));
      posted++;
      this.log.info(`Posted the Operations Update for ${panel.airlineName}, flights of ${day.day}`);
      await this.openQuestions(panel, built, message.id);
    }
    // Nothing was due: look again when the next day's windows have closed, or in ten minutes if that is sooner. Something was: look again at the next pass.
    if (dueCount === 0) this.lookAt.set(panel.id, Math.min(now + LOOK_MS, ...days.filter((d) => (before === null || d.closesAt > before) && d.closesAt + GRACE_MS > now).map((d) => d.closesAt + GRACE_MS)));
    else this.lookAt.delete(panel.id);
    // What was read for the updates is not needed once none is waiting (a later day reads afresh).
    if (posted > 0 && !this.stopped) this.lastRead.delete(panel.id);
    return posted;
  }

  /** Write down what was posted and ask management about each flight whose aircraft could not be told, so their answer can change the post. */
  private async openQuestions(panel: Panel, built: Built, messageId: string | null): Promise<void> {
    const asked = (built.report.ferries ?? []).flatMap((a, i) => (a.kind === 'no-aircraft' && a.asked ? [i] : []));
    if (asked.length === 0 || !messageId) return;
    const record: PostRecord = { panelId: panel.id, channelId: this.o.channelId, messageId, postedAt: this.now(), report: built.report, fleet: built.fleet, needs: built.needs, unasked: asked };
    savePostRecord(this.store, record);
    await this.putQuestions(panel, record);
  }

  /** Put the questions of a post that have not gone yet. Those that do not go are tried again later. */
  private async putQuestions(panel: Panel, record: PostRecord): Promise<void> {
    const done = new Set<number>();
    for (const index of record.unasked) {
      const question = referralFor(record, index, panel.fshubAirlineId);
      if (!question) {
        done.add(index); // nobody to choose between, or already answered
        continue;
      }
      try {
        if ((await this.o.refer?.(panel, question)) === true) done.add(index);
      } catch (e) {
        this.log.debug(`Could not ask the managers of ${panel.airlineName} which aircraft ${question.flight.code} was for`, e);
      }
    }
    // (Read again: an answer may have come in while the questions were going out.)
    const fresh = loadPostRecord(this.store, record.messageId) ?? record;
    const left = fresh.unasked.filter((i) => !done.has(i));
    if (left.length !== fresh.unasked.length) savePostRecord(this.store, { ...fresh, unasked: left });
    if (left.length > 0) this.referRetryAt = this.now() + RETRY_MS;
  }

  /** Questions that did not go when the update was posted, put again (for up to three days). */
  private async retryQuestions(now: number): Promise<void> {
    if (this.stopped || now < this.referRetryAt) return;
    // Looked at every half hour, not every minute: it means reading every record kept.
    this.referRetryAt = now + RETRY_MS;
    for (const record of listPostRecords(this.store)) {
      if (record.unasked.length === 0 || now - record.postedAt > 3 * DAY) continue;
      const panel = this.o.panels().find((p) => p.id === record.panelId);
      if (panel) await this.putQuestions(panel, record);
    }
  }

  /** What the update for a period says. `'later'` when something could not be read for a reason that may pass, and there is still time to wait. */
  private async build(panel: Panel, day: FlightDay, start: number, now: number): Promise<Built | 'later'> {
    const end = day.closesAt;
    const patient = now < end + GRACE_MS + PATIENCE_MS;
    const jobs = this.store.listJobs(panel.id).filter((j) => j.status !== 'removed');

    // What the flights made, and how many landed, from the aircraft's logbooks.
    let profit: OperationsReport['profit'] = null;
    let profitProblem: string | null = 'no Aeroconomy access is set up';
    let landed: number | null = null;
    let fleetNow: AeroAircraft[] | null = null;
    if (this.o.fleet) {
      try {
        const aircraft: NonNullable<OperationsReport['profit']>['aircraft'] = [];
        // A retry (the post did not go, or something else could not be read) does not read every logbook again.
        const kept = this.lastRead.get(panel.id);
        // (Never a read made before this update was due: it would not have the flights that landed after it.)
        const history = kept && kept.at >= end + GRACE_MS && now - kept.at < REUSE_MS ? kept.read : await this.o.fleet(panel);
        if (history !== kept?.read) this.lastRead.set(panel.id, { at: now, read: history });
        fleetNow = history.map((h) => h.aircraft);
        for (const { aircraft: a, flights } of history) {
          const flown = flights.filter((f) => f.landedAt > start && f.landedAt <= end);
          if (flown.length === 0) continue;
          aircraft.push({ name: a.registration ?? `#${a.serial}`, type: a.type, flights: flown.length, profit: flown.reduce((sum, f) => sum + f.profit, 0) });
        }
        aircraft.sort((x, y) => y.profit - x.profit || x.name.localeCompare(y.name));
        profit = { total: aircraft.reduce((sum, a) => sum + a.profit, 0), aircraft };
        landed = aircraft.reduce((sum, a) => sum + a.flights, 0);
        profitProblem = null;
      } catch (e) {
        const why = failure(e);
        if (why.temporary && patient) return this.waitFor(panel, "the aircraft's logbooks", end, e);
        profitProblem = why.text;
        this.log.debug('The Operations Update could not read the logbooks', e);
      }
    }

    // Customer service and the subsidy.
    let performance: OperationsReport['performance'] = null;
    let performanceProblem: string | null = 'no Aeroconomy access is set up';
    if (this.o.performance) {
      try {
        const reading = await this.o.performance(panel);
        if (reading) {
          performance = { reading, before: this.num(`${KV.satisfaction}${panel.id}`) };
          performanceProblem = null;
        } else {
          performanceProblem = 'Aeroconomy has none for this airline';
        }
      } catch (e) {
        const why = failure(e);
        if (why.temporary && patient) return this.waitFor(panel, 'customer service and the subsidy', end, e);
        performanceProblem = why.text;
        this.log.debug('The Operations Update could not read the airline performance', e);
      }
    }

    // The bot's own count, when the logbooks could not be read: the flights completed in the period.
    const completed = landed ?? jobs.filter((j) => j.completedAt !== null && cancelRecord(this.store, panel.id, j.id) === null && j.completedAt > start && j.completedAt <= end + GRACE_MS).length;

    const cancelledJobs = jobs
      .flatMap((j) => {
        const record = cancelRecord(this.store, panel.id, j.id);
        const closes = j.deadline ?? j.availableFrom;
        if (!record || j.completedAt !== null || closes === null || closes <= start || closes > end) return [];
        return [{ job: j, closes, reason: record.reason }];
      })
      .sort((a, b) => a.closes - b.closes || a.job.code.localeCompare(b.job.code));
    const cancelled = cancelledJobs.map(({ job, reason }) => ({ code: job.code, route: routeText(this.store.listLegs(job.id)), reason }));

    // The aircraft those flights were for, from the fleet as Aeroconomy shows it now, and the open flights still to be flown that they may be needed for.
    let ferries: FerryAdvice[] | null = null;
    const fleet: AdviceSource[] = (fleetNow ?? [])
      .filter((a) => a.airport !== undefined)
      .map((a) => ({ serial: a.serial, registration: a.registration, type: a.type, ...(a.airport !== undefined ? { airport: a.airport } : {}), ...(a.lessee !== undefined ? { lessee: a.lessee } : {}) }));
    let needs: AdviceFlight[] = [];
    if (fleetNow && cancelledJobs.length > 0) {
      const flightOf = (job: Job): AdviceFlight => {
        const legs = this.store.listLegs(job.id);
        return { code: job.code, aircraft: job.aircraft, dep: (legs[0]?.dep ?? '').toUpperCase(), route: routeText(legs), opens: job.availableFrom, closes: job.deadline };
      };
      needs = jobs.filter((j) => j.status === 'open' && j.completedAt === null && (j.deadline === null || j.deadline > now) && cancelRecord(this.store, panel.id, j.id) === null).map(flightOf);
      // Where the aircraft could not be told, management is asked (when there is anybody to ask, and anybody to choose between).
      ferries = adviseFerries(cancelledJobs.map((c) => flightOf(c.job)), needs, fleet, panel.fshubAirlineId).map((a) =>
        a.kind === 'no-aircraft' && this.o.canRefer?.(panel) === true && candidatesFor(a.flight, fleet, panel.fshubAirlineId).length > 0 ? { ...a, asked: true as const } : a,
      );
    }

    const report: OperationsReport = { airline: panel.airlineName, day: day.day, periodStart: start, periodEnd: end, completed, profit, profitProblem, cancelled, ferries, ferriesProblem: profitProblem, performance, performanceProblem };
    return { report, fleet, needs };
  }
}

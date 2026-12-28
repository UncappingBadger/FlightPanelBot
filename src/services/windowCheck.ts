/**
 * A sheet row that disagrees with Aeroconomy about a flight: its landing window or its flight number. The bot counts a landing by the sheet's
 * window, so a pilot who flew by Aeroconomy's can be left unconfirmed, and the row takes no flight number (that needs the two windows to
 * agree); and the sheet's number is the flight's ID, so a wrong one is what pilots see and file. The airline's managers are told, once for
 * each such row. Nothing is changed, in the sheet or on the panel.
 */
import type { AeroFlight } from '../aeroconomy/client.js';
import type { Panel, Store } from '../db/store.js';
import type { FetchedJobs, SourceJob } from '../jobs/types.js';
import { appNow } from '../util/clock.js';
import { plainText, truncate } from '../util/format.js';
import { silentLogger, type Logger } from '../util/log.js';
import { copiedNumbers } from './aeroNumbers.js';
import { WINDOW_GRACE_MS } from './flightMatch.js';
import type { ManagerLookup, SendDm } from './safetyReport.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A sheet row's window is the flight's, give or take this (as for flight numbers: a sheet says 23:59:00, Aeroconomy 23:59:59). */
const TOLERANCE_MS = 2 * 60_000;
/** A row is still worth putting right this long after both windows have closed: it may be waiting to be ticked. */
const STILL_TOLD_MS = DAY;
/** A message stops listing rows at about this length (Discord takes 2000 characters); the rest follow at the next read. */
const MOST_LENGTH = 1900;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface RowMismatch {
  key: string;
  dep: string;
  arr: string;
  /** The row: its window, and what its flight number cell says (null when it says nothing). */
  sheet: { from: number; to: number; number: string | null };
  /** Aeroconomy's flight: its window, and its number (more than one when several flights share that window). */
  aero: { from: number; to: number; numbers: string[] };
  windowDiffers: boolean;
  numberDiffers: boolean;
  /** The row's number is last week's, copied forward (`copiedNumbers`): the panel goes by Aeroconomy's number for this flight instead. */
  copied?: boolean;
}

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const same = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE_MS;
/** A number as it is compared: `sky-049`, `SKY 49` and `SKY049` are one. */
const comparable = (n: string) => n.toUpperCase().replace(/[\s-]+/g, '').replace(/^([A-Z]*)0+(?=\d)/, '$1');

/**
 * The rows still to be flown (or ticked) that disagree with Aeroconomy's flight of the same route starting the same day. Cautious: a
 * published flight that some row agrees with belongs to that row, a row whose number Aeroconomy lists that day is compared with that flight,
 * and a route and day Aeroconomy does not list says nothing.
 */
export function rowMismatches(jobs: SourceJob[], flights: AeroFlight[], now: number): RowMismatch[] {
  // The rows whose number the panel replaces with Aeroconomy's, as the refresh does (`AeroNumbers.enrich`), so the message says what really happens.
  const copied = new Set(copiedNumbers(jobs, flights).flatMap((c, i) => (c ? [jobs[i]!.key] : [])));
  const usable = flights.filter((f) => f.status !== 'cancelled' && Number.isFinite(f.start) && Number.isFinite(f.end));
  const rows = jobs.flatMap((j) => {
    const leg = j.legs.length === 1 ? j.legs[0] : undefined;
    if (!leg || j.cancelled || j.availableFrom === null || j.deadline === null) return [];
    const cell = j.numberCell?.trim() || null;
    return [{ job: j, dep: leg.dep.toUpperCase(), arr: leg.arr.toUpperCase(), from: j.availableFrom, to: j.deadline, cell, typed: cell === null ? null : comparable(cell) }];
  });
  type Row = (typeof rows)[number];
  const claimed = new Set<AeroFlight>();
  const agreed = new Set<Row>();
  const sameDay = (r: Row) => usable.filter((f) => !claimed.has(f) && f.dep === r.dep && f.arr === r.arr && dayOf(f.start) === dayOf(r.from));
  const named = (r: Row, f: AeroFlight) => r.typed !== null && comparable(f.number) === r.typed;
  // Rows that agree entirely go first, those with a number before those without, flown ones included: each takes its flight, which then cannot
  // be what another row is compared with.
  for (const r of [...rows].sort((a, b) => Number(a.typed === null) - Number(b.typed === null))) {
    const exact = usable.find((f) => !claimed.has(f) && f.dep === r.dep && f.arr === r.arr && same(f.start, r.from) && same(f.end, r.to) && (r.typed === null || named(r, f)));
    if (!exact) continue;
    claimed.add(exact);
    agreed.add(r);
  }
  const out: RowMismatch[] = [];
  // Then the rest, those whose number Aeroconomy lists that day first. A flown row takes its flight too, and is not reported.
  const rest = rows.filter((r) => !agreed.has(r));
  // `claimed` does not change until the loop below starts, so for the sort alone (unlike the loop, which must see what that
  // loop itself has since claimed) each row's day is worked out only once, not twice for every comparison it takes part in.
  const sortDay = new Map<Row, AeroFlight[]>();
  const dayForSort = (r: Row): AeroFlight[] => {
    let day = sortDay.get(r);
    if (day === undefined) {
      day = sameDay(r);
      sortDay.set(r, day);
    }
    return day;
  };
  rest.sort((a, b) => Number(!dayForSort(a).some((f) => named(a, f))) - Number(!dayForSort(b).some((f) => named(b, f))));
  for (const r of rest) {
    const day = sameDay(r);
    const byNumber = day.filter((f) => named(r, f));
    const apart = (f: AeroFlight) => Math.abs(f.start - r.from) + Math.abs(f.end - r.to);
    const near = [...(byNumber.length > 0 ? byNumber : day)].sort((a, b) => apart(a) - apart(b))[0];
    if (!near) continue;
    claimed.add(near);
    if (r.job.completed || r.job.closed) continue;
    const windowDiffers = !(same(near.start, r.from) && same(near.end, r.to));
    const numberDiffers = r.typed !== null && byNumber.length === 0;
    if (!windowDiffers && !numberDiffers) continue;
    if (Math.max(r.to, near.end) + STILL_TOLD_MS < now) continue;
    const numbers = numberDiffers ? [...new Set([near, ...day.filter((f) => same(f.start, near.start) && same(f.end, near.end))].map((f) => f.number))] : [near.number];
    out.push({ key: r.job.key, dep: r.dep, arr: r.arr, sheet: { from: r.from, to: r.to, number: r.cell }, aero: { from: near.start, to: near.end, numbers }, windowDiffers, numberDiffers, ...(numberDiffers && copied.has(r.job.key) ? { copied: true } : {}) });
  }
  return out.sort((a, b) => a.sheet.from - b.sheet.from);
}

const clock = (t: number) => new Date(t).toISOString().slice(11, 16);
const date = (t: number) => `${new Date(t).getUTCDate()} ${MONTHS[new Date(t).getUTCMonth()]}`;
const span = (from: number, to: number) => `${clock(from)}–${clock(to)}${dayOf(to) !== dayOf(from) ? ' next day' : ''}`;
const said = (text: string) => plainText(truncate(text, 16));

/** What it means for a pilot who goes by Aeroconomy's window; empty where the sheet's (and the hour's grace) covers it. */
function missed(m: RowMismatch): string {
  const parts: string[] = [];
  if (m.aero.from < m.sheet.from - WINDOW_GRACE_MS) parts.push(`before ${clock(m.sheet.from - WINDOW_GRACE_MS)}`);
  if (m.aero.to > m.sheet.to + WINDOW_GRACE_MS) parts.push(`after ${clock(m.sheet.to + WINDOW_GRACE_MS)}`);
  return parts.length ? ` I would not count a landing ${parts.join(' or ')}.` : '';
}

function rowLine(m: RowMismatch, row: number | undefined): string {
  const numbers = m.aero.numbers.slice(0, 3).map(said).join(' or ');
  const wrong: string[] = [];
  if (m.numberDiffers && m.copied) {
    const sheet = said(m.sheet.number ?? '');
    wrong.push(`**Flight number:** sheet ${sheet}, Aeroconomy ${numbers}. ${sheet} was this route's number a week earlier, so the row looks copied from last week: the panel shows ${numbers} for this flight. To put the sheet right, type ${numbers} in the cell, or empty it if I fill in your sheet's flight numbers.`);
  } else if (m.numberDiffers) wrong.push(`**Flight number:** sheet ${said(m.sheet.number ?? '')}, Aeroconomy ${numbers}.`);
  if (m.windowDiffers) wrong.push(`**Window:** sheet ${span(m.sheet.from, m.sheet.to)}, Aeroconomy ${span(m.aero.from, m.aero.to)}${m.numberDiffers ? '' : ` (${numbers})`}.${missed(m)}`);
  return `• ${row ? `Row ${row} · ` : ''}**${m.dep} → ${m.arr}** · ${date(m.sheet.from)} · ${wrong.join(' ')}`;
}

/** The message, and which of the rows it had room to list. */
export function mismatchMessage(airline: string, found: RowMismatch[], rowOf: ReadonlyMap<string, number> | undefined): { text: string; listed: RowMismatch[] } {
  const head = [`🕘 **Sheet rows to check** · ${plainText(truncate(airline, 60))}`, `The sheet and Aeroconomy disagree about ${found.length === 1 ? 'this flight' : 'these flights'} (times in Zulu):`];
  const foot = `I go by the sheet's window (give or take an hour) and by its flight number${found.some((m) => m.copied) ? " (unless it is last week's, copied forward)" : ''}, and fill in a blank number only when the windows agree. If Aeroconomy is right, correct the sheet. If the sheet is right, there is nothing to do: I mention a row once, unless something about it changes.`;
  const listed: RowMismatch[] = [];
  const lines: string[] = [];
  let length = [...head, foot].join('\n').length + 80;
  for (const m of found) {
    const line = rowLine(m, rowOf?.get(m.key));
    if (listed.length > 0 && length + line.length + 1 > MOST_LENGTH) break;
    length += line.length + 1;
    lines.push(line);
    listed.push(m);
  }
  const more = found.length - listed.length;
  return { text: [...head, ...lines, ...(more > 0 ? [`…and ${more} more, which I will send when I next read the sheet.`] : []), foot].join('\n'), listed };
}

export interface WindowCheckDeps {
  store: Store;
  /** What was last read from Aeroconomy for an airline, or null when nothing has been. */
  numbers: { cacheFor(airlineId: number): { flights: AeroFlight[] } | null };
  send: SendDm;
  managers: ManagerLookup;
  logger?: Logger;
  now?: () => number;
}

const toldKey = (panelId: number) => `windows.told.${panelId}`;
const signature = (m: RowMismatch) => `${m.key}|${m.sheet.from}|${m.sheet.to}|${m.sheet.number ?? ''}|${m.aero.from}|${m.aero.to}|${m.aero.numbers.join('+')}`;

export class WindowCheck {
  private readonly log: Logger;
  private readonly now: () => number;
  /** One look at a time: two reads of a schedule close together must not both tell. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: WindowCheckDeps) {
    this.log = d.logger ?? silentLogger;
    this.now = d.now ?? appNow;
  }

  /** After a read of a panel's schedule. Only for a panel that takes Aeroconomy's flight numbers, as that is when its flights are read. */
  run(panel: Panel, fetched: FetchedJobs): Promise<number> {
    const mine = this.turn.then(() => this.look(panel.id, fetched));
    this.turn = mine.catch(() => undefined);
    return mine;
  }

  /** Which have been told already, as `signature: when it can be forgotten`. */
  private told(panelId: number, now: number): Record<string, number> {
    try {
      const parsed: unknown = JSON.parse(this.d.store.getKv(toldKey(panelId)) ?? '{}');
      if (!parsed || typeof parsed !== 'object') return {};
      return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > now));
    } catch {
      return {};
    }
  }

  private async look(panelId: number, fetched: FetchedJobs): Promise<number> {
    const panel = this.d.store.getPanel(panelId);
    if (!panel || !panel.flightNumbers || panel.fshubAirlineId === null) return 0;
    const cache = this.d.numbers.cacheFor(panel.fshubAirlineId);
    if (!cache) return 0;
    const now = this.now();
    const told = this.told(panel.id, now);
    const fresh = rowMismatches(fetched.jobs, cache.flights, now).filter((m) => !(signature(m) in told));
    if (fresh.length === 0) return 0;

    const people = await this.d.managers(panel);
    const { text, listed } = mismatchMessage(panel.airlineName, fresh, fetched.rowOf);
    let sent = 0;
    for (const id of people) if (await this.d.send(id, text).catch(() => false)) sent++;
    this.log.info(`${fresh.length} row${fresh.length === 1 ? '' : 's'} of ${panel.airlineName}'s sheet ${fresh.length === 1 ? 'disagrees' : 'disagree'} with Aeroconomy; told ${sent} manager${sent === 1 ? '' : 's'} about ${listed.length}`);
    // Remembered only once somebody has been told (and only the rows listed), so nothing is lost to a moment when nobody could be reached.
    if (sent === 0) return 0;
    for (const m of listed) told[signature(m)] = Math.max(m.sheet.to, m.aero.to) + 2 * STILL_TOLD_MS;
    this.d.store.setKv(toldKey(panel.id), JSON.stringify(told));
    return sent;
  }
}

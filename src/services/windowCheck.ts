/**
 * A sheet row whose landing window is not the one Aeroconomy has for the flight: the bot counts a landing by the sheet's window, so a pilot who
 * flew by Aeroconomy's can be left unconfirmed, and the row takes no flight number (that needs the two windows to agree). The airline's
 * managers are told, once for each such row. Nothing is changed, in the sheet or on the panel.
 */
import type { AeroFlight } from '../aeroconomy/client.js';
import type { Panel, Store } from '../db/store.js';
import { normalizeFlightNumber, type FetchedJobs, type SourceJob } from '../jobs/types.js';
import { appNow } from '../util/clock.js';
import { plainText, truncate } from '../util/format.js';
import { silentLogger, type Logger } from '../util/log.js';
import { WINDOW_GRACE_MS } from './flightMatch.js';
import type { ManagerLookup, SendDm } from './safetyReport.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A sheet row's window is the flight's, give or take this (as for flight numbers: a sheet says 23:59:00, Aeroconomy 23:59:59). */
const TOLERANCE_MS = 2 * 60_000;
/** A row is still worth putting right this long after both windows have closed: it may be waiting to be ticked. */
const STILL_TOLD_MS = DAY;
/** The most rows one message lists. */
const MOST_ROWS = 12;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface WindowMismatch {
  key: string;
  dep: string;
  arr: string;
  /** Aeroconomy's flight number. */
  number: string;
  sheet: { from: number; to: number };
  aero: { from: number; to: number };
}

const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const same = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE_MS;

/**
 * The rows still to be flown (or ticked) whose window differs from Aeroconomy's flight of the same route starting the same day. Cautious: a
 * published flight that some row matches exactly belongs to that row, a row with a number of its own is only compared with that number, and a
 * route and day Aeroconomy does not list says nothing.
 */
export function windowMismatches(jobs: SourceJob[], flights: AeroFlight[], now: number): WindowMismatch[] {
  const usable = flights.filter((f) => f.status !== 'cancelled' && Number.isFinite(f.start) && Number.isFinite(f.end));
  const rows = jobs.flatMap((j) => {
    const leg = j.legs.length === 1 ? j.legs[0] : undefined;
    if (!leg || j.cancelled || j.availableFrom === null || j.deadline === null) return [];
    return [{ job: j, dep: leg.dep.toUpperCase(), arr: leg.arr.toUpperCase(), from: j.availableFrom, to: j.deadline }];
  });
  const claimed = new Set<AeroFlight>();
  const matched = new Set<string>();
  // Rows that agree first, flown ones included: each takes its flight, which then cannot be what another row is compared with.
  for (const r of rows) {
    const exact = usable.find((f) => !claimed.has(f) && f.dep === r.dep && f.arr === r.arr && same(f.start, r.from) && same(f.end, r.to));
    if (!exact) continue;
    claimed.add(exact);
    matched.add(r.job.key);
  }
  const out: WindowMismatch[] = [];
  for (const r of rows) {
    if (matched.has(r.job.key) || r.job.completed || r.job.closed) continue;
    const typed = r.job.numberCell ? normalizeFlightNumber(r.job.numberCell) : null;
    const near = usable
      .filter((f) => !claimed.has(f) && f.dep === r.dep && f.arr === r.arr && dayOf(f.start) === dayOf(r.from))
      .filter((f) => !r.job.numberCell || normalizeFlightNumber(f.number) === typed)
      .sort((a, b) => Math.abs(a.start - r.from) + Math.abs(a.end - r.to) - (Math.abs(b.start - r.from) + Math.abs(b.end - r.to)))[0];
    if (!near) continue;
    claimed.add(near);
    if (Math.max(r.to, near.end) + STILL_TOLD_MS < now) continue;
    out.push({ key: r.job.key, dep: r.dep, arr: r.arr, number: near.number, sheet: { from: r.from, to: r.to }, aero: { from: near.start, to: near.end } });
  }
  return out.sort((a, b) => a.sheet.from - b.sheet.from);
}

const clock = (t: number) => new Date(t).toISOString().slice(11, 16);
const date = (t: number) => `${new Date(t).getUTCDate()} ${MONTHS[new Date(t).getUTCMonth()]}`;
const span = (from: number, to: number) => `${clock(from)}–${clock(to)}${dayOf(to) !== dayOf(from) ? ' next day' : ''}`;

/** What it means for a pilot who goes by Aeroconomy's window; empty where the sheet's (and the hour's grace) covers it. */
function missed(m: WindowMismatch): string {
  const parts: string[] = [];
  if (m.aero.from < m.sheet.from - WINDOW_GRACE_MS) parts.push(`before ${clock(m.sheet.from - WINDOW_GRACE_MS)}`);
  if (m.aero.to > m.sheet.to + WINDOW_GRACE_MS) parts.push(`after ${clock(m.sheet.to + WINDOW_GRACE_MS)}`);
  return parts.length ? ` I would not count a landing ${parts.join(' or ')}.` : '';
}

export function windowMessage(airline: string, found: WindowMismatch[], rowOf: ReadonlyMap<string, number> | undefined): string {
  const lines = found.slice(0, MOST_ROWS).map((m) => {
    const row = rowOf?.get(m.key);
    return `• ${row ? `Row ${row} · ` : ''}**${m.dep} → ${m.arr}** · ${date(m.sheet.from)} · sheet ${span(m.sheet.from, m.sheet.to)}, Aeroconomy ${span(m.aero.from, m.aero.to)} (${plainText(truncate(m.number, 16))}).${missed(m)}`;
  });
  if (found.length > MOST_ROWS) lines.push(`…and ${found.length - MOST_ROWS} more.`);
  return [
    `🕘 **Landing windows to check** · ${plainText(truncate(airline, 60))}`,
    `The sheet's landing window differs from Aeroconomy's for ${found.length === 1 ? 'this flight' : 'these flights'} (times in Zulu):`,
    ...lines,
    "I go by the sheet's window, give or take an hour, and only fill in a flight number when the two agree. If Aeroconomy is right, correct the Landing Window cell in the sheet.",
  ].join('\n');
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
    const signature = (m: WindowMismatch) => `${m.key}|${m.sheet.from}|${m.sheet.to}|${m.aero.from}|${m.aero.to}`;
    const fresh = windowMismatches(fetched.jobs, cache.flights, now).filter((m) => !(signature(m) in told));
    if (fresh.length === 0) return 0;

    const people = await this.d.managers(panel);
    const text = windowMessage(panel.airlineName, fresh, fetched.rowOf);
    let sent = 0;
    for (const id of people) if (await this.d.send(id, text).catch(() => false)) sent++;
    this.log.info(`${fresh.length} flight${fresh.length === 1 ? '' : 's'} of ${panel.airlineName} ${fresh.length === 1 ? 'has' : 'have'} a landing window that differs from Aeroconomy's; told ${sent} manager${sent === 1 ? '' : 's'}`);
    // Remembered only once somebody has been told, so a report is not lost to a moment when nobody could be reached.
    if (sent === 0) return 0;
    for (const m of fresh) told[signature(m)] = Math.max(m.sheet.to, m.aero.to) + 2 * STILL_TOLD_MS;
    this.d.store.setKv(toldKey(panel.id), JSON.stringify(told));
    return sent;
  }
}

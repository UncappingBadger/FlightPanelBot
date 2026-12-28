import type { AeroAircraft } from '../aeroconomy/account.js';
import type { Panel, Store } from '../db/store.js';
import { appNow } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';
import type { HourlySlot } from './hourlySlot.js';

/**
 * Tells an airline's managers when one of its aircraft needs servicing, from what Aeroconomy shows of each aircraft (read once an hour, in the hourly
 * slot, with the same two requests that list the fleet):
 *
 * - **100-hour check** (`check_hours`, the hours its engines have run since the last check): at 10, 5 and 1 hours before the 100 it is due at. A check
 *   can be booked from 90 hours; one done long after 100 is still possible, so an aircraft past 100 keeps its last warning.
 * - **Internal wear and tear** (`wear`, in percent): at 75% and again at 90%. An interior re-fit sets it back to 0.
 * - **External wear and tear** (`damage`, in percent): at 75% and again at 90%. Structural maintenance sets it back to 0.
 *
 * An aircraft is told about once for each limit it passes, however many hours it stays there: a warning is posted when it reaches a worse one than the
 * last it was told about (and takes the earlier one down), and is taken down when the aircraft is serviced. What Aeroconomy does to each figure when a
 * service is done was read from the aircraft logbooks (a re-fit clears `wear`, structural maintenance `damage`, a check `check_hours`).
 */

export type ServiceKind = 'check' | 'interior' | 'exterior';
const KINDS: readonly ServiceKind[] = ['check', 'interior', 'exterior'];

/** Engine hours at which a 100-hour check is due. */
export const CHECK_DUE_HOURS = 100;
/** How many hours short of the check an aircraft is when the managers are told: ten, five, then one. */
export const CHECK_WARN_HOURS_LEFT: readonly number[] = [10, 5, 1];
/** The wear (in percent) at which the managers are told: a first notice, then a worse one. */
export const WEAR_WARN_PERCENT: readonly number[] = [75, 90];

/**
 * How far an aircraft is along the warnings for one kind of service: 0 for none yet, 1 for the first limit passed, 2 for the second, and so on. Null when
 * Aeroconomy gave no figure for it (nothing is concluded from that).
 */
export function serviceLevel(a: AeroAircraft, kind: ServiceKind): number | null {
  if (kind === 'check') {
    if (a.checkHours === undefined) return null;
    const hours = a.checkHours;
    return CHECK_WARN_HOURS_LEFT.filter((left) => hours >= CHECK_DUE_HOURS - left).length;
  }
  const wear = kind === 'interior' ? a.interiorWear : a.exteriorWear;
  if (wear === undefined) return null;
  return WEAR_WARN_PERCENT.filter((limit) => wear >= limit).length;
}

const one = (n: number): string => (Math.round(n * 10) / 10).toFixed(1);

/** The tail number (or, with none, the serial) and the type, as a notice names an aircraft. */
export function nameOf(a: AeroAircraft): string {
  const tail = a.registration?.trim() || `aircraft ${a.serial}`;
  return `**${tail}**${a.type ? ` (${a.type})` : ''}`;
}

/** What a warning says: which aircraft, what it needs and how far along it is. */
export function serviceText(a: AeroAircraft, kind: ServiceKind, level: number): string {
  const where = a.airport ? ` It is at ${a.airport}.` : '';
  if (kind === 'check') {
    const left = CHECK_DUE_HOURS - (a.checkHours ?? 0);
    const last = level >= CHECK_WARN_HOURS_LEFT.length;
    const words =
      left <= 0
        ? `its 100-hour check is overdue: it has run **${one(-left)}** hours past the 100.`
        : last
          ? `its 100-hour check is due now: **${one(left)}** hours of flying left.`
          : level === 1
            ? `it will need its 100-hour check soon: **${one(left)}** hours of flying left before it is due.`
            : `its 100-hour check is close: only **${one(left)}** hours of flying left before it is due.`;
    return `🔧 ${nameOf(a)}: ${words}${where}`;
  }
  const worst = level >= WEAR_WARN_PERCENT.length;
  if (kind === 'interior') {
    const wear = one(a.interiorWear ?? 0);
    return `🛋️ ${nameOf(a)}: internal wear and tear is **${wear}%**. ${worst ? 'It badly needs an interior re-fit.' : 'It will need an interior re-fit.'}${where}`;
  }
  const wear = one(a.exteriorWear ?? 0);
  return `🔩 ${nameOf(a)}: external wear and tear is **${wear}%**. ${worst ? 'It badly needs structural maintenance.' : 'It will need structural maintenance.'}${where}`;
}

/** Where a warning was posted, so it can be taken down again. */
export interface ServicePost {
  channelId: string;
  messageId: string;
}

export interface ServiceWatchDeps {
  store: Store;
  /** The airline's aircraft as Aeroconomy shows them, and whether that list is whole. Null: this copy has no FsHub token to read Aeroconomy with. */
  fleet: ((panel: Panel) => Promise<{ aircraft: AeroAircraft[]; complete: boolean }>) | null;
  /** Whether anybody is set up to be told for this airline (nothing is read from Aeroconomy for an airline nobody is). */
  wanted(panel: Panel): boolean;
  /** Post a warning where the airline's managers are told. Returns where it landed: nothing when it reached nobody (it is tried again next hour). */
  post(panel: Panel, text: string): Promise<ServicePost[]>;
  /** Take a warning down. A message that is gone already is not a failure. */
  remove(post: ServicePost): Promise<void>;
  slot: HourlySlot;
  now?: () => number;
  logger?: Logger;
}

interface State {
  level: number;
  posts: ServicePost[];
}

const LAST_RUN = 'service.lastRun';
const PREFIX = 'service.state.';
const stateKey = (panelId: number, serial: number, kind: ServiceKind): string => `${PREFIX}${panelId}.${serial}.${kind}`;

function parseState(text: string): State | null {
  try {
    const s = JSON.parse(text) as Partial<State> | null;
    if (!s || !Number.isInteger(s.level) || !Array.isArray(s.posts)) return null;
    const posts = s.posts.filter((p): p is ServicePost => typeof p?.channelId === 'string' && typeof p?.messageId === 'string');
    return { level: s.level as number, posts };
  } catch {
    return null;
  }
}

export class ServiceWatch {
  private readonly store: Store;
  private readonly log: Logger;
  private readonly now: () => number;
  private running = false;

  constructor(private readonly d: ServiceWatchDeps) {
    this.store = d.store;
    this.log = d.logger ?? silentLogger;
    this.now = d.now ?? appNow;
  }

  /** Once an hour (in the hourly slot): look at every airline somebody is set up to be told about. Returns whether this pass was
   *  actually the hourly one, as opposed to finding it not due yet. */
  async run(): Promise<boolean> {
    if (!this.d.fleet || this.running) return false;
    const now = this.now();
    const raw = this.store.getKv(LAST_RUN);
    const last = raw === null ? null : Number(raw);
    if (!this.d.slot.due(last !== null && Number.isFinite(last) ? last : null, now)) return false;
    this.running = true;
    // Written first: Aeroconomy being down is tried again in the next hour, not every minute.
    this.store.setKv(LAST_RUN, String(now));
    try {
      for (const panel of this.store.listFshubPanels()) {
        if (!this.d.wanted(panel)) continue;
        try {
          await this.lookAt(panel, this.d.fleet);
        } catch (e) {
          this.log.warn(`Could not look at the service of ${panel.airlineName}'s aircraft`, e);
        }
      }
    } finally {
      this.running = false;
    }
    return true;
  }

  private async lookAt(panel: Panel, fleet: NonNullable<ServiceWatchDeps['fleet']>): Promise<void> {
    const { aircraft, complete } = await fleet(panel);
    const known = new Map<string, State>();
    for (const { key, value } of this.store.listKvStartingWith(`${PREFIX}${panel.id}.`)) {
      const state = parseState(value);
      if (state) known.set(key, state);
      else this.store.deleteKv(key);
    }
    const seen = new Set<string>();
    for (const a of [...aircraft].sort((x, y) => (x.registration ?? '').localeCompare(y.registration ?? '') || x.serial - y.serial)) {
      for (const kind of KINDS) {
        const key = stateKey(panel.id, a.serial, kind);
        seen.add(key);
        const level = serviceLevel(a, kind);
        if (level === null) continue;
        const before = known.get(key);
        if (level === 0) {
          // Serviced (or never needed it): whatever was said about it is out of date.
          if (before) {
            await this.takeDown(before.posts);
            this.store.deleteKv(key);
          }
          continue;
        }
        if (before && before.level >= level) {
          if (before.level > level) this.store.setKv(key, JSON.stringify({ ...before, level }));
          continue;
        }
        const posts = await this.d.post(panel, serviceText(a, kind, level));
        if (posts.length === 0) continue;
        const told: State = { level, posts };
        this.store.setKv(key, JSON.stringify(told));
        // Only after the new one is up, so a warning that could not be posted does not cost the earlier one.
        if (before) await this.takeDown(before.posts);
      }
    }
    // An aircraft the airline no longer has (a lease that ended): its warnings are taken down. Not when the list may have been cut short.
    if (complete) {
      for (const [key, state] of known) {
        if (seen.has(key)) continue;
        await this.takeDown(state.posts);
        this.store.deleteKv(key);
      }
    }
  }

  private async takeDown(posts: readonly ServicePost[]): Promise<void> {
    for (const post of posts) {
      try {
        await this.d.remove(post);
      } catch (e) {
        this.log.debug(`Could not take down a service notice in channel ${post.channelId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}

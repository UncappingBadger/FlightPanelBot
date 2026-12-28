import type { AeroAircraft } from '../aeroconomy/account.js';
import type { Panel, Store } from '../db/store.js';
import { appNow } from '../util/clock.js';
import { plainText } from '../util/format.js';
import { silentLogger, type Logger } from '../util/log.js';
import { FLEET_SECTIONS, savedFleetSettings, type FleetSection } from './fleetSettings.js';
import { nameOf } from './serviceWatch.js';
import { stamp } from './operationsUpdate.js';

/**
 * The Fleet Update: a report on an airline's aircraft - which are currently locked for a 100-hour check, which Aeroconomy will not currently let anyone
 * fly, and which have a systems failure. Nothing is posted while the fleet is all clear, and the report (the same message, edited in place, not
 * reposted) is only touched once more when what it would say has actually changed since the last time it was.
 *
 * Each airline's fleet is looked at every five minutes - except that once an aircraft turns up locked for its 100-hour check with a time Aeroconomy
 * gives for when that lifts, there is no point asking again before then: the next look for that airline waits until the earliest such time, then goes
 * back to every five minutes. Which parts are shown, and the channel, are chosen for each airline on the settings page (fleetSettings.ts). It is from
 * the bot, in no one's voice, and pings nobody.
 */

/** A message made of a title, a description and some fields, with a line at the foot: the same shape the Operations Update posts. */
export interface FleetMessage {
  title: string;
  description: string;
  fields: Array<{ name: string; value: string }>;
  footer: string;
  /** Whether a shown section actually matched an aircraft, as opposed to every one of them saying None. */
  hasIssues: boolean;
}

/** The most aircraft listed one by one under a section; any more are counted. */
const MAX_LISTED = 30;

function listOf(aircraft: readonly AeroAircraft[], line: (a: AeroAircraft) => string): string {
  if (aircraft.length === 0) return 'None.';
  const shown = aircraft.slice(0, MAX_LISTED).map(line);
  if (aircraft.length > shown.length) shown.push(`…and ${aircraft.length - shown.length} more.`);
  return shown.join('\n');
}

/** `🔧 G-TSTA (B738): until ~14:32 UTC`, or without the time when Aeroconomy did not give one that could be made out. */
function maintenanceLine(a: AeroAircraft, now: number): string {
  const until = a.maintenanceUntil !== undefined && a.maintenanceUntil > now ? `: until ~${stamp(a.maintenanceUntil)} UTC` : '';
  return `🔧 ${nameOf(a)}${until}`;
}

const SECTION_LINES: Record<FleetSection, (a: AeroAircraft, now: number) => string> = {
  maintenance: maintenanceLine,
  flyable: (a) => `🛑 ${nameOf(a)}`,
  systemsFailure: (a) => `⚠️ ${nameOf(a)}`,
};

const SECTION_MATCH: Record<FleetSection, (a: AeroAircraft) => boolean> = {
  maintenance: (a) => a.underMaintenance === true,
  flyable: (a) => a.isFlyable === false,
  systemsFailure: (a) => a.systemsFailure === true,
};

/** What the update says. Pure: the same aircraft and choice of sections always give the same message. */
export function composeFleetUpdate(airlineName: string, aircraft: readonly AeroAircraft[], shown: ReadonlySet<FleetSection>, now: number): FleetMessage {
  const fields: FleetMessage['fields'] = [];
  let hasIssues = false;
  for (const section of FLEET_SECTIONS) {
    if (!shown.has(section.id)) continue;
    const matching = aircraft.filter(SECTION_MATCH[section.id]);
    if (matching.length > 0) hasIssues = true;
    fields.push({ name: section.label, value: listOf(matching, (a) => SECTION_LINES[section.id](a, now)) });
  }
  return {
    title: 'Fleet Update',
    description: `**${plainText(airlineName)}** · as Aeroconomy shows it now`,
    fields,
    footer: `Changed as of ${stamp(now)} UTC`,
    hasIssues,
  };
}

/** Whether a report has anything to show: a shown section ticked but matching no aircraft does not count, so an all-clear fleet is not posted (and any posted earlier is taken down). */
export const hasFleetContent = (m: FleetMessage): boolean => m.hasIssues;

export interface FleetUpdateDeps {
  store: Store;
  /** An airline's aircraft as Aeroconomy shows them now. Null: this copy has no FsHub token to read Aeroconomy with. */
  fleet: ((panel: Panel) => Promise<{ aircraft: AeroAircraft[] }>) | null;
  /** Post the report in a channel, editing the message already there (when one is given and still editable) instead of posting anew. The id to
   *  remember (the same one, when it was edited), or null when it could not be posted or edited at all. */
  post: (channelId: string, messageId: string | null, message: FleetMessage) => Promise<string | null>;
  /** Take a posted report down (the setting changed, or there is nothing left to show). A message already gone is not a failure. */
  remove: (channelId: string, messageId: string) => Promise<void>;
  now?: () => number;
  logger?: Logger;
}

interface State {
  channelId: string;
  messageId: string;
  /** What the posted message's fields said, so the next look can tell whether anything has actually changed. */
  signature: string;
}

/** How often an airline's fleet is looked at while nothing is known to still be locked. */
const CHECK_EVERY = 5 * 60_000;

const stateKey = (panelId: number): string => `fleet.state.${panelId}`;
/** When an airline's fleet is next due a look: at or after this time (ms since the epoch). Unset or unreadable counts as due now. */
const nextCheckKey = (panelId: number): string => `fleet.nextCheck.${panelId}`;

function parseState(text: string): State | null {
  try {
    const s = JSON.parse(text) as Partial<State> | null;
    return s && typeof s.channelId === 'string' && typeof s.messageId === 'string' && typeof s.signature === 'string'
      ? { channelId: s.channelId, messageId: s.messageId, signature: s.signature }
      : null;
  } catch {
    return null;
  }
}

export class FleetUpdate {
  private readonly store: Store;
  private readonly log: Logger;
  private readonly now: () => number;
  private running = false;

  constructor(private readonly d: FleetUpdateDeps) {
    this.store = d.store;
    this.log = d.logger ?? silentLogger;
    this.now = d.now ?? appNow;
  }

  /** Look at the fleet of every airline that has a channel chosen for it, those that are due for it, and touch a report only if that changed
   *  what it would say. Returns whether any airline was actually due and looked at, as opposed to all of them still waiting out their five
   *  minutes (or a known maintenance lock) or having no channel chosen. */
  async run(): Promise<boolean> {
    if (!this.d.fleet || this.running) return false;
    const now = this.now();
    this.running = true;
    let did = false;
    try {
      for (const panel of this.store.listFshubPanels()) {
        try {
          if (await this.lookAt(panel, this.d.fleet, now)) did = true;
        } catch (e) {
          this.log.warn(`Could not look at the fleet of ${panel.airlineName} for the Fleet Update`, e);
        }
      }
    } finally {
      this.running = false;
    }
    return did;
  }

  /** The settings of an airline's update were changed: look at it again at the next pass instead of waiting for it to come due. */
  changed(panelId: number): void {
    this.store.deleteKv(nextCheckKey(panelId));
  }

  /** Whether this panel's fleet was actually looked at this pass, as opposed to having no channel chosen or not being due yet. */
  private async lookAt(panel: Panel, fleet: NonNullable<FleetUpdateDeps['fleet']>, now: number): Promise<boolean> {
    const settings = savedFleetSettings(this.store, panel.id);
    const key = stateKey(panel.id);
    const state = (() => {
      const text = this.store.getKv(key);
      return text === null ? null : parseState(text);
    })();
    if (!settings?.channelId) {
      if (state) {
        await this.d.remove(state.channelId, state.messageId).catch(() => undefined);
        this.store.deleteKv(key);
      }
      return false;
    }
    const dueKey = nextCheckKey(panel.id);
    const dueRaw = this.store.getKv(dueKey);
    const dueAt = dueRaw === null ? null : Number(dueRaw);
    if (dueAt !== null && Number.isFinite(dueAt) && now < dueAt) return false; // not yet - still waiting out a known lock, or five minutes have not passed

    const { aircraft } = await fleet(panel);
    const message = composeFleetUpdate(panel.airlineName, aircraft, settings.shown, now);
    if (!hasFleetContent(message)) {
      if (state) {
        await this.d.remove(state.channelId, state.messageId).catch(() => undefined);
        this.store.deleteKv(key);
      }
    } else {
      const signature = JSON.stringify(message.fields);
      const editing = state && state.channelId === settings.channelId ? state.messageId : null;
      if (!editing || !state || state.signature !== signature) {
        const id = await this.d.post(settings.channelId, editing, message);
        if (id) {
          if (!editing && state) await this.d.remove(state.channelId, state.messageId).catch(() => undefined);
          this.store.setKv(key, JSON.stringify({ channelId: settings.channelId, messageId: id, signature }));
        }
      }
    }
    // When does this airline need looking at again? Not before any lock Aeroconomy has given a lift time for - there is nothing to learn by asking
    // sooner - and otherwise in five minutes, as usual.
    const liftTimes = aircraft.filter((a) => a.underMaintenance === true).map((a) => a.maintenanceUntil).filter((t): t is number => typeof t === 'number' && t > now);
    this.store.setKv(dueKey, String(liftTimes.length > 0 ? Math.min(...liftTimes) : now + CHECK_EVERY));
    return true;
  }
}

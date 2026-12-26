import type { AeroAircraft } from '../aeroconomy/account.js';
import type { Panel, Store } from '../db/store.js';
import { appNow } from '../util/clock.js';
import { plainText } from '../util/format.js';
import { silentLogger, type Logger } from '../util/log.js';
import { FLEET_SECTIONS, savedFleetSettings, type FleetSection } from './fleetSettings.js';
import type { HourlySlot } from './hourlySlot.js';
import { nameOf } from './serviceWatch.js';
import { stamp } from './operationsUpdate.js';

/**
 * The Fleet Update: a report on an airline's aircraft - which are currently locked for a 100-hour check, which Aeroconomy will not currently let anyone
 * fly, and which have a systems failure. The fleet is looked at once an hour, but the report (the same message, edited in place, not reposted) is only
 * touched when what it would say has actually changed since the last time it was. Which parts are shown, and the channel, are chosen for each airline on
 * the settings page (fleetSettings.ts). It is from the bot, in no one's voice, and pings nobody.
 */

/** A message made of a title, a description and some fields, with a line at the foot: the same shape the Operations Update posts. */
export interface FleetMessage {
  title: string;
  description: string;
  fields: Array<{ name: string; value: string }>;
  footer: string;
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
  for (const section of FLEET_SECTIONS) {
    if (!shown.has(section.id)) continue;
    const matching = aircraft.filter(SECTION_MATCH[section.id]);
    fields.push({ name: section.label, value: listOf(matching, (a) => SECTION_LINES[section.id](a, now)) });
  }
  return {
    title: 'Fleet Update',
    description: `**${plainText(airlineName)}** · as Aeroconomy shows it now`,
    fields,
    footer: `Changed as of ${stamp(now)} UTC`,
  };
}

/** Whether a report has anything to show: one that has not is not posted (and any posted earlier is taken down). */
export const hasFleetContent = (m: FleetMessage): boolean => m.fields.length > 0;

export interface FleetUpdateDeps {
  store: Store;
  /** An airline's aircraft as Aeroconomy shows them now. Null: this copy has no FsHub token to read Aeroconomy with. */
  fleet: ((panel: Panel) => Promise<{ aircraft: AeroAircraft[] }>) | null;
  /** Post the report in a channel, editing the message already there (when one is given and still editable) instead of posting anew. The id to
   *  remember (the same one, when it was edited), or null when it could not be posted or edited at all. */
  post: (channelId: string, messageId: string | null, message: FleetMessage) => Promise<string | null>;
  /** Take a posted report down (the setting changed, or there is nothing left to show). A message already gone is not a failure. */
  remove: (channelId: string, messageId: string) => Promise<void>;
  slot: HourlySlot;
  now?: () => number;
  logger?: Logger;
}

interface State {
  channelId: string;
  messageId: string;
  /** What the posted message's fields said, so the next look can tell whether anything has actually changed. */
  signature: string;
}

const LAST_RUN = 'fleet.lastRun';
const stateKey = (panelId: number): string => `fleet.state.${panelId}`;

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

  /** Once an hour (in the hourly slot): look at the fleet of every airline that has a channel chosen for it, and touch its report only if that changed what it would say. */
  async run(): Promise<void> {
    if (!this.d.fleet || this.running) return;
    const now = this.now();
    const raw = this.store.getKv(LAST_RUN);
    const last = raw === null ? null : Number(raw);
    if (!this.d.slot.due(last !== null && Number.isFinite(last) ? last : null, now)) return;
    this.running = true;
    // Written first: Aeroconomy being down is tried again in the next hour, not every minute.
    this.store.setKv(LAST_RUN, String(now));
    try {
      for (const panel of this.store.listFshubPanels()) {
        try {
          await this.lookAt(panel, this.d.fleet, now);
        } catch (e) {
          this.log.warn(`Could not look at the fleet of ${panel.airlineName} for the Fleet Update`, e);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** The settings of an airline's update were changed: redraw it at the next pass instead of waiting for the hour. */
  changed(_panelId: number): void {
    this.store.deleteKv(LAST_RUN);
  }

  private async lookAt(panel: Panel, fleet: NonNullable<FleetUpdateDeps['fleet']>, now: number): Promise<void> {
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
      return;
    }
    const { aircraft } = await fleet(panel);
    const message = composeFleetUpdate(panel.airlineName, aircraft, settings.shown, now);
    if (!hasFleetContent(message)) {
      if (state) {
        await this.d.remove(state.channelId, state.messageId).catch(() => undefined);
        this.store.deleteKv(key);
      }
      return;
    }
    const signature = JSON.stringify(message.fields);
    const editing = state && state.channelId === settings.channelId ? state.messageId : null;
    if (editing && state && state.signature === signature) return; // nothing a shown section cares about has changed since the last post
    const id = await this.d.post(settings.channelId, editing, message);
    if (!id) return; // tried again next hour
    if (!editing && state) await this.d.remove(state.channelId, state.messageId).catch(() => undefined);
    this.store.setKv(key, JSON.stringify({ channelId: settings.channelId, messageId: id, signature }));
  }
}

import type { Store } from '../db/store.js';

/**
 * What the Operations Update shows and where, as chosen for each airline on the settings page. There are two reports: the main one, which stays in its channel, and
 * the managers' one, which is taken down a day after it is posted. Each part of the update goes in one of them, in both, or is not shown. Pure apart from the store.
 */

/** The parts of the update, in the order the settings page lists them. */
export const OPS_SECTIONS = [
  { id: 'profit', label: 'Airline profit', help: "What the airline's aircraft made on the flights that landed, as one total." },
  { id: 'completed', label: 'Flights completed', help: 'How many flights landed.' },
  { id: 'cancelled', label: 'Cancelled flights and why', help: 'How many flights were cancelled, which ones, and the reason given for each.' },
  { id: 'ferries', label: 'Aircraft from cancelled flights', help: 'Where the aircraft of the cancelled flights are, and which have to be ferried.' },
  { id: 'byAircraft', label: 'Profit by aircraft', help: 'What each aircraft that flew earned.' },
  { id: 'service', label: 'Customer service', help: 'The customer service rating, and whether it has gone up or down since the previous update.' },
  { id: 'subsidy', label: 'Government subsidy', help: "This month's subsidy as it stands, whether the airline is eligible, and when it is next paid." },
] as const;

export type OpsSection = (typeof OPS_SECTIONS)[number]['id'];

/** Where a part goes: the main report only, the managers' report only, both, or nowhere. */
export const OPS_PLACES = ['main', 'managers', 'both', 'off'] as const;
export type OpsPlace = (typeof OPS_PLACES)[number];
export type OpsPlaces = Record<OpsSection, OpsPlace>;

/** Which of the two reports. */
export type OpsView = 'main' | 'managers';

/** Before anything is chosen: everything in the main report, except what each aircraft earned, which is for the managers. */
export const DEFAULT_PLACES: Readonly<OpsPlaces> = { profit: 'main', completed: 'main', cancelled: 'main', ferries: 'main', byAircraft: 'managers', service: 'main', subsidy: 'main' };

export interface OpsSettings {
  /** The channel chosen for the main report; null for the one built into the program, where the server has it. */
  mainChannelId: string | null;
  /** The channel chosen for the managers' report; null for the channels of the roles ticked "Add profit and pay to the sheet" (or the owner's). */
  managersChannelId: string | null;
  places: OpsPlaces;
}

const key = (panelId: number): string => `ops.settings.${panelId}`;

const channelOf = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** What was saved for an airline, or null when nothing has been. A part saved by an older version that did not know it goes where it goes by default. */
export function savedOpsSettings(store: Store, panelId: number): OpsSettings | null {
  const text = store.getKv(key(panelId));
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as { mainChannelId?: unknown; managersChannelId?: unknown; places?: Record<string, unknown> } | null;
    if (!raw || typeof raw !== 'object') return null;
    const places = { ...DEFAULT_PLACES };
    for (const { id } of OPS_SECTIONS) {
      const chosen = raw.places?.[id];
      if (OPS_PLACES.includes(chosen as OpsPlace)) places[id] = chosen as OpsPlace;
    }
    return { mainChannelId: channelOf(raw.mainChannelId), managersChannelId: channelOf(raw.managersChannelId), places };
  } catch {
    return null;
  }
}

export function saveOpsSettings(store: Store, panelId: number, settings: OpsSettings): void {
  store.setKv(key(panelId), JSON.stringify(settings));
}

/** Where the two reports of one airline go, and the parts in each. */
export interface OpsDestinations {
  /** Null when nothing goes in the main report, or it has no channel. */
  mainChannel: string | null;
  /** Empty when nothing goes in the managers' report, or it has no channel. */
  managerChannels: string[];
  parts: Record<OpsView, Set<OpsSection>>;
}

/**
 * Where an airline's update goes. `builtIn` is the channel built into the program when it is in this airline's server. Null when nothing is posted for the airline:
 * nothing has been saved on the settings page and there is no built-in channel, or every part is switched off, or neither report has a channel.
 */
export function destinationsFor(saved: OpsSettings | null, builtIn: string | null, automatic: () => string[]): OpsDestinations | null {
  if (!saved && !builtIn) return null;
  const places = saved?.places ?? DEFAULT_PLACES;
  const parts = { main: partsIn(places, 'main'), managers: partsIn(places, 'managers') };
  const mainChannel = parts.main.size > 0 ? (saved?.mainChannelId ?? builtIn) : null;
  const managerChannels = parts.managers.size === 0 ? [] : saved?.managersChannelId ? [saved.managersChannelId] : automatic();
  return mainChannel || managerChannels.length > 0 ? { mainChannel, managerChannels, parts } : null;
}

/** The parts one of the two reports shows. */
export function partsIn(places: Readonly<OpsPlaces>, view: OpsView): Set<OpsSection> {
  return new Set(OPS_SECTIONS.map((s) => s.id).filter((id) => places[id] === view || places[id] === 'both'));
}

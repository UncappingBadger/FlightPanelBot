import type { Store } from '../db/store.js';

/** What the Fleet Update shows and where it is posted, as chosen for each airline on the settings page. Pure apart from the store. */

/** The parts of the update, in the order the settings page lists them. */
export const FLEET_SECTIONS = [
  { id: 'maintenance', label: 'Aircraft under maintenance', help: 'Which aircraft are currently locked for their 100-hour check, and until when if Aeroconomy says.' },
  { id: 'flyable', label: 'Aircraft that cannot be flown', help: 'Aircraft Aeroconomy currently will not let anyone fly, for any reason.' },
  { id: 'systemsFailure', label: 'Aircraft with a systems failure', help: 'Aircraft Aeroconomy currently shows with a systems failure.' },
] as const;

export type FleetSection = (typeof FLEET_SECTIONS)[number]['id'];
const FLEET_SECTION_IDS: readonly FleetSection[] = FLEET_SECTIONS.map((s) => s.id);

/** Before anything is chosen: every part shown. */
export const DEFAULT_FLEET_SHOWN: ReadonlySet<FleetSection> = new Set(FLEET_SECTION_IDS);

export interface FleetSettings {
  /** The channel chosen for the report; null while none has been (nothing is posted). */
  channelId: string | null;
  shown: ReadonlySet<FleetSection>;
}

const key = (panelId: number): string => `fleet.settings.${panelId}`;

/** What was saved for an airline, or null when nothing has been. */
export function savedFleetSettings(store: Store, panelId: number): FleetSettings | null {
  const text = store.getKv(key(panelId));
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as { channelId?: unknown; shown?: unknown } | null;
    if (!raw || typeof raw !== 'object') return null;
    const channelId = typeof raw.channelId === 'string' && raw.channelId !== '' ? raw.channelId : null;
    const rawShown = raw.shown;
    const shown = Array.isArray(rawShown) ? new Set(FLEET_SECTION_IDS.filter((id) => rawShown.includes(id))) : DEFAULT_FLEET_SHOWN;
    return { channelId, shown };
  } catch {
    return null;
  }
}

export function saveFleetSettings(store: Store, panelId: number, settings: FleetSettings): void {
  store.setKv(key(panelId), JSON.stringify({ channelId: settings.channelId, shown: [...settings.shown] }));
}

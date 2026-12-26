import { ChannelType, type Guild } from 'discord.js';
import type { Panel, Store } from '../db/store.js';
import { SettingsError } from '../services/airlineSettings.js';
import { DEFAULT_FLEET_SHOWN, FLEET_SECTIONS, savedFleetSettings, saveFleetSettings, type FleetSection, type FleetSettings } from '../services/fleetSettings.js';

/** What the "Fleet Update" section of the host's settings page shows and saves, for one airline. */

export interface FleetChannel {
  id: string;
  name: string;
}

export interface FleetConsoleView {
  airline: string;
  server: string;
  channels: FleetChannel[];
  channelId: string | null;
  sections: Array<{ id: FleetSection; label: string; help: string; shown: boolean }>;
  /** What is posted as things stand, in words. */
  status: string;
}

export interface FleetSave {
  panel: number;
  channelId: string | null;
  shown: readonly unknown[];
}

export interface FleetSaved {
  view: FleetConsoleView;
  /** Things that were saved but that the owner should know about. */
  warnings: string[];
}

const POSTING_TYPES: ReadonlySet<number> = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

export interface FleetConsoleDeps {
  store: Store;
  guild(id: string): Promise<Guild | null>;
  /** Why a report can't be posted in a channel, in words; null when nothing is in the way. */
  problem(channelId: string): string | null;
  /** Called after a save, so the update is looked at again at once. */
  changed(panelId: number): void;
}

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

export class FleetConsole {
  constructor(private readonly deps: FleetConsoleDeps) {}

  private async of(panelId: number): Promise<{ panel: Panel; guild: Guild; channels: FleetChannel[] }> {
    const panel = this.deps.store.getPanel(panelId);
    if (!panel) throw new SettingsError('That airline is not set up any more. Reload the page.', 404);
    const guild = await this.deps.guild(panel.guildId);
    if (!guild) throw new SettingsError("I'm not in that server (any more). Choose another, or add the bot to it again.", 404);
    const channels = [...guild.channels.cache.values()]
      .filter((c) => POSTING_TYPES.has(c.type))
      .sort((a, b) => ((a as { rawPosition?: number }).rawPosition ?? 0) - ((b as { rawPosition?: number }).rawPosition ?? 0))
      .map((c) => ({ id: c.id, name: c.name }));
    return { panel, guild, channels };
  }

  async view(panelId: number): Promise<FleetConsoleView> {
    const { panel, guild, channels } = await this.of(panelId);
    const saved = savedFleetSettings(this.deps.store, panel.id);
    const named = (id: string): FleetChannel => channels.find((c) => c.id === id) ?? { id, name: 'a deleted channel' };
    const shown = saved?.shown ?? DEFAULT_FLEET_SHOWN;
    return {
      airline: panel.airlineName,
      server: guild.name,
      channels,
      channelId: saved?.channelId ?? null,
      sections: FLEET_SECTIONS.map((s) => ({ id: s.id, label: s.label, help: s.help, shown: shown.has(s.id) })),
      status: this.status(saved, named),
    };
  }

  /** What is posted for an airline as things stand. */
  private status(saved: FleetSettings | null, named: (id: string) => FleetChannel): string {
    if (!saved?.channelId) return saved ? 'As saved, nothing is posted.' : 'Nothing is posted yet. Choose a channel and press Save.';
    if (saved.shown.size === 0) return 'As saved, nothing is shown, so nothing is posted.';
    const problem = this.deps.problem(saved.channelId);
    return `Posted to #${named(saved.channelId).name}, redrawn every hour.${problem ? ` ⚠️ ${sentence(problem)}` : ''}`;
  }

  /** Save an airline's choices. Everything is checked first, so a refused save changes nothing. */
  async save(req: FleetSave): Promise<FleetSaved> {
    const { panel, channels } = await this.of(req.panel);
    if (req.channelId !== null && !channels.some((c) => c.id === req.channelId)) throw new SettingsError('Choose a channel.');
    if (req.channelId) {
      const problem = this.deps.problem(req.channelId);
      if (problem) throw new SettingsError(sentence(problem));
    }
    const shown = new Set(FLEET_SECTIONS.map((s) => s.id).filter((id) => req.shown.includes(id)));

    saveFleetSettings(this.deps.store, panel.id, { channelId: req.channelId, shown });
    this.deps.changed(panel.id);
    const warnings: string[] = [];
    if (req.channelId && shown.size === 0) warnings.push('Every box is unticked, so nothing will be posted.');
    return { view: await this.view(panel.id), warnings };
  }
}

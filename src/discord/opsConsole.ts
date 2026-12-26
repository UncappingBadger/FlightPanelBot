import { ChannelType, type Guild } from 'discord.js';
import type { Panel, Store } from '../db/store.js';
import { SettingsError } from '../services/airlineSettings.js';
import { DEFAULT_PLACES, destinationsFor, OPS_PLACES, OPS_SECTIONS, partsIn, savedOpsSettings, saveOpsSettings, type OpsPlace, type OpsPlaces, type OpsSection, type OpsSettings } from '../services/operationsSettings.js';

/** What the "Operations Update" section of the host's settings page shows and saves, for one airline. */

export interface OpsChannel {
  id: string;
  name: string;
}

export interface OpsConsoleView {
  airline: string;
  server: string;
  channels: OpsChannel[];
  /** The channel built into the program, when it is in this server: the main report goes there unless another is chosen. */
  builtIn: OpsChannel | null;
  /** Where the managers' report goes when no channel is chosen for it: the channels of the roles that add profit to the sheet, or the owner's. */
  automatic: OpsChannel[];
  mainChannelId: string | null;
  managersChannelId: string | null;
  sections: Array<{ id: OpsSection; label: string; help: string; place: OpsPlace }>;
  /** What is posted as things stand, in words. */
  status: string;
}

export interface OpsSave {
  panel: number;
  mainChannelId: string | null;
  managersChannelId: string | null;
  places: Record<string, unknown>;
}

export interface OpsSaved {
  view: OpsConsoleView;
  /** Things that were saved but that the owner should know about. */
  warnings: string[];
}

const POSTING_TYPES: ReadonlySet<number> = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

export interface OpsConsoleDeps {
  store: Store;
  guild(id: string): Promise<Guild | null>;
  /** The channel built into the program and its server; null where there is none, or the bot is not in that server. */
  builtIn(): { channelId: string; guildId: string } | null;
  managers(panel: Panel): string[];
  /** Why a report can't be posted in a channel, in words; null when nothing is in the way. */
  problem(channelId: string): string | null;
  /** Called after a save, so the update is looked at again at once. */
  changed(panelId: number): void;
}

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

export class OpsConsole {
  constructor(private readonly deps: OpsConsoleDeps) {}

  private async of(panelId: number): Promise<{ panel: Panel; guild: Guild; channels: OpsChannel[]; builtIn: string | null }> {
    const panel = this.deps.store.getPanel(panelId);
    if (!panel) throw new SettingsError('That airline is not set up any more. Reload the page.', 404);
    const guild = await this.deps.guild(panel.guildId);
    if (!guild) throw new SettingsError("I'm not in that server (any more). Choose another, or add the bot to it again.", 404);
    const channels = [...guild.channels.cache.values()]
      .filter((c) => POSTING_TYPES.has(c.type))
      .sort((a, b) => ((a as { rawPosition?: number }).rawPosition ?? 0) - ((b as { rawPosition?: number }).rawPosition ?? 0))
      .map((c) => ({ id: c.id, name: c.name }));
    const built = this.deps.builtIn();
    return { panel, guild, channels, builtIn: built && built.guildId === guild.id ? built.channelId : null };
  }

  async view(panelId: number): Promise<OpsConsoleView> {
    const { panel, guild, channels, builtIn } = await this.of(panelId);
    const saved = savedOpsSettings(this.deps.store, panel.id);
    const places = saved?.places ?? DEFAULT_PLACES;
    const named = (id: string): OpsChannel => channels.find((c) => c.id === id) ?? { id, name: 'a deleted channel' };
    return {
      airline: panel.airlineName,
      server: guild.name,
      channels,
      builtIn: builtIn ? named(builtIn) : null,
      automatic: this.deps.managers(panel).map(named),
      mainChannelId: saved?.mainChannelId ?? null,
      managersChannelId: saved?.managersChannelId ?? null,
      sections: OPS_SECTIONS.map((s) => ({ id: s.id, label: s.label, help: s.help, place: places[s.id] })),
      status: this.status(panel, saved, builtIn, named),
    };
  }

  /** What is posted for an airline as things stand. */
  private status(panel: Panel, saved: OpsSettings | null, builtIn: string | null, named: (id: string) => OpsChannel): string {
    const to = destinationsFor(saved, builtIn, () => this.deps.managers(panel));
    if (!to) return saved ? 'As saved, nothing is posted.' : 'Nothing is posted yet. Choose the channels and press Save.';
    const main = to.mainChannel ? `The main report goes to #${named(to.mainChannel).name}.` : 'There is no main report.';
    const managers = to.managerChannels.length > 0 ? `The managers’ report goes to ${to.managerChannels.map((id) => `#${named(id).name}`).join(', ')} and is deleted 24 hours after it is posted.` : 'There is no managers’ report.';
    const problems = [...(to.mainChannel ? [to.mainChannel] : []), ...to.managerChannels].flatMap((id) => this.deps.problem(id) ?? []);
    return `${main} ${managers}${problems.length > 0 ? ` ⚠️ ${[...new Set(problems)].map(sentence).join(' ')}` : ''}`;
  }

  /** Save an airline's choices. Everything is checked first, so a refused save changes nothing. */
  async save(req: OpsSave): Promise<OpsSaved> {
    const { panel, channels, builtIn } = await this.of(req.panel);
    for (const id of [req.mainChannelId, req.managersChannelId]) if (id !== null && !channels.some((c) => c.id === id)) throw new SettingsError('Choose a channel.');
    const places = {} as OpsPlaces;
    for (const { id, label } of OPS_SECTIONS) {
      const chosen = req.places[id];
      if (!OPS_PLACES.includes(chosen as OpsPlace)) throw new SettingsError(`Choose where ${label} goes.`);
      places[id] = chosen as OpsPlace;
    }
    const main = partsIn(places, 'main').size > 0 ? (req.mainChannelId ?? builtIn) : null;
    if (partsIn(places, 'main').size > 0 && !main) throw new SettingsError('Choose a channel for the main report, or move every part out of it.');
    const managers = partsIn(places, 'managers').size === 0 ? [] : req.managersChannelId ? [req.managersChannelId] : this.deps.managers(panel);
    if (partsIn(places, 'managers').size > 0 && managers.length === 0) {
      throw new SettingsError('Choose a channel for the managers’ report: no role has Add profit and pay to the sheet for this airline, so there is none to use automatically.');
    }
    for (const id of [...(main ? [main] : []), ...managers]) {
      const problem = this.deps.problem(id);
      if (problem) throw new SettingsError(sentence(problem));
    }

    saveOpsSettings(this.deps.store, panel.id, { mainChannelId: req.mainChannelId, managersChannelId: req.managersChannelId, places });
    this.deps.changed(panel.id);
    const warnings: string[] = [];
    if (!main && managers.length === 0) warnings.push('Every part is set to Not shown, so nothing will be posted.');
    if (main && managers.includes(main)) warnings.push('Both reports go to the same channel, so whoever can read it sees both.');
    return { view: await this.view(panel.id), warnings };
  }
}

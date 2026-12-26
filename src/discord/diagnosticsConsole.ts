import type { Guild } from 'discord.js';
import type { Panel, Store } from '../db/store.js';
import { SettingsError } from '../services/airlineSettings.js';
import type { OpsConsole } from './opsConsole.js';
import type { RoleConsole } from './roleConsole.js';

/**
 * What the settings page's "Send diagnostics" button builds and sends: a plain-text snapshot of one server's settings, and separately the
 * last 24 hours of the log, DMed as one file to the account built into this copy of the program (`src/util/builtInNote.ts`), but only once
 * the server owner has pressed Send on the page after being told, by name, where it goes. Never a token, a key or the program's password:
 * only what the settings page itself already shows the owner.
 */

export interface DiagnosticsConsoleDeps {
  store: Store;
  roles: RoleConsole;
  operations: OpsConsole;
  guild(id: string): Promise<Guild | null>;
  /** The account these go to; empty when this build has none, so the page offers no button. */
  recipient: string;
  /** Whether that account can still be reached (shares a server with the bot). */
  reachable(discordId: string): Promise<boolean>;
  /** A direct message with one text file attached; true if it went out. */
  dmFile(discordId: string, content: string, file: { name: string; data: Buffer }): Promise<boolean>;
  now(): number;
}

export interface DiagnosticsSent {
  ok: boolean;
  message: string;
}

/** The most an attachment is allowed to be, with plenty of room under Discord's limit. */
const MAX_BYTES = 7_000_000;

const yn = (b: boolean): string => (b ? 'on' : 'off');

function panelText(p: Panel): string {
  const lines = [
    `### ${p.airlineName}${p.airlineAbbr ? ` (${p.airlineAbbr})` : ''} — airline ${p.id}, prefix ${p.prefix}`,
    `Panel channel: ${p.channelId}`,
    `Flights from: ${p.sheetId ? `Google Sheet ${p.sheetId}${p.sheetGid ? ` (tab ${p.sheetGid})` : ''}, write-back ${yn(p.writeback)}` : 'an uploaded file (no linked sheet)'}`,
    `Last refresh: ${p.lastRefreshAt ? new Date(p.lastRefreshAt).toISOString() : 'never'}${p.lastRefreshError ? ` — error: ${p.lastRefreshError}` : ''}${p.lastRefreshNote ? ` — note: ${p.lastRefreshNote}` : ''}`,
    `FsHub: ${
      p.fshubAirlineId
        ? `linked to ${p.fshubAirlineName ?? p.fshubAirlineId}; roster read ${p.fshubSyncedAt ? new Date(p.fshubSyncedAt).toISOString() : 'never'}${p.fshubNote ? ` (${p.fshubNote})` : ''}; flights read ${p.fshubFlightsAt ? new Date(p.fshubFlightsAt).toISOString() : 'never'}${p.fshubFlightsNote ? ` (${p.fshubFlightsNote})` : ''}; confirms aircraft flown ${yn(p.fshubConfirm)}; auto-completes ${yn(p.fshubAutoComplete)}`
        : 'not linked'
    }`,
    `Live tracking: ${yn(p.liveTracking)}; Aeroconomy flight numbers: ${yn(p.flightNumbers)}`,
    `Reminders: ${p.reminderMode}${p.reminderRoleId ? ` (role ${p.reminderRoleId})` : ''}; cleanup ${yn(p.reminderCleanup)}`,
    `Shown: ${p.showDays} day(s) ahead, ${p.layout}${p.layout === 'grid' ? ` (${p.gridDates})` : ''} layout; completed flights ${p.completedChannelId ? `in channel ${p.completedChannelId}` : 'on the panel itself'}`,
    `Departure warning: ${p.departWarningMinutes > 0 ? `${p.departWarningMinutes} minute(s) before` : 'off'}`,
    `Pay: ${p.payShare}% of profit, minimum $${p.payMinimum}; landing safety pay ${p.safetyPaySince ? `on since ${new Date(p.safetyPaySince).toISOString()}` : 'off'}`,
    `Profit preview goes to: ${p.profitSendTo}${p.profitChannelId ? ` (channel ${p.profitChannelId})` : ''}${p.profitRoleId ? `; role ${p.profitRoleId} may also press Write` : ''}`,
  ];
  return lines.join('\n');
}

export class DiagnosticsConsole {
  constructor(private readonly deps: DiagnosticsConsoleDeps) {}

  /** Whether this build has an account to send diagnostics to, so the page should offer the button at all. */
  available(): boolean {
    return this.deps.recipient !== '';
  }

  /** The settings snapshot for one server: every airline's panel settings, "Who can do what", and each airline's Operations Update. No secrets. */
  async settingsText(guildId: string): Promise<string> {
    const guild = await this.deps.guild(guildId);
    if (!guild) throw new SettingsError("I'm not in that server (any more). Choose another, or add the bot to it again.", 404);
    const panels = this.deps.store.listPanels(guild.id);
    const parts: string[] = [`## ${guild.name} (${guild.id})`, panels.length === 0 ? 'No airlines are set up in this server.' : panels.map(panelText).join('\n\n')];

    const roles = await this.deps.roles.view(guild.id);
    const channelName = (id: string | null): string => (id ? (roles.channels.find((c) => c.id === id)?.name ?? `a deleted channel (${id})`) : 'none chosen');
    parts.push(
      [
        '## Who can do what',
        ...roles.entries.map((e) => `- ${e.name}: channel ${channelName(e.channelId)}; airlines ${e.panelIds.length}; tasks ${e.tasks.length > 0 ? e.tasks.join(', ') : 'none ticked'}`),
      ].join('\n'),
    );

    for (const p of panels) {
      const ops = await this.deps.operations.view(p.id).catch(() => null);
      if (ops) parts.push(`## Operations Update — ${p.airlineName}\n${ops.status}`);
    }

    return parts.join('\n\n');
  }

  /**
   * Builds the report (settings snapshot plus the given log text) and DMs it to the built-in account, once per press. Refuses before anything
   * is sent when this build has nobody to send to, or that account can't currently be reached.
   */
  async send(guildId: string, logTail: string): Promise<DiagnosticsSent> {
    if (!this.available()) return { ok: false, message: 'This copy of the program has no diagnostics contact built in.' };
    if (!(await this.deps.reachable(this.deps.recipient))) {
      return { ok: false, message: "Couldn't send it: the account this goes to doesn't currently share a server with this bot, or has direct messages from server members switched off." };
    }
    const settings = await this.settingsText(guildId);
    const stamp = new Date(this.deps.now()).toISOString();
    const text = `Kevin - Virtual Airline Scheduler diagnostics — ${stamp}\n\n${settings}\n\n## Log (last 24 hours)\n\n${logTail || '(nothing logged in the last 24 hours)'}`;
    const cut = text.length > MAX_BYTES;
    const data = Buffer.from(cut ? `${text.slice(0, MAX_BYTES)}\n\n(cut off here: too long to send whole)` : text, 'utf8');
    const sent = await this.deps.dmFile(this.deps.recipient, `Diagnostics for a server, sent from its settings page just now.`, { name: `diagnostics-${stamp.replace(/[:.]/g, '-')}.txt`, data });
    return sent ? { ok: true, message: 'Sent.' } : { ok: false, message: "Couldn't send it. Try again in a moment." };
  }
}

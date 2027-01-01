import { mkdirSync } from 'node:fs';
import { startBot as realStartBot, type BotHandle, type ServerInfo, type StartOptions } from '../bot.js';
import type { Config } from '../config.js';
import type { RoleConsole } from '../discord/roleConsole.js';
import type { OpsConsole } from '../discord/opsConsole.js';
import type { FleetConsole } from '../discord/fleetConsole.js';
import type { SetupConsole } from '../discord/setupConsole.js';
import type { DiagnosticsConsole } from '../discord/diagnosticsConsole.js';
import { BUILT_IN_DIAGNOSTICS_USER } from '../util/builtInNote.js';
import type { AirlineSettings } from '../services/airlineSettings.js';
import type { HealthLog } from '../services/health.js';
import type { Logger } from '../util/log.js';
import { inviteUrl } from './invite.js';
import type { HostPaths } from './paths.js';
import { clientIdFromToken, googleKeyInfo, loadSettings, missingSettings, toConfig } from './settings.js';
import type { HostState, Phase } from './status.js';

export interface SupervisorOptions {
  paths: HostPaths;
  log: Logger;
  version: string;
  /** Called every time the state changes. */
  onState: (state: HostState) => void;
  /** Replaceable in tests. */
  startBot?: (config: Config, opts: StartOptions) => Promise<BotHandle>;
  now?: () => number;
  /** How long to wait before each retry when Discord can't be reached; the last one repeats. */
  retryDelaysMs?: number[];
}

const DEFAULT_RETRY_DELAYS = [15_000, 30_000, 60_000, 120_000, 300_000];

/** What went wrong at start-up, in words a host can act on, and whether trying again could help. */
export function explainStartFailure(e: unknown): { message: string; retry: boolean } {
  const text = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: unknown } | null)?.code;
  if (code === 'TokenInvalid' || /invalid token|incorrect login/i.test(text)) {
    return { message: "Discord rejected the bot token. On the Developer Portal's Bot tab press Reset Token, then paste the new token here and save.", retry: false };
  }
  if (code === 'DisallowedIntents' || /disallowed intents/i.test(text)) {
    return { message: 'Discord refused the connection because of the bot\'s intent settings. Leave all three "Privileged Gateway Intents" switched off on the Bot tab.', retry: false };
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|took too long|getaddrinfo|socket hang up|operation was aborted|AbortError/i.test(`${code ?? ''} ${text}`)) {
    return { message: "I can't reach Discord right now. I'll keep trying by myself.", retry: true };
  }
  if (/database disk image is malformed|file is not a database|SQLITE_(CORRUPT|NOTADB)/i.test(`${code ?? ''} ${text}`)) {
    return { message: "The bot's database file is damaged and can't be opened (data\\bot.sqlite in the bot's data folder). There are daily copies in data\\backups\\daily: close the bot, put the newest in its place under the name bot.sqlite, delete bot.sqlite-wal and bot.sqlite-shm beside it if they exist, and start the bot again. The log says more.", retry: false };
  }
  // Another program (a database viewer, a backup tool) holding the file passes by itself.
  if (/database is locked|SQLITE_BUSY/i.test(`${code ?? ''} ${text}`)) {
    return { message: "Another program is holding the bot's database file. I'll keep trying by myself.", retry: true };
  }
  // The saved Google key, damaged or replaced since it was added. The page's own check says what is wrong with it.
  if (/^GOOGLE_SERVICE_ACCOUNT_FILE\b/.test(text)) {
    return { message: "The saved Google key can't be used (it may be damaged). On the settings page, add the key file you downloaded from Google Cloud again.", retry: false };
  }
  // The drive and the file: each passes once the person has put it right, so the bot keeps trying.
  if (/database or disk is full|SQLITE_FULL|ENOSPC/i.test(`${code ?? ''} ${text}`)) {
    return { message: "The drive that holds the bot's data folder is full, so nothing can be saved. Free up some space on it. I'll keep trying by myself.", retry: true };
  }
  if (/readonly database|SQLITE_READONLY/i.test(`${code ?? ''} ${text}`)) {
    return { message: "The bot's database file is read-only, so nothing can be saved. In File Explorer, open the Properties of data\\bot.sqlite in the bot's data folder and untick Read-only. I'll keep trying by myself.", retry: true };
  }
  if (/unable to open database file|disk I\/O error|SQLITE_(CANTOPEN|IOERR)/i.test(`${code ?? ''} ${text}`)) {
    return { message: "Windows would not let the bot open its database file (data\\bot.sqlite in the bot's data folder). Check that the drive is there and that an antivirus program is not blocking the file. I'll keep trying by myself.", retry: true };
  }
  // Discord itself having trouble (a server error, or asking everyone to slow down) passes: it is no reason to stay offline until someone looks.
  const status = (e as { status?: unknown } | null)?.status;
  if ((typeof status === 'number' && (status >= 500 || status === 429)) || /service unavailable|bad gateway|gateway time-?out|internal server error/i.test(text)) {
    return { message: "Discord isn't answering properly right now. I'll keep trying by myself.", retry: true };
  }
  return { message: text.length > 300 ? `${text.slice(0, 300)}…` : text, retry: false };
}

/**
 * Runs the bot for a host: starts it from the saved settings, reports what state it is in, restarts
 * it when the settings change, and keeps trying when Discord can't be reached.
 */
export class Supervisor {
  private bot: BotHandle | null = null;
  private generation = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  /** Starts that have not finished yet. */
  private readonly starting = new Set<Promise<void>>();
  private retries = 0;
  private phase: Phase = 'stopped';
  private message = 'Not started.';
  private botName: string | null = null;
  private servers: ServerInfo[] = [];
  private readonly startBot: NonNullable<SupervisorOptions['startBot']>;
  private readonly now: () => number;
  private updatedAt: number;

  constructor(private readonly o: SupervisorOptions) {
    this.startBot = o.startBot ?? realStartBot;
    this.now = o.now ?? Date.now;
    this.updatedAt = this.now();
  }

  /** What the settings page can change about each airline, or null while the bot is not running (its database is only open then). */
  settings(): AirlineSettings | null {
    return this.bot?.settings ?? null;
  }

  /** What the settings page's "Who can do what" section reads and saves with, or null while the bot is not running. */
  roles(): RoleConsole | null {
    return this.bot?.roles ?? null;
  }

  /** What the settings page's "Operations Update" section reads and saves with, or null while the bot is not running. */
  operations(): OpsConsole | null {
    return this.bot?.operations ?? null;
  }

  /** What the settings page's "Fleet Update" section reads and saves with, or null while the bot is not running. */
  fleetUpdate(): FleetConsole | null {
    return this.bot?.fleetUpdate ?? null;
  }

  /** What the settings page's "Send diagnostics" button reads and sends with, or null while the bot is not running. */
  diagnostics(): DiagnosticsConsole | null {
    return this.bot?.diagnostics ?? null;
  }

  /** What the settings page's Status tab reads, or null while the bot is not running (nothing has been checked since it last started). */
  health(): HealthLog | null {
    return this.bot?.health ?? null;
  }

  /** What the settings page runs the `/setup` commands with, or null while the bot is not running. */
  setup(): SetupConsole | null {
    return this.bot?.setup ?? null;
  }

  /** The channel Doris posts in, or null when the bot is not running or has none for her. */
  doris(): { name: string; canPost: boolean } | null {
    return this.phase === 'online' ? (this.bot?.dorisChannel?.() ?? null) : null;
  }

  /** Every followed airline still waiting on its first manifest-cache read, for the Status tab's warm-up timer; empty while
   *  the bot is not running or once everything is warm. */
  airframeWarmup(): Array<{ airline: string; elapsedMs: number }> {
    return this.phase === 'online' ? (this.bot?.airframeWarmup?.() ?? []) : [];
  }

  state(): HostState {
    const settings = loadSettings(this.o.paths);
    const clientId = clientIdFromToken(settings.discordToken);
    // A running bot may have something to add, such as signs that it is also running somewhere else.
    const warning = this.phase === 'online' ? (this.bot?.warning?.() ?? null) : null;
    return {
      phase: this.phase,
      message: warning ? `${this.message} ${warning}` : this.message,
      ...(warning ? { warning } : {}),
      botName: this.botName,
      inviteUrl: clientId && this.phase !== 'locked' ? inviteUrl(clientId) : null,
      servers: this.servers,
      configured: { discordToken: settings.discordToken !== '', google: googleKeyInfo(this.o.paths), fshub: settings.fshubAccessToken !== '' },
      diagnosticsAvailable: BUILT_IN_DIAGNOSTICS_USER !== '',
      version: this.o.version,
      updatedAt: this.updatedAt,
    };
  }

  private set(phase: Phase, message: string): void {
    this.phase = phase;
    this.message = message;
    this.updatedAt = this.now();
    this.o.onState(this.state());
  }

  /** A protected program whose password has not been given: the bot is not started, and the tray says what is waited for. */
  waitForPassword(): void {
    this.set('locked', 'Enter the password on the setup page to start the bot.');
  }

  /** Start, or start again, from the saved settings. */
  start(): Promise<void> {
    const run = this.runStart();
    this.starting.add(run);
    const done = () => void this.starting.delete(run);
    run.then(done, done);
    return run;
  }

  /**
   * Stop, and wait until nothing started earlier is still holding the database (a start that was under way opens it and only then notices
   * it is no longer wanted). Only after this may the bot's files be touched.
   */
  async shutdown(): Promise<void> {
    this.generation++;
    this.clearRetry();
    this.retries = 0;
    await Promise.allSettled([...this.starting]);
    await this.disconnect();
    this.botName = null;
    this.servers = [];
    this.set('stopped', 'Stopped.');
  }

  private async runStart(): Promise<void> {
    const generation = ++this.generation;
    this.clearRetry();
    await this.disconnect();
    if (generation !== this.generation) return;

    const settings = loadSettings(this.o.paths);
    const missing = missingSettings(settings);
    if (missing.length > 0) {
      this.botName = null;
      this.servers = [];
      this.set('needs-setup', `Needs setup: ${missing.join(' and ')}.`);
      return;
    }

    this.set('starting', 'Connecting to Discord…');
    try {
      mkdirSync(this.o.paths.dataDir, { recursive: true });
      const bot = await this.startBot(toConfig(this.o.paths, settings), {
        log: this.o.log,
        registerCommands: true,
        dorisOn: () => loadSettings(this.o.paths).doris !== false,
        preflightRadarOn: () => loadSettings(this.o.paths).preflightRadar !== false,
        preflightLockedOn: () => loadSettings(this.o.paths).preflightLocked !== false,
        preflightManifestOn: () => loadSettings(this.o.paths).preflightManifest !== false,
        flightAdvisoryOn: () => loadSettings(this.o.paths).flightAdvisory !== false,
        autoManifestOn: () => loadSettings(this.o.paths).autoManifest === true,
        onServers: (servers) => {
          if (generation !== this.generation) return;
          this.servers = servers;
          this.o.onState(this.state());
        },
        onWarning: () => {
          if (generation === this.generation) this.o.onState(this.state());
        },
      });
      if (generation !== this.generation) {
        await bot.stop().catch(() => undefined);
        return;
      }
      this.bot = bot;
      this.botName = bot.userTag;
      this.servers = bot.servers();
      this.retries = 0;
      this.set('online', `Online as ${bot.userTag}.`);
    } catch (e) {
      if (generation !== this.generation) return;
      const why = explainStartFailure(e);
      this.o.log.error(`Could not start the bot: ${e instanceof Error ? e.message : e}`);
      this.botName = null;
      this.servers = [];
      if (why.retry) {
        const delays = this.o.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
        const delay = delays[Math.min(this.retries, delays.length - 1)] as number;
        this.retries++;
        this.set('retrying', why.message);
        this.retryTimer = setTimeout(() => void this.start(), delay);
        this.retryTimer.unref?.();
      } else {
        this.set('error', why.message);
      }
    }
  }

  /** Stop and start again (after the settings changed, or because the host asked). */
  restart(): Promise<void> {
    this.retries = 0;
    return this.start();
  }

  async stop(): Promise<void> {
    this.generation++;
    this.clearRetry();
    await this.disconnect();
    this.servers = [];
    this.set('stopped', 'Stopped.');
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private async disconnect(): Promise<void> {
    const bot = this.bot;
    this.bot = null;
    if (bot) await bot.stop().catch((e) => this.o.log.warn('Error while stopping the bot', e));
  }
}

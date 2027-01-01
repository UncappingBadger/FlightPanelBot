import { timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from '../util/log.js';
import type { RoleConsole } from '../discord/roleConsole.js';
import type { OpsConsole } from '../discord/opsConsole.js';
import type { FleetConsole } from '../discord/fleetConsole.js';
import type { DiagnosticsConsole } from '../discord/diagnosticsConsole.js';
import { setupTabs, tabPhrase, type SetupConsole } from '../discord/setupConsole.js';
import { SettingsError, type AirlineSettings, type LimitsChange, type SafetyPatch } from '../services/airlineSettings.js';
import { fshubTokenProblem, normalizeFsHubToken } from '../fshub/client.js';
import type { Gate } from './access.js';
import { checkDiscordToken, checkFsHubToken } from './accounts.js';
import { renderLockPage } from './lockPage.js';
import type { HostPaths } from './paths.js';
import { renderPage } from './page.js';
import { deleteEverything, markReset } from './reset.js';
import { BUILT_IN_TWITCH_CLIENT_ID, validClientId } from '../twitch/clientId.js';
import { CHAT_SCOPES, pollDeviceFlow, revokeToken, startDeviceFlow, TwitchAuthError, validateToken, type DeviceCode } from '../twitch/oauth.js';
import { readTokens, removeTokens, writeTokens } from '../twitch/tokens.js';
import { discordTokenProblem, loadSettings, normalizeChannel, normalizeToken, removeGoogleKey, saveGoogleKey, saveSettings } from './settings.js';
import type { Supervisor } from './supervisor.js';
import type { DailyBackups } from './backups.js';
import type { UpdateChecker } from './updates.js';
import { BUILT_IN_SPONSOR } from '../util/builtInSponsor.js';

export interface WebOptions {
  supervisor: Supervisor;
  /** Looks for a newer release on GitHub. */
  updates: UpdateChecker;
  /** The daily copy of the database; absent in tests that do not use it. */
  backups?: DailyBackups;
  paths: HostPaths;
  log: Logger;
  version: string;
  /** Every request must carry this secret; it is only ever handed to the tray launcher, in the status file. */
  key: string;
  /** The port to try first. If it is taken, any free one is used. */
  port?: number;
  /** The most recent log lines. */
  tail: (count: number) => string[];
  /** Called when the host asks to quit. */
  onQuit: () => void;
  /** Forget the log lines kept in memory: part of "Reset everything". */
  clearLog?: () => void;
  /** Used to ask Discord whether a pasted token works. Replaceable in tests. */
  fetchFn?: typeof fetch;
  /** The Twitch application ID built into this app (a fork may have none). Replaceable in tests. */
  builtInTwitchClientId?: string;
  /** The password gate of a protected build. While it is shut, the password screen is all that is served. */
  gate?: Gate;
}

export interface WebServer {
  port: number;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 256 * 1024;
/** The settings page's command runner takes more: a flights file for the import tab can be 256 KB of text, which is a little more once it is JSON. */
const MAX_RUN_BODY_BYTES = 1024 * 1024;
/** The most of a refused, oversized request that is read and thrown away before the connection is simply cut. */
const MAX_DRAINED_BYTES = 32 * 1024 * 1024;
/** What the page sends to say the host has read the warning and means it. A request without it resets nothing. */
export const RESET_CONFIRMATION = 'DELETE EVERYTHING';

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function readJson(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
  const chunks: Buffer[] = [];
  let size = 0;
  // An oversized request is still read to its end, and thrown away: stopping halfway drops the connection, so the page would see a network
  // error instead of the reason, and so would whatever it asked next on that connection. Only something absurd is cut off.
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_DRAINED_BYTES) break;
    if (size <= limit) chunks.push(chunk as Buffer);
  }
  if (size > limit) throw new HttpError(413, 'That is too large.');
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* handled below */
  }
  throw new HttpError(400, 'That is not valid JSON.');
}

/**
 * The host's local setup page. It listens on this computer only, answers only to the right address
 * and the secret key, and refuses requests that did not come from its own page, so nothing else
 * running on the machine (or open in a browser) can read or change the bot's settings.
 */
export async function startWebServer(opts: WebOptions): Promise<WebServer> {
  const fetchFn = opts.fetchFn ?? fetch;
  let port = 0;

  const send = (res: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8') => {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, data: unknown) => send(res, status, JSON.stringify(data));

  // Connecting a Twitch account: the code shown to the host while they approve it on Twitch's own page. Held in memory only.
  let pending: { device: DeviceCode; clientId: string; expiresAt: number; lastPoll: number } | null = null;
  // "Reset everything" is under way, and how many there have been: nothing else is saved meanwhile, and a save that was waiting on
  // Discord, FsHub or Twitch when one happened is dropped, or it would put back what was just deleted.
  let resetting = false;
  let resets = 0;
  const clientIdForTwitch = (): string => loadSettings(opts.paths).twitch?.clientId || (opts.builtInTwitchClientId ?? BUILT_IN_TWITCH_CLIENT_ID);
  const twitchView = () => {
    const settings = loadSettings(opts.paths).twitch;
    const tokens = readTokens(opts.paths.twitchTokens);
    let status: unknown = null;
    try {
      status = JSON.parse(readFileSync(opts.paths.twitchStatus, 'utf8'));
    } catch {
      /* the bot has not written one */
    }
    const waiting = pending && Date.now() < pending.expiresAt ? { userCode: pending.device.userCode, verificationUri: pending.device.verificationUri, expiresAt: pending.expiresAt } : null;
    return {
      available: clientIdForTwitch() !== '',
      ownClientId: Boolean(settings?.clientId),
      connectedAs: tokens ? tokens.login : null,
      channel: settings?.channel ?? '',
      commands: settings?.commands ?? true,
      banter: settings?.banter ?? true,
      pilotId: settings?.pilotId ?? null,
      status,
      pending: waiting,
    };
  };

  /** The airline settings of the running bot. */
  const settingsOf = (): AirlineSettings => {
    const settings = opts.supervisor.settings();
    if (!settings) throw new HttpError(409, 'The bot is not running, so there are no airlines to show yet. Once it is online (it needs the Discord token), they appear here.');
    return settings;
  };
  /** The `/setup` console of the running bot. */
  const setupOf = (): SetupConsole => {
    const setup = opts.supervisor.setup();
    if (!setup) throw new HttpError(409, 'The bot is not running, so there is nothing to set up yet. Once it is online (it needs the Discord token), the servers appear here.');
    return setup;
  };
  /** The "Who can do what" console of the running bot. */
  const rolesOf = (): RoleConsole => {
    const roles = opts.supervisor.roles();
    if (!roles) throw new HttpError(409, 'The bot is not running, so there is nothing to set up yet. Once it is online (it needs the Discord token), the servers appear here.');
    return roles;
  };
  /** The "Operations Update" console of the running bot. */
  const opsOf = (): OpsConsole => {
    const ops = opts.supervisor.operations();
    if (!ops) throw new HttpError(409, 'The bot is not running, so there is nothing to set up yet. Once it is online (it needs the Discord token), the servers appear here.');
    return ops;
  };
  /** The "Fleet Update" console of the running bot. */
  const fleetOf = (): FleetConsole => {
    const fleet = opts.supervisor.fleetUpdate();
    if (!fleet) throw new HttpError(409, 'The bot is not running, so there is nothing to set up yet. Once it is online (it needs the Discord token), the servers appear here.');
    return fleet;
  };
  /** The "Send diagnostics" console of the running bot. */
  const diagnosticsOf = (): DiagnosticsConsole => {
    const d = opts.supervisor.diagnostics();
    if (!d) throw new HttpError(409, 'The bot is not running, so there is nothing to send yet. Once it is online (it needs the Discord token), this works.');
    return d;
  };
  /** The lines of the log timestamped within the last 24 hours, oldest first. `tail` keeps a bounded number of recent lines in memory, so this is
   *  "as much of the last day as is still kept", not a guaranteed full day on a very busy install. */
  const dayOfLog = (): string => {
    const cutoff = Date.now() - 24 * 60 * 60_000;
    return opts.tail(5000)
      .filter((line) => {
        const at = Date.parse(line.slice(0, 24));
        return !Number.isNaN(at) && at >= cutoff;
      })
      .join('\n');
  };
  /** A channel chosen on the page, or null for the default choice. */
  const channelChoice = (raw: unknown): string | null => {
    if (raw === null) return null;
    if (typeof raw !== 'string' || !/^\d{15,22}$/.test(raw)) throw new HttpError(400, 'Choose a channel.');
    return raw;
  };
  const guildOf = (raw: unknown): string => {
    if (typeof raw !== 'string' || !/^\d{15,22}$/.test(raw)) throw new HttpError(400, 'Choose a server.');
    return raw;
  };
  /** A panel number from the page. */
  const panelOf = (raw: unknown): number => {
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) throw new HttpError(400, 'Choose an airline.');
    return n;
  };
  /** Runs a settings call, turning a refused setting into an answer the page can show. */
  const asHttp = async <T>(run: () => T | Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (e instanceof SettingsError) throw new HttpError(e.status, e.message);
      throw e;
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Only our own address: a web page on the internet that points a hostname at this computer is refused.
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new HttpError(403, 'Not allowed.');

    const url = new URL(req.url ?? '/', `http://${host}`);
    const given = url.searchParams.get('k') ?? String(req.headers['x-fpb-key'] ?? '');
    if (!safeEqual(given, opts.key)) throw new HttpError(403, 'Open the setup page from the Kevin tray icon.');

    // Until the password is in, there is nothing to read and nothing to change: only the screen that asks for it, and quitting.
    const locked = opts.gate?.locked === true;
    const passwordFirst = () => new HttpError(403, 'Enter the password first.');
    if (locked && req.method === 'GET') {
      if (url.pathname === '/') return send(res, 200, renderLockPage(), 'text/html; charset=utf-8');
      throw passwordFirst();
    }

    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, renderPage(opts.version), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const s = loadSettings(opts.paths);
      return json(res, 200, {
        ...opts.supervisor.state(),
        update: opts.updates.status(),
        ...(opts.backups ? { backup: opts.backups.status() } : {}),
        preflight: { radar: s.preflightRadar !== false, locked: s.preflightLocked !== false, manifest: s.preflightManifest !== false },
        flightAdvisory: s.flightAdvisory !== false,
        autoManifest: s.autoManifest === true,
        sponsor: BUILT_IN_SPONSOR,
      });
    }
    // Every scheduled check's and outside connection's last outcome, for the Status tab. Empty while the bot is not running.
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const health = opts.supervisor.health();
      return json(res, 200, { entries: health?.all() ?? {}, bitInProgress: health?.bitInProgress() ?? false, airframeWarmup: opts.supervisor.airframeWarmup() });
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      const count = Math.min(Math.max(Number(url.searchParams.get('n')) || 200, 1), 500);
      return json(res, 200, { lines: opts.tail(count) });
    }

    if (req.method === 'GET' && url.pathname === '/api/twitch') return json(res, 200, twitchView());

    // Doris, the flight attendant: whether she is switched on, and the channel she posts in (null while the bot is offline, or has none).
    const dorisView = () => ({ on: loadSettings(opts.paths).doris !== false, channel: opts.supervisor.doris() });
    if (req.method === 'GET' && url.pathname === '/api/doris') return json(res, 200, dorisView());

    // The airlines the bot is set up for, and their landing safety pay and landing limits (only while the bot is running: its database is open then).
    // The `/setup` commands as tabs: the tabs (and what each one asks), the servers with their airlines, and a server's channels and roles.
    if (req.method === 'GET' && url.pathname === '/api/setup/tabs') return json(res, 200, { tabs: setupTabs() });
    if (req.method === 'GET' && url.pathname === '/api/setup/servers') return json(res, 200, { servers: setupOf().servers() });
    if (req.method === 'GET' && url.pathname === '/api/setup/choices') {
      const guild = url.searchParams.get('guild') ?? '';
      if (!/^\d{15,22}$/.test(guild)) throw new HttpError(400, 'Choose a server.');
      const setup = setupOf();
      try {
        return json(res, 200, await setup.choices(guild));
      } catch (e) {
        throw new HttpError(404, e instanceof Error ? e.message : 'I could not read that server.');
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/roles') {
      const guild = guildOf(url.searchParams.get('guild'));
      return json(res, 200, await asHttp(() => rolesOf().view(guild)));
    }
    if (req.method === 'GET' && url.pathname === '/api/operations') return json(res, 200, await asHttp(() => opsOf().view(panelOf(url.searchParams.get('panel')))));
    if (req.method === 'GET' && url.pathname === '/api/fleetupdate') return json(res, 200, await asHttp(() => fleetOf().view(panelOf(url.searchParams.get('panel')))));
    if (req.method === 'GET' && url.pathname === '/api/airlines') return json(res, 200, { airlines: settingsOf().airlines() });
    if (req.method === 'GET' && url.pathname === '/api/airline/safety') return json(res, 200, await asHttp(async () => settingsOf().safety(panelOf(url.searchParams.get('panel')))));
    if (req.method === 'GET' && url.pathname === '/api/airline/fleet') {
      const business = url.searchParams.get('business');
      const fleet = await asHttp(() => settingsOf().fleet(panelOf(url.searchParams.get('panel')), { refresh: url.searchParams.get('refresh') === '1', ...(business ? { business: Number(business) } : {}) }));
      // The reasons come from the commands' own wording, which names a /setup command: on this page that is a tab.
      return json(res, 200, { ...fleet, problem: fleet.problem === null ? null : tabPhrase(fleet.problem) });
    }

    if (req.method !== 'POST') throw new HttpError(404, 'Not found.');
    // A page on another site can't send JSON with our header, so this also blocks cross-site requests.
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== `http://${host}`) throw new HttpError(403, 'Not allowed.');
    if (locked && url.pathname !== '/api/unlock' && url.pathname !== '/api/quit') throw passwordFirst();
    const body = await readJson(req, url.pathname === '/api/setup/run' ? MAX_RUN_BODY_BYTES : MAX_BODY_BYTES);

    if (resetting && url.pathname !== '/api/quit') throw new HttpError(409, 'Everything is being reset. Wait a moment.');
    const before = resets;
    /** Call after anything that was waited for, before saving. */
    const stillWanted = () => {
      if (resetting || resets !== before) throw new HttpError(409, 'Everything was reset while this was being checked, so it was not saved.');
    };

    switch (url.pathname) {
      // The password screen's one question.
      case '/api/unlock': {
        if (!opts.gate) throw new HttpError(404, 'Not found.');
        const password = typeof body.password === 'string' ? body.password.trim() : '';
        if (!(await opts.gate.enter(password))) {
          opts.log.info('A wrong password was entered on the setup page');
          throw new HttpError(403, 'That password is not right.');
        }
        return json(res, 200, { ok: true });
      }

      // Stop the bot and delete everything it has saved on this computer. There is no way back.
      case '/api/reset': {
        if (body.confirm !== RESET_CONFIRMATION) throw new HttpError(400, 'Nothing was reset: the confirmation is missing. Use the Reset everything button.');
        resetting = true;
        let left: string[];
        try {
          pending = null;
          const tokens = readTokens(opts.paths.twitchTokens);
          if (tokens) await revokeToken(tokens.clientId, tokens.accessToken, fetchFn);
          await opts.supervisor.shutdown();
          left = deleteEverything(opts.paths);
          opts.clearLog?.();
          resets++;
          if (left.length === 0) {
            markReset(opts.paths);
            opts.log.info('Everything was reset from the settings page');
          } else opts.log.warn(`A reset from the settings page could not delete: ${left.join(', ')}`);
        } finally {
          resetting = false;
        }
        void opts.supervisor.restart();
        if (left.length > 0) throw new HttpError(500, `Not everything could be deleted: ${left.join(', ')}. The rest is gone. Close anything that has those open, then reset again.`);
        return json(res, 200, { ok: true });
      }

      case '/api/settings': {
        const current = loadSettings(opts.paths);
        const notes: string[] = [];
        const discord = typeof body.discordToken === 'string' ? normalizeToken(body.discordToken) : '';
        if (!discord) throw new HttpError(400, 'Paste the bot token to save.');

        const problem = discordTokenProblem(discord);
        if (problem) throw new HttpError(400, problem);
        const check = await checkDiscordToken(discord, fetchFn);
        if (check.status === 'rejected') throw new HttpError(400, check.message);
        if (check.status === 'unknown') notes.push(check.message);
        current.discordToken = discord;

        stillWanted();
        saveSettings(opts.paths, current);
        void opts.supervisor.restart();
        return json(res, 200, { ok: true, notes });
      }

      // Look on GitHub for a newer version right now.
      case '/api/update/check':
        return json(res, 200, await opts.updates.check());

      // Switch the daily automatic check on or off.
      case '/api/update/auto': {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Say whether to check automatically.');
        const current = loadSettings(opts.paths);
        current.checkForUpdates = body.enabled;
        saveSettings(opts.paths, current);
        return json(res, 200, opts.updates.status());
      }

      // Switch the daily backup of the database on or off.
      case '/api/backup/auto': {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Say whether to back up every day.');
        if (!opts.backups) throw new HttpError(404, 'This copy of the app makes no backups.');
        const current = loadSettings(opts.paths);
        if (body.enabled) delete current.dailyBackup;
        else current.dailyBackup = false;
        saveSettings(opts.paths, current);
        if (body.enabled) opts.backups.check(); // a copy that is due is made at once
        return json(res, 200, opts.backups.status());
      }

      // Switch Doris on or off. It works at once: the bot asks each time she would post.
      case '/api/doris': {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Say whether Doris is on.');
        const current = loadSettings(opts.paths);
        if (body.enabled) delete current.doris;
        else current.doris = false;
        saveSettings(opts.paths, current);
        return json(res, 200, dorisView());
      }

      // Switch any of the three preflight checks on or off; only the ones named in the body change. Works at once: the bot asks
      // live each time it would check (preflightCheck.ts's preflightStatus, departureWarnings.ts, airframeMonitor.ts).
      case '/api/preflight': {
        for (const key of ['radar', 'locked', 'manifest']) {
          const v = body[key];
          if (v !== undefined && typeof v !== 'boolean') throw new HttpError(400, `Say whether the ${key} check is on.`);
        }
        const current = loadSettings(opts.paths);
        const { radar, locked, manifest } = body as { radar?: boolean; locked?: boolean; manifest?: boolean };
        if (radar !== undefined) { if (radar) delete current.preflightRadar; else current.preflightRadar = false; }
        if (locked !== undefined) { if (locked) delete current.preflightLocked; else current.preflightLocked = false; }
        if (manifest !== undefined) { if (manifest) delete current.preflightManifest; else current.preflightManifest = false; }
        saveSettings(opts.paths, current);
        return json(res, 200, { radar: current.preflightRadar !== false, locked: current.preflightLocked !== false, manifest: current.preflightManifest !== false });
      }

      // Switch the early/late landing-time advisory on or off. Works at once: the bot asks live each poll (flightAdvisor.ts).
      case '/api/flight-advisory': {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Say whether the early/late landing advisory is on.');
        const current = loadSettings(opts.paths);
        if (body.enabled) delete current.flightAdvisory;
        else current.flightAdvisory = false;
        saveSettings(opts.paths, current);
        return json(res, 200, { on: current.flightAdvisory !== false });
      }

      // Switch the auto-manifest feature on or off (services/airframeMonitor.ts's tryAutoAssignManifest). Off by default,
      // unlike the other toggles here: this is the one that writes to Aeroconomy's own records rather than only reading
      // them. Works at once: the bot asks live each time it would try (airframeMonitor.ts's autoManifestEnabled).
      case '/api/auto-manifest': {
        if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'Say whether auto-manifest is on.');
        const current = loadSettings(opts.paths);
        if (body.enabled) current.autoManifest = true;
        else delete current.autoManifest;
        saveSettings(opts.paths, current);
        return json(res, 200, { on: current.autoManifest === true });
      }

      case '/api/google-key': {
        if (typeof body.json !== 'string' || body.json.length === 0) throw new HttpError(400, 'Choose the key file you downloaded from Google Cloud.');
        try {
          const info = saveGoogleKey(opts.paths, body.json);
          void opts.supervisor.restart();
          return json(res, 200, { ok: true, email: info.email });
        } catch (e) {
          throw new HttpError(400, e instanceof Error ? e.message : 'That is not a usable key.');
        }
      }

      case '/api/google-key/remove':
        removeGoogleKey(opts.paths);
        void opts.supervisor.restart();
        return json(res, 200, { ok: true });

      // The optional FsHub token: checked with FsHub, then kept, and never sent back to the page.
      case '/api/fshub': {
        const token = typeof body.token === 'string' ? normalizeFsHubToken(body.token) : '';
        const problem = fshubTokenProblem(token);
        if (problem) throw new HttpError(400, problem);
        const check = await checkFsHubToken(token, fetchFn);
        if (check.status === 'rejected') throw new HttpError(400, check.message);
        stillWanted();
        const current = loadSettings(opts.paths);
        current.fshubAccessToken = token;
        saveSettings(opts.paths, current);
        void opts.supervisor.restart();
        return json(res, 200, { ok: true, name: check.status === 'ok' ? (check.name ?? null) : null, notes: check.status === 'unknown' ? [check.message] : [] });
      }

      case '/api/fshub/remove': {
        const current = loadSettings(opts.paths);
        current.fshubAccessToken = '';
        saveSettings(opts.paths, current);
        void opts.supervisor.restart();
        return json(res, 200, { ok: true });
      }

      // Optional Twitch chat. Step one of connecting: Twitch gives a short code, which the host types at Twitch's own page.
      case '/api/twitch/connect': {
        const clientId = clientIdForTwitch();
        if (!clientId) throw new HttpError(400, "This copy of the app has no Twitch application ID yet. Paste one under 'Advanced' below.");
        try {
          const device = await startDeviceFlow(clientId, CHAT_SCOPES, fetchFn);
          pending = { device, clientId, expiresAt: Date.now() + device.expiresInSec * 1000, lastPoll: 0 };
          return json(res, 200, { userCode: device.userCode, verificationUri: device.verificationUri, expiresInSec: device.expiresInSec, intervalSec: device.intervalSec });
        } catch (e) {
          throw new HttpError(400, e instanceof TwitchAuthError ? e.message : 'Could not start the Twitch sign-in.');
        }
      }

      // Step two, asked every few seconds by the page: has the host approved it yet?
      case '/api/twitch/poll': {
        const p = pending;
        if (!p) throw new HttpError(400, 'Start by pressing Connect to Twitch.');
        if (Date.now() >= p.expiresAt) {
          pending = null;
          throw new HttpError(400, 'That code ran out. Press Connect to Twitch to get a new one.');
        }
        if (Date.now() - p.lastPoll < p.device.intervalSec * 1000) return json(res, 200, { status: 'pending' });
        p.lastPoll = Date.now();
        try {
          const set = await pollDeviceFlow(p.clientId, CHAT_SCOPES, p.device.deviceCode, fetchFn);
          if (set === null) return json(res, 200, { status: 'pending' });
          const who = await validateToken(set.accessToken, fetchFn);
          if (!who) throw new TwitchAuthError('invalid', "Twitch didn't accept the new sign-in. Try again.");
          stillWanted();
          writeTokens(opts.paths.twitchTokens, {
            clientId: p.clientId,
            accessToken: set.accessToken,
            refreshToken: set.refreshToken,
            expiresAt: Date.now() + set.expiresInSec * 1000,
            userId: who.userId,
            login: who.login,
            scopes: set.scopes.length > 0 ? set.scopes : who.scopes,
          });
          pending = null;
          opts.log.info(`Twitch account connected (${who.login})`);
          void opts.supervisor.restart();
          return json(res, 200, { status: 'connected', login: who.login });
        } catch (e) {
          if (e instanceof HttpError) throw e;
          if (e instanceof TwitchAuthError && e.kind === 'unavailable') return json(res, 200, { status: 'pending', note: e.message });
          pending = null;
          throw new HttpError(400, e instanceof TwitchAuthError ? e.message : 'The Twitch sign-in failed.');
        }
      }

      case '/api/twitch/settings': {
        const current = loadSettings(opts.paths);
        const before = current.twitch ?? { channel: '', commands: true, banter: true };
        const channelRaw = typeof body.channel === 'string' ? body.channel.trim() : null;
        let channel = before.channel;
        if (channelRaw !== null) {
          if (channelRaw === '') channel = '';
          else {
            const c = normalizeChannel(channelRaw);
            if (c === null) throw new HttpError(400, "That doesn't look like a Twitch channel name (letters, digits and underscores, 3 to 25 long).");
            channel = c;
          }
        }
        const next: NonNullable<typeof current.twitch> = {
          channel,
          commands: typeof body.commands === 'boolean' ? body.commands : before.commands,
          banter: typeof body.banter === 'boolean' ? body.banter : before.banter,
        };
        if ('pilotId' in body) {
          const raw = body.pilotId;
          if (raw !== null && raw !== '' && raw !== undefined) {
            const n = Number(raw);
            if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, "The FsHub pilot number is the number in the address of the streamer's FsHub profile.");
            next.pilotId = n;
          }
        } else if ('pilotId' in before && before.pilotId !== undefined) next.pilotId = before.pilotId;
        if ('clientId' in body) {
          const raw = typeof body.clientId === 'string' ? body.clientId.trim() : '';
          if (raw !== '') {
            if (!validClientId(raw)) throw new HttpError(400, "That doesn't look like a Twitch Client ID (letters and digits, about 30 long).");
            next.clientId = raw;
          }
        } else if ('clientId' in before && before.clientId) next.clientId = before.clientId;
        if (next.channel === '' && !next.clientId) delete current.twitch;
        else current.twitch = next;
        saveSettings(opts.paths, current);
        void opts.supervisor.restart();
        return json(res, 200, { ok: true, ...twitchView() });
      }

      case '/api/twitch/disconnect': {
        const tokens = readTokens(opts.paths.twitchTokens);
        if (tokens) await revokeToken(tokens.clientId, tokens.accessToken, fetchFn);
        removeTokens(opts.paths.twitchTokens);
        rmSync(opts.paths.twitchStatus, { force: true });
        pending = null;
        opts.log.info('Twitch account disconnected');
        void opts.supervisor.restart();
        return json(res, 200, { ok: true });
      }

      // Landing safety pay for one airline: on or off, what a pilot loses of the minimum, the shares, deductions in the sheet, whether landings at an airport a flight diverted to count, and the airline's default limits.
      case '/api/airline/safety': {
        const patch: SafetyPatch = {};
        for (const k of ['on', 'deductions', 'divertLandings'] as const) if (k in body) patch[k] = body[k] as boolean;
        for (const k of ['payShare', 'payMinimum', 'lossTier1', 'lossTier2', 'shareTier1', 'shareTier2'] as const) if (k in body) patch[k] = body[k] as number;
        if ('defaults' in body) {
          const d = body.defaults as Record<string, unknown> | null;
          if (!d || typeof d !== 'object' || typeof d.warn !== 'number' || typeof d.tier1 !== 'number' || typeof d.tier2 !== 'number') throw new HttpError(400, 'Give the default limits as three numbers: warning, Tier 1 and Tier 2.');
          patch.defaults = { warn: d.warn, tier1: d.tier1, tier2: d.tier2 };
        }
        return json(res, 200, await asHttp(async () => settingsOf().setSafety(panelOf(body.panel), patch)));
      }

      // The landing limits of some aircraft types: each with limits of its own, or null to put it back on the airline's default.
      case '/api/airline/limits': {
        if (!Array.isArray(body.changes)) throw new HttpError(400, 'Send the aircraft to change.');
        const changes: LimitsChange[] = [];
        for (const c of body.changes as unknown[]) {
          const item = c as { aircraft?: unknown; limits?: unknown } | null;
          if (!item || typeof item !== 'object' || typeof item.aircraft !== 'string') throw new HttpError(400, 'Each change needs an aircraft code.');
          if (item.limits === null) changes.push({ aircraft: item.aircraft, limits: null });
          else {
            const l = item.limits as Record<string, unknown> | undefined;
            if (!l || typeof l !== 'object' || typeof l.warn !== 'number' || typeof l.tier1 !== 'number' || typeof l.tier2 !== 'number') throw new HttpError(400, `The ${item.aircraft.slice(0, 8)} needs three limits: warning, Tier 1 and Tier 2.`);
            changes.push({ aircraft: item.aircraft, limits: { warn: l.warn, tier1: l.tier1, tier2: l.tier2 } });
          }
        }
        const done = await asHttp(async () => settingsOf().setLimits(panelOf(body.panel), changes));
        return json(res, 200, { ok: true, ...done });
      }

      // Run a `/setup` command from its tab, as the server's owner (or, with `status`, say how things stand). A refusal is an ordinary answer with `ok: false`.
      case '/api/setup/run': {
        if (typeof body.tab !== 'string' || typeof body.guild !== 'string' || !/^\d{15,22}$/.test(body.guild)) throw new HttpError(400, 'Choose a tab and a server.');
        const values = body.values;
        if (values !== undefined && (values === null || typeof values !== 'object' || Array.isArray(values))) throw new HttpError(400, 'What was typed in the form is not valid.');
        const panel = body.panel === undefined || body.panel === null ? null : Number(body.panel);
        if (panel !== null && (!Number.isSafeInteger(panel) || panel < 1)) throw new HttpError(400, 'Choose an airline.');
        const result = await setupOf().run({ tab: body.tab, guild: body.guild, panel, values: (values ?? {}) as Record<string, unknown>, status: body.status === true });
        // A panel made or removed changes what the task menus say.
        if (result.ok && body.status !== true && (body.tab === 'panel-add' || body.tab === 'panel-remove')) await opts.supervisor.roles()?.refreshMenus();
        if (!result.ok || body.status !== true) opts.log.info(`Settings page: ${body.tab}${result.ok ? '' : ' (refused)'}`);
        return json(res, 200, result);
      }

      case '/api/roles/save': {
        const guild = guildOf(body.guild);
        const roleId = body.roleId === null ? null : typeof body.roleId === 'string' && /^\d{15,22}$/.test(body.roleId) ? body.roleId : undefined;
        if (roleId === undefined) throw new HttpError(400, 'Choose a Discord role first.');
        if (typeof body.channelId !== 'string') throw new HttpError(400, 'Choose a channel.');
        const panelIds = Array.isArray(body.panelIds) ? body.panelIds.filter((x): x is number => Number.isSafeInteger(x)) : [];
        const tasks = Array.isArray(body.tasks) ? body.tasks.filter((x): x is string => typeof x === 'string') : [];
        const channelId = body.channelId;
        const saved = await asHttp(() => rolesOf().save({ guild, roleId, channelId, panelIds, tasks }));
        opts.log.info(`Settings page: who can do what was changed (${saved.entry.owner ? 'owner and admins' : 'a role'}, ${saved.entry.tasks.length} task(s))`);
        return json(res, 200, saved);
      }
      case '/api/roles/remove': {
        const guild = guildOf(body.guild);
        const id = Number(body.id);
        if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'Choose a role.');
        await asHttp(() => rolesOf().remove(guild, id));
        opts.log.info('Settings page: a role was removed from who can do what');
        return json(res, 200, { ok: true });
      }

      // What the Operations Update shows and where, for one airline.
      case '/api/operations/save': {
        const places = body.places;
        if (!places || typeof places !== 'object' || Array.isArray(places)) throw new HttpError(400, 'Say where each part goes.');
        const panel = panelOf(body.panel);
        const request = { panel, mainChannelId: channelChoice(body.mainChannelId), managersChannelId: channelChoice(body.managersChannelId), places: places as Record<string, unknown> };
        const saved = await asHttp(() => opsOf().save(request));
        opts.log.info(`Settings page: the Operations Update of ${saved.view.airline} was changed`);
        return json(res, 200, saved);
      }

      // What the Fleet Update shows and where, for one airline.
      case '/api/fleetupdate/save': {
        const shown = body.shown;
        if (!Array.isArray(shown)) throw new HttpError(400, 'Say what it shows.');
        const panel = panelOf(body.panel);
        const request = { panel, channelId: channelChoice(body.channelId), shown: shown as unknown[] };
        const saved = await asHttp(() => fleetOf().save(request));
        opts.log.info(`Settings page: the Fleet Update of ${saved.view.airline} was changed`);
        return json(res, 200, saved);
      }

      case '/api/diagnostics/send': {
        if (body.confirm !== true) throw new HttpError(400, 'Nothing was sent: the confirmation is missing. Use the Send diagnostics button.');
        const guild = guildOf(body.guild);
        const result = await asHttp(() => diagnosticsOf().send(guild, dayOfLog()));
        opts.log.info(`Settings page: diagnostics ${result.ok ? 'sent' : `not sent (${result.message})`}`);
        return json(res, 200, result);
      }

      case '/api/restart':
        void opts.supervisor.restart();
        return json(res, 200, { ok: true });

      case '/api/quit':
        json(res, 200, { ok: true });
        setImmediate(opts.onQuit);
        return;

      default:
        throw new HttpError(404, 'Not found.');
    }
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e instanceof HttpError) return json(res, e.status, { error: e.message });
      opts.log.error('Setup page request failed', e);
      return json(res, 500, { error: 'Something went wrong. See the log.' });
    });
  });

  const listen = (p: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(p, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  try {
    await listen(opts.port ?? 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    await listen(0);
  }
  port = (server.address() as AddressInfo).port;

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

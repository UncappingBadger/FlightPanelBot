import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { arch, release } from 'node:os';
import { DEBUG_BUILD } from '../util/debugBuild.js';
import { ACCESS_LOCK, Gate, keepLine, readPassword } from './access.js';
import { DailyBackups } from './backups.js';
import { createFileLogger } from './fileLogger.js';
import { DEFAULT_PORT, appHome, hostPaths } from './paths.js';
import { forgetLegacySettings, loadSettings } from './settings.js';
import { writeStatus, type HostState } from './status.js';
import { Supervisor } from './supervisor.js';
import { UpdateChecker } from './updates.js';
import { startWebServer } from './web.js';

/**
 * Entry point of the packaged Windows app. The tray launcher runs this with the bundled Node. It keeps
 * the bot running for the host, serves the local setup page, and writes `status.json` so the tray
 * icon can show what is happening and open the setup page.
 */
async function main(): Promise<void> {
  // A protected build: the password the launcher kept from last time, which it writes here first thing (empty if it has none).
  const remembered = ACCESS_LOCK ? await readPassword(process.stdin) : '';

  const paths = hostPaths(appHome());
  mkdirSync(paths.home, { recursive: true });
  const version = process.env.FPB_VERSION ?? 'dev';

  const scrubbed = forgetLegacySettings(paths);
  // The debug build always logs everything, to its own file, and keeps more of it before rolling over.
  const logger = createFileLogger({ file: paths.logFile, level: DEBUG_BUILD ? 'debug' : loadSettings(paths).logLevel, ...(DEBUG_BUILD ? { maxBytes: 10_000_000, keep: 5, recent: 1000 } : {}) });
  const log = logger.log;
  log.info(`Kevin - Virtual Airline Scheduler ${version} starting (data in ${paths.home})`);
  if (DEBUG_BUILD) {
    log.info(`[dbg] DEBUG BUILD: a diagnostic build, not a release. Everything is written to ${paths.logFile}; the normal bot.log is not touched. Node ${process.version}, Windows ${release()} ${arch()}, pid ${process.pid}.`);
    log.info('[dbg] This log holds Discord user and server IDs, flight codes and the pilot names in the airline sheet. It holds no bot token, no Google key and no FsHub token.');
  }
  if (scrubbed) log.info('Removed a FsHub token left in the settings by an older version; it is not used any more.');

  const key = randomBytes(18).toString('base64url');
  let port: number | null = null;

  // The status file is what the tray icon reads: the bot's state, how to reach the setup page, and whether a newer version exists.
  let again: NodeJS.Timeout | null = null;
  let failures = 0;
  const publish = (state: HostState) => {
    try {
      writeStatus(paths, { ...state, pid: process.pid, port, key: port === null ? null : key, update: updates.status() });
      failures = 0;
    } catch (e) {
      // The bot carries on. But the tray would keep showing what it last read ("Starting…" while the bot is online), so it is written again
      // shortly, less and less often if it keeps failing.
      if (failures++ === 0) log.warn('Could not write the status file; trying again shortly', e);
      again ??= setTimeout(() => {
        again = null;
        publish(supervisor.state());
      }, Math.min(60_000, 500 * 2 ** Math.min(failures, 8)));
      again.unref?.();
    }
  };

  // Once a day (and from the setup page's button) look on GitHub for a newer release and say so; nothing is downloaded.
  const updates = new UpdateChecker({
    version,
    statePath: paths.updateState,
    autoEnabled: () => (DEBUG_BUILD ? false : loadSettings(paths).checkForUpdates), // a diagnostic build never announces releases
    onChange: () => publish(supervisor.state()),
    logger: log,
  });

  const supervisor = new Supervisor({ paths, log, version, onState: publish });

  // A copy of the database once a day, unless the owner switched it off. The host makes it, not the bot, so it goes on while the bot is offline.
  const backups = new DailyBackups({ database: paths.database, folder: join(paths.dataDir, 'backups', 'daily'), enabled: () => loadSettings(paths).dailyBackup !== false, logger: log });

  let quitting = false;
  const quit = (reason: string) => {
    if (quitting) return;
    quitting = true;
    log.info(`Shutting down (${reason})`);
    // Give the bot a few seconds to disconnect cleanly, then go regardless.
    const hardStop = setTimeout(() => process.exit(0), 8_000);
    hardStop.unref();
    updates.stop();
    backups.stop();
    void supervisor.stop().finally(() => process.exit(0));
  };

  const parent = Number(process.env.FPB_PARENT_PID) || 0;

  // Nothing runs until the password is in: not the bot, not the update check, not the backups. The setup page shows only the screen that asks for it.
  const begin = () => {
    updates.start();
    backups.start();
    return supervisor.start();
  };
  const gate = new Gate(ACCESS_LOCK, (password) => {
    // Only one typed on the page is handed to the launcher to keep. One it sent itself is not: after "Reset everything" that would save it again.
    // (Without a launcher there is nobody to keep it, and it is not printed.)
    if (parent > 0 && password !== remembered) process.stdout.write(keepLine(password));
    void begin();
  });

  const web = await startWebServer({ supervisor, updates, backups, paths, log, version, key, gate, port: Number(process.env.FPB_PORT) || DEFAULT_PORT, tail: logger.tail, clearLog: logger.clear, onQuit: () => quit('asked to quit') });
  port = web.port;
  log.info(`Setup page on port ${port}`);

  // If the tray launcher disappears (it crashed, or was killed), don't be left running unseen.
  if (parent > 0) {
    setInterval(() => {
      try {
        process.kill(parent, 0);
      } catch {
        quit('the tray launcher is gone');
      }
    }, 5_000).unref();
  }

  process.on('SIGINT', () => quit('SIGINT'));
  process.on('SIGTERM', () => quit('SIGTERM'));
  process.on('unhandledRejection', (e) => log.error('Unhandled promise rejection', e));
  process.on('uncaughtException', (e) => {
    log.error('Unexpected error; stopping so the launcher can start me again', e);
    process.exit(1);
  });

  if (!gate.locked) await begin();
  else if (!(await gate.enter(remembered))) {
    log.info('Waiting for the password to be entered on the setup page');
    supervisor.waitForPassword();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});

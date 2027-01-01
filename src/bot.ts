import { dirname, join } from 'node:path';
import { ActivityType, Client, Events, GatewayIntentBits, Partials, RESTEvents, Routes } from 'discord.js';
import { AeroDaqClient } from './aerodaq/client.js';
import { MetarClient } from './metar/client.js';
import { SimbriefClient } from './simbrief/client.js';
import type { Config } from './config.js';
import { openDatabase } from './db/db.js';
import { Store, type Panel } from './db/store.js';
import { watchClock } from './discord/clockWatch.js';
import { commandsFingerprint, forgetGuildCommands, registerGuildCommands, type CommandRegistration } from './discord/commandRegistration.js';
import { commands } from './discord/commands/index.js';
import type { BotContext } from './discord/context.js';
import { Notifier } from './discord/notifier.js';
import { MarketService } from './discord/market.js';
import { PanelService } from './discord/panel.js';
import { AeroAirportClient } from './aeroconomy/airports.js';
import { HubBoardService } from './discord/hubsBoard.js';
import { WeatherBoardService } from './discord/weatherBoard.js';
import { EconomyService } from './services/economy.js';
import { AeroconomyBankingClient } from './aeroconomy/banking.js';
import { BankingService } from './services/banking.js';
import { FlightMonitors } from './services/flightMonitor.js';
import { SecretBox } from './services/secretBox.js';
import { PayrollDaily, tellPayers } from './discord/payrollUi.js';
import { PAYROLL_OFF_FLAG, payrollEnabled } from './features.js';
import { registerInteractionRouter } from './discord/router.js';
import { SecondCopyWatch } from './discord/secondCopy.js';
import { DEMO } from './discord/ui.js';
import { loadServiceAccount, tokenProvider } from './google/serviceAccount.js';
import { SheetsApi } from './google/sheetsApi.js';
import { DemoJobSource } from './jobs/demo.js';
import { sourceSelector } from './jobs/sheet.js';
import { FsHubClient } from './fshub/client.js';
import { LiveFeed } from './fshub/liveFeed.js';
import { TwitchBridge } from './twitch/bridge.js';
import { AirportDirectory } from './services/airports.js';
import { DistanceFiller } from './services/distanceFill.js';
import { FlightNumberFiller } from './services/flightNumberFill.js';
import { AutoCompleter } from './services/autoComplete.js';
import { DailyNote } from './services/dailyNote.js';
import { Doris } from './services/doris.js';
import { statusFor } from './services/botStatus.js';
import { OperationsUpdate } from './services/operationsUpdate.js';
import { FerryDesk } from './discord/ferryUi.js';
import { FerryService } from './services/ferry.js';
import { fshubFlightFacts } from './services/fshubDistances.js';
import { WindowCheck } from './services/windowCheck.js';
import { DepartureWarnings } from './services/departureWarnings.js';
import { JobEvents } from './services/events.js';
import { FlightTimes } from './services/flightTime.js';
import { FsHubSync } from './services/fshubSync.js';
import { HardLandings } from './services/hardLanding.js';
import { LandingCheck } from './services/landingCheck.js';
import { HARD_LANDINGS_CSV, managerRoles, managersLookup, tellDoubts } from './services/safetyReport.js';
import { JobService } from './services/jobs.js';
import { AeroconomyAccountClient } from './aeroconomy/account.js';
import { AeroconomyClient } from './aeroconomy/client.js';
import { AirlineProfits } from './services/airlineProfits.js';
import { AirlineSettings } from './services/airlineSettings.js';
import { ManagerMenus } from './discord/manager/menu.js';
import { RoleConsole } from './discord/roleConsole.js';
import { OpsConsole } from './discord/opsConsole.js';
import { FleetConsole } from './discord/fleetConsole.js';
import { FleetUpdate } from './services/fleetUpdate.js';
import { SetupConsole } from './discord/setupConsole.js';
import { DiagnosticsConsole } from './discord/diagnosticsConsole.js';
import { BUILT_IN_DIAGNOSTICS_USER } from './util/builtInNote.js';
import { AeroconomyGateway, NotConnectedGateway } from './services/payGateway.js';
import { AeroconomyPaymentsClient } from './aeroconomy/payments.js';
import { AeroconomyManifestClient } from './aeroconomy/manifestAssign.js';
import { Payroll } from './services/payrollService.js';
import { AeroNumbers } from './services/aeroNumbers.js';
import { HealthLog } from './services/health.js';
import { runBit } from './services/bitTest.js';
import { HourlySlot } from './services/hourlySlot.js';
import { FlightEtas } from './services/flightEtas.js';
import { FlightAdvisor } from './services/flightAdvisor.js';
import { AirframeMonitor } from './services/airframeMonitor.js';
import { LiveTracker } from './services/liveTracker.js';
import { DEBUG_SHEET_INTERVAL_MS, SourceRefresher } from './services/refresh.js';
import { ReminderService } from './services/reminders.js';
import { CoverService } from './services/cover.js';
import { tellCoverTeam } from './discord/coverNotice.js';
import { postServiceNotice, removeServiceNotice, serviceChannels } from './discord/serviceNotice.js';
import { askManagers, canAskManagers } from './discord/opsReferral.js';
import { ServiceWatch } from './services/serviceWatch.js';
import { sendSimbriefReminders } from './services/simbriefReminder.js';
import { ManagerNoticeCleanup, rememberNotice } from './discord/managerNotices.js';
import { taskChannels } from './discord/taskChannels.js';
import { ACK_LOG_NAME, AckLog } from './services/ackLog.js';
import { Scheduler } from './services/scheduler.js';
import { SheetWriteBack } from './services/writeback.js';
import { SheetRetries } from './services/sheetRetries.js';
import { BackupSheetCheck, backupSheetCleaner } from './services/backupSheet.js';
import { DEBUG_BUILD, dbg } from './util/debugBuild.js';
import { LocalSheet, localSheetFetch } from './google/localSheet.js';
import { createLogger, type Logger } from './util/log.js';
import { TEST_BUILD, TIME_SCALE, appNow } from './util/clock.js';
import { PerfMonitor, fileMb } from './testbuild/perfMonitor.js';
import { TEST_SHEET_ID, TEST_SHEET_URL, TestSheetFeeder } from './testbuild/testSheet.js';

/** A Discord server the bot is in. */
export interface ServerInfo {
  id: string;
  name: string;
  /** Whether the bot's slash commands are set up there. */
  commands: CommandRegistration | 'pending';
}

export interface StartOptions {
  log?: Logger;
  /**
   * Give every server the bot is in (and each one it joins later) its slash commands, so nobody has
   * to run a separate script. Off for development, which registers them with `npm run deploy-commands`.
   */
  registerCommands?: boolean;
  /** Called whenever the list of servers, or what we know about them, changes. */
  onServers?: (servers: ServerInfo[]) => void;
  /** Called when what `warning()` answers has changed. */
  onWarning?: () => void;
  /** Whether Doris is switched on, asked each time she would post. Absent: she is on. */
  dorisOn?: () => boolean;
  /** Whether each of the three preflight checks (services/preflightCheck.ts) is switched on, asked live so a flip on the
   *  Preflight options page takes effect without a restart. Absent, or returning anything but `false`: it is on. */
  preflightRadarOn?: () => boolean;
  preflightLockedOn?: () => boolean;
  preflightManifestOn?: () => boolean;
  /** Whether the early/late landing-time advisory (services/flightAdvisor.ts) is switched on, same idiom. Absent, or
   *  returning anything but `false`: it is on. */
  flightAdvisoryOn?: () => boolean;
  /** Whether the auto-manifest feature (services/airframeMonitor.ts's `tryAutoAssignManifest`) is switched on, same idiom
   *  but inverted: absent, or returning anything but `true`, means off - it defaults off, unlike the others above. */
  autoManifestOn?: () => boolean;
  /** How long to wait for Discord to finish connecting after logging in. */
  readyTimeoutMs?: number;
}

export interface BotHandle {
  /** The bot's name as Discord shows it, e.g. `Flight Panel#1234`. */
  readonly userTag: string;
  readonly userId: string;
  servers(): ServerInfo[];
  /** The channel Doris posts in and whether the bot may write there; null when she has none in any server this bot is in. */
  dorisChannel?(): { name: string; canPost: boolean } | null;
  /** Something the owner should know while the bot runs, or null. */
  warning?(): string | null;
  /** What the host's settings page can change about each airline (landing safety pay and its limits), working on the bot's own database. */
  readonly settings: AirlineSettings;
  /** What the host's settings page runs the `/setup` commands with: one tab for each, acting as the server's owner. */
  readonly setup: SetupConsole;
  /** What the settings page's "Who can do what" section reads and saves with. */
  readonly roles: RoleConsole;
  /** What the settings page's "Operations Update" section reads and saves with. */
  readonly operations: OpsConsole;
  /** What the settings page's "Fleet Update" section reads and saves with. */
  readonly fleetUpdate: FleetConsole;
  /** What the settings page's "Send diagnostics" button reads and sends with. */
  readonly diagnostics: DiagnosticsConsole;
  /** What the settings page's Status tab reads for each scheduled check's and each outside connection's last outcome. */
  readonly health: HealthLog;
  /** Every followed airline still waiting on its first full manifest-cache read (services/airframeMonitor.ts), for the Status
   *  tab's warm-up timer on the airframe/manifest safety net row. Empty once everything is warm. */
  airframeWarmup?(): Array<{ airline: string; elapsedMs: number }>;
  /** Stop cleanly: no more background work, disconnect from Discord, close the database. */
  stop(): Promise<void>;
}

/**
 * Start the bot and resolve once it is connected to Discord. Rejects, having cleaned up, if the login
 * fails (for example a wrong token). Nothing here touches `process`, so a host app can start and stop it.
 */
export async function startBot(config: Config, opts: StartOptions = {}): Promise<BotHandle> {
  const log = opts.log ?? createLogger(config.logLevel);
  if (TEST_BUILD) {
    // The test build asks nobody but Discord for anything: no Google, FsHub, Aeroconomy account, Twitch or daily note, whatever the settings say.
    config = { ...config, fshubToken: undefined, googleServiceAccountFile: undefined, twitch: undefined, dailyNote: undefined, doris: undefined };
    log.warn(`TEST BUILD: the bot's clock runs ${TIME_SCALE} times faster (a day is ${(24 * 60 / TIME_SCALE).toFixed(1)} minutes, an hour ${(3600 / TIME_SCALE).toFixed(1)} seconds), every sheet is a made-up one in a local file (Google is never asked), and FsHub, Aeroconomy accounts, Twitch and the daily note are off. Link the made-up sheet with /setup sheet link:${TEST_SHEET_URL} (any sheet link gets made-up flights).`);
  }

  // The diagnostic build keeps its sheets in local files here, and never writes to Google.
  const debugSheets = join(dirname(config.databasePath), 'debug-sheets');
  // The test build's made-up schedules, and what keeps them changing while it runs (see src/testbuild).
  const feeder = TEST_BUILD ? new TestSheetFeeder(debugSheets, appNow, { logger: log }) : null;
  const store = new Store(openDatabase(config.databasePath));
  if (DEBUG_BUILD) store.enableAudit(log); // every reservation row that appears, changes or goes is logged, with who did it
  const events = new JobEvents(log);
  const jobs = new JobService(store, events, { logger: log });

  // Aeroconomy publishes no job API, so a panel's flights come from the schedule sheet an admin links
  // with `/setup sheet` (re-read every hour), or from admin file imports. Demo mode also has a
  // fictional source for panels with neither.
  // All the hourly checks (the schedule sheets, the FsHub rosters, completing flown flights, and the six-hourly read of Aeroconomy) happen
  // together, at one fixed minute of each hour that is picked for this install the first time it runs, instead of each an hour after its own last run.
  const slot = HourlySlot.forInstall(store);
  log.info(`The hourly checks run together at ${String(slot.minute).padStart(2, '0')} minutes past each hour (UTC)`);
  if (DEBUG_BUILD && !TEST_BUILD) dbg(log, `DEBUG BUILD: a linked sheet is read every ${DEBUG_SHEET_INTERVAL_MS / 60_000} minutes (within a minute after that: the scheduler ticks once a minute), not once an hour, so the Distance fill can be watched; the other hourly checks are unchanged`);
  const demoSource = new DemoJobSource();
  // Every scheduled check's last run, and every outside connection's last try, for the settings page's Status tab. Kept only in memory.
  const health = new HealthLog();
  // A flight whose row has no flight number can take Aeroconomy's own number for it (read from Aeroconomy's public contracts, no account
  // needed), for a panel that has it switched on (`/setup flight-numbers`) and is linked to its airline's FsHub number. The numbers are
  // read slowly in the background, and applied by the same refresh that reads the sheet.
  const aeroPublic = new AeroconomyClient({ logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}`, onResult: (ok, detail) => health.mark('conn-aeroconomy', ok, detail) });
  const aeroNumbers = new AeroNumbers({
    store,
    client: aeroPublic,
    apply: async (panel) => {
      if (refresher.hasSource(panel)) await refresher.refresh(panel);
    },
    logger: log,
    slot,
  });
  // A schedule sheet with a Distance column gets the distance of each flight filled in as the schedule is read (set up once the sheet
  // write-back and the airport positions exist, below).
  let distances: DistanceFiller | null = null;
  // The same sheet's empty Flight Number cells get the flights' numbers written in, once the numbers are read (set up with the write-back, below).
  let flightNumbers: FlightNumberFiller | null = null;
  // And a row whose landing window is not Aeroconomy's is reported to the managers (set up below, once they can be messaged).
  let windows: WindowCheck | null = null;
  const refresher: SourceRefresher = new SourceRefresher(store, jobs, sourceSelector({ fallback: DEMO ? demoSource : null, ...(DEBUG_BUILD ? { fetchFn: localSheetFetch(debugSheets, fetch, log, feeder?.make) } : {}) }), log, appNow, (panel, list, fetched) => (distances ? distances.enrich(panel, aeroNumbers.enrich(panel, list), fetched) : aeroNumbers.enrich(panel, list)), slot, async (panel, fetched) => {
    await Promise.all([distances?.run(panel, fetched), flightNumbers?.run(panel, fetched), windows?.run(panel, fetched)]);
  });
  const panels = new PanelService(store, jobs, log);
  // AeroDAQ's in-game market and fuel prices: public and read-only. It is only asked when someone uses /fuel or a server has a market board.
  const aerodaq = new AeroDaqClient({ logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}` });
  const market = new MarketService(store, aerodaq, log);
  // VATSIM's public METAR service: only asked when someone sends the bot `metar <airport>` in a DM, and only ever sent the airport code.
  const metar = new MetarClient({ logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}` });
  const simbrief = new SimbriefClient({ logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}` });
  // A server's weather board (`/setup weather`) asks the same service, once every ten minutes, for the airports it shows.
  const weather = new WeatherBoardService(store, metar, log);
  // A flight with no pilot a day before it starts is announced in the panel's channel.
  const reminders = new ReminderService(store, jobs, async (panel, due) => (await panels.remind(panel, due)) === 'sent', { logger: log });
  // A pilot who takes their name off a flight that is open to be flown: the airline's managers are told, at once, or when its backup pilot has had half an hour.
  const cover = new CoverService({ store, jobs, tell: async (panel, text, pingIds) => (await ctx.tellCover?.(panel, text, pingIds)) === true, logger: log });
  // Optional: with a FsHub token, typed pilot IDs are checked, and a panel linked to its airline's FsHub roster
  // learns who is who by itself. Nothing is asked of FsHub without one.
  const fshub = config.fshubToken ? new FsHubClient({ token: config.fshubToken, logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}`, onResult: (ok, detail) => health.mark('conn-fshub', ok, detail) }) : null;
  // A pilot FsHub shows landing very hard gets a light-hearted message (they can switch it off). It only needs FsHub's flights, so it rides on that read.
  let notifier: Notifier | null = null;
  const managersOf = managersLookup(store, async (guildId, roleIds) => (await notifier?.managerIds(guildId, roleIds)) ?? []);
  // FsHub lists a pilot's own flights among the airline's: before anything is done about a landing, the callsign, the schedule and the
  // logbooks of the airline's aircraft say whether it was one of the airline's.
  const landingCheck = new LandingCheck(store, config.fshubToken ? async (panel) => (profits ? profits.companyFlights(panel) : null) : null, { logger: log });
  const hardLandings = new HardLandings(store, async (discordId, content) => (await notifier?.dm(discordId, content)) === true, {
    logger: log,
    landingCheck,
    managers: managersOf,
    nameOf: async (discordId) => (await notifier?.nameOf(discordId)) ?? null,
    // The CSV of penalty landings sits in the data folder, beside the database (none for an in-memory one, which is for tests and demos).
    csvFile: config.databasePath === ':memory:' ? null : join(dirname(config.databasePath), HARD_LANDINGS_CSV),
  });
  // Not waited for: looking at the logbooks takes a while, and a pilot who pressed Complete is waiting on this read.
  const fshubSync = fshub ? new FsHubSync(store, fshub, panels, { logger: log, completed: (panelId) => jobs.completed(panelId), onFlights: (panel, flights) => void hardLandings.check(panel, flights), slot }) : null;
  // Optional: with a Google service account, pilots' names and completions are written to a linked sheet.
  // Demo mode never writes to a real sheet unless asked to, since its pilots and flights are made up.
  let writeback: SheetWriteBack | null = null;
  // Gets a fresh Google access token, for the start-up test (services/bitTest.ts): null until a real Google key is in use.
  let googleToken: (() => Promise<string>) | null = null;
  // What the bot knows of a flight, so a write finds its row even when rows of one route and day have been re-ordered since the last read.
  const flightOf = (panelId: number, sourceKey: string) => store.flightHint(panelId, sourceKey);
  if (DEBUG_BUILD) {
    // The diagnostic build has no write access to anything of Google's: its sheet is a local file (see src/google/localSheet.ts).
    writeback = new SheetWriteBack(new LocalSheet(debugSheets, log), 'the local debug sheet', { logger: log, flightOf });
    log.info(`DEBUG BUILD: nothing is written to Google, and the Google key is not used. The schedule is read from, and written to, a local copy in ${debugSheets}`);
  } else if (config.googleServiceAccountFile) {
    if (DEMO && process.env.AEROBOT_DEMO_WRITEBACK !== '1') {
      log.info('Demo mode: not writing to Google Sheets (set AEROBOT_DEMO_WRITEBACK=1 to allow it, ideally against a copy of the sheet).');
    } else {
      const account = loadServiceAccount(config.googleServiceAccountFile);
      googleToken = tokenProvider(account);
      writeback = new SheetWriteBack(new SheetsApi(googleToken, fetch, Date.now, (ok, detail) => health.mark('conn-sheets', ok, detail)), account.email, { logger: log, flightOf });
      log.info(`Google Sheets write-back is available. Sheets must be shared with ${account.email} as an Editor.`);
    }
  }

  // A change a pilot or admin asked for that the sheet did not take is tried once more a few minutes later, and then a manager is asked.
  const sheetRetries = writeback
    ? new SheetRetries({ store, jobs, writeback, send: async (discordId, content) => (await notifier?.dm(discordId, content)) === true, managers: managersOf, logger: log })
    : null;
  if (writeback && sheetRetries) writeback.onUnsure = (panel, places) => sheetRetries.lookAt(panel, places);

  // With FsHub, flights it shows flown are completed by themselves once an hour (the pilot is told in a DM).
  const autoComplete = fshubSync
    ? new AutoCompleter({ store, jobs, sync: fshubSync, writeback, logger: log, slot, onCompleted: async (discordId, done) => void (await notifier?.autoCompleted(discordId, done)), onReplaced: async (done) => void (await notifier?.backupTookOver(done)) })
    : null;
  panels.fshubEnabled = fshub !== null;
  // A pilot is warned shortly before the latest take-off that still makes a flight's window. How long the flight takes comes from the
  // airline's own FsHub flights of the route when there are some, and from the distance between the airports (their positions read
  // from the public OurAirports list) otherwise.
  const airports = new AirportDirectory(store, { logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}` });
  // What each airport generates, from Aeroconomy's public airport pages (no token): every large and medium airport once a day while some server has
  // its hubs board on (`/setup hubs`), with the airline's own airports, aircraft and past flights looked over once a day for flags and route ideas.
  const userAgent = `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}`;
  const economy = new EconomyService({
    store,
    client: new AeroAirportClient({ logger: log, userAgent, gapMs: 3_000 }),
    near: new AeroAirportClient({ logger: log, userAgent, gapMs: 1_500 }),
    quick: new AeroAirportClient({ logger: log, userAgent, gapMs: 1_000 }),
    airports,
    publicClient: aeroPublic,
    profits: config.fshubToken ? { companyHistory: async (panel) => (profits ? profits.companyHistory(panel) : []) } : null,
    logger: log,
    now: appNow,
  });
  const hubBoards = new HubBoardService(store, economy, log);
  distances = new DistanceFiller({ writeback, airports, positions: (codes) => store.getAirportCoords(codes), getPanel: (id) => store.getPanel(id), logger: log });
  flightNumbers = new FlightNumberFiller({ writeback, numbers: aeroNumbers, store, send: async (discordId, content) => (await notifier?.dm(discordId, content)) === true, managers: managersOf, logger: log });
  windows = new WindowCheck({ store, numbers: aeroNumbers, send: async (discordId, content) => (await notifier?.dm(discordId, content)) === true, managers: managersOf, logger: log });
  // FsHub's public live feed (no token): who is flying now, so a warning skips a pilot already in the air, and a flight is looked for in
  // FsHub's own record the minute its pilot lands (it is only completed when FsHub shows it flown).
  const liveFeed = new LiveFeed({ logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}`, onResult: (ok, detail) => health.mark('conn-fshub-live', ok, detail) });
  const live = new LiveTracker({
    store,
    feed: liveFeed,
    complete: autoComplete ? (panel, scope) => autoComplete.runPanel(panel, scope) : null,
    logger: log,
  });
  // The same feed says when each of the airline's flights in the air is expected to land: on the flight's card, and for `/eta`.
  const etas = new FlightEtas({ store, feed: liveFeed, panels, logger: log });
  // Private messages a person asks for in a DM: `/monitor` (a flight about to land, and landed, from the same live feed) and `/banking` (money going into or out of
  // the Aeroconomy accounts they choose, read with their own token, which is kept sealed in a key file beside the database and deleted when they turn it off).
  const sendDm = async (discordId: string, content: string) => (await notifier?.dm(discordId, content)) === true;
  const monitors = new FlightMonitors({ store, feed: liveFeed, send: sendDm, logger: log });
  let box: SecretBox;
  try {
    box = config.databasePath === ':memory:' ? SecretBox.inMemory() : SecretBox.fromFile(join(dirname(config.databasePath), 'banking.key'));
  } catch (e) {
    // Without a key file that can be kept, tokens could not be opened after a restart: they are kept only while the program runs, and people are asked again.
    log.warn('Could not keep a key file for pilots\' Aeroconomy tokens; they will only be remembered until the bot restarts', e);
    box = SecretBox.inMemory();
  }
  const banking = new BankingService({ store, client: new AeroconomyBankingClient({ logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}` }), box, send: sendDm, logger: log });
  let twitch: TwitchBridge | null = null;
  panels.etas = etas;
  // The one write the auto-manifest feature makes (services/airframeMonitor.ts's tryAutoAssignManifest), with the host's own
  // FsHub token as the bearer Aeroconomy accepts - same token, same conditional-on-having-one pattern as aeroAccount below.
  // Built regardless of whether the feature is switched on (autoManifestOn, off by default): airframeMonitor.ts checks that
  // live on every attempt, the same way the other toggles here do.
  const aeroManifestWrite = config.fshubToken ? new AeroconomyManifestClient(config.fshubToken, { logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}` }) : null;
  // The airline's aircraft and their logbooks on Aeroconomy, read with the host's FsHub token, which Aeroconomy accepts too: when an admin asks
  // for a profit check or the fleet, and by itself to check whose flight a hard landing was (see landingCheck.ts), and for the auto-manifest
  // feature's own idle-aircraft pass below (airframeMonitor.ts's `checkIdleAircraft`). Reads only.
  const aeroAccount = config.fshubToken ? new AeroconomyAccountClient(config.fshubToken, { logger: log, userAgent: `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}` }) : null;
  const profits = aeroAccount
    ? new AirlineProfits({ store, account: aeroAccount, publicClient: aeroPublic, ...(fshub ? { fshub } : {}), onHeld: (panel, held) => tellDoubts({ store, send: async (discordId, content) => (await notifier?.dm(discordId, content)) === true, managers: managersOf, now: appNow, log }, panel, held), logger: log })
    : null;
  // 1.0's airframe/manifest safety net, still being checked against real flights: see services/airframeMonitor.ts.
  const airframe = new AirframeMonitor({
    store,
    feed: liveFeed,
    aero: aeroPublic,
    ...(aeroManifestWrite ? { aeroWrite: aeroManifestWrite } : {}),
    ...(profits ? { fleet: (panel: Panel) => profits.fleetCondition(panel) } : {}),
    send: sendDm,
    logger: log,
    refresher,
    enabled: () => opts.preflightManifestOn?.() !== false,
    autoManifestEnabled: () => opts.autoManifestOn?.() === true,
  });
  const departures = new DepartureWarnings(store, jobs, new FlightTimes(store, airports), async (discordId, content) => (await notifier?.dm(discordId, content)) === true, {
    logger: log,
    live,
    aero: aeroPublic,
    airframe,
    radarOn: () => opts.preflightRadarOn?.() !== false,
    lockedOn: () => opts.preflightLockedOn?.() !== false,
    manifestOn: () => opts.preflightManifestOn?.() !== false,
  });
  // 1.0's flight-plan advisory, still being checked against real flights: see services/flightAdvisor.ts.
  const advisor = new FlightAdvisor({ store, feed: liveFeed, send: sendDm, simbrief, logger: log, enabled: () => opts.flightAdvisoryOn?.() !== false });
  // A short note once a day to one person, when a host has named them (nothing is sent otherwise).
  let airlineSeen: { at: number; name: string | null } | null = null;
  const airlineOf = async (userId: string): Promise<string | null> => {
    if (airlineSeen && appNow() - airlineSeen.at < 6 * 3_600_000) return airlineSeen.name;
    let name: string | null = null;
    for (const panel of store.listAllPanels()) {
      try {
        const guild = await client.guilds.fetch(panel.guildId);
        await guild.members.fetch(userId);
        name = panel.airlineName;
        break;
      } catch {
        /* not in this server */
      }
    }
    airlineSeen = { at: appNow(), name };
    return name;
  };
  const dailyNote = config.dailyNote
    ? new DailyNote({ store, target: config.dailyNote, send: async (userId, content) => (await notifier?.dm(userId, content)) === true, reachable: async (userId) => (await notifier?.sharesServerWith(userId)) !== false, airlineName: () => airlineOf(config.dailyNote!.userId), logger: log })
    : null;
  // Doris, the flight attendant: a post a day in her channel, when this program has one and the server owner has not switched her off.
  const dorisTarget = config.doris;
  const doris = dorisTarget
    ? new Doris({
        store,
        target: dorisTarget,
        enabled: () => opts.dorisOn?.() !== false,
        reachable: (channelId) => !!notifier?.channelState(channelId),
        send: async (channelId, content) => (await notifier?.post(channelId, content)) === true,
        airlineName: () => {
          const guildId = notifier?.channelState(dorisTarget.channelId)?.guildId;
          return store.listAllPanels().find((p) => p.guildId === guildId)?.airlineName ?? null;
        },
        logger: log,
      })
    : null;
  // Paying pilots: the list of what is due is made from the airline's sheet, checked by an admin, and paid through Aeroconomy when they press Pay. It is on
  // unless the person running the bot switched it off (src/features.ts). The money is sent with the saved FsHub token, which Aeroconomy accepts as its
  // API key; without one nothing can be paid, and the bot says so.
  const payroll = payrollEnabled()
    ? (() => {
        const token = config.fshubToken;
        const userAgent = `FlightPanelBot/${process.env.FPB_VERSION ?? 'dev'}`;
        const bank = new AeroconomyBankingClient({ logger: log, userAgent });
        return new Payroll({
          store,
          gateway: token ? new AeroconomyGateway(new AeroconomyPaymentsClient(token, { logger: log, userAgent })) : new NotConnectedGateway(),
          accounts: token ? () => bank.accounts(token) : null,
          writeback,
          fshub,
          logger: log,
        });
      })()
    : null;
  if (payroll) log.info(payroll.gateway.connected ? 'Paying pilots is available: it is set up from a task menu (Change how pay works), and nothing is paid until someone confirms it.' : 'Paying pilots is available, but there is no FsHub token, so nothing can be paid.');
  else log.info(`Paying pilots is switched off (${PAYROLL_OFF_FLAG}).`);
  let payrollDaily: PayrollDaily | null = null;
  // Which aircraft need servicing, told to the managers once an hour (made once Discord's client exists, below).
  let serviceWatch: ServiceWatch | null = null;
  // The Fleet Update: which aircraft are under maintenance, not flyable, or have a systems failure, once an hour (made once Discord's client exists, below).
  let fleetUpdate: FleetUpdate | null = null;
  // The Operations Update (made once Discord's client exists, below).
  let operations: OperationsUpdate | null = null;
  // Made once Discord's client exists, below.
  let noticeCleanup: ManagerNoticeCleanup | null = null;
  // Who acknowledged what in the managers' channels, beside the other logs.
  const ackLog = new AckLog(config.acknowledgementLog ?? (config.databasePath === ':memory:' ? null : join(dirname(config.databasePath), ACK_LOG_NAME)));
  // The test build times every step the scheduler takes, and says how the bot is doing once a minute (see src/testbuild/perfMonitor.ts).
  const perf = TEST_BUILD
    ? new PerfMonitor(log, appNow, {
        extra: () => `database ${fileMb(config.databasePath)} MB (+ ${fileMb(`${config.databasePath}-wal`)} MB journal), ${store.listAllPanels().length} panel(s), ${store.listAllPanels().reduce((n, p) => n + store.listJobs(p.id, 'open').length, 0)} open flight(s) | panels so far: ${panels.totals.redraws} redraws = ${panels.totals.edited} edits + ${panels.totals.sent} posts in ${(panels.totals.ms / 1000).toFixed(0)} s${panels.totals.edited + panels.totals.sent > 0 ? ` (${(panels.totals.ms / (panels.totals.edited + panels.totals.sent) / 1000).toFixed(2)} s a message)` : ''}`,
      })
    : null;
  const timed = <T extends { run(): unknown }>(name: string, service: T): T => (perf ? perf.wrap(name, service) : service);
  // Ferry flights logged with the `ferry` DM. They are written on the sheet's Ferry Flights tab, so they need the bot to write to it.
  const ferries = new FerryService({
    store,
    writeback,
    airports,
    aircraft: config.fshubToken ? async (panel) => (profits ? profits.companyAircraft(panel) : null) : null,
    logbooks: config.fshubToken ? async (panel) => (profits ? profits.companyFlightAircraft(panel) : null) : null,
    facts: fshub ? async (panel, flightId) => (panel.fshubAirlineId === null ? null : ((await fshubFlightFacts(fshub, panel.fshubAirlineId, [flightId], 1, log)).get(flightId) ?? null)) : null,
    tell: async (discordId, content) => (await notifier?.dm(discordId, content)) === true,
    // All the ferry service itself ever tells the managers is that something needs putting right by hand.
    toManagers: async (panel, content) => void (await ctx.ferries?.toManagers(ctx, panel, content, { acknowledge: true })),
    logger: log,
  });
  const scheduler = new Scheduler(jobs, refresher, {
    logger: log,
    health,
    ...(TEST_BUILD ? { tickMs: 2_000 } : {}),
    ...(payroll ? { payroll: timed('daily pay list', { run: async () => (await payrollDaily?.run()) ?? false }) } : {}),
    reminders: timed('midnight list', reminders),
    cover: timed('flights given up', cover),
    markets: timed('market boards', market),
    weather: timed('weather boards', weather),
    hubs: timed('hubs boards', {
      run: async () => {
        await economy.run();
        return hubBoards.run();
      },
    }),
    banking: timed('payment messages', banking),
    monitors: timed('flight monitors', monitors),
    panels,
    cleanup: timed('announcement cleanup', { run: () => panels.cleanReminders() }),
    notices: timed("managers' channel tidy-up", {
      run: async () => {
        const n = (await noticeCleanup?.run()) ?? 0;
        ackLog.prune(appNow());
        return n;
      },
    }),
    live: timed('live tracking', live),
    etas: timed('landing times', etas),
    numbers: timed('Aeroconomy numbers', aeroNumbers),
    departures: timed('departure warnings', departures),
    advisor: timed('flight-plan advisory', advisor),
    airframe: timed('airframe/manifest safety net', airframe),
    ...(writeback
      ? (() => {
          const backupCheck = new BackupSheetCheck({ store, writeback, logger: log });
          return { backups: timed('backup pilots', { run: async () => (await backupCheck.run()).ran }) };
        })()
      : {}),
    ...(sheetRetries ? { retries: timed('sheet retries', sheetRetries) } : {}),
    ...(fshubSync ? { ferries: timed('ferry flights', ferries) } : {}),
    ...(config.fshubToken ? { service: timed('aircraft service', { run: async () => (await serviceWatch?.run()) ?? false }) } : {}),
    ...(config.fshubToken ? { fleetUpdate: timed('Fleet Update', { run: async () => (await fleetUpdate?.run()) ?? false }) } : {}),
    ...(dailyNote ? { daily: timed('daily note', dailyNote) } : {}),
    ...(doris ? { doris: timed('Doris', doris) } : {}),
    // A daily report for each airline, in the channels chosen on the settings page (or the one built into the program).
    operations: timed('Operations Update', { run: async () => operations?.kick() ?? false }),
    ...(fshubSync ? { fshub: timed('FsHub sync', fshubSync) } : {}),
    ...(autoComplete ? { autoComplete: timed('auto-complete', autoComplete) } : {}),
  });
  // A scheduled check this install has not set up is never run, so the Status page would otherwise show it as "never" forever,
  // indistinguishable from one that simply has not had its turn yet. Marked off instead, at once, and never as a failure.
  {
    // 'fshub'/'autoComplete'/'ferries' are only ever scheduled when fshubSync is built (above); 'service'/'fleetUpdate' are
    // scheduled straight off config.fshubToken. Read from those same two conditions, not a re-stated copy of either, so
    // this can never drift from what the scheduler actually runs.
    const why = 'No FsHub token is saved.';
    if (!fshubSync) for (const id of ['fshub', 'autoComplete', 'ferries']) health.off(id, 'NOT CONFIGURED', why);
    if (!config.fshubToken) for (const id of ['service', 'fleetUpdate']) health.off(id, 'NOT CONFIGURED', why);
  }
  if (!writeback) {
    const why = 'No Google key is saved.';
    health.off('retries', 'NOT CONFIGURED', why);
    health.off('backupPilots', 'NOT CONFIGURED', why);
  }
  if (!dailyNote) health.off('daily', 'NOT CONFIGURED', 'No owner is chosen for the daily note.');
  if (!doris) health.off('doris', 'NOT CONFIGURED', 'No channel is chosen for Doris.');
  if (!payroll) health.off('payroll', 'OFF', `Paying pilots is switched off (${PAYROLL_OFF_FLAG}).`);
  if (perf) {
    const realTick = scheduler.tick.bind(scheduler);
    scheduler.tick = () => perf.time('whole pass', realTick);
    const realRefreshDue = refresher.refreshDue.bind(refresher);
    refresher.refreshDue = () => perf.time('sheet reads', realRefreshDue);
    const realRedraw = panels.refresh.bind(panels);
    panels.refresh = (id, o) => perf.time('panel redraw', () => realRedraw(id, o));
  }

  const ctx: BotContext = {
    ...(sheetRetries ? { sheetRetries } : {}),
    config,
    store,
    jobs,
    panels,
    refresher,
    aerodaq,
    market,
    metar,
    weather,
    economy,
    hubs: hubBoards,
    banking,
    monitors,
    writeback,
    fshub,
    fshubSync,
    autoComplete,
    dailyNote,
    etas,
    numbers: aeroNumbers,
    slot,
    profits,
    payroll,
    live,
    aero: aeroPublic,
    airframe,
    feed: liveFeed,
    simbrief,
    radarOn: () => opts.preflightRadarOn?.() !== false,
    lockedOn: () => opts.preflightLockedOn?.() !== false,
    manifestOn: () => opts.preflightManifestOn?.() !== false,
    managerCheck: async (panel) => (await notifier?.managerCheck(panel.guildId, managerRoles(store, panel))) ?? { ids: [], found: 0, readable: true },
    log,
    now: appNow,
    fetchFn: fetch,
  };

  // Slash commands, buttons and the DM conversation need no privileged intents.
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel], // DM channels arrive as partials
  });
  panels.attach(client);
  const menus = new ManagerMenus(store, client, log);
  ctx.menus = menus;
  ctx.ferries = new FerryDesk(ferries, client);
  market.attach(client);
  weather.attach(client);
  hubBoards.attach(client);
  notifier = new Notifier(client, panels, log);
  notifier.subscribe(events);
  events.subscribe(backupSheetCleaner({ store, writeback, logger: log, retries: sheetRetries }));
  events.subscribe((e) => {
    if (e.type === 'gave-up') cover.record(e.notice);
  });
  const secondCopy = new SecondCopyWatch(appNow, log, () => opts.onWarning?.());
  ctx.secondCopy = secondCopy;
  ctx.tellPayers = (panel, text) => tellPayers(store, client, log, panel, text);
  ctx.tellCover = (panel, text, pingIds) => tellCoverTeam(client, log, panel, dorisTarget?.channelId ?? null, text, pingIds);
  serviceWatch = new ServiceWatch({
    store,
    fleet: profits ? (panel) => profits.fleetCondition(panel) : null,
    wanted: (panel) => serviceChannels(store, panel).size > 0,
    post: (panel, text) => postServiceNotice(store, client, log, panel, text),
    remove: (post) => removeServiceNotice(client, post),
    slot,
    logger: log,
  });
  fleetUpdate = new FleetUpdate({
    store,
    fleet: profits ? (panel) => profits.fleetCondition(panel) : null,
    post: (channelId, messageId, message) => notifier?.postOrEditEmbed(channelId, messageId, message) ?? Promise.resolve(null),
    remove: (channelId, messageId) => notifier?.removeEmbed(channelId, messageId) ?? Promise.resolve(),
    logger: log,
  });
  // The Operations Update: how each airline did when the windows of a day's flights closed, as plain posts from the bot.
  const builtInChannel = config.doris?.channelId ?? null;
  const builtIn = (): { channelId: string; guildId: string } | null => {
    const state = builtInChannel ? notifier?.channelState(builtInChannel) : null;
    return builtInChannel && state ? { channelId: builtInChannel, guildId: state.guildId } : null;
  };
  const channelProblem = (channelId: string): string | null => (notifier?.channelState(channelId) ? notifier.cardProblem(channelId) : "the channel chosen for it is gone, or the bot can't see it");
  const managerChannels = (panel: Panel): string[] => [...taskChannels(store, panel, 'write').keys()];
  operations = new OperationsUpdate({
    store,
    builtIn,
    panels: () => store.listAllPanels(),
    problem: channelProblem,
    managers: managerChannels,
    notice: (channelId, messageId) => rememberNotice(store, channelId, { id: messageId }, appNow()),
    ...(profits ? { fleet: (panel: Panel) => profits.companyHistory(panel) } : {}),
    ...(aeroAccount ? { performance: async (panel: Panel) => (panel.fshubAirlineId === null ? null : aeroAccount.performance(panel.fshubAirlineId)) } : {}),
    post: async (channelId, message) => (await notifier?.postEmbed(channelId, message)) ?? null,
    canRefer: (panel) => canAskManagers(store, panel),
    refer: (panel, question) => askManagers(store, client, log, panel, question),
    logger: log,
  });
  noticeCleanup = new ManagerNoticeCleanup(store, client, log);
  ctx.ackLog = ackLog;
  registerInteractionRouter(client, ctx);
  if (payroll) payrollDaily = new PayrollDaily(ctx, client);

  const servers = new Map<string, ServerInfo>();
  const publish = () => opts.onServers?.([...servers.values()]);
  const body = commands.map((c) => c.data.toJSON());
  log.debug(`Slash command set ${commandsFingerprint(body)}`);

  const registerFor = async (guildId: string, name: string) => {
    if (!opts.registerCommands) {
      servers.set(guildId, { id: guildId, name, commands: 'unchanged' });
      publish();
      return;
    }
    servers.set(guildId, { id: guildId, name, commands: 'pending' });
    publish();
    const result = await registerGuildCommands(
      { put: (id, b) => client.rest.put(Routes.applicationGuildCommands(client.application!.id, id), { body: b }) },
      store,
      guildId,
      body,
      log,
    );
    servers.set(guildId, { id: guildId, name, commands: result });
    publish();
  };

  client.on(Events.Error, (e) => log.error('Discord client error', e));
  // Why something was slow is said here: Discord sometimes makes the bot wait (its limit on editing older messages, say). The route has no
  // IDs in it, and short waits are ordinary, so only longer ones are noted.
  client.rest.on(RESTEvents.RateLimited, (r) => {
    if (r.timeToReset >= 2_000) log.info(`Discord made the bot wait ${(r.timeToReset / 1000).toFixed(1)} s before ${r.method} ${r.route} (rate limit${r.global ? ', all requests' : ''})`);
  });
  if (DEBUG_BUILD) {
    client.on(Events.ShardDisconnect, (ev, id) => dbg(log, `gateway: shard ${id} disconnected (code ${ev.code})`));
    client.on(Events.ShardReconnecting, (id) => dbg(log, `gateway: shard ${id} reconnecting`));
    client.on(Events.ShardResume, (id, replayed) => dbg(log, `gateway: shard ${id} resumed (${replayed} events replayed)`));
    client.on(Events.ShardError, (e, id) => dbg(log, `gateway: shard ${id} error: ${e.message}`));
    client.on(Events.Invalidated, () => dbg(log, 'gateway: the session was invalidated'));
    client.on(Events.GuildRoleDelete, (role) => dbg(log, `role deleted in guild ${role.guild.id}: ${role.id} (${role.name}); ${store.findRoleAccess(role.guild.id, role.id) ? 'it WAS set up under Who can do what' : 'not set up to do anything'}`));
  }
  client.on(Events.GuildCreate, (guild) => {
    log.info(`Added to server "${guild.name}"`);
    void registerFor(guild.id, guild.name).catch((e) => log.warn('Command registration failed', e));
  });
  client.on(Events.GuildDelete, (guild) => {
    log.info(`Removed from server ${guild.id}`);
    servers.delete(guild.id);
    forgetGuildCommands(store, guild.id);
    publish();
  });

  const ready = new Promise<void>((resolve) => {
    client.once(Events.ClientReady, (c) => {
      log.info(`Logged in as ${c.user.tag} in ${c.guilds.cache.size} server(s)`);
      let shownStatus = statusFor(appNow());
      c.user.setPresence({ status: 'online', activities: [{ name: 'Custom Status', type: ActivityType.Custom, state: shownStatus }] });
      // The status is for one UTC day at a time; check now and then in case the bot is still up when the day turns over.
      const statusTimer = setInterval(() => {
        const due = statusFor(appNow());
        if (due === shownStatus) return;
        shownStatus = due;
        c.user.setPresence({ status: 'online', activities: [{ name: 'Custom Status', type: ActivityType.Custom, state: due }] });
      }, 15 * 60_000);
      statusTimer.unref?.();
      stopStatusTimer = () => clearInterval(statusTimer);
      if (DEBUG_BUILD) {
        // What this installation is set up as, so the log can be read without asking. No tokens, keys or sheet IDs.
        const all = store.listAllPanels();
        dbg(log, `startup: ${all.length} panel(s), ${[...c.guilds.cache.values()].map((g) => `${g.name} (${g.id}, ${g.memberCount} members)`).join('; ')}`);
        for (const p of all) {
          const open = store.listOpenJobViews(p.id);
          const held = open.reduce((n, v) => n + v.legs.filter((l) => l.holder).length, 0);
          dbg(log, `startup: panel ${p.id} "${p.airlineName}" guild ${p.guildId} channel ${p.channelId} sheet=${p.sheetId ? 'linked' : 'none'} write-back=${p.writeback} window=${p.showDays}d required-role=${p.requiredRoleId ?? 'none'} open flights=${open.length} legs held in Discord=${held} last refresh=${p.lastRefreshAt === null ? 'never' : new Date(p.lastRefreshAt).toISOString()}${p.lastRefreshError ? ` last error="${p.lastRefreshError}"` : ''}`);
        }
        for (const g of c.guilds.cache.values()) dbg(log, `startup: guild ${g.id} who can do what = [${store.listRoleAccess(g.id).map((a) => `${a.roleId ?? 'owner'}: ${a.tasks.length} task(s), channel ${a.channelId ?? 'none'}`).join('; ')}]`);
      }
      // Bring every panel up to date after a restart, then start background work.
      for (const p of store.listAllPanels()) panels.schedule(p.id);
      void menus.restore().catch((e) => log.warn('Could not check the task menus', e));
      // Once ever, not on every restart (see services/simbriefReminder.ts): nudge existing pilots with no SimBrief ID on file.
      void sendSimbriefReminders({ store, send: sendDm, logger: log }).catch((e) => log.warn('The SimBrief reminder DM failed', e));
      // scheduler.start() runs its first pass at once, so every configured check is reached (and the Status page's
      // "late" detection satisfied) the moment the bot is up, whatever it had due that pass (see services/scheduler.ts's
      // `step`/`aside`, and HealthLog's `seen`): together with the connection test below, that is the bot's whole
      // built-in test. Neither waits for its own normal interval.
      scheduler.start();
      // The bot's own built-in test of every outside connection, run the same way: tried at once, so the Status page
      // has a real answer for each the moment the host opens it, rather than "not tried yet" for however long it
      // takes.
      void runBit({
        health,
        aeroconomy: aeroPublic,
        fshub,
        liveFeed,
        googleToken,
        sheetsInUse: () => store.listAllPanels().some((p) => p.sheetId !== null && p.writeback),
      }).catch((e) => log.warn('The start-up test failed', e));
      if (perf && feeder) {
        perf.start();
        // The made-up sheets keep changing, as real ones do: once an hour of the faster clock. A panel with no sheet is given the made-up one.
        const every = Math.max(1_000, Math.round(3_600_000 / TIME_SCALE));
        const timer = setInterval(() => {
          try {
            for (const p of store.listAllPanels()) {
              if (!p.sheetId && !store.listJobs(p.id, 'open').length) {
                store.updatePanel(p.id, { sheetId: TEST_SHEET_ID, sheetGid: null });
                log.info(`[test] the ${p.airlineName} panel had no sheet: it now reads the made-up one (${TEST_SHEET_URL})`);
              }
              if (p.sheetId) feeder.adopt({ id: p.sheetId, gid: p.sheetGid });
            }
            feeder.feed();
          } catch (e) {
            log.warn('[test] the sheet feed failed', e);
          }
        }, every);
        timer.unref?.();
        stopTest = () => {
          clearInterval(timer);
          perf.stop();
        };
      }
      // Optional: the host connected a Twitch account and chose a channel, so the bot answers its chat about the streamer's flight.
      if (config.twitch) {
        twitch = new TwitchBridge({
          tokensFile: config.twitch.tokensFile,
          statusFile: config.twitch.statusFile,
          channel: config.twitch.channel,
          commands: config.twitch.commands,
          banter: config.twitch.banter,
          pilotId: config.twitch.pilotId,
          feed: liveFeed,
          fshub,
          logger: log,
        });
        void twitch.start();
      }
      void (async () => {
        for (const g of c.guilds.cache.values()) await registerFor(g.id, g.name).catch((e) => log.warn('Command registration failed', e));
      })();
      resolve();
    });
  });

  const stopClockWatch = watchClock(client.rest, log);
  let stopTest: () => void = () => undefined;
  let stopStatusTimer: () => void = () => undefined;
  const stop = async () => {
    stopClockWatch();
    stopTest();
    stopStatusTimer();
    twitch?.stop();
    scheduler.stop();
    // Nothing new starts from here: no new reads or redraws, and the slow Aeroconomy read stops at its next step.
    aeroNumbers.stop();
    operations?.stop();
    economy.stop();
    panels.stop();
    // The FsHub lane, any redraw and any write to a sheet may be mid-request; give them a moment to finish rather than closing the database under
    // them (a sheet write cut off half way is a reservation the sheet never heard of). The host waits about eight seconds for the bot, so this stays under that.
    const GRACE_MS = 5_000;
    await Promise.race([Promise.all([scheduler.idle(), aeroNumbers.idle(), operations?.idle(), panels.drain(GRACE_MS), writeback?.idle()]), new Promise<void>((r) => setTimeout(r, GRACE_MS).unref?.())]);
    await client.destroy();
    store.close();
  };

  try {
    await client.login(config.discordToken);
    const timeout = new Promise<never>((_, reject) => {
      const t = setTimeout(() => reject(new Error('Discord took too long to finish connecting.')), opts.readyTimeoutMs ?? 60_000);
      t.unref?.();
    });
    await Promise.race([ready, timeout]);
  } catch (e) {
    await stop().catch(() => undefined);
    throw e;
  }

  const roleConsole = new RoleConsole({ store, menus, guild: async (id) => client.guilds.fetch(id).catch(() => null), now: appNow });
  const opsConsole = new OpsConsole({ store, guild: async (id) => client.guilds.fetch(id).catch(() => null), builtIn, managers: managerChannels, problem: channelProblem, changed: (panelId) => operations?.changed(panelId) });
  const fleetConsole = new FleetConsole({ store, guild: async (id) => client.guilds.fetch(id).catch(() => null), problem: channelProblem, changed: (panelId) => fleetUpdate?.changed(panelId) });
  const diagnostics = new DiagnosticsConsole({
    store,
    roles: roleConsole,
    operations: opsConsole,
    guild: async (id) => client.guilds.fetch(id).catch(() => null),
    recipient: BUILT_IN_DIAGNOSTICS_USER,
    reachable: (id) => notifier?.sharesServerWith(id) ?? Promise.resolve(true),
    dmFile: (id, content, file) => notifier?.dmFile(id, content, file) ?? Promise.resolve(false),
    now: appNow,
  });

  // Doris's channel, and the daily note's person, can be built into this very build (branding/sponsor, baked in at build time):
  // right for whichever server that build was made for, but meaningless for any other, where the bot simply cannot see either
  // one. Only knowable once Discord's own cache is up, so checked here rather than with the "not configured" checks above; a
  // scheduled pass that finds either unreachable marks neither off, only idle (services/scheduler.ts), since from there alone
  // it cannot tell "wrong server" apart from "nobody has had reason to post there yet".
  if (dorisTarget && !notifier?.channelState(dorisTarget.channelId)) health.off('doris', 'NOT AVAILABLE', "Doris's built-in channel is not one this bot is in.");
  if (config.dailyNote) {
    const userId = config.dailyNote.userId;
    void notifier?.sharesServerWith(userId).then((there) => {
      if (!there) health.off('daily', 'NOT AVAILABLE', 'The person built in for the daily note is not in a server this bot is in.');
    });
  }

  return {
    userTag: client.user!.tag,
    userId: client.user!.id,
    servers: () => [...servers.values()],
    dorisChannel: () => {
      const state = dorisTarget ? notifier?.channelState(dorisTarget.channelId) : null;
      return state ? { name: state.name, canPost: state.canPost } : null;
    },
    warning: () => secondCopy.warning(),
    settings: new AirlineSettings({ store, profits, fshub: fshub !== null, now: appNow }),
    roles: roleConsole,
    operations: opsConsole,
    fleetUpdate: fleetConsole,
    diagnostics,
    health,
    airframeWarmup: () => airframe.warmupStatus(),
    setup: new SetupConsole({
      ctx,
      discord: {
        guilds: () => [...client.guilds.cache.values()].map((g) => ({ id: g.id, name: g.name })),
        guild: async (id) => client.guilds.fetch(id).catch(() => null),
        user: async (id) => client.users.fetch(id).catch(() => null),
      },
    }),
    stop,
  };
}

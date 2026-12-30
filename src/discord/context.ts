import type {
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ModalSubmitInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
  StringSelectMenuInteraction,
} from 'discord.js';
import type { AeroDaqClient } from '../aerodaq/client.js';
import type { AeroconomyClient } from '../aeroconomy/client.js';
import type { Config } from '../config.js';
import type { Panel, Store } from '../db/store.js';
import type { FsHubApi } from '../fshub/client.js';
import type { LiveFeed } from '../fshub/liveFeed.js';
import type { MetarClient } from '../metar/client.js';
import type { SimbriefClient } from '../simbrief/client.js';
import type { AirframeMonitor } from '../services/airframeMonitor.js';
import type { AutoCompleter } from '../services/autoComplete.js';
import type { BankingService } from '../services/banking.js';
import type { LiveTracker } from '../services/liveTracker.js';
import type { FlightMonitors } from '../services/flightMonitor.js';
import type { AeroNumbers } from '../services/aeroNumbers.js';
import type { AirlineProfits } from '../services/airlineProfits.js';
import type { DailyNote } from '../services/dailyNote.js';
import type { FerryDesk } from './ferryUi.js';
import type { HourlySlot } from '../services/hourlySlot.js';
import type { FlightEtas } from '../services/flightEtas.js';
import type { FsHubSync } from '../services/fshubSync.js';
import type { JobService } from '../services/jobs.js';
import type { SourceRefresher } from '../services/refresh.js';
import type { Payroll } from '../services/payrollService.js';
import type { SheetRetries } from '../services/sheetRetries.js';
import type { SheetWriteBack } from '../services/writeback.js';
import type { Logger } from '../util/log.js';
import type { ManagerMenus } from './manager/menu.js';
import type { AckLog } from '../services/ackLog.js';
import type { MarketService } from './market.js';
import type { ManagerCheck } from './notifier.js';
import type { PanelService } from './panel.js';
import type { SecondCopyWatch } from './secondCopy.js';
import type { HubBoardService } from './hubsBoard.js';
import type { WeatherBoardService } from './weatherBoard.js';
import type { EconomyService } from '../services/economy.js';

/** Everything a command handler needs, created once at startup. */
export interface BotContext {
  config: Config;
  store: Store;
  jobs: JobService;
  panels: PanelService;
  refresher: SourceRefresher;
  /** AeroDAQ's in-game market and fuel prices (public, read-only). */
  aerodaq: AeroDaqClient;
  /** Keeps each server's market board up to date. */
  market: MarketService;
  /** VATSIM's public METAR service, for the `metar` message to the bot. Only asked when someone asks for a weather report. */
  metar: MetarClient;
  /** Messages a pilot when money goes into or out of the Aeroconomy bank accounts they chose (`/banking` in a DM). */
  banking: BankingService;
  /** Tells a person when a flight they asked about is about to land, and when it has (`/monitor` in a DM). */
  monitors: FlightMonitors;
  /** Keeps each server's weather board (METARs for the chosen airports and the airports of the next 24 hours' flights) up to date. */
  weather: WeatherBoardService;
  /** Aeroconomy's figures for airports, the airline's airports that cannot fill a flight, and route ideas. */
  economy: EconomyService;
  /** Keeps each server's hubs board up to date (`/setup hubs`). */
  hubs: HubBoardService;
  /** Writes pilots' names and completions into a linked Google Sheet; null when the bot has no Google credentials. */
  writeback: SheetWriteBack | null;
  /** Tries a change to the sheet again when it did not take; absent without a Google key, and in tests that do not use it. */
  sheetRetries?: SheetRetries;
  /** FsHub, for checking pilot IDs and reading an airline's roster; null when the host saved no FsHub token. */
  fshub: FsHubApi | null;
  /** Reads linked airlines' FsHub rosters; null together with `fshub`. */
  fshubSync: FsHubSync | null;
  /** Completes flights FsHub shows flown, once an hour; null together with `fshub`. */
  autoComplete: AutoCompleter | null;
  /** The once-a-day note to one configured person; absent or null when none is set up. */
  dailyNote?: DailyNote | null;
  /** Ferry flights logged with the `ferry` direct message (discord/ferryUi.ts). */
  ferries?: FerryDesk | null;
  /** When each flight that is in the air is expected to land, from FsHub's live feed; absent or null when it is not followed. */
  etas?: FlightEtas | null;
  /** Aeroconomy's own flight numbers for flights whose sheet row has none; absent or null in tests that do not use it. */
  numbers?: AeroNumbers | null;
  /** Compares Aeroconomy's profit per flight with the sheet's Profit Made, for `/setup profit`; null when the bot has no FsHub token. */
  profits?: AirlineProfits | null;
  /** Makes the list of pilot payments and (once the bank is connected) pays it, for `/payroll`; absent or null in tests that do not use it. */
  payroll?: Payroll | null;
  /** Say something to the people who pay this panel's pilots (their menu channels, else the server's owner); true if anybody was told. Absent in tests that do not use it. */
  tellPayers?: (panel: Panel, text: string) => Promise<boolean>;
  /** Say something about a pilot who gave up one of this panel's flights, pinging them and any backup, in Doris's channel (else the server's owner); true if anybody was told. Absent in tests that do not use it. */
  tellCover?: (panel: Panel, text: string, pingIds: readonly string[]) => Promise<boolean>;
  /** Who a report to this panel's managers reaches, and whether the roles could be looked up; absent in tests that do not use it. */
  managerCheck?: (panel: Panel) => Promise<ManagerCheck>;
  /** Watches for signs that the bot is also running somewhere else; absent in tests that do not use it. */
  secondCopy?: SecondCopyWatch;
  /** FsHub's live feed, for the radar-contact question the "Preflight Checklist" button answers too (services/preflightCheck.ts); absent or null in tests that do not use it. */
  live?: Pick<LiveTracker, 'statusOf'> | null;
  /** Aeroconomy's public API, for the "is an aircraft locked to me" question (services/preflightCheck.ts). Unauthenticated, so this is always set when the bot runs, but tests that do not use it may leave it out. */
  aero?: Pick<AeroconomyClient, 'pilotAircraftOwner'> | null;
  /** 1.0's airframe/manifest safety net, for the "is the manifest correct" question (services/preflightCheck.ts); absent or null in tests that do not use it. */
  airframe?: Pick<AirframeMonitor, 'statusFor' | 'cacheWarm'> | null;
  /** FsHub's live feed, for telling which of several held legs is the one actually being flown right now (services/preflightCheck.ts's `activeJobIds`); absent or null in tests that do not use it. */
  feed?: Pick<LiveFeed, 'airlineFlights'> | null;
  /** Reads a pilot's own filed SimBrief plan, for the same "which held leg is this" question before they are airborne (services/preflightCheck.ts's `activeJobIds`); absent or null in tests that do not use it. */
  simbrief?: Pick<SimbriefClient, 'latestOfp'> | null;
  /** The server owner's own on/off switches for the three preflight checks (the Preflight options page), read live so a flip takes
   *  effect without a restart; left out, or returning anything but `false`, means on. */
  radarOn?: () => boolean;
  lockedOn?: () => boolean;
  manifestOn?: () => boolean;
  /** The one moment each hour at which all the hourly checks happen; absent in tests that do not use it. */
  slot?: HourlySlot;
  /** Keeps each role's task menu posted in its channel; absent in tests that do not use it. */
  menus?: ManagerMenus | null;
  /** Where Acknowledge presses are written down; absent in tests that do not use it. */
  ackLog?: AckLog;
  log: Logger;
  now: () => number;
  /** For downloading admin-uploaded files; replaceable in tests. */
  fetchFn: typeof fetch;
}

export interface Command {
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  execute(ctx: BotContext, interaction: ChatInputCommandInteraction): Promise<void>;
  autocomplete?(ctx: BotContext, interaction: AutocompleteInteraction): Promise<void>;
}

/** (A task menu also has role, channel and user drop-downs; its handler is given those too, and knows it.) */
export type ComponentInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction;

export interface ComponentHandler {
  /** Matches custom IDs that start with `${prefix}:`. */
  prefix: string;
  handle(ctx: BotContext, interaction: ComponentInteraction): Promise<void>;
}

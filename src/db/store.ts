import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { callerPath } from '../util/debugBuild.js';
import type { Logger } from '../util/log.js';
import { ALL_TASKS, isTaskId, orderTasks, type TaskId } from '../services/roleTasks.js';
import { safetyPolicyOf, type SafetyLimits, type SafetyPolicy } from '../services/safetyPay.js';
import type { AirportEconomy } from '../aeroconomy/airports.js';
import type { AeroFlight } from '../aeroconomy/client.js';
import type { FlightHint } from '../services/writeback.js';
import { installReservationAudit, type AuditRow } from './debugAudit.js';

/* ------------------------------------------------------------------ types */

/** A flight board for one airline in one server, living in one channel. Configured by admins only. */
/** What one Discord role (or the server's owner and admins) may do, and where its menu is. */
export interface RoleAccess {
  id: number;
  guildId: string;
  /** Null for the built-in entry of the server's owner and admins, which has every task and every airline. */
  roleId: string | null;
  /** The channel its menu is posted in; null until one is chosen. */
  channelId: string | null;
  messageId: string | null;
  /** The airlines (panels) it covers. */
  panelIds: number[];
  tasks: TaskId[];
}

export interface Panel {
  id: number;
  guildId: string;
  /** The airline's name as the admin typed it. */
  airlineName: string;
  airlineAbbr: string | null;
  /** Job codes look like `${prefix}-007`. */
  prefix: string;
  channelId: string;
  /** The panel's Discord messages, in order (a long list spans several). */
  messageIds: string[];
  nextSeq: number;
  lastRefreshAt: number | null;
  lastRefreshError: string | null;
  /** If set, only members with this Discord role (or server admins) can reserve. */
  requiredRoleId: string | null;
  /** A Google Sheet the flights are read from (its ID and tab), if the airline keeps its schedule in one. */
  sheetId: string | null;
  sheetGid: string | null;
  /** Anything worth an admin's attention from the last refresh, such as rows that were skipped. */
  lastRefreshNote: string | null;
  /** Who is pinged by the midnight (UTC) list of the day's flights that have no pilot, or off. */
  reminderMode: ReminderMode;
  /** The role to ping when `reminderMode` is 'role'. */
  reminderRoleId: string | null;
  /** Whether the "pilots needed" announcements are deleted at 23:59 (UTC) to keep the channel tidy. */
  reminderCleanup: boolean;
  /** The UTC day (days since 1970-01-01) this panel's list was last dealt with, so a restart does not repeat it; null until the bot first looks at the panel. */
  remindedDay: number | null;
  /** Whether pilots' names and completions are written back to the linked Google Sheet (when the bot is able to). */
  writeback: boolean;
  /** The airline's FsHub ID, when the panel is linked to its FsHub roster (which fills in pilots' IDs by itself). */
  fshubAirlineId: number | null;
  fshubAirlineName: string | null;
  /** When the roster was last tried (successful or not), so a failing one is not hammered. */
  fshubSyncedAt: number | null;
  /** Why the last roster read did not work, or null if it did. */
  fshubNote: string | null;
  /** Whether the airline's recent FsHub flights are read, to confirm completed flights and show the aircraft flown. */
  fshubConfirm: boolean;
  /** How far through the airline's FsHub flight list the bot has read (a FsHub flight ID); 0 before the first read. */
  fshubFlightCursor: number;
  /** When the flights were last read (successful or not). */
  fshubFlightsAt: number | null;
  /** Why the last flight read did not work, or null if it did. */
  fshubFlightsNote: string | null;
  /** Whether flights FsHub shows flown are completed automatically, once an hour, without the pilot pressing Complete. */
  fshubAutoComplete: boolean;
  /** When the hourly completion check last ran, or null if it never has. */
  fshubAutoCompleteAt: number | null;
  /** How many days ahead the panel lists flights (1 to 7): those open now or starting within this long. */
  showDays: number;
  /** A channel of its own for the completed flights, or null when they are shown on the panel itself (below the open flights). */
  completedChannelId: string | null;
  /** The messages the completed flights are drawn in, in that channel (empty while they are shown on the panel). */
  completedMessageIds: string[];
  /** How many minutes before the latest take-off that still makes a flight's window a pilot is warned; 0 means the warning is off. */
  departWarningMinutes: number;
  /** Whether pilots' flights are followed live (FsHub's public live feed) to know who is already flying and to complete a flight soon after it lands. */
  liveTracking: boolean;
  /** Whether the flights take Aeroconomy's own flight numbers as their IDs (read from its public contracts; needs `fshubAirlineId`). Off by default. */
  flightNumbers: boolean;
  /** Landing safety pay (see `services/safetyPay.ts`): when it was turned on, or null while it is off. A flight that landed before then is paid as it always was. */
  safetyPaySince: number | null;
  /** The percentage (0 to 100) of the minimum pay (`payMinimum`) a pilot loses after a Tier 1 landing, and after a Tier 2 landing. */
  safetyLossTier1: number;
  safetyLossTier2: number;
  /** The percentage (0 to 100) of a flight's profit this airline pays its pilot: 15 unless the server owner set another on the settings page. */
  payShare: number;
  /** The least this airline pays its pilot for a flight, in whole dollars: 2,000 unless the server owner set another. */
  payMinimum: number;
  /** The percentage (0 to 100) of a flight's profit a pilot is paid after a Tier 1 landing, and after a Tier 2 landing (instead of `payShare`). */
  safetyShareTier1: number;
  safetyShareTier2: number;
  /** The airline's default landing limits, in feet per minute (a landing at least that hard): the warning, Tier 1 and Tier 2. An aircraft type with limits of its own (`safety_limits`) uses those instead. */
  safetyWarnFpm: number;
  safetyTier1Fpm: number;
  safetyTier2Fpm: number;
  /** Whether what a hard landing took off a pilot's pay is also written in the sheet's Safety Deductions column. */
  safetyDeductions: boolean;
  /** Whether a hard landing at an airport a flight diverted to counts towards the pilot's safety pay (the default), or only the landing at the flight's scheduled destination does. */
  safetyDivertLandings: boolean;
  /** How the panel is drawn: a card for each flight (the default), or a grid with a button for each flight. */
  layout: 'cards' | 'grid';
  /** The order of day and month in the short dates on a grid panel's buttons: day first (16/11/26) or month first (11/16/26). */
  gridDates: 'dmy' | 'mdy';
  /** Where the preview of the blank profits an admin may fill in is shown: only to that admin in the reply (the default), in their DMs, or in `profitChannelId`. */
  profitSendTo: ProfitSendTo;
  /** The channel the preview is posted in when `profitSendTo` is 'channel'; kept when it is switched away, so switching back needs no channel. */
  profitChannelId: string | null;
  /** Members of this role may press the preview's Write button as well as the admin who asked; null means only that admin. */
  profitRoleId: string | null;
  createdAt: number;
}

export type ProfitSendTo = 'here' | 'dm' | 'channel';

/** Someone who asked for a panel as a plain list in their DMs: where it is, so it can be kept up to date. */
export interface PanelFollower {
  panelId: number;
  discordId: string;
  /** The DM channel the list was posted in. */
  channelId: string;
  /** The list's messages in that channel, in order (a long list spans several). */
  messageIds: string[];
  createdAt: number;
}

/** A flight FsHub recorded for the airline's pilots, kept for a few days so it can be matched to the panel's flights. */
export interface FlownFlight {
  flightId: number;
  pilotId: number;
  pilotName: string | null;
  dep: string;
  arr: string;
  departedAt: number | null;
  arrivedAt: number;
  aircraftIcao: string | null;
  aircraftName: string | null;
  /** FsHub's own word for it: `ON-TIME`, `DELAYED` or `LATE`; null when it said nothing. */
  scheduleStatus: string | null;
  /** The rate FsHub recorded at touchdown, in feet per minute (a descent is negative); null or missing when it gave none. */
  landingRate?: number | null;
  /** The callsign of the flight plan, letters and digits only; null or missing when none was filed. */
  callsign?: string | null;
  /**
   * Only on a flight that finished a leg which was flown in several flights (a diversion): the flights before it, in the order they were flown. This one is the
   * last, the landing at the leg's destination. Never set on a flight as it is stored.
   */
  via?: FlownFlight[];
}

/** A flight shorter or longer than this is not a believable record of how long a route takes (a test flight, a flight left running). */
export const ROUTE_TIME_MIN_MINUTES = 10;
export const ROUTE_TIME_MAX_MINUTES = 20 * 60;

/** How long one FsHub flight of a route took, and in what. */
export interface RouteTime {
  minutes: number;
  aircraftIcao: string | null;
  arrivedAt: number;
}

/** Where an airport is. */
export interface AirportCoord {
  lat: number;
  lon: number;
  name: string | null;
}

/** A pilot's saved FsHub ID, and how the bot came to have it. */
export interface PilotLink {
  fshubId: number;
  /** The name FsHub has for this pilot, if the bot has looked it up. */
  name: string | null;
  /** `typed`: the pilot said so. `roster`: read from the airline's FsHub roster. */
  source: 'typed' | 'roster';
}

/** One pilot on an airline's FsHub roster who has told FsHub their Discord account. */
export interface RosterLink {
  discordId: string;
  fshubId: number;
  name: string;
}

/**
 * - `auto`: ping the role that may reserve, or @here if anyone can
 * - `role`: ping the role an admin chose
 * - `off`: no reminders
 */
export type ReminderMode = 'auto' | 'role' | 'off';

/** The AeroDAQ market, shown in one channel of a server and kept up to date. */
export interface MarketBoard {
  guildId: string;
  channelId: string;
  /** The Discord message(s) it is drawn in. */
  messageIds: string[];
  /** When a refresh was last tried (successful or not), so a failing source is not hammered. */
  lastAttemptAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  createdAt: number;
}

/** The weather board of a server: METARs in one channel, kept up to date. */
export interface WeatherBoard {
  guildId: string;
  channelId: string;
  /** The Discord messages it is drawn in, in order (a long board spans several). */
  messageIds: string[];
  /** The airports shown at the top (ICAO codes); empty means the built-in list. */
  airports: string[];
  /** When a refresh was last tried (successful or not), so a failing service is not hammered. */
  lastAttemptAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  createdAt: number;
}

/** A server's hubs, and its hubs board when that is on (`/setup hubs`). */
export interface HubBoard {
  guildId: string;
  /** The channel the board is in; null while it is off (the hubs are kept). */
  channelId: string | null;
  /** The Discord messages it is drawn in, in order. */
  messageIds: string[];
  /** The airline's hubs (ICAO codes), in the order they were added. There is no limit. */
  hubs: string[];
  createdAt: number;
  lastAttemptAt: number | null;
  lastOkAt: number | null;
  lastError: string | null;
  /** What the last daily look at the airline's sheet, aircraft and past flights found, as JSON, and when. */
  model: string | null;
  modelAt: number | null;
}

/** An airport's figures as last read from Aeroconomy. */
export type StoredAirport = AirportEconomy & { checkedAt: number };

/** Where a pilot is in setting up payment messages (`/banking`): waiting for their API token, choosing accounts, or watching the ones they chose. */
export type BankingStep = 'await_token' | 'choose' | 'active';

/** An account offered to a pilot to watch. */
export interface BankingOffered {
  number: string;
  name: string;
  type: string | null;
}

/** A pilot's link to their Aeroconomy bank accounts. The token is only ever here sealed (see `SecretBox`); a link that is turned off is deleted, token and all. */
export interface BankingLink {
  discordId: string;
  step: BankingStep;
  tokenSealed: string | null;
  /** The accounts last shown to them to choose from (a choice is only accepted from these). */
  offered: BankingOffered[];
  /** Tokens tried that were not accepted, for the conversation in progress. */
  attempts: number;
  /** When a conversation that is waiting for the token gives up. */
  expiresAt: number | null;
  createdAt: number;
  /** When the accounts are next looked at (`active` only). */
  nextPollAt: number | null;
  lastOkAt: number | null;
}

/** One account a pilot chose to watch, and the newest payment of it they have been told about (null: not looked at yet, so the first look only notes where it stands). */
export interface BankingAccount {
  discordId: string;
  number: string;
  name: string;
  kind: string | null;
  lastTxId: number | null;
}

/** A flight someone asked to be told about. */
export interface FlightMonitor {
  id: number;
  discordId: string;
  /** The flight number as it is flown (`SKY330`), upper case. */
  flightNo: string;
  /** The airline's code, its letters (`SKY`), which is what FsHub's live feed lists flights under. */
  airline: string;
  createdAt: number;
  /** When it stops being looked for. */
  expiresAt: number;
  /** `airborne` once it has been seen in the air. */
  state: 'waiting' | 'airborne';
  /** The ten-minutes-to-landing message has been sent. */
  nearSent: boolean;
  dep: string | null;
  arr: string | null;
  lastSeenAt: number | null;
  /** How many looks in a row have not shown it since it was seen in the air. */
  misses: number;
  /** How many looks in a row have shown it on the ground in a landed phase without it ever having been seen in the air first (see `look`'s use of it). */
  groundSeen: number;
}

export type JobStatus = 'open' | 'expired' | 'removed';

export interface Job {
  id: number;
  panelId: number;
  /** The ID pilots type, e.g. DMO-007. Stable for the life of the job. */
  code: string;
  /** The source's own identifier for the job, so re-imports and refreshes keep the same code. */
  sourceKey: string;
  title: string | null;
  /** Required airframe. */
  aircraft: string | null;
  /** The exact aircraft the airline's sheet names for this flight (a Tail Number column), when it has one; null otherwise. */
  tailNumber: string | null;
  availableFrom: number | null;
  /** When the flight must be completed by. */
  deadline: number | null;
  pay: string | null;
  notes: string | null;
  /** How far the flight is, in nautical miles, when the airline's sheet says (or the bot could work it out); null otherwise. */
  distanceNm: number | null;
  status: JobStatus;
  firstSeen: number;
  lastSeen: number;
  /** When the channel was last asked for a pilot for this flight; null if it hasn't been. */
  remindedAt: number | null;
  /** When this flight was first shown as completed; null if it isn't. */
  completedAt: number | null;
  /** The Discord user who completed it from here; null if it was the airline's schedule that said so. */
  completedBy: string | null;
  /** `fshub` when the completion was confirmed against FsHub's own record of the landing, `manager` when a manager completed it on the pilot's behalf; null otherwise. */
  completedVia: 'fshub' | 'manager' | null;
  /** The airports a manager said the flight diverted to (ICAO codes, separated by a space); null for any other flight. */
  divertVia: string | null;
}

export interface Leg {
  jobId: number;
  legNo: number;
  dep: string;
  arr: string;
  /** Who the airline's own schedule says is flying this leg. A name only; not a Discord account. */
  sheetHolder: string | null;
}

export type SheetRetryKind = 'claim' | 'unclaim' | 'claim-backup' | 'unclaim-backup' | 'rename' | 'rename-backup' | 'complete';

/** A change to an airline's sheet that did not take, waiting to be tried again. */
export interface SheetRetry {
  id: number;
  panelId: number;
  kind: SheetRetryKind;
  jobId: number;
  /** Whose command it was for. */
  discordId: string | null;
  sourceKey: string;
  /** The flight ID, for the words. */
  code: string;
  /** The name to write, or to take out. */
  name: string;
  /** For a rename: the name the cell has. */
  oldName: string | null;
  /** For a completion from FsHub: the flights that prove it. */
  flights: number[];
  dueAt: number;
  createdAt: number;
}

/** A flight a pilot gave up, whose managers are still to be told (see services/cover.ts). */
export interface CoverWatch {
  jobId: number;
  panelId: number;
  /** When the managers are to be told, if the flight still has nobody. */
  dueAt: number;
  gaveUpAt: number;
  /** The last pilot to give a leg of it up. */
  discordId: string;
  /** The legs given up (all of them, when more than one pilot or one press was involved). */
  legNos: number[];
  /** The names the bot had written in the sheet for those who gave them up. */
  sheetNames: string[];
  /** The backup pilot who was told it was open again; null when it had none. */
  backupId: string | null;
}

export interface Holder {
  discordId: string;
  username: string;
  reservedAt: number;
  /** The name the bot wrote against this reservation in the airline's sheet, if it wrote one. */
  sheetName: string | null;
  /** The FsHub pilot ID this person gave (or the airline's roster lists), so a manager can match them to the roster. */
  fshubId: number | null;
  /** The name FsHub has for that ID, when the bot has been able to look it up. */
  fshubName: string | null;
}

export interface LegView extends Leg {
  holder: Holder | null;
}

export interface JobView {
  job: Job;
  legs: LegView[];
  /** The pilot who has put themselves down as the backup for this flight, if one has. Filled in where views are read for the panel. */
  backup?: Holder | null;
}

/**
 * The private messages a person can turn off: 'completed' (the bot completed a flight of theirs from FsHub), 'takeoff' (the
 * late-departure warning, to a pilot or to a backup) and 'advisory' (1.0's flight-plan advisory, services/flightAdvisor.ts:
 * their live ETA is trending meaningfully outside their flight's window). Anything about what they reserved, released or stand
 * by for is not one of these; it always goes out. Nor is 1.0's airframe/manifest safety net (services/airframeMonitor.ts) or its
 * radar-contact check (services/departureWarnings.ts): both are mandatory, since each exists to catch the case where nothing
 * is tracking the flight at all, which an opt-out could itself cause.
 */
export type NoticeKind = 'completed' | 'takeoff' | 'landing' | 'advisory';
export const NOTICE_KINDS: readonly NoticeKind[] = ['completed', 'takeoff', 'landing', 'advisory'];
/** The column of `user_prefs` for each (a fixed list, so no text from outside is ever put in a query). */
const NOTICE_COLUMN: Record<NoticeKind, string> = {
  completed: 'notify_completed',
  takeoff: 'notify_takeoff',
  landing: 'notify_landing',
  advisory: 'notify_advisory',
};

export type SessionStep ='await_pilot' | 'await_code' | 'await_mode' | 'await_legs' | 'await_confirm';

/** What a DM conversation is for: picking a flight to fly, or one to stand by for. */
export type SessionPurpose = 'reserve' | 'backup';

export interface DmSession {
  discordId: string;
  panelId: number;
  step: SessionStep;
  purpose: SessionPurpose;
  jobId: number | null;
  pendingLegs: number[];
  attempts: number;
  /** What the person sent when they asked for a flight straight in a DM before giving their FsHub pilot ID: done once they have. */
  pendingText: string | null;
  expiresAt: number;
}

export interface NewJob {
  panelId: number;
  code: string;
  sourceKey: string;
  title: string | null;
  aircraft: string | null;
  tailNumber?: string | null;
  availableFrom: number | null;
  deadline: number | null;
  pay: string | null;
  notes: string | null;
  distanceNm?: number | null;
  status: JobStatus;
  /** Set when a flight is first seen already completed. */
  completedAt?: number | null;
  now: number;
}

/** Where a ferry flight stands: asked for, allowed, flown, or over without being flown. */
export type FerryStatus = 'pending' | 'approved' | 'completed' | 'denied' | 'cancelled' | 'expired';

/** A flight a pilot logged with the `ferry` DM, outside the schedule (services/ferry.ts). */
export interface Ferry {
  id: number;
  panelId: number;
  discordId: string;
  username: string;
  fshubId: number;
  /** The name written in the sheet. */
  pilotName: string;
  dep: string;
  arr: string;
  aircraft: string;
  /** Which aircraft is being moved: its registration (tail number) and Aeroconomy serial; null when none of the type was at the airport. */
  tail: string | null;
  serial: number | null;
  status: FerryStatus;
  requestedAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
  /** The latest it may land, once approved. */
  deadline: number | null;
  /** The messages asking for approval, so they can be settled once it is. */
  messages: Array<{ channelId: string; messageId: string }>;
  /** The FsHub flight that flew it. */
  flightId: number | null;
  completedAt: number | null;
  /** The last problem somebody was told of, so it is told once. */
  noted: string | null;
  /** Of the flight that flew it: when it landed, in what type, how hard (feet per minute) and how far (nautical miles). */
  flownAt: number | null;
  flownType: string | null;
  landingRate: number | null;
  distanceNm: number | null;
}

const toFerry = (r: Record<string, unknown>): Ferry => {
  let messages: Ferry['messages'] = [];
  try {
    const parsed: unknown = JSON.parse(String(r.messages ?? '[]'));
    if (Array.isArray(parsed)) messages = parsed.filter((m): m is Ferry['messages'][number] => !!m && typeof (m as { channelId?: unknown }).channelId === 'string' && typeof (m as { messageId?: unknown }).messageId === 'string');
  } catch {
    messages = [];
  }
  return {
    id: Number(r.id),
    panelId: Number(r.panel_id),
    discordId: String(r.discord_id),
    username: String(r.username),
    fshubId: Number(r.fshub_id),
    pilotName: String(r.pilot_name),
    dep: String(r.dep),
    arr: String(r.arr),
    aircraft: String(r.aircraft),
    tail: r.tail === null ? null : String(r.tail),
    serial: r.serial === null ? null : Number(r.serial),
    status: String(r.status) as FerryStatus,
    requestedAt: Number(r.requested_at),
    decidedAt: r.decided_at === null ? null : Number(r.decided_at),
    decidedBy: r.decided_by === null ? null : String(r.decided_by),
    deadline: r.deadline === null ? null : Number(r.deadline),
    messages,
    flightId: r.flight_id === null ? null : Number(r.flight_id),
    completedAt: r.completed_at === null ? null : Number(r.completed_at),
    noted: r.noted === null ? null : String(r.noted),
    flownAt: r.flown_at === null ? null : Number(r.flown_at),
    flownType: r.flown_type === null ? null : String(r.flown_type),
    landingRate: r.landing_rate === null ? null : Number(r.landing_rate),
    distanceNm: r.distance_nm === null ? null : Number(r.distance_nm),
  };
};

type Row = Record<string, unknown>;

const n = (v: unknown): number => Number(v);
const nn = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown): string => String(v);
const sn = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function parseJsonArray<T>(raw: unknown, fallback: T[]): T[] {
  try {
    const v: unknown = JSON.parse(s(raw));
    return Array.isArray(v) ? (v as T[]) : fallback;
  } catch {
    return fallback;
  }
}

const toPanel = (r: Row): Panel => ({
  id: n(r.id),
  guildId: s(r.guild_id),
  airlineName: s(r.airline_name),
  airlineAbbr: sn(r.airline_abbr),
  prefix: s(r.prefix),
  channelId: s(r.channel_id),
  messageIds: parseJsonArray<string>(r.message_ids, []).map(String),
  nextSeq: n(r.next_seq),
  lastRefreshAt: nn(r.last_refresh_at),
  lastRefreshError: sn(r.last_refresh_error),
  requiredRoleId: sn(r.required_role_id),
  sheetId: sn(r.sheet_id),
  sheetGid: sn(r.sheet_gid),
  lastRefreshNote: sn(r.last_refresh_note),
  reminderMode: (['auto', 'role', 'off'].includes(s(r.reminder_mode)) ? s(r.reminder_mode) : 'auto') as ReminderMode,
  reminderRoleId: sn(r.reminder_role_id),
  reminderCleanup: r.reminder_cleanup === undefined || r.reminder_cleanup === null ? true : n(r.reminder_cleanup) !== 0,
  remindedDay: nn(r.reminded_day),
  writeback: r.writeback === undefined || r.writeback === null ? true : n(r.writeback) !== 0,
  fshubAirlineId: nn(r.fshub_airline_id),
  fshubAirlineName: sn(r.fshub_airline_name),
  fshubSyncedAt: nn(r.fshub_synced_at),
  fshubNote: sn(r.fshub_note),
  fshubConfirm: r.fshub_confirm === undefined || r.fshub_confirm === null ? true : n(r.fshub_confirm) !== 0,
  fshubFlightCursor: r.fshub_flight_cursor === undefined || r.fshub_flight_cursor === null ? 0 : n(r.fshub_flight_cursor),
  fshubFlightsAt: nn(r.fshub_flights_at),
  fshubFlightsNote: sn(r.fshub_flights_note),
  fshubAutoComplete: r.fshub_autocomplete === undefined || r.fshub_autocomplete === null ? true : n(r.fshub_autocomplete) !== 0,
  fshubAutoCompleteAt: nn(r.fshub_autocomplete_at),
  // Whatever is stored, a panel never shows less than a day or more than a week.
  showDays: r.show_days === undefined || r.show_days === null ? 7 : Math.min(7, Math.max(1, Math.round(n(r.show_days)))),
  completedChannelId: sn(r.completed_channel_id),
  completedMessageIds: parseJsonArray<string>(r.completed_message_ids, []).map(String),
  departWarningMinutes: r.depart_warning_minutes === undefined || r.depart_warning_minutes === null ? 30 : Math.min(180, Math.max(0, Math.round(n(r.depart_warning_minutes)))),
  liveTracking: r.live_tracking === undefined || r.live_tracking === null ? true : n(r.live_tracking) !== 0,
  flightNumbers: r.flight_numbers !== undefined && r.flight_numbers !== null && n(r.flight_numbers) !== 0,
  safetyPaySince: nn(r.safety_pay_since),
  safetyLossTier1: r.safety_loss_t1 === undefined || r.safety_loss_t1 === null ? 0 : Math.min(100, Math.max(0, n(r.safety_loss_t1))),
  safetyLossTier2: r.safety_loss_t2 === undefined || r.safety_loss_t2 === null ? 0 : Math.min(100, Math.max(0, n(r.safety_loss_t2))),
  payShare: r.pay_share === undefined || r.pay_share === null ? 15 : Math.min(100, Math.max(0, n(r.pay_share))),
  payMinimum: r.pay_minimum === undefined || r.pay_minimum === null ? 2000 : Math.min(500_000, Math.max(0, Math.round(n(r.pay_minimum)))),
  safetyShareTier1: r.safety_share_tier1 === undefined || r.safety_share_tier1 === null ? 8 : Math.min(100, Math.max(0, n(r.safety_share_tier1))),
  safetyShareTier2: r.safety_share_tier2 === undefined || r.safety_share_tier2 === null ? 5 : Math.min(100, Math.max(0, n(r.safety_share_tier2))),
  safetyWarnFpm: r.safety_warn_fpm === undefined || r.safety_warn_fpm === null ? 400 : n(r.safety_warn_fpm),
  safetyTier1Fpm: r.safety_tier1_fpm === undefined || r.safety_tier1_fpm === null ? 500 : n(r.safety_tier1_fpm),
  safetyTier2Fpm: r.safety_tier2_fpm === undefined || r.safety_tier2_fpm === null ? 600 : n(r.safety_tier2_fpm),
  safetyDeductions: r.safety_deductions !== undefined && r.safety_deductions !== null && n(r.safety_deductions) !== 0,
  safetyDivertLandings: r.safety_divert_landings === undefined || r.safety_divert_landings === null ? true : n(r.safety_divert_landings) !== 0,
  layout: s(r.layout) === 'grid' ? 'grid' : 'cards',
  gridDates: s(r.grid_dates) === 'mdy' ? 'mdy' : 'dmy',
  profitSendTo: s(r.profit_send_to) === 'dm' ? 'dm' : s(r.profit_send_to) === 'channel' ? 'channel' : 'here',
  profitChannelId: sn(r.profit_channel_id),
  profitRoleId: sn(r.profit_role_id),
  createdAt: n(r.created_at),
});

const toFollower = (r: Row): PanelFollower => ({
  panelId: n(r.panel_id),
  discordId: s(r.discord_id),
  channelId: s(r.channel_id),
  messageIds: parseJsonArray<string>(r.message_ids, []).map(String),
  createdAt: n(r.created_at),
});

const toFlownFlight = (r: Row): FlownFlight => ({
  flightId: n(r.flight_id),
  pilotId: n(r.pilot_id),
  pilotName: sn(r.pilot_name),
  dep: s(r.dep),
  arr: s(r.arr),
  departedAt: nn(r.departed_at),
  arrivedAt: n(r.arrived_at),
  aircraftIcao: sn(r.aircraft_icao),
  aircraftName: sn(r.aircraft_name),
  scheduleStatus: sn(r.schedule_status),
  landingRate: nn(r.landing_rate),
  callsign: sn(r.callsign),
});

const toHolder = (r: Row): Holder => ({
  discordId: s(r.discord_id),
  username: s(r.username),
  reservedAt: n(r.reserved_at),
  sheetName: sn(r.sheet_name),
  fshubId: nn(r.fshub_id),
  fshubName: sn(r.fshub_name),
});

const toMarketBoard = (r: Row): MarketBoard => ({
  guildId: s(r.guild_id),
  channelId: s(r.channel_id),
  messageIds: parseJsonArray<string>(r.message_ids, []).map(String),
  lastAttemptAt: nn(r.last_attempt_at),
  lastOkAt: nn(r.last_ok_at),
  lastError: sn(r.last_error),
  createdAt: n(r.created_at),
});

const toWeatherBoard = (r: Row): WeatherBoard => ({
  guildId: s(r.guild_id),
  channelId: s(r.channel_id),
  messageIds: parseJsonArray<string>(r.message_ids, []).map(String),
  airports: s(r.airports).split(/\s+/).filter(Boolean),
  lastAttemptAt: nn(r.last_attempt_at),
  lastOkAt: nn(r.last_ok_at),
  lastError: sn(r.last_error),
  createdAt: n(r.created_at),
});

const toHubBoard = (r: Row): HubBoard => ({
  guildId: s(r.guild_id),
  channelId: sn(r.channel_id),
  messageIds: parseJsonArray<string>(r.message_ids, []).map(String),
  hubs: parseJsonArray<string>(r.hubs, []).map(String),
  createdAt: n(r.created_at),
  lastAttemptAt: nn(r.last_attempt_at),
  lastOkAt: nn(r.last_ok_at),
  lastError: sn(r.last_error),
  model: sn(r.model),
  modelAt: nn(r.model_at),
});

const toStoredAirport = (r: Row): StoredAirport => ({
  icao: s(r.icao),
  ogs: n(r.ogs ?? 0),
  pax: n(r.pax ?? 0),
  cargoT: n(r.cargo_t ?? 0),
  gates: n(r.gates ?? 0),
  gatesFree: n(r.gates_free ?? 0),
  pads: n(r.pads ?? 0),
  padsFree: n(r.pads_free ?? 0),
  fbos: n(r.fbos ?? 0),
  fbosFree: n(r.fbos_free ?? 0),
  houses: n(r.houses ?? 0),
  mansions: n(r.mansions ?? 0),
  hotels: n(r.hotels ?? 0),
  checkedAt: n(r.checked_at),
});

const toBankingLink = (r: Row): BankingLink => ({
  discordId: s(r.discord_id),
  step: s(r.step) === 'active' ? 'active' : s(r.step) === 'choose' ? 'choose' : 'await_token',
  tokenSealed: sn(r.token_sealed),
  offered: parseJsonArray<BankingOffered>(r.offered, []).filter((o) => o && typeof o.number === 'string' && typeof o.name === 'string'),
  attempts: n(r.attempts),
  expiresAt: nn(r.expires_at),
  createdAt: n(r.created_at),
  nextPollAt: nn(r.next_poll_at),
  lastOkAt: nn(r.last_ok_at),
});

const toBankingAccount = (r: Row): BankingAccount => ({ discordId: s(r.discord_id), number: s(r.account_number), name: s(r.name), kind: sn(r.kind), lastTxId: nn(r.last_tx_id) });

const toFlightMonitor = (r: Row): FlightMonitor => ({
  id: n(r.id),
  discordId: s(r.discord_id),
  flightNo: s(r.flight_no),
  airline: s(r.airline),
  createdAt: n(r.created_at),
  expiresAt: n(r.expires_at),
  state: s(r.state) === 'airborne' ? 'airborne' : 'waiting',
  nearSent: n(r.near_sent) !== 0,
  dep: sn(r.dep),
  arr: sn(r.arr),
  lastSeenAt: nn(r.last_seen_at),
  misses: n(r.misses),
  groundSeen: n(r.ground_seen),
});

const toJob = (r: Row): Job => ({
  id: n(r.id),
  panelId: n(r.panel_id),
  code: s(r.code),
  sourceKey: s(r.source_key),
  title: sn(r.title),
  aircraft: sn(r.aircraft),
  tailNumber: sn(r.tail_number),
  availableFrom: nn(r.available_from),
  deadline: nn(r.deadline),
  pay: sn(r.pay),
  notes: sn(r.notes),
  distanceNm: nn(r.distance_nm),
  status: s(r.status) as JobStatus,
  firstSeen: n(r.first_seen),
  lastSeen: n(r.last_seen),
  remindedAt: nn(r.reminded_at),
  completedAt: nn(r.completed_at),
  completedBy: sn(r.completed_by),
  completedVia: sn(r.completed_via) === 'fshub' ? 'fshub' : sn(r.completed_via) === 'manager' ? 'manager' : null,
  divertVia: sn(r.divert_via),
});

export class Store {
  constructor(private readonly db: DatabaseSync) {}

  /** Debug build only: reads what the reservation triggers recorded (see `enableAudit`). Null in every other build. */
  private audit: (() => AuditRow[]) | null = null;
  private auditLog: Logger | null = null;

  /**
   * Debug build only. Logs every reservation and backup row that is added, changed or removed, with the call path that did
   * it, however it happened (including by cascade). Never called in a normal build.
   */
  enableAudit(log: Logger): void {
    this.audit = installReservationAudit(this.db);
    this.auditLog = log;
  }

  private flushAudit(sql: string): void {
    if (!this.audit || !this.auditLog) return;
    const rows = this.audit();
    if (rows.length === 0) return;
    const who = callerPath(3);
    for (const r of rows) {
      const leg = r.legNo === null ? '' : ` leg ${r.legNo}`;
      this.auditLog.info(`[dbg] ${r.table === 'job_backups' ? 'BACKUP' : 'RESERVATION'} ${r.op}: ${r.code ?? `job #${r.jobId}`}${leg} ${r.username} (${r.discordId}) <- ${who} | ${sql.replace(/\s+/g, ' ').slice(0, 70)}`);
    }
  }

  /** Run `fn` inside a transaction; rolls back if it throws. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      this.auditLog?.info(`[dbg] ROLLBACK: the reservation changes logged just above in this transaction were undone (${e instanceof Error ? e.message : e})`);
      throw e;
    }
  }

  private closed = false;

  /** True once the database has been closed, so work that is still under way (a slow read finishing after shutdown began) knows to put its result down quietly. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Close the database. Closing it again (a shutdown that comes from two places) does nothing. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.db.close();
  }

  /** The statements already prepared, by their SQL. Preparing one is most of the cost of a small query (about four times its running), and the same few hundred are asked over and over. */
  private readonly statements = new Map<string, StatementSync>();
  /** The most statements kept. The SQL is almost all fixed; the few that vary (a list of IDs of a different length) must not be able to fill memory. */
  private static readonly MAX_STATEMENTS = 400;

  private stmt(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      if (this.statements.size >= Store.MAX_STATEMENTS) this.statements.clear();
      this.statements.set(sql, s);
    }
    return s;
  }

  private get(sql: string, ...p: SQLInputValue[]): Row | undefined {
    return this.stmt(sql).get(...p) as Row | undefined;
  }
  private all(sql: string, ...p: SQLInputValue[]): Row[] {
    return this.stmt(sql).all(...p) as Row[];
  }
  private run(sql: string, ...p: SQLInputValue[]): { changes: number; lastId: number } {
    const r = this.stmt(sql).run(...p);
    if (this.audit) this.flushAudit(sql);
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  /* ------------------------------------------------------------------ panels */

  /**
   * Add a panel. Its 'airline_id' column is a number this hands out (one more than the server's highest),
   * because the column pre-dates panels being named by hand; nothing reads it.
   */
  createPanel(p: { guildId: string; name: string; abbr?: string | null; prefix: string; channelId: string; requiredRoleId?: string | null; now: number }): Panel {
    const { lastId } = this.run(
      `INSERT INTO panels(guild_id, airline_id, airline_name, airline_abbr, prefix, channel_id, required_role_id, created_at)
       VALUES (?, (SELECT COALESCE(MAX(airline_id), 0) + 1 FROM panels WHERE guild_id = ?), ?,?,?,?,?,?)`,
      p.guildId,
      p.guildId,
      p.name,
      p.abbr ?? null,
      p.prefix,
      p.channelId,
      p.requiredRoleId ?? null,
      p.now,
    );
    return this.getPanel(lastId) as Panel;
  }

  getPanel(id: number): Panel | null {
    const r = this.get('SELECT * FROM panels WHERE id = ?', id);
    return r ? toPanel(r) : null;
  }

  /** The panel in a server with this airline name (ignoring capitals), if there is one. */
  getPanelByName(guildId: string, name: string): Panel | null {
    const r = this.get('SELECT * FROM panels WHERE guild_id = ? AND lower(airline_name) = ?', guildId, name.trim().toLowerCase());
    return r ? toPanel(r) : null;
  }

  listPanels(guildId: string): Panel[] {
    return this.all('SELECT * FROM panels WHERE guild_id = ? ORDER BY airline_name', guildId).map(toPanel);
  }

  listAllPanels(): Panel[] {
    return this.all('SELECT * FROM panels ORDER BY id').map(toPanel);
  }

  /** Panels linked to an airline's FsHub roster. */
  listFshubPanels(): Panel[] {
    return this.all('SELECT * FROM panels WHERE fshub_airline_id IS NOT NULL ORDER BY id').map(toPanel);
  }

  updatePanel(
    id: number,
    patch: Partial<{
      channelId: string;
      prefix: string;
      messageIds: string[];
      completedChannelId: string | null;
      completedMessageIds: string[];
      lastRefreshAt: number | null;
      lastRefreshError: string | null;
      lastRefreshNote: string | null;
      requiredRoleId: string | null;
      sheetId: string | null;
      sheetGid: string | null;
      reminderMode: ReminderMode;
      reminderRoleId: string | null;
      reminderCleanup: boolean;
      remindedDay: number | null;
      writeback: boolean;
      fshubAirlineId: number | null;
      fshubAirlineName: string | null;
      fshubSyncedAt: number | null;
      fshubNote: string | null;
      fshubConfirm: boolean;
      fshubFlightCursor: number;
      fshubFlightsAt: number | null;
      fshubFlightsNote: string | null;
      fshubAutoComplete: boolean;
      fshubAutoCompleteAt: number | null;
      showDays: number;
      departWarningMinutes: number;
      liveTracking: boolean;
      flightNumbers: boolean;
      safetyPaySince: number | null;
      safetyLossTier1: number;
      safetyLossTier2: number;
      payShare: number;
      payMinimum: number;
      safetyShareTier1: number;
      safetyShareTier2: number;
      safetyWarnFpm: number;
      safetyTier1Fpm: number;
      safetyTier2Fpm: number;
      safetyDeductions: boolean;
      safetyDivertLandings: boolean;
      layout: 'cards' | 'grid';
      gridDates: 'dmy' | 'mdy';
      profitSendTo: ProfitSendTo;
      profitChannelId: string | null;
      profitRoleId: string | null;
    }>,
  ): void {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.profitSendTo !== undefined) {
      if (patch.profitSendTo !== 'here' && patch.profitSendTo !== 'dm' && patch.profitSendTo !== 'channel') throw new Error(`The preview goes here, to a DM or to a channel, not ${String(patch.profitSendTo)}`);
      sets.push('profit_send_to = ?');
      params.push(patch.profitSendTo);
    }
    if (patch.profitChannelId !== undefined) (sets.push('profit_channel_id = ?'), params.push(patch.profitChannelId));
    if (patch.profitRoleId !== undefined) (sets.push('profit_role_id = ?'), params.push(patch.profitRoleId));
    if (patch.flightNumbers !== undefined) (sets.push('flight_numbers = ?'), params.push(patch.flightNumbers ? 1 : 0));
    if (patch.gridDates !== undefined) {
      if (patch.gridDates !== 'dmy' && patch.gridDates !== 'mdy') throw new Error(`Dates are day first or month first, not ${String(patch.gridDates)}`);
      sets.push('grid_dates = ?');
      params.push(patch.gridDates);
    }
    if (patch.layout !== undefined) {
      if (patch.layout !== 'cards' && patch.layout !== 'grid') throw new Error(`A panel is drawn as cards or a grid, not ${String(patch.layout)}`);
      sets.push('layout = ?');
      params.push(patch.layout);
    }
    if (patch.liveTracking !== undefined) (sets.push('live_tracking = ?'), params.push(patch.liveTracking ? 1 : 0));
    if (patch.departWarningMinutes !== undefined) {
      if (!Number.isInteger(patch.departWarningMinutes) || patch.departWarningMinutes < 0 || patch.departWarningMinutes > 180) {
        throw new Error(`The departure warning is 0 (off) to 180 minutes, not ${patch.departWarningMinutes}`);
      }
      sets.push('depart_warning_minutes = ?');
      params.push(patch.departWarningMinutes);
    }
    if (patch.showDays !== undefined) {
      if (!Number.isInteger(patch.showDays) || patch.showDays < 1 || patch.showDays > 7) throw new Error(`A panel shows 1 to 7 days, not ${patch.showDays}`);
      sets.push('show_days = ?');
      params.push(patch.showDays);
    }
    if (patch.safetyPaySince !== undefined) (sets.push('safety_pay_since = ?'), params.push(patch.safetyPaySince));
    const percent = (v: number) => Math.min(100, Math.max(0, Math.round(v)));
    if (patch.safetyLossTier1 !== undefined) (sets.push('safety_loss_t1 = ?'), params.push(percent(patch.safetyLossTier1)));
    if (patch.safetyLossTier2 !== undefined) (sets.push('safety_loss_t2 = ?'), params.push(percent(patch.safetyLossTier2)));
    if (patch.payShare !== undefined) (sets.push('pay_share = ?'), params.push(percent(patch.payShare)));
    if (patch.payMinimum !== undefined) (sets.push('pay_minimum = ?'), params.push(Math.min(500_000, Math.max(0, Math.round(patch.payMinimum)))));
    if (patch.safetyShareTier1 !== undefined) (sets.push('safety_share_tier1 = ?'), params.push(percent(patch.safetyShareTier1)));
    if (patch.safetyShareTier2 !== undefined) (sets.push('safety_share_tier2 = ?'), params.push(percent(patch.safetyShareTier2)));
    if (patch.safetyWarnFpm !== undefined) (sets.push('safety_warn_fpm = ?'), params.push(Math.round(patch.safetyWarnFpm)));
    if (patch.safetyTier1Fpm !== undefined) (sets.push('safety_tier1_fpm = ?'), params.push(Math.round(patch.safetyTier1Fpm)));
    if (patch.safetyTier2Fpm !== undefined) (sets.push('safety_tier2_fpm = ?'), params.push(Math.round(patch.safetyTier2Fpm)));
    if (patch.safetyDeductions !== undefined) (sets.push('safety_deductions = ?'), params.push(patch.safetyDeductions ? 1 : 0));
    if (patch.safetyDivertLandings !== undefined) (sets.push('safety_divert_landings = ?'), params.push(patch.safetyDivertLandings ? 1 : 0));
    if (patch.fshubAutoComplete !== undefined) (sets.push('fshub_autocomplete = ?'), params.push(patch.fshubAutoComplete ? 1 : 0));
    if (patch.fshubAutoCompleteAt !== undefined) (sets.push('fshub_autocomplete_at = ?'), params.push(patch.fshubAutoCompleteAt));
    if (patch.fshubConfirm !== undefined) (sets.push('fshub_confirm = ?'), params.push(patch.fshubConfirm ? 1 : 0));
    if (patch.fshubFlightCursor !== undefined) (sets.push('fshub_flight_cursor = ?'), params.push(patch.fshubFlightCursor));
    if (patch.fshubFlightsAt !== undefined) (sets.push('fshub_flights_at = ?'), params.push(patch.fshubFlightsAt));
    if (patch.fshubFlightsNote !== undefined) (sets.push('fshub_flights_note = ?'), params.push(patch.fshubFlightsNote));
    if (patch.fshubAirlineId !== undefined) (sets.push('fshub_airline_id = ?'), params.push(patch.fshubAirlineId));
    if (patch.fshubAirlineName !== undefined) (sets.push('fshub_airline_name = ?'), params.push(patch.fshubAirlineName));
    if (patch.fshubSyncedAt !== undefined) (sets.push('fshub_synced_at = ?'), params.push(patch.fshubSyncedAt));
    if (patch.fshubNote !== undefined) (sets.push('fshub_note = ?'), params.push(patch.fshubNote));
    if (patch.reminderCleanup !== undefined) (sets.push('reminder_cleanup = ?'), params.push(patch.reminderCleanup ? 1 : 0));
    if (patch.remindedDay !== undefined) (sets.push('reminded_day = ?'), params.push(patch.remindedDay));
    if (patch.writeback !== undefined) (sets.push('writeback = ?'), params.push(patch.writeback ? 1 : 0));
    if (patch.reminderMode !== undefined) (sets.push('reminder_mode = ?'), params.push(patch.reminderMode));
    if (patch.reminderRoleId !== undefined) (sets.push('reminder_role_id = ?'), params.push(patch.reminderRoleId));
    if (patch.requiredRoleId !== undefined) (sets.push('required_role_id = ?'), params.push(patch.requiredRoleId));
    if (patch.sheetId !== undefined) (sets.push('sheet_id = ?'), params.push(patch.sheetId));
    if (patch.sheetGid !== undefined) (sets.push('sheet_gid = ?'), params.push(patch.sheetGid));
    if (patch.lastRefreshNote !== undefined) (sets.push('last_refresh_note = ?'), params.push(patch.lastRefreshNote));
    if (patch.channelId !== undefined) (sets.push('channel_id = ?'), params.push(patch.channelId));
    if (patch.prefix !== undefined) (sets.push('prefix = ?'), params.push(patch.prefix));
    if (patch.messageIds !== undefined) (sets.push('message_ids = ?'), params.push(JSON.stringify(patch.messageIds)));
    if (patch.completedChannelId !== undefined) (sets.push('completed_channel_id = ?'), params.push(patch.completedChannelId));
    if (patch.completedMessageIds !== undefined) (sets.push('completed_message_ids = ?'), params.push(JSON.stringify(patch.completedMessageIds)));
    if (patch.lastRefreshAt !== undefined) (sets.push('last_refresh_at = ?'), params.push(patch.lastRefreshAt));
    if (patch.lastRefreshError !== undefined) (sets.push('last_refresh_error = ?'), params.push(patch.lastRefreshError));
    if (sets.length === 0) return;
    this.run(`UPDATE panels SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }

  /** Delete a panel and, by cascade, its jobs, legs, reservations and DM sessions. */
  deletePanel(id: number): boolean {
    return this.run('DELETE FROM panels WHERE id = ?', id).changes > 0;
  }

  /** Hand out the next job code for a panel (DMO-001, DMO-002, ...), never one of `spoken` (about to be given to another). Call inside a transaction. */
  allocateCode(panelId: number, spoken: ReadonlySet<string> = new Set()): string {
    const p = this.getPanel(panelId);
    if (!p) throw new Error(`No panel ${panelId}`);
    // A flight number from the schedule may already be using what would be next (a sheet that numbers flights `WA-005`),
    // so skip any that is taken.
    for (let seq = p.nextSeq; ; seq++) {
      const code = `${p.prefix}-${String(seq).padStart(3, '0')}`;
      if (spoken.has(code) || this.getJobByCode(panelId, code)) continue;
      this.run('UPDATE panels SET next_seq = ? WHERE id = ?', seq + 1, panelId);
      return code;
    }
  }

  /** Give a flight a different ID (an airline's flight number replacing the automatic one). Call inside a transaction. */
  setJobCode(jobId: number, code: string): void {
    this.run('UPDATE jobs SET code = ? WHERE id = ?', code, jobId);
  }

  /** What a write to the sheet needs to know of the flight with this key, to find its row again when rows have moved. */
  flightHint(panelId: number, sourceKey: string): FlightHint | null {
    const job = this.getJobBySourceKey(panelId, sourceKey);
    if (!job) return null;
    const routeDay = sourceKey.replace(/#.*$/, '');
    // Only the others still open are counted with this one. A finished or cancelled flight can outlive its row in the sheet, and counting it
    // would then hold up every write to the flights that are left; its row, while it is there, is closed to writes anyway.
    // (A route and day has no `%` or `_` in it, so it can stand in a LIKE as it is.)
    const sameRouteDay = `FROM jobs WHERE panel_id = ? AND id != ? AND status != 'removed' AND source_key NOT LIKE '%#gone-%' AND (source_key = ? OR source_key LIKE ?)`;
    const args = [panelId, job.id, routeDay, `${routeDay}#%`] as const;
    const others = this.all(`SELECT available_from, deadline ${sameRouteDay} AND status = 'open'`, ...args);
    const at = (v: unknown) => (v === null || v === undefined ? null : n(v));
    const sameWindow = (r: Row) => at(r.available_from) === job.availableFrom && at(r.deadline) === job.deadline;
    // The names the others have in the sheet are asked for whether they are open or not, and whether or not their row could be read last
    // time: a pilot's finished flight still has their name on its row, and so has one whose row is being put right.
    const named = (table: string, column: string) =>
      this.all(
        `SELECT t.${column} AS name, j.available_from, j.deadline FROM ${table} t JOIN jobs j ON j.id = t.job_id
         WHERE t.${column} IS NOT NULL AND t.${column} != '' AND j.panel_id = ? AND j.id != ? AND j.status != 'removed' AND (j.source_key = ? OR j.source_key LIKE ?)`,
        ...args,
      );
    const pilotRows = [...named('job_legs', 'sheet_holder'), ...named('leg_reservations', 'sheet_name')];
    const backupRows = named('job_backups', 'sheet_name');
    const set = (rows: Row[]) => new Set(rows.map((r) => s(r.name).trim().toLowerCase()));
    return {
      code: job.code,
      // Anything but the bot's own `ABC-012` is a number the schedule gave the flight, which its row should still carry.
      ownNumber: !new RegExp(`^${(this.getPanel(panelId)?.prefix ?? '').replace(/[^A-Za-z0-9]/g, '')}-\\d{3,}$`).test(job.code),
      availableFrom: job.availableFrom,
      deadline: job.deadline,
      aircraft: job.aircraft,
      removed: job.status === 'removed',
      setAside: sourceKey.includes('#gone-'),
      known: others.length + 1,
      twins: others.filter(sameWindow).length + (job.status === 'open' ? 1 : 0),
      names: { pilots: set(pilotRows), backups: set(backupRows), twinPilots: set(pilotRows.filter(sameWindow)), twinBackups: set(backupRows.filter(sameWindow)) },
    };
  }

  /** Move a flight to the key of the row it is on now. Call inside a transaction. */
  setJobSourceKey(jobId: number, sourceKey: string): void {
    this.run('UPDATE jobs SET source_key = ? WHERE id = ?', sourceKey, jobId);
  }

  /* ------------------------------------------------------------------ jobs and legs */

  insertJob(j: NewJob): Job {
    const { lastId } = this.run(
      `INSERT INTO jobs(panel_id, code, source_key, title, aircraft, tail_number, available_from, deadline, pay, notes, distance_nm, status, first_seen, last_seen, completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      j.panelId,
      j.code,
      j.sourceKey,
      j.title,
      j.aircraft,
      j.tailNumber ?? null,
      j.availableFrom,
      j.deadline,
      j.pay,
      j.notes,
      j.distanceNm ?? null,
      j.status,
      j.now,
      j.now,
      j.completedAt ?? null,
    );
    return this.getJob(lastId) as Job;
  }

  getJob(id: number): Job | null {
    const r = this.get('SELECT * FROM jobs WHERE id = ?', id);
    return r ? toJob(r) : null;
  }

  getJobByCode(panelId: number, code: string): Job | null {
    const r = this.get('SELECT * FROM jobs WHERE panel_id = ? AND code = ?', panelId, code);
    return r ? toJob(r) : null;
  }

  getJobBySourceKey(panelId: number, sourceKey: string): Job | null {
    const r = this.get('SELECT * FROM jobs WHERE panel_id = ? AND source_key = ?', panelId, sourceKey);
    return r ? toJob(r) : null;
  }

  updateJob(
    id: number,
    patch: Partial<Pick<Job, 'title' | 'aircraft' | 'tailNumber' | 'availableFrom' | 'deadline' | 'pay' | 'notes' | 'distanceNm' | 'status' | 'lastSeen' | 'remindedAt' | 'completedAt' | 'completedBy' | 'completedVia' | 'divertVia'>>,
  ): void {
    const cols: Array<[string, SQLInputValue | undefined]> = [
      ['reminded_at', patch.remindedAt],
      ['completed_at', patch.completedAt],
      ['completed_by', patch.completedBy],
      ['completed_via', patch.completedVia],
      ['divert_via', patch.divertVia],
      ['title', patch.title],
      ['aircraft', patch.aircraft],
      ['tail_number', patch.tailNumber],
      ['available_from', patch.availableFrom],
      ['deadline', patch.deadline],
      ['pay', patch.pay],
      ['notes', patch.notes],
      ['distance_nm', patch.distanceNm],
      ['status', patch.status],
      ['last_seen', patch.lastSeen],
    ];
    const present = cols.filter(([, v]) => v !== undefined);
    if (present.length === 0) return;
    this.run(`UPDATE jobs SET ${present.map(([c]) => `${c} = ?`).join(', ')} WHERE id = ?`, ...present.map(([, v]) => v as SQLInputValue), id);
  }

  listJobs(panelId: number, status?: JobStatus): Job[] {
    return (
      status
        ? this.all('SELECT * FROM jobs WHERE panel_id = ? AND status = ? ORDER BY id', panelId, status)
        : this.all('SELECT * FROM jobs WHERE panel_id = ? ORDER BY id', panelId)
    ).map(toJob);
  }

  /**
   * When each of a panel's flights (those not taken off its schedule) opens and closes, and nothing else: the Operations Update looks at this every minute, and it
   * grows with every flight the airline has ever had, so it is not worth reading whole rows for.
   */
  listFlightWindows(panelId: number): Array<{ availableFrom: number | null; deadline: number | null }> {
    return this.all("SELECT available_from, deadline FROM jobs WHERE panel_id = ? AND status != 'removed'", panelId).map((r) => ({ availableFrom: nn(r.available_from), deadline: nn(r.deadline) }));
  }

  listLegs(jobId: number): Leg[] {
    return this.all('SELECT * FROM job_legs WHERE job_id = ? ORDER BY leg_no', jobId).map((r) => ({
      jobId: n(r.job_id),
      legNo: n(r.leg_no),
      dep: s(r.dep),
      arr: s(r.arr),
      sheetHolder: sn(r.sheet_holder),
    }));
  }

  insertLeg(jobId: number, legNo: number, dep: string, arr: string, sheetHolder: string | null = null): void {
    this.run('INSERT INTO job_legs(job_id, leg_no, dep, arr, sheet_holder) VALUES (?,?,?,?,?)', jobId, legNo, dep, arr, sheetHolder);
  }

  /* ------------------------------------------------------------------ sheet changes to try again */

  /** Keep a change to try again. It replaces any waiting change to the same cell of the same flight, which it has overtaken. */
  addSheetRetry(r: Omit<SheetRetry, 'id'>): number {
    const cell = r.kind.endsWith('-backup') ? ['claim-backup', 'unclaim-backup', 'rename-backup'] : ['claim', 'unclaim', 'rename', 'complete'];
    this.run(
      `DELETE FROM sheet_retries WHERE panel_id = ? AND job_id = ? AND kind IN (${cell.map(() => '?').join(',')})`,
      r.panelId,
      r.jobId,
      ...cell,
    );
    return this.run(
      'INSERT INTO sheet_retries(panel_id, kind, job_id, discord_id, source_key, code, name, old_name, flights, due_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      r.panelId,
      r.kind,
      r.jobId,
      r.discordId,
      r.sourceKey,
      r.code,
      r.name,
      r.oldName,
      r.flights.length > 0 ? JSON.stringify(r.flights) : null,
      r.dueAt,
      r.createdAt,
    ).lastId;
  }

  /** The waiting changes whose time has come, oldest first. One dated far ahead (the PC's clock was put back since) is due too. */
  listDueSheetRetries(now: number): SheetRetry[] {
    return this.all('SELECT * FROM sheet_retries WHERE due_at <= ? OR created_at > ? ORDER BY id', now, now + 3_600_000).map((r) => ({
      id: n(r.id),
      panelId: n(r.panel_id),
      kind: s(r.kind) as SheetRetryKind,
      jobId: n(r.job_id),
      discordId: r.discord_id === null ? null : s(r.discord_id),
      sourceKey: s(r.source_key),
      code: s(r.code),
      name: s(r.name),
      oldName: r.old_name === null ? null : s(r.old_name),
      flights: r.flights === null ? [] : (JSON.parse(s(r.flights)) as number[]),
      dueAt: n(r.due_at),
      createdAt: n(r.created_at),
    }));
  }

  deleteSheetRetry(id: number): void {
    this.run('DELETE FROM sheet_retries WHERE id = ?', id);
  }

  /* ------------------------------------------------------------------ flights given up, whose managers are to be told */

  private toCoverWatch(r: Row): CoverWatch {
    const list = <T>(text: string): T[] => {
      try {
        const v: unknown = JSON.parse(text);
        return Array.isArray(v) ? (v as T[]) : [];
      } catch {
        return [];
      }
    };
    return {
      jobId: n(r.job_id),
      panelId: n(r.panel_id),
      dueAt: n(r.due_at),
      gaveUpAt: n(r.gave_up_at),
      discordId: s(r.discord_id),
      legNos: list<number>(s(r.legs)).filter((x) => Number.isInteger(x)),
      sheetNames: list<string>(s(r.names)).filter((x) => typeof x === 'string'),
      backupId: sn(r.backup_id),
    };
  }

  /**
   * Keep a flight a pilot gave up, to tell its managers. A flight already waiting keeps the legs and names it had, with these added; the time, the
   * pilot and the backup are the latest's (what the flight is now, not what it was a moment ago).
   */
  saveCoverWatch(w: CoverWatch): void {
    const before = this.getCoverWatch(w.jobId);
    const legs = [...new Set([...(before?.legNos ?? []), ...w.legNos])].sort((a, b) => a - b);
    const names = [...new Set([...(before?.sheetNames ?? []), ...w.sheetNames])];
    this.run(
      `INSERT INTO cover_watches(job_id, panel_id, due_at, gave_up_at, discord_id, legs, names, backup_id) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(job_id) DO UPDATE SET panel_id = excluded.panel_id, due_at = excluded.due_at, gave_up_at = excluded.gave_up_at, discord_id = excluded.discord_id,
         legs = excluded.legs, names = excluded.names, backup_id = excluded.backup_id`,
      w.jobId,
      w.panelId,
      w.dueAt,
      w.gaveUpAt,
      w.discordId,
      JSON.stringify(legs),
      JSON.stringify(names),
      w.backupId,
    );
  }

  getCoverWatch(jobId: number): CoverWatch | null {
    const r = this.get('SELECT * FROM cover_watches WHERE job_id = ?', jobId);
    return r ? this.toCoverWatch(r) : null;
  }

  /** The flights whose managers are due to be told, oldest first. */
  listDueCoverWatches(now: number): CoverWatch[] {
    return this.all('SELECT * FROM cover_watches WHERE due_at <= ? ORDER BY due_at, job_id', now).map((r) => this.toCoverWatch(r));
  }

  deleteCoverWatch(jobId: number): void {
    this.run('DELETE FROM cover_watches WHERE job_id = ?', jobId);
  }

  setLegSheetHolder(jobId: number, legNo: number, sheetHolder: string | null): void {
    this.run('UPDATE job_legs SET sheet_holder = ? WHERE job_id = ? AND leg_no = ?', sheetHolder, jobId, legNo);
  }

  /** Remove a leg; any reservation on it goes with it. */
  deleteLeg(jobId: number, legNo: number): void {
    this.run('DELETE FROM job_legs WHERE job_id = ? AND leg_no = ?', jobId, legNo);
  }

  /** A job with each leg and who holds it. Null if it doesn't exist. */
  getJobView(jobId: number): JobView | null {
    const job = this.getJob(jobId);
    if (!job) return null;
    return { job, legs: this.legViews([jobId]).get(jobId) ?? [], backup: this.backupViews([jobId]).get(jobId) ?? null };
  }

  /** Open jobs for a panel with their legs, holders and backup pilots, soonest deadline first. */
  listOpenJobViews(panelId: number): JobView[] {
    const jobs = this.all(
      `SELECT * FROM jobs WHERE panel_id = ? AND status = 'open'
       ORDER BY (deadline IS NULL), deadline, id`,
      panelId,
    ).map(toJob);
    const ids = jobs.map((j) => j.id);
    const legs = this.legViews(ids);
    const backups = this.backupViews(ids);
    return jobs.map((job) => ({ job, legs: legs.get(job.id) ?? [], backup: backups.get(job.id) ?? null }));
  }

  /** The backup pilot of each of these jobs that has one. */
  private backupViews(jobIds: number[]): Map<number, Holder> {
    const out = new Map<number, Holder>();
    if (jobIds.length === 0) return out;
    const marks = jobIds.map(() => '?').join(',');
    for (const r of this.all(
      `SELECT b.job_id, b.discord_id, b.username, b.created_at AS reserved_at, NULL AS sheet_name, p.fshub_id, p.fshub_name
       FROM job_backups b LEFT JOIN pilot_ids p ON p.discord_id = b.discord_id
       WHERE b.job_id IN (${marks})`,
      ...jobIds,
    )) {
      out.set(n(r.job_id), toHolder(r));
    }
    return out;
  }

  /** Put someone down as the backup for a job. False if the job already has a backup (nothing is changed). Call inside a transaction. */
  setBackup(jobId: number, discordId: string, username: string, now: number): boolean {
    return this.run('INSERT OR IGNORE INTO job_backups(job_id, discord_id, username, created_at) VALUES (?,?,?,?)', jobId, discordId, username, now).changes > 0;
  }

  /**
   * Remember what happened when this bot looked at the sheet's Backup Pilot cell for a job's backup: the name it wrote there, or an empty string
   * for "looked, and wrote nothing" (the sheet names someone else, or shows the flight finished), so that it is not looked at again. Null is "not
   * looked at yet".
   */
  setBackupSheetName(jobId: number, discordId: string, name: string | null): void {
    this.run('UPDATE job_backups SET sheet_name = ? WHERE job_id = ? AND discord_id = ?', name, jobId, discordId);
  }

  /** The name this bot wrote in the sheet for a job's backup, and the job's key in the sheet; null if there is no backup or nothing was written. */
  getBackupSheetName(jobId: number): { name: string; sourceKey: string; discordId: string } | null {
    const r = this.get("SELECT b.sheet_name, b.discord_id, j.source_key FROM job_backups b JOIN jobs j ON j.id = b.job_id WHERE b.job_id = ? AND b.sheet_name IS NOT NULL AND b.sheet_name <> ''", jobId);
    return r ? { name: s(r.sheet_name), sourceKey: s(r.source_key), discordId: s(r.discord_id) } : null;
  }

  /** The names this bot has written in sheets for this person as a backup, with the flight each is against (open flights only). */
  listSheetBackupsByUser(discordId: string): Array<{ panelId: number; jobId: number; sourceKey: string; sheetName: string }> {
    return this.all(
      `SELECT j.panel_id, j.id AS job_id, j.source_key, b.sheet_name FROM job_backups b JOIN jobs j ON j.id = b.job_id
       WHERE b.discord_id = ? AND b.sheet_name IS NOT NULL AND b.sheet_name <> '' AND j.status = 'open'`,
      discordId,
    ).map((r) => ({ panelId: n(r.panel_id), jobId: n(r.job_id), sourceKey: s(r.source_key), sheetName: s(r.sheet_name) }));
  }

  /**
   * The open flights of a panel that have a backup pilot whose name this bot has never tried to put in the sheet (they were put down before it
   * wrote backups there, or the sheet could not be reached then), oldest first. Only flights of one leg: a sheet row is one leg.
   */
  listUnloggedBackups(panelId: number): Array<{ jobId: number; discordId: string; username: string; sourceKey: string; code: string }> {
    return this.all(
      `SELECT j.id AS job_id, j.source_key, j.code, b.discord_id, b.username FROM job_backups b JOIN jobs j ON j.id = b.job_id
       WHERE j.panel_id = ? AND j.status = 'open' AND b.sheet_name IS NULL
         AND (SELECT COUNT(*) FROM job_legs l WHERE l.job_id = j.id) = 1
       ORDER BY b.created_at, j.id`,
      panelId,
    ).map((r) => ({ jobId: n(r.job_id), discordId: s(r.discord_id), username: s(r.username), sourceKey: s(r.source_key), code: s(r.code) }));
  }

  /** The ids of this panel's open flights that have a backup pilot. */
  listBackedJobIds(panelId: number): Set<number> {
    return new Set(
      this.all(`SELECT b.job_id FROM job_backups b JOIN jobs j ON j.id = b.job_id WHERE j.panel_id = ? AND j.status = 'open'`, panelId).map((r) => n(r.job_id)),
    );
  }

  /** Take the backup off a job. With `discordId`, only if that person is the backup. True if one was removed. */
  deleteBackup(jobId: number, discordId?: string): boolean {
    return discordId === undefined
      ? this.run('DELETE FROM job_backups WHERE job_id = ?', jobId).changes > 0
      : this.run('DELETE FROM job_backups WHERE job_id = ? AND discord_id = ?', jobId, discordId).changes > 0;
  }

  /** The open flights of a panel one person is the backup for. */
  listBackupsByUser(panelId: number, discordId: string): JobView[] {
    const jobs = this.all(
      `SELECT j.* FROM jobs j JOIN job_backups b ON b.job_id = j.id
       WHERE j.panel_id = ? AND j.status = 'open' AND b.discord_id = ?
       ORDER BY (j.deadline IS NULL), j.deadline, j.id`,
      panelId,
      discordId,
    ).map(toJob);
    const ids = jobs.map((j) => j.id);
    const legs = this.legViews(ids);
    const backups = this.backupViews(ids);
    return jobs.map((job) => ({ job, legs: legs.get(job.id) ?? [], backup: backups.get(job.id) ?? null }));
  }

  /** Flights the airline's schedule marked completed since `since`, most recently completed first. */
  listCompletedJobViews(panelId: number, since: number): JobView[] {
    const jobs = this.all(
      `SELECT * FROM jobs WHERE panel_id = ? AND completed_at IS NOT NULL AND completed_at > ?
       ORDER BY completed_at DESC, id DESC`,
      panelId,
      since,
    ).map(toJob);
    const legs = this.legViews(jobs.map((j) => j.id));
    return jobs.map((job) => ({ job, legs: legs.get(job.id) ?? [] }));
  }

  private legViews(jobIds: number[]): Map<number, LegView[]> {
    const out = new Map<number, LegView[]>();
    if (jobIds.length === 0) return out;
    const marks = jobIds.map(() => '?').join(',');
    const rows = this.all(
      `SELECT l.job_id, l.leg_no, l.dep, l.arr, l.sheet_holder, r.discord_id, r.username, r.reserved_at, r.sheet_name, p.fshub_id, p.fshub_name
       FROM job_legs l LEFT JOIN leg_reservations r ON r.job_id = l.job_id AND r.leg_no = l.leg_no
       LEFT JOIN pilot_ids p ON p.discord_id = r.discord_id
       WHERE l.job_id IN (${marks}) ORDER BY l.job_id, l.leg_no`,
      ...jobIds,
    );
    for (const r of rows) {
      const jobId = n(r.job_id);
      const list = out.get(jobId) ?? [];
      list.push({
        jobId,
        legNo: n(r.leg_no),
        dep: s(r.dep),
        arr: s(r.arr),
        sheetHolder: sn(r.sheet_holder),
        holder: r.discord_id == null ? null : toHolder(r),
      });
      out.set(jobId, list);
    }
    return out;
  }

  /** Open jobs whose deadline has passed. Returns the panels affected. */
  expireDueJobs(now: number): number[] {
    const panels = this.all(`SELECT DISTINCT panel_id FROM jobs WHERE status = 'open' AND deadline IS NOT NULL AND deadline <= ?`, now).map((r) => n(r.panel_id));
    if (panels.length > 0) this.run(`UPDATE jobs SET status = 'expired' WHERE status = 'open' AND deadline IS NOT NULL AND deadline <= ?`, now);
    return panels;
  }

  /** Forget finished jobs (expired or removed) a while after they ended. */
  deleteStaleJobs(now: number, olderThanMs: number): number {
    return this.run(
      `DELETE FROM jobs WHERE status != 'open' AND COALESCE(deadline, last_seen) < ?`,
      now - olderThanMs,
    ).changes;
  }

  /* ------------------------------------------------------------------ reservations */

  getHolder(jobId: number, legNo: number): Holder | null {
    const r = this.get(
      `SELECT r.*, p.fshub_id, p.fshub_name FROM leg_reservations r LEFT JOIN pilot_ids p ON p.discord_id = r.discord_id
       WHERE r.job_id = ? AND r.leg_no = ?`,
      jobId,
      legNo,
    );
    return r ? toHolder(r) : null;
  }

  /** Remember the name the bot wrote against a reservation in the airline's sheet (null if it didn't, or took it out). */
  setReservationSheetName(jobId: number, legNo: number, sheetName: string | null): void {
    this.run('UPDATE leg_reservations SET sheet_name = ? WHERE job_id = ? AND leg_no = ?', sheetName, jobId, legNo);
  }

  /** Reservations a person holds on open jobs where the bot wrote their name in the sheet. */
  listSheetReservationsByUser(discordId: string): Array<{ jobId: number; legNo: number; panelId: number; sourceKey: string; sheetName: string }> {
    return this.all(
      `SELECT r.job_id, r.leg_no, r.sheet_name, j.panel_id, j.source_key
       FROM leg_reservations r JOIN jobs j ON j.id = r.job_id
       WHERE r.discord_id = ? AND r.sheet_name IS NOT NULL AND j.status = 'open'
       ORDER BY r.job_id, r.leg_no`,
      discordId,
    ).map((r) => ({ jobId: n(r.job_id), legNo: n(r.leg_no), panelId: n(r.panel_id), sourceKey: s(r.source_key), sheetName: s(r.sheet_name) }));
  }

  /** The names the bot has written in a panel's sheet for pilots and for backups, on its open flights, with who they are (to see which have no FsHub ID beside them yet). */
  listSheetWrittenByPanel(panelId: number): { pilots: Array<{ sourceKey: string; discordId: string; sheetName: string }>; backups: Array<{ sourceKey: string; discordId: string; sheetName: string }> } {
    const pilots = this.all(
      `SELECT j.source_key, r.discord_id, r.sheet_name FROM leg_reservations r JOIN jobs j ON j.id = r.job_id
       WHERE j.panel_id = ? AND j.status = 'open' AND r.sheet_name IS NOT NULL AND r.sheet_name <> '' ORDER BY j.id`,
      panelId,
    ).map((r) => ({ sourceKey: s(r.source_key), discordId: s(r.discord_id), sheetName: s(r.sheet_name) }));
    const backups = this.all(
      `SELECT j.source_key, b.discord_id, b.sheet_name FROM job_backups b JOIN jobs j ON j.id = b.job_id
       WHERE j.panel_id = ? AND j.status = 'open' AND b.sheet_name IS NOT NULL AND b.sheet_name <> '' ORDER BY j.id`,
      panelId,
    ).map((r) => ({ sourceKey: s(r.source_key), discordId: s(r.discord_id), sheetName: s(r.sheet_name) }));
    return { pilots, backups };
  }

  /** Every name the bot has written into a sheet for this person (a name they later changed is still on the flights it was written to). */
  listSheetNamesByUser(discordId: string): string[] {
    return this.all('SELECT DISTINCT sheet_name FROM leg_reservations WHERE discord_id = ? AND sheet_name IS NOT NULL ORDER BY sheet_name', discordId).map((r) => s(r.sheet_name));
  }

  /** Install-level bookkeeping. */
  getKv(key: string): string | null {
    const r = this.get('SELECT value FROM kv WHERE key = ?', key);
    return r ? s(r.value) : null;
  }

  setKv(key: string, value: string): void {
    this.run('INSERT INTO kv(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  deleteKv(key: string): void {
    this.run('DELETE FROM kv WHERE key = ?', key);
  }

  /** Every piece of bookkeeping whose key starts this way. */
  listKvStartingWith(prefix: string): Array<{ key: string; value: string }> {
    return this.all('SELECT key, value FROM kv WHERE substr(key, 1, ?) = ?', prefix.length, prefix).map((r) => ({ key: s(r.key), value: s(r.value) }));
  }

  /** Every name pilots have in airline sheets, with whose it is. */
  listPilotNames(): Array<{ discordId: string; name: string }> {
    return this.all('SELECT discord_id, name FROM pilot_names').map((r) => ({ discordId: s(r.discord_id), name: s(r.name) }));
  }

  /** Every FsHub pilot ID saved, with whose it is. */
  listPilotIds(): Array<{ discordId: string; fshubId: number }> {
    return this.all('SELECT discord_id, fshub_id FROM pilot_ids').map((r) => ({ discordId: s(r.discord_id), fshubId: n(r.fshub_id) }));
  }

  /** What a pilot is called in airline sheets, if they have said (or the bot has guessed). */
  getPilotName(discordId: string): string | null {
    const r = this.get('SELECT name FROM pilot_names WHERE discord_id = ?', discordId);
    return r ? s(r.name) : null;
  }

  setPilotName(discordId: string, name: string, now: number): void {
    this.run(
      `INSERT INTO pilot_names(discord_id, name, updated_at) VALUES (?,?,?)
       ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
      discordId,
      name,
      now,
    );
  }

  /** The FsHub pilot ID a person has given, if they have. */
  getPilotId(discordId: string): number | null {
    const r = this.get('SELECT fshub_id FROM pilot_ids WHERE discord_id = ?', discordId);
    return r ? n(r.fshub_id) : null;
  }

  /** What the bot has saved for a person: the FsHub ID, the name FsHub has for it, and who supplied it. */
  getPilotLink(discordId: string): PilotLink | null {
    const r = this.get('SELECT fshub_id, fshub_name, source FROM pilot_ids WHERE discord_id = ?', discordId);
    return r ? { fshubId: n(r.fshub_id), name: sn(r.fshub_name), source: s(r.source) === 'roster' ? 'roster' : 'typed' } : null;
  }

  /**
   * Save the FsHub pilot ID a person gave, with the name FsHub has for it if that was looked up. It
   * replaces whatever was saved before, including an ID that came from a roster.
   */
  setPilotId(discordId: string, fshubId: number, now: number, name: string | null = null): void {
    this.run(
      `INSERT INTO pilot_ids(discord_id, fshub_id, updated_at, fshub_name, source) VALUES (?,?,?,?, 'typed')
       ON CONFLICT(discord_id) DO UPDATE SET fshub_id = excluded.fshub_id, updated_at = excluded.updated_at,
         fshub_name = excluded.fshub_name, source = 'typed'`,
      discordId,
      fshubId,
      now,
      name,
    );
  }

  /** The SimBrief pilot ID a person has given, if they have (optional, unlike the FsHub one). */
  getSimbriefId(discordId: string): number | null {
    const r = this.get('SELECT simbrief_id FROM pilot_ids WHERE discord_id = ?', discordId);
    return r ? nn(r.simbrief_id) : null;
  }

  /** Save or clear (null) the SimBrief pilot ID a person gave. Only ever called alongside `setPilotId`/`rememberPilotId` on the
   *  same form submission, so the row this updates already exists. */
  setSimbriefId(discordId: string, simbriefId: number | null, now: number): void {
    this.run('UPDATE pilot_ids SET simbrief_id = ?, updated_at = ? WHERE discord_id = ?', simbriefId, now, discordId);
  }

  /** Every pilot already on file (has saved an FsHub pilot ID) with no SimBrief pilot ID saved - the one-time reminder
   *  DM (services/simbriefReminder.ts) uses this to find who to nudge. */
  listPilotIdsMissingSimbrief(): string[] {
    return this.all('SELECT discord_id FROM pilot_ids WHERE simbrief_id IS NULL').map((r) => s(r.discord_id));
  }

  /**
   * Take what an airline's FsHub roster says about who is who. Someone with no saved ID gets the
   * roster's; one whose ID came from a roster before is brought up to date. An ID a pilot typed
   * themselves is never replaced (the roster only refreshes the name beside it when it agrees).
   * Returns the people whose saved details changed.
   */
  applyRosterLinks(links: RosterLink[], now: number): string[] {
    const changed: string[] = [];
    this.tx(() => {
      // Every linked pilot's current row, in one query rather than one per pilot (the roster sync reads the whole roster each time).
      const ids = [...new Set(links.map((l) => l.discordId))];
      const known = new Map(
        ids.length === 0 ? [] : this.all(`SELECT discord_id, fshub_id, fshub_name, source FROM pilot_ids WHERE discord_id IN (${ids.map(() => '?').join(',')})`, ...ids).map((r): [string, Row] => [s(r.discord_id), r]),
      );
      for (const link of links) {
        const cur = known.get(link.discordId);
        if (!cur) {
          this.run(`INSERT INTO pilot_ids(discord_id, fshub_id, updated_at, fshub_name, source) VALUES (?,?,?,?, 'roster')`, link.discordId, link.fshubId, now, link.name);
          changed.push(link.discordId);
          continue;
        }
        const sameId = n(cur.fshub_id) === link.fshubId;
        if (s(cur.source) === 'typed' && !sameId) continue; // what the pilot typed wins
        if (sameId && sn(cur.fshub_name) === link.name) continue; // nothing new
        this.run('UPDATE pilot_ids SET fshub_id = ?, fshub_name = ?, updated_at = ? WHERE discord_id = ?', link.fshubId, link.name, now, link.discordId);
        changed.push(link.discordId);
      }
    });
    return changed;
  }

  /** Another Discord account that an airline's FsHub roster says this FsHub pilot is, if there is one. */
  rosterOwnerOf(fshubId: number, exceptDiscordId: string): string | null {
    const r = this.get(`SELECT discord_id FROM pilot_ids WHERE fshub_id = ? AND source = 'roster' AND discord_id != ? LIMIT 1`, fshubId, exceptDiscordId);
    return r ? s(r.discord_id) : null;
  }

  /** The Discord accounts that have this FsHub pilot ID saved, and whether each got it from the airline's roster or typed it. */
  discordAccountsForFshubId(fshubId: number): Array<{ discordId: string; source: 'roster' | 'typed' }> {
    return this.all('SELECT discord_id, source FROM pilot_ids WHERE fshub_id = ? ORDER BY discord_id', fshubId).map((r) => ({
      discordId: s(r.discord_id),
      source: s(r.source) === 'roster' ? ('roster' as const) : ('typed' as const),
    }));
  }

  /* ------------------------------------------------------------------ remarks on very hard landings */

  /** Has the bot already dealt with this FsHub flight (told the pilot, or decided not to)? */
  /* ------------------------------------------------------------------ landing limits by aircraft */

  /** The types of aircraft (ICAO codes, upper case) the airline's recent FsHub flights were flown in, the ones the bot still keeps. */
  listFlownAircraftTypes(panelId: number): string[] {
    return this.all('SELECT DISTINCT aircraft_icao FROM fshub_flights WHERE panel_id = ? AND aircraft_icao IS NOT NULL ORDER BY aircraft_icao', panelId).map((r) => s(r.aircraft_icao).toUpperCase());
  }

  /** The landing safety policy of a panel with the limits its aircraft types have of their own, or null while safety pay is off for it. */
  safetyPolicy(panel: Panel): SafetyPolicy | null {
    return panel.safetyPaySince === null ? null : safetyPolicyOf(panel, this.listSafetyLimits(panel.id));
  }

  /** The landing limits aircraft types of this panel have of their own, by ICAO code (upper case). A type that is not here uses the panel's default limits. */
  listSafetyLimits(panelId: number): Map<string, SafetyLimits> {
    const out = new Map<string, SafetyLimits>();
    for (const r of this.all('SELECT aircraft, warn_fpm, tier1_fpm, tier2_fpm FROM safety_limits WHERE panel_id = ? ORDER BY aircraft', panelId)) {
      out.set(s(r.aircraft), { warn: n(r.warn_fpm), tier1: n(r.tier1_fpm), tier2: n(r.tier2_fpm) });
    }
    return out;
  }

  /** Give an aircraft type limits of its own (its ICAO code is kept in upper case). */
  setSafetyLimits(panelId: number, aircraft: string, limits: SafetyLimits, now: number): void {
    this.run(
      `INSERT INTO safety_limits(panel_id, aircraft, warn_fpm, tier1_fpm, tier2_fpm, updated_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(panel_id, aircraft) DO UPDATE SET warn_fpm = excluded.warn_fpm, tier1_fpm = excluded.tier1_fpm, tier2_fpm = excluded.tier2_fpm, updated_at = excluded.updated_at`,
      panelId,
      aircraft.trim().toUpperCase(),
      Math.round(limits.warn),
      Math.round(limits.tier1),
      Math.round(limits.tier2),
      now,
    );
  }

  /** Take an aircraft type's own limits away, so it uses the panel's default again. True if it had some. */
  clearSafetyLimits(panelId: number, aircraft: string): boolean {
    return this.run('DELETE FROM safety_limits WHERE panel_id = ? AND aircraft = ?', panelId, aircraft.trim().toUpperCase()).changes > 0;
  }

  /**
   * What has been done about a Warning, Tier 1 or Tier 2 landing so far, or null if nothing has: whether the pilot was sent the safety notice (`sent`) or could not be
   * (`closed`, their DMs are closed), null while they have not been tried, whether a row was written to the CSV, and whether the managers were told.
   */
  getSafetyLanding(panelId: number, flightId: number): { told: 'sent' | 'closed' | null; logged: boolean; reported: boolean } | null {
    const r = this.get('SELECT told, logged, reported FROM safety_landings WHERE panel_id = ? AND flight_id = ?', panelId, flightId);
    if (r === undefined) return null;
    const told = n(r.told);
    return { told: told === 1 ? 'sent' : told === 2 ? 'closed' : null, logged: n(r.logged) !== 0, reported: n(r.reported) !== 0 };
  }

  /** Remember that these steps have been done for this landing (a step already done stays done). */
  saveSafetyLanding(panelId: number, flightId: number, done: { told?: 'sent' | 'closed'; logged?: boolean; reported?: boolean }, now: number): void {
    this.run(
      `INSERT INTO safety_landings(panel_id, flight_id, told, logged, reported, handled_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(panel_id, flight_id) DO UPDATE SET
         told = CASE WHEN safety_landings.told = 0 THEN excluded.told ELSE safety_landings.told END,
         logged = max(logged, excluded.logged), reported = max(reported, excluded.reported)`,
      panelId,
      flightId,
      done.told === 'sent' ? 1 : done.told === 'closed' ? 2 : 0,
      done.logged ? 1 : 0,
      done.reported ? 1 : 0,
      now,
    );
  }

  /** Forget landings handled before this, and doubts noted before it. */
  pruneSafety(before: number): void {
    this.run('DELETE FROM safety_landings WHERE handled_at < ?', before);
    this.run('DELETE FROM safety_doubts WHERE noted_at < ?', before);
    this.run('DELETE FROM landing_checks WHERE at < ?', before);
  }

  /** What a landing was judged to be, or null when it has not been. */
  getLandingCheck(panelId: number, flightId: number): 'airline' | 'personal' | 'unsure' | null {
    const r = this.get('SELECT verdict FROM landing_checks WHERE panel_id = ? AND flight_id = ?', panelId, flightId);
    return r === undefined ? null : (s(r.verdict) as 'airline' | 'personal' | 'unsure');
  }

  saveLandingCheck(panelId: number, flightId: number, verdict: 'airline' | 'personal' | 'unsure', now: number): void {
    this.run('INSERT OR IGNORE INTO landing_checks(panel_id, flight_id, verdict, at) VALUES (?,?,?,?)', panelId, flightId, verdict, now);
  }

  /** The FsHub flights whose landing a manager was asked to look at: nothing is done to their pay by the bot. */
  unsureLandings(panelId: number): Set<number> {
    return new Set(this.all("SELECT flight_id FROM landing_checks WHERE panel_id = ? AND verdict = 'unsure'", panelId).map((r) => n(r.flight_id)));
  }

  /* ------------------------------------------------------------------ ferry flights */

  createFerry(f: Pick<Ferry, 'panelId' | 'discordId' | 'username' | 'fshubId' | 'pilotName' | 'dep' | 'arr' | 'aircraft' | 'requestedAt'> & Partial<Pick<Ferry, 'tail' | 'serial'>>): Ferry {
    const { lastId } = this.run(
      "INSERT INTO ferry_flights(panel_id, discord_id, username, fshub_id, pilot_name, dep, arr, aircraft, tail, serial, status, requested_at) VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?)",
      f.panelId,
      f.discordId,
      f.username,
      f.fshubId,
      f.pilotName,
      f.dep,
      f.arr,
      f.aircraft,
      f.tail ?? null,
      f.serial ?? null,
      f.requestedAt,
    );
    return this.getFerry(lastId) as Ferry;
  }

  getFerry(id: number): Ferry | null {
    const r = this.get('SELECT * FROM ferry_flights WHERE id = ?', id);
    return r === undefined ? null : toFerry(r);
  }

  /** A panel's ferry flights in any of these states, oldest first. */
  listFerries(panelId: number, statuses: readonly FerryStatus[]): Ferry[] {
    return this.all(`SELECT * FROM ferry_flights WHERE panel_id = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY id`, panelId, ...statuses).map(toFerry);
  }

  /** One person's ferry flights in any of these states, oldest first. */
  listFerriesOf(discordId: string, statuses: readonly FerryStatus[]): Ferry[] {
    return this.all(`SELECT * FROM ferry_flights WHERE discord_id = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY id`, discordId, ...statuses).map(toFerry);
  }

  /**
   * Change a ferry flight. With `from`, only if it is still in that state, so that two managers pressing at once cannot both decide it. False when
   * nothing was changed.
   */
  updateFerry(id: number, patch: Partial<Pick<Ferry, 'status' | 'decidedAt' | 'decidedBy' | 'deadline' | 'messages' | 'flightId' | 'completedAt' | 'noted' | 'tail' | 'serial' | 'flownAt' | 'flownType' | 'landingRate' | 'distanceNm' | 'dep' | 'arr'>>, from?: FerryStatus): boolean {
    const columns: Record<string, string> = { status: 'status', decidedAt: 'decided_at', decidedBy: 'decided_by', deadline: 'deadline', messages: 'messages', flightId: 'flight_id', completedAt: 'completed_at', noted: 'noted', tail: 'tail', serial: 'serial', flownAt: 'flown_at', flownType: 'flown_type', landingRate: 'landing_rate', distanceNm: 'distance_nm', dep: 'dep', arr: 'arr' };
    const keys = Object.keys(patch) as Array<keyof typeof patch>;
    if (keys.length === 0) return false;
    const values = keys.map((k) => (k === 'messages' ? JSON.stringify(patch[k]) : (patch[k] as string | number | null)));
    return this.run(`UPDATE ferry_flights SET ${keys.map((k) => `${columns[k]} = ?`).join(', ')} WHERE id = ?${from ? ' AND status = ?' : ''}`, ...values, id, ...(from ? [from] : [])).changes > 0;
  }

  /** Forget a ferry flight that never got as far as being asked about (the sheet could not be written). */
  deleteFerry(id: number): void {
    this.run('DELETE FROM ferry_flights WHERE id = ?', id);
  }

  /** The FsHub flights that have flown a ferry: each counts for that and for nothing else. */
  ferryFlightIds(panelId: number): Set<number> {
    return new Set(this.all('SELECT flight_id FROM ferry_flights WHERE panel_id = ? AND flight_id IS NOT NULL', panelId).map((r) => Number(r.flight_id)));
  }

  /** The schedule's flights with a leg from `dep` to `arr`, whenever they are (not those taken off the schedule). */
  scheduledFlights(panelId: number, dep: string, arr: string): Job[] {
    return this.all(
      `SELECT DISTINCT j.* FROM jobs j JOIN job_legs l ON l.job_id = j.id
        WHERE j.panel_id = ? AND j.status <> 'removed' AND upper(l.dep) = ? AND upper(l.arr) = ? ORDER BY j.id`,
      panelId,
      dep.toUpperCase(),
      arr.toUpperCase(),
    ).map(toJob);
  }

  /** Whether managers have already been told that this sheet row was left unfilled for want of a usable landing rate. */
  hasSafetyDoubt(panelId: number, sourceKey: string): boolean {
    return this.get('SELECT 1 AS x FROM safety_doubts WHERE panel_id = ? AND source_key = ?', panelId, sourceKey) !== undefined;
  }

  noteSafetyDoubt(panelId: number, sourceKey: string, now: number): void {
    this.run('INSERT OR IGNORE INTO safety_doubts(panel_id, source_key, noted_at) VALUES (?,?,?)', panelId, sourceKey, now);
  }

  hasLandingRemark(flightId: number): boolean {
    return this.get('SELECT 1 AS x FROM landing_remarks WHERE flight_id = ?', flightId) !== undefined;
  }

  /** Remember a flight as dealt with. `told` is whether a message went out. Dealing with the same flight twice changes nothing. */
  recordLandingRemark(flightId: number, discordId: string, rate: number, told: boolean, now: number): void {
    this.run('INSERT OR IGNORE INTO landing_remarks(flight_id, discord_id, rate, told, handled_at) VALUES (?,?,?,?,?)', flightId, discordId, rate, told ? 1 : 0, now);
  }

  /** When this person was last sent a remark about a landing, or null if never. */
  lastLandingRemarkAt(discordId: string): number | null {
    return nn(this.get('SELECT max(handled_at) AS t FROM landing_remarks WHERE discord_id = ? AND told = 1', discordId)?.t);
  }

  /** Has this person ever been sent a remark? (The words for turning them off only mean something to someone who has.) */
  wasRemarkedOn(discordId: string): boolean {
    return this.get('SELECT 1 AS x FROM landing_remarks WHERE discord_id = ? AND told = 1 LIMIT 1', discordId) !== undefined;
  }

  /** Forget flights that were dealt with without a message going out, before this time. Flights that were told about are kept: they are small, and they are how the bot knows who has been remarked on. */
  pruneLandingRemarks(before: number): void {
    this.run('DELETE FROM landing_remarks WHERE told = 0 AND handled_at < ?', before);
  }

  /* ------------------------------------------------------------------ the airline's recent FsHub flights */

  /** Keep these FsHub flights for a panel (one already kept is brought up to date). Returns how many were new. */
  upsertFshubFlights(panelId: number, flights: FlownFlight[]): number {
    let added = 0;
    this.tx(() => {
      // Which of these were already kept, in one query rather than one per flight (the usual read, each sync: up to a page or more at a time).
      const ids = [...new Set(flights.map((f) => f.flightId))];
      const existing = new Set(
        ids.length === 0 ? [] : this.all(`SELECT flight_id FROM fshub_flights WHERE panel_id = ? AND flight_id IN (${ids.map(() => '?').join(',')})`, panelId, ...ids).map((r) => n(r.flight_id)),
      );
      for (const f of flights) {
        const existed = existing.has(f.flightId);
        this.run(
          `INSERT OR REPLACE INTO fshub_flights(panel_id, flight_id, pilot_id, pilot_name, dep, arr, departed_at, arrived_at, aircraft_icao, aircraft_name, schedule_status, landing_rate, callsign)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          panelId,
          f.flightId,
          f.pilotId,
          f.pilotName,
          f.dep,
          f.arr,
          f.departedAt,
          f.arrivedAt,
          f.aircraftIcao,
          f.aircraftName,
          f.scheduleStatus,
          f.landingRate ?? null,
          f.callsign ?? null,
        );
        if (!existed) added++;
        this.learnRouteTime(panelId, f);
      }
    });
    return added;
  }

  /**
   * Keep how long this flight took, to know how long the route takes, when it is a believable time. These outlive the flights
   * themselves (which are forgotten after a week), because a route's usual time is worth keeping.
   */
  private learnRouteTime(panelId: number, f: FlownFlight): void {
    if (f.departedAt === null) return;
    const minutes = Math.round((f.arrivedAt - f.departedAt) / 60_000);
    if (minutes < ROUTE_TIME_MIN_MINUTES || minutes > ROUTE_TIME_MAX_MINUTES) return;
    this.run(
      'INSERT OR REPLACE INTO route_times(panel_id, flight_id, dep, arr, aircraft_icao, minutes, arrived_at) VALUES (?,?,?,?,?,?,?)',
      panelId,
      f.flightId,
      f.dep.toUpperCase(),
      f.arr.toUpperCase(),
      f.aircraftIcao ? f.aircraftIcao.toUpperCase() : null,
      minutes,
      f.arrivedAt,
    );
  }

  /** The flight times kept for a route (most recent first, up to `limit`), each with the aircraft it was flown in. */
  listRouteTimes(panelId: number, dep: string, arr: string, limit = 25): RouteTime[] {
    return this.all(
      'SELECT minutes, aircraft_icao, arrived_at FROM route_times WHERE panel_id = ? AND dep = ? AND arr = ? ORDER BY arrived_at DESC, flight_id DESC LIMIT ?',
      panelId,
      dep.toUpperCase(),
      arr.toUpperCase(),
      limit,
    ).map((r) => ({ minutes: n(r.minutes), aircraftIcao: sn(r.aircraft_icao), arrivedAt: n(r.arrived_at) }));
  }

  /** Forget flight times older than `before`. */
  pruneRouteTimes(before: number): number {
    return this.run('DELETE FROM route_times WHERE arrived_at < ?', before).changes;
  }

  /* ------------------------------------------------------------------ airports' positions and who has been warned */

  getAirportCoords(codes: string[]): Map<string, AirportCoord> {
    const out = new Map<string, AirportCoord>();
    const wanted = [...new Set(codes.map((c) => c.toUpperCase()))];
    if (wanted.length === 0) return out;
    for (const r of this.all(`SELECT code, lat, lon, name FROM airport_coords WHERE code IN (${wanted.map(() => '?').join(',')})`, ...wanted)) {
      out.set(String(r.code), { lat: n(r.lat), lon: n(r.lon), name: sn(r.name) });
    }
    return out;
  }

  saveAirportCoords(rows: Array<{ code: string; lat: number; lon: number; name: string | null }>): void {
    this.tx(() => {
      for (const a of rows) this.run('INSERT OR REPLACE INTO airport_coords(code, lat, lon, name) VALUES (?,?,?,?)', a.code.toUpperCase(), a.lat, a.lon, a.name);
    });
  }

  /** Whether this person has already been warned about this flight. */
  wasWarned(jobId: number, discordId: string): boolean {
    return this.get('SELECT 1 AS x FROM departure_warnings WHERE job_id = ? AND discord_id = ?', jobId, discordId) !== undefined;
  }

  markWarned(jobId: number, discordId: string, now: number): void {
    this.run('INSERT OR IGNORE INTO departure_warnings(job_id, discord_id, sent_at) VALUES (?,?,?)', jobId, discordId, now);
  }

  /** Whether FsHub HAD or did NOT have radar contact with this person's flight, the last time they were told
   *  (services/departureWarnings.ts) - `undefined` if never told at all, or `null` if told, but by a build too old to have
   *  recorded which. The two read differently on purpose: never told yet still waits for this check's usual first trigger,
   *  while told but unknown is a row this very upgrade is seeing for the first time, and is silently caught up to the
   *  current state rather than read as a change from it (`setRadarCheckState`'s own doc comment). */
  radarCheckState(jobId: number, discordId: string): boolean | null | undefined {
    const r = this.get('SELECT confirmed FROM radar_contact_checks WHERE job_id = ? AND discord_id = ?', jobId, discordId);
    if (r === undefined) return undefined;
    return r.confirmed === null ? null : Boolean(r.confirmed);
  }

  /** Records what this person was just told about their flight's radar contact, in place of whatever was recorded before - so
   *  the next check is judged against this, not the first thing they were ever told (services/departureWarnings.ts). Also how a
   *  row from before this was tracked (`radarCheckState`'s own `null`) is caught up to a real value, without a message of its
   *  own: the caller does that silently, rather than calling this only once it has actually told someone something new. */
  setRadarCheckState(jobId: number, discordId: string, confirmed: boolean, now: number): void {
    this.run(
      `INSERT INTO radar_contact_checks(job_id, discord_id, sent_at, confirmed) VALUES (?,?,?,?)
       ON CONFLICT(job_id, discord_id) DO UPDATE SET sent_at = excluded.sent_at, confirmed = excluded.confirmed`,
      jobId,
      discordId,
      now,
      confirmed ? 1 : 0,
    );
  }

  /** Whether this person has already been told about this flight's current episode of running early or late (services/flightAdvisor.ts). */
  wasAdvised(jobId: number, discordId: string): boolean {
    return this.get('SELECT 1 AS x FROM flight_advisories WHERE job_id = ? AND discord_id = ?', jobId, discordId) !== undefined;
  }

  markAdvised(jobId: number, discordId: string, now: number): void {
    this.run('INSERT OR IGNORE INTO flight_advisories(job_id, discord_id, sent_at) VALUES (?,?,?)', jobId, discordId, now);
  }

  /** The flight is back within grace: anyone told about its last episode can be told again if it drifts out a second time. */
  clearAdvised(jobId: number): void {
    this.run('DELETE FROM flight_advisories WHERE job_id = ?', jobId);
  }

  /** Whether this person has already been warned about this flight's current episode of an airframe/manifest problem (services/airframeMonitor.ts). */
  wasAirframeWarned(jobId: number, discordId: string): boolean {
    return this.get('SELECT 1 AS x FROM flight_airframe_warnings WHERE job_id = ? AND discord_id = ?', jobId, discordId) !== undefined;
  }

  markAirframeWarned(jobId: number, discordId: string, now: number): void {
    this.run('INSERT OR IGNORE INTO flight_airframe_warnings(job_id, discord_id, sent_at) VALUES (?,?,?)', jobId, discordId, now);
  }

  /** The flight is clear of the problem: anyone told about its last episode can be told again if it recurs. */
  clearAirframeWarned(jobId: number): void {
    this.run('DELETE FROM flight_airframe_warnings WHERE job_id = ?', jobId);
  }

  /** Replaces this airline's whole persisted manifest map (services/airframeMonitor.ts's cache) in one go, and records when it
   *  was read - so a restart can load this straight back instead of starting blind while Aeroconomy is reread from scratch. */
  replaceAirframeManifests(airlineId: number, manifests: readonly (AeroFlight & { contractId: number })[], refreshedAt: number): void {
    this.tx(() => {
      this.run('DELETE FROM airframe_manifests WHERE airline_id = ?', airlineId);
      for (const m of manifests) {
        // OR REPLACE: the primary key is (airline_id, flight_number, starts_at), without contract_id, so two of the airline's
        // own contracts could in principle both produce a row for the same flight number and the same landing window. A plain
        // INSERT would then throw and silently break persistence for the whole airline every refresh; replacing instead just
        // keeps whichever of the two was read last, same as the in-memory cache already does for a repeated flight number.
        this.run(
          `INSERT OR REPLACE INTO airframe_manifests(airline_id, contract_id, flight_number, dep, arr, starts_at, ends_at, status, aircraft_serial, payload_type, payload_units, payment)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          airlineId, m.contractId, m.number, m.dep, m.arr, m.start, m.end, m.status,
          m.aircraftSerial ?? null, m.payload?.type ?? null, m.payload?.units ?? null, m.payment ?? null,
        );
      }
      this.run('INSERT INTO airframe_cache_refreshed(airline_id, refreshed_at) VALUES (?,?) ON CONFLICT(airline_id) DO UPDATE SET refreshed_at = excluded.refreshed_at', airlineId, refreshedAt);
    });
  }

  /** Replaces just the persisted rows of this one contract - a hot re-read right as a flight starts taxiing (services/airframeMonitor.ts's
   *  `refreshOneFlightNo`) - leaving the rest of the airline's persisted cache, and its own last-full-refresh timestamp, untouched. */
  replaceAirframeManifestsForContract(airlineId: number, contractId: number, manifests: readonly AeroFlight[]): void {
    this.tx(() => {
      this.run('DELETE FROM airframe_manifests WHERE airline_id = ? AND contract_id = ?', airlineId, contractId);
      for (const m of manifests) {
        // OR REPLACE: see replaceAirframeManifests above - the primary key doesn't include contract_id, so this keeps the
        // same "never throws on a cross-contract flight-number collision" guarantee.
        this.run(
          `INSERT OR REPLACE INTO airframe_manifests(airline_id, contract_id, flight_number, dep, arr, starts_at, ends_at, status, aircraft_serial, payload_type, payload_units, payment)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          airlineId, contractId, m.number, m.dep, m.arr, m.start, m.end, m.status,
          m.aircraftSerial ?? null, m.payload?.type ?? null, m.payload?.units ?? null, m.payment ?? null,
        );
      }
    });
  }

  /** This airline's manifest map as last persisted, and when it was read - null if this install has never read it. For
   *  `AirframeMonitor` to load back on start-up instead of beginning cold (services/airframeMonitor.ts). */
  loadAirframeManifests(airlineId: number): { manifests: Array<AeroFlight & { contractId: number }>; refreshedAt: number } | null {
    const row = this.get('SELECT refreshed_at FROM airframe_cache_refreshed WHERE airline_id = ?', airlineId);
    if (!row) return null;
    const manifests = this.all('SELECT * FROM airframe_manifests WHERE airline_id = ?', airlineId).map((r): AeroFlight & { contractId: number } => ({
      number: s(r.flight_number),
      dep: s(r.dep),
      arr: s(r.arr),
      start: n(r.starts_at),
      end: n(r.ends_at),
      status: s(r.status),
      contractId: n(r.contract_id),
      ...(r.aircraft_serial !== null ? { aircraftSerial: n(r.aircraft_serial) } : {}),
      ...(r.payload_type !== null ? { payload: { type: r.payload_type as 'passengers' | 'cargo', units: n(r.payload_units) } } : {}),
      ...(r.payment !== null ? { payment: n(r.payment) } : {}),
    }));
    return { manifests, refreshedAt: n(row.refreshed_at) };
  }

  /** The FsHub pilots who flew the airline's flights most recently (each once), newest first. */
  recentFshubPilotIds(panelId: number, limit: number): number[] {
    return this.all('SELECT pilot_id FROM fshub_flights WHERE panel_id = ? GROUP BY pilot_id ORDER BY MAX(arrived_at) DESC LIMIT ?', panelId, limit).map((r) => n(r.pilot_id));
  }

  /** The airline's FsHub flights from `dep` to `arr` that landed between `from` and `to` (epoch ms), earliest first. */
  listFshubFlights(panelId: number, dep: string, arr: string, from: number, to: number): FlownFlight[] {
    return this.all(
      `SELECT * FROM fshub_flights WHERE panel_id = ? AND dep = ? AND arr = ? AND arrived_at >= ? AND arrived_at <= ?
       ORDER BY arrived_at, flight_id`,
      panelId,
      dep,
      arr,
      from,
      to,
    ).map(toFlownFlight);
  }

  /** One pilot's flights for the airline that landed between `from` and `to` (epoch ms), earliest first. */
  listFshubFlightsBy(panelId: number, pilotId: number, from: number, to: number): FlownFlight[] {
    return this.all(
      `SELECT * FROM fshub_flights WHERE panel_id = ? AND pilot_id = ? AND arrived_at >= ? AND arrived_at <= ?
       ORDER BY arrived_at, flight_id`,
      panelId,
      pilotId,
      from,
      to,
    ).map(toFlownFlight);
  }

  countFshubFlights(panelId: number): number {
    return n(this.get('SELECT count(*) AS c FROM fshub_flights WHERE panel_id = ?', panelId)?.c ?? 0);
  }

  /** Remember that these FsHub flights have completed this flight, so none of them completes another. Call inside a transaction. */
  markFshubUsed(panelId: number, flightIds: number[], jobId: number, now: number): void {
    for (const flightId of flightIds) this.run('INSERT OR REPLACE INTO fshub_used(panel_id, flight_id, job_id, used_at) VALUES (?,?,?,?)', panelId, flightId, jobId, now);
  }

  /** The FsHub flights of a panel that have completed a flight: FsHub flight ID to the job it completed. */
  listFshubUsed(panelId: number): Map<number, number> {
    return new Map(this.all('SELECT flight_id, job_id FROM fshub_used WHERE panel_id = ?', panelId).map((r) => [n(r.flight_id), n(r.job_id)]));
  }

  /** Forget uses noted before this: the flights themselves are long gone by then. */
  pruneFshubUsed(before: number): void {
    this.run('DELETE FROM fshub_used WHERE used_at < ?', before);
  }

  /** Forget flights that landed before `before`. */
  pruneFshubFlights(panelId: number, before: number): number {
    return this.run('DELETE FROM fshub_flights WHERE panel_id = ? AND arrived_at < ?', panelId, before).changes;
  }

  /** Forget every kept flight of a panel and where the reading had got to (when it is switched off or unlinked). */
  clearFshubFlights(panelId: number): void {
    this.tx(() => {
      this.run('DELETE FROM fshub_flights WHERE panel_id = ?', panelId);
      this.run('UPDATE panels SET fshub_flight_cursor = 0, fshub_flights_at = NULL, fshub_flights_note = NULL WHERE id = ?', panelId);
    });
  }

  /** Every panel with a flight this person is down as the backup for. */
  listPanelIdsBackedBy(discordId: string): number[] {
    return this.all(`SELECT DISTINCT j.panel_id FROM job_backups b JOIN jobs j ON j.id = b.job_id WHERE b.discord_id = ?`, discordId).map((r) => n(r.panel_id));
  }

  /** Every panel on which this person holds a leg of any flight still kept, so those panels can be redrawn when their details change. */
  listPanelIdsHeldBy(discordId: string): number[] {
    return this.all(
      `SELECT DISTINCT j.panel_id FROM leg_reservations r JOIN jobs j ON j.id = r.job_id WHERE r.discord_id = ?`,
      discordId,
    ).map((r) => n(r.panel_id));
  }

  insertReservation(jobId: number, legNo: number, discordId: string, username: string, now: number): void {
    this.run('INSERT INTO leg_reservations(job_id, leg_no, discord_id, username, reserved_at) VALUES (?,?,?,?,?)', jobId, legNo, discordId, username, now);
  }

  deleteReservation(jobId: number, legNo: number): boolean {
    return this.run('DELETE FROM leg_reservations WHERE job_id = ? AND leg_no = ?', jobId, legNo).changes > 0;
  }

  /** Everything one person holds on open jobs of a panel. */
  listReservationsByUser(panelId: number, discordId: string): JobView[] {
    const jobs = this.all(
      `SELECT DISTINCT j.* FROM jobs j JOIN leg_reservations r ON r.job_id = j.id
       WHERE j.panel_id = ? AND j.status = 'open' AND r.discord_id = ?
       ORDER BY (j.deadline IS NULL), j.deadline, j.id`,
      panelId,
      discordId,
    ).map(toJob);
    const legs = this.legViews(jobs.map((j) => j.id));
    return jobs.map((job) => ({ job, legs: (legs.get(job.id) ?? []).filter((l) => l.holder?.discordId === discordId) }));
  }

  /**
   * Flights a person holds at least one leg of (with every leg shown), not yet completed, that are
   * open or whose deadline is after `deadlineAfter`. Soonest deadline first.
   */
  listHeldJobViews(panelId: number, discordId: string, deadlineAfter: number): JobView[] {
    const jobs = this.all(
      `SELECT DISTINCT j.* FROM jobs j JOIN leg_reservations r ON r.job_id = j.id
       WHERE j.panel_id = ? AND r.discord_id = ? AND j.completed_at IS NULL
         AND (j.status = 'open' OR (j.status = 'expired' AND j.deadline IS NOT NULL AND j.deadline > ?))
       ORDER BY (j.deadline IS NULL), j.deadline, j.id`,
      panelId,
      discordId,
      deadlineAfter,
    ).map(toJob);
    const legs = this.legViews(jobs.map((j) => j.id));
    return jobs.map((job) => ({ job, legs: legs.get(job.id) ?? [] }));
  }

  /**
   * Every flight on a panel that somebody holds at least one leg of (with every leg shown), not yet completed, that is
   * open or whose deadline is after `deadlineAfter`. Soonest deadline first. Used by the hourly automatic completion.
   */
  listAllHeldJobViews(panelId: number, deadlineAfter: number): JobView[] {
    const jobs = this.all(
      `SELECT DISTINCT j.* FROM jobs j JOIN leg_reservations r ON r.job_id = j.id
       WHERE j.panel_id = ? AND j.completed_at IS NULL
         AND (j.status = 'open' OR (j.status = 'expired' AND j.deadline IS NOT NULL AND j.deadline > ?))
       ORDER BY (j.deadline IS NULL), j.deadline, j.id`,
      panelId,
      deadlineAfter,
    ).map(toJob);
    const legs = this.legViews(jobs.map((j) => j.id));
    return jobs.map((job) => ({ job, legs: legs.get(job.id) ?? [] }));
  }

  /**
   * Every flight on a panel that has a backup pilot, not yet completed, that is open or whose deadline is after `deadlineAfter` (with its
   * legs and its backup). Soonest deadline first. Used to credit a flight to its backup when FsHub shows the backup flew it.
   */
  listBackedJobViews(panelId: number, deadlineAfter: number): JobView[] {
    const jobs = this.all(
      `SELECT DISTINCT j.* FROM jobs j JOIN job_backups b ON b.job_id = j.id
       WHERE j.panel_id = ? AND j.completed_at IS NULL
         AND (j.status = 'open' OR (j.status = 'expired' AND j.deadline IS NOT NULL AND j.deadline > ?))
       ORDER BY (j.deadline IS NULL), j.deadline, j.id`,
      panelId,
      deadlineAfter,
    ).map(toJob);
    const ids = jobs.map((j) => j.id);
    const legs = this.legViews(ids);
    const backups = this.backupViews(ids);
    return jobs.map((job) => ({ job, legs: legs.get(job.id) ?? [], backup: backups.get(job.id) ?? null }));
  }

  /**
   * Flights on a panel that the airline's sheet puts a name against while nobody holds any leg of them in Discord, not yet
   * completed, that are open or whose deadline is after `deadlineAfter`. Soonest deadline first. These are the flights a
   * pilot may be flying without having pressed Reserve.
   */
  listNamedJobViews(panelId: number, deadlineAfter: number): JobView[] {
    const jobs = this.all(
      `SELECT DISTINCT j.* FROM jobs j JOIN job_legs l ON l.job_id = j.id
       WHERE j.panel_id = ? AND j.completed_at IS NULL AND l.sheet_holder IS NOT NULL
         AND (j.status = 'open' OR (j.status = 'expired' AND j.deadline IS NOT NULL AND j.deadline > ?))
         AND NOT EXISTS (SELECT 1 FROM leg_reservations r WHERE r.job_id = j.id)
       ORDER BY (j.deadline IS NULL), j.deadline, j.id`,
      panelId,
      deadlineAfter,
    ).map(toJob);
    const legs = this.legViews(jobs.map((j) => j.id));
    return jobs.map((job) => ({ job, legs: legs.get(job.id) ?? [] }));
  }

  /** Every name any pilot has given the bot or had it write in a sheet, with whose it is (a name may be more than one person's). */
  listKnownPilotNames(): Array<{ discordId: string; name: string }> {
    return this.all(
      `SELECT discord_id, name FROM pilot_names
       UNION SELECT discord_id, sheet_name AS name FROM leg_reservations WHERE sheet_name IS NOT NULL`,
    ).map((r) => ({ discordId: s(r.discord_id), name: s(r.name) }));
  }

  /* ------------------------------------------------------------------ "pilots needed" messages, kept so they can be cleared */

  addReminderMessage(panelId: number, channelId: string, messageId: string, postedAt: number): void {
    this.run('INSERT OR REPLACE INTO reminder_messages(message_id, channel_id, panel_id, posted_at) VALUES (?,?,?,?)', messageId, channelId, panelId, postedAt);
  }

  /** Announcements posted before `before`, oldest first, with whether their panel wants them cleared. */
  listReminderMessagesBefore(before: number): Array<{ messageId: string; channelId: string; panelId: number; postedAt: number; cleanup: boolean }> {
    return this.all(
      `SELECT m.message_id, m.channel_id, m.panel_id, m.posted_at, p.reminder_cleanup
       FROM reminder_messages m JOIN panels p ON p.id = m.panel_id
       WHERE m.posted_at < ? ORDER BY m.posted_at, m.message_id`,
      before,
    ).map((r) => ({ messageId: s(r.message_id), channelId: s(r.channel_id), panelId: n(r.panel_id), postedAt: n(r.posted_at), cleanup: n(r.reminder_cleanup) !== 0 }));
  }

  listReminderMessages(panelId: number): Array<{ messageId: string; channelId: string; postedAt: number }> {
    return this.all('SELECT message_id, channel_id, posted_at FROM reminder_messages WHERE panel_id = ? ORDER BY posted_at', panelId).map((r) => ({
      messageId: s(r.message_id),
      channelId: s(r.channel_id),
      postedAt: n(r.posted_at),
    }));
  }

  deleteReminderMessage(messageId: string): void {
    this.run('DELETE FROM reminder_messages WHERE message_id = ?', messageId);
  }

  /* ------------------------------------------------------------------ panel lists kept in people's DMs */

  getFollower(panelId: number, discordId: string): PanelFollower | null {
    const r = this.get('SELECT * FROM panel_followers WHERE panel_id = ? AND discord_id = ?', panelId, discordId);
    return r ? toFollower(r) : null;
  }

  listFollowers(panelId: number): PanelFollower[] {
    return this.all('SELECT * FROM panel_followers WHERE panel_id = ? ORDER BY created_at, discord_id', panelId).map(toFollower);
  }

  countFollowers(panelId: number): number {
    return n(this.get('SELECT COUNT(*) AS c FROM panel_followers WHERE panel_id = ?', panelId)?.c ?? 0);
  }

  /** Remember (or replace) where someone's list for a panel is. */
  saveFollower(f: PanelFollower): void {
    this.run(
      `INSERT INTO panel_followers(panel_id, discord_id, channel_id, message_ids, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT(panel_id, discord_id) DO UPDATE SET channel_id = excluded.channel_id, message_ids = excluded.message_ids`,
      f.panelId,
      f.discordId,
      f.channelId,
      JSON.stringify(f.messageIds),
      f.createdAt,
    );
  }

  deleteFollower(panelId: number, discordId: string): void {
    this.run('DELETE FROM panel_followers WHERE panel_id = ? AND discord_id = ?', panelId, discordId);
  }

  /* ------------------------------------------------------------------ a person's own settings */

  getHideUnavailable(discordId: string): boolean {
    return n(this.get('SELECT hide_unavailable FROM user_prefs WHERE discord_id = ?', discordId)?.hide_unavailable ?? 0) !== 0;
  }

  setHideUnavailable(discordId: string, on: boolean, now: number): void {
    this.run(
      `INSERT INTO user_prefs(discord_id, hide_unavailable, updated_at) VALUES (?,?,?)
       ON CONFLICT(discord_id) DO UPDATE SET hide_unavailable = excluded.hide_unavailable, updated_at = excluded.updated_at`,
      discordId,
      on ? 1 : 0,
      now,
    );
  }

  /** Does this person want this optional private message? Everyone does until they say otherwise. */
  wantsNotice(discordId: string, kind: NoticeKind): boolean {
    return n(this.get(`SELECT ${NOTICE_COLUMN[kind]} AS on_ FROM user_prefs WHERE discord_id = ?`, discordId)?.on_ ?? 1) !== 0;
  }

  /** Which optional private messages this person wants. */
  getNotices(discordId: string): Record<NoticeKind, boolean> {
    return Object.fromEntries(NOTICE_KINDS.map((k) => [k, this.wantsNotice(discordId, k)])) as Record<NoticeKind, boolean>;
  }

  setNotice(discordId: string, kind: NoticeKind, on: boolean, now: number): void {
    const column = NOTICE_COLUMN[kind];
    this.run(
      `INSERT INTO user_prefs(discord_id, ${column}, updated_at) VALUES (?,?,?)
       ON CONFLICT(discord_id) DO UPDATE SET ${column} = excluded.${column}, updated_at = excluded.updated_at`,
      discordId,
      on ? 1 : 0,
      now,
    );
  }

  /** The panels this person has a list view of. */
  listFollowedPanelIds(discordId: string): number[] {
    return this.all('SELECT panel_id FROM panel_followers WHERE discord_id = ? ORDER BY panel_id', discordId).map((r) => n(r.panel_id));
  }

  /* ------------------------------------------------------------------ roles that may run /setup refresh */

  listRefreshRoles(guildId: string): string[] {
    return this.all('SELECT role_id FROM refresh_roles WHERE guild_id = ? ORDER BY created_at, role_id', guildId).map((r) => s(r.role_id));
  }

  /** False if the role was already one. */
  addRefreshRole(guildId: string, roleId: string, now: number): boolean {
    return this.run('INSERT OR IGNORE INTO refresh_roles(guild_id, role_id, created_at) VALUES (?,?,?)', guildId, roleId, now).changes > 0;
  }

  /** False if the role was not one. */
  removeRefreshRole(guildId: string, roleId: string): boolean {
    return this.run('DELETE FROM refresh_roles WHERE guild_id = ? AND role_id = ?', guildId, roleId).changes > 0;
  }

  /** How many were removed. */
  clearRefreshRoles(guildId: string): number {
    return this.run('DELETE FROM refresh_roles WHERE guild_id = ?', guildId).changes;
  }

  /* ------------------------------------------------------------------ who may do what */

  private toRoleAccess(r: Row): RoleAccess {
    const id = n(r.id);
    const guildId = s(r.guild_id);
    const roleId = sn(r.role_id);
    let saved: unknown = [];
    try {
      saved = JSON.parse(s(r.tasks));
    } catch {
      /* nothing ticked */
    }
    return {
      id,
      guildId,
      roleId,
      channelId: sn(r.channel_id),
      messageId: sn(r.message_id),
      panelIds:
        roleId === null
          ? this.all('SELECT id FROM panels WHERE guild_id = ? ORDER BY airline_name', guildId).map((x) => n(x.id))
          : this.all('SELECT p.id AS id FROM role_airlines a JOIN panels p ON p.id = a.panel_id WHERE a.access_id = ? ORDER BY p.airline_name', id).map((x) => n(x.id)),
      tasks: roleId === null ? [...ALL_TASKS] : orderTasks(Array.isArray(saved) ? saved.filter(isTaskId) : []),
    };
  }

  /** A server's entries: the owner and admins first (when it has a channel), then the roles in the order they were added. */
  listRoleAccess(guildId: string): RoleAccess[] {
    return this.all('SELECT * FROM role_access WHERE guild_id = ? ORDER BY role_id IS NOT NULL, created_at, id', guildId).map((r) => this.toRoleAccess(r));
  }

  listAllRoleAccess(): RoleAccess[] {
    return this.all('SELECT * FROM role_access ORDER BY id').map((r) => this.toRoleAccess(r));
  }

  getRoleAccess(id: number): RoleAccess | null {
    const r = this.get('SELECT * FROM role_access WHERE id = ?', id);
    return r ? this.toRoleAccess(r) : null;
  }

  /** The entry for a role of a server (null: the owner and admins). */
  findRoleAccess(guildId: string, roleId: string | null): RoleAccess | null {
    const r = this.get("SELECT * FROM role_access WHERE guild_id = ? AND IFNULL(role_id, '') = ?", guildId, roleId ?? '');
    return r ? this.toRoleAccess(r) : null;
  }

  /** Make or replace what a role may do. The posted menu message is remembered across the change (see `setRoleMessage`). */
  saveRoleAccess(a: { guildId: string; roleId: string | null; channelId: string | null; panelIds: readonly number[]; tasks: readonly TaskId[]; now: number }): RoleAccess {
    return this.tx(() => {
      const before = this.findRoleAccess(a.guildId, a.roleId);
      const tasks = JSON.stringify(a.roleId === null ? [] : orderTasks(a.tasks));
      let id: number;
      if (before) {
        id = before.id;
        this.run('UPDATE role_access SET channel_id = ?, tasks = ?, updated_at = ? WHERE id = ?', a.channelId, tasks, a.now, id);
      } else {
        id = Number(this.run('INSERT INTO role_access (guild_id, role_id, channel_id, tasks, created_at, updated_at) VALUES (?,?,?,?,?,?)', a.guildId, a.roleId, a.channelId, tasks, a.now, a.now).lastId);
      }
      this.run('DELETE FROM role_airlines WHERE access_id = ?', id);
      if (a.roleId !== null) for (const panelId of new Set(a.panelIds)) this.run('INSERT INTO role_airlines (access_id, panel_id) SELECT ?, id FROM panels WHERE id = ? AND guild_id = ?', id, panelId, a.guildId);
      return this.getRoleAccess(id) as RoleAccess;
    });
  }

  setRoleMessage(id: number, messageId: string | null): void {
    this.run('UPDATE role_access SET message_id = ? WHERE id = ?', messageId, id);
  }

  /** Add an airline to what a role covers (a panel it has just made). */
  addRoleAirline(accessId: number, panelId: number): void {
    this.run('INSERT OR IGNORE INTO role_airlines (access_id, panel_id) VALUES (?,?)', accessId, panelId);
  }

  deleteRoleAccess(id: number): boolean {
    return this.run('DELETE FROM role_access WHERE id = ?', id).changes > 0;
  }

  /* ------------------------------------------------------------------ the AeroDAQ market board */

  getMarketBoard(guildId: string): MarketBoard | null {
    const r = this.get('SELECT * FROM market_boards WHERE guild_id = ?', guildId);
    return r ? toMarketBoard(r) : null;
  }

  listMarketBoards(): MarketBoard[] {
    return this.all('SELECT * FROM market_boards ORDER BY created_at, guild_id').map(toMarketBoard);
  }

  /** Turn the board on for a server, or move it to another channel (which forgets its old message). */
  setMarketBoard(guildId: string, channelId: string, now: number): MarketBoard {
    const existing = this.getMarketBoard(guildId);
    if (!existing) {
      this.run('INSERT INTO market_boards(guild_id, channel_id, created_at) VALUES (?,?,?)', guildId, channelId, now);
    } else if (existing.channelId !== channelId) {
      this.run("UPDATE market_boards SET channel_id = ?, message_ids = '[]', last_attempt_at = NULL, last_ok_at = NULL, last_error = NULL WHERE guild_id = ?", channelId, guildId);
    }
    return this.getMarketBoard(guildId) as MarketBoard;
  }

  updateMarketBoard(guildId: string, patch: Partial<Pick<MarketBoard, 'messageIds' | 'lastAttemptAt' | 'lastOkAt' | 'lastError'>>): void {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.messageIds !== undefined) (sets.push('message_ids = ?'), params.push(JSON.stringify(patch.messageIds)));
    if (patch.lastAttemptAt !== undefined) (sets.push('last_attempt_at = ?'), params.push(patch.lastAttemptAt));
    if (patch.lastOkAt !== undefined) (sets.push('last_ok_at = ?'), params.push(patch.lastOkAt));
    if (patch.lastError !== undefined) (sets.push('last_error = ?'), params.push(patch.lastError));
    if (sets.length === 0) return;
    this.run(`UPDATE market_boards SET ${sets.join(', ')} WHERE guild_id = ?`, ...params, guildId);
  }

  deleteMarketBoard(guildId: string): boolean {
    return this.run('DELETE FROM market_boards WHERE guild_id = ?', guildId).changes > 0;
  }

  /* ------------------------------------------------------------------ the weather board */

  getWeatherBoard(guildId: string): WeatherBoard | null {
    const r = this.get('SELECT * FROM weather_boards WHERE guild_id = ?', guildId);
    return r ? toWeatherBoard(r) : null;
  }

  listWeatherBoards(): WeatherBoard[] {
    return this.all('SELECT * FROM weather_boards ORDER BY created_at, guild_id').map(toWeatherBoard);
  }

  /** Turn the board on for a server, or move it to another channel (which forgets its old messages). The airports at the top are kept. */
  setWeatherBoard(guildId: string, channelId: string, now: number): WeatherBoard {
    const existing = this.getWeatherBoard(guildId);
    if (!existing) {
      this.run('INSERT INTO weather_boards(guild_id, channel_id, created_at) VALUES (?,?,?)', guildId, channelId, now);
    } else if (existing.channelId !== channelId) {
      this.run("UPDATE weather_boards SET channel_id = ?, message_ids = '[]', last_attempt_at = NULL, last_ok_at = NULL, last_error = NULL WHERE guild_id = ?", channelId, guildId);
    }
    return this.getWeatherBoard(guildId) as WeatherBoard;
  }

  updateWeatherBoard(guildId: string, patch: Partial<Pick<WeatherBoard, 'messageIds' | 'airports' | 'lastAttemptAt' | 'lastOkAt' | 'lastError'>>): void {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.messageIds !== undefined) (sets.push('message_ids = ?'), params.push(JSON.stringify(patch.messageIds)));
    if (patch.airports !== undefined) (sets.push('airports = ?'), params.push(patch.airports.join(' ')));
    if (patch.lastAttemptAt !== undefined) (sets.push('last_attempt_at = ?'), params.push(patch.lastAttemptAt));
    if (patch.lastOkAt !== undefined) (sets.push('last_ok_at = ?'), params.push(patch.lastOkAt));
    if (patch.lastError !== undefined) (sets.push('last_error = ?'), params.push(patch.lastError));
    if (sets.length === 0) return;
    this.run(`UPDATE weather_boards SET ${sets.join(', ')} WHERE guild_id = ?`, ...params, guildId);
  }

  deleteWeatherBoard(guildId: string): boolean {
    return this.run('DELETE FROM weather_boards WHERE guild_id = ?', guildId).changes > 0;
  }

  /* ------------------------------------------------------------------ hubs and airport figures */

  getHubBoard(guildId: string): HubBoard | null {
    const r = this.get('SELECT * FROM hub_boards WHERE guild_id = ?', guildId);
    return r ? toHubBoard(r) : null;
  }

  listHubBoards(): HubBoard[] {
    return this.all('SELECT * FROM hub_boards ORDER BY created_at, guild_id').map(toHubBoard);
  }

  /** The server's record of hubs, made (with the board off and no hubs) if it has none yet. */
  ensureHubBoard(guildId: string, now: number): HubBoard {
    this.run('INSERT OR IGNORE INTO hub_boards(guild_id, created_at) VALUES (?,?)', guildId, now);
    return this.getHubBoard(guildId) as HubBoard;
  }

  updateHubBoard(guildId: string, patch: Partial<Pick<HubBoard, 'channelId' | 'messageIds' | 'hubs' | 'lastAttemptAt' | 'lastOkAt' | 'lastError' | 'model' | 'modelAt'>>): void {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.channelId !== undefined) (sets.push('channel_id = ?'), params.push(patch.channelId));
    if (patch.messageIds !== undefined) (sets.push('message_ids = ?'), params.push(JSON.stringify(patch.messageIds)));
    if (patch.hubs !== undefined) (sets.push('hubs = ?'), params.push(JSON.stringify(patch.hubs)));
    if (patch.lastAttemptAt !== undefined) (sets.push('last_attempt_at = ?'), params.push(patch.lastAttemptAt));
    if (patch.lastOkAt !== undefined) (sets.push('last_ok_at = ?'), params.push(patch.lastOkAt));
    if (patch.lastError !== undefined) (sets.push('last_error = ?'), params.push(patch.lastError));
    if (patch.model !== undefined) (sets.push('model = ?'), params.push(patch.model));
    if (patch.modelAt !== undefined) (sets.push('model_at = ?'), params.push(patch.modelAt));
    if (sets.length === 0) return;
    this.run(`UPDATE hub_boards SET ${sets.join(', ')} WHERE guild_id = ?`, ...params, guildId);
  }

  /** Say which airports are read every day: these, and no others. What is already known about an airport is kept. */
  setSweepAirports(codes: string[]): void {
    this.tx(() => {
      this.run('UPDATE airport_economy SET sweep = 0 WHERE sweep = 1');
      for (const code of codes) this.run('INSERT INTO airport_economy(icao, sweep) VALUES (?, 1) ON CONFLICT(icao) DO UPDATE SET sweep = 1', code.toUpperCase());
    });
  }

  /** The daily airports whose position is known, with when each was last read and last asked for. */
  sweepPositions(): Array<{ icao: string; lat: number; lon: number; checkedAt: number | null; triedAt: number | null }> {
    return this.all('SELECT e.icao, c.lat, c.lon, e.checked_at, e.tried_at FROM airport_economy e JOIN airport_coords c ON c.code = e.icao WHERE e.sweep = 1 ORDER BY e.icao').map(
      (r) => ({ icao: s(r.icao), lat: n(r.lat), lon: n(r.lon), checkedAt: nn(r.checked_at), triedAt: nn(r.tried_at) }),
    );
  }

  /** How many airports are read every day, and how many of them have been read since a moment. */
  sweepCounts(since: number): { total: number; read: number } {
    const r = this.get('SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN checked_at > ? THEN 1 ELSE 0 END), 0) AS read FROM airport_economy WHERE sweep = 1', since);
    return { total: n(r?.total ?? 0), read: n(r?.read ?? 0) };
  }

  /** How many of the daily airports have been asked about at least once. */
  sweepTried(): { total: number; read: number } {
    const r = this.get('SELECT COUNT(*) AS total, COUNT(tried_at) AS tried FROM airport_economy WHERE sweep = 1');
    return { total: n(r?.total ?? 0), read: n(r?.tried ?? 0) };
  }

  /**
   * The airports to read next: those not read since `before` and not asked for since `retryBefore`. The ones named (hubs, the airline's own airports) come
   * first, in the order given; then the daily ones, those that generated something last time first, then those never read.
   */
  dueAirports(before: number, retryBefore: number, first: string[], limit: number): string[] {
    const due = (checked: number | null, tried: number | null) => (checked === null || checked <= before) && (tried === null || tried <= retryBefore);
    const out: string[] = [];
    const wanted = [...new Set(first.map((c) => c.toUpperCase()))];
    const known = new Map(
      wanted.length === 0
        ? []
        : this.all(`SELECT icao, checked_at, tried_at FROM airport_economy WHERE icao IN (${wanted.map(() => '?').join(',')})`, ...wanted).map((r): [string, Row] => [s(r.icao), r]),
    );
    for (const code of wanted) {
      if (out.length >= limit) return out;
      const r = known.get(code);
      if (!r || due(nn(r.checked_at), nn(r.tried_at))) out.push(code);
    }
    const rows = this.all(
      `SELECT icao FROM airport_economy
       WHERE sweep = 1 AND (checked_at IS NULL OR checked_at <= ?) AND (tried_at IS NULL OR tried_at <= ?)
       ORDER BY CASE WHEN COALESCE(pax, 0) + COALESCE(cargo_t, 0) > 0 THEN 0 WHEN checked_at IS NULL THEN 1 ELSE 2 END, COALESCE(checked_at, 0), icao
       LIMIT ?`,
      before,
      retryBefore,
      limit,
    );
    for (const r of rows) if (out.length < limit && !out.includes(s(r.icao))) out.push(s(r.icao));
    return out;
  }

  saveAirportEconomy(a: AirportEconomy, now: number): void {
    this.run(
      `INSERT INTO airport_economy(icao, ogs, pax, cargo_t, gates, gates_free, pads, pads_free, fbos, fbos_free, houses, mansions, hotels, checked_at, tried_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(icao) DO UPDATE SET ogs = excluded.ogs, pax = excluded.pax, cargo_t = excluded.cargo_t, gates = excluded.gates, gates_free = excluded.gates_free,
         pads = excluded.pads, pads_free = excluded.pads_free, fbos = excluded.fbos, fbos_free = excluded.fbos_free, houses = excluded.houses,
         mansions = excluded.mansions, hotels = excluded.hotels, checked_at = excluded.checked_at, tried_at = excluded.tried_at`,
      a.icao.toUpperCase(), a.ogs, a.pax, a.cargoT, a.gates, a.gatesFree, a.pads, a.padsFree, a.fbos, a.fbosFree, a.houses, a.mansions, a.hotels, now, now,
    );
  }

  /** An airport was asked for and no figures came back. */
  noteAirportTried(icao: string, now: number): void {
    this.run('INSERT INTO airport_economy(icao, tried_at) VALUES (?, ?) ON CONFLICT(icao) DO UPDATE SET tried_at = excluded.tried_at', icao.toUpperCase(), now);
  }

  /** The figures of these airports, those that have been read. */
  getAirportEconomy(codes: string[]): Map<string, StoredAirport> {
    const out = new Map<string, StoredAirport>();
    const wanted = [...new Set(codes.map((c) => c.toUpperCase()))];
    if (wanted.length === 0) return out;
    for (const r of this.all(`SELECT * FROM airport_economy WHERE checked_at IS NOT NULL AND icao IN (${wanted.map(() => '?').join(',')})`, ...wanted)) {
      out.set(s(r.icao), toStoredAirport(r));
    }
    return out;
  }

  /** Every airport that generated passengers or cargo when last read. */
  listGeneratingAirports(): StoredAirport[] {
    return this.all('SELECT * FROM airport_economy WHERE checked_at IS NOT NULL AND (pax > 0 OR cargo_t > 0) ORDER BY icao').map(toStoredAirport);
  }

  /* ------------------------------------------------------------------ payment messages (`/banking`) */

  getBankingLink(discordId: string): BankingLink | null {
    const r = this.get('SELECT * FROM banking_links WHERE discord_id = ?', discordId);
    return r ? toBankingLink(r) : null;
  }

  /** Make or change a pilot's link (the whole of it, as read and then changed). */
  saveBankingLink(l: BankingLink): void {
    this.run(
      `INSERT INTO banking_links(discord_id, step, token_sealed, offered, attempts, expires_at, created_at, next_poll_at, last_ok_at) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(discord_id) DO UPDATE SET step = excluded.step, token_sealed = excluded.token_sealed, offered = excluded.offered, attempts = excluded.attempts,
         expires_at = excluded.expires_at, next_poll_at = excluded.next_poll_at, last_ok_at = excluded.last_ok_at`,
      l.discordId,
      l.step,
      l.tokenSealed,
      JSON.stringify(l.offered),
      l.attempts,
      l.expiresAt,
      l.createdAt,
      l.nextPollAt,
      l.lastOkAt,
    );
  }

  /** Delete a pilot's link: the sealed token and the accounts they chose go with it. True if there was one. */
  deleteBankingLink(discordId: string): boolean {
    return this.tx(() => {
      this.run('DELETE FROM banking_accounts WHERE discord_id = ?', discordId);
      return this.run('DELETE FROM banking_links WHERE discord_id = ?', discordId).changes > 0;
    });
  }

  listBankingAccounts(discordId: string): BankingAccount[] {
    return this.all('SELECT * FROM banking_accounts WHERE discord_id = ? ORDER BY account_number', discordId).map(toBankingAccount);
  }

  /** The accounts a pilot watches become exactly these (each with the cursor it is given). */
  replaceBankingAccounts(discordId: string, accounts: Array<{ number: string; name: string; kind: string | null; lastTxId: number | null }>): void {
    this.tx(() => {
      this.run('DELETE FROM banking_accounts WHERE discord_id = ?', discordId);
      for (const a of accounts) this.run('INSERT INTO banking_accounts(discord_id, account_number, name, kind, last_tx_id) VALUES (?,?,?,?,?)', discordId, a.number, a.name, a.kind, a.lastTxId);
    });
  }

  setBankingCursor(discordId: string, number: string, lastTxId: number): void {
    this.run('UPDATE banking_accounts SET last_tx_id = ? WHERE discord_id = ? AND account_number = ?', lastTxId, discordId, number);
  }

  removeBankingAccount(discordId: string, number: string): void {
    this.run('DELETE FROM banking_accounts WHERE discord_id = ? AND account_number = ?', discordId, number);
  }

  /** The pilots whose accounts are due to be looked at, longest overdue first. */
  listDueBankingLinks(now: number): BankingLink[] {
    // A "next look" further off than any pause the bot sets (an hour at most) was written before the PC's clock was put back: it is due.
    return this.all("SELECT * FROM banking_links WHERE step = 'active' AND (next_poll_at IS NULL OR next_poll_at <= ? OR next_poll_at > ?) ORDER BY COALESCE(next_poll_at, 0), discord_id", now, now + 2 * 3_600_000).map(toBankingLink);
  }

  /** Forget conversations that were left half done (waiting for a token, or a token sent and no accounts chosen), with any token they held. Returns how many. */
  purgeBankingSetups(now: number): number {
    return this.run("DELETE FROM banking_links WHERE step <> 'active' AND expires_at IS NOT NULL AND expires_at <= ?", now).changes;
  }

  /* ------------------------------------------------------------------ flights to be told about (`/monitor`) */

  addFlightMonitor(m: { discordId: string; flightNo: string; airline: string; now: number; expiresAt: number }): FlightMonitor | null {
    const added = this.run('INSERT OR IGNORE INTO flight_monitors(discord_id, flight_no, airline, created_at, expires_at) VALUES (?,?,?,?,?)', m.discordId, m.flightNo, m.airline, m.now, m.expiresAt).changes > 0;
    return added ? (this.listFlightMonitors(m.discordId).find((x) => x.flightNo === m.flightNo) ?? null) : null;
  }

  listFlightMonitors(discordId?: string): FlightMonitor[] {
    return (discordId === undefined ? this.all('SELECT * FROM flight_monitors ORDER BY id') : this.all('SELECT * FROM flight_monitors WHERE discord_id = ? ORDER BY id', discordId)).map(toFlightMonitor);
  }

  updateFlightMonitor(id: number, patch: Partial<Pick<FlightMonitor, 'state' | 'nearSent' | 'dep' | 'arr' | 'lastSeenAt' | 'misses' | 'expiresAt' | 'groundSeen'>>): void {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    if (patch.state !== undefined) (sets.push('state = ?'), params.push(patch.state));
    if (patch.nearSent !== undefined) (sets.push('near_sent = ?'), params.push(patch.nearSent ? 1 : 0));
    if (patch.dep !== undefined) (sets.push('dep = ?'), params.push(patch.dep));
    if (patch.arr !== undefined) (sets.push('arr = ?'), params.push(patch.arr));
    if (patch.lastSeenAt !== undefined) (sets.push('last_seen_at = ?'), params.push(patch.lastSeenAt));
    if (patch.misses !== undefined) (sets.push('misses = ?'), params.push(patch.misses));
    if (patch.expiresAt !== undefined) (sets.push('expires_at = ?'), params.push(patch.expiresAt));
    if (patch.groundSeen !== undefined) (sets.push('ground_seen = ?'), params.push(patch.groundSeen));
    if (sets.length === 0) return;
    this.run(`UPDATE flight_monitors SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }

  /** Stop watching one flight (by number) for a person, or all of theirs. Returns how many were removed. */
  deleteFlightMonitors(discordId: string, flightNo?: string): number {
    return flightNo === undefined ? this.run('DELETE FROM flight_monitors WHERE discord_id = ?', discordId).changes : this.run('DELETE FROM flight_monitors WHERE discord_id = ? AND flight_no = ?', discordId, flightNo).changes;
  }

  deleteFlightMonitor(id: number): void {
    this.run('DELETE FROM flight_monitors WHERE id = ?', id);
  }

  /* ------------------------------------------------------------------ DM sessions */

  upsertSession(sess: {
    discordId: string;
    panelId: number;
    step: SessionStep;
    purpose?: SessionPurpose;
    jobId?: number | null;
    pendingLegs?: number[];
    attempts?: number;
    pendingText?: string | null;
    expiresAt: number;
  }): void {
    this.run(
      `INSERT INTO dm_sessions(discord_id, panel_id, step, purpose, job_id, pending_legs, attempts, pending_text, expires_at) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(discord_id) DO UPDATE SET panel_id = excluded.panel_id, step = excluded.step, purpose = excluded.purpose, job_id = excluded.job_id,
         pending_legs = excluded.pending_legs, attempts = excluded.attempts, pending_text = excluded.pending_text, expires_at = excluded.expires_at`,
      sess.discordId,
      sess.panelId,
      sess.step,
      sess.purpose ?? 'reserve',
      sess.jobId ?? null,
      JSON.stringify(sess.pendingLegs ?? []),
      sess.attempts ?? 0,
      sess.pendingText ?? null,
      sess.expiresAt,
    );
  }

  getSession(discordId: string, now: number): DmSession | null {
    const r = this.get('SELECT * FROM dm_sessions WHERE discord_id = ? AND expires_at > ?', discordId, now);
    if (!r) return null;
    return {
      discordId: s(r.discord_id),
      panelId: n(r.panel_id),
      step: s(r.step) as SessionStep,
      purpose: s(r.purpose) === 'backup' ? 'backup' : 'reserve',
      jobId: nn(r.job_id),
      pendingLegs: parseJsonArray<number>(r.pending_legs, []).map(Number),
      attempts: n(r.attempts),
      pendingText: typeof r.pending_text === 'string' ? r.pending_text : null,
      expiresAt: n(r.expires_at),
    };
  }

  deleteSession(discordId: string): void {
    this.run('DELETE FROM dm_sessions WHERE discord_id = ?', discordId);
  }

  purgeSessions(now: number): void {
    this.run('DELETE FROM dm_sessions WHERE expires_at <= ?', now);
  }

  /* ------------------------------------------------------------------ paying pilots */

  /** What an admin set up for paying a panel's pilots, or null when nothing was ever set. */
  getPayrollSettings(panelId: number): PayrollSettings | null {
    const r = this.get('SELECT * FROM payroll_settings WHERE panel_id = ?', panelId);
    return r ? toPayrollSettings(r) : null;
  }

  /** Every panel's settings that are switched on. */
  listPayrollEnabled(): PayrollSettings[] {
    return this.all('SELECT * FROM payroll_settings WHERE enabled = 1 ORDER BY panel_id').map(toPayrollSettings);
  }

  /** Change some of a panel's payroll settings (the rest are kept); the row is made on the first change. */
  savePayrollSettings(panelId: number, patch: Partial<Omit<PayrollSettings, 'panelId'>>): PayrollSettings {
    this.run('INSERT OR IGNORE INTO payroll_settings(panel_id) VALUES (?)', panelId);
    const sets: string[] = [];
    const params: SQLInputValue[] = [];
    const set = (column: string, value: SQLInputValue) => (sets.push(`${column} = ?`), params.push(value));
    if (patch.enabled !== undefined) set('enabled', patch.enabled ? 1 : 0);
    if (patch.sourceAccount !== undefined) set('source_account', patch.sourceAccount);
    if (patch.infoSheetId !== undefined) set('info_sheet_id', patch.infoSheetId);
    if (patch.infoGid !== undefined) set('info_gid', patch.infoGid);
    if (patch.startDay !== undefined) set('start_day', patch.startDay);
    if (patch.runAtMinute !== undefined) {
      if (!Number.isInteger(patch.runAtMinute) || patch.runAtMinute < 0 || patch.runAtMinute >= 1440) throw new Error('The time of day has to be a minute from 0 to 1439.');
      set('run_at_minute', patch.runAtMinute);
    }
    if (patch.ownerId !== undefined) set('owner_id', patch.ownerId);
    if (patch.lastRunDay !== undefined) set('last_run_day', patch.lastRunDay);
    if (patch.sendTo !== undefined) {
      if (patch.sendTo !== 'here' && patch.sendTo !== 'dm' && patch.sendTo !== 'channel') throw new Error(`The pay list goes here, to a DM or to a channel, not ${String(patch.sendTo)}`);
      set('send_to', patch.sendTo);
    }
    if (patch.channelId !== undefined) set('channel_id', patch.channelId);
    if (sets.length > 0) this.run(`UPDATE payroll_settings SET ${sets.join(', ')} WHERE panel_id = ?`, ...params, panelId);
    return this.getPayrollSettings(panelId) as PayrollSettings;
  }

  /** The newest ledger row for a sheet flight (by its key), if the bot ever began paying it. */
  ledgerBySourceKey(panelId: number, sourceKey: string): LedgerEntry | null {
    const r = this.get('SELECT * FROM payroll_payments WHERE panel_id = ? AND source_key = ? ORDER BY id DESC LIMIT 1', panelId, sourceKey);
    return r ? toLedgerEntry(r) : null;
  }

  ledgerByUniqueId(panelId: number, uniqueId: string): LedgerEntry | null {
    const r = this.get('SELECT * FROM payroll_payments WHERE panel_id = ? AND unique_id = ?', panelId, uniqueId);
    return r ? toLedgerEntry(r) : null;
  }

  /**
   * Write down that a payment is about to be sent, before it is. False when that unique ID is already in the ledger and was not a failure (it is
   * paid, or it is being sent, or was and nobody knows): then nothing is to be sent. A payment that failed is the one thing that may be tried again,
   * under the same unique ID.
   */
  ledgerBegin(panelId: number, e: { uniqueId: string; sourceKey: string | null; pilot: string; fshubId: number | null; account: string; cents: number }, now: number): boolean {
    return this.tx(() => {
      const have = this.ledgerByUniqueId(panelId, e.uniqueId);
      if (have && have.status !== 'failed') return false;
      if (have) {
        this.run(`UPDATE payroll_payments SET status = 'sending', source_key = ?, pilot = ?, fshub_id = ?, account = ?, cents = ?, detail = NULL, updated_at = ? WHERE id = ?`, e.sourceKey, e.pilot, e.fshubId, e.account, e.cents, now, have.id);
        return true;
      }
      this.run(
        `INSERT INTO payroll_payments(panel_id, unique_id, source_key, pilot, fshub_id, account, cents, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,'sending',?,?)`,
        panelId,
        e.uniqueId,
        e.sourceKey,
        e.pilot,
        e.fshubId,
        e.account,
        e.cents,
        now,
        now,
      );
      return true;
    });
  }

  /** What became of a payment that was begun: the bank said yes (`paid`) or no (`failed`, with why). */
  ledgerFinish(panelId: number, uniqueId: string, status: 'paid' | 'failed', detail: string | null, now: number): void {
    this.run('UPDATE payroll_payments SET status = ?, detail = ?, updated_at = ? WHERE panel_id = ? AND unique_id = ?', status, detail, now, panelId, uniqueId);
  }

  /** The account this FsHub pilot was most recently paid into, or null if they never were. */
  lastPaidAccount(panelId: number, fshubId: number): string | null {
    const r = this.get(`SELECT account FROM payroll_payments WHERE panel_id = ? AND fshub_id = ? AND status = 'paid' ORDER BY updated_at DESC, id DESC LIMIT 1`, panelId, fshubId);
    return r ? s(r.account) : null;
  }

  /** Every payment of a panel that was made, or was begun and never answered, oldest first. */
  ledgerOutstanding(panelId: number): LedgerEntry[] {
    return this.all(`SELECT * FROM payroll_payments WHERE panel_id = ? AND status != 'failed' ORDER BY id`, panelId).map(toLedgerEntry);
  }

  /** The newest ledger rows, newest first. */
  listLedger(panelId: number, limit: number): LedgerEntry[] {
    return this.all('SELECT * FROM payroll_payments WHERE panel_id = ? ORDER BY id DESC LIMIT ?', panelId, limit).map(toLedgerEntry);
  }

  /** Rows still marked as being sent, which nobody has settled. */
  countUnsettledPayments(panelId: number): number {
    return n(this.get(`SELECT count(*) AS c FROM payroll_payments WHERE panel_id = ? AND status = 'sending'`, panelId)?.c ?? 0);
  }

  /** The FsHub pilot IDs the bot ties to a name written in a sheet: by what the pilot told it, or by a flight it wrote that name on. */
  fshubIdsForSheetName(name: string): number[] {
    return this.all(
      `SELECT DISTINCT fshub_id FROM pilot_ids WHERE discord_id IN (
         SELECT discord_id FROM leg_reservations WHERE lower(sheet_name) = lower(?)
         UNION SELECT discord_id FROM pilot_names WHERE lower(name) = lower(?))`,
      name.trim(),
      name.trim(),
    ).map((r) => n(r.fshub_id));
  }

  /** The Discord IDs the bot ties to a name written in a sheet: by what a pilot told it themselves (pilot_names, from the account
   *  name on My details), or by a flight it wrote that name on for them before (a past reservation's own sheet_name). Used to find
   *  who to DM for a flight nobody has reserved in Discord, only named in the airline's own sheet - see services/pilotNames.ts's
   *  `legHolderId`, which never guesses when this comes back with more than one name, or none. */
  discordIdsForSheetName(name: string): string[] {
    return [
      ...new Set(
        this.all(
          `SELECT discord_id FROM leg_reservations WHERE lower(sheet_name) = lower(?)
           UNION SELECT discord_id FROM pilot_names WHERE lower(name) = lower(?)`,
          name.trim(),
          name.trim(),
        ).map((r) => s(r.discord_id)),
      ),
    ];
  }

  /** The names the bot has for a FsHub pilot: what FsHub calls them, and what they were called on the airline's flights it has read. */
  fshubNamesForId(panelId: number, fshubId: number): string[] {
    const out = new Set<string>();
    for (const r of this.all('SELECT fshub_name AS name FROM pilot_ids WHERE fshub_id = ? AND fshub_name IS NOT NULL', fshubId)) out.add(s(r.name));
    for (const r of this.all('SELECT DISTINCT pilot_name AS name FROM fshub_flights WHERE panel_id = ? AND pilot_id = ? AND pilot_name IS NOT NULL', panelId, fshubId)) out.add(s(r.name));
    return [...out];
  }

  /** Does the bot know this FsHub pilot at all (a pilot who told it, or one who flew one of the airline's flights it has read)? */
  knowsFshubId(panelId: number, fshubId: number): boolean {
    return (
      this.get('SELECT 1 AS x FROM pilot_ids WHERE fshub_id = ?', fshubId) !== undefined ||
      this.get('SELECT 1 AS x FROM fshub_flights WHERE panel_id = ? AND pilot_id = ? LIMIT 1', panelId, fshubId) !== undefined
    );
  }

  /** A list of payments waiting for an admin to check it. Replaces any with the same token. */
  savePayrollDraft(d: { token: string; panelId: number; askerId: string; place: string; body: string; createdAt: number; expiresAt: number }): void {
    this.run(
      `INSERT INTO payroll_drafts(token, panel_id, asker_id, place, body, created_at, expires_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(token) DO UPDATE SET body = excluded.body, expires_at = excluded.expires_at`,
      d.token,
      d.panelId,
      d.askerId,
      d.place,
      d.body,
      d.createdAt,
      d.expiresAt,
    );
  }

  getPayrollDraft(token: string, now: number): { token: string; panelId: number; askerId: string; place: string; body: string; createdAt: number; expiresAt: number } | null {
    const r = this.get('SELECT * FROM payroll_drafts WHERE token = ? AND expires_at > ?', token, now);
    return r ? { token: s(r.token), panelId: n(r.panel_id), askerId: s(r.asker_id), place: s(r.place), body: s(r.body), createdAt: n(r.created_at), expiresAt: n(r.expires_at) } : null;
  }

  /** Take a list away. True only for the one call that did (so of two people pressing at once, one gets it). */
  deletePayrollDraft(token: string): boolean {
    return this.run('DELETE FROM payroll_drafts WHERE token = ?', token).changes > 0;
  }

  /** Drop a panel's older lists when a new one is made, and any that have run out. */
  clearPayrollDrafts(panelId: number, now: number): void {
    this.run('DELETE FROM payroll_drafts WHERE panel_id = ? OR expires_at <= ?', panelId, now);
  }

  /* ------------------------------------------------------------------ Pilot Pay cells this bot wrote */

  /** Remember that these flights' Pilot Pay cells were written by this bot (a flight written again keeps one record, with the newest amount). */
  recordPayWrites(panelId: number, writes: Array<{ sourceKey: string; cents: number }>, now: number): void {
    this.tx(() => {
      for (const w of writes) this.run('INSERT OR REPLACE INTO pay_writes(panel_id, source_key, cents, written_at) VALUES (?,?,?,?)', panelId, w.sourceKey, w.cents, now);
    });
  }

  /** The flights (by their key in the sheet) whose Pilot Pay cell this bot has written. */
  payWrittenKeys(panelId: number): Set<string> {
    return new Set(this.all('SELECT source_key FROM pay_writes WHERE panel_id = ?', panelId).map((r) => s(r.source_key)));
  }
}

/** What an admin set up for paying a panel's pilots. */
export interface PayrollSettings {
  panelId: number;
  enabled: boolean;
  /** The airline's account the pay comes out of. */
  sourceAccount: string | null;
  /** The tab of a sheet that lists the pilots (name, FsHub ID, bank account). */
  infoSheetId: string | null;
  infoGid: string | null;
  /** Midnight (Zulu) of the first flight day that is ever paid: earlier flights are never put on a list. */
  startDay: number | null;
  /** Minutes after midnight (Zulu) at which each day's list is made. */
  runAtMinute: number;
  /** The admin who set it up last: a list made on its own, with nobody asking, goes to their DMs unless a channel is chosen. */
  ownerId: string | null;
  /** The Zulu day (midnight, epoch ms) a list was last made for. */
  lastRunDay: number | null;
  /** Where the list is shown. Chosen for the pay list alone, since it holds bank account numbers: never taken from where profit previews go. */
  sendTo: ProfitSendTo;
  /** The channel it is posted in when `sendTo` is 'channel'; kept when it is switched away, so switching back needs no channel. */
  channelId: string | null;
}

/** One payment the bot has begun to make. */
export interface LedgerEntry {
  id: number;
  panelId: number;
  uniqueId: string;
  sourceKey: string | null;
  pilot: string;
  fshubId: number | null;
  account: string;
  cents: number;
  status: 'sending' | 'paid' | 'failed';
  detail: string | null;
  createdAt: number;
  updatedAt: number;
}

const toPayrollSettings = (r: Row): PayrollSettings => ({
  panelId: n(r.panel_id),
  enabled: n(r.enabled) !== 0,
  sourceAccount: sn(r.source_account),
  infoSheetId: sn(r.info_sheet_id),
  infoGid: sn(r.info_gid),
  startDay: r.start_day === null || r.start_day === undefined ? null : n(r.start_day),
  runAtMinute: n(r.run_at_minute),
  ownerId: sn(r.owner_id),
  lastRunDay: r.last_run_day === null || r.last_run_day === undefined ? null : n(r.last_run_day),
  sendTo: s(r.send_to) === 'dm' ? 'dm' : s(r.send_to) === 'channel' ? 'channel' : 'here',
  channelId: sn(r.channel_id),
});

const toLedgerEntry = (r: Row): LedgerEntry => ({
  id: n(r.id),
  panelId: n(r.panel_id),
  uniqueId: s(r.unique_id),
  sourceKey: sn(r.source_key),
  pilot: s(r.pilot),
  fshubId: r.fshub_id === null || r.fshub_id === undefined ? null : n(r.fshub_id),
  account: s(r.account),
  cents: n(r.cents),
  status: s(r.status) === 'paid' ? 'paid' : s(r.status) === 'failed' ? 'failed' : 'sending',
  detail: sn(r.detail),
  createdAt: n(r.created_at),
  updatedAt: n(r.updated_at),
});

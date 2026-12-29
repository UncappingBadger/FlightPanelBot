import { silentLogger, type Logger } from '../util/log.js';
import type { HealthLog } from './health.js';
import type { JobService } from './jobs.js';
import type { SourceRefresher } from './refresh.js';
import type { ReminderService } from './reminders.js';
import type { CoverService } from './cover.js';

/**
 * Whether a check's own due-gate found this pass worth acting on, going by what `run()` resolved to: a count or a list means something
 * happened only once it is not empty, a boolean says so directly, and anything else (no signal to give) is taken as yes, as it always was
 * before a check could say otherwise. A thrown error is handled separately, by the caller, on its own terms.
 */
function didRealWork(out: unknown): boolean {
  if (typeof out === 'boolean') return out;
  if (typeof out === 'number') return out > 0;
  if (Array.isArray(out)) return out.length > 0;
  return true;
}

export interface SchedulerOptions {
  /** How often the loop wakes up (ms). */
  tickMs?: number;
  logger?: Logger;
  /** Where each check's outcome is recorded, for the Status page. Left out, nothing is recorded. */
  health?: HealthLog;
  /** Announces flights that still have no pilot a day before they start. */
  reminders?: Pick<ReminderService, 'run'>;
  /** Tells an airline's managers about the flights pilots gave up that still have nobody, when it is time. */
  cover?: Pick<CoverService, 'run'>;
  /** Redraws the servers' AeroDAQ market boards when they are due. */
  markets?: { run(): Promise<unknown> };
  /**
   * Redraws the servers' weather boards when they are due (every ten minutes). It asks VATSIM for a report for each airport, which can be slow,
   * so it goes on beside the main pass, not inside it, and an overlapping run is skipped.
   */
  weather?: { run(): Promise<unknown> };
  /**
   * Reads the airport figures that are due (a few a pass, so that each is read once a day) and redraws the servers' hubs boards. Beside the
   * main pass, like the weather boards.
   */
  hubs?: { run(): Promise<unknown> };
  /** Looks at the bank accounts pilots chose to be told about (`/banking`), when due (every five minutes). Beside the main pass, like the weather boards. */
  banking?: { run(): Promise<unknown> };
  /** Looks at the flights people asked to be told about (`/monitor`) in FsHub's live feed. Runs in the same lane, after the expected landing times. */
  monitors?: { run(): Promise<unknown> };
  /** Deletes the "pilots needed" announcements from before today (the midnight tidy-up). */
  cleanup?: { run(): Promise<unknown> };
  /** Deletes what was posted in the managers' channels a day ago (discord/managerNotices.ts). */
  notices?: { run(): Promise<unknown> };
  /** Redraws the panels whose list changed only because time passed (a flight came within the panel's period, a completed one aged out). */
  panels?: { run(): void };
  /** Reads the FsHub rosters and flights of linked airlines when they are due. Runs beside the main pass (see `startLane`). */
  fshub?: { run(): Promise<unknown> };
  /** Completes the flights FsHub shows flown, once an hour. Runs after the FsHub reads, in the same lane. */
  autoComplete?: { run(): Promise<unknown> };
  /** Follows pilots' flights live and completes a flight soon after it lands. Runs in the same lane, after the FsHub reads and before the warnings. */
  live?: { run(): Promise<unknown> };
  /** Reads when the airline's flights in the air are expected to land, for the panel and `/eta`. Runs in the same lane, after live tracking. */
  etas?: { run(): Promise<unknown> };
  /** Starts reading Aeroconomy's flight numbers when they are due. The read goes on in the background, so this returns at once. */
  numbers?: { run(): Promise<unknown> };
  /** Sends the once-a-day note, when one is set up. Runs in the same lane, last. */
  daily?: { run(): Promise<unknown> };
  /** Ferry flights that have been flown, or have run out (services/ferry.ts). */
  ferries?: { run(): Promise<unknown> };
  /** Tells the managers which aircraft need servicing, once an hour (services/serviceWatch.ts). Runs in the same lane, after the FsHub reads. */
  service?: { run(): Promise<unknown> };
  /** The airline's Fleet Update: aircraft under maintenance, not flyable, or with a systems failure, every five minutes (services/fleetUpdate.ts). Runs in the same lane, beside the aircraft service check. */
  fleetUpdate?: { run(): Promise<unknown> };
  /** Doris's post of the day, in her channel (services/doris.ts). */
  doris?: { run(): Promise<unknown> };
  /** The airline's Operations Update, once the windows of a day's flights have closed (services/operationsUpdate.ts). Runs in the same lane, last. */
  operations?: { run(): Promise<unknown> };
  /** Makes the day's list of pilot payments for an admin to check, at the time they chose. Nothing is paid by it. Runs in the same lane, last. */
  payroll?: { run(): Promise<unknown> };
  /** Warns pilots (and their backups) shortly before the latest take-off that still makes a flight's window. Runs in the same lane, after the FsHub reads. */
  departures?: { run(): Promise<unknown> };
  /** 1.0's flight-plan advisory (services/flightAdvisor.ts): tells a pilot in the air when their live ETA is trending meaningfully outside their flight's
   *  window. Runs in the same lane, right after the departure warnings, for the same reason (the live feed is current by then). */
  advisor?: { run(): Promise<unknown> };
  /** 1.0's airframe/manifest safety net (services/airframeMonitor.ts): tells a pilot on one of the airline's own flights when FsHub does not see them
   *  in one of the airline's registered aircraft, or Aeroconomy's manifest for the leg is not assigned to it. Runs in the same lane, beside the advisor. */
  airframe?: { run(): Promise<unknown> };
  /** Puts backup pilots that are not in the airline's sheet yet there (once an hour). Runs in the same lane, after the reads and completions. */
  backups?: { run(): Promise<unknown> };
  /** Tries again the changes to the sheets that did not take. Runs in the same lane, before the backup pilots. */
  retries?: { run(): Promise<unknown> };
}

/**
 * One timer for all background work: closing jobs whose deadline has passed, the 24-hourly source
 * refresh, asking for pilots for unstaffed flights, the AeroDAQ market boards, and housekeeping.
 */
export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly tickMs: number;
  private readonly log: Logger;
  private readonly health: SchedulerOptions['health'];
  private readonly reminders: SchedulerOptions['reminders'];
  private readonly cover: SchedulerOptions['cover'];
  private readonly markets: SchedulerOptions['markets'];
  private readonly weather: SchedulerOptions['weather'];
  private weatherRun: Promise<unknown> = Promise.resolve();
  private readonly hubs: SchedulerOptions['hubs'];
  private hubsRun: Promise<unknown> = Promise.resolve();
  private readonly banking: SchedulerOptions['banking'];
  private bankingRun: Promise<unknown> = Promise.resolve();
  private readonly monitors: SchedulerOptions['monitors'];
  private readonly cleanup: SchedulerOptions['cleanup'];
  private readonly notices: SchedulerOptions['notices'];
  private readonly fshub: SchedulerOptions['fshub'];
  private readonly autoComplete: SchedulerOptions['autoComplete'];
  private readonly departures: SchedulerOptions['departures'];
  private readonly advisor: SchedulerOptions['advisor'];
  private readonly airframe: SchedulerOptions['airframe'];
  private readonly live: SchedulerOptions['live'];
  private readonly etas: SchedulerOptions['etas'];
  private readonly numbers: SchedulerOptions['numbers'];
  private readonly daily: SchedulerOptions['daily'];
  private readonly doris: SchedulerOptions['doris'];
  private readonly operations: SchedulerOptions['operations'];
  private readonly ferries: SchedulerOptions['ferries'];
  private readonly service: SchedulerOptions['service'];
  private readonly fleetUpdate: SchedulerOptions['fleetUpdate'];
  private readonly payroll: SchedulerOptions['payroll'];
  private readonly backups: SchedulerOptions['backups'];
  private readonly retries: SchedulerOptions['retries'];
  private readonly panels: SchedulerOptions['panels'];
  private laneRunning = false;
  private lane: Promise<void> = Promise.resolve();
  /** Set by `stop()`: a pass or lane already under way starts no further step, so nothing touches the database or Discord once they are closed. */
  private stopped = false;

  constructor(
    private readonly jobs: JobService,
    private readonly refresher: SourceRefresher,
    opts: SchedulerOptions = {},
  ) {
    this.tickMs = opts.tickMs ?? 60_000;
    this.log = opts.logger ?? silentLogger;
    this.health = opts.health;
    this.reminders = opts.reminders;
    this.cover = opts.cover;
    this.markets = opts.markets;
    this.weather = opts.weather;
    this.hubs = opts.hubs;
    this.banking = opts.banking;
    this.monitors = opts.monitors;
    this.cleanup = opts.cleanup;
    this.notices = opts.notices;
    this.fshub = opts.fshub;
    this.autoComplete = opts.autoComplete;
    this.departures = opts.departures;
    this.advisor = opts.advisor;
    this.airframe = opts.airframe;
    this.live = opts.live;
    this.etas = opts.etas;
    this.numbers = opts.numbers;
    this.daily = opts.daily;
    this.doris = opts.doris;
    this.operations = opts.operations;
    this.ferries = opts.ferries;
    this.service = opts.service;
    this.fleetUpdate = opts.fleetUpdate;
    this.payroll = opts.payroll;
    this.backups = opts.backups;
    this.retries = opts.retries;
    this.panels = opts.panels;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * The FsHub work (rosters, flights, the hourly completion) and the departure warnings: they talk to a service that can be slow, and a hung request
   * takes up to a dozen seconds to give up, a first read of an airline's flights tens of requests. It has a lane of its
   * own so that never holds up the reminders, the midnight tidy-up or the market boards in the main pass, and an
   * overlapping lane is skipped just as an overlapping pass is.
   */
  private startLane(): Promise<void> {
    if (this.stopped || this.laneRunning || (!this.fshub && !this.autoComplete && !this.live && !this.etas && !this.monitors && !this.numbers && !this.departures && !this.advisor && !this.airframe && !this.daily && !this.doris && !this.operations && !this.ferries && !this.service && !this.fleetUpdate && !this.payroll && !this.backups && !this.retries)) return this.lane;
    this.laneRunning = true;
    this.lane = (async () => {
      try {
        await this.step(this.fshub, 'fshub', 'FsHub roster and flight sync failed');
        await this.step(this.autoComplete, 'autoComplete', 'FsHub auto-complete failed');
        // After the FsHub reads, and after the scheduled flights have claimed their landings.
        await this.step(this.ferries, 'ferries', 'Checking ferry flights failed');
        // Which aircraft need a check or work (two requests to Aeroconomy for each airline somebody is set up to tell, once an hour).
        await this.step(this.service, 'service', 'Looking at the aircraft that need servicing failed');
        // The Fleet Update (two requests to Aeroconomy for each airline a channel is chosen for, every five minutes, less while an aircraft's lock is timed).
        await this.step(this.fleetUpdate, 'fleetUpdate', 'The Fleet Update failed');
        // Who is flying, and a look for the flights of pilots who have just landed (after the reads, so they are current).
        await this.step(this.live, 'live', 'Live tracking failed');
        // When the flights in the air are expected to land (one request for each airline).
        await this.step(this.etas, 'etas', 'Reading expected landing times failed');
        // Flights people asked to be told about, from the same live feed (one request for each airline).
        await this.step(this.monitors, 'monitors', 'Watching flights failed');
        // Aeroconomy's flight numbers, when due. This only starts the (slow) read in the background.
        await this.step(this.numbers, 'numbers', 'Reading Aeroconomy flight numbers failed');
        // After the FsHub reads, so a leg FsHub has just shown flown is not warned about; and here, not in the main pass, because the
        // first look at an airport can mean a large download.
        await this.step(this.departures, 'departures', 'Departure warnings failed');
        // Same reason as the departure warnings: the live feed is current by now.
        await this.step(this.advisor, 'advisor', 'Flight-plan advisory failed');
        await this.step(this.airframe, 'airframe', 'Airframe/manifest safety net failed');
        // Changes to the sheets that did not take a few minutes ago.
        await this.step(this.retries, 'retries', 'Trying sheet changes again failed');
        // Backup pilots put down before they were written in the sheet, or while it could not be reached.
        await this.step(this.backups, 'backupPilots', 'Checking the backup pilots against the sheet failed');
        await this.step(this.daily, 'daily', 'The daily note failed');
        await this.step(this.doris, 'doris', "Doris's post failed");
        await this.step(this.operations, 'operations', 'The Operations Update failed');
        await this.step(this.payroll, 'payroll', 'The daily pay list failed');
      } finally {
        this.laneRunning = false;
      }
    })();
    return this.lane;
  }

  /** One step of a pass or lane. Once the bot is stopping, a step that has not started is not started (the database and Discord are about to be
   *  closed), and one that was cut short by that is not reported as a failure. A thrown error is always recorded, whatever the timing. A clean
   *  pass that found nothing due only marks `health.seen(id)`, not `health.mark(id, true)`: that keeps "last ran" (`at`) honest, so a check due
   *  once an hour is not shown as having just run every minute, while still proving to the Status page's "late" check that the scheduler is
   *  still reaching this step every pass - which a once-a-day check, or one nobody has ever had reason to use, otherwise would not. */
  private async step(work: { run(): Promise<unknown> } | undefined, id: string, what: string): Promise<void> {
    if (!work || this.stopped) return;
    try {
      const out = await work.run();
      if (didRealWork(out)) this.health?.mark(id, true);
      else this.health?.seen(id);
    } catch (e) {
      this.health?.mark(id, false, e instanceof Error ? e.message : String(e));
      if (!this.stopped) this.log.error(what, e);
    }
  }

  /** A step that runs beside the pass rather than inside it (weather, hubs and banking): the promise is still tracked by `idle()`, and its
   *  outcome is still recorded for the Status page on the same terms as `step`, but nothing here awaits it. */
  private aside(run: () => Promise<unknown>, id: string, what: string): Promise<unknown> {
    return run()
      .then((out) => {
        if (didRealWork(out)) this.health?.mark(id, true);
        else this.health?.seen(id);
      })
      .catch((e) => {
        this.health?.mark(id, false, e instanceof Error ? e.message : String(e));
        if (!this.stopped) this.log.error(what, e);
      });
  }

  /** Resolves once the FsHub lane, and the weather boards' redraw, have finished what they are doing (for tests, and for a tidy shutdown). */
  async idle(): Promise<void> {
    await Promise.all([this.lane, this.weatherRun, this.hubsRun, this.bankingRun]);
  }

  /** One pass of background work. Overlapping passes are skipped rather than queued. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      // Pull fresh jobs first, then close anything past its deadline.
      await this.step({ run: () => this.refresher.refreshDue() }, 'sources', 'Source refresh failed');
      if (this.stopped) return;
      await this.step(
        {
          run: async () => {
            this.jobs.expireDue();
            this.jobs.cleanup();
          },
        },
        'jobs',
        'Job cleanup failed',
      );
      if (this.stopped) return;
      // A flight may have come within the panel's period, or a completed one aged out, with nothing else changing.
      try {
        this.panels?.run();
      } catch (e) {
        this.log.error('Panel time check failed', e);
      }
      // Clear the "pilots needed" list of a day that is nearly over away (23:59 UTC), first, so it is gone before the next one is posted...
      await this.step(this.cleanup, 'cleanup', 'Announcement cleanup failed');
      if (this.stopped) return;
      // ...then, at midnight UTC, list the day's flights that still have nobody (a failure in one cannot block the other).
      await this.step(this.reminders, 'reminders', 'Pilot reminders failed');
      if (this.stopped) return;
      // The flights pilots gave up that nobody has taken: their managers are told when the time is up.
      await this.step(this.cover, 'cover', 'Telling the managers about flights given up failed');
      if (this.stopped) return;
      // What has been in the managers' channels for a day is taken down.
      await this.step(this.notices, 'notices', "Tidying the managers' channels failed");
      if (this.stopped) return;
      // And keep any AeroDAQ market boards fresh.
      await this.step(this.markets, 'markets', 'Market boards failed');
      if (this.stopped) return;
      // The weather boards, beside this pass for the same reason as FsHub's work: they ask VATSIM once for each airport.
      const weather = this.weather;
      if (weather) this.weatherRun = this.aside(() => weather.run(), 'weather', 'Weather boards failed');
      // The airport figures and the hubs boards, the same way: the airports are read from Aeroconomy a few at a time.
      const hubs = this.hubs;
      if (hubs) this.hubsRun = this.aside(() => hubs.run(), 'hubs', 'Hubs boards failed');
      // Pilots' bank accounts, the same way: each is a request to Aeroconomy, which is asked slowly.
      const banking = this.banking;
      if (banking) this.bankingRun = this.aside(() => banking.run(), 'banking', 'Payment messages failed');
      // FsHub's work goes on beside this pass, not inside it.
      void this.startLane();
    } catch (e) {
      if (!this.stopped) this.log.error('Scheduler tick failed', e);
    } finally {
      this.running = false;
    }
  }
}

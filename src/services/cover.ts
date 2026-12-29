import type { CoverWatch, Job, JobView, Panel, Store } from '../db/store.js';
import type { GaveUpNotice } from './events.js';
import type { JobService } from './jobs.js';
import { legList, mention, plainText, routeText, truncate, ts } from '../util/format.js';
import { appNow } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';

/** How long a backup pilot, told the flight is open again, has to take it before the airline's managers are told that nobody has. */
export const COVER_WAIT_MS = 30 * 60_000;
/**
 * A short wait before the managers are told of a flight with no backup, so that the legs of one flight given back in one press, one after
 * another, come as one message, and a flight somebody else takes in that moment is not announced at all.
 */
export const COVER_SETTLE_MS = 2_000;
/** A notice that could not be delivered (nobody could be reached) is tried again for this long after it was due, and then let go. */
const GIVE_UP_AFTER_MS = 10 * 60_000;

/** Is the flight's window open now: it is still to be flown, it has started (a flight with no start has) and it has not run out? */
export const windowIsOpen = (job: Pick<Job, 'status' | 'completedAt' | 'availableFrom' | 'deadline'>, now: number): boolean =>
  job.status === 'open' && job.completedAt === null && (job.availableFrom === null || job.availableFrom <= now) && (job.deadline === null || job.deadline > now);

/** Say something to the managers of an airline, pinging the given pilots (the one who gave the flight up, and its backup if it had one); true if somebody was told. */
export type TellManagers = (panel: Panel, text: string, pingIds: readonly string[]) => Promise<boolean>;

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * What the managers are told about a flight a pilot gave up that nobody has taken: `free` are its legs with nobody on them. With a backup pilot
 * (`w.backupId`) it is the message sent when the time given to the backup has run out.
 */
export function coverMessage(panel: Panel, view: JobView, w: CoverWatch, free: number[]): string {
  const { job, legs } = view;
  const several = legs.length > 1;
  const airline = plainText(truncate(panel.airlineName, 60));
  const head = [`**${job.code}**`, several ? `${routeText(legs)} (${legs.length} legs)` : routeText(legs)];
  if (job.aircraft) head.push(`✈ ${plainText(truncate(job.aircraft, 40))}`);
  const gaveUp = several ? `${w.legNos.length === 1 ? 'leg' : 'legs'} ${legList(w.legNos)}` : 'it';
  const needs = several ? `${free.length === 1 ? 'Leg' : 'Legs'} ${legList(free)} ${free.length === 1 ? 'needs' : 'need'} a pilot.` : 'It needs a pilot.';
  const who = mention(w.discordId);
  const lines =
    w.backupId === null
      ? [`🔔 **A pilot gave up a flight** · ${airline}`, head.join(' · '), `${who} took their name off ${gaveUp}, and nobody is down as its backup. ${needs}`]
      : [
          `🔔 **A flight still needs a pilot** · ${airline}`,
          head.join(' · '),
          `${who} took their name off ${gaveUp} ${ts(w.gaveUpAt, 'R')}. Its backup pilot, ${mention(w.backupId)}, was messaged then that it was open again, and nobody has reserved it since. ${needs}`,
        ];
  if (job.deadline !== null) lines.push(`Complete by ${ts(job.deadline, 'F')} (${ts(job.deadline, 'R')}).`);
  return lines.join('\n');
}

/**
 * Tells an airline's managers when a pilot gives up a flight that is open to be flown, so that they can find someone to fly it.
 *
 * - A flight with no backup pilot: the managers are told at once (a moment later, see `COVER_SETTLE_MS`), if nobody has taken it by then.
 * - A flight with a backup pilot: the backup is told it is open again (that is not done here) and given half an hour. The managers are told only
 *   if nobody, the backup or anyone else, has reserved it when that time is up.
 * - Only a flight whose window is open: one that opens later, or has run out, is not announced.
 *
 * Each flight waiting is kept in the database, so a restart does not lose it. Knows nothing about Discord: `tell` does the posting.
 */
export class CoverService {
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly later: (run: () => void, ms: number) => void;
  private running = false;

  constructor(
    private readonly d: {
      store: Store;
      jobs: Pick<JobService, 'view'>;
      tell: TellManagers;
      now?: () => number;
      logger?: Logger;
      /** Runs something a while from now (a timer that does not keep the program alive). Tests supply their own. */
      later?: (run: () => void, ms: number) => void;
    },
  ) {
    this.now = d.now ?? appNow;
    this.log = d.logger ?? silentLogger;
    this.later =
      d.later ??
      ((run, ms) => {
        const timer = setTimeout(run, ms);
        timer.unref?.();
      });
  }

  /** A pilot gave up some legs of a flight. Keeps it to tell the managers, when its window is open. */
  record(notice: GaveUpNotice): void {
    const now = this.now();
    const view = this.d.jobs.view(notice.jobId);
    if (!view || !windowIsOpen(view.job, now)) return;
    const wait = notice.backupId === null ? COVER_SETTLE_MS : COVER_WAIT_MS;
    this.d.store.saveCoverWatch({
      jobId: notice.jobId,
      panelId: notice.panelId,
      dueAt: now + wait,
      gaveUpAt: now,
      discordId: notice.discordId,
      legNos: notice.legNos,
      sheetNames: notice.sheetNames,
      backupId: notice.backupId,
    });
    // On time rather than at the next minute's pass. (A bot that is restarted meanwhile does it at its first pass.)
    this.later(() => void this.run(), wait + COVER_SETTLE_MS / 2);
  }

  /** Tell the managers of every flight whose time has come and which still has nobody. Returns how many flights were told. */
  async run(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const now = this.now();
      let told = 0;
      for (const w of this.d.store.listDueCoverWatches(now)) {
        if (await this.deal(w, now)) told++;
      }
      return told;
    } finally {
      this.running = false;
    }
  }

  private async deal(w: CoverWatch, now: number): Promise<boolean> {
    const panel = this.d.store.getPanel(w.panelId);
    const view = this.d.jobs.view(w.jobId);
    if (!panel || !view || !windowIsOpen(view.job, now)) {
      this.d.store.deleteCoverWatch(w.jobId);
      return false;
    }
    // A name the bot wrote in the sheet for the pilot who gave the leg up may still show there for a moment: that is not somebody flying it.
    const free = view.legs.filter((l) => w.legNos.includes(l.legNo) && !l.holder && (!l.sheetHolder || w.sheetNames.some((n) => same(n, l.sheetHolder as string)))).map((l) => l.legNo);
    if (free.length === 0) {
      this.d.store.deleteCoverWatch(w.jobId);
      return false;
    }
    let told = false;
    try {
      told = await this.d.tell(panel, coverMessage(panel, view, w, free), w.backupId === null ? [w.discordId] : [w.discordId, w.backupId]);
    } catch (e) {
      this.log.warn(`Could not tell the managers of ${panel.airlineName} that ${view.job.code} needs a pilot`, e);
    }
    if (told || now - w.dueAt >= GIVE_UP_AFTER_MS) {
      this.d.store.deleteCoverWatch(w.jobId);
      if (told) this.log.info(`Told the managers of ${panel.airlineName} that ${view.job.code} needs a pilot${w.backupId === null ? '' : ' (its backup pilot did not take it)'}`);
      else this.log.warn(`Nobody of ${panel.airlineName} could be told that ${view.job.code} needs a pilot`);
    }
    return told;
  }
}

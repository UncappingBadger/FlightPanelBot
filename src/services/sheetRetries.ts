import type { Panel, SheetRetry, Store } from '../db/store.js';
import { silentLogger, type Logger } from '../util/log.js';
import { appNow } from '../util/clock.js';
import { plainText, truncate } from '../util/format.js';
import { JobError, type JobService } from './jobs.js';
import type { ManagerLookup } from './safetyReport.js';
import { RETRYABLE, WriteBackError, type SheetWriteBack } from './writeback.js';

/** How long after a change did not take it is tried again. */
export const RETRY_AFTER_MS = 5 * 60_000;
/** Said to whoever asked, when a change did not take and is kept to be tried again. */
export const RETRY_PROMISE = `I'll check and try again in ${RETRY_AFTER_MS / 60_000} minutes, and ask a manager if that doesn't work either.`;
/** The most changes tried again in one pass (see `run`). */
const MAX_PER_PASS = 10;
/** The most flights named in one message to a manager. */
const MAX_LISTED = 15;

/** A change a pilot or admin asked for that the sheet did not take. */
export type SheetChange = Pick<SheetRetry, 'panelId' | 'kind' | 'jobId' | 'discordId' | 'sourceKey' | 'code' | 'name'> & Partial<Pick<SheetRetry, 'oldName' | 'flights'>>;

export type RetryWriter = Pick<SheetWriteBack, 'enabledFor' | 'claim' | 'unclaim' | 'claimBackup' | 'unclaimBackup' | 'rename' | 'renameBackup' | 'complete'>;

/** Whether a failed write is one to try again (the sheet itself saying no is an answer, not a failure). */
export const worthRetrying = (e: unknown): boolean => e instanceof WriteBackError && RETRYABLE.has(e.code);

type Outcome =
  /** It has taken now. */
  | { kind: 'done' }
  /** No longer wanted: given back since, or the sheet has its own answer. */
  | { kind: 'moot' }
  /** Failed again: somebody has to do it by hand. */
  | { kind: 'failed'; why: string };

/**
 * The changes to airlines' sheets that did not take. Each is tried once more a few minutes later, if what was asked for still stands; if it fails
 * again the airline's managers are told what to do by hand, and the pilot that a manager has been asked.
 */
export class SheetRetries {
  private readonly now: () => number;
  private readonly log: Logger;
  private running = false;
  private readonly toLook = new Map<number, Set<string>>();

  constructor(
    private readonly d: {
      store: Store;
      jobs: Pick<JobService, 'release' | 'removeBackup' | 'complete' | 'sheetNameCleared' | 'sheetNameReplaced'>;
      writeback: RetryWriter | null;
      /** Sends one private message; false when it could not be sent. */
      send: (discordId: string, content: string) => Promise<boolean>;
      managers: ManagerLookup;
      logger?: Logger;
      now?: () => number;
    },
  ) {
    this.now = d.now ?? appNow;
    this.log = d.logger ?? silentLogger;
  }

  /** Keep a change to try again. */
  later(change: SheetChange): void {
    const now = this.now();
    this.d.store.addSheetRetry({ ...change, oldName: change.oldName ?? null, flights: change.flights ?? [], dueAt: now + RETRY_AFTER_MS, createdAt: now });
    this.log.info(`A change to the sheet for ${change.code} did not take (${change.kind}); it is tried again in ${RETRY_AFTER_MS / 60_000} minutes`);
  }

  /**
   * Parts of a sheet that changed under a write and could not be made certain again: the airline's managers are asked to look. They are gathered
   * and sent together on the next pass, so an evening of somebody editing the sheet is one message and not twenty.
   */
  lookAt(panel: Panel, places: string[]): void {
    const kept = this.toLook.get(panel.id) ?? new Set<string>();
    for (const p of places) kept.add(p);
    this.toLook.set(panel.id, kept);
  }

  private async askToLook(): Promise<void> {
    for (const [panelId, places] of [...this.toLook]) {
      this.toLook.delete(panelId);
      const panel = this.d.store.getPanel(panelId);
      if (!panel) continue;
      await this.tellManagers(
        panel,
        `⚠️ **${plainText(panel.airlineName)}**: the sheet changed just as I was writing to it. Please check ${truncate([...places].join(', '), 600)}: something I wrote may be on the wrong row, or something that was there may be gone.`,
      );
    }
  }

  /** Try everything whose time has come. Returns whether there was anything to look at or retry this pass. */
  async run(): Promise<boolean> {
    if (this.running || !this.d.writeback) return false;
    this.running = true;
    try {
      const did = this.toLook.size > 0;
      await this.askToLook();
      const failed = new Map<number, Array<{ retry: SheetRetry; why: string }>>();
      // A few at a time: after an outage everything is due at once, and asking Google for all of it in one go would meet its limit and fail
      // them all a second time. The rest are taken on the next pass, a minute later.
      const due = this.d.store.listDueSheetRetries(this.now()).slice(0, MAX_PER_PASS);
      for (const retry of due) {
        const panel = this.d.store.getPanel(retry.panelId);
        // Unlinked, or writing switched off since: the change is no longer wanted in the sheet.
        if (!panel || !this.d.writeback.enabledFor(panel)) {
          this.d.store.deleteSheetRetry(retry.id);
          continue;
        }
        const outcome = await this.attempt(this.d.writeback, panel, retry);
        // Taken off the list only once it has been tried, so a bot closed part-way tries it again (each attempt reads the sheet first).
        this.d.store.deleteSheetRetry(retry.id);
        if (outcome.kind === 'done') await this.tellPilot(retry, doneText(retry));
        else if (outcome.kind === 'failed') {
          this.log.warn(`The sheet change for ${retry.code} (${retry.kind}) failed again: ${outcome.why}`);
          failed.set(panel.id, [...(failed.get(panel.id) ?? []), { retry, why: outcome.why }]);
        }
      }
      for (const [panelId, list] of failed) {
        const panel = this.d.store.getPanel(panelId);
        if (!panel) continue;
        const told = await this.tellManagers(panel, managerText(panel, list));
        for (const { retry } of list) await this.tellPilot(retry, stillText(retry, told));
      }
      // Flushed again here, not just at the top of the next pass: a stale write detected by this very pass (apply()'s own
      // calls to lookAt above) should not sit until the next one before a manager hears about it.
      await this.askToLook();
      return did || due.length > 0;
    } finally {
      this.running = false;
    }
  }

  private async attempt(wb: RetryWriter, panel: Panel, r: SheetRetry): Promise<Outcome> {
    try {
      return await this.apply(wb, panel, r);
    } catch (e) {
      if (e instanceof WriteBackError) {
        if (e.code === 'CONFLICT' || e.code === 'CLOSED' || e.code === 'BAD_NAME') return this.refused(r, e);
        // A flight whose row is gone has nothing to take a name off.
        if (e.code === 'FLIGHT_NOT_FOUND' && (r.kind === 'unclaim' || r.kind === 'unclaim-backup')) return { kind: 'moot' };
        return { kind: 'failed', why: e.message };
      }
      this.log.warn(`Trying the sheet change for ${r.code} again went wrong`, e);
      return { kind: 'failed', why: 'something went wrong; the log has more' };
    }
  }

  private async apply(wb: RetryWriter, panel: Panel, r: SheetRetry): Promise<Outcome> {
    const store = this.d.store;
    const legs = (store.getJobView(r.jobId)?.legs ?? []).filter((l) => l.holder?.discordId === r.discordId);
    const holds = legs.length > 0;
    const backs = r.discordId !== null && store.getJobView(r.jobId)?.backup?.discordId === r.discordId;
    const open = (() => {
      const job = store.getJob(r.jobId);
      return job !== null && job.status === 'open' && job.completedAt === null;
    })();
    const named = (name: string) => {
      for (const l of legs) store.setReservationSheetName(r.jobId, l.legNo, name);
    };
    // The pilot's FsHub ID as it is now, for the ID column beside their name (it may have been given or changed since the first try).
    const pilotId = r.discordId === null ? null : store.getPilotId(r.discordId);
    // What was given back since is now a name to take out: the first try may have reached the sheet all the same. (The kind is changed on the
    // record itself, so that whatever is said afterwards is about taking the name out.)
    if (r.kind === 'claim' && (!holds || !open)) r.kind = 'unclaim';
    if (r.kind === 'claim-backup' && (!backs || !open)) r.kind = 'unclaim-backup';
    switch (r.kind) {
      case 'claim': {
        await wb.claim(panel, r.sourceKey, r.name, pilotId);
        // The reservation may have been given back in the moment between this write landing on the sheet and now (`holds`
        // above was only ever true before the write) - the sheet still has to be put right, since the write already went
        // through and cannot be un-sent.
        const stillHolds = (store.getJobView(r.jobId)?.legs ?? []).some((l) => l.holder?.discordId === r.discordId);
        if (!stillHolds) {
          try {
            await wb.unclaim(panel, r.sourceKey, r.name);
          } catch (e) {
            this.log.warn(`Could not undo a stale claim write for ${r.code} after it was given back mid-write`, e);
          }
          this.lookAt(panel, [r.sourceKey]);
          return { kind: 'moot' };
        }
        named(r.name);
        return { kind: 'done' };
      }
      case 'unclaim':
        if (holds) return { kind: 'moot' }; // taken again since
        // Somebody else of the same name holds it now: the name in the cell is theirs.
        if ((store.getJobView(r.jobId)?.legs ?? []).some((l) => l.holder?.sheetName?.toLowerCase() === r.name.toLowerCase())) return { kind: 'moot' };
        if (!(await wb.unclaim(panel, r.sourceKey, r.name))) return { kind: 'moot' };
        this.d.jobs.sheetNameCleared(r.jobId, r.name);
        return { kind: 'done' };
      case 'claim-backup':
        if (!(await wb.claimBackup(panel, r.sourceKey, r.name, pilotId))) return { kind: 'moot' }; // no Backup Pilot column
        store.setBackupSheetName(r.jobId, r.discordId as string, r.name);
        return { kind: 'done' };
      case 'unclaim-backup':
        if (backs) return { kind: 'moot' };
        return { kind: (await wb.unclaimBackup(panel, r.sourceKey, r.name)) ? 'done' : 'moot' };
      case 'rename': {
        if (!holds || !open || (store.getPilotName(r.discordId as string) ?? r.name) !== r.name) return { kind: 'moot' };
        // Not the old name in the cell: the first try may have taken, or the cell is empty. Either way it should say the new one.
        if (!(await wb.rename(panel, r.sourceKey, r.oldName as string, r.name, pilotId))) await wb.claim(panel, r.sourceKey, r.name, pilotId);
        named(r.name);
        this.d.jobs.sheetNameReplaced(r.jobId, r.oldName as string, r.name);
        return { kind: 'done' };
      }
      case 'rename-backup':
        if (!backs || !open || (store.getPilotName(r.discordId as string) ?? r.name) !== r.name) return { kind: 'moot' };
        if (!(await wb.renameBackup(panel, r.sourceKey, r.oldName as string, r.name, pilotId)) && !(await wb.claimBackup(panel, r.sourceKey, r.name, pilotId))) return { kind: 'moot' };
        store.setBackupSheetName(r.jobId, r.discordId as string, r.name);
        return { kind: 'done' };
      case 'complete':
        if (!holds || !open) return { kind: 'moot' };
        await wb.complete(panel, r.sourceKey, r.name, pilotId);
        try {
          this.d.jobs.complete(r.jobId, r.discordId as string, r.flights.length > 0 ? 'fshub' : null, r.flights);
        } catch (e) {
          if (!(e instanceof JobError)) throw e;
          // The write already landed (ticked the sheet as flown), but the job no longer matches what that assumed - it
          // may have been cancelled in the moment between the write and this call - so the sheet and the bot's own
          // record now disagree, and unlike a stale claim above, that cannot be fixed by writing again: a manager has to
          // look, the same way `lookAt` already asks one to when a write lands on a row that moved out from under it.
          this.lookAt(panel, [r.sourceKey]);
          return { kind: 'moot' };
        }
        return { kind: 'done' };
    }
  }

  /** The sheet itself says no: the same as when it says so at once. */
  private async refused(r: SheetRetry, e: WriteBackError): Promise<Outcome> {
    const view = this.d.store.getJobView(r.jobId);
    if (r.kind === 'claim' && r.discordId !== null) {
      const legs = (view?.legs ?? []).filter((l) => l.holder?.discordId === r.discordId).map((l) => l.legNo);
      if (legs.length > 0) {
        if (e.code === 'CONFLICT' && e.existing) this.d.store.setLegSheetHolder(r.jobId, 1, truncate(e.existing, 40));
        this.d.jobs.release(r.jobId, r.discordId, legs, true);
        await this.tellPilot(r, `⚠️ ${e.message} So **${r.code}** is no longer reserved for you.`);
      }
    } else if (r.kind === 'claim-backup' && r.discordId !== null && view?.backup?.discordId === r.discordId) {
      this.d.jobs.removeBackup(r.jobId, r.discordId);
      await this.tellPilot(r, `⚠️ ${e.message} So you're no longer the backup for **${r.code}**.`);
    } else if (r.kind === 'complete') {
      await this.tellPilot(r, `⚠️ **${r.code}** isn't completed: ${e.message}`);
    }
    return { kind: 'moot' };
  }

  private async tellPilot(r: SheetRetry, content: string | null): Promise<void> {
    if (content === null || r.discordId === null) return;
    await this.d.send(r.discordId, content).catch(() => false);
  }

  /** True when at least one manager was reached. */
  private async tellManagers(panel: Panel, content: string): Promise<boolean> {
    let told = false;
    try {
      for (const id of await this.d.managers(panel)) told = (await this.d.send(id, content)) || told;
    } catch (e) {
      this.log.warn(`Could not tell the managers of ${panel.airlineName} about the sheet`, e);
    }
    if (!told) this.log.warn(`No manager of ${panel.airlineName} could be told: ${content}`);
    return told;
  }
}

/** What the pilot hears once it has taken. A backup name removed was never mentioned to them, so nothing is said. */
function doneText(r: SheetRetry): string | null {
  switch (r.kind) {
    case 'claim':
      return `✅ **${r.code}** now shows your name in the airline's sheet.`;
    case 'claim-backup':
      return `✅ **${r.code}** now shows you as the backup in the airline's sheet.`;
    case 'unclaim':
      return `✅ I've now taken your name off **${r.code}** in the airline's sheet.`;
    case 'rename':
    case 'rename-backup':
      return r.name === r.oldName ? `✅ **${r.code}** now shows your new FsHub ID in the airline's sheet.` : `✅ **${r.code}** now shows your new name in the airline's sheet.`;
    case 'complete':
      return `✅ **${r.code}** is now completed and ticked in the airline's sheet.`;
    case 'unclaim-backup':
      return null;
  }
}

function stillText(r: SheetRetry, told: boolean): string | null {
  if (r.kind === 'unclaim-backup') return null;
  const then = told ? "I've asked a manager to do it." : "I couldn't reach a manager, so please ask one to do it.";
  return `⚠️ I still couldn't update the airline's sheet for **${r.code}**${r.kind === 'complete' ? ", so it isn't completed" : ''}. ${then}`;
}

/** What has to be done by hand, one line for each flight. */
function managerText(panel: Panel, list: Array<{ retry: SheetRetry; why: string }>): string {
  const name = (t: string) => `**${plainText(truncate(t, 40))}**`;
  const line = (r: SheetRetry): string => {
    const who = r.discordId === null ? '' : ` (<@${r.discordId}>)`;
    switch (r.kind) {
      case 'claim':
        return `put ${name(r.name)} in the *Pilot* cell: they reserved it${who}.`;
      case 'unclaim':
        return `take ${name(r.name)} out of the *Pilot* cell: it was given back${who}.`;
      case 'claim-backup':
        return `put ${name(r.name)} in the *Backup Pilot* cell: they are standing by${who}.`;
      case 'unclaim-backup':
        return `take ${name(r.name)} out of the *Backup Pilot* cell: they are no longer standing by${who}.`;
      case 'rename':
        return r.name === r.oldName ? `change the FsHub ID beside ${name(r.name)} in the *Pilot* row${who}.` : `change ${name(r.oldName ?? '')} to ${name(r.name)} in the *Pilot* cell${who}.`;
      case 'rename-backup':
        return r.name === r.oldName ? `change the FsHub ID beside ${name(r.name)} in the *Backup Pilot* row${who}.` : `change ${name(r.oldName ?? '')} to ${name(r.name)} in the *Backup Pilot* cell${who}.`;
      case 'complete':
        return `put ${name(r.name)} in the *Pilot* cell and tick *Flight Completed*: they flew it${who}.`;
    }
  };
  const lines = list.slice(0, MAX_LISTED).map(({ retry }) => `• **${retry.code}**: ${line(retry)}`);
  const more = list.length - lines.length;
  return [
    `⚠️ **${plainText(panel.airlineName)}**: I couldn't update the sheet, even after trying again. Please do ${list.length === 1 ? 'this' : 'these'} by hand:`,
    ...lines,
    ...(more > 0 ? [`…and ${more} more; the log has them all.`] : []),
    `Why: ${truncate((list[0] as { why: string }).why, 200)}`,
  ].join('\n');
}

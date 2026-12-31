import type { Holder, Job, JobView, Panel, Store } from '../db/store.js';
import { normalizeFlightNumber, type SourceJob, type UnreadableRow } from '../jobs/types.js';
import { DEBUG_BUILD, dbg } from '../util/debugBuild.js';
import { silentLogger, type Logger } from '../util/log.js';
import { forgetReinstated, recordCancel } from './cancellations.js';
import { mergeNotices, type BackupNotice, type JobEvents, type ReleasedNotice } from './events.js';
import { dayCode, flightIdChunks, MAX_ID_WORDS, MAX_SHOWN_ID } from './flightIds.js';
import { movedKeys, plainNumber } from './flightPairing.js';
import { namedForOneOf } from './pilotNames.js';
import { dayOf, flyableOn, matchesAircraft, matchesSearch, type SearchDay } from './search.js';
import { appNow } from '../util/clock.js';

export type JobErrorCode = 'NOT_FOUND' | 'EXPIRED' | 'BAD_INPUT';

/** An expected, user-facing failure. `message` is safe to show in Discord as-is. */
export class JobError extends Error {
  constructor(
    readonly code: JobErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'JobError';
  }
}

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  /** Flights the source newly shows as completed (they stay on the panel, marked done, for a day). */
  completed: number;
  /** People whose reservation was taken away by this sync (job removed, or its legs changed). */
  released: ReleasedNotice[];
  /**
   * Flight numbers the source gave a flight that could not be used as its ID because another flight on the panel already
   * has that ID, so the flight kept the one it had (or got an automatic one). Reported to the admin.
   */
  numberClashes?: string[];
  /** Backup pilots whose flight is gone or has nobody flying it any more, so their backup spot ended. They are told. */
  backupEnded?: BackupNotice[];
  /** Flights somebody holds that were left as they were because their row may be one that cannot be read (their IDs). */
  held?: string[];
}

export interface ReserveResult {
  /** Legs newly reserved for this person. */
  reserved: number[];
  /** Legs they already held. */
  alreadyMine: number[];
  /**
   * Legs someone else holds, so nothing was changed for them. `holder` is the Discord reservation;
   * when it is null the leg is taken by a name in the airline's own schedule (`sheetHolder`).
   */
  taken: Array<{ legNo: number; holder: Holder | null; sheetHolder: string | null }>;
  job: JobView;
}

/**
 * What `JobService.findSeveral` found in a message: flights and unrecognised IDs in the order written, and the words it did not get to.
 * `several` is a flight number flown on more than one day that was typed without its day: it names none of them, and `views` are the
 * open flights it could be (soonest first), for the person to choose from.
 */
export interface FoundIds {
  items: Array<{ kind: 'flight'; view: JobView } | { kind: 'unknown'; typed: string } | { kind: 'several'; typed: string; views: JobView[] }>;
  skipped: string[];
}
/** Most flights taken from one message. Each one may be written to the airline's sheet in turn, so there is a limit. */
export const MAX_IDS_AT_ONCE = 10;

const DAY = 24 * 3_600_000;
const STALE_AFTER_MS = 7 * DAY;
/** How long a completed flight stays on the panel, marked done. */
export const COMPLETED_SHOW_MS = DAY;
/**
 * The panel lists the flights that are open now or start within a number of days from now (1 to 7, chosen per panel with
 * `/setup window`; a new panel shows 7). A schedule often runs weeks ahead, and showing all of it buries the flights that can
 * be flown soon; later ones appear once they come within the period. A pilot can only reach what the panel lists: a flight
 * beyond the period cannot be reserved, stood by for or searched for (typing its ID does not get round that), until it
 * comes within the period. Only admins can still reach it, by its ID, to release someone from it.
 */
export const PANEL_DAYS_MIN = 1;
export const PANEL_DAYS_MAX = 7;
/** The period a new panel shows, and the longest any panel can. */
export const PANEL_HORIZON_MS = PANEL_DAYS_MAX * DAY;
/** How far ahead a panel set to show `days` days lists flights. */
export const panelHorizonMs = (days: number): number => Math.min(PANEL_DAYS_MAX, Math.max(PANEL_DAYS_MIN, Math.round(days))) * DAY;
/**
 * What a pilot is told when they ask for a flight that starts further off than the panel's days: the rule, with the admin's number
 * of days in it, and when the flight will be open. `verb` is what they were trying to do ("book" or "stand by for").
 */
export const beyondDaysText = (days: number, code: string, verb: 'book' | 'stand by for'): string => {
  const d = `${days} day${days === 1 ? '' : 's'}`;
  return `You can't ${verb} flights more than ${d} ahead, and **${code}** starts further off than that. It will be open for booking once it comes within ${d}.`;
};
/** The same, for flights asked for together (several IDs in one message): one sentence naming all of them. */
export const beyondDaysManyText = (days: number, codes: string[]): string => {
  if (codes.length === 1) return beyondDaysText(days, codes[0]!, 'book');
  const d = `${days} day${days === 1 ? '' : 's'}`;
  return `You can't book flights more than ${d} ahead, and ${andList(codes.map((c) => `**${c}**`))} start further off than that. They will be open for booking once they come within ${d}.`;
};
/** "a", "a and b", "a, b and c". */
export const andList = (items: string[]): string => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
/** Is this flight one the panel lists: open now, or starting within the panel's days? The search uses the same rule, so it never finds more than the panel shows. */
export const inPanelWindow = (job: { availableFrom: number | null }, now: number, days: number): boolean => job.availableFrom === null || job.availableFrom <= now + panelHorizonMs(days);
/**
 * After a pilot completes a flight here, a sheet that still shows the box unticked is not believed
 * for this long: the tick was only just written, and the sheet's published copy can lag behind.
 */
export const COMPLETION_GRACE_MS = 10 * 60_000;
/** A pilot can still report a flight completed this long after its window closed. */
export const COMPLETE_AFTER_DEADLINE_MS = 2 * DAY;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Turn what a pilot typed into a job code for this panel. Accepts `DMO-007`, `dmo007`, `DMO 7`
 * or just `7`. Returns null if it can't be a code for this panel.
 */
export function normalizeCode(prefix: string, input: string): string | null {
  const t = input.trim().toUpperCase().replace(/\s+/g, '');
  if (!t) return null;
  let digits: string | null = null;
  if (/^\d{1,6}$/.test(t)) digits = t;
  else {
    const m = new RegExp(`^${escapeRegExp(prefix.toUpperCase())}-?(\\d{1,6})$`).exec(t);
    if (m) digits = m[1] as string;
  }
  if (digits === null) return null;
  return `${prefix}-${String(Number(digits)).padStart(3, '0')}`;
}

/** Derive a short, typeable code prefix from an airline's abbreviation or name. */
export function defaultPrefix(airline: { name: string; abbr: string | null }): string {
  const fromAbbr = (airline.abbr ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
  if (fromAbbr.length >= 2) return fromAbbr;
  const initials = airline.name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 5);
  return initials.length >= 2 ? initials : (airline.name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4) || 'JOB');
}

/**
 * The flight list for panels, and who has which leg. Knows nothing about Discord: it reports what
 * changed through `JobEvents` and leaves the drawing to the panel.
 */
export class JobService {
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(
    private readonly store: Store,
    private readonly events: JobEvents,
    opts: { now?: () => number; logger?: Logger } = {},
  ) {
    this.now = opts.now ?? appNow;
    this.log = opts.logger ?? silentLogger;
  }

  /* ------------------------------------------------------------------ syncing from a source */

  /**
   * Make the panel's jobs match `jobs`. A job the source still lists keeps its bot ID and its
   * reservations; a new job gets the next ID; a job the source no longer lists is closed and its
   * holders are told. A leg whose airports changed loses its reservation (the flight is different now).
   * The source's flight numbers are the IDs: see `assignNumbers`.
   */
  sync(panelId: number, jobs: SourceJob[], unreadable: UnreadableRow[] = []): SyncResult {
    const now = this.now();
    const result = this.store.tx(() => {
      const panel = this.store.getPanel(panelId);
      if (!panel) throw new JobError('NOT_FOUND', 'That panel no longer exists.');
      const out: SyncResult = { added: 0, updated: 0, removed: 0, completed: 0, released: [], numberClashes: [], backupEnded: [] };
      const seen = new Set<number>();
      const backed = this.store.listBackedJobIds(panelId);
      if (DEBUG_BUILD) dbg(this.log, `sync ${panel.airlineName} (panel ${panelId}): the source lists ${jobs.length} flight(s); ${this.store.listJobs(panelId, 'open').length} are open here now`);

      const rows = [...new Map(jobs.map((j) => [j.key, j])).values()];
      /** Flights somebody holds that may be on a row that cannot be read just now: not to be taken for gone. */
      const unread = new Set(this.store.listJobs(panelId, 'open').filter((j) => this.maybeUnreadable(j.id, unreadable)).map((j) => j.id));
      this.followMovedRows(panelId, rows, unread);

      const read = rows.map((sj) => {
        const existing = this.store.getJobBySourceKey(panelId, sj.key);
        // Is it completed? A source that tracks completion (a schedule sheet) is believed, except for
        // a few minutes after a pilot completed the flight here, when the sheet may not show it yet.
        // A source that doesn't track completion says nothing, so what we know stays.
        let completed: boolean;
        if (!existing) completed = sj.completed === true;
        else if (sj.completed === undefined) completed = existing.completedAt !== null;
        else if (sj.completed) completed = true;
        // A completion FsHub confirmed, or a manager made on the pilot's behalf, stands even if the sheet is never ticked; one a pilot only claimed is given a few minutes.
        else completed = existing.completedBy !== null && existing.completedAt !== null && (existing.completedVia !== null || now - existing.completedAt < COMPLETION_GRACE_MS);
        const expired = (sj.deadline !== null && sj.deadline <= now) || sj.closed === true || completed;
        // Never list a new job that is already over. The exception is a flight that was flown recently: it is worth showing as completed.
        const listed = existing !== null || !expired || (completed && (sj.deadline === null || sj.deadline > now - COMPLETED_SHOW_MS));
        return { sj, existing, completed, expired, listed };
      });

      /** Flights the source lists as not cancelled. */
      const going: number[] = [];
      const ids = this.assignNumbers(panel, read.filter((r) => r.listed), out.numberClashes!);
      /** The ID a flight had before this read: what its pilot knows it by. */
      const knownAs = (job: Job) => ids.was.get(job.id) ?? job.code;

      for (const { sj, existing, completed, expired, listed } of read) {
        if (!existing) {
          if (!listed) continue;
          const code = ids.forNew.get(sj.key) ?? this.store.allocateCode(panelId, ids.spoken);
          const job = this.store.insertJob({
            panelId,
            code,
            sourceKey: sj.key,
            title: sj.title,
            aircraft: sj.aircraft,
            tailNumber: sj.tailNumber ?? null,
            availableFrom: sj.availableFrom,
            deadline: sj.deadline,
            pay: sj.pay,
            notes: sj.notes,
            distanceNm: sj.distanceNm ?? null,
            status: expired ? 'expired' : 'open',
            completedAt: completed ? now : null,
            now,
          });
          sj.legs.forEach((l, i) => this.store.insertLeg(job.id, i + 1, l.dep, l.arr, l.heldBy ?? null));
          if (DEBUG_BUILD) dbg(this.log, `sync: NEW ${job.code} key=${sj.key} status=${expired ? 'expired' : 'open'}${sj.legs.some((l) => l.heldBy) ? ` sheet-name=${sj.legs.find((l) => l.heldBy)?.heldBy}` : ''}`);
          seen.add(job.id);
          // A flight the sheet already marks CANCELLED when it is first seen (no reason is known).
          if (sj.cancelled === true && !completed) recordCancel(this.store, panelId, job.id, now, null);
          if (completed) out.completed++;
          else out.added++;
          continue;
        }

        seen.add(existing.id);
        const status = expired ? 'expired' : 'open';
        // Completed the first time it is seen so; forgotten again if the box is unticked.
        const completedAt = completed ? (existing.completedAt ?? now) : null;
        const completedBy = completed ? existing.completedBy : null;
        const completedVia = completed ? existing.completedVia : null;
        const divertVia = completed ? existing.divertVia : null;
        if (completed && existing.completedAt === null) out.completed++;
        const renamed = ids.was.has(existing.id);
        let changed =
          renamed ||
          existing.title !== sj.title ||
          existing.aircraft !== sj.aircraft ||
          existing.tailNumber !== (sj.tailNumber ?? null) ||
          existing.availableFrom !== sj.availableFrom ||
          existing.deadline !== sj.deadline ||
          existing.pay !== sj.pay ||
          existing.notes !== sj.notes ||
          existing.distanceNm !== (sj.distanceNm ?? null) ||
          existing.status !== status ||
          existing.completedAt !== completedAt ||
          existing.completedBy !== completedBy ||
          existing.completedVia !== completedVia ||
          existing.divertVia !== divertVia;
        if (DEBUG_BUILD && changed) {
          const what: string[] = [];
          if (renamed) what.push(`code ${knownAs(existing)}->${this.store.getJob(existing.id)?.code}`);
          if (existing.aircraft !== sj.aircraft) what.push(`aircraft ${existing.aircraft}->${sj.aircraft}`);
          if (existing.tailNumber !== (sj.tailNumber ?? null)) what.push(`tail ${existing.tailNumber}->${sj.tailNumber}`);
          if (existing.availableFrom !== sj.availableFrom) what.push('window start');
          if (existing.deadline !== sj.deadline) what.push('window end/deadline');
          if (existing.notes !== sj.notes) what.push(`notes ${existing.notes}->${sj.notes}`);
          if (existing.status !== status) what.push(`status ${existing.status}->${status}`);
          if (existing.completedAt !== completedAt) what.push(`completedAt ${existing.completedAt === null ? 'none' : 'set'}->${completedAt === null ? 'none' : 'set'}`);
          if (what.length > 0) dbg(this.log, `sync: CHANGED ${existing.code} key=${sj.key}: ${what.join('; ')}`);
        }
        this.store.updateJob(existing.id, {
          title: sj.title,
          aircraft: sj.aircraft,
          tailNumber: sj.tailNumber ?? null,
          availableFrom: sj.availableFrom,
          deadline: sj.deadline,
          pay: sj.pay,
          notes: sj.notes,
          distanceNm: sj.distanceNm ?? null,
          status,
          completedAt,
          completedBy,
          completedVia,
          divertVia,
          lastSeen: now,
        });

        const oldLegs = this.store.listLegs(existing.id);
        const releasedBefore = out.released.length;
        // Matched by route identity (dep/arr), not index: the source can list the same unchanged legs in a different order
        // (a sheet row edit, or just how the source happens to serialise this time) without that alone releasing every
        // reservation on the job, the way a purely positional diff would - same position is tried first (so the ordinary,
        // non-reordered case touches nothing beyond a possible sheet-name change), and only a leg with no route match at all,
        // old or new, counts as an actual change.
        const usedOld = new Set<number>();
        const oldIdxOfNew = new Map<number, number>();
        for (let i = 0; i < sj.legs.length; i++) {
          const nw = sj.legs[i]!;
          const o = oldLegs[i];
          if (o && o.dep === nw.dep && o.arr === nw.arr) {
            usedOld.add(i);
            oldIdxOfNew.set(i, i);
          }
        }
        for (let i = 0; i < sj.legs.length; i++) {
          if (oldIdxOfNew.has(i)) continue;
          const nw = sj.legs[i]!;
          const idx = oldLegs.findIndex((o, j) => !usedOld.has(j) && o.dep === nw.dep && o.arr === nw.arr);
          if (idx !== -1) {
            usedOld.add(idx);
            oldIdxOfNew.set(i, idx);
          }
        }
        // Captured before anything is deleted: a moved leg's own reservation (if any) needs to be carried across to its new
        // leg number, which means deleting the old row first (same (job_id, leg_no) a leg it is swapping with may still want).
        const oldHolders = oldLegs.map((o) => this.store.getHolder(existing.id, o.legNo));
        for (const [newIdx, oldIdx] of oldIdxOfNew) {
          if (oldIdx === newIdx) continue; // same position: nothing to move
          changed = true;
          const o = oldLegs[oldIdx]!;
          const nw = sj.legs[newIdx]!;
          if (DEBUG_BUILD) dbg(this.log, `sync: LEG MOVED on ${existing.code} key=${sj.key}: ${o.dep}-${o.arr} leg ${o.legNo} -> ${newIdx + 1}`);
          this.store.deleteLeg(existing.id, o.legNo);
        }
        for (let j = 0; j < oldLegs.length; j++) {
          if (usedOld.has(j)) continue;
          const o = oldLegs[j]!;
          changed = true;
          if (DEBUG_BUILD) dbg(this.log, `sync: LEG CHANGED on ${existing.code} key=${sj.key}: ${o.dep}-${o.arr} leg ${o.legNo} -> (none)`);
          const holder = oldHolders[j];
          if (holder) out.released.push({ panelId, discordId: holder.discordId, jobCode: knownAs(existing), legNos: [o.legNo], reason: 'changed' });
          this.store.deleteLeg(existing.id, o.legNo); // takes its reservation with it, if it wasn't already moved away above
        }
        for (let i = 0; i < sj.legs.length; i++) {
          const nw = sj.legs[i]!;
          const oldIdx = oldIdxOfNew.get(i);
          const named = nw.heldBy ?? null;
          if (oldIdx === undefined) {
            changed = true;
            if (DEBUG_BUILD) dbg(this.log, `sync: LEG CHANGED on ${existing.code} key=${sj.key}: (none) -> ${nw.dep}-${nw.arr} leg ${i + 1}`);
            this.store.insertLeg(existing.id, i + 1, nw.dep, nw.arr, named);
            continue;
          }
          const o = oldLegs[oldIdx]!;
          if (oldIdx === i) {
            // Same flight at the same position; the source may have a different name against it now.
            if (o.sheetHolder !== named) {
              if (DEBUG_BUILD) {
                const h = oldHolders[oldIdx];
                dbg(this.log, `sync: SHEET NAME on ${existing.code} leg ${o.legNo}: "${o.sheetHolder ?? ''}" -> "${named ?? ''}" (Discord reservation on that leg: ${h ? `${h.username} (${h.discordId}), kept` : 'none'})`);
              }
              this.store.setLegSheetHolder(existing.id, o.legNo, named);
              changed = true;
            }
            continue;
          }
          // The same route, moved here from a different position (deleted above) - carry its reservation across untouched.
          this.store.insertLeg(existing.id, i + 1, nw.dep, nw.arr, named);
          const holder = oldHolders[oldIdx];
          if (holder) {
            this.store.insertReservation(existing.id, i + 1, holder.discordId, holder.username, holder.reservedAt);
            if (holder.sheetName !== null) this.store.setReservationSheetName(existing.id, i + 1, holder.sheetName);
          }
        }
        if (changed) out.updated++;
        // A change to the route took the pilots off it: a backup has nobody to stand in for now. The same when an open flight with a backup
        // has nobody flying it any more (a name taken out of the schedule by hand, or the bot's own name for the pilot who gave it back).
        if (out.released.length > releasedBefore || (backed.has(existing.id) && status === 'open' && completedAt === null)) {
          this.endBackup(existing.id, 'freed', out.backupEnded!, [], ids.was.get(existing.id));
        }
        if (sj.cancelled === true && !completed) {
          this.cancelFlight(existing, now, knownAs(existing), out);
          recordCancel(this.store, panelId, existing.id, now, null);
        } else if (sj.cancelled !== true) going.push(existing.id);
      }
      forgetReinstated(this.store, panelId, going, now);

      for (const job of this.store.listJobs(panelId, 'open')) {
        if (seen.has(job.id)) continue;
        if (unread.has(job.id)) {
          (out.held ??= []).push(this.store.getJob(job.id)?.code ?? job.code);
          continue;
        }
        if (DEBUG_BUILD) {
          const holders = this.store.listLegs(job.id).map((l) => ({ l, h: this.store.getHolder(job.id, l.legNo) })).filter((x) => x.h);
          dbg(this.log, `sync: REMOVED ${job.code} key=${job.sourceKey} (no row in the source reads as this flight any more)${holders.length > 0 ? `; Discord holders released: ${holders.map((x) => `leg ${x.l.legNo} ${x.h!.username} (${x.h!.discordId})`).join(', ')}` : '; nobody held it in Discord'}`);
        }
        for (const leg of this.store.listLegs(job.id)) {
          const holder = this.store.getHolder(job.id, leg.legNo);
          if (holder) out.released.push({ panelId, discordId: holder.discordId, jobCode: knownAs(job), legNos: [leg.legNo], reason: 'removed' });
          this.store.deleteReservation(job.id, leg.legNo);
        }
        this.endBackup(job.id, 'removed', out.backupEnded!, [], ids.was.get(job.id));
        this.store.updateJob(job.id, { status: 'removed' });
        out.removed++;
      }

      out.released = mergeNotices(out.released);
      return out;
    });

    if (DEBUG_BUILD) {
      dbg(this.log, `sync done (panel ${panelId}): +${result.added} ~${result.updated} -${result.removed} completed ${result.completed}; ${result.released.length} reservation holder(s) released${result.released.length > 0 ? `: ${result.released.map((n) => `${n.jobCode} legs ${n.legNos.join('/')} ${n.discordId} (${n.reason})`).join(', ')}` : ''}`);
    }
    this.events.emit({ type: 'changed', panelId });
    for (const notice of result.released) this.events.emit({ type: 'released', notice });
    for (const notice of result.backupEnded ?? []) this.events.emit({ type: 'backup-ended', notice });
    return result;
  }

  /**
   * The airline has cancelled a flight: whoever holds it or stands by for it is let go, so that it cannot be completed, and told if it was
   * still to be flown. Call inside a transaction.
   */
  private cancelFlight(was: Job, now: number, code: string, out: SyncResult): void {
    const toFly = was.completedAt === null && (was.deadline === null || was.deadline > now);
    for (const leg of this.store.listLegs(was.id)) {
      const holder = this.store.getHolder(was.id, leg.legNo);
      if (!holder) continue;
      this.store.deleteReservation(was.id, leg.legNo);
      if (toFly) out.released.push({ panelId: was.panelId, discordId: holder.discordId, jobCode: code, legNos: [leg.legNo], reason: 'cancelled' });
    }
    if (toFly) this.endBackup(was.id, 'cancelled', out.backupEnded!, [], code);
    else this.store.deleteBackup(was.id);
  }

  /** Rows of one route and day that were re-ordered, added to or taken from: each flight goes with its row (see `movedKeys`). Call inside a transaction. */
  private followMovedRows(panelId: number, rows: SourceJob[], unread: ReadonlySet<number>): void {
    const known = this.store.listJobs(panelId).map((job) => ({
      job,
      names: (this.store.getJobView(job.id)?.legs ?? []).flatMap((l) => [l.sheetHolder, l.holder?.sheetName]).filter((n): n is string => !!n),
    }));
    const moves = movedKeys(rows, known, unread);
    // Out of the way first, then to their new keys: two flights may be changing places.
    for (const id of moves.keys()) this.store.setJobSourceKey(id, `~${id}`);
    for (const [id, key] of moves) this.store.setJobSourceKey(id, key);
    if (DEBUG_BUILD) for (const [id, key] of moves) dbg(this.log, `sync: job ${id} now has the key ${key} (rows of one route and day moved)`);
  }

  /**
   * Whether a flight that a read does not find may only be on a row that could not be read (a half-typed date or route, a cleared cell).
   * Only a flight somebody holds or stands by for matters. An unreadable row may be it when it contradicts neither its route nor its day and
   * names its pilot; where the sheet names nobody for it, when that row names nobody either and agrees with its route or day.
   */
  private maybeUnreadable(jobId: number, unreadable: UnreadableRow[]): boolean {
    if (unreadable.length === 0) return false;
    const view = this.store.getJobView(jobId);
    if (!view || (!view.backup && !view.legs.some((l) => l.holder))) return false;
    const key = /^(.+)@(\d{4}-\d{2}-\d{2})/.exec(view.job.sourceKey);
    if (!key) return false;
    const names = view.legs.flatMap((l) => [l.sheetHolder, l.holder?.sheetName]).flatMap((n) => (n ? [n.trim().toLowerCase()] : []));
    return unreadable.some((u) => {
      if ((u.route !== null && u.route !== key[1]) || (u.day !== null && u.day !== key[2])) return false;
      if (names.length > 0) return u.pilot !== null && names.includes(u.pilot.trim().toLowerCase());
      return u.pilot === null && (u.route !== null || u.day !== null);
    });
  }

  /**
   * Make each flight's ID the number the source gives it, so Discord says what the sheet says. A number belongs to the flight that has it in
   * the source now: one that is over or gone gives it up (it is then known by its day), and numbers that moved between flights follow them.
   * A flight whose number is taken away keeps its ID, unless another flight now has that number. Call inside a transaction.
   */
  private assignNumbers(
    panel: Panel,
    read: Array<{ sj: SourceJob; existing: Job | null }>,
    clashes: string[],
  ): { was: Map<number, string>; forNew: Map<string, string>; spoken: Set<string> } {
    const automatic = new RegExp(`^${escapeRegExp(panel.prefix)}-\\d{3,}$`);
    // Who gets each number: the source's own numbers come before ones filled in from Aeroconomy, then the first row.
    const claims = new Map<string, { sj: SourceJob; existing: Job | null }>();
    for (const r of [...read].sort((a, b) => Number(a.sj.numberFrom !== undefined) - Number(b.sj.numberFrom !== undefined))) {
      const number = r.sj.flightNumber;
      if (!number) continue;
      if (claims.has(number)) clashes.push(number);
      else claims.set(number, r);
    }
    const here = new Map<number, SourceJob>();
    for (const r of read) if (r.existing) here.set(r.existing.id, r.sj);

    const was = new Map<number, string>();
    const displaced = new Set<number>();
    const rename = (job: Job, code: string) => {
      if (!was.has(job.id)) was.set(job.id, job.code);
      this.store.setJobCode(job.id, code);
    };

    // Free every number that is claimed by a flight other than the one that has it.
    for (const [number, claim] of [...claims]) {
      const holder = this.store.getJobByCode(panel.id, number);
      if (!holder || holder.id === claim.existing?.id) continue;
      const row = here.get(holder.id);
      if (!row) {
        rename(holder, this.retiredCode(holder, claims)); // over, cancelled, or no longer in the source
      } else if ((row.flightNumber && claims.get(row.flightNumber)?.sj === row) || !automatic.test(holder.code)) {
        rename(holder, `~${holder.id}`); // it is getting another number, or its number has moved on
        displaced.add(holder.id);
      } else {
        // An automatic ID of a flight that is staying as it is: it is not taken from it.
        claims.delete(number);
        clashes.push(number);
      }
    }

    const forNew = new Map<string, string>();
    for (const [number, { sj, existing }] of claims) {
      if (!existing) forNew.set(sj.key, number);
      else if (displaced.delete(existing.id) || existing.code !== number) rename(existing, number);
    }
    const spoken = new Set(claims.keys());

    for (const { sj, existing } of read) {
      if (!existing) continue;
      // What the sheet's cell says cannot be used (the same number twice in a day, say): the ID must not be some other number.
      const unusable = !sj.flightNumber && !!sj.numberCell && plainNumber(existing.code) !== normalizeFlightNumber(sj.numberCell) && !automatic.test(existing.code);
      if (displaced.has(existing.id) || (unusable && claims.get(existing.code)?.existing?.id !== existing.id)) rename(existing, this.store.allocateCode(panel.id, spoken));
    }
    return { was, forNew, spoken };
  }

  /** What a flight that has lost its number to another is known by: the number with its own day on the end. */
  private retiredCode(job: Job, claims: Map<string, unknown>): string {
    const day = job.availableFrom ?? job.deadline;
    const dated = day === null ? plainNumber(job.code) : `${plainNumber(job.code)}-${dayCode(day)}`;
    for (const code of [dated, `${dated}-2`, `${dated}-3`]) {
      if (code !== job.code && !claims.has(code) && !this.store.getJobByCode(job.panelId, code)) return code;
    }
    return `OLD-${job.id}`;
  }

  /**
   * End a flight's backup spot when it has no point any more: for `removed` always (the flight is gone), for `freed` once
   * nobody (no Discord pilot and no name in the schedule) is flying any leg. The notice is added to `into` for the caller to
   * announce, naming the flight `as` when its ID has just changed. Call inside a transaction.
   */
  private endBackup(jobId: number, reason: BackupNotice['reason'], into: BackupNotice[], ignoreNames: string[] = [], as?: string): void {
    const view = this.store.getJobView(jobId);
    if (!view?.backup) return;
    // `ignoreNames`: names the bot itself wrote in the sheet for pilots who have just given the flight back. The sheet still shows them
    // until the bot has taken them off again, and that is not someone flying the flight.
    const ignored = new Set(ignoreNames.map((n) => n.trim().toLowerCase()));
    if (reason === 'freed' && view.legs.some((l) => l.holder || (l.sheetHolder && !ignored.has(l.sheetHolder.trim().toLowerCase())))) return;
    const written = this.store.getBackupSheetName(jobId);
    this.store.deleteBackup(jobId);
    into.push({ panelId: view.job.panelId, discordId: view.backup.discordId, jobCode: as ?? view.job.code, reason, ...(written ? { sourceKey: written.sourceKey, sheetName: written.name } : {}) });
  }

  /**
   * The bot has just taken `name` off a flight's row in the sheet: the legs that showed it from the last read are free again now, not only
   * after the next one.
   */
  sheetNameCleared(jobId: number, name: string): void {
    this.sheetNameReplaced(jobId, name, null);
  }

  /** The bot has just changed (or, with `to` null, removed) a name it wrote on a flight's row: the legs showing the old one follow at once. */
  sheetNameReplaced(jobId: number, from: string, to: string | null): void {
    const view = this.store.getJobView(jobId);
    if (!view) return;
    const showing = view.legs.filter((l) => l.sheetHolder?.trim().toLowerCase() === from.trim().toLowerCase());
    for (const leg of showing) this.store.setLegSheetHolder(jobId, leg.legNo, to);
    if (showing.length > 0) this.events.emit({ type: 'changed', panelId: view.job.panelId });
  }

  /** Close jobs whose deadline has passed. Returns the panels that changed. */
  expireDue(): number[] {
    const panels = this.store.expireDueJobs(this.now());
    for (const id of panels) this.events.emit({ type: 'changed', panelId: id });
    return panels;
  }

  /** Housekeeping: forget long-finished jobs and stale DM conversations. */
  cleanup(): void {
    const now = this.now();
    this.store.deleteStaleJobs(now, STALE_AFTER_MS);
    this.store.purgeSessions(now);
  }

  /* ------------------------------------------------------------------ reading */

  open(panelId: number): JobView[] {
    return this.store.listOpenJobViews(panelId);
  }

  /** Flights completed in the last day, most recent first. The panel lists them as done. */
  completed(panelId: number): JobView[] {
    return this.store.listCompletedJobViews(panelId, this.now() - COMPLETED_SHOW_MS);
  }

  findByCode(panel: Panel, input: string): JobView | null {
    // What was typed may be a flight number as the airline writes it (any case, spaces ignored) or one of the bot's own IDs
    // in its shorter forms (`dmo7`, `7`). A flight number is tried first: it is exactly what is on the panel.
    const typed = input.trim().toUpperCase().replace(/\s+/g, '');
    const code = (typed && this.store.getJobByCode(panel.id, typed) ? typed : null) ?? normalizeCode(panel.prefix, input);
    // A flight number flown on several days carries the day in its ID (`SKY330-17NOV`). Just the number finds it when only one such flight is open
    // (when several are, `datedChoices` has them, for the person to choose from). A flight whose ID lost its day since (the other days left the
    // schedule) is still found by the old dated ID, while it is that day's.
    const direct = code ? this.store.getJobByCode(panel.id, code) : null;
    let job: Job | null = direct;
    if (!direct) {
      const hits = this.datedHits(panel.id, typed);
      job = hits.length === 1 ? (hits[0] as Job) : hits.length === 0 ? this.renamedFlight(panel.id, typed) : null;
    }
    if (!job || job.status !== 'open') return null;
    // A deadline that has just passed counts as closed even if the sweep hasn't run yet.
    if (job.deadline !== null && job.deadline <= this.now()) return null;
    return this.store.getJobView(job.id);
  }

  /** The open flights whose ID is this flight number with a day on the end (`SKY330` for `SKY330-17NOV`), soonest first. Ones already past their deadline are not counted. */
  private datedHits(panelId: number, typed: string): Job[] {
    if (!/^[A-Z][A-Z0-9]{1,15}$/.test(typed)) return [];
    const now = this.now();
    const late = Number.MAX_SAFE_INTEGER;
    return this.store
      .listJobs(panelId, 'open')
      .filter((j) => j.code.startsWith(`${typed}-`) && /^\d{2}[A-Z]{3}$/.test(j.code.slice(typed.length + 1)) && (j.deadline === null || j.deadline > now))
      .sort((a, b) => (a.availableFrom ?? late) - (b.availableFrom ?? late) || a.id - b.id);
  }

  /**
   * The flights a bare flight number could be, when it is flown on more than one day: `SKY330` for `SKY330-17NOV` and `SKY330-18NOV`. Empty
   * when the text names a flight by itself (its whole ID), when no open flight has that number, and when only one has (then `findByCode` finds
   * it). Soonest first; it does not look at the panel's days, so the caller says which of them can be booked (`isListed`).
   */
  datedChoices(panel: Panel, input: string): JobView[] {
    const typed = input.trim().toUpperCase().replace(/\s+/g, '');
    if (!typed) return [];
    const code = (this.store.getJobByCode(panel.id, typed) ? typed : null) ?? normalizeCode(panel.prefix, input);
    if (code && this.store.getJobByCode(panel.id, code)) return [];
    const hits = this.datedHits(panel.id, typed);
    if (hits.length < 2) return [];
    return hits.flatMap((j) => {
      const view = this.store.getJobView(j.id);
      return view ? [view] : [];
    });
  }

  /** A flight that is now known by its plain number (the other days of it left the schedule) found by the dated ID it had: `SKY330-17NOV` for `SKY330`, if it is the 17th. */
  private renamedFlight(panelId: number, typed: string): Job | null {
    const m = /^([A-Z][A-Z0-9]{1,15})-(\d{2}[A-Z]{3})$/.exec(typed);
    if (!m) return null;
    const job = this.store.getJobByCode(panelId, m[1] as string);
    return job && job.availableFrom !== null && dayCode(job.availableFrom) === m[2] ? job : null;
  }

  /**
   * The callsigns a number on its own could have been meant for (`TWD1003` for `1003`), of the open flights. The letters are part of a callsign:
   * a flight known by one is not found by its digits alone, so whoever sends only those is told what to send.
   */
  callsignsFor(panel: Panel, typed: string): string[] {
    const digits = typed.trim();
    if (!/^\d{1,6}$/.test(digits) || this.findByCode(panel, digits)) return [];
    const now = this.now();
    const found = new Set<string>();
    for (const job of this.store.listJobs(panel.id, 'open')) {
      if (job.deadline !== null && job.deadline <= now) continue;
      const callsign = job.code.replace(/-\d{2}[A-Z]{3}$/, '');
      const m = /^[A-Z]{2,4}(\d{1,6})$/.exec(callsign);
      if (m && Number(m[1]) === Number(digits)) found.add(callsign);
    }
    return [...found];
  }

  /**
   * Every flight named in a message that may hold several IDs (`DMO-004, DMO-007 and DMO-011`, or one to a line), in the
   * order they were written, each flight once however many times or ways it was named. A word that names no open flight
   * is reported back as `unknown` when it has a number in it (it looks like an ID that was mistyped, or is closed); a word with
   * no number in it is a word of the sentence ("please", "reserve") and is left out. Each word is tried on its own first and
   * is only joined to the next when it is not a flight by itself, so `DMO 7` is one flight and `7 8` is two. At most `max`
   * flights are taken; the words after that are given back in `skipped` to be sent again. Like `findByCode` it does not look
   * at the panel's days (see `isListed`).
   */
  findSeveral(panel: Panel, text: string, max = MAX_IDS_AT_ONCE): FoundIds {
    const items: FoundIds['items'] = [];
    const skipped: string[] = [];
    const seenFlights = new Set<number>();
    const seenWords = new Set<string>();
    const shown = (w: string) => w.slice(0, MAX_SHOWN_ID);
    let looked = 0;
    for (const words of flightIdChunks(text)) {
      for (let i = 0; i < words.length; i++) {
        const word = words[i]!;
        if (seenFlights.size >= max || looked >= MAX_ID_WORDS) {
          if (/\d/.test(word) && !skipped.some((s) => s.toUpperCase() === shown(word).toUpperCase())) skipped.push(shown(word));
          continue;
        }
        looked++;
        let used = word;
        let view = this.findByCode(panel, word);
        let several = view ? [] : this.datedChoices(panel, word);
        if (!view && several.length === 0 && i + 1 < words.length) {
          used = `${word}${words[i + 1]}`;
          view = this.findByCode(panel, used);
          several = view ? [] : this.datedChoices(panel, used);
          if (view || several.length > 0) i++;
        }
        if (view) {
          if (!seenFlights.has(view.job.id)) {
            seenFlights.add(view.job.id);
            items.push({ kind: 'flight', view });
          }
        } else if (several.length > 0) {
          if (!seenWords.has(used.toUpperCase())) {
            seenWords.add(used.toUpperCase());
            items.push({ kind: 'several', typed: shown(used), views: several });
          }
        } else if (/\d/.test(word) && !seenWords.has(word.toUpperCase())) {
          seenWords.add(word.toUpperCase());
          items.push({ kind: 'unknown', typed: shown(word) });
        }
      }
    }
    return { items, skipped };
  }

  /** The flights the panel lists: open now or starting within the panel's days. These are the only ones a pilot can reach. */
  listed(panel: Panel): JobView[] {
    const now = this.now();
    return this.open(panel.id).filter((v) => inPanelWindow(v.job, now, panel.showDays));
  }

  /**
   * Does the panel list this flight? A pilot can only reserve or stand by for a flight it lists: one that starts beyond the
   * panel's days is not open for booking yet, whatever way they got its ID. (`findByCode` does not look at the days; it is also
   * what admins use to release people from a flight.)
   */
  isListed(panel: Panel, view: JobView): boolean {
    return inPanelWindow(view.job, this.now(), panel.showDays);
  }

  view(jobId: number): JobView | null {
    return this.store.getJobView(jobId);
  }

  /**
   * The flights a pilot's search finds: those that go from `from` to `to` (see `matchesSearch`) among the flights the panel
   * lists, which is the flights open now or starting within the panel's days. A search never finds more than the panel shows.
   * With a day, only flights that can be flown at some point on that (Zulu) day; with aircraft types, only flights in one of
   * them. Any one of airports, a day or types may be the only thing asked for. Soonest deadline first.
   */
  search(panel: Panel, from: string[], to: string[], day?: SearchDay | null, aircraft: string[] = []): JobView[] {
    const now = this.now();
    const byAirport = from.length > 0 || to.length > 0;
    if (!byAirport && !day && aircraft.length === 0) return [];
    return this.open(panel.id).filter(
      (v) =>
        inPanelWindow(v.job, now, panel.showDays) &&
        (v.job.deadline === null || v.job.deadline > now) &&
        (!day || flyableOn(v.job, day)) &&
        matchesAircraft(v.job.aircraft, aircraft) &&
        (!byAirport || matchesSearch(v, from, to)),
    );
  }

  /**
   * The latest day a search on this panel can ask about: the day that holds the end of the panel's days, because the panel
   * lists nothing that opens later than that.
   */
  lastSearchDay(panel: Panel): SearchDay {
    return dayOf(this.now() + panelHorizonMs(panel.showDays));
  }

  mine(panelId: number, discordId: string): JobView[] {
    return this.store.listReservationsByUser(panelId, discordId);
  }

  /* ------------------------------------------------------------------ reserving */

  /**
   * Reserve legs of a job for someone. Free legs are taken; legs they already hold are reported;
   * legs held by others are left alone and reported, never overwritten.
   */
  reserve(jobId: number, legNos: number[], user: { discordId: string; username: string }): ReserveResult {
    const now = this.now();
    const result = this.store.tx((): ReserveResult => {
      const view = this.store.getJobView(jobId);
      if (!view || view.job.status !== 'open') throw new JobError('NOT_FOUND', 'That flight is no longer on the panel.');
      if (view.job.deadline !== null && view.job.deadline <= now) throw new JobError('EXPIRED', `${view.job.code} has passed its deadline.`);
      // Whatever way the flight was reached (a typed ID, a conversation left open while the admin shortened the days), the panel
      // has to list it: a flight further off than the panel's days is not open for reservation yet.
      const panel = this.store.getPanel(view.job.panelId);
      if (panel && !inPanelWindow(view.job, now, panel.showDays)) throw new JobError('NOT_FOUND', beyondDaysText(panel.showDays, view.job.code, 'book'));

      const wanted = [...new Set(legNos)].sort((a, b) => a - b);
      if (wanted.length === 0) throw new JobError('BAD_INPUT', 'Pick at least one leg.');
      const known = new Set(view.legs.map((l) => l.legNo));
      const unknown = wanted.find((n) => !known.has(n));
      if (unknown !== undefined) throw new JobError('BAD_INPUT', `${view.job.code} has no leg ${unknown}.`);

      const out: ReserveResult = { reserved: [], alreadyMine: [], taken: [], job: view };
      for (const legNo of wanted) {
        const holder = this.store.getHolder(jobId, legNo);
        const sheetHolder = view.legs.find((l) => l.legNo === legNo)?.sheetHolder ?? null;
        if (holder?.discordId === user.discordId) out.alreadyMine.push(legNo);
        else if (holder || sheetHolder) out.taken.push({ legNo, holder, sheetHolder });
        else {
          this.store.insertReservation(jobId, legNo, user.discordId, user.username, now);
          out.reserved.push(legNo);
        }
      }
      out.job = this.store.getJobView(jobId) as JobView;
      return out;
    });
    if (result.reserved.length > 0) this.events.emit({ type: 'changed', panelId: result.job.job.panelId });
    return result;
  }

  /**
   * The flights a pilot could mark completed: ones they hold every leg of, that are still open or
   * only just past their deadline (people report a flight after landing it), and not already completed.
   */
  completable(panelId: number, discordId: string): JobView[] {
    return this.store
      .listHeldJobViews(panelId, discordId, this.now() - COMPLETE_AFTER_DEADLINE_MS)
      .filter((v) => v.legs.length > 0 && v.legs.every((l) => l.holder?.discordId === discordId));
  }

  /**
   * The flights a pilot may be flying without having pressed Reserve: ones the airline's sheet names for them (as any of
   * `names`) while nobody holds them in Discord, not completed, open or only just past their deadline. A name in a sheet is
   * only someone's word, so these are completed only on FsHub's record of the pilot's own landing (see `completeNamed`).
   */
  namedFor(panelId: number, names: string[]): JobView[] {
    if (names.length === 0) return [];
    return this.store.listNamedJobViews(panelId, this.now() - COMPLETE_AFTER_DEADLINE_MS).filter((v) => namedForOneOf(v, names) !== null);
  }

  /** Can this flight still be reported completed: not completed already, and open or only just past its deadline? */
  private completableNow(j: Job | undefined, now: number): j is Job {
    return j !== undefined && j.completedAt === null && (j.status === 'open' || (j.status === 'expired' && j.deadline !== null && j.deadline > now - COMPLETE_AFTER_DEADLINE_MS));
  }

  /**
   * A pilot marks a flight completed. They must hold every leg of it. The flight leaves the open
   * list and is shown as completed; the person who completed it is remembered. `via` is `fshub` when
   * FsHub's own record of the landing was what confirmed it (such a completion is not undone by a sheet
   * that has not been ticked). `flights` are the FsHub flights that showed it flown: each is noted as used, so it completes nothing else.
   */
  complete(jobId: number, discordId: string, via: 'fshub' | null = null, flights: number[] = []): JobView {
    const now = this.now();
    const view = this.store.tx(() => {
      const current = this.store.getJobView(jobId);
      const j = current?.job;
      if (!current || !this.completableNow(j, now)) throw new JobError('NOT_FOUND', 'That flight is no longer open, so it can\'t be completed from here.');
      if (current.legs.length === 0 || current.legs.some((l) => l.holder?.discordId !== discordId)) {
        throw new JobError('BAD_INPUT', `You can only complete a flight you hold every leg of, and ${current.job.code} has legs that aren't yours.`);
      }
      this.store.updateJob(jobId, { status: 'expired', completedAt: now, completedBy: discordId, completedVia: via });
      this.store.markFshubUsed(current.job.panelId, flights, jobId, now);
      return this.store.getJobView(jobId) as JobView;
    });
    this.events.emit({ type: 'changed', panelId: view.job.panelId });
    return view;
  }

  /**
   * Complete a flight the airline's sheet names for this pilot (as one of `names`) that nobody holds in Discord, for the
   * pilot FsHub showed flying it. Their name in the sheet becomes a reservation of theirs, so the flight is theirs here as
   * it is in the sheet, and it is then completed as `complete` does. The caller has the proof (FsHub's record of the pilot's
   * own landing); the checks here are that the sheet still names them on every leg and that nobody has taken the flight.
   */
  completeNamed(jobId: number, user: { discordId: string; username: string }, names: string[], via: 'fshub', flights: number[] = []): JobView {
    const now = this.now();
    const view = this.store.tx(() => {
      const current = this.store.getJobView(jobId);
      if (!current || !this.completableNow(current.job, now)) throw new JobError('NOT_FOUND', 'That flight is no longer open, so it can\'t be completed from here.');
      const sheet = namedForOneOf(current, names);
      if (!sheet) throw new JobError('BAD_INPUT', `${current.job.code} isn't named for you in the airline's sheet any more, so I haven't completed it for you.`);
      current.legs.forEach((leg, i) => {
        this.store.insertReservation(jobId, leg.legNo, user.discordId, user.username, now);
        this.store.setReservationSheetName(jobId, leg.legNo, sheet[i] as string);
      });
      this.store.updateJob(jobId, { status: 'expired', completedAt: now, completedBy: user.discordId, completedVia: via });
      this.store.markFshubUsed(current.job.panelId, flights, jobId, now);
      return this.store.getJobView(jobId) as JobView;
    });
    this.events.emit({ type: 'changed', panelId: view.job.panelId });
    return view;
  }

  /**
   * Complete a flight for its backup pilot, in place of the pilot who held it: FsHub showed the backup flew it. The flight becomes the
   * backup's (the pilot's reservation is replaced by theirs, on every leg, with `sheetName` as the name written for them in the airline's
   * sheet, if it was), the backup spot is taken off, and the flight is completed as `complete` does. The caller has the proof (FsHub's record of
   * the backup's own landing, and that the pilot flew none of it); the checks here are that this person is still the flight's backup, that one
   * pilot still holds every leg, and that the flight is still open. Returns the flight as it now is and the pilot it was taken from.
   */
  completeAsBackup(jobId: number, backup: { discordId: string; username: string }, sheetName: string | null, via: 'fshub', flights: number[] = []): { view: JobView; replaced: Holder } {
    const now = this.now();
    const out = this.store.tx(() => {
      const current = this.store.getJobView(jobId);
      if (!current || !this.completableNow(current.job, now)) throw new JobError('NOT_FOUND', "That flight is no longer open, so it can't be completed from here.");
      if (current.backup?.discordId !== backup.discordId) throw new JobError('BAD_INPUT', `You are not down as the backup for ${current.job.code} any more.`);
      const replaced = current.legs[0]?.holder ?? null;
      if (!replaced || current.legs.some((l) => l.holder?.discordId !== replaced.discordId)) throw new JobError('BAD_INPUT', `${current.job.code} is not held by one pilot on every leg, so it can't be given to its backup.`);
      if (replaced.discordId === backup.discordId) throw new JobError('BAD_INPUT', `You are flying ${current.job.code} yourself.`);
      for (const leg of current.legs) {
        this.store.deleteReservation(jobId, leg.legNo);
        this.store.insertReservation(jobId, leg.legNo, backup.discordId, backup.username, now);
        if (sheetName !== null) this.store.setReservationSheetName(jobId, leg.legNo, sheetName);
      }
      this.store.deleteBackup(jobId);
      this.store.updateJob(jobId, { status: 'expired', completedAt: now, completedBy: backup.discordId, completedVia: via });
      this.store.markFshubUsed(current.job.panelId, flights, jobId, now);
      return { view: this.store.getJobView(jobId) as JobView, replaced };
    });
    this.events.emit({ type: 'changed', panelId: out.view.job.panelId });
    return out;
  }

  /**
   * A manager completes a flight for the pilot who holds every leg of it, as a flight that diverted. FsHub did not show it as one connected flight
   * (a flight it never recorded, landings too far apart, another type of aircraft), so the manager's word stands in for its record: no FsHub flight is noted
   * as used. `airports` are the airports it diverted to, in order, kept for the panel's card. The completion is pinned (`manager`), so a sheet that is not ticked
   * does not undo it. The flight has to be one a pilot could complete themselves, and to have started. Who may do this, and the sheet, are the caller's.
   * Returns the flight as it now is.
   */
  completeDiverted(jobId: number, airports: string[]): JobView {
    const now = this.now();
    const view = this.store.tx(() => {
      const current = this.store.getJobView(jobId);
      if (!current || !this.completableNow(current.job, now)) throw new JobError('NOT_FOUND', "That flight is no longer open, so it can't be completed from here.");
      const code = current.job.code;
      const holder = current.legs[0]?.holder?.discordId;
      if (!holder || current.legs.some((l) => l.holder?.discordId !== holder)) throw new JobError('BAD_INPUT', `${code} is not held by one pilot on every leg, so I can't complete it for them.`);
      if (current.job.availableFrom !== null && current.job.availableFrom > now) throw new JobError('BAD_INPUT', `${code} has not started yet.`);
      if (airports.length === 0) throw new JobError('BAD_INPUT', 'Say which airport it diverted to.');
      this.store.updateJob(jobId, { status: 'expired', completedAt: now, completedBy: holder, completedVia: 'manager', divertVia: airports.join(' ') });
      return this.store.getJobView(jobId) as JobView;
    });
    this.events.emit({ type: 'changed', panelId: view.job.panelId });
    return view;
  }

  /**
   * Give legs back. With `legNos` omitted, releases everything the person holds on that job. Returns the legs freed. `undo` takes back a
   * reservation just made that the sheet turned down, whatever has become of the flight meanwhile. Giving legs back (not undoing) also
   * announces that the pilot gave the flight up (`gave-up`), for the managers to be told.
   */
  release(jobId: number, discordId: string, legNos?: number[], undo = false): number[] {
    const ended: BackupNotice[] = [];
    /** The names the bot had written in the sheet for the legs that were given back. */
    const sheetNames: string[] = [];
    const freed = this.store.tx(() => {
      const view = this.store.getJobView(jobId);
      // Only a flight still to be flown can be given back: one completed, closed or cancelled is the record of who had it, and a
      // menu opened before it finished must not take that away.
      if (!view || (!undo && (view.job.status !== 'open' || view.job.completedAt !== null))) return [] as number[];
      const out: number[] = [];
      const written: string[] = [];
      for (const leg of view.legs) {
        if (legNos && !legNos.includes(leg.legNo)) continue;
        if (leg.holder?.discordId === discordId && this.store.deleteReservation(jobId, leg.legNo)) {
          out.push(leg.legNo);
          if (leg.holder.sheetName) written.push(leg.holder.sheetName);
        }
      }
      if (out.length > 0 && view.job.status === 'open') this.endBackup(jobId, 'freed', ended, written);
      sheetNames.push(...written);
      return out;
    });
    const job = freed.length > 0 ? this.store.getJob(jobId) : null;
    if (job) this.events.emit({ type: 'changed', panelId: job.panelId });
    for (const notice of ended) this.events.emit({ type: 'backup-ended', notice });
    if (job && !undo) {
      this.events.emit({ type: 'gave-up', notice: { panelId: job.panelId, jobId, jobCode: job.code, discordId, legNos: freed, sheetNames, backupId: ended[0]?.discordId ?? null } });
    }
    return freed;
  }

  /* ------------------------------------------------------------------ backup pilots */

  /**
   * Why this person can't be the backup for this flight, or null if they can. A flight can have a backup once every leg of
   * it is taken (until then the free legs can simply be reserved), by a pilot who is not flying it, and only one.
   */
  backupProblem(view: JobView, discordId: string): string | null {
    const code = view.job.code;
    if (view.job.status !== 'open' || (view.job.deadline !== null && view.job.deadline <= this.now())) return `${code} is no longer open.`;
    const panel = this.store.getPanel(view.job.panelId);
    if (panel && !inPanelWindow(view.job, this.now(), panel.showDays)) return beyondDaysText(panel.showDays, code, 'stand by for');
    if (view.legs.some((l) => l.holder?.discordId === discordId)) return `You are flying ${code} yourself, so you can't also be its backup.`;
    if (view.legs.length === 0 || view.legs.some((l) => !l.holder && !l.sheetHolder)) return `${code} still has a leg nobody has, so you can reserve it instead of backing it up.`;
    if (view.backup) return view.backup.discordId === discordId ? `You are already down as backup for ${code}.` : `${code} already has a backup pilot.`;
    return null;
  }

  /** The flights on a panel's list (open now or starting within its days) this person could be the backup for. */
  backupCandidates(panel: Panel, discordId: string): JobView[] {
    const now = this.now();
    return this.open(panel.id).filter((v) => inPanelWindow(v.job, now, panel.showDays) && this.backupProblem(v, discordId) === null);
  }

  /** Put a pilot down as the backup for a flight. Throws a `JobError` saying why not if they can't be. */
  addBackup(jobId: number, user: { discordId: string; username: string }): JobView {
    const now = this.now();
    const view = this.store.tx(() => {
      const current = this.store.getJobView(jobId);
      if (!current || current.job.status !== 'open') throw new JobError('NOT_FOUND', 'That flight is no longer on the panel.');
      const problem = this.backupProblem(current, user.discordId);
      if (problem) throw new JobError('BAD_INPUT', problem);
      if (!this.store.setBackup(jobId, user.discordId, user.username, now)) throw new JobError('BAD_INPUT', `${current.job.code} already has a backup pilot.`);
      return this.store.getJobView(jobId) as JobView;
    });
    this.events.emit({ type: 'changed', panelId: view.job.panelId });
    return view;
  }

  /** Stand down as the backup for a flight. True if they were the backup. */
  removeBackup(jobId: number, discordId: string): boolean {
    const written = this.store.getBackupSheetName(jobId);
    const removed = this.store.deleteBackup(jobId, discordId);
    if (removed) {
      const job = this.store.getJob(jobId);
      if (job) {
        this.events.emit({ type: 'changed', panelId: job.panelId });
        // Where their name was written in the sheet it comes off again: whoever listens to this does that (and sends nobody a message).
        if (written && written.discordId === discordId) {
          this.events.emit({ type: 'backup-ended', notice: { panelId: job.panelId, discordId, jobCode: job.code, reason: 'stood-down', sourceKey: written.sourceKey, sheetName: written.name } });
        }
      }
    }
    return removed;
  }

  /** The open flights of a panel this person is down as the backup for. */
  myBackups(panelId: number, discordId: string): JobView[] {
    return this.store.listBackupsByUser(panelId, discordId);
  }

  /**
   * A manager cancels an open flight: every pilot holding a leg is taken off it and told, the backup's spot ends, and the flight is closed, as a flight
   * the airline's sheet marks CANCELLED is (the same notices). It is not shown as completed: nobody flew it. The reason the manager gave is kept for the
   * airline's Operations Update. Returns who was told. Throws if the flight is no longer open on this panel.
   */
  cancelByManager(panel: Panel, jobId: number, reason: string | null = null): ReleasedNotice[] {
    const view = this.store.getJobView(jobId);
    if (!view || view.job.panelId !== panel.id || view.job.status !== 'open' || view.job.completedAt !== null) {
      throw new JobError('NOT_FOUND', 'That flight is no longer open on this panel.');
    }
    const notices: ReleasedNotice[] = [];
    const ended: BackupNotice[] = [];
    this.store.tx(() => {
      for (const leg of view.legs) {
        if (leg.holder && this.store.deleteReservation(view.job.id, leg.legNo)) {
          notices.push({ panelId: panel.id, discordId: leg.holder.discordId, jobCode: view.job.code, legNos: [leg.legNo], reason: 'cancelled' });
        }
      }
      this.endBackup(view.job.id, 'cancelled', ended);
      this.store.updateJob(view.job.id, { status: 'expired' });
      recordCancel(this.store, panel.id, view.job.id, this.now(), reason);
    });
    const merged = mergeNotices(notices);
    this.events.emit({ type: 'changed', panelId: panel.id });
    for (const n of merged) this.events.emit({ type: 'released', notice: n });
    for (const notice of ended) this.events.emit({ type: 'backup-ended', notice });
    this.log.info(`A manager cancelled ${view.job.code}: ${merged.length} reservation holder(s) taken off${ended.length > 0 ? ', the backup spot ended' : ''}`);
    return merged;
  }

  /** Admin: free every reservation on a job, or one leg of it. The holders are told. */
  adminRelease(panel: Panel, codeInput: string, legNo?: number): ReleasedNotice[] {
    const several = this.datedChoices(panel, codeInput);
    if (several.length > 0) {
      throw new JobError('BAD_INPUT', `${codeInput.trim().toUpperCase()} is flown on more than one day (${andList(several.map((v) => v.job.code))}). Give the one you mean, with its day.`);
    }
    const view = this.findByCode(panel, codeInput);
    if (!view) throw new JobError('NOT_FOUND', `I can't find an open flight with the ID "${codeInput}" on this panel.`);
    const notices: ReleasedNotice[] = [];
    const written: string[] = [];
    this.store.tx(() => {
      for (const leg of view.legs) {
        if (legNo !== undefined && leg.legNo !== legNo) continue;
        if (leg.holder && this.store.deleteReservation(view.job.id, leg.legNo)) {
          notices.push({ panelId: panel.id, discordId: leg.holder.discordId, jobCode: view.job.code, legNos: [leg.legNo], reason: 'admin' });
          if (leg.holder.sheetName) written.push(leg.holder.sheetName);
        }
      }
    });
    const merged = mergeNotices(notices);
    const ended: BackupNotice[] = [];
    if (merged.length > 0) this.store.tx(() => this.endBackup(view.job.id, 'freed', ended, written));
    if (merged.length > 0) {
      this.events.emit({ type: 'changed', panelId: panel.id });
      for (const n of merged) this.events.emit({ type: 'released', notice: n });
      for (const notice of ended) this.events.emit({ type: 'backup-ended', notice });
    }
    this.log.info(`Admin released ${merged.length} reservation holder(s) on ${view.job.code}`);
    return merged;
  }
}

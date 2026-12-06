import { silentLogger, type Logger } from '../util/log.js';

/** Someone's reservation was taken away (the job changed, was removed or was cancelled, or an admin released it). */
export interface ReleasedNotice {
  panelId: number;
  discordId: string;
  jobCode: string;
  legNos: number[];
  reason: 'removed' | 'changed' | 'admin' | 'cancelled';
}

/**
 * Someone who was down as a flight's backup is no longer: nobody is flying it any more, it is no longer listed, or they stood down
 * themselves (`stood-down`: they are not messaged). Where this bot had written their name in the sheet's Backup Pilot cell, `sourceKey`
 * and `sheetName` say which flight and what was written, so the name can be taken off again.
 */
export interface BackupNotice {
  panelId: number;
  discordId: string;
  jobCode: string;
  reason: 'freed' | 'removed' | 'stood-down' | 'cancelled';
  sourceKey?: string;
  sheetName?: string;
}

/**
 * A pilot took their own name off a flight they had reserved (the Release menu), so some of its legs have nobody. Not sent when an admin
 * released them, when the reservation was only just made and is being taken back, or when the flight itself changed or went.
 */
export interface GaveUpNotice {
  panelId: number;
  jobId: number;
  jobCode: string;
  /** Who gave it up. */
  discordId: string;
  legNos: number[];
  /** The names the bot had written in the airline's sheet for them: still showing there for a moment, and not someone else flying the flight. */
  sheetNames: string[];
  /** The backup pilot who was told the flight was open again (their spot ended with it); null when the flight had none, or still has one. */
  backupId: string | null;
}

export type JobEvent =
  /** Something on a panel changed, so its message needs redrawing. */
  | { type: 'changed'; panelId: number }
  | { type: 'released'; notice: ReleasedNotice }
  | { type: 'backup-ended'; notice: BackupNotice }
  | { type: 'gave-up'; notice: GaveUpNotice };

export type JobListener = (event: JobEvent) => void | Promise<void>;

/**
 * Tiny in-process pub/sub so the job logic can announce what happened without knowing anything
 * about Discord. A listener that throws never affects the others or the caller.
 */
export class JobEvents {
  private readonly listeners: JobListener[] = [];

  constructor(private readonly log: Logger = silentLogger) {}

  subscribe(listener: JobListener): () => void {
    this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  emit(event: JobEvent): void {
    for (const l of this.listeners) {
      try {
        const out = l(event);
        if (out && typeof (out as Promise<void>).catch === 'function') {
          (out as Promise<void>).catch((e) => this.log.error(`Job listener failed for ${event.type}`, e));
        }
      } catch (e) {
        this.log.error(`Job listener failed for ${event.type}`, e);
      }
    }
  }
}

/** Combine notices for the same person, job and reason into one (legs merged). */
export function mergeNotices(notices: ReleasedNotice[]): ReleasedNotice[] {
  const byKey = new Map<string, ReleasedNotice>();
  for (const n of notices) {
    const key = `${n.panelId}|${n.discordId}|${n.jobCode}|${n.reason}`;
    const existing = byKey.get(key);
    if (existing) existing.legNos = [...new Set([...existing.legNos, ...n.legNos])].sort((a, b) => a - b);
    else byKey.set(key, { ...n, legNos: [...n.legNos].sort((a, b) => a - b) });
  }
  return [...byKey.values()];
}

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { replaceFile } from '../util/files.js';

/**
 * Who pressed Acknowledge on a notice that asked a manager to do something, so that there is somebody to ask when it was not done, or done
 * wrong. One line for each press, in a file in the log folder. A line is kept for two months and then deleted.
 */
export const ACK_LOG_NAME = 'acknowledgements.log';
/** Two months, whichever two they are (July and August together are 62 days). */
export const ACK_KEPT_MS = 62 * 24 * 60 * 60_000;
const CHECK_EVERY_MS = 60 * 60_000;
const HEADER = '# Who pressed Acknowledge on a notice in a management channel, and what the notice said. Times are UTC. A line is deleted two months after it was written.';
const STAMPED = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})Z \|/;

export interface Acknowledgement {
  at: number;
  /** The person's names and Discord ID. */
  by: string;
  airline: string;
  /** When the notice was posted. */
  postedAt: number | null;
  /** The notice's words. */
  what: string;
}

/** `2026-12-08 14:05:09Z` */
export const utcStamp = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')}Z`;

// Names and notices come from people: nothing in them may start a line of its own.
const oneLine = (text: string): string => text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' / ').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();

export class AckLog {
  private checkedAt: number | null = null;

  /** `file` is null for a run that keeps nothing on disk. */
  constructor(readonly file: string | null) {}

  /** Write one down. Throws when it can't be written, so that nothing is cleared away without a record. */
  add(a: Acknowledgement): void {
    if (this.file === null) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const header = existsSync(this.file) ? '' : `${HEADER}\r\n`;
    const posted = a.postedAt === null ? 'posted at an unknown time' : `posted ${utcStamp(a.postedAt)}`;
    appendFileSync(this.file, `${header}${utcStamp(a.at)} | ${oneLine(a.by)} | ${oneLine(a.airline)} | ${posted} | ${oneLine(a.what)}\r\n`, 'utf8');
  }

  /** Delete the lines that are over two months old. The file is looked at once an hour at most. */
  prune(now: number): void {
    if (this.file === null || (this.checkedAt !== null && Math.abs(now - this.checkedAt) < CHECK_EVERY_MS)) return;
    this.checkedAt = now;
    if (!existsSync(this.file)) return;
    const lines = readFileSync(this.file, 'utf8').split(/\r?\n/);
    const kept = lines.filter((line) => {
      const m = STAMPED.exec(line);
      return !m || now - Date.parse(`${m[1]}T${m[2]}Z`) < ACK_KEPT_MS;
    });
    if (kept.length === lines.length) return;
    writeFileSync(`${this.file}.tmp`, kept.join('\r\n'), 'utf8');
    replaceFile(`${this.file}.tmp`, this.file);
  }
}

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { emptyLeftOut } from '../db/copies.js';
import { since } from '../util/clock.js';
import { replaceFile } from '../util/files.js';
import { silentLogger, type Logger } from '../util/log.js';

/**
 * A copy of the bot's database, made once a day and kept for a week, so that a damaged file or a mistake can be gone back on. It is on unless
 * the owner switches it off on the settings page.
 */

export const BACKUPS_KEPT = 7;
const EVERY_MS = 24 * 3_600_000;
const LOOK_EVERY_MS = 15 * 60_000;
/** The first look waits for the bot to have started: an upgrade makes its own copy first. */
const FIRST_LOOK_MS = 60_000;
const NAMED = /^bot-\d{4}-\d{2}-\d{2}\.sqlite$/;

export interface BackupStatus {
  on: boolean;
  /** When the newest copy was made, or null when there is none. */
  last: number | null;
  kept: number;
  keep: number;
  /** Why the last attempt failed, or null. */
  error: string | null;
}

/** Make one copy now, whole, in `folder`, and drop the ones beyond a week's worth. Returns its path. */
export function backUp(database: string, folder: string, now: number): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `bot-${new Date(now).toISOString().slice(0, 10)}.sqlite`);
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  try {
    const live = new DatabaseSync(database, { readOnly: true });
    try {
      live.prepare('VACUUM INTO ?').run(tmp); // one consistent picture, taken while the bot goes on using the database
    } finally {
      live.close();
    }
    const copy = new DatabaseSync(tmp);
    try {
      emptyLeftOut(copy);
      const check = (copy.prepare('PRAGMA quick_check').get() as { quick_check?: unknown } | undefined)?.quick_check;
      if (check !== 'ok') throw new Error(`the copy did not pass its check (${String(check)})`);
    } finally {
      copy.close();
    }
    replaceFile(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  // Only after a good new copy: a database that can no longer be read must not push the good copies out.
  const old = readdirSync(folder).filter((n) => NAMED.test(n)).sort().reverse().slice(BACKUPS_KEPT);
  for (const name of old) rmSync(join(folder, name), { force: true });
  return file;
}

export class DailyBackups {
  private first: NodeJS.Timeout | null = null;
  private every: NodeJS.Timeout | null = null;
  private error: string | null = null;
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(
    private readonly o: {
      database: string;
      folder: string;
      /** Read every time, so the switch on the settings page takes effect at once. */
      enabled: () => boolean;
      logger?: Logger;
      now?: () => number;
    },
  ) {
    this.log = o.logger ?? silentLogger;
    this.now = o.now ?? Date.now;
  }

  start(): void {
    this.first = setTimeout(() => this.check(), FIRST_LOOK_MS);
    this.every = setInterval(() => this.check(), LOOK_EVERY_MS);
    this.first.unref?.();
    this.every.unref?.();
  }

  stop(): void {
    if (this.first) clearTimeout(this.first);
    if (this.every) clearInterval(this.every);
    this.first = this.every = null;
  }

  // Nothing else writes to this folder while the bot runs, so the list is read once and kept until `check()` actually changes it,
  // rather than scanned again on every status poll from the settings page.
  private cached: Array<{ name: string; at: number }> | null = null;

  private copies(): Array<{ name: string; at: number }> {
    if (this.cached) return this.cached;
    try {
      this.cached = readdirSync(this.o.folder)
        .filter((n) => NAMED.test(n))
        .map((name) => ({ name, at: statSync(join(this.o.folder, name)).mtimeMs }));
    } catch {
      this.cached = [];
    }
    return this.cached;
  }

  private newest(): number | null {
    const times = this.copies().map((c) => c.at);
    return times.length > 0 ? Math.max(...times) : null;
  }

  /** Make today's copy if one is due. True when one was made. */
  check(): boolean {
    if (!this.o.enabled() || !existsSync(this.o.database)) return false;
    const now = this.now();
    const last = this.newest();
    if (last !== null && since(last, now) < EVERY_MS) return false;
    try {
      const file = backUp(this.o.database, this.o.folder, now);
      this.cached = null; // the folder's contents just changed: read it again next time, rather than go on with a stale list
      this.error = null;
      this.log.info(`Backed up the database to ${file}`);
      return true;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (why !== this.error) this.log.warn('The daily backup of the database failed; it is tried again shortly', e);
      this.error = why;
      return false;
    }
  }

  status(): BackupStatus {
    return { on: this.o.enabled(), last: this.newest(), kept: this.copies().length, keep: BACKUPS_KEPT, error: this.error };
  }
}

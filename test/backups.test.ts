/** The daily copy of the database: made when due, a week kept, restorable, and without the pilots' bank tokens. */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { openDatabase } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { BACKUPS_KEPT, DailyBackups } from '../src/host/backups.js';
import { hostPaths } from '../src/host/paths.js';
import { loadSettings, saveSettings } from '../src/host/settings.js';
import { GUILD, CHANNEL, T0 } from './helpers.js';

const DAY = 24 * 3_600_000;

describe('the daily backup of the database', () => {
  let dir: string;
  let database: string;
  let folder: string;
  let now: number;
  let on: boolean;
  let store: Store;
  let backups: DailyBackups;

  const copies = () => {
    try {
      return readdirSync(folder).sort();
    } catch {
      return [];
    }
  };
  /** The copy just made carries the time of the real clock: set it to the test's. */
  const stamp = () => {
    for (const name of copies()) {
      const day = /\d{4}-\d{2}-\d{2}/.exec(name)![0];
      const at = new Date(`${day}T12:00:00Z`);
      utimesSync(join(folder, name), at, at);
    }
  };
  const check = () => {
    const made = backups.check();
    stamp();
    return made;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fpb-backup-'));
    database = join(dir, 'bot.sqlite');
    folder = join(dir, 'backups', 'daily');
    now = T0;
    on = true;
    store = new Store(openDatabase(database));
    store.createPanel({ guildId: GUILD, name: 'Test Air', prefix: 'TST', channelId: CHANNEL, now: T0 });
    backups = new DailyBackups({ database, folder, enabled: () => on, now: () => now });
  });
  afterEach(() => {
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  it('makes one when there is none, then not again until a day has passed', () => {
    assert.equal(check(), true);
    assert.deepEqual(copies(), ['bot-2026-11-11.sqlite']);
    now += DAY - 3_600_000;
    assert.equal(check(), false);
    now += 3_600_000;
    assert.equal(check(), true);
    assert.deepEqual(copies(), ['bot-2026-11-11.sqlite', 'bot-2026-11-12.sqlite']);
  });

  it('keeps the newest week', () => {
    for (let i = 0; i < 12; i++) {
      check();
      now += DAY;
    }
    assert.equal(copies().length, BACKUPS_KEPT);
    assert.equal(copies()[0], 'bot-2026-11-16.sqlite');
    assert.equal(backups.status().kept, BACKUPS_KEPT);
  });

  it('is a whole database that opens, with what was in it', () => {
    check();
    const copy = new Store(openDatabase(join(folder, copies()[0]!)));
    assert.deepEqual(copy.listAllPanels().map((p) => p.airlineName), ['Test Air']);
    copy.close?.();
  });

  it('leaves the pilots’ payment-message tokens out, and the live database keeps them', () => {
    const db = openDatabase(database);
    db.prepare("INSERT INTO banking_links(discord_id, step, token_sealed, attempts, next_poll_at, created_at) VALUES ('1', 'active', 'SEALED-TOKEN', 0, 0, 0)").run();
    check();
    const file = join(folder, copies()[0]!);
    const copy = openDatabase(file);
    assert.equal((copy.prepare('SELECT COUNT(*) AS n FROM banking_links').get() as { n: number }).n, 0);
    copy.close();
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM banking_links').get() as { n: number }).n, 1);
    db.close();
  });

  it('does nothing while switched off, and says how things stand', () => {
    on = false;
    assert.equal(check(), false);
    assert.deepEqual(copies(), []);
    assert.deepEqual(backups.status(), { on: false, last: null, kept: 0, keep: BACKUPS_KEPT, error: null });
  });

  it('keeps the good copies when the database can no longer be read, and says why', () => {
    check();
    store.close?.();
    for (const f of ['bot.sqlite-wal', 'bot.sqlite-shm']) rmSync(join(dir, f), { force: true });
    writeFileSync(database, 'not a database at all, but long enough to be read as one'.repeat(100));
    now += DAY;
    assert.equal(check(), false);
    assert.deepEqual(copies(), ['bot-2026-11-11.sqlite']);
    assert.match(backups.status().error!, /not a database|malformed/);
    assert.ok(statSync(join(folder, 'bot-2026-11-11.sqlite')).size > 0);
  });

  it('is on unless the owner switched it off, and nothing is written about it otherwise', () => {
    const paths = hostPaths(dir);
    assert.equal(loadSettings(paths).dailyBackup, undefined);
    saveSettings(paths, { ...loadSettings(paths), dailyBackup: false });
    assert.equal(loadSettings(paths).dailyBackup, false);
  });
});

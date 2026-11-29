/** What a copy of the database (a daily one, or the one made before an upgrade) does not carry with it. */
import { DatabaseSync } from 'node:sqlite';

/**
 * Left out of every copy: the Aeroconomy tokens pilots gave for payment messages (and the accounts they chose). The bot promises to delete a
 * token as soon as its owner turns the messages off, and a copy that still held it would break that promise.
 */
const LEFT_OUT = ['banking_accounts', 'banking_links'];

/** The ones of those tables this database has (an old enough one has neither). */
const present = (db: DatabaseSync): string[] => LEFT_OUT.filter((table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined);

export const holdsLeftOut = (db: DatabaseSync): boolean => present(db).some((table) => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined);

/** Empty those tables in a copy, never in the live database, leaving nothing of them behind in the file's freed pages. */
export function emptyLeftOut(copy: DatabaseSync): void {
  copy.exec('PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;');
  for (const table of present(copy)) copy.exec(`DELETE FROM ${table}`);
  copy.exec('VACUUM');
}

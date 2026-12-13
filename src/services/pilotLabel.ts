/**
 * A pilot's FsHub ID after their name in the airline's sheet: `Alex Smith (FSHub 32411)`. It is for whatever else reads the sheet (a tool a
 * manager keeps beside it), so the bot adds it when it writes a name and ignores it when it compares one: `Alex Smith` and
 * `Alex Smith (FSHub 32411)` are the same pilot, and so are two cells that carry the same ID under different names. Two cells with different IDs are
 * two pilots, even under one name.
 *
 * The sheet is read back at 40 characters, so what is written never goes past that: a long name is cut to leave room for the ID, and a name
 * the bot has written is therefore always read back as it was.
 */

/** The longest Pilot cell the bot reads back (`str(cell, 40)` in the sheet reader). */
export const SHEET_NAME_MAX = 40;

const TAG = /\s*\(FSHub\s+(\d{1,10})\)\s*$/i;

/** A name with its FsHub ID taken off (the ID is not taken off a cell that is nothing but the ID). */
export function plainName(cell: string): string {
  const m = TAG.exec(cell);
  if (!m) return cell;
  const rest = cell.slice(0, m.index).trim();
  return rest === '' ? cell : rest;
}

/** The FsHub ID a name carries, or null. */
export function fshubIdOf(cell: string): number | null {
  const m = TAG.exec(cell);
  if (!m || cell.slice(0, m.index).trim() === '') return null;
  return Number(m[1]);
}

/**
 * The name to write: `name (FSHub 1234)`, cut so that the whole is at most `max` characters. A name that carries an ID already keeps only that
 * one; with no ID (or one that is not a plain positive number) the name is written as it is.
 */
export function withFshubId(name: string, fshubId: number | null | undefined, max = SHEET_NAME_MAX): string {
  const plain = plainName(name).trim();
  if (fshubId === null || fshubId === undefined || !Number.isSafeInteger(fshubId) || fshubId <= 0) return plain;
  const tag = ` (FSHub ${fshubId})`;
  const room = max - tag.length;
  if (room < 1) return plain;
  let cut = plain.length > room ? plain.slice(0, room) : plain;
  // Not in the middle of a character that takes two places.
  const last = cut.charCodeAt(cut.length - 1);
  if (cut.length < plain.length && last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}${tag}`;
}

/** Are these two cells the same pilot? Capital letters and spaces at the ends don't count, and nor does an ID on only one of them. */
export function sameName(a: string, b: string): boolean {
  const x = fshubIdOf(a);
  const y = fshubIdOf(b);
  if (x !== null && y !== null) return x === y;
  return plainName(a).trim().toLowerCase() === plainName(b).trim().toLowerCase();
}

/** A name as a key: the same for names that are the same pilot's by `plainName`. */
export const nameKey = (name: string): string => plainName(name).trim().toLowerCase();

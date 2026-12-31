import type { JobView, Store } from '../db/store.js';
import { str } from '../jobs/import.js';
import { isCancelled } from '../jobs/sheet.js';

/** What `legHolderId`/`matchFlight` need from the store to resolve a sheet name to an account. */
export type SheetNameLookup = Pick<Store, 'discordIdsForSheetName'>;

/**
 * Can this name be written in a schedule sheet? A Pilot cell starting "cancel" is how an airline cancels a flight, so a name that starts that
 * way would cancel the flights it is written against.
 */
export const usableSheetName = (name: string | null | undefined): name is string => !!name && name.trim() !== '' && !isCancelled(name);

/** The first of these names that can be written in a sheet, or "Pilot" when none can. */
export const sheetNameOf = (...names: Array<string | null | undefined>): string => names.find(usableSheetName) ?? 'Pilot';

/** Are these two the same name? Capital letters and spaces at the ends don't count. */
export const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A name as a key: the same for names that are the same by `sameName`. */
export const nameKey = (name: string): string => name.trim().toLowerCase();

/** Who is asking: enough of a Discord account to know what they may be called in a sheet. */
export interface PilotPerson {
  id: string;
  username: string;
  globalName?: string | null;
}

/**
 * The names this person may be written as in an airline's sheet: the one they gave the bot (or, if they gave none, Discord's
 * names for them), and any name the bot has written into a sheet for them before.
 */
export function sheetNamesFor(store: Store, user: PilotPerson): string[] {
  const given = store.getPilotName(user.id);
  const all = [given, ...(given ? [] : [str(user.globalName ?? '', 40), str(user.username, 40)]), ...store.listSheetNamesByUser(user.id)];
  const out: string[] = [];
  for (const n of all) if (n && !out.some((o) => sameName(o, n))) out.push(n);
  return out;
}

/**
 * Who to DM about this leg: whoever actually holds it in Discord, or - when nobody does - whoever the airline's own sheet names
 * for it, provided that name is unambiguously one Discord account's (`Store.discordIdsForSheetName`: what they told the bot
 * themselves on My details, or a past reservation's own sheet name). Null, never a guess, when the sheet name matches more than
 * one account or none at all: mandatory safety DMs (departureWarnings.ts, flightAdvisor.ts, airframeMonitor.ts) are only sent to
 * someone the bot is sure of, and `liveTracker.ts` follows the same resolution so their live status can be found at all.
 */
export function legHolderId(store: SheetNameLookup, leg: Pick<JobView['legs'][number], 'holder' | 'sheetHolder'>): string | null {
  if (leg.holder) return leg.holder.discordId;
  if (!leg.sheetHolder) return null;
  const ids = store.discordIdsForSheetName(leg.sheetHolder);
  return ids.length === 1 ? (ids[0] as string) : null;
}

/**
 * Is the flight named, in the airline's sheet, for one of these names, with nobody holding it in Discord? Every leg must be
 * named for one of them and none held: a flight that is half taken, or named for someone else on one leg, is not theirs to
 * take. Returns the names the sheet has on its legs, in leg order, or null if the flight does not qualify.
 */
export function namedForOneOf(view: JobView, names: string[]): string[] | null {
  if (names.length === 0 || view.legs.length === 0) return null;
  const sheet: string[] = [];
  for (const leg of view.legs) {
    if (leg.holder !== null || leg.sheetHolder === null || !names.some((n) => sameName(n, leg.sheetHolder as string))) return null;
    sheet.push(leg.sheetHolder);
  }
  return sheet;
}

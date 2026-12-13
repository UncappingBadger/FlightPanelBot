import type { JobView, Panel, Store } from '../db/store.js';
import { str } from '../jobs/import.js';
import { isCancelled } from '../jobs/sheet.js';
import { nameKey, sameName, withFshubId } from './pilotLabel.js';

/** The name comparisons ignore a FsHub ID after the name (see `pilotLabel.ts`). */
export { nameKey, sameName };

/**
 * Can this name be written in a schedule sheet? A Pilot cell starting "cancel" is how an airline cancels a flight, so a name that starts that
 * way would cancel the flights it is written against.
 */
export const usableSheetName = (name: string | null | undefined): name is string => !!name && name.trim() !== '' && !isCancelled(name);

/** The first of these names that can be written in a sheet, or "Pilot" when none can. */
export const sheetNameOf = (...names: Array<string | null | undefined>): string => names.find(usableSheetName) ?? 'Pilot';

/* ------------------------------------------------------------------ the FsHub ID in the schedule */

const idKey = (panelId: number) => `sheet.pilotid.${panelId}`;

/** Does this panel's sheet get a pilot's FsHub ID after their name (`Alex Smith (FSHub 32411)`)? On unless a manager switched it off. */
export const sheetIdOn = (store: Pick<Store, 'getKv'>, panelId: number): boolean => store.getKv(idKey(panelId)) !== 'off';

export function setSheetIdOn(store: Pick<Store, 'setKv' | 'deleteKv'>, panelId: number, on: boolean): void {
  if (on) store.deleteKv(idKey(panelId));
  else store.setKv(idKey(panelId), 'off');
}

/**
 * What to write in this panel's sheet for a pilot called `plain`: the name, and their FsHub ID after it where the panel does that and the bot
 * has the ID. What is written is what the bot remembers having written (and later looks for to take it off again).
 */
export function sheetLabel(store: Pick<Store, 'getKv' | 'getPilotId'>, panel: Pick<Panel, 'id'>, discordId: string, plain: string): string {
  return sheetIdOn(store, panel.id) ? withFshubId(plain, store.getPilotId(discordId)) : plain;
}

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

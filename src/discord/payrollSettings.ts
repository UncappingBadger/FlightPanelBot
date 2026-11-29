import type { Panel, PayrollSettings } from '../db/store.js';
import { parseSheetUrl, sheetRefOf } from '../jobs/sheet.js';
import { cleanAccount, isAccount } from '../services/payroll.js';
import { UserError } from './errors.js';

/** Checking what somebody typed about how pilots are paid. Nothing here saves or pays anything. */

const DAY = 86_400_000;

/** `2026-11-19` as midnight Zulu, or null for anything that is not a real date written that way. */
export function parseDay(text: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const back = new Date(t);
  return back.getUTCFullYear() === Number(m[1]) && back.getUTCMonth() === Number(m[2]) - 1 && back.getUTCDate() === Number(m[3]) ? t : null;
}

/** `12:00` (Zulu) as minutes after midnight, or null. */
export function parseTimeOfDay(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** What was typed; null leaves that setting as it is. */
export interface PayrollInput {
  enabled: 'on' | 'off' | null;
  source: string | null;
  pilotInfo: string | null;
  startFrom: string | null;
  at: string | null;
}

/** The change to save. Everything is checked before anything is saved, so a mistake in one saves none of it. */
export function planPayrollSettings(panel: Panel, settings: PayrollSettings | null, input: PayrollInput, now: number): Partial<Omit<PayrollSettings, 'panelId'>> {
  const patch: Partial<Omit<PayrollSettings, 'panelId'>> = {};
  if (input.source !== null) {
    const account = cleanAccount(input.source);
    if (!isAccount(account)) throw new UserError("That isn't an account number. It looks like `9954-0000123`.");
    patch.sourceAccount = account;
  }
  if (input.pilotInfo !== null) {
    const ref = parseSheetUrl(input.pilotInfo);
    if (!ref) throw new UserError("That isn't a Google Sheets link. Open the Pilot Info tab and copy the link from the address bar.");
    if (!ref.gid) throw new UserError('That link does not say which tab. Open the Pilot Info tab in Google Sheets and copy the link from the address bar: it ends with `#gid=` and a number.');
    const own = sheetRefOf(panel);
    if (own && own.id === ref.id && (own.gid ?? '0') === ref.gid) throw new UserError("That is the schedule's own tab. I need the link of the Pilot Info tab.");
    patch.infoSheetId = ref.id;
    patch.infoGid = ref.gid;
  }
  if (input.startFrom !== null) {
    const day = parseDay(input.startFrom);
    if (day === null) throw new UserError('Write the first day to pay as year-month-day, like `2026-11-19`.');
    patch.startDay = day;
  }
  if (input.at !== null) {
    const minute = parseTimeOfDay(input.at);
    if (minute === null) throw new UserError('Write the time of day (Zulu) like `12:00`.');
    patch.runAtMinute = minute;
  }
  if (input.enabled !== null) {
    patch.enabled = input.enabled === 'on';
    if (input.enabled === 'on') {
      const missing = [
        ...((patch.sourceAccount ?? settings?.sourceAccount) ? [] : ['the account the pay comes from']),
        ...((patch.infoSheetId ?? settings?.infoSheetId) && (patch.infoGid ?? settings?.infoGid) ? [] : ['the link of the Pilot Info tab']),
      ];
      if (missing.length > 0) throw new UserError(`Before switching it on, set ${missing.join(' and ')}.`);
      if (!sheetRefOf(panel)) throw new UserError("This panel doesn't read a Google Sheet, so there is no schedule to pay from.");
      // Nothing from before the day it is switched on is ever offered, unless somebody says to start earlier.
      if (patch.startDay === undefined && (settings?.startDay ?? null) === null) patch.startDay = Math.floor(now / DAY) * DAY;
    }
  }
  return patch;
}

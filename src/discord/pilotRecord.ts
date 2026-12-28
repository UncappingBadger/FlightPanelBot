import type { Panel, Store } from '../db/store.js';
import type { SheetRef } from '../jobs/sheet.js';
import { NO_PILOT_INFO_COLUMNS } from '../services/payroll.js';
import { planPilotInfo, type PilotInfoClaims, type PilotInfoRefusal, type PilotInfoSavedRow } from '../services/pilotInfo.js';
import { nameKey, sameName, sheetNameOf } from '../services/pilotNames.js';
import { worthRetrying } from '../services/sheetRetries.js';
import { WriteBackError } from '../services/writeback.js';
import { aside, plainText, truncate } from '../util/format.js';
import { str } from '../jobs/import.js';
import type { BotContext } from './context.js';

/** A pilot's details as the airline keeps them: the name in its schedule, and their row on its Pilot Info tab. */

/* ------------------------------------------------------------------ the name in the schedule */

/** What changing a name did to the flights already written in sheets. */
export interface NameChange {
  moved: number;
  /** Could not be changed yet; tried again in a few minutes. */
  later: number;
  /** Could not be changed. */
  failed: number;
}

/** Call this pilot `name` in airline sheets from now on, and change it (and the FsHub ID beside it) where the bot has already written their name. */
export async function applyPilotName(ctx: BotContext, discordId: string, name: string): Promise<NameChange> {
  ctx.store.setPilotName(discordId, name, ctx.now());
  return relabel(ctx, discordId, name);
}

/** The pilot's FsHub ID has changed: change it in the ID cells beside the names the bot has already written for them (where the sheet has such columns). */
export function applyPilotId(ctx: BotContext, discordId: string): Promise<NameChange> {
  return relabel(ctx, discordId, null);
}

/**
 * Make the cells the bot wrote for a pilot say what they should now. With a `name`, the flights written under another name are given it; without
 * one it is only the FsHub ID that changes, beside the names as they are.
 */
async function relabel(ctx: BotContext, discordId: string, name: string | null): Promise<NameChange> {
  const id = ctx.store.getPilotId(discordId);
  const done: NameChange = { moved: 0, later: 0, failed: 0 };
  for (const r of ctx.store.listSheetReservationsByUser(discordId)) {
    const panel = ctx.store.getPanel(r.panelId);
    const to = name ?? r.sheetName;
    if ((name !== null && sameName(r.sheetName, name)) || !panel || !ctx.writeback?.enabledFor(panel)) continue;
    try {
      if (await ctx.writeback.rename(panel, r.sourceKey, r.sheetName, to, id)) {
        ctx.store.setReservationSheetName(r.jobId, r.legNo, to);
        // The flight shows the new name now, not only after the next read: given back before then, it must not stay "taken" under the old one.
        ctx.jobs.sheetNameReplaced(r.jobId, r.sheetName, to);
        done.moved++;
      }
    } catch (e) {
      ctx.log.warn(`Could not rename ${r.sheetName} in the sheet: ${e instanceof Error ? e.message : e}`);
      if (ctx.sheetRetries && worthRetrying(e)) {
        done.later++;
        ctx.sheetRetries.later({ panelId: r.panelId, kind: 'rename', jobId: r.jobId, discordId, sourceKey: r.sourceKey, code: ctx.store.getJob(r.jobId)?.code ?? r.sourceKey, name: to, oldName: r.sheetName });
      } else done.failed++;
    }
  }
  // The same for the flights they stand by as backup for, where their name is in the Backup Pilot cell.
  for (const b of ctx.store.listSheetBackupsByUser(discordId)) {
    const panel = ctx.store.getPanel(b.panelId);
    const to = name ?? b.sheetName;
    if ((name !== null && sameName(b.sheetName, name)) || !panel || !ctx.writeback?.enabledFor(panel)) continue;
    try {
      if (await ctx.writeback.renameBackup(panel, b.sourceKey, b.sheetName, to, id)) {
        ctx.store.setBackupSheetName(b.jobId, discordId, to);
        done.moved++;
      }
    } catch (e) {
      ctx.log.warn(`Could not rename ${b.sheetName} as a backup in the sheet: ${e instanceof Error ? e.message : e}`);
      if (ctx.sheetRetries && worthRetrying(e)) {
        done.later++;
        ctx.sheetRetries.later({ panelId: b.panelId, kind: 'rename-backup', jobId: b.jobId, discordId, sourceKey: b.sourceKey, code: ctx.store.getJob(b.jobId)?.code ?? b.sourceKey, name: to, oldName: b.sheetName });
      } else done.failed++;
    }
  }
  return done;
}

/* ------------------------------------------------------------------ the Pilot Info tab */

/** What the bot last saved on the Pilot Info tab for a pilot. */
export interface SavedPilotInfo extends PilotInfoSavedRow {
  account: string;
}

const RECORD = 'pilot.info.';
const recordKey = (panelId: number, discordId: string) => `${RECORD}${panelId}.${discordId}`;

function parseRecord(raw: string | null): SavedPilotInfo | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as SavedPilotInfo;
    return Number.isSafeInteger(r.row) && typeof r.name === 'string' && typeof r.account === 'string' ? r : null;
  } catch {
    return null;
  }
}

export const savedPilotInfo = (store: Store, panelId: number, discordId: string): SavedPilotInfo | null => parseRecord(store.getKv(recordKey(panelId, discordId)));

/** Where this panel's Pilot Info tab is: the one named in the pay settings, else a tab called that in the schedule's own sheet. Null: none the bot writes to. */
async function pilotInfoRef(ctx: BotContext, panel: Panel): Promise<SheetRef | null> {
  if (!ctx.writeback?.enabledFor(panel)) return null;
  const set = ctx.store.getPayrollSettings(panel.id);
  if (set?.infoSheetId && set.infoGid) return { id: set.infoSheetId, gid: set.infoGid };
  return ctx.writeback.pilotInfoTab(panel);
}

function claimsAgainst(ctx: BotContext, panel: Panel, discordId: string): PilotInfoClaims {
  const own = recordKey(panel.id, discordId);
  return {
    fshubIds: new Set(ctx.store.listPilotIds().filter((p) => p.discordId !== discordId).map((p) => p.fshubId)),
    names: new Set(ctx.store.listPilotNames().filter((p) => p.discordId !== discordId).map((p) => nameKey(p.name))),
    rows: ctx.store
      .listKvStartingWith(`${RECORD}${panel.id}.`)
      .filter((kv) => kv.key !== own)
      .flatMap((kv) => parseRecord(kv.value) ?? []),
  };
}

export type PilotInfoOutcome =
  | { status: 'saved'; account: string }
  /** The bot writes to no Pilot Info tab for this panel. */
  | { status: 'no-tab' }
  /** The row may be somebody else's: nothing was written. `told` says whether anybody could be asked to look. */
  | { status: 'refused'; why: PilotInfoRefusal; told: boolean }
  /** The sheet could not be read or written. */
  | { status: 'failed'; why: string };

/** Why a row was left alone, as the pilot and a manager are both told it. */
export const REFUSAL_TEXT: Record<PilotInfoRefusal, string> = {
  taken: 'the row that matches belongs to another pilot',
  claimed: 'another Discord member already uses that name or FsHub ID with me',
  'other-id': 'the row with that name has a different FsHub ID',
  duplicate: 'that name or FsHub ID is on another row as well',
};

/** A name or account from outside, safe inside a code span. */
const code = (text: string) => `\`${truncate(text, 40).replace(/`/g, "'")}\``;

async function tell(ctx: BotContext, panel: Panel, text: string): Promise<boolean> {
  if (!ctx.tellPayers) return false;
  try {
    return await ctx.tellPayers(panel, text);
  } catch (e) {
    ctx.log.warn(`Could not tell anybody about pilot details of ${panel.airlineName}`, e);
    return false;
  }
}

export interface PilotInfoRequest {
  /** Null: leave the account as it is. */
  account: string | null;
  /** The pilot changed the account, rather than sending back what they were shown. */
  accountChanged: boolean;
  /** Names they were known by until just now, which their row may still carry. */
  formerNames: string[];
}

/** The Discord account asking: enough to name them where they have given the bot no name. */
export interface RecordPerson {
  id: string;
  username: string;
  globalName?: string | null;
}

/**
 * Write a pilot's name, FsHub ID and (when asked) bank account on the panel's Pilot Info tab, and tell the people who pay about an account that
 * was written, or a row that was left alone for them to look at.
 */
export async function savePilotInfo(ctx: BotContext, panel: Panel, user: RecordPerson, request: PilotInfoRequest): Promise<PilotInfoOutcome> {
  const name = sheetNameOf(ctx.store.getPilotName(user.id), str(user.globalName ?? user.username, 40), user.username);
  const fshubId = ctx.store.getPilotId(user.id);
  const mine = savedPilotInfo(ctx.store, panel.id, user.id);
  const who = `<@${user.id}>`;
  const airline = plainText(truncate(panel.airlineName, 60));
  try {
    const ref = await pilotInfoRef(ctx, panel);
    if (!ref) return { status: 'no-tab' };
    const plan = await ctx.writeback!.writePilotInfo(panel, ref, (values) =>
      planPilotInfo(
        values,
        { name, formerNames: [...request.formerNames, ...(mine ? [mine.name] : [])], fshubId, account: request.account, accountChanged: request.accountChanged },
        mine,
        claimsAgainst(ctx, panel, user.id),
      ),
    );
    if (plan.kind === 'no-columns') return { status: 'failed', why: NO_PILOT_INFO_COLUMNS };

    const refusedKey = `pilot.refused.${panel.id}.${user.id}`;
    if (plan.kind === 'refused') {
      // Said once for the same thing, however often the pilot presses Save again.
      const what = JSON.stringify([plan.why, plan.row, name, fshubId, request.account]);
      let told = ctx.store.getKv(refusedKey) === what;
      if (!told) {
        told = await tell(
          ctx,
          panel,
          `⚠️ **Pilot details not saved** · ${airline}\n${who} gave me the name **${plainText(truncate(name, 40))}**${fshubId === null ? '' : `, FsHub ID **${fshubId}**`}${request.account ? `, pay account ${code(request.account)}` : ''}, but ${REFUSAL_TEXT[plan.why]}${plan.row === null ? '' : ` (row ${plan.row} of the Pilot Info tab)`}. I wrote nothing. Please check the tab and put their details in by hand.`,
        );
        if (told) ctx.store.setKv(refusedKey, what);
      }
      return { status: 'refused', why: plan.why, told };
    }

    ctx.store.deleteKv(refusedKey);
    ctx.store.setKv(recordKey(panel.id, user.id), JSON.stringify({ row: plan.row, name, fshubId: fshubId ?? mine?.fshubId ?? null, account: plan.account } satisfies SavedPilotInfo));
    if (plan.accountWritten) {
      const before = plan.accountWritten.from;
      await tell(
        ctx,
        panel,
        [
          `🏦 **Pay account changed on the Pilot Info tab** · ${airline}`,
          `${who} (${plainText(truncate(name, 40))}) ${plan.added ? `added themselves on row ${plan.row}` : `changed row ${plan.row}`}: the pay account is now ${code(plan.account)}${before ? ` (it was ${code(before)})` : ''}.`,
          ...(plan.byNameOnly ? ['⚠️ That row had no FsHub ID, so I matched it by name only: please check it is them.'] : []),
          "If that isn't right, correct the tab before the next pay run.",
        ].join('\n'),
      );
    }
    return { status: 'saved', account: plan.account };
  } catch (e) {
    if (!(e instanceof WriteBackError)) throw e;
    ctx.log.warn(`Could not write pilot details for ${panel.airlineName}: ${e.message}`);
    return { status: 'failed', why: aside(e.message) };
  }
}

/**
 * After a name or FsHub ID is changed some other way than the My details form (`name …`, `fshub …`, a manager's correction): put it on the Pilot
 * Info tab of every panel that has a row of this pilot's from before, and of `also` (the panel a conversation is about), but never `except` (a
 * panel whose own row the caller is writing itself, so this is not to write it a second time). Accounts are not touched. What came of it is
 * said only where something went wrong.
 */
export async function syncPilotInfo(ctx: BotContext, user: RecordPerson, also: number | null = null, formerNames: string[] = [], except: number | null = null): Promise<string[]> {
  const ids = new Set(
    ctx.store
      .listKvStartingWith(RECORD)
      .map((kv) => kv.key.slice(RECORD.length).split('.'))
      .filter(([, who]) => who === user.id)
      .map(([panelId]) => Number(panelId)),
  );
  if (also !== null) ids.add(also);
  if (except !== null) ids.delete(except);
  const lines: string[] = [];
  for (const id of ids) {
    const panel = ctx.store.getPanel(id);
    if (!panel) continue;
    const outcome = await savePilotInfo(ctx, panel, user, { account: null, accountChanged: false, formerNames });
    const airline = plainText(truncate(panel.airlineName, 60));
    if (outcome.status === 'refused') lines.push(`⚠️ I haven't changed the Pilot Info tab of ${airline}: ${REFUSAL_TEXT[outcome.why]}. ${outcome.told ? 'I have asked a manager to look.' : 'Please ask a manager to look.'}`);
    if (outcome.status === 'failed') lines.push(`⚠️ I couldn't update the Pilot Info tab of ${airline} (${outcome.why}). Saving **My details** on its panel tries again.`);
  }
  return lines;
}

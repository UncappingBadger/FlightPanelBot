import type { JobView, Panel } from '../db/store.js';
import { recordCancel } from '../services/cancellations.js';
import { JobError } from '../services/jobs.js';
import { WriteBackError } from '../services/writeback.js';
import { appNow } from '../util/clock.js';
import { plainText, routeText, truncate } from '../util/format.js';
import type { BotContext } from './context.js';
import { UserError } from './errors.js';

/**
 * A manager cancelling a flight (the Cancel flight task). Whoever holds it is taken off and told, the backup's spot ends, and the airline's sheet gets what an
 * airline writes for a flight it will not fly: CANCELLED in the Pilot cell, in place of any name, and the Flight Completed box ticked. That is also what
 * makes the cancellation stick: the panel follows the sheet, so a flight cancelled only on the panel would open again the next time the sheet is read.
 */

/** What a manager is shown before it is done, one line each (the ask screen puts them under its heading). */
export function cancelSummary(ctx: BotContext, panel: Panel, view: JobView, reason: string): string[] {
  const code = view.job.code;
  const lines = [`Cancel **${code}** (${routeText(view.legs)})?`, `Reason: **${plainText(reason)}**. It goes in the airline's next Operations Update.`];
  const holders = [...new Set(view.legs.flatMap((l) => (l.holder ? [l.holder.discordId] : [])))];
  if (holders.length > 0) lines.push(`${holders.map((h) => `<@${h}>`).join(', ')} ${holders.length === 1 ? 'holds' : 'hold'} it. They are taken off it and told in a private message that management cancelled it and to contact them for further details.`);
  else lines.push('Nobody has reserved it.');
  // A name in the sheet that nobody reserved here: it is replaced too, but the bot has no one to message.
  const sheetNames = [...new Set(view.legs.flatMap((l) => (!l.holder && l.sheetHolder ? [l.sheetHolder.trim()] : [])).filter(Boolean))];
  if (sheetNames.length > 0) lines.push(`The sheet names ${sheetNames.map((n) => `**${plainText(truncate(n, 40))}**`).join(', ')} for it. That is replaced by CANCELLED, and I can't message them: tell them yourself.`);
  if (view.backup) lines.push(`<@${view.backup.discordId}> is down as its backup. That spot ends and they are told.`);
  if (panel.sheetId === null) {
    lines.push('This airline has no sheet, so only the panel changes. Importing the flight list again would open the flight again unless it is left out of the file.');
  } else if (ctx.writeback?.enabledFor(panel)) {
    lines.push("In the airline's sheet its Pilot cell becomes **CANCELLED** and the Flight Completed box is ticked, and it is closed on the panel.");
  }
  return lines;
}

/** Why this flight can't be cancelled from here, or null. A panel with a sheet needs the bot to be able to write to it. */
export function cancelProblem(ctx: BotContext, panel: Panel): string | null {
  if (panel.sheetId === null || ctx.writeback?.enabledFor(panel)) return null;
  return "I can't write to this airline's sheet, so I can't cancel a flight from here: the panel follows the sheet, and the flight would open again the next time it is read. Write **CANCELLED** in the flight's Pilot cell yourself and tick its Flight Completed box. I'll close the flight, take the pilot off it and tell them.";
}

/** The flight a manager typed, as an open flight of the panel; UserError, in words, when it is none or could be several. */
export function flightTyped(ctx: BotContext, panel: Panel, typed: string): JobView {
  const text = typed.trim();
  if (!text) throw new UserError("Type the flight's ID, as it is on the panel.");
  const several = ctx.jobs.datedChoices(panel, text);
  if (several.length > 0) throw new UserError(`${plainText(truncate(text.toUpperCase(), 30))} is flown on more than one day: ${several.map((v) => v.job.code).join(', ')}. Type the one you mean, with its day.`);
  const view = ctx.jobs.findByCode(panel, text);
  if (!view) throw new UserError(`I can't find an open flight with the ID “${plainText(truncate(text, 30))}” on this panel.`);
  return view;
}

/**
 * Cancel the flight. Returns what to tell the manager (a refusal starts with ⚠️); nothing is changed when it refuses. The sheet is written first, as
 * every other change to a flight is: a flight the sheet won't take is not cancelled. The pilots are told by the notifier, from the notices this makes.
 */
export async function cancelFlightByManager(ctx: BotContext, panelIn: Panel, jobId: number, manager: { id: string }, reason: string): Promise<string> {
  const panel = ctx.store.getPanel(panelIn.id) ?? panelIn;
  const view = ctx.store.getJobView(jobId);
  if (!view || view.job.panelId !== panel.id || view.job.status !== 'open' || view.job.completedAt !== null) return '⚠️ That flight is no longer open, so nothing was changed.';
  const code = view.job.code;
  const problem = cancelProblem(ctx, panel);
  if (problem) return `⚠️ ${problem}`;

  let marked = false;
  if (panel.sheetId !== null) {
    const named = view.legs.map((l) => l.sheetHolder ?? l.holder?.sheetName ?? '').find((n) => n.trim() !== '');
    try {
      await ctx.writeback!.cancelFlight(panel, view.job.sourceKey, named ? { pilot: named } : {});
      marked = true;
    } catch (e) {
      if (!(e instanceof WriteBackError)) throw e;
      ctx.log.warn(`Could not cancel ${code} in the sheet: ${e.message}`);
      return `⚠️ **${code}** isn't cancelled: ${e.message}`;
    }
  }

  // Read again, right before the cancel itself (not the `view` from the top of this function): the sheet write just awaited can take a
  // moment, and whether there is still a backup to tell can have changed in that time (its own pilot giving it up, say).
  const backup = ctx.store.getJobView(jobId)?.backup ?? null;
  let told: string[];
  try {
    told = ctx.jobs.cancelByManager(panel, jobId, reason).map((n) => n.discordId);
  } catch (e) {
    if (!(e instanceof JobError)) throw e;
    // The sheet was marked, and a read of it got in before this: the panel already shows it cancelled, and whoever held it was told by that read.
    if (marked) {
      // That read noted the cancellation with no reason: the manager's goes in.
      recordCancel(ctx.store, panel.id, jobId, appNow(), reason);
      return `✅ **${code}** is marked CANCELLED in the airline's sheet. The panel had already picked that up, and any pilot on it has been told.`;
    }
    return `⚠️ **${code}**: ${e.message}`;
  }
  ctx.log.info(`${code} cancelled by manager ${manager.id}: ${told.length} pilot(s) taken off${marked ? ', marked CANCELLED in the sheet' : ''}; reason: ${reason}`);

  return [
    `✅ **${code}** (${routeText(view.legs)}) is cancelled. Reason noted: ${plainText(reason)}.`,
    told.length > 0 ? `${told.map((t) => `<@${t}>`).join(', ')} ${told.length === 1 ? 'was' : 'were'} taken off it and told in a private message.` : 'Nobody had reserved it.',
    backup ? `<@${backup.discordId}> was its backup and has been told.` : null,
    marked ? "The airline's sheet shows CANCELLED against it, with the Flight Completed box ticked." : 'The airline has no sheet, so only the panel changed.',
  ]
    .filter(Boolean)
    .join(' ');
}

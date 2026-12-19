import type { Client } from 'discord.js';
import type { JobView, Panel } from '../db/store.js';
import { MAX_DIVERT_FLIGHTS } from '../services/divert.js';
import { COMPLETE_AFTER_DEADLINE_MS, JobError } from '../services/jobs.js';
import { sheetNameOf } from '../services/pilotNames.js';
import { WriteBackError } from '../services/writeback.js';
import { plainText, routeText, truncate } from '../util/format.js';
import type { BotContext } from './context.js';
import { UserError } from './errors.js';
import { noPings } from './ui.js';

/**
 * A manager completing a flight as a diversion, for what FsHub did not show as one connected flight (see `services/divert.ts`: a flight it never
 * recorded, landings too far apart, another type of aircraft). The manager's word stands in for FsHub's record: the pilot has to hold the flight, and
 * it has to have started, but nothing is checked against FsHub. The manager says which airport it diverted to; that is kept and shown on the card.
 * The airline's sheet is ticked first where the bot writes to it, as every other completion does; the pilot is always told.
 */

/** The holder of every leg of a flight, or null when it is open, shared, or only named in the sheet. */
function soleHolder(view: JobView): string | null {
  const first = view.legs[0]?.holder?.discordId;
  if (!first) return null;
  return view.legs.every((l) => l.holder?.discordId === first) ? first : null;
}

/** Flights a manager can complete this way: held by one pilot on every leg, started, not completed, and still open or only just past their deadline. Soonest deadline first. */
export function divertable(ctx: BotContext, panelId: number): JobView[] {
  const now = ctx.now();
  return ctx.store
    .listAllHeldJobViews(panelId, now - COMPLETE_AFTER_DEADLINE_MS)
    .filter((v) => (v.job.availableFrom === null || v.job.availableFrom <= now) && soleHolder(v) !== null);
}

/**
 * The airports a manager typed: one or two four-letter ICAO codes, separated by spaces, commas or slashes (a flight is at most three FsHub flights, so
 * at most two stops between). Refused, in words, when it is anything else. `last` is where the flight was to end: that is not a diversion.
 */
export function parseDivertAirports(text: string, last: string): string[] {
  const codes = [...new Set(text.toUpperCase().split(/[\s,;/+]+/).filter(Boolean))];
  if (codes.length === 0) throw new UserError('Say which airport it diverted to, as its four-letter ICAO code, such as RJTT.');
  for (const code of codes) {
    if (!/^[A-Z0-9]{4}$/.test(code)) throw new UserError(`“${plainText(truncate(code, 12))}” isn't an airport code. Use the four-letter ICAO code, such as RJTT.`);
  }
  if (codes.length > MAX_DIVERT_FLIGHTS - 1) throw new UserError(`A flight is joined up from at most ${MAX_DIVERT_FLIGHTS} flights, so it can have diverted to at most ${MAX_DIVERT_FLIGHTS - 1} airports.`);
  if (codes.includes(last.toUpperCase())) throw new UserError(`${last.toUpperCase()} is where the flight was to end, so it isn't an airport it diverted to.`);
  return codes;
}

/** What the pilot is sent. */
export const divertedMessage = (view: JobView, panel: Panel, airports: string[], manager: string): string =>
  `✅ A manager (<@${manager}>) marked your flight **${view.job.code}** (${routeText(view.legs)}) with **${plainText(truncate(panel.airlineName, 60))}** as completed: it diverted via **${airports.join(', ')}**. FsHub did not show it as one flight, so they took it from you. There is nothing more for you to do. If that isn't right, tell your managers.`;

/**
 * Complete the flight for the pilot who holds it, as one that diverted via `airports`. Returns what to tell the manager (a refusal starts with ⚠️);
 * nothing is changed when it refuses. The pilot is sent a private message either way it succeeds, and that is never switched off: it is about their record.
 */
export async function completeAsDiversion(ctx: BotContext, panelIn: Panel, jobId: number, airports: string[], manager: { id: string; client: Client }): Promise<string> {
  const panel = ctx.store.getPanel(panelIn.id) ?? panelIn;
  const view = ctx.store.getJobView(jobId);
  if (!view || view.job.panelId !== panel.id || !divertable(ctx, panel.id).some((v) => v.job.id === jobId)) return '⚠️ That flight is no longer one that can be completed this way, so nothing was changed.';
  const code = view.job.code;
  const holder = view.legs[0]?.holder;
  if (!holder) return `⚠️ **${code}** has no pilot, so nothing was changed.`;
  const last = view.legs.at(-1)?.arr ?? '';
  if (airports.includes(last.toUpperCase())) return `⚠️ ${last.toUpperCase()} is where **${code}** was to end, so it isn't an airport it diverted to. Nothing was changed.`;

  // The airline's sheet first, where the bot writes to it: a flight the sheet won't accept is not completed. A sheet row is one leg.
  let ticked = false;
  const writes = Boolean(ctx.writeback?.enabledFor(panel)) && view.legs.length === 1;
  if (writes) {
    try {
      await ctx.writeback!.complete(panel, view.job.sourceKey, holder.sheetName ?? sheetNameOf(ctx.store.getPilotName(holder.discordId), holder.username), ctx.store.getPilotId(holder.discordId));
      ticked = true;
    } catch (e) {
      if (!(e instanceof WriteBackError)) throw e;
      ctx.log.warn(`Could not complete ${code} as a diversion in the sheet: ${e.message}`);
      return `⚠️ **${code}** isn't completed: ${e.message}`;
    }
  }
  try {
    ctx.jobs.completeDiverted(jobId, airports);
  } catch (e) {
    if (!(e instanceof JobError)) throw e;
    return `⚠️ **${code}**: ${e.message}${ticked ? " The airline's sheet was ticked, so untick it there if it should not be." : ''}`;
  }
  ctx.log.info(`${code} completed for ${holder.discordId} by manager ${manager.id} as a diversion via ${airports.join(' ')}`);

  let told = true;
  try {
    const user = await manager.client.users.fetch(holder.discordId);
    await user.send({ content: divertedMessage(view, panel, airports, manager.id), allowedMentions: noPings });
  } catch (e) {
    told = false;
    ctx.log.debug(`Could not tell ${holder.discordId} that ${code} was completed as a diversion`, e);
  }
  return [
    `✅ **${code}** (${routeText(view.legs)}) is completed for <@${holder.discordId}> as a flight that diverted via **${airports.join(', ')}**.`,
    ticked ? "It is ticked in the airline's sheet too." : panel.sheetId ? `The airline's sheet was not changed (${view.legs.length > 1 ? 'a flight with several legs is not ticked there' : "I can't write to it"}), so tick it there if it needs it.` : '',
    told ? 'They have been told in a private message.' : "I couldn't send them a private message, so they haven't been told.",
  ]
    .filter(Boolean)
    .join(' ');
}

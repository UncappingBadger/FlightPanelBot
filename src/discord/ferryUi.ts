/**
 * The Discord side of ferry flights: the `ferry` conversation in a direct message, the `add ferry` conversation a manager has to put a ferry flight on the
 * tab for any pilot to take, the approval a manager is asked for (in the channel ticked for "Approve ferry flights", or to the server's owner in a direct
 * message), and its Approve and Deny buttons. The rules are in services/ferry.ts. Times said to people are Discord timestamps, which each reader sees in
 * their own timezone, in full (`Tuesday, 1 December 2026 22:00`).
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, PermissionFlagsBits, TextInputBuilder, TextInputStyle, type ButtonInteraction, type Client, type Message, type ModalSubmitInteraction } from 'discord.js';
import type { Ferry, Panel } from '../db/store.js';
import { FERRY_HOURS, FERRY_MAX_DAYS, FERRY_MAX_MS, FERRY_WINDOW_MS, FerryError, ferryAircraftText, ferryRoute, type FerryAircraft, type FerryService, type OpenFerry } from '../services/ferry.js';
import { pilotPay } from '../services/pilotPay.js';
import { trustedFshubId } from '../services/autoComplete.js';
import { askAgain } from './pilotCheck.js';
import { sheetNameOf } from '../services/pilotNames.js';
import { normalizeAircraft } from '../services/safetyPay.js';
import { appNow } from '../util/clock.js';
import { plainText, truncate } from '../util/format.js';
import { str } from '../jobs/import.js';
import { bookingAccess } from './access.js';
import type { BotContext, ComponentHandler, ComponentInteraction } from './context.js';
import { mayDo, rolesFor, standingOfInteraction, type Standing } from './roleAccess.js';
import { actionNotice } from './acknowledge.js';
import { rememberNotice } from './managerNotices.js';
import { noPings } from './ui.js';

/** `ferry`, `ferry cancel`, `ferry cancel EGLL-LSZH`. */
export const FERRY_REQUEST = /^\/?ferry(?:\s+(.*))?$/is;
/** A manager's `add ferry`. */
export const ADD_FERRY_REQUEST = /^\/?add\s+ferry(?:\s+flight)?\s*[?!.]*$/i;
/** How long a ferry conversation stays open. */
const DRAFT_MS = 10 * 60_000;
const MAX_TRIES = 3;
const CANCEL = new Set(['cancel', 'stop', 'quit', 'never mind', 'nevermind']);
const ICAO = /^[A-Z]{4}$/;
const TYPE = /^[A-Z][A-Z0-9]{1,3}$/;

/** Said to a pilot who reserves a ferry flight or asks for one. */
export const REVENUE_FIRST = '📌 **Revenue flights come first.** All revenue-generating flights must be completed as a priority before you complete a ferry flight.';
/** The most open ferry flights listed in one message. */
const MAX_OPEN_SHOWN = 15;

interface Draft {
  step: 'panel' | 'open' | 'dep' | 'arr' | 'aircraft' | 'tail' | 'until' | 'confirm';
  /** 'add': a manager adding a ferry flight for pilots to take (`add ferry`); otherwise a pilot asking for or taking one. */
  mode?: 'add';
  panels: number[];
  panelId?: number;
  dep?: string;
  arr?: string;
  aircraft?: string;
  /** The ferry flights a manager left open on the tab, as they were listed. */
  open?: OpenFerry[];
  /** The open ferry flight the pilot chose to fly (rather than asking for one of their own). */
  claim?: OpenFerry;
  choices?: FerryAircraft[];
  /** When adding: the tail number chosen (null: any, left to the pilot), and the time it has to be landed by. */
  tail?: string | null;
  until?: number;
  displayName: string | null;
  expiresAt: number;
  tries: number;
}

const money = (n: number) => `$${n.toLocaleString('en-US')}`;

/** `2026-12-03 18:00`: a time in UTC, as a manager is asked to write the time a ferry has to be landed by. */
export const utcText = (t: number): string => new Date(t).toISOString().slice(0, 16).replace('T', ' ');

const HOUR_MS = 3_600_000;

/** `48h`, `3d`, `2 days 6 hours`, `in 36 hours`: a length of time, in milliseconds. */
function parseLength(text: string): number | null {
  const m = /^(?:in\s+)?(\d+(?:\.\d+)?)\s*(d|days?|h|hrs?|hours?)(?:\s*(?:and\s+)?(\d+(?:\.\d+)?)\s*(h|hrs?|hours?))?$/i.exec(text.trim());
  if (!m) return null;
  const part = (n: string, unit: string) => Number(n) * (unit.toLowerCase().startsWith('d') ? 24 * HOUR_MS : HOUR_MS);
  return part(m[1]!, m[2]!) + (m[3] === undefined ? 0 : part(m[3], m[4]!));
}

/**
 * The time a manager gave to land a ferry by: a date and time in UTC (a date alone means the end of that day), or how long from now (`48h`, `3d`). Or why it
 * can't be used. The bot can't know a manager's timezone, so it is shown back to them in their own.
 */
export function parseDeadline(text: string, now: number): { at: number } | { error: string } {
  const shown = truncate(text.trim(), 30).replace(/`/g, "'");
  const example = utcText(now + FERRY_WINDOW_MS);
  const how = `Write a date and time in UTC (Zulu) like \`${example}\`, or how long from now like \`48h\` or \`3d\`.`;
  const length = parseLength(text);
  let at: number;
  if (length !== null) at = Math.ceil((now + length) / 60_000) * 60_000;
  else {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]+(\d{1,2}):(\d{2}))?\s*(?:z|utc|gmt)?$/i.exec(text.trim());
    if (!m) return { error: `I couldn't read \`${shown}\` as a time. ${how}` };
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const h = m[4] === undefined ? 23 : Number(m[4]);
    const mi = m[5] === undefined ? 59 : Number(m[5]);
    at = Date.UTC(y, mo - 1, d, h, mi);
    const back = new Date(at);
    if (h > 23 || mi > 59 || back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return { error: `\`${shown}\` is not a real date and time. ${how}` };
  }
  if (at <= now) return { error: `\`${shown}\` has already passed. Give a time ahead.` };
  if (at > now + FERRY_MAX_MS) return { error: `\`${shown}\` is more than ${FERRY_MAX_DAYS} days away. Give an earlier time.` };
  return { at };
}
const say = async (user: Message['author'], content: string) => void (await user.send({ content, allowedMentions: noPings }));

/** There is no FsHub ID to log a ferry with. It is asked for only of someone who has never given one. */
async function sayNoPilotId(ctx: BotContext, user: Message['author']): Promise<void> {
  const link = ctx.store.getPilotLink(user.id);
  if (link) {
    return say(user, `The airline's FsHub roster lists FsHub pilot **${link.fshubId}** as a different Discord account, so I can't use that ID for a ferry. If it is yours, ask a manager to correct the roster; if you gave me the wrong number, send \`fshub <your ID>\` with the right one.`);
  }
  const again = askAgain(ctx, user.id, 'dm');
  if (again) {
    await user.send({ content: `${again.content}\nThen send \`ferry\` again.`, components: again.components, allowedMentions: noPings });
    return;
  }
  return say(user, 'I need your FsHub pilot ID before you can log a ferry. Send `fshub 1234` (your own number), then `ferry` again.');
}

export class FerryDesk {
  private readonly drafts = new Map<string, Draft>();

  constructor(
    readonly service: FerryService,
    private readonly client: Client,
    private readonly now: () => number = appNow,
  ) {}

  /* ------------------------------------------------------------------ the conversation */

  hasDraft(discordId: string): boolean {
    const draft = this.drafts.get(discordId);
    if (draft && draft.expiresAt > this.now()) return true;
    this.drafts.delete(discordId);
    return false;
  }

  /** Keep a draft, having first swept out any that timed out without the person ever coming back to it (there is no other sweep of this map). */
  private remember(discordId: string, draft: Draft): void {
    const now = this.now();
    for (const [id, d] of this.drafts) if (d.expiresAt <= now) this.drafts.delete(id);
    this.drafts.set(discordId, draft);
  }

  /**
   * `add ferry`, from a manager: put a ferry flight on the airline's Ferry Flights tab for any pilot to take. The bot asks for the route, the aircraft and
   * the time it has to be landed by. It takes **Approve ferry flights** for the airline (the server owner and admins always may).
   */
  async addCommand(ctx: BotContext, message: Message): Promise<void> {
    const user = message.author;
    this.drafts.delete(user.id);
    ctx.store.deleteSession(user.id);
    // Each airline's standing (a Discord round-trip) and sheet lookup (a Google round-trip) is independent of every other
    // airline's, so every candidate panel is checked together rather than one at a time.
    const candidates = ctx.store.listAllPanels().filter((p) => this.service.unavailable(p) === null);
    const whos = await Promise.all(candidates.map((p) => this.standing(p, user.id)));
    const eligible = candidates.filter((p, i) => whos[i] && mayDo(ctx.store, p.guildId, whos[i] as Standing, 'ferry', p.id));
    const tabs = await Promise.allSettled(eligible.map((p) => this.service.ferryTab(p)));
    const mine: Panel[] = [];
    let problem = false;
    eligible.forEach((panel, i) => {
      const t = tabs[i] as PromiseSettledResult<string | null>;
      if (t.status === 'rejected') {
        problem = true;
        ctx.log.warn(`Could not look for the Ferry Flights tab of ${panel.airlineName}`, t.reason);
      } else if (t.value !== null) mine.push(panel);
    });
    if (mine.length === 0) {
      return say(user, problem ? "I couldn't read your airline's sheet just now. Try `add ferry` again in a minute." : "You can't add ferry flights for any airline here. It needs **Manage ferry flights** ticked for one of your roles (the server owner and admins can always), a **Ferry Flights** tab in the airline's sheet, and the bot writing to the sheet.");
    }
    const draft: Draft = { mode: 'add', step: 'dep', panels: mine.map((p) => p.id), displayName: null, expiresAt: this.now() + DRAFT_MS, tries: 0 };
    if (mine.length > 1) {
      draft.step = 'panel';
      this.remember(user.id, draft);
      return say(user, `Which airline is this ferry for? Reply with the number.\n${mine.map((p, i) => `**${i + 1}.** ${plainText(p.airlineName)}`).join('\n')}\nSay \`cancel\` to stop.`);
    }
    draft.panelId = mine[0]!.id;
    this.remember(user.id, draft);
    return say(user, `➕ **Add a ferry flight** for **${plainText(mine[0]!.airlineName)}**. It goes on the Ferry Flights tab as OPEN, and pilots who send \`ferry\` are offered it. What is the **departure airport**? Send its ICAO code, like \`EGLL\`. Say \`cancel\` to stop.`);
  }

  /**
   * A manager gives an open ferry (an OPEN row) to a pilot: it is theirs at once, as if they had taken it themselves, and they are told. It names the aircraft
   * the row gives (or, with only a tail number, that aircraft's type). Refused, in words, when the pilot has no FsHub ID the bot can use, or the row names no aircraft.
   */
  async assignOpen(ctx: BotContext, panel: Panel, open: OpenFerry, user: { id: string; username: string; globalName: string | null }, displayName: string | null): Promise<{ ferry: Ferry; told: boolean }> {
    const fshubId = trustedFshubId(ctx.store, user.id);
    if (fshubId === null) throw new FerryError(`<@${user.id}> has no FsHub pilot ID I can use. They can send me \`fshub 1234\` (their own number), or you can set it with **Correct a pilot's FsHub ID**.`);
    let pilotName = ctx.store.getPilotName(user.id);
    if (!pilotName) {
      pilotName = sheetNameOf(str(displayName, 40), str(user.globalName, 40), user.username);
      ctx.store.setPilotName(user.id, pilotName, this.now());
    }
    const named = open.tail ? await this.service.aircraftNamed(panel, open.tail) : null;
    const type = open.aircraft ? normalizeAircraft(open.aircraft) : (named?.type ?? null);
    if (type === null || !TYPE.test(type)) throw new FerryError('That ferry names no aircraft type. Put the type in its row on the sheet first.');
    let tail = open.tail;
    let serial = named?.serial ?? null;
    if (!tail) {
      const found = await this.service.aircraftAt(panel, type, open.dep);
      if (found && found.here.length === 1) {
        tail = found.here[0]!.tail;
        serial = found.here[0]!.serial;
      }
    }
    const ferry = await this.service.claim(panel, { discordId: user.id, username: user.username, fshubId, pilotName, open, aircraft: type, tail, serial });
    const until = `<t:${Math.floor((ferry.deadline as number) / 1000)}:F>`;
    const told = await this.dm(user.id, `📋 A manager gave you the ferry flight **${ferryRoute(ferry)}** in the **${plainText(ferryAircraftText(ferry))}**. It is yours: your name is on its row of the Ferry Flights tab. Fly it and land by ${until}. I'll tick it once FsHub shows it. Send \`ferry cancel ${ferry.dep}-${ferry.arr}\` to give it back.\n${REVENUE_FIRST}`);
    return { ferry, told };
  }

  /** A manager gives a pilot's ferry a new route; the pilot is told, and has to fly the new one. */
  async changeHeldRoute(ctx: BotContext, ferry: Ferry, dep: string, arr: string): Promise<{ ferry: Ferry; told: boolean }> {
    const before = ferryRoute(ferry);
    const changed = await this.service.changeRoute(ferry, dep, arr);
    const until = changed.deadline === null ? '' : ` You must land it by <t:${Math.floor(changed.deadline / 1000)}:F>.`;
    const told = await this.dm(changed.discordId, `✏️ Your airline's management changed your ferry flight **${before}**: it is now **${ferryRoute(changed)}** in the **${plainText(ferryAircraftText(changed))}**. It is still yours.${until} Fly the new route: the old one will not count.`);
    return { ferry: changed, told };
  }

  /** The time limit of the ferry being added is wanted. */
  private async askUntil(user: Message['author'], draft: Draft, note: string | null): Promise<void> {
    draft.step = 'until';
    draft.tries = 0;
    return say(user, `${note ? `⚠️ ${note}\n` : ''}By when must it be **landed**? Give a date and time in UTC (Zulu) like \`${utcText(this.now() + FERRY_WINDOW_MS)}\`, or how long from now like \`48h\` or \`3d\`. I'll show it back in your own time before I add it.`);
  }

  /** The manager said yes: write the ferry flight on the tab. */
  private async finishAdd(ctx: BotContext, user: Message['author'], draft: Draft, panel: Panel): Promise<void> {
    this.drafts.delete(user.id);
    // Asked again: the task may have been taken away since the conversation began.
    const who = await this.standing(panel, user.id);
    if (!who || !mayDo(ctx.store, panel.guildId, who, 'ferry', panel.id)) return say(user, "You can't add ferry flights for this airline any more. Nothing was added.");
    let added: { row: number; nm: number | null };
    try {
      added = await this.service.addOpen(panel, { dep: draft.dep as string, arr: draft.arr as string, aircraft: draft.aircraft as string, tail: draft.tail ?? null, until: draft.until as number });
    } catch (e) {
      if (e instanceof FerryError) return say(user, e.message);
      throw e;
    }
    const at = Math.floor((draft.until as number) / 1000);
    const what = plainText([draft.aircraft, draft.tail].filter(Boolean).join(' '));
    await say(
      user,
      `✅ Added **${draft.dep} → ${draft.arr}** in the **${what}**${added.nm === null ? '' : `, about ${added.nm.toLocaleString('en-US')} nm`}. It is on the Ferry Flights tab with OPEN where the pilot's name goes, and its time limit in **Land By**. Pilots who send \`ferry\` are offered it until <t:${at}:F> (<t:${at}:R>), and whoever takes it must land by then. To take it back, delete its row on the sheet.`,
    );
  }

  /** `ferry …` was sent. */
  async command(ctx: BotContext, message: Message, rest: string): Promise<void> {
    const user = message.author;
    const [word = '', ...more] = rest.trim().split(/\s+/);
    if (/^cancel$/i.test(word)) return this.cancelOpen(ctx, user, more.join(' '));
    if (word !== '') return say(user, 'Send `ferry` on its own to log a ferry flight, or `ferry cancel` to drop one.');
    // A reservation conversation left open would read the answers that follow.
    ctx.store.deleteSession(user.id);
    if (trustedFshubId(ctx.store, user.id) === null) return sayNoPilotId(ctx, user);

    const possible = ctx.store.listAllPanels().filter((p) => this.service.unavailable(p) === null);
    // Each airline's booking access (a Discord round-trip) and sheet lookup (a Google round-trip) is independent of every
    // other airline's, so every candidate panel is checked together rather than one at a time.
    const accesses = await Promise.all(possible.map((p) => bookingAccess(this.client, p, user.id)));
    const eligible = possible.flatMap((p, i) => {
      const a = accesses[i]!;
      return a.ok ? [{ panel: p, displayName: a.displayName }] : [];
    });
    const tabs = await Promise.allSettled(eligible.map((e) => this.service.ferryTab(e.panel)));
    const mine: Array<{ panel: Panel; displayName: string | null }> = [];
    let problem = false;
    eligible.forEach((e, i) => {
      const t = tabs[i] as PromiseSettledResult<string | null>;
      if (t.status === 'rejected') {
        problem = true;
        ctx.log.warn(`Could not look for the Ferry Flights tab of ${e.panel.airlineName}`, t.reason);
      } else if (t.value !== null) mine.push(e);
    });
    if (mine.length === 0) {
      return say(user, problem ? "I couldn't read your airline's sheet just now. Try `ferry` again in a minute." : "None of the airlines you can fly for takes ferry flights here. It needs a **Ferry Flights** tab in the airline's sheet, the bot writing to the sheet, and the panel linked to FsHub with its flights being read.");
    }
    const draft: Draft = { step: 'dep', panels: mine.map((m) => m.panel.id), displayName: mine[0]!.displayName, expiresAt: this.now() + DRAFT_MS, tries: 0 };
    if (mine.length > 1) {
      draft.step = 'panel';
      this.remember(user.id, draft);
      return say(user, `Which airline is this ferry for? Reply with the number.\n${mine.map((m, i) => `**${i + 1}.** ${plainText(m.panel.airlineName)}`).join('\n')}\nSay \`cancel\` to stop.`);
    }
    return this.begin(ctx, user, draft, mine[0]!.panel);
  }

  /**
   * The airline is known: look at its Ferry Flights tab for ferry flights a manager left open (OPEN where the pilot's name goes), and offer them. If there
   * are none (or the tab can't be read), the pilot is asked for a ferry of their own.
   */
  private async begin(ctx: BotContext, user: Message['author'], draft: Draft, panel: Panel): Promise<void> {
    draft.panelId = panel.id;
    draft.tries = 0;
    const name = plainText(panel.airlineName);
    const open = await this.service.openFerries(panel);
    if (open && open.length > 0) {
      draft.step = 'open';
      draft.open = open.slice(0, MAX_OPEN_SHOWN);
      this.remember(user.id, draft);
      const lines = draft.open.map(
        (f, i) =>
          `**${i + 1}.** ${f.dep} → ${f.arr}${f.aircraft || f.tail ? ` · ${plainText([f.aircraft, f.tail].filter(Boolean).join(' '))}` : ''}${f.nm === null ? '' : ` · ${Math.round(f.nm).toLocaleString('en-US')} nm`} · ${f.landBy === null ? `${FERRY_HOURS} hours from when you take it` : `land by <t:${Math.floor(f.landBy / 1000)}:F>`}`,
      );
      return say(
        user,
        [
          `✈️ **Ferry flights** for **${name}**`,
          REVENUE_FIRST,
          '',
          "These are open on the airline's sheet:",
          ...lines,
          ...(open.length > draft.open.length ? [`…and ${open.length - draft.open.length} more on the sheet.`] : []),
          '',
          "Reply with the number of the one you want to fly, or say `new` to ask for a ferry that isn't listed. Say `cancel` to stop.",
        ].join('\n'),
      );
    }
    draft.step = 'dep';
    this.remember(user.id, draft);
    return say(user, `✈️ **Ferry flight** for **${name}**. ${REVENUE_FIRST}\nWhat is the **departure airport**? Send its ICAO code, like \`EGLL\`. Say \`cancel\` to stop.`);
  }

  /** A message while the conversation is open. */
  async reply(ctx: BotContext, message: Message, text: string): Promise<void> {
    const user = message.author;
    const draft = this.drafts.get(user.id);
    if (!draft) return;
    const adding = draft.mode === 'add';
    if (CANCEL.has(text.toLowerCase())) {
      this.drafts.delete(user.id);
      return say(user, adding ? 'Okay, cancelled. Nothing was added. Send `add ferry` whenever you want to start again.' : 'Okay, cancelled. Nothing was logged. Send `ferry` whenever you want to start again.');
    }
    draft.expiresAt = this.now() + DRAFT_MS;
    const again = async (why: string) => {
      draft.tries++;
      if (draft.tries >= MAX_TRIES) {
        this.drafts.delete(user.id);
        return say(user, adding ? `${why} I've closed this, and nothing was added. Send \`add ferry\` to start again.` : `${why} I've closed this, and nothing was logged. Send \`ferry\` to start again.`);
      }
      return say(user, `${why} Try again, or say \`cancel\`.`);
    };
    const next = (step: Draft['step']) => {
      draft.step = step;
      draft.tries = 0;
    };
    const word = text.trim().toUpperCase();

    if (draft.step === 'panel') {
      const panelId = draft.panels[Number(word) - 1];
      const panel = panelId === undefined ? null : ctx.store.getPanel(panelId);
      if (!panel) return again('That is not one of the numbers.');
      if (adding) {
        draft.panelId = panel.id;
        next('dep');
        return say(user, 'What is the **departure airport**? Send its ICAO code, like `EGLL`.');
      }
      return this.begin(ctx, user, draft, panel);
    }

    const panel = ctx.store.getPanel(draft.panelId as number);
    if (!panel) {
      this.drafts.delete(user.id);
      return say(user, 'That airline is no longer set up here. Nothing was logged.');
    }

    if (draft.step === 'open') {
      if (/^(NEW|OTHER|ANOTHER|NONE|DIFFERENT)$/.test(word)) {
        draft.open = undefined;
        next('dep');
        return say(user, "Okay, a ferry that isn't on the sheet. What is the **departure airport**? Send its ICAO code, like `EGLL`.");
      }
      const pick = draft.open?.[Number(word) - 1];
      if (!pick) return again('That is not one of the numbers.');
      draft.claim = pick;
      draft.dep = pick.dep;
      draft.arr = pick.arr;
      const type = pick.aircraft ? normalizeAircraft(pick.aircraft) : null;
      if (type === null || !TYPE.test(type)) {
        // The row names no aircraft type (or one that can't be read): the pilot says which.
        next('aircraft');
        return say(user, `**${pick.dep} → ${pick.arr}**. Which **aircraft type** is it? Like \`A320\`, \`A20N\` or \`B738\`.`);
      }
      return this.aircraftStep(ctx, user, draft, panel, type, async (why) => {
        this.drafts.delete(user.id);
        return say(user, `${why} I can't give you that ferry. Tell your managers, or send \`ferry\` for another.`);
      });
    }

    if (draft.step === 'dep' || draft.step === 'arr') {
      if (!ICAO.test(word)) return again('An airport code is four letters, like `EGLL`.');
      if (draft.step === 'arr' && word === draft.dep) return again('The destination has to be a different airport.');
      if ((await this.service.unknownAirports([word])).length > 0) return again(`I don't know an airport called **${word}**.`);
      if (draft.step === 'dep') {
        draft.dep = word;
        next('arr');
        return say(user, 'And the **destination airport**?');
      }
      draft.arr = word;
      next('aircraft');
      return say(user, 'Which **aircraft type** is it? Like `A320`, `A20N` or `B738`.');
    }

    if (draft.step === 'aircraft') {
      const type = normalizeAircraft(word);
      if (type === null || !TYPE.test(type)) return again('Send the aircraft type code, like `A320`, `A20N` or `B738`.');
      return this.aircraftStep(ctx, user, draft, panel, type, again);
    }

    // The time limit of a ferry being added, and the manager's yes once it has been shown back to them in their own time.
    if (draft.step === 'until' || draft.step === 'confirm') {
      if (draft.step === 'confirm' && /^(Y|YES|OK|CONFIRM|ADD|SURE)$/.test(word)) return this.finishAdd(ctx, user, draft, panel);
      const when = parseDeadline(text, this.now());
      if ('error' in when) return again(when.error);
      draft.until = when.at;
      next('confirm');
      const at = Math.floor(when.at / 1000);
      return say(user, `To be landed by **<t:${at}:F>** (<t:${at}:R>), in your own time. Reply \`yes\` to add it, or send a different time.`);
    }

    // The tail number, of several of the type at the airport.
    const choices = draft.choices ?? [];
    const bare = (t: string) => t.replace(/[^A-Z0-9]/g, '');
    if (adding && word === 'ANY') {
      draft.tail = null;
      return this.askUntil(user, draft, null);
    }
    const chosen = /^\d{1,2}$/.test(word) ? choices[Number(word) - 1] : choices.find((a) => bare(a.tail) === bare(word));
    if (!chosen) return again('That is not one of the aircraft listed.');
    if (adding) {
      draft.tail = chosen.tail;
      return this.askUntil(user, draft, null);
    }
    return this.finish(ctx, user, draft, panel, chosen, null);
  }

  /**
   * The aircraft type is known (typed, or on an open row): find which of the airline's aircraft is meant, asking for the tail number when several of the
   * type are at the departure airport. A row that names its tail number settles it. `refuse` says what to do when the airline has none of the type.
   */
  private async aircraftStep(ctx: BotContext, user: Message['author'], draft: Draft, panel: Panel, type: string, refuse: (why: string) => Promise<void>): Promise<void> {
    const found = await this.service.aircraftAt(panel, type, draft.dep as string);
    if (found && !found.inFleet) return refuse(`**${plainText(panel.airlineName)}** has no ${type} (or a type that counts as one).`);
    draft.aircraft = type;
    if (draft.mode === 'add') {
      // A manager adding one: the aircraft may be named, or left to the pilot who takes it.
      if (found && found.here.length > 1) {
        draft.choices = found.here;
        draft.step = 'tail';
        draft.tries = 0;
        return say(user, `There are ${found.here.length} of those at **${draft.dep}**. Which one is to be moved? Reply with the number or the tail number, or \`any\` to leave the choice to the pilot.\n${found.here.map((a, i) => `**${i + 1}.** ${a.tail} (${a.type})`).join('\n')}`);
      }
      const only = found?.here[0] ?? null;
      draft.tail = only?.tail ?? null;
      return this.askUntil(user, draft, found === null ? "I couldn't read the airline's aircraft, so I can't tell which one is at the airport." : only ? null : `Aeroconomy shows no ${type} of yours at ${draft.dep}.`);
    }
    const named = draft.claim?.tail ?? null;
    if (named) {
      const aircraft = await this.service.aircraftNamed(panel, named);
      return this.finish(ctx, user, draft, panel, aircraft ?? { serial: null, tail: named }, aircraft ? null : `I couldn't match ${named} to one of the airline's aircraft, so check it is the right one.`);
    }
    if (found && found.here.length > 1) {
      draft.choices = found.here;
      draft.step = 'tail';
      draft.tries = 0;
      return say(user, `There are ${found.here.length} of those at **${draft.dep}**. Which one are you moving? Reply with the number or the tail number.\n${found.here.map((a, i) => `**${i + 1}.** ${a.tail} (${a.type})`).join('\n')}`);
    }
    const only = found?.here[0] ?? null;
    const note = found === null ? "I couldn't read the airline's aircraft, so check which one this is." : only ? null : `Aeroconomy shows no ${type} of yours at ${draft.dep}.`;
    return this.finish(ctx, user, draft, panel, only, note);
  }

  private async finish(ctx: BotContext, user: Message['author'], draft: Draft, panel: Panel, aircraft: { tail: string; serial: number | null } | null, note: string | null): Promise<void> {
    this.drafts.delete(user.id);
    const fshubId = trustedFshubId(ctx.store, user.id);
    if (fshubId === null) return sayNoPilotId(ctx, user);
    let pilotName = ctx.store.getPilotName(user.id);
    if (!pilotName) {
      pilotName = sheetNameOf(str(draft.displayName, 40), str(user.globalName, 40), user.username);
      ctx.store.setPilotName(user.id, pilotName, this.now());
    }
    let ferry: Ferry;
    if (draft.claim) {
      // A ferry a manager left open on the sheet: it is theirs at once, because a manager put it there.
      try {
        ferry = await this.service.claim(panel, { discordId: user.id, username: user.username, fshubId, pilotName, open: draft.claim, aircraft: draft.aircraft as string, tail: aircraft?.tail ?? null, serial: aircraft?.serial ?? null });
      } catch (e) {
        if (e instanceof FerryError) return say(user, e.message);
        throw e;
      }
      const until = `<t:${Math.floor((ferry.deadline as number) / 1000)}:F>`;
      // The managers are told that somebody has signed up.
      await this.toManagers(ctx, panel, `✋ **${plainText(ferry.pilotName)}** signed up for the open ferry flight **${ferryRoute(ferry)}** in the **${plainText(ferryAircraftText(ferry))}**. They must land it by ${until}.`);
      return say(
        user,
        `✅ **${ferryRoute(ferry)}** in the **${plainText(ferryAircraftText(ferry))}** is yours: your name is on its row of the Ferry Flights tab. Fly it and land by ${until}${draft.claim.landBy === null ? ` (${FERRY_HOURS} hours from now)` : ''}. I'll tick it once FsHub shows it${ferry.tail ? `, flown in ${plainText(ferry.tail)}` : ''}. Send \`ferry cancel ${ferry.dep}-${ferry.arr}\` to give it back.${note ? `\n⚠️ ${note}` : ''}\n${REVENUE_FIRST}`,
      );
    }
    try {
      ferry = await this.service.create(panel, { discordId: user.id, username: user.username, fshubId, pilotName, dep: draft.dep as string, arr: draft.arr as string, aircraft: draft.aircraft as string, tail: aircraft?.tail ?? null, serial: aircraft?.serial ?? null });
    } catch (e) {
      if (e instanceof FerryError) return say(user, e.message);
      throw e;
    }
    const nm = await this.service.distance(ferry.dep, ferry.arr).catch(() => null);
    const asked = await this.askApproval(ctx, panel, ferry, nm, note);
    await say(
      user,
      `Logged: **${ferryRoute(ferry)}** in the **${plainText(ferryAircraftText(ferry))}**${nm === null ? '' : `, about ${nm.toLocaleString('en-US')} nm`}. It is on the Ferry Flights tab as **${plainText(ferry.pilotName)}**.\n${asked ? 'A manager has been asked to approve it, and I will tell you what they decide.' : "⚠️ I couldn't reach anyone to approve it: please tell your airline's managers."} Once approved, the manager sets the date and time you have to land by${ferry.tail ? `, and it has to be flown in ${plainText(ferry.tail)}` : ''}. Send \`ferry cancel ${ferry.dep}-${ferry.arr}\` to drop it.\n${REVENUE_FIRST}`,
    );
  }

  private async cancelOpen(ctx: BotContext, user: Message['author'], which: string): Promise<void> {
    this.drafts.delete(user.id);
    const open = ctx.store.listFerriesOf(user.id, ['pending', 'approved']);
    if (open.length === 0) return say(user, 'You have no ferry flight open.');
    const wanted = which.toUpperCase().match(/[A-Z]{4}/g);
    const matches = wanted ? open.filter((f) => f.dep === wanted[0] && (wanted[1] === undefined || f.arr === wanted[1])) : open;
    if (matches.length !== 1) return say(user, `Which one? Send one of these:\n${open.map((f) => `\`ferry cancel ${f.dep}-${f.arr}\` (${f.status === 'pending' ? 'waiting for approval' : 'approved'})`).join('\n')}`);
    const ferry = matches[0]!;
    const outcome = await this.withdraw(ctx, ferry);
    if (!outcome) return say(user, 'That ferry is no longer open.');
    return say(user, outcome === 'reopened' ? `Gave back the ferry ${ferryRoute(ferry)}. It is OPEN on the sheet again for another pilot.` : `Cancelled your ferry ${ferryRoute(ferry)}, and taken it off the sheet.`);
  }

  /**
   * Take an open ferry off the books and off the sheet. By the pilot (no `manager`): where it was still waiting, the approval message says so; where it
   * was approved, the managers are told. By a manager: the pilot is told, and the approval message says so. Says whether the row went back to OPEN (a ferry
   * taken from an open row, with time left) or came off the sheet, and false when it was no longer open.
   */
  async withdraw(ctx: BotContext, ferry: Ferry, manager?: { id: string; name: string }): Promise<false | 'reopened' | 'cleared'> {
    const outcome = await this.service.cancel(ferry, manager?.id);
    if (!outcome) return false;
    const panel = ctx.store.getPanel(ferry.panelId);
    const back = outcome === 'reopened';
    if (manager) {
      await this.settle(ferry, `🚫 **Removed** by ${plainText(manager.name)}: ${ferryRoute(ferry)}, ${plainText(ferryAircraftText(ferry))}, ${plainText(ferry.pilotName)}. ${back ? 'It is OPEN on the sheet again.' : 'It has been taken off the sheet.'}`);
      await this.dm(ferry.discordId, `🚫 Your ferry **${ferryRoute(ferry)}** (${plainText(ferryAircraftText(ferry))}) was removed by your airline's management. It is not being tracked, and ${back ? 'it is OPEN on the sheet again' : 'it has been taken off the sheet'}.`);
    } else if (ferry.status === 'pending') await this.settle(ferry, `🚫 Cancelled by the pilot: ${ferryRoute(ferry)} (${plainText(ferry.pilotName)}).`);
    else if (panel) await this.toManagers(ctx, panel, back ? `🚫 ${plainText(ferry.pilotName)} gave back the ferry ${ferryRoute(ferry)}: it is OPEN on the sheet again.` : `🚫 ${plainText(ferry.pilotName)} cancelled the approved ferry ${ferryRoute(ferry)}.`);
    return outcome;
  }

  /* ------------------------------------------------------------------ the managers */

  /** The channels ticked for approving this airline's ferries, with the roles to ping in each. */
  private channels(ctx: BotContext, panel: Panel): Map<string, string[]> {
    const channels = new Map<string, string[]>();
    for (const a of ctx.store.listRoleAccess(panel.guildId)) {
      if (!a.channelId || !a.tasks.includes('ferry') || !a.panelIds.includes(panel.id)) continue;
      const roles = channels.get(a.channelId) ?? [];
      if (a.roleId !== null) roles.push(a.roleId);
      channels.set(a.channelId, roles);
    }
    // Where a role is asked, the owner's own channel is not asked as well.
    if (rolesFor(ctx.store, panel.guildId, 'ferry', panel.id).length > 0) for (const [id, roles] of channels) if (roles.length === 0) channels.delete(id);
    return channels;
  }

  /**
   * Send something to the managers: their channels, or failing that the server's owner in a direct message. The messages sent.
   *
   * In a channel, news is taken down a day later. With `acknowledge` it asks them to do something, and stays until one of them says so. With
   * `awaiting` it asks for the answer to that ferry (its own buttons), and stays at least until the ferry is no longer waiting.
   */
  async toManagers(ctx: BotContext, panel: Panel, content: string, how: { acknowledge?: boolean; components?: ActionRowBuilder<ButtonBuilder>[]; awaiting?: number } = {}): Promise<Array<{ channelId: string; messageId: string }>> {
    const components = how.components ?? [];
    // Each manager channel is its own request, independent of every other, so they are all posted to together.
    const results = await Promise.allSettled(
      [...this.channels(ctx, panel)].map(async ([channelId, roles]): Promise<{ channelId: string; messageId: string } | null> => {
        const channel = (await this.client.channels.fetch(channelId)) as { send(p: unknown): Promise<{ id: string }> } | null;
        if (!channel) return null;
        const ping = roles.map((r) => `<@&${r}>`).join(' ');
        const words = ping ? `${ping}\n${content}` : content;
        const message = await channel.send({ ...(how.acknowledge ? actionNotice(words, 'ferry', panel.id) : { content: words, components }), allowedMentions: { parse: [], roles } });
        if (!how.acknowledge) rememberNotice(ctx.store, channelId, message, this.now(), how.awaiting);
        return { channelId, messageId: message.id };
      }),
    );
    const sent: Array<{ channelId: string; messageId: string }> = [];
    for (const r of results) {
      if (r.status === 'fulfilled') {
        if (r.value) sent.push(r.value);
      } else {
        ctx.log.warn(`Could not post to the managers of ${panel.airlineName}`, r.reason);
      }
    }
    if (sent.length > 0) return sent;
    try {
      const guild = await this.client.guilds.fetch(panel.guildId);
      const owner = await this.client.users.fetch(guild.ownerId);
      const message = await owner.send({ content, components, allowedMentions: noPings });
      sent.push({ channelId: message.channelId, messageId: message.id });
    } catch (e) {
      ctx.log.warn(`Nobody of ${panel.airlineName} could be told about a ferry flight`, e);
    }
    return sent;
  }

  private async askApproval(ctx: BotContext, panel: Panel, ferry: Ferry, nm: number | null, note: string | null): Promise<boolean> {
    const estimate = nm === null ? null : pilotPay(-1, nm, null, panel.payShare, panel.payMinimum)?.amount ?? null;
    const content = [
      `🛩️ **Ferry flight to approve** · ${plainText(truncate(panel.airlineName, 60))}`,
      `**Pilot:** ${plainText(truncate(ferry.pilotName, 60))} · FsHub ID ${ferry.fshubId}`,
      `**Route:** ${ferryRoute(ferry)}${nm === null ? '' : ` · about ${nm.toLocaleString('en-US')} nm`}`,
      `**Aircraft:** ${plainText(ferryAircraftText(ferry))}${note ? `\n⚠️ ${note}` : ''}`,
      estimate === null ? '**Pay if approved:** by the distance FsHub records.' : `**Pay if approved:** about ${money(estimate)} (worked out from the distance FsHub records).`,
      `**Approve** asks for the date and time (UTC) it has to be landed by, and suggests ${FERRY_HOURS} hours from now. It is on the Ferry Flights tab. **Deny** takes it off.`,
    ].join('\n');
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`ferry:approve:${ferry.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`ferry:deny:${ferry.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
    );
    const sent = await this.toManagers(ctx, panel, content, { components: [row], awaiting: ferry.id });
    if (sent.length > 0) ctx.store.updateFerry(ferry.id, { messages: sent });
    return sent.length > 0;
  }

  /** Put the outcome on every message that asked, and take its buttons away. */
  async settle(ferry: Ferry, outcome: string): Promise<void> {
    // Each copy is its own channel and message, independent of the others, so they are all edited together.
    await Promise.all(
      ferry.messages.map(async (m) => {
        try {
          const channel = (await this.client.channels.fetch(m.channelId)) as { messages?: { edit(id: string, p: unknown): Promise<unknown> } } | null;
          await channel?.messages?.edit(m.messageId, { content: outcome, components: [], allowedMentions: noPings });
        } catch {
          /* the message is gone: nothing to settle */
        }
      }),
    );
  }

  /* ------------------------------------------------------------------ Approve and Deny */

  /** The Approve and Deny buttons, and the form Approve opens to ask when the ferry has to be landed by. */
  async press(ctx: BotContext, interaction: ButtonInteraction | ModalSubmitInteraction): Promise<void> {
    const [, action, raw] = interaction.customId.split(':');
    const ferry = ctx.store.getFerry(Number(raw));
    const panel = ferry ? ctx.store.getPanel(ferry.panelId) : null;
    const said = async (content: string) =>
      void (await (interaction.deferred || interaction.replied
        ? interaction.editReply({ content, allowedMentions: noPings })
        : interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: noPings })));
    if (!ferry || !panel) return said('That ferry is no longer on record.');
    // Approve answers with the form at once; the rest takes a moment, so it is acknowledged first.
    const asksWhen = action === 'approve' && interaction.isButton();
    if (!asksWhen) await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    // The interaction already carries its own presser's roles and permissions, so this needs no fetch at all: the Approve button has to answer
    // within a few seconds, and a modal has to be its first answer, leaving no room for one here.
    const who = standingOfInteraction(interaction);
    if (!mayDo(ctx.store, panel.guildId, who, 'ferry', panel.id)) return said("You can't approve ferry flights for this airline. It needs **Manage ferry flights** for one of your roles.");
    if (ferry.discordId === interaction.user.id && !who.admin) return said("You can't approve your own ferry. Another manager has to.");
    const by = interaction.user.globalName ?? interaction.user.username;
    const already = () => said(`That ferry has already been dealt with (${ctx.store.getFerry(ferry.id)?.status ?? 'gone'}). Nothing was changed.`);

    if (asksWhen && interaction.isButton()) {
      if (ferry.status !== 'pending') return already();
      await interaction.showModal(this.deadlineForm(ferry));
      return;
    }
    if (action === 'until' && interaction.isModalSubmit()) {
      const when = parseDeadline(interaction.fields.getTextInputValue('until'), this.now());
      if ('error' in when) return said(`${when.error} Press **Approve** again. Nothing was changed.`);
      let approved: Ferry | null;
      try {
        approved = this.service.approve(ferry.id, interaction.user.id, when.at);
      } catch (e) {
        if (e instanceof FerryError) return said(`${e.message} Press **Approve** again. Nothing was changed.`);
        throw e;
      }
      if (!approved) return already();
      const until = `<t:${Math.floor(when.at / 1000)}:F>`;
      await this.settle(approved, `✅ **Approved** by ${plainText(by)}: ${ferryRoute(approved)}, ${plainText(ferryAircraftText(approved))}, ${plainText(approved.pilotName)}. To be landed by ${until}.`);
      const told = await this.dm(approved.discordId, `✅ Your ferry **${ferryRoute(approved)}** (${plainText(ferryAircraftText(approved))}) is approved. Fly it and land by ${until}. I'll tick it once FsHub shows it.`);
      return said(`Approved, to be landed by ${until}.${told ? ' The pilot has been told.' : " ⚠️ I couldn't message the pilot: please tell them."}`);
    }
    if (action !== 'deny') return said('That button is out of date.');
    const denied = await this.service.deny(ferry.id, interaction.user.id);
    if (!denied) return already();
    await this.settle(denied, `❌ **Denied** by ${plainText(by)}: ${ferryRoute(denied)}, ${plainText(denied.pilotName)}. It has been taken off the sheet.`);
    const told = await this.dm(denied.discordId, `❌ Your ferry **${ferryRoute(denied)}** was denied by your airline's management. It is not being tracked, and it has been taken off the sheet.`);
    return said(`Denied.${told ? ' The pilot has been told.' : " ⚠️ I couldn't message the pilot: please tell them."}`);
  }

  /** The form Approve opens: when the ferry has to be landed by, in UTC, with 48 hours from now filled in. */
  private deadlineForm(ferry: Ferry): ModalBuilder {
    const input = new TextInputBuilder().setCustomId('until').setLabel('Must land by (UTC): YYYY-MM-DD HH:MM').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(25).setValue(utcText(this.now() + FERRY_WINDOW_MS));
    return new ModalBuilder().setCustomId(`ferry:until:${ferry.id}`).setTitle(truncate(`Approve ${ferryRoute(ferry)}`, 45)).addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }

  /** What the person may do in the airline's server, for the `add ferry` direct-message conversation, which carries no interaction to read it from. */
  private async standing(panel: Panel, userId: string): Promise<Standing | null> {
    try {
      // The guild is near-certain to be cached already (from the gateway), so this only reaches Discord's API for the member, which a DM has no
      // interaction to read without a fetch.
      const guild = this.client.guilds.cache.get(panel.guildId) ?? (await this.client.guilds.fetch(panel.guildId));
      const member = guild.members.cache?.get(userId) ?? (await guild.members.fetch(userId));
      return { admin: guild.ownerId === userId || member.permissions.has(PermissionFlagsBits.ManageGuild), hasRole: (roleId) => member.roles.cache.has(roleId) };
    } catch {
      return null;
    }
  }

  async dm(discordId: string, content: string): Promise<boolean> {
    try {
      const user = await this.client.users.fetch(discordId);
      await user.send({ content, allowedMentions: noPings });
      return true;
    } catch {
      return false;
    }
  }
}

export const ferryHandler: ComponentHandler = {
  prefix: 'ferry',
  async handle(ctx: BotContext, interaction: ComponentInteraction): Promise<void> {
    if (!ctx.ferries || !(interaction.isButton() || interaction.isModalSubmit())) {
      if (interaction.isRepliable()) await interaction.reply({ content: 'Ferry flights are not available in this copy of the bot.', flags: MessageFlags.Ephemeral, allowedMentions: noPings });
      return;
    }
    await ctx.ferries.press(ctx, interaction);
  },
};

import { MessageFlags, type ButtonInteraction, type Client, type EmbedBuilder, type Interaction, type ModalSubmitInteraction } from 'discord.js';
import type { HubBoard, Store } from '../db/store.js';
import { normalizeStation } from '../metar/client.js';
import type { EconomyService } from '../services/economy.js';
import { parseAirportList } from '../services/weatherAirports.js';
import { appNow, since } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';
import type { BotContext, ComponentHandler } from './context.js';
import { isMissingAccess, isUnknownMessage, UserError } from './errors.js';
import { isAdmin, memberHasRole, requireGuild } from './guard.js';
import { addHubModal, airportEmbed, flagCards, removeHubModal, renderHubBoard, routeCard, routeGrid, searchHubModal, topGrid, type HubMessage } from './hubsUi.js';
import { lookUpMessages } from './panel.js';
import { mayDo } from './roleAccess.js';
import { noPings } from './ui.js';

/** `updated` edited the messages in place, `posted` posted them anew, `no-access` the channel is gone or closed to the bot, `skipped` the board is off. */
export type HubRefreshResult = 'updated' | 'posted' | 'no-access' | 'failed' | 'skipped';

/** How often a board is looked over; a message is only edited when what it says has changed. */
export const HUBS_REDRAW_MS = 10 * 60_000;
/** A search by one person, and how many airports it may name. */
const SEARCH_COOLDOWN_MS = 3_000;
export const MAX_SEARCH_HUB_AIRPORTS = 5;

/** Keeps each server's hubs board in its channel, edited in place while the number of messages stays the same. */
export class HubBoardService {
  private client: Client | null = null;
  private running = false;
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly shown = new Map<string, string>();
  private current: Promise<boolean> = Promise.resolve(false);

  constructor(
    private readonly store: Store,
    private readonly economy: Pick<EconomyService, 'names' | 'worldRead'>,
    private readonly log: Logger = silentLogger,
    private readonly now: () => number = appNow,
  ) {}

  attach(client: Client): void {
    this.client = client;
  }

  /** Redraw one server's board now; redraws of one board never overlap. */
  refresh(guildId: string): Promise<HubRefreshResult> {
    const after = this.chains.get(guildId) ?? Promise.resolve();
    const run = after.then(() => this.redraw(guildId));
    const done = run.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(guildId, done);
    void done.then(() => {
      if (this.chains.get(guildId) === done) this.chains.delete(guildId);
    });
    return run;
  }

  private async redraw(guildId: string): Promise<HubRefreshResult> {
    const board = this.store.getHubBoard(guildId);
    if (!board || board.channelId === null || !this.client) return 'skipped';
    const now = this.now();
    this.store.updateHubBoard(guildId, { lastAttemptAt: now });
    try {
      const names = await this.economy.names(board.hubs);
      const figures = this.store.getAirportEconomy(board.hubs);
      const messages = renderHubBoard(
        board.hubs.map((code) => ({ code, name: names.get(code) ?? null, airport: figures.get(code) ?? null })),
        this.economy.worldRead(),
      );
      const payloads = messages.map((m) => ({ embeds: m.embeds, components: m.components, allowedMentions: noPings }));
      const signatures = messages.map((m) => JSON.stringify({ e: m.embeds.map((x) => x.toJSON()), c: m.components.map((r) => r.toJSON()) }));

      const channel = await this.client.channels.fetch(board.channelId).catch(() => null);
      if (!channel || !channel.isSendable()) {
        this.note(board, "The hubs channel is missing, or I can't write in it.");
        return 'no-access';
      }
      // Only a message that is gone counts as gone: one the bot may not look at just now, taken for deleted, would be posted a second time.
      // One batched request for the channel's recent messages usually answers for all of them, rather than one request each.
      const lookup = (ids: string[]) => ('messages' in channel ? lookUpMessages(channel.messages, ids, true) : Promise.resolve(ids.map(() => null)));
      let result: HubRefreshResult = 'posted';
      if ('messages' in channel && board.messageIds.length === payloads.length) {
        const existing = await lookup(board.messageIds);
        if (existing.every((m) => m && m.editable)) {
          try {
            for (let i = 0; i < payloads.length; i++) {
              const id = board.messageIds[i]!;
              if (this.shown.get(id) === signatures[i]) continue;
              await existing[i]!.edit(payloads[i]!);
              this.shown.set(id, signatures[i]!);
            }
            result = 'updated';
          } catch (e) {
            if (!isUnknownMessage(e)) throw e;
          }
        }
      }
      if (result !== 'updated') {
        const toDelete = await lookup(board.messageIds);
        for (const [i, id] of board.messageIds.entries()) {
          const m = toDelete[i];
          if (m && m.deletable) await m.delete().catch(() => undefined);
          this.shown.delete(id);
        }
        this.store.updateHubBoard(guildId, { messageIds: [] });
        const fresh: string[] = [];
        try {
          for (const [i, payload] of payloads.entries()) {
            const sent = await channel.send(payload);
            fresh.push(sent.id);
            this.shown.set(sent.id, signatures[i]!);
          }
        } finally {
          this.store.updateHubBoard(guildId, { messageIds: fresh });
        }
      }
      this.store.updateHubBoard(guildId, { lastOkAt: now, lastError: null });
      return result;
    } catch (e) {
      if (isMissingAccess(e)) {
        this.note(board, "I'm not allowed to write in the hubs channel.");
        return 'no-access';
      }
      this.note(board, 'Something went wrong drawing the board (it is in my log).');
      this.log.warn(`Could not refresh the hubs board for server ${guildId}`, e);
      return 'failed';
    }
  }

  /** Redraw every board that is due. Overlapping runs are skipped. Returns whether any board was actually due. */
  run(): Promise<boolean> {
    if (this.running) return this.current;
    this.running = true;
    this.current = (async () => {
      let did = false;
      try {
        const due = this.store
          .listHubBoards()
          .filter((board) => board.channelId !== null && (board.lastAttemptAt === null || since(board.lastAttemptAt, this.now()) >= HUBS_REDRAW_MS));
        did = due.length > 0;
        // One server's board is independent of every other's, so all that are due are redrawn together rather than one after another.
        await Promise.all(due.map((board) => this.refresh(board.guildId).catch((e) => this.log.warn('Hubs board refresh failed', e))));
      } finally {
        this.running = false;
      }
      return did;
    })();
    return this.current;
  }

  /** Delete the board's messages (best effort). The caller switches the board off. */
  async deleteMessages(board: HubBoard): Promise<void> {
    if (!this.client || board.channelId === null) return;
    const channel = await this.client.channels.fetch(board.channelId).catch(() => null);
    if (!channel || !('messages' in channel)) return;
    const found = await lookUpMessages(channel.messages, board.messageIds);
    for (const [i, id] of board.messageIds.entries()) {
      const m = found[i];
      if (m && m.deletable) await m.delete().catch(() => undefined);
      this.shown.delete(id);
    }
  }

  private note(board: HubBoard, why: string): void {
    if (board.lastError !== why) this.log.warn(`Hubs board for server ${board.guildId}: ${why}`);
    this.store.updateHubBoard(board.guildId, { lastError: why });
  }
}

/* ------------------------------------------------------------------ the board's buttons */

const quote = (codes: string[]): string => codes.map((c) => `\`${c}\``).join(', ');

/** May this person change the hubs, and see what the flying earns? Server admins, and roles ticked for the hubs task. */
const manages = (ctx: BotContext, guildId: string, interaction: Interaction): boolean =>
  mayDo(ctx.store, guildId, { admin: isAdmin(interaction), hasRole: (roleId) => memberHasRole(interaction, roleId) }, 'hubs');

function requireManages(ctx: BotContext, guildId: string, interaction: Interaction, what: string): void {
  if (!manages(ctx, guildId, interaction)) throw new UserError(`Only server admins (with the **Manage Server** permission), or a role allowed to change the hubs board, can ${what}.`);
}

/** Say what came of adding hubs, for the board's button and for `/setup hubs`. */
export function addedWords(r: { added: string[]; already: string[]; unknown: string[] }, refused: string[] = []): string[] {
  const lines: string[] = [];
  if (r.added.length > 0) lines.push(`✅ Added ${quote(r.added)}.`);
  if (r.already.length > 0) lines.push(`Already hubs: ${quote(r.already)}.`);
  if (r.unknown.length > 0) lines.push(`⚠️ I don't know an airport called ${quote(r.unknown)}, so ${r.unknown.length === 1 ? "it isn't" : "they aren't"} added.`);
  if (refused.length > 0) lines.push(`⚠️ I skipped ${quote(refused)}: not four-letter airport codes.`);
  return lines.length > 0 ? lines : ['Nothing to add.'];
}

/** The model of the airline, or (before the first look) a start on it and a word to come back. */
function lookingFirst(ctx: BotContext, guildId: string): never {
  void ctx.economy.buildModel(guildId).catch((e) => ctx.log.warn('Could not look over the airline', e));
  throw new UserError("I'm looking over your schedule, aircraft and past flights for the first time. Press again in a few minutes.");
}

async function sendCards(interaction: ButtonInteraction, embeds: EmbedBuilder[]): Promise<void> {
  const [first, ...more] = embeds;
  await interaction.editReply({ embeds: [first!], allowedMentions: noPings });
  for (const embed of more) await interaction.followUp({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: noPings });
}

async function showFlags(ctx: BotContext, interaction: ButtonInteraction, guildId: string): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const view = ctx.economy.flags(guildId) ?? lookingFirst(ctx, guildId);
  const names = await ctx.economy.names(view.flags.map((f) => f.icao));
  await sendCards(interaction, flagCards(view, names));
}

async function showRoutes(ctx: BotContext, interaction: ButtonInteraction, guildId: string): Promise<void> {
  requireManages(ctx, guildId, interaction, 'see route ideas (they show what your flights earn)');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if ((ctx.store.getHubBoard(guildId)?.hubs.length ?? 0) === 0) throw new UserError('Which airports are your hubs? Press **Add hubs** on the board first.');
  const view = (await ctx.economy.suggestions(guildId)) ?? lookingFirst(ctx, guildId);
  const names = await ctx.economy.names(view.hubs);
  await sendGrid(interaction, routeGrid(view, names, ctx.economy.nearProgress()));
}

/** The most productive airports of the world. Public figures, so anyone who sees the board may ask. */
async function showTop(ctx: BotContext, interaction: ButtonInteraction, guildId: string): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!ctx.economy.worldRead()) {
    const { total, read } = ctx.economy.worldProgress();
    throw new UserError(`I'm still reading the world's airports (${read.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}). Press again when that's done.`);
  }
  await sendGrid(interaction, topGrid(await ctx.economy.top(guildId)));
}

/** Messages with rows of buttons, to the person who asked. */
async function sendGrid(interaction: ButtonInteraction, messages: HubMessage[]): Promise<void> {
  const [first, ...more] = messages;
  await interaction.editReply({ ...first!, allowedMentions: noPings });
  for (const message of more) await interaction.followUp({ ...message, flags: MessageFlags.Ephemeral, allowedMentions: noPings });
}

/** A route button: that route's figures, to the person who pressed it. */
async function showRoute(ctx: BotContext, interaction: ButtonInteraction, guildId: string): Promise<void> {
  requireManages(ctx, guildId, interaction, 'see route ideas (they show what your flights earn)');
  const [, , hubCode, destCode, type, kind] = interaction.customId.split(':');
  const [hub, dest] = [normalizeStation(hubCode ?? ''), normalizeStation(destCode ?? '')];
  if (hub === null || dest === null || !type) throw new UserError('That button is out of date.');
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const found = await ctx.economy.route(guildId, hub, dest, type, kind === 'c' ? 'cargo' : 'passengers');
  if (!found) throw new UserError('With the figures as they are now I would no longer expect that route to pay. Press **Route ideas** again for the current list.');
  const names = await ctx.economy.names([dest]);
  await interaction.editReply({ embeds: [routeCard(found, names.get(dest) ?? null)], allowedMentions: noPings });
}

const lastSearch = new Map<string, number>();

async function runSearch(ctx: BotContext, interaction: ModalSubmitInteraction, guildId: string): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { codes, refused } = parseAirportList(interaction.fields.getTextInputValue('codes'));
  if (codes.length === 0) throw new UserError(`I need the four-letter ICAO code, like \`EGLL\` for London Heathrow or \`KJFK\` for New York JFK.${refused.length > 0 ? ` I couldn't use ${quote(refused)}.` : ''}`);
  const now = ctx.now();
  const last = lastSearch.get(interaction.user.id);
  if (last !== undefined && since(last, now) < SEARCH_COOLDOWN_MS) throw new UserError('One moment, then search again.');
  lastSearch.set(interaction.user.id, now);
  if (lastSearch.size > 5000) for (const [k, t] of lastSearch) if (now - t > SEARCH_COOLDOWN_MS) lastSearch.delete(k);

  const found = await ctx.economy.lookup(codes.slice(0, MAX_SEARCH_HUB_AIRPORTS));
  const model = ctx.economy.model(guildId);
  const notes: string[] = [];
  if (refused.length > 0) notes.push(`I skipped ${quote(refused)}: not four-letter airport codes.`);
  if (codes.length > found.length) notes.push(`I looked up the first ${found.length}. Search again for the rest.`);
  await interaction.editReply({ ...(notes.length > 0 ? { content: notes.join('\n') } : {}), embeds: found.map((f) => airportEmbed(f, model)), allowedMentions: noPings });
}

async function runChange(ctx: BotContext, interaction: ModalSubmitInteraction, guildId: string, how: 'add' | 'remove'): Promise<void> {
  requireManages(ctx, guildId, interaction, `${how} hubs`);
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const { codes, refused } = parseAirportList(interaction.fields.getTextInputValue('codes'));
  let lines: string[];
  if (how === 'add') lines = addedWords(codes.length > 0 ? await ctx.economy.addHubs(guildId, codes) : { added: [], already: [], unknown: [] }, refused);
  else {
    const r = ctx.economy.removeHubs(guildId, codes);
    lines = [r.removed.length > 0 ? `✅ Removed ${quote(r.removed)}.` : 'Nothing was removed.'];
    if (r.missing.length > 0) lines.push(`Not one of your hubs: ${quote(r.missing)}.`);
    if (refused.length > 0) lines.push(`⚠️ I skipped ${quote(refused)}: not four-letter airport codes.`);
  }
  await ctx.hubs.refresh(guildId);
  await interaction.editReply({ content: lines.join('\n'), allowedMentions: noPings });
}

/** `hubs:show:<ICAO>`, `hubs:search`, `hubs:flags`, `hubs:routes`, `hubs:add`, `hubs:remove` (the board's buttons), `hubs:top`, `hubs:route:…` (a route idea) and `…go` (the forms sent). */
export const hubsHandler: ComponentHandler = {
  prefix: 'hubs',
  async handle(ctx, interaction) {
    const guildId = requireGuild(interaction);
    const [, action, arg] = interaction.customId.split(':');
    if (interaction.isButton()) {
      if (action === 'show') {
        const code = normalizeStation(arg ?? '');
        if (code === null) throw new UserError('That button is out of date.');
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const [found] = await ctx.economy.lookup([code]);
        await interaction.editReply({ embeds: [airportEmbed(found!, ctx.economy.model(guildId))], allowedMentions: noPings });
        return;
      }
      if (action === 'search') return void (await interaction.showModal(searchHubModal()));
      if (action === 'add') {
        requireManages(ctx, guildId, interaction, 'add hubs');
        return void (await interaction.showModal(addHubModal()));
      }
      if (action === 'remove') {
        requireManages(ctx, guildId, interaction, 'remove hubs');
        return void (await interaction.showModal(removeHubModal()));
      }
      if (action === 'flags') return showFlags(ctx, interaction, guildId);
      if (action === 'routes') return showRoutes(ctx, interaction, guildId);
      if (action === 'route') return showRoute(ctx, interaction, guildId);
      if (action === 'top') return showTop(ctx, interaction, guildId);
    }
    if (interaction.isModalSubmit()) {
      if (action === 'searchgo') return runSearch(ctx, interaction, guildId);
      if (action === 'addgo') return runChange(ctx, interaction, guildId, 'add');
      if (action === 'removego') return runChange(ctx, interaction, guildId, 'remove');
    }
    throw new UserError('That button is out of date.');
  },
};

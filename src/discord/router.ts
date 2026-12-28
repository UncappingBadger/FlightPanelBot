import { Events, MessageFlags, type Client, type Interaction } from 'discord.js';
import { realMs } from '../util/clock.js';
import { DEBUG_BUILD, dbg } from '../util/debugBuild.js';
import type { Logger } from '../util/log.js';
import { componentHandlers, commands } from './commands/index.js';
import type { BotContext, ComponentInteraction } from './context.js';
import { handleDmMessage } from './dm.js';
import { ALREADY_ANSWERED, describeError, discordErrorCode } from './errors.js';
import { noPings } from './ui.js';

export function registerInteractionRouter(client: Client, ctx: BotContext): void {
  const byName = new Map(commands.map((c) => [c.data.name, c]));
  const byPrefix = new Map(componentHandlers.map((h) => [h.prefix, h]));

  client.on(Events.InteractionCreate, (interaction) => {
    void dispatch(interaction).catch((e) => ctx.log.error('Interaction dispatch failed', e));
  });

  // The Reserve conversation happens in DMs: the person replies with a flight ID.
  client.on(Events.MessageCreate, (message) => {
    const started = realMs();
    void whileTyping(message.channel, () => handleDmMessage(ctx, message))
      .catch(async (e) => {
        ctx.log.error('DM handling failed', e);
        // Never leave a person in silence: whatever went wrong (the database busy for a moment, say), they are told and can send it again.
        if (message.author.bot || message.guildId) return;
        await Promise.resolve(message.author.send({ content: '⚠️ Something went wrong on my side. Please send that again in a moment.', allowedMentions: noPings })).catch(() => undefined);
      })
      .finally(() => noteIfSlow(ctx.log, 'a message in a DM', realMs() - started));
  });

  async function dispatch(interaction: Interaction): Promise<void> {
    const started = realMs();
    // Nothing is logged for a quick one; a slow one is, with what it was and how long it took (never who asked, or what they typed).
    const done = () => noteIfSlow(ctx.log, interaction.isChatInputCommand() ? `/${interaction.commandName}${interaction.options.getSubcommand(false) ? ` ${interaction.options.getSubcommand(false)}` : ''}` : interaction.isAutocomplete() ? `autocomplete /${interaction.commandName}` : interaction.isMessageComponent() || interaction.isModalSubmit() ? `the ${interaction.customId.split(':')[0]} ${interaction.isModalSubmit() ? 'form' : 'button'}` : `an interaction of type ${interaction.type}`, realMs() - started);
    if (DEBUG_BUILD && !interaction.isAutocomplete()) dbg(ctx.log, `interaction IN: ${describeInteraction(interaction)}`);
    try {
      if (interaction.isChatInputCommand()) {
        const command = byName.get(interaction.commandName);
        if (command) await command.execute(ctx, interaction);
        // A command no part of this version owns (Discord's guild cache still showing one an older version registered): say so, rather than leaving
        // Discord to show "The application did not respond".
        else await interaction.reply({ content: 'That command is out of date. Nothing was done.', flags: MessageFlags.Ephemeral, allowedMentions: noPings });
      } else if (interaction.isAutocomplete()) {
        const command = byName.get(interaction.commandName);
        if (command?.autocomplete) await command.autocomplete(ctx, interaction);
      } else if (interaction.isButton() || interaction.isAnySelectMenu() || interaction.isModalSubmit()) {
        const handler = byPrefix.get(interaction.customId.split(':')[0] ?? '');
        if (handler) await handler.handle(ctx, interaction as ComponentInteraction);
        // A button no part of this version owns (left on a message by an older one): say so, or Discord shows "This interaction failed".
        else await interaction.reply({ content: 'That button is out of date. Nothing was done.', flags: MessageFlags.Ephemeral, allowedMentions: noPings });
      }
      if (DEBUG_BUILD && !interaction.isAutocomplete()) dbg(ctx.log, `interaction OK (${Math.round(realMs() - started)} ms): ${interaction.isChatInputCommand() ? `/${interaction.commandName}` : interaction.isMessageComponent() || interaction.isModalSubmit() ? interaction.customId.split(':')[0] : interaction.type}`);
    } catch (e) {
      if (DEBUG_BUILD && !interaction.isAutocomplete()) dbg(ctx.log, `interaction REFUSED/FAILED (${Math.round(realMs() - started)} ms): ${e instanceof Error ? `${e.name}: ${e.message}` : e}`);
      // Already answered: there is nothing to tell the person, and a second answer would be refused too (see `SecondCopyWatch`).
      if (discordErrorCode(e) === ALREADY_ANSWERED) {
        ctx.log.debug('A press had already been answered', e);
        ctx.secondCopy?.answeredElsewhere();
        return;
      }
      // Discord had stopped waiting before the first answer reached it (it allows 3 seconds): there is no longer any way to answer.
      if (discordErrorCode(e) === TOO_LATE && !(interaction.isRepliable() && (interaction.deferred || interaction.replied))) {
        ctx.log.warn(`A press could not be answered in time (Discord waits 3 seconds; this had taken ${((realMs() - started) / 1000).toFixed(1)} s). Discord was slow, or the PC was.`);
        return;
      }
      await reportError(interaction, ctx.log, describeError(e, ctx.log));
    } finally {
      done();
    }
  }
}

/** Discord error 10062: Discord no longer knows this interaction (it was not answered in time). */
const TOO_LATE = 10062;

/** Slower than this is worth a line in the log: it is what a person waits for. */
export const SLOW_MS = 2_000;

/** Say in the log that something took a while (and nothing at all when it was quick), so what is slow can be seen from the log, not guessed at. */
export function noteIfSlow(log: Logger, what: string, ms: number, limit = SLOW_MS): void {
  if (ms >= limit) log.info(`Slow: ${what} took ${(ms / 1000).toFixed(1)} s`);
}

/** How long a reply may take before the person sees that the bot is working on it, and how often that is said again (Discord shows it for ten seconds). */
const TYPING_AFTER_MS = 700;
const TYPING_EVERY_MS = 8_000;

/**
 * Run `work` and, if it takes more than a moment, show "the bot is typing" in the channel until it is done: a person who sent a message to the bot
 * in a DM otherwise sees nothing at all while it asks Google, FsHub or Discord. A quick reply never shows it, so it costs no request.
 */
export async function whileTyping<T>(channel: { sendTyping?: () => Promise<unknown> } | null | undefined, work: () => Promise<T>): Promise<T> {
  if (!channel || typeof channel.sendTyping !== 'function') return work();
  const ping = () => void Promise.resolve(channel.sendTyping?.()).catch(() => undefined);
  let every: NodeJS.Timeout | null = null;
  const first = setTimeout(() => {
    ping();
    every = setInterval(ping, TYPING_EVERY_MS);
    every.unref?.();
  }, TYPING_AFTER_MS);
  first.unref?.();
  try {
    return await work();
  } finally {
    clearTimeout(first);
    if (every) clearInterval(every);
  }
}

const SECRETISH = /token|key|secret|password/i;

/** Debug build only: who did what, in one line. Option values that could be secrets are hidden. */
function describeInteraction(interaction: Interaction): string {
  const who = `user ${interaction.user.id} (${interaction.user.username})`;
  const where = interaction.guildId ? `guild ${interaction.guildId}` : 'DM';
  let what: string;
  if (interaction.isChatInputCommand()) {
    const flat = (opts: ReadonlyArray<{ name: string; type: number; value?: unknown; options?: ReadonlyArray<any> }>): string =>
      opts
        .map((o) => (o.options ? `${o.name} ${flat(o.options)}` : `${o.name}:${SECRETISH.test(o.name) ? '(hidden)' : String(o.value).slice(0, 80)}`))
        .join(' ');
    what = `/${interaction.commandName} ${flat(interaction.options.data as any)}`.trim();
  } else if (interaction.isMessageComponent() || interaction.isModalSubmit()) {
    what = `component ${interaction.customId.slice(0, 80)}`;
  } else {
    what = `type ${interaction.type}`;
  }
  const roles = (interaction.member as { roles?: unknown } | null)?.roles;
  const roleIds = Array.isArray(roles) ? roles : (roles as { cache?: { keys(): IterableIterator<string> } } | undefined)?.cache ? [...(roles as { cache: { keys(): IterableIterator<string> } }).cache.keys()] : null;
  const perms = interaction.memberPermissions;
  return `${what} by ${who} in ${where}; manage-server=${perms ? perms.has('ManageGuild') : 'unknown'}; member roles=${roleIds ? `[${roleIds.join(',')}]` : 'not available'}`;
}

async function reportError(interaction: Interaction, log: Logger, text: string): Promise<void> {
  try {
    if (interaction.isAutocomplete()) {
      await interaction.respond([]).catch(() => undefined);
      return;
    }
    if (!interaction.isRepliable()) return;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: `⚠️ ${text}`, embeds: [], components: [], allowedMentions: noPings });
    } else {
      await interaction.reply({ content: `⚠️ ${text}`, flags: MessageFlags.Ephemeral, allowedMentions: noPings });
    }
  } catch (e) {
    // The interaction token may have expired; nothing more we can do for this user.
    log.warn('Could not deliver an error message to the user', e);
  }
}

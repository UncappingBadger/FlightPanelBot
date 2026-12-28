import { AttachmentBuilder, EmbedBuilder, PermissionFlagsBits, type Client } from 'discord.js';
import { dbg } from '../util/debugBuild.js';
import type { Logger } from '../util/log.js';
import type { JobEvent, JobEvents, ReleasedNotice } from '../services/events.js';
import { legList, truncate } from '../util/format.js';
import type { PanelService } from './panel.js';
import type { AutoCompleted } from '../services/autoComplete.js';
import { autoCompletedMessage, backupTookOverMessage, noPings } from './ui.js';
import { appNow, since } from '../util/clock.js';
import { isUnknownMessage } from './errors.js';

const REASON: Record<ReleasedNotice['reason'], string> = {
  removed: 'is no longer listed, so your reservation was released',
  changed: 'changed (different route), so your reservation was released. Check the panel and reserve again if you still want it',
  admin: "was released by your airline's management",
  // A flight is cancelled by a manager, in the Cancel flight task or by writing CANCELLED in the sheet: the same message either way.
  cancelled: "has been cancelled by your airline's management, so your reservation was released. Please contact them for further details",
};

/** A server's members are listed this many at a time, and at most this many times (so a very large server is not read in full). */
const MEMBERS_PER_PAGE = 1000;
const MEMBER_PAGES = 10;
/** The most people one message to a role's members goes to. */
const MAX_RECIPIENTS = 25;
/** A list of a role's members is kept this long, so a run of messages to the same managers reads the server once. */
const MANAGERS_KEPT_MS = 10 * 60_000;
/** A list that could not be read is only kept this long, so a hiccup (or the intent being switched on) is not remembered for ten minutes. */
const UNREADABLE_KEPT_MS = 60_000;

/**
 * Who a message to an airline's managers goes to, and how that was found. `found` is how many members hold one of the roles, and `readable` is
 * false when the server's member list could not be read (so `found` is 0 whatever the roles). With nobody found, `ids` is the server's owner.
 */
export interface ManagerCheck {
  ids: string[];
  found: number;
  readable: boolean;
}

/** Redraws panels when jobs change, and tells people when a reservation of theirs is taken away. */
/** A message made of a title, a description and some fields, with a line at the foot. */
export interface EmbedMessage {
  title: string;
  description: string;
  fields: Array<{ name: string; value: string }>;
  footer: string;
}

/** The card for a message, cut to what Discord takes. */
export function embedOf(message: EmbedMessage): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle(truncate(message.title, 250))
    .setDescription(truncate(message.description, 4000))
    .addFields(message.fields.slice(0, 25).map((f) => ({ name: truncate(f.name, 250), value: truncate(f.value, 1020) })))
    .setFooter({ text: truncate(message.footer, 2000) })
    .setColor(0x2b6cb0);
}

export class Notifier {
  private readonly managerCache = new Map<string, { at: number; check: ManagerCheck }>();

  constructor(
    private readonly client: Client,
    private readonly panels: PanelService,
    private readonly log: Logger,
  ) {}

  subscribe(events: JobEvents): () => void {
    return events.subscribe((e) => this.handle(e));
  }

  /** Tell a pilot their flights were completed from FsHub. Best effort: closed DMs only mean they are not told. */
  async autoCompleted(discordId: string, done: AutoCompleted[]): Promise<void> {
    if (done.length === 0) return;
    try {
      const user = await this.client.users.fetch(discordId);
      await user.send({ content: autoCompletedMessage(done), allowedMentions: noPings });
    } catch (e) {
      this.log.debug(`Could not tell ${discordId} about flights completed from FsHub`, e);
    }
  }

  /** Tell the pilot who held a flight that it was completed for its backup instead. Best effort, and never switched off (it is about their own reservation). */
  async backupTookOver(done: AutoCompleted): Promise<void> {
    if (!done.replaced) return;
    try {
      const user = await this.client.users.fetch(done.replaced.discordId);
      await user.send({ content: backupTookOverMessage(done), allowedMentions: noPings });
    } catch (e) {
      this.log.debug(`Could not tell ${done.replaced.discordId} that ${done.view.job.code} was completed for its backup`, e);
    }
  }

  /**
   * Is this person in any server the bot is in? Discord only lets a bot message someone it shares a server with. A look-up that fails
   * for any other reason says nothing either way, so it counts as yes (the message is then simply tried).
   */
  async sharesServerWith(discordId: string): Promise<boolean> {
    let unsure = false;
    for (const guild of this.client.guilds.cache.values()) {
      try {
        await guild.members.fetch(discordId);
        return true;
      } catch (e) {
        const code = (e as { code?: unknown }).code;
        if (code === 10007 || code === 10013) continue; // Unknown Member / Unknown User: not in this one
        unsure = true;
      }
    }
    return unsure;
  }

  /**
   * A channel by its ID, as far as this bot can tell without asking Discord: its name, the server it is in, and whether the bot may write in
   * it. Null when it is in none of the servers the bot is in.
   */
  channelState(channelId: string): { name: string; guildId: string; canPost: boolean } | null {
    const channel = this.client.channels.cache.get(channelId);
    if (!channel || channel.isDMBased()) return null;
    const me = channel.guild.members.me;
    const canPost = !!me && channel.isSendable() && channel.permissionsFor(me).has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]);
    return { name: channel.name, guildId: channel.guildId, canPost };
  }

  /**
   * Why a card (an embed) can't be posted in a channel the bot has, in words, or null when nothing is in the way (or the bot has no such channel at all). A card
   * needs Embed Links on top of what a line of text needs, so a channel plain messages get through to may still refuse one.
   */
  cardProblem(channelId: string): string | null {
    const channel = this.client.channels.cache.get(channelId);
    if (!channel || channel.isDMBased()) return null;
    const me = channel.guild.members.me;
    if (!me || !channel.isSendable()) return `messages can't be sent in #${channel.name}`;
    const perms = channel.permissionsFor(me);
    const needed = [
      ['View Channel', PermissionFlagsBits.ViewChannel],
      ['Send Messages', PermissionFlagsBits.SendMessages],
      ['Embed Links', PermissionFlagsBits.EmbedLinks],
    ] as const;
    const missing = needed.filter(([, permission]) => perms?.has(permission) !== true).map(([name]) => name);
    return missing.length > 0 ? `the bot needs ${missing.join(' and ')} in #${channel.name}` : null;
  }

  /** Post in a channel, pinging nobody. False when it could not be done. */
  async post(channelId: string, content: string): Promise<boolean> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) return false;
      await channel.send({ content, allowedMentions: noPings });
      return true;
    } catch (e) {
      this.log.debug(`Could not post in channel ${channelId}`, e);
      return false;
    }
  }

  /**
   * Post a message made of a title, a description and some fields in a channel, pinging nobody. The message it landed as (with its ID, so the bot can change it later),
   * or null when it could not be done.
   */
  async postEmbed(channelId: string, message: EmbedMessage): Promise<{ id: string | null } | null> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) return null;
      const sent = (await channel.send({ embeds: [embedOf(message)], allowedMentions: noPings })) as { id?: unknown } | null | undefined;
      return { id: typeof sent?.id === 'string' && sent.id ? sent.id : null };
    } catch (e) {
      this.log.warn(`Discord would not take the post for channel ${channelId}`, e);
      return null;
    }
  }

  /**
   * Post a message made of a title, a description and some fields in a channel, editing the message already there (when `messageId` is given and the
   * message is still there and editable) instead of posting a new one. Pings nobody. The id to remember (the same one, when it was edited), or null
   * when it could not be posted or edited at all (a given id that is no longer a real message falls through to posting fresh).
   */
  async postOrEditEmbed(channelId: string, messageId: string | null, message: EmbedMessage): Promise<string | null> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) return null;
      if (messageId && 'messages' in channel) {
        const existing = await channel.messages.fetch({ message: messageId, force: true }).catch((e: unknown) => {
          if (isUnknownMessage(e)) return null;
          throw e;
        });
        if (existing && existing.editable) {
          await existing.edit({ embeds: [embedOf(message)], allowedMentions: noPings });
          return existing.id;
        }
        // Still there, but could not be edited (not a message of the bot's own, say): taken down rather than left behind as an
        // orphan once a fresh one is posted below. Best-effort: a channel the bot cannot manage messages in is no worse off than before.
        if (existing) await existing.delete().catch(() => undefined);
      }
      const sent = (await channel.send({ embeds: [embedOf(message)], allowedMentions: noPings })) as { id?: unknown } | null | undefined;
      return typeof sent?.id === 'string' && sent.id ? sent.id : null;
    } catch (e) {
      this.log.warn(`Discord would not take the post for channel ${channelId}`, e);
      return null;
    }
  }

  /** Take a posted embed down. A message that is gone already is not a failure. */
  async removeEmbed(channelId: string, messageId: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel || !('messages' in channel)) return;
      const existing = await channel.messages.fetch({ message: messageId, force: true }).catch((e: unknown) => {
        if (isUnknownMessage(e)) return null;
        throw e;
      });
      if (existing && existing.deletable) await existing.delete();
    } catch (e) {
      this.log.debug(`Could not take down a message in channel ${channelId}`, e);
    }
  }

  /** A person's Discord name (the name they show, or their username), or null when it can't be found. */
  async nameOf(discordId: string): Promise<string | null> {
    try {
      const user = await this.client.users.fetch(discordId);
      return user.globalName ?? user.username;
    } catch (e) {
      this.log.debug(`Could not look up the name of ${discordId}`, e);
      return null;
    }
  }

  /**
   * The people a message to an airline's managers goes to: the members of these roles. Discord only lets a bot list a server's members when "Server
   * Members Intent" is switched on for it in the Developer Portal (the bot does not ask for the intent itself, so it connects either way). When the list
   * cannot be read, or nobody in it has a role, or no role is set, the message goes to the server's owner instead, so a report is never lost.
   */
  async managerIds(guildId: string, roleIds: string[]): Promise<string[]> {
    return (await this.managerCheck(guildId, roleIds)).ids;
  }

  /** `managerIds` with how the people were found, so a screen can say who a report reaches and whether the roles could be looked up. */
  async managerCheck(guildId: string, roleIds: string[]): Promise<ManagerCheck> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) return { ids: [], found: 0, readable: true };
    const key = `${guildId}:${[...roleIds].sort().join(',')}`;
    const kept = this.managerCache.get(key);
    if (kept && since(kept.at, appNow()) < (kept.check.readable ? MANAGERS_KEPT_MS : UNREADABLE_KEPT_MS)) return kept.check;
    const ids = new Set<string>();
    let readable = true;
    if (roleIds.length > 0) {
      try {
        let after: string | undefined;
        for (let page = 0; page < MEMBER_PAGES; page++) {
          const members = await guild.members.list({ limit: MEMBERS_PER_PAGE, ...(after ? { after } : {}) });
          for (const m of members.values()) if (!m.user.bot && roleIds.some((r) => m.roles.cache.has(r))) ids.add(m.id);
          if (members.size < MEMBERS_PER_PAGE) break;
          after = members.lastKey();
        }
      } catch (e) {
        readable = false;
        this.log.warn(`Could not list the members of server ${guildId} to find its managers (switch on "Server Members Intent" for the bot in the Discord Developer Portal)`, e);
      }
    }
    const found = ids.size;
    if (found === 0 && guild.ownerId) ids.add(guild.ownerId);
    const check: ManagerCheck = { ids: [...ids].slice(0, MAX_RECIPIENTS), found, readable };
    this.managerCache.set(key, { at: appNow(), check });
    return check;
  }

  /** Send a person a private message. True if it went out, false if they could not be reached (closed DMs, an unknown user). */
  async dm(discordId: string, content: string): Promise<boolean> {
    try {
      const user = await this.client.users.fetch(discordId);
      await user.send({ content: truncate(content, 1990), allowedMentions: noPings });
      return true;
    } catch (e) {
      this.log.debug(`Could not send ${discordId} a private message`, e);
      return false;
    }
  }

  /** Send a person a private message with one file attached. True if it went out, false if they could not be reached. */
  async dmFile(discordId: string, content: string, file: { name: string; data: Buffer }): Promise<boolean> {
    try {
      const user = await this.client.users.fetch(discordId);
      await user.send({ content: truncate(content, 1990), files: [new AttachmentBuilder(file.data, { name: file.name })], allowedMentions: noPings });
      return true;
    } catch (e) {
      this.log.debug(`Could not send ${discordId} a private message with a file`, e);
      return false;
    }
  }

  async handle(event: JobEvent): Promise<void> {
    if (event.type === 'changed') {
      this.panels.schedule(event.panelId);
      return;
    }
    // Told to the airline's managers by the cover service, not to anyone from here.
    if (event.type === 'gave-up') return;
    if (event.type === 'backup-ended') {
      // A backup whose flight has nobody flying it any more (or is gone) is told, so they can take it themselves if they want it.
      const b = event.notice;
      if (b.reason === 'stood-down') return; // they did it themselves

      try {
        const user = await this.client.users.fetch(b.discordId);
        await user.send({
          content:
            b.reason === 'removed' || b.reason === 'cancelled'
              ? `Heads up: flight **${b.jobCode}**, which you were down as backup for, ${b.reason === 'cancelled' ? 'was cancelled by the airline' : 'is no longer listed'}, so your backup spot has ended.`
              : `Heads up: nobody is flying **${b.jobCode}** any more, and you were down as its backup. Your backup spot has ended, and the flight is open again: press **Reserve** on the panel if you want it.`,
          allowedMentions: noPings,
        });
      } catch (e) {
        this.log.debug(`Could not tell ${b.discordId} that a backup spot ended`, e);
      dbg(this.log, `backup-ended notice NOT DELIVERED to ${b.discordId}: ${b.jobCode} - ${e instanceof Error ? e.message : e}`);
      }
      return;
    }
    const n = event.notice;
    try {
      const user = await this.client.users.fetch(n.discordId);
      const legs = n.legNos.length === 1 ? `leg ${n.legNos[0]}` : `legs ${legList(n.legNos)}`;
      await user.send({ content: `Heads up: flight **${n.jobCode}** (${legs}) ${REASON[n.reason]}.`, allowedMentions: noPings });
      dbg(this.log, `release notice DELIVERED to ${n.discordId}: ${n.jobCode} ${legs} (${n.reason})`);
    } catch (e) {
      // Closed DMs or an unknown user; the panel is already right, so this is only a courtesy.
      this.log.debug(`Could not tell ${n.discordId} about a released reservation`, e);
      dbg(this.log, `release notice NOT DELIVERED to ${n.discordId}: ${n.jobCode} (${n.reason}) - ${e instanceof Error ? e.message : e}`);
    }
  }
}

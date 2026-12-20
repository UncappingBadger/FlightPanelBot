import {
  ActionRowBuilder,
  PermissionFlagsBits,
  PermissionsBitField,
  StringSelectMenuBuilder,
  type Client,
  type MessageActionRowComponentBuilder,
} from 'discord.js';
import type { RoleAccess, Store } from '../../db/store.js';
import { taskOf, type TaskDef } from '../../services/roleTasks.js';
import { plainText, truncate } from '../../util/format.js';
import type { Logger } from '../../util/log.js';
import { noPings } from '../ui.js';

/**
 * The message a role's channel holds: "What would you like to do?" and a drop-down of the tasks ticked for it. One message for each entry; it is
 * edited when the ticks change, and moved when the channel does. Everything after choosing a task is shown only to the person who chose it.
 */

/** What the bot needs in a channel to keep a menu there. */
export const MENU_PERMS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] as const;

export const menuTasks = (access: RoleAccess): TaskDef[] => access.tasks.map((id) => taskOf(id) as TaskDef).filter((t) => t.menu);

/** A drop-down holds at most this many choices. */
const MAX_CHOICES = 25;

/**
 * The tasks of a menu in as few drop-downs as hold them, each keeping whole groups together (the Flights tasks are never split between two). One drop-down
 * where they fit, as it always was; with more than 25 choices the groups are shared out in the order they come.
 */
export function menuRows(tasks: readonly TaskDef[]): TaskDef[][] {
  const rows: TaskDef[][] = [];
  const groups = [...new Set(tasks.map((t) => t.group))].map((g) => tasks.filter((t) => t.group === g));
  for (const group of groups) {
    for (let i = 0; i < group.length; i += MAX_CHOICES) {
      const part = group.slice(i, i + MAX_CHOICES);
      const last = rows.at(-1);
      if (last && last.length + part.length <= MAX_CHOICES) last.push(...part);
      else rows.push([...part]);
    }
  }
  return rows;
}

/** The menu message of an entry, or null when it has nothing to choose (only reports ticked). */
export function menuMessage(store: Store, access: RoleAccess): { content: string; components: ActionRowBuilder<MessageActionRowComponentBuilder>[]; allowedMentions: typeof noPings } | null {
  const tasks = menuTasks(access);
  if (tasks.length === 0) return null;
  const airlines = access.panelIds.map((id) => store.getPanel(id)?.airlineName).filter((name): name is string => Boolean(name));
  const forWhom = access.roleId === null ? 'the server owner and admins' : `<@&${access.roleId}>`;
  const covers = access.roleId === null ? 'every airline' : airlines.length > 0 ? airlines.map((a) => plainText(a)).join(', ') : 'no airline yet';
  return {
    content: [`**What would you like to do?**`, `For ${forWhom} · ${truncate(covers, 300)}. What you do next is shown only to you.`].join('\n'),
    components: menuRows(tasks).map((rowTasks, n, all) =>
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          // A message's components each need an ID of their own; whichever drop-down is used, the key after `menu` is the entry.
          .setCustomId(n === 0 ? `mgr:menu:${access.id}` : `mgr:menu:${access.id}:${n + 1}`)
          .setPlaceholder(all.length === 1 ? 'Choose a task' : truncate(`Choose a task: ${[...new Set(rowTasks.map((t) => t.group))].join(', ')}`, 150))
          .addOptions(rowTasks.map((t) => ({ label: truncate(t.label, 100), description: truncate(t.help, 100), value: t.id }))),
      ),
    ),
    allowedMentions: noPings,
  };
}

interface MenuChannel {
  isSendable?(): boolean;
  send(payload: unknown): Promise<{ id: string }>;
  messages: { fetch(id: string | { message: string; force: boolean }): Promise<{ edit(payload: unknown): Promise<unknown>; delete(): Promise<unknown> }> };
  permissionsFor?(who: unknown): { has(p: bigint): boolean } | null;
  guild?: { members: { me: unknown; fetchMe(): Promise<unknown> } };
}

/** Discord says the message or the channel is not there (any more). */
const gone = (e: unknown): boolean => [10003, 10008].includes(Number((e as { code?: unknown } | null)?.code));

const fingerprintKey = (id: number): string => `role-menu:${id}`;

export class ManagerMenus {
  /** Menus are changed one at a time, so two changes at the same moment cannot post the same menu twice. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: Store,
    private readonly client: Pick<Client, 'channels'>,
    private readonly log: Logger,
  ) {}

  private async channel(id: string): Promise<MenuChannel | null> {
    const channel = (await this.client.channels.fetch(id).catch(() => null)) as unknown as MenuChannel | null;
    return channel && channel.isSendable?.() !== false ? channel : null;
  }

  /** Why the bot cannot keep a menu in this channel, or null. */
  async cannotPostIn(channelId: string): Promise<string | null> {
    const channel = await this.channel(channelId);
    if (!channel) return "I can't see that channel, or I can't post in it.";
    if (!channel.permissionsFor || !channel.guild) return null;
    const me = channel.guild.members.me ?? (await channel.guild.members.fetchMe());
    const perms = channel.permissionsFor(me);
    const missing = MENU_PERMS.filter((p) => !perms?.has(p));
    return missing.length === 0 ? null : `I'm missing these permissions in that channel: ${new PermissionsBitField(missing).toArray().join(', ')}. Grant them in Discord, then save again.`;
  }

  /** Take a posted menu down (the entry was removed, or its menu is moving). Never throws. */
  async takeDown(channelId: string | null, messageId: string | null): Promise<void> {
    if (!channelId || !messageId) return;
    try {
      const channel = await this.channel(channelId);
      await (await channel?.messages.fetch(messageId))?.delete();
    } catch (e) {
      if (!gone(e)) this.log.warn('Could not delete an old task menu', e);
    }
  }

  /**
   * Make the channel show the entry's menu as it should be now: post it, edit it, or delete it when there is nothing to choose. A message that was
   * deleted by hand is posted again. Returns what went wrong, in words, or null.
   */
  publish(accessId: number): Promise<string | null> {
    const next = this.queue.then(() => this.publishNow(accessId));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async publishNow(accessId: number): Promise<string | null> {
    const access = this.store.getRoleAccess(accessId);
    if (!access) return null;
    const message = menuMessage(this.store, access);
    try {
      if (!message || !access.channelId) {
        await this.takeDown(access.channelId, access.messageId);
        this.store.setRoleMessage(access.id, null);
        this.store.deleteKv(fingerprintKey(access.id));
        return null;
      }
      const print = JSON.stringify([access.channelId, message.content, message.components.map((c) => c.toJSON())]);
      const channel = await this.channel(access.channelId);
      if (!channel) return "I can't see the channel chosen for this menu, or I can't post in it.";
      if (access.messageId) {
        try {
          // Discord is asked itself: the bot is not told when a person deletes a message, so the copy discord.js holds would "find" a menu that is gone.
          const posted = await channel.messages.fetch({ message: access.messageId, force: true });
          // Nothing is edited when nothing changed, so a restart does not mark every menu as edited.
          if (this.store.getKv(fingerprintKey(access.id)) !== print) await posted.edit(message);
          this.store.setKv(fingerprintKey(access.id), print);
          return null;
        } catch (e) {
          if (!gone(e)) throw e;
        }
      }
      const sent = await channel.send(message);
      this.store.setRoleMessage(access.id, sent.id);
      this.store.setKv(fingerprintKey(access.id), print);
      return null;
    } catch (e) {
      this.log.warn('Could not post a task menu', e);
      return "I couldn't post the menu in that channel. Check that I can see it and send messages there, then save again.";
    }
  }

  /** At startup: every menu is where it should be and says what it should. */
  async restore(): Promise<void> {
    for (const access of this.store.listAllRoleAccess()) {
      if (!access.channelId) continue;
      const problem = await this.publish(access.id);
      if (problem) this.log.warn(`A task menu could not be shown: ${problem}`);
    }
  }
}

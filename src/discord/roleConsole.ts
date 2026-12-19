import { ChannelType, PermissionFlagsBits, type Guild } from 'discord.js';
import type { RoleAccess, Store } from '../db/store.js';
import { isTaskId, orderTasks, OWNER_ENTRY_NAME, taskOf, TASKS, type TaskDef, type TaskId } from '../services/roleTasks.js';
import { SettingsError } from '../services/airlineSettings.js';
import type { ManagerMenus } from './manager/menu.js';

/** What the "Who can do what" section of the host's settings page shows and saves. */

export interface RoleEntryView {
  id: number | null;
  /** The built-in entry for the server's owner and admins. */
  owner: boolean;
  roleId: string | null;
  name: string;
  channelId: string | null;
  panelIds: number[];
  tasks: TaskId[];
}

export interface RolesView {
  tasks: readonly TaskDef[];
  entries: RoleEntryView[];
  airlines: Array<{ id: number; name: string }>;
  roles: Array<{ id: string; name: string }>;
  channels: Array<{ id: string; name: string }>;
}

export interface RoleSave {
  guild: string;
  /** Null for the owner and admins entry. */
  roleId: string | null;
  channelId: string;
  panelIds: number[];
  tasks: string[];
}

export interface RoleSaved {
  entry: RoleEntryView;
  /** Things that were saved but that the owner should know about. */
  warnings: string[];
}

const POSTING_TYPES: ReadonlySet<number> = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

export interface RoleConsoleDeps {
  store: Store;
  menus: ManagerMenus;
  guild(id: string): Promise<Guild | null>;
  now(): number;
}

export class RoleConsole {
  constructor(private readonly deps: RoleConsoleDeps) {}

  private async guildOf(id: string): Promise<Guild> {
    const guild = id ? await this.deps.guild(id) : null;
    if (!guild) throw new SettingsError("I'm not in that server (any more). Choose another, or add the bot to it again.", 404);
    return guild;
  }

  private entryView(guild: Guild, a: RoleAccess): RoleEntryView {
    return {
      id: a.id,
      owner: a.roleId === null,
      roleId: a.roleId,
      name: a.roleId === null ? OWNER_ENTRY_NAME : `@${guild.roles.cache.get(a.roleId)?.name ?? 'a deleted role'}`,
      channelId: a.channelId,
      panelIds: a.panelIds,
      tasks: a.tasks,
    };
  }

  async view(guildId: string): Promise<RolesView> {
    const guild = await this.guildOf(guildId);
    const entries = this.deps.store.listRoleAccess(guild.id).map((a) => this.entryView(guild, a));
    // The owner and admins entry is always offered, set up or not.
    if (!entries.some((e) => e.owner)) entries.unshift({ id: null, owner: true, roleId: null, name: OWNER_ENTRY_NAME, channelId: null, panelIds: this.deps.store.listPanels(guild.id).map((p) => p.id), tasks: TASKS.map((t) => t.id) });
    return {
      tasks: TASKS,
      entries,
      airlines: this.deps.store.listPanels(guild.id).map((p) => ({ id: p.id, name: p.airlineName })),
      roles: [...guild.roles.cache.values()]
        .filter((r) => !r.managed && r.id !== guild.id)
        .sort((a, b) => b.position - a.position)
        .map((r) => ({ id: r.id, name: r.name })),
      channels: [...guild.channels.cache.values()]
        .filter((c) => POSTING_TYPES.has(c.type))
        .sort((a, b) => ((a as { rawPosition?: number }).rawPosition ?? 0) - ((b as { rawPosition?: number }).rawPosition ?? 0))
        .map((c) => ({ id: c.id, name: c.name })),
    };
  }

  /** Save one entry and post or update its menu. Everything is checked first, so a refused save changes nothing. */
  async save(req: RoleSave): Promise<RoleSaved> {
    const { store, menus, now } = this.deps;
    const guild = await this.guildOf(req.guild);
    const owner = req.roleId === null;
    let roleName = OWNER_ENTRY_NAME;
    if (!owner) {
      if (req.roleId === guild.id) throw new SettingsError('Choose one role. @everyone would let every member do these things.');
      const role = guild.roles.cache.get(req.roleId as string);
      if (!role || role.managed) throw new SettingsError('Choose a Discord role first.');
      roleName = `@${role.name}`;
    }
    const mine = new Set(store.listPanels(guild.id).map((p) => p.id));
    const panelIds = [...new Set(req.panelIds)].filter((id) => mine.has(id));
    const tasks = orderTasks(req.tasks.filter(isTaskId));
    if (!owner) {
      // A role may be made before there is any airline only to add the first one.
      if (panelIds.length === 0 && (mine.size > 0 || tasks.some((t) => t !== 'panel-add'))) throw new SettingsError('Tick at least one airline.');
      if (tasks.length === 0) throw new SettingsError('Tick at least one thing this role can do.');
    }
    const channel = guild.channels.cache.get(req.channelId);
    if (!channel || !POSTING_TYPES.has(channel.type)) throw new SettingsError('Choose a channel.');
    const cannot = await menus.cannotPostIn(channel.id);
    if (cannot) throw new SettingsError(cannot);

    const before = store.findRoleAccess(guild.id, req.roleId);
    // A menu that is moving is taken down where it was.
    if (before?.channelId && before.channelId !== channel.id) {
      await menus.takeDown(before.channelId, before.messageId);
      store.setRoleMessage(before.id, null);
    }
    const saved = store.saveRoleAccess({ guildId: guild.id, roleId: req.roleId, channelId: channel.id, panelIds, tasks, now: now() });
    const warnings: string[] = [];
    const problem = await menus.publish(saved.id);
    if (problem) warnings.push(problem);
    if (!owner) {
      const sees = (channel as unknown as { permissionsFor?(r: string): { has(p: bigint): boolean } | null }).permissionsFor?.(req.roleId as string);
      if (sees && !sees.has(PermissionFlagsBits.ViewChannel)) warnings.push(`Members of ${roleName} can't see #${channel.name}. Give the role access to that channel in Discord.`);
      if (saved.tasks.every((t) => t === 'reports')) warnings.push('No menu is posted for this role, because receiving reports is all it does.');
      else if (saved.tasks.every((t) => taskOf(t)?.menu === false)) warnings.push('No menu is posted for this role: it only receives things (reports, flights pilots gave up, or aircraft that need servicing).');
      if (saved.tasks.includes('pay') && !guild.roles.cache.get(req.roleId as string)?.mentionable && !(await this.canMentionAnyone(guild, channel))) {
        warnings.push(`The daily pay notice may not ping ${roleName}. In Discord, make the role mentionable, or give me "Mention Everyone" in #${channel.name}.`);
      }
      if (saved.tasks.includes('cover') && !guild.roles.cache.get(req.roleId as string)?.mentionable && !(await this.canMentionAnyone(guild, channel))) {
        warnings.push(`The notice that a pilot gave up a flight may not ping ${roleName}. In Discord, make the role mentionable, or give me "Mention Everyone" in #${channel.name}.`);
      }
      if (saved.tasks.includes('service') && !guild.roles.cache.get(req.roleId as string)?.mentionable && !(await this.canMentionAnyone(guild, channel))) {
        warnings.push(`The notice that an aircraft needs servicing may not ping ${roleName}. In Discord, make the role mentionable, or give me "Mention Everyone" in #${channel.name}.`);
      }
      if (saved.tasks.includes('reports')) warnings.push('To send reports to the members of a role, "Server Members Intent" has to be on for the bot (Discord Developer Portal, Bot). Without it, reports go to the server owner.');
    }
    return { entry: this.entryView(guild, store.getRoleAccess(saved.id) as RoleAccess), warnings };
  }

  private async canMentionAnyone(guild: Guild, channel: unknown): Promise<boolean> {
    const asks = channel as { permissionsFor?(who: unknown): { has(p: bigint): boolean } | null };
    if (!asks.permissionsFor) return true;
    const me = guild.members?.me ?? (await guild.members?.fetchMe().catch(() => null));
    return me ? Boolean(asks.permissionsFor(me)?.has(PermissionFlagsBits.MentionEveryone)) : true;
  }

  /** Make every menu say what it should now (an airline was added or removed, say). */
  async refreshMenus(): Promise<void> {
    await this.deps.menus.restore();
  }

  /** Remove an entry and its menu. */
  async remove(guildId: string, id: number): Promise<void> {
    const guild = await this.guildOf(guildId);
    const entry = this.deps.store.getRoleAccess(id);
    if (!entry || entry.guildId !== guild.id) throw new SettingsError('That role is not set up any more. Reload the page.', 404);
    await this.deps.menus.takeDown(entry.channelId, entry.messageId);
    this.deps.store.deleteKv(`role-menu:${entry.id}`);
    this.deps.store.deleteRoleAccess(entry.id);
  }
}

import type { ChatInputCommandInteraction, Guild, User } from 'discord.js';
import { UserError } from './errors.js';

/**
 * What the `/setup` code is run with when nobody typed the command: the settings page's tabs and the task menus in Discord. It reads the values it is
 * given as if they were the command's options, and keeps what the command replies. Whoever calls this has already checked that the person may do it.
 */

export interface CommandReply {
  content?: string;
  components?: unknown[];
  files?: Array<{ attachment?: unknown; name?: string | null }>;
}

export interface CommandRunSpec {
  sub: string;
  guild: Guild;
  /** Who is doing it: their name is in what pilots are told, and in the log. */
  user: User;
  channelId: string | null;
  /** By the option's name. */
  values: ReadonlyMap<string, unknown>;
  /** Where a preview with buttons goes, when it cannot go in the reply. */
  previewTo?: 'dm';
}

export function commandInteraction(spec: CommandRunSpec): { interaction: ChatInputCommandInteraction; replies: CommandReply[] } {
  const replies: CommandReply[] = [];
  const get = (name: string, required?: boolean) => {
    const v = spec.values.get(name);
    if (v === undefined && required) throw new UserError(`${name.charAt(0).toUpperCase()}${name.slice(1)} is needed.`);
    return v ?? null;
  };
  const keep = async (p: CommandReply) => void replies.push(p);
  const interaction = {
    user: spec.user,
    guild: spec.guild,
    guildId: spec.guild.id,
    channelId: spec.channelId,
    member: { roles: [] },
    memberPermissions: { has: () => true },
    deferred: false,
    replied: false,
    previewTo: spec.previewTo,
    options: { getSubcommand: () => spec.sub, getString: get, getInteger: get, getNumber: get, getBoolean: get, getUser: get, getChannel: get, getAttachment: get, getRole: get, getFocused: () => '' },
    deferReply: async () => undefined,
    editReply: keep,
    reply: keep,
    followUp: keep,
  } as unknown as ChatInputCommandInteraction;
  return { interaction, replies };
}

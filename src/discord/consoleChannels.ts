import { ChannelType, type Guild } from 'discord.js';

/** Channel types a settings-page console can post a report or panel into. */
export const POSTING_TYPES: ReadonlySet<number> = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

/** The channels of a server a console can offer to post into, in their on-server order. */
export function postableChannelsOf(guild: Guild): Array<{ id: string; name: string }> {
  return [...guild.channels.cache.values()]
    .filter((c) => POSTING_TYPES.has(c.type))
    .sort((a, b) => ((a as { rawPosition?: number }).rawPosition ?? 0) - ((b as { rawPosition?: number }).rawPosition ?? 0))
    .map((c) => ({ id: c.id, name: c.name }));
}

/** Capitalises the first letter and ends the text with a full stop. */
export const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

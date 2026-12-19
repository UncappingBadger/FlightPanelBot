import type { Panel, Store } from '../db/store.js';
import type { TaskId } from '../services/roleTasks.js';
import { rolesFor } from './roleAccess.js';

/**
 * The channels set up to be told about something (a task nobody has to press a menu for: a flight given up, an aircraft that needs servicing), with the
 * roles to ping in each: the channel of every role ticked for the task on this airline, or, where no role is, the channel of the server's owner and
 * admins (which covers every task).
 */
export function taskChannels(store: Store, panel: Panel, task: TaskId): Map<string, string[]> {
  const channels = new Map<string, string[]>();
  for (const a of store.listRoleAccess(panel.guildId)) {
    if (!a.channelId || !a.tasks.includes(task) || !a.panelIds.includes(panel.id)) continue;
    const roles = channels.get(a.channelId) ?? [];
    if (a.roleId !== null) roles.push(a.roleId);
    channels.set(a.channelId, roles);
  }
  // Where a role is asked, the owner's own channel is not asked as well.
  if (rolesFor(store, panel.guildId, task, panel.id).length > 0) for (const [id, roles] of channels) if (roles.length === 0) channels.delete(id);
  return channels;
}

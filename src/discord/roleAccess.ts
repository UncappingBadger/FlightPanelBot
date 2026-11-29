import type { Interaction } from 'discord.js';
import type { RoleAccess, Store } from '../db/store.js';
import type { TaskId } from '../services/roleTasks.js';
import { isAdmin, memberHasRole } from './guard.js';

/**
 * Who may do what. The server's owner and anyone with Manage Server may do everything. Anyone else may do what is ticked for a role they hold, for the
 * airlines that role covers. Nothing here is remembered between presses: it is read each time, so unticking a box takes effect at once.
 */

/** A person as far as permissions go: an admin, or the roles they hold. */
export interface Standing {
  admin: boolean;
  hasRole(roleId: string): boolean;
}

/** The standing of whoever made an interaction in a server. */
export const standingOfInteraction = (interaction: Interaction): Standing => ({
  admin: isAdmin(interaction),
  hasRole: (roleId) => memberHasRole(interaction, roleId),
});

/** May they do this task (for this airline, when one is given)? */
export function mayDo(store: Store, guildId: string, who: Standing, task: TaskId, panelId?: number): boolean {
  if (who.admin) return true;
  return store.listRoleAccess(guildId).some((a) => a.roleId !== null && who.hasRole(a.roleId) && a.tasks.includes(task) && (panelId === undefined || a.panelIds.includes(panelId)));
}

/** May they use this entry's menu at all? */
export function holdsEntry(access: RoleAccess, who: Standing): boolean {
  return who.admin || (access.roleId !== null && who.hasRole(access.roleId));
}

/** The roles of a server that are ticked for a task on an airline. */
export function rolesFor(store: Store, guildId: string, task: TaskId, panelId: number): string[] {
  return store
    .listRoleAccess(guildId)
    .filter((a) => a.roleId !== null && a.tasks.includes(task) && a.panelIds.includes(panelId))
    .map((a) => a.roleId as string);
}

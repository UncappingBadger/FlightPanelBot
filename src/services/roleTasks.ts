/**
 * The things a role can be allowed to do. The settings page makes its tick boxes from this list and the Discord menu its choices, so the two
 * cannot drift apart. The words are what people read: plain, and the same in both places.
 */

export type TaskId =
  | 'pay'
  | 'write'
  | 'pay-setup'
  | 'safety'
  | 'reports'
  | 'ferry'
  | 'refresh'
  | 'release'
  | 'cancel-flight'
  | 'divert'
  | 'cover'
  | 'service'
  | 'import'
  | 'sheet'
  | 'clear-sheet'
  | 'import-schedule'
  | 'numbers'
  | 'panel-add'
  | 'panel-remove'
  | 'panel-look'
  | 'panel-who'
  | 'pilot-id'
  | 'fshub'
  | 'live'
  | 'departures'
  | 'reminders'
  | 'market'
  | 'weather'
  | 'hubs';

export interface TaskDef {
  id: TaskId;
  /** The heading it sits under. */
  group: string;
  label: string;
  /** A short line saying what it covers, where the label alone does not. */
  help: string;
  /** It acts on one airline (asked for in the menu when the role covers several), or on the whole server. */
  scope: 'airline' | 'server';
  /** Whether it is a choice in the Discord menu. (Receiving reports is not something a person does.) */
  menu: boolean;
}

const task = (id: TaskId, group: string, label: string, help: string, scope: 'airline' | 'server' = 'airline', menu = true): TaskDef => ({ id, group, label, help, scope, menu });

export const TASKS: readonly TaskDef[] = [
  task('pay', 'Pay', 'Pay pilots', 'Check the pay list, change it and send the money'),
  task('write', 'Pay', 'Add profit and pay to the sheet', 'Company profit, pilot pay and safety deductions; their channel also gets the management report of the Operations Update, unless another channel is chosen for it'),
  task('pay-setup', 'Pay', 'Change how pay works', 'Bank account, start date, daily pay list, test payment'),
  task('safety', 'Pay', 'Change hard landing pay cuts', 'Landing limits and how much pay a hard landing costs'),
  task('reports', 'Pay', 'Receive hard landing reports', 'Sent to them by direct message', 'airline', false),

  task('refresh', 'Flights', 'Update the flight list now', 'Read the flights again and redraw the panel'),
  task('release', 'Flights', 'Remove a pilot from a flight', 'The pilot is told, and the flight opens again; also removes a ferry flight'),
  task('cancel-flight', 'Flights', 'Cancel flight', "Cancel a flight: its pilot is taken off and told, and the sheet is marked CANCELLED and ticked"),
  task('divert', 'Flights', 'Complete a flight that diverted', "Mark a pilot's flight completed when it diverted and FsHub did not show it whole; the pilot is told"),
  task('cover', 'Flights', 'Acknowledge a flight a pilot gave up', "Posted alongside Doris's daily lines once its window is open, pinging the pilot who gave it up and any backup, so someone can be found to fly it", 'airline', false),
  task('service', 'Flights', 'Be told when an aircraft needs servicing', 'Posted in their channel, by tail number: 10, 5 and 1 hours before its 100-hour check is due, and when its internal or external wear and tear reaches 75% and 90%', 'airline', false),
  task('ferry', 'Flights', 'Manage ferry flights', 'Asked in their channel to approve or deny each ferry; add one by direct message (add ferry); change a route, give one to a pilot or remove one'),
  task('import', 'Flights', 'Upload a flight list', 'Load a file of flights, or get an example file'),
  task('sheet', 'Flights', 'Change the Google Sheet connection', 'Which sheet is read, and whether names are written to it'),
  task('clear-sheet', 'Flights', 'Clear sheet', 'Remove every flight and its pay from the sheet; headings and formatting stay; a backup comes to you'),
  task('import-schedule', 'Flights', 'Import schedule', "Add a week of flights from the contract's CSV file to the sheet, one week at a time"),
  task('numbers', 'Flights', 'Turn automatic flight numbers on or off', 'Flight numbers taken from Aeroconomy'),

  task('panel-add', 'Flight panels', 'Add or move a flight panel', 'Create an airline panel, or change its channel', 'server'),
  task('panel-remove', 'Flight panels', 'Delete a flight panel', 'Its flights and reservations are deleted too'),
  task('panel-look', 'Flight panels', 'Change how the panel looks', 'Layout, days shown, where completed flights go'),
  task('panel-who', 'Flight panels', 'Choose who can reserve flights', 'A role, or everyone who can see the panel'),

  task('pilot-id', 'Pilots', "Correct a pilot's FsHub ID", 'The pilot is told', 'server'),
  task('fshub', 'Pilots', 'Change the FsHub connection', "The airline's FsHub link and automatic completion"),
  task('live', 'Pilots', 'Turn live flight tracking on or off', 'Follow flights while they are in the air'),
  task('departures', 'Pilots', 'Change late departure warnings', 'When a pilot is warned to take off'),
  task('reminders', 'Pilots', 'Change daily reminders', 'Who is pinged about flights with no pilot'),

  task('market', 'Server boards', 'Change the market price board', 'Turn it on, move it or remove it', 'server'),
  task('weather', 'Server boards', 'Change the airport weather board', 'Turn it on, move it, choose airports', 'server'),
  task('hubs', 'Server boards', 'Change the hubs board', 'Turn it on, move it, add or remove hubs, see route ideas', 'server'),
];

const BY_ID = new Map<string, TaskDef>(TASKS.map((t) => [t.id, t]));

export const taskOf = (id: string): TaskDef | null => BY_ID.get(id) ?? null;

export const isTaskId = (id: unknown): id is TaskId => typeof id === 'string' && BY_ID.has(id);

/** The tasks given, in the order of the list, without any that are not tasks. */
export const orderTasks = (ids: readonly string[]): TaskId[] => TASKS.filter((t) => ids.includes(t.id)).map((t) => t.id);

export const ALL_TASKS: readonly TaskId[] = TASKS.map((t) => t.id);

/** What the built-in entry for the server's owner and admins is called. */
export const OWNER_ENTRY_NAME = 'Server owner and admins';

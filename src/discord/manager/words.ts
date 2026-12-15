import { taskOf, type TaskId } from '../../services/roleTasks.js';

/**
 * The `/setup` code explains itself in the words of the commands it used to be (`/setup sheet`, `mode:off`). In a task menu those commands do not
 * exist, so what it says is put into the menu's words before anyone sees it.
 */

/** Which task of the menu does what each `/setup` part did. */
const TASK_OF_SUB: Record<string, TaskId> = {
  'panel-add': 'panel-add',
  'panel-role': 'panel-who',
  'panel-remove': 'panel-remove',
  panels: 'panel-look',
  import: 'import',
  template: 'import',
  sheet: 'sheet',
  writeback: 'sheet',
  fshub: 'fshub',
  refresh: 'refresh',
  'id-add': 'pilot-id',
  reminders: 'reminders',
  window: 'panel-look',
  completed: 'panel-look',
  layout: 'panel-look',
  'depart-warning': 'departures',
  'live-tracking': 'live',
  'safety-pay': 'safety',
  'flight-numbers': 'numbers',
  profit: 'write',
  market: 'market',
  weather: 'weather',
  hubs: 'hubs',
  release: 'release',
};

const named = (task: TaskId): string => `**${(taskOf(task) as { label: string }).label}**`;

/** A command, a `name:value` option, or "the `x` option": anything that only made sense when it was typed. A web address (`https://...`) is not one. */
const COMMANDISH = /`\/(?:setup|payroll)\b[^`]*`|\/(?:setup|payroll)\b|`[a-z][a-z-]*:(?!\/\/)[^`]*`|\bthe `[a-z-]+` option\b/;

/** A sentence that only says how to change something: the screen it is shown on already offers the change. */
const HOW_TO_CHANGE = /^(?:Change|Switch|Turn|Put|Add `|Give `|`\/setup)/;

const capital = (s: string): string => (s ? `${s.charAt(0).toUpperCase()}${s.slice(1)}` : s);

function translate(text: string): string {
  return text
    .replace(/`\/payroll (?:settings|accounts|test-transfer)[^`]*`|\/payroll (?:settings|accounts|test-transfer)\b/g, named('pay-setup'))
    .replace(/`\/payroll[^`]*`|\/payroll(?: run| history)?\b/g, named('pay'))
    .replace(/`\/setup ([a-z-]+)[^`]*`|\/setup ([a-z][a-z-]*)/g, (_m, a: string | undefined, b: string | undefined) => {
      const task = TASK_OF_SUB[a ?? b ?? ''];
      return task ? named(task) : 'the settings page';
    })
    .replace(/`\/setup`|\/setup\b/g, 'the settings page')
    .replace(/\bthe `([a-z-]+)` option\b/g, (_m, name: string) => `the ${name.replace(/-/g, ' ')} box`)
    .replace(/`([a-z][a-z-]*):(?!\/\/)([^`]*)`/g, (_m, name: string, value: string) => (value ? `**${capital(value)}**` : `**${capital(name.replace(/-/g, ' '))}**`));
}

/**
 * Put a reply into the menu's words. After something that worked, sentences that only say how to change it are left out; after a refusal everything is
 * kept, since it may be what has to be done next.
 */
export function menuWords(text: string, ok = true): string {
  return text
    .split('\n')
    .map((line) => {
      if (!COMMANDISH.test(line)) return line;
      // A bracketed aside that names a command goes whole.
      const trimmed = line.replace(/\s*\((?:[^()]|\([^()]*\))*(?:\/setup|\/payroll|`[a-z-]+:(?!\/\/))(?:[^()]|\([^()]*\))*\)/g, '');
      if (!ok) return translate(trimmed);
      const kept = trimmed.split(/(?<=[.!?])\s+(?=[A-Z`*⚠])/).filter((sentence) => !(HOW_TO_CHANGE.test(sentence) && COMMANDISH.test(sentence)));
      return translate(kept.join(' '));
    })
    .filter((line, i, all) => line.trim() !== '' || (i > 0 && (all[i - 1] ?? '').trim() !== ''))
    .join('\n')
    .trim();
}

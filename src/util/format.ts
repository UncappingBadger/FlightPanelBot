export type TimestampStyle = 't' | 'T' | 'd' | 'D' | 'f' | 'F' | 'R';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** A flight number with its day on the end, in the aviation way: `SKY123` on 12 November (UTC) is `SKY123-12NOV`, for when the same
 *  number is flown on several days and needs telling apart. */
export function daySuffixedNumber(number: string, atMs: number): string {
  const day = new Date(atMs);
  return `${number}-${String(day.getUTCDate()).padStart(2, '0')}${MONTHS[day.getUTCMonth()]}`;
}

/** Discord renders these in each viewer's own locale and timezone. */
export function ts(ms: number, style: TimestampStyle = 'f'): string {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/** A length of time in words: "45 min", "2 h", "1 h 58 min". */
export function durationText(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = Math.max(0, max - 1);
  // An emoji is two code units: cutting between them would leave a broken character on the end.
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut--;
  return `${text.slice(0, cut)}…`;
}

/** A sentence put in brackets inside another: without its own full stop, so it never reads "(...read.)." */
export function aside(sentence: string): string {
  return sentence.trim().replace(/\.+$/, '');
}

export function mention(discordId: string): string {
  return `<@${discordId}>`;
}

/**
 * Text that came from outside (a name typed into a spreadsheet) made safe to show: Discord markdown
 * and mention syntax is neutralised so it can only ever look like plain text.
 */
export function plainText(text: string): string {
  return text.replace(/([\\*_~`|<>[\]()])/g, '\\$1').replace(/@/g, '@\u200b');
}

export function airlineLabel(a: { name: string; abbr: string | null }): string {
  return a.abbr ? `${a.name} (${a.abbr})` : a.name;
}

/** "EGLL → EGKK". */
export function legText(l: { dep: string; arr: string }): string {
  return `${l.dep} → ${l.arr}`;
}

/** "1", "1 and 3", "1, 2 and 4". */
export function legList(legNos: number[]): string {
  const sorted = [...legNos].sort((a, b) => a - b).map(String);
  if (sorted.length <= 1) return sorted.join('');
  return `${sorted.slice(0, -1).join(', ')} and ${sorted[sorted.length - 1]}`;
}

/** A whole route as one line: a chain when the legs connect, otherwise the legs separated by commas. */
export function routeText(legs: Array<{ dep: string; arr: string }>): string {
  if (legs.length === 0) return '';
  const connected = legs.every((l, i) => i === 0 || (legs[i - 1] as { arr: string }).arr === l.dep);
  if (connected) return [legs[0]!.dep, ...legs.map((l) => l.arr)].join(' → ');
  return legs.map(legText).join(', ');
}

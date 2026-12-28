import type { Store } from '../db/store.js';
import { silentLogger, type Logger } from '../util/log.js';
import { appNow } from '../util/clock.js';

/**
 * A short, silly note to one person, once a day at a random time, written by the airline's scheduler ("Kevin") in the character the
 * community has given him. It does nothing unless a host sets a Discord user ID (settings.json or DAILY_NOTE_USER_ID); only that one
 * person is ever messaged, and they can turn it off by replying to a note (`fire kevin`) and back on with `rehire kevin`.
 *
 * The notes are all in good fun: coffee, breaks, shirts, overwork, pilots, and the lore of Kevins past.
 */

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A note is not sent if the bot was off for longer than this past the planned time: a fresh time is planned instead. */
export const STALE_AFTER_MS = 3 * HOUR;
/** After a note that could not be delivered (closed direct messages), try again after this long, until the window ends. */
const RETRY_MS = 30 * MIN;

export type SendNote = (userId: string, content: string) => Promise<boolean>;

export interface DailyNoteOptions {
  store: Store;
  target: { userId: string; fromHour: number; toHour: number };
  send: SendNote;
  /** The airline's name for the note to use, where it can be found; null to say "the airline". */
  airlineName?: () => Promise<string | null>;
  /**
   * Whether the bot can reach the person at all (whether they share a server with it, since Discord does not let a bot message anyone
   * else). When it says no, no attempt is made and the note waits for tomorrow; when it fails, an attempt is made anyway.
   */
  reachable?: (userId: string) => Promise<boolean>;
  now?: () => number;
  /** 0 up to but not including 1; replaceable so tests are not random. */
  random?: () => number;
  logger?: Logger;
}

/** What the person types to turn the notes off, and on again. */
export const FIRE_KEVIN = /^\s*fire\s+kevin[\s.!?]*$/i;
export const REHIRE_KEVIN = /^\s*(?:re-?hire|hire)\s+kevin[\s.!?]*$/i;

const KV = { off: 'daily.off', gen: 'daily.gen', next: 'daily.next', last: 'daily.last', sent: 'daily.sent', bag: 'daily.bag' } as const;

const OFF_LINE = "_Reply `fire kevin` to fire me. (It won't be the first time.)_";
const OFF_LINE_LATER = '_Reply `fire kevin` to fire me too._';

/** The notes. `{airline}` becomes the airline's name. Keep each short, kind underneath, and clean. */
export const NOTES: readonly string[] = [
  // coffee
  "The coffee machine jammed again. I did what any professional would do: filed a grievance against the machine directly.",
  "Coffee update: there is none. Morale update: see above.",
  "I've measured my day in coffees. Today was a zero-coffee day. Today has therefore not happened.",
  "Someone's been 'borrowing' my coffee. I've started labelling the mug. The label says 'or else'.",
  "Brewed a pot so strong it is technically a structural component of the kitchen now.",
  "Request submitted: a second coffee machine. Request denied. Request resubmitted, angrier.",
  "I run this airline on caffeine and spite, roughly in that order, roughly.",
  "The coffee machine and I have an understanding. It understands I will replace it. It remains unmoved.",
  "Decaf has been spotted in the kitchen. I've reported it to the proper authorities. I am the proper authorities.",
  "Day four of rationing the coffee. Scheduling accuracy has dropped accordingly. Connect the dots, Boss.",

  // breaks
  "On my break. It is a short break. It began on Monday.",
  "Break report: taken, extended, regretted, repeated.",
  "I'm entitled to breaks between breaks. It's in my contract. I wrote the contract.",
  "Technically still on my fifteen minutes. Technically time is a construct.",
  "Filed my flight plan to the break room. ETA: whenever I feel like it. ETD: also that.",
  "My chair reclines further than my enthusiasm for Mondays.",
  "I've been told my breaks are frequent. I've told management my patience is finite.",
  "Taking five. The five is generous with itself.",

  // overworked
  "I schedule flights, chase pilots, and apparently now also do public relations, given how often I'm explaining myself.",
  "Today's list had four items. I did none of them and invented three more urgent ones. Efficient, really.",
  "I am, once again, the only person who noticed the clash. I am also, once again, the only one fixing it.",
  "Running {airline} on spreadsheets, nerve, and the quiet certainty that nobody is reading the panel.",
  "I've answered 'check the panel' so many times today I'm considering it as a ringtone.",
  "Scheduling update: fixed a clash. It immediately caused a different, more interesting clash. We live, we learn, we despair.",
  "Working weekend again. Unpaid, unasked, and somehow still my fault by Monday.",
  "I do roughly nine jobs here. I get credit for roughly none of them, which is a tidy number too.",
  "If competence were visible, I'd be glowing. As it stands, I'm just tired.",
  "Someone asked why the schedule is a mess. The schedule is not the mess. The schedule is the one thing holding the mess together.",

  // pilots
  "A pilot asked me which way was north. I said 'up and to the left, mostly'. He wrote it down.",
  "Pilot of the day: whoever scheduled themselves for a flight that doesn't exist, then complained it was cancelled.",
  "Someone asked if the panel updates in real time. I said yes. They asked again five minutes later. Also yes.",
  "A First Officer called a bounced landing 'character building'. I've added a note to his file: 'building something, unclear what'.",
  "Pilot: 'is this delay my fault?' Me: 'read the question again, slower this time.'",
  "I scheduled someone for Rome. They landed in Rome, New York. I'm choosing to call that a win for geography class.",
  "Reminder: 'ready when you are' is not a flight plan, a time, or an answer to any question I've asked.",
  "A pilot asked for an extension on their roster. I asked for an extension on my patience. Neither was granted.",
  "Today's landing rate has been independently verified as 'a decision'.",
  "I've started grading excuses for lateness. Today's entry scored highly for creativity, poorly for believability.",

  // the shirt
  "Wearing my good shirt today. There is no occasion. I am the occasion.",
  "Shirt: ironed. Schedule: not. Priorities: mine, clearly.",
  "I own exactly one shirt that isn't covered in coffee. I'm wearing it today out of respect for the schedule.",
  "If you see a man in a crisp shirt holding a spreadsheet like it owes him money, that's me, having a normal Tuesday.",
  "My shirt has buttons. All of them. That's more than I can say for this week's roster.",
  "New shirt policy at {airline}: I wear one. That's the whole policy. I wrote it myself.",

  // the Kevins, and who got fired for what
  "The last Kevin left under a cloud. I was told not to ask which cloud. I've asked anyway.",
  "Apparently I'm Kevin the third. Nobody's told me what happened to Kevin the second. I have theories.",
  "I found a note from a previous Kevin. It said 'run'. I'm choosing to interpret that as encouragement.",
  "You can fire a Kevin, Boss, but you cannot fire the position. It simply regenerates, slightly more tired each time.",
  "I'd like it on record: whatever the last Kevin did, I wasn't there, and I already know more than he did.",
  "There's a drawer labelled 'Kevin stuff'. I've added to it. One day someone will open it and understand everything, or nothing.",
  "My predecessor and I have never met. I still feel like I owe him an apology on your behalf, Boss.",
  "Being Kevin is less a job title and more a hazard pay situation nobody's acknowledged yet.",

  // aviation puns and the rest
  "Holding pattern: me, my patience, and this roster, all circling the same unresolved point.",
  "Crosswind landing of a day. Everything arrived sideways and somehow still arrived.",
  "Squawk 7600: lost comms with management. Again. On purpose, possibly.",
  "Today's flight plan: direct to chaos, with a short hold over 'whose idea was this'.",
  "I've declared a go-around on this entire week. We're trying Monday again from altitude.",
  "Fuel state: critical. I mean the coffee. I always mean the coffee.",
  "Cleared direct to the end of the day. No deviations, and no, I will not take a reroute through 'one more thing'.",
  "The printer has declared an emergency. I have declared it someone else's problem.",
  "Today's weather: scattered excuses, a chance of blame, clearing by Friday, allegedly.",
  "I've filed today under 'nominal', which in scheduling means 'technically nobody died'.",

  // Doris, from Kevin's side
  "Doris asked me to keep a secret. I am keeping several. I've lost track of which ones are hers.",
  "Doris and I had a meeting about the pilots. It lasted three hours and solved nothing, which was the point.",
  "I've been accused of conspiring with Doris. I'd deny it, but she's standing behind me with Gerald.",
  "Doris says the stick is for balance. I've seen her balance. She does not need help balancing.",
  "Doris wanted it known she had nothing to do with today's delay. I want it known I believe her the way you believe weather forecasts.",
  "If the flight deck seems unusually quiet today, Doris is having a word. I'd check on them, but I value my kneecaps.",
  "Doris and I don't have a system. We have an understanding, several biscuits, and your best interests somewhere near the back of the queue.",
  "Asked Doris to go easy on the new First Officer. She's gone easy. He's still recovering.",
];

/** The note sent the very first time, so the person knows who it is from and how to make it stop. */
const INTRO =
  "Morning, Boss. Kevin here, your scheduler. I know, you don't remember hiring me. Neither do I. Anyway: expect the occasional note from me about how things are going, mostly coffee. I'd remind you how it went the last time you fired a Kevin, but you were there.";

/** What the signature says, which Kevin this is. */
export function signature(generation: number): string {
  if (generation <= 1) return '— Kevin';
  if (generation === 2) return '— Kevin (the second one, just as bad as the first)';
  return `— Kevin (Mk ${generation})`;
}

/** A note as it is sent: who it is from, the words, and how to fire him. */
export function composeNote(note: string, generation: number, airline: string | null): string {
  const words = note.split('{airline}').join(airline ?? 'the airline');
  return ['☕ **Kevin, Scheduler**', words, signature(generation), generation <= 1 ? OFF_LINE : OFF_LINE_LATER].join('\n');
}

const startOfUtcDay = (ms: number) => ms - (((ms % DAY) + DAY) % DAY);
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class DailyNote {
  private readonly store: Store;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: Logger;

  constructor(private readonly o: DailyNoteOptions) {
    this.store = o.store;
    this.now = o.now ?? appNow;
    this.random = o.random ?? Math.random;
    this.log = o.logger ?? silentLogger;
  }

  private num(key: string): number | null {
    const v = this.store.getKv(key);
    if (v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  /** Is this the one person the notes go to? */
  isTarget(userId: string): boolean {
    return userId === this.o.target.userId;
  }

  /** Which Kevin this is: the first, or a replacement hired after one was fired. */
  get generation(): number {
    return Math.max(1, this.num(KV.gen) ?? 1);
  }

  get fired(): boolean {
    return this.store.getKv(KV.off) === '1';
  }

  /** When the next note is planned for (epoch ms), or null when none is. */
  get plannedAt(): number | null {
    return this.num(KV.next);
  }

  /** A time in the window of a day, at random, not before `earliest`. Null if there is no room left in that day's window. */
  private within(dayStart: number, earliest: number): number | null {
    const from = Math.max(dayStart + this.o.target.fromHour * HOUR, earliest);
    const to = dayStart + this.o.target.toHour * HOUR;
    if (to - from < 5 * MIN) return null;
    return Math.floor(from + this.random() * (to - from));
  }

  /** The next time a note should go: later today if there is room in today's window (and none went today), otherwise some time tomorrow. */
  private plan(now: number, sentToday: boolean): number {
    const today = startOfUtcDay(now);
    if (!sentToday) {
      const t = this.within(today, now + 5 * MIN);
      if (t !== null) return t;
    }
    return this.within(today + DAY, 0) ?? today + DAY + this.o.target.fromHour * HOUR;
  }

  /**
   * The next note's words, never the same twice until all have been used (the order is shuffled once and kept). Only read, not written: the
   * bag is popped here but not saved, so a note picked this way is not lost from the rotation until `run` knows it was actually sent.
   */
  private nextNote(): { note: string; bag: number[] } {
    let bag: number[] = [];
    try {
      const parsed: unknown = JSON.parse(this.store.getKv(KV.bag) ?? '[]');
      if (Array.isArray(parsed)) bag = parsed.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < NOTES.length);
    } catch {
      bag = [];
    }
    if (bag.length === 0) {
      bag = NOTES.map((_, i) => i);
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(this.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j] as number, bag[i] as number];
      }
    }
    const index = bag.pop() as number;
    return { note: NOTES[index] as string, bag };
  }

  /** One pass: send today's note if it is time. Returns whether one went. Never throws. */
  async run(): Promise<boolean> {
    try {
      if (this.fired) return false;
      const now = this.now();
      const today = dayKey(now);
      let next = this.num(KV.next);
      if (next === null) {
        next = this.plan(now, this.store.getKv(KV.last) === today);
        this.store.setKv(KV.next, String(next));
      }
      if (now < next) return false;
      if (now - next > STALE_AFTER_MS) {
        // The bot was off through the time (or a long gap): plan afresh rather than send something late at night.
        this.store.setKv(KV.next, String(this.plan(now, this.store.getKv(KV.last) === today)));
        return false;
      }
      if (this.store.getKv(KV.last) === today) {
        this.store.setKv(KV.next, String(this.plan(now, true)));
        return false;
      }

      if (this.o.reachable && !(await this.o.reachable(this.o.target.userId).catch(() => true))) {
        // Nobody to send to from here (they are in none of this bot's servers): not a failed attempt, just not today.
        this.store.setKv(KV.next, String(this.plan(now, true)));
        this.log.debug('The daily note was not sent: the person is in none of the servers this bot is in');
        return false;
      }

      const sentBefore = this.num(KV.sent) ?? 0;
      const airline = await this.o.airlineName?.().catch(() => null);
      const picked = sentBefore === 0 ? null : this.nextNote();
      const note = picked === null ? `☕ **Kevin, Scheduler**\n${INTRO}\n${signature(this.generation)}\n${this.generation <= 1 ? OFF_LINE : OFF_LINE_LATER}` : composeNote(picked.note, this.generation, airline ?? null);
      const ok = await this.o.send(this.o.target.userId, note);
      if (ok) {
        if (picked) this.store.setKv(KV.bag, JSON.stringify(picked.bag));
        this.store.setKv(KV.last, today);
        this.store.setKv(KV.sent, String(sentBefore + 1));
        this.store.setKv(KV.next, String(this.plan(now, true)));
        this.log.debug('Sent the daily note');
        return true;
      }
      // Could not be delivered (direct messages closed): try again a little later today, not all day.
      const retry = now + RETRY_MS;
      this.store.setKv(KV.next, String(retry < startOfUtcDay(now) + this.o.target.toHour * HOUR ? retry : this.plan(now, true)));
      this.log.debug('Could not send the daily note');
      return false;
    } catch (e) {
      this.log.debug('The daily note failed', e);
      return false;
    }
  }

  /**
   * What to say back to a direct message from the one person, if it is a way of turning the notes off or on; null for anything else (and for
   * anyone else), which is then handled as any direct message is.
   */
  handleReply(userId: string, text: string): string | null {
    if (userId !== this.o.target.userId) return null;
    if (FIRE_KEVIN.test(text)) {
      if (this.fired) return "I'm already fired, Boss. Please see the previous Kevin for details.";
      this.store.setKv(KV.off, '1');
      return "Understood. I'll clear my desk. I'm keeping the stapler and the shirt. You won't hear from me again, Boss. (Reply `rehire kevin` if you ever need another Kevin. Everyone does, eventually.)";
    }
    if (REHIRE_KEVIN.test(text)) {
      if (!this.fired) return "I'm already on the payroll, Boss. Unfortunately.";
      const generation = this.generation + 1;
      this.store.setKv(KV.off, '0');
      this.store.setKv(KV.gen, String(generation));
      this.store.setKv(KV.next, String(this.plan(this.now(), false)));
      return [
        'New Kevin reporting for duty. Please ignore anything the last Kevin told you, although he was probably right. I own a shirt. Expect a note most days, at some point, whenever I remember.',
        signature(generation),
        OFF_LINE_LATER,
      ].join('\n');
    }
    return null;
  }
}

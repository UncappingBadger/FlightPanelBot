import type { Store } from '../db/store.js';
import { appNow } from '../util/clock.js';
import { silentLogger, type Logger } from '../util/log.js';
import { STALE_AFTER_MS } from './dailyNote.js';

/**
 * Doris, the flight attendant: one short, silly post a day, at a random time, in one channel built into the program. A sweet old lady to the
 * passengers and a menace to pilots and management, with a walking stick, a habit of keeping pilots from their passengers, and (it is said) an
 * understanding with the scheduler. The server owner can switch her off on the settings page. Nothing is sent where the bot cannot see the
 * channel, and nobody is ever pinged.
 */

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** After a post that did not go (no permission in the channel, say), try again after this long, until the window ends. */
const RETRY_MS = 30 * MIN;

const KV = { next: 'doris.next', last: 'doris.last', sent: 'doris.sent', bag: 'doris.bag' } as const;

/** What she says. `{airline}` becomes the airline's name. Short, cartoonish and clean; no names, and no `@`. */
export const DORIS_LINES: readonly string[] = [
  // Gerald, the walking stick
  "Gerald has had his annual check-up. Reach: unchanged. Opinions: worse.",
  "A Captain asked if Gerald was a prop. Gerald is now considering a career in theatre, and also your shins.",
  "Gerald does not do warnings. Gerald does one thing, and that thing is Tuesday's flight deck.",
  "I've polished Gerald for the inspection. He's never looked more innocent, which should concern you.",
  "Gerald's been resting in the overhead locker. He does not like being woken early. Neither do I.",
  "Lost and found: one First Officer's confidence, last seen somewhere near Gerald.",
  "Gerald's been given a new tip. Still rubber. Still finds you.",
  "I would never threaten anyone with Gerald. I simply mention him, and physics does the rest.",
  "Gerald has been promoted. He is now Senior Advisor on Pilot Posture.",
  "If the flight deck door won't shut properly, that's just Gerald, settling in for the sector.",

  // sweet to passengers, not to the crew
  "Biscuits for the cabin, dears. The flight deck gets the tin. The empty one.",
  "I called a passenger 'poppet' and a pilot 'a cautionary tale'. Both are accurate.",
  "Tucked a blanket round a sleepy passenger, and a Captain's ego round absolutely nothing.",
  "Passengers: lovely weather today. Pilots: lovely weather for staying exactly where you are.",
  "I keep a spare cardigan for passengers who are cold, and a spare look for pilots who are cheeky.",
  "A little one asked if I was a real flight attendant. A pilot asked the same, less politely, and got a different answer.",
  "Tea for the cabin. Lukewarm regret for the flight deck.",
  "To the passenger who said I was their favourite part of the flight: you're my favourite too, dear. The pilots are my least favourite. They know this.",
  "I handed out boiled sweets up the aisle, and a Look past the galley curtain. Guess which one left a mark.",
  "Passengers get 'anything else I can get you?'. Pilots get 'anything else you'd like to confess?'",

  // keeping pilots from their passengers
  "The passengers are ready. The pilot is helping me reorganise the galley. We'll be a while.",
  "I've asked the Captain to test my hearing aid. It takes exactly as long as boarding does.",
  "Running late, dears. I've got the First Officer alphabetising my spice rack. He's very thorough.",
  "Nobody boards until somebody explains this crossword clue. It's six letters. It's not urgent. We have time.",
  "I told the crew there is a problem with the aircraft. The problem is me, and I am not fixing it yet.",
  "The Captain is rethreading my knitting. We depart once he finds the end of the wool. There is no end.",
  "Asked a pilot to help me reach the top shelf. There is nothing on the top shelf. There never was.",
  "Delay explanation: weather. The weather is me, and I am overcast with opinions.",
  "I've got the First Officer reading me the safety card aloud. He does the voices. We're in no hurry.",
  "You'll get your pilot back the moment my programme finishes. It has eleven seasons.",

  // her and Kevin
  "Kevin and I compared notes today. Mine were longer. His had more crimes in them.",
  "If you see Kevin and me whispering, we are discussing the weather. The weather's name is you.",
  "Kevin says the schedule 'wrote itself'. I say my tea 'made itself'. Neither of us is lying, exactly.",
  "Kevin's filed the incident report. I've filed my opinion of the incident report. Mine is longer.",
  "There is no arrangement between Kevin and me. There is, however, a shared drawer, and you don't want to know what's in it.",
  "Kevin does the paperwork. I do the consequences. We balance each other beautifully.",
  "Kevin told me what you said in the meeting. I've added it to the list. The list is getting long, Boss.",
  "I taught Kevin to knit. He's dreadful at it, and his scheduling's gotten worse since. Unrelated, probably.",
  "Kevin and I have matching mugs now. His says 'World's Okayest Scheduler'. Mine says nothing. It doesn't need to.",
  "Whatever Kevin's hiding, I already know. Whatever I'm hiding, ask Kevin. Round and round we go.",

  // management
  "Dear management: I've read the new policy. It's now propping up a wobbly table. An improvement either way.",
  "I was invited to a meeting about 'tone'. I brought my tone, and a flask. I had a lovely time.",
  "The Boss asked for a word. I gave two. Neither was helpful.",
  "I've been told to 'de-escalate'. I have de-escalated the biscuit tin to empty.",
  "Head office wants a report on morale. Morale is fine. Mine. Specifically mine.",
  "Management suggested a cooling-off period. I suggested the freezer. We compromised on neither happening.",
  "I've reviewed the new uniform guidelines and adjusted mine accordingly: more cardigan, more stick.",
  "The Boss's door is always open, he says. So is mine, metaphorically, and Gerald checks who comes through it.",
  "{airline} asked for feedback. My feedback is four pages, and none of it is about the food.",
  "Management keeps asking me to retire. I keep asking management to try it first.",

  // the pilots are terrified
  "A Captain requested a different flight attendant today. There is no different flight attendant. There never was.",
  "I heard someone say 'not her again' at the gate. Yes, dear. Again. Always again.",
  "New pilots are told three things about me. All three are true, and I hear there is a fourth one now.",
  "A First Officer tried to sneak past the galley. I have a sixth sense for sneaking. It's called 'listening'.",
  "That approach was so firm my hip filed its own complaint. It's a separate matter from mine.",
  "Crew briefing: exits here, here and here. No briefing covers exits from me.",
  "I have been cabin crew since before some of your aircraft had an autopilot. Mind how you speak to me.",
  "Somebody hid in the lavatory to avoid me. I know, because I was standing outside it the whole time, waiting.",
  "A pilot called my scone adequate. I have noted this. I note everything.",
  "My pre-flight ritual: checklist, stick, and a long look at whoever is flying today. Mostly the long look.",
  "I once made a Captain apologise to a drinks trolley. He meant it, too.",
  "Whoever's been borrowing my reading glasses: I can see you perfectly well without them, and I don't like what I see.",
  "The flight deck thinks the door lock keeps me out. The flight deck is new.",
  "I've started rating landings out of ten. Nobody has cracked a six yet. Keep trying, dears.",
  "Free advice for the nervous ones: it is not the turbulence you should worry about. It's tea time.",

  // grab-bag
  "Squawk 7700: my knitting has unravelled, and somebody is going to help me find the end of it.",
  "The brace position is also an excellent position for apologising to me. Food for thought.",
  "{airline} runs on jet fuel, and whatever is left of my patience by Thursday.",
  "I don't need a PA system, a megaphone, or your attention. I already have it.",
  "Cabin crew, doors to automatic. Pilots, consciences to manual.",
];

/** Her first post, so everyone knows who has joined the crew. */
export const DORIS_INTRO =
  "Hello, dears! I'm Doris, and I've joined the cabin crew. Passengers: there are boiled sweets in my cardigan pocket. Pilots and management: there is a walking stick in my hand. I've had a lovely long chat with Kevin. We're all going to get along beautifully. Well, he and I are.";

/** A post as it is sent: who it is from, the words, and her name under them. */
export function composeDoris(line: string, airline: string | null): string {
  return ['👵 **Doris, Flight Attendant**', line.split('{airline}').join(airline ?? 'the airline'), '— Doris'].join('\n');
}

export interface DorisOptions {
  store: Store;
  /** Where she posts, and the hours (UTC) a post may go in. */
  target: { channelId: string; fromHour: number; toHour: number };
  /** Whether the server owner has her switched on; asked every time, so the switch works at once. */
  enabled: () => boolean;
  /** Whether the channel is in a server this bot is in. Where it is not, nothing is tried. */
  reachable: (channelId: string) => boolean;
  send: (channelId: string, content: string) => Promise<boolean>;
  /** The name of the airline whose server the channel is in, or null to say "the airline". */
  airlineName?: () => string | null;
  now?: () => number;
  /** 0 up to but not including 1; replaceable so tests are not random. */
  random?: () => number;
  logger?: Logger;
}

const startOfUtcDay = (ms: number) => ms - (((ms % DAY) + DAY) % DAY);
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class Doris {
  private readonly store: Store;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: Logger;

  constructor(private readonly o: DorisOptions) {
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

  /** When the next post is planned for (epoch ms), or null when none is. */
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

  /** The next time to post: later today if there is room in today's window (and nothing went today), otherwise some time tomorrow. */
  private plan(now: number, sentToday: boolean): number {
    const today = startOfUtcDay(now);
    if (!sentToday) {
      const t = this.within(today, now + 5 * MIN);
      if (t !== null) return t;
    }
    return this.within(today + DAY, 0) ?? today + DAY + this.o.target.fromHour * HOUR;
  }

  /** The next line: none comes round again until every one has been said (the order is shuffled once and kept). */
  private nextLine(): { line: string; bag: number[] } {
    let bag: number[] = [];
    try {
      const parsed: unknown = JSON.parse(this.store.getKv(KV.bag) ?? '[]');
      if (Array.isArray(parsed)) bag = parsed.filter((i): i is number => Number.isInteger(i) && i >= 0 && i < DORIS_LINES.length);
    } catch {
      bag = [];
    }
    if (bag.length === 0) {
      bag = DORIS_LINES.map((_, i) => i);
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(this.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j] as number, bag[i] as number];
      }
    }
    const index = bag.pop() as number;
    return { line: DORIS_LINES[index] as string, bag };
  }

  /** One pass: post today's line if it is time. Returns whether one went. Never throws. */
  async run(): Promise<boolean> {
    try {
      if (!this.o.enabled() || !this.o.reachable(this.o.target.channelId)) return false;
      const now = this.now();
      const today = dayKey(now);
      let next = this.num(KV.next);
      if (next === null) {
        next = this.plan(now, this.store.getKv(KV.last) === today);
        this.store.setKv(KV.next, String(next));
      }
      if (now < next) return false;
      // Off (or switched off) through the planned time: plan afresh rather than post late at night. The same if today's has gone.
      if (now - next > STALE_AFTER_MS || this.store.getKv(KV.last) === today) {
        this.store.setKv(KV.next, String(this.plan(now, this.store.getKv(KV.last) === today)));
        return false;
      }

      const sentBefore = this.num(KV.sent) ?? 0;
      const airline = this.o.airlineName?.() ?? null;
      const picked = sentBefore === 0 ? null : this.nextLine();
      const ok = await this.o.send(this.o.target.channelId, composeDoris(picked ? picked.line : DORIS_INTRO, airline));
      if (ok) {
        // A line is only used up once it has been posted.
        if (picked) this.store.setKv(KV.bag, JSON.stringify(picked.bag));
        this.store.setKv(KV.last, today);
        this.store.setKv(KV.sent, String(sentBefore + 1));
        this.store.setKv(KV.next, String(this.plan(now, true)));
        this.log.debug('Posted for Doris');
        return true;
      }
      const retry = now + RETRY_MS;
      this.store.setKv(KV.next, String(retry < startOfUtcDay(now) + this.o.target.toHour * HOUR ? retry : this.plan(now, true)));
      this.log.debug('Could not post for Doris');
      return false;
    } catch (e) {
      this.log.debug("Doris's post failed", e);
      return false;
    }
  }
}

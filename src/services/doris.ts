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
  // the walking stick
  'Good morning, dears. A gentle reminder that my walking stick is not for walking. I walk perfectly well.',
  'To the First Officer who put their feet up in my galley: the swelling should go down by Thursday.',
  "I've had the stick serviced. New rubber tip. Same old attitude.",
  "A pilot asked if my stick was a medical aid. It is now. It's helped them remember all sorts of things.",
  'Stick check complete. Balance: good. Reach: excellent. Range: galley to flight deck in one swing.',
  "I don't hit pilots. I simply wave my stick about while they happen to be standing there. Repeatedly.",
  'Security tried to take my stick at the gate. Security now has a very sore shin, and I have my stick.',
  "The stick has a name. It's Gerald. Gerald has opinions about your landing.",
  'Gerald (the stick) would like it known that he has never missed. Not once. Not even in turbulence.',
  "I've been asked to stop calling my stick 'The Educator'. Fine. It's 'The Teaching Assistant' now.",
  'Captain, if you can hear tapping behind you, that is just my stick. Counting down. Carry on.',
  "Lost property: one walking stick, found in the flight deck, lodged in a headset. Mine. I'll want it back before the next sector.",
  "If anyone asks, the dent in the flight deck door was there when I got here.",

  // sweet to passengers, not to the crew
  "To our lovely passenger in 3A: here's a mint, sweetheart. To the Captain: I know what happened to the last mint.",
  "Passengers get a blanket, a biscuit and 'there you go, my love'. Pilots get The Look.",
  'I tucked a passenger in today. I also untucked a Captain from a nap, with considerable force.',
  "A passenger called me 'an absolute angel'. The First Officer started to correct them, then remembered who has the stick.",
  'I have boiled sweets for everyone on board except the two at the front. They know why. They do not actually know why. That is the point.',
  'Showed a nervous flyer photos of my grandchildren. Calmed them right down. Showed the Captain my stick. Calmed them right down too.',
  'Tea is served to passengers at a lovely temperature, and to pilots at whatever temperature I feel like.',
  "'Mind your step, dear,' I told a passenger. 'Mind your everything,' I told the pilot.",
  "A pilot called me the spawn of Satan. Satan has been in touch to say he'd like to be left out of it.",
  'Fasten your seatbelts, passengers. Pilots, protect your ankles.',
  'Cabin crew, prepare for departure. Pilots, prepare to be disappointed in yourselves.',

  // keeping pilots from their passengers
  "I kept your Captain chatting about my hip for forty minutes. The passengers are still at the gate. I've never felt so alive.",
  "Reserve all the flights you like, loves. I have three hundred photos of my cat and nowhere to be.",
  'A pilot tried to start boarding. I asked for help with my crossword. Four down is still unsolved, and so is their schedule.',
  "Sorry the passengers are late, Boss. I was teaching the First Officer to knit. They're dreadful. We'll need a few more hours.",
  "I told the Captain there was cake in the crew room. There wasn't. There was me. They've been hearing my holiday stories since breakfast.",
  "Departure delayed: pilot is untangling my wool. It's a very large ball. I may have done that on purpose.",
  'Nobody picks up a single passenger until somebody shows me how to make this telephone louder.',
  "Asked a pilot to reach something from the top locker. Then another. Then another. We're four hours behind and my luggage has never been tidier.",
  "I've started a rumour that the passengers can wait. They can't. I just like watching the pilots panic.",
  'Your co-pilot is helping me look for my reading glasses. They are on my head. I am not going to say anything.',
  "I've booked the First Officer in for an afternoon of my bungalow photos. Attendance is compulsory. The passengers will understand. Or not.",
  'Boarding is complete when I say it is complete. I say it after my programme finishes.',
  'Before you rush off to collect passengers, sit down. Have a biscuit. Let me tell you about my neighbour. There are seven parts.',

  // her and Kevin
  "Kevin and I had tea this morning. We didn't discuss the Boss at all. We discussed nothing. For three hours. With diagrams.",
  "There is absolutely no conspiracy between me and the scheduler. Please disregard the shared notebook marked 'BOSS'.",
  "Kevin does the schedule. I do the sabotage. It's called teamwork, dear. You should try it.",
  "Kevin lent me a shirt for the meeting. That's two professionals in {airline} now. You should be worried.",
  'Kevin says the coffee machine broke by itself. I say my stick has never been near it. We have agreed our stories.',
  'Whatever Kevin told you, I agree with. Whatever you told Kevin, he has already told me.',
  "Boss, Kevin and I have moved your 9 o'clock to 'whenever we say'. You're welcome.",
  "Kevin does a lovely impression of the Boss. I laughed so much I hit a Captain by accident. Well. 'Accident'.",
  "Kevin and I have a code word. If you hear one of us say 'marmalade', it is already too late.",
  "I barely know this Kevin. I certainly don't have his number, his spare mug, or a map of your office with crosses on it.",
  'Kevin keeps the coffee machine broken. I keep the pilots busy. Between us nothing gets done. Beautiful.',
  "Boss, if your chair has gone, ask Kevin. If Kevin has gone, ask me. If I've gone, check behind you.",

  // management
  "To management: I've read your new cabin policy. I've also used it to line the biscuit tin.",
  "Management asked me to be 'more welcoming to the crew'. I welcomed them. With the stick.",
  "Dear Boss: my pension, my cardigan allowance and my opinions are all overdue. One of them you'll be getting today.",
  "I've been called to a meeting about my 'behaviour'. I've brought sandwiches for me and a dent in the table for you.",
  'The Boss suggested I retire. I asked the Boss to hold my knitting wool. The Boss is still holding it.',
  "Head office sent a form for reporting 'incidents'. I've filled it in with all the ones I'm planning.",
  'I attended the safety briefing for managers. I was the hazard.',
  'Performance review: passengers gave me five stars. Pilots gave me nothing, because they were hiding.',
  "Boss, I've moved your chair. I won't say where. Somewhere with a lovely view.",
  '{airline} runs on three things: coffee, spreadsheets, and nobody making eye contact with me.',
  "Management want a word. They can have two, and the second one is 'dear'.",
  "I've updated the cabin manual. Chapter one is biscuits. Chapters two to nine are what happens to anyone who touches them.",

  // the pilots are terrified
  'Pilots of {airline}: I know which of you pressed the call button by accident. We will talk.',
  'A Captain saw me in the terminal and went the long way round. Through baggage reclaim. On the belt.',
  "I've heard pilots whisper 'she's on this one' at the gate. Yes, dear. I'm on all of them.",
  'Turbulence ahead, dears. It is not the weather. It is me coming up the aisle.',
  "Squawk 7500, unlawful interference. That's what the Captain calls it when I take their sandwich.",
  "I've locked the flight deck door myself. From the inside. With you in there.",
  'Crew resource management says everyone should speak up. I have been speaking up since 1962.',
  "I told the new First Officer that the last one is 'fine'. The last one is on a long, quiet leave.",
  'My pre-flight checklist: seatbelts, exits, teabags, pilot shins.',
  "That landing shook something loose in my new hip. You will be paying for that, and I don't mean with money.",
  'Your landing was so firm that my teeth travelled in Business Class.',
  'Whoever ate my custard creams: I have your name, your roster and all the time in the world.',
  'I was cabin crew before your aircraft had a second engine. Possibly before it had a first.',
  'My knitting needles are not on the prohibited list. I checked. Then I checked the list had no more room.',
  "I've knitted every pilot a scarf for winter. They're all slightly too tight. Wear them anyway.",
  'Free advice for new pilots: smile, nod, offer biscuits, and never mention retirement.',
  'I once saw a Captain cry. It was lovely. I have been trying to recreate it ever since.',
  "Lovely day for flying, dears. Not for you lot. For other people.",
  "Today's meal for the flight crew is a surprise. So is where I have put it.",
  "I've put the Captain's hat somewhere safe. Safe from the Captain.",
  "Please don't call me 'Granny' when I'm in uniform. In uniform it is 'Ma'am', or 'please, no'.",
  'The emergency exits are here, here and here. There is no exit from me.',
  "I don't need the PA system. I have a voice, a stick and tremendous lungs for my age.",
  'Being on time matters far less than being polite to me. Far, far less.',

  // the MD-11 that left Denver the long way (kept at the end, so the saved shuffle order of the older lines stays as it was)
  "I'm told an MD-11 needed a mile of runway, a field and a farmer's goodwill to get airborne. In my day we called that 'a long taxi'. Gerald calls it 'a warning'.",
  "A freighter flew for a few seconds out of Denver and then parked beside a crop duster. I've seen shorter flights, dears. Mostly pilots leaving my galley.",
  'The Boss was called away from a Helsinki layover to apologise to a farmer. Kevin and I watched it all on his screen, with biscuits. It was the best afternoon of the year.',
  "Kevin says the MD-11 did not overrun, it 'explored'. I said I'd explore him with Gerald. We have agreed to call it 'an enthusiastic departure'.",
  "To the crew who borrowed a farmer's pickup to fetch a power unit: I have a stick, a handbag and sixty years of getting things started. Next time ask me, dears. His truck did not have a biscuit tin.",
  'Seventy-six thousand pounds of cargo went for a mile of rough ride and did not complain once. The perfect passengers. Pilots, take note.',
  'A crop duster and an MD-11 shared a field this week, and the crop duster looked the more relaxed. It had arrived on purpose. Gerald approves.',
  'Pilots of {airline}: if you find yourself a mile past the end of the runway with a farmer waving, he is not saying hello. I know, because I send the same wave from my galley.',
  "They tell me 'full yeet' is what pilots say at the start of a very long runway. At my age we say 'oh dear'. It's more polite, and it covers the second mile as well.",
  "I've baked a thank-you cake for the farmer who lent his field and his pickup to {airline} this week. Management is not getting any. Management is getting the very long form about his field.",
  'Maintenance has to check an MD-11 after it was driven a mile past the runway. Lovely aeroplane. It had the look of a pilot who has just met me.',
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

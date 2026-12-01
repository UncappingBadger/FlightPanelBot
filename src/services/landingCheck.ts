/**
 * Whether a landing FsHub files under an airline was one of the airline's flights. FsHub files a pilot's own flights there too, so before the bot
 * messages or fines anybody it looks at three things: the callsign filed, the airline's schedule (the route, at the time it landed), and whether the
 * flight is in the logbook of one of the airline's aircraft, of the type the schedule asks for. All three: the bot acts. None of them: a flight of the
 * pilot's own, left alone. Anything in between (a pilot who flew an airline flight under another callsign, say): a manager decides.
 */
import type { FlownFlight, Panel, Store } from '../db/store.js';
import { appNow, since } from '../util/clock.js';
import { plainText, truncate } from '../util/format.js';
import { silentLogger, type Logger } from '../util/log.js';
import { isAirlineCallsign } from './airlineProfits.js';
import { callsignCode } from './flightEtas.js';
import { landingWindow, sameAircraft } from './flightMatch.js';

export type Verdict = 'airline' | 'personal' | 'unsure';

/** Where the flight was flown, as the logbooks of the airline's owned and leased aircraft tell it. */
export type Aboard = { kind: 'company'; type: string | null } | { kind: 'none' } | { kind: 'unread' };

export interface Evidence {
  /** The letters the airline's callsigns start with. */
  code: string;
  callsign: string | null;
  callsignOk: boolean;
  /** The schedule's flights between these airports whose landing window holds the landing. */
  onSchedule: Array<{ code: string; aircraft: string | null }>;
  /** The schedule has this route, at whatever time. */
  routeListed: boolean;
  aboard: Aboard;
  /** Whether that aircraft is of a type the schedule asks for; null when there is nothing to compare. */
  typeOk: boolean | null;
}

/** The FsHub flight IDs in the logbooks of the airline's aircraft, each with that aircraft's type; null when there is nothing to read them with. */
export type AircraftLogbooks = (panel: Panel) => Promise<ReadonlyMap<number, string | null> | null>;

/** A logbook entry can trail the landing: a flight that is in none yet is looked at again until this long after it landed. */
export const LOGBOOK_WAIT_MS = 45 * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** One read of the logbooks serves every landing looked at within this long. */
const LOGBOOKS_KEPT_MS = 3 * 60_000;

export function evidenceFor(store: Store, panel: Panel, f: FlownFlight, aboard: Aboard, now: number): Evidence {
  const code = callsignCode(panel);
  const callsign = f.callsign?.trim().toUpperCase() || null;
  const route = store.scheduledFlights(panel.id, f.dep, f.arr);
  const onSchedule = route
    .filter((job) => {
      const { from, to } = landingWindow(job, now);
      return f.arrivedAt >= from && f.arrivedAt <= to;
    })
    .map((job) => ({ code: job.code, aircraft: job.aircraft }));
  // A ferry the pilot logged is on the airline's books as well: asked for, approved or flown, from when it was asked for until a little after it ran out.
  const ferries = store
    .listFerries(panel.id, ['pending', 'approved', 'completed'])
    .filter((x) => x.fshubId === f.pilotId && x.dep === f.dep.toUpperCase() && x.arr === f.arr.toUpperCase() && f.arrivedAt >= x.requestedAt - HOUR && f.arrivedAt <= (x.deadline ?? x.requestedAt + 7 * DAY) + HOUR);
  onSchedule.push(...ferries.map((x) => ({ code: 'a ferry flight', aircraft: x.aircraft })));
  const types = aboard.kind === 'company' ? onSchedule.map((s) => sameAircraft(s.aircraft, aboard.type)) : [];
  const typeOk = types.some((t) => t === true) ? true : types.length > 0 && types.every((t) => t === false) ? false : null;
  return { code, callsign, callsignOk: isAirlineCallsign(callsign, code), onSchedule, routeListed: route.length > 0 || ferries.length > 0, aboard, typeOk };
}

export function verdictOf(e: Evidence): Verdict {
  const scheduled = e.onSchedule.length > 0;
  // Logbooks that cannot be read say nothing either way: the callsign and the schedule decide.
  const aboardRightly = e.aboard.kind === 'unread' || (e.aboard.kind === 'company' && e.typeOk !== false);
  if (e.callsignOk && scheduled && aboardRightly) return 'airline';
  if (!e.callsignOk && !scheduled && e.aboard.kind !== 'company') return 'personal';
  return 'unsure';
}

export interface Judgement {
  /** `wait`: too soon after the landing to say. */
  verdict: Verdict | 'wait';
  /** What it was judged on, only the first time a flight is judged. */
  evidence: Evidence | null;
}

export class LandingCheck {
  private readonly kept = new Map<number, { at: number; flights: Promise<ReadonlyMap<number, string | null> | null> }>();
  private readonly log: Logger;

  constructor(
    private readonly store: Store,
    private readonly logbooks: AircraftLogbooks | null,
    opts: { logger?: Logger } = {},
  ) {
    this.log = opts.logger ?? silentLogger;
  }

  /** What this landing is, judged once: asked again about the same flight, the answer is the same. */
  async judge(panel: Panel, f: FlownFlight, now: number = appNow()): Promise<Judgement> {
    const known = this.store.getLandingCheck(panel.id, f.flightId);
    if (known) return { verdict: known, evidence: null };
    const aboard = await this.aboard(panel, f, now);
    if (aboard.kind !== 'company' && this.logbooks && since(f.arrivedAt, now) < LOGBOOK_WAIT_MS) return { verdict: 'wait', evidence: null };
    const evidence = evidenceFor(this.store, panel, f, aboard, now);
    const verdict = verdictOf(evidence);
    this.store.saveLandingCheck(panel.id, f.flightId, verdict, now);
    this.log.info(`The landing of FsHub flight ${f.flightId} is judged ${verdict} (callsign ${evidence.callsignOk ? 'yes' : 'no'}, schedule ${evidence.onSchedule.length > 0 ? 'yes' : 'no'}, aircraft ${aboard.kind})`);
    return { verdict, evidence };
  }

  private async aboard(panel: Panel, f: FlownFlight, now: number): Promise<Aboard> {
    if (!this.logbooks) return { kind: 'unread' };
    let kept = this.kept.get(panel.id);
    if (!kept || since(kept.at, now) >= LOGBOOKS_KEPT_MS) {
      const read = this.logbooks;
      const flights = (async () => read(panel))().catch((e: unknown) => {
        this.log.warn(`Could not read the aircraft logbooks of ${panel.airlineName}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      });
      kept = { at: now, flights };
      this.kept.set(panel.id, kept);
    }
    const flights = await kept.flights;
    if (!flights) return { kind: 'unread' };
    return flights.has(f.flightId) ? { kind: 'company', type: flights.get(f.flightId) ?? null } : { kind: 'none' };
  }
}

/* ------------------------------------------------------------------ what a manager is sent */

const said = (text: string) => plainText(truncate(text, 20));

/** The three things looked at, one line each. */
export function evidenceLines(e: Evidence): string[] {
  const callsign = e.callsignOk
    ? `✅ Callsign: **${said(e.callsign as string)}** is the airline's`
    : e.callsign
      ? `❌ Callsign: **${said(e.callsign)}** is not the airline's (${said(e.code)} and a number)`
      : '❌ Callsign: none was filed';
  const schedule =
    e.onSchedule.length > 0
      ? `✅ Schedule: **${e.onSchedule.slice(0, 3).map((s) => said(s.code)).join('**, **')}** is this route at this time`
      : e.routeListed
        ? '❌ Schedule: it has this route, but not at this time'
        : '❌ Schedule: it does not have this route';
  const type = e.aboard.kind === 'company' && e.aboard.type ? said(e.aboard.type) : null;
  const wanted = [...new Set(e.onSchedule.map((s) => s.aircraft).filter((a): a is string => !!a))].slice(0, 3).map(said).join(' or ');
  const aircraft =
    e.aboard.kind === 'unread'
      ? "❔ Aircraft: I couldn't read the airline's aircraft logbooks"
      : e.aboard.kind === 'none'
        ? "❌ Aircraft: it is not in the logbook of any of the airline's aircraft"
        : e.typeOk === false
          ? `❌ Aircraft: flown in the airline's ${type ?? 'aircraft'}, but the schedule asks for ${wanted}`
          : `✅ Aircraft: flown in one of the airline's aircraft${type ? ` (${type})` : ''}`;
  return [callsign, schedule, aircraft];
}

export interface Referral {
  airline: string;
  pilotName: string;
  fshubId: number;
  flight: FlownFlight;
  evidence: Evidence;
  /** Landing safety pay is on, and this landing would have cut the pay. */
  wouldCutPay: boolean;
}

export function referralMessage(r: Referral): string {
  const f = r.flight;
  const rate = Math.round(f.landingRate ?? 0);
  return [
    `🔎 **Hard landing to check** · ${plainText(truncate(r.airline, 60))}`,
    `**Pilot:** **${plainText(truncate(r.pilotName, 60))}** · FsHub ID ${r.fshubId}`,
    `**Flight:** ${f.dep} → ${f.arr}, landed <t:${Math.floor(f.arrivedAt / 1000)}:f> · [FsHub flight #${f.flightId}](https://fshub.io/flight/${f.flightId}/report)`,
    `**Landing rate:** ${rate} fpm${f.aircraftIcao ? ` in the ${said(f.aircraftIcao)}` : ''}`,
    "I can't tell whether this was one of the airline's flights:",
    ...evidenceLines(r.evidence),
    `I haven't messaged the pilot${r.wouldCutPay ? " or cut their pay" : ''}. If it was an airline flight, please take it up with them yourself${r.wouldCutPay ? ', and make the pay cut in the sheet by hand' : ''}.`,
  ].join('\n');
}

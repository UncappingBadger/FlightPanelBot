import type { Store } from '../db/store.js';
import { appNow } from '../util/clock.js';
import { adviseChosen, candidatesFor, takenFlights, type AdviceFlight, type AdviceSource, type FerryAdvice } from './ferryAdvice.js';
import type { OperationsReport } from './operationsUpdate.js';

/**
 * When the Operations Update cannot tell which aircraft a cancelled flight was for, it asks management (the people who may cancel flights), and when they answer the
 * post is changed to say what they said. This keeps what that needs between the two: what was posted, and the fleet and flights as they were when it was, so the
 * answer is worked out against the same facts the post was. Written down per post, so a restart forgets nothing. Pure apart from the store.
 */

const PREFIX = 'ops.post.';
/** A post's record is forgotten after this long, answered or not. */
export const RECORD_KEPT_MS = 14 * 24 * 60 * 60_000;

export interface PostRecord {
  panelId: number;
  channelId: string;
  /** The Operations Update post. */
  messageId: string;
  postedAt: number;
  /** What the post says (its aircraft entries are changed as management answers). */
  report: OperationsReport;
  /** The airline's aircraft and the open flights, as they were when it was posted. */
  fleet: AdviceSource[];
  needs: AdviceFlight[];
  /** Entries (by their place in `report.ferries`) whose question has still to be put to management. */
  unasked: number[];
}

/** One question to management: which aircraft was it? */
export interface Referral {
  /** The Operations Update post the answer goes into, and which of its entries. */
  postMessageId: string;
  index: number;
  flight: AdviceFlight;
  /** Why the flight was cancelled, when that is known. */
  reason: string | null;
  /** The aircraft they may choose, with where each is. */
  options: AdviceSource[];
}

export function savePostRecord(store: Store, record: PostRecord): void {
  store.setKv(`${PREFIX}${record.messageId}`, JSON.stringify(record));
}

function parse(text: string): PostRecord | null {
  try {
    const r = JSON.parse(text) as Partial<PostRecord> | null;
    if (!r || typeof r.panelId !== 'number' || typeof r.messageId !== 'string' || typeof r.channelId !== 'string' || typeof r.postedAt !== 'number') return null;
    if (!r.report || !Array.isArray(r.report.ferries) || !Array.isArray(r.fleet) || !Array.isArray(r.needs) || !Array.isArray(r.unasked)) return null;
    return r as PostRecord;
  } catch {
    return null;
  }
}

export function loadPostRecord(store: Store, messageId: string): PostRecord | null {
  const text = store.getKv(`${PREFIX}${messageId}`);
  return text === null ? null : parse(text);
}

export function listPostRecords(store: Store): PostRecord[] {
  return store.listKvStartingWith(PREFIX).flatMap(({ value }) => {
    const r = parse(value);
    return r ? [r] : [];
  });
}

/** Forget the records that are old, or that cannot be read. */
export function prunePostRecords(store: Store, now: number = appNow()): void {
  for (const { key, value } of store.listKvStartingWith(PREFIX)) {
    const r = parse(value);
    if (!r || now - r.postedAt > RECORD_KEPT_MS) store.deleteKv(key);
  }
}

/** Entries still waiting for an answer. */
export const waiting = (r: PostRecord): number => (r.report.ferries ?? []).filter((a) => a.kind === 'no-aircraft' && a.asked === true).length;

/** The question for one entry of a post, or null when the entry is not waiting for an answer (it has been answered) or there is nobody to choose between. */
export function referralFor(record: PostRecord, index: number, airlineId: number | null): Referral | null {
  const entry = record.report.ferries?.[index];
  if (!entry || entry.kind !== 'no-aircraft' || entry.asked !== true) return null;
  const options = candidatesFor(entry.flight, record.fleet, airlineId);
  if (options.length === 0) return null;
  const reason = record.report.cancelled.find((c) => c.code === entry.flight.code)?.reason ?? null;
  return { postMessageId: record.messageId, index, flight: entry.flight, reason, options };
}

/**
 * What management said about one entry: the serial number of the aircraft it was, or `'none'` for no aircraft. The post's record with that entry changed, and the new
 * advice; null when there is nothing to change (the entry is not waiting, or the aircraft is not one that was offered).
 */
export function answerReferral(record: PostRecord, index: number, choice: number | 'none', airlineId: number | null): { record: PostRecord; advice: FerryAdvice } | null {
  const ferries = record.report.ferries;
  const entry = ferries?.[index];
  if (!ferries || !entry || entry.kind !== 'no-aircraft' || entry.asked !== true) return null;
  let advice: FerryAdvice;
  if (choice === 'none') {
    advice = { kind: 'not-used', flight: entry.flight };
  } else {
    const aircraft = candidatesFor(entry.flight, record.fleet, airlineId).find((a) => a.serial === choice);
    if (!aircraft) return null;
    advice = adviseChosen(entry.flight, aircraft, record.needs, record.fleet, airlineId, takenFlights(ferries));
  }
  const changed = ferries.map((a, i) => (i === index ? advice : a));
  return {
    advice,
    record: { ...record, report: { ...record.report, ferries: changed }, unasked: record.unasked.filter((i) => i !== index) },
  };
}

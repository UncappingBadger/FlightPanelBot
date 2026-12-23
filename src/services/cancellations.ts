import type { Store } from '../db/store.js';
import { plainText, truncate } from '../util/format.js';

/**
 * Why a flight was cancelled, kept for the airline's daily Operations Update. A manager cancelling a flight (the Cancel flight task) says why; a flight the airline's
 * sheet marks CANCELLED by hand has no reason, and is reported as cancelled with none given. Kept as bookkeeping, one entry for each flight, so it needs no change to
 * the database; entries older than `KEEP_MS` are dropped by `pruneCancellations`.
 */

/** What a manager is offered, in this order. "Other" is followed by a question: what was it? */
export const CANCEL_REASONS = [
  { value: 'staffing', label: 'Not enough staffing', description: 'Not enough pilots or crew for the flight' },
  { value: 'sim', label: 'Sim issues', description: 'Problems with the simulator' },
  { value: 'other', label: 'Other', description: 'You are asked to say what the reason is' },
] as const;

export type CancelReasonValue = (typeof CANCEL_REASONS)[number]['value'];

/** The longest a reason typed for "Other" may be. */
export const MAX_REASON_LENGTH = 100;

/** How long a cancellation is remembered. */
const KEEP_MS = 90 * 24 * 3_600_000;

const PREFIX = 'cancel.';
const key = (panelId: number, jobId: number): string => `${PREFIX}${panelId}.${jobId}`;

/** A cancelled flight as remembered: when it was cancelled (or first seen so), and the reason in words, or null when none was given. */
export interface CancelRecord {
  at: number;
  reason: string | null;
}

/** A reason as it is shown and kept: one line, no mentions or formatting, not too long. Empty is no reason. */
export function cleanReason(text: string): string {
  return truncate(plainText(text.replace(/\s+/g, ' ').trim()), MAX_REASON_LENGTH);
}

/** The words for a reason a manager chose from the drop-down (for "Other", the words they typed). Null when the choice is not one that was offered. */
export function reasonWords(value: string, typed: string | null = null): string | null {
  const offered = CANCEL_REASONS.find((r) => r.value === value);
  if (!offered) return null;
  if (offered.value !== 'other') return offered.label;
  const text = cleanReason(typed ?? '');
  return text === '' ? null : text;
}

/** The record of a cancelled flight, or null when none was made. */
export function cancelRecord(store: Store, panelId: number, jobId: number): CancelRecord | null {
  const raw = store.getKv(key(panelId, jobId));
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { at?: unknown; reason?: unknown };
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null;
    return { at: parsed.at, reason: typeof parsed.reason === 'string' && parsed.reason !== '' ? parsed.reason : null };
  } catch {
    return null;
  }
}

/**
 * Remember that a flight was cancelled. A flight already remembered keeps its time; its reason is filled in when it had none and this one has (a manager's reason
 * beats the plain fact that the sheet said CANCELLED), and is never replaced by none.
 */
export function recordCancel(store: Store, panelId: number, jobId: number, at: number, reason: string | null): void {
  const was = cancelRecord(store, panelId, jobId);
  const said = reason === null ? null : cleanReason(reason) || null;
  if (was && (was.reason !== null || said === null)) return;
  store.setKv(key(panelId, jobId), JSON.stringify({ at: was?.at ?? at, reason: said }));
}

/** A read of the sheet begun before a cancellation was written in it can still arrive this long after: it says nothing about whether the flight is back. */
export const REINSTATE_AFTER_MS = 10 * 60_000;

/**
 * Flights the schedule lists as not cancelled (`jobIds`): one remembered as cancelled has been put back (the word taken out of its sheet, or the flight loaded
 * again), so it is forgotten and the Operations Update does not report it.
 */
export function forgetReinstated(store: Store, panelId: number, jobIds: readonly number[], now: number): void {
  const prefix = `${PREFIX}${panelId}.`;
  const remembered = store.listKvStartingWith(prefix);
  if (remembered.length === 0) return;
  const listed = new Set(jobIds);
  for (const { key: k } of remembered) {
    const jobId = Number(k.slice(prefix.length));
    if (!listed.has(jobId)) continue;
    const record = cancelRecord(store, panelId, jobId);
    if (!record || now - record.at >= REINSTATE_AFTER_MS) store.deleteKv(k);
  }
}

/** Forget the cancellations that are old. */
export function pruneCancellations(store: Store, now: number): void {
  for (const { key: k, value } of store.listKvStartingWith(PREFIX)) {
    let at = 0;
    try {
      at = Number((JSON.parse(value) as { at?: unknown }).at);
    } catch {
      /* unreadable: forget it */
    }
    if (!Number.isFinite(at) || now - at > KEEP_MS) store.deleteKv(k);
  }
}

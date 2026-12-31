/** Adversarial stress tests for the sheet-sync/writeback cluster: src/services/writeback.ts, src/services/sheetRetries.ts. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { tokenProvider } from '../src/google/serviceAccount.js';
import { SheetsApi } from '../src/google/sheetsApi.js';
import { parseScheduleValues } from '../src/jobs/sheet.js';
import { RETRY_AFTER_MS, SheetRetries } from '../src/services/sheetRetries.js';
import { SheetWriteBack } from '../src/services/writeback.js';
import { FakeGoogle, makeServiceAccount, SHEET_ID, TAB_GID } from './fake-google.js';
import { makeHarness, USER_A, type Harness } from './helpers.js';

const MANAGER = '999999999999999999';
const K = 'EGLL-EGCC@2026-11-12'; // row 3 of the made-up sheet, empty

describe('stress: the sheet-sync/writeback cluster', () => {
  const { account, publicKey } = makeServiceAccount();
  let h: Harness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  let retries: SheetRetries;
  let sent: Array<{ to: string; text: string }>;

  const pid = () => h.panel.id;
  const job = () => h.store.listJobs(pid()).find((j) => j.sourceKey === K)!;

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    h.store.updatePanel(pid(), { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
    h.jobs.sync(pid(), parseScheduleValues(g.values, h.clock.now)!.jobs);
    sent = [];
    retries = new SheetRetries({
      store: h.store,
      jobs: h.jobs,
      writeback: wb,
      send: async (to, text) => {
        sent.push({ to, text });
        return true;
      },
      managers: async () => [MANAGER],
      now: () => h.clock.now,
    });
  });
  afterEach(async () => {
    await h.close();
  });

  it('FIXED: a "complete" retry that ticks the sheet as flown, then has the job get cancelled underneath it before jobs.complete() runs, now flags a manager instead of leaving the sheet and the bot\'s own records silently disagreeing', async () => {
    h.jobs.reserve(job().id, [1], USER_A);
    const j = job();
    // Queue a completion the sheet didn't take the first time (as dm.ts does when the write fails and is retryable).
    h.store.addSheetRetry({ panelId: pid(), kind: 'complete', jobId: j.id, discordId: USER_A.discordId, sourceKey: j.sourceKey, code: j.code, name: 'alice', oldName: null, flights: [], dueAt: h.clock.now + RETRY_AFTER_MS, createdAt: h.clock.now });
    // Someone (an admin, or a manager's /cancel) cancels the flight in Discord in the moment between the retry's Google write landing and
    // SheetRetries going on to call jobs.complete() afterwards - exactly the kind of thing `run()`'s own comment about "a bot closed part-way"
    // already anticipates can happen around a write, just not from this direction.
    g.beforeNextWrite = () => h.jobs.cancelByManager(h.panel, j.id, 'test');
    h.clock.now += RETRY_AFTER_MS + 1000;
    await retries.run();
    // The write-back already committed (ticked the sheet as flown by alice) before the cancellation was visible to it - that part of the
    // race can't be undone. But the bot's own record never shows it as completed (the manager's cancellation won the local race), so the
    // sheet and the bot's own record of this flight now permanently disagree. A manager should be told to look, the same way `lookAt`
    // already does when a write lands on a row that moved out from under it - this is the same kind of "I may have left the sheet wrong"
    // situation, just reached from the job-state side instead of the sheet-row side.
    const after = h.store.getJob(j.id)!;
    assert.equal(after.completedAt, null, 'the bot never recorded a completion for this flight');
    assert.ok(
      sent.some((m) => m.to === MANAGER),
      'FIXED: a manager is now told the sheet shows TST-001 as flown by alice when the bot\'s own record says it was cancelled, not completed',
    );
  });

  it('a "claim" retry correctly becomes a no-op once the reservation was given back in the meantime (sanity check: the easy case already works)', async () => {
    h.jobs.reserve(job().id, [1], USER_A);
    const j = job();
    h.store.addSheetRetry({ panelId: pid(), kind: 'claim', jobId: j.id, discordId: USER_A.discordId, sourceKey: j.sourceKey, code: j.code, name: 'alice', oldName: null, flights: [], dueAt: h.clock.now + RETRY_AFTER_MS, createdAt: h.clock.now });
    h.jobs.release(j.id, USER_A.discordId, [1]);
    h.clock.now += RETRY_AFTER_MS + 1000;
    await retries.run();
    assert.equal(g.cell('E3'), '', 'correctly skipped: the pilot gave it back before the retry ran');
  });

  it('FIXED (same root cause): a "claim" retry\'s write landing on the sheet right as the reservation is independently released no longer leaves the sheet keeping a name the bot no longer thinks is reserved', async () => {
    h.jobs.reserve(job().id, [1], USER_A);
    const j = job();
    h.store.addSheetRetry({ panelId: pid(), kind: 'claim', jobId: j.id, discordId: USER_A.discordId, sourceKey: j.sourceKey, code: j.code, name: 'alice', oldName: null, flights: [], dueAt: h.clock.now + RETRY_AFTER_MS, createdAt: h.clock.now });
    // The release happens after `apply()`'s synchronous `holds`/`open` check passes, but before the write actually reaches Google.
    g.beforeNextWrite = () => h.jobs.release(j.id, USER_A.discordId, [1]);
    h.clock.now += RETRY_AFTER_MS + 1000;
    await retries.run();
    assert.equal(g.cell('E3'), '', "the sheet should not keep alice's name for a flight the bot now shows as open, unheld");
  });
});

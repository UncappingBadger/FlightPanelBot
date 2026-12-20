import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { tokenProvider } from '../src/google/serviceAccount.js';
import { SheetsApi } from '../src/google/sheetsApi.js';
import { JobError } from '../src/services/jobs.js';
import { SheetWriteBack, WriteBackError } from '../src/services/writeback.js';
import { DONE_COL, FakeGoogle, makeServiceAccount, PILOT_COL, SHEET_ID, TAB_GID } from './fake-google.js';
import { HOUR, makeHarness, sj, USER_A, USER_B, type Harness } from './helpers.js';

/* Everything below is made up: the airline, its pilots and their flights. */

const { account, publicKey } = makeServiceAccount();
const K = { open: 'EGLL-EGCC@2026-11-12', taken: 'EGCC-EGLL@2026-11-12', cancelled: 'EGLL-LFPG@2026-11-12', other: 'EGLL-EGPH@2026-11-12' };

describe('cancelling a flight in the sheet', () => {
  let h: Harness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  const panel = () => h.store.getPanel(h.panel.id)!;

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now });
    h.store.updatePanel(h.panel.id, { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
  });
  afterEach(() => h.close());

  it('writes CANCELLED in the Pilot cell and ticks the box of an open flight, and touches nothing else', async () => {
    assert.equal(await wb.cancelFlight(panel(), K.open), true);
    assert.equal(g.cell(`${PILOT_COL}3`), 'CANCELLED');
    assert.equal(g.cell(`${DONE_COL}3`), 'TRUE');
    assert.deepEqual(g.writes.flatMap((w) => w.data.map((d) => d.range)).sort(), [`'Example Air Sign Up'!E3`, `'Example Air Sign Up'!H3`]);
    assert.equal(g.cell(`${PILOT_COL}4`), 'Taylor', 'the next flight is left alone');
  });

  it('replaces the name of a pilot the sheet shows against the flight', async () => {
    assert.equal(await wb.cancelFlight(panel(), K.taken, { pilot: 'Taylor' }), true);
    assert.equal(g.cell(`${PILOT_COL}4`), 'CANCELLED');
    assert.equal(g.cell(`${DONE_COL}4`), 'TRUE');
  });

  it('only ticks the box of a flight the sheet already shows as cancelled, and writes nothing when that is done too', async () => {
    assert.equal(await wb.cancelFlight(panel(), K.cancelled), false, 'cancelled and ticked: nothing to write');
    assert.equal(g.writes.length, 0);
    g.values[5]![7] = 'FALSE';
    assert.equal(await wb.cancelFlight(panel(), K.cancelled), true);
    assert.equal(g.cell(`${PILOT_COL}6`), 'CANCELLED');
    assert.equal(g.cell(`${DONE_COL}6`), 'TRUE');
  });

  it('never cancels a flight the sheet shows as flown', async () => {
    g.values[3]![7] = 'TRUE'; // Taylor's flight, ticked
    await assert.rejects(wb.cancelFlight(panel(), K.taken, { pilot: 'Taylor' }), (e: unknown) => e instanceof WriteBackError && e.code === 'CLOSED' && /already shows that flight as completed/.test(e.message));
    assert.equal(g.cell(`${PILOT_COL}4`), 'Taylor');
    assert.equal(g.writes.length, 0);
  });

  it('says so when the flight is not in the sheet any more', async () => {
    g.values.splice(2, 1); // the row of the open flight is gone
    await assert.rejects(wb.cancelFlight(panel(), K.open), (e: unknown) => e instanceof WriteBackError && /can't find that flight/.test(e.message));
  });
});

describe('a manager cancelling a flight on the panel', () => {
  let h: Harness;
  const pid = () => h.panel.id;
  const panel = () => h.store.getPanel(pid())!;
  const idOf = (key: string) => h.store.listJobs(pid()).find((j) => j.sourceKey === key)!.id;

  beforeEach(async () => {
    h = await makeHarness();
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC'), sj('two', 'EGLL-EGKK-EGCC')]);
  });
  afterEach(() => h.close());

  it('takes the pilot off, tells them (as for a flight the sheet cancels), closes the flight and leaves the others', () => {
    h.jobs.reserve(idOf('a'), [1], USER_A);
    h.jobs.reserve(idOf('b'), [1], USER_B);
    h.emitted.length = 0;
    const told = h.jobs.cancelByManager(panel(), idOf('a'));
    assert.deepEqual(told.map((n) => [n.discordId, n.jobCode, n.legNos, n.reason]), [[USER_A.discordId, h.store.getJob(idOf('a'))!.code, [1], 'cancelled']]);
    assert.deepEqual(h.emitted.filter((e) => e.type === 'released').map((e: any) => e.notice.discordId), [USER_A.discordId]);
    assert.ok(h.emitted.some((e) => e.type === 'changed'), 'the panel is redrawn');
    assert.equal(h.store.getJob(idOf('a'))!.status, 'expired');
    assert.equal(h.store.getJobView(idOf('a'))!.legs[0]!.holder, null);
    assert.equal(h.store.getJobView(idOf('b'))!.legs[0]!.holder?.discordId, USER_B.discordId, 'another flight is left as it was');
    assert.deepEqual(h.jobs.open(pid()).map((v) => v.job.sourceKey).sort(), ['b', 'two']);
  });

  it('tells every pilot of a flight with several legs, and a backup that their spot ended', () => {
    const id = idOf('two');
    h.jobs.reserve(id, [1], USER_A);
    h.jobs.reserve(id, [2], USER_B);
    h.jobs.cancelByManager(panel(), id); // the two pilots of one flight are told, one notice each
    const pilots = h.emitted.filter((e) => e.type === 'released').map((e: any) => [e.notice.discordId, e.notice.legNos]);
    assert.deepEqual(pilots.sort(), [[USER_A.discordId, [1]], [USER_B.discordId, [2]]]);
    h.jobs.reserve(idOf('a'), [1], USER_A);
    h.jobs.reserve(idOf('b'), [1], USER_B);
    h.jobs.addBackup(idOf('a'), { discordId: USER_B.discordId, username: USER_B.username });
    h.jobs.addBackup(idOf('b'), { discordId: USER_A.discordId, username: USER_A.username });
    h.emitted.length = 0;
    h.jobs.cancelByManager(panel(), idOf('a'));
    assert.deepEqual(h.emitted.filter((e) => e.type === 'backup-ended').map((e: any) => [e.notice.discordId, e.notice.reason]), [[USER_B.discordId, 'cancelled']]);
    assert.equal(h.store.getJobView(idOf('a'))!.backup, null);
    assert.equal(h.store.getJobView(idOf('b'))!.backup?.discordId, USER_A.discordId, 'the other flight keeps its backup');
  });

  it('cancels a flight nobody holds, telling nobody', () => {
    h.emitted.length = 0;
    assert.deepEqual(h.jobs.cancelByManager(panel(), idOf('b')), []);
    assert.equal(h.store.getJob(idOf('b'))!.status, 'expired');
    assert.equal(h.emitted.filter((e) => e.type === 'released').length, 0);
  });

  it('refuses a flight that is already closed, completed or another panel\'s, changing nothing', () => {
    h.jobs.reserve(idOf('a'), [1], USER_A);
    h.jobs.cancelByManager(panel(), idOf('a'));
    h.emitted.length = 0;
    assert.throws(() => h.jobs.cancelByManager(panel(), idOf('a')), (e: unknown) => e instanceof JobError && /no longer open/.test(e.message));
    h.store.updateJob(idOf('b'), { completedAt: h.clock.now - HOUR });
    assert.throws(() => h.jobs.cancelByManager(panel(), idOf('b')), JobError);
    assert.throws(() => h.jobs.cancelByManager({ ...panel(), id: pid() + 99 }, idOf('two')), JobError);
    assert.throws(() => h.jobs.cancelByManager(panel(), 987654), JobError);
    assert.equal(h.emitted.length, 0);
    assert.equal(h.store.getJob(idOf('two'))!.status, 'open');
  });
});

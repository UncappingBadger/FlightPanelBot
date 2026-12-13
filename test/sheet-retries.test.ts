/** A change to the sheet that did not take: tried again after a few minutes, then handed to a manager. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { componentHandlers } from '../src/discord/commands/index.js';
import { handleDmMessage } from '../src/discord/dm.js';
import { tokenProvider } from '../src/google/serviceAccount.js';
import { SheetsApi } from '../src/google/sheetsApi.js';
import { parseScheduleValues } from '../src/jobs/sheet.js';
import { RETRY_AFTER_MS, SheetRetries } from '../src/services/sheetRetries.js';
import { SheetWriteBack } from '../src/services/writeback.js';
import { FakeChannel, FakeUser, fakeComponent, fakeDm, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';
import { FakeGoogle, makeServiceAccount, SHEET_ID, TAB_GID } from './fake-google.js';
import { CHANNEL, makeHarness, USER_A, USER_B, type Harness } from './helpers.js';

const MANAGER = '999999999999999999';
const K = 'EGLL-EGCC@2026-11-12'; // row 3 of the made-up sheet, empty

describe('a change to the sheet that did not take', () => {
  const { account, publicKey } = makeServiceAccount();
  let h: Harness;
  let d: DiscordHarness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  let retries: SheetRetries;
  let alice: FakeUser;
  let sent: Array<{ to: string; text: string }>;
  let managerReachable: boolean;

  const pid = () => h.panel.id;
  const job = () => h.store.listJobs(pid()).find((j) => j.sourceKey === K)!;
  const holder = () => h.jobs.view(job().id)!.legs[0]!.holder;
  const make = () =>
    new SheetRetries({
      store: h.store,
      jobs: h.jobs,
      writeback: wb,
      send: async (to, text) => {
        if (to === MANAGER && !managerReachable) return false;
        sent.push({ to, text });
        return true;
      },
      managers: async () => [MANAGER],
      now: () => h.clock.now,
    });
  const press = async (user: FakeUser, customId: string, values?: string[]) => {
    const f = fakeComponent(user, customId, values ? { values } : {});
    await componentHandlers.find((x) => x.prefix === customId.split(':')[0])!.handle(d.ctx, f.i);
    return f.calls;
  };
  const reserve = async (user: FakeUser, code = 'TST-001') => {
    await press(user, `panel:reserve:${pid()}`);
    await handleDmMessage(d.ctx, fakeDm(user, code));
  };
  const later = async () => {
    h.clock.now += RETRY_AFTER_MS + 1000;
    await retries.run();
  };
  const to = (id: string) => sent.filter((m) => m.to === id).map((m) => m.text);
  const waiting = () => h.store.listDueSheetRetries(h.clock.now + 24 * 3_600_000).length;

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    d = makeDiscordHarness(h, { writeback: wb });
    alice = d.client.user(new FakeUser(USER_A.discordId, 'alice'));
    d.client.channels_.set(CHANNEL, d.client.channel(CHANNEL) as FakeChannel);
    h.store.updatePanel(pid(), { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
    h.jobs.sync(pid(), parseScheduleValues(g.values, h.clock.now)!.jobs);
    sent = [];
    managerReachable = true;
    retries = make();
    d.ctx.sheetRetries = retries;
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  it('tells the pilot it will be tried again, and writes it a few minutes later', async () => {
    g.mode = 'down';
    await reserve(alice);
    assert.match(alice.lastText, /it may not show your name yet\. I'll check and try again in 5 minutes, and ask a manager if that doesn't work either\./);
    assert.ok(holder(), 'the reservation stands');
    g.mode = 'ok';
    await retries.run();
    assert.equal(g.cell('E3'), '', 'not before its time');
    await later();
    assert.equal(g.cell('E3'), 'alice (FSHub 1001)');
    assert.equal(holder()!.sheetName, 'alice (FSHub 1001)');
    assert.deepEqual(to(alice.id), ["✅ **TST-001** now shows your name in the airline's sheet."]);
    assert.deepEqual(to(MANAGER), []);
    assert.equal(waiting(), 0);
  });

  it('asks a manager to do it by hand when it fails again, and tells the pilot, once', async () => {
    g.mode = 'down';
    await reserve(alice);
    await later();
    assert.equal(to(MANAGER).length, 1);
    assert.match(to(MANAGER)[0]!, /even after trying again\. Please do this by hand:\n• \*\*TST-001\*\*: put \*\*alice \\\(FSHub 1001\\\)\*\* in the \*Pilot\* cell: they reserved it/);
    assert.match(to(alice.id)[0]!, /I still couldn't update the airline's sheet for \*\*TST-001\*\*\. I've asked a manager to do it\./);
    await later();
    assert.equal(to(MANAGER).length, 1, 'not asked over and over');
    assert.equal(waiting(), 0);
  });

  it('says so when no manager can be reached', async () => {
    g.mode = 'down';
    await reserve(alice);
    managerReachable = false;
    await later();
    assert.match(to(alice.id)[0]!, /I couldn't reach a manager, so please ask one to do it\./);
  });

  it('keeps what is waiting across a restart', async () => {
    g.mode = 'down';
    await reserve(alice);
    g.mode = 'ok';
    retries = make(); // as after a restart: only the database remembers
    await later();
    assert.equal(g.cell('E3'), 'alice (FSHub 1001)');
  });

  it('takes the name out again if the flight was given back in the meantime', async () => {
    // The write reaches the sheet, but the check of it fails: the pilot then gives the flight back before the retry.
    g.beforeNextWrite = () => {
      g.mode = 'down';
    };
    await reserve(alice);
    g.mode = 'ok';
    assert.equal(g.cell('E3'), 'alice (FSHub 1001)');
    h.jobs.release(job().id, alice.id);
    await later();
    assert.equal(g.cell('E3'), '');
    assert.deepEqual(to(MANAGER), []);
  });

  it('takes a name off later when giving the flight back could not', async () => {
    await reserve(alice);
    g.mode = 'down';
    const calls = await press(alice, `panel:release:${pid()}`, [`${job().id}:1`]);
    assert.match(calls.edits.at(-1)!.content, /I couldn't make sure your name is off the airline's sheet\. I'll check and try again/);
    g.mode = 'ok';
    assert.equal(g.cell('E3'), 'alice (FSHub 1001)');
    await later();
    assert.equal(g.cell('E3'), '');
    assert.deepEqual(to(alice.id), ["✅ I've now taken your name off **TST-001** in the airline's sheet."]);
  });

  const giveId = async (user: FakeUser, id: number) => {
    await handleDmMessage(d.ctx, fakeDm(user, `fshub ${id}`));
    await handleDmMessage(d.ctx, fakeDm(user, 'yes'));
  };

  it('changes the FsHub ID after the name a few minutes later when the sheet could not be reached', async () => {
    await reserve(alice);
    g.mode = 'down';
    await giveId(alice, 2002);
    assert.equal(g.cell('E3'), 'alice (FSHub 1001)', 'not changed yet');
    assert.equal(waiting(), 1);
    g.mode = 'ok';
    await later();
    assert.equal(g.cell('E3'), 'alice (FSHub 2002)');
    assert.equal(holder()!.sheetName, 'alice (FSHub 2002)');
    assert.equal(waiting(), 0);
    assert.deepEqual(to(MANAGER), []);
  });

  it('drops that change when the ID was changed again in the meantime, and the newer change stands', async () => {
    await reserve(alice);
    g.mode = 'down';
    await giveId(alice, 2002);
    assert.equal(waiting(), 1);
    g.mode = 'ok';
    await giveId(alice, 3003); // the sheet is reachable again, so this one lands at once
    assert.equal(g.cell('E3'), 'alice (FSHub 3003)');
    await later();
    assert.equal(g.cell('E3'), 'alice (FSHub 3003)', 'the older change does not come back');
    assert.equal(waiting(), 0);
  });

  it('gives the sheet the last word: a name that got there first ends the reservation', async () => {
    g.mode = 'down';
    await reserve(alice);
    g.mode = 'ok';
    g.values[2]![4] = 'Morgan';
    await later();
    assert.equal(holder(), null);
    assert.match(to(alice.id)[0]!, /already names \*\*Morgan\*\* for that flight\. So \*\*TST-001\*\* is no longer reserved for you\./);
    assert.deepEqual(to(MANAGER), []);
  });

  it('keeps only the latest change to a cell', async () => {
    await reserve(alice);
    g.mode = 'down';
    await press(alice, `panel:release:${pid()}`, [`${job().id}:1`]);
    assert.equal(waiting(), 1);
    h.jobs.reserve(job().id, [1], USER_B);
    retries.later({ panelId: pid(), kind: 'claim', jobId: job().id, discordId: USER_B.discordId, sourceKey: K, code: 'TST-001', name: 'bob' });
    assert.equal(waiting(), 1);
  });

  it('takes ten a pass after an outage, so that Google is not asked for everything at once', async () => {
    for (let i = 0; i < 14; i++) retries.later({ panelId: pid(), kind: 'unclaim', jobId: 1000 + i, discordId: null, sourceKey: K, code: `TST-9${i}`, name: 'nobody' });
    await later();
    assert.equal(waiting(), 4);
    await retries.run();
    assert.equal(waiting(), 0);
  });

  it('drops what is waiting once the bot no longer writes to the sheet', async () => {
    g.mode = 'down';
    await reserve(alice);
    h.store.updatePanel(pid(), { writeback: false });
    await later();
    assert.equal(waiting(), 0);
    assert.deepEqual(to(MANAGER), []);
  });
});

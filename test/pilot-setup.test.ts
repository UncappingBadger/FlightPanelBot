import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { componentHandlers } from '../src/discord/commands/index.js';
import { handleDmMessage } from '../src/discord/dm.js';
import { FerryDesk } from '../src/discord/ferryUi.js';
import type { Cell, SheetsPort } from '../src/google/sheetsApi.js';
import type { SheetRef } from '../src/jobs/sheet.js';
import { isPilotInfoTab, planPilotInfo, type PilotInfoClaims, type PilotInfoEntry } from '../src/services/pilotInfo.js';
import { SheetWriteBack } from '../src/services/writeback.js';
import { fakeComponent, fakeDm, fakeModal, FakeUser, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';
import { makeHarness, sj, USER_A, USER_B, type Harness } from './helpers.js';

/* Every pilot, name and account number here is made up. */

const HEADER = ['Pilot', 'FSHUB ID', 'Bank Acct', 'Notes'];
const ACCOUNT = '9954-0000123';
const OTHER_ACCOUNT = '9954-0000456';

const nobody = (): PilotInfoClaims => ({ fshubIds: new Set(), names: new Set(), rows: [] });
const entry = (over: Partial<PilotInfoEntry> = {}): PilotInfoEntry => ({ name: 'Alex Smith', formerNames: [], fshubId: 4821, account: ACCOUNT, accountChanged: true, ...over });
const cellsOf = (cells: Cell[]) => Object.fromEntries(cells.map((c) => [c.a1, c.value]));

describe('choosing the row on the Pilot Info tab', () => {
  const saved = (r: ReturnType<typeof planPilotInfo>) => {
    assert.equal(r.kind, 'save', JSON.stringify(r));
    return r as Extract<ReturnType<typeof planPilotInfo>, { kind: 'save' }>;
  };

  it('knows the tab by its name', () => {
    for (const t of ['Pilot Info', 'pilot info', 'PilotInfo', 'Pilot Information']) assert.equal(isPilotInfoTab(t), true, t);
    for (const t of ['Pilots', 'Sign Up', 'Pilot Info (old)']) assert.equal(isPilotInfoTab(t), false, t);
  });

  it('adds a new pilot below the last row in use, writing the ID as a number', () => {
    const plan = saved(planPilotInfo([HEADER, ['Taylor', '7', OTHER_ACCOUNT], [], ['', '', '', 'a note']], entry(), null, nobody()));
    assert.equal(plan.added, true);
    assert.equal(plan.row, 3);
    assert.deepEqual(cellsOf(plan.cells), { A3: 'Alex Smith', B3: 4821, C3: ACCOUNT });
    assert.deepEqual(plan.accountWritten, { from: '' });
  });

  it('finds their row by the FsHub ID and writes only what differs, leaving other columns alone', () => {
    const plan = saved(planPilotInfo([HEADER, ['A. Smith', '4821', ACCOUNT, 'keep me']], entry(), null, nobody()));
    assert.equal(plan.added, false);
    assert.deepEqual(cellsOf(plan.cells), { A2: 'Alex Smith' });
    assert.equal(plan.accountWritten, null);
    assert.equal(plan.byNameOnly, false);
  });

  it('takes a row by name alone only when it has no FsHub ID, and says that it did', () => {
    const plan = saved(planPilotInfo([HEADER, ['alex smith', '', '']], entry(), null, nobody()));
    assert.equal(plan.row, 2);
    assert.equal(plan.byNameOnly, true);
    assert.deepEqual(cellsOf(plan.cells), { A2: 'Alex Smith', B2: 4821, C2: ACCOUNT });
  });

  it('never takes over a row that may be somebody else’s', () => {
    const refusal = (values: string[][], claims = nobody(), e = entry()) => {
      const r = planPilotInfo(values, e, null, claims);
      return r.kind === 'refused' ? r.why : r.kind;
    };
    assert.equal(refusal([HEADER, ['Alex Smith', '999', OTHER_ACCOUNT]]), 'other-id');
    assert.equal(refusal([HEADER], { ...nobody(), fshubIds: new Set([4821]) }), 'claimed');
    assert.equal(refusal([HEADER], { ...nobody(), names: new Set(['alex smith']) }), 'claimed');
    assert.equal(refusal([HEADER, ['Jo Park', '4821', OTHER_ACCOUNT]], { ...nobody(), rows: [{ row: 2, name: 'Jo Park', fshubId: 4821 }] }), 'taken');
    assert.equal(refusal([HEADER, ['Alex Smith', '', ''], ['Alex Smith', '', '']]), 'duplicate');
    assert.equal(refusal([HEADER, ['Someone', '4821', ''], ['Alex Smith', '', '']]), 'duplicate');
    assert.equal(refusal([['Name', 'Hours']]), 'no-columns');
  });

  it('replaces an account in the sheet only when the pilot changed it, and fills an empty one either way', () => {
    const unchanged = entry({ accountChanged: false });
    const kept = saved(planPilotInfo([HEADER, ['Alex Smith', '4821', OTHER_ACCOUNT]], unchanged, null, nobody()));
    assert.deepEqual(kept.cells, []);
    assert.equal(kept.account, OTHER_ACCOUNT, 'what the sheet holds is what is reported');

    const filled = saved(planPilotInfo([HEADER, ['Alex Smith', '4821', '']], unchanged, null, nobody()));
    assert.deepEqual(cellsOf(filled.cells), { C2: ACCOUNT });

    const changed = saved(planPilotInfo([HEADER, ['Alex Smith', '4821', OTHER_ACCOUNT]], entry(), null, nobody()));
    assert.deepEqual(cellsOf(changed.cells), { C2: ACCOUNT });
    assert.deepEqual(changed.accountWritten, { from: OTHER_ACCOUNT });

    const empty = saved(planPilotInfo([HEADER, ['Alex Smith', '4821', OTHER_ACCOUNT]], entry({ account: null, accountChanged: false }), null, nobody()));
    assert.deepEqual(empty.cells, [], 'no account given leaves the one there');
  });

  it('keeps to the row it saved before, wherever that row has moved to', () => {
    const mine = { row: 2, name: 'Old Name', fshubId: 4821 };
    const plan = saved(planPilotInfo([HEADER, ['Taylor', '7', ''], ['Old Name', '4821', ACCOUNT]], entry(), mine, nobody()));
    assert.equal(plan.row, 3);
    assert.deepEqual(cellsOf(plan.cells), { A3: 'Alex Smith' });
  });
});

/** A sheet with a schedule tab (gid 0) and a Pilot Info tab (gid 9), held as rows of text. */
class FakeSheet implements SheetsPort {
  readonly grids = new Map<string, string[][]>([
    ['0', [['Route', 'Date', 'Landing Window Zulu', 'Pilot', 'Flight Completed']]],
    ['9', [HEADER.slice(0, 3), ['Taylor', '7', OTHER_ACCOUNT]]],
  ]);
  titles = new Map<string, string>([
    ['0', 'Sign Up'],
    ['9', 'Pilot Info'],
  ]);
  fail = false;
  get info(): string[][] {
    return this.grids.get('9')!;
  }
  private grid(ref: SheetRef): string[][] {
    if (this.fail) throw new Error('Google is down');
    return this.grids.get(ref.gid ?? '0')!;
  }
  async tabs() {
    return [...this.titles].map(([gid, title]) => ({ gid, title }));
  }
  async tabTitle(ref: SheetRef) {
    return this.titles.get(ref.gid ?? '0')!;
  }
  async readTab(ref: SheetRef) {
    return { title: await this.tabTitle(ref), values: this.grid(ref).map((r) => [...r]) };
  }
  async update(ref: SheetRef, _title: string, cells: Cell[]) {
    const grid = this.grid(ref);
    for (const c of cells) {
      const m = /^([A-Z])(\d+)$/.exec(c.a1)!;
      const col = m[1]!.charCodeAt(0) - 65;
      const row = Number(m[2]) - 1;
      while (grid.length <= row) grid.push([]);
      while (grid[row]!.length <= col) grid[row]!.push('');
      grid[row]![col] = String(c.value);
    }
  }
  async columnNumberFormats() {
    return { sheetId: 9, types: new Map<number, string>() };
  }
  async setNumberFormat() {}
}

describe('My details', () => {
  let h: Harness;
  let d: DiscordHarness;
  let sheet: FakeSheet;
  let alice: FakeUser;
  let bob: FakeUser;
  let pid: number;
  /** What the people who pay were told. */
  let notices: string[];

  beforeEach(async () => {
    h = await makeHarness();
    h.store.updatePanel(h.panel.id, { sheetId: 'sheet1', sheetGid: '0', writeback: true });
    sheet = new FakeSheet();
    d = makeDiscordHarness(h, { pilotIds: false, fshub: true, writeback: new SheetWriteBack(sheet, 'bot@example.com', { now: () => h.clock.now }) });
    d.fshub!.pilots.set(4821, { id: 4821, name: 'Ann Pilot', base: 'EGLL', country: 'GB' });
    notices = [];
    d.ctx.tellPayers = async (_panel, text) => {
      notices.push(text);
      return true;
    };
    alice = d.client.user(new FakeUser(USER_A.discordId, USER_A.username));
    bob = d.client.user(new FakeUser(USER_B.discordId, USER_B.username));
    pid = h.panel.id;
    h.jobs.sync(pid, [sj('s', 'EGLL-EGKK')]);
    await d.panels.refresh(pid);
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  const handlerFor = (customId: string) => componentHandlers.find((x) => x.prefix === customId.split(':')[0])!;
  const press = async (user: FakeUser, customId: string, o: { roles?: string[] } = {}) => {
    const f = fakeComponent(user, customId, o);
    await handlerFor(customId).handle(d.ctx, f.i);
    return f.calls;
  };
  const send = async (user: FakeUser, customId: string, fields: Record<string, string>, o: { roles?: string[] } = {}) => {
    const f = fakeModal(user, customId, fields, o);
    await handlerFor(customId).handle(d.ctx, f.i);
    return f.calls;
  };
  const fill = (user: FakeUser, fields: Partial<Record<'fshub' | 'name' | 'account' | 'simbrief', string>> = {}) =>
    send(user, `pilot:form:${pid}:me`, { fshub: '4821', name: 'Alex Smith', account: ACCOUNT, ...fields });
  const confirm = (user: FakeUser) => press(user, `pilot:formyes:${pid}:me`);
  const ids = (payload: any): string[] => (payload.components ?? []).flatMap((r: any) => r.toJSON().components.map((c: any) => c.custom_id));
  const values = (modal: any): Record<string, string> => Object.fromEntries(modal.toJSON().components.map((r: any) => [r.components[0].custom_id, r.components[0].value ?? '']));
  const say = (user: FakeUser, text: string) => handleDmMessage(d.ctx, fakeDm(user, text));

  it('opens one form from the panel button, with nothing filled in that the bot does not know', async () => {
    const calls = await press(alice, `panel:details:${pid}`);
    const modal = calls.modals[0];
    assert.equal(modal.toJSON().custom_id, `pilot:form:${pid}:me`);
    assert.equal(modal.toJSON().title, 'Your pilot details');
    assert.equal(calls.defers.length, 0, 'a form has to be the first answer to a press');
    assert.deepEqual(values(modal), { fshub: '', name: USER_A.username, account: '', simbrief: '' });
  });

  it('looks the ID up and asks whether it is theirs, saving nothing until they say yes', async () => {
    const asked = await fill(alice);
    assert.deepEqual(asked.defers[0], { flags: 64 }, 'private');
    assert.match(asked.edits[0].content, /^FsHub says pilot \*\*4821\*\* is \*\*Ann Pilot\*\* \(base EGLL, GB\)\./);
    assert.match(asked.edits[0].content, /\*\*Is that you\?\*\*\nNothing is saved until you say yes\./);
    assert.deepEqual(ids(asked.edits[0]), [`pilot:formyes:${pid}:me`, `pilot:formno:${pid}:me`]);
    assert.equal(h.store.getPilotId(alice.id), null);
    assert.equal(h.store.getPilotName(alice.id), null);
    assert.equal(sheet.info.length, 2, 'the sheet is untouched');

    const done = await confirm(alice);
    assert.deepEqual(h.store.getPilotLink(alice.id), { fshubId: 4821, name: 'Ann Pilot', source: 'typed' });
    assert.equal(h.store.getPilotName(alice.id), 'Alex Smith');
    assert.deepEqual(sheet.info[2], ['Alex Smith', '4821', ACCOUNT]);
    assert.deepEqual(sheet.info[1], ['Taylor', '7', OTHER_ACCOUNT], 'nobody else’s row changes');

    const card = done.edits[0].content as string;
    assert.match(card, /\*\*Your pilot details\*\* · Test Air/);
    assert.match(card, /FsHub ID: \*\*4821\*\*.*Ann Pilot/);
    assert.match(card, /Name: \*\*Alex Smith\*\*/);
    assert.match(card, new RegExp(`Pay account: \`${ACCOUNT}\``));
    assert.match(card, /Payment messages: off/);
    assert.match(card, /✅ Saved to the Pilot Info tab\./);
    assert.deepEqual(ids(done.edits[0]), [`pilot:edit:${pid}`, 'pilot:payments']);

    assert.equal(notices.length, 1);
    assert.match(notices[0]!, new RegExp(`<@${alice.id}> \\(Alex Smith\\) added themselves on row 3: the pay account is now \`${ACCOUNT}\``));
  });

  it('on "No, fix it" opens the form again as it was filled in, and saves nothing', async () => {
    await fill(alice, { fshub: '4821' });
    const calls = await press(alice, `pilot:formno:${pid}:me`);
    assert.deepEqual(values(calls.modals[0]), { fshub: '4821', name: 'Alex Smith', account: ACCOUNT, simbrief: '' });
    assert.equal(h.store.getPilotId(alice.id), null);
  });

  it('asks them to double-check an ID FsHub does not have', async () => {
    const calls = await fill(alice, { fshub: '999999' });
    assert.match(calls.edits[0].content, /FsHub has no pilot with the ID \*\*999999\*\*\. Please double-check your ID/);
    assert.match(calls.edits[0].content, /Nothing has been saved\./);
    assert.deepEqual(ids(calls.edits[0]), [`pilot:formfix:${pid}:me`]);
    assert.equal(h.store.getPilotId(alice.id), null);
    assert.equal(sheet.info.length, 2);
  });

  it('asks them to check it themselves when FsHub cannot be asked', async () => {
    d.fshub!.error = new Error('FsHub is down');
    const calls = await fill(alice);
    assert.match(calls.edits[0].content, /I couldn't look \*\*4821\*\* up on FsHub, so please double-check it yourself/);
    assert.equal(h.store.getPilotId(alice.id), null);
    await confirm(alice);
    assert.equal(h.store.getPilotId(alice.id), 4821);
  });

  it('refuses what cannot be saved, naming the problem', async () => {
    for (const [fields, why] of [
      [{ fshub: 'Ann' }, /couldn't read that as a FsHub pilot ID/],
      [{ name: 'OPEN' }, /can't use that name/],
      [{ name: 'Cancelled Carl' }, /can't use that name/],
      [{ account: '12345' }, /isn't an account number/],
    ] as const) {
      const calls = await fill(alice, fields);
      assert.match(calls.edits[0].content, why);
      assert.match(calls.edits[0].content, /Nothing has been saved\./);
    }
    assert.equal(h.store.getPilotId(alice.id), null);
    assert.equal(sheet.info.length, 2);
  });

  it('saves an optional SimBrief pilot ID alongside the FsHub one, and shows it on the card', async () => {
    await fill(alice, { simbrief: '123456' });
    const done = await confirm(alice);
    assert.equal(h.store.getSimbriefId(alice.id), 123456);
    assert.match(done.edits[0].content as string, /SimBrief ID: 123456/);
  });

  it('leaves the SimBrief ID off the card, and unset, when the box is left empty', async () => {
    await fill(alice);
    const done = await confirm(alice);
    assert.equal(h.store.getSimbriefId(alice.id), null);
    assert.doesNotMatch(done.edits[0].content as string, /SimBrief ID/);
  });

  it('refuses a SimBrief ID it cannot read, same as a bad FsHub one', async () => {
    const calls = await fill(alice, { simbrief: 'not a number' });
    assert.match(calls.edits[0].content, /couldn't read that as a SimBrief pilot ID/);
    assert.match(calls.edits[0].content, /Nothing has been saved\./);
    assert.equal(h.store.getSimbriefId(alice.id), null);
  });

  it('offers the SimBrief ID already on file the next time the form opens, and clears it when sent back empty', async () => {
    await fill(alice, { simbrief: '123456' });
    await confirm(alice);
    const edit = await press(alice, `pilot:edit:${pid}`);
    assert.equal(values(edit.modals[0]).simbrief, '123456');

    await fill(alice, { simbrief: '' });
    assert.equal(h.store.getSimbriefId(alice.id), null);
  });

  it('does not ask about the ID again when it has not changed, and shows the account on file in the form', async () => {
    await fill(alice);
    await confirm(alice);
    const edit = await press(alice, `pilot:edit:${pid}`);
    assert.deepEqual(values(edit.modals[0]), { fshub: '4821', name: 'Alex Smith', account: ACCOUNT, simbrief: '' });
    const looked = d.fshub!.pilotCalls.length;
    const again = await fill(alice, { name: 'Alex J Smith' });
    assert.match(again.edits[0].content, /Saved to the Pilot Info tab/);
    assert.equal(d.fshub!.pilotCalls.length, looked);
    assert.deepEqual(sheet.info[2], ['Alex J Smith', '4821', ACCOUNT]);
    assert.equal(sheet.info.length, 3, 'the same row');
    assert.equal(notices.length, 1, 'no account change, no notice');
  });

  it('tells the people who pay when the account is changed, with what it was', async () => {
    await fill(alice);
    await confirm(alice);
    await fill(alice, { account: '9954-0000789' });
    assert.equal(sheet.info[2]![2], '9954-0000789');
    assert.equal(notices.length, 2);
    assert.match(notices[1]!, new RegExp(`changed row 3: the pay account is now \`9954-0000789\` \\(it was \`${ACCOUNT}\`\\)`));
  });

  it('keeps an account a manager has since put in the sheet when the form sends back the old one', async () => {
    await fill(alice);
    await confirm(alice);
    sheet.info[2]![2] = OTHER_ACCOUNT;
    const calls = await fill(alice);
    assert.equal(sheet.info[2]![2], OTHER_ACCOUNT);
    assert.match(calls.edits[0].content, new RegExp(`Pay account: \`${OTHER_ACCOUNT}\` \\(the tab already had this`));
  });

  it('keeps an account a manager puts in the sheet while the form sits open, even though the form still shows the old one', async () => {
    await fill(alice);
    await confirm(alice);
    // The form is opened (and so shows ACCOUNT, what the sheet held at that moment)...
    await press(alice, `panel:details:${pid}`);
    // ...then, before it is sent back, a manager changes the sheet directly.
    sheet.info[2]![2] = OTHER_ACCOUNT;
    // The pilot submits the form exactly as it was shown to them: still ACCOUNT, since they never touched that box.
    const calls = await fill(alice);
    assert.equal(sheet.info[2]![2], OTHER_ACCOUNT, "the manager's change is not reverted by a form that only looked unchanged to the pilot");
    assert.match(calls.edits[0].content, new RegExp(`Pay account: \`${OTHER_ACCOUNT}\` \\(the tab already had this`));
  });

  it('flags a row it matched by name alone to the people who pay', async () => {
    sheet.info.push(['Alex Smith', '', '']);
    await fill(alice);
    await confirm(alice);
    assert.deepEqual(sheet.info[2], ['Alex Smith', '4821', ACCOUNT]);
    assert.match(notices[0]!, /matched it by name only: please check it is them/);
  });

  it('writes nothing over another pilot’s row, and asks a manager to look, once', async () => {
    sheet.info.push(['Alex Smith', '999', OTHER_ACCOUNT]);
    await fill(alice);
    const done = await confirm(alice);
    assert.deepEqual(sheet.info[2], ['Alex Smith', '999', OTHER_ACCOUNT]);
    assert.match(done.edits[0].content, /Not written to the Pilot Info tab:\*\* the row with that name has a different FsHub ID\. I have asked a manager to look\./);
    assert.match(done.edits[0].content, /Pay account: not saved/);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /Pilot details not saved[\s\S]*row 3 of the Pilot Info tab\)\. I wrote nothing\./);
    await fill(alice);
    assert.equal(notices.length, 1, 'said once');
  });

  it('will not let a second member take an ID or a name that is in use', async () => {
    await fill(alice);
    await confirm(alice);
    await fill(bob, { name: 'Alex Smith', account: OTHER_ACCOUNT });
    const done = await confirm(bob);
    assert.match(done.edits[0].content, /another Discord member already uses that name or FsHub ID with me/);
    assert.deepEqual(sheet.info[2], ['Alex Smith', '4821', ACCOUNT]);
    assert.equal(sheet.info.length, 3);
  });

  it('keeps what was typed and offers Try again when the sheet cannot be written', async () => {
    sheet.fail = true;
    await fill(alice);
    const done = await confirm(alice);
    assert.match(done.edits[0].content, /couldn't write to the Pilot Info tab[\s\S]*Press \*\*Try again\*\*/);
    assert.equal(h.store.getPilotId(alice.id), 4821, 'kept with the bot');
    assert.equal(ids(done.edits[0])[0], `pilot:formfix:${pid}:me`);
    const retry = await press(alice, `pilot:formfix:${pid}:me`);
    assert.equal(values(retry.modals[0]).account, ACCOUNT);
    sheet.fail = false;
    await fill(alice);
    assert.deepEqual(sheet.info[2], ['Alex Smith', '4821', ACCOUNT]);
  });

  it('says the account was not saved when there is no Pilot Info tab to write to', async () => {
    sheet.titles.set('9', 'Roster');
    await fill(alice);
    const done = await confirm(alice);
    assert.match(done.edits[0].content, /no Pilot Info tab I write to[\s\S]*The account was \*\*not\*\* saved: give it to a manager\./);
    assert.equal(h.store.getPilotId(alice.id), 4821);
    assert.equal(sheet.info.length, 2);
  });

  it('a later `name` or `fshub` message updates the row too, but never the account', async () => {
    await fill(alice);
    await confirm(alice);
    await say(alice, 'name Alex J Smith');
    assert.deepEqual(sheet.info[2], ['Alex J Smith', '4821', ACCOUNT]);
    d.fshub!.pilots.set(55, { id: 55, name: 'Ann Pilot', base: null, country: null });
    await say(alice, 'fshub 55');
    assert.equal(sheet.info[2]![1], '4821', 'not before the yes');
    await say(alice, 'yes');
    assert.deepEqual(sheet.info[2], ['Alex J Smith', '55', ACCOUNT]);
    assert.equal(sheet.info.length, 3);
  });

  it('is for the members who may reserve, where the panel asks for a role', async () => {
    h.store.updatePanel(pid, { requiredRoleId: '300000000000000001' });
    await assert.rejects(press(alice, `panel:details:${pid}`), /role/);
    await assert.rejects(fill(alice), /Pilot details for \*\*Test Air\*\* are for members/);
    assert.equal(h.store.getPilotId(alice.id), null);
    const calls = await send(alice, `pilot:form:${pid}:me`, { fshub: '4821', name: 'Alex Smith', account: '' }, { roles: ['300000000000000001'] });
    assert.match(calls.edits[0].content, /Is that you\?/);
  });

  it('reserves the flight whose card opened the form, once the details are saved, and not before', async () => {
    const jobId = h.store.listJobs(pid)[0]!.id;
    const origin = `f${jobId}`;
    const opened = await press(alice, `panel:book:${pid}:${jobId}`);
    assert.equal(opened.modals[0].toJSON().custom_id, `pilot:form:${pid}:${origin}`);
    const asked = await send(alice, `pilot:form:${pid}:${origin}`, { fshub: '4821', name: 'Alex Smith', account: ACCOUNT });
    assert.deepEqual(ids(asked.edits[0]), [`pilot:formyes:${pid}:${origin}`, `pilot:formno:${pid}:${origin}`], 'the flight goes with the question');
    assert.equal(h.store.getJobView(jobId)!.legs[0]!.holder, null, 'nothing before the yes');

    const done = await press(alice, `pilot:formyes:${pid}:${origin}`);
    assert.equal(h.store.getPilotId(alice.id), 4821);
    assert.equal(h.store.getJobView(jobId)!.legs[0]!.holder?.discordId, alice.id);
    assert.match(done.edits[0].content, /✅ \*\*TST-001\*\* \(EGLL → EGKK\) is reserved for you\./);
    assert.equal(h.store.getSession(alice.id, h.clock.now), null, 'no DM conversation');
  });

  it('does not act on a confirmation more than 30 days old', async () => {
    await fill(alice);
    h.clock.now += 31 * 24 * 3600_000;
    const calls = await confirm(alice);
    assert.match(calls.edits[0].content, /That has expired/);
    assert.equal(h.store.getPilotId(alice.id), null);
  });

  describe('an ID given once is not asked for again', () => {
    const QUESTION = /You've already given me your FsHub ID; I just need to know it is yours\./;
    const reserve = () => press(alice, `panel:reserve:${pid}`);
    const firstReserveForm = (fields: Partial<Record<'fshub' | 'name' | 'account', string>> = {}) =>
      send(alice, `pilot:form:${pid}:reserve`, { fshub: '4821', name: 'Alex Smith', account: ACCOUNT, ...fields });
    const flightId = () => h.store.listJobs(pid)[0]!.id;

    it('Reserve pressed again asks only whether it is theirs, even days later, and a yes goes on to the flight', async () => {
      await firstReserveForm();
      h.clock.now += 3 * 24 * 3600_000;
      const again = await reserve();
      assert.equal(again.modals.length, 0, 'no form');
      assert.equal(again.replies[0].flags, 64);
      assert.match(again.replies[0].content, QUESTION);
      assert.match(again.replies[0].content, /pilot \*\*4821\*\* is \*\*Ann Pilot\*\*/);
      assert.match(again.replies[0].content, /A yes saves it with the name \*\*Alex Smith\*\* and pay account `9954-0000123`\./, 'nothing is saved unseen');
      assert.deepEqual(ids(again.replies[0]), [`pilot:formyes:${pid}:reserve`, `pilot:formno:${pid}:reserve`]);
      assert.equal(h.store.getPilotId(alice.id), null);

      await press(alice, `pilot:formyes:${pid}:reserve`);
      assert.deepEqual(sheet.info[2], ['Alex Smith', '4821', ACCOUNT]);
      assert.match(alice.lastText, /flight ID/i);
      const after = await reserve();
      assert.deepEqual([after.modals.length, after.replies.length], [0, 0], 'and nothing more about the ID, ever');
    });

    it('the same on Backup pilot', async () => {
      h.jobs.reserve(flightId(), [1], { discordId: bob.id, username: bob.username });
      await firstReserveForm();
      const again = await press(alice, `panel:backup:${pid}`);
      assert.equal(again.modals.length, 0);
      assert.match(again.replies[0].content, QUESTION);
      assert.deepEqual(ids(again.replies[0]), [`pilot:formyes:${pid}:backup`, `pilot:formno:${pid}:backup`]);
    });

    it('once they say it is not theirs, it is forgotten and the form opens again', async () => {
      await firstReserveForm();
      await press(alice, `pilot:formno:${pid}:reserve`);
      const again = await reserve();
      assert.equal(again.replies.length, 0);
      assert.equal(again.modals.length, 1);
    });

    it('something else wrong with the form does not lose the ID', async () => {
      const refused = await firstReserveForm({ account: '123' });
      assert.match(refused.edits[0].content, /isn't an account number/);
      const again = await reserve();
      assert.deepEqual(values(again.modals[0]), { fshub: '4821', name: 'Alex Smith', account: '123', simbrief: '' }, 'only the wrong box needs changing');
      const details = await press(alice, `panel:details:${pid}`);
      assert.equal(values(details.modals[0]).fshub, '4821');
    });

    it('given in a DM and left unanswered, a later `reserve` asks only whether it is theirs', async () => {
      await say(alice, 'reserve');
      await say(alice, '4821');
      h.clock.now += 11 * 60_000; // the conversation has closed
      await say(alice, 'reserve');
      assert.match(alice.lastText, QUESTION);
      assert.doesNotMatch(alice.lastText, /what is your FsHub pilot ID/);
      await say(alice, 'yes');
      assert.equal(h.store.getPilotId(alice.id), 4821);
      assert.match(alice.lastText, /flight ID shown on the panel/);
    });

    it('given in a DM, the Reserve button asks only whether it is theirs', async () => {
      await say(alice, 'fshub 4821');
      const calls = await reserve();
      assert.equal(calls.modals.length, 0);
      assert.match(calls.replies[0].content, QUESTION);
    });

    it('saved with My details while a DM is waiting for it, the DM moves on, and a short flight number is not taken for another ID', async () => {
      await say(alice, 'reserve');
      assert.match(alice.lastText, /what is your FsHub pilot ID/);
      await fill(alice);
      const done = await confirm(alice);
      assert.match(done.edits[0].content, /I've carried on in our DM/);
      assert.match(alice.lastText, /flight ID shown on the panel/);
      await say(alice, '1');
      assert.doesNotMatch(alice.lastText, /Is that you|Is that your FsHub ID|pilot ID/);
      assert.equal(h.store.getPilotId(alice.id), 4821);
    });

    it('an ID set some other way while a DM is waiting is not asked about either', async () => {
      await say(alice, 'reserve');
      h.store.setPilotId(alice.id, 4821, h.clock.now);
      await say(alice, '1');
      assert.doesNotMatch(alice.lastText, /Is that you|Is that your FsHub ID|FsHub has no pilot/);
    });

    it('`fshub` with the ID already confirmed just says so', async () => {
      await say(alice, 'fshub 4821');
      await say(alice, 'yes');
      await say(alice, 'fshub 4821');
      assert.match(alice.lastText, /^I already have \*\*4821\*\* \(Ann Pilot on FsHub\) as your FsHub pilot ID\.$/);
    });

    it('Complete and `ferry` ask only whether it is theirs', async () => {
      h.store.updatePanel(pid, { fshubAirlineId: 42, fshubConfirm: true });
      h.jobs.reserve(flightId(), [1], { discordId: alice.id, username: alice.username });
      await say(alice, 'fshub 4821');

      const complete = await press(alice, `panel:complete:${pid}`);
      const reply = complete.edits.at(-1);
      assert.match(reply.content, QUESTION);
      assert.match(reply.content, /Press a button\.\nThen press \*\*Complete\*\* again\./);
      assert.deepEqual(ids(reply), ['pilot:yes:4821', 'pilot:no:4821']);

      const desk = new FerryDesk({} as never, {} as never, () => h.clock.now);
      await desk.command(d.ctx, fakeDm(alice, 'ferry'), '');
      assert.match(alice.lastText, QUESTION);
      assert.match(alice.lastText, /Then send `ferry` again\./);
    });
  });

  describe('turning on payment messages from the card', () => {
    const TOKEN = 'made-up-token-for-tests-0123456789';
    const account = { name: 'Alex Checking', number: ACCOUNT, kind: 'personal', type: 'checking' };
    const enter = (token: string) => send(alice, 'pilot:token', { token });

    beforeEach(() => {
      d.bank.accountsByToken.set(TOKEN, [account as never]);
    });

    it('explains first, then takes the token in a private box', async () => {
      const intro = await press(alice, 'pilot:payments');
      assert.equal(intro.replies[0].flags, 64);
      assert.match(intro.replies[0].content, /press \*\*Enter my token\*\* below/);
      assert.doesNotMatch(intro.replies[0].content, /send it to me in this chat|delete your message/i);
      assert.deepEqual(ids(intro.replies[0]), ['pilot:tokenopen', 'pilot:tokencancel']);
      const open = await press(alice, 'pilot:tokenopen');
      assert.equal(open.modals[0].toJSON().custom_id, 'pilot:token');
      assert.equal(h.store.getBankingLink(alice.id), null, 'nothing is waiting on them yet');
    });

    it('offers the accounts for a token that works, and stores it sealed', async () => {
      const calls = await enter(TOKEN);
      assert.deepEqual(calls.defers[0], { flags: 64 });
      assert.match(calls.edits[0].content, /Aeroconomy accepted the token/);
      assert.doesNotMatch(calls.edits[0].content, /Delete your message/);
      assert.equal(calls.edits[0].content.includes(TOKEN), false);
      assert.deepEqual(ids(calls.edits[0]), ['banking:pick']);
      const link = h.store.getBankingLink(alice.id)!;
      assert.equal(link.step, 'choose');
      assert.equal(link.tokenSealed!.includes(TOKEN), false);
    });

    it('a token that does not work leaves nothing behind, so the next DM is not read as a token', async () => {
      const calls = await enter('not-a-token-anyone-knows-0123456789');
      assert.match(calls.edits[0].content, /didn't accept that token/);
      assert.deepEqual(ids(calls.edits[0]), ['pilot:tokenopen', 'pilot:tokencancel']);
      assert.equal(h.store.getBankingLink(alice.id), null);
      await say(alice, 'flights');
      assert.doesNotMatch(alice.lastText, /waiting for your token/i);
    });

    it('takes a fresh token from someone who sent one before and chose no accounts', async () => {
      await enter(TOKEN);
      const again = await enter(TOKEN);
      assert.match(again.edits[0].content, /Aeroconomy accepted the token/);
      assert.equal(h.store.getBankingLink(alice.id)!.step, 'choose');
    });

    it('leaves a DM setup that was already waiting still waiting after a bad try', async () => {
      await say(alice, 'banking');
      await enter('not-a-token-anyone-knows-0123456789');
      assert.equal(h.store.getBankingLink(alice.id)!.step, 'await_token');
    });
  });
});

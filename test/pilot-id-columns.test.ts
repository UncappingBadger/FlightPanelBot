/** FsHub IDs in their own columns of the schedule: beside the Pilot cell and beside the Backup Pilot cell. Everything here is made up. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { componentHandlers } from '../src/discord/commands/index.js';
import { handleDmMessage } from '../src/discord/dm.js';
import { tokenProvider } from '../src/google/serviceAccount.js';
import { SheetsApi } from '../src/google/sheetsApi.js';
import { findIdColumns, parseScheduleValues } from '../src/jobs/sheet.js';
import { BackupSheetCheck, backupSheetCleaner } from '../src/services/backupSheet.js';
import { canon } from '../src/jobs/import.js';
import { planPilotInfo } from '../src/services/pilotInfo.js';
import { formulaColumns, idIn, SheetWriteBack } from '../src/services/writeback.js';
import { makeHarness, T0, USER_A, USER_B, USER_C, type Harness } from './helpers.js';
import { FakeGoogle, HEADER, makeServiceAccount, SHEET_ID, TAB_GID } from './fake-google.js';
import { fakeComponent, fakeDm, FakeUser, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';

const { account, publicKey } = makeServiceAccount();
const K = { open: 'EGLL-EGCC@2026-11-12', taken: 'EGCC-EGLL@2026-11-12', other: 'EGLL-EGPH@2026-11-12' };
/** The pretend sheet's columns: the usual nine, then the two ID columns. */
const ID_COL = 'J';
const BACKUP_ID_COL = 'K';

const headings = (...names: string[]) => names.map(canon);

describe('which columns hold the FsHub IDs', () => {
  it('takes a column headed for the ID it holds, for the pilot and for the backup', () => {
    assert.deepEqual(findIdColumns(headings('Route', 'Pilot', 'FsHub ID', 'Backup Pilot', 'Backup FsHub ID'), 'schedule'), { pilot: 2, backup: 4 });
    assert.deepEqual(findIdColumns(headings('Pilot', 'FSHUB ID', 'Backup Pilot', 'Backup FSHub ID'), 'schedule'), { pilot: 1, backup: 3 });
    assert.deepEqual(findIdColumns(headings('Pilot ID', 'Backup Pilot ID'), 'schedule'), { pilot: 0, backup: 1 });
    assert.deepEqual(findIdColumns(headings('Primary Pilot FsHub ID', 'Backup Pilot FsHub ID'), 'schedule'), { pilot: 0, backup: 1 });
    assert.deepEqual(findIdColumns(headings('FsHubID', 'BackupFsHubID'), 'schedule'), { pilot: 0, backup: 1 });
  });

  it('does not take a column that only looks like one', () => {
    assert.deepEqual(findIdColumns(headings('Pilot', 'Pilot Paid', 'Flight ID', 'Backup Pilot', 'Aircraft'), 'schedule'), { pilot: -1, backup: -1 });
    assert.deepEqual(findIdColumns(headings('Pilot', 'ID', 'Backup Pilot'), 'schedule'), { pilot: -1, backup: -1 }, 'a bare ID on the schedule could be anything');
  });

  it('takes a bare ID on the Ferry Flights tab, where there is only one pilot', () => {
    assert.deepEqual(findIdColumns(headings('Pilot', 'ID', 'Route'), 'ferry'), { pilot: 1, backup: -1 });
    assert.deepEqual(findIdColumns(headings('Pilot', 'FsHub ID', 'Route'), 'ferry'), { pilot: 1, backup: -1 });
    assert.deepEqual(findIdColumns(headings('Pilot', 'Route'), 'ferry'), { pilot: -1, backup: -1 });
  });

  it('reads an ID back from a cell, with or without a thousands separator', () => {
    assert.equal(idIn('32411'), 32411);
    assert.equal(idIn(' 32,411 '), 32411);
    assert.equal(idIn(''), null);
    assert.equal(idIn('Alex'), null);
    assert.equal(idIn('FSHub 32411'), null);
  });
});

/* ------------------------------------------------------------------ the sheet writer */

describe('the ID cells beside the names', () => {
  let h: Harness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  const panel = () => h.store.getPanel(h.panel.id)!;

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    g.values[0] = [...HEADER, 'FsHub ID', 'Backup FsHub ID'];
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    h.store.updatePanel(h.panel.id, { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
  });
  afterEach(() => h.close());

  it('puts the pilot\'s FsHub ID beside their name, as a plain number, and writes nothing else', async () => {
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    assert.equal(g.cell('E3'), 'Alex Smith', 'the name stays a name: no ID in it');
    assert.equal(g.cell(`${ID_COL}3`), '32411');
    assert.deepEqual(g.writes[0]!.data.map((d) => d.range.split('!')[1]).sort(), ['E3', `${ID_COL}3`]);
    assert.equal(g.writes[0]!.data.find((d) => d.range.endsWith(`!${ID_COL}3`))!.values[0]![0], 32411, 'a number, so the sheet holds it as one');
    assert.equal(g.cell(`${BACKUP_ID_COL}3`), '');
  });

  it('writes only the name when the pilot\'s ID is not known, and empties an ID left from an earlier pilot', async () => {
    await wb.claim(panel(), K.open, 'Alex Smith');
    assert.equal(g.cell(`${ID_COL}3`), '');
    g.values[4]![9] = '999'; // left behind in row 5 when a manager took the name out by hand
    await wb.claim(panel(), 'KMIA-KORD@2026-11-12', 'Sam');
    assert.equal(g.cell('E5'), 'Sam');
    assert.equal(g.cell(`${ID_COL}5`), '', 'it was somebody else\'s');
  });

  it('writes no ID where the sheet has no ID column', async () => {
    g.values[0] = [...HEADER];
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    assert.equal(g.cell('E3'), 'Alex Smith');
    assert.deepEqual(g.writes[0]!.data.map((d) => d.range.split('!')[1]), ['E3']);
  });

  it('fills a blank ID cell beside the pilot\'s own name, and leaves one that has something in it', async () => {
    g.values[2]![4] = 'Alex Smith';
    await wb.claim(panel(), K.open, 'alex smith', 32411);
    assert.equal(g.cell(`${ID_COL}3`), '32411');
    g.values[2]![9] = '777'; // a manager typed another ID
    const writes = g.writes.length;
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    assert.equal(g.cell(`${ID_COL}3`), '777');
    assert.equal(g.writes.length, writes, 'nothing to write');
  });

  it('still refuses a name someone else has, and leaves their ID cell alone', async () => {
    g.values[3]![9] = '555';
    await assert.rejects(wb.claim(panel(), K.taken, 'Alex Smith', 32411), /already names \*\*Taylor\*\*/);
    assert.equal(g.cell(`${ID_COL}4`), '555');
  });

  it('takes the ID off with the name, but only when it takes the name off', async () => {
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    assert.equal(await wb.unclaim(panel(), K.open, 'Alex Smith'), true);
    assert.equal(g.cell('E3'), '');
    assert.equal(g.cell(`${ID_COL}3`), '');
    // A name that is no longer the one written: the row is somebody else's, ID and all.
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    g.values[2]![4] = 'Sam';
    g.values[2]![9] = '4242';
    assert.equal(await wb.unclaim(panel(), K.open, 'Alex Smith'), false);
    assert.equal(g.cell(`${ID_COL}3`), '4242');
  });

  it('changes the ID when the pilot\'s FsHub ID changes, with the name as it is', async () => {
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    assert.equal(await wb.rename(panel(), K.open, 'Alex Smith', 'Alex Smith', 50001), true);
    assert.equal(g.cell('E3'), 'Alex Smith');
    assert.equal(g.cell(`${ID_COL}3`), '50001');
    const writes = g.writes.length;
    assert.equal(await wb.rename(panel(), K.open, 'Alex Smith', 'Alex Smith', 50001), false, 'already right: nothing is written');
    assert.equal(g.writes.length, writes);
  });

  it('changes name and ID together, and not at all when another name is in the cell now', async () => {
    await wb.claim(panel(), K.open, 'Alex', 32411);
    assert.equal(await wb.rename(panel(), K.open, 'Alex', 'Captain Alex', 32411), true);
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`)], ['Captain Alex', '32411']);
    g.values[2]![4] = 'Sam';
    assert.equal(await wb.rename(panel(), K.open, 'Captain Alex', 'Alex Smith', 50001), false);
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`)], ['Sam', '32411'], 'somebody else\'s row is left as it is');
  });

  it('does the same for the backup, in the Backup FsHub ID column', async () => {
    assert.equal(await wb.claimBackup(panel(), K.open, 'Bob Jones', 20202), true);
    assert.deepEqual([g.cell('F3'), g.cell(`${BACKUP_ID_COL}3`), g.cell(`${ID_COL}3`)], ['Bob Jones', '20202', ''], 'the pilot\'s ID cell is not touched');
    assert.equal(await wb.renameBackup(panel(), K.open, 'Bob Jones', 'Bob Jones', 20999), true);
    assert.equal(g.cell(`${BACKUP_ID_COL}3`), '20999');
    assert.equal(await wb.unclaimBackup(panel(), K.open, 'Bob Jones'), true);
    assert.deepEqual([g.cell('F3'), g.cell(`${BACKUP_ID_COL}3`)], ['', '']);
  });

  it('fills a blank backup ID beside the backup\'s own name, and refuses another backup as before', async () => {
    g.values[2]![5] = 'Bob Jones';
    assert.equal(await wb.claimBackup(panel(), K.open, 'bob jones', 20202), true);
    assert.equal(g.cell(`${BACKUP_ID_COL}3`), '20202');
    await assert.rejects(wb.claimBackup(panel(), K.open, 'Sam', 1), /already names \*\*Bob Jones\*\* as the backup/);
    assert.equal(g.cell(`${BACKUP_ID_COL}3`), '20202');
  });

  it('puts the ID in when it completes a flight for a pilot whose name goes in with the tick', async () => {
    await wb.complete(panel(), K.open, 'Alex Smith', 32411);
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`), g.cell('H3')], ['Alex Smith', '32411', 'TRUE']);
  });

  it('fills a blank ID when it ticks a flight that already has the pilot\'s name (a flight reserved before the sheet had ID columns)', async () => {
    g.values[2]![4] = 'Alex Smith';
    await wb.complete(panel(), K.open, 'Alex Smith', 32411);
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`), g.cell('H3')], ['Alex Smith', '32411', 'TRUE']);
  });

  it('moves the ID with the name when the backup flies it instead of the pilot', async () => {
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    await wb.claimBackup(panel(), K.open, 'Bob Jones', 20202);
    const out = await wb.completeAsBackup(panel(), K.open, { from: 'Alex Smith', to: 'Bob Jones', backupName: 'Bob Jones', toId: 20202 });
    assert.equal(out.backupCleared, true);
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`), g.cell('F3'), g.cell(`${BACKUP_ID_COL}3`), g.cell('H3')], ['Bob Jones', '20202', '', '', 'TRUE']);
  });

  it('does not take the ID for the backup\'s when the pilot\'s cell names someone else', async () => {
    g.values[2]![4] = 'Sam';
    g.values[2]![9] = '4242';
    await assert.rejects(wb.completeAsBackup(panel(), K.open, { from: 'Alex Smith', to: 'Bob Jones', backupName: null, toId: 20202 }), /names \*\*Sam\*\*/);
    assert.equal(g.cell(`${ID_COL}3`), '4242');
  });
});

/* ------------------------------------------------------------------ what pilots do in Discord */

describe('pilots reserving, standing by and changing details with ID columns in the sheet', () => {
  let h: Harness;
  let d: DiscordHarness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  let alice: FakeUser;
  let bob: FakeUser;
  const pid = () => h.panel.id;
  const syncFromSheet = () => h.jobs.sync(pid(), parseScheduleValues(g.values, h.clock.now)!.jobs);
  const job = (key: string) => h.store.listJobs(pid()).find((j) => j.sourceKey === key)!;
  const press = async (user: FakeUser, customId: string, o: { values?: string[] } = {}) => {
    const f = fakeComponent(user, customId, o);
    await componentHandlers.find((x) => x.prefix === customId.split(':')[0])!.handle(d.ctx, f.i);
    return f.calls;
  };
  const say = (user: FakeUser, text: string) => handleDmMessage(d.ctx, fakeDm(user, text));
  const reserve = async (user: FakeUser, code: string) => {
    await press(user, `panel:reserve:${pid()}`);
    await say(user, code);
  };
  const standBy = async (user: FakeUser, code: string) => {
    await press(user, `panel:backup:${pid()}`);
    await say(user, code);
  };

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    g.values[0] = [...HEADER, 'FsHub ID', 'Backup FsHub ID'];
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    d = makeDiscordHarness(h, { writeback: wb });
    h.events.subscribe(backupSheetCleaner({ store: h.store, writeback: wb }));
    alice = d.client.user(new FakeUser(USER_A.discordId, 'alice'));
    bob = d.client.user(new FakeUser(USER_B.discordId, 'bob'));
    h.store.updatePanel(pid(), { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
    syncFromSheet();
    await d.panels.refresh(pid());
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  it('puts the pilot\'s name in the Pilot cell and their FsHub ID in the ID cell when they reserve', async () => {
    await reserve(alice, 'TST-001');
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`)], ['alice', String(h.store.getPilotId(alice.id))]);
    assert.match(alice.lastText, /put \*\*alice\*\* against it/, 'and what they are told is still just the name');
  });

  it('takes both off when they give the flight back', async () => {
    await reserve(alice, 'TST-001');
    await press(alice, `panel:release:${pid()}`, { values: [`${job(K.open).id}:1`] });
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`)], ['', '']);
  });

  it('puts the backup\'s name and ID in the Backup Pilot and Backup FsHub ID cells, and takes both off when they stand down', async () => {
    h.jobs.reserve(job(K.open).id, [1], USER_A);
    await standBy(bob, 'TST-001');
    assert.deepEqual([g.cell('F3'), g.cell(`${BACKUP_ID_COL}3`)], ['bob', String(h.store.getPilotId(bob.id))]);
    assert.equal(g.cell(`${ID_COL}3`), '', 'the pilot\'s own ID cell is not the backup\'s');
    h.jobs.removeBackup(job(K.open).id, USER_B.discordId);
    await settle();
    assert.deepEqual([g.cell('F3'), g.cell(`${BACKUP_ID_COL}3`)], ['', '']);
  });

  it('writes the new name and keeps the ID when they change their name', async () => {
    await reserve(alice, 'TST-001');
    const id = String(h.store.getPilotId(alice.id));
    await say(alice, 'name Alex Smith');
    assert.deepEqual([g.cell('E3'), g.cell(`${ID_COL}3`)], ['Alex Smith', id]);
  });

  it('changes the ID in the sheet when the pilot gives a new FsHub ID, and says nothing about names', async () => {
    await reserve(alice, 'TST-001');
    await standBy(bob, 'TST-001');
    await say(bob, 'fshub 61234');
    await say(bob, 'yes');
    assert.equal(h.store.getPilotId(bob.id), 61234);
    assert.equal(g.cell(`${BACKUP_ID_COL}3`), '61234');
    assert.equal(g.cell('F3'), 'bob', 'the name is as it was');
    assert.equal(g.cell(`${ID_COL}3`), String(h.store.getPilotId(alice.id)));
  });

  it('puts the ID in when it ticks the flight of a pilot the bot named before the sheet had the column', async () => {
    g.values[2]![4] = 'alice'; // the bot wrote this name earlier, with no ID column to put an ID in
    h.jobs.reserve(job(K.open).id, [1], USER_A);
    h.store.setReservationSheetName(job(K.open).id, 1, 'alice');
    assert.equal(g.cell(`${ID_COL}3`), '');
    await wb.complete(h.store.getPanel(pid())!, K.open, 'alice', h.store.getPilotId(alice.id));
    assert.equal(g.cell(`${ID_COL}3`), String(h.store.getPilotId(alice.id)));
  });
});

/* ------------------------------------------------------------------ names written before the sheet had the columns */

describe('the hourly pass that puts IDs beside names the bot wrote earlier', () => {
  let h: Harness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  let check: BackupSheetCheck;
  const job = (key: string) => h.store.listJobs(h.panel.id).find((j) => j.sourceKey === key)!;
  const panel = () => h.store.getPanel(h.panel.id)!;

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    h.store.updatePanel(h.panel.id, { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
    h.jobs.sync(h.panel.id, parseScheduleValues(g.values, h.clock.now)!.jobs);
    h.store.setPilotId(USER_A.discordId, 1001, T0);
    h.store.setPilotId(USER_B.discordId, 1002, T0);
    // Reserved, and the bot wrote the names, while the sheet had no ID columns.
    h.jobs.reserve(job(K.open).id, [1], USER_A);
    h.store.setReservationSheetName(job(K.open).id, 1, 'Alice');
    g.values[2]![4] = 'Alice';
    h.jobs.addBackup(job(K.open).id, USER_B);
    h.store.setBackupSheetName(job(K.open).id, USER_B.discordId, 'Bob');
    g.values[2]![5] = 'Bob';
    check = new BackupSheetCheck({ store: h.store, writeback: wb, now: () => h.clock.now });
  });
  afterEach(() => h.close());

  it('does nothing while the sheet has no ID columns', async () => {
    const writes = g.writes.length;
    const out = await check.run(true);
    assert.equal(out.idsWritten, 0);
    assert.equal(g.writes.length, writes);
  });

  it('fills both blank ID cells once the columns are added, in one write, and then leaves them alone', async () => {
    g.values[0] = [...HEADER, 'FsHub ID', 'Backup FsHub ID'];
    const out = await check.run(true);
    assert.equal(out.idsWritten, 2);
    assert.deepEqual([g.cell(`${ID_COL}3`), g.cell(`${BACKUP_ID_COL}3`)], ['1001', '1002']);
    assert.equal(g.writes.length, 1);
    const writes = g.writes.length;
    assert.equal((await check.run(true)).idsWritten, 0);
    assert.equal(g.writes.length, writes);
  });

  it('never replaces an ID that is already there, or fills one beside a name that is no longer the pilot\'s', async () => {
    g.values[0] = [...HEADER, 'FsHub ID', 'Backup FsHub ID'];
    g.values[2]![9] = '777'; // typed by a manager
    g.values[2]![5] = 'Somebody Else'; // the backup cell now names another person
    const out = await check.run(true);
    assert.equal(out.idsWritten, 0);
    assert.deepEqual([g.cell(`${ID_COL}3`), g.cell(`${BACKUP_ID_COL}3`)], ['777', '']);
  });

  it('leaves a pilot whose FsHub ID is not known without one', async () => {
    g.values[0] = [...HEADER, 'FsHub ID', 'Backup FsHub ID'];
    h.jobs.reserve(job(K.other).id, [1], USER_C); // nobody has told the bot Carol's ID
    h.store.setReservationSheetName(job(K.other).id, 1, 'Carol');
    g.values[6]![4] = 'Carol';
    const out = await check.run(true);
    assert.equal(out.idsWritten, 2, 'only Alice and Bob');
    assert.equal(g.cell(`${ID_COL}7`), '');
  });

  it('only looks at panels the bot writes to', async () => {
    g.values[0] = [...HEADER, 'FsHub ID', 'Backup FsHub ID'];
    h.store.updatePanel(h.panel.id, { writeback: false });
    assert.equal((await check.run(true)).idsWritten, 0);
    assert.equal(panel().writeback, false);
  });
});

/* ------------------------------------------------------------------ ID columns the sheet fills itself */

/** The shape of the formula a real sheet had beside its first flight: it looks each pilot's ID up and spreads down the column. */
const SPREADING = '=ARRAYFORMULA(IF(E2:E="","",IFERROR(VLOOKUP(TRIM(E2:E),\'Pilot Info\'!A:B,2,FALSE),"")))';

describe('an ID column the sheet fills with its own formulas', () => {
  let h: Harness;
  let g: FakeGoogle;
  let wb: SheetWriteBack;
  const panel = () => h.store.getPanel(h.panel.id)!;
  const written = () => g.writes.flatMap((w) => w.data.map((d) => d.range.split('!')[1]!)).sort();
  const formulaReads = () => g.calls.filter((c) => c.url.includes('valueRenderOption=FORMULA')).length;

  beforeEach(async () => {
    h = await makeHarness();
    g = new FakeGoogle(publicKey);
    g.values[0] = [...HEADER, 'FsHub ID', 'Backup FsHub ID'];
    wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    h.store.updatePanel(h.panel.id, { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
  });
  afterEach(() => h.close());

  it('gets no ID from a reservation: a typed value would stop the formula, and every ID in the column would go', async () => {
    g.formulas.set(`${ID_COL}2`, SPREADING);
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    assert.equal(g.cell('E3'), 'Alex Smith');
    assert.deepEqual(written(), ['E3'], 'the name only');
  });

  it('is judged column by column: the backup column can be the sheet\'s while the pilot column is the bot\'s', async () => {
    g.formulas.set(`${BACKUP_ID_COL}2`, SPREADING);
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    await wb.claimBackup(panel(), K.open, 'Bob Jones', 20202);
    assert.deepEqual(written(), ['E3', 'F3', `${ID_COL}3`]);
    assert.equal(g.cell(`${BACKUP_ID_COL}3`), '');
  });

  it('keeps a formula that shows nothing, where each row has its own', async () => {
    g.formulas.set(`${ID_COL}3`, '=IFERROR(VLOOKUP(E3,\'Pilot Info\'!A:B,2,FALSE),"")');
    await wb.complete(panel(), K.open, 'Alex Smith', 32411);
    assert.deepEqual(written(), ['E3', 'H3']);
  });

  it('counts a formula in the heading cell, and not one above the headings', async () => {
    g.formulas.set(`${ID_COL}1`, '={"FsHub ID";ARRAYFORMULA(IF(E2:E="","",1))}');
    await wb.claim(panel(), K.open, 'Alex Smith', 32411);
    assert.deepEqual(written(), ['E3']);
    assert.deepEqual([...formulaColumns([['=TODAY()', ''], ['FsHub ID', 'Backup FsHub ID'], ['', '=A3']], [0, 1], 1)], [1]);
  });

  it('is left alone when a name is taken off, changed or handed to the backup', async () => {
    g.formulas.set(`${ID_COL}2`, SPREADING);
    g.formulas.set(`${BACKUP_ID_COL}2`, SPREADING);
    // What the formulas show beside the names.
    g.values[2] = ['EGLL-EGCC', '11/12/2026', '0600-2359z', 'x', 'Alex Smith', 'Bob Jones', 'A320', 'FALSE', 'FALSE', '32411', '20202'];
    assert.equal(await wb.rename(panel(), K.open, 'Alex Smith', 'Alex Smith', 50001), false, 'only the ID would change, and that is the sheet\'s to do');
    assert.equal(g.writes.length, 0);
    assert.equal(await wb.rename(panel(), K.open, 'Alex Smith', 'Captain Alex', 32411), true);
    assert.equal(await wb.unclaim(panel(), K.open, 'Captain Alex'), true);
    await wb.completeAsBackup(panel(), K.open, { from: 'Captain Alex', to: 'Bob Jones', backupName: 'Bob Jones', toId: 20202 });
    assert.deepEqual(written().filter((a1) => /^[JK]/.test(a1)), []);
  });

  it('gets nothing from the hourly pass', async () => {
    g.formulas.set(`${ID_COL}2`, SPREADING);
    g.formulas.set(`${BACKUP_ID_COL}2`, SPREADING);
    g.values[2]![4] = 'Alice';
    const out = await wb.fillPilotIds(panel(), [{ sourceKey: K.open, pilot: { name: 'Alice', id: 1001 } }]);
    assert.equal(out.written, 0);
    assert.equal(g.writes.length, 0);
  });

  it('asks the sheet for its formulas once for a write, with or without an ID to write', async () => {
    await wb.claim(panel(), K.open, 'Alex Smith'); // no ID known
    assert.equal(formulaReads(), 1);
    await wb.claim(panel(), 'KMIA-KORD@2026-11-12', 'Sam', 1);
    assert.equal(formulaReads(), 2);
    g.values[0] = [...HEADER];
    await wb.claim(panel(), 'EGLL-EGPH@2026-11-12', 'Alex Smith', 32411); // no ID columns
    assert.equal(formulaReads(), 3);
  });

  it('is left alone on the Ferry Flights tab too', async () => {
    g.values = [
      ['Pilot', 'FsHub ID', 'Route', 'Distance', 'Flight Completed', 'Pilot Pay', 'Pilot Paid', 'Date'],
      ['OPEN', '', 'EGLL-EGCC', '', 'FALSE', '', 'FALSE', ''],
    ];
    g.formulas.set('B2', '=ARRAYFORMULA(IF(A2:A="","",IFERROR(VLOOKUP(A2:A,\'Pilot Info\'!A:B,2,FALSE),"")))');
    assert.equal(await wb.claimFerry(panel(), String(TAB_GID), { row: 2, route: 'EGLL-EGCC', pilot: 'Alex Smith', pilotId: 32411 }), 'claimed');
    await wb.completeFerry(panel(), String(TAB_GID), { pilot: 'Alex Smith', route: 'EGLL-EGCC' }, { pilotId: 32411, date: '11/11/2026', nm: 141, pay: 2000 });
    assert.equal(g.cell('A2'), 'Alex Smith');
    assert.equal(g.cell('E2'), 'TRUE');
    assert.deepEqual(written().filter((a1) => a1.startsWith('B')), []);
  });

  it('is left alone on the Pilot Info tab too', async () => {
    g.values = [['Pilot', 'FSHub ID', 'Bank Acct'], ['Taylor', '11111', '']];
    g.formulas.set('B2', '=ARRAYFORMULA(IF(A2:A="","",1))');
    const nobody = { fshubIds: new Set<number>(), names: new Set<string>(), rows: [] };
    await wb.writePilotInfo(panel(), { id: SHEET_ID, gid: String(TAB_GID) }, (values) => planPilotInfo(values, { name: 'Alex Smith', formerNames: [], fshubId: 32411, account: null, accountChanged: false }, null, nobody));
    assert.deepEqual(written(), ['A3'], 'the name only');
  });
});

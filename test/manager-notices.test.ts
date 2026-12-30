import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ACK_NOTE, ackHandler, actionNotice } from '../src/discord/acknowledge.js';
import { tellCoverTeam } from '../src/discord/coverNotice.js';
import { ManagerMenus } from '../src/discord/manager/menu.js';
import { ManagerNoticeCleanup, NOTICE_GIVE_UP_MS, NOTICE_KEPT_MS, rememberNotice } from '../src/discord/managerNotices.js';
import { tellPayers, type NoticeClient } from '../src/discord/payrollUi.js';
import { ACK_KEPT_MS, AckLog, utcStamp } from '../src/services/ackLog.js';
import { Scheduler } from '../src/services/scheduler.js';
import { silentLogger, type Logger } from '../src/util/log.js';
import { GUILD, HOUR, T0, makeHarness, type Harness } from './helpers.js';
import { fakeComponent, FakeUser, makeDiscordHarness, type DiscordHarness } from './discord-helpers.js';

/* Everything here is made up: airlines, people, roles and channels. */

const ROLE = '555000000000000001';
const OTHER_ROLE = '555000000000000002';
const MANAGERS = '700000000000000021';
const OWNER_ID = '444444444444444444';
const MANAGER_ID = '333333333333333333';
const PILOT_ID = '222222222222222222';
const MINUTE = 60_000;
const DAY = 24 * HOUR;

const buttonsOf = (payload: { components?: Array<{ toJSON(): { components: Array<{ label?: string; custom_id?: string }> } }> }) =>
  (payload.components ?? []).flatMap((row) => row.toJSON().components.map((c) => [c.label, c.custom_id]));

let h: Harness;
let d: DiscordHarness;
let owner: FakeUser;
let warnings: string[];
let log: Logger;
let client: NoticeClient;

const channel = () => d.client.channel(MANAGERS);
const onChannel = () => channel().live.map((m) => String(m.payload.content));
const cleanup = () => new ManagerNoticeCleanup(h.store, d.client, log, () => h.clock.now);
const stored = () => h.store.listKvStartingWith('manager-notice.');
const entry = () => h.store.saveRoleAccess({ guildId: GUILD, roleId: ROLE, channelId: MANAGERS, panelIds: [h.panel.id], tasks: ['pay', 'ferry'], now: T0 });
/** News in the managers' channel: posted, and written down to be tidied away. */
const news = async (text: string, at = h.clock.now) => rememberNotice(h.store, MANAGERS, await channel().send({ content: text }), at);

async function setUp(): Promise<void> {
  h = await makeHarness();
  d = makeDiscordHarness(h);
  d.client.ownerId = OWNER_ID;
  owner = d.client.user(new FakeUser(OWNER_ID, 'owner'));
  d.client.user(new FakeUser(PILOT_ID, 'pat_pilot'));
  client = d.client as unknown as NoticeClient;
  warnings = [];
  log = { ...silentLogger, warn: (m: string) => void warnings.push(m) };
}

describe("news in the managers' channels", () => {
  beforeEach(setUp);
  afterEach(() => h.close());

  it('is taken down a day after it was posted, and not before', async () => {
    await news('a pilot signed up');
    await news('a ferry was given back');
    h.clock.advance(NOTICE_KEPT_MS - MINUTE);
    assert.equal(await cleanup().run(), 0);
    assert.equal(onChannel().length, 2);
    h.clock.advance(2 * MINUTE);
    assert.equal(await cleanup().run(), 2);
    assert.deepEqual(onChannel(), []);
    assert.deepEqual(stored(), [], 'and nothing is left to do');
  });

  it('has a day of its own for each message', async () => {
    await news('the first');
    await news('posted half a day later', h.clock.now + NOTICE_KEPT_MS / 2);
    h.clock.advance(NOTICE_KEPT_MS + MINUTE);
    assert.equal(await cleanup().run(), 1);
    assert.deepEqual(onChannel(), ['posted half a day later']);
  });

  it('does not take the task menu with it, or anything else that was put there', async () => {
    const menus = new ManagerMenus(h.store, d.client as never, log);
    await menus.publish(entry().id);
    await channel().send({ content: 'a message nobody wrote down' });
    await news('a pilot signed up');
    h.clock.advance(30 * NOTICE_KEPT_MS);
    assert.equal(await cleanup().run(), 1);
    assert.equal(onChannel().length, 2);
    assert.match(onChannel()[0]!, /What would you like to do\?/);
    assert.equal(onChannel()[1], 'a message nobody wrote down');
  });

  it('that came due while the bot was off goes when it starts again', async () => {
    await news('a pilot signed up');
    h.clock.advance(5 * NOTICE_KEPT_MS);
    assert.equal(await cleanup().run(), 1, 'a new service reading the same database');
    assert.deepEqual(onChannel(), []);
  });

  it('already deleted by hand, or in a channel that is gone, is simply forgotten', async () => {
    await news('one');
    channel().deleteMessage(channel().sent[0]!.id);
    rememberNotice(h.store, '700000000000000099', { id: 'elsewhere-m1' }, h.clock.now);
    const gone = { channels: { fetch: async (id: string) => (id === MANAGERS ? channel() : Promise.reject(Object.assign(new Error('Unknown Channel'), { code: 10003 }))) } };
    h.clock.advance(NOTICE_KEPT_MS + MINUTE);
    await new ManagerNoticeCleanup(h.store, gone, log, () => h.clock.now).run();
    assert.deepEqual(stored(), []);
    assert.deepEqual(warnings, []);
  });

  it('is tried again after a hiccup, saying so once, and left alone after three days of failing', async () => {
    await news('a pilot signed up');
    let down = true;
    const flaky = { channels: { fetch: async () => (down ? Promise.reject(new Error('Discord is not answering')) : channel()) } };
    const tidy = new ManagerNoticeCleanup(h.store, flaky, log, () => h.clock.now);
    h.clock.advance(NOTICE_KEPT_MS + MINUTE);
    assert.equal(await tidy.run(), 0);
    assert.equal(await tidy.run(), 0);
    assert.equal(warnings.length, 1);
    down = false;
    assert.equal(await tidy.run(), 1);
    assert.deepEqual(onChannel(), []);

    down = true;
    await news('another');
    h.clock.advance(10 * NOTICE_KEPT_MS);
    await tidy.run();
    assert.equal(stored().length, 1, 'a first failure is never given up on, however old the notice');
    h.clock.advance(NOTICE_GIVE_UP_MS);
    await tidy.run();
    assert.deepEqual(stored(), []);
    assert.match(warnings.at(-1)!, /delete it by hand/);
  });

  it("is not taken down early because the PC's clock was put back", async () => {
    await news('a pilot signed up');
    h.clock.advance(-3 * NOTICE_KEPT_MS);
    assert.equal(await cleanup().run(), 0);
    assert.equal(onChannel().length, 1);
  });

  it('is tidied by the scheduler on every pass, and a failure there stops nothing else', async () => {
    const calls: string[] = [];
    const ok = new Scheduler(h.jobs, d.refresher, { notices: { run: async () => void calls.push('notices') }, markets: { run: async () => void calls.push('markets') } });
    await ok.tick();
    assert.deepEqual(calls, ['notices', 'markets']);
    const failing = new Scheduler(h.jobs, d.refresher, { notices: { run: async () => Promise.reject(new Error('boom')) }, markets: { run: async () => void calls.push('markets again') } });
    await assert.doesNotReject(failing.tick());
    assert.equal(calls.at(-1), 'markets again');
  });
});

describe('a notice that asks a manager to do something', () => {
  let folder: string;
  let file: string;
  beforeEach(async () => {
    await setUp();
    folder = mkdtempSync(join(tmpdir(), 'fpb-ack-'));
    file = join(folder, 'logs', 'acknowledgements.log');
    d.ctx.ackLog = new AckLog(file);
  });
  afterEach(async () => {
    await h.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const posted = () => channel().sent.at(-1)!;
  const entries = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\r\n').filter((l) => l && !l.startsWith('#')) : []);
  let n = 0;
  const press = async (o: { roles?: string[]; admin?: boolean; id?: string; message?: { id: string; content: string }; customId?: string; deleteReply?: () => Promise<void> } = {}) => {
    const message = o.message ?? { id: posted().id, content: String(posted().payload.content) };
    const f = fakeComponent(new FakeUser(o.id ?? MANAGER_ID, 'sam_manager'), o.customId ?? String(buttonsOf(posted().payload)[0]![1]), { roles: o.roles ?? [ROLE], ...(o.admin ? { admin: true } : {}) });
    Object.assign(f.i, { client: d.client, message: { ...message, createdTimestamp: T0 - HOUR } });
    if (o.deleteReply) Object.assign(f.i, { deleteReply: o.deleteReply });
    await ackHandler.handle(d.ctx, f.i);
    return f.calls;
  };
  /** Each test's message has an ID of its own, as Discord's do: the button remembers which it has dealt with. Doris's channel is MANAGERS here, so it shares the channel's cleanup/acknowledge tests with pay and ferry notices. A pay notice, not a cover one, drives these: a flight a pilot gave up carries no Acknowledge button to press (see test/cover.test.ts for that notice's own behaviour). */
  const tellPay = async (text = 'a pay list is ready') => {
    await tellPayers(h.store, client, log, h.panel, `${text} (${++n})`);
    const message = posted();
    Object.assign(message, { id: `${message.id}-${n}-${Math.random()}` });
  };

  it('carries an Acknowledge button and says what it does, and is never tidied away by itself; a flight given up, which needs nothing done about it, carries none', async () => {
    entry();
    await tellCoverTeam(client, log, h.panel, MANAGERS, 'a flight needs a pilot', [PILOT_ID]);
    await tellPayers(h.store, client, log, h.panel, 'a pay list is ready');
    const [cover, pay] = channel().sent;
    assert.deepEqual(buttonsOf(cover!.payload), []);
    assert.deepEqual(buttonsOf(pay!.payload), [['Acknowledge', `ack:pay:${h.panel.id}`]]);
    assert.ok(String(pay!.payload.content).endsWith(`\n${ACK_NOTE}`));
    assert.ok(!String(cover!.payload.content).includes(ACK_NOTE));
    assert.deepEqual(stored(), []);
    h.clock.advance(365 * DAY);
    assert.equal(await cleanup().run(), 0);
    assert.equal(onChannel().length, 2);
  });

  it('keeps within what Discord takes', () => {
    const long = actionNotice('x'.repeat(2500), 'pay', 1).content;
    assert.ok(long.length <= 2000, String(long.length));
    assert.ok(long.endsWith(ACK_NOTE));
  });

  it('has no button in the direct message sent when there is no channel', async () => {
    await tellCoverTeam(client, log, h.panel, null, 'a flight needs a pilot', [PILOT_ID]);
    await tellPayers(h.store, client, log, h.panel, 'a pay list is ready');
    assert.equal(owner.dms.length, 2);
    for (const m of owner.dms) assert.equal(m.components, undefined);
  });

  it('when acknowledged is written down with who, which airline and what it said, and then removed', async () => {
    entry();
    await tellPay(`<@${PILOT_ID}> is on today's pay list. **Complete by** <t:${T0 / 1000}:F> (<t:${T0 / 1000}:R>).`);
    h.clock.advance(HOUR);
    const calls = await press();
    assert.equal(calls.deletes, 1);
    assert.deepEqual(calls.replies, []);
    assert.equal(entries().length, 1);
    const at = utcStamp(T0);
    assert.equal(entries()[0], `${utcStamp(h.clock.now)} | sam_manager (@sam_manager, ${MANAGER_ID}) | ${h.panel.airlineName} | posted ${utcStamp(T0 - HOUR)} | @pat_pilot (${PILOT_ID}) is on today's pay list. Complete by ${at} (${at}). (${n})`);
    assert.match(readFileSync(file, 'utf8'), /^# Who pressed Acknowledge/);
  });

  it('can be acknowledged by an admin', async () => {
    entry();
    await tellPay();
    assert.equal((await press({ roles: [], admin: true })).deletes, 1);
    assert.equal(entries().length, 1);
  });

  it('cannot be acknowledged by someone whose role is not ticked for it', async () => {
    entry();
    h.store.saveRoleAccess({ guildId: GUILD, roleId: OTHER_ROLE, channelId: MANAGERS, panelIds: [h.panel.id], tasks: ['refresh'], now: T0 });
    await tellPay();
    const calls = await press({ roles: [OTHER_ROLE] });
    assert.equal(calls.deletes, 0);
    assert.match(String(calls.replies[0]!.content), /Pay pilots/);
    assert.deepEqual(entries(), []);
  });

  it('is written down once when two people press at the same moment', async () => {
    entry();
    await tellPay();
    const message = { id: posted().id, content: String(posted().payload.content) };
    await Promise.all([press({ message }), press({ message, admin: true, id: OWNER_ID })]);
    assert.equal(entries().length, 1);
  });

  it('stays, and says so, when the log cannot be written, and can be pressed again', async () => {
    entry();
    await tellPay();
    mkdirSync(file, { recursive: true }); // a folder where the file should be: nothing can be written
    const failed = await press();
    assert.equal(failed.deletes, 0);
    assert.match(String(failed.followUps[0]!.content), /the message stays/);
    rmSync(file, { recursive: true });
    assert.equal((await press()).deletes, 1);
    assert.equal(entries().length, 1);
  });

  it('can be pressed again when Discord would not delete it, and one already gone is no error', async () => {
    entry();
    await tellPay();
    await assert.rejects(press({ deleteReply: async () => Promise.reject(new Error('Discord is not answering')) }));
    assert.equal((await press()).deletes, 1);
    await tellPay();
    await assert.doesNotReject(press({ deleteReply: async () => Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10008 })) }));
  });
});

describe('the acknowledgements log', () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'fpb-ack-'));
    file = join(folder, 'acknowledgements.log');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const entry = (at: number, what: string) => ({ at, by: 'sam', airline: 'Test Air', postedAt: null, what });
  const text = () => readFileSync(file, 'utf8');

  it('keeps a line for two months and then deletes it, leaving the newer ones', () => {
    const acks = new AckLog(file);
    acks.add(entry(T0, 'the old one'));
    acks.add(entry(T0 + 30 * DAY, 'the newer one'));
    acks.prune(T0 + ACK_KEPT_MS - MINUTE);
    assert.match(text(), /the old one/);
    acks.prune(T0 + ACK_KEPT_MS + HOUR);
    assert.doesNotMatch(text(), /the old one/);
    assert.match(text(), /the newer one/);
    assert.match(text(), /^# /, 'the first line, saying what the file is, stays');
    acks.add(entry(T0 + 70 * DAY, 'after the tidy-up'));
    assert.deepEqual(text().split('\r\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(' | ').at(-1)), ['the newer one', 'after the tidy-up']);
  });

  it('is at least two calendar months, whichever they are', () => {
    assert.ok(ACK_KEPT_MS >= Date.UTC(2027, 8, 1) - Date.UTC(2027, 6, 1));
  });

  it('keeps every entry on one line, whatever a name or a notice holds', () => {
    const acks = new AckLog(file);
    acks.add({ at: T0, by: 'sam\r\n2020-01-01 00:00:00Z | somebody else', airline: 'Test\nAir', postedAt: T0, what: 'line one\nline two\u2028line three' });
    assert.equal(text().split(/\r?\n/).filter((l) => l && !l.startsWith('#')).length, 1);
    assert.ok(!text().includes('\u2028'));
  });

  it('writes nothing for a run that keeps nothing, and there is nothing to tidy before the first entry', () => {
    const none = new AckLog(null);
    none.add(entry(T0, 'x'));
    none.prune(T0);
    new AckLog(file).prune(T0);
    assert.equal(existsSync(file), false);
    writeFileSync(file, 'a line somebody typed\r\n');
    new AckLog(file).prune(T0 + 1000 * DAY);
    assert.equal(text(), 'a line somebody typed\r\n');
  });
});

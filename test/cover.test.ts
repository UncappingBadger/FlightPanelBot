import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { componentHandlers } from '../src/discord/commands/index.js';
import { tellCoverTeam } from '../src/discord/coverNotice.js';
import type { NoticeClient } from '../src/discord/payrollUi.js';
import type { Panel } from '../src/db/store.js';
import { COVER_SETTLE_MS, COVER_WAIT_MS, CoverService, windowIsOpen } from '../src/services/cover.js';
import { silentLogger } from '../src/util/log.js';
import { ts } from '../src/util/format.js';
import { HOUR, T0, USER_A, USER_B, USER_C, makeHarness, sj, type Harness } from './helpers.js';
import { fakeComponent, FakeUser, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';

/* Everything here is made up: airlines, people, and channels. */

/** The channel Doris, the flight attendant, posts her daily lines in - where the cover notice now goes too. */
const DORIS = '700000000000000025';
const OWNER_ID = '444444444444444444';
const A = `<@${USER_A.discordId}>`;
const B = `<@${USER_B.discordId}>`;

describe('whether a flight is open to be flown now', () => {
  const job = (over: Partial<{ status: 'open' | 'expired'; completedAt: number | null; availableFrom: number | null; deadline: number | null }> = {}) => ({
    status: 'open' as const,
    completedAt: null,
    availableFrom: T0 - HOUR,
    deadline: T0 + HOUR,
    ...over,
  });

  it('is when it has started and has not run out', () => {
    assert.equal(windowIsOpen(job(), T0), true);
    assert.equal(windowIsOpen(job({ availableFrom: T0 }), T0), true, 'the very moment it opens');
    assert.equal(windowIsOpen(job({ availableFrom: null }), T0), true, 'a flight with no start has started');
    assert.equal(windowIsOpen(job({ deadline: null }), T0), true);
  });

  it('is not before it opens, at or after its deadline, or once it is finished or gone', () => {
    assert.equal(windowIsOpen(job({ availableFrom: T0 + 1 }), T0), false);
    assert.equal(windowIsOpen(job({ deadline: T0 }), T0), false);
    assert.equal(windowIsOpen(job({ status: 'expired' }), T0), false);
    assert.equal(windowIsOpen(job({ completedAt: T0 - 1 }), T0), false);
  });
});

describe('a pilot giving a flight up', () => {
  let h: Harness;
  const pid = () => h.panel.id;
  const idOf = (code: string) => h.store.listJobs(pid()).find((j) => j.code === code)!.id;
  const gaveUp = () => h.emitted.flatMap((e) => (e.type === 'gave-up' ? [e.notice] : []));

  beforeEach(async () => {
    h = await makeHarness();
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: T0 - 2 * HOUR }), sj('two', 'EGLL-EGKK-EGCC', { availableFrom: T0 - HOUR })]);
  });
  afterEach(() => h.close());

  it('is announced, with who gave which legs up and whether a backup pilot was told', () => {
    h.jobs.reserve(idOf('TST-001'), [1], USER_A);
    h.jobs.release(idOf('TST-001'), USER_A.discordId, [1]);
    assert.deepEqual(gaveUp(), [{ panelId: pid(), jobId: idOf('TST-001'), jobCode: 'TST-001', discordId: USER_A.discordId, legNos: [1], sheetNames: [], backupId: null }]);
  });

  it('says which backup pilot was told, when there was one', () => {
    h.jobs.reserve(idOf('TST-001'), [1], USER_A);
    h.jobs.addBackup(idOf('TST-001'), USER_B);
    h.jobs.release(idOf('TST-001'), USER_A.discordId);
    assert.equal(gaveUp()[0]!.backupId, USER_B.discordId);
  });

  it('does not say a backup was told when the flight still has a pilot on another leg, and the backup stays', () => {
    h.jobs.reserve(idOf('TST-002'), [1], USER_A);
    h.jobs.reserve(idOf('TST-002'), [2], USER_C);
    h.jobs.addBackup(idOf('TST-002'), USER_B);
    h.jobs.release(idOf('TST-002'), USER_A.discordId, [1]);
    assert.equal(gaveUp()[0]!.backupId, null);
    assert.equal(h.jobs.view(idOf('TST-002'))!.backup?.discordId, USER_B.discordId);
  });

  it('carries the name the bot had written in the sheet for them', () => {
    h.store.insertReservation(idOf('TST-001'), 1, USER_A.discordId, USER_A.username, T0);
    h.store.setReservationSheetName(idOf('TST-001'), 1, 'Alice A');
    h.jobs.release(idOf('TST-001'), USER_A.discordId);
    assert.deepEqual(gaveUp()[0]!.sheetNames, ['Alice A']);
  });

  it('is not announced for a reservation being taken back after the sheet turned it down, or for one an admin released, or when nothing was held', () => {
    h.jobs.reserve(idOf('TST-001'), [1], USER_A);
    h.jobs.release(idOf('TST-001'), USER_A.discordId, [1], true);
    h.jobs.reserve(idOf('TST-001'), [1], USER_A);
    h.jobs.adminRelease(h.store.getPanel(pid())!, 'TST-001');
    h.jobs.release(idOf('TST-001'), USER_A.discordId);
    assert.deepEqual(gaveUp(), []);
  });
});

describe('telling the managers', () => {
  let h: Harness;
  let told: Array<{ panel: Panel; text: string }>;
  let timers: Array<{ run: () => void; ms: number }>;
  let reachable: boolean;
  let cover: CoverService;
  const pid = () => h.panel.id;
  const idOf = (code: string) => h.store.listJobs(pid()).find((j) => j.code === code)!.id;
  const hold = (code: string, user = USER_A, legs = [1]) => h.jobs.reserve(idOf(code), legs, user);
  const give = (code: string, user = USER_A, legs?: number[]) => h.jobs.release(idOf(code), user.discordId, legs);
  const service = () =>
    new CoverService({
      store: h.store,
      jobs: h.jobs,
      tell: async (panel, text) => {
        told.push({ panel, text });
        return reachable;
      },
      now: () => h.clock.now,
      later: (run, ms) => void timers.push({ run, ms }),
    });
  const DEADLINE = T0 + 24 * HOUR;
  const due = (ms: number) => {
    h.clock.advance(ms);
    return cover.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    told = [];
    timers = [];
    reachable = true;
    cover = service();
    h.events.subscribe((e) => {
      if (e.type === 'gave-up') cover.record(e.notice);
    });
    h.jobs.sync(pid(), [
      sj('open', 'EGLL-EGKK', { availableFrom: T0 - 2 * HOUR, deadline: DEADLINE }),
      sj('later', 'EGKK-EGCC', { availableFrom: T0 + 3 * HOUR, deadline: DEADLINE }),
      sj('two', 'EGLL-EGKK-EGCC', { availableFrom: T0 - HOUR, deadline: DEADLINE }),
      sj('nostart', 'EGCC-EGPH', { deadline: DEADLINE }),
    ]);
  });
  afterEach(() => h.close());

  describe('of a flight with no backup pilot', () => {
    it('is done at once: a moment after, as one message about the flight', async () => {
      hold('TST-001');
      give('TST-001');
      assert.equal(await cover.run(), 0, 'not before the moment is up');
      assert.equal(await due(COVER_SETTLE_MS), 1);
      assert.equal(told.length, 1);
      assert.equal(told[0]!.panel.id, pid());
      assert.equal(
        told[0]!.text,
        [
          '🔔 **A pilot gave up a flight** · Test Air',
          '**TST-001** · EGLL → EGKK · ✈ A320',
          `${A} took their name off it, and nobody is down as its backup. It needs a pilot.`,
          `Complete by ${ts(DEADLINE, 'F')} (${ts(DEADLINE, 'R')}).`,
        ].join('\n'),
      );
    });

    it('asks for the run to be made on time, not left to the next minute', () => {
      hold('TST-001');
      give('TST-001');
      assert.equal(timers.length, 1);
      assert.ok(timers[0]!.ms >= COVER_SETTLE_MS && timers[0]!.ms < COVER_SETTLE_MS * 2);
    });

    it('is done once: the flight is not announced again by the next pass', async () => {
      hold('TST-001');
      give('TST-001');
      await due(COVER_SETTLE_MS);
      assert.equal(await due(60_000), 0);
      assert.equal(told.length, 1);
      assert.equal(h.store.getCoverWatch(idOf('TST-001')), null);
    });

    it('is not done if somebody takes the flight in that moment', async () => {
      hold('TST-001');
      give('TST-001');
      hold('TST-001', USER_C);
      assert.equal(await due(COVER_SETTLE_MS), 0);
      assert.equal(told.length, 0);
    });

    it('is not done if the airline\'s sheet already shows another pilot on it', async () => {
      hold('TST-001');
      give('TST-001');
      h.store.setLegSheetHolder(idOf('TST-001'), 1, 'Somebody Else');
      assert.equal(await due(COVER_SETTLE_MS), 0);
    });

    it('is done even while the sheet still shows the name the bot wrote for the pilot who gave it up', async () => {
      h.store.insertReservation(idOf('TST-001'), 1, USER_A.discordId, USER_A.username, T0);
    h.store.setReservationSheetName(idOf('TST-001'), 1, 'Alice A');
      h.store.setLegSheetHolder(idOf('TST-001'), 1, 'Alice A');
      give('TST-001');
      assert.equal(await due(COVER_SETTLE_MS), 1);
    });

    it('is one message for the legs of a flight given up one after the other, saying which', async () => {
      hold('TST-003', USER_A, [1, 2]);
      give('TST-003', USER_A, [1]);
      give('TST-003', USER_A, [2]);
      assert.equal(await due(COVER_SETTLE_MS), 1);
      assert.equal(told.length, 1);
      assert.match(told[0]!.text, /\*\*TST-003\*\* · EGLL → EGKK → EGCC \(2 legs\) · ✈ A320\n<@111111111111111111> took their name off legs 1 and 2, and nobody is down as its backup\. Legs 1 and 2 need a pilot\.\n/);
    });

    it('names the one leg of a flight with several that needs a pilot', async () => {
      hold('TST-003', USER_A, [1]);
      hold('TST-003', USER_C, [2]);
      give('TST-003', USER_A, [1]);
      await due(COVER_SETTLE_MS);
      assert.match(told[0]!.text, /took their name off leg 1, and nobody is down as its backup\. Leg 1 needs a pilot\./);
    });

    it('has no "complete by" line for a flight with no deadline', async () => {
      h.jobs.sync(pid(), [sj('open', 'EGLL-EGKK', { availableFrom: T0 - 2 * HOUR, deadline: null })]);
      hold('TST-001');
      give('TST-001');
      await due(COVER_SETTLE_MS);
      assert.doesNotMatch(told[0]!.text, /Complete by/);
    });
  });

  describe('of a flight whose window is not open', () => {
    it('is not done for a flight that opens later', async () => {
      hold('TST-002');
      give('TST-002');
      assert.equal(h.store.getCoverWatch(idOf('TST-002')), null);
      assert.equal(await due(COVER_SETTLE_MS), 0);
      assert.equal(told.length, 0);
    });

    it('is done for a flight with no start, which is open from the first', async () => {
      hold('TST-004');
      give('TST-004');
      assert.equal(await due(COVER_SETTLE_MS), 1);
    });

    it('is not done for one whose window runs out before the moment is up', async () => {
      h.jobs.sync(pid(), [sj('open', 'EGLL-EGKK', { availableFrom: T0 - 2 * HOUR, deadline: T0 + 1000 })]);
      hold('TST-001');
      give('TST-001');
      assert.equal(await due(COVER_SETTLE_MS), 0);
      assert.equal(h.store.getCoverWatch(idOf('TST-001')), null, 'and is forgotten');
    });
  });

  describe('of a flight with a backup pilot', () => {
    beforeEach(() => {
      hold('TST-001');
      h.jobs.addBackup(idOf('TST-001'), USER_B);
      give('TST-001');
    });

    it('waits half an hour, then says nobody has taken it', async () => {
      assert.equal(await due(COVER_WAIT_MS - 1000), 0);
      assert.equal(told.length, 0);
      assert.equal(await due(1000), 1);
      assert.equal(
        told[0]!.text,
        [
          '🔔 **A flight still needs a pilot** · Test Air',
          '**TST-001** · EGLL → EGKK · ✈ A320',
          `${A} took their name off it ${ts(T0, 'R')}. Its backup pilot, ${B}, was messaged then that it was open again, and nobody has reserved it since. It needs a pilot.`,
          `Complete by ${ts(DEADLINE, 'F')} (${ts(DEADLINE, 'R')}).`,
        ].join('\n'),
      );
    });

    it('is half an hour exactly', () => {
      assert.equal(COVER_WAIT_MS, 30 * 60_000);
      assert.equal(h.store.getCoverWatch(idOf('TST-001'))!.dueAt, T0 + 30 * 60_000);
    });

    it('is not said if the backup pilot took it', async () => {
      await due(10 * 60_000);
      hold('TST-001', USER_B);
      assert.equal(await due(COVER_WAIT_MS), 0);
      assert.equal(told.length, 0);
      assert.equal(h.store.getCoverWatch(idOf('TST-001')), null);
    });

    it('is not said if somebody else took it', async () => {
      hold('TST-001', USER_C);
      assert.equal(await due(COVER_WAIT_MS), 0);
      assert.equal(told.length, 0);
    });

    it('is said at once, as for a flight with no backup, when whoever took it gives it up in turn', async () => {
      await due(10 * 60_000);
      hold('TST-001', USER_B);
      give('TST-001', USER_B);
      assert.equal(await due(COVER_SETTLE_MS), 1);
      assert.equal(told.length, 1);
      assert.match(told[0]!.text, /^🔔 \*\*A pilot gave up a flight\*\*/);
      assert.match(told[0]!.text, new RegExp(`${B} took their name off it, and nobody is down as its backup`));
    });

    it('is not said if the flight runs out of time in the meantime', async () => {
      h.jobs.sync(pid(), [sj('open', 'EGLL-EGKK', { availableFrom: T0 - 2 * HOUR, deadline: T0 + 20 * 60_000 })]);
      assert.equal(await due(COVER_WAIT_MS), 0);
      assert.equal(told.length, 0);
    });
  });

  describe('when it cannot be done', () => {
    it('keeps the flight and tries again, then lets it go after ten minutes', async () => {
      reachable = false;
      hold('TST-001');
      give('TST-001');
      assert.equal(await due(COVER_SETTLE_MS), 0);
      assert.equal(told.length, 1);
      assert.ok(h.store.getCoverWatch(idOf('TST-001')), 'still kept');
      assert.equal(await due(60_000), 0);
      assert.equal(told.length, 2, 'tried again');
      reachable = true;
      assert.equal(await due(60_000), 1, 'and told when somebody can be reached');
      assert.equal(h.store.getCoverWatch(idOf('TST-001')), null);
      // another flight, never reachable
      reachable = false;
      hold('TST-004');
      give('TST-004');
      await due(COVER_SETTLE_MS);
      await due(10 * 60_000);
      assert.equal(h.store.getCoverWatch(idOf('TST-004')), null, 'let go');
    });

    it('does not stop at a failure while telling: it is logged and tried again', async () => {
      const failing = new CoverService({
        store: h.store,
        jobs: h.jobs,
        tell: async () => {
          throw new Error('Discord is down');
        },
        now: () => h.clock.now,
        later: () => undefined,
      });
      hold('TST-001');
      give('TST-001');
      h.clock.advance(COVER_SETTLE_MS);
      assert.equal(await failing.run(), 0);
      assert.ok(h.store.getCoverWatch(idOf('TST-001')));
    });
  });

  describe('across a restart', () => {
    it('is still done by a new service reading the same database', async () => {
      hold('TST-001');
      h.jobs.addBackup(idOf('TST-001'), USER_B);
      give('TST-001');
      cover = service(); // the bot was stopped and started again
      assert.equal(await due(COVER_WAIT_MS), 1);
      assert.equal(told.length, 1);
    });

    it('forgets a flight when its airline is deleted', async () => {
      hold('TST-001');
      give('TST-001');
      assert.ok(h.store.getCoverWatch(idOf('TST-001')));
      h.store.deletePanel(pid());
      assert.deepEqual(h.store.listDueCoverWatches(T0 + 100 * HOUR), []);
    });
  });
});

describe('where the managers are told', () => {
  let h: Harness;
  let d: DiscordHarness;
  let owner: FakeUser;
  let client: NoticeClient;
  const tell = (text = 'a flight needs a pilot', pingIds: string[] = [USER_A.discordId], dorisChannelId: string | null = DORIS) =>
    tellCoverTeam(client, silentLogger, h.panel, dorisChannelId, text, pingIds);
  const posts = (channelId: string) => d.client.channel(channelId).sent;

  beforeEach(async () => {
    h = await makeHarness();
    d = makeDiscordHarness(h);
    d.client.ownerId = OWNER_ID;
    owner = d.client.user(new FakeUser(OWNER_ID, 'owner'));
    client = d.client as unknown as NoticeClient;
  });
  afterEach(() => h.close());

  it('is posted alongside Doris, pinging the pilot who gave the flight up, with no Acknowledge button: nothing needs doing about it', async () => {
    assert.equal(await tell(), true);
    assert.equal(posts(DORIS).length, 1);
    assert.equal(posts(DORIS)[0]!.payload.content, 'a flight needs a pilot');
    assert.deepEqual(posts(DORIS)[0]!.payload.allowedMentions, { users: [USER_A.discordId] });
    assert.equal(posts(DORIS)[0]!.payload.components, undefined);
    assert.deepEqual(owner.dms, []);
  });

  it('pings the backup pilot too, when the flight had one', async () => {
    await tell('a flight needs a pilot', [USER_A.discordId, USER_B.discordId]);
    assert.deepEqual(posts(DORIS)[0]!.payload.allowedMentions, { users: [USER_A.discordId, USER_B.discordId] });
  });

  it('also pings the role that can reserve flights, when the panel has one', async () => {
    h.store.updatePanel(h.panel.id, { requiredRoleId: '555555555555555555' });
    await tellCoverTeam(client, silentLogger, h.store.getPanel(h.panel.id)!, DORIS, 'a flight needs a pilot', [USER_A.discordId]);
    assert.equal(posts(DORIS)[0]!.payload.content, '<@&555555555555555555> a flight needs a pilot');
    assert.deepEqual(posts(DORIS)[0]!.payload.allowedMentions, { users: [USER_A.discordId], roles: ['555555555555555555'] });
  });

  it('pings no role when anyone can reserve', async () => {
    assert.equal(h.panel.requiredRoleId, null, 'everyone can reserve by default');
    await tell();
    assert.equal(posts(DORIS)[0]!.payload.content, 'a flight needs a pilot');
  });

  it('is the server\'s owner in a direct message, saying why, when Doris has no channel here', async () => {
    assert.equal(await tell('a flight needs a pilot', [USER_A.discordId], null), true);
    assert.equal(owner.dms.length, 1);
    assert.match(String(owner.dms[0].content), /^a flight needs a pilot\n_You are sent this because there is no channel here for Doris/);
    assert.deepEqual(owner.dms[0].allowedMentions, { parse: [] });
    assert.equal(posts(DORIS).length, 0);
  });

  it('is the owner in a direct message when Doris\'s channel is in another server', async () => {
    const other = h.store.createPanel({ guildId: '900000000000000099', name: 'Other Air', abbr: 'OTH', prefix: 'OTH', channelId: '700000000000000030', now: T0 });
    assert.equal(await tellCoverTeam(client, silentLogger, other, DORIS, 'a flight needs a pilot', [USER_A.discordId]), true);
    assert.equal(posts(DORIS).length, 0, 'wrong server for that panel');
    assert.equal(owner.dms.length, 1);
  });

  it('is the owner in a direct message when the channel cannot be written to', async () => {
    d.client.deleteAllChannels();
    assert.equal(await tell(), true);
    assert.equal(owner.dms.length, 1);
  });

  it('is nobody, and says so, when the owner cannot be reached either', async () => {
    owner.failDms = true;
    assert.equal(await tell('a flight needs a pilot', [USER_A.discordId], null), false);
  });
});

describe('a pilot giving a flight up, through to Doris\'s channel', () => {
  let h: Harness;
  let d: DiscordHarness;
  let alice: FakeUser;
  let bob: FakeUser;
  let cover: CoverService;
  const pid = () => h.panel.id;
  const idOf = (code: string) => h.store.listJobs(pid()).find((j) => j.code === code)!.id;
  const give = async (user: FakeUser, ...values: string[]) => {
    const f = fakeComponent(user, `panel:release:${pid()}`, { values });
    await componentHandlers.find((x) => x.prefix === 'panel')!.handle(d.ctx, f.i);
    await settle();
  };
  const channel = () => d.client.channel(DORIS);

  beforeEach(async () => {
    h = await makeHarness();
    d = makeDiscordHarness(h);
    alice = d.client.user(new FakeUser(USER_A.discordId, USER_A.username));
    bob = d.client.user(new FakeUser(USER_B.discordId, USER_B.username));
    d.client.user(new FakeUser(OWNER_ID, 'owner'));
    d.client.ownerId = OWNER_ID;
    d.ctx.tellCover = (panel, text, pingIds) => tellCoverTeam(d.client as unknown as NoticeClient, silentLogger, panel, DORIS, text, pingIds);
    cover = new CoverService({ store: h.store, jobs: h.jobs, tell: async (panel, text, pingIds) => (await d.ctx.tellCover?.(panel, text, pingIds)) === true, now: () => h.clock.now, later: () => undefined });
    h.events.subscribe((e) => {
      if (e.type === 'gave-up') cover.record(e.notice);
    });
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK', { availableFrom: T0 - 2 * HOUR, deadline: T0 + 24 * HOUR })]);
    await d.panels.refresh(pid());
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  it('posts alongside Doris, pinging the pilot, when a flight with no backup is given back from the menu', async () => {
    h.jobs.reserve(idOf('TST-001'), [1], USER_A);
    await give(alice, `${idOf('TST-001')}:1`);
    h.clock.advance(COVER_SETTLE_MS);
    await cover.run();
    assert.equal(channel().sent.length, 1);
    assert.match(String(channel().sent[0]!.payload.content), /^🔔 \*\*A pilot gave up a flight\*\* · Test Air\n\*\*TST-001\*\*/);
    assert.deepEqual(channel().sent[0]!.payload.allowedMentions, { users: [USER_A.discordId] });
  });

  it('waits for the backup, who is told in a direct message as before, then posts pinging both if nobody took it', async () => {
    h.jobs.reserve(idOf('TST-001'), [1], USER_A);
    h.jobs.addBackup(idOf('TST-001'), USER_B);
    await give(alice, `${idOf('TST-001')}:1`);
    assert.match(bob.lastText, /^Heads up: nobody is flying \*\*TST-001\*\* any more, and you were down as its backup\..*the flight is open again: press \*\*Reserve\*\*/);
    h.clock.advance(COVER_WAIT_MS - 1);
    await cover.run();
    assert.equal(channel().sent.length, 0, 'not yet');
    h.clock.advance(1);
    await cover.run();
    assert.equal(channel().sent.length, 1);
    assert.match(String(channel().sent[0]!.payload.content), /🔔 \*\*A flight still needs a pilot\*\* · Test Air/);
    assert.deepEqual(channel().sent[0]!.payload.allowedMentions, { users: [USER_A.discordId, USER_B.discordId] });
  });

  it('posts nothing when the backup takes the flight', async () => {
    h.jobs.reserve(idOf('TST-001'), [1], USER_A);
    h.jobs.addBackup(idOf('TST-001'), USER_B);
    await give(alice, `${idOf('TST-001')}:1`);
    h.jobs.reserve(idOf('TST-001'), [1], USER_B);
    h.clock.advance(COVER_WAIT_MS);
    await cover.run();
    assert.equal(channel().sent.length, 0);
  });
});

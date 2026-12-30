import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { componentHandlers } from '../src/discord/commands/index.js';
import { HOUR, makeHarness, sj, USER_A, type Harness } from './helpers.js';
import { fakeComponent, FakeUser, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';

/**
 * The "Preflight Checklist" button: a pilot can check, on demand, whether FsHub radar contact, an Aeroconomy lock and a leg's
 * own manifest are all confirmed - the same three checks the mandatory radar-contact message makes automatically near
 * departure (services/preflightCheck.ts), so nobody has to take off wondering whether that system is even working.
 */
describe('the Preflight Checklist button', () => {
  let h: Harness;
  let d: DiscordHarness;
  let alice: FakeUser;
  let pid: number;

  const press = async (user: FakeUser, customId: string) => {
    const f = fakeComponent(user, customId, {});
    await componentHandlers.find((x) => x.prefix === customId.split(':')[0])!.handle(d.ctx, f.i);
    return f.calls;
  };
  const checklist = (user: FakeUser = alice) => press(user, `panel:preflight:${pid}`);

  beforeEach(async () => {
    h = await makeHarness();
    d = makeDiscordHarness(h);
    alice = d.client.user(new FakeUser(USER_A.discordId, USER_A.username));
    pid = h.panel.id;
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  it('says there is nothing to check when the pilot is not flying anything on this panel', async () => {
    const calls = await checklist();
    assert.deepEqual(calls.defers[0], { flags: 64 }, 'the reply is private');
    assert.match(calls.edits[0].content, /aren't flying anything on this panel/);
  });

  it('reports radar contact, the Aeroconomy lock and the manifest for a leg the pilot has reserved', async () => {
    h.jobs.sync(pid, [sj('a', 'EGLL-EGKK')]);
    const jobId = h.jobs.open(pid)[0]!.job.id;
    h.jobs.reserve(jobId, [1], { discordId: alice.id, username: alice.username });
    h.store.setPilotId(alice.id, 1001, h.clock.now);
    d.ctx.live = { statusOf: () => ({ state: 'airborne', phase: null, dep: null, arr: null, flightId: null, checkedAt: h.clock.now }) };
    d.ctx.aero = { pilotAircraftOwner: async () => ({ airlineId: h.panel.fshubAirlineId ?? 9001, businessId: 1 }) };
    h.store.updatePanel(pid, { fshubAirlineId: 9001 });
    d.ctx.airframe = { statusFor: (id: number) => (id === jobId ? 'ok' : null) };
    const calls = await checklist();
    const text = calls.edits[0].content;
    assert.match(text, /TST-001/);
    assert.match(text, /has radar contact with your aircraft/);
    assert.match(text, /An aircraft is locked to you on Aeroconomy/);
    assert.match(text, /manifest for this leg is correctly assigned/);
  });

  it('reports on a leg only named in the sheet, once the name is unambiguously the pilot\'s', async () => {
    h.store.setPilotName(alice.id, 'Falcon', h.clock.now);
    const named = sj('named', 'EGLL-EGKK', { availableFrom: h.clock.now - HOUR, deadline: h.clock.now + HOUR });
    named.legs[0]!.heldBy = 'Falcon';
    h.jobs.sync(pid, [named]);
    const calls = await checklist();
    assert.match(calls.edits[0].content, /EGLL.*EGKK/s);
  });

  it('says what it does not know when nothing is wired up: not checked yet, and nothing about the lock or manifest', async () => {
    h.jobs.sync(pid, [sj('a', 'EGLL-EGKK')]);
    h.jobs.reserve(h.jobs.open(pid)[0]!.job.id, [1], { discordId: alice.id, username: alice.username });
    const text = (await checklist()).edits[0].content;
    assert.match(text, /hasn't been checked yet/);
    assert.doesNotMatch(text, /locked to you|manifest for this leg/);
  });

  it('lists every leg the pilot is flying, one block each', async () => {
    h.jobs.sync(pid, [sj('a', 'EGLL-EGKK'), sj('b', 'EGKK-EGCC')]);
    for (const v of h.jobs.open(pid)) h.jobs.reserve(v.job.id, [1], { discordId: alice.id, username: alice.username });
    const text = (await checklist()).edits[0].content;
    assert.match(text, /TST-001/);
    assert.match(text, /TST-002/);
  });
});

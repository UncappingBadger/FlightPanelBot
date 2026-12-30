import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { sendSimbriefReminders } from '../src/services/simbriefReminder.js';
import { makeHarness, T0, USER_A, USER_B, type Harness } from './helpers.js';

describe('listPilotIdsMissingSimbrief', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it('lists only those with an FsHub ID on file but no SimBrief ID', () => {
    h.store.setPilotId(USER_A.discordId, 111, T0);
    h.store.setPilotId(USER_B.discordId, 222, T0);
    h.store.setSimbriefId(USER_B.discordId, 54321, T0);
    assert.deepEqual(h.store.listPilotIdsMissingSimbrief(), [USER_A.discordId]);
  });
});

describe('sendSimbriefReminders: the one-time catch-up DM for existing pilots', () => {
  let h: Harness;
  let sent: Array<{ to: string; content: string }>;
  let deliverable: boolean;
  const send = async (discordId: string, content: string) => (sent.push({ to: discordId, content }), deliverable);
  beforeEach(async () => {
    h = await makeHarness();
    sent = [];
    deliverable = true;
  });
  afterEach(async () => {
    await h.close();
  });

  it('DMs every pilot on file with no SimBrief ID, and nobody who has one', async () => {
    h.store.setPilotId(USER_A.discordId, 111, T0);
    h.store.setPilotId(USER_B.discordId, 222, T0);
    h.store.setSimbriefId(USER_B.discordId, 54321, T0);
    const n = await sendSimbriefReminders({ store: h.store, send });
    assert.equal(n, 1);
    assert.deepEqual(sent.map((s) => s.to), [USER_A.discordId]);
    assert.match(sent[0]!.content, /SimBrief pilot ID/);
  });

  it('does nothing, and does not re-send, once it has already run - even to a pilot who signed up since', async () => {
    h.store.setPilotId(USER_A.discordId, 111, T0);
    assert.equal(await sendSimbriefReminders({ store: h.store, send }), 1);
    h.store.setPilotId(USER_B.discordId, 222, T0);
    sent = [];
    assert.equal(await sendSimbriefReminders({ store: h.store, send }), 0);
    assert.deepEqual(sent, []);
  });

  it('does not stop, or count, a pilot whose DM fails - and still marks itself done', async () => {
    h.store.setPilotId(USER_A.discordId, 111, T0);
    h.store.setPilotId(USER_B.discordId, 222, T0);
    deliverable = false;
    const n = await sendSimbriefReminders({ store: h.store, send });
    assert.equal(n, 0);
    assert.equal(sent.length, 2, 'both were still tried');
    sent = [];
    assert.equal(await sendSimbriefReminders({ store: h.store, send }), 0);
    assert.deepEqual(sent, [], 'not tried again once marked done');
  });

  it('does not throw, and still marks itself done, when sending itself throws', async () => {
    h.store.setPilotId(USER_A.discordId, 111, T0);
    const throwing = async () => Promise.reject(new Error('DMs closed'));
    await assert.doesNotReject(() => sendSimbriefReminders({ store: h.store, send: throwing }));
    assert.equal(await sendSimbriefReminders({ store: h.store, send }), 0);
    assert.deepEqual(sent, []);
  });
});

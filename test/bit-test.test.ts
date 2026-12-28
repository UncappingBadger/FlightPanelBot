import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runBit, type BitTestDeps } from '../src/services/bitTest.js';
import { HealthLog } from '../src/services/health.js';

describe('the bot\u2019s own start-up test (the Status tab, right after launch)', () => {
  const base = (health: HealthLog): BitTestDeps => ({
    health,
    aeroconomy: { completedContracts: async () => [] },
    fshub: null,
    liveFeed: { onlinePilotIds: async () => new Set() },
    googleToken: null,
    sheetsInUse: () => false,
    wait: async () => undefined, // the self-test's own minimum floor, not part of what each test below means to check
  });

  it('marks the start-up test finished once every connection has been tried, and tries Aeroconomy and the live feed even with nothing else configured', async () => {
    const health = new HealthLog();
    let aeroconomyCalled = false, liveFeedCalled = false;
    await runBit({
      ...base(health),
      aeroconomy: { completedContracts: async () => ((aeroconomyCalled = true), []) },
      liveFeed: { onlinePilotIds: async () => ((liveFeedCalled = true), new Set()) },
    });
    assert.equal(aeroconomyCalled, true);
    assert.equal(liveFeedCalled, true);
    assert.equal(health.bitInProgress(), false);
  });

  it('marks the FsHub account connection off, not failed, when no FsHub token is saved', async () => {
    const health = new HealthLog();
    await runBit(base(health));
    assert.deepEqual(health.get('conn-fshub'), { at: health.get('conn-fshub').at, ok: null, detail: 'No FsHub token is saved.', offLabel: 'NOT CONFIGURED', seenAt: health.get('conn-fshub').at });
  });

  it('tries the FsHub account connection when a token is saved', async () => {
    const health = new HealthLog();
    let called = false;
    // The real FsHubClient marks `conn-fshub` itself, through its own `onResult` hook: `runBit` only has to call it.
    await runBit({ ...base(health), fshub: { account: async () => ((called = true), { id: 1 }) } });
    assert.equal(called, true);
  });

  it('marks Google Sheets write-back not configured when no Google key is saved', async () => {
    const health = new HealthLog();
    await runBit(base(health));
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: null, detail: 'No Google key is saved.', offLabel: 'NOT CONFIGURED', seenAt: health.get('conn-sheets').at });
  });

  it('marks Google Sheets write-back off (not not-configured) when a key is saved but no panel actually uses it', async () => {
    const health = new HealthLog();
    let tokenCalled = false;
    await runBit({ ...base(health), googleToken: async () => ((tokenCalled = true), 'token'), sheetsInUse: () => false });
    assert.equal(tokenCalled, false, 'the key is never tried when nothing would use it');
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: null, detail: 'No panel has a sheet linked with write-back switched on.', offLabel: 'OFF', seenAt: health.get('conn-sheets').at });
  });

  it('tries the Google key when a panel actually uses write-back, and marks it by the result', async () => {
    const health = new HealthLog();
    await runBit({ ...base(health), googleToken: async () => 'token', sheetsInUse: () => true });
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: true, detail: null, offLabel: null, seenAt: health.get('conn-sheets').at });
  });

  it('marks Google Sheets write-back failed, not off, when the key is used but fails', async () => {
    const health = new HealthLog();
    await runBit({ ...base(health), googleToken: async () => { throw new Error('Google would not let the bot sign in.'); }, sheetsInUse: () => true });
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: false, detail: 'Google would not let the bot sign in.', offLabel: null, seenAt: health.get('conn-sheets').at });
  });

  it('finishes the test even when Aeroconomy, FsHub or the live feed throws', async () => {
    const health = new HealthLog();
    await runBit({
      ...base(health),
      aeroconomy: { completedContracts: async () => { throw new Error('Aeroconomy is down.'); } },
      fshub: { account: async () => { throw new Error('FsHub is down.'); } },
      liveFeed: { onlinePilotIds: async () => { throw new Error('The live feed is down.'); } },
    });
    assert.equal(health.bitInProgress(), false);
  });

  it('stays "running" for its own minimum floor even once every connection already has an answer, but marks each the moment it is known', async () => {
    const health = new HealthLog();
    let openFloor!: () => void;
    const floor = new Promise<void>((r) => (openFloor = r));
    const run = runBit({ ...base(health), wait: () => floor });
    await Promise.resolve(); // let the (already-resolved) connection checks settle
    assert.equal(health.get('conn-aeroconomy').at, null, 'the real client marks this one itself, through onResult, not runBit');
    assert.deepEqual(health.get('conn-fshub'), { at: health.get('conn-fshub').at, ok: null, detail: 'No FsHub token is saved.', offLabel: 'NOT CONFIGURED', seenAt: health.get('conn-fshub').at }, 'off at once: never waits on the floor');
    assert.equal(health.bitInProgress(), true, 'still "running": the floor has not opened yet');
    openFloor();
    await run;
    assert.equal(health.bitInProgress(), false);
  });
});

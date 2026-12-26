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
    assert.deepEqual(health.get('conn-fshub'), { at: health.get('conn-fshub').at, ok: null, detail: 'No FsHub token is saved.', offLabel: 'NOT CONFIGURED' });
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
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: null, detail: 'No Google key is saved.', offLabel: 'NOT CONFIGURED' });
  });

  it('marks Google Sheets write-back off (not not-configured) when a key is saved but no panel actually uses it', async () => {
    const health = new HealthLog();
    let tokenCalled = false;
    await runBit({ ...base(health), googleToken: async () => ((tokenCalled = true), 'token'), sheetsInUse: () => false });
    assert.equal(tokenCalled, false, 'the key is never tried when nothing would use it');
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: null, detail: 'No panel has a sheet linked with write-back switched on.', offLabel: 'OFF' });
  });

  it('tries the Google key when a panel actually uses write-back, and marks it by the result', async () => {
    const health = new HealthLog();
    await runBit({ ...base(health), googleToken: async () => 'token', sheetsInUse: () => true });
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: true, detail: null, offLabel: null });
  });

  it('marks Google Sheets write-back failed, not off, when the key is used but fails', async () => {
    const health = new HealthLog();
    await runBit({ ...base(health), googleToken: async () => { throw new Error('Google would not let the bot sign in.'); }, sheetsInUse: () => true });
    assert.deepEqual(health.get('conn-sheets'), { at: health.get('conn-sheets').at, ok: false, detail: 'Google would not let the bot sign in.', offLabel: null });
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
});

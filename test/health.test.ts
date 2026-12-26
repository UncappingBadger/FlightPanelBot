import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HealthLog } from '../src/services/health.js';

describe('the health log (the Status tab)', () => {
  it('reads an id that was never marked as never looked at, not off and not failed', () => {
    const health = new HealthLog();
    assert.deepEqual(health.get('conn-aeroconomy'), { at: null, ok: null, detail: null, offLabel: null });
    assert.deepEqual(health.all(), {});
  });

  it('marks a success with no detail, even if one is given', () => {
    const health = new HealthLog(() => 1_000);
    health.mark('sources', true, 'ignored on success');
    assert.deepEqual(health.get('sources'), { at: 1_000, ok: true, detail: null, offLabel: null });
  });

  it('marks a failure with its detail', () => {
    const health = new HealthLog(() => 1_000);
    health.mark('sources', false, 'Could not reach the sheet.');
    assert.deepEqual(health.get('sources'), { at: 1_000, ok: false, detail: 'Could not reach the sheet.', offLabel: null });
  });

  it('marks something off with the word to show and why, not as a failure', () => {
    const health = new HealthLog(() => 1_000);
    health.off('conn-fshub', 'NOT CONFIGURED', 'No FsHub token is saved.');
    assert.deepEqual(health.get('conn-fshub'), { at: 1_000, ok: null, detail: 'No FsHub token is saved.', offLabel: 'NOT CONFIGURED' });
  });

  it('a later mark or off replaces the one before it', () => {
    const health = new HealthLog(() => 1_000);
    health.off('conn-sheets', 'NOT CONFIGURED', 'No Google key is saved.');
    health.mark('conn-sheets', true);
    assert.deepEqual(health.get('conn-sheets'), { at: 1_000, ok: true, detail: null, offLabel: null });
  });

  it('all() lists only what was marked or turned off, by id', () => {
    const health = new HealthLog(() => 1_000);
    health.mark('sources', true);
    health.off('doris', 'NOT CONFIGURED', 'No channel is chosen for Doris.');
    assert.deepEqual(health.all(), {
      sources: { at: 1_000, ok: true, detail: null, offLabel: null },
      doris: { at: 1_000, ok: null, detail: 'No channel is chosen for Doris.', offLabel: 'NOT CONFIGURED' },
    });
  });

  it('says the start-up test is in progress until it is marked finished, and stays finished after that', () => {
    const health = new HealthLog();
    assert.equal(health.bitInProgress(), true);
    health.mark('conn-aeroconomy', true);
    assert.equal(health.bitInProgress(), true, 'marking a single connection does not finish the test by itself');
    health.bitFinished();
    assert.equal(health.bitInProgress(), false);
    health.mark('conn-aeroconomy', false, 'now failing');
    assert.equal(health.bitInProgress(), false, 'a later failure does not restart the test');
  });
});

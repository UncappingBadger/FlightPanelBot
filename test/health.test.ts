import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HealthLog } from '../src/services/health.js';

describe('the health log (the Status tab)', () => {
  it('reads an id that was never marked as never looked at, not off and not failed', () => {
    const health = new HealthLog();
    assert.deepEqual(health.get('conn-aeroconomy'), { at: null, ok: null, detail: null, offLabel: null, seenAt: null });
    assert.deepEqual(health.all(), {});
  });

  it('marks a success with no detail, even if one is given', () => {
    const health = new HealthLog(() => 1_000);
    health.mark('sources', true, 'ignored on success');
    assert.deepEqual(health.get('sources'), { at: 1_000, ok: true, detail: null, offLabel: null, seenAt: 1_000 });
  });

  it('marks a failure with its detail', () => {
    const health = new HealthLog(() => 1_000);
    health.mark('sources', false, 'Could not reach the sheet.');
    assert.deepEqual(health.get('sources'), { at: 1_000, ok: false, detail: 'Could not reach the sheet.', offLabel: null, seenAt: 1_000 });
  });

  it('marks something off with the word to show and why, not as a failure', () => {
    const health = new HealthLog(() => 1_000);
    health.off('conn-fshub', 'NOT CONFIGURED', 'No FsHub token is saved.');
    assert.deepEqual(health.get('conn-fshub'), { at: 1_000, ok: null, detail: 'No FsHub token is saved.', offLabel: 'NOT CONFIGURED', seenAt: 1_000 });
  });

  it('a later mark or off replaces the one before it', () => {
    const health = new HealthLog(() => 1_000);
    health.off('conn-sheets', 'NOT CONFIGURED', 'No Google key is saved.');
    health.mark('conn-sheets', true);
    assert.deepEqual(health.get('conn-sheets'), { at: 1_000, ok: true, detail: null, offLabel: null, seenAt: 1_000 });
  });

  it('all() lists only what was marked or turned off, by id', () => {
    const health = new HealthLog(() => 1_000);
    health.mark('sources', true);
    health.off('doris', 'NOT CONFIGURED', 'No channel is chosen for Doris.');
    assert.deepEqual(health.all(), {
      sources: { at: 1_000, ok: true, detail: null, offLabel: null, seenAt: 1_000 },
      doris: { at: 1_000, ok: null, detail: 'No channel is chosen for Doris.', offLabel: 'NOT CONFIGURED', seenAt: 1_000 },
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

  describe('seen(): the scheduler reached a check, but it had nothing due', () => {
    it('moves seenAt alone, leaving an id never marked before still unmarked in every other way', () => {
      const health = new HealthLog(() => 1_000);
      health.seen('monitors');
      assert.deepEqual(health.get('monitors'), { at: null, ok: null, detail: null, offLabel: null, seenAt: 1_000 });
    });

    it('leaves a past success or failure exactly as it was, moving only seenAt', () => {
      let now = 1_000;
      const health = new HealthLog(() => now);
      health.mark('reminders', false, 'the sheet is down');
      now = 2_000;
      health.seen('reminders');
      assert.deepEqual(health.get('reminders'), { at: 1_000, ok: false, detail: 'the sheet is down', offLabel: null, seenAt: 2_000 }, 'still failed, as of the last real attempt, but seen again just now');
    });

    it('leaves a past off marking exactly as it was, moving only seenAt', () => {
      let now = 1_000;
      const health = new HealthLog(() => now);
      health.off('doris', 'NOT AVAILABLE', "Doris's channel is not one this bot is in.");
      now = 2_000;
      health.seen('doris');
      assert.deepEqual(health.get('doris'), { at: 1_000, ok: null, detail: "Doris's channel is not one this bot is in.", offLabel: 'NOT AVAILABLE', seenAt: 2_000 }, 'still off: a pass finding nothing due cannot turn a feature this install does not have back on');
    });
  });
});

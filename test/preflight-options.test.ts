/** The server owner's own on/off switches for the Preflight checks and the flight-monitoring advisory, on the settings page. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { BotHandle } from '../src/bot.js';
import { renderPage } from '../src/host/page.js';
import { hostPaths, type HostPaths } from '../src/host/paths.js';
import { loadSettings, saveSettings } from '../src/host/settings.js';
import { Supervisor } from '../src/host/supervisor.js';
import { UpdateChecker } from '../src/host/updates.js';
import { startWebServer, type WebServer } from '../src/host/web.js';
import { silentLogger } from '../src/util/log.js';

const BOT_ID = '1234567890123456789';
const TOKEN = `${Buffer.from(BOT_ID).toString('base64')}.Gabc12.${'x'.repeat(27)}`;

describe('the Preflight checks and the flight-monitoring advisory: on/off switches', () => {
  let dir: string;
  let paths: HostPaths;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fpb-preflight-opts-'));
    paths = hostPaths(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { discordToken: TOKEN, checkForUpdates: true, logLevel: 'info' as const, fshubAccessToken: '' };

  it('is on unless switched off, and only the off is written down', () => {
    saveSettings(paths, settings);
    const raw = readFileSync(paths.settings, 'utf8');
    for (const word of ['preflightRadar', 'preflightLocked', 'preflightManifest', 'flightAdvisory']) assert.ok(!raw.includes(word), word);
    assert.equal(loadSettings(paths).preflightRadar, undefined);
    assert.equal(loadSettings(paths).preflightLocked, undefined);
    assert.equal(loadSettings(paths).preflightManifest, undefined);
    assert.equal(loadSettings(paths).flightAdvisory, undefined);
    saveSettings(paths, { ...settings, preflightRadar: false, preflightLocked: false, preflightManifest: false, flightAdvisory: false });
    assert.equal(loadSettings(paths).preflightRadar, false);
    assert.equal(loadSettings(paths).preflightLocked, false);
    assert.equal(loadSettings(paths).preflightManifest, false);
    assert.equal(loadSettings(paths).flightAdvisory, false);
  });

  it('is asked of the running bot each time, so a flip needs no restart', async () => {
    saveSettings(paths, settings);
    const asked: Record<string, (() => boolean) | undefined> = {};
    const supervisor = new Supervisor({
      paths,
      log: silentLogger,
      version: '1',
      onState: () => {},
      startBot: async (_c, opts) => {
        asked.radar = opts.preflightRadarOn;
        asked.locked = opts.preflightLockedOn;
        asked.manifest = opts.preflightManifestOn;
        asked.advisory = opts.flightAdvisoryOn;
        return { userTag: 'Bot#1', userId: BOT_ID, servers: () => [], stop: async () => {} } as unknown as BotHandle;
      },
    });
    await supervisor.start();
    assert.equal(asked.radar!(), true);
    assert.equal(asked.locked!(), true);
    assert.equal(asked.manifest!(), true);
    assert.equal(asked.advisory!(), true);
    saveSettings(paths, { ...settings, preflightRadar: false, preflightLocked: false, preflightManifest: false, flightAdvisory: false });
    assert.equal(asked.radar!(), false);
    assert.equal(asked.locked!(), false);
    assert.equal(asked.manifest!(), false);
    assert.equal(asked.advisory!(), false);
    await supervisor.stop();
  });

  describe('on the settings page', () => {
    let web: WebServer;
    let supervisor: Supervisor;
    const KEY = 'secret-key-abc';
    const url = (path: string) => `http://127.0.0.1:${web.port}${path}?k=${KEY}`;
    const post = (path: string, body: unknown) => fetch(url(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    beforeEach(async () => {
      saveSettings(paths, settings);
      supervisor = new Supervisor({ paths, log: silentLogger, version: '1', onState: () => {}, startBot: async () => ({}) as unknown as BotHandle });
      const noGitHub = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
      const updates = new UpdateChecker({ version: '1', statePath: paths.updateState, autoEnabled: () => false, fetchFn: noGitHub, repo: 'o/r' });
      web = await startWebServer({ supervisor, updates, paths, log: silentLogger, version: '1', key: KEY, tail: () => [], onQuit: () => {}, fetchFn: noGitHub });
    });
    afterEach(async () => {
      await web.close();
    });

    it('shows all three preflight checks on by default, in /api/state, and switches each independently', async () => {
      const state = (await (await fetch(url('/api/state'))).json()) as { preflight: unknown };
      assert.deepEqual(state.preflight, { radar: true, locked: true, manifest: true });

      assert.deepEqual(await (await post('/api/preflight', { radar: false })).json(), { radar: false, locked: true, manifest: true });
      assert.equal(loadSettings(paths).preflightRadar, false);
      assert.equal(loadSettings(paths).preflightLocked, undefined);

      assert.deepEqual(await (await post('/api/preflight', { locked: false, manifest: false })).json(), { radar: false, locked: false, manifest: false });

      assert.deepEqual(await (await post('/api/preflight', { radar: true, locked: true, manifest: true })).json(), { radar: true, locked: true, manifest: true });
      assert.equal(loadSettings(paths).preflightRadar, undefined);

      assert.equal((await post('/api/preflight', { radar: 'nope' })).status, 400);
      assert.equal((await fetch(`http://127.0.0.1:${web.port}/api/preflight`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    });

    it('shows the flight advisory on by default, in /api/state, and switches it', async () => {
      const state = (await (await fetch(url('/api/state'))).json()) as { flightAdvisory: unknown };
      assert.equal(state.flightAdvisory, true);
      assert.deepEqual(await (await post('/api/flight-advisory', { enabled: false })).json(), { on: false });
      assert.equal(loadSettings(paths).flightAdvisory, false);
      assert.deepEqual(await (await post('/api/flight-advisory', { enabled: true })).json(), { on: true });
      assert.equal(loadSettings(paths).flightAdvisory, undefined);
      assert.equal((await post('/api/flight-advisory', { enabled: 'nope' })).status, 400);
    });

    it('has its own tab and switches, and a flight-monitoring tab, in a page whose script still reads', () => {
      const html = renderPage('1.0.0');
      for (const id of ['preflight-radar-on', 'preflight-locked-on', 'preflight-manifest-on', 'preflight-msg']) assert.ok(html.includes(`id="${id}"`), id);
      for (const id of ['flight-advisory-on', 'flight-advisory-msg']) assert.ok(html.includes(`id="${id}"`), id);
      assert.ok(html.includes("['preflight', 'Preflight']"));
      assert.ok(html.includes("['flight-monitoring', 'Flight monitoring']"));
    });
  });
});

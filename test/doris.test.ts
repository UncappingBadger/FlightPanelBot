/** Doris, the flight attendant: one post a day in the channel built into the program, with a switch for the server owner. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Client } from 'discord.js';
import type { BotHandle } from '../src/bot.js';
import { loadConfig } from '../src/config.js';
import { Notifier } from '../src/discord/notifier.js';
import type { PanelService } from '../src/discord/panel.js';
import { renderPage } from '../src/host/page.js';
import { hostPaths, type HostPaths } from '../src/host/paths.js';
import { loadSettings, saveSettings, toConfig } from '../src/host/settings.js';
import { Supervisor } from '../src/host/supervisor.js';
import { UpdateChecker } from '../src/host/updates.js';
import { startWebServer, type WebServer } from '../src/host/web.js';
import { STALE_AFTER_MS } from '../src/services/dailyNote.js';
import { composeDoris, Doris, DORIS_INTRO, DORIS_LINES } from '../src/services/doris.js';
import { Scheduler } from '../src/services/scheduler.js';
import { BUILT_IN_DORIS_CHANNEL } from '../src/util/builtInNote.js';
import { silentLogger } from '../src/util/log.js';
import { HOUR, T0, makeHarness, type Harness } from './helpers.js';
import { makeDiscordHarness, settle } from './discord-helpers.js';

/* Everything below is made up. */

const MIN = 60_000;
const DAY = 24 * HOUR;
const CHANNEL = '111111111111111111';
const BOT_ID = '1234567890123456789';
const TOKEN = `${Buffer.from(BOT_ID).toString('base64')}.Gabc12.${'x'.repeat(27)}`;
/** 2026-11-11 00:00Z */
const DAY0 = T0 - 12 * HOUR;
const at = (day: number, hour: number, minute = 0) => DAY0 + day * DAY + hour * HOUR + minute * MIN;

describe("Doris's lines", () => {
  it('are enough for ten weeks and more, all different, short, and ping nobody', () => {
    assert.ok(DORIS_LINES.length >= 70, `${DORIS_LINES.length} lines`);
    assert.equal(new Set(DORIS_LINES).size, DORIS_LINES.length, 'none is there twice');
    for (const line of [...DORIS_LINES, DORIS_INTRO]) {
      assert.ok(line.length >= 25 && line.length <= 400, `${line.length}: ${line.slice(0, 40)}`);
      assert.match(line, /[.!?)'"]$/, `ends like a sentence: ${line.slice(-30)}`);
      assert.ok(!line.includes('@'), line);
    }
  });

  it('keep clear of real names, and of anything rude', () => {
    const all = [...DORIS_LINES, DORIS_INTRO].join('\n').toLowerCase();
    for (const word of ['fshub', 'damn', 'shit', 'fuck', 'bastard', 'bitch', 'crap', 'idiot', 'stupid']) assert.ok(!all.includes(word), `contains ${word}`);
    // An airline is only ever named through {airline}.
    assert.ok(!/\bair(?:ways|lines)\b/.test(all), 'no airline is named in the words themselves');
    assert.ok(!/\b[a-z]{2,3}-\d{3}\b/.test(all), 'no flight IDs of any airline');
  });

  it('are posted under her name, with the airline named where there is a place for it', () => {
    const withName = DORIS_LINES.find((l) => l.includes('{airline}'))!;
    assert.equal(composeDoris('Hello, dears.', null), '👵 **Doris, Flight Attendant**\nHello, dears.\n— Doris');
    assert.ok(composeDoris(withName, 'Test Air').includes('Test Air'));
    assert.ok(composeDoris(withName, null).includes('the airline'));
    for (const line of DORIS_LINES) assert.ok(!composeDoris(line, 'Test Air').includes('{'), line);
  });
});

describe('when Doris posts', () => {
  let h: Harness;
  let sent: Array<{ channel: string; content: string }>;
  let on: boolean;
  let reachable: boolean;
  let delivers: boolean;
  let doris: Doris;

  const build = () =>
    new Doris({
      store: h.store,
      target: { channelId: CHANNEL, fromHour: 14, toHour: 23 },
      enabled: () => on,
      reachable: () => reachable,
      send: async (channel, content) => (sent.push({ channel, content }), delivers),
      airlineName: () => 'Test Air',
      now: () => h.clock.now,
      random: () => 0.5,
    });
  const runAt = (time: number) => {
    h.clock.now = time;
    return doris.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    sent = [];
    on = true;
    reachable = true;
    delivers = true;
    doris = build();
  });
  afterEach(() => h.close());

  it('plans a time in the window first, introduces herself then, and posts once a day', async () => {
    assert.equal(await runAt(at(0, 9)), false);
    assert.equal(doris.plannedAt, at(0, 18, 30));
    assert.equal(await runAt(at(0, 18, 29)), false);
    assert.equal(await runAt(at(0, 18, 30)), true);
    assert.deepEqual(sent, [{ channel: CHANNEL, content: composeDoris(DORIS_INTRO, 'Test Air') }]);
    assert.equal(await runAt(at(0, 22)), false, 'not twice in a day');
    assert.equal(await runAt(at(1, 18, 30)), true);
    assert.equal(sent.length, 2);
    assert.ok(!sent[1]!.content.includes(DORIS_INTRO));
  });

  it('says every line once before any comes round again', async () => {
    await runAt(at(0, 9));
    for (let day = 0; day <= DORIS_LINES.length; day++) assert.equal(await runAt(at(day, 18, 30)), true, `day ${day}`);
    const said = sent.slice(1).map((s) => s.content);
    assert.equal(said.length, DORIS_LINES.length);
    assert.equal(new Set(said).size, DORIS_LINES.length);
  });

  it('says nothing while switched off, and carries on when switched on again', async () => {
    await runAt(at(0, 9));
    on = false;
    for (let day = 0; day < 3; day++) assert.equal(await runAt(at(day, 18, 30)), false);
    assert.deepEqual(sent, []);
    on = true;
    assert.equal(await runAt(at(3, 18, 30)), false, 'the old time is long past: a fresh one is planned');
    assert.equal(await runAt(doris.plannedAt!), true);
    assert.equal(sent.length, 1);
  });

  it('tries nothing, and keeps nothing, where the channel is in no server of the bot', async () => {
    reachable = false;
    for (let day = 0; day < 3; day++) assert.equal(await runAt(at(day, 18, 30)), false);
    assert.deepEqual(sent, []);
    assert.equal(h.store.getKv('doris.next'), null);
  });

  it('tries again later when a post does not go, without using the line up', async () => {
    await runAt(at(0, 9));
    await runAt(at(0, 18, 30)); // the introduction
    await runAt(at(1, 9));
    delivers = false;
    assert.equal(await runAt(at(1, 18, 30)), false);
    assert.equal(h.store.getKv('doris.bag'), null);
    assert.equal(doris.plannedAt, at(1, 19));
    delivers = true;
    assert.equal(await runAt(at(1, 19)), true);
  });

  it('does not post late at night after the bot was off through the time', async () => {
    await runAt(at(0, 9));
    assert.equal(await runAt(at(0, 18, 30) + STALE_AFTER_MS + MIN), false);
    assert.deepEqual(sent, []);
    assert.ok(doris.plannedAt! > h.clock.now);
  });

  it('is run by the scheduler, by itself too', async () => {
    const d = makeDiscordHarness(h);
    let runs = 0;
    const scheduler = new Scheduler(h.jobs, d.refresher, { doris: { run: async () => void runs++ } });
    await scheduler.tick();
    await scheduler.idle();
    assert.equal(runs, 1);
    await settle(40);
    scheduler.stop();
  });
});

describe("Doris's channel and switch", () => {
  let dir: string;
  let paths: HostPaths;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fpb-doris-'));
    paths = hostPaths(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const settings = { discordToken: TOKEN, checkForUpdates: true, logLevel: 'info' as const, fshubAccessToken: '' };

  it('is in no source file: a build given no channel has no Doris', () => {
    assert.equal(BUILT_IN_DORIS_CHANNEL, '');
    assert.equal(toConfig(paths, settings).doris, undefined);
    assert.equal(toConfig(paths, settings, '', 'not a channel').doris, undefined);
    assert.deepEqual(toConfig(paths, settings, '', CHANNEL).doris, { channelId: CHANNEL, fromHour: 14, toHour: 23 });
    assert.equal(loadConfig({ DISCORD_TOKEN: 't', DISCORD_CLIENT_ID: 'c' }).doris, undefined);
    assert.equal(loadConfig({ DISCORD_TOKEN: 't', DISCORD_CLIENT_ID: 'c', DORIS_CHANNEL_ID: CHANNEL }).doris?.channelId, CHANNEL);
  });

  it('is on unless switched off, and only the off is written down', () => {
    saveSettings(paths, settings);
    assert.ok(!readFileSync(paths.settings, 'utf8').includes('doris'));
    assert.equal(loadSettings(paths).doris, undefined);
    saveSettings(paths, { ...settings, doris: false });
    assert.equal(loadSettings(paths).doris, false);
    assert.equal(loadSettings(paths).discordToken, TOKEN);
  });

  it('is asked of the running bot each time, so the switch needs no restart', async () => {
    saveSettings(paths, settings);
    let asked: (() => boolean) | undefined;
    const supervisor = new Supervisor({
      paths,
      log: silentLogger,
      version: '1',
      onState: () => {},
      startBot: async (_c, opts) => {
        asked = opts.dorisOn;
        return { userTag: 'Bot#1', userId: BOT_ID, servers: () => [], stop: async () => {}, dorisChannel: () => ({ name: 'crew-room', canPost: true }) } as unknown as BotHandle;
      },
    });
    assert.equal(supervisor.doris(), null, 'nothing to show before the bot runs');
    await supervisor.start();
    assert.deepEqual(supervisor.doris(), { name: 'crew-room', canPost: true });
    assert.equal(asked!(), true);
    saveSettings(paths, { ...settings, doris: false });
    assert.equal(asked!(), false);
    await supervisor.stop();
  });

  describe('on the settings page', () => {
    let web: WebServer;
    let supervisor: Supervisor;
    const KEY = 'secret-key-abc';
    const url = (path: string) => `http://127.0.0.1:${web.port}${path}?k=${KEY}`;
    const post = (body: unknown) => fetch(url('/api/doris'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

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

    it('is switched off and on, with the key only', async () => {
      assert.deepEqual(await (await fetch(url('/api/doris'))).json(), { on: true, channel: null });
      assert.deepEqual(await (await post({ enabled: false })).json(), { on: false, channel: null });
      assert.equal(loadSettings(paths).doris, false);
      assert.deepEqual(await (await post({ enabled: true })).json(), { on: true, channel: null });
      assert.equal(loadSettings(paths).doris, undefined);
      assert.equal((await post({ enabled: 'no' })).status, 400);
      assert.equal((await fetch(`http://127.0.0.1:${web.port}/api/doris`)).status, 403);
    });

    it('has her tab and switch, in a page whose script still reads', () => {
      const html = renderPage('1.0.0');
      for (const id of ['doris-on', 'doris-state', 'doris-msg']) assert.ok(html.includes(`id="${id}"`), id);
      assert.ok(html.includes("['doris', 'Doris']"));
      const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
      assert.doesNotThrow(() => new Function(script));
    });
  });
});

describe('posting in her channel', () => {
  const perms = (has: boolean) => ({ has: () => has });
  const channel = (over: Record<string, unknown> = {}) => ({
    name: 'crew-room',
    guildId: 'g1',
    isDMBased: () => false,
    isSendable: () => true,
    guild: { members: { me: { id: BOT_ID } } },
    permissionsFor: () => perms(true),
    ...over,
  });
  const notifierWith = (found: unknown, fetched: unknown = found) =>
    new Notifier({ channels: { cache: new Map(found ? [[CHANNEL, found]] : []), fetch: async () => fetched } } as unknown as Client, {} as PanelService, silentLogger);

  it('knows the channel, and whether the bot may write there', () => {
    assert.equal(notifierWith(null).channelState(CHANNEL), null);
    assert.deepEqual(notifierWith(channel()).channelState(CHANNEL), { name: 'crew-room', guildId: 'g1', canPost: true });
    assert.equal(notifierWith(channel({ permissionsFor: () => perms(false) })).channelState(CHANNEL)?.canPost, false);
  });

  it('posts with pings switched off, and says when it could not', async () => {
    const posted: Array<{ content: string; allowedMentions: { parse?: string[] } }> = [];
    const c = channel({ send: async (m: (typeof posted)[number]) => void posted.push(m) });
    assert.equal(await notifierWith(c).post(CHANNEL, 'Hello, dears.'), true);
    assert.equal(posted[0]!.content, 'Hello, dears.');
    assert.deepEqual(posted[0]!.allowedMentions.parse, []);
    assert.equal(await notifierWith(c, null).post(CHANNEL, 'x'), false);
    assert.equal(
      await notifierWith(
        channel({
          send: async () => {
            throw new Error('Missing Permissions');
          },
        }),
      ).post(CHANNEL, 'x'),
      false,
    );
  });
});

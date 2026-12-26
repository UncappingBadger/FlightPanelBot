/** The "Fleet Update" section of the host's settings page: what it shows for an airline, and what it will save. Everything here is made up. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Guild } from 'discord.js';
import { FleetConsole, type FleetSave } from '../src/discord/fleetConsole.js';
import type { Panel } from '../src/db/store.js';
import { FLEET_SECTIONS, savedFleetSettings } from '../src/services/fleetSettings.js';
import { GUILD, makeHarness, type Harness } from './helpers.js';

const NEWS = '700000000000000101';
const MGMT = '700000000000000102';
const VOICE = '700000000000000103';
const GONE = '700000000000000104';
const ALL = FLEET_SECTIONS.map((s) => s.id);

let h: Harness;
let problems: Map<string, string>;
let changed: number[];
let console_: FleetConsole;

const guild = () =>
  ({
    id: GUILD,
    name: 'Test Server',
    channels: {
      cache: new Map([
        [MGMT, { id: MGMT, name: 'management', type: 0, rawPosition: 1 }],
        [NEWS, { id: NEWS, name: 'news', type: 5, rawPosition: 0 }],
        [VOICE, { id: VOICE, name: 'lounge', type: 2, rawPosition: 2 }],
      ]),
    },
  }) as unknown as Guild;

beforeEach(async () => {
  h = await makeHarness();
  problems = new Map();
  changed = [];
  console_ = new FleetConsole({
    store: h.store,
    guild: async (id) => (id === GUILD ? guild() : null),
    problem: (id) => problems.get(id) ?? null,
    changed: (panelId) => void changed.push(panelId),
  });
});
afterEach(async () => {
  await h.close();
});

const save = (over: Partial<FleetSave> = {}) => console_.save({ panel: h.panel.id, channelId: null, shown: ALL, ...over });

describe('what the settings page shows for an airline', () => {
  it('shows the text channels in order, no channel chosen yet, and every part shown by default', async () => {
    const view = await console_.view(h.panel.id);
    assert.deepEqual([view.airline, view.server], ['Test Air', 'Test Server']);
    assert.deepEqual(view.channels, [{ id: NEWS, name: 'news' }, { id: MGMT, name: 'management' }], 'no voice channel');
    assert.equal(view.channelId, null);
    assert.deepEqual(view.sections.map((s) => [s.label, s.shown]), [
      ['Aircraft under maintenance', true],
      ['Aircraft that cannot be flown', true],
      ['Aircraft with a systems failure', true],
    ]);
    assert.equal(view.status, 'Nothing is posted yet. Choose a channel and press Save.');
  });

  it('says so when a channel cannot be posted in, or has been deleted', async () => {
    await save({ channelId: MGMT });
    problems.set(MGMT, 'the bot needs Embed Links in #management');
    assert.equal((await console_.view(h.panel.id)).status, 'Posted to #management, redrawn every hour. ⚠️ The bot needs Embed Links in #management.');
    h.store.setKv(`fleet.settings.${h.panel.id}`, JSON.stringify({ channelId: GONE, shown: ALL }));
    assert.match((await console_.view(h.panel.id)).status, /Posted to #a deleted channel,/);
  });

  it('refuses an airline or a server that is not there', async () => {
    await assert.rejects(console_.view(999), /not set up any more/);
    const other = h.store.createPanel({ guildId: 'another-server', name: 'Other Air', abbr: 'OTH', prefix: 'OTH', channelId: '700000000000000002', now: Date.now() }) as Panel;
    await assert.rejects(console_.view(other.id), /not in that server/);
  });
});

describe('saving the choices', () => {
  it('keeps the channel and what is shown, and has the update looked at again', async () => {
    const done = await save({ channelId: MGMT, shown: ['maintenance', 'flyable'] });
    assert.deepEqual(savedFleetSettings(h.store, h.panel.id), { channelId: MGMT, shown: new Set(['maintenance', 'flyable']) });
    assert.deepEqual(changed, [h.panel.id]);
    assert.deepEqual(done.warnings, []);
    assert.equal(done.view.status, 'Posted to #management, redrawn every hour.');
  });

  it('refuses a channel that is not in the server, or cannot take a post', async () => {
    await assert.rejects(save({ channelId: VOICE }), /Choose a channel\./);
    await assert.rejects(save({ channelId: GONE }), /Choose a channel\./);
    problems.set(MGMT, 'the bot needs Embed Links in #management');
    await assert.rejects(save({ channelId: MGMT }), /The bot needs Embed Links in #management\./);
    assert.equal(savedFleetSettings(h.store, h.panel.id), null, 'a refused save changes nothing');
    assert.deepEqual(changed, []);
  });

  it('warns when a channel is chosen but every box is unticked', async () => {
    const done = await save({ channelId: MGMT, shown: [] });
    assert.deepEqual(done.warnings, ['Every box is unticked, so nothing will be posted.']);
    assert.equal(done.view.status, 'As saved, nothing is shown, so nothing is posted.');
  });

  it('ignores an id that is not one of the sections', async () => {
    const done = await save({ channelId: MGMT, shown: ['maintenance', 'not-a-real-one'] });
    assert.deepEqual(savedFleetSettings(h.store, h.panel.id)?.shown, new Set(['maintenance']));
    assert.deepEqual(done.warnings, []);
  });
});

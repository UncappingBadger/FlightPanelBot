/** The "Operations Update" section of the host's settings page: what it shows for an airline, and what it will save. Everything here is made up. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Guild } from 'discord.js';
import { OpsConsole, type OpsSave } from '../src/discord/opsConsole.js';
import type { Panel } from '../src/db/store.js';
import { DEFAULT_PLACES, savedOpsSettings, type OpsPlaces } from '../src/services/operationsSettings.js';
import { GUILD, makeHarness, type Harness } from './helpers.js';

const NEWS = '700000000000000101';
const MGMT = '700000000000000102';
const VOICE = '700000000000000103';
const GONE = '700000000000000104';
const ALL = (place: 'main' | 'managers' | 'both' | 'off'): OpsPlaces => Object.fromEntries(Object.keys(DEFAULT_PLACES).map((k) => [k, place])) as OpsPlaces;

let h: Harness;
let builtIn: { channelId: string; guildId: string } | null;
let managers: string[];
let problems: Map<string, string>;
let changed: number[];
let console_: OpsConsole;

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
  builtIn = { channelId: NEWS, guildId: GUILD };
  managers = [MGMT];
  problems = new Map();
  changed = [];
  console_ = new OpsConsole({
    store: h.store,
    guild: async (id) => (id === GUILD ? guild() : null),
    builtIn: () => builtIn,
    managers: () => managers,
    problem: (id) => problems.get(id) ?? null,
    changed: (panelId) => void changed.push(panelId),
  });
});
afterEach(async () => {
  await h.close();
});

const save = (over: Partial<OpsSave> = {}) => console_.save({ panel: h.panel.id, mainChannelId: null, managersChannelId: null, places: { ...DEFAULT_PLACES }, ...over });

describe('what the settings page shows for an airline', () => {
  it('shows the text channels in order, the choices that need no choosing, every part and where it goes, and what happens now', async () => {
    const view = await console_.view(h.panel.id);
    assert.deepEqual([view.airline, view.server], ['Test Air', 'Test Server']);
    assert.deepEqual(view.channels, [{ id: NEWS, name: 'news' }, { id: MGMT, name: 'management' }], 'no voice channel');
    assert.deepEqual([view.builtIn, view.automatic, view.mainChannelId, view.managersChannelId], [{ id: NEWS, name: 'news' }, [{ id: MGMT, name: 'management' }], null, null]);
    assert.deepEqual(view.sections.map((s) => [s.label, s.place]), [
      ['Airline profit', 'main'],
      ['Flights completed', 'main'],
      ['Cancelled flights and why', 'main'],
      ['Aircraft from cancelled flights', 'main'],
      ['Profit by aircraft', 'managers'],
      ['Customer service', 'main'],
      ['Government subsidy', 'main'],
    ]);
    assert.equal(view.status, 'The main report goes to #news. The managers’ report goes to #management and is deleted 24 hours after it is posted.');
  });

  it('says nothing is posted in a server without the built-in channel until channels are chosen', async () => {
    builtIn = { channelId: NEWS, guildId: 'another-server' };
    const view = await console_.view(h.panel.id);
    assert.equal(view.builtIn, null);
    assert.equal(view.status, 'Nothing is posted yet. Choose the channels and press Save.');
  });

  it('says so when a channel cannot be posted in, or has been deleted', async () => {
    await save({ mainChannelId: MGMT, places: ALL('main') });
    problems.set(MGMT, 'the bot needs Embed Links in #management');
    assert.equal((await console_.view(h.panel.id)).status, 'The main report goes to #management. There is no managers’ report. ⚠️ The bot needs Embed Links in #management.');
    h.store.setKv(`ops.settings.${h.panel.id}`, JSON.stringify({ mainChannelId: GONE, managersChannelId: null, places: ALL('main') }));
    assert.match((await console_.view(h.panel.id)).status, /goes to #a deleted channel\./);
  });

  it('refuses an airline or a server that is not there', async () => {
    await assert.rejects(console_.view(999), /not set up any more/);
    const other = h.store.createPanel({ guildId: 'another-server', name: 'Other Air', abbr: 'OTH', prefix: 'OTH', channelId: '700000000000000002', now: Date.now() }) as Panel;
    await assert.rejects(console_.view(other.id), /not in that server/);
  });
});

describe('saving the choices', () => {
  it('keeps the channels and where each part goes, and has the update looked at again', async () => {
    const places = { ...DEFAULT_PLACES, profit: 'managers' as const, subsidy: 'both' as const };
    const done = await save({ mainChannelId: MGMT, managersChannelId: NEWS, places });
    assert.deepEqual(savedOpsSettings(h.store, h.panel.id), { mainChannelId: MGMT, managersChannelId: NEWS, places });
    assert.deepEqual(changed, [h.panel.id]);
    assert.deepEqual(done.warnings, []);
    assert.equal(done.view.status, 'The main report goes to #management. The managers’ report goes to #news and is deleted 24 hours after it is posted.');
  });

  it('refuses a channel that is not in the server or cannot take a post, a part with no place, and a report with no channel', async () => {
    await assert.rejects(save({ mainChannelId: VOICE }), /Choose a channel\./);
    await assert.rejects(save({ managersChannelId: GONE }), /Choose a channel\./);
    await assert.rejects(save({ places: { ...DEFAULT_PLACES, profit: 'everywhere' } }), /Choose where Airline profit goes/);
    await assert.rejects(save({ places: { profit: 'main' } }), /Choose where Flights completed goes/);
    builtIn = null;
    await assert.rejects(save(), /Choose a channel for the main report/);
    builtIn = { channelId: NEWS, guildId: GUILD };
    managers = [];
    await assert.rejects(save(), /no role has Add profit and pay to the sheet/);
    managers = [MGMT];
    problems.set(MGMT, 'the bot needs Embed Links in #management');
    await assert.rejects(save(), /The bot needs Embed Links in #management\./);
    assert.equal(savedOpsSettings(h.store, h.panel.id), null, 'a refused save changes nothing');
    assert.deepEqual(changed, []);
  });

  it('asks no channel of a report with nothing in it', async () => {
    builtIn = null;
    managers = [];
    await save({ mainChannelId: MGMT, places: ALL('main') });
    await save({ managersChannelId: MGMT, places: ALL('managers') });
    const done = await save({ places: ALL('off') });
    assert.deepEqual(done.warnings, ['Every part is set to Not shown, so nothing will be posted.']);
    assert.equal(done.view.status, 'As saved, nothing is posted.');
  });

  it('warns when both reports go to the same channel', async () => {
    const done = await save({ mainChannelId: MGMT });
    assert.deepEqual(done.warnings, ['Both reports go to the same channel, so whoever can read it sees both.']);
  });
});

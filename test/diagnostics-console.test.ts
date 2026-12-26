/** The settings page's "Send diagnostics" button: the snapshot it builds and when it will, and will not, send it. Everything here is made up. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Guild } from 'discord.js';
import type { ManagerMenus } from '../src/discord/manager/menu.js';
import { RoleConsole } from '../src/discord/roleConsole.js';
import { OpsConsole } from '../src/discord/opsConsole.js';
import { DiagnosticsConsole } from '../src/discord/diagnosticsConsole.js';
import { GUILD, makeHarness, T0, type Harness } from './helpers.js';

const ROLE = '555000000000000009';
const NEWS = '700000000000000201';
const MGMT = '700000000000000202';
const OTHER_GUILD = '900000000000000099';

const guild = () =>
  ({
    id: GUILD,
    name: 'Test Server',
    roles: { cache: new Map([[GUILD, { id: GUILD, name: '@everyone', position: 0, managed: false }], [ROLE, { id: ROLE, name: 'Dispatcher', position: 1, managed: false }]]) },
    channels: {
      cache: new Map([
        [NEWS, { id: NEWS, name: 'news', type: 0, rawPosition: 0 }],
        [MGMT, { id: MGMT, name: 'management', type: 0, rawPosition: 1 }],
      ]),
    },
  }) as unknown as Guild;

const RECIPIENT = '400000000000000001';

let h: Harness;
let roleConsole: RoleConsole;
let opsConsole: OpsConsole;
let sent: Array<{ discordId: string; content: string; file: { name: string; data: Buffer } }>;
let reachable: boolean;
let dmOk: boolean;
let console_: DiagnosticsConsole;

/** A fresh console wired to the test's fakes, so a test can give its own recipient (most use `RECIPIENT`). */
const makeConsole = (recipient = RECIPIENT) =>
  new DiagnosticsConsole({
    store: h.store,
    roles: roleConsole,
    operations: opsConsole,
    guild: async (id) => (id === GUILD ? guild() : null),
    recipient,
    reachable: async () => reachable,
    dmFile: async (discordId, content, file) => {
      sent.push({ discordId, content, file });
      return dmOk;
    },
    now: () => T0,
  });

beforeEach(async () => {
  h = await makeHarness();
  roleConsole = new RoleConsole({ store: h.store, menus: {} as unknown as ManagerMenus, guild: async (id) => (id === GUILD ? guild() : null), now: () => T0 });
  opsConsole = new OpsConsole({ store: h.store, guild: async (id) => (id === GUILD ? guild() : null), builtIn: () => null, managers: () => [], problem: () => null, changed: () => {} });
  sent = [];
  reachable = true;
  dmOk = true;
  console_ = makeConsole();
});
afterEach(async () => {
  await h.close();
});

describe('the settings snapshot', () => {
  it('names the server, the airline and its settings, with no password, token or key', async () => {
    const text = await console_.settingsText(GUILD);
    assert.match(text, /## Test Server \(900000000000000001\)/);
    assert.match(text, /Test Air \(TST\)/);
    assert.match(text, /Pay: 15% of profit, minimum \$2000/);
    assert.match(text, /Flights from: an uploaded file/);
    assert.doesNotMatch(text.toLowerCase(), /token|password|service account|api key/);
  });

  it('includes "Who can do what" and each airline\u2019s Operations Update', async () => {
    h.store.saveRoleAccess({ guildId: GUILD, roleId: ROLE, channelId: NEWS, panelIds: [h.panel.id], tasks: ['pay', 'reports'], now: T0 });
    const text = await console_.settingsText(GUILD);
    assert.match(text, /## Who can do what/);
    assert.match(text, /@Dispatcher: channel news; airlines 1; tasks pay, reports/);
    assert.match(text, /## Operations Update — Test Air/);
    assert.match(text, /Nothing is posted yet\. Choose the channels and press Save\./);
  });

  it('refuses a server the bot is not in', async () => {
    await assert.rejects(console_.settingsText(OTHER_GUILD), /not in that server/);
  });
});

describe('sending it', () => {
  it('refuses before sending anything when this build has nobody built in', async () => {
    const result = await makeConsole('').send(GUILD, '');
    assert.deepEqual(result, { ok: false, message: 'This copy of the program has no diagnostics contact built in.' });
    assert.deepEqual(sent, []);
  });

  it('refuses before sending anything when the account cannot be reached', async () => {
    reachable = false;
    const result = await console_.send(GUILD, '');
    assert.equal(result.ok, false);
    assert.match(result.message, /doesn't currently share a server/);
    assert.deepEqual(sent, []);
  });

  it('DMs the built-in account a text file with the settings and the given log tail, and says so', async () => {
    const result = await console_.send(GUILD, 'a made-up log line');
    assert.deepEqual(result, { ok: true, message: 'Sent.' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.discordId, RECIPIENT);
    assert.match(sent[0]!.file.name, /^diagnostics-.*\.txt$/);
    const text = sent[0]!.file.data.toString('utf8');
    assert.match(text, /Test Air \(TST\)/);
    assert.match(text, /## Log \(last 24 hours\)/);
    assert.match(text, /a made-up log line/);
  });

  it('says so, without pretending it was sent, when Discord would not take the message', async () => {
    dmOk = false;
    const result = await console_.send(GUILD, '');
    assert.deepEqual(result, { ok: false, message: "Couldn't send it. Try again in a moment." });
  });

  it('says there is nothing logged when the tail is empty', async () => {
    await console_.send(GUILD, '');
    const text = sent[0]!.file.data.toString('utf8');
    assert.match(text, /\(nothing logged in the last 24 hours\)/);
  });
});

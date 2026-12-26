import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AeroAircraft } from '../src/aeroconomy/account.js';
import { messageText, makeDiscordHarness, type DiscordHarness } from './discord-helpers.js';
import { GUILD, HOUR, makeHarness, type Harness } from './helpers.js';
import { composeFleetUpdate, FleetUpdate, hasFleetContent } from '../src/services/fleetUpdate.js';
import { saveFleetSettings } from '../src/services/fleetSettings.js';
import { HourlySlot } from '../src/services/hourlySlot.js';
import { silentLogger, type Logger } from '../src/util/log.js';

/* Everything here is made up: the airline, its aircraft and tail numbers, and the channel. */

const MGMT = '700000000000000201';
const NEWS = '700000000000000202';
const plane = (over: Partial<AeroAircraft> = {}): AeroAircraft => ({ serial: 151, registration: 'G-TSTA', type: 'B738', ownerType: 'airline', ownerAirlineId: 4242, businessId: 77, ...over });

describe('composing the Fleet Update', () => {
  it('lists an aircraft under maintenance, with when the lock lifts if that could be made out', () => {
    const m = composeFleetUpdate('Test Air', [plane({ underMaintenance: true, maintenanceUntil: Date.parse('2026-12-26T14:32:00Z') })], new Set(['maintenance']), Date.parse('2026-12-26T14:00:00Z'));
    assert.equal(m.title, 'Fleet Update');
    assert.equal(m.fields.length, 1);
    assert.match(m.fields[0]!.value, /🔧 \*\*G-TSTA\*\* \(B738\): until ~26 Dec 14:32 UTC/);
  });

  it('leaves out the time once it has passed, and says None when nothing matches', () => {
    const now = Date.parse('2026-12-26T15:00:00Z');
    const m = composeFleetUpdate('Test Air', [plane({ underMaintenance: true, maintenanceUntil: Date.parse('2026-12-26T14:32:00Z') })], new Set(['maintenance']), now);
    assert.equal(m.fields[0]!.value, '🔧 **G-TSTA** (B738)');
    const empty = composeFleetUpdate('Test Air', [plane({ underMaintenance: false })], new Set(['maintenance']), now);
    assert.equal(empty.fields[0]!.value, 'None.');
  });

  it('shows aircraft that cannot be flown, and with a systems failure, only when those sections are asked for', () => {
    const aircraft = [plane({ isFlyable: false }), plane({ serial: 152, registration: 'G-TSTB', systemsFailure: true })];
    const m = composeFleetUpdate('Test Air', aircraft, new Set(['flyable', 'systemsFailure']), 0);
    assert.deepEqual(m.fields.map((f) => f.name), ['Aircraft that cannot be flown', 'Aircraft with a systems failure']);
    assert.match(m.fields[0]!.value, /🛑 \*\*G-TSTA\*\*/);
    assert.match(m.fields[1]!.value, /⚠️ \*\*G-TSTB\*\*/);
  });

  it('has nothing to show, and nothing is posted, when no section matches anything', () => {
    const m = composeFleetUpdate('Test Air', [plane()], new Set(['maintenance', 'flyable', 'systemsFailure']), 0);
    assert.equal(hasFleetContent(m), true, 'the sections are still shown, each saying None');
    assert.equal(composeFleetUpdate('Test Air', [plane()], new Set(), 0).fields.length, 0);
    assert.equal(hasFleetContent(composeFleetUpdate('Test Air', [plane()], new Set(), 0)), false);
  });
});

describe('the hourly Fleet Update', () => {
  let h: Harness;
  let d: DiscordHarness;
  let log: Logger;
  let warnings: string[];
  let fleet: AeroAircraft[];
  let reads: number;
  let update: FleetUpdate;

  const onChannel = (id = MGMT) => d.client.channel(id).live;
  const build = () =>
    new FleetUpdate({
      store: h.store,
      fleet: async () => {
        reads++;
        return { aircraft: fleet };
      },
      post: (channelId, messageId, message) => d.notifier.postOrEditEmbed(channelId, messageId, message),
      remove: (channelId, messageId) => d.notifier.removeEmbed(channelId, messageId),
      slot: new HourlySlot(0),
      now: () => h.clock.now,
      logger: log,
    });
  const nextHour = async () => {
    h.clock.advance(HOUR);
    await update.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    d = makeDiscordHarness(h);
    h.store.updatePanel(h.panel.id, { fshubAirlineId: 4242 });
    warnings = [];
    log = { ...silentLogger, warn: (m: string) => void warnings.push(m) };
    fleet = [plane({ underMaintenance: true })];
    reads = 0;
    update = build();
  });
  afterEach(async () => h.close());

  it('reads nothing, and posts nothing, for an airline with no channel chosen', async () => {
    await update.run();
    assert.equal(reads, 0);
    assert.deepEqual(onChannel(), []);
  });

  it('posts the report once a channel is chosen, and edits the same message in place the next hour instead of posting again', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(reads, 1);
    assert.equal(d.client.channel(MGMT).sent.length, 1);
    const id = onChannel()[0]!.id;
    assert.match(messageText(onChannel()[0]!), /G-TSTA/);

    fleet = [plane({ underMaintenance: false })];
    await nextHour();
    assert.equal(d.client.channel(MGMT).sent.length, 1, 'edited, not reposted');
    assert.equal(onChannel()[0]!.id, id);
    assert.match(messageText(onChannel()[0]!), /None\./);
  });

  it('looks at the fleet every hour, but leaves the message untouched when nothing about it has changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    const message = onChannel()[0]!;
    assert.equal(message.edits.length, 0);
    await nextHour();
    await nextHour();
    assert.equal(reads, 3, 'the fleet is still read every hour, to notice a change');
    assert.equal(message.edits.length, 0, 'the same, unchanged report is not re-sent to Discord at all');
    assert.equal(d.client.channel(MGMT).sent.length, 1);
  });

  it('takes the message down, and posts nothing more, once every box is unticked', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(onChannel().length, 1);
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set() });
    await nextHour();
    assert.deepEqual(onChannel(), []);
  });

  it('takes the message down, and posts nothing more, once the channel is cleared', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(onChannel().length, 1);
    saveFleetSettings(h.store, h.panel.id, { channelId: null, shown: new Set(['maintenance']) });
    await nextHour();
    assert.deepEqual(onChannel(), []);
    assert.equal(reads, 1, 'the fleet is not read for an airline with no channel');
  });

  it('posts afresh in the new channel, and removes the old message, when the channel is changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(onChannel(MGMT).length, 1);
    saveFleetSettings(h.store, h.panel.id, { channelId: NEWS, shown: new Set(['maintenance']) });
    await nextHour();
    assert.deepEqual(onChannel(MGMT), [], 'taken down in the old channel');
    assert.equal(onChannel(NEWS).length, 1, 'posted anew in the new one');
  });

  it('looks at the fleet once in an hour, and not again until the next, but at once when the settings changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    await update.run();
    assert.equal(reads, 1);
    update.changed(h.panel.id);
    await update.run();
    assert.equal(reads, 2, 'redrawn at once after the settings changed, not held to the hour');
  });

  it('posts afresh when the message was deleted in Discord and something has also changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    d.client.channel(MGMT).deleteMessage(onChannel()[0]!.id);
    fleet = [plane({ underMaintenance: false })];
    await nextHour();
    assert.equal(d.client.channel(MGMT).sent.length, 2, 'the gone message could not be edited, so a fresh one was sent');
  });

  it('leaves a message deleted in Discord gone, and reads the fleet without posting, while nothing about it has changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    d.client.channel(MGMT).deleteMessage(onChannel()[0]!.id);
    await nextHour();
    assert.equal(reads, 2, 'the fleet is still looked at every hour');
    assert.deepEqual(onChannel(), [], 'nothing matched to post again, so the channel is left as it is');
  });
});

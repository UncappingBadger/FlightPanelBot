import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { AeroAircraft } from '../src/aeroconomy/account.js';
import { messageText, makeDiscordHarness, type DiscordHarness } from './discord-helpers.js';
import { GUILD, makeHarness, type Harness } from './helpers.js';
import { composeFleetUpdate, FleetUpdate, hasFleetContent } from '../src/services/fleetUpdate.js';
import { saveFleetSettings } from '../src/services/fleetSettings.js';
import { silentLogger, type Logger } from '../src/util/log.js';

/* Everything here is made up: the airline, its aircraft and tail numbers, and the channel. */

const MGMT = '700000000000000201';
const NEWS = '700000000000000202';
const FIVE_MIN = 5 * 60_000;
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

  it('says None under every shown section when none matches, but is not posted: a fleet with nothing wrong has nothing to say', () => {
    const m = composeFleetUpdate('Test Air', [plane()], new Set(['maintenance', 'flyable', 'systemsFailure']), 0);
    assert.deepEqual(m.fields.map((f) => f.value), ['None.', 'None.', 'None.'], 'the sections are still shown, each saying None');
    assert.equal(hasFleetContent(m), false);
    assert.equal(composeFleetUpdate('Test Air', [plane()], new Set(), 0).fields.length, 0);
    assert.equal(hasFleetContent(composeFleetUpdate('Test Air', [plane()], new Set(), 0)), false);
  });

  it('has something to show as soon as one shown section matches an aircraft, even while the others say None', () => {
    const m = composeFleetUpdate('Test Air', [plane({ underMaintenance: true })], new Set(['maintenance', 'flyable', 'systemsFailure']), 0);
    assert.equal(hasFleetContent(m), true);
  });
});

describe('the Fleet Update checks', () => {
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
      now: () => h.clock.now,
      logger: log,
    });
  /** Past the usual five-minute wait (or any shorter/longer one given), and looks again. */
  const later = async (ms = FIVE_MIN) => {
    h.clock.advance(ms);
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

  it('posts the report once a channel is chosen, and edits the same message in place next time instead of posting again', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(reads, 1);
    assert.equal(d.client.channel(MGMT).sent.length, 1);
    const id = onChannel()[0]!.id;
    assert.match(messageText(onChannel()[0]!), /G-TSTA/);

    fleet = [plane({ underMaintenance: true, maintenanceUntil: Date.parse('2026-12-27T00:00:00Z') })];
    await later();
    assert.equal(d.client.channel(MGMT).sent.length, 1, 'edited, not reposted');
    assert.equal(onChannel()[0]!.id, id);
    assert.match(messageText(onChannel()[0]!), /until ~27 Dec/);
  });

  it('takes the old message down rather than leaving it behind, when it is still there but cannot be edited', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    const first = onChannel()[0]!;
    first.editable = false; // still on the channel, but not a message of the bot's own (say)

    fleet = [plane({ underMaintenance: true, maintenanceUntil: Date.parse('2026-12-27T00:00:00Z') })];
    await later();
    assert.equal(d.client.channel(MGMT).live.length, 1, 'the un-editable one was taken down, not left alongside a new one');
    assert.notEqual(onChannel()[0]!.id, first.id);
    assert.match(messageText(onChannel()[0]!), /until ~27 Dec/);
  });

  it('takes the message down, and posts nothing more, once the fleet is all clear', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(onChannel().length, 1);
    fleet = [plane({ underMaintenance: false })];
    await later();
    assert.deepEqual(onChannel(), [], 'nothing is wrong, so nothing is posted any more');
  });

  it('looks at the fleet every five minutes, but leaves the message untouched when nothing about it has changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    const message = onChannel()[0]!;
    assert.equal(message.edits.length, 0);
    await later();
    await later();
    assert.equal(reads, 3, 'the fleet is still read every five minutes, to notice a change');
    assert.equal(message.edits.length, 0, 'the same, unchanged report is not re-sent to Discord at all');
    assert.equal(d.client.channel(MGMT).sent.length, 1);
  });

  it('does not look again before five minutes have passed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(reads, 1);
    await later(FIVE_MIN - 1000);
    assert.equal(reads, 1, 'not due yet');
    await later(1000);
    assert.equal(reads, 2, 'five minutes have now passed in total');
  });

  it('takes the message down, and posts nothing more, once every box is unticked', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(onChannel().length, 1);
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set() });
    await later();
    assert.deepEqual(onChannel(), []);
  });

  it('takes the message down, and posts nothing more, once the channel is cleared', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(onChannel().length, 1);
    saveFleetSettings(h.store, h.panel.id, { channelId: null, shown: new Set(['maintenance']) });
    await later();
    assert.deepEqual(onChannel(), []);
    assert.equal(reads, 1, 'the fleet is not read for an airline with no channel');
  });

  it('posts afresh in the new channel, and removes the old message, when the channel is changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    assert.equal(onChannel(MGMT).length, 1);
    saveFleetSettings(h.store, h.panel.id, { channelId: NEWS, shown: new Set(['maintenance']) });
    await later();
    assert.deepEqual(onChannel(MGMT), [], 'taken down in the old channel');
    assert.equal(onChannel(NEWS).length, 1, 'posted anew in the new one');
  });

  it('looks at the fleet once in five minutes, and not again until the next, but at once when the settings changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    await update.run();
    assert.equal(reads, 1);
    update.changed(h.panel.id);
    await update.run();
    assert.equal(reads, 2, 'redrawn at once after the settings changed, not held to the usual five minutes');
  });

  it('posts afresh when the message was deleted in Discord and something has also changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    d.client.channel(MGMT).deleteMessage(onChannel()[0]!.id);
    fleet = [plane({ serial: 999, registration: 'G-TSTC', underMaintenance: true })];
    await later();
    assert.equal(d.client.channel(MGMT).sent.length, 2, 'the gone message could not be edited, so a fresh one was sent');
  });

  it('leaves a message deleted in Discord gone, and reads the fleet without posting, while nothing about it has changed', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    await update.run();
    d.client.channel(MGMT).deleteMessage(onChannel()[0]!.id);
    await later();
    assert.equal(reads, 2, 'the fleet is still looked at every five minutes');
    assert.deepEqual(onChannel(), [], 'nothing matched to post again, so the channel is left as it is');
  });

  it('does not ask again before a 100-hour-check lock Aeroconomy gave a lift time for is due to lift', async () => {
    const until = Date.parse('2026-11-11T13:20:00Z'); // twenty minutes after the harness starts, well past the usual five-minute wait
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    fleet = [plane({ underMaintenance: true, maintenanceUntil: until })];
    await update.run();
    assert.equal(reads, 1);
    await later(); // five minutes on: still well short of the lock lifting
    assert.equal(reads, 1, 'nothing to learn by asking before the lock is due to lift');
    await later(until - h.clock.now);
    assert.equal(reads, 2, 'asked again right as the lock was due to lift');
  });

  it('goes back to asking every five minutes once a locked aircraft is no longer under maintenance', async () => {
    const until = Date.parse('2026-11-11T13:20:00Z');
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    fleet = [plane({ underMaintenance: true, maintenanceUntil: until })];
    await update.run();
    assert.equal(reads, 1);
    fleet = [plane({ underMaintenance: false })];
    await later(until - h.clock.now); // right at the lock's lift time, and it has in fact lifted
    assert.equal(reads, 2);
    await later(FIVE_MIN - 1000);
    assert.equal(reads, 2, 'not due yet - back to the usual five minutes now nothing is locked');
    await later(1000);
    assert.equal(reads, 3);
  });

  it('keeps to the usual five minutes when an aircraft is under maintenance but Aeroconomy gives no lift time for it', async () => {
    saveFleetSettings(h.store, h.panel.id, { channelId: MGMT, shown: new Set(['maintenance']) });
    fleet = [plane({ underMaintenance: true })];
    await update.run();
    assert.equal(reads, 1);
    await later(FIVE_MIN - 1000);
    assert.equal(reads, 1, 'not due yet');
    await later(1000);
    assert.equal(reads, 2, 'asked again after the usual five minutes, with no lift time to wait out');
  });
});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AeroconomyAccountClient, type AeroAircraft } from '../src/aeroconomy/account.js';
import { AeroconomyError } from '../src/aeroconomy/http.js';
import { ackHandler } from '../src/discord/acknowledge.js';
import { postServiceNotice, removeServiceNotice, serviceChannels } from '../src/discord/serviceNotice.js';
import type { NoticeClient } from '../src/discord/payrollUi.js';
import { AckLog } from '../src/services/ackLog.js';
import { AirlineProfits } from '../src/services/airlineProfits.js';
import { HourlySlot } from '../src/services/hourlySlot.js';
import { Scheduler } from '../src/services/scheduler.js';
import { serviceLevel, serviceText, ServiceWatch } from '../src/services/serviceWatch.js';
import { silentLogger, type Logger } from '../src/util/log.js';
import { fakeComponent, FakeUser, makeDiscordHarness, type DiscordHarness } from './discord-helpers.js';
import { GUILD, HOUR, T0, makeHarness, type Harness } from './helpers.js';

/* Everything here is made up: the airline (FsHub airline 4242, Aeroconomy business 77), its aircraft and tail numbers, roles, people and channels. */

const AIRLINE = 4242;
const BUSINESS = 77;
const ROLE = '555000000000000001';
const OTHER_ROLE = '555000000000000002';
const MANAGERS = '700000000000000021';
const OTHER_CHANNEL = '700000000000000022';
const MANAGER_ID = '333333333333333333';

const plane = (over: Partial<AeroAircraft> = {}): AeroAircraft => ({ serial: 151, registration: 'G-TSTA', type: 'B738', ownerType: 'airline', ownerAirlineId: AIRLINE, businessId: BUSINESS, airport: 'EGLL', checkHours: 12, interiorWear: 10, exteriorWear: 5, ...over });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const buttonsOf = (payload: { components?: Array<{ toJSON(): { components: Array<{ label?: string; custom_id?: string }> } }> }) =>
  (payload.components ?? []).flatMap((row) => row.toJSON().components.map((c) => [c.label, c.custom_id]));

/* ------------------------------------------------------------------ what Aeroconomy says of an aircraft */

describe("reading an aircraft's service figures from Aeroconomy", () => {
  const entry = (serial: string, extra: Record<string, unknown> = {}) => ({ id: Number(serial), serial, registration: 'G-TSTA', airframe: { icao: 'B738' }, owner: { type: 'airline', fshub_airline_id: AIRLINE, business_id: BUSINESS }, ...extra });
  const clientFor = (body: unknown) => new AeroconomyAccountClient('fsh-test-token-0123456789', { fetchFn: (async () => json(body)) as typeof fetch, gapMs: 0 });

  it('takes the hours since the last check and both kinds of wear from the list of aircraft, as text or numbers', async () => {
    const [a, b] = await clientFor({ data: [entry('00000151', { check_hours: '85.58', wear: '76.88', damage: '0.00' }), entry('00000152', { check_hours: 4, wear: 9.5, damage: 100 })] }).ownedAircraft(BUSINESS);
    assert.deepEqual([a!.checkHours, a!.interiorWear, a!.exteriorWear], [85.58, 76.88, 0]);
    assert.deepEqual([b!.checkHours, b!.interiorWear, b!.exteriorWear], [4, 9.5, 100]);
  });

  it('leaves out a figure that is missing or makes no sense, and keeps the aircraft', async () => {
    const [a, b, c] = await clientFor({ data: [entry('00000151'), entry('00000152', { check_hours: 'soon', wear: '150.00', damage: '-3' }), entry('00000153', { check_hours: null, wear: false, damage: {} })] }).ownedAircraft(BUSINESS);
    for (const x of [a!, b!, c!]) {
      assert.equal(x.checkHours, undefined);
      assert.equal(x.interiorWear, undefined);
      assert.equal(x.exteriorWear, undefined);
    }
  });

  it('leaves out a maintenance lift time that is implausibly far off, rather than let it stall watching this airline until then', async () => {
    const soon = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
    const farOff = new Date(Date.now() + 365 * 24 * 3_600_000).toISOString();
    const [a, b] = await clientFor({ data: [entry('00000151', { maintenance: farOff }), entry('00000152', { maintenance: soon })] }).ownedAircraft(BUSINESS);
    assert.equal(a!.maintenanceUntil, undefined);
    assert.equal(a!.underMaintenance, true);
    assert.equal(b!.maintenanceUntil, Date.parse(soon));
  });

  it('notes who an aircraft is leased out to', async () => {
    const list = await clientFor({
      data: [entry('00000151'), entry('00000152', { lessee: { type: 'airline', fshub_airline_id: 9999, code: 'OTH', name: 'Other Air' } }), entry('00000153', { lessee: { type: 'business', business_id: 5 } }), entry('00000154', { lessee: 'nobody' })],
    }).ownedAircraft(BUSINESS);
    assert.deepEqual(list.map((x) => x.lessee), [undefined, { airlineId: 9999 }, { airlineId: null }, undefined]);
  });
});

/* ------------------------------------------------------------------ when an aircraft is warned about */

describe('the limits an aircraft is warned at', () => {
  const level = (over: Partial<AeroAircraft>, kind: 'check' | 'interior' | 'exterior') => serviceLevel(plane(over), kind);

  it('tells of the 100-hour check at 10, 5 and 1 hours before it is due, and not before', () => {
    assert.equal(level({ checkHours: 0 }, 'check'), 0);
    assert.equal(level({ checkHours: 89.99 }, 'check'), 0);
    assert.equal(level({ checkHours: 90 }, 'check'), 1, '10 hours left');
    assert.equal(level({ checkHours: 94.99 }, 'check'), 1);
    assert.equal(level({ checkHours: 95 }, 'check'), 2, '5 hours left');
    assert.equal(level({ checkHours: 98.99 }, 'check'), 2);
    assert.equal(level({ checkHours: 99 }, 'check'), 3, '1 hour left');
    assert.equal(level({ checkHours: 100 }, 'check'), 3);
    assert.equal(level({ checkHours: 131.4 }, 'check'), 3, 'an aircraft past 100 keeps the last warning');
  });

  it('tells of internal and external wear and tear at 75% and 90%, each on its own', () => {
    for (const [kind, key] of [['interior', 'interiorWear'], ['exterior', 'exteriorWear']] as const) {
      assert.equal(level({ [key]: 0 }, kind), 0);
      assert.equal(level({ [key]: 74.99 }, kind), 0);
      assert.equal(level({ [key]: 75 }, kind), 1);
      assert.equal(level({ [key]: 89.99 }, kind), 1);
      assert.equal(level({ [key]: 90 }, kind), 2);
      assert.equal(level({ [key]: 100 }, kind), 2);
    }
    assert.equal(level({ interiorWear: 95, exteriorWear: 10 }, 'exterior'), 0, 'one kind of wear does not warn of the other');
  });

  it('concludes nothing from a figure Aeroconomy did not give', () => {
    const bare: AeroAircraft = { serial: 1, registration: 'G-TSTB', type: null, ownerType: null, ownerAirlineId: null, businessId: null };
    assert.deepEqual((['check', 'interior', 'exterior'] as const).map((k) => serviceLevel(bare, k)), [null, null, null]);
  });
});

describe('what a service warning says', () => {
  it('names the aircraft by its tail number and type, says what it needs and how far along it is, and where it is', () => {
    const text = serviceText(plane({ checkHours: 90.6 }), 'check', 1);
    assert.match(text, /\*\*G-TSTA\*\* \(B738\)/);
    assert.match(text, /100-hour check soon/);
    assert.match(text, /\*\*9\.4\*\* hours/);
    assert.match(text, /It is at EGLL\./);
  });

  it('gets more pressing at 5 hours and at 1 hour, and says so once the aircraft is past 100', () => {
    assert.match(serviceText(plane({ checkHours: 95.5 }), 'check', 2), /close: only \*\*4\.5\*\* hours/);
    assert.match(serviceText(plane({ checkHours: 99.4 }), 'check', 3), /due now: \*\*0\.6\*\* hours/);
    assert.match(serviceText(plane({ checkHours: 102.4 }), 'check', 3), /overdue: it has run \*\*2\.4\*\* hours past the 100/);
  });

  it('names internal and external wear and tear, and the work that clears each', () => {
    assert.match(serviceText(plane({ interiorWear: 76.88 }), 'interior', 1), /internal wear and tear is \*\*76\.9%\*\*\. It will need an interior re-fit/);
    assert.match(serviceText(plane({ interiorWear: 91 }), 'interior', 2), /\*\*91\.0%\*\*\. It badly needs an interior re-fit/);
    assert.match(serviceText(plane({ exteriorWear: 77 }), 'exterior', 1), /external wear and tear is \*\*77\.0%\*\*\. It will need structural maintenance/);
    assert.match(serviceText(plane({ exteriorWear: 99 }), 'exterior', 2), /It badly needs structural maintenance/);
  });

  it('falls back on the serial for an aircraft with no registration, and leaves out a position it does not know', () => {
    const text = serviceText(plane({ registration: null, type: null, airport: undefined, checkHours: 91 }), 'check', 1);
    assert.match(text, /^🔧 \*\*aircraft 151\*\*: /);
    assert.ok(!text.includes('It is at'));
  });
});

/* ------------------------------------------------------------------ the hourly look at the fleet */

describe("telling the managers an aircraft needs servicing", () => {
  let h: Harness;
  let d: DiscordHarness;
  let log: Logger;
  let warnings: string[];
  let fleet: AeroAircraft[];
  let complete: boolean;
  let reads: number;
  let readFails: Error | null;
  let sendFails: boolean;
  let watch: ServiceWatch;
  let folder: string;

  const panel = () => h.store.getPanel(h.panel.id)!;
  const client = () => d.client as unknown as NoticeClient;
  const onChannel = (id = MANAGERS) => d.client.channel(id).live.map((m) => String(m.payload.content));
  const build = () =>
    new ServiceWatch({
      store: h.store,
      fleet: async () => {
        reads++;
        if (readFails) throw readFails;
        return { aircraft: fleet, complete };
      },
      wanted: (p) => serviceChannels(h.store, p).size > 0,
      post: async (p, text) => {
        if (sendFails) return [];
        return postServiceNotice(h.store, client(), log, p, text);
      },
      remove: (post) => removeServiceNotice(client(), post),
      slot: new HourlySlot(0),
      now: () => h.clock.now,
      logger: log,
    });
  const setUpChannel = (tasks: Array<'service' | 'pay'> = ['service'], roleId: string | null = ROLE, channelId = MANAGERS) => h.store.saveRoleAccess({ guildId: GUILD, roleId, channelId, panelIds: [h.panel.id], tasks, now: T0 });
  /** The next hour's look at the fleet. */
  const nextHour = async () => {
    h.clock.advance(HOUR);
    await watch.run();
  };

  beforeEach(async () => {
    h = await makeHarness();
    d = makeDiscordHarness(h);
    h.store.updatePanel(h.panel.id, { fshubAirlineId: AIRLINE });
    warnings = [];
    log = { ...silentLogger, warn: (m: string) => void warnings.push(m) };
    fleet = [plane()];
    complete = true;
    reads = 0;
    readFails = null;
    sendFails = false;
    watch = build();
    folder = mkdtempSync(join(tmpdir(), 'fpb-service-'));
  });
  afterEach(async () => {
    await h.close();
    rmSync(folder, { recursive: true, force: true });
  });

  it('says nothing about aircraft that need nothing, and reads the fleet only for an airline somebody is set up to tell', async () => {
    await watch.run();
    assert.equal(reads, 0, 'nobody is set up: nothing is asked of Aeroconomy');
    setUpChannel();
    await nextHour();
    assert.equal(reads, 1);
    assert.deepEqual(onChannel(), []);
  });

  it('is not read by a copy with no token to read Aeroconomy with', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 96 })];
    const none = new ServiceWatch({ store: h.store, fleet: null, wanted: () => true, post: async () => [], remove: async () => undefined, slot: new HourlySlot(0), now: () => h.clock.now });
    await none.run();
    assert.equal(reads, 0);
  });

  it('posts a warning with the tail number, an Acknowledge button and the role pinged, in the channel set up for it', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    const [message] = d.client.channel(MANAGERS).live;
    assert.ok(message);
    const text = String(message.payload.content);
    assert.match(text, new RegExp(`^<@&${ROLE}>\\n🔧 \\*\\*G-TSTA\\*\\* \\(B738\\): it will need its 100-hour check soon`));
    assert.deepEqual(buttonsOf(message.payload), [['Acknowledge', `ack:service:${h.panel.id}`]]);
    assert.deepEqual(message.payload.allowedMentions, { parse: [], roles: [ROLE] });
  });

  it('warns once for each limit an aircraft passes, taking the earlier warning down, and says nothing more while it stays there', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    assert.equal(onChannel().length, 1);
    assert.match(onChannel()[0]!, /soon: \*\*9\.0\*\* hours/);

    fleet = [plane({ checkHours: 93 })];
    await nextHour();
    assert.equal(onChannel().length, 1, 'still the 10-hour warning, said once');
    assert.match(onChannel()[0]!, /\*\*9\.0\*\* hours/);

    fleet = [plane({ checkHours: 96 })];
    await nextHour();
    assert.equal(onChannel().length, 1, 'the 5-hour warning replaces the 10-hour one');
    assert.match(onChannel()[0]!, /close: only \*\*4\.0\*\* hours/);

    fleet = [plane({ checkHours: 99.5 })];
    await nextHour();
    assert.equal(onChannel().length, 1);
    assert.match(onChannel()[0]!, /due now: \*\*0\.5\*\* hours/);

    fleet = [plane({ checkHours: 103 })];
    await nextHour();
    await nextHour();
    assert.equal(onChannel().length, 1, 'past 100 it is not nagged about again');
    assert.match(onChannel()[0]!, /due now/);
  });

  it('warns of internal and external wear and tear, each at 75% and again at 90%, as notices of their own', async () => {
    setUpChannel();
    fleet = [plane({ interiorWear: 76.88, exteriorWear: 80 })];
    await watch.run();
    assert.equal(onChannel().length, 2);
    assert.ok(onChannel().some((t) => /internal wear and tear is \*\*76\.9%\*\*/.test(t)));
    assert.ok(onChannel().some((t) => /external wear and tear is \*\*80\.0%\*\*/.test(t)));

    fleet = [plane({ interiorWear: 91, exteriorWear: 80.5 })];
    await nextHour();
    assert.equal(onChannel().length, 2, 'the interior one was replaced, the exterior one left alone');
    assert.ok(onChannel().some((t) => /\*\*91\.0%\*\*\. It badly needs an interior re-fit/.test(t)));
    assert.ok(onChannel().some((t) => /\*\*80\.0%\*\*/.test(t)));
  });

  it('takes the warning down once the aircraft has been serviced, and warns again the next time it comes due', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 97, interiorWear: 77 })];
    await watch.run();
    assert.equal(onChannel().length, 2);

    fleet = [plane({ checkHours: 0.4, interiorWear: 77 })]; // the 100-hour check was done
    await nextHour();
    assert.equal(onChannel().length, 1, 'only the wear warning is left');
    assert.match(onChannel()[0]!, /internal wear and tear/);

    fleet = [plane({ checkHours: 0.4, interiorWear: 0 })]; // and an interior re-fit
    await nextHour();
    assert.deepEqual(onChannel(), []);

    fleet = [plane({ checkHours: 90.2, interiorWear: 3 })];
    await nextHour();
    assert.equal(onChannel().length, 1, 'due again, so told again');
    assert.match(onChannel()[0]!, /100-hour check soon/);
  });

  it('does not say it again once a manager has acknowledged it, but does at the next limit', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    d.client.channel(MANAGERS).deleteMessage(d.client.channel(MANAGERS).live[0]!.id); // what Acknowledge does
    await nextHour();
    await nextHour();
    assert.deepEqual(onChannel(), [], 'acknowledged: not posted again');
    fleet = [plane({ checkHours: 95.5 })];
    await nextHour();
    assert.equal(onChannel().length, 1);
    assert.match(onChannel()[0]!, /close: only/);
    assert.deepEqual(warnings, [], 'the earlier warning being gone already is nothing to complain about');
  });

  it('looks at the fleet once in an hour, whenever it is asked, and not again until the next hour', async () => {
    setUpChannel();
    await watch.run();
    await watch.run();
    h.clock.advance(20 * 60_000);
    await watch.run();
    assert.equal(reads, 1);
    h.clock.advance(41 * 60_000);
    await watch.run();
    assert.equal(reads, 2);
  });

  it('remembers what it has said when the bot is restarted', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    watch = build(); // a fresh start
    await nextHour();
    assert.equal(onChannel().length, 1, 'not said a second time');
    fleet = [plane({ checkHours: 0 })];
    watch = build();
    await nextHour();
    assert.deepEqual(onChannel(), [], 'and still able to take it down');
  });

  it('tries again in the next hour when nobody could be told', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 91 })];
    sendFails = true;
    await watch.run();
    assert.deepEqual(onChannel(), []);
    sendFails = false;
    await nextHour();
    assert.equal(onChannel().length, 1);
  });

  it('carries on with the next channel when one cannot be posted in, and warns about it', async () => {
    setUpChannel(['service'], ROLE, MANAGERS);
    setUpChannel(['service'], OTHER_ROLE, OTHER_CHANNEL);
    fleet = [plane({ checkHours: 91 })];
    const real = d.client.channel(MANAGERS);
    real.send = async () => {
      throw new Error('Missing Access');
    };
    await watch.run();
    assert.deepEqual(onChannel(), []);
    assert.equal(onChannel(OTHER_CHANNEL).length, 1, 'the other channel was told');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /could not tell the managers of Test Air that an aircraft needs servicing/i);
  });

  it('tells every channel set up for it, pinging each one its own role', async () => {
    setUpChannel(['service'], ROLE, MANAGERS);
    setUpChannel(['service'], OTHER_ROLE, OTHER_CHANNEL);
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    assert.match(onChannel()[0]!, new RegExp(`^<@&${ROLE}>`));
    assert.match(onChannel(OTHER_CHANNEL)[0]!, new RegExp(`^<@&${OTHER_ROLE}>`));
    fleet = [plane({ checkHours: 0 })];
    await nextHour();
    assert.deepEqual([onChannel(), onChannel(OTHER_CHANNEL)], [[], []], 'serviced: both taken down');
  });

  it("goes to the server owner and admins' channel when no role is set up, which covers every task, with nobody pinged", async () => {
    setUpChannel([], null, MANAGERS);
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    assert.equal(onChannel().length, 1);
    assert.ok(!onChannel()[0]!.startsWith('<@&'));
  });

  it('is not sent to a role that was not ticked for it', async () => {
    setUpChannel(['pay']);
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    assert.equal(reads, 0);
    assert.deepEqual(onChannel(), []);
  });

  it('takes down the warnings of an aircraft the airline no longer has, but only when it saw the whole fleet', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 91 }), plane({ serial: 152, registration: 'G-TSTB', checkHours: 91 })];
    await watch.run();
    assert.equal(onChannel().length, 2);

    fleet = [plane({ checkHours: 91 })];
    complete = false; // the list of leased aircraft could not be read: that one may only be out of sight
    await nextHour();
    assert.equal(onChannel().length, 2);

    complete = true;
    await nextHour();
    assert.equal(onChannel().length, 1);
    assert.match(onChannel()[0]!, /G-TSTA/);
  });

  it('keeps going when Aeroconomy cannot be read, says so, and looks again in the next hour', async () => {
    setUpChannel();
    fleet = [plane({ checkHours: 91 })];
    readFails = new AeroconomyError('Aeroconomy could not be reached (TypeError).');
    await watch.run();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /Could not look at the service of Test Air's aircraft/);
    await watch.run();
    assert.equal(reads, 1, 'not again within the hour');
    readFails = null;
    await nextHour();
    assert.equal(onChannel().length, 1);
  });

  it('puts the aircraft in the order of their tail numbers', async () => {
    setUpChannel();
    fleet = [plane({ serial: 3, registration: 'G-TSTC', checkHours: 91 }), plane({ serial: 2, registration: 'G-TSTA', checkHours: 91 }), plane({ serial: 1, registration: 'G-TSTB', checkHours: 91 })];
    await watch.run();
    assert.deepEqual(onChannel().map((t) => /G-TST[A-C]/.exec(t)![0]), ['G-TSTA', 'G-TSTB', 'G-TSTC']);
  });

  it('is run by the scheduler in its FsHub lane, and a failure there stops nothing else', async () => {
    const calls: string[] = [];
    const ok = new Scheduler(h.jobs, d.refresher, { service: { run: async () => void calls.push('service') }, ferries: { run: async () => void calls.push('ferries') } });
    await ok.tick();
    await ok.idle();
    assert.deepEqual(calls, ['ferries', 'service']);
    const failing = new Scheduler(h.jobs, d.refresher, { service: { run: async () => Promise.reject(new Error('boom')) }, ferries: { run: async () => void calls.push('ferries again') } });
    await failing.tick();
    await assert.doesNotReject(failing.idle());
    assert.equal(calls.at(-1), 'ferries again');
  });

  it('is acknowledged by a role ticked for it, who is written down in the log, and by nobody else', async () => {
    setUpChannel(['service'], ROLE);
    h.store.saveRoleAccess({ guildId: GUILD, roleId: OTHER_ROLE, channelId: null, panelIds: [h.panel.id], tasks: ['pay'], now: T0 });
    fleet = [plane({ checkHours: 91 })];
    await watch.run();
    const message = d.client.channel(MANAGERS).live[0]!;
    const file = join(folder, 'acknowledgements.log');
    d.ctx.ackLog = new AckLog(file);
    const press = async (role: string) => {
      const f = fakeComponent(new FakeUser(MANAGER_ID, 'sam_manager'), `ack:service:${h.panel.id}`, { roles: [role] });
      Object.assign(f.i, { client: d.client, message: { id: message.id, content: String(message.payload.content), createdTimestamp: T0 } });
      await ackHandler.handle(d.ctx, f.i);
      return f.calls;
    };
    const refused = await press(OTHER_ROLE);
    assert.match(String(refused.replies[0]?.content), /Be told when an aircraft needs servicing/);
    assert.equal(refused.deletes, 0);
    const done = await press(ROLE);
    assert.equal(done.deletes, 1);
    const written = readFileSync(file, 'utf8');
    assert.match(written, /G-TSTA \(B738\): it will need its 100-hour check soon/);
    assert.ok(!written.includes('**'), 'written without the formatting');
  });
});

/* ------------------------------------------------------------------ the airline's fleet, as the watch reads it */

describe("the airline's fleet as the service watch reads it", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
    h.store.updatePanel(h.panel.id, { fshubAirlineId: AIRLINE });
    h.store.setKv(`aero.business.${AIRLINE}`, String(BUSINESS));
  });
  afterEach(() => h.close());

  const profits = (owned: AeroAircraft[], leased: AeroAircraft[] | Error) =>
    new AirlineProfits({
      store: h.store,
      account: {
        ownedAircraft: async () => owned,
        leasedAircraft: async () => (leased instanceof Error ? Promise.reject(leased) : leased),
        aircraft: async () => null,
        logbook: async () => [],
      },
      publicClient: { pilotAircraftOwner: async () => null },
      now: () => T0,
    });

  it('has the aircraft it owns and the ones it leases in, each once, with their figures', async () => {
    const mine = plane({ serial: 1, registration: 'G-TSTA' });
    const leasedIn = plane({ serial: 2, registration: 'G-TSTB', ownerType: 'business', ownerAirlineId: null, lessee: { airlineId: AIRLINE } });
    const { aircraft, complete } = await profits([mine], [leasedIn, mine]).fleetCondition(h.store.getPanel(h.panel.id)!);
    assert.deepEqual(aircraft.map((a) => a.serial), [1, 2]);
    assert.equal(complete, true);
    assert.equal(aircraft[0]!.checkHours, 12);
  });

  it("leaves out an aircraft the airline has leased out to another airline, and keeps one leased to a business it cannot tell", async () => {
    const away = plane({ serial: 3, registration: 'G-TSTC', lessee: { airlineId: 9999 } });
    const unknown = plane({ serial: 4, registration: 'G-TSTD', lessee: { airlineId: null } });
    const { aircraft } = await profits([away, unknown], []).fleetCondition(h.store.getPanel(h.panel.id)!);
    assert.deepEqual(aircraft.map((a) => a.serial), [4]);
  });

  it("says the list is not whole when the leased aircraft could not be listed, and still gives the owned ones", async () => {
    const { aircraft, complete } = await profits([plane()], new AeroconomyError("Aeroconomy won't show that.", 403)).fleetCondition(h.store.getPanel(h.panel.id)!);
    assert.equal(aircraft.length, 1);
    assert.equal(complete, false);
  });

  it('is not read for a panel that is not linked to its airline', async () => {
    h.store.updatePanel(h.panel.id, { fshubAirlineId: null });
    await assert.rejects(profits([plane()], []).fleetCondition(h.store.getPanel(h.panel.id)!), /isn't linked/);
  });
});

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Client, Guild } from 'discord.js';
import { MIGRATIONS } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { FerryDesk } from '../src/discord/ferryUi.js';
import { ManagerMenus, menuMessage } from '../src/discord/manager/menu.js';
import { forgetScreens, managerHandler } from '../src/discord/manager/screens.js';
import { menuWords } from '../src/discord/manager/words.js';
import { RoleConsole } from '../src/discord/roleConsole.js';
import { mayDo } from '../src/discord/roleAccess.js';
import { FerryService, type FerrySheetWriter } from '../src/services/ferry.js';
import { cancelRecord } from '../src/services/cancellations.js';
import { ALL_TASKS, TASKS, type TaskId } from '../src/services/roleTasks.js';
import { SheetWriteBack, WriteBackError } from '../src/services/writeback.js';
import { toCsv } from '../src/google/localSheet.js';
import { tokenProvider } from '../src/google/serviceAccount.js';
import { SheetsApi } from '../src/google/sheetsApi.js';
import { FakeGoogle, makeServiceAccount, SHEET_ID, TAB_GID } from './fake-google.js';
import { CHANNEL, GUILD, HOUR, makeHarness, sj, T0, type Harness } from './helpers.js';
import { FakeChannel, FakeUser, makeDiscordHarness, settle, type DiscordHarness } from './discord-helpers.js';

/* Everything here is made up: airlines, roles, people and channels. */

const ROLE = '555000000000000001';
const OTHER_ROLE = '555000000000000002';
const MANAGER = '777000000000000001';
const PILOT = '777000000000000002';
const MENU_CHANNEL = '700000000000000007';
const NEW_CHANNEL = '700000000000000008';

describe('upgrading an older database', () => {
  const old = () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    for (let v = 0; v < 44; v++) db.exec(MIGRATIONS[v] as string);
    db.exec(`
      INSERT INTO panels(id, guild_id, airline_id, airline_name, prefix, channel_id, created_at) VALUES (1,'g',1,'Alpha Air','ALP','c',1), (2,'g',2,'Bravo Air','BRV','c',1), (3,'h',1,'Far Air','FAR','c',1);
      INSERT INTO refresh_roles(guild_id, role_id, created_at) VALUES ('g','staff',1), ('g','both',2);
      UPDATE panels SET profit_role_id = 'payers' WHERE id = 1;
      UPDATE panels SET profit_role_id = 'both' WHERE id = 2;
    `);
    for (let v = 44; v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v] as string);
    return new Store(db);
  };

  it('keeps what each role could do, and gives nobody a channel yet', () => {
    const s = old();
    const by = (role: string) => s.findRoleAccess('g', role)!;
    assert.deepEqual([by('staff').tasks, by('staff').panelIds, by('staff').channelId], [['reports', 'refresh', 'pilot-id'], [1, 2], null]);
    assert.deepEqual([by('payers').tasks, by('payers').panelIds], [['pay', 'write', 'reports'], [1]]);
    assert.deepEqual(s.listRoleAccess('h'), []);
  });

  it('never widens who can pay whom: a role that was both covers only the airline it could pay', () => {
    const both = old().findRoleAccess('g', 'both')!;
    assert.deepEqual(both.tasks, ['pay', 'write', 'reports', 'refresh', 'pilot-id']);
    assert.deepEqual(both.panelIds, [2]);
  });
});

describe('who may do what', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });
  afterEach(() => h.close());
  const save = (roleId: string | null, tasks: TaskId[], panelIds: number[]) => h.store.saveRoleAccess({ guildId: GUILD, roleId, channelId: MENU_CHANNEL, panelIds, tasks, now: T0 });
  const who = (roles: string[], admin = false) => ({ admin, hasRole: (id: string) => roles.includes(id) });

  it('keeps settings role by role, and replaces a role\'s settings when saved again', () => {
    save(ROLE, ['pay'], [h.panel.id]);
    save(OTHER_ROLE, ['refresh', 'release'], [h.panel.id]);
    save(ROLE, ['write', 'pay'], [h.panel.id]);
    assert.deepEqual(h.store.listRoleAccess(GUILD).map((a) => [a.roleId, a.tasks]), [[ROLE, ['pay', 'write']], [OTHER_ROLE, ['refresh', 'release']]]);
  });

  it('allows only the ticked task, for the ticked airline, to holders of the role; admins may do everything', () => {
    save(ROLE, ['pay'], [h.panel.id]);
    assert.equal(mayDo(h.store, GUILD, who([ROLE]), 'pay', h.panel.id), true);
    assert.equal(mayDo(h.store, GUILD, who([ROLE]), 'write', h.panel.id), false);
    assert.equal(mayDo(h.store, GUILD, who([ROLE]), 'pay', h.panel.id + 99), false);
    assert.equal(mayDo(h.store, GUILD, who([OTHER_ROLE]), 'pay', h.panel.id), false);
    assert.equal(mayDo(h.store, GUILD, who([], true), 'panel-remove', h.panel.id), true);
  });

  it('gives the owner and admins entry every task and every airline, and forgets an airline that is removed', () => {
    const owner = save(null, [], []);
    assert.deepEqual([owner.tasks.length, owner.panelIds], [ALL_TASKS.length, [h.panel.id]]);
    const role = save(ROLE, ['pay'], [h.panel.id]);
    h.store.deletePanel(h.panel.id);
    assert.deepEqual(h.store.getRoleAccess(role.id)!.panelIds, []);
  });

  it('has 29 tasks, three of which (receiving reports, being told of a flight a pilot gave up, and being told an aircraft needs servicing) are not something chosen from a menu', () => {
    assert.equal(TASKS.length, 29);
    assert.deepEqual(TASKS.filter((t) => !t.menu).map((t) => t.id), ['reports', 'cover', 'service']);
  });
});

/* ------------------------------------------------------------------ the settings page's side, and the posted menu */

describe('the settings page and the posted menu', () => {
  let h: Harness;
  let d: DiscordHarness;
  let menus: ManagerMenus;
  let console_: RoleConsole;

  const role = (id: string, name: string, managed = false) => ({ id, name, position: 1, managed });
  const guild = () => {
    const channel = (id: string, name: string) => ({ id, name, type: 0, rawPosition: 0, permissionsFor: () => ({ has: () => true }) });
    return {
      id: GUILD,
      roles: { cache: new Map([[GUILD, role(GUILD, '@everyone')], [ROLE, role(ROLE, 'Dispatcher')], [OTHER_ROLE, role(OTHER_ROLE, 'A Bot', true)]]) },
      channels: { cache: new Map([[MENU_CHANNEL, channel(MENU_CHANNEL, 'dispatch')], [NEW_CHANNEL, channel(NEW_CHANNEL, 'ops')]]) },
    } as unknown as Guild;
  };
  /** Every choice of the menu, across its drop-downs. */
  const optionsOf = (c: FakeChannel) => c.live.at(-1)!.payload.components.flatMap((r: any) => r.toJSON().components[0].options.map((o: { value: string }) => o.value));
  const dropDowns = (c: FakeChannel) => c.live.at(-1)!.payload.components.length;
  const chan = (id = MENU_CHANNEL) => d.client.channel(id);
  const save = (over: Partial<Parameters<RoleConsole['save']>[0]> = {}) => console_.save({ guild: GUILD, roleId: ROLE, channelId: MENU_CHANNEL, panelIds: [h.panel.id], tasks: ['refresh', 'reports'], ...over });

  beforeEach(async () => {
    h = await makeHarness();
    d = makeDiscordHarness(h);
    d.client.channel(MENU_CHANNEL);
    d.client.channel(NEW_CHANNEL);
    menus = new ManagerMenus(h.store, d.client as unknown as Client, d.ctx.log);
    console_ = new RoleConsole({ store: h.store, menus, guild: async (id) => (id === GUILD ? guild() : null), now: () => T0 });
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  it('offers the owner and admins entry first, the roles that can be chosen, and every task', async () => {
    const view = await console_.view(GUILD);
    assert.deepEqual(view.entries.map((e) => [e.name, e.owner, e.id]), [['Server owner and admins', true, null]]);
    assert.deepEqual(view.roles, [{ id: ROLE, name: 'Dispatcher' }], 'not @everyone, not a bot role');
    assert.equal(view.tasks.length, 29);
    assert.deepEqual(view.airlines, [{ id: h.panel.id, name: 'Test Air' }]);
  });

  it('posts a menu in the chosen channel with only the ticked tasks, edits it when they change, and not otherwise', async () => {
    const saved = await save();
    assert.equal(saved.entry.name, '@Dispatcher');
    assert.equal(chan().live.length, 1);
    assert.match(chan().live[0]!.payload.content, /What would you like to do\?[^]*For <@&555000000000000001> · Test Air/);
    assert.deepEqual(optionsOf(chan()), ['refresh'], 'receiving reports is not a menu choice');
    await menus.restore();
    assert.equal(chan().live[0]!.edits.length, 0, 'nothing changed, so a restart does not edit it');
    await save({ tasks: ['pay', 'refresh'] });
    assert.equal(chan().live.length, 1);
    assert.deepEqual(optionsOf(chan()), ['pay', 'refresh']);
  });

  it('moves the menu with the channel, posts it again if it was deleted, and takes it down when the role is removed', async () => {
    await save();
    await save({ channelId: NEW_CHANNEL });
    assert.deepEqual([chan().live.length, chan(NEW_CHANNEL).live.length], [0, 1]);
    chan(NEW_CHANNEL).deleteMessage(chan(NEW_CHANNEL).live[0]!.id);
    await save({ channelId: NEW_CHANNEL, tasks: ['release'] });
    assert.deepEqual(optionsOf(chan(NEW_CHANNEL)), ['release']);
    const id = h.store.findRoleAccess(GUILD, ROLE)!.id;
    await console_.remove(GUILD, id);
    assert.equal(chan(NEW_CHANNEL).live.length, 0);
    assert.equal(h.store.getRoleAccess(id), null);
  });

  it('posts a menu deleted by hand again when the same ticks are saved', async () => {
    await save();
    chan().deleteMessage(chan().live[0]!.id);
    await save();
    assert.equal(chan().live.length, 1, 'saving again brings it back, without a restart');
    await save();
    assert.equal(chan().live.length, 1, 'and does not post a second one');
  });

  it('posts one menu, not two, when it is updated twice at the same moment', async () => {
    await save();
    const id = h.store.findRoleAccess(GUILD, ROLE)!.id;
    h.store.setRoleMessage(id, null);
    chan().deleteMessage(chan().live[0]!.id);
    await Promise.all([menus.publish(id), menus.publish(id), menus.restore()]);
    assert.equal(chan().live.length, 1);
  });

  it('refuses what is missing, and saves none of it', async () => {
    const cases: Array<[Partial<Parameters<RoleConsole['save']>[0]>, RegExp]> = [
      [{ roleId: '999999999999999999' }, /Choose a Discord role first/],
      [{ roleId: OTHER_ROLE }, /Choose a Discord role first/],
      [{ roleId: GUILD }, /@everyone would let every member/],
      [{ panelIds: [] }, /Tick at least one airline/],
      [{ tasks: ['nonsense'] }, /Tick at least one thing/],
      [{ channelId: 'not-here' }, /Choose a channel/],
    ];
    for (const [over, message] of cases) await assert.rejects(save(over), message, JSON.stringify(over));
    assert.deepEqual(h.store.listRoleAccess(GUILD), []);
    chan().hiddenFrom.add('the-bot');
    await assert.rejects(save(), /I'm missing these permissions in that channel/);
    assert.deepEqual(h.store.listRoleAccess(GUILD), []);
  });

  it('needs only a channel for the owner and admins, and gives them every task', async () => {
    const saved = await save({ roleId: null, panelIds: [], tasks: [] });
    assert.equal(saved.entry.owner, true);
    assert.equal(optionsOf(chan()).length, 26, 'every task that is chosen from a menu');
    assert.equal(dropDowns(chan()), 2, 'a drop-down holds 25, so the tasks are shared between two, each group whole');
    assert.match(chan().live[0]!.payload.content, /the server owner and admins · every airline/);
  });

  it('keeps every menu inside what Discord allows', () => {
    const access = h.store.saveRoleAccess({ guildId: GUILD, roleId: null, channelId: MENU_CHANNEL, panelIds: [], tasks: [], now: T0 });
    const rows = menuMessage(h.store, access)!.components.map((r) => (r.toJSON() as unknown as { components: Array<{ custom_id: string; options: Array<{ label: string; description: string; value: string }> }> }).components[0]!);
    assert.ok(rows.length >= 1 && rows.length <= 5);
    assert.equal(new Set(rows.map((r) => r.custom_id)).size, rows.length, 'each drop-down has an ID of its own');
    for (const r of rows) assert.ok(r.options.length >= 1 && r.options.length <= 25);
    assert.equal(new Set(rows.flatMap((r) => r.options.map((o) => o.value))).size, rows.flatMap((r) => r.options).length, 'no task twice');
    for (const o of rows.flatMap((r) => r.options)) assert.ok(o.label.length <= 100 && o.description.length <= 100);
  });
});

/* ------------------------------------------------------------------ the screens behind the menu */

type Kind = 'button' | 'string' | 'role' | 'channel';
interface Shown {
  content: string;
  components: any[];
  files?: any[];
}

describe('the task screens', () => {
  let h: Harness;
  let d: DiscordHarness;
  let manager: FakeUser;
  let pilot: FakeUser;
  let accessId: number;
  const pid = () => h.panel.id;
  const panel = () => h.store.getPanel(pid())!;

  const guild = () => {
    const channels = new Map<string, any>();
    for (const id of [CHANNEL, MENU_CHANNEL, NEW_CHANNEL]) channels.set(id, { id, type: 0, permissionsFor: () => ({ has: () => true }) });
    return {
      id: GUILD,
      ownerId: '111111111111111111',
      channels: { cache: channels, fetch: async (id: string) => channels.get(id) ?? null },
      roles: { cache: new Map(), fetch: async (id: string) => ({ id, mentionable: true }) },
      members: { me: { id: 'the-bot' }, fetchMe: async () => ({ id: 'the-bot' }) },
    };
  };

  interface Who {
    user?: FakeUser;
    roles?: string[];
    admin?: boolean;
  }
  const base = (customId: string, o: Who, calls: { shown: Shown[]; modals: any[]; defers: any[] }) => {
    const i: any = {
      customId,
      user: o.user ?? manager,
      guild: guild(),
      guildId: GUILD,
      client: d.client,
      member: { roles: o.roles ?? [ROLE] },
      memberPermissions: { has: () => o.admin === true },
      deferred: false,
      replied: false,
      message: { edit: async () => undefined },
      deferReply: async (a: any) => {
        i.deferred = true;
        calls.defers.push(a);
      },
      deferUpdate: async () => {
        i.deferred = true;
      },
      editReply: async (p: Shown) => void calls.shown.push(p),
      update: async (p: Shown) => void calls.shown.push(p),
      reply: async (p: Shown) => {
        i.replied = true;
        calls.shown.push(p);
      },
      showModal: async (m: any) => void calls.modals.push(m.toJSON()),
    };
    return i;
  };
  const component = async (customId: string, kind: Kind = 'button', values: string[] = [], o: Who = {}) => {
    const calls = { shown: [] as Shown[], modals: [] as any[], defers: [] as any[] };
    const i = base(customId, o, calls);
    Object.assign(i, {
      values,
      isButton: () => kind === 'button',
      isStringSelectMenu: () => kind === 'string',
      isRoleSelectMenu: () => kind === 'role',
      isChannelSelectMenu: () => kind === 'channel',
      isModalSubmit: () => false,
    });
    await managerHandler.handle(d.ctx, i);
    await settle(40);
    const last = calls.shown.at(-1);
    return { ...calls, content: last?.content ?? '', components: last?.components ?? [], files: last?.files ?? [] };
  };
  type Screen = Awaited<ReturnType<typeof component>>;
  const submit = async (customId: string, f: { text?: Record<string, string>; choice?: Record<string, string>; channel?: Record<string, string>; role?: Record<string, string>; user?: FakeUser; file?: object }, o: Who = {}): Promise<Screen> => {
    const calls = { shown: [] as Shown[], modals: [] as any[], defers: [] as any[] };
    const i = base(customId, o, calls);
    const one = (v: unknown) => (v ? { first: () => v } : null);
    Object.assign(i, {
      isButton: () => false,
      isStringSelectMenu: () => false,
      isRoleSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isModalSubmit: () => true,
      isFromMessage: () => true,
      fields: {
        getTextInputValue: (id: string) => f.text?.[id] ?? '',
        getStringSelectValues: (id: string) => (f.choice?.[id] ? [f.choice[id]] : []),
        getSelectedChannels: (id: string) => one(f.channel?.[id] ? { id: f.channel[id] } : null),
        getSelectedRoles: (id: string) => one(f.role?.[id] ? { id: f.role[id] } : null),
        getSelectedUsers: () => one(f.user),
        getUploadedFiles: () => one(f.file),
      },
    });
    await managerHandler.handle(d.ctx, i);
    await settle(40);
    const last = calls.shown.at(-1);
    return { ...calls, content: last?.content ?? '', components: last?.components ?? [], files: last?.files ?? [] };
  };

  const parts = (components: any[]): any[] => components.flatMap((r: any) => r.toJSON().components);
  const labels = (s: Screen) => parts(s.components).map((c) => c.label ?? c.placeholder);
  /** The custom ID of the button with this label (or the drop-down with this hint). */
  const idOf = (s: Screen, label: string): string => {
    const found = parts(s.components).find((c) => (c.label ?? c.placeholder) === label);
    assert.ok(found, `no "${label}" among ${labels(s).join(' | ')}\n${s.content}`);
    return found.custom_id;
  };
  const click = (s: Screen, label: string, o: Who = {}) => component(idOf(s, label), 'button', [], o);
  const choose = (task: TaskId, o: Who = {}) => component(`mgr:menu:${accessId}`, 'string', [task], o);
  /** Open a pop-up from a button and give back its form ID. */
  const open = async (s: Screen, label: string): Promise<string> => {
    const pressed = await click(s, label);
    assert.equal(pressed.modals.length, 1, `${label} opens a form: ${pressed.content}`);
    return pressed.modals[0].custom_id;
  };

  const tick = (tasks: readonly TaskId[], panelIds = [pid()]) => (accessId = h.store.saveRoleAccess({ guildId: GUILD, roleId: ROLE, channelId: MENU_CHANNEL, panelIds, tasks, now: T0 }).id);

  /** No screen may speak of the commands that are gone, or be longer than Discord allows. */
  const clean = (s: Screen, what: string) => {
    assert.doesNotMatch(s.content, /\/setup|\/payroll|`(mode|role|channel|link|confirm|autocomplete|days|minutes|action):/, `${what}: ${s.content}`);
    assert.ok(s.content.length <= 2000, `${what}: ${s.content.length}`);
    assert.ok(s.components.length <= 5, `${what}: ${s.components.length} rows`);
    for (const row of s.components) {
      const items = row.toJSON().components;
      assert.ok(items.length <= 5, what);
      for (const c of items) if (c.options) assert.ok(c.options.length <= 25, what);
    }
  };

  beforeEach(async () => {
    h = await makeHarness();
    h.clock.now = T0;
    d = makeDiscordHarness(h, { fshub: true });
    manager = d.client.user(new FakeUser(MANAGER, 'morgan'));
    pilot = d.client.user(new FakeUser(PILOT, 'alex'));
    d.fshub!.pilots.set(1234, { id: 1234, name: 'Alex Smith', base: null, country: null });
    forgetScreens();
    tick(ALL_TASKS);
  });
  afterEach(async () => {
    await settle(40);
    await h.close();
  });

  it('opens every task privately, in plain words', async () => {
    for (const t of TASKS.filter((x) => x.menu)) {
      const s = await choose(t.id);
      assert.deepEqual(s.defers, [{ flags: 64 }], `${t.id} is shown only to the person who chose it`);
      assert.ok(s.content.length > 0, t.id);
      clean(s, t.id);
    }
  });

  it('is only for holders of the role (and admins), and only for ticked tasks', async () => {
    assert.match((await choose('refresh', { roles: [OTHER_ROLE] })).content, /This menu is for <@&555000000000000001>/);
    assert.match((await choose('refresh', { roles: [], admin: true })).content, /Update the flight list now · Test Air/);
    tick(['release']);
    assert.match((await choose('refresh')).content, /That task is not on this menu any more/);
  });

  it('checks again at Apply, so unticking a box stops a screen that is already open', async () => {
    const s = await choose('live');
    const check = await click(s, 'Turn off');
    assert.match(check.content, /Check before applying/);
    tick(['refresh']);
    const done = await click(check, 'Apply');
    assert.match(done.content, /You aren't allowed to do “Turn live flight tracking on or off” any more\. Nothing was changed\./);
    assert.equal(panel().liveTracking, true);
  });

  it('applies once however often Apply is pressed', async () => {
    const check = await click(await choose('live'), 'Turn off');
    const apply = idOf(check, 'Apply');
    const [a, b] = await Promise.all([component(apply), component(apply)]);
    assert.equal([a, b].filter((x) => /Saved/.test(x.content)).length, 1);
    assert.equal([a, b].filter((x) => /already done/.test(x.content)).length, 1);
    assert.equal(panel().liveTracking, false);
  });

  it('keeps a screen to the person who opened it, and says when it has expired', async () => {
    const check = await click(await choose('live'), 'Turn off');
    assert.match((await click(check, 'Apply', { user: pilot })).content, /This screen has expired/);
    h.clock.advance(31 * 60_000);
    assert.match((await click(check, 'Apply')).content, /This screen has expired/);
    assert.equal(panel().liveTracking, true);
  });

  it('asks which airline when the role covers more than one, and works on that one only', async () => {
    const second = h.store.createPanel({ guildId: GUILD, name: 'Second Air', prefix: 'SEC', channelId: NEW_CHANNEL, now: T0 });
    tick(ALL_TASKS, [pid(), second.id]);
    const asked = await choose('live');
    assert.match(asked.content, /Which airline\?/);
    const s = await component(idOf(asked, 'Choose the airline'), 'string', [String(second.id)]);
    assert.match(s.content, /Second Air/);
    await click(await click(s, 'Turn off'), 'Apply');
    assert.deepEqual([h.store.getPanel(second.id)!.liveTracking, panel().liveTracking], [false, true]);
  });

  it('refuses an airline the role does not cover, even if asked for', async () => {
    const second = h.store.createPanel({ guildId: GUILD, name: 'Second Air', prefix: 'SEC', channelId: NEW_CHANNEL, now: T0 });
    const third = h.store.createPanel({ guildId: GUILD, name: 'Third Air', prefix: 'THI', channelId: NEW_CHANNEL, now: T0 });
    tick(ALL_TASKS, [pid(), second.id]);
    const asked = await choose('live');
    const s = await component(idOf(asked, 'Choose the airline'), 'string', [String(third.id)]);
    assert.match(s.content, /You can no longer work on that airline/);
  });

  it('updates the flight list', async () => {
    const done = await click(await choose('refresh'), 'Apply');
    assert.match(done.content, /Redrew the \*\*Test Air\*\* panel/);
    clean(done, 'refresh');
  });

  it('changes how the panel looks, showing the change before it is made', async () => {
    const s = await choose('panel-look');
    const form = await open(s, 'Layout');
    const check = await submit(form, { choice: { mode: 'grid', dates: 'mdy' } });
    assert.match(check.content, /Layout: \*\*Grid\*\*, dates month first/);
    assert.equal(panel().layout, 'cards', 'nothing changes before Apply');
    const done = await click(check, 'Apply');
    assert.match(done.content, /✅ \*\*Saved\.\*\*\nLayout: \*\*Grid\*\* · dates month first/);
    clean(done, 'layout');
    assert.deepEqual([panel().layout, panel().gridDates], ['grid', 'mdy']);
    const days = await click(await submit(await open(await choose('panel-look'), 'Days shown'), { choice: { days: '3' } }), 'Apply');
    assert.match(days.content, /Days of flights shown: \*\*3\*\*/);
    const completed = await click(await submit(await open(await choose('panel-look'), 'Completed flights'), { choice: { where: 'channel' }, channel: { channel: NEW_CHANNEL } }), 'Apply');
    clean(completed, 'completed');
    assert.equal(panel().completedChannelId, NEW_CHANNEL);
  });

  it('chooses who can reserve', async () => {
    const pick = await click(await choose('panel-who'), 'Choose a role');
    const check = await component(idOf(pick, 'Which role may reserve?'), 'role', [OTHER_ROLE]);
    const done = await click(check, 'Apply');
    assert.match(done.content, new RegExp(`Who can reserve flights: <@&${OTHER_ROLE}>`));
    assert.equal(panel().requiredRoleId, OTHER_ROLE);
  });

  it('sets reminders and late departure warnings, and refuses a number that is not one', async () => {
    const reminders = await submit(await open(await choose('reminders'), 'Change'), { choice: { mode: 'role', cleanup: 'off' }, role: { role: OTHER_ROLE } });
    await click(reminders, 'Apply');
    assert.deepEqual([panel().reminderMode, panel().reminderRoleId, panel().reminderCleanup], ['role', OTHER_ROLE, false]);
    const bad = await submit(await open(await choose('departures'), 'Set the time'), { text: { minutes: 'soon' } });
    assert.match(bad.content, /has to be a whole number/);
    const good = await submit(await open(await choose('departures'), 'Set the time'), { text: { minutes: '45' } });
    clean(await click(good, 'Apply'), 'departures');
    assert.equal(panel().departWarningMinutes, 45);
  });

  it('turns flight numbers on only for an airline linked to FsHub, saying so otherwise', async () => {
    const refused = await click(await click(await choose('numbers'), 'Turn on'), 'Apply');
    assert.match(refused.content, /⚠️ .*FsHub/);
    clean(refused, 'numbers');
    assert.equal(panel().flightNumbers, false);
  });

  it('takes a pilot off a flight after showing who', async () => {
    h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK')]);
    h.jobs.reserve(h.jobs.open(pid())[0]!.job.id, [1], { discordId: PILOT, username: 'alex' });
    const s = await choose('release');
    const code = h.jobs.open(pid())[0]!.job.code;
    const check = await component(idOf(s, 'Choose the flight'), 'string', [`${code}|all`]);
    assert.match(check.content, new RegExp(`Remove <@${PILOT}> from \\*\\*${code}\\*\\*`));
    const done = await click(check, 'Apply');
    clean(done, 'release');
    assert.equal(h.jobs.open(pid())[0]!.legs[0]!.holder, null);
  });

  describe('completing a flight as a diversion', () => {
    const flightKey = 'dv';
    const airports = (s: Screen) => parts(s.components).find((c) => c.placeholder === 'Choose the flight');
    const holdFlight = (over: Parameters<typeof sj>[2] = {}, chain = 'KORD-VHHH') => {
      h.jobs.sync(pid(), [sj(flightKey, chain, { availableFrom: T0 - HOUR, deadline: T0 + 12 * HOUR, aircraft: 'A359', ...over })]);
      const id = h.store.listJobs(pid()).find((j) => j.sourceKey === flightKey)!.id;
      h.jobs.reserve(id, chain.split('-').slice(1).map((_, n) => n + 1), { discordId: PILOT, username: 'alex' });
      return id;
    };
    /** Choose the flight, give the airport, and come back with the "Check before applying" screen. */
    const toCheck = async (id: number, text: string) => {
      const picked = await component(idOf(await choose('divert'), 'Choose the flight'), 'string', [String(id)]);
      assert.equal(picked.modals.length, 1, picked.content);
      return submit(picked.modals[0].custom_id, { text: { airports: text } });
    };

    it('lists the flights one pilot holds that have started, and not an open one, a shared one or one that has not started', async () => {
      assert.match((await choose('divert')).content, /No flight is waiting to be completed/);
      const mine = holdFlight();
      h.jobs.sync(pid(), [sj(flightKey, 'KORD-VHHH', { availableFrom: T0 - HOUR, deadline: T0 + 12 * HOUR }), sj('open', 'EGLL-EGKK', { deadline: T0 + 12 * HOUR }), sj('later', 'EGLL-EGKK', { availableFrom: T0 + 5 * HOUR, deadline: T0 + 12 * HOUR }), sj('two', 'EGLL-EGKK-EGCC', { deadline: T0 + 12 * HOUR })]);
      const later = h.store.listJobs(pid()).find((j) => j.sourceKey === 'later')!.id;
      h.jobs.reserve(later, [1], { discordId: PILOT, username: 'alex' });
      const two = h.store.listJobs(pid()).find((j) => j.sourceKey === 'two')!.id;
      h.jobs.reserve(two, [1], { discordId: PILOT, username: 'alex' });
      h.jobs.reserve(two, [2], { discordId: MANAGER, username: 'morgan' });
      const s = await choose('divert');
      clean(s, 'divert');
      assert.deepEqual(airports(s).options.map((o: any) => o.value), [String(mine)], 'only the flight one pilot holds in full, and that has started');
      assert.match(airports(s).options[0].label, /KORD → VHHH · alex/);
    });

    it('shows what it will do, and does nothing until Apply', async () => {
      const id = holdFlight();
      const check = await toCheck(id, 'rjtt');
      assert.match(check.content, new RegExp(`Check before applying[^]*Complete \\*\\*[A-Z0-9-]+\\*\\* \\(KORD → VHHH\\) for <@${PILOT}> as a flight that diverted via \\*\\*RJTT\\*\\*`));
      assert.match(check.content, /nothing is checked against FsHub/);
      assert.equal(h.store.getJob(id)!.completedAt, null);
      assert.equal(pilot.dms.length, 0);
    });

    it('completes it for the pilot, keeps where it diverted, pins it, and tells the pilot', async () => {
      const id = holdFlight();
      const check = await toCheck(id, 'RJTT');
      const done = await click(check, 'Complete it');
      clean(done, 'divert');
      assert.match(done.content, new RegExp(`✅ \\*\\*[A-Z0-9-]+\\*\\* \\(KORD → VHHH\\) is completed for <@${PILOT}> as a flight that diverted via \\*\\*RJTT\\*\\*`));
      assert.match(done.content, /They have been told in a private message/);
      const j = h.store.getJob(id)!;
      assert.deepEqual([j.status, j.completedBy, j.completedVia, j.divertVia], ['expired', PILOT, 'manager', 'RJTT']);
      assert.ok(j.completedAt !== null);
      assert.equal(h.store.listFshubUsed(pid()).size, 0, 'no FsHub flight is used up by it');
      assert.match(pilot.lastText, new RegExp(`A manager \\(<@${MANAGER}>\\) marked your flight \\*\\*${j.code}\\*\\* \\(KORD → VHHH\\)[^]*diverted via \\*\\*RJTT\\*\\*`));
      // Done: it leaves the list, and pressing Apply again changes nothing.
      assert.match((await choose('divert')).content, /No flight is waiting to be completed/);
      assert.match((await click(check, 'Complete it')).content, /already done|expired|no longer open/);
      assert.equal(pilot.dms.length, 1, 'the pilot is told once');
    });

    it('stays completed when the sheet is never ticked, which is what a pilot\'s own completion does not', async () => {
      const id = holdFlight();
      await click(await toCheck(id, 'RJTT'), 'Complete it');
      h.clock.advance(3 * HOUR);
      h.jobs.sync(pid(), [sj(flightKey, 'KORD-VHHH', { availableFrom: T0 - HOUR, deadline: T0 + 12 * HOUR, aircraft: 'A359', completed: false })]);
      const j = h.store.getJob(id)!;
      assert.deepEqual([j.status, j.completedVia, j.divertVia], ['expired', 'manager', 'RJTT'], 'the sheet that still shows the box empty does not undo it');
    });

    it('keeps where it diverted when the sheet then shows the flight ticked, or says nothing about completion', async () => {
      const id = holdFlight();
      await click(await toCheck(id, 'RJTT'), 'Complete it');
      h.jobs.sync(pid(), [sj(flightKey, 'KORD-VHHH', { availableFrom: T0 - HOUR, deadline: T0 + 12 * HOUR, aircraft: 'A359', completed: true })]);
      assert.deepEqual([h.store.getJob(id)!.completedVia, h.store.getJob(id)!.divertVia], ['manager', 'RJTT']);
      h.jobs.sync(pid(), [sj(flightKey, 'KORD-VHHH', { availableFrom: T0 - HOUR, deadline: T0 + 12 * HOUR, aircraft: 'A359' })]);
      assert.equal(h.store.getJob(id)!.divertVia, 'RJTT');
    });

    it('takes two airports, and refuses anything else, in words', async () => {
      const id = holdFlight();
      const two = await toCheck(id, 'rjtt, RJAA');
      assert.match(two.content, /diverted via \*\*RJTT, RJAA\*\*/);
      for (const [text, words] of [
        ['', /Say which airport it diverted to/],
        ['Tokyo', /“TOKYO” isn't an airport code/],
        ['RJTT RJAA PANC', /at most 2 airports/],
        ['VHHH', /VHHH is where the flight was to end/],
      ] as const) {
        const refused = await toCheck(id, text);
        assert.match(refused.content, words, text);
        assert.equal(h.store.getJob(id)!.completedAt, null);
      }
    });

    it('ticks the airline\'s sheet first for a one-leg flight, and does not complete a flight the sheet refuses', async () => {
      const id = holdFlight();
      const ticked: unknown[][] = [];
      let refuse = true;
      d.ctx.writeback = {
        enabledFor: () => true,
        complete: async (...a: unknown[]) => {
          if (refuse) throw new WriteBackError('CONFLICT', 'The sheet names **Someone Else** for that flight, so I haven\'t ticked it.', 'Someone Else');
          ticked.push(a);
        },
      } as unknown as SheetWriteBack;
      const check = await toCheck(id, 'RJTT');
      const refused = await click(check, 'Complete it');
      assert.match(refused.content, /⚠️ \*\*[A-Z0-9-]+\*\* isn't completed: The sheet names \*\*Someone Else\*\*/);
      assert.deepEqual([h.store.getJob(id)!.completedAt, pilot.dms.length], [null, 0], 'nothing changed and nobody was told');
      refuse = false;
      const done = await click(await toCheck(id, 'RJTT'), 'Complete it');
      assert.match(done.content, /It is ticked in the airline's sheet too/);
      assert.equal(ticked.length, 1);
      assert.equal(ticked[0]![1], h.store.getJob(id)!.sourceKey);
      assert.equal(h.store.getJob(id)!.completedVia, 'manager');
    });

    it('completes a flight with several legs in the panel only, and says the sheet was not ticked', async () => {
      const id = holdFlight({}, 'KORD-PANC-VHHH');
      const ticked: unknown[] = [];
      d.ctx.writeback = { enabledFor: () => true, complete: async () => void ticked.push(1) } as unknown as SheetWriteBack;
      const done = await click(await toCheck(id, 'RJTT'), 'Complete it');
      assert.match(done.content, /✅/);
      assert.equal(ticked.length, 0, 'a sheet row is one leg');
      assert.equal(h.store.getJob(id)!.completedVia, 'manager');
    });

    it('says so when the pilot cannot be sent a private message, and still completes it', async () => {
      const id = holdFlight();
      pilot.failDms = true;
      const done = await click(await toCheck(id, 'RJTT'), 'Complete it');
      assert.match(done.content, /✅[^]*I couldn't send them a private message, so they haven't been told/);
      assert.equal(h.store.getJob(id)!.completedVia, 'manager');
    });

    it('refuses a flight that was released or completed since the list was drawn', async () => {
      const id = holdFlight();
      const check = await toCheck(id, 'RJTT');
      h.jobs.adminRelease(panel(), h.store.getJob(id)!.code);
      const done = await click(check, 'Complete it');
      assert.match(done.content, /⚠️ That flight is no longer one that can be completed this way, so nothing was changed\./);
      assert.equal(h.store.getJob(id)!.completedAt, null);
    });

    it('is only for those who have the task ticked', async () => {
      holdFlight();
      tick(['refresh']);
      assert.match((await choose('divert')).content, /That task is not on this menu any more/);
    });
  });

  it('takes a ferry flight off too, after showing whose it is, and tells the pilot', async () => {
    const ferry = h.store.createFerry({ panelId: pid(), discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: 'G-AAAA', serial: 11, requestedAt: h.clock.now });
    const cleared: unknown[] = [];
    const writeback = { enabledFor: () => true, ferryTab: async () => '7', clearFerry: async (...a: unknown[]) => (cleared.push(a), true) } as unknown as FerrySheetWriter;
    const service = new FerryService({ store: h.store, writeback, airports: { coords: async () => new Map() }, aircraft: null, logbooks: null, facts: null, tell: async () => true, toManagers: async () => {}, now: () => h.clock.now });
    d.ctx.ferries = new FerryDesk(service, d.client as unknown as Client, () => h.clock.now);
    const s = await choose('release');
    const pick = parts(s.components).find((c) => c.placeholder === 'Choose the flight');
    assert.deepEqual(pick.options.map((o: any) => [o.value, o.label]), [[`ferry|${ferry.id}`, 'Ferry EGLL → LSZH · A320 G-AAAA · alex · waiting']]);
    const check = await component(idOf(s, 'Choose the flight'), 'string', [`ferry|${ferry.id}`]);
    assert.match(check.content, new RegExp(`Remove <@${PILOT}>'s ferry flight \\*\\*EGLL → LSZH\\*\\*`));
    assert.match(check.content, /comes off the Ferry Flights tab, and they are told/);
    assert.equal(h.store.getFerry(ferry.id)!.status, 'pending', 'nothing before Apply');
    const done = await click(check, 'Apply');
    assert.match(done.content, /✅ Removed the ferry flight \*\*EGLL → LSZH\*\*\. It is off the sheet, and the pilot has been told\./);
    assert.deepEqual([h.store.getFerry(ferry.id)!.status, h.store.getFerry(ferry.id)!.decidedBy, cleared.length], ['cancelled', MANAGER, 1]);
    assert.match(pilot.lastText, /Your ferry \*\*EGLL → LSZH\*\* \(A320 G-AAAA\) was removed by your airline's management/);
    const again = await choose('release');
    assert.match(again.content, /Nobody holds a flight right now, and no ferry flight is waiting or approved\./);
    // Applying a second time, or from a list that was out of date, changes nothing.
    assert.match((await click(check, 'Apply')).content, /already done|expired|no longer open/);
  });

  it('puts a ferry flight a pilot took from the sheet back to OPEN, rather than clearing it, and says so', async () => {
    const ferry = h.store.createFerry({ panelId: pid(), discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: 'G-AAAA', serial: 11, requestedAt: h.clock.now });
    h.store.updateFerry(ferry.id, { status: 'approved', decidedBy: 'sheet', deadline: h.clock.now + 48 * HOUR });
    const reopened: unknown[] = [];
    const writeback = { enabledFor: () => true, ferryTab: async () => '7', giveBackFerry: async (...a: unknown[]) => (reopened.push(a), 'reopened' as const), clearFerry: async () => assert.fail('a row a manager made is not cleared') } as unknown as FerrySheetWriter;
    const service = new FerryService({ store: h.store, writeback, airports: { coords: async () => new Map() }, aircraft: null, logbooks: null, facts: null, tell: async () => true, toManagers: async () => {}, now: () => h.clock.now });
    d.ctx.ferries = new FerryDesk(service, d.client as unknown as Client, () => h.clock.now);
    const s = await choose('release');
    assert.deepEqual(parts(s.components).find((c) => c.placeholder === 'Choose the flight').options.map((o: any) => o.label), ['Ferry EGLL → LSZH · A320 G-AAAA · alex · taken']);
    const check = await component(idOf(s, 'Choose the flight'), 'string', [`ferry|${ferry.id}`]);
    assert.match(check.content, /It goes back to OPEN on the Ferry Flights tab \(or comes off it, if its time limit has passed\), and they are told/);
    const done = await click(check, 'Apply');
    assert.match(done.content, /Took the pilot off the ferry flight \*\*EGLL → LSZH\*\*\. It is OPEN on the sheet again, and the pilot has been told\./);
    assert.equal(reopened.length, 1);
    assert.match(pilot.lastText, /removed by your airline's management[\s\S]*it is OPEN on the sheet again/);
  });

  it('manages ferry flights from the menu: lists open and held ones, removes, changes a route and gives one to a pilot', async () => {
    tick(['ferry']);
    const calls: string[] = [];
    const lone = { row: 2, dep: 'EGLL', arr: 'LSZH', aircraft: 'A320', tail: null, nm: 340, landBy: h.clock.now + 24 * HOUR, lapsed: false };
    const held = h.store.createFerry({ panelId: pid(), discordId: PILOT, username: 'alex', fshubId: 1001, pilotName: 'Alex', dep: 'EGLL', arr: 'LFPG', aircraft: 'A320', tail: 'G-AAAA', serial: 11, requestedAt: h.clock.now });
    h.store.updateFerry(held.id, { status: 'approved', decidedBy: 'sheet', deadline: h.clock.now + 24 * HOUR });
    const service = {
      unavailable: () => null,
      openFerries: async () => [lone],
      unknownAirports: async (codes: string[]) => codes.filter((c) => c === 'ZZZZ'),
      removeOpen: async (_p: unknown, o: { row: number }) => void calls.push(`remove ${o.row}`),
      changeOpenRoute: async (_p: unknown, o: { row: number }, dep: string, arr: string) => void calls.push(`route ${o.row} ${dep}-${arr}`),
    };
    d.ctx.ferries = {
      service,
      assignOpen: async (_c: unknown, _p: unknown, o: { row: number }, user: { id: string }) => (calls.push(`assign ${o.row} ${user.id}`), { ferry: { dep: 'EGLL', arr: 'LSZH' }, told: true }),
      changeHeldRoute: async (_c: unknown, fe: { id: number }, dep: string, arr: string) => (calls.push(`held ${fe.id} ${dep}-${arr}`), { ferry: { dep, arr }, told: true }),
      withdraw: async () => (calls.push('withdraw'), 'reopened'),
    } as never;

    const s = await choose('ferry');
    const pick = parts(s.components).find((c) => c.placeholder === 'Choose the ferry flight');
    assert.deepEqual(pick.options.map((o: any) => o.label), ['OPEN · EGLL → LSZH · A320', 'alex · EGLL → LFPG · A320 G-AAAA · taken']);

    // An open ferry: give it to a pilot, change its route, remove it.
    const detail = await component(idOf(s, 'Choose the ferry flight'), 'string', [pick.options[0].value]);
    assert.deepEqual(labels(detail), ['Give to a pilot', 'Change route', 'Remove', 'Back', 'Close']);
    assert.match(detail.content, /\*\*OPEN\*\* ferry flight \*\*EGLL → LSZH\*\* in the \*\*A320\*\*, 340 nm\. Nobody has taken it\.[\s\S]*It has to be landed by <t:\d+:F>/);
    const give = await submit(await open(detail, 'Give to a pilot'), { user: pilot });
    assert.match(give.content, new RegExp(`Give the open ferry flight \\*\\*EGLL → LSZH\\*\\* to <@${PILOT}>\\?`));
    assert.deepEqual(calls, [], 'nothing before Apply');
    assert.match((await click(give, 'Apply')).content, new RegExp(`✅ \\*\\*EGLL → LSZH\\*\\* is now <@${PILOT}>'s\\. They have been told\\.`));
    const bad = await submit(await open(detail, 'Change route'), { text: { dep: 'EGLL', arr: 'ZZZZ' } });
    assert.match(bad.content, /I don't know an airport called ZZZZ/);
    const same = await submit(await open(detail, 'Change route'), { text: { dep: 'EGLL', arr: 'EGLL' } });
    assert.match(same.content, /different airport/);
    const route = await submit(await open(detail, 'Change route'), { text: { dep: 'egll', arr: 'lfpg' } });
    assert.match(route.content, /Change the ferry flight \*\*EGLL → LSZH\*\* to \*\*EGLL → LFPG\*\*\?[\s\S]*Nobody has taken it, so nobody is told/);
    assert.match((await click(route, 'Apply')).content, /The open ferry flight is now \*\*EGLL → LFPG\*\*/);
    const gone = await click(detail, 'Remove');
    assert.match(gone.content, /Remove the open ferry flight \*\*EGLL → LSZH\*\*\?[\s\S]*Its row on the Ferry Flights tab is emptied/);
    assert.match((await click(gone, 'Apply')).content, /Removed the open ferry flight \*\*EGLL → LSZH\*\*\. Its row is empty again/);
    assert.deepEqual(calls, [`assign 2 ${PILOT}`, 'route 2 EGLL-LFPG', 'remove 2']);

    // A ferry a pilot holds: change its route, or take the pilot off.
    const taken = await component(idOf(await choose('ferry'), 'Choose the ferry flight'), 'string', [pick.options[1].value]);
    assert.deepEqual(labels(taken), ['Change route', 'Remove', 'Back', 'Close']);
    assert.match(taken.content, new RegExp(`\\*\\*EGLL → LFPG\\*\\* in the \\*\\*A320 G-AAAA\\*\\*, held by <@${PILOT}>`));
    const held2 = await submit(await open(taken, 'Change route'), { text: { dep: 'EGLL', arr: 'EGKK' } });
    assert.match(held2.content, /the pilot is told: they have to fly the new route/);
    assert.match((await click(held2, 'Apply')).content, /The ferry flight is now \*\*EGLL → EGKK\*\*\. The pilot has been told/);
    const off = await click(taken, 'Remove');
    assert.match(off.content, /It goes back to OPEN on the Ferry Flights tab \(or comes off it, if its time limit has passed\)/);
    assert.match((await click(off, 'Apply')).content, /It is OPEN on the sheet again, and the pilot has been told/);
    assert.deepEqual(calls.slice(3), [`held ${held.id} EGLL-EGKK`, 'withdraw']);
  });

  it("corrects a pilot's FsHub ID, and tells the pilot who did it", async () => {
    const check = await submit(await open(await choose('pilot-id'), 'Choose the pilot'), { user: pilot, text: { id: '1234' } });
    assert.match(check.content, new RegExp(`Set the FsHub ID of <@${PILOT}> to \`1234\``));
    await click(check, 'Apply');
    assert.equal(h.store.getPilotId(PILOT), 1234);
    assert.match(pilot.lastText, new RegExp(`A manager \\(<@${MANAGER}>\\) set your FsHub pilot ID`));
  });

  it('uploads a flight list, and gives an example file', async () => {
    const csvFile = 'id,legs,aircraft\nA1,EGLL-EGKK,A20N\nA2,EGLL-EGCC,A320\n';
    d.ctx.fetchFn = (async () => new Response(csvFile)) as typeof fetch;
    const s = await choose('import');
    const example = await click(s, 'Get an example file');
    assert.deepEqual(example.files.map((f: any) => f.name), ['sample-flights.csv']);
    const check = await submit(await open(await choose('import'), 'Upload a file'), { file: { name: 'flights.csv', size: csvFile.length, url: 'https://cdn.discordapp.com/ephemeral-attachments/1/2/flights.csv' } });
    clean(await click(check, 'Apply'), 'import');
    assert.equal(h.jobs.open(pid()).length, 2);
  });

  /* ---- Clear sheet and Import schedule: the airline's schedule in a pretend Google Sheet that the bot can write to and read back ---- */

  const SCHEDULE_HEADER = ['Flight No', 'Route', 'Distance (NM)', 'Date', 'Week #', 'Landing Window Zulu', 'Landing Window US Central', 'Pilot', 'Aircraft', 'Flight Completed (by Pilot)', 'Pilot Paid', 'Profit Made', 'Pilot Pay'];
  const scheduleRow = (route: string, date: string, o: { pilot?: string; done?: boolean; paid?: boolean; pay?: string } = {}): string[] => [
    '', route, '', date, 'Week 2', '0600-2359z', 'Thu 0000 - Thu 1759 CT', o.pilot ?? '', 'A320', o.done ? 'TRUE' : 'FALSE', o.paid ? 'TRUE' : 'FALSE', '', o.pay ?? '',
  ];
  /** The contract's file: one Saturday flight of the week the sheet has already, three flights of the week after, two of the week after that. */
  const NOV_FILE = [
    'departure,arrival,landing_slot_start_time,landing_slot_end_time,payload_type,payload_amount',
    'KORD,KSFO,2026-11-14T12:00:00Z,2026-11-15T05:59:59Z,cargo,64100',
    'EFHK,EBBR,2026-11-15T06:00:00Z,2026-11-15T23:59:59Z,passengers,313',
    'LIRF,EGLL,2026-11-15T06:00:00Z,2026-11-15T23:59:59Z,passengers,189',
    'KMIA,KORD,2026-11-17T12:00:00Z,2026-11-18T05:59:59Z,passengers,200',
    'EGLL,LFPG,2026-11-22T06:00:00Z,2026-11-22T23:59:59Z,passengers,150',
    'EGLL,EGKK,2026-11-22T06:00:00Z,2026-11-22T23:59:59Z,cargo,12000',
  ].join('\n');
  const FILE_URL = 'https://cdn.discordapp.com/ephemeral-attachments/1/2/schedule.csv';

  const withSheet = (o: { file?: string; key?: boolean } = {}) => {
    const { account, publicKey } = makeServiceAccount();
    const g = new FakeGoogle(publicKey);
    // two flights that have been flown (one of them paid) and three still to fly
    g.values = [
      SCHEDULE_HEADER,
      scheduleRow('EGLL-EGCC', '11/12/2026', { pilot: 'Alex Smith', done: true, paid: true, pay: '$300.00' }),
      scheduleRow('EGCC-EGLL', '11/13/2026', { pilot: 'Sam Jones', done: true, pay: '$250.00' }),
      scheduleRow('EGLL-EGKK', '11/13/2026'),
      scheduleRow('EGKK-EGLL', '11/13/2026'),
      scheduleRow('EGLL-EGPH', '11/13/2026'),
    ];
    g.formulas.set('M3', '=L3*0.15'); // the pay of one flight is worked out by the sheet
    const wb = new SheetWriteBack(new SheetsApi(tokenProvider(account, g.fetchFn, () => h.clock.now), g.fetchFn), account.email, { now: () => h.clock.now, settleMs: 0 });
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      // the public copy of the tab (what the hourly read sees), and a file attached in Discord
      if (url.startsWith('https://docs.google.com/spreadsheets/d/')) return new Response(toCsv(g.values), { status: 200, headers: { 'content-type': 'text/csv' } });
      if (url.startsWith('https://cdn.discordapp.com/')) return new Response(o.file ?? NOV_FILE);
      return g.fetchFn(input, init);
    }) as typeof fetch;
    h.store.updatePanel(pid(), { sheetId: SHEET_ID, sheetGid: String(TAB_GID) });
    d = makeDiscordHarness(h, { fshub: true, writeback: o.key === false ? null : wb, fetchFn });
    return g;
  };
  const sheetJson = (g: FakeGoogle) => JSON.stringify([g.values, [...g.formulas]]);
  const bytesOf = (f: any): string => (f.attachment as Buffer).toString('utf8');

  it('clears the sheet only after showing what will go, keeps the headings and formulas, closes the panel’s flights and attaches a copy', async () => {
    const g = withSheet();
    await d.ctx.refresher.refresh(panel());
    assert.equal(h.jobs.open(pid()).length, 3);

    const home = await choose('clear-sheet');
    clean(home, 'clear-sheet home');
    assert.match(home.content, /The sheet has \*\*5 flights\*\* in it now/);
    assert.match(home.content, /The panel has 3 open flights, and they are closed too/);
    assert.deepEqual(labels(home), ['Clear the sheet…', 'Cancel']);
    const check = await click(home, 'Clear the sheet…');
    clean(check, 'clear-sheet check');
    assert.match(check.content, /Check before applying/);
    assert.match(check.content, /\*\*5 flights\*\* will be removed from the sheet with everything typed against them/);
    assert.match(check.content, /\*\*1 flight\*\* has a pilot pay in the sheet that is \*\*not ticked as paid\*\*/);
    assert.match(check.content, /heading row, formatting, colours and formulas stay/);
    assert.match(check.content, /cannot be undone/);
    assert.equal(g.clears.length, 0, 'nothing is done before the button is pressed');
    assert.equal(h.jobs.open(pid()).length, 3);

    const done = await click(check, 'Clear the sheet');
    clean(done, 'clear-sheet done');
    assert.match(done.content, /✅ \*\*Sheet cleared\.\*\* 5 flights removed/);
    assert.match(done.content, /3 open flights were closed/);
    assert.deepEqual(done.files.map((f: any) => f.name), ['schedule-before-clear-2026-11-11.csv']);
    assert.match(bytesOf(done.files[0]), /Alex Smith/, 'the copy is the sheet as it was');
    assert.match(bytesOf(done.files[0]), /Route,/);
    assert.deepEqual(g.values[0], SCHEDULE_HEADER);
    assert.equal(g.cell('B2'), '');
    assert.equal(g.cell('H3'), '');
    assert.equal(g.cell('M3'), '$250.00', 'a cell the sheet works out itself is left');
    assert.equal(g.formulas.get('M3'), '=L3*0.15');
    assert.equal(h.jobs.open(pid()).length, 0, 'the panel no longer lists flights that are not in the sheet');

    const again = await click(check, 'Clear the sheet');
    assert.match(again.content, /already done/);
    assert.equal(g.clears.length, 1);
  });

  it('tells the pilots holding a flight when the sheet is cleared', async () => {
    withSheet();
    await d.ctx.refresher.refresh(panel());
    const open = h.jobs.open(pid())[0]!;
    h.jobs.reserve(open.job.id, [1], { discordId: PILOT, username: 'alex' });
    const check = await click(await choose('clear-sheet'), 'Clear the sheet…');
    assert.match(check.content, /the 1 pilot holding a flight is told/);
    const done = await click(check, 'Clear the sheet');
    assert.match(done.content, /3 open flights were closed, and 1 pilot told their reservation was released/);
    assert.deepEqual(h.emitted.filter((e) => e.type === 'released').map((e: any) => e.notice.discordId), [PILOT]);
  });

  it('will not clear a sheet it cannot write to, and says why', async () => {
    withSheet({ key: false });
    assert.match((await choose('clear-sheet')).content, /this bot has no Google key/);
    withSheet();
    h.store.updatePanel(pid(), { writeback: false });
    assert.match((await choose('clear-sheet')).content, /Writing into the sheet is turned off/);
    h.store.updatePanel(pid(), { writeback: true, sheetId: null });
    assert.match((await choose('clear-sheet')).content, /doesn't read its flights from a Google Sheet/);
  });

  it('adds the schedule file one week at a time, and says the file is old once every week is in', async () => {
    const g = withSheet();
    await d.ctx.refresher.refresh(panel());
    const before = h.jobs.open(pid()).length;

    const s = await choose('import-schedule');
    clean(s, 'import-schedule home');
    assert.deepEqual(labels(s), ['Upload the CSV file', 'Close']);
    const form = await open(s, 'Upload the CSV file');
    const check = await submit(form, { file: { name: 'schedule.csv', size: NOV_FILE.length, url: FILE_URL } });
    clean(check, 'import-schedule week 1');
    assert.match(check.content, /Check before applying/);
    assert.match(check.content, /Add \*\*Sun 15 Nov to Sat 21 Nov\*\* \(Week 3\) from \*\*schedule\.csv\*\* to the sheet\?/);
    assert.match(check.content, /\*\*3 flights\*\* \(3 passenger, 0 cargo\).* rows 7 to 9/);
    assert.match(check.content, /1 flight in the file belongs to weeks the sheet already has, and is not added/);
    assert.match(check.content, /1 more week in the file after this one, starting Sun 22 Nov/);
    assert.equal(g.writes.length, 0, 'nothing is written before the button is pressed');

    const done = await click(check, 'Import this week');
    clean(done, 'import-schedule done');
    assert.match(done.content, /✅ \*\*Added 3 flights\*\* for \*\*Sun 15 Nov to Sat 21 Nov\*\* \(Week 3\) to rows 7 to 9 of the sheet/);
    assert.match(done.content, /1 more week in the file, the next starting Sun 22 Nov/);
    assert.deepEqual([g.cell('B7'), g.cell('D7'), g.cell('E7'), g.cell('F7')], ['EFHK-EBBR', '11/15/2026', 'Week 3', '0600-2359z']);
    assert.equal(g.cell('B9'), 'KMIA-KORD');
    assert.equal(h.jobs.open(pid()).length, before + 3, 'the panel has the new flights straight away');
    assert.ok(labels(done).includes('Import the next week'));

    const next = await click(done, 'Import the next week');
    assert.match(next.content, /\(Week 4\)/);
    assert.match(next.content, /\*\*2 flights\*\* \(1 passenger, 1 cargo\).* rows 10 to 11/);
    assert.match(next.content, /This is the last week in the file/);
    const last = await click(next, 'Import this week');
    assert.match(last.content, /That was the last week in the file/);
    assert.deepEqual(labels(last), ['Done'], 'nothing more to do with this file');
    assert.equal(g.cell('B11'), 'EGLL-EGKK');

    // the same file again: nothing is changed, and the person is told it is old
    const frozen = sheetJson(g);
    const writes = g.writes.length;
    const again = await submit(await open(await choose('import-schedule'), 'Upload the CSV file'), { file: { name: 'schedule.csv', size: NOV_FILE.length, url: FILE_URL } });
    clean(again, 'import-schedule old');
    assert.match(again.content, /⚠️ \*\*This schedule is old\.\*\*/);
    assert.match(again.content, /check the CSV file/i);
    assert.match(again.content, /6 flights, with landing windows from Sat 14 Nov to Sun 22 Nov/);
    assert.match(again.content, /already has flights up to Sun 22 Nov/);
    assert.deepEqual(labels(again), ['Upload a different file', 'Close']);
    assert.equal(sheetJson(g), frozen);
    assert.equal(g.writes.length, writes);
  });

  it('refuses a file that is not the schedule, changing nothing', async () => {
    const g = withSheet({ file: 'route,date\nKORD-KSFO,11/15/2026\n' });
    const frozen = sheetJson(g);
    const bad = await submit(await open(await choose('import-schedule'), 'Upload the CSV file'), { file: { name: 'other.csv', size: 40, url: FILE_URL } });
    clean(bad, 'import-schedule bad file');
    assert.match(bad.content, /doesn't look like the schedule file from Aeroconomy/);
    assert.deepEqual(labels(bad), ['Try another file', 'Close']);
    const elsewhere = await submit(await open(await choose('import-schedule'), 'Upload the CSV file'), { file: { name: 'x.csv', size: 40, url: 'https://example.com/x.csv' } });
    assert.match(elsewhere.content, /only read files uploaded to Discord/);
    const huge = await submit(await open(await choose('import-schedule'), 'Upload the CSV file'), { file: { name: 'x.csv', size: 5_000_000, url: FILE_URL } });
    assert.match(huge.content, /larger than 1024 KB/);
    assert.equal(sheetJson(g), frozen);
    assert.equal(g.writes.length, 0);
  });

  it('will not import into a sheet it cannot write to, and says why', async () => {
    withSheet({ key: false });
    assert.match((await choose('import-schedule')).content, /this bot has no Google key/);
  });

  describe('cancelling a flight', () => {
    const PICK = 'A flight with a pilot';
    /** The open flight EGLL-EGKK, which is row 4 of the sheet the tests use. */
    const flightRow4 = () => h.jobs.open(pid()).find((v) => v.legs[0]!.dep === 'EGLL' && v.legs[0]!.arr === 'EGKK')!;
    const alexReserves = (id: number) => h.jobs.reserve(id, [1], { discordId: PILOT, username: 'alex' });
    const WHY = 'Choose the reason';
    /** The answer to "why is it cancelled?": the value of one of the drop-down's choices. */
    const because = (why: Screen, value: string) => component(idOf(why, WHY), 'string', [value]);

    it('shows who is told and what the sheet gets, does nothing until the button, then marks the sheet, takes the pilot off and tells them', async () => {
      const g = withSheet();
      const alex = d.client.user(new FakeUser(PILOT, 'alex'));
      await d.ctx.refresher.refresh(panel());
      const flight = flightRow4();
      alexReserves(flight.job.id);
      const code = flight.job.code;

      const home = await choose('cancel-flight');
      clean(home, 'cancel home');
      assert.match(home.content, /Choose the flight to cancel, or type its ID/);
      assert.deepEqual(labels(home), [PICK, 'Type a flight ID', 'Close']);
      const list = parts(home.components).find((c) => c.placeholder === PICK);
      assert.deepEqual(list.options.map((o: any) => o.value), [String(flight.job.id)], 'only the flight with a pilot is listed');
      assert.match(list.options[0].label, /EGLL → EGKK · alex/);

      const why = await component(idOf(home, PICK), 'string', [String(flight.job.id)]);
      clean(why, 'cancel why');
      assert.match(why.content, new RegExp(`Why is \\*\\*${code}\\*\\* \\(EGLL → EGKK\\) being cancelled\\?`));
      assert.deepEqual(parts(why.components).find((c) => c.placeholder === WHY).options.map((o: any) => o.label), ['Not enough staffing', 'Sim issues', 'Other']);
      assert.deepEqual(labels(why), [WHY, 'Go back', 'Keep the flight']);
      assert.equal(g.cell('H4'), '', 'nothing is written while the reason is asked');
      const check = await because(why, 'staffing');
      clean(check, 'cancel check');
      assert.match(check.content, /Check before applying/);
      assert.match(check.content, new RegExp(`Cancel \\*\\*${code}\\*\\* \\(EGLL → EGKK\\)\\?`));
      assert.match(check.content, /Reason: \*\*Not enough staffing\*\*/);
      assert.match(check.content, new RegExp(`<@${PILOT}> holds it\\. They are taken off it and told in a private message that management cancelled it and to contact them for further details`));
      assert.match(check.content, /Pilot cell becomes \*\*CANCELLED\*\* and the Flight Completed box is ticked/);
      assert.deepEqual(labels(check), ['Cancel the flight', 'Go back', 'Keep the flight']);
      assert.equal(g.cell('H4'), '', 'nothing is written before the button is pressed');
      assert.equal(h.store.getJob(flight.job.id)!.status, 'open');

      const done = await click(check, 'Cancel the flight');
      clean(done, 'cancel done');
      assert.match(done.content, new RegExp(`✅ \\*\\*${code}\\*\\* \\(EGLL → EGKK\\) is cancelled\\. Reason noted: Not enough staffing\\. <@${PILOT}> was taken off it and told in a private message\\.`));
      assert.match(done.content, /shows CANCELLED against it, with the Flight Completed box ticked/);
      assert.match(done.content, /Reason noted: Not enough staffing\./);
      assert.equal(cancelRecord(h.store, pid(), flight.job.id)?.reason, 'Not enough staffing');
      assert.equal(g.cell('H4'), 'CANCELLED');
      assert.equal(g.cell('J4'), 'TRUE');
      assert.equal(h.store.getJob(flight.job.id)!.status, 'expired');
      assert.equal(h.store.getJobView(flight.job.id)!.legs[0]!.holder, null);
      assert.equal(h.jobs.open(pid()).length, 2);
      await settle(40);
      assert.match(alex.lastText, new RegExp(`^Heads up: flight \\*\\*${code}\\*\\* \\(leg 1\\) has been cancelled by your airline's management, so your reservation was released\\. Please contact them for further details\\.$`));

      assert.match((await click(check, 'Cancel the flight')).content, /already done/);
      assert.equal(h.emitted.filter((e) => e.type === 'released').length, 1);

      // The next read of the sheet agrees with it: still closed, and the pilot is not told a second time.
      await d.ctx.refresher.refresh(panel());
      await settle(40);
      assert.equal(h.jobs.open(pid()).length, 2);
      assert.equal(h.emitted.filter((e) => e.type === 'released').length, 1);
    });

    it('cancels a flight picked by typing its ID, which nobody has reserved, and says so before it does', async () => {
      const g = withSheet();
      await d.ctx.refresher.refresh(panel());
      const flight = flightRow4();
      const home = await choose('cancel-flight');
      assert.match(home.content, /No flight has a pilot or a backup right now, so type the ID of the flight\./);
      assert.deepEqual(labels(home), ['Type a flight ID', 'Close']);
      const why = await submit(await open(home, 'Type a flight ID'), { text: { code: ` ${flight.job.code.toLowerCase()} ` } });
      assert.match(why.content, new RegExp(`Why is \\*\\*${flight.job.code}\\*\\*`));
      const check = await because(why, 'sim');
      clean(check, 'cancel typed');
      assert.match(check.content, /Reason: \*\*Sim issues\*\*/);
      assert.match(check.content, /Nobody has reserved it\./);
      const done = await click(check, 'Cancel the flight');
      assert.match(done.content, /Nobody had reserved it\./);
      assert.equal(cancelRecord(h.store, pid(), flight.job.id)?.reason, 'Sim issues');
      assert.deepEqual([g.cell('H4'), g.cell('J4')], ['CANCELLED', 'TRUE']);
      assert.equal(h.store.getJob(flight.job.id)!.status, 'expired');
      assert.equal(h.emitted.filter((e) => e.type === 'released').length, 0);
    });

    it('asks what the reason is when "Other" is chosen, and keeps the words typed', async () => {
      const g = withSheet();
      await d.ctx.refresher.refresh(panel());
      const flight = flightRow4();
      const why = await submit(await open(await choose('cancel-flight'), 'Type a flight ID'), { text: { code: flight.job.code } });
      const asked = await because(why, 'other');
      assert.equal(asked.modals.length, 1, 'Other opens a form that asks what the reason is');
      const form = asked.modals[0].custom_id;
      // Nothing typed is no reason: the manager is told, and nothing is changed.
      assert.match((await submit(form, { text: { why: '   ' } })).content, /Say what the reason is, in a few words\./);
      assert.equal(h.store.getJob(flight.job.id)!.status, 'open');
      const check = await submit(form, { text: { why: '  Aircraft   unserviceable @everyone ' } });
      assert.match(check.content, /Reason: \*\*Aircraft unserviceable /);
      assert.doesNotMatch(check.content, /@everyone(?!\*)/);
      await click(check, 'Cancel the flight');
      assert.match(cancelRecord(h.store, pid(), flight.job.id)!.reason!, /^Aircraft unserviceable /);
      assert.deepEqual([g.cell('H4'), g.cell('J4')], ['CANCELLED', 'TRUE']);
    });

    it('keeps no reason for a flight the sheet says is CANCELLED, which no manager cancelled here', async () => {
      const g = withSheet();
      await d.ctx.refresher.refresh(panel());
      const flight = flightRow4();
      g.values[3]![7] = 'CANCELLED';
      await d.ctx.refresher.refresh(panel());
      assert.equal(h.store.getJob(flight.job.id)!.status, 'expired');
      const record = cancelRecord(h.store, pid(), flight.job.id);
      assert.ok(record, 'the cancellation is remembered');
      assert.equal(record!.reason, null);
    });

    it('says when a typed ID is not an open flight of this airline, or is empty', async () => {
      withSheet();
      await d.ctx.refresher.refresh(panel());
      const form = await open(await choose('cancel-flight'), 'Type a flight ID');
      assert.match((await submit(form, { text: { code: 'NOSUCH-1' } })).content, /I can't find an open flight with the ID “NOSUCH-1” on this panel/);
      assert.match((await submit(form, { text: { code: '   ' } })).content, /Type the flight's ID, as it is on the panel/);
      assert.equal(h.jobs.open(pid()).length, 3);
    });

    it('names the pilot the sheet shows for a flight nobody reserved here, as one it cannot message', async () => {
      const g = withSheet();
      g.values[3]![7] = 'Taylor';
      await d.ctx.refresher.refresh(panel());
      const flight = flightRow4();
      const check = await because(await submit(await open(await choose('cancel-flight'), 'Type a flight ID'), { text: { code: flight.job.code } }), 'staffing');
      assert.match(check.content, /The sheet names \*\*Taylor\*\* for it\. That is replaced by CANCELLED, and I can't message them: tell them yourself\./);
      await click(check, 'Cancel the flight');
      assert.equal(g.cell('H4'), 'CANCELLED');
    });

    it('cancels nothing, and keeps the pilot, when the sheet shows the flight as flown', async () => {
      const g = withSheet();
      await d.ctx.refresher.refresh(panel());
      const flight = flightRow4();
      alexReserves(flight.job.id);
      const check = await because(await component(idOf(await choose('cancel-flight'), PICK), 'string', [String(flight.job.id)]), 'sim');
      g.values[3]![9] = 'TRUE'; // ticked in the sheet since the screen was opened
      const done = await click(check, 'Cancel the flight');
      assert.match(done.content, new RegExp(`⚠️ \\*\\*${flight.job.code}\\*\\* isn't cancelled: The sheet already shows that flight as completed`));
      assert.equal(g.cell('H4'), '');
      assert.equal(h.store.getJob(flight.job.id)!.status, 'open');
      assert.equal(h.store.getJobView(flight.job.id)!.legs[0]!.holder?.discordId, PILOT);
      assert.equal(h.emitted.filter((e) => e.type === 'released').length, 0);
    });

    it('only changes the panel for an airline with no sheet, and says importing the list again would open the flight', async () => {
      h.jobs.sync(pid(), [sj('a', 'EGLL-EGKK')]);
      const flight = h.jobs.open(pid())[0]!;
      alexReserves(flight.job.id);
      const check = await because(await component(idOf(await choose('cancel-flight'), PICK), 'string', [String(flight.job.id)]), 'staffing');
      assert.match(check.content, /This airline has no sheet, so only the panel changes\. Importing the flight list again would open the flight again unless it is left out of the file\./);
      const done = await click(check, 'Cancel the flight');
      assert.match(done.content, /The airline has no sheet, so only the panel changed\./);
      assert.equal(h.store.getJob(flight.job.id)!.status, 'expired');
      assert.deepEqual(h.emitted.filter((e) => e.type === 'released').map((e: any) => e.notice.discordId), [PILOT]);
    });

    it('will not cancel from a sheet it cannot write to, and says what to do instead', async () => {
      withSheet({ key: false });
      const s = await choose('cancel-flight');
      assert.match(s.content, /I can't write to this airline's sheet, so I can't cancel a flight from here[^]*Write \*\*CANCELLED\*\* in the flight's Pilot cell yourself and tick its Flight Completed box\. I'll close the flight, take the pilot off it and tell them\./);
      assert.deepEqual(labels(s), ['Close']);
      withSheet();
      h.store.updatePanel(pid(), { writeback: false });
      assert.match((await choose('cancel-flight')).content, /I can't write to this airline's sheet/);
    });
  });

  it('adds a panel for the role, refuses a second one by the same name, and deletes one only after asking', async () => {
    d.client.channel(NEW_CHANNEL);
    const form = await open(await choose('panel-add'), 'Add a new panel');
    const check = await submit(form, { text: { name: 'New Air', prefix: 'NEW' }, channel: { channel: NEW_CHANNEL } });
    const done = await click(check, 'Apply');
    clean(done, 'panel-add');
    const made = h.store.getPanelByName(GUILD, 'New Air')!;
    assert.ok(h.store.getRoleAccess(accessId)!.panelIds.includes(made.id), 'it joins the role’s airlines');
    const again = await submit(await open(await choose('panel-add'), 'Add a new panel'), { text: { name: 'New Air' }, channel: { channel: NEW_CHANNEL } });
    assert.match(again.content, /There is already a panel called New Air/);

    tick(['panel-remove']);
    const asked = await click(await choose('panel-remove'), 'Delete this panel');
    assert.match(asked.content, /This cannot be undone/);
    assert.ok(h.store.getPanel(pid()));
    const removed = await click(asked, 'Yes, delete it');
    assert.deepEqual(labels(removed), ['Done']);
    assert.equal(h.store.getPanel(pid()), null);
  });

  it('keeps a change waiting when Discord does not take the Apply press', async () => {
    const check = await click(await choose('live'), 'Turn off');
    const dropped = base(idOf(check, 'Apply'), {}, { shown: [], modals: [], defers: [] });
    Object.assign(dropped, {
      isButton: () => true,
      isStringSelectMenu: () => false,
      isRoleSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isModalSubmit: () => false,
      deferUpdate: async () => {
        throw new Error('socket hang up');
      },
    });
    await assert.rejects(managerHandler.handle(d.ctx, dropped), /socket hang up/);
    assert.equal(panel().liveTracking, true, 'nothing was changed');
    const done = await click(check, 'Apply');
    assert.doesNotMatch(done.content, /already done/);
    assert.equal(panel().liveTracking, false);
  });

  it('reaches every airline when there are more than a drop-down holds', async () => {
    const ids = [pid()];
    for (let i = 1; i < 30; i++) {
      const prefix = `N${String(i).padStart(2, '0')}`;
      ids.push(h.store.createPanel({ guildId: GUILD, name: `Airline ${prefix}`, abbr: prefix, prefix, channelId: CHANNEL, now: T0 }).id);
    }
    tick(['refresh', 'panel-add'], ids);
    const options = (s: Screen): any[] => parts(s.components).find((c) => c.options)?.options ?? [];

    const first = await choose('refresh');
    assert.match(first.content, /Which airline\?\nPage 1 of 2/);
    assert.equal(options(first).length, 25);
    const second = await click(first, '▶');
    clean(second, 'second page');
    assert.match(second.content, /Page 2 of 2/);
    assert.equal(options(second).length, 5);
    const last = options(second).at(-1)!;
    const home = await component(idOf(second, 'Choose the airline'), 'string', [last.value]);
    assert.match(home.content, new RegExp(`Update the flight list now · ${last.label}`));

    const move = await click(await choose('panel-add'), 'Move a panel');
    const moveSecond = await click(move, '▶');
    assert.equal(options(moveSecond).length, 5);
    const where = await component(idOf(moveSecond, 'Choose the airline'), 'string', [options(moveSecond)[0].value]);
    assert.match(where.content, /Move it to which channel\?/);
  });

  it('turns the market and weather boards on and off', async () => {
    d.client.channel(NEW_CHANNEL);
    await click(await submit(await open(await choose('market'), 'Turn on'), { channel: { channel: NEW_CHANNEL } }), 'Apply');
    assert.equal(h.store.getMarketBoard(GUILD)!.channelId, NEW_CHANNEL);
    const weather = await click(await submit(await open(await choose('weather'), 'Turn on'), { channel: { channel: NEW_CHANNEL }, text: { airports: 'EGLL KBOS' } }), 'Apply');
    clean(weather, 'weather');
    assert.deepEqual(h.store.getWeatherBoard(GUILD)!.airports, ['EGLL', 'KBOS']);
    clean(await click(await click(await choose('market'), 'Turn off'), 'Apply'), 'market off');
    assert.equal(h.store.getMarketBoard(GUILD), null);
  });

  it('refuses a sheet link that is not one, and changes nothing', async () => {
    const check = await submit(await open(await choose('sheet'), 'Link a sheet'), { text: { link: 'https://example.com/not-a-sheet' } });
    const done = await click(check, 'Apply');
    assert.match(done.content, /⚠️ That isn't a Google Sheets link/);
    assert.equal(panel().sheetId, null);
  });

  it('changes the hard landing pay cuts and limits, by airline and by aircraft', async () => {
    const s = await choose('safety');
    assert.match(s.content, /Pay cuts for hard landings: \*\*Off\*\*/);
    await click(await submit(await open(s, 'Pay after a hard landing'), { text: { s1: '10', s2: '7', l1: '25', l2: '50' } }), 'Apply');
    assert.deepEqual([panel().safetyShareTier1, panel().safetyShareTier2, panel().safetyLossTier1, panel().safetyLossTier2], [10, 7, 25, 50]);
    const bad = await click(await submit(await open(await choose('safety'), 'Landing limits'), { text: { warn: '700', tier1: '500', tier2: '600' } }), 'Apply');
    assert.match(bad.content, /⚠️/);
    clean(bad, 'safety limits');
    const fleet = await click(await choose('safety'), 'Limits by aircraft');
    const added = await submit(await open(fleet, 'Add another type'), { text: { code: 'a320', warn: '300', tier1: '450', tier2: '550' } });
    await click(added, 'Apply');
    assert.deepEqual(h.store.listSafetyLimits(pid()).get('A320'), { warn: 300, tier1: 450, tier2: 550 });
  });

  it('turns the counting of a hard landing at an airport a flight diverted to off and on', async () => {
    const s = await choose('safety');
    assert.match(s.content, /A hard landing at an airport a flight diverted to counts: \*\*Yes\*\*/);
    const ask = await click(s, 'Ignore diversion landings');
    assert.match(ask.content, /Only the landing at the flight.s destination would count/);
    clean(await click(ask, 'Apply'), 'diversions off');
    assert.equal(panel().safetyDivertLandings, false);
    const again = await choose('safety');
    assert.match(again.content, /counts: \*\*No, only the landing at the destination\*\*/);
    await click(await click(again, 'Count diversion landings'), 'Apply');
    assert.equal(panel().safetyDivertLandings, true);
  });

  it('shows a profit check refusal in plain words', async () => {
    const s = await choose('write');
    assert.deepEqual(labels(s), ['Fill in profit and pay', 'Only check', 'Cancel']);
    const done = await click(s, 'Only check');
    assert.match(done.content, /⚠️ .*no FsHub token/);
    clean(done, 'write');
  });

  it('says paying is not set up until it is, and saves the pay settings after showing them', async () => {
    const { Payroll } = await import('../src/services/payrollService.js');
    const { NotConnectedGateway } = await import('../src/services/payGateway.js');
    d.ctx.payroll = new Payroll({ store: h.store, gateway: new NotConnectedGateway(), writeback: null, now: () => h.clock.now });
    assert.match((await choose('pay')).content, /Paying pilots isn't set up for this airline yet/);
    h.store.updatePanel(pid(), { sheetId: 'SHEET1234567890123456789012345678901234', sheetGid: '1' });
    assert.match((await choose('pay-setup')).content, /no first day set\*\*\. Until one is, a pay list holds every completed flight not marked paid/);
    const form = await open(await choose('pay-setup'), 'Change settings');
    const check = await submit(form, { text: { source: '9954-0000123', info: 'https://docs.google.com/spreadsheets/d/SHEET1234567890123456789012345678901234/edit#gid=2', at: '06:30' }, choice: { daily: 'on' } });
    assert.match(check.content, /Daily pay list: \*\*On\*\*, at 06:30 Zulu/);
    assert.equal(h.store.getPayrollSettings(pid()), null);
    const done = await click(check, 'Apply');
    assert.match(done.content, /Saved\.\*\* Nothing was paid/);
    assert.deepEqual([h.store.getPayrollSettings(pid())!.sourceAccount, h.store.getPayrollSettings(pid())!.runAtMinute, h.store.getPayrollSettings(pid())!.enabled], ['9954-0000123', 390, true]);
    clean(done, 'pay-setup');
  });
});

describe('putting what the old commands say into the menu\'s words', () => {
  it('drops sentences that only say how to change something, after a success', () => {
    assert.equal(menuWords('Done. The panel lists the next 3 days. Change it with `/setup window days:` (1 to 7).'), 'Done. The panel lists the next 3 days.');
    assert.equal(menuWords('Anyone who can see the channel can reserve (use `/setup panel-role` to require a role).'), 'Anyone who can see the channel can reserve.');
  });
  it('names the task instead of the command where the sentence has to stay', () => {
    assert.equal(menuWords('It is read again every hour, or on `/setup refresh`.'), 'It is read again every hour, or on **Update the flight list now**.');
    assert.equal(menuWords('Link one with `/setup sheet`.', false), 'Link one with **Change the Google Sheet connection**.');
    assert.equal(menuWords('Turn it back on with `mode:on`.', false), 'Turn it back on with **On**.');
  });
  it('leaves ordinary text alone', () => {
    assert.equal(menuWords('✅ Redrew the **Test Air** panel (updated). Use `/eta` to see arrivals.'), '✅ Redrew the **Test Air** panel (updated). Use `/eta` to see arrivals.');
  });
});

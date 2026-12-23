import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, type MessageActionRowComponentBuilder } from 'discord.js';
import type { StoredAirport } from '../db/store.js';
import { NEAR_HUB_NM, type LookedUp, type TopAirports } from '../services/economy.js';
import { familyOf, lengthOf, MAX_ROUTE_HUBS, ROUTE_FAMILIES, ROUTE_LENGTHS, supplyOf, type AirlineModel, type AirportFlag, type LoadKind, type RouteIdea } from '../services/routePlanner.js';
import { durationText, plainText, truncate, ts } from '../util/format.js';
import { COLORS } from './ui.js';

/** Said under the board and every answer: the figures are Aeroconomy's, read by a hobby bot. */
export const HUBS_FOOTER = 'Airport figures from Aeroconomy, read once a day · unofficial bot, not affiliated with Aeroconomy or FsHub';

/** Hubs on one message of the board: three rows of five buttons, leaving two rows for the board's own buttons. */
export const HUBS_PER_MESSAGE = 15;
/** A list longer than this is split, and after this many messages it is cut short. */
const DESCRIPTION_LIMIT = 3800;
const MAX_ANSWER_MESSAGES = 5;

type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;

const count = (n: number): string => Math.round(n).toLocaleString('en-US');
const money = (n: number): string => `$${count(n)}`;
const tonnes = (kg: number): string => `${(kg / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} t`;
const load = (units: number, kind: LoadKind): string => (kind === 'passengers' ? `${count(units)} pax` : `${tonnes(units)} cargo`);
const named = (name: string | null | undefined): string => (name ? plainText(truncate(name, 48)) : '');

const button = (id: string, label: string, style = ButtonStyle.Secondary): ButtonBuilder => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
const rowOf = (...buttons: ButtonBuilder[]): Row => new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...buttons);

export interface BoardHub {
  code: string;
  name: string | null;
  airport: StoredAirport | null;
}

export interface HubMessage {
  embeds: EmbedBuilder[];
  components: Row[];
}

const hubLines = (h: BoardHub): string =>
  `**${h.code}** ${named(h.name)}\n${h.airport ? `👤 **${count(h.airport.pax)}** pax/h · 📦 **${count(h.airport.cargoT)}** t cargo/h · OGS ${count(h.airport.ogs)}` : '*not read yet*'}`;

/**
 * The hubs board: every hub with what it generates, and a button for each. With no hubs, it asks for them. Once the whole world has been read
 * (`worldRead`), a button for the most productive airports joins the others.
 */
export function renderHubBoard(hubs: BoardHub[], worldRead = false): HubMessage[] {
  const actions = (): Row[] => [
    rowOf(
      button('hubs:add', hubs.length === 0 ? 'Add hubs' : 'Add hub', hubs.length === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary),
      button('hubs:search', 'Search airport', ButtonStyle.Primary),
      button('hubs:flags', 'Airport flags'),
      ...(hubs.length > 0 ? [button('hubs:routes', 'Route ideas'), button('hubs:remove', 'Remove hub')] : []),
    ),
    ...(worldRead ? [rowOf(button('hubs:top', 'Most productive airports'))] : []),
  ];
  if (hubs.length === 0) {
    const embed = new EmbedBuilder()
      .setColor(COLORS.open)
      .setTitle('🛫 Hubs')
      .setDescription('**Which airports are your hubs?** Press **Add hubs** and type their four-letter ICAO codes (like `EGLL`). There is no limit on how many you have.')
      .setFooter({ text: HUBS_FOOTER });
    return [{ embeds: [embed], components: actions() }];
  }
  const out: HubMessage[] = [];
  const reads = hubs.flatMap((h) => (h.airport ? [h.airport.checkedAt] : []));
  for (let i = 0; i < hubs.length; i += HUBS_PER_MESSAGE) {
    const part = hubs.slice(i, i + HUBS_PER_MESSAGE);
    const last = i + HUBS_PER_MESSAGE >= hubs.length;
    const embed = new EmbedBuilder().setColor(COLORS.panel);
    const lines = part.map(hubLines);
    if (i === 0) {
      embed.setTitle(`🛫 Hubs (${hubs.length})`);
      if (reads.length > 0) lines.unshift(`Read ${ts(Math.min(...reads), 'R')}. Press a hub for more about it.`);
    }
    embed.setDescription(lines.join('\n\n'));
    if (last) embed.setFooter({ text: HUBS_FOOTER });
    const components: Row[] = [];
    for (let b = 0; b < part.length; b += 5) components.push(rowOf(...part.slice(b, b + 5).map((h) => button(`hubs:show:${h.code}`, h.code))));
    if (last) components.push(...actions());
    out.push({ embeds: [embed], components });
  }
  return out;
}

/** One airport in full, with which of the airline's aircraft it can fill. */
export function airportEmbed(found: LookedUp, model: AirlineModel | null): EmbedBuilder {
  const a = found.airport;
  const embed = new EmbedBuilder().setTitle(truncate(`${found.code}${found.name ? ` · ${found.name}` : ''}`, 250));
  if (!found.known) return embed.setColor(COLORS.error).setDescription("I don't know an airport with that code. Use the four-letter ICAO code, like `EGLL` (US airports start with a K).");
  if (!a) return embed.setColor(COLORS.note).setDescription(`I couldn't read it from Aeroconomy just now.${found.problem ? ` ${plainText(truncate(found.problem, 200))}` : ''}`);
  const nothing = a.pax === 0 && a.cargoT === 0;
  embed
    .setColor(nothing ? COLORS.error : COLORS.success)
    .setDescription(`${nothing ? '⚠️ **Generates nothing**: no infrastructure to fill a flight from here.\n' : ''}Read ${ts(a.checkedAt, 'R')}${found.problem ? ' (I could not read it again just now)' : ''}.`)
    .addFields(
      { name: 'Passengers', value: `**${count(a.pax)}** an hour`, inline: true },
      { name: 'Cargo', value: `**${count(a.cargoT)}** t an hour`, inline: true },
      { name: 'OGS score', value: count(a.ogs), inline: true },
      { name: 'Gates', value: `${count(a.gates)} (${count(a.gatesFree)} free)`, inline: true },
      { name: 'Cargo pads', value: `${count(a.pads)} (${count(a.padsFree)} free)`, inline: true },
      { name: 'FBOs', value: `${count(a.fbos)} (${count(a.fbosFree)} free)`, inline: true },
      { name: 'Around it', value: `${count(a.houses)} houses · ${count(a.mansions)} mansions · ${count(a.hotels)} hotels` },
    )
    .setFooter({ text: HUBS_FOOTER });
  const fleet = model?.fleet ?? [];
  if (fleet.length > 0 && !nothing) {
    const list = (fills: boolean) =>
      fleet
        .filter((f) => supplyOf(a, f.kind) >= f.capacity === fills)
        .map((f) => `${f.type} (${load(f.capacity, f.kind)})`)
        .join(', ');
    const yes = list(true);
    const no = list(false);
    if (yes) embed.addFields({ name: '✅ Fills a full load for', value: truncate(yes, 1000) });
    if (no) embed.addFields({ name: '⚠️ Not enough for a full load of', value: truncate(no, 1000) });
  }
  return embed;
}

/** Lines in as many cards as they need. */
function cards(title: string, lines: string[], color: number, footer: string): EmbedBuilder[] {
  const pages: string[] = [];
  let page = '';
  let left = 0;
  for (const [i, line] of lines.entries()) {
    const l = truncate(line, DESCRIPTION_LIMIT);
    if (page && page.length + l.length + 1 > DESCRIPTION_LIMIT) {
      pages.push(page);
      page = '';
      if (pages.length === MAX_ANSWER_MESSAGES) {
        left = lines.length - i;
        break;
      }
    }
    page += `${page ? '\n' : ''}${l}`;
  }
  if (page) pages.push(page);
  if (left > 0) pages[pages.length - 1] += `\n… and ${count(left)} more line(s).`;
  return pages.map((text, i) => {
    const embed = new EmbedBuilder().setColor(color).setDescription(text);
    if (i === 0) embed.setTitle(title);
    if (i === pages.length - 1) embed.setFooter({ text: footer });
    return embed;
  });
}

const notes = (model: AirlineModel): string[] => (model.problems.length > 0 ? ['', ...model.problems.map((p) => `⚠️ ${p}`)] : []);

export function flagCards(view: { model: AirlineModel; flags: AirportFlag[]; unread: string[] }, names: Map<string, string | null>): EmbedBuilder[] {
  const { model, flags, unread } = view;
  const lines = [`Airports on your schedule that can't fill a flight, as of ${ts(model.at, 'R')}.`, ''];
  if (model.routes.length === 0) lines.push('I found no flights on a schedule to check.');
  else if (flags.length === 0) lines.push(unread.length > 0 ? 'None of those read so far.' : '✅ Every one of them generates enough for a full load.');
  for (const f of flags) {
    const who = `**${f.icao}** ${named(names.get(f.icao))}`;
    if (f.reason === 'none') lines.push(`🔴 ${who}: **no infrastructure**, generates nothing`);
    else lines.push(`🟠 ${who}: ${f.shortFor.map((s) => `${load(s.has, s.kind)}/h, a ${s.type} takes ${load(s.need, s.kind)}`).join(' · ')}`);
  }
  if (unread.length > 0) lines.push('', `Not read yet (they are next): ${truncate(unread.join(' '), 600)}`);
  lines.push(...notes(model));
  return cards('🚩 Airport flags', lines, flags.length > 0 ? COLORS.open : COLORS.success, HUBS_FOOTER);
}

/** Messages of route buttons in one answer; hubs past that are counted. */
export const MAX_ROUTE_MESSAGES = MAX_ROUTE_HUBS;
/** The dot on a route's button says how long the flight is, one way. */
export const LENGTH_DOT: Record<ReturnType<typeof lengthOf>, string> = { short: '🟢', medium: '🟡', long: '🔵' };

/** An aircraft type as it is written on a button: a freighter is marked, as it is a different aircraft from the passenger one. */
const craft = (type: string, kind: LoadKind): string => (kind === 'cargo' ? `${type}F` : type);
const flightTime = (r: RouteIdea): string => durationText((r.hours / 2) * 60);

/** A hub's ideas as rows of buttons, drawn like the flight panel's grid: a family of aircraft to a row, by type, the shortest flight first. */
function routeRows(list: RouteIdea[]): Row[] {
  const sorted = [...list].sort((a, b) => a.type.localeCompare(b.type) || Number(a.kind === 'cargo') - Number(b.kind === 'cargo') || a.hours - b.hours || a.dest.localeCompare(b.dest));
  const rows: Row[] = [];
  for (const family of ROUTE_FAMILIES) {
    const some = sorted.filter((r) => familyOf(r.type) === family.id);
    for (let i = 0; i < some.length; i += 5) {
      rows.push(
        rowOf(
          ...some.slice(i, i + 5).map((r) => button(`hubs:route:${r.hub}:${r.dest}:${r.type}:${r.kind === 'cargo' ? 'c' : 'p'}`, truncate(`${craft(r.type, r.kind)} · ${r.hub}✈${r.dest} · ${flightTime(r)}`, 80)).setEmoji(LENGTH_DOT[lengthOf(r.hours / 2)])),
        ),
      );
    }
  }
  return rows;
}

/** The route ideas: a message for each hub with its routes as buttons, then what the past flights show. */
export function routeGrid(view: { model: AirlineModel; hubs: string[]; ideas: Map<string, RouteIdea[]>; unread: string[] }, names: Map<string, string | null>, progress: { total: number; read: number }): HubMessage[] {
  const { model, hubs, ideas, unread } = view;
  const intro = [
    `New routes that should pay both ways, as of ${ts(model.at, 'R')}. **Press a route for its figures.** Rows run A320 family, 737 family, other smaller aircraft, then widebodies, about three routes in four being for the smaller ones. Routes already on your schedule are left out.`,
    `**Key:** ${ROUTE_LENGTHS.map((l) => `${LENGTH_DOT[l.id]} ${l.title.toLowerCase()}`).join(' · ')} (estimated, one way)`,
  ];
  if (progress.total > 0 && progress.read < progress.total) intro.push(`⏳ Still reading the airports within ${count(NEAR_HUB_NM)} nm of your hubs: ${count(progress.read)} of ${count(progress.total)}. There will be more to choose from in a little while.`);

  const out: HubMessage[] = [];
  let shown = 0;
  for (const hub of hubs) {
    const list = ideas.get(hub) ?? [];
    const rows = routeRows(list);
    const needed = Math.max(1, Math.ceil(rows.length / 5));
    if (out.length + needed > MAX_ROUTE_MESSAGES) break;
    const lines = shown === 0 ? [...intro, ''] : [];
    if (list.length === 0) lines.push(unread.includes(hub) ? "I haven't read this hub yet." : model.fleet.length === 0 ? 'I know of no aircraft to fly from it.' : 'Nothing I would expect to pay, with the aircraft and figures I have.');
    else if (!list.some((r) => lengthOf(r.hours / 2) === 'short')) lines.push('No short flight that I would expect to pay.');
    const embed = new EmbedBuilder().setColor(COLORS.info).setTitle(truncate(`🧭 From ${hub} ${named(names.get(hub))}`, 250));
    if (lines.length > 0) embed.setDescription(lines.join('\n'));
    for (let i = 0; i < needed; i++) out.push({ embeds: i === 0 ? [embed] : [], components: rows.slice(i * 5, i * 5 + 5) });
    shown++;
  }

  const after: string[] = [];
  if (shown < hubs.length) after.push(`… and ${count(hubs.length - shown)} more hub(s) not shown.`);
  const history = Object.entries(model.observed).filter(([, o]) => o.profitable + o.losing > 0);
  for (const [name, o] of history.sort(([a], [b]) => a.localeCompare(b))) {
    const [type, freighter] = name.split(':');
    const kind: LoadKind = freighter ? 'cargo' : 'passengers';
    const loads = [o.minProfitLoad !== null ? `smallest load that made money ${load(o.minProfitLoad, kind)}` : null, o.maxLossLoad !== null ? `largest that lost ${load(o.maxLossLoad, kind)}` : null].filter((x) => x !== null);
    after.push(`• ${type}${freighter ? ' freighter' : ''}: ${count(o.profitable)} made money, ${count(o.losing)} lost it${loads.length > 0 ? ` · ${loads.join(', ')}` : ''}`);
  }
  after.push(...notes(model));
  const footer = 'Estimates before gate rent and other fixed costs; ranges are approximate. Check in Aeroconomy before you buy or move anything.';
  if (after.length > 0) out.push(...cards('📒 What your past flights show', after, COLORS.info, footer).map((embed) => ({ embeds: [embed], components: [] })));
  else out.at(-1)?.embeds.at(-1)?.setFooter({ text: footer });
  return out;
}

/** The card a route's button opens. */
export function routeCard(found: { idea: RouteIdea; there: StoredAirport }, name: string | null): EmbedBuilder {
  const { idea: r, there } = found;
  return new EmbedBuilder()
    .setColor(COLORS.info)
    .setTitle(`🧭 ${r.hub} ✈ ${r.dest} · ${craft(r.type, r.kind)}`)
    .setDescription(`${name ? `**${named(name)}**\n` : ''}${count(r.nm)} nm · about ${flightTime(r)} each way`)
    .addFields(
      { name: `Load from ${r.hub}`, value: load(r.out, r.kind), inline: true },
      { name: `Load from ${r.dest}`, value: load(r.back, r.kind), inline: true },
      { name: 'Full both ways', value: r.full ? 'Yes' : 'No', inline: true },
      { name: 'A round trip makes', value: `about **${money(r.profit)}** (${money(r.profit / r.hours)} an hour)` },
      { name: 'A flight pays from', value: load(r.breakEven, r.kind) },
      { name: `${r.dest} generates`, value: `👤 ${count(there.pax)} pax/h · 📦 ${count(there.cargoT)} t cargo/h · OGS ${count(there.ogs)} · ${count(there.gatesFree)} of ${count(there.gates)} gates free` },
    )
    .setFooter({ text: 'Estimates before gate rent and other fixed costs; ranges are approximate. Check in Aeroconomy before you buy or move anything.' });
}

/** The most productive airports: a message for passengers and one for cargo, each airport with a button that opens it. */
export function topGrid(view: TopAirports): HubMessage[] {
  const lists = [
    {
      mark: 'p',
      title: '👤 Most productive airports: passengers',
      airports: view.pax,
      figures: (a: StoredAirport) => `👤 **${count(a.pax)}** pax/h · 📦 ${count(a.cargoT)} t cargo/h · ${count(a.gatesFree)} of ${count(a.gates)} gates free`,
    },
    {
      mark: 'c',
      title: '📦 Most productive airports: cargo',
      airports: view.cargo,
      figures: (a: StoredAirport) => `📦 **${count(a.cargoT)}** t cargo/h · 👤 ${count(a.pax)} pax/h · ${count(a.padsFree)} of ${count(a.pads)} cargo pads free`,
    },
  ];
  return lists.map((list, i) => {
    const lines = list.airports.map((a, at) => `**${at + 1}. ${a.icao}** ${named(view.names.get(a.icao))}\n${list.figures(a)}`);
    if (lines.length === 0) lines.push('None of the airports read generates any.');
    if (i === 0) lines.unshift('The ten best city areas in the world, one airport from each; the areas around your hubs are left out. Press an airport for more about it.', '');
    const embed = new EmbedBuilder().setColor(COLORS.info).setTitle(list.title).setDescription(lines.join('\n'));
    if (i === lists.length - 1) embed.setFooter({ text: HUBS_FOOTER });
    const components: Row[] = [];
    for (let from = 0; from < list.airports.length; from += 5) {
      components.push(rowOf(...list.airports.slice(from, from + 5).map((a, at) => button(`hubs:show:${a.icao}:${list.mark}`, `${from + at + 1} · ${a.icao}`))));
    }
    return { embeds: [embed], components };
  });
}

function codesModal(customId: string, title: string, label: string, placeholder: string, max: number): ModalBuilder {
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder().setCustomId('codes').setLabel(label).setPlaceholder(placeholder).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(max)),
    );
}

export const searchHubModal = (): ModalBuilder => codesModal('hubs:searchgo', 'Look up an airport', 'Airport code (four-letter ICAO)', 'EGLL, or several: EGLL KJFK LFPG', 60);
export const addHubModal = (): ModalBuilder => codesModal('hubs:addgo', 'Add hubs', 'Your hubs (four-letter ICAO codes)', 'EGLL EGCC KJFK', 1000);
export const removeHubModal = (): ModalBuilder => codesModal('hubs:removego', 'Remove hubs', 'Hubs to remove (four-letter ICAO codes)', 'EGCC', 1000);

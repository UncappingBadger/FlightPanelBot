import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { AeroconomyError } from '../src/aeroconomy/http.js';
import { AeroconomyManifestClient } from '../src/aeroconomy/manifestAssign.js';
import type { Logger } from '../src/util/log.js';

/* Everything below is made up: the token, the airline, the aircraft, the manifest. No request leaves the test: `fetch` is a fake. */

const TOKEN = 'TEST-FSHUB-TOKEN-do-not-log-ZZZ';
const BASE = 'https://aeroconomy.com/api/v1';
const AIRLINE = 218;
const SERIAL = 42;
const MANIFEST_ID = 701;

interface Call {
  url: string;
  init: RequestInit & { headers: Record<string, string> };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** What Aeroconomy answers a good load with - the full aircraft record, exactly as its own documentation example shows it
 * (https://aeroconomy.com/docs/api-v1/airline-load-manifest), trimmed to what this client actually reads. */
const loaded = (over: { serial?: string | number; manifestId?: number } = {}, headers: Record<string, string> = {}): Response =>
  json(
    200,
    {
      message: 'Manifest loaded and locked to aircraft successfully.',
      data: {
        id: SERIAL,
        serial: over.serial ?? `${SERIAL}`.padStart(8, '0'),
        registration: 'G-TEST',
        airframe: { icao: 'B738', manufacturer: 'Boeing', model: '737-800' },
        owner: { type: 'business', business_id: 423, name: 'Example Air Logistics' },
        lessee: null,
        airborne: false,
        contract_manifest: { id: over.manifestId ?? MANIFEST_ID, root_contract_id: 44, current_contract_id: 44, flight_number: 'EXA204', status: 'assigned' },
      },
    },
    headers,
  );

describe('the Aeroconomy manifest-assign client', () => {
  let calls: Call[];
  let answers: Array<Response | Error>;
  let waits: number[];
  let logs: string[];
  const log: Logger = {
    debug: (m, e) => void logs.push(`${m} ${e ?? ''}`),
    info: (m, e) => void logs.push(`${m} ${e ?? ''}`),
    warn: (m, e) => void logs.push(`${m} ${e ?? ''}`),
    error: (m, e) => void logs.push(`${m} ${e ?? ''}`),
  };
  const client = () =>
    new AeroconomyManifestClient(TOKEN, {
      logger: log,
      fetchFn: (async (url: string, init: Call['init']) => {
        calls.push({ url: String(url), init });
        const next = answers.shift();
        if (!next) throw new Error('no more answers');
        if (next instanceof Error) throw next;
        return next;
      }) as typeof fetch,
      sleep: async (ms) => void waits.push(ms),
    });
  const bodyOf = (c: Call) => JSON.parse(String(c.init.body));

  beforeEach(() => {
    calls = [];
    answers = [];
    waits = [];
    logs = [];
  });

  describe('loading a manifest', () => {
    it('sends exactly what Aeroconomy documents: a PUT to /airlines/{id}/aircraft/{serial}/manifest with the bearer token and the manifest id', async () => {
      answers = [loaded()];
      await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID);
      assert.equal(calls.length, 1);
      const c = calls[0]!;
      assert.equal(c.url, `${BASE}/airlines/${AIRLINE}/aircraft/${SERIAL}/manifest`);
      assert.equal(c.init.method, 'PUT');
      assert.equal(c.init.redirect, 'manual', 'a redirect is never followed, so the token can never go anywhere else');
      assert.equal(c.init.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(c.init.headers['content-type'], 'application/json');
      assert.equal(c.init.headers.accept, 'application/json');
      assert.deepEqual(bodyOf(c), { contract_manifest_id: MANIFEST_ID });
    });

    it('takes a good answer as loaded, with the serial confirmed', async () => {
      answers = [loaded()];
      assert.deepEqual(await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), { ok: true, serial: SERIAL });
    });

    it('reads the serial whether Aeroconomy writes it padded or plain', async () => {
      answers = [loaded({ serial: SERIAL })];
      assert.deepEqual(await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), { ok: true, serial: SERIAL });
    });
  });

  describe('checking the call before it is sent', () => {
    it('sends nothing for an airline, aircraft or manifest id that is not a positive whole number', async () => {
      for (const bad of [0, -3, 1.5, Number.NaN]) {
        const out = await client().loadManifest(bad, SERIAL, MANIFEST_ID);
        assert.equal(out.ok, false);
      }
      for (const bad of [0, -3, 1.5, Number.NaN]) assert.equal((await client().loadManifest(AIRLINE, bad, MANIFEST_ID)).ok, false);
      for (const bad of [0, -3, 1.5, Number.NaN]) assert.equal((await client().loadManifest(AIRLINE, SERIAL, bad)).ok, false);
      assert.equal(calls.length, 0, 'nothing was sent');
    });
  });

  describe('when Aeroconomy refuses', () => {
    it('says nothing was loaded, in words that tell the admin why, for a token it does not accept, an account that does not control the airline, something not found, and an ineligible manifest', async () => {
      const cases: Array<[number, RegExp]> = [
        [401, /did not accept the FsHub token/],
        [403, /does not control this airline/],
        [404, /could not find the airline, aircraft or manifest/],
        [422, /refused to load the manifest/],
      ];
      for (const [status, words] of cases) {
        answers = [json(status, {})];
        const out = await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID);
        assert.equal(out.ok, false, String(status));
        assert.equal((out as { status: number }).status, status);
        assert.match((out as { reason: string }).reason, words, String(status));
      }
      assert.equal(calls.length, cases.length, 'each was one request: a refusal is never tried again');
    });

    it('adds what Aeroconomy said, from its message', async () => {
      answers = [json(422, { message: 'The manifest is already loaded onto another aircraft.' })];
      assert.match((await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID) as { reason: string }).reason, /It said: The manifest is already loaded onto another aircraft\./);
    });

    it('shows only text that is safe: one line, no control characters, and not too long', async () => {
      answers = [json(422, { message: `Bad\n\u0000thing ${'y'.repeat(500)}` })];
      const reason = (await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID) as { reason: string }).reason;
      assert.doesNotMatch(reason, /[\u0000-\u001f]/);
      assert.ok(reason.length < 400, `${reason.length}`);
    });

    it('copes with an error that is not JSON, or an unusual status', async () => {
      answers = [new Response('<html>gone</html>', { status: 422 })];
      assert.match((await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID) as { reason: string }).reason, /refused to load the manifest/);
      answers = [json(418, {})];
      const out = await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID);
      assert.equal(out.ok, false);
      assert.match((out as { reason: string }).reason, /\(418\)/);
    });
  });

  describe('when it is told to slow down', () => {
    it('waits as long as it was asked (at most a minute) and tries again', async () => {
      answers = [json(429, {}, { 'retry-after': '3' }), loaded()];
      const out = await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID);
      assert.equal(out.ok, true);
      assert.deepEqual(waits, [3000]);
      assert.equal(calls.length, 2);
    });

    it('gives up after three tries, and says nothing was loaded', async () => {
      answers = [json(429, {}), json(429, {}), json(429, {})];
      const out = await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID);
      assert.equal(out.ok, false);
      assert.match((out as { reason: string }).reason, /slow down[^]*Nothing was loaded/);
      assert.equal(calls.length, 3);
    });
  });

  describe('when the request itself could not be completed', () => {
    it('throws, rather than call it refused, when the network drops', async () => {
      answers = [new Error('fetch failed')];
      await assert.rejects(client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), (e: unknown) => e instanceof AeroconomyError && /could not be reached/.test(e.message));
      assert.equal(calls.length, 1, 'not retried here - the caller (airframeMonitor.ts) re-checks and tries again on its own next attempt');
    });

    it('throws, and does not follow it, for a redirect', async () => {
      answers = [new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } })];
      await assert.rejects(client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), (e: unknown) => e instanceof AeroconomyError && /redirect/.test(e.message));
    });
  });

  describe('when the answer says it worked but is not the load that was sent', () => {
    it('throws for a different aircraft, and for a different manifest, rather than call it loaded', async () => {
      answers = [loaded({ serial: 99 })];
      await assert.rejects(client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), (e: unknown) => e instanceof AeroconomyError && /different aircraft/.test(e.message));
      answers = [loaded({ manifestId: 999 })];
      await assert.rejects(client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), (e: unknown) => e instanceof AeroconomyError && /different manifest/.test(e.message));
    });

    it('throws for an answer that is not JSON, or says nothing about the aircraft', async () => {
      answers = [new Response('ok', { status: 200 })];
      await assert.rejects(client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), /cannot confirm/);
      answers = [json(200, {})];
      await assert.rejects(client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID), /did not say what it was/);
    });
  });

  describe('what it leaves in the log', () => {
    it('never the token', async () => {
      answers = [loaded(), json(422, { message: 'nope' })];
      await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID);
      await client().loadManifest(AIRLINE, SERIAL, MANIFEST_ID);
      assert.doesNotMatch(logs.join('\n'), /TEST-FSHUB-TOKEN/);
    });
  });
});

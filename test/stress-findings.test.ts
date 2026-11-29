/** What the stress runs broke, kept from breaking again. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boxWords, tabPhrase } from '../src/discord/setupConsole.js';
import { menuWords } from '../src/discord/manager/words.js';
import { SecondCopyWatch } from '../src/discord/secondCopy.js';
import { tokenProvider } from '../src/google/serviceAccount.js';
import { outcomeText } from '../src/discord/payrollUi.js';
import { answerOrPutBack, describeError } from '../src/discord/errors.js';
import { DiscordAPIError } from 'discord.js';
import { explainStartFailure } from '../src/host/supervisor.js';
import { replaceFile } from '../src/util/files.js';
import { aside, truncate } from '../src/util/format.js';

test('cutting text short never leaves half an emoji', () => {
  const cut = truncate('ab😀😀😀', 4);
  assert.equal(cut, 'ab…');
  for (let max = 2; max < 12; max++) {
    const out = truncate('x😀y😀z😀😀', max);
    assert.ok(out.length <= max, `${max}: ${out.length}`);
    assert.equal(Buffer.from(out, 'utf8').toString('utf8'), out, `a lone half of an emoji at ${max}`);
  }
});

test('a box named with nothing after it is not "set to" nothing', () => {
  const def = { fields: [{ name: 'airports', label: 'Airports', kind: 'text', required: false, blank: '' }] } as never;
  assert.equal(boxWords(def, 'Add `airports:` to choose them.'), 'Fill in the **Airports** box to choose them.');
  assert.equal(boxWords(def, 'See `airports:` for that.'), 'See the **Airports** box for that.');
  assert.equal(boxWords(def, 'Use `airports:KBOS`.'), 'Use **Airports** set to KBOS.');
});

test('an oversized request is refused without breaking the connection for what comes next', async () => {
  const http = await import('node:http');
  const { readJson } = await import('../src/host/web.js');
  const server = http.createServer((req, res) => {
    readJson(req, 1000).then(
      () => res.end('ok'),
      (e: { status?: number }) => {
        res.statusCode = e.status ?? 500;
        res.end('no');
      },
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const post = (body: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  try {
    for (let i = 0; i < 3; i++) {
      assert.equal((await post(`{"x":"${'x'.repeat(3_000_000)}"}`)).status, 413);
      assert.equal((await post('{}')).status, 200);
      assert.equal((await post('{}')).status, 200);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a web address in a task menu stays a web address', () => {
  const said = "That isn't a Google Sheets link. It starts with `https://docs.google.com/spreadsheets/d/`.";
  assert.equal(menuWords(said, false), said);
  assert.equal(menuWords(said, true), said);
  assert.equal(menuWords('See the page (like `https://fshub.io/airline/SKY`) first.', false), 'See the page (like `https://fshub.io/airline/SKY`) first.');
});

test('a file held open for an instant is replaced a moment later, and other failures are not hidden', () => {
  const failing = (code: string, times: number) => {
    let n = 0;
    return {
      rename: () => {
        if (n++ < times) throw Object.assign(new Error(code), { code });
      },
      calls: () => n,
    };
  };
  const busy = failing('EPERM', 3);
  replaceFile('a', 'b', busy.rename);
  assert.equal(busy.calls(), 4);
  const stuck = failing('EBUSY', 99);
  assert.throws(() => replaceFile('a', 'b', stuck.rename), /EBUSY/);
  assert.equal(stuck.calls(), 10);
  const missing = failing('ENOENT', 99);
  assert.throws(() => replaceFile('a', 'b', missing.rename), /ENOENT/);
  assert.equal(missing.calls(), 1);
});

test('a damaged or busy database is explained in plain words', () => {
  for (const text of ['database disk image is malformed', 'file is not a database']) {
    const why = explainStartFailure(new Error(text));
    assert.equal(why.retry, false);
    assert.match(why.message, /database file is damaged/);
    assert.match(why.message, /data\\backups/);
  }
  assert.equal(explainStartFailure(new Error('database is locked')).retry, true);
});

test('a reason in brackets does not bring its own full stop', () => {
  assert.equal(aside('AeroDAQ sent a list I could not read.'), 'AeroDAQ sent a list I could not read');
  assert.equal(aside('no answer'), 'no answer');
});

test('a tab named at the start of a sentence starts it with a capital', () => {
  assert.equal(tabPhrase('`/setup layout mode:cards` goes back.'), 'The **Layout** tab goes back.');
  assert.equal(tabPhrase('Done.\n`/setup layout` changes the order. `/setup layout` again undoes it.'), 'Done.\nThe **Layout** tab changes the order. The **Layout** tab again undoes it.');
  assert.equal(tabPhrase('Use `/setup layout` for that.'), 'Use the **Layout** tab for that.');
});

test('a press that lands while the bot is closing is told it is restarting, not that something broke', () => {
  const logged: unknown[] = [];
  const log = { error: (...a: unknown[]) => logged.push(a), warn: () => undefined, info: () => undefined, debug: () => undefined } as never;
  assert.match(describeError(new Error('database is not open'), log), /I am restarting just now/);
  assert.equal(logged.length, 0);
  assert.match(describeError(new Error('something else'), log), /Something went wrong/);
  assert.equal(logged.length, 1);
});

test('a full drive, a read-only file and a file that cannot be opened are explained, and tried again', () => {
  for (const [text, words] of [
    ['database or disk is full', /is full/],
    ['attempt to write a readonly database', /read-only/],
    ['unable to open database file', /would not let the bot open/],
    ['disk I/O error', /would not let the bot open/],
  ] as const) {
    const why = explainStartFailure(new Error(text));
    assert.match(why.message, words, text);
    assert.equal(why.retry, true, text);
  }
});

test('several presses already answered elsewhere raise one warning about a second copy, and it passes with time', () => {
  let now = 1_000_000;
  const warned: unknown[] = [];
  let changes = 0;
  const log = { warn: (m: unknown) => warned.push(m), error: () => undefined, info: () => undefined, debug: () => undefined } as never;
  const watch = new SecondCopyWatch(() => now, log, () => changes++);
  watch.answeredElsewhere();
  watch.answeredElsewhere();
  assert.equal(watch.warning(), null, 'a request sent again after a slow answer can do this once or twice');
  watch.answeredElsewhere();
  watch.answeredElsewhere();
  assert.match(watch.warning()!, /running somewhere else with the same bot token/);
  assert.deepEqual([warned.length, changes], [1, 1]);
  now += 31 * 60_000;
  assert.equal(watch.warning(), null);
});

test('a damaged Google key is said to be damaged, not that Google is out of reach', async () => {
  let asked = 0;
  const provider = tokenProvider({ email: 'made-up@example.iam.gserviceaccount.com', privateKey: '-----BEGIN PRIVATE KEY-----\nxxxx\n-----END PRIVATE KEY-----' }, (async () => (asked++, new Response('{}'))) as typeof fetch);
  await assert.rejects(provider(), /saved Google key can't be used/);
  assert.equal(asked, 0);
  assert.match(explainStartFailure(new Error('GOOGLE_SERVICE_ACCOUNT_FILE ("google-key.json") isn\'t valid JSON.')).message, /^The saved Google key can't be used/);
});

test('a payment summary with no room for a section says so, and keeps the bank\'s reason whole', () => {
  const line = (n: number) => ({ n, pilot: `pilot_${n}`, cents: 360_000, uniqueId: `5000${n}-EGLL-EGCC-070126` }) as never;
  const reason = 'Aeroconomy refused the payment. It said: Insufficient funds.';
  const text = outcomeText(
    { paid: Array.from({ length: 277 }, (_, i) => line(i)), failed: Array.from({ length: 323 }, (_, i) => ({ line: line(i), reason })), skipped: [], unconfirmed: [], held: [], tick: { done: [], left: [] } } as never,
    '',
    0,
  );
  assert.ok(text.length <= 2000, String(text.length));
  assert.doesNotMatch(text, /\n✅[^\n]*\n…and/, 'not "…and 277 more" after nothing');
  assert.match(text, /\(No room to list them here\.\)/);
  assert.match(text, /Insufficient funds\./);
});

test('what was waiting for a press is put back when Discord does not take the answer, but not when someone else answered it', async () => {
  let back = 0;
  const refused = (code: number) => async () => {
    throw new DiscordAPIError({ code, message: 'no' }, code, 400, 'POST', 'https://discord.com', { body: undefined, files: [] });
  };
  await answerOrPutBack(async () => undefined, () => back++);
  assert.equal(back, 0);
  await assert.rejects(answerOrPutBack(refused(10062), () => back++));
  assert.equal(back, 1);
  await assert.rejects(answerOrPutBack(refused(40060), () => back++));
  assert.equal(back, 1);
});

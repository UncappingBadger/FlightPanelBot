/** Notifier.dmFile: a private message with one file attached, used by the settings page's "Send diagnostics" button. Everything here is made up. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { AttachmentBuilder } from 'discord.js';
import { makeHarness, type Harness } from './helpers.js';
import { FakeUser, makeDiscordHarness, type DiscordHarness } from './discord-helpers.js';

const RECIPIENT = '400000000000000001';

let h: Harness;
let d: DiscordHarness;
let user: FakeUser;

beforeEach(async () => {
  h = await makeHarness();
  d = makeDiscordHarness(h);
  user = d.client.user(new FakeUser(RECIPIENT, 'dev'));
});
afterEach(async () => {
  await h.close();
});

describe('a private message with a file attached', () => {
  it('sends the text and the file, and says it went out', async () => {
    const ok = await d.notifier.dmFile(RECIPIENT, 'Diagnostics for a server.', { name: 'diagnostics.txt', data: Buffer.from('line one\nline two', 'utf8') });
    assert.equal(ok, true);
    assert.equal(user.dms.length, 1);
    assert.equal(user.last.content, 'Diagnostics for a server.');
    const file = user.last.files[0] as AttachmentBuilder;
    assert.equal(file.name, 'diagnostics.txt');
    assert.equal((file.attachment as Buffer).toString('utf8'), 'line one\nline two');
  });

  it('says it could not when the person cannot be reached (closed DMs, an unknown user)', async () => {
    user.failDms = true;
    const ok = await d.notifier.dmFile(RECIPIENT, 'hi', { name: 'x.txt', data: Buffer.from('x') });
    assert.equal(ok, false);
    const unknown = await d.notifier.dmFile('999999999999999999', 'hi', { name: 'x.txt', data: Buffer.from('x') });
    assert.equal(unknown, false);
  });
});

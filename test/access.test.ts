/** The password of a built program: the lock the build makes, what opens it, and how it passes between the bot and the launcher. The passwords here are made up. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { MIN_PASSWORD, makeLock } from '../scripts/access-lock.mjs';
import { Gate, keepLine, opens, readPassword } from '../src/host/access.js';

const PASSWORD = 'made-up pass wörd';
const sent = (password: string) => `${Buffer.from(password).toString('base64')}\n`;

describe('the lock of a protected build', () => {
  const lock = makeLock(PASSWORD);

  it('holds a salted hash, not the password, and differs from build to build', () => {
    assert.match(lock, /^scrypt\$32768\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    assert.ok(!lock.includes(PASSWORD) && !lock.includes(Buffer.from(PASSWORD).toString('base64')));
    assert.notEqual(makeLock(PASSWORD), lock);
  });

  it('is opened by the password and by nothing else', async () => {
    assert.equal(await opens(lock, PASSWORD), true);
    assert.equal(await opens(lock, PASSWORD.normalize('NFD')), true, 'however the accent was typed');
    for (const wrong of ['', 'made-up pass word', `${PASSWORD} `, PASSWORD.toUpperCase()]) assert.equal(await opens(lock, wrong), false, JSON.stringify(wrong));
    for (const broken of ['', 'scrypt$32768$$', 'plain$1$a$b', 'scrypt$nought$YQ==$YQ==']) assert.equal(await opens(broken, PASSWORD), false, broken);
  });

  it('is not made for a password that is too short', () => {
    assert.throws(() => makeLock('x'.repeat(MIN_PASSWORD - 1)), /at least 8 characters/);
  });
});

describe('the gate of a protected build', () => {
  const lock = makeLock(PASSWORD);

  it('stays shut until the password is given, then stays open, and says it opened once', async () => {
    const opened: string[] = [];
    const gate = new Gate(lock, (password) => opened.push(password));
    for (const wrong of ['', 'made-up', PASSWORD.toUpperCase()]) assert.equal(await gate.enter(wrong), false);
    assert.equal(gate.locked, true);
    assert.deepEqual(await Promise.all([gate.enter(PASSWORD), gate.enter(PASSWORD)]), [true, true]);
    assert.equal(await gate.enter('anything'), true);
    assert.equal(gate.locked, false);
    assert.deepEqual(opened, [PASSWORD]);
  });

  it('is open from the start in a build without a password', () => assert.equal(new Gate('').locked, false));

  it('hands the password to the launcher as one marked line, which the launcher knows', () => {
    assert.equal(keepLine(PASSWORD), `FPB-KEEP-PASSWORD ${Buffer.from(PASSWORD).toString('base64')}\n`);
    assert.ok(readFileSync(new URL('../host/launcher/Launcher.cs', import.meta.url), 'utf8').includes('"FPB-KEEP-PASSWORD "'));
  });
});

describe('the password the launcher sends', () => {
  it('is read from one line, whatever stands before it', async () => {
    for (const before of ['', '\uFEFF']) {
      const input = new PassThrough();
      const read = readPassword(input);
      input.write(before + sent(PASSWORD));
      assert.equal(await read, PASSWORD);
    }
  });

  it('is read when the line is the last thing sent, with no end to it', async () => {
    const input = new PassThrough();
    const read = readPassword(input);
    input.end(sent(PASSWORD).trim());
    assert.equal(await read, PASSWORD);
  });

  it('is empty when nothing is sent, in time or at all, and is not asked of a keyboard', async () => {
    const closed = new PassThrough();
    const read = readPassword(closed);
    closed.end();
    assert.equal(await read, '');
    assert.equal(await readPassword(new PassThrough(), 5), '');
    assert.equal(await readPassword(Object.assign(new PassThrough(), { isTTY: true })), '');
  });
});

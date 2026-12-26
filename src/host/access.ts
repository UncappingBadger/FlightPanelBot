import { scrypt, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';

/**
 * The password of a built program. A release is built with a lock: the salted scrypt hash of a password its publisher chose, never the password itself
 * (scripts/access-lock.mjs makes it). Until that password is entered, the setup page shows nothing but the screen that asks for it, and the bot is not
 * started. Once it has been, the tray launcher keeps it encrypted for that Windows user and writes it to the bot's standard input every time it starts it.
 * Running from source has no lock.
 */
declare const __FPB_ACCESS__: string | undefined;
export const ACCESS_LOCK: string = typeof __FPB_ACCESS__ === 'string' ? __FPB_ACCESS__ : '';

/** Whether this password opens this lock. A lock that can't be read is opened by nothing. */
export async function opens(lock: string, password: string): Promise<boolean> {
  const [kind, cost, salt, hash] = lock.split('$');
  const N = Number(cost);
  if (kind !== 'scrypt' || !salt || !hash || !Number.isInteger(N) || N < 2 || password === '') return false;
  const wanted = Buffer.from(hash, 'base64');
  if (wanted.length === 0) return false;
  const made = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password.normalize('NFC'), Buffer.from(salt, 'base64'), wanted.length, { N, r: 8, p: 1, maxmem: 256 * N * 8 }, (e, key) => (e ? reject(e) : resolve(key)));
  });
  return timingSafeEqual(made, wanted);
}

/** Shut until the right password is given, then open for as long as the program runs. */
export class Gate {
  private shut: boolean;

  constructor(
    private readonly lock: string,
    /** Called once, with the password, when it goes from shut to open. */
    private readonly onOpen: (password: string) => void = () => {},
  ) {
    this.shut = lock !== '';
  }

  get locked(): boolean {
    return this.shut;
  }

  /** Whether it is open after this try. A wrong password changes nothing. */
  async enter(password: string): Promise<boolean> {
    // (Asked twice whether it is still shut: another try may have opened it while this one was being checked.)
    if (this.shut && (await opens(this.lock, password)) && this.shut) {
      this.shut = false;
      this.onOpen(password);
    }
    return !this.shut;
  }
}

/** The line on the bot's standard output that hands the launcher a password to keep. The launcher knows it too, and never writes it to a log. */
export const keepLine = (password: string): string => `FPB-KEEP-PASSWORD ${Buffer.from(password).toString('base64')}\n`;

/**
 * The password the launcher sends: one line, in base64 so that no character of it depends on a code page, and empty when it has none. Empty too when nothing
 * comes in time, and at once for a keyboard (somebody running the bot by hand enters the password on the setup page like anybody else).
 */
export function readPassword(input: Readable & { isTTY?: boolean }, timeoutMs = 10_000): Promise<string> {
  if (input.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let text = '';
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      input.destroy();
      // (Anything that is not base64, such as a byte-order mark put in front by the sender, is no part of it.)
      resolve(Buffer.from((text.split('\n')[0] ?? '').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    input.on('data', (chunk: Buffer | string) => {
      text += chunk.toString();
      if (text.includes('\n') || text.length > 4000) finish();
    });
    input.on('end', finish);
    input.on('error', finish);
  });
}

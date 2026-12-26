// The lock built into a program that needs a password (see src/host/access.ts, which opens it): the salted scrypt hash of the password, never the password.
import { randomBytes, scryptSync } from 'node:crypto';

/** The hash is in the download, so it can be guessed at away from the program: a short password would not last. */
export const MIN_PASSWORD = 8;

export function makeLock(password, salt = randomBytes(16)) {
  if ([...password].length < MIN_PASSWORD) throw new Error(`The password must be at least ${MIN_PASSWORD} characters.`);
  const N = 32_768;
  const hash = scryptSync(password.normalize('NFC'), salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 });
  return `scrypt$${N}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

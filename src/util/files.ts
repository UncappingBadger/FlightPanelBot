import { renameSync } from 'node:fs';

/** What Windows answers when a file cannot be replaced because something has it open at that instant. */
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const TRIES = 10;

/**
 * Put a finished temporary file in place of another. Windows will not replace a file that something has open at that very moment (the tray
 * reading it, a virus scanner looking at it), so it waits a moment and tries again, for well under a second in all, before giving up.
 */
export function replaceFile(from: string, to: string, rename: (a: string, b: string) => void = renameSync): void {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (e) {
      if (attempt >= TRIES || !BUSY.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * attempt);
    }
  }
}

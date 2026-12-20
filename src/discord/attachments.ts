import { readTextCapped } from '../util/http.js';
import { UserError } from './errors.js';

/** The only addresses a file attached in Discord is downloaded from. */
export const ATTACHMENT_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

const DOWNLOAD_TIMEOUT_MS = 15_000;

/**
 * The text of a file somebody attached in Discord. Only Discord's own addresses are fetched, and no more than `maxBytes` is ever read (a file that
 * claims to be small and isn't is cut off as it arrives). Refusals are in words the person can act on.
 */
export async function downloadAttachment(fetchFn: typeof fetch, file: { name?: string | null; size: number; url: string }, maxBytes: number): Promise<string> {
  const limit = `${Math.round(maxBytes / 1024)} KB`;
  if (file.size > maxBytes) throw new UserError(`That file is larger than ${limit}.`);
  let host = '';
  try {
    host = new URL(file.url).hostname;
  } catch {
    /* refused below */
  }
  if (!ATTACHMENT_HOSTS.has(host)) throw new UserError('Please attach the file directly (I only read files uploaded to Discord).');
  const res = await fetchFn(file.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch(() => null);
  if (!res || !res.ok) throw new UserError("I couldn't download that file. Try uploading it again.");
  const text = await readTextCapped(res, maxBytes).catch(() => null);
  if (text === null) throw new UserError(`That file is larger than ${limit}.`);
  return text;
}

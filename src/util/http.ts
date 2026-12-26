/**
 * Runs `attempt`, reporting its outcome to `onResult` (for the Status page) before resolving or rethrowing:
 * `true` and no detail on success, `false` and the error's message on failure. The failure still propagates.
 */
export async function tracked<T>(onResult: (ok: boolean, detail: string | null) => void, attempt: () => Promise<T>): Promise<T> {
  try {
    const value = await attempt();
    onResult(true, null);
    return value;
  } catch (e) {
    onResult(false, e instanceof Error ? e.message : String(e));
    throw e;
  }
}

/**
 * Read a response body as text, giving up (and returning null) as soon as it turns out to be longer than `maxBytes`,
 * without keeping the rest of it in memory. `res.text()` reads everything before a length can be checked, so a server
 * that sends far too much would be held in memory first and refused second; this refuses it as it arrives.
 */
export async function readTextCapped(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? null : text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

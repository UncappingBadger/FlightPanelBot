import { z } from 'zod';
import { readTextCapped } from '../util/http.js';
import { silentLogger, type Logger } from '../util/log.js';
import { AEROCONOMY_API, AeroconomyError } from './http.js';

/**
 * The one place the bot writes anything to Aeroconomy's own aircraft/manifest records: `PUT /api/v1/airlines/{id}/aircraft/{serial}/manifest`,
 * "Load a VA manifest" (https://aeroconomy.com/docs/api-v1/airline-load-manifest). A separate class from `AeroconomyClient` for the same
 * reason `AeroconomyPaymentsClient` is its own class (see payments.ts): so a reader of the code can see where a write is possible, and so
 * that nothing which only reads Aeroconomy's public data can load a manifest onto someone's aircraft. Used only by the auto-manifest
 * feature (services/airframeMonitor.ts), and only once the owner has switched it on - off by default, see host/settings.ts's `autoManifest`.
 *
 * `Authorization: Bearer <the bot's own FsHub personal access token>` - the same token already used for the "locked" preflight check
 * (http.ts's own 401/403 error text names it); there is no separate Aeroconomy credential to ask the owner for instead.
 *
 * Unlike a payment, this write is not documented as idempotent and carries no `Idempotency-Key`: Aeroconomy's own docs say "existing
 * manifests are not replaced and a manifest already loaded on another aircraft must first be unloaded", so repeating the exact same
 * load either repeats a harmless no-op or comes back 422 ("unavailable or ineligible") - neither can double up the assignment, so
 * there is nothing here that needs the payment client's same-key replay bookkeeping. A request that gets no clear answer (a dropped
 * connection, a timeout, a 5xx) is simply reported as failed: the caller re-checks Aeroconomy's own state from scratch on its next
 * attempt (at least `AUTO_MANIFEST_RETRY_MS` later - airframeMonitor.ts) rather than this class guessing whether it went through.
 */

const TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 400_000;
/** Tries at one load, after the first 429. */
const MAX_ATTEMPTS = 3;

export interface ManifestAssignClientOptions {
  fetchFn?: typeof fetch;
  logger?: Logger;
  userAgent?: string;
  baseUrl?: string;
  /** Waits between a 429 and trying again. Tests make it instant. */
  sleep?: (ms: number) => Promise<void>;
}

export type LoadManifestOutcome =
  /** Aeroconomy confirmed the manifest is now loaded onto this serial. */
  | { ok: true; serial: number }
  /** Aeroconomy refused, or could not be asked in time: nothing was loaded. `reason` is safe to show/log. */
  | { ok: false; status: number; reason: string };

const objectOrMissing = (v: unknown): unknown => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined);

const Aircraft = z
  .object({
    data: z.preprocess(
      objectOrMissing,
      z
        .object({
          serial: z.union([z.string(), z.number()]).nullish(),
          contract_manifest: z.preprocess(objectOrMissing, z.object({ id: z.number().int().nullish() }).passthrough().optional()),
        })
        .passthrough()
        .optional(),
    ),
  })
  .passthrough();

const ErrorBody = z.object({ message: z.string().nullish() }).passthrough();

/** Text from an answer that is safe to show: no control characters, one line, short. */
const safeText = (s: string, max = 160): string =>
  s
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** An aircraft serial as Aeroconomy writes it (`00000042`, or a plain number): the number, or null for anything else. */
function serialOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,10}$/.test(v.trim()) ? Number(v.trim()) : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export class AeroconomyManifestClient {
  private readonly fetchFn: typeof fetch;
  private readonly log: Logger;
  private readonly userAgent: string;
  private readonly base: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly token: string,
    opts: ManifestAssignClientOptions = {},
  ) {
    this.fetchFn = opts.fetchFn ?? fetch;
    this.log = opts.logger ?? silentLogger;
    this.userAgent = opts.userAgent ?? 'FlightPanelBot';
    this.base = (opts.baseUrl ?? AEROCONOMY_API).replace(/\/+$/, '');
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Loads and locks `contractManifestId` onto the aircraft `serial` operated by `airlineId`. Resolves with Aeroconomy's answer either
   * way (taken, or refused); throws `AeroconomyError` only when the request itself could not be completed at all (never reached
   * Aeroconomy, sent more than expected, or answered with something that isn't the confirmation it should be) - the caller treats
   * that the same as a refusal and simply tries again next poll.
   */
  async loadManifest(airlineId: number, serial: number, contractManifestId: number): Promise<LoadManifestOutcome> {
    if (!Number.isSafeInteger(airlineId) || airlineId <= 0 || !Number.isSafeInteger(serial) || serial <= 0 || !Number.isSafeInteger(contractManifestId) || contractManifestId <= 0) {
      return { ok: false, status: 0, reason: 'One of the airline, aircraft or manifest is not a usable number, so nothing was sent.' };
    }
    const what = `manifest ${contractManifestId} onto aircraft ${serial} (airline ${airlineId})`;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(`${this.base}/airlines/${airlineId}/aircraft/${serial}/manifest`, {
          method: 'PUT',
          redirect: 'manual',
          headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': this.userAgent, authorization: `Bearer ${this.token}` },
          body: JSON.stringify({ contract_manifest_id: contractManifestId }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (e) {
        throw new AeroconomyError(`Aeroconomy could not be reached to load ${what} (${e instanceof Error ? e.name : 'error'}).`);
      }

      if (res.status === 429) {
        await res.body?.cancel().catch(() => undefined);
        const asked = Number(res.headers.get('retry-after'));
        const seconds = Math.min(60, Number.isFinite(asked) && asked > 0 ? asked : 20 * attempt);
        if (attempt >= MAX_ATTEMPTS) return { ok: false, status: 429, reason: 'Aeroconomy asked me to slow down, and still did after waiting. Nothing was loaded.' };
        this.log.debug(`Aeroconomy said slow down loading ${what}; waiting ${seconds} seconds`);
        await this.sleep(seconds * 1000);
        continue;
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        throw new AeroconomyError(`Aeroconomy answered loading ${what} with a redirect, which I do not follow.`, res.status);
      }

      const text = await readTextCapped(res, MAX_BODY_BYTES);
      if (text === null) throw new AeroconomyError(`Aeroconomy sent far more than expected answering the load of ${what}.`);
      if (res.status === 200) return this.loaded(res.status, text, serial, contractManifestId, what);
      return { ok: false, status: res.status, reason: this.refusal(res.status, text) };
    }
  }

  /** A 200: check it is the load that was asked for, then say so. Aeroconomy's own example response for this endpoint is the full
   *  aircraft record, with `serial` and `contract_manifest.id` among it - both are checked against what was sent. */
  private loaded(status: number, text: string, serial: number, contractManifestId: number, what: string): LoadManifestOutcome {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const answer = Aircraft.safeParse(json);
    if (!answer.success) throw new AeroconomyError(`Aeroconomy accepted the load of ${what} but sent an answer I do not understand, so I cannot confirm it.`, status);
    const data = answer.data.data;
    if (!data) throw new AeroconomyError(`Aeroconomy accepted the load of ${what} but did not say what it was, so I cannot confirm it.`, status);
    const gotSerial = serialOf(data.serial);
    if (gotSerial !== null && gotSerial !== serial) throw new AeroconomyError(`Aeroconomy answered with a different aircraft than the one I loaded ${what} onto, so I cannot confirm it.`, status);
    const gotManifestId = data.contract_manifest?.id ?? null;
    if (gotManifestId !== null && gotManifestId !== contractManifestId) throw new AeroconomyError(`Aeroconomy answered with a different manifest than the one I loaded ${what}, so I cannot confirm it.`, status);
    this.log.info(`Aeroconomy loaded ${what}`);
    return { ok: true, serial };
  }

  /** What a refusal says, in words that are safe to show. Nothing was loaded. */
  private refusal(status: number, text: string): string {
    let said = '';
    try {
      const body = ErrorBody.safeParse(JSON.parse(text));
      if (body.success) said = safeText(body.data.message ?? '');
    } catch {
      said = '';
    }
    const generic: Record<number, string> = {
      401: 'Aeroconomy did not accept the FsHub token, so it could not load the manifest.',
      403: 'The account the FsHub token belongs to does not control this airline, so Aeroconomy would not load the manifest.',
      404: 'Aeroconomy could not find the airline, aircraft or manifest.',
      422: 'Aeroconomy refused to load the manifest (unavailable or ineligible).',
    };
    const base = generic[status] ?? `Aeroconomy refused to load the manifest (${status}).`;
    return said && !base.includes(said) ? `${base} It said: ${said}` : base;
  }
}

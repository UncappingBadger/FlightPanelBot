/**
 * The person the once-a-day note goes to when the host has not chosen anyone (settings.json `dailyNoteUserId` wins when it is set).
 *
 * It is put in at build time (`npm run build:host` reads it from the environment or from a git-ignored file, see scripts/build-host.mjs;
 * esbuild replaces `__FPB_NOTE_USER__`), so no person's ID is ever part of the source. A dev run, a test, or a build that was given
 * none has no built-in person, and then the note is off unless a host turns it on.
 */
declare const __FPB_NOTE_USER__: string | undefined;

/** The text if it is a Discord user ID (15 to 21 digits), else an empty string. */
export function validNoteUser(raw: unknown): string {
  return typeof raw === 'string' && /^\d{15,21}$/.test(raw) ? raw : '';
}

export const BUILT_IN_NOTE_USER: string = validNoteUser(typeof __FPB_NOTE_USER__ === 'undefined' ? undefined : __FPB_NOTE_USER__);

/**
 * The channel Doris, the flight attendant, posts in (services/doris.ts). Put in at build time the same way (`__FPB_DORIS_CHANNEL__`), so no
 * server's channel is part of the source. A build given none has no Doris.
 */
declare const __FPB_DORIS_CHANNEL__: string | undefined;

export const BUILT_IN_DORIS_CHANNEL: string = validNoteUser(typeof __FPB_DORIS_CHANNEL__ === 'undefined' ? undefined : __FPB_DORIS_CHANNEL__);

/**
 * The one account the settings page's "Send diagnostics" button can DM a problem report to. Put in at build time the same way
 * (`__FPB_DIAGNOSTICS_USER__`), so no person's ID is part of the source. A build given none has no such button: there is nobody to send it to.
 */
declare const __FPB_DIAGNOSTICS_USER__: string | undefined;

export const BUILT_IN_DIAGNOSTICS_USER: string = validNoteUser(typeof __FPB_DIAGNOSTICS_USER__ === 'undefined' ? undefined : __FPB_DIAGNOSTICS_USER__);

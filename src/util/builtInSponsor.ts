/**
 * Who the settings page's Status tab credits with "Proudly supporting", and their logo, as a `data:` URI. Put in at build time
 * (`npm run build:host` reads "sponsorName" and "sponsorLogo" from build-local.json, git-ignored, see scripts/build-host.mjs;
 * esbuild replaces `__FPB_SPONSOR_NAME__` and `__FPB_SPONSOR_LOGO__`), so no sponsor's name or artwork is ever part of the source.
 * A dev run, a test, or a build given neither shows no sponsor at all.
 */
declare const __FPB_SPONSOR_NAME__: string | undefined;
declare const __FPB_SPONSOR_LOGO__: string | undefined;

const name = typeof __FPB_SPONSOR_NAME__ === 'undefined' ? '' : __FPB_SPONSOR_NAME__;
const logo = typeof __FPB_SPONSOR_LOGO__ === 'undefined' ? '' : __FPB_SPONSOR_LOGO__;

export const BUILT_IN_SPONSOR: { name: string; logo: string } | null = name && logo ? { name, logo } : null;

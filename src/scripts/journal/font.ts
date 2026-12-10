/**
 * The journal's handwriting: Caveat (SIL Open Font License), self-hosted from
 * @fontsource/caveat so the CSP can stay at font-src 'self'. Loaded with the
 * FontFace API before any page texture is drawn, and added to document.fonts
 * so the write dialog and the flat pages can use it from CSS too.
 */
import latin500 from '@fontsource/caveat/files/caveat-latin-500-normal.woff2?url';
import latinExt500 from '@fontsource/caveat/files/caveat-latin-ext-500-normal.woff2?url';
import latin700 from '@fontsource/caveat/files/caveat-latin-700-normal.woff2?url';

export const HAND_FAMILY = 'Journal Hand';
/** For canvas `font` strings and CSS. */
export const HAND = `'${HAND_FAMILY}', 'Bradley Hand', 'Segoe Print', 'Comic Sans MS', cursive`;

const LATIN = 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
const LATIN_EXT = 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF';

let loading: Promise<void> | null = null;

/** Resolves when the hand is ready (or, if it can't load, at once: canvas falls back to a system script). */
export function loadHand(): Promise<void> {
  return (loading ??= (async () => {
    if (typeof FontFace === 'undefined') return;
    const faces = [
      new FontFace(HAND_FAMILY, `url(${latin500}) format('woff2')`, { weight: '500', unicodeRange: LATIN, display: 'swap' }),
      new FontFace(HAND_FAMILY, `url(${latinExt500}) format('woff2')`, { weight: '500', unicodeRange: LATIN_EXT, display: 'swap' }),
      new FontFace(HAND_FAMILY, `url(${latin700}) format('woff2')`, { weight: '700', unicodeRange: LATIN, display: 'swap' }),
    ];
    await Promise.all(
      faces.map(async (f) => {
        try {
          await f.load();
          document.fonts.add(f);
        } catch (err) {
          console.warn('journal: handwriting font unavailable', err);
        }
      }),
    );
  })());
}

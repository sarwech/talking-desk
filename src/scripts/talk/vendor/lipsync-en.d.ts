// Types for the vendored lipsync-en.mjs (TalkingHead 1.8.2, MIT). Import it
// without the extension (`./vendor/lipsync-en`): TypeScript then picks up this
// file and Vite resolves the .mjs.

export interface LipsyncVisemes {
  /** The upper-cased input. */
  words: string;
  /** Oculus viseme codes without the `viseme_` prefix: 'aa', 'PP', 'sil', … */
  visemes: string[];
  /** Start of each viseme, in relative units (1 ≈ an average viseme). */
  times: number[];
  /** Length of each viseme, in the same relative units. */
  durations: number[];
  i: number;
}

export declare class LipsyncEn {
  constructor();
  /** Spells out numbers and symbols ("50%" → "fifty percent"), strips diacritics. */
  preProcessText(s: string): string;
  wordsToVisemes(w: string): LipsyncVisemes;
}

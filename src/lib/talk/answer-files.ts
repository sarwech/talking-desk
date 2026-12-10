/**
 * Where answers made ahead of time live, and how a question names its file. Kept apart from
 * answers.ts (which makes them, with the server's TTS) so the home page can read it at build time
 * without the server's code.
 */

/** Where the site serves pre-made answers from (public/talk/answers/). */
export const ANSWERS_PATH = '/talk/answers';

/** A question's file name: public/talk/answers/<slug>.ndjson. */
export function answerSlug(question: string): string {
  const slug = question
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'answer';
}

/** The words as they're spoken: spacing doesn't matter. */
export function answerWords(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Where an answer's clips are: public/talk/answers/clips/<slug>-<sentence>-<light>.mp4. */
export function clipFile(slug: string, sentence: number, light: 'day' | 'evening'): string {
  return `${slug}-${sentence}-${light}.mp4`;
}

/** public/talk/answers/index.json: what each answer's file was made from. */
export interface AnswersIndex {
  voice: string;
  model: string;
  settings: { stability: number; similarity_boost: number; style: number; use_speaker_boost: boolean };
  /** The video face's clips, when made: what with. */
  video?: { model: string; resolution: string; lead: number; tail: number };
  answers: Record<
    string,
    {
      q: string;
      a: string;
      /** What its speech was made from (answerHash). */
      hash: string;
      sentences: number;
      seconds: number;
      /** Every sentence has its clip in both lights: what they were made from. Absent: no video. */
      clips?: string;
    }
  >;
}

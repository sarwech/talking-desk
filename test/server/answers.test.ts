import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { clipFile } from '../../src/lib/talk/answer-files';
import { answerHash, answerSentences, answerSlug, answerWords, type AnswersIndex } from '../../src/lib/talk/answers';
import { getConfig } from '../../src/lib/talk/config';
import { site } from '../../src/lib/site';

const DIR = new URL('../../public/talk/answers/', import.meta.url);
const SPEECH = new URL(`file://${process.env.PERSONA_DIR}/answers/`);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lines = (file: URL): any[] => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
/** Whether the persona's answers have been made (scripts/talk/answers.ts). Until then only the rules are checked. */
const MADE = existsSync(new URL('index.json', DIR));
const index: AnswersIndex = MADE ? JSON.parse(readFileSync(new URL('index.json', DIR), 'utf8')) : { voice: '', model: '', settings: {} as AnswersIndex['settings'], answers: {} };

describe('answers made ahead of time', () => {
  it('names a file after its question', () => {
    expect(answerSlug("What's an AI Growth Engineer?")).toBe('what-s-an-ai-growth-engineer');
    expect(answerSlug('  Café?! ')).toBe('cafe');
    expect(answerSlug('???')).toBe('answer');
  });

  it('makes the speech again when the words, voice, model or settings change, not the spacing', () => {
    const c = { ...getConfig({ ELEVENLABS_VOICE_ID: 'v1' }), ttsModel: 'eleven_v4' };
    const h = answerHash('Hello there. Hi.', c);
    expect(answerHash(' Hello   there.\\nHi. '.replace('\\n', '\n'), c)).toBe(h);
    expect(answerHash('Hello there! Hi.', c)).not.toBe(h);
    expect(answerHash('Hello there. Hi.', { ...c, voiceId: 'v2' })).not.toBe(h);
    expect(answerHash('Hello there. Hi.', { ...c, ttsModel: 'eleven_v4_turbo' })).not.toBe(h);
    expect(answerHash('Hello there. Hi.', { ...c, voiceSettings: { ...c.voiceSettings, similarity_boost: 0.8 } })).not.toBe(h);
  });

  it('cuts an answer into sentences as a live answer would be', () => {
    expect(answerSentences('By day I work at VEED. On the side, Space Bandits.')).toEqual(['By day I work at VEED.', 'On the side, Space Bandits.']);
  });

  // If this fails, site.yaml's answers changed: make them (node scripts/talk/run.mjs scripts/talk/answers.ts).
  it.skipIf(!MADE)("has speech made for every question in site.yaml, saying today's words", () => {
    expect(site.talk.answers.length).toBeGreaterThan(0);
    for (const { q, a } of site.talk.answers) {
      const slug = answerSlug(q);
      const made = index.answers[slug];
      expect(made, q).toBeDefined();
      expect(made.a, q).toBe(answerWords(a));
      const speech = lines(new URL(`${slug}.ndjson`, SPEECH));
      expect(speech.at(-1)).toEqual({ type: 'done' });
      const sentences = speech.slice(0, -1);
      expect(sentences.every((l) => l.type === 'sentence' && l.audio.length > 1000 && l.alignment.chars.length > 0), q).toBe(true);
      expect(sentences.map((l) => l.text), q).toEqual(answerSentences(a));
      expect(made.sentences, q).toBe(sentences.length);
    }
    // Nothing left over from questions no longer asked.
    expect(Object.keys(index.answers).sort()).toEqual(site.talk.answers.map((x) => answerSlug(x.q)).sort());
  });

  it.skipIf(!MADE)("with the video face: every sentence's clip in both lights, and the page plays the speech they were made from", () => {
    expect(site.office.face?.video).toBeDefined();
    expect(index.video).toMatchObject({ model: 'veed/fabric-1.0', lead: 0.35, tail: 0.6 });
    for (const [slug, made] of Object.entries(index.answers)) {
      expect(made.clips, slug).toBeTruthy();
      const speech = lines(new URL(`${slug}.ndjson`, SPEECH)).slice(0, -1);
      const page = lines(new URL(`${slug}.ndjson`, DIR));
      expect(page.at(-1)).toEqual({ type: 'done' });
      page.slice(0, -1).forEach((l, i) => {
        // The same words, with a moment of silence either side (so longer), and the timings moved by it.
        expect(l.text).toBe(speech[i].text);
        expect(l.audio.length).toBeGreaterThan(speech[i].audio.length);
        expect(l.alignment.starts[0] - speech[i].alignment.starts[0]).toBeCloseTo(0.34, 1);
        for (const light of ['day', 'evening'] as const) {
          const url: string = l.clips[light];
          expect(url).toBe(`/talk/answers/clips/${clipFile(slug, i, light)}?v=${made.clips}`);
          const file = new URL(`clips/${clipFile(slug, i, light)}`, DIR);
          expect(existsSync(file), url).toBe(true);
          // An MP4 (its ftyp box), of a size that is a clip, not an error page.
          const bytes = readFileSync(file);
          expect(bytes.subarray(4, 8).toString()).toBe('ftyp');
          expect(bytes.length).toBeGreaterThan(50_000);
        }
      });
    }
  });

  it.skipIf(!MADE)('in the voice the site speaks with, with Eleven v4', () => {
    expect(index.voice).toMatch(/^[A-Za-z0-9]{16,32}$/);
    expect(index.model).toBe('eleven_v4');
  });
});

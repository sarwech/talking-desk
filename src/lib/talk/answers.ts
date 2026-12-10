/**
 * Answers made ahead of time (site.yaml → talk.answers). While live answers are off the home page
 * offers only these questions, and plays each answer from a file: its sentences, spoken through the
 * same TTS path as a live answer, in the same NDJSON shape (sentence lines, then "done"). Nothing a
 * visitor does costs anything. scripts/talk/answers.ts makes the files into public/talk/answers/.
 */
import { createHash } from 'node:crypto';
import { answerWords } from './answer-files';
import type { TalkConfig } from './config';
import { SentenceBuffer } from './guardrails';
import { ndjsonLine } from './http';
import { synthesise, type SentenceLine } from './turns';

export { ANSWERS_PATH, answerSlug, answerWords, type AnswersIndex } from './answer-files';

/** What an answer's speech is made from. A change to any of it makes the speech again. */
export function answerHash(text: string, config: Pick<TalkConfig, 'voiceId' | 'ttsModel' | 'voiceSettings'>): string {
  return createHash('sha256')
    .update(JSON.stringify([answerWords(text), config.voiceId, config.ttsModel, config.voiceSettings]))
    .digest('base64url')
    .slice(0, 16);
}

/** The answer's sentences, as a live answer would be cut into them. */
export function answerSentences(text: string): string[] {
  const buffer = new SentenceBuffer();
  return [...buffer.push(answerWords(text)), ...buffer.flush()];
}

/** Speaks an answer sentence by sentence (each knowing the ones before it): its NDJSON body. */
export async function renderAnswer(config: TalkConfig, text: string): Promise<{ body: Uint8Array; sentences: number; seconds: number }> {
  const sentences = answerSentences(text);
  const lines: SentenceLine[] = [];
  let seconds = 0;
  for (let i = 0; i < sentences.length; i++) {
    const clip = await synthesise(config, sentences[i], sentences.slice(0, i).join(' '));
    lines.push({ type: 'sentence', text: sentences[i], audio: clip.audio, alignment: clip.alignment });
    seconds += clip.alignment.ends.at(-1) ?? 0;
  }
  const body = Buffer.concat([...lines, { type: 'done' }].map(ndjsonLine));
  return { body, sentences: lines.length, seconds: Math.round(seconds * 10) / 10 };
}


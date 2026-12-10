/**
 * Makes the answers in site.yaml (talk.answers) ahead of time, so the home page can play them
 * without the server (src/scripts/talk/curated.ts). Only what changed is made again.
 *
 *   1. The speech: each answer spoken sentence by sentence in the site's voice, with Eleven v4
 *      (ANSWERS_TTS_MODEL), kept in persona/answers/<slug>.ndjson. Needs ELEVENLABS_API_KEY and
 *      ELEVENLABS_VOICE_ID.
 *   2. The video face (when office.face.video is set and FAL_KEY is there): for every sentence, a
 *      clip in each light, made by Fabric (AVATAR_MODEL) from the still for that light and the
 *      sentence's speech with a moment of silence before and after (AVATAR_LEAD_SECONDS /
 *      AVATAR_TAIL_SECONDS), into public/talk/answers/clips/. As the server makes a live one
 *      (src/lib/talk/video.ts), so a clip starts and ends on his resting face.
 *   3. What the page plays, public/talk/answers/<slug>.ndjson: with clips, the padded speech (the
 *      clips were made from it), its timings moved by the silence, and each sentence's clips by
 *      light; without, the speech as made. And index.json: what everything was made from.
 *
 *   node scripts/talk/run.mjs scripts/talk/answers.ts [--force] [--no-video] [--dry] [--only <slug,…>]
 *
 * Prints what each step cost. Files for questions no longer listed are removed.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ANSWERS_PATH, answerHash, answerSlug, answerWords, renderAnswer, type AnswersIndex } from '../../src/lib/talk/answers';
import { clipFile } from '../../src/lib/talk/answer-files';
import { getConfig } from '../../src/lib/talk/config';
import { falRun, falUpload } from '../../src/lib/talk/fal';
import { padMp3 } from '../../src/lib/talk/mp3';
import { getVideoConfig, type Light } from '../../src/lib/talk/video';
import { site } from '../../src/lib/site';

const SPEECH = path.resolve(process.env.PERSONA_DIR ?? 'persona', 'answers');
const OUT = path.resolve('public/talk/answers');
const CLIPS = path.join(OUT, 'clips');
const LIGHTS: Light[] = ['day', 'evening'];
/** Clips made at once. */
const AT_ONCE = 6;

interface Line {
  type: 'sentence';
  text: string;
  audio: string;
  alignment: { chars: string[]; starts: number[]; ends: number[] };
  clips?: Record<Light, string>;
}

export async function main(args: string[]): Promise<number> {
  const force = args.includes('--force');
  const dry = args.includes('--dry');
  const onlyAt = args.indexOf('--only');
  const only = onlyAt >= 0 ? new Set((args[onlyAt + 1] ?? '').split(',')) : undefined;
  const config = { ...getConfig(process.env), ttsModel: process.env.ANSWERS_TTS_MODEL?.trim() || 'eleven_v4' };
  const video = getVideoConfig(process.env);
  const withVideo = !args.includes('--no-video') && !!site.office.face?.video && !!video.falKey;
  for (const dir of [SPEECH, OUT, CLIPS]) mkdirSync(dir, { recursive: true });
  const indexFile = path.join(OUT, 'index.json');
  const old: AnswersIndex | undefined = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : undefined;
  const next: AnswersIndex = { voice: config.voiceId ?? old?.voice ?? '', model: config.ttsModel, settings: config.voiceSettings, answers: {} };
  const videoMade = { model: video.model, resolution: video.resolution, lead: video.lead, tail: video.tail };
  // The stills go into every clip's hash: a new photograph makes them again.
  const stills = Object.fromEntries(LIGHTS.map((l) => [l, readFileSync(path.join(video.stillsDir, `still-${l}.jpg`))])) as Record<Light, Buffer>;
  const stillsHash = createHash('sha256').update(stills.day).update(stills.evening).digest('hex').slice(0, 12);
  let spent = 0;
  const fal = { key: video.falKey ?? '', timeoutMs: 300_000 };
  const stillUrls = new Map<Light, Promise<string>>();
  const stillUrl = (l: Light) => {
    if (!stillUrls.has(l)) stillUrls.set(l, falUpload(fal, stills[l], 'image/jpeg', `still-${l}.jpg`));
    return stillUrls.get(l)!;
  };

  for (const { q, a } of site.talk.answers) {
    const slug = answerSlug(q);
    const kept = old?.answers[slug];
    // --only: the others stay as they are.
    if (only && !only.has(slug)) {
      if (kept) next.answers[slug] = kept;
      continue;
    }
    const speechFile = path.join(SPEECH, `${slug}.ndjson`);
    const hash = answerHash(a, config);

    // 1. The speech.
    let speech: Line[];
    if (!force && kept?.hash === hash && existsSync(speechFile)) {
      speech = readLines(speechFile);
    } else {
      if (dry) {
        console.log(`would make the speech for ${slug}`);
        continue;
      }
      if (!config.elevenLabsApiKey || !config.voiceId) {
        console.error(`${slug}: its speech needs making: set ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID.`);
        return 2;
      }
      const started = Date.now();
      const { body } = await renderAnswer(config, a);
      writeFileSync(speechFile, body);
      speech = readLines(speechFile);
      console.log(`speech ${slug}: ${speech.length} sentences, ${answerWords(a).length} characters, ${((Date.now() - started) / 1000).toFixed(1)} s`);
    }
    const seconds = Math.round(speech.reduce((s, l) => s + (l.alignment.ends.at(-1) ?? 0), 0) * 10) / 10;
    const entry: AnswersIndex['answers'][string] = { q, a: answerWords(a), hash, sentences: speech.length, seconds };

    // 2. The clips.
    const clipsHash = createHash('sha256').update(JSON.stringify([hash, stillsHash, videoMade])).digest('base64url').slice(0, 12);
    const files = speech.flatMap((_, i) => LIGHTS.map((l) => ({ i, l, file: path.join(CLIPS, clipFile(slug, i, l)) })));
    const padded = speech.map((l) => padMp3(Buffer.from(l.audio, 'base64'), video.lead, video.tail));
    let haveClips = !force && kept?.clips === clipsHash && files.every((f) => existsSync(f.file));
    if (withVideo && !haveClips && !dry) {
      const started = Date.now();
      const audioUrls = new Map<number, Promise<string>>();
      const audioUrl = (i: number) => {
        if (!audioUrls.has(i)) audioUrls.set(i, falUpload(fal, padded[i].bytes, 'audio/mpeg', `${slug}-${i}.mp3`));
        return audioUrls.get(i)!;
      };
      await pool(files, AT_ONCE, async ({ i, l, file }) => {
        const run = await falRun<{ video?: { url?: string } }>(video.model, { image_url: await stillUrl(l), audio_url: await audioUrl(i), resolution: video.resolution }, fal);
        const url = run.result.video?.url;
        if (!url) throw new Error(`${slug} ${i} ${l}: no video in the result`);
        const res = await fetch(url);
        if (!res.ok) throw new Error(`${slug} ${i} ${l}: download ${res.status}`);
        writeFileSync(file, new Uint8Array(await res.arrayBuffer()));
        shrink(file);
        spent += padded[i].seconds * video.pricePerSecond;
      });
      haveClips = true;
      const clipSeconds = padded.reduce((s, p) => s + p.seconds, 0) * LIGHTS.length;
      console.log(`clips  ${slug}: ${files.length} (${clipSeconds.toFixed(1)} s of video, about $${(clipSeconds * video.pricePerSecond).toFixed(2)}), ${((Date.now() - started) / 1000).toFixed(0)} s`);
    }
    if (dry) {
      console.log(`${slug}: speech ${kept?.hash === hash ? 'kept' : 'to make'}, clips ${haveClips ? 'kept' : withVideo ? 'to make' : 'none'}`);
      continue;
    }

    // 3. What the page plays.
    const lines: Line[] = haveClips
      ? speech.map((l, i) => ({
          ...l,
          audio: Buffer.from(padded[i].bytes).toString('base64'),
          alignment: { chars: l.alignment.chars, starts: l.alignment.starts.map((t) => t + padded[i].lead), ends: l.alignment.ends.map((t) => t + padded[i].lead) },
          clips: Object.fromEntries(LIGHTS.map((light) => [light, `${ANSWERS_PATH}/clips/${clipFile(slug, i, light)}?v=${clipsHash}`])) as Record<Light, string>,
        }))
      : speech;
    writeFileSync(path.join(OUT, `${slug}.ndjson`), `${[...lines, { type: 'done' }].map((l) => JSON.stringify(l)).join('\n')}\n`);
    if (haveClips) entry.clips = clipsHash;
    next.answers[slug] = entry;
    if (!kept || kept.hash !== hash || kept.clips !== entry.clips) console.log(`page   ${slug}: ${haveClips ? 'with clips' : 'speech only'}`);
  }
  if (dry) return 0;
  if (Object.values(next.answers).some((x) => x.clips)) next.video = videoMade;
  // --only: nothing else is touched.
  if (only) {
    writeFileSync(indexFile, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`done (only ${[...only].join(', ')}); fal spent about $${spent.toFixed(2)}`);
    return 0;
  }

  // Questions no longer listed: their files go.
  const slugs = new Set(Object.keys(next.answers));
  const gone = (f: string, dir: string, ok: boolean) => {
    if (ok) return;
    unlinkSync(path.join(dir, f));
    console.log(`removed ${path.relative(process.cwd(), path.join(dir, f))}`);
  };
  for (const f of readdirSync(OUT)) if (f.endsWith('.ndjson')) gone(f, OUT, slugs.has(f.slice(0, -7)));
  for (const f of readdirSync(SPEECH)) if (f.endsWith('.ndjson')) gone(f, SPEECH, slugs.has(f.slice(0, -7)));
  for (const f of readdirSync(CLIPS)) gone(f, CLIPS, [...slugs].some((s) => next.answers[s].clips && f.startsWith(`${s}-`) && /^\d+-(day|evening)\.mp4$/.test(f.slice(s.length + 1)) && Number(f.slice(s.length + 1).split('-')[0]) < next.answers[s].sentences));
  writeFileSync(indexFile, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`done: ${Object.keys(next.answers).length} answers, ${Object.values(next.answers).filter((x) => x.clips).length} with clips; fal spent about $${spent.toFixed(2)}`);
  return 0;
}

/**
 * A clip as the page needs it, when ffmpeg is here: the same frames at the same times, no sound
 * (it plays muted: the sound is the answer's own), a third of the size. Without ffmpeg, as made.
 */
export function shrink(file: string): void {
  const tmp = `${file}.tmp.mp4`;
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-an', '-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough', '-movflags', '+faststart', tmp]);
    renameSync(tmp, file);
  } catch {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function readLines(file: string): Line[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((l): l is Line => l.type === 'sentence');
}

/** Runs `job` on every item, `n` at a time; the first failure stops it. */
async function pool<T>(items: T[], n: number, job: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await job(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

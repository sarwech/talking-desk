/**
 * Makes what the video face needs ahead of time, with the server's own code
 * (src/lib/talk/video.ts), so it is exactly what the server would make:
 *
 *   node scripts/video-face/run.mjs scripts/video-face/prerender.ts idle <day|evening> [seconds]
 *     The listening loop: the model given the still and silence. Written to
 *     public/avatar/idle-<light>.mp4 (re-encoded smaller when ffmpeg is there).
 *
 *   node scripts/video-face/run.mjs scripts/video-face/prerender.ts answers <capture.json> <day|evening>
 *     Sentences whose speech is already at hand (the voice's own MP3s, from the
 *     live site's answers), made into clips and kept in AVATAR_DIR as the server
 *     keeps them; a question with them becomes that question's kept answer.
 *     capture.json: [{ "question"?: "…", "sentences": [{ "text": "…", "mp3": "path" }] }]
 *
 * Needs FAL_KEY. ELEVENLABS_VOICE_ID must be the server's and AVATAR_TTS_MODEL the
 * model the MP3s were made with (both are part of each clip's address). Prints what
 * each clip cost and how long it took.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { falRun, falUpload } from '../../src/lib/talk/fal';
import { silentFrame } from '../../src/lib/talk/mp3';
import { getVideoConfig, VideoFaces, type Light } from '../../src/lib/talk/video';

/** MPEG-1 Layer III, 64 kbps, 44.1 kHz, mono: the shape of ElevenLabs' mp3_44100_64. */
const MP3_HEADER = 0xfffb50c0;

export async function main(args: string[]): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === 'idle') return idle(rest[0] as Light, Number(rest[1] ?? 8));
  if (cmd === 'answers') return answers(rest[0], rest[1] as Light);
  console.error('usage: prerender.ts idle <day|evening> [seconds] | answers <capture.json> <day|evening>');
  return 2;
}

function light(l: string): l is Light {
  return l === 'day' || l === 'evening';
}

async function idle(l: Light, seconds: number): Promise<number> {
  if (!light(l)) return 2;
  const config = getVideoConfig();
  if (!config.falKey) throw new Error('FAL_KEY is not set');
  const frame = silentFrame(MP3_HEADER);
  const n = Math.round(seconds / (1152 / 44100));
  const mp3 = new Uint8Array(frame.length * n);
  for (let i = 0; i < n; i++) mp3.set(frame, i * frame.length);
  const fal = { key: config.falKey, timeoutMs: 300_000 };
  const started = Date.now();
  const [image, audio] = await Promise.all([
    falUpload(fal, readFileSync(path.join(config.stillsDir, `still-${l}.jpg`)), 'image/jpeg', `still-${l}.jpg`),
    falUpload(fal, mp3, 'audio/mpeg', `silence-${seconds}s.mp3`),
  ]);
  const run = await falRun<{ video?: { url?: string } }>(config.model, { image_url: image, audio_url: audio, resolution: config.resolution }, fal);
  const res = await fetch(run.result.video!.url!);
  const raw = path.resolve(`public/avatar/idle-${l}.raw.mp4`);
  writeFileSync(raw, new Uint8Array(await res.arrayBuffer()));
  const out = path.resolve(`public/avatar/idle-${l}.mp4`);
  shrink(raw, out);
  const cost = Math.round(n * (1152 / 44100) * config.pricePerSecond * 1000) / 1000;
  console.log(JSON.stringify({ idle: l, seconds: Math.round(n * (1152 / 44100) * 100) / 100, cost, queueMs: run.queueMs, runMs: run.runMs, ms: Date.now() - started, file: path.relative(process.cwd(), out) }));
  return 0;
}

/** A smaller file for the page (no sound: the loop is silent), or the model's own if ffmpeg isn't there. */
function shrink(raw: string, out: string) {
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-an', '-c:v', 'libx264', '-preset', 'slow', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
    unlinkSync(raw);
  } catch {
    renameSync(raw, out);
  }
}

interface Capture {
  question?: string;
  sentences: { text: string; mp3: string }[];
}

async function answers(file: string, l: Light): Promise<number> {
  if (!file || !light(l)) return 2;
  const config = getVideoConfig();
  if (!config.falKey) throw new Error('FAL_KEY is not set');
  const faces = new VideoFaces(config, process.env.ELEVENLABS_VOICE_ID ?? '', { log: (e) => console.log(JSON.stringify(e)) });
  const base = path.dirname(path.resolve(file));
  const captures = JSON.parse(readFileSync(file, 'utf8')) as Capture[];
  let failed = 0;
  for (const c of captures) {
    const mp3s = new Map(c.sentences.map((s) => [s.text, path.resolve(base, s.mp3)]));
    // The speech is at hand: "synthesising" is reading it. Its timings are spread evenly over it
    // (only the frame atlas uses them, and a video conversation doesn't show the atlas).
    const replay = async (text: string) => {
      const mp3 = mp3s.get(text);
      if (!mp3 || !existsSync(mp3)) throw new Error(`no speech for "${text}"`);
      const audio = readFileSync(mp3).toString('base64');
      const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mp3]).toString().trim()) || text.length / 16;
      const chars = [...text];
      const step = seconds / Math.max(1, chars.length);
      return { audio, alignment: { chars, starts: chars.map((_, i) => i * step), ends: chars.map((_, i) => (i + 1) * step) } };
    };
    // Every sentence at once, as the server makes an answer.
    const made = await Promise.all(c.sentences.map((s, i) => faces.sentence(l, s.text, c.sentences.slice(0, i).map((x) => x.text).join(' '), replay, undefined)));
    const ok = made.every((m) => m.clip);
    if (!ok) failed++;
    if (c.question && ok) faces.store.keepAnswer(c.question, made.map((m) => m.text));
    console.log(JSON.stringify({ question: c.question ?? null, sentences: made.length, clips: made.filter((m) => m.clip).length, cached: made.filter((m) => m.cached).length }));
  }
  console.log(JSON.stringify({ spentToday: faces.store.spent() }));
  return failed ? 1 : 0;
}

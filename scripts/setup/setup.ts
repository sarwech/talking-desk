/**
 * Makes the site yours in one go: photos of you and your ElevenLabs voice in, your desk out.
 *
 *   npm run setup -- --photo me.jpg [--photo another.jpg] [--yes]
 *
 * Steps, in order (each is skipped once it's done; --redo <step,…> makes one again,
 * --steps <step,…> runs only those):
 *
 *   desk     you, sitting at the empty desk (scripts/setup/room/day.jpg): an image model on fal
 *            is given the room and your photos              → persona/office/desk-day.jpg
 *   evening  the same photograph relit for the evening       → persona/office/desk-evening.jpg
 *   measure  where your face, hair and shoulders are (MediaPipe, on this machine), written into
 *            persona/site.yaml → office (the face's square and mask, the video's square, where the
 *            headline may reach, the dot on you)
 *   plates   the photographs in every size the page serves  → public/office/
 *   face     your face, alive: frames of it in many poses (LivePortrait on fal), day and evening
 *                                                            → public/face/, public/face-evening/
 *   video    the video face's stills and listening loops (Fabric on fal) → public/avatar/
 *   answers  your questions' answers in your voice, with your face (ElevenLabs, Fabric)
 *                                                            → persona/answers/, public/talk/answers/
 *   images   the link preview and your portrait              → public/og.jpg, public/me.jpg
 *
 * Then talk is switched on (persona/site.yaml → talk.enabled). It asks before spending anything,
 * says what each step cost, and never prints a key.
 *
 * Keys, in the environment or in .env: FAL_KEY (pictures and video), ELEVENLABS_API_KEY and
 * ELEVENLABS_VOICE_ID (your voice: an instant voice clone needs a paid ElevenLabs plan).
 * Needs Python 3.12+ and ffmpeg (the face), and Node.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import sharp from 'sharp';
import { parseDocument, type Document } from 'yaml';
import { falRun, falUpload, type FalOptions } from '../../src/lib/talk/fal';

const ROOT = path.resolve('.');
const PERSONA = path.resolve(process.env.PERSONA_DIR ?? 'persona');
const HERE = path.join(ROOT, 'scripts/setup');
const STATE_DIR = path.join(HERE, '.state');
const STEPS = ['desk', 'evening', 'measure', 'plates', 'face', 'video', 'answers', 'images'] as const;
type Step = (typeof STEPS)[number];

/** The image model and what it is asked for. Prices: fal's list prices, USD. */
const IMAGE_MODEL = process.env.SETUP_IMAGE_MODEL?.trim() || 'openai/gpt-image-2.5/sunburst/edit';
/**
 * GPT Image 2.5 at 3840 x 2160, high: about $0.10, plus about a cent for each picture it's given.
 * A face (LivePortrait, about 190 frames) came to about $0.42 a light in a real run; Fabric is $0.08
 * a second of video, and an answer's video runs about a second for every 14 characters, plus a
 * second a sentence, in each light.
 */
const COST = { image: 0.13, face: 0.42, idle: 0.64, fabricSecond: 0.08 };
const MODELS = {
  'face_landmarker.task': 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task',
  'selfie_multiclass_256x256.tflite': 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite',
};

interface Measure {
  subject: { x: number; y: number; top: number; bottom: number };
  wall: { head: number; arm: number };
  face: { x: number; y: number; side: number; outline: [number, number][] };
  video: { x: number; y: number; side: number };
  me: { x: number; y: number };
  crop: [number, number, number];
  videoCrop: [number, number, number];
}

const log = (s = '') => console.log(s);
const file = (...p: string[]) => path.join(...p);
const done = (p: string) => existsSync(p) && statSync(p).size > 0;

/** KEY=value lines from .env, under whatever the environment already has. */
function loadDotEnv() {
  const f = file(ROOT, '.env');
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
}

function args(argv: string[]) {
  const out = { photos: [] as string[], steps: [...STEPS] as Step[], redo: new Set<Step>(), yes: false, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => argv[++i] ?? '';
    const steps = (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean) as Step[];
    if (a === '--photo') out.photos.push(path.resolve(next()));
    else if (a === '--steps') out.steps = steps(next());
    else if (a === '--redo') for (const s of steps(next())) out.redo.add(s);
    else if (a === '--yes' || a === '-y') out.yes = true;
    else if (a === '--dry') out.dry = true;
    else throw new Error(`unknown option ${a} (see the top of scripts/setup/setup.ts)`);
  }
  for (const s of [...out.steps, ...out.redo]) if (!STEPS.includes(s)) throw new Error(`unknown step "${s}": ${STEPS.join(', ')}`);
  return out;
}

function run(cmd: string, argv: string[], env: Record<string, string> = {}) {
  const r = spawnSync(cmd, argv, { stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${path.relative(ROOT, cmd) || cmd} stopped (exit ${r.status}), see above`);
}

const have = (cmd: string, argv = ['--version']) => spawnSync(cmd, argv, { stdio: 'ignore' }).status === 0;

/** A file's fingerprint, to know whether a step's inputs changed since it ran. */
const hashOf = (paths: string[]) => createHash('sha256').update(paths.map((p) => (existsSync(p) ? readFileSync(p) : Buffer.from(p))).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0))).digest('hex').slice(0, 16);

// ── Python, for measuring (MediaPipe) ────────────────────────────────────────

function python(): string {
  const venv = file(HERE, '.venv');
  const py = file(venv, 'bin/python');
  if (!existsSync(py)) {
    log('  setting up a private Python for measuring (MediaPipe), once…');
    run('python3', ['-m', 'venv', venv]);
    run(py, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '-r', file(HERE, 'requirements.txt')]);
  }
  const models = file(HERE, '.models');
  mkdirSync(models, { recursive: true });
  for (const [name, url] of Object.entries(MODELS)) {
    if (!done(file(models, name))) run('curl', ['-sSL', '--fail', '-o', file(models, name), url]);
  }
  return py;
}

function measure(photo: string): Measure {
  const py = python();
  const r = spawnSync(py, [file(HERE, 'measure.py'), photo, file(HERE, '.models'), '--debug', file(STATE_DIR, 'measure.png')], { encoding: 'utf8', env: { ...process.env, GLOG_minloglevel: '3', TF_CPP_MIN_LOG_LEVEL: '3' } });
  if (r.status !== 0) {
    const why = (r.stdout + r.stderr).split('\n').filter((l) => l && !/^(W|I|E)0000|INFO:|WARNING:/.test(l)).slice(-4).join('\n');
    if (/libEGL|libGLES/.test(why)) throw new Error('MediaPipe needs EGL on Linux: apt-get install libegl1 libgles2');
    throw new Error(`measuring failed:\n${why}`);
  }
  return JSON.parse(r.stdout.trim().split('\n').at(-1)!) as Measure;
}

// ── The pictures ─────────────────────────────────────────────────────────────

async function edit(fal: FalOptions, prompt: string, images: string[], out: string) {
  const urls = [];
  for (const p of images) urls.push(await falUpload(fal, new Uint8Array(readFileSync(p)), 'image/jpeg', path.basename(p)));
  const run = await falRun<{ images?: { url: string }[] }>(IMAGE_MODEL, { prompt, image_urls: urls, image_size: { width: 3840, height: 2160 }, quality: 'high' }, { ...fal, timeoutMs: 600_000, pollMs: 2000 });
  const url = run.result.images?.[0]?.url;
  if (!url) throw new Error(`${IMAGE_MODEL} gave no picture`);
  const bytes = Buffer.from(await (await fetch(url)).arrayBuffer());
  await sharp(bytes).resize(3840, 2160, { fit: 'cover' }).jpeg({ quality: 92 }).toFile(out);
}

/** Your photos as JPEGs no wider than 2048 px (the model wants a few, not huge ones). */
async function photosFor(photos: string[]): Promise<string[]> {
  const out = [];
  for (const [i, p] of photos.entries()) {
    const f = file(STATE_DIR, `photo-${i + 1}.jpg`);
    await sharp(p).rotate().resize(2048, 2048, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 92 }).toFile(f);
    out.push(f);
  }
  return out;
}

// ── persona/site.yaml ────────────────────────────────────────────────────────

function site(): Document {
  return parseDocument(readFileSync(file(PERSONA, 'site.yaml'), 'utf8'));
}

function save(doc: Document) {
  writeFileSync(file(PERSONA, 'site.yaml'), doc.toString({ lineWidth: 0 }));
}

/** A small map or list written on one line, as the file writes them. */
function flow(doc: Document, value: unknown) {
  const node = doc.createNode(value) as { flow?: boolean; items?: unknown[] };
  node.flow = true;
  for (const item of node.items ?? []) if (item && typeof item === 'object' && 'flow' in (item as object)) (item as { flow: boolean }).flow = true;
  return node;
}

function writeMeasure(m: Measure) {
  const doc = site();
  doc.setIn(['office', 'subject'], flow(doc, m.subject));
  doc.setIn(['office', 'wall'], flow(doc, m.wall));
  doc.setIn(['office', 'face', 'x'], m.face.x);
  doc.setIn(['office', 'face', 'y'], m.face.y);
  doc.setIn(['office', 'face', 'side'], m.face.side);
  const outline = doc.createNode(m.face.outline) as { flow?: boolean; items: { flow?: boolean }[] };
  outline.flow = true;
  for (const p of outline.items) p.flow = true;
  doc.setIn(['office', 'face', 'mask', 'outline'], outline);
  doc.setIn(['office', 'face', 'video'], flow(doc, m.video));
  // The dot on you: the prop that opens the questions.
  const props = doc.getIn(['office', 'props']) as { items: { get(k: string): unknown; set(k: string, v: unknown): void }[] } | undefined;
  for (const p of props?.items ?? []) {
    if (p.get('prompt') === true) {
      p.set('x', m.me.x);
      p.set('y', m.me.y);
    }
  }
  save(doc);
}

function switchOn(atlas: boolean) {
  const doc = site();
  if (atlas) {
    doc.setIn(['office', 'face', 'atlas', 'day'], '/face/manifest.json');
    doc.setIn(['office', 'face', 'atlas', 'evening'], '/face-evening/manifest.json');
    doc.setIn(['talk', 'face'], '/face/manifest.json');
  }
  doc.setIn(['talk', 'enabled'], true);
  save(doc);
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function main(argv: string[]): Promise<number> {
  loadDotEnv();
  const opts = args(argv);
  mkdirSync(STATE_DIR, { recursive: true });
  const fal: FalOptions = { key: process.env.FAL_KEY?.trim() ?? '' };
  const voice = process.env.ELEVENLABS_VOICE_ID?.trim();
  const office = file(PERSONA, 'office');
  const day = file(office, 'desk-day.jpg');
  const evening = file(office, 'desk-evening.jpg');
  const stamp = file(STATE_DIR, 'desk.json');
  const photosHash = opts.photos.length ? hashOf(opts.photos) : undefined;
  const madeFrom = existsSync(stamp) ? (JSON.parse(readFileSync(stamp, 'utf8')) as { photos?: string }).photos : undefined;

  // What there is to do, and what it costs.
  const todo = (s: Step, isDone: boolean) => opts.steps.includes(s) && (opts.redo.has(s) || !isDone);
  const plan: Record<Step, boolean> = {
    desk: todo('desk', !!madeFrom && (!photosHash || madeFrom === photosHash)),
    evening: false,
    measure: false,
    plates: false,
    face: todo('face', done(file(ROOT, 'public/face/manifest.json')) && done(file(ROOT, 'public/face-evening/manifest.json'))),
    video: todo('video', ['day', 'evening'].every((l) => done(file(ROOT, `public/avatar/idle-${l}.mp4`)))),
    answers: todo('answers', done(file(ROOT, 'public/talk/answers/index.json'))),
    images: todo('images', done(file(ROOT, 'public/me.jpg'))),
  };
  // A new desk means everything after it again.
  const fresh = plan.desk;
  plan.evening = todo('evening', !fresh && !!madeFrom && done(evening) && statSync(evening).mtimeMs >= statSync(day).mtimeMs);
  plan.measure = todo('measure', !fresh && !plan.evening && done(file(STATE_DIR, 'measure.json')));
  plan.plates = opts.steps.includes('plates') && (fresh || plan.evening || opts.redo.has('plates') || !madeFrom);
  for (const s of ['face', 'video', 'images'] as const) if (opts.steps.includes(s) && (fresh || plan.evening)) plan[s] = true;
  if (plan.desk && !opts.photos.length) {
    log('Give it a photo or two of you: npm run setup -- --photo me.jpg');
    log('Face the camera, mouth closed, head and shoulders, in good light. More than one helps it get you right.');
    return 2;
  }

  const answerList = (parseDocument(readFileSync(file(PERSONA, 'site.yaml'), 'utf8')).toJS()?.talk?.answers ?? []) as { a?: string }[];
  const answers = answerList.length;
  const videoSeconds = answerList.reduce((n, { a = '' }) => n + a.length / 14 + (a.match(/[.!?](\s|$)/g)?.length || 1), 0) * 2;
  const cost =
    (plan.desk ? COST.image : 0) + (plan.desk || plan.evening ? COST.image : 0) + (plan.face ? COST.face * 2 : 0) + (plan.video ? COST.idle * 2 : 0) + (plan.answers ? videoSeconds * COST.fabricSecond : 0);
  log('');
  log('This will:');
  const say: Record<Step, string> = {
    desk: `put you at the desk (${IMAGE_MODEL})`,
    evening: 'relight the photograph for the evening',
    measure: 'measure where you are in it (on this machine)',
    plates: 'make the photographs in every size the page serves',
    face: 'make your face, alive, day and evening (LivePortrait)',
    video: 'make the video face: its stills and listening loops (Fabric)',
    answers: `make the ${answers} ready-made answers in your voice, with your face (ElevenLabs, Fabric)`,
    images: 'make the link preview and your portrait',
  };
  for (const s of STEPS) if (plan[s] || (s === 'evening' && plan.desk)) log(`  · ${say[s]}`);
  if (!STEPS.some((s) => plan[s])) {
    log('  nothing: every step is done. --redo <step> makes one again.');
    return 0;
  }
  log(`About $${cost.toFixed(2)} on fal${plan.answers ? ', and a few cents of ElevenLabs credits' : ''}.`);
  const needsFal = plan.desk || plan.evening || plan.face || plan.video || plan.answers;
  if (needsFal && !fal.key) {
    log('\nFAL_KEY is missing: put it in .env (fal.ai/dashboard/keys).');
    return 2;
  }
  if (plan.answers && (!voice || !process.env.ELEVENLABS_API_KEY)) {
    log('\nELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are missing (for your voice): put them in .env, or leave out the answers: --steps desk,evening,measure,plates,face,video,images');
    return 2;
  }
  if (plan.face && !(have('python3') && have('ffmpeg', ['-version']))) {
    log('\nThe face needs Python 3.12+ and ffmpeg.');
    return 2;
  }
  if (opts.dry) return 0;
  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      log('\nAdd --yes to go ahead without being asked.');
      return 2;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ok = /^y/i.test(await rl.question('Go ahead? [y/N] '));
    rl.close();
    if (!ok) return 1;
  }

  const t0 = Date.now();
  let at = '';
  try {
    if (plan.desk) {
      at = 'desk';
      log('\n── desk: you, at the desk');
      const prompt = readFileSync(file(HERE, 'prompts/seat.txt'), 'utf8');
      await edit(fal, prompt, [file(HERE, 'room/day.jpg'), ...(await photosFor(opts.photos))], day);
      // A first look: is someone sitting where the page expects a face?
      const m = measure(day);
      if (m.subject.x < 48 || m.subject.x > 66 || m.subject.top < 12 || m.subject.bottom > 60) {
        log(`  Careful: the face is at ${m.subject.x}% across and ${m.subject.top}–${m.subject.bottom}% down, not where the room expects it (about 57%, 23–48%).`);
        log('  Have a look at persona/office/desk-day.jpg; --redo desk tries again.');
      }
      writeFileSync(stamp, JSON.stringify({ photos: photosHash, model: IMAGE_MODEL, at: new Date().toISOString() }) + '\n');
      log('  → persona/office/desk-day.jpg');
    }
    if (plan.desk || plan.evening) {
      at = 'evening';
      log('\n── evening: the same photograph, relit');
      await edit(fal, readFileSync(file(HERE, 'prompts/evening.txt'), 'utf8'), [day], evening);
      log('  → persona/office/desk-evening.jpg');
    }
    let m: Measure | undefined = existsSync(file(STATE_DIR, 'measure.json')) ? JSON.parse(readFileSync(file(STATE_DIR, 'measure.json'), 'utf8')) : undefined;
    if (plan.desk || plan.evening || plan.measure || !m) {
      at = 'measure';
      log('\n── measure: where you are in the photograph');
      m = measure(day);
      writeFileSync(file(STATE_DIR, 'measure.json'), JSON.stringify(m, null, 1) + '\n');
      writeMeasure(m);
      log(`  your face's square ${m.crop.join(', ')}; written into persona/site.yaml → office (a picture of it: scripts/setup/.state/measure.png)`);
    }
    if (plan.plates) {
      at = 'plates';
      log('\n── plates: the photographs, in every size');
      run('node', [file(ROOT, 'scripts/office/build-plates.mjs')]);
    }
    if (plan.face) {
      at = 'face';
      log('\n── face: your face, alive (evening, then day)');
      const crop = m.crop.join(',');
      run(file(ROOT, 'scripts/face/run.sh'), ['--photo', evening, '--crop', crop, '--out', file(ROOT, 'public/face-evening')]);
      run(file(ROOT, 'scripts/face/run.sh'), ['--photo', day, '--crop', crop]);
    }
    if (plan.video) {
      at = 'video';
      log('\n── video: the video face');
      const avatar = file(ROOT, 'public/avatar');
      mkdirSync(avatar, { recursive: true });
      const [x, y, side] = m.videoCrop;
      for (const [l, photo] of [['day', day], ['evening', evening]] as const) {
        await sharp(photo).extract({ left: x, top: y, width: side, height: side }).resize(1200, 1200).jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toFile(file(avatar, `still-${l}.jpg`));
        run('node', [file(ROOT, 'scripts/video-face/run.mjs'), file(ROOT, 'scripts/video-face/prerender.ts'), 'idle', l], { AVATAR_STILLS_DIR: avatar });
      }
    }
    if (plan.answers) {
      at = 'answers';
      log('\n── answers: in your voice, with your face');
      run('node', [file(ROOT, 'scripts/talk/run.mjs'), file(ROOT, 'scripts/talk/answers.ts'), ...(opts.redo.has('answers') ? ['--force'] : [])], { AVATAR_STILLS_DIR: file(ROOT, 'public/avatar') });
    }
    if (plan.images) {
      at = 'images';
      log('\n── images: the link preview and your portrait');
      const meta = await sharp(day).metadata();
      const h = Math.round((meta.width! * 630) / 1200);
      await sharp(day).extract({ left: 0, top: Math.round((meta.height! - h) / 2), width: meta.width!, height: h }).resize(1200, 630).jpeg({ quality: 85 }).toFile(file(ROOT, 'public/og.jpg'));
      const [x, y, side] = m.videoCrop;
      await sharp(day).extract({ left: x, top: y, width: side, height: side }).resize(800, 800).jpeg({ quality: 88 }).toFile(file(ROOT, 'public/me.jpg'));
      log('  → public/og.jpg, public/me.jpg');
    }
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    log(`\nStopped at ${at}: ${why.split('\n')[0]}`);
    if (/balance|locked/i.test(why)) log('Your fal balance looks empty: top up at fal.ai/dashboard/billing.');
    log('Run the same command again once that’s sorted: what’s done is kept, and it carries on from there.');
    return 1;
  }

  const faceMade = done(file(ROOT, 'public/face/manifest.json')) && done(file(ROOT, 'public/face-evening/manifest.json'));
  const answersMade = done(file(ROOT, 'public/talk/answers/index.json'));
  if (faceMade && answersMade) {
    switchOn(true);
    log('\nTalk is on (persona/site.yaml → talk.enabled).');
  } else log(`\nTalk stays off until ${[!faceMade && 'your face', !answersMade && 'your answers'].filter(Boolean).join(' and ')} ${faceMade || answersMade ? 'is' : 'are'} made.`);
  log(`Done in ${Math.round((Date.now() - t0) / 1000)} s. Now: npm run dev, and have a look. Commit persona/ and public/ when you're happy.`);
  try {
    execFileSync('git', ['status', '--short', 'persona', 'public'], { stdio: ['ignore', 'inherit', 'ignore'] });
  } catch {
    // Not a git checkout: nothing to show.
  }
  return 0;
}

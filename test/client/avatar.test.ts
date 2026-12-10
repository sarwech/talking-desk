import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { avatarStateFor, createAvatar } from '../../src/scripts/talk/avatar';
import { compensate, composeExpression, LAM_GAINS, LAM_KEYS } from '../../src/scripts/talk/avatar-lam';
import { FACE_KEYS, FaceMotion, writeFaceWeights } from '../../src/scripts/talk/idle';
import { DRIVEN_KEYS, LipSync, type Weights } from '../../src/scripts/talk/lipsync';

/** The renderer's bundled motionConfig, read straight from the installed package. */
function bundledMotionConfig() {
  const src = readFileSync(
    new URL('../../node_modules/gaussian-splat-renderer-for-lam/build/gaussian-splat-renderer-for-lam.module.js', import.meta.url),
    'utf8',
  );
  const table = (name: string) => {
    const body = src.match(new RegExp(`var ${name.replace('$', '\\$')} = (\\{[^}]*\\});`))?.[1];
    if (!body) throw new Error(`${name} not found in the renderer bundle`);
    return JSON.parse(body.replace(/(\w+):/g, '"$1":')) as Record<string, number>;
  };
  return { offset: table('offset'), scale: table('scale$1') };
}

/** What the renderer does to getExpressionData()'s result, in place. */
function applyRendererGains(sent: Record<string, number>, cfg: ReturnType<typeof bundledMotionConfig>) {
  for (const k in sent) {
    if (cfg.offset[k] !== undefined && cfg.scale[k] !== undefined) sent[k] = sent[k] * cfg.scale[k] + cfg.offset[k];
  }
  return sent;
}

describe('LAM gain compensation', () => {
  const cfg = bundledMotionConfig();

  it('mirrors the installed renderer’s gain table', () => {
    for (const [k, scale] of Object.entries(cfg.scale)) {
      expect(cfg.offset[k], k).toBe(0);
      expect(LAM_GAINS[k] ?? 1, k).toBe(scale);
    }
    for (const k of Object.keys(LAM_GAINS)) expect(cfg.scale[k], k).toBeDefined();
  });

  it('pre-divides so the renderer ends up with exactly our weights', () => {
    const ls = new LipSync();
    ls.onAlignment([...'mama fifa'], [0, 70, 140, 210, 280, 350, 420, 490, 560], Array(9).fill(70), 0);
    for (let t = 0; t < 900; t += 16) {
      const w = ls.frame(t, 0.4);
      const sent = compensate(w);
      expect(sent).not.toBe(w);
      expect(Object.keys(sent).sort()).toEqual([...DRIVEN_KEYS].sort());
      const rendered = applyRendererGains(sent, cfg);
      for (const k of DRIVEN_KEYS) expect(rendered[k]).toBeCloseTo(w[k], 12);
    }
  });

  it('composes mouth and idle face into one reused object the renderer turns back into our weights', () => {
    const ls = new LipSync();
    const motion = new FaceMotion({ random: () => 0.3 });
    ls.onAlignment([...'mama fifa'], [0, 70, 140, 210, 280, 350, 420, 490, 560], Array(9).fill(70), 0);
    const out: Weights = {};
    for (let t = 0; t < 900; t += 16) {
      motion.setPointer(Math.sin(t / 200), 0.3, t);
      const mouth = ls.frame(t, 0.4);
      const pose = motion.update(t, 0.4);
      const sent = composeExpression(pose, mouth, out);
      expect(sent).toBe(out);
      expect(Object.keys(sent).sort()).toEqual([...LAM_KEYS].sort());
      const intended = writeFaceWeights(pose, { ...mouth });
      // The renderer scales in place; the next frame rewrites every key.
      const rendered = applyRendererGains({ ...sent }, cfg);
      for (const k of LAM_KEYS) expect(rendered[k]).toBeCloseTo(intended[k], 12);
    }
    expect(new Set(LAM_KEYS).size).toBe(DRIVEN_KEYS.length + FACE_KEYS.length);
    // Blinks or brows a driver still sends are ignored; the idle face owns them.
    composeExpression(motion.update(1000), { jawOpen: 2, eyeBlinkLeft: 1 }, out);
    expect(out.jawOpen).toBeCloseTo(1 / LAM_GAINS.jawOpen, 12);
    expect(out.eyeBlinkLeft).toBe(motion.pose.blink);
    composeExpression(motion.update(1016), undefined, out);
    expect(out.jawOpen).toBe(0);
  });

  it('never mutates its input and leaves unscaled keys alone', () => {
    const w = { jawOpen: 0.6, mouthShrugUpper: 0.5, eyeBlinkLeft: 0.3 };
    const sent = compensate(w);
    expect(w).toEqual({ jawOpen: 0.6, mouthShrugUpper: 0.5, eyeBlinkLeft: 0.3 });
    expect(sent.jawOpen).toBeCloseTo(0.5, 12);
    expect(sent.mouthShrugUpper).toBeCloseTo(5, 12);
    expect(sent.eyeBlinkLeft).toBe(0.3);
  });
});

describe('avatar selection', () => {
  it('maps session status to avatar state', () => {
    expect(avatarStateFor('listening')).toBe('Listening');
    expect(avatarStateFor('thinking')).toBe('Thinking');
    expect(avatarStateFor('connecting')).toBe('Thinking');
    expect(avatarStateFor('speaking')).toBe('Responding');
    for (const s of ['idle', 'ended', 'error'] as const) expect(avatarStateFor(s)).toBe('Idle');
  });

  it('starts on the photo, with or without an asset', async () => {
    expect((await createAvatar({})).kind).toBe('photo');
    expect((await createAvatar({ assetUrl: '/avatar/me.zip' })).kind).toBe('photo');
  });
});

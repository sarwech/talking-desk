/**
 * Synthesised drums and the click (no sample files). Each takes the context
 * and an output node, so the same code plays live and in the WAV export.
 * Adapted from an earlier stand-alone loop station (src/audio/sounds.js).
 */
import type { Hit } from './core';

export type Drum = 'kick' | 'snare' | 'hat' | 'clap' | 'rim';

export interface Beat {
  id: string;
  label: string;
  pattern: Hit<Drum>[];
}

const hits = (sound: Drum, steps: number[]): Hit<Drum>[] => steps.map((step) => ({ sound, step }));
const eighths = [0, 2, 4, 6, 8, 10, 12, 14];

/** One-tap beats, all at the station's one tempo. */
export const BEATS: Beat[] = [
  { id: 'boombap', label: 'Boom bap', pattern: [...hits('kick', [0, 7, 10]), ...hits('snare', [4, 12]), ...hits('hat', eighths)] },
  { id: 'stomp', label: 'Stomp', pattern: [...hits('kick', [0, 4, 8, 12]), ...hits('clap', [4, 12]), ...hits('hat', [2, 6, 10, 14])] },
  {
    id: 'afro',
    label: 'Afro',
    pattern: [...hits('kick', [0, 4, 8, 12]), ...hits('snare', [3, 6, 11, 14]), ...hits('hat', eighths), ...hits('rim', [10])],
  },
];

const noiseCache = new WeakMap<BaseAudioContext, AudioBuffer>();
function noise(ctx: BaseAudioContext): AudioBufferSourceNode {
  let buf = noiseCache.get(ctx);
  if (!buf) {
    buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    noiseCache.set(ctx, buf);
  }
  const s = ctx.createBufferSource();
  s.buffer = buf;
  return s;
}

function osc(ctx: BaseAudioContext, type: OscillatorType, f: number) {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.value = f;
  return o;
}

function filt(ctx: BaseAudioContext, type: BiquadFilterType, f: number, q?: number) {
  const b = ctx.createBiquadFilter();
  b.type = type;
  b.frequency.value = f;
  if (q != null) b.Q.value = q;
  return b;
}

function vca(ctx: BaseAudioContext, out: AudioNode) {
  const g = ctx.createGain();
  g.gain.value = 0;
  g.connect(out);
  return g;
}

function perc(g: GainNode, t: number, peak: number, decay: number, attack = 0.002) {
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
}

export function drum(ctx: BaseAudioContext, out: AudioNode, t: number, kind: Drum): void {
  switch (kind) {
    case 'kick': {
      const o = osc(ctx, 'sine', 160);
      o.frequency.setValueAtTime(170, t);
      o.frequency.exponentialRampToValueAtTime(48, t + 0.11);
      const g = vca(ctx, out);
      perc(g, t, 1, 0.45);
      o.connect(g);
      o.start(t);
      o.stop(t + 0.5);
      const n = noise(ctx);
      const g2 = vca(ctx, out);
      perc(g2, t, 0.3, 0.015, 0.001);
      n.connect(filt(ctx, 'highpass', 2500)).connect(g2);
      n.start(t);
      n.stop(t + 0.03);
      break;
    }
    case 'snare': {
      const n = noise(ctx);
      const g = vca(ctx, out);
      perc(g, t, 0.7, 0.2, 0.001);
      n.connect(filt(ctx, 'bandpass', 1900, 0.7)).connect(g);
      n.start(t);
      n.stop(t + 0.25);
      const o = osc(ctx, 'triangle', 210);
      o.frequency.setValueAtTime(220, t);
      o.frequency.exponentialRampToValueAtTime(150, t + 0.1);
      const g2 = vca(ctx, out);
      perc(g2, t, 0.55, 0.12);
      o.connect(g2);
      o.start(t);
      o.stop(t + 0.16);
      break;
    }
    case 'hat': {
      const n = noise(ctx);
      const g = vca(ctx, out);
      perc(g, t, 0.3, 0.05, 0.001);
      n.connect(filt(ctx, 'highpass', 7200)).connect(g);
      n.start(t);
      n.stop(t + 0.08);
      break;
    }
    case 'clap': {
      const n = noise(ctx);
      const g = vca(ctx, out);
      n.connect(filt(ctx, 'bandpass', 1500, 1.1)).connect(g);
      g.gain.setValueAtTime(0.0001, t);
      for (const d of [0, 0.012, 0.024]) {
        g.gain.setValueAtTime(0.8, t + d);
        g.gain.exponentialRampToValueAtTime(0.1, t + d + 0.011);
      }
      g.gain.setValueAtTime(0.75, t + 0.034);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
      n.start(t);
      n.stop(t + 0.26);
      break;
    }
    case 'rim': {
      const o = osc(ctx, 'square', 1650);
      const g = vca(ctx, out);
      perc(g, t, 0.18, 0.035, 0.001);
      o.connect(filt(ctx, 'bandpass', 1700, 3)).connect(g);
      o.start(t);
      o.stop(t + 0.06);
      const o2 = osc(ctx, 'triangle', 480);
      const g2 = vca(ctx, out);
      perc(g2, t, 0.35, 0.03, 0.001);
      o2.connect(g2);
      o2.start(t);
      o2.stop(t + 0.05);
      break;
    }
  }
}

/** A soft wooden tick; the first beat of the bar is a little higher. */
export function click(ctx: BaseAudioContext, out: AudioNode, t: number, accent: boolean): void {
  const o = osc(ctx, 'triangle', accent ? 1320 : 990);
  const g = vca(ctx, out);
  perc(g, t, accent ? 0.32 : 0.18, 0.035, 0.001);
  o.connect(g);
  o.start(t);
  o.stop(t + 0.06);
}

// ── Keys ─────────────────────────────────────────────────────────────────────

/** A held key: call release() to let it ring out. */
export interface Voice {
  release(at?: number): void;
}

const midiHz = (m: number) => 440 * 2 ** ((m - 69) / 12);

/** A soft electric-piano-ish voice: triangle plus a quiet octave sine, through a closing low-pass. */
export function keyVoice(ctx: BaseAudioContext, out: AudioNode, midi: number, at = ctx.currentTime): Voice {
  const f = midiHz(midi);
  const body = osc(ctx, 'triangle', f);
  const air = osc(ctx, 'sine', f * 2);
  air.detune.value = 4;
  const airGain = ctx.createGain();
  airGain.gain.value = 0.18;
  const lp = filt(ctx, 'lowpass', Math.min(9000, f * 9), 0.7);
  lp.frequency.setValueAtTime(Math.min(12000, f * 14), at);
  lp.frequency.exponentialRampToValueAtTime(Math.min(6000, f * 4), at + 0.6);
  const amp = ctx.createGain();
  amp.gain.setValueAtTime(0, at);
  amp.gain.linearRampToValueAtTime(0.32, at + 0.006);
  amp.gain.setTargetAtTime(0.16, at + 0.01, 0.35);
  body.connect(lp);
  air.connect(airGain).connect(lp);
  lp.connect(amp).connect(out);
  body.start(at);
  air.start(at);
  let done = false;
  return {
    release(when = ctx.currentTime) {
      if (done) return;
      done = true;
      amp.gain.cancelScheduledValues(when);
      amp.gain.setValueAtTime(amp.gain.value, when);
      amp.gain.setTargetAtTime(0, when, 0.09);
      body.stop(when + 0.6);
      air.stop(when + 0.6);
      body.onended = () => amp.disconnect();
    },
  };
}

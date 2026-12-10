import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CellPicker,
  GazeDirector,
  GazeSpring,
  HYSTERESIS,
  Lru,
  MAX_OPEN,
  MouthMixer,
  THINK_GLANCE,
  VISEME_MOUTH,
  cellAt,
  checkManifest,
  loadOrder,
  mouthTarget,
  nearestCell,
  nearestReady,
  neighbours,
  neutralIndex,
  sequentialAlphas,
  visemesFromArkit,
  withinLimit,
  drawOffset,
  type FaceManifest,
  type MouthTarget,
} from '../../src/scripts/talk/atlas-core';
import { avatarOptions } from '../../src/scripts/talk/index';
import { LipSync } from '../../src/scripts/talk/lipsync';
import { VISEMES, type Viseme } from '../../src/scripts/talk/visemes';
import { loadFaceAtlas } from '../../src/lib/face';
import { site } from '../../src/lib/site';

const PUBLIC = new URL('../../public/', import.meta.url);
/** A real face's manifest (its layout only; the pictures are yours to make: scripts/face/README.md). */
const FIXTURES = new URL('../fixtures/', import.meta.url);
const raw = () => JSON.parse(readFileSync(new URL('face/manifest.json', FIXTURES), 'utf8')) as FaceManifest;
/** Whether this project has made its own face yet (public/face/). */
const hasFace = existsSync(new URL('face/manifest.json', PUBLIC));
const m = checkManifest(raw());
const cell = (i: number) => `${m.cells[i].yaw},${m.cells[i].pitch}`;

/** Viseme weights in VISEMES order. */
function vis(weights: Partial<Record<Viseme, number>>): Float32Array {
  const out = new Float32Array(VISEMES.length);
  for (const [k, w] of Object.entries(weights)) out[VISEMES.indexOf(k as Viseme)] = w!;
  return out;
}

describe('the shipped manifest', () => {
  it('passes the checks the runtime relies on', () => {
    expect(m.version).toBe(1);
    expect(m.cells).toHaveLength(117);
    expect(cell(neutralIndex(m))).toBe('0,0');
    expect(m.cells[neutralIndex(m)].file).toBe(m.poster);
    expect(m.talk.cells.map((t) => t.yaw)).toEqual([-8, 0, 8]);
  });

  it('points only at files that exist', () => {
    const files = [
      ...m.cells.map((c) => c.file),
      ...m.blinks.map((b) => b.file),
      ...m.reactions.map((r) => r.file),
      ...m.talk.cells.flatMap((t) => Object.values(t.mouths)),
    ];
    expect(files).toHaveLength(117 + 37 + 2 + 30);
    // Once you have made your face, every file its manifest names is there.
    if (hasFace) {
      const own = checkManifest(JSON.parse(readFileSync(new URL('face/manifest.json', PUBLIC), 'utf8')) as FaceManifest);
      const mine = [...own.cells.map((c) => c.file), ...own.blinks.map((b) => b.file), ...own.reactions.map((r) => r.file), ...own.talk.cells.flatMap((t) => Object.values(t.mouths))];
      for (const f of mine) expect(existsSync(new URL(`face/${f}`, PUBLIC)), f).toBe(true);
    }
  });

  it('loads for the page, poster included (site.yaml may switch the face off)', () => {
    // talk.face is what /lab/avatar/ shows; the home page's own face is office.face.
    expect(['', '/face/manifest.json']).toContain(site.talk.face);
    const atlas = loadFaceAtlas('/face/manifest.json', FIXTURES.pathname);
    expect(atlas).toEqual({ manifest: '/face/manifest.json', poster: `/face/neutral.webp?v=${m.hash}`, size: m.size });
  });

  it('a missing or broken atlas falls back to the photo instead of failing the build', () => {
    expect(loadFaceAtlas('', PUBLIC.pathname)).toBeUndefined();
    expect(loadFaceAtlas('/face/nope.json', PUBLIC.pathname)).toBeUndefined();
    expect(loadFaceAtlas('/favicon.svg', PUBLIC.pathname)).toBeUndefined();
  });

  it('rejects manifests the runtime could not draw', () => {
    const broken = (edit: (m: FaceManifest) => void) => () => {
      const copy = raw();
      edit(copy);
      checkManifest(copy);
    };
    expect(broken((x) => ((x as { version: number }).version = 2))).toThrow(/version/);
    expect(broken((x) => x.cells.pop())).toThrow(/117 cells/);
    expect(broken((x) => x.cells.reverse())).toThrow(/out of order/);
    expect(broken((x) => (x.cells[5].blink.strip = 99))).toThrow(/blink/);
    expect(broken((x) => delete x.talk.cells[1].mouths.a40)).toThrow(/a40/);
    expect(() => checkManifest(null)).toThrow(/not an object/);
  });
});

describe('page config → face', () => {
  it('prefers the atlas, then the LAM head, then the photo', () => {
    expect(avatarOptions({ face: '/face/manifest.json', photo: '/face/neutral.webp', avatar: '/a.zip' })).toEqual({
      atlasUrl: '/face/manifest.json',
      photoUrl: '/face/neutral.webp',
    });
    expect(avatarOptions({ face: '', avatar: '/a.zip' })).toEqual({ assetUrl: '/a.zip' });
    expect(avatarOptions({ avatar: '' })).toEqual({});
    expect(avatarOptions(undefined)).toEqual({});
  });
});

describe('cell selection', () => {
  it('indexes the grid pitch first, then yaw', () => {
    expect(cellAt(m, -24, -16)).toBe(0);
    expect(cellAt(m, 24, -16)).toBe(12);
    expect(cellAt(m, 0, 0)).toBe(58);
    expect(cellAt(m, 24, 16)).toBe(116);
    for (let i = 0; i < m.cells.length; i++) expect(cellAt(m, m.cells[i].yaw, m.cells[i].pitch)).toBe(i);
  });

  it('snaps to the nearest cell of the tier and clamps to the grid', () => {
    expect(cell(nearestCell(m, 5.9, -2.1, 'fine'))).toBe('4,-4');
    expect(cell(nearestCell(m, 5.9, -2.1, 'coarse'))).toBe('8,0');
    expect(cell(nearestCell(m, 90, -90, 'fine'))).toBe('24,-16');
    expect(cell(nearestCell(m, -90, 90, 'coarse'))).toBe('-24,16');
    for (let yaw = -30; yaw <= 30; yaw += 1.7) {
      for (let pitch = -20; pitch <= 20; pitch += 1.3) {
        expect(m.cells[nearestCell(m, yaw, pitch, 'coarse')].tier).toBe('coarse');
      }
    }
  });

  it('holds a cell until the gaze is 0.6 of a step away, so it never flickers between two', () => {
    const p = new CellPicker(m, 'fine');
    expect(cell(p.pick(0, 0))).toBe('0,0');
    // Halfway to the next cell (2°) and a little beyond: still the old one.
    expect(cell(p.pick(2.3, 0))).toBe('0,0');
    expect(cell(p.pick(HYSTERESIS * 4 - 0.01, 0))).toBe('0,0');
    expect(cell(p.pick(HYSTERESIS * 4 + 0.01, 0))).toBe('4,0');
    // Coming back, the new one holds just as long.
    expect(cell(p.pick(1.7, 0))).toBe('4,0');
    expect(cell(p.pick(1.5, 0))).toBe('0,0');
    // Either axis can trigger the change.
    expect(cell(p.pick(0, -2.5))).toBe('0,-4');
  });

  it('a gaze wobbling around a boundary changes cell once, not every frame', () => {
    const p = new CellPicker(m, 'fine');
    let changes = 0;
    let last = p.current;
    for (let t = 0; t < 600; t++) {
      const c = p.pick(2 + 0.35 * Math.sin(t / 3), 2 + 0.35 * Math.cos(t / 5));
      if (c !== last) changes++;
      last = c;
    }
    expect(changes).toBe(0);
    // Without hysteresis the same wobble would flip between cells constantly.
    let flips = 0;
    let prev = nearestCell(m, 2, 2, 'fine');
    for (let t = 0; t < 600; t++) {
      const c = nearestCell(m, 2 + 0.35 * Math.sin(t / 3), 2 + 0.35 * Math.cos(t / 5), 'fine');
      if (c !== prev) flips++;
      prev = c;
    }
    expect(flips).toBeGreaterThan(50);
  });

  it('the coarse tier steps in 8° with a proportionally wider hold', () => {
    const p = new CellPicker(m, 'coarse');
    expect(cell(p.pick(4.7, 0))).toBe('0,0');
    expect(cell(p.pick(4.9, 0))).toBe('8,0');
    expect(cell(p.pick(3.3, 0))).toBe('8,0');
    expect(cell(p.pick(3.1, 0))).toBe('0,0');
    for (let t = 0; t < 400; t++) expect(m.cells[p.pick(30 * Math.sin(t / 9), 20 * Math.cos(t / 7))].tier).toBe('coarse');
  });

  it('switching to the coarse tier leaves a fine cell at once', () => {
    const p = new CellPicker(m, 'fine');
    expect(cell(p.pick(4, 4))).toBe('4,4');
    p.tier = 'coarse';
    expect(m.cells[p.pick(4, 4)].tier).toBe('coarse');
  });

  it('a talk grid with rows above and below picks in both directions, with hysteresis on each', () => {
    const base = raw();
    const one = base.talk.cells[0];
    const grid = [];
    for (const pitch of [-8, 0, 8]) for (const yaw of [-8, 0, 8]) grid.push({ ...one, yaw, pitch, cell: cellAt(m, yaw, pitch) });
    const g = checkManifest({ ...base, talk: { ...base.talk, cells: grid } });
    const p = new CellPicker(g, 'fine');
    const at = (i: number) => `${g.cells[i].yaw},${g.cells[i].pitch}`;
    expect(at(p.pickTalk(0, 0))).toBe('0,0');
    expect(at(p.pickTalk(0, 4.7))).toBe('0,0');
    expect(at(p.pickTalk(0, 4.9))).toBe('0,8');
    expect(at(p.pickTalk(0, 3.3))).toBe('0,8');
    expect(at(p.pickTalk(30, -30))).toBe('8,-8');
    expect(at(p.pickTalk(-3, -3))).toBe('0,0');
  });

  it('while talking only the three talk cells are offered, with hysteresis between them', () => {
    const p = new CellPicker(m, 'fine');
    p.pick(12, 8);
    expect(cell(p.pickTalk(3))).toBe('0,0');
    expect(cell(p.pickTalk(4.7))).toBe('0,0');
    expect(cell(p.pickTalk(4.9))).toBe('8,0');
    expect(cell(p.pickTalk(3.3))).toBe('8,0');
    expect(cell(p.pickTalk(3.1))).toBe('0,0');
    expect(cell(p.pickTalk(-30))).toBe('-8,0');
    expect(cell(p.pickTalk(30))).toBe('8,0');
    expect(p.talkIndex(p.current)).toBe(2);
    expect(p.talkIndex(cellAt(m, 4, 0))).toBe(-1);
  });

  it('shows the nearest decoded cell while the wanted one is still decoding', () => {
    const ready = new Uint8Array(m.cells.length);
    expect(nearestReady(m, cellAt(m, 12, 4), ready)).toBe(-1);
    ready[neutralIndex(m)] = 1;
    expect(cell(nearestReady(m, cellAt(m, 12, 4), ready))).toBe('0,0');
    ready[cellAt(m, 8, 0)] = 1;
    ready[cellAt(m, 16, 8)] = 1;
    // (8,0) and (16,8) are equally near (12,4): whichever is on screen stays.
    expect(cell(nearestReady(m, cellAt(m, 12, 4), ready, cellAt(m, 16, 8)))).toBe('16,8');
    expect(cell(nearestReady(m, cellAt(m, 12, 4), ready, cellAt(m, 8, 0)))).toBe('8,0');
    ready[cellAt(m, 12, 4)] = 1;
    expect(cell(nearestReady(m, cellAt(m, 12, 4), ready, cellAt(m, 8, 0)))).toBe('12,4');
  });

  it('lists a cell’s neighbours on its tier, inside the grid', () => {
    const out: number[] = [];
    expect(neighbours(m, neutralIndex(m), 'fine', out)).toBe(8);
    expect(out.map(cell).sort()).toEqual(['-4,-4', '-4,0', '-4,4', '0,-4', '0,4', '4,-4', '4,0', '4,4'].sort());
    out.length = 0;
    expect(neighbours(m, neutralIndex(m), 'coarse', out)).toBe(8);
    expect(out.every((i) => m.cells[i].tier === 'coarse')).toBe(true);
    out.length = 0;
    expect(neighbours(m, cellAt(m, 24, 16), 'fine', out)).toBe(3);
  });
});

describe('tier ordering', () => {
  it('coarse: all 35 coarse cells, the neutral pose first, then outwards', () => {
    const order = loadOrder(m, 'coarse');
    expect(order).toHaveLength(35);
    expect(new Set(order).size).toBe(35);
    expect(order[0]).toBe(neutralIndex(m));
    expect(order.every((i) => m.cells[i].tier === 'coarse')).toBe(true);
    const dist = order.map((i) => Math.hypot(m.cells[i].yaw / 4, m.cells[i].pitch / 4));
    for (let i = 1; i < dist.length; i++) expect(dist[i]).toBeGreaterThanOrEqual(dist[i - 1]);
    // The first ring is the eye line, then up and down, then the diagonals.
    expect(order.slice(1, 9).map(cell)).toEqual(['-8,0', '8,0', '0,-8', '0,8', '-8,-8', '8,-8', '-8,8', '8,8']);
    expect(cell(order.at(-1)!)).toMatch(/^-?24,-?16$/);
  });

  it('fine: exactly the 82 cells the coarse tier lacks, nearest first', () => {
    const order = loadOrder(m, 'fine');
    expect(order).toHaveLength(82);
    expect(order.every((i) => m.cells[i].tier === 'fine')).toBe(true);
    expect(order.slice(0, 2).map(cell)).toEqual(['-4,0', '4,0']);
    const all = new Set([...loadOrder(m, 'coarse'), ...order]);
    expect(all.size).toBe(117);
    const dist = order.map((i) => Math.hypot(m.cells[i].yaw / 4, m.cells[i].pitch / 4));
    for (let i = 1; i < dist.length; i++) expect(dist[i]).toBeGreaterThanOrEqual(dist[i - 1]);
  });
});

describe('decoded-frame LRU', () => {
  it('evicts the least recently used entry beyond its capacity', () => {
    const closed: number[] = [];
    const lru = new Lru<string>(3, (k) => closed.push(k));
    lru.set(1, 'a');
    lru.set(2, 'b');
    lru.set(3, 'c');
    expect(lru.get(1)).toBe('a'); // 1 is now the freshest
    lru.set(4, 'd');
    expect(closed).toEqual([2]);
    expect([1, 2, 3, 4].map((k) => lru.has(k))).toEqual([true, false, true, true]);
    expect(lru.size).toBe(3);
  });

  it('peek does not count as a use', () => {
    const closed: number[] = [];
    const lru = new Lru<string>(2, (k) => closed.push(k));
    lru.set(1, 'a');
    lru.set(2, 'b');
    expect(lru.peek(1)).toBe('a');
    lru.set(3, 'c');
    expect(closed).toEqual([1]);
  });

  it('never evicts pinned entries; unpinning lets them go', () => {
    const closed: number[] = [];
    const lru = new Lru<string>(2, (k) => closed.push(k));
    lru.pin(1);
    lru.set(1, 'neutral');
    lru.set(2, 'b');
    lru.set(3, 'c');
    lru.set(4, 'd');
    expect(closed).toEqual([2, 3]);
    expect(lru.has(1)).toBe(true);
    // All pinned: over capacity rather than dropping what is on screen.
    lru.pin(4);
    lru.pin(5);
    lru.set(5, 'e');
    expect(lru.size).toBe(3);
    lru.pin(1, false);
    expect(closed).toEqual([2, 3, 1]);
    expect(lru.size).toBe(2);
  });

  it('replacing a value closes the old one, clear closes everything', () => {
    const closed: string[] = [];
    const lru = new Lru<string>(4, (_k, v) => closed.push(v));
    lru.set(1, 'a');
    lru.set(1, 'a2');
    expect(closed).toEqual(['a']);
    lru.set(2, 'b');
    lru.clear();
    expect(closed.sort()).toEqual(['a', 'a2', 'b']);
    expect(lru.size).toBe(0);
  });

  it('holds its capacity over a long sweep of the grid', () => {
    let open = 0;
    const lru = new Lru<number>(24, () => open--);
    lru.pin(neutralIndex(m));
    const p = new CellPicker(m, 'fine');
    for (let t = 0; t < 5000; t++) {
      const c = p.pick(30 * Math.sin(t / 37), 20 * Math.sin(t / 23));
      const around: number[] = [c];
      neighbours(m, c, 'fine', around);
      for (const i of around) {
        if (lru.has(i)) lru.get(i);
        else {
          open++;
          lru.set(i, i);
        }
      }
      expect(lru.size).toBeLessThanOrEqual(24);
      expect(open).toBe(lru.size);
      expect(lru.has(c)).toBe(true);
    }
  });
});

describe('gaze', () => {
  it('the spring follows a jump through the poses in between and settles without overshoot', () => {
    const s = new GazeSpring();
    const picker = new CellPicker(m, 'fine');
    const seen: string[] = [];
    let max = 0;
    for (let t = 0; t < 600; t += 16) {
      s.step(16, 20, 0);
      max = Math.max(max, s.yaw);
      const c = cell(picker.pick(s.yaw, s.pitch));
      if (seen.at(-1) !== c) seen.push(c);
      if (t === 96) expect(s.yaw).toBeGreaterThan(8); // most of the way within ~100 ms…
    }
    expect(seen).toEqual(['0,0', '4,0', '8,0', '12,0', '16,0', '20,0']);
    expect(max).toBeLessThanOrEqual(20.01);
    expect(s.yaw).toBeCloseTo(20, 1);
  });

  it('is frame-rate independent enough: 60 fps and 20 fps land in the same place', () => {
    const a = new GazeSpring();
    const b = new GazeSpring();
    for (let t = 0; t < 300; t += 10) a.step(10, 16, -8);
    for (let t = 0; t < 300; t += 50) b.step(50, 16, -8);
    expect(b.yaw).toBeCloseTo(a.yaw, 0);
    expect(b.pitch).toBeCloseTo(a.pitch, 0);
  });

  it('idle passes the pose’s gaze through; listening keeps it near the viewer', () => {
    const d = new GazeDirector(8);
    d.update(0, 18, -9);
    expect([d.yaw, d.pitch]).toEqual([18, -9]);
    d.setState('Listening', 0);
    d.update(0, 18, -9);
    expect(Math.abs(d.yaw)).toBeLessThan(9);
    expect(Math.abs(d.pitch)).toBeLessThan(4.6);
  });

  it('thinking glances up and away once, then comes back', () => {
    const d = new GazeDirector(8, () => 0.9);
    d.setState('Thinking', 1000);
    d.update(1100, 2, 1);
    expect([d.yaw, d.pitch]).toEqual([THINK_GLANCE.yaw, THINK_GLANCE.pitch]);
    d.update(1000 + THINK_GLANCE.holdMs + 1, 2, 1);
    expect(Math.abs(d.yaw)).toBeLessThan(1);
    expect(Math.abs(d.pitch)).toBeLessThan(1);
    // Staying in the state doesn't glance again; re-entering does, to either side.
    d.setState('Thinking', 5000);
    d.update(5000, 0, 0);
    expect(d.yaw).toBe(0);
    const left = new GazeDirector(8, () => 0.1);
    left.setState('Thinking', 0);
    left.update(10, 0, 0);
    expect(left.yaw).toBe(-THINK_GLANCE.yaw);
  });

  it('speaking stays within reach of the talk cells, level with the viewer', () => {
    const d = new GazeDirector(8);
    d.setState('Responding', 0);
    d.update(0, 30, 12);
    expect([d.yaw, d.pitch]).toEqual([8, 0]);
    d.update(0, -3, -5);
    expect([d.yaw, d.pitch]).toEqual([-3, 0]);
  });

  it('speaking nods within the talk cells\' pitch, where the atlas has talking poses above and below', () => {
    const d = new GazeDirector(16, undefined, 8);
    d.setState('Responding', 0);
    d.update(0, 30, 12);
    expect([d.yaw, d.pitch]).toEqual([16, 8]);
    d.update(0, -3, -5);
    expect([d.yaw, d.pitch]).toEqual([-3, -5]);
  });

  it('reduced motion looks straight ahead in every state', () => {
    const d = new GazeDirector(8);
    for (const s of ['Idle', 'Listening', 'Thinking', 'Responding'] as const) {
      d.setState(s, 0);
      d.update(10, 20, 10, true);
      expect([d.yaw, d.pitch]).toEqual([0, 0]);
    }
  });
});

const target = (): MouthTarget => ({ family: -1, scores: new Float32Array(3), open: 0, free: 0 });
const FAMILIES = ['plain', 'spread', 'round'];

describe('viseme → mouth family and openness', () => {
  const read = (w: Partial<Record<Viseme, number>>) => {
    const t = mouthTarget(vis(w), target());
    return { family: FAMILIES[t.family] ?? 'closed', open: t.open };
  };

  it('uses the table: sil and PP closed; FF TH SS I E spread; DD kk nn aa plain; CH RR U O round', () => {
    const want: Record<string, Viseme[]> = {
      closed: ['sil', 'PP'],
      spread: ['FF', 'TH', 'SS', 'I', 'E'],
      plain: ['DD', 'kk', 'nn', 'aa'],
      round: ['CH', 'RR', 'U', 'O'],
    };
    expect(Object.values(want).flat().sort()).toEqual([...VISEMES].sort());
    for (const [family, list] of Object.entries(want)) {
      for (const v of list) {
        expect(VISEME_MOUTH[v].family, v).toBe(family);
        expect(read({ [v]: 1 }).family, v).toBe(family);
      }
    }
  });

  it('opens by the table’s amounts, scaled by the viseme’s weight', () => {
    expect(read({ aa: 1 }).open).toBeCloseTo(70 / 85, 5);
    expect(read({ aa: 0.5 }).open).toBeCloseTo(35 / 85, 5);
    expect(read({ E: 1 }).open).toBeCloseTo(40 / 85, 5);
    expect(read({ O: 1 }).open).toBeCloseTo(45 / 85, 5);
    expect(read({ FF: 1 }).open).toBeCloseTo(15 / 85, 5);
    expect(read({ sil: 1 }).open).toBe(0);
    expect(read({}).open).toBe(0);
    expect(read({}).family).toBe('closed');
  });

  it('caps the opening however many sounds overlap', () => {
    expect(read({ aa: 1, kk: 1, DD: 1 }).open).toBeLessThanOrEqual(MAX_OPEN);
    expect(read({ aa: 1, O: 1 }).open).toBeLessThan(70 / 85);
    for (let i = 0; i < 200; i++) {
      const w = Float32Array.from({ length: VISEMES.length }, (_, k) => Math.abs(Math.sin(i * 7.3 + k * 1.7)));
      const t = mouthTarget(w, target());
      expect(t.open).toBeGreaterThanOrEqual(0);
      expect(t.open).toBeLessThanOrEqual(MAX_OPEN);
    }
  });

  it('a lip closure shuts the mouth even next to an open vowel', () => {
    expect(read({ aa: 0.8, PP: 0.9 }).open).toBe(0);
    expect(read({ aa: 0.8, PP: 0.35 }).open).toBeCloseTo(0.8 * (70 / 85) * 0.5, 5);
  });

  it('the strongest family wins', () => {
    expect(read({ aa: 0.3, U: 0.8 }).family).toBe('round');
    expect(read({ aa: 0.8, U: 0.3 }).family).toBe('plain');
    expect(read({ I: 0.5, SS: 0.4, aa: 0.6 }).family).toBe('spread');
  });
});

describe('mouth mixer', () => {
  const shapeId = (i: number) => m.talk.shapes[i].id;
  const mix = (mixer: MouthMixer) => Object.fromEntries(Array.from({ length: mixer.count }, (_, i) => [shapeId(mixer.shapes[i]), mixer.weights[i]]));
  /** Runs the mixer on constant input until it settles. */
  const settle = (mixer: MouthMixer, w: Partial<Record<Viseme, number>> | null, ms = 400) => {
    for (let t = 0; t < ms; t += 16) mixer.update(w ? vis(w) : null, 16);
    return mix(mixer);
  };

  it('is closed in silence: nothing to draw', () => {
    const mixer = new MouthMixer(m.talk.shapes);
    expect(mixer.update(null, 16)).toBe(0);
    expect(mixer.update(vis({}), 16)).toBe(0);
    expect(mixer.update(vis({ sil: 1 }), 16)).toBe(0);
    expect(mixer.open).toBe(0);
  });

  it('blends the two openness levels around the opening, within one family', () => {
    const mixer = new MouthMixer(m.talk.shapes);
    // A strong aa opens between a60 (0.71) and a85 (1.0).
    const full = settle(mixer, { aa: 0.7 });
    expect(Object.keys(full).sort()).toEqual(['a60', 'a85']);
    expect(full.a60 + full.a85).toBeCloseTo(1, 5);
    expect(mixer.open).toBeGreaterThan(0.71);
    // A small opening sits between the closed mouth and the first level: the rest is the closed frame.
    const quiet = new MouthMixer(m.talk.shapes);
    const small = settle(quiet, { nn: 0.5 });
    expect(Object.keys(small)).toEqual(['a20']);
    expect(small.a20).toBeCloseTo(quiet.open / 0.24, 2);
  });

  it('opens wider on stressed (louder) moments, up to the widest frame', () => {
    // Sustained aa, the voice alternating loud and soft every 300 ms (stress is relative to the loudest recent level).
    const mixer = new MouthMixer(m.talk.shapes);
    let loud = 0;
    let soft = 1;
    let a85 = 0;
    for (let t = 0; t < 3000; t += 16) {
      const isLoud = Math.floor(t / 300) % 2 === 0;
      mixer.update(vis({ aa: 0.85 }), 16, isLoud ? 0.9 : 0.25);
      if (t < 600) continue;
      if (isLoud) loud = Math.max(loud, mixer.open);
      else soft = Math.min(soft, mixer.open);
      a85 = Math.max(a85, mix(mixer).a85 ?? 0);
    }
    expect(loud).toBeGreaterThan(0.85);
    expect(a85).toBeGreaterThan(0.5);
    expect(soft).toBeLessThan(loud - 0.3);
  });

  it('the jaw is a spring: opens in ~70 ms without overshoot, closes more slowly, and shuts in silence', () => {
    const mixer = new MouthMixer(m.talk.shapes);
    const opens: number[] = [];
    for (let t = 0; t < 400; t += 16) {
      mixer.update(vis({ aa: 0.7 }), 16);
      opens.push(mixer.open);
    }
    const top = opens.at(-1)!;
    expect(opens[0]).toBeGreaterThan(0);
    expect(opens[0]).toBeLessThan(0.3 * top);
    for (let i = 1; i < opens.length; i++) expect(opens[i]).toBeGreaterThanOrEqual(opens[i - 1] - 1e-9);
    expect(Math.max(...opens)).toBeLessThanOrEqual(top + 1e-6);
    const reach = (list: number[], f: (o: number) => boolean) => list.findIndex(f) * 16 + 16;
    expect(reach(opens, (o) => o >= 0.9 * top)).toBeLessThanOrEqual(96);
    const closes: number[] = [];
    for (let t = 0; t < 600; t += 16) {
      mixer.update(null, 16);
      closes.push(mixer.open);
    }
    const shut = reach(closes, (o) => o <= 0.1 * top);
    expect(shut).toBeGreaterThan(reach(opens, (o) => o >= 0.9 * top));
    expect(shut).toBeLessThanOrEqual(220);
    expect(Math.min(...closes)).toBeGreaterThanOrEqual(0);
    expect(mixer.count).toBe(0);
    expect(mixer.open).toBe(0);
  });

  it('switches family only on a clear winner held for a while, then crossfades', () => {
    const mixer = new MouthMixer(m.talk.shapes);
    settle(mixer, { aa: 0.6 });
    expect(mixer.familyName).toBe('plain');
    // A slightly stronger rival isn't enough…
    settle(mixer, { aa: 0.5, E: 0.6 });
    expect(mixer.familyName).toBe('plain');
    // …nor is a clearly stronger one that lasts a single frame…
    mixer.update(vis({ aa: 0.3, E: 0.9 }), 16);
    settle(mixer, { aa: 0.5, E: 0.6 }, 100);
    expect(mixer.familyName).toBe('plain');
    // …but one that lasts is.
    let switched = -1;
    for (let t = 16; t <= 320 && switched < 0; t += 16) {
      mixer.update(vis({ aa: 0.15, E: 0.6 }), 16);
      if (mixer.familyName === 'spread') switched = t;
    }
    expect(switched).toBeGreaterThan(0);
    expect(switched).toBeLessThanOrEqual(120);
    const during = mix(mixer);
    expect(Object.keys(during).some((id) => id.startsWith('a'))).toBe(true);
    expect(Object.keys(during).some((id) => id.startsWith('e'))).toBe(true);
    const plainShare = () => Object.entries(mix(mixer)).reduce((s, [id, w]) => s + (id.startsWith('a') ? w : 0), 0);
    for (let t = 0; t < 96; t += 16) mixer.update(vis({ aa: 0.15, E: 0.6 }), 16);
    expect(plainShare()).toBe(0); // the crossfade is over
    // And it doesn't flip straight back on a near tie.
    settle(mixer, { aa: 0.3, E: 0.27 });
    expect(mixer.familyName).toBe('spread');
  });

  it('a family, once shown, is held at least ~120 ms however the sounds alternate', () => {
    const mixer = new MouthMixer(m.talk.shapes);
    let last = mixer.familyName;
    let since = 0;
    let shortest = Infinity;
    for (let t = 0; t < 3000; t += 16) {
      const k = Math.floor(t / 48) % 3; // a different strong sound every 48 ms
      mixer.update(vis(k === 0 ? { aa: 0.9 } : k === 1 ? { E: 0.9 } : { O: 0.9 }), 16, 0.6);
      since += 16;
      if (mixer.familyName !== last) {
        shortest = Math.min(shortest, since);
        last = mixer.familyName;
        since = 0;
      }
    }
    expect(shortest).toBeGreaterThanOrEqual(120);
  });

  it('a shut mouth takes whatever family comes next at once, without a crossfade', () => {
    const mixer = new MouthMixer(m.talk.shapes);
    settle(mixer, { aa: 0.8 });
    settle(mixer, null);
    mixer.update(vis({ O: 0.9 }), 16);
    expect(mixer.familyName).toBe('round');
    expect(Object.keys(mix(mixer)).every((id) => id.startsWith('o'))).toBe(true);
  });

  it('round and spread stop at their own widest shape', () => {
    const round = settle(new MouthMixer(m.talk.shapes), { O: 1 });
    expect(Object.keys(round)).toEqual(['o40']);
    const spread = settle(new MouthMixer(m.talk.shapes), { E: 1 });
    expect(Object.keys(spread)).toEqual(['e40']);
    // Below the widest, the neighbouring pair again.
    const half = settle(new MouthMixer(m.talk.shapes), { E: 0.6 });
    expect(Object.keys(half).sort()).toEqual(['e25', 'e40']);
  });

  it('reset shuts it at once', () => {
    const mixer = new MouthMixer(m.talk.shapes);
    settle(mixer, { aa: 1 });
    mixer.reset();
    expect(mixer.count).toBe(0);
    expect(mixer.open).toBe(0);
  });

  it('gives each patch the alpha that leaves it its weight under source-over', () => {
    // Composite single-channel "images" the way the canvas does and read the weights back.
    const cases = [
      [0.3, 0.7],
      [0.2, 0.4],
      [0.1, 0.2, 0.3, 0.25],
      [1],
      [0.05],
    ];
    for (const weights of cases) {
      const alphas = sequentialAlphas(weights, weights.length, new Float32Array(4));
      // Each patch is a basis vector; the base (closed mouth) is the last component.
      const canvas = [...weights.map(() => 0), 1];
      weights.forEach((_, i) => {
        for (let k = 0; k < canvas.length; k++) canvas[k] = (k === i ? 1 : 0) * alphas[i] + canvas[k] * (1 - alphas[i]);
      });
      weights.forEach((w, i) => expect(canvas[i]).toBeCloseTo(w, 5));
      expect(canvas.at(-1)).toBeCloseTo(1 - weights.reduce((a, b) => a + b, 0), 5);
    }
    expect(Array.from(sequentialAlphas([0, 0], 2, new Float32Array(2)))).toEqual([0, 0]);
  });

  it('falls back to ARKit weights when a driver has no visemes', () => {
    const out = new Float32Array(VISEMES.length);
    const t = (w: Record<string, number>) => {
      const r = mouthTarget(visemesFromArkit(w, out), target());
      return { family: FAMILIES[r.family] ?? 'closed', open: r.open };
    };
    expect(t({ jawOpen: 0.6 }).family).toBe('plain');
    expect(t({ jawOpen: 0.6 }).open).toBeGreaterThan(0.5);
    expect(t({ mouthPucker: 1, jawOpen: 0.2 }).family).toBe('round');
    expect(t({ mouthDimpleLeft: 1, mouthDimpleRight: 1, jawOpen: 0.3 }).family).toBe('spread');
    expect(t({ mouthRollLower: 0.8, mouthRollUpper: 0.8 }).open).toBe(0);
    expect(t({}).open).toBe(0);
  });
});

describe('LipSync.visemes()', () => {
  const say = (ls: LipSync, text: string, at = 0) => {
    const chars = [...text];
    ls.onAlignment(chars, chars.map((_, i) => i * 70), chars.map(() => 70), at);
  };

  it('returns the Oculus visemes of the last frame(), in VISEMES order, reusing one array', () => {
    const ls = new LipSync();
    say(ls, 'mama');
    ls.frame(40, 0.4);
    const a = ls.visemes();
    expect(a).toHaveLength(VISEMES.length);
    expect(a[VISEMES.indexOf('PP')]).toBeGreaterThan(0.3); // "m"
    ls.frame(120, 0.4);
    const b = ls.visemes();
    expect(b).toBe(a);
    expect(b[VISEMES.indexOf('aa')]).toBeGreaterThan(0.3); // "a"
  });

  it('with a time and level it advances like frame(), and the two agree', () => {
    const a = new LipSync();
    const b = new LipSync();
    say(a, 'hello there');
    say(b, 'hello there');
    for (let t = 0; t < 900; t += 16) {
      const level = 0.3 + 0.2 * Math.sin(t / 50);
      a.frame(t, level);
      const fromFrame = Array.from(a.visemes());
      const direct = Array.from(b.visemes(t, level));
      expect(direct).toEqual(fromFrame);
    }
  });

  it('is gated by the audio level: silent audio closes the mouth whatever the schedule says', () => {
    const ls = new LipSync();
    say(ls, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    let peak = 0;
    for (let t = 0; t < 400; t += 16) peak = Math.max(peak, Math.max(...ls.visemes(t, 0.4)));
    expect(peak).toBeGreaterThan(0.5);
    // The audio stops (a stall, a mute at the source): the schedule still has visemes…
    let last = 1;
    for (let t = 400; t < 1100; t += 16) last = Math.max(...ls.visemes(t, 0));
    expect(last).toBe(0);
  });

  it('is all zero before and after the speech, and after clear()', () => {
    const ls = new LipSync();
    expect(Math.max(...ls.visemes(0, 0.4))).toBe(0);
    say(ls, 'hi', 100);
    expect(Math.max(...ls.visemes(150, 0.4))).toBeGreaterThan(0);
    ls.clear();
    expect(Math.max(...ls.visemes(166, 0.4))).toBe(0);
  });

  it('drives the mixer end to end: a sentence opens and closes the mouth, and ends shut', () => {
    const ls = new LipSync();
    const mixer = new MouthMixer(m.talk.shapes);
    say(ls, 'How are you today, my friend?');
    const families = new Set<string>();
    let maxOpen = 0;
    let closedFrames = 0;
    for (let t = 0; t < 2600; t += 16) {
      const n = mixer.update(ls.visemes(t, t < 2030 ? 0.35 : 0), 16);
      if (n > 0) families.add(mixer.familyName);
      else closedFrames++;
      maxOpen = Math.max(maxOpen, mixer.open);
    }
    expect(maxOpen).toBeGreaterThan(0.3);
    expect(maxOpen).toBeLessThanOrEqual(MAX_OPEN + 1e-6);
    expect(families.size).toBeGreaterThanOrEqual(2);
    expect(closedFrames).toBeGreaterThan(10);
    expect(mixer.count).toBe(0);
  });
});

describe('holding his shoulders still (a face that lies on a picture of the rest of him)', () => {
  const drift = { yaw: 0, pitch: 1.2 };

  it('draws a pose back by how far its frame carried the body', () => {
    // Looking up by 8°: the frame has him 9.6 px lower, so it is drawn 9.6 px higher (here: whole pixels).
    expect(drawOffset({ yaw: 0, pitch: 8 }, drift, 1)).toEqual({ x: 0, y: -10 });
    expect(drawOffset({ yaw: 0, pitch: -8 }, drift, 1)).toEqual({ x: 0, y: 10 });
    expect(drawOffset({ yaw: 12, pitch: 4 }, drift, 1)).toEqual({ x: 0, y: -5 });
    expect(drawOffset({ yaw: -12, pitch: 8 }, { yaw: 0.5, pitch: 1.2 }, 1)).toEqual({ x: 6, y: -10 });
  });

  it('leaves the neutral pose, and a face without a drift, exactly where they are', () => {
    expect(drawOffset({ yaw: 0, pitch: 0 }, drift, 0.913)).toEqual({ x: 0, y: 0 });
    expect(drawOffset({ yaw: 12, pitch: 8 }, undefined, 0.913)).toEqual({ x: 0, y: 0 });
    expect(drawOffset({ yaw: 12, pitch: 8 }, { yaw: 0, pitch: 0 }, 0.913)).toEqual({ x: 0, y: 0 });
    // Never -0 (it would end up in a style or a comparison).
    expect(Object.is(drawOffset({ yaw: 12, pitch: 0 }, drift, 1).y, 0)).toBe(true);
    expect(Object.is(drawOffset({ yaw: 12, pitch: 8 }, drift, 1).x, 0)).toBe(true);
    expect(drawOffset({ yaw: 12, pitch: 8 }, drift, 0)).toEqual({ x: 0, y: 0 });
  });

  it('lands on whole device pixels at any canvas size, so the frame is not blurred on its way', () => {
    for (const scale of [0.456, 0.913, 1, 1.37, 2]) {
      for (const pitch of [-16, -8, -4, 4, 8, 16]) {
        const { y } = drawOffset({ yaw: 0, pitch }, drift, scale);
        expect(Math.abs(y * scale - Math.round(y * scale))).toBeLessThan(1e-9);
        // ...and within half a device pixel of what was asked for.
        expect(Math.abs(y - -drift.pitch * pitch) * scale).toBeLessThanOrEqual(0.5 + 1e-9);
      }
    }
  });

  it('fills the object it is given instead of making one', () => {
    const out = { x: 5, y: 5 };
    expect(drawOffset({ yaw: 0, pitch: 8 }, drift, 1, out)).toBe(out);
    expect(out).toEqual({ x: 0, y: -10 });
    drawOffset({ yaw: 0, pitch: 0 }, drift, 1, out);
    expect(out).toEqual({ x: 0, y: 0 });
  });

  it('stays well inside the frame for every pose the office allows', () => {
    const { drift: asWritten, gaze } = site.office.face!;
    for (const c of m.cells) {
      if (Math.abs(c.yaw) > gaze.yaw || Math.abs(c.pitch) > gaze.pitch) continue;
      const off = drawOffset(c, asWritten, 1);
      // A strip this thin at an edge is far outside the head's outline (the mask).
      expect(Math.abs(off.x)).toBeLessThanOrEqual(m.size * 0.03);
      expect(Math.abs(off.y)).toBeLessThanOrEqual(m.size * 0.03);
    }
  });
});

describe('what a limited gaze downloads', () => {
  const limit = { yaw: 12, pitch: 8 };
  const poses = (list: number[]) => list.map((i) => `${m.cells[i].yaw},${m.cells[i].pitch}`);

  it('only the poses within the limit: 35 of the 117, nearest the neutral one first', () => {
    const coarse = loadOrder(m, 'coarse', limit);
    const fine = loadOrder(m, 'fine', limit);
    expect(coarse).toHaveLength(9);
    expect(fine).toHaveLength(26);
    expect(poses(coarse)[0]).toBe('0,0');
    expect(new Set(poses(coarse))).toEqual(new Set(['0,0', '-8,0', '8,0', '0,-8', '0,8', '-8,-8', '8,-8', '-8,8', '8,8']));
    for (const i of [...coarse, ...fine]) {
      expect(Math.abs(m.cells[i].yaw)).toBeLessThanOrEqual(12);
      expect(Math.abs(m.cells[i].pitch)).toBeLessThanOrEqual(8);
    }
    // The far looks of the office are there, and nothing past them.
    expect(poses(fine)).toEqual(expect.arrayContaining(['12,8', '-12,8', '12,-8', '-12,-8', '12,0', '-12,0']));
    expect(poses(fine)).not.toContain('16,0');
    // The poses he speaks from are always among them.
    for (const t of m.talk.cells) expect([...coarse, ...fine]).toContain(t.cell);
    // About a third of the bytes.
    const bytes = (list: number[]) => list.reduce((n, i) => n + m.cells[i].bytes, 0);
    const all = bytes([...loadOrder(m, 'coarse'), ...loadOrder(m, 'fine')]);
    expect(bytes([...coarse, ...fine]) / all).toBeLessThan(0.35);
  });

  it('every eyelid strip those poses blink with exists', () => {
    // A fine pose borrows a coarse pose's eyelids. The loader asks for each pose's own strip
    // (in both passes when there is a limit), so it never depends on which coarse pose that is.
    const strips = new Set([...loadOrder(m, 'coarse', limit), ...loadOrder(m, 'fine', limit)].map((i) => m.cells[i].blink.strip));
    for (const s of strips) expect(m.blinks[s], `strip ${s}`).toBeDefined();
    expect(strips.size).toBeGreaterThanOrEqual(9);
    expect(strips.size).toBeLessThanOrEqual(35);
  });

  it('without a limit, everything, as before', () => {
    expect(loadOrder(m, 'coarse')).toHaveLength(35);
    expect(loadOrder(m, 'fine')).toHaveLength(82);
    expect(loadOrder(m, 'coarse', undefined)).toEqual(loadOrder(m, 'coarse'));
  });
});

describe('the gaze limit (a face that lies on a picture of the rest of him)', () => {
  it('keeps an angle within the limit either way, and leaves it alone without one', () => {
    expect(withinLimit(20, 12)).toBe(12);
    expect(withinLimit(-20, 12)).toBe(-12);
    expect(withinLimit(7.5, 12)).toBe(7.5);
    expect(withinLimit(-11.9, 12)).toBe(-11.9);
    expect(withinLimit(24, undefined)).toBe(24);
    expect(withinLimit(-16, undefined)).toBe(-16);
    expect(withinLimit(5, 0)).toBe(0);
    // Nonsense limits are ignored rather than turning the face away.
    expect(withinLimit(9, Number.NaN)).toBe(9);
    expect(withinLimit(9, -3)).toBe(9);
  });

  it('holds everything the gaze director asks for inside the office\'s ±12° by ±8°', () => {
    const limit = { yaw: 12, pitch: 8 };
    const director = new GazeDirector(8, () => 0.9);
    let t = 0;
    for (const state of ['Idle', 'Listening', 'Thinking', 'Responding'] as const) {
      director.setState(state, t);
      for (let i = 0; i < 400; i++, t += 16) {
        // A pointer swept right round the window, as far as the face's own model allows.
        director.update(t, 46 * Math.sin(i / 17), 30 * Math.cos(i / 23));
        const yaw = withinLimit(director.yaw, limit.yaw);
        const pitch = withinLimit(director.pitch, limit.pitch);
        expect(Math.abs(yaw)).toBeLessThanOrEqual(12);
        expect(Math.abs(pitch)).toBeLessThanOrEqual(8);
      }
    }
    // Unlimited, the same sweep goes well past it (so the limit is doing something).
    director.setState('Idle', t);
    director.update(t, 40, 25);
    expect(director.yaw).toBeGreaterThan(12);
    expect(director.pitch).toBeGreaterThan(8);
  });
});

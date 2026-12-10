import { afterEach, describe, expect, it, vi } from 'vitest';
import { playThroughSilentSwitch } from '../../src/scripts/audio-session';

const withSession = (type: string) => {
  const session = { type };
  vi.stubGlobal('navigator', { audioSession: session });
  return session;
};

describe('playThroughSilentSwitch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('makes the page media, so a phone on silent still hears it', () => {
    const s = withSession('auto');
    playThroughSilentSwitch();
    expect(s.type).toBe('playback');
  });

  it('with the microphone: play and record', () => {
    const s = withSession('auto');
    playThroughSilentSwitch(true);
    expect(s.type).toBe('play-and-record');
  });

  it('leaves a recording session recording (the loop station with its mic open)', () => {
    const s = withSession('play-and-record');
    playThroughSilentSwitch();
    expect(s.type).toBe('play-and-record');
  });

  it('does nothing where browsers have no audio session', () => {
    vi.stubGlobal('navigator', {});
    expect(() => playThroughSilentSwitch()).not.toThrow();
  });
});

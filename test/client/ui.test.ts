import { describe, expect, it } from 'vitest';
import { endedText, formatTime, START_ERRORS, statusText } from '../../src/scripts/talk/ui';

describe('stage copy', () => {
  it('formats the time left', () => {
    expect(formatTime(222_000)).toBe('3:42');
    expect(formatTime(59_001)).toBe('1:00');
    expect(formatTime(4_200)).toBe('0:05');
    expect(formatTime(-10)).toBe('0:00');
  });

  it('names the status by mode', () => {
    expect(statusText('listening', 'voice')).toBe('Listening');
    expect(statusText('listening', 'text')).toBe('Your turn');
    expect(statusText('thinking', 'voice')).toBe('Thinking…');
    expect(statusText('idle', null)).toBe('');
  });

  it('voice mode says when it hears the visitor, and when only typing is left', () => {
    expect(statusText('listening', 'voice', 'hearing')).toBe('Hearing you');
    expect(statusText('listening', 'voice', 'typing')).toBe('Your turn');
    expect(statusText('thinking', 'voice', 'hearing')).toBe('Thinking…');
  });

  it('says what happened when a conversation ends', () => {
    // With a time limit (a short TALK_SECONDS), what is left of it; else nothing: there is no count to show.
    expect(endedText({ kind: 'ended', reason: 'user', msLeft: 192_000 })).toBe('3:12 left');
    expect(endedText({ kind: 'ended', reason: 'user' })).toBeUndefined();
    expect(endedText({ kind: 'ended', reason: 'user', msLeft: 0 })).toBeUndefined();
    expect(endedText({ kind: 'ended', reason: 'error', msLeft: 10_000 })).toMatch(/dropped/);
  });

  it('keeps every line short, and none of them counts minutes any more', () => {
    for (const line of Object.values(START_ERRORS)) {
      expect(line.length).toBeLessThanOrEqual(60);
      expect(line).not.toMatch(/minute/i);
    }
  });
});

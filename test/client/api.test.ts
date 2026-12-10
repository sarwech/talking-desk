import { describe, expect, it } from 'vitest';
import { requestWindow } from '../../src/scripts/talk/api';

const respond = (body: object) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

describe('requestWindow', () => {
  it('passes on when the window opened, for the countdown', async () => {
    const now = Date.now();
    const win = await requestWindow('text', { fetch: respond({ mode: 'text', deadline: now + 200_000, windowStart: now - 100_000, serverNow: now, sessionId: 's' }) });
    expect(win.deadline - win.windowStart!).toBe(300_000);
  });

  it('leaves it out when the server sends none, or nonsense', async () => {
    const now = Date.now();
    for (const windowStart of [undefined, null, 'x', now + 400_000]) {
      const win = await requestWindow('text', { fetch: respond({ mode: 'text', deadline: now + 200_000, windowStart, serverNow: now, sessionId: 's' }) });
      expect(win.windowStart).toBeUndefined();
    }
  });

  it('passes on when the next window opens, if it makes sense', async () => {
    const now = Date.now();
    const base = { mode: 'text', deadline: now + 200_000, serverNow: now, sessionId: 's' };
    const win = await requestWindow('text', { fetch: respond({ ...base, nextWindowAt: now + 86_000_000 }) });
    expect(win.nextWindowAt).toBe(now + 86_000_000);
    for (const nextWindowAt of [undefined, 'x', now]) {
      expect((await requestWindow('text', { fetch: respond({ ...base, nextWindowAt }) })).nextWindowAt).toBeUndefined();
    }
  });
});

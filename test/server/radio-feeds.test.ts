import { describe, expect, it, vi } from 'vitest';
import {
  SwrCache,
  attributes,
  createRadio,
  decodeEntities,
  fetchArtwork,
  fetchEpisode,
  parseDuration,
  parseItems,
  pickEpisode,
  probeCors,
  safeHttpsUrl,
  textOf,
  type Fetcher,
} from '../../src/lib/radio/feeds';
import { STATIONS, type StationDef } from '../../src/lib/radio/stations';

const item = (o: { title: string; url?: string; date?: string; guid?: string; type?: string; duration?: string; encType?: string }) => `
  <item>
    <title><![CDATA[${o.title}]]></title>
    ${o.guid ? `<guid isPermaLink="false">${o.guid}</guid>` : ''}
    ${o.date ? `<pubDate>${o.date}</pubDate>` : ''}
    ${o.type ? `<itunes:episodeType>${o.type}</itunes:episodeType>` : ''}
    ${o.duration ? `<itunes:duration>${o.duration}</itunes:duration>` : ''}
    <enclosure url="${o.url ?? 'https://cdn.example.com/a.mp3?x=1&amp;y=2'}" length="123" type="${o.encType ?? 'audio/mpeg'}"/>
  </item>`;

const feed = (...items: string[]) =>
  `<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Show</title>${items.join('')}</channel></rss>`;

const def = (o: Partial<StationDef> = {}): StationDef => ({ id: 'show', name: 'Show', by: 'Host', feed: 'https://feeds.example.com/show', appleId: 1, ...o });

/** A Response whose body arrives in `chunks`, recording how much was read. */
function streamed(text: string, chunkSize = 64) {
  const bytes = new TextEncoder().encode(text);
  const state = { read: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (state.read >= bytes.length) return c.close();
      const next = bytes.slice(state.read, state.read + chunkSize);
      state.read += next.length;
      c.enqueue(next);
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body, { status: 200 }), state };
}

describe('feed text helpers', () => {
  it('decodes named and numeric entities, leaving unknown ones', () => {
    expect(decodeEntities('A &amp; B &#8217;s &#x2014; &lt;3 &bogus;')).toBe('A & B ’s — <3 &bogus;');
  });

  it('unwraps CDATA literally, strips tags and collapses whitespace', () => {
    expect(textOf('<![CDATA[Tom & <b>Jerry</b>  &amp;]]>')).toBe('Tom & <b>Jerry</b> &amp;');
    expect(textOf('  Hello <i>there</i>\n world ')).toBe('Hello there world');
  });

  it('reads attributes with either quote style', () => {
    expect(attributes(`<enclosure url='https://a.b/c.mp3' type="audio/mpeg" />`, 'enclosure')).toEqual({ url: 'https://a.b/c.mp3', type: 'audio/mpeg' });
    expect(attributes('<x/>', 'enclosure')).toBeNull();
  });

  it('parses durations in seconds and clock forms', () => {
    expect(parseDuration('13820')).toBe(13820);
    expect(parseDuration('35:36')).toBe(2136);
    expect(parseDuration('01:00:23')).toBe(3623);
    expect(parseDuration('1:02:03.5')).toBe(3723);
    expect(parseDuration('soon')).toBeNull();
    expect(parseDuration(null)).toBeNull();
  });

  it('accepts only plain https URLs', () => {
    expect(safeHttpsUrl('https://cdn.example.com/a.mp3')).toBe('https://cdn.example.com/a.mp3');
    expect(safeHttpsUrl('http://cdn.example.com/a.mp3')).toBeNull();
    expect(safeHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpsUrl('https://user:pw@cdn.example.com/a.mp3')).toBeNull();
    expect(safeHttpsUrl(`https://cdn.example.com/${'a'.repeat(3000)}`)).toBeNull();
    expect(safeHttpsUrl('not a url')).toBeNull();
  });
});

describe('parseItems / pickEpisode', () => {
  it('reads title, audio, duration, date and guid', () => {
    const [ep] = parseItems(feed(item({ title: 'Ep &amp; one', date: 'Tue, 10 Nov 2026 06:00:00 +0000', guid: 'g1', duration: '1:00' })));
    expect(ep).toMatchObject({
      title: 'Ep &amp; one', // CDATA is literal
      audio: 'https://cdn.example.com/a.mp3?x=1&y=2',
      duration: 60,
      published: '2026-11-10T06:00:00.000Z',
      guid: 'g1',
    });
  });

  it('skips items without https audio', () => {
    const items = parseItems(
      feed(
        item({ title: 'Plain http', url: 'http://cdn.example.com/a.mp3' }),
        item({ title: 'Video', encType: 'video/mp4' }),
        '<item><title>No enclosure</title></item>',
        item({ title: 'Good' }),
      ),
    );
    expect(items.map((i) => i.title)).toEqual(['Good']);
  });

  it('picks the newest full episode by date, not by position', () => {
    const items = parseItems(
      feed(
        item({ title: 'Old', date: 'Mon, 01 Jan 2024 00:00:00 +0000' }),
        item({ title: 'Trailer', date: 'Mon, 01 Jan 2026 00:00:00 +0000', type: 'trailer' }),
        item({ title: 'New', date: 'Mon, 01 Jun 2025 00:00:00 +0000' }),
        item({ title: 'Undated' }),
      ),
    );
    expect(pickEpisode(items)?.title).toBe('New');
  });

  it('falls back to a trailer when that is all there is', () => {
    expect(pickEpisode(parseItems(feed(item({ title: 'T', type: 'trailer' }))))?.title).toBe('T');
    expect(pickEpisode([])).toBeNull();
  });

  it('finds a pinned episode by guid, then by title', () => {
    const items = parseItems(feed(item({ title: 'Latest', guid: 'a' }), item({ title: 'Serial S01 - Ep. 1: The Alibi', guid: 'b' })));
    expect(pickEpisode(items, { guid: 'b' })?.title).toMatch(/Alibi/);
    expect(pickEpisode(items, { guid: 'zzz', title: /^Serial S01\b.*Ep\.?\s*1\b/i })?.guid).toBe('b');
    expect(pickEpisode(items, { guid: 'zzz' })).toBeNull();
  });

  it("pins Serial's first episode, not a later one", () => {
    const serial = STATIONS.find((s) => s.id === 'serial')!;
    const items = parseItems(feed(item({ title: 'Serial S01 - Ep. 12: What We Know', guid: 'x' }), item({ title: 'Serial S01 - Ep. 1: The Alibi', guid: 'y' })));
    expect(pickEpisode(items, { title: serial.pin!.title })?.guid).toBe('y');
  });
});

describe('fetchEpisode', () => {
  it('stops reading once it has enough items', async () => {
    const big = feed(...Array.from({ length: 200 }, (_, i) => item({ title: `Ep ${i}`, date: new Date(Date.UTC(2026, 0, 200 - i)).toUTCString() })));
    const { response, state } = streamed(big, 256);
    const ep = await fetchEpisode(def(), async () => response, { timeoutMs: 5000, maxBytes: 1e7, enoughItems: 5 });
    expect(ep.title).toBe('Ep 0');
    expect(state.read).toBeLessThan(big.length / 10);
    expect(state.cancelled).toBe(true);
  });

  it('reads until the pinned episode for a pinned station', async () => {
    const body = feed(...Array.from({ length: 30 }, (_, i) => item({ title: `Ep ${30 - i}`, guid: `g${30 - i}` })));
    const { response } = streamed(body);
    const ep = await fetchEpisode(def({ pin: { guid: 'g1' } }), async () => response, { timeoutMs: 5000, maxBytes: 1e7, enoughItems: 5 });
    expect(ep.title).toBe('Ep 1');
  });

  it('gives up past the size cap', async () => {
    const body = feed(`<description>${'x'.repeat(50_000)}</description>`, item({ title: 'Too late' }));
    const { response, state } = streamed(body, 1024);
    await expect(fetchEpisode(def(), async () => response, { timeoutMs: 5000, maxBytes: 10_000, enoughItems: 5 })).rejects.toThrow(/no playable/);
    expect(state.read).toBeLessThan(15_000);
  });

  it('rejects HTTP errors and declared giant bodies', async () => {
    await expect(fetchEpisode(def(), async () => new Response('nope', { status: 404 }))).rejects.toThrow(/404/);
    const huge = new Response('x', { headers: { 'content-length': String(1e10) } });
    await expect(fetchEpisode(def(), async () => huge)).rejects.toThrow(/too large/);
  });

  it('times out a feed that never finishes', async () => {
    const hang: Fetcher = (_url, init) =>
      new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    await expect(fetchEpisode(def(), hang, { timeoutMs: 50, maxBytes: 1e6, enoughItems: 5 })).rejects.toThrow(/abort/);
  });
});

describe('probeCors', () => {
  const hop = (status: number, headers: Record<string, string>) => new Response(status === 206 ? 'ab' : null, { status, headers });

  it('follows redirects and needs CORS headers on every hop', async () => {
    const chain: Record<string, Response> = {
      'https://track.example.com/a.mp3': hop(302, { location: 'https://cdn.example.com/a.mp3', 'access-control-allow-origin': '*' }),
      'https://cdn.example.com/a.mp3': hop(206, { 'access-control-allow-origin': 'https://sarwech.com' }),
    };
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      expect(init.redirect).toBe('manual');
      expect((init.headers as Record<string, string>).origin).toBe('https://sarwech.com');
      return chain[url].clone();
    });
    expect(await probeCors('https://track.example.com/a.mp3', fetcher)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('is false when a hop has no CORS header, or redirects off https', async () => {
    const missing: Fetcher = async (url) =>
      url.includes('track') ? hop(302, { location: '/b.mp3', 'access-control-allow-origin': '*' }) : hop(206, {});
    expect(await probeCors('https://track.example.com/a.mp3', missing)).toBe(false);
    const http: Fetcher = async () => hop(302, { location: 'http://cdn.example.com/a.mp3', 'access-control-allow-origin': '*' });
    expect(await probeCors('https://track.example.com/a.mp3', http)).toBe(false);
    const loop: Fetcher = async () => hop(302, { location: 'https://x.example.com/again', 'access-control-allow-origin': '*' });
    expect(await probeCors('https://x.example.com/again', loop)).toBe(false);
  });

  it("doesn't trust hosts whose CORS headers come and go", async () => {
    const fetcher = vi.fn<Fetcher>(async () => hop(302, { location: 'https://stitcher.simplecastaudio.com/a.mp3', 'access-control-allow-origin': '*' }));
    expect(await probeCors('https://track.example.com/a.mp3', fetcher)).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('fetchArtwork', () => {
  it('maps ids to small mzstatic artwork and ignores anything else', async () => {
    const body = JSON.stringify({
      results: [
        { collectionId: 1, artworkUrl600: 'https://is1-ssl.mzstatic.com/image/thumb/a/b.jpg/600x600bb.jpg' },
        { collectionId: 2, artworkUrl600: 'https://evil.example.com/x.jpg' },
        { collectionId: 3, artworkUrl600: 'http://is1-ssl.mzstatic.com/x/600x600bb.jpg' },
        { collectionId: '4', artworkUrl600: 'https://is1-ssl.mzstatic.com/x/600x600bb.jpg' },
      ],
    });
    const fetcher = vi.fn<Fetcher>(async () => new Response(body));
    const art = await fetchArtwork([1, 2, 3, 4], fetcher);
    expect(fetcher.mock.calls[0][0]).toBe('https://itunes.apple.com/lookup?id=1,2,3,4&entity=podcast');
    expect([...art]).toEqual([[1, 'https://is1-ssl.mzstatic.com/image/thumb/a/b.jpg/300x300bb.jpg']]);
  });
});

describe('SwrCache', () => {
  function setup() {
    let t = 1_000_000;
    let n = 0;
    let fail = false;
    const load = vi.fn(async (key: string) => {
      await Promise.resolve();
      if (fail) throw new Error('down');
      return `${key}#${++n}`;
    });
    const errors: string[] = [];
    const cache = new SwrCache(load, { freshMs: 1000, retryMs: 100, now: () => t }, (k) => errors.push(k));
    return {
      cache,
      load,
      errors,
      tick: (ms: number) => (t += ms),
      setFail: (v: boolean) => (fail = v),
    };
  }

  it('waits for the first load, then serves from memory while fresh', async () => {
    const { cache, load, tick } = setup();
    expect(await cache.get('a')).toBe('a#1');
    tick(500);
    expect(await cache.get('a')).toBe('a#1');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('serves stale data at once and refreshes in the background', async () => {
    const { cache, load, tick } = setup();
    await cache.get('a');
    tick(1500);
    expect(await cache.get('a')).toBe('a#1'); // stale, returned immediately
    expect(cache.peek('a')?.loading).toBe(true);
    await vi.waitFor(() => expect(cache.peek('a')?.loading).toBe(false));
    expect(await cache.get('a')).toBe('a#2');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('shares one load between concurrent callers', async () => {
    const { cache, load } = setup();
    const [x, y] = await Promise.all([cache.get('a'), cache.get('a')]);
    expect(x).toBe('a#1');
    expect(y).toBe('a#1');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps the old value when a refresh fails, and backs off', async () => {
    const { cache, load, tick, setFail, errors } = setup();
    await cache.get('a');
    tick(1500);
    setFail(true);
    await cache.get('a');
    await vi.waitFor(() => expect(errors).toEqual(['a']));
    expect(await cache.get('a')).toBe('a#1'); // still there; no retry during the back-off
    expect(load).toHaveBeenCalledTimes(2);
    tick(150);
    setFail(false);
    await cache.get('a');
    await vi.waitFor(() => expect(cache.peek('a')?.value).toBe('a#2'));
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('returns null when the first load fails or outlasts waitMs', async () => {
    const { cache, setFail } = setup();
    setFail(true);
    expect(await cache.get('a')).toBeNull();
    const slow = new SwrCache(() => new Promise<string>((r) => setTimeout(() => r('late'), 200)), { freshMs: 1000, retryMs: 100, now: Date.now });
    expect(await slow.get('k', 20)).toBeNull();
    await vi.waitFor(() => expect(slow.peek('k')?.value).toBe('late'));
  });
});

describe('createRadio', () => {
  it('lists every station with artwork and episode, null for failed feeds', async () => {
    const stations = [def({ id: 'a', appleId: 11 }), def({ id: 'b', appleId: 22, feed: 'https://feeds.example.com/broken' })];
    const fetcher: Fetcher = async (url) => {
      if (url.startsWith('https://itunes.apple.com/')) {
        return new Response(JSON.stringify({ results: [{ collectionId: 11, artworkUrl600: 'https://is2-ssl.mzstatic.com/a/600x600bb.jpg' }] }));
      }
      if (url.endsWith('/broken')) return new Response('', { status: 500 });
      return new Response(feed(item({ title: 'Hello', duration: '90' })));
    };
    const radio = createRadio(stations, { fetcher, log: () => {} });
    const list = await radio.list();
    expect(list).toEqual([
      { id: 'a', name: 'Show', by: 'Host', artwork: 'https://is2-ssl.mzstatic.com/a/300x300bb.jpg', episode: expect.objectContaining({ title: 'Hello', duration: 90 }) },
      { id: 'b', name: 'Show', by: 'Host', artwork: null, episode: null },
    ]);
  });

  it('has fourteen stations with unique ids and https feeds', () => {
    expect(STATIONS).toHaveLength(14);
    expect(new Set(STATIONS.map((s) => s.id)).size).toBe(14);
    for (const s of STATIONS) expect(safeHttpsUrl(s.feed)).toBe(s.feed);
  });
});

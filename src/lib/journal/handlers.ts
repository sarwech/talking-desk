/**
 * The journal's HTTP handlers, kept apart from the Astro route files so the
 * unit tests can call them with a plain Request:
 *
 *   GET  /api/journal/entries/         published entries, newest first, paged
 *   POST /api/journal/entries/         begin a note: words (`blocks`, each where it was written on the
 *                                      page, or a plain `message`), a drawing (`ink`, shape.ts) or both
 *                                      (filtered, rate limited). It waits; the answer carries its `key`
 *                                      (the page's own, if it sent one: then the same POST again is the
 *                                      same note again, not a second one).
 *   PUT  /api/journal/entries/         {id, key, …}: the same note as it is now. Nothing on it takes it out.
 *   GET  /api/journal/admin/entries/   everything, for the owner (Bearer token)
 *   POST /api/journal/admin/entries/   {id, action: approve | reject | delete, seen?}
 *
 * A note saves itself as it is written: the page sends it when the visitor
 * pauses, and sends it again when it has changed. So a note is never "handed
 * in": it waits from its first save, can be changed by its writer (who holds
 * its key) for as long as it waits, and is fixed once it is glued in.
 *
 * The page makes the key itself, before its first save, and keeps it. A first
 * save is often the last thing a page does (the visitor writes and leaves), so
 * its answer may never be read; when the page comes back and sends the note
 * again, the key says it is the note that is already here.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { bearerMatches, json, originAllowed, readJson } from '../talk/http';
import { clientIp } from '../talk/quota';
import { checkEntry } from './filter';
import { hashIp } from './limits';
import { decide } from './moderate';
import { journalLog, type JournalRuntime } from './runtime';
import { changedAt, newEntryId, StoreFullError, toPublic, type JournalEntry } from './store';

/** Room for the largest drawing an entry may hold (shape.ts: 4,000 points, ~10 bytes each) and its words. */
export const MAX_BODY_BYTES = 48 * 1024;
export const PAGE_SIZE = 24;
const MAX_PAGE = 50;
const ID = /^[A-Za-z0-9_-]{16}$/;
const CURSOR = /^\d{1,16}\.[A-Za-z0-9_-]{16}$/;

const KEY = /^[A-Za-z0-9_-]{16}$/;
/**
 * Auto mode: how long a note must have been left alone before Claude reads it. It saves itself as
 * it is written, and half a line is not yet a note.
 */
export const SETTLE_MS = 5 * 60 * 1000;

const CACHE_PUBLIC = 'public, max-age=5, stale-while-revalidate=30';

const hashKey = (key: string) => createHash('sha256').update(key).digest();
const newKey = () => randomBytes(12).toString('base64url');
const keyMatches = (key: string, editHash: string | undefined) => {
  if (!editHash) return false;
  const expected = Buffer.from(editHash, 'base64url');
  const given = hashKey(key);
  return expected.length === given.length && timingSafeEqual(given, expected);
};

/** A request's body as an object of fields, or the answer that says why not. */
async function readFields(request: Request): Promise<{ ok: true; fields: Record<string, unknown> } | { ok: false; response: Response }> {
  const body = await readJson(request, MAX_BODY_BYTES);
  if (!body.ok) return body;
  const raw = body.value;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, response: json(400, { reason: 'bad_request' }) };
  const fields = raw as Record<string, unknown>;
  for (const k of ['name', 'from', 'message', 'website'] as const) {
    if (fields[k] !== undefined && typeof fields[k] !== 'string') return { ok: false, response: json(400, { reason: 'bad_request' }) };
  }
  return { ok: true, fields };
}

const tooFast = (retryAt: number, now: number) => json(429, { reason: 'slow', retryAt }, { 'retry-after': String(Math.max(1, Math.ceil((retryAt - now) / 1000))) });

/**
 * Glues in the waiting notes that have been left alone for SETTLE_MS (a note saves itself as it is
 * written: half a line is not yet a note). Open mode: every one of them, drawings too. Auto mode: has
 * Claude read them, a few at a time, and glues in the ones it finds fine (if they are still as it
 * read them; never one with a drawing). One pass at a time; the journal's readers set it off and
 * never wait for it.
 */
export function settle(rt: JournalRuntime, now = Date.now()): Promise<void> {
  const open = rt.config.moderation === 'open';
  if (!open && (rt.config.moderation !== 'auto' || !rt.client())) return Promise.resolve();
  return (rt.settling ??= (async () => {
    try {
      const left = (await rt.store.all()).filter((e) => e.status === 'pending' && changedAt(e) <= now - SETTLE_MS);
      if (open) {
        for (const e of left) {
          const glued = await rt.store.approveSeen(e.id, changedAt(e), 'auto', now);
          if (glued.ok) journalLog({ event: 'settled', status: 'published', mode: 'open' });
        }
        return;
      }
      const due = left.filter((e) => !e.ink?.length && e.judgedAt !== changedAt(e));
      for (const e of due.slice(0, 5)) {
        const at = changedAt(e);
        const verdict = await decide({ name: e.name, from: e.from, message: e.message }, 'auto', { client: rt.client(), model: rt.model(), log: journalLog });
        if (verdict === 'published') {
          const glued = await rt.store.approveSeen(e.id, at, 'auto', now);
          if (glued.ok) journalLog({ event: 'settled', status: 'published' });
        } else await rt.store.judged(e.id, at);
      }
    } catch (err) {
      journalLog({ event: 'error', where: 'settle', error: err instanceof Error ? err.message.slice(0, 120) : String(err) });
    } finally {
      rt.settling = undefined;
    }
  })());
}

export async function listEntries(request: Request, rt: JournalRuntime): Promise<Response> {
  const url = new URL(request.url);
  const limitRaw = Number(url.searchParams.get('limit') ?? PAGE_SIZE);
  const limit = Number.isInteger(limitRaw) ? Math.min(MAX_PAGE, Math.max(1, limitRaw)) : PAGE_SIZE;
  const beforeRaw = url.searchParams.get('before');
  if (beforeRaw !== null && !CURSOR.test(beforeRaw)) return json(400, { reason: 'bad_request' });
  const check = (url.searchParams.get('check') ?? '')
    .split(',')
    .filter((id) => ID.test(id))
    .slice(0, 10);

  // Someone is reading the journal: a good moment to see whether a waiting note has settled (open and auto modes).
  void settle(rt);

  try {
    const page = await rt.store.published({ limit, before: beforeRaw ?? undefined });
    const body: Record<string, unknown> = { entries: page.entries.map(toPublic), next: page.next, total: page.total };
    if (check.length) {
      // A visitor's own entries, so their page knows when it's been glued in (or turned down).
      const status: Record<string, 'published' | 'pending' | 'gone'> = {};
      for (const id of check) status[id] = (await rt.store.get(id))?.status ?? 'gone';
      body.status = status;
    }
    const res = json(200, body);
    res.headers.set('cache-control', CACHE_PUBLIC);
    return res;
  } catch (err) {
    journalLog({ event: 'error', where: 'list', error: err instanceof Error ? err.message.slice(0, 120) : String(err) });
    return json(500, { reason: 'storage' });
  }
}

export async function createEntry(request: Request, rt: JournalRuntime, socketAddress?: string, now = Date.now()): Promise<Response> {
  if (!originAllowed(request, rt.allowedOrigins())) return json(403, { reason: 'origin' });
  const body = await readFields(request);
  if (!body.ok) return body.response;
  const { fields } = body;
  // The page's own key for the note, if it brings one (pages from before notes saved themselves bring none).
  const given = typeof fields.key === 'string' ? fields.key : undefined;
  if (fields.key !== undefined && (given === undefined || !KEY.test(given))) return json(400, { reason: 'bad_request' });

  const checked = checkEntry(fields);
  const refused = () => {
    if (checked.ok) return null;
    journalLog({ event: 'rejected', reason: checked.reason, field: checked.field });
    return json(422, { reason: checked.reason, field: checked.field });
  };
  // (An empty note with a key is looked up first: if that note is here, this takes it out.)
  if (!checked.ok && !(given && checked.reason === 'empty')) return refused()!;

  await rt.ready;
  const ip = clientIp(request.headers, socketAddress, rt.trustProxyHops(), rt.clientIpHeader());
  const ipHash = hashIp(ip, rt.ipKey());
  const pace = rt.pace.take(ipHash, now);
  if (!pace.ok) return tooFast(pace.retryAt, now);

  if (given) {
    // A note with this key is here already: its first save was never heard back from, and this is it again.
    try {
      const mine = await rt.store.byEditHash(hashKey(given).toString('base64url'));
      if (mine) return await saveAgain(rt, mine, fields, now, given);
    } catch (err) {
      return storageError(err, 'update');
    }
  }
  if (!checked.ok) return refused()!;

  const limit = rt.limits.check(ipHash, now);
  if (!limit.ok) {
    journalLog({ event: 'limited', reason: limit.reason });
    return json(429, { reason: limit.reason, retryAt: limit.retryAt }, { 'retry-after': String(Math.max(1, Math.ceil((limit.retryAt - now) / 1000))) });
  }
  rt.limits.record(ipHash, now);

  // The key the page keeps: with it, and only while the note waits, its writer can save it again.
  const key = given ?? newKey();

  // A filled-in honeypot is a bot: thank it and keep nothing.
  if (typeof fields.website === 'string' && fields.website.trim()) {
    journalLog({ event: 'honeypot' });
    return json(201, { entry: { id: newEntryId(), ...checked.entry, date: new Date(now).toISOString() }, status: 'pending', key });
  }

  // It always waits at first, in auto mode too: this is its first save, not its last word (see `settle`).
  const entry: JournalEntry = { id: newEntryId(), ...checked.entry, createdAt: now, status: 'pending', ipHash, editHash: hashKey(key).toString('base64url') };
  let stored: JournalEntry;
  try {
    stored = await rt.store.add(entry);
  } catch (err) {
    // Nothing was kept, so nothing was used up.
    rt.limits.forget(ipHash, now);
    return storageError(err, 'add');
  }
  if (stored.id !== entry.id) {
    // The same first save twice at once, and the other got here first: this one is that note, saved again.
    rt.limits.forget(ipHash, now);
    try {
      return await saveAgain(rt, stored, fields, now, key);
    } catch (err) {
      return storageError(err, 'update');
    }
  }
  journalLog({ event: 'written', status: entry.status, chars: entry.message.length, strokes: entry.ink?.length ?? 0 });
  return json(201, { entry: toPublic(entry), status: entry.status, key });
}

/** What a failure of the journal's file is answered with. */
function storageError(err: unknown, where: string): Response {
  if (err instanceof StoreFullError) {
    journalLog({ event: 'full' });
    return json(503, { reason: 'full' });
  }
  journalLog({ event: 'error', where, error: err instanceof Error ? err.message.slice(0, 120) : String(err) });
  return json(500, { reason: 'storage' });
}

/**
 * A note that is here already, saved again by its writer: `fields` are the note as it is now. With
 * nothing left on it, it is taken out (and the day's allowance gets that note back). Only a waiting
 * note can change: 409 `glued` once it is in the journal, 409 `gone` if it went meanwhile.
 * (`key`: handed back to a page that began with a POST.)
 */
async function saveAgain(rt: JournalRuntime, current: JournalEntry, fields: Record<string, unknown>, now: number, key?: string): Promise<Response> {
  if (current.status !== 'pending') return json(409, { reason: 'glued' });
  const checked = checkEntry(fields);
  if (!checked.ok && checked.reason === 'empty') {
    // The page was cleared: the note goes, and it no longer counts against the day.
    const gone = await rt.store.removePending(current.id);
    if (gone) rt.limits.forget(gone.ipHash, gone.createdAt);
    journalLog({ event: 'withdrawn' });
    return json(200, { removed: true });
  }
  if (!checked.ok) {
    journalLog({ event: 'rejected', reason: checked.reason, field: checked.field });
    return json(422, { reason: checked.reason, field: checked.field });
  }
  const saved = await rt.store.update(current.id, checked.entry, now);
  if (!saved.ok) return json(409, { reason: saved.reason === 'glued' ? 'glued' : 'gone' });
  journalLog({ event: 'saved', chars: saved.entry.message.length, strokes: saved.entry.ink?.length ?? 0 });
  return json(200, { entry: toPublic(saved.entry), status: saved.entry.status, ...(key ? { key } : {}) });
}

/**
 * The same note, saved again by the page that began it: `id` and `key` say which and by what right,
 * the rest is the note as it is now (see `saveAgain`). 409 `gone` if there is no such note (it was
 * turned down, or taken out).
 */
export async function updateEntry(request: Request, rt: JournalRuntime, socketAddress?: string, now = Date.now()): Promise<Response> {
  if (!originAllowed(request, rt.allowedOrigins())) return json(403, { reason: 'origin' });
  const body = await readFields(request);
  if (!body.ok) return body.response;
  const { fields } = body;
  const { id, key } = fields;
  if (typeof id !== 'string' || !ID.test(id) || typeof key !== 'string' || !KEY.test(key)) return json(400, { reason: 'bad_request' });

  await rt.ready;
  const ip = clientIp(request.headers, socketAddress, rt.trustProxyHops(), rt.clientIpHeader());
  const pace = rt.pace.take(hashIp(ip, rt.ipKey()), now);
  if (!pace.ok) return tooFast(pace.retryAt, now);

  try {
    const current = await rt.store.get(id);
    if (!current) return json(409, { reason: 'gone' });
    // (A note written before notes had keys has none, and so cannot be changed: it reads as someone else's.)
    if (!keyMatches(key, current.editHash)) return json(403, { reason: 'forbidden' });
    return await saveAgain(rt, current, fields, now);
  } catch (err) {
    return storageError(err, 'update');
  }
}

// ── Admin ────────────────────────────────────────────────────────────────────

function adminGate(request: Request, rt: JournalRuntime): Response | null {
  if (!rt.config.adminToken) return json(503, { reason: 'not_configured' });
  if (!bearerMatches(request.headers.get('authorization'), rt.config.adminToken)) return json(401, { reason: 'unauthorized' });
  return null;
}

/** For the owner: the note, how it stands, and `seen`: the moment it last changed, to hand back when approving it. */
const toAdmin = (e: JournalEntry) => ({
  ...toPublic(e),
  status: e.status,
  publishedAt: e.publishedAt ? new Date(e.publishedAt).toISOString() : null,
  via: e.via ?? null,
  seen: changedAt(e),
  changed: new Date(changedAt(e)).toISOString(),
});

export async function adminList(request: Request, rt: JournalRuntime): Promise<Response> {
  const denied = adminGate(request, rt);
  if (denied) return denied;
  const all = await rt.store.all();
  return json(200, {
    moderation: rt.config.moderation,
    classifier: rt.config.moderation === 'auto' && !!rt.client(),
    pending: all.filter((e) => e.status === 'pending').map(toAdmin),
    published: all.filter((e) => e.status === 'published').map(toAdmin),
  });
}

export async function adminAction(request: Request, rt: JournalRuntime): Promise<Response> {
  const denied = adminGate(request, rt);
  if (denied) return denied;
  const body = await readJson(request, 1024);
  if (!body.ok) return body.response;
  const { id, action, seen } = (body.value ?? {}) as { id?: unknown; action?: unknown; seen?: unknown };
  if (typeof id !== 'string' || !ID.test(id) || (action !== 'approve' && action !== 'reject' && action !== 'delete')) {
    return json(400, { reason: 'bad_request' });
  }
  if (seen !== undefined && (typeof seen !== 'number' || !Number.isSafeInteger(seen))) return json(400, { reason: 'bad_request' });
  try {
    if (action === 'approve' && typeof seen === 'number') {
      // Only the note the owner looked at: its writer may have saved it again since.
      const glued = await rt.store.approveSeen(id, seen);
      if (!glued.ok && glued.reason === 'changed') return json(409, { reason: 'changed', entry: glued.entry ? toAdmin(glued.entry) : null });
      if (!glued.ok) return json(404, { reason: 'unknown' });
      journalLog({ event: 'admin', action });
      return json(200, { ok: true, entry: toAdmin(glued.entry) });
    }
    const entry = action === 'approve' ? await rt.store.approve(id) : await rt.store.remove(id);
    if (!entry) return json(404, { reason: 'unknown' });
    journalLog({ event: 'admin', action });
    return json(200, { ok: true, entry: action === 'approve' ? toAdmin(entry) : null });
  } catch (err) {
    journalLog({ event: 'error', where: 'admin', error: err instanceof Error ? err.message.slice(0, 120) : String(err) });
    return json(500, { reason: 'storage' });
  }
}

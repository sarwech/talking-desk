/**
 * The journal's entries, kept in one JSON file (JOURNAL_DIR/journal.json).
 *
 * One server instance serves the site, so the file is the database: it's read
 * once, kept in memory, and every change writes the whole file again, one write
 * at a time (a promise queue), to a temp file that is then renamed over the old
 * one, so a crash mid-write never leaves half a file.
 */
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EntryInput } from './filter';
import { inkPoints, type Block, type Ink } from './shape';

export type EntryStatus = 'pending' | 'published';

export interface JournalEntry extends EntryInput {
  id: string;
  /** ms since epoch, when it was written. */
  createdAt: number;
  status: EntryStatus;
  publishedAt?: number;
  /** Who let it in: Claude in auto mode, or the owner. */
  via?: 'auto' | 'admin';
  /** Hashed IP key (for the per-IP limit after a restart). Never leaves the server. */
  ipHash?: string;
  /** ms since epoch, when its writer last changed it: a note saves itself as it is written. Absent: never changed. */
  updatedAt?: number;
  /** A hash of the key its writer holds; with that key they may change the note while it waits. Never leaves the server. */
  editHash?: string;
  /** Auto mode: the state of the note (see `changedAt`) that Claude has read and did not let in. */
  judgedAt?: number;
}

/** When a note last became what it is now: its last change, or when it was written. */
export const changedAt = (e: Pick<JournalEntry, 'createdAt' | 'updatedAt'>): number => e.updatedAt ?? e.createdAt;

/** What became of an attempt to change or approve a note. */
export type ChangeResult = { ok: true; entry: JournalEntry } | { ok: false; reason: 'gone' | 'glued' | 'changed'; entry?: JournalEntry };

/** What the public page sees. */
export interface PublicEntry {
  id: string;
  name: string;
  from: string;
  message: string;
  date: string; // ISO
  /** Where on the page its words were written, when they were. */
  blocks?: Block[];
  /** The drawing, when there is one. */
  ink?: Ink;
}

interface FileShape {
  version: 1;
  entries: JournalEntry[];
}

export const FILE_NAME = 'journal.json';
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The points of every drawing in the file together, at most. Words are small
 * (5,000 entries of them are a few megabytes); a drawing may be 4,000 points,
 * and the whole file is held in memory and written out again on every change.
 * Two million points are about 20 MB of file: room for thousands of ordinary
 * drawings, and no way to grow the file past what the server can carry.
 */
export const MAX_INK_POINTS = 2_000_000;

export function toPublic(e: JournalEntry): PublicEntry {
  return { id: e.id, name: e.name, from: e.from, message: e.message, date: new Date(e.createdAt).toISOString(), ...(e.blocks?.length ? { blocks: e.blocks } : {}), ...(e.ink?.length ? { ink: e.ink } : {}) };
}

export function newEntryId(): string {
  return randomBytes(12).toString('base64url');
}

const newestFirst = (a: JournalEntry, b: JournalEntry) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1);

export class StoreFullError extends Error {
  constructor() {
    super('journal is full');
  }
}

export class JournalStore {
  readonly file: string;
  private entries: JournalEntry[] | null = null;
  private loading: Promise<JournalEntry[]> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dir: string,
    private readonly opts: { maxEntries?: number; maxInkPoints?: number; log?: (e: object) => void } = {},
  ) {
    this.file = path.join(dir, FILE_NAME);
  }

  private log(e: object) {
    (this.opts.log ?? ((x) => console.log(JSON.stringify({ scope: 'journal', ...x }))))(e);
  }

  /** Reads the file once. A missing file is an empty journal; an unreadable one is set aside, never overwritten. */
  private load(): Promise<JournalEntry[]> {
    if (this.entries) return Promise.resolve(this.entries);
    return (this.loading ??= (async () => {
      let entries: JournalEntry[] = [];
      try {
        const raw = await fs.readFile(this.file, 'utf8');
        const parsed = JSON.parse(raw) as Partial<FileShape>;
        if (!Array.isArray(parsed.entries)) throw new Error('no entries array');
        entries = parsed.entries.filter((e): e is JournalEntry => !!e && typeof e.id === 'string' && typeof e.message === 'string');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          const aside = `${this.file}.unreadable-${Date.now()}`;
          await fs.rename(this.file, aside).catch(() => {});
          this.log({ event: 'store_unreadable', error: err instanceof Error ? err.message.slice(0, 120) : String(err), movedTo: path.basename(aside) });
        }
      }
      this.entries = entries;
      return entries;
    })().finally(() => (this.loading = null)));
  }

  /** Runs `fn` after every earlier change, then saves. Changes are applied to a copy and kept only if the save works. */
  private change<T>(fn: (entries: JournalEntry[]) => { next?: JournalEntry[]; result: T }): Promise<T> {
    const run = this.queue.then(async () => {
      const current = await this.load();
      const { next, result } = fn(current.slice());
      if (next) {
        await this.write(next);
        this.entries = next;
      }
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  private async write(entries: JournalEntry[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const body = JSON.stringify({ version: 1, entries } satisfies FileShape);
    const handle = await fs.open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(body, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(tmp, this.file);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }

  async all(): Promise<JournalEntry[]> {
    return (await this.load()).slice().sort(newestFirst);
  }

  async get(id: string): Promise<JournalEntry | undefined> {
    return (await this.load()).find((e) => e.id === id);
  }

  /** The note whose writer holds the key with this hash, if there is one. */
  async byEditHash(editHash: string): Promise<JournalEntry | undefined> {
    return (await this.load()).find((e) => e.editHash === editHash);
  }

  /** Published entries, newest first, `limit` at a time; `before` is the previous page's `next`. */
  async published({ limit = 30, before }: { limit?: number; before?: string } = {}): Promise<{ entries: JournalEntry[]; next: string | null; total: number }> {
    const list = (await this.load()).filter((e) => e.status === 'published').sort(newestFirst);
    let start = 0;
    if (before) {
      const [t, id] = before.split('.');
      const at = Number(t);
      start = list.findIndex((e) => e.createdAt < at || (e.createdAt === at && e.id < id));
      if (start < 0) start = list.length;
    }
    const page = list.slice(start, start + limit);
    const last = page.at(-1);
    const next = last && start + limit < list.length ? `${last.createdAt}.${last.id}` : null;
    return { entries: page, next, total: list.length };
  }

  /**
   * Keeps a new note, and hands it back. If a note with the same key (`editHash`) is here already,
   * nothing is added and that note is handed back instead: the same first save arriving twice (once
   * as its page was left, once when it came back) must not make two notes.
   */
  add(entry: JournalEntry): Promise<JournalEntry> {
    return this.change((entries) => {
      const same = entry.editHash ? entries.find((e) => e.editHash === entry.editHash) : undefined;
      if (same) return { result: same };
      if (entries.length >= (this.opts.maxEntries ?? 5000)) throw new StoreFullError();
      // A note with a drawing is also turned away once the drawings already kept fill their share (words still fit).
      if (entry.ink?.length) {
        const kept = entries.reduce((n, e) => n + (e.ink ? inkPoints(e.ink) : 0), 0);
        if (kept + inkPoints(entry.ink) > (this.opts.maxInkPoints ?? MAX_INK_POINTS)) throw new StoreFullError();
      }
      // The IP tag is for the daily limit: older entries have no more use for theirs.
      const kept = entries.map((e) => {
        if (!e.ipHash || e.createdAt > entry.createdAt - DAY_MS) return e;
        const { ipHash: _old, ...rest } = e;
        return rest;
      });
      kept.push(entry);
      return { next: kept, result: entry };
    });
  }

  /**
   * Replaces what a waiting note says and shows (its writer saved it again). Only a note that is
   * still waiting can change: one that has been glued in is `glued`, one that is no longer there
   * is `gone`. Throws StoreFullError when its new drawing would not fit with the others.
   */
  update(id: string, input: EntryInput, now = Date.now()): Promise<ChangeResult> {
    return this.change((entries): { next?: JournalEntry[]; result: ChangeResult } => {
      const i = entries.findIndex((e) => e.id === id);
      if (i < 0) return { result: { ok: false, reason: 'gone' } };
      const old = entries[i];
      if (old.status !== 'pending') return { result: { ok: false, reason: 'glued', entry: old } };
      if (input.ink?.length) {
        const others = entries.reduce((n, e) => n + (e.id !== id && e.ink ? inkPoints(e.ink) : 0), 0);
        if (others + inkPoints(input.ink) > (this.opts.maxInkPoints ?? MAX_INK_POINTS)) throw new StoreFullError();
      }
      // The same note again (a page sending what it already sent): nothing has changed, so nothing is written
      // and it is still the note that was last looked at.
      const same =
        old.name === input.name &&
        old.from === input.from &&
        old.message === input.message &&
        JSON.stringify(old.blocks ?? []) === JSON.stringify(input.blocks ?? []) &&
        JSON.stringify(old.ink ?? []) === JSON.stringify(input.ink ?? []);
      if (same) return { result: { ok: true, entry: old } };
      const { blocks: _blocks, ink: _ink, judgedAt: _judged, ...rest } = old;
      const entry: JournalEntry = {
        ...rest,
        name: input.name,
        from: input.from,
        message: input.message,
        ...(input.blocks?.length ? { blocks: input.blocks } : {}),
        ...(input.ink?.length ? { ink: input.ink } : {}),
        updatedAt: now,
      };
      entries[i] = entry;
      return { next: entries, result: { ok: true, entry } };
    });
  }

  /**
   * Glues a waiting note in, but only the note that was looked at: `seen` is its `changedAt` then.
   * If its writer has changed it since, nothing happens and the result says `changed`, with the
   * note as it is now. (A note saves itself as it is written, so it can change under the owner's eyes.)
   */
  approveSeen(id: string, seen: number, via: 'admin' | 'auto' = 'admin', now = Date.now()): Promise<ChangeResult> {
    return this.change((entries): { next?: JournalEntry[]; result: ChangeResult } => {
      const i = entries.findIndex((e) => e.id === id);
      if (i < 0) return { result: { ok: false, reason: 'gone' } };
      if (entries[i].status === 'published') return { result: { ok: true, entry: entries[i] } };
      if (changedAt(entries[i]) !== seen) return { result: { ok: false, reason: 'changed', entry: entries[i] } };
      const { judgedAt: _judged, ...rest } = entries[i];
      entries[i] = { ...rest, status: 'published', publishedAt: now, via };
      return { next: entries, result: { ok: true, entry: entries[i] } };
    });
  }

  /** Auto mode: remembers that the note, as it was at `at`, was read and not let in, so it is not read again until it changes. */
  judged(id: string, at: number): Promise<void> {
    return this.change((entries) => {
      const i = entries.findIndex((e) => e.id === id);
      if (i < 0 || entries[i].status !== 'pending' || changedAt(entries[i]) !== at) return { result: undefined };
      entries[i] = { ...entries[i], judgedAt: at };
      return { next: entries, result: undefined };
    });
  }

  /** Takes a waiting note out (its writer cleared their page). Published notes stay: undefined for those, and for none. */
  removePending(id: string): Promise<JournalEntry | undefined> {
    return this.change((entries) => {
      const i = entries.findIndex((e) => e.id === id);
      if (i < 0 || entries[i].status !== 'pending') return { result: undefined };
      const [gone] = entries.splice(i, 1);
      return { next: entries, result: gone };
    });
  }

  /** Approves a pending entry. Undefined if there's no such entry. */
  approve(id: string, now = Date.now()): Promise<JournalEntry | undefined> {
    return this.change((entries) => {
      const i = entries.findIndex((e) => e.id === id);
      if (i < 0) return { result: undefined };
      if (entries[i].status === 'published') return { result: entries[i] };
      entries[i] = { ...entries[i], status: 'published', publishedAt: now, via: 'admin' };
      return { next: entries, result: entries[i] };
    });
  }

  /** Removes an entry (rejecting a pending one, or taking a published one down). */
  remove(id: string): Promise<JournalEntry | undefined> {
    return this.change((entries) => {
      const i = entries.findIndex((e) => e.id === id);
      if (i < 0) return { result: undefined };
      const [gone] = entries.splice(i, 1);
      return { next: entries, result: gone };
    });
  }

  /** Can the server create and write files in the journal's folder? */
  async writable(): Promise<boolean> {
    try {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.access(this.dir, fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
}

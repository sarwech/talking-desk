/**
 * The journal's page (/fun/journal/). The entries and the form are real HTML
 * (a list and a field), so it works with a screen reader, without WebGL and
 * before any script has run; this fetches the entries, lazy-loads the 3D
 * journal (scene.ts) and, when that is up, hides the HTML behind it.
 *
 * Nothing on the page tells the visitor what to do: there is nothing on it
 * but what visitors made. Their own page of the book ("Your page") is blank
 * paper, and anything they do on it is writing:
 *
 * - A tap (or a click) puts a caret there, and what is typed is written from
 *   that spot in handwriting, wrapping before the edge of the page; Enter is a
 *   new line. A tap somewhere else that is bare begins words there instead; a
 *   tap on words already written puts the caret among them. The keys come
 *   from the field, out of sight: it holds the words of one block at a time,
 *   the one being written (pages.ts lays them out). The tap itself gives it
 *   the focus, so a phone's keyboard comes up for it.
 * - A drag draws, with the mouse or a finger: a pencil line. A press held
 *   still is a dot. Ctrl/Cmd+Z takes the last line back.
 *
 * Esc, or a tap anywhere off "Your page", puts the keyboard away; what is
 * written stays. Enter (or any letter) with the book in hand takes up the
 * words written last, or begins at the top of a blank page. A note may be
 * words, a drawing or both, and is signed only if its writer writes a name.
 *
 * Nothing is handed in. The note saves itself: it is kept in this browser at
 * every change, and sent to the journal when the visitor pauses (and when they
 * leave the page). The page makes a key for the note and keeps it; the first
 * save begins the note on the server under that key, and later saves are the
 * same note, as it is now. It waits there to be glued in, and until it is, its
 * writer can go on changing it. Taking everything off the page takes the note
 * out again.
 *
 * A save may be the last thing the page does (the visitor writes and leaves),
 * so its answer may never be read. Two things are kept for that: the key, from
 * before the first save, so that sending the note again is not a second note;
 * and whether the note has changed since the server last took it (`dirty`), so
 * that it is sent again on the next visit.
 */
import { track } from '../stats';
import { blocksText, checkBlocks, checkInk, LIMITS, type Block } from '../../lib/journal/shape';
import { loadHand } from './font';
import { fitStroke, hasRoom, inkSvg, type Ink } from './ink';
import { FIRST, describePage, findBlock, formatDate, handWidth, layoutPages, signature, startAt, type Draft, type Entry, type Page } from './pages';
import type { JournalScene } from './scene';

interface ApiEntry {
  id: string;
  name: string;
  from: string;
  message: string;
  date: string;
  blocks?: Block[];
  ink?: Ink;
}
interface ListResponse {
  entries: ApiEntry[];
  next: string | null;
  total: number;
  status?: Record<string, 'published' | 'pending' | 'gone'>;
}

const API = '/api/journal/entries/';
const STORE = 'journal:v1';
/** The visitor's page in the book: page 2, the right-hand page of the first spread. */
const YOURS = 1;
const PAGE = 24;
/** A press held this long (ms) on the visitor's page without moving is a dot: the pencil pressed down and lifted. */
const LONG_PRESS = 500;
/** The note is sent this long (ms) after its last change: a pause, not every letter. */
const SAVE_AFTER = 2000;
/** And no more often than this (ms), however the pauses fall: a few saves a minute. */
const SAVE_EVERY = 4000;
/** After a save that did not get through: when to try again (ms). */
const RETRY_AFTER = 15_000;

/**
 * Why an entry was turned down, in the journal's own words. None of them is shown: they are said to
 * screen readers. On the page, words that are turned down get a red line under them (`WRONG`).
 */
const WHY: Record<string, string> = {
  empty: 'Nothing to leave yet. Write or draw something first.',
  too_long: "That's more than fits here. A little shorter?",
  link: 'No links or web addresses, please.',
  contact: 'No emails, phone numbers or handles, please.',
  language: "Let's keep it friendly.",
  ip: "That's enough for one day. Come back tomorrow.",
  busy: 'The journal has had a lot of visitors today. Try again tomorrow.',
  full: 'The journal is full for now. Try again another day.',
  origin: "This page can't write to the journal from here.",
  too_large: "That's more than fits here. A little shorter?",
  too_much_ink: 'No more room to draw on this page.',
  bad_ink: "The drawing couldn't be kept.",
  bad_blocks: "The words couldn't be kept.",
};
/** What was wrong was the words themselves. */
const WRONG = new Set(['too_long', 'link', 'contact', 'language']);
const FAILED = "Couldn't reach the journal. It will try again.";
const NO_ROOM = 'No room for more lines on this page: the caret is back at the end of your words.';

/**
 * The visitor's own note, as this browser keeps it: what is on it; its key (from the first attempt
 * to save it); what the server knows it by, once a save has been answered; and whether it has
 * changed since.
 */
interface StoredNote {
  id?: string;
  key?: string;
  blocks?: Block[];
  ink?: Ink;
  dirty?: boolean;
}

interface Stored {
  mine: Entry[];
  note?: StoredNote;
}

const TOKEN = /^[A-Za-z0-9_-]{16}$/;

/** The note as it was stored in this browser, or none: a damaged store loses its drawing or its words, or the note, never the page. */
function storedNote(raw: unknown): StoredNote | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const n = raw as Partial<StoredNote> & { message?: unknown };
  const ink = checkInk(n.ink);
  const placed = checkBlocks(n.blocks);
  // A note kept here before words had a place on the page was a line of them: it goes where words with no place go.
  const blocks = placed.ok && placed.blocks.length ? placed.blocks : typeof n.message === 'string' && n.message.trim() ? [{ ...FIRST, text: n.message }] : [];
  const key = typeof n.key === 'string' && TOKEN.test(n.key) ? n.key : undefined;
  // (An id is no use without the key that goes with it.)
  const id = key && typeof n.id === 'string' && TOKEN.test(n.id) ? n.id : undefined;
  return { ...(blocks.length ? { blocks } : {}), ...(ink.ok && ink.ink.length ? { ink: ink.ink } : {}), ...(key ? { key } : {}), ...(id ? { id } : {}), ...(n.dirty === true ? { dirty: true } : {}) };
}

/** A key for a new note: 96 random bits as 16 characters, like the server's own. */
function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/** An entry as it was stored in this browser. A drawing that is no longer one (a damaged store) is left out, not drawn. */
function storedEntry(e: Entry): Entry {
  const { ink: raw, ...rest } = e;
  const ink = checkInk(raw);
  return ink.ok && ink.ink.length ? { ...rest, ink: ink.ink } : rest;
}

function readStore(): Stored {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE) ?? 'null') as Partial<Stored> | null;
    const mine = Array.isArray(raw?.mine) ? raw.mine.filter((e) => e && typeof e.id === 'string' && typeof e.message === 'string').map(storedEntry) : [];
    return { mine, note: storedNote(raw?.note) };
  } catch {
    return { mine: [] };
  }
}

function writeStore(s: Stored) {
  try {
    localStorage.setItem(STORE, JSON.stringify(s));
  } catch {
    // Private windows: what has been saved is still on the server.
  }
}

function webglOk(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch {
    return false;
  }
}

const root = document.querySelector<HTMLElement>('[data-journal]');
if (root) void init(root);

async function init(root: HTMLElement) {
  const q = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const stage = q<HTMLElement>('[data-stage]');
  const canvas = q<HTMLCanvasElement>('[data-canvas]');
  const list = q<HTMLOListElement>('[data-list]');
  const empty = q<HTMLElement>('[data-empty]');
  const form = q<HTMLFormElement>('[data-form]');
  const live = q<HTMLElement>('[data-live]');
  const note = q<HTMLElement>('[data-note]');
  const drawing = root.querySelector<HTMLElement>('[data-drawing]');
  /** The keys' way onto the page: the block being written, with the book up; on the plain page, all the note's words. */
  const field = q<HTMLTextAreaElement>('[data-field="words"]');
  const honeypot = q<HTMLInputElement>('[data-field="website"]');

  const params = new URLSearchParams(location.search);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const store = readStore();

  let published: Entry[] = [];
  let next: string | null = null;
  let loadingMore = false;
  /** Notes of the visitor's that wait under the old way of leaving one (handed in, not changed again). */
  let mine: Entry[] = store.mine.map((e) => ({ ...e, pending: true }));
  let scene: JournalScene | null = null;
  /** The note as the book shows it while it is being made: written, drawn or both. (The note itself is `blocks` and `ink`.) */
  let draft: Draft | null = null;
  let caretTimer: ReturnType<typeof setInterval> | undefined;
  /** What the visitor did last, a line of pencil or a letter: that is what Ctrl/Cmd+Z takes back. */
  let lastMark: 'ink' | 'text' = 'text';

  // ── The visitor's note, and saving it ───────────────────────────────────────
  /** Its words, each block where it was begun. */
  let blocks: Block[] = store.note?.blocks ?? [];
  /** What has been drawn on it. */
  let ink: Ink = store.note?.ink ?? [];
  /** While the keyboard is out (the book up): which block the field is writing. */
  let active: number | null = null;
  /** What the server knows the note by, once a save has been answered. */
  let noteId = store.note?.id;
  /** The note's key, made here before its first save: every save carries it. */
  let noteKey = store.note?.key;
  /** The note as the server last took it, to tell whether there is anything new to send. */
  let savedJson = '';
  /** A note the server turned down as it is: not sent again until it changes. */
  let refusedJson = '';
  let saving = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSave = 0;

  const say = (text: string) => {
    live.textContent = '';
    // A new node each time, so the same words are read again.
    requestAnimationFrame(() => (live.textContent = text));
  };
  /** The note as it stands: what is sent. Each block's words trimmed; a block with none is no block. */
  const content = () => ({ blocks: blocks.map((b) => ({ x: b.x, y: b.y, text: b.text.trim() })).filter((b) => b.text), ink });
  const blank = (c: ReturnType<typeof content>) => !c.blocks.length && !c.ink.length;
  const persist = () => {
    const c = content();
    // Kept while there is anything on it, or anything of it on the server (or on its way there).
    const kept = !blank(c) || !!noteKey;
    const note: StoredNote = { ...(c.blocks.length ? { blocks: c.blocks } : {}), ...(ink.length ? { ink } : {}), ...(noteKey ? { key: noteKey } : {}), ...(noteId && noteKey ? { id: noteId } : {}), ...(JSON.stringify(c) !== savedJson ? { dirty: true } : {}) };
    writeStore({ mine: mine.map(({ pending: _p, ...e }) => e), ...(kept ? { note } : {}) });
  };
  // A note that was saved, and has not changed since, is as the server has it. So is no note at all.
  if (noteKey ? noteId && !store.note?.dirty : blank(content())) savedJson = JSON.stringify(content());

  // ── What the book holds ────────────────────────────────────────────────────

  const pages = (): Page[] => layoutPages(published, mine, !!next, draft ?? undefined);

  function renderList() {
    list.replaceChildren(
      ...[...mine, ...published].map((e) => {
        const li = document.createElement('li');
        li.className = 'jr-entry';
        if (e.pending) li.dataset.pending = '';
        if (e.message) {
          const words = document.createElement('p');
          words.className = 'jr-words';
          words.textContent = e.message;
          li.append(words);
        }
        if (e.ink?.length) {
          // The flat page has no pencil, but nothing drawn in the book is lost on it.
          const drawing = inkSvg(e.ink);
          drawing.classList.add('jr-ink');
          li.append(drawing);
        }
        // Its signature, if its writer signed it, is theirs; when it was written (or that it still waits) is said only to screen readers.
        const by = document.createElement('p');
        by.className = 'jr-by';
        const sig = signature(e);
        const when = document.createElement('span');
        when.className = 'visually-hidden';
        when.textContent = `${sig ? ' · ' : ''}${e.pending ? 'waiting to be glued in' : formatDate(e.date)}`;
        by.append(sig, when);
        li.append(by);
        return li;
      }),
    );
    empty.hidden = mine.length + published.length > 0;
  }

  function render() {
    renderList();
    scene?.setPages(pages());
  }

  async function load(before?: string) {
    const url = new URL(API, location.origin);
    url.searchParams.set('limit', String(PAGE));
    if (before) url.searchParams.set('before', before);
    else if (mine.length || noteId) url.searchParams.set('check', [...mine.map((e) => e.id), ...(noteId ? [noteId] : [])].join(','));
    // Always the journal as it is now: a note glued in a moment ago should be there on the next visit.
    const res = await fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!res.ok) throw new Error(`journal: ${res.status}`);
    const body = (await res.json()) as ListResponse;
    const seen = new Set(published.map((e) => e.id));
    published = before ? [...published, ...body.entries.filter((e) => !seen.has(e.id))] : body.entries;
    next = body.next;
    if (body.status) {
      // Glued in (it is among the entries now, or further back) or turned down: either way it no longer waits.
      const before = mine.length;
      mine = mine.filter((e) => body.status![e.id] === 'pending');
      if (mine.length !== before) persist();
      // The same for the note that saves itself: once it is in the journal (or was turned down), the page is blank again.
      if (noteId && body.status[noteId] && body.status[noteId] !== 'pending') forgetNote();
    }
  }

  async function more() {
    if (!next || loadingMore) return;
    loadingMore = true;
    try {
      await load(next);
      render();
    } catch (err) {
      console.warn(err);
    } finally {
      loadingMore = false;
    }
  }

  // ── Writing ────────────────────────────────────────────────────────────────

  const yoursPage = (): Page => ({ kind: 'yours', ...(draft ? { draft } : {}) });
  /** The keyboard is out, writing into a block on the page of the book. */
  const typingNow = () => active !== null && document.activeElement === field;
  /** How many lines the note's words take, but for those of one block (each block is a line at least, empty or not). */
  const linesBut = (skip: number | null) => blocks.reduce((n, b, i) => (i === skip ? n : n + b.text.split('\n').length), 0);
  /** How many lines the words in the field may have: what the note's other blocks leave of a message's lines. */
  const linesFree = () => LIMITS.lines - (scene ? linesBut(active) : 0);

  function redraw() {
    if (!draft) return;
    draft.blocks = blocks;
    draft.ink = ink;
    draft.active = active === null ? undefined : { index: active, caret: field.selectionEnd };
    draft.rev++;
    scene?.refresh(YOURS, yoursPage());
  }

  /**
   * What went wrong, if anything: said to screen readers (the note element is out of sight too). On
   * the page there are no words of the journal's own: words that are themselves what was wrong
   * (`wrong`) get a red line under them, and the plain page's field a red edge.
   */
  function showNote(text: string | undefined, wrong = false) {
    if (note.textContent === (text ?? '') && !!draft?.refused === wrong && field.hasAttribute('aria-invalid') === wrong) return;
    note.textContent = text ?? '';
    if (wrong) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
    if (draft && !!draft.refused !== wrong) {
      draft.refused = wrong;
      redraw();
    }
    if (text) say(text);
  }

  /** The visitor's drawing on the plain page (which has no pencil): there to be seen, as it will be kept. */
  function showDrawing() {
    if (!drawing) return;
    drawing.replaceChildren(...(ink.length ? [inkSvg(ink)] : []));
    drawing.hidden = !ink.length;
  }

  /** Whether the note is on the server as it stands: for screen readers (`describePage`), and for the tests. Nothing on the page shows it. */
  function mark() {
    const saved = !!noteId;
    root.toggleAttribute('data-saved', saved && JSON.stringify(content()) === savedJson);
    if (draft) draft.saved = saved;
  }

  /** The note has left "Your page": it was glued in, or turned down. Nothing of it is kept here. */
  function forgetNote() {
    clearTimeout(saveTimer);
    noteId = noteKey = undefined;
    blocks = [];
    ink = [];
    active = null;
    if (!scene) field.value = '';
    savedJson = refusedJson = '';
    if (draft) stopWriting(true);
    showDrawing();
    persist();
    mark();
  }

  /** Something on the note changed: it is kept here at once, and sent when the visitor pauses. */
  function changed() {
    persist();
    showDrawing();
    mark();
    schedule(SAVE_AFTER);
  }

  function schedule(after: number) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void save(), Math.max(after, lastSave + SAVE_EVERY - Date.now()));
  }

  /**
   * Sends the note as it is now, if the server does not have it so. `leaving`: the page is being
   * left, so the request must outlive it.
   */
  async function save(leaving = false) {
    clearTimeout(saveTimer);
    if (saving) return;
    const c = content();
    const json = JSON.stringify(c);
    if (json === savedJson || json === refusedJson) return;
    if (blank(c) && !noteKey) {
      // Nothing on the page, and nothing on the server to take out.
      savedJson = json;
      return;
    }
    saving = true;
    lastSave = Date.now();
    const first = !noteId;
    // The key is kept before it is sent: if this save is never heard back from, the next is still the same note.
    noteKey ??= newKey();
    persist();
    let problem: string | undefined;
    let wrong = false;
    let retry = 0;
    let gone: 'glued' | 'gone' | undefined;
    try {
      const res = await fetch(API, {
        method: first ? 'POST' : 'PUT',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ blocks: c.blocks, ...(c.ink.length ? { ink: c.ink } : {}), key: noteKey, ...(first ? { website: honeypot.value } : { id: noteId }) }),
        keepalive: leaving,
      });
      const body = (await res.json().catch(() => ({}))) as { entry?: ApiEntry; key?: string; removed?: boolean; reason?: string; retryAt?: number };
      if (res.ok && (body.entry || body.removed)) {
        if (body.removed) noteId = noteKey = undefined;
        else noteId = body.entry!.id;
        savedJson = json;
        refusedJson = '';
        if (first && noteId) {
          say('Saved. It waits to be glued in.');
          track('note');
        }
      } else if (res.status === 422 && body.reason === 'empty' && blank(c)) {
        // Nothing on the page, and it turns out there was nothing of it there either.
        noteId = noteKey = undefined;
        savedJson = json;
      } else if (res.status === 409) {
        gone = body.reason === 'glued' ? 'glued' : 'gone';
      } else if (res.status === 429 && body.reason === 'slow') {
        // Saving faster than anyone writes: wait as long as the server says (its clock and this one may not agree: a minute at most).
        const wait = Number(res.headers.get('retry-after')) * 1000;
        retry = Math.min(60_000, Math.max(1000, Number.isFinite(wait) && wait > 0 ? wait : RETRY_AFTER));
      } else if (res.status === 403 && body.reason === 'forbidden') {
        // The key no longer fits (a store from somewhere else): this is a new note.
        noteId = noteKey = undefined;
        savedJson = '';
        retry = 1000;
      } else {
        problem = WHY[body.reason ?? ''] ?? FAILED;
        wrong = WRONG.has(body.reason ?? '');
        // Turned down as it is: nothing to gain by sending the same again. Anything else may pass.
        if (WHY[body.reason ?? '']) refusedJson = json;
        else retry = RETRY_AFTER;
      }
    } catch {
      problem = FAILED;
      retry = RETRY_AFTER;
    }
    saving = false;

    if (gone) {
      // While it was being changed it was glued in, or turned down: either way it has left "Your page".
      forgetNote();
      if (gone === 'glued') {
        say("It's in the journal now.");
        try {
          await load();
        } catch (err) {
          console.warn(err);
        }
        render();
      }
      return;
    }
    showNote(problem, wrong);
    persist();
    mark();
    // Changed while it was on its way, or not through yet: again, in a while.
    if (retry) schedule(retry);
    else if (JSON.stringify(content()) !== savedJson && JSON.stringify(content()) !== refusedJson) schedule(SAVE_AFTER);
  }

  /** The words in the field as the journal will keep them: no more lines than the note has left (the rest folded into the last). */
  function tidy() {
    const free = Math.max(1, linesFree());
    const lines = field.value.split('\n');
    if (lines.length <= free) return;
    const at = field.selectionEnd;
    field.value = [...lines.slice(0, free - 1), lines.slice(free - 1).join(' ')].join('\n');
    field.setSelectionRange(at, at);
  }

  /** Shows the note on the visitor's page as one being made, if it isn't yet. (It may have nothing on it yet.) */
  function openDraft(): boolean {
    if (draft) return true;
    if (!scene) return false;
    draft = { blocks, ink, caret: false, saved: !!noteId, rev: 0 };
    lastMark = 'text';
    root.dataset.writing = '';
    clearInterval(caretTimer);
    caretTimer = setInterval(() => {
      if (!draft || !typingNow()) return;
      draft.caret = !draft.caret;
      redraw();
    }, 530);
    return true;
  }

  /** Blocks with no words go (the one being written included: it was only a caret). `active` stays on the block it was on, if that stays. */
  function dropEmpty() {
    const current = active === null ? undefined : blocks[active];
    blocks = blocks.filter((b) => b.text.trim());
    active = current && blocks.includes(current) ? blocks.indexOf(current) : null;
  }

  /** The keyboard comes out on block `index`, with the caret at `caret` in its words: the view moves in on the page, and the pencil goes to the caret. */
  function begin(index: number, caret: number) {
    active = index;
    // As many letters as the other blocks leave of a message (each of them a line of it).
    field.maxLength = Math.max(0, LIMITS.message - blocks.reduce((n, b, i) => (i === index || !b.text.trim() ? n : n + b.text.trim().length + 1), 0));
    field.value = blocks[index].text;
    field.focus({ preventScroll: true });
    field.setSelectionRange(caret, caret);
    if (draft) draft.caret = true;
    scene?.setTyping(YOURS);
    redraw();
  }

  /** A tap on the visitor's page, at (x, y) in page pixels: the caret goes there, among words already written or where new ones begin. */
  function writeAt(x: number, y: number) {
    if (!openDraft()) return;
    // The block being written, if nothing was written in it, goes: it was only a caret, and the caret moves.
    dropEmpty();
    const hit = findBlock(blocks, x, y, handWidth);
    if (hit) return begin(hit.index, hit.caret);
    if (linesBut(null) >= LIMITS.lines) {
      // Every line a note may have is written: the caret goes back to the words written last.
      say(NO_ROOM);
      return begin(blocks.length - 1, blocks[blocks.length - 1].text.length);
    }
    blocks.push({ ...startAt(x, y), text: '' });
    begin(blocks.length - 1, 0);
  }

  /** Enter, a letter, or the pencil: the keyboard comes out at the end of the words written last, or, on a blank page, where a page is begun. */
  function startWriting() {
    if (!scene) {
      // The flat page: the field is right there.
      field.focus();
      return;
    }
    if (!openDraft() || typingNow()) return;
    dropEmpty();
    if (!blocks.length) blocks.push({ ...FIRST, text: '' });
    const last = blocks.length - 1;
    begin(last, blocks[last].text.length);
  }

  /** The page stops showing a note being made: there is nothing on it any more (`clear` makes sure of that), or the book has gone. */
  function stopWriting(clear: boolean) {
    clearInterval(caretTimer);
    if (clear) {
      blocks = [];
      ink = [];
      showNote(undefined);
    }
    active = null;
    field.value = '';
    draft = null;
    delete root.dataset.writing;
    scene?.setTyping(null);
    scene?.setPages(pages());
    field.blur();
    if (scene) stage.focus({ preventScroll: true });
  }

  /**
   * The keyboard has gone. The note stays on the page as it is (words never written in the block
   * that had the caret go with it): the view moves back out, and the pencil is free to draw. Done
   * with the keyboard is as good a pause as any to save.
   */
  function keyboardGone() {
    void save();
    if (!scene || active === null) return;
    active = null;
    dropEmpty();
    if (draft) draft.caret = false;
    scene.setTyping(null);
    // (Nothing on it after all: the page is blank again.)
    settleDraft();
  }

  /** Esc, or a tap off the page: the keyboard is put away, at once (a key pressed straight after is the book's). */
  function doneTyping() {
    field.blur();
    keyboardGone();
    if (scene) stage.focus({ preventScroll: true });
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  /** May the pencil come down? Begins the note if this is its first mark. */
  function inkStart(): boolean {
    const fresh = !draft;
    if (!openDraft() || !draft) return false;
    if (!hasRoom(ink)) {
      showNote(WHY.too_much_ink);
      return false;
    }
    // The page becomes a note being made before the first line goes on it.
    if (fresh) redraw();
    return true;
  }

  /** Keeps a stroke the pencil has drawn (its points as the pointer made them), or forgets one that was nothing. */
  function addStroke(points: ArrayLike<number>) {
    if (!draft) return;
    const stroke = points.length >= 2 ? fitStroke(ink, points) : null;
    if (stroke) {
      ink.push(stroke);
      lastMark = 'ink';
    } else if (points.length >= 2) {
      showNote(WHY.too_much_ink);
      return;
    }
    settleDraft();
    changed();
  }

  /** Takes the last stroke back. False if there was none. */
  function undoStroke(): boolean {
    if (!draft || !ink.length) return false;
    ink.pop();
    // There is room again.
    if (note.textContent === WHY.too_much_ink) showNote(undefined);
    settleDraft();
    changed();
    return true;
  }

  /** After the note changed: draws the page again; or, if there is now nothing at all on a note nobody is writing, the page is blank again. */
  function settleDraft() {
    if (!draft) return;
    if (!ink.length && active === null && !blocks.some((b) => b.text.trim())) stopWriting(false);
    else redraw();
  }

  // ── The field ──────────────────────────────────────────────────────────────

  // Nothing is handed in: the form has no button, and Enter in it must not reload the page.
  form.addEventListener('submit', (e) => e.preventDefault());
  field.addEventListener('input', () => {
    lastMark = 'text';
    tidy();
    if (scene) {
      if (active === null) return;
      blocks[active].text = field.value;
    } else {
      // The plain page has no places on it: all the words are one block, where words with no place go.
      blocks = field.value.trim() ? [{ ...FIRST, text: field.value }] : [];
    }
    // Words that were turned down are being mended: what was wrong with them is no longer said.
    if (note.textContent && note.textContent !== WHY.too_much_ink) showNote(undefined);
    redraw();
    changed();
  });
  // The caret moved without a letter (an arrow key, a click in the field): the page shows it where it now is.
  const caretMoved = () => {
    if (draft?.active && draft.active.caret !== field.selectionEnd) redraw();
  };
  for (const type of ['keyup', 'select', 'click']) field.addEventListener(type, caretMoved);
  document.addEventListener('selectionchange', caretMoved);
  field.addEventListener('focus', () => {
    // Tabbing into the field, with the book up, is as good as Enter.
    if (scene && active === null) startWriting();
  });
  field.addEventListener('blur', () => {
    // The keyboard has gone some other way (a click beside the book, the tab left), unless it only went
    // and came straight back (then the field has it already).
    setTimeout(() => {
      if (document.activeElement !== field) keyboardGone();
    }, 0);
  });
  field.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Escape' && scene) {
      // Esc puts the keyboard away. What is on the page stays there.
      e.preventDefault();
      doneTyping();
      return;
    }
    // Undo: the last thing done. If that was a line of pencil, it goes; if it was typing, the field undoes its own.
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && lastMark === 'ink' && undoStroke()) {
      e.preventDefault();
      return;
    }
    // Enter is a new line, while the note has lines left.
    if (e.key === 'Enter' && field.value.split('\n').length >= linesFree()) e.preventDefault();
  });
  // The ring that says the book has the keys is for those using the keys: a pointer puts it away, a key brings it back.
  addEventListener('pointerdown', () => (root.dataset.pointer = ''), true);
  addEventListener('keydown', () => delete root.dataset.pointer, true);
  // Leaving the page (or putting the phone down) is the last pause there is.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void save(true);
  });
  addEventListener('pagehide', () => void save(true));

  /** The plain page: the field holds all the note's words, read down the page. */
  function flat() {
    root.dataset.mode = 'flat';
    field.maxLength = LIMITS.message;
    field.value = blocksText(content().blocks);
  }

  /**
   * For the browser tests (and anyone curious in the console): how the saving of the note stands.
   * `saved`: the journal has it as it is on the page. `settled`: nothing is on its way and nothing
   * is waiting to go (it is saved, or was turned down as it is, or there is no note).
   */
  const hooks: Record<string, unknown> = {
    note: () => {
      const json = JSON.stringify(content());
      return { id: noteId ?? null, saved: !!noteId && json === savedJson, saving, settled: !saving && (json === savedJson || json === refusedJson) };
    },
  };
  (window as unknown as { __journal?: unknown }).__journal = hooks;

  // ── The 3D journal ─────────────────────────────────────────────────────────

  function announce(spread: number) {
    const all = pages();
    const parts = [all[2 * spread], all[2 * spread + 1]].filter(Boolean).map(describePage);
    say(parts.join(' '));
  }

  async function start3d() {
    if (params.has('flat') || !webglOk()) throw new Error('no 3D');
    const [{ JournalScene }] = await Promise.all([import('./scene'), loadHand()]);
    const isDark = () => getComputedStyle(document.documentElement).getPropertyValue('--dark').trim() === '1';
    scene = new JournalScene(
      canvas,
      pages(),
      {
        write: () => startWriting(),
        turned: (spread) => {
          announce(spread);
          // Nearly at the end of what we have: fetch the next pages.
          if (next && 2 * spread + 4 >= pages().length) void more();
        },
        tap: (x, y, held) => {
          // Held still: the pencil pressed down and lifted, a dot (an i wants one, and so does a full stop).
          if (held >= LONG_PRESS) {
            if (inkStart()) addStroke([x, y]);
          } else writeAt(x, y);
        },
        away: () => doneTyping(),
        inkStart,
        ink: addStroke,
      },
      { reducedMotion: reduced, dark: isDark() },
    );
    field.value = '';
    scene.setTheme(isDark());
    scene.resize();
    new ResizeObserver(() => scene?.resize()).observe(stage);
    new MutationObserver(() => scene?.setTheme(isDark())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => scene?.setTheme(isDark()));
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      scene?.dispose();
      scene = null;
      if (draft) stopWriting(false);
      flat();
    });
    // A press on the book must not take the keyboard from the words being written. (After a tap, a
    // phone sends a mouse press as well, which would hand the focus to the stage and close the keyboard.)
    // With nothing being typed, the book has the keys: Enter, Esc, the arrows, undo.
    canvas.addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (!typingNow()) stage.focus({ preventScroll: true });
    });
    /** The book's keys. False: the key is not one of them, and is left alone. */
    const bookKey = (e: KeyboardEvent): boolean => {
      if (!scene || e.isComposing) return false;
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') return undoStroke();
      if (!plain) return false;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') scene.next();
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') scene.prev();
      else if (e.key === 'Home') scene.goTo(0);
      else if (e.key === 'Enter') startWriting();
      else {
        // A letter (or any character but a space) begins writing, and is its first: it is left to go on
        // to the field, which has the keys by now.
        if (e.key.length === 1 && e.key !== ' ') startWriting();
        return false;
      }
      return true;
    };
    stage.addEventListener('keydown', (e) => {
      if (e.target === stage && bookKey(e)) e.preventDefault();
    });
    // Nothing has the keyboard: the page has just opened (here, or in place on the home page, which hands
    // this page the keys), or a click went to the space around the book. The book has the keys all the same.
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented || (e.target !== document.body && e.target !== document.documentElement)) return;
      if (bookKey(e)) e.preventDefault();
    });
    // For the browser tests (and anyone curious in the console): where a point of "Your page" is on the
    // screen, where the pencil is, and what is on the note so far: its drawing, and its words where they are.
    Object.assign(hooks, {
      point: (x: number, y: number) => scene?.clientPoint(YOURS, x, y) ?? null,
      pencil: () => scene?.pencilOnScreen() ?? null,
      ink: () => (draft ? ink.map((s) => [...s]) : null),
      words: () => (draft ? blocks.map((b) => ({ ...b })) : null),
      typing: () => (active === null ? null : { index: active, caret: field.selectionEnd }),
    });
    // A note from an earlier visit that still waits is on the page as it was left.
    if (!blank(content()) && openDraft()) redraw();
    root.dataset.mode = '3d';
  }

  // The entries first (the list is the page for anyone without the 3D book), then the book.
  try {
    await load();
  } catch (err) {
    console.warn(err);
    root.dataset.offline = '';
  }
  renderList();
  showDrawing();
  mark();
  try {
    await start3d();
  } catch {
    flat();
  }
  // Something written before the journal could be reached (or changed since it was last saved) goes now.
  if (JSON.stringify(content()) !== savedJson) schedule(SAVE_AFTER);
}

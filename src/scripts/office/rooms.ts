/**
 * Opening a prop in place: a toy (its page in a frame), the TV, the bookshelf.
 * They share everything about coming and going:
 *
 * - the photograph pushes in towards the prop while the rest of the page fades
 *   (office.css, from data-open and data-open-kind on the stage): blurred behind
 *   a toy, sharp and all the way in for the bookshelf and the TV, which are in
 *   the photograph themselves;
 * - a modal <dialog> holds what was opened, so the page behind is inert and
 *   focus stays inside; closing gives focus back to the prop;
 * - "Back to my desk", Esc (also from inside a toy's frame) and the browser's
 *   Back button all close it;
 * - the address gets #<prop id>, as a history entry, so Back closes it and a
 *   reload or a shared link opens it again.
 *
 * What is inside is each kind's own business (the `Room` it returns).
 */

/** One kind of thing that opens in place. */
import { track } from '../stats';

export interface Room {
  /** Put the content in. `gesture`: the visitor pressed something (sound may start). */
  open(ctx: RoomContext): void | Promise<void>;
  /** Take it out again (frames go, so their sound stops). */
  close(): void;
  /** The window changed size while open. */
  resize?(): void;
}

export interface RoomContext {
  /** The prop's id. */
  id: string;
  /** The stage (.office): data-open, data-time and the photograph's geometry live on it. */
  root: HTMLElement;
  dialog: HTMLDialogElement;
  /** The dot or chip that was pressed, when one was. */
  opener: HTMLElement | undefined;
  /** Opened by a press, not by the address. */
  gesture: boolean;
  reducedMotion: boolean;
  /** Ask for the room to be closed (as the Back button does). */
  requestClose(): void;
  /** Leave for another prop's room in one move (the radio, pressed on the bookshelf). */
  go(id: string): void;
}

export type RoomKind = 'toy' | 'tv' | 'shelf';

/** What the page knows about one openable prop (read from its dot's data attributes). */
export interface RoomSpec {
  id: string;
  kind: RoomKind;
  /** The dialog's name for screen readers. */
  label: string;
  /** Where the prop sits, in percent of the photograph. */
  x: number;
  y: number;
  /** Toys: the page to frame. */
  src?: string;
}

/** The prop a fragment names ("#loops" → "loops"), if it is one that opens. */
export function roomFromHash(hash: string, ids: Iterable<string>): string | null {
  let id: string;
  try {
    id = decodeURIComponent(hash.replace(/^#/, ''));
  } catch {
    return null;
  }
  for (const known of ids) if (known === id) return id;
  return null;
}

/** The address with its fragment removed. */
export function withoutHash(loc: Pick<Location, 'pathname' | 'search'>): string {
  return `${loc.pathname}${loc.search}`;
}

const CLOSE_MS = 220;

export function initRooms(root: HTMLElement, load: (kind: RoomKind) => Promise<(dialog: HTMLDialogElement) => Room>): void {
  const dialog = root.querySelector<HTMLDialogElement>('dialog[data-room]');
  const plate = root.querySelector<HTMLElement>('[data-plate]');
  if (!dialog || !plate) return;
  const title = dialog.querySelector<HTMLElement>('[data-room-title]');
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Every prop that opens, by id. A prop can have two handles: its dot and its chip.
  const specs = new Map<string, RoomSpec>();
  const handles = [...root.querySelectorAll<HTMLElement>('[data-room-kind]')];
  for (const el of handles) {
    const id = el.dataset.roomId;
    const kind = el.dataset.roomKind as RoomKind | undefined;
    if (!id || !kind || specs.has(id)) continue;
    specs.set(id, { id, kind, label: el.dataset.roomLabel ?? id, x: Number(el.dataset.x ?? 50), y: Number(el.dataset.y ?? 50), src: el.dataset.roomSrc });
  }
  if (!specs.size) return;

  /** What is open: its room once its code has arrived, and whether its history entry is ours. */
  interface Opened {
    spec: RoomSpec;
    room: Room | undefined;
    pushed: boolean;
    /** Came straight from another room (the radio, pressed on the bookshelf). */
    switched: boolean;
  }
  const rooms = new Map<RoomKind, Room>();
  let current: Opened | null = null;
  let closing: ReturnType<typeof setTimeout> | undefined;

  const open = async (id: string, opts: { opener?: HTMLElement; push: boolean; gesture: boolean; after?: Opened }) => {
    const spec = specs.get(id);
    // Not over a conversation, and one thing at a time.
    if (!spec || current || (root.dataset.phase !== 'idle' && root.dataset.phase !== 'ended')) return;
    clearTimeout(closing);
    dialog.classList.remove('is-closing');
    const entry: Opened = { spec, room: undefined, pushed: false, switched: !!opts.after };
    current = entry;

    // The photograph pushes in towards the prop: set where to, then let the stage's CSS do it.
    // All of it is a move and a scale from the photograph's top left corner: about the prop for
    // a toy (--gx / --gy), to frame a region for the bookshelf and the TV (shelf.ts, tv.ts). So
    // it can also go from one room straight to another. These stay set after closing, so the way
    // back runs the same.
    root.style.setProperty('--ox', '0%');
    root.style.setProperty('--oy', '0%');
    if (spec.kind === 'toy') {
      root.style.setProperty('--gx', `${spec.x}%`);
      root.style.setProperty('--gy', `${spec.y}%`);
    }
    root.dataset.open = spec.id;
    root.dataset.openKind = spec.kind;
    dialog.dataset.kind = spec.kind;
    dialog.setAttribute('aria-label', spec.label);
    if (title) title.textContent = spec.label;
    for (const panel of dialog.querySelectorAll<HTMLElement>('[data-room-panel]')) panel.hidden = panel.dataset.roomPanel !== spec.kind;
    if (!dialog.open) dialog.showModal();
    track('open', spec.id);
    if (opts.after) {
      // In another room's place: its address too, so Back still goes to the desk.
      entry.pushed = opts.after.pushed && (history.state as { room?: string } | null)?.room === opts.after.spec.id;
      history.replaceState(entry.pushed ? { room: spec.id } : history.state, '', `#${spec.id}`);
    } else if (opts.push) {
      history.pushState({ room: spec.id }, '', `#${spec.id}`);
      entry.pushed = true;
    }

    try {
      let room = rooms.get(spec.kind);
      if (!room) {
        room = (await load(spec.kind))(dialog);
        rooms.set(spec.kind, room);
      }
      // Closed again while its code was on the way.
      if (current !== entry) return;
      entry.room = room;
      await room.open({ id: spec.id, root, dialog, opener: opts.opener, gesture: opts.gesture, reducedMotion: reducedMotion(), requestClose, go });
    } catch (err) {
      console.warn('[office] could not open', spec.id, err);
      if (current === entry) requestClose();
    }
  };

  /** Takes the room away. The address is the caller's business. */
  const close = () => {
    const entry = current;
    if (!entry) return;
    current = null;
    entry.room?.close();
    delete root.dataset.open;
    delete root.dataset.openKind;
    // The words fade before the dialog goes (it can't fade once closed), and focus returns to the prop.
    dialog.classList.add('is-closing');
    clearTimeout(closing);
    closing = setTimeout(
      () => {
        dialog.classList.remove('is-closing');
        if (current) return;
        delete dialog.dataset.kind;
        if (dialog.open) dialog.close();
        // The dialog gives focus back to the dot that opened it; after a move from room to room, that is the first room's.
        if (entry.switched) dotOf(entry.spec.id)?.focus({ preventScroll: true });
      },
      reducedMotion() ? 0 : CLOSE_MS,
    );
  };

  /** A prop's dot on the desk (the one in sight, where it has two handles). */
  const dotOf = (id: string) => handles.find((h) => h.dataset.roomId === id && h.getClientRects().length > 0) ?? handles.find((h) => h.dataset.roomId === id);

  /**
   * From inside one room to another: the first goes and the second comes in its place, in the
   * same dialog (its words fade out and in again), the photograph moving from the one to the other.
   */
  const go = (id: string) => {
    const from = current;
    if (!from || !specs.has(id) || id === from.spec.id) return;
    close();
    // Seen closing for an instant, so that the dialog's fade-in starts again for the new room.
    void dialog.offsetWidth;
    void open(id, { opener: dotOf(id), push: false, gesture: true, after: from });
  };

  /** The Back button, Esc, a toy asking: close, and take the #id out of the address. */
  function requestClose() {
    const entry = current;
    if (!entry) return;
    if (entry.pushed && (history.state as { room?: string } | null)?.room === entry.spec.id) {
      // Our own entry: going back removes it, and popstate closes the room.
      history.back();
      return;
    }
    if (roomFromHash(location.hash, specs.keys())) history.replaceState(null, '', withoutHash(location));
    close();
  }

  /** The address decides: opened by a link or a reload, closed by the Back button. */
  const sync = () => {
    const wanted = roomFromHash(location.hash, specs.keys());
    if (wanted === (current?.spec.id ?? null)) return;
    if (current) close();
    if (wanted) void open(wanted, { push: false, gesture: false });
  };

  for (const el of handles) {
    el.addEventListener('click', (e) => {
      // A link (a toy's own page) opens in a new tab as usual when asked to.
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      void open(el.dataset.roomId!, { opener: el, push: true, gesture: true });
    });
  }
  dialog.querySelector('[data-room-close]')?.addEventListener('click', () => requestClose());
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    requestClose();
  });
  // Esc pressed inside a toy's frame reaches us as a message (src/scripts/menu.ts, embedded pages).
  addEventListener('message', (e) => {
    if (e.origin !== location.origin || !current) return;
    if ((e.data as { type?: unknown } | null)?.type === 'room:close') requestClose();
  });
  addEventListener('popstate', sync);
  addEventListener('hashchange', sync);
  // From the quick menu (src/scripts/menu.ts): as if its dot were pressed. Over a conversation, that ends first.
  addEventListener('room:open', (e) => {
    const id = (e as CustomEvent<{ id?: string }>).detail?.id;
    if (!id || !specs.has(id)) return;
    const opener = dotOf(id);
    const start = () => void open(id, { opener, push: true, gesture: true });
    const idle = () => root.dataset.phase === 'idle' || root.dataset.phase === 'ended';
    if (idle()) return start();
    root.querySelector<HTMLElement>('[data-talk-end]')?.click();
    const watch = new MutationObserver(() => {
      if (!idle()) return;
      watch.disconnect();
      clearTimeout(giveUp);
      start();
    });
    watch.observe(root, { attributes: true, attributeFilter: ['data-phase'] });
    const giveUp = setTimeout(() => watch.disconnect(), 3000);
  });

  let frame = 0;
  addEventListener('resize', () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => current?.room?.resize?.());
  });

  sync();
}

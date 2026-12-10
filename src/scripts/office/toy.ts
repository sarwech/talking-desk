/**
 * A toy opened in place: its own page (/fun/<slug>/?embed) in a frame that
 * fills the window. Embedded, the page drops its top bar and its background
 * (public/theme.js, global.css), so the blurred office shows through. Closing
 * removes the frame, which stops whatever it was playing.
 */
import type { Room, RoomContext } from './rooms';

export function toyRoom(dialog: HTMLDialogElement): Room {
  const host = dialog.querySelector<HTMLElement>('[data-room-panel="toy"]')!;
  let frame: HTMLIFrameElement | undefined;

  return {
    open(ctx: RoomContext) {
      const src = ctx.root.querySelector<HTMLElement>(`[data-room-id="${ctx.id}"]`)?.dataset.roomSrc;
      if (!src) throw new Error(`no page for ${ctx.id}`);
      const el = document.createElement('iframe');
      frame = el;
      el.className = 'room-frame';
      el.title = dialog.getAttribute('aria-label') ?? '';
      // The loop station records from the microphone; both toys play sound.
      el.allow = 'microphone; autoplay';
      el.addEventListener('load', () => {
        if (frame !== el) return;
        host.dataset.loaded = '';
        // Keys should play at once (the loop station listens on its whole page): move focus into the
        // toy, unless the visitor has already moved it somewhere else.
        const active = document.activeElement;
        if (active && active !== document.body && !active.matches('[data-room-close]') && active !== dialog) return;
        el.contentWindow?.focus();
      });
      delete host.dataset.loaded;
      el.src = src;
      // A fresh frame each time: a new frame's first page adds nothing to the Back button's history.
      host.replaceChildren(el);
    },
    close() {
      frame = undefined;
      host.replaceChildren();
      delete host.dataset.loaded;
    },
  };
}

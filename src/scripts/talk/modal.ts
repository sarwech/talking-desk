/**
 * The card a visitor gets when the day's prompts are used: a line, and how to
 * reach the real person. It lies over the dimmed photograph and his frozen
 * face. A native <dialog>: the page behind is inert, Escape closes it, and
 * focus goes back to the page.
 */

/** `time`: a time limit ran out (TALK_SECONDS, when one is set). `used`: the prompts did, now or earlier today. */
/** `asked`: every question offered has been asked (answers made ahead of time). */
export type OutroVariant = 'time' | 'used' | 'asked';

export class OutroModal {
  private readonly title: HTMLElement | null;
  private open_: Promise<void> | undefined;

  constructor(private readonly dialog: HTMLDialogElement) {
    this.title = dialog.querySelector<HTMLElement>('[data-talk-modal-title]');
    dialog.querySelector('[data-talk-modal-close]')?.addEventListener('click', () => dialog.close());
    // A click on the backdrop lands on the dialog itself; the card fills the rest.
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close();
    });
  }

  get isOpen(): boolean {
    return this.dialog.open;
  }

  /** Opens the card; resolves once it's closed. `returnFocus` picks where focus goes afterwards. */
  open(variant: OutroVariant, returnFocus?: () => HTMLElement | null | undefined): Promise<void> {
    if (this.open_) return this.open_;
    const dialog = this.dialog;
    const previous = document.activeElement as HTMLElement | null;
    dialog.dataset.variant = variant;

    this.open_ = new Promise<void>((resolve) => {
      const onClose = () => {
        dialog.removeEventListener('close', onClose);
        document.documentElement.classList.remove('outro-open');
        this.open_ = undefined;
        const target = returnFocus?.() ?? previous;
        if (target?.isConnected) target.focus({ preventScroll: true });
        resolve();
      };
      dialog.addEventListener('close', onClose);
    });

    document.documentElement.classList.add('outro-open');
    dialog.showModal();
    // The title first, so screen readers start at the top; Tab then reaches the links.
    this.title?.focus({ preventScroll: true });
    return this.open_;
  }

  close(): void {
    if (this.dialog.open) this.dialog.close();
  }
}

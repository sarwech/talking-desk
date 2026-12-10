/**
 * Shared contract between the speech sessions (voice.ts, text.ts), the widget
 * and the avatar. Browser-only; nothing here touches the network.
 */

export type TalkStatus = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'ended' | 'error';

export type TalkEvent =
  | { type: 'status'; status: TalkStatus; detail?: string }
  | { type: 'caption'; who: 'ai' | 'user'; text: string }
  // atMs = performance.now() when this chunk starts being heard
  | { type: 'alignment'; chars: string[]; startsMs: number[]; durationsMs: number[]; atMs: number }
  /**
   * A conversation with a video face: a sentence's clip starts being seen at `atMs` (performance.now()),
   * with its audio. `url` is a blob: URL the session revokes once the clip has played.
   */
  | { type: 'clip'; url: string; atMs: number; seconds: number }
  | { type: 'interrupted' }
  /** `spent`: the visitor's last prompt has been answered. `remote`: the server turned one down, with none left. */
  | { type: 'ended'; reason: EndReason };

export type EndReason = 'time' | 'user' | 'error' | 'remote' | 'spent';

export interface SpeechSession {
  start(): Promise<void>;
  end(): Promise<void>;
  /** A typed question. In voice mode it takes the turn from the microphone. */
  sendText(text: string): void;
  /** 0..1 output loudness right now (for jaw/orb). */
  getLevel(): number;
  /** Output volume. */
  setMuted(muted: boolean): void;
  on(listener: (e: TalkEvent) => void): () => void;
}

/**
 * Minimal listener set for implementing `SpeechSession.on`. A throwing
 * listener is logged and skipped so it can't break the others.
 */
export function createEmitter<E>() {
  const listeners = new Set<(e: E) => void>();
  return {
    on(listener: (e: E) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(e: E): void {
      for (const listener of [...listeners]) {
        try {
          listener(e);
        } catch (err) {
          console.error(err);
        }
      }
    },
    clear(): void {
      listeners.clear();
    },
  };
}

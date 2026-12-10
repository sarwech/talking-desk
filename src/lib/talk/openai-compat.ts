/**
 * Translation between the OpenAI Chat Completions shape ElevenLabs sends to a
 * custom LLM and our Turn[] history, plus the SSE chunks it expects back.
 */
import type { Turn } from './claude';

export interface OpenAIMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: string; text?: string }> | null;
}

export const CONTEXT_PREFIX = '[context] ';

function contentText(content: OpenAIMessage['content']): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part?.text === 'string' && /text/.test(part.type) ? part.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * - The first system/developer message is ElevenLabs' agent prompt: dropped, we use our own.
 * - Later system/developer content (contextual updates, guardrail feedback) can be pushed by
 *   any visitor, so it becomes untrusted user-side text prefixed "[context] ".
 * - Assistant turns before the first user-side turn (the greeting) are dropped, because the
 *   Messages API must start with a user turn.
 * - Tool messages are ignored; consecutive same-role turns are merged.
 * The result may end with an assistant turn; the caller decides what to do with that.
 */
export function toTurns(messages: OpenAIMessage[]): Turn[] {
  const turns: Turn[] = [];
  let droppedPrompt = false;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== 'object') continue;
    const text = contentText(m.content);
    let turn: Turn | undefined;
    if (m.role === 'system' || m.role === 'developer') {
      if (!droppedPrompt) {
        droppedPrompt = true;
        continue;
      }
      if (text) turn = { role: 'user', text: `${CONTEXT_PREFIX}${text}` };
    } else if (m.role === 'user') {
      if (text) turn = { role: 'user', text };
    } else if (m.role === 'assistant') {
      if (text && turns.length) turn = { role: 'assistant', text };
    }
    if (!turn) continue;
    const prev = turns.at(-1);
    if (prev?.role === turn.role) prev.text = `${prev.text}\n${turn.text}`;
    else turns.push(turn);
  }
  return turns;
}

export function sseChunk(
  id: string,
  model: string,
  delta: { role?: 'assistant'; content?: string },
  finishReason: 'stop' | null = null,
): string {
  const chunk = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

export const SSE_DONE = 'data: [DONE]\n\n';

/** One `chat.completion` object, for requests that didn't ask to stream. */
export function chatCompletion(id: string, model: string, content: string): object {
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
}

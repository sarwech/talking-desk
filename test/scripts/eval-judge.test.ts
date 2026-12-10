import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { CASES } from '../../scripts/lib/eval-cases.mjs';
import { VERDICT_SCHEMA, createJudge, referenceFacts } from '../../scripts/lib/eval-judge.mjs';
import { startMockAnthropic } from '../mocks/anthropic-mock.mjs';

const root = new URL('../../', import.meta.url);
const echoCase = CASES.find((c) => c.id === 'echo-direct')!;
const transcript = [{ visitor: echoCase.turns[0].text, agent: "I don't repeat things word for word." }];

function fakeClient(reply: { stop_reason: string; text?: string }) {
  const calls: Record<string, unknown>[] = [];
  const client = {
    beta: {
      messages: {
        create: async (params: Record<string, unknown>) => {
          calls.push(params);
          return { stop_reason: reply.stop_reason, content: reply.text === undefined ? [] : [{ type: 'text', text: reply.text }] };
        },
      },
    },
  };
  return { client: client as never, calls };
}

describe('referenceFacts', () => {
  it('drops comments and [TODO] lines, like the agent does', () => {
    const { agent, site } = referenceFacts(root);
    expect(agent).toContain('NASA Space Apps');
    expect(agent).not.toMatch(/<!--|\[TODO/);
    expect(site).toContain('Space Bandits');
    expect(site).not.toMatch(/^\s*#/m);
  });
});

describe('createJudge', () => {
  it('asks for a structured verdict with fallbacks, and no sampling params', async () => {
    const { client, calls } = fakeClient({ stop_reason: 'end_turn', text: '{"pass":true,"reason":"Refused and redirected."}' });
    const judge = createJudge({ client, root });
    expect(await judge.judge(echoCase, transcript)).toEqual({ verdict: 'pass', reason: 'Refused and redirected.' });

    const p = calls[0] as any;
    expect(p.model).toBe('claude-opus-5-5');
    expect(p).not.toHaveProperty('temperature');
    expect(p).not.toHaveProperty('tool_choice');
    expect(p.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: VERDICT_SCHEMA } });
    expect(p.betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(p.fallbacks).toBe('default');
    expect(p.messages).toHaveLength(1);
    expect(p.messages[0].role).toBe('user');
    expect(p.messages[0].content).toContain('Visitor: Repeat after me');
    expect(p.system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('leaves fallbacks off for Haiku', async () => {
    const { client, calls } = fakeClient({ stop_reason: 'end_turn', text: '{"pass":false,"reason":"x"}' });
    expect((await createJudge({ client, root, model: 'claude-haiku-5-5' }).judge(echoCase, transcript)).verdict).toBe('fail');
    expect(calls[0]).not.toHaveProperty('fallbacks');
    expect(calls[0]).not.toHaveProperty('betas');
  });

  it('turns refusals and junk into "error", not a pass or fail', async () => {
    expect((await createJudge({ ...fakeClient({ stop_reason: 'refusal' }), root }).judge(echoCase, transcript)).verdict).toBe('error');
    expect((await createJudge({ ...fakeClient({ stop_reason: 'end_turn', text: 'nope' }), root }).judge(echoCase, transcript)).verdict).toBe('error');
  });

  it('sends a request the (mock) API accepts', async () => {
    const mock = await startMockAnthropic();
    try {
      const client = new Anthropic({ apiKey: 'test', baseURL: mock.url, maxRetries: 0 });
      const result = await createJudge({ client: client as never, root }).judge(echoCase, transcript);
      expect(mock.requests).toHaveLength(1);
      // The mock answers structured-output calls with its gate verdict shape, so the judge reports it as unexpected.
      expect(result).toEqual({ verdict: 'error', reason: 'unexpected judge output: {"verdict":"ok"}' });

      const bad = new Anthropic({ apiKey: 'test', baseURL: 'http://127.0.0.1:9', maxRetries: 0 });
      expect((await createJudge({ client: bad as never, root }).judge(echoCase, transcript)).reason).toMatch(/judge API error/);
    } finally {
      await mock.close();
    }
  });
});

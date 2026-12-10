import { describe, expect, it } from 'vitest';
import {
  FIRST_MESSAGE,
  SECRET_NAME,
  buildAgentBody,
  customLlmUrl,
  durationMessage,
  maxDurationSeconds,
  readSettings,
  toWire,
} from '../../scripts/lib/agent-config.mjs';
import { main } from '../../scripts/setup-agent.mjs';

const ENV = {
  ELEVENLABS_API_KEY: 'xi-test',
  ELEVENLABS_VOICE_ID: 'voice_123',
  CUSTOM_LLM_SECRET: 'a'.repeat(32),
  PUBLIC_BASE_URL: 'https://sarwech.com/',
};

describe('agent config', () => {
  const wire = toWire(buildAgentBody({ name: 'Test', voiceId: 'voice_123', baseUrl: 'https://sarwech.com', secretId: 'sec_1' })) as any;
  const cc = wire.conversation_config;
  const ps = wire.platform_settings;

  it('points a custom LLM at our server, with no temperature and no hosted backup', () => {
    expect(customLlmUrl('https://sarwech.com/')).toBe('https://sarwech.com/llm/v1');
    expect(cc.agent.prompt).toMatchObject({
      llm: 'custom-llm',
      custom_llm: {
        url: 'https://sarwech.com/llm/v1',
        model_id: 'sarwech-guarded',
        api_key: { secret_id: 'sec_1' },
        request_headers: { 'X-Conversation-Id': { variable_name: 'system__conversation_id' } },
        api_type: 'chat_completions',
      },
      temperature: null,
      max_tokens: 300,
      cascade_timeout_seconds: 8,
      backup_llm_config: { preference: 'disabled' },
    });
  });

  it('sets the greeting, voice, time limit and turn settings', () => {
    expect(cc.agent).toMatchObject({ first_message: FIRST_MESSAGE, language: 'en' });
    expect(cc.agent.max_conversation_duration_message).toMatch(/five minutes/);
    expect(cc.tts).toEqual({ model_id: 'eleven_v4_turbo', voice_id: 'voice_123' });
    expect(cc.conversation.max_duration_seconds).toBe(310); // TALK_SECONDS default + 10 s grace
    expect(cc.conversation.client_events).toEqual(expect.arrayContaining(['audio', 'agent_response', 'user_transcript', 'interruption']));
    expect(cc.turn).toMatchObject({
      silence_end_call_timeout: 25,
      retranscribe_on_turn_timeout: false,
      soft_timeout_config: { timeout_seconds: 2.5, message: 'Hmm, let me think…' },
    });
  });

  it("follows TALK_SECONDS, within ElevenLabs' 60–7200 s", () => {
    const at = (talkSeconds: number) => (toWire(buildAgentBody({ name: 'x', voiceId: 'v', baseUrl: 'https://a.b', secretId: 's', talkSeconds })) as any).conversation_config;
    expect(at(120).conversation.max_duration_seconds).toBe(130);
    expect(at(120).agent.max_conversation_duration_message).toMatch(/^That's our two minutes!/);
    expect(at(60).agent.max_conversation_duration_message).toMatch(/^That's our one minute!/);
    expect(at(90).agent.max_conversation_duration_message).toMatch(/^That's our time!/);
    expect(maxDurationSeconds(20)).toBe(60);
    expect(maxDurationSeconds(7195)).toBe(7200);
    expect(durationMessage(3600)).toMatch(/^That's our time!/);
    expect(readSettings({}).settings.talkSeconds).toBe(300);
    expect(readSettings({ TALK_SECONDS: ' 240 ' }).settings.talkSeconds).toBe(240);
    expect(readSettings({ TALK_SECONDS: 'five' }).problems[0]).toMatch(/TALK_SECONDS must be a number of seconds/);
    expect(readSettings({ TALK_SECONDS: '0' }).problems).toHaveLength(1);
  });

  it('locks the agent down: signed URLs only, no overrides, capped calls', () => {
    expect(ps.auth).toEqual({ enable_auth: true, allowlist: [] });
    const flags = JSON.stringify(ps.overrides).match(/:(true|false)/g)!;
    expect(flags.length).toBeGreaterThan(20);
    expect(flags.every((f) => f === ':false')).toBe(true);
    expect(ps.call_limits).toEqual({ agent_concurrency_limit: 4, daily_limit: 150, bursting_enabled: false });
    expect(ps.queueing_config).toEqual({ enabled: false });
    expect(ps.guardrails).toEqual({ version: '1', focus: { is_enabled: true }, prompt_injection: { is_enabled: true } });
    expect(ps.privacy).toEqual({ record_voice: false, retention_days: 30 });
  });

  it('refuses keys the SDK would silently drop', () => {
    const body = buildAgentBody({ name: 'x', voiceId: 'v', baseUrl: 'https://a.b', secretId: 's' });
    (body.conversationConfig.agent as any).typo = true;
    expect(() => toWire(body)).toThrow(/Unexpected key "typo"/);
  });

  it('validates settings', () => {
    expect(readSettings(ENV)).toMatchObject({ missing: [], problems: [], settings: { baseUrl: 'https://sarwech.com', name: 'Sarwech (portfolio)' } });
    expect(readSettings({}).missing).toEqual(['ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID', 'CUSTOM_LLM_SECRET']);
    expect(readSettings({ PUBLIC_BASE_URL: 'http://localhost:8080' }).problems[0]).toMatch(/https/);
    expect(readSettings({ PUBLIC_BASE_URL: 'https://sarwech.com/llm/v1' }).problems[0]).toMatch(/just the site's origin/);
    expect(readSettings({ CUSTOM_LLM_SECRET: 'short' }).problems[0]).toMatch(/openssl rand/);
  });
});

type Call = { method: string; url: string; body: any };

const ACCESS = { is_creator: true, creator_name: 'S', creator_email: 's@example.com', role: 'admin' };

/** A fake ElevenLabs API for the SDK's `fetch` option. */
function fakeApi(routes: Record<string, (call: Call) => [number, unknown]>) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    const call = { method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const path = new URL(url).pathname;
    const route = routes[`${method} ${path}`];
    const [status, body] = route ? route(call) : [404, { detail: { status: 'not_found', message: `no route ${method} ${path}` } }];
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

function capture() {
  const out: string[] = [];
  return { out, log: (s: string) => out.push(s), text: () => out.join('\n') };
}

describe('setup-agent main()', () => {
  it('--dry-run prints the wire config and makes no requests', async () => {
    const { fetch, calls } = fakeApi({});
    const o = capture();
    expect(await main({ argv: ['--dry-run'], env: {}, fetch, log: o.log, error: o.log })).toBe(0);
    expect(calls).toHaveLength(0);
    const json = JSON.parse(o.out[0]);
    expect(json.conversation_config.tts.voice_id).toBe('<ELEVENLABS_VOICE_ID>');
    expect(o.text()).toMatch(/creating it, or replacing the value it holds/);
    expect(o.text()).toMatch(/ElevenLabs ends calls after 310 s \(TALK_SECONDS=300 \+ 10 s grace\)/);
    expect(o.text()).toMatch(/Still needed for a real run: ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, CUSTOM_LLM_SECRET/);
  });

  it('creates the secret and the agent on a first run', async () => {
    const { fetch, calls } = fakeApi({
      'GET /v1/convai/secrets': () => [200, { secrets: [] }],
      'POST /v1/convai/secrets': () => [200, { type: 'stored', secret_id: 'sec_new', name: SECRET_NAME }],
      'GET /v1/convai/agents': () => [200, { agents: [], has_more: false }],
      'POST /v1/convai/agents/create': () => [200, { agent_id: 'agent_new' }],
    });
    const o = capture();
    const code = await main({ argv: [], env: ENV, fetch, log: o.log, error: o.log });
    expect(code, o.text()).toBe(0);
    const secret = calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1/convai/secrets'))!;
    expect(secret.body).toEqual({ type: 'new', name: SECRET_NAME, value: ENV.CUSTOM_LLM_SECRET });
    const create = calls.find((c) => c.url.endsWith('/agents/create'))!;
    expect(create.body.conversation_config.agent.prompt.custom_llm.api_key).toEqual({ secret_id: 'sec_new' });
    expect(create.body.conversation_config.agent.prompt.temperature).toBeNull();
    expect(o.text()).toMatch(/Created agent "Sarwech \(portfolio\)": agent_new/);
    expect(o.text()).toMatch(/set ELEVENLABS_AGENT_ID=agent_new/);
    expect(o.text()).not.toContain(ENV.CUSTOM_LLM_SECRET);
  });

  it('is idempotent: reuses the secret by name and updates the agent found by name', async () => {
    const { fetch, calls } = fakeApi({
      'GET /v1/convai/secrets': () => [200, { secrets: [{ type: 'stored', secret_id: 'sec_old', name: SECRET_NAME, used_by: { tools: [], agents: [], others: [] } }] }],
      'PATCH /v1/convai/secrets/sec_old': () => [200, { type: 'stored', secret_id: 'sec_old', name: SECRET_NAME }],
      'GET /v1/convai/agents': () => [
        200,
        {
          agents: [
            { agent_id: 'agent_other', name: 'Sarwech (portfolio) copy', voice_id: 'v', tags: [], created_at_unix_secs: 0, updated_at_unix_secs: 0, access_info: ACCESS },
            { agent_id: 'agent_old', name: 'Sarwech (portfolio)', voice_id: 'v', tags: [], created_at_unix_secs: 0, updated_at_unix_secs: 0, access_info: ACCESS },
          ],
          has_more: false,
        },
      ],
      'PATCH /v1/convai/agents/agent_old': () => [200, { agent_id: 'agent_old', name: 'Sarwech (portfolio)', conversation_config: {}, metadata: { created_at_unix_secs: 0, updated_at_unix_secs: 0 } }],
    });
    const o = capture();
    const code = await main({ argv: [], env: ENV, fetch, log: o.log, error: o.log });
    expect(code, o.text()).toBe(0);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /v1/convai/secrets',
      'PATCH /v1/convai/secrets/sec_old',
      'GET /v1/convai/agents',
      'PATCH /v1/convai/agents/agent_old',
    ]);
    expect(calls[1].body).toEqual({ type: 'update', name: SECRET_NAME, value: ENV.CUSTOM_LLM_SECRET });
    expect(calls[3].body.conversation_config.agent.prompt.custom_llm.api_key).toEqual({ secret_id: 'sec_old' });
    expect(o.text()).toMatch(/Updated agent "Sarwech \(portfolio\)": agent_old/);
  });

  it('a re-run with a new CUSTOM_LLM_SECRET overwrites the stored value and points the agent at it', async () => {
    const rotated = 'b'.repeat(40);
    const { fetch, calls } = fakeApi({
      'GET /v1/convai/secrets': () => [200, { secrets: [{ type: 'stored', secret_id: 'sec_old', name: SECRET_NAME, used_by: { tools: [], agents: [], others: [] } }] }],
      // Whatever id the update hands back is the one the agent must use.
      'PATCH /v1/convai/secrets/sec_old': () => [200, { type: 'stored', secret_id: 'sec_rotated', name: SECRET_NAME }],
      'PATCH /v1/convai/agents/agent_given': () => [200, { agent_id: 'agent_given', name: 'x', conversation_config: {}, metadata: { created_at_unix_secs: 0, updated_at_unix_secs: 0 } }],
    });
    const o = capture();
    const env = { ...ENV, CUSTOM_LLM_SECRET: rotated, ELEVENLABS_AGENT_ID: 'agent_given', TALK_SECONDS: '180' };
    expect(await main({ argv: [], env, fetch, log: o.log, error: o.log }), o.text()).toBe(0);
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes('/secrets/'))!;
    expect(patch.body).toEqual({ type: 'update', name: SECRET_NAME, value: rotated });
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/v1/convai/secrets'))).toBe(false);
    const agent = calls.find((c) => c.url.endsWith('/agents/agent_given'))!.body.conversation_config;
    expect(agent.agent.prompt.custom_llm.api_key).toEqual({ secret_id: 'sec_rotated' });
    expect(agent.conversation.max_duration_seconds).toBe(190);
    expect(o.text()).toMatch(/Replaced the value of workspace secret/);
    expect(o.text()).not.toContain(rotated);
    expect(o.text()).not.toContain(ENV.CUSTOM_LLM_SECRET);
  });

  it('updates ELEVENLABS_AGENT_ID directly when given', async () => {
    const { fetch, calls } = fakeApi({
      'GET /v1/convai/secrets': () => [200, { secrets: [] }],
      'POST /v1/convai/secrets': () => [200, { type: 'stored', secret_id: 'sec_1', name: SECRET_NAME }],
      'PATCH /v1/convai/agents/agent_given': () => [200, { agent_id: 'agent_given', name: 'x', conversation_config: {}, metadata: { created_at_unix_secs: 0, updated_at_unix_secs: 0 } }],
    });
    const o = capture();
    expect(await main({ argv: [], env: { ...ENV, ELEVENLABS_AGENT_ID: 'agent_given' }, fetch, log: o.log, error: o.log })).toBe(0);
    expect(calls.some((c) => c.url.includes('/v1/convai/agents?'))).toBe(false);
    expect(o.text()).toMatch(/ELEVENLABS_AGENT_ID is already set/);
  });

  it('explains a key without the Agents permission instead of dumping a stack trace', async () => {
    const { fetch } = fakeApi({
      'GET /v1/convai/secrets': () => [
        401,
        { detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission convai_write to execute this operation.' } },
      ],
    });
    const o = capture();
    expect(await main({ argv: [], env: ENV, fetch, log: o.log, error: o.log })).toBe(1);
    expect(o.text()).toMatch(/missing the ElevenLabs Agents permission \(convai_write\)/);
    expect(o.text()).toMatch(/set "ElevenLabs Agents" to "Write"/);
    expect(o.text()).not.toMatch(/\n\s+at /);
  });

  it('lists validation errors and unknown agent ids plainly', async () => {
    const base = {
      'GET /v1/convai/secrets': (): [number, unknown] => [200, { secrets: [] }],
      'POST /v1/convai/secrets': (): [number, unknown] => [200, { type: 'stored', secret_id: 's', name: SECRET_NAME }],
    };
    const bad = fakeApi({
      ...base,
      'GET /v1/convai/agents': () => [200, { agents: [], has_more: false }],
      'POST /v1/convai/agents/create': () => [422, { detail: [{ loc: ['body', 'conversation_config', 'tts', 'voice_id'], msg: 'Voice not found' }] }],
    });
    const o = capture();
    expect(await main({ argv: [], env: ENV, fetch: bad.fetch, log: o.log, error: o.log })).toBe(1);
    expect(o.text()).toMatch(/rejected the agent config:\n {2}- body\.conversation_config\.tts\.voice_id: Voice not found/);

    const missing = fakeApi(base);
    const o2 = capture();
    expect(await main({ argv: [], env: { ...ENV, ELEVENLABS_AGENT_ID: 'agent_gone' }, fetch: missing.fetch, log: o2.log, error: o2.log })).toBe(1);
    expect(o2.text()).toMatch(/No agent with id agent_gone/);
  });

  it('stops before any request when settings are missing', async () => {
    const { fetch, calls } = fakeApi({});
    const o = capture();
    expect(await main({ argv: [], env: { ELEVENLABS_API_KEY: 'x' }, fetch, log: o.log, error: o.log })).toBe(1);
    expect(calls).toHaveLength(0);
    expect(o.text()).toMatch(/Missing ELEVENLABS_VOICE_ID, CUSTOM_LLM_SECRET/);
  });
});

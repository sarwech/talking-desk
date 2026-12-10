// @ts-check
/**
 * The ElevenLabs voice agent's configuration, built from environment variables.
 *
 * Pure (no network) so `setup-agent.mjs --dry-run` and the tests can print and
 * check exactly what would be sent. Field names are the SDK's camelCase ones;
 * `toWire` turns them into the API's snake_case JSON and fails on any key the
 * SDK doesn't know, because the SDK would otherwise drop it silently.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import * as serializers from '@elevenlabs/elevenlabs-js/serialization/index.js';

/** You, as persona/site.yaml (or PERSONA_DIR) says: name, address, projects. */
const persona = /** @type {any} */ (parse(fs.readFileSync(path.join(process.env.PERSONA_DIR ?? 'persona', 'site.yaml'), 'utf8')));
const NAME = String(persona?.profile?.name ?? 'Me');
const FIRST = NAME.trim().split(/\s+/)[0];
const SLUG = FIRST.toLowerCase().replace(/[^a-z0-9]+/g, '-');

/** @typedef {import('@elevenlabs/elevenlabs-js').ElevenLabs.conversationalAi.BodyCreateAgentV1ConvaiAgentsCreatePost} AgentBody */

export const DEFAULT_AGENT_NAME = `${FIRST} (portfolio)`;
export const DEFAULT_BASE_URL = String(persona?.profile?.url ?? 'https://example.com').replace(/\/$/, '');
/** Workspace secret holding CUSTOM_LLM_SECRET; ElevenLabs sends it as `Authorization: Bearer …`. */
export const SECRET_NAME = `${SLUG}-talk-custom-llm`;
/** Sent as `model` to our /llm route, which ignores it and uses CLAUDE_MODEL. */
export const MODEL_ID = `${SLUG}-guarded`;
export const TTS_MODEL = 'eleven_v4_turbo';
export const CASCADE_TIMEOUT_SECONDS = 8;
/** Same default as the server's TALK_SECONDS. */
export const DEFAULT_TALK_SECONDS = 300;
/** The site ends the call itself at the deadline; ElevenLabs' cut-off is only the backstop. */
export const DURATION_GRACE_SECONDS = 10;
/** ElevenLabs' allowed range for max_duration_seconds. */
const MIN_DURATION_SECONDS = 60;
const MAX_DURATION_SECONDS = 7200;
const MIN_SECRET_LENGTH = 24;

export const FIRST_MESSAGE = `Hey, I'm an AI version of ${FIRST}, speaking in my own voice. Ask me about what I'm working on or my background, or tell me what you're building.`;
export const SOFT_TIMEOUT_MESSAGE = 'Hmm, let me think…';

/** @param {number} talkSeconds */
export function maxDurationSeconds(talkSeconds) {
  return Math.min(MAX_DURATION_SECONDS, Math.max(MIN_DURATION_SECONDS, talkSeconds + DURATION_GRACE_SECONDS));
}

const MINUTES = ['', 'one minute', 'two minutes', 'three minutes', 'four minutes', 'five minutes', 'six minutes',
  'seven minutes', 'eight minutes', 'nine minutes', 'ten minutes'];

/** @param {number} talkSeconds */
export function durationMessage(talkSeconds) {
  const span = talkSeconds % 60 === 0 ? MINUTES[talkSeconds / 60] : undefined;
  return `That's our ${span ?? 'time'}! Nice to meet you. There's more about me on the page.`;
}

/** Shown in the ElevenLabs dashboard. Our server drops this system message and uses its own prompt. */
export const PROMPT_NOTE =
  `Placeholder. This agent's real instructions live on ${FIRST}'s server (POST /llm/v1/chat/completions), ` +
  'which ignores this text. To change what the agent knows or how it talks, edit persona/agent.md and ' +
  'persona/site.yaml and redeploy. Re-run `npm run setup:agent` to reset these settings.';

/** Proper nouns the speech-to-text tends to mishear. */
const ASR_KEYWORDS = [
  FIRST,
  ...[...(persona?.now ?? []), ...(persona?.past ?? []), ...(persona?.side ?? [])].map((/** @type {any} */ i) => String(i.title)).filter((t) => t.split(/\s+/).length <= 5),
].slice(0, 10);

/**
 * @typedef {object} Settings
 * @property {string | undefined} apiKey
 * @property {string | undefined} voiceId
 * @property {string} baseUrl   origin without a trailing slash
 * @property {string | undefined} secret
 * @property {string | undefined} agentId
 * @property {string} name
 * @property {number} talkSeconds  the site's TALK_SECONDS
 */

/**
 * @param {Record<string, string | undefined>} env
 * @returns {{ settings: Settings, missing: string[], problems: string[] }}
 */
export function readSettings(env) {
  /** @param {string} key */
  const get = (key) => env[key]?.trim() || undefined;
  /** @type {string[]} */
  const problems = [];

  let baseUrl = get('PUBLIC_BASE_URL') ?? DEFAULT_BASE_URL;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:') problems.push(`PUBLIC_BASE_URL must start with https:// (ElevenLabs calls it from the internet), got ${baseUrl}`);
    if (url.pathname !== '/' || url.search) problems.push(`PUBLIC_BASE_URL should be just the site's origin, like https://sarwech.com (got ${baseUrl})`);
    baseUrl = url.origin;
  } catch {
    problems.push(`PUBLIC_BASE_URL is not a valid URL: ${baseUrl}`);
  }

  const secret = get('CUSTOM_LLM_SECRET');
  if (secret && secret.length < MIN_SECRET_LENGTH) {
    problems.push(`CUSTOM_LLM_SECRET is only ${secret.length} characters. Use ${MIN_SECRET_LENGTH}+ random ones, e.g. \`openssl rand -hex 32\`.`);
  }

  let talkSeconds = DEFAULT_TALK_SECONDS;
  const rawSeconds = get('TALK_SECONDS');
  if (rawSeconds !== undefined) {
    const n = Math.round(Number(rawSeconds));
    if (Number.isFinite(n) && n >= 1) talkSeconds = n;
    else problems.push(`TALK_SECONDS must be a number of seconds, like 300 (got ${rawSeconds}).`);
  }

  const settings = {
    apiKey: get('ELEVENLABS_API_KEY'),
    voiceId: get('ELEVENLABS_VOICE_ID'),
    baseUrl,
    secret,
    agentId: get('ELEVENLABS_AGENT_ID'),
    name: get('AGENT_NAME') ?? DEFAULT_AGENT_NAME,
    talkSeconds,
  };
  const missing = /** @type {const} */ ([
    ['ELEVENLABS_API_KEY', settings.apiKey],
    ['ELEVENLABS_VOICE_ID', settings.voiceId],
    ['CUSTOM_LLM_SECRET', settings.secret],
  ])
    .filter(([, value]) => !value)
    .map(([key]) => key);
  return { settings, missing, problems };
}

/**
 * `https://example.com` → `https://example.com/llm/v1` (ElevenLabs appends /chat/completions).
 * @param {string} baseUrl
 */
export function customLlmUrl(baseUrl) {
  return `${baseUrl.replace(/\/+$/, '')}/llm/v1`;
}

/**
 * @param {{ name: string, voiceId: string, baseUrl: string, secretId: string, talkSeconds?: number }} input
 * @returns {AgentBody}
 */
export function buildAgentBody({ name, voiceId, baseUrl, secretId, talkSeconds = DEFAULT_TALK_SECONDS }) {
  return {
    name,
    tags: [new URL(DEFAULT_BASE_URL).host, 'talk-to-me'],
    conversationConfig: {
      agent: {
        firstMessage: FIRST_MESSAGE,
        language: 'en',
        // The greeting is the AI disclosure, so it always plays in full.
        disableFirstMessageInterruptions: true,
        maxConversationDurationMessage: durationMessage(talkSeconds),
        prompt: {
          prompt: PROMPT_NOTE,
          llm: 'custom-llm',
          customLlm: {
            url: customLlmUrl(baseUrl),
            modelId: MODEL_ID,
            apiKey: { secretId },
            requestHeaders: { 'X-Conversation-Id': { variableName: 'system__conversation_id' } },
            apiType: 'chat_completions',
          },
          // null leaves `temperature` out of the request entirely; the
          // Anthropic API rejects it. The SDK types say number, the API allows null.
          temperature: /** @type {number} */ (/** @type {unknown} */ (null)),
          maxTokens: 300,
          cascadeTimeoutSeconds: CASCADE_TIMEOUT_SECONDS,
          // Never fall back to an ElevenLabs-hosted model: it would skip our guardrails.
          backupLlmConfig: { preference: 'disabled' },
          ignoreDefaultPersonality: true,
          toolIds: [],
        },
      },
      asr: { keywords: ASR_KEYWORDS },
      tts: { modelId: TTS_MODEL, voiceId },
      turn: {
        silenceEndCallTimeout: 25,
        // true would switch off the cheaper billing for silent periods.
        retranscribeOnTurnTimeout: false,
        softTimeoutConfig: {
          timeoutSeconds: 2.5,
          message: SOFT_TIMEOUT_MESSAGE,
          useLlmGeneratedMessage: false, // that would run an ElevenLabs-hosted model
          maxSoftTimeoutsPerGeneration: 1,
          disableUntilFirstUserMessage: true,
        },
      },
      conversation: {
        maxDurationSeconds: maxDurationSeconds(talkSeconds),
        clientEvents: [
          'conversation_initiation_metadata',
          'ping',
          'audio', // carries the per-character alignment used for lip-sync
          'interruption',
          'user_transcript',
          'agent_response',
          'agent_response_correction',
          'client_error',
          'guardrail_triggered',
        ],
      },
    },
    platformSettings: {
      // Conversations need a signed URL from our server. No allowlist: "Do not
      // configure signed URLs and allowlists together on the same agent."
      // (elevenlabs.io/docs/eleven-agents/customization/authentication)
      auth: { enableAuth: true, allowlist: [] },
      overrides: {
        conversationConfigOverride: {
          asr: { keywords: false },
          turn: { softTimeoutConfig: { message: false, additionalSoftTimeoutMessages: false }, noisyEnvironmentMessage: false },
          tts: {
            modelId: false,
            voiceId: false,
            supportedVoices: false,
            stability: false,
            speed: false,
            similarityBoost: false,
            pronunciationDictionaryLocators: false,
          },
          conversation: { textOnly: false, maxDurationSeconds: false },
          agent: {
            firstMessage: false,
            language: false,
            maxConversationDurationMessage: false,
            prompt: { prompt: false, llm: false, toolIds: false, toolIdsStrict: false, nativeMcpServerIds: false, knowledgeBase: false },
          },
        },
        customLlmExtraBody: false,
        enableConversationInitiationClientDataFromWebhook: false,
        enableStartingWorkflowNodeIdFromClient: false,
        enableProcedureIdsFromClient: false,
      },
      callLimits: { agentConcurrencyLimit: 4, dailyLimit: 150, burstingEnabled: false },
      // Over the limit, visitors get a quick "busy" instead of hold music.
      queueingConfig: { enabled: false },
      guardrails: { version: '1', focus: { isEnabled: true }, promptInjection: { isEnabled: true } },
      privacy: { recordVoice: false, retentionDays: 30 },
    },
  };
}

/**
 * The request body exactly as the API receives it (snake_case). Throws on keys
 * the SDK doesn't recognise.
 * @param {AgentBody} body
 * @returns {Record<string, unknown>}
 */
export function toWire(body) {
  const wire = serializers.conversationalAi.BodyCreateAgentV1ConvaiAgentsCreatePost.jsonOrThrow(body, { unrecognizedObjectKeys: 'fail' });
  return { ...wire };
}

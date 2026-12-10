#!/usr/bin/env node
// @ts-check
/// <reference types="node" />
/**
 * Creates or updates the ElevenLabs voice agent behind "Talk to me".
 *
 *   npm run setup:agent              create the agent, or update it in place
 *   npm run setup:agent -- --dry-run print the full config, touch nothing
 *
 * Env: ELEVENLABS_API_KEY (needs ElevenLabs Agents: Write), ELEVENLABS_VOICE_ID,
 * CUSTOM_LLM_SECRET, PUBLIC_BASE_URL (default: persona/site.yaml → profile.url), TALK_SECONDS,
 * ELEVENLABS_AGENT_ID (optional: update that agent), AGENT_NAME.
 *
 * Safe to re-run: it reuses the workspace secret by name and overwrites its
 * value with CUSTOM_LLM_SECRET (so rotating the secret is: change it on
 * your host, re-run this), and updates the agent from ELEVENLABS_AGENT_ID or by
 * exact name.
 */
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ElevenLabsClient, ElevenLabsError, ElevenLabsTimeoutError } from '@elevenlabs/elevenlabs-js';
import {
  DURATION_GRACE_SECONDS,
  SECRET_NAME,
  buildAgentBody,
  customLlmUrl,
  maxDurationSeconds,
  readSettings,
  toWire,
} from './lib/agent-config.mjs';

const HELP = `Usage: npm run setup:agent [-- --dry-run]

Creates (or updates) the ElevenLabs voice agent for "Talk to me".

Environment:
  ELEVENLABS_API_KEY    key with "ElevenLabs Agents: Write" permission
  ELEVENLABS_VOICE_ID   your cloned voice's ID
  CUSTOM_LLM_SECRET     same value as on your host (e.g. openssl rand -hex 32)
  PUBLIC_BASE_URL       your live site, default persona/site.yaml → profile.url
  TALK_SECONDS          same as on your host, default 300 (calls get 10 s grace)
  ELEVENLABS_AGENT_ID   optional: update this agent instead of creating one
  AGENT_NAME            optional, default "Sarwech (portfolio)"

Options:
  --dry-run   print the full agent config as JSON and exit (no network)
  --help      show this message`;

/** ElevenLabs permission ids → the names on the API key screen. */
const PERMISSION_LABELS = /** @type {Record<string, string>} */ ({
  convai: 'ElevenLabs Agents',
  text_to_speech: 'Text to Speech',
  voices: 'Voices',
  user: 'User',
  workspace: 'Workspace',
});

/** @param {unknown} body */
function detailOf(body) {
  if (body && typeof body === 'object' && 'detail' in body) return /** @type {any} */ (body).detail;
  return undefined;
}

/**
 * Turns an SDK or network error into a short, actionable message.
 * @param {unknown} err
 * @param {{ agentId?: string }} [context]
 * @returns {string}
 */
export function explainError(err, context = {}) {
  if (err instanceof ElevenLabsTimeoutError) {
    return 'ElevenLabs took too long to answer. Check your connection and try again.';
  }
  if (!(err instanceof ElevenLabsError)) {
    return `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
  }
  const detail = detailOf(err.body);
  const status = typeof detail?.status === 'string' ? detail.status : '';
  const text = typeof detail?.message === 'string' ? detail.message : '';
  const ref = err.requestId ? ` (request id ${err.requestId})` : '';

  if (status === 'missing_permissions' || /missing the permission/i.test(text)) {
    const permission = text.match(/permission\s+([a-z_]+)/i)?.[1] ?? 'convai_write';
    const area = PERMISSION_LABELS[permission.replace(/_(read|write)$/, '')] ?? permission;
    const level = permission.endsWith('_read') ? 'Read' : 'Write';
    return [
      `Your API key is missing the ${area} permission (${permission}), which this script needs to set up the agent.`,
      `Fix: ElevenLabs → Developers → API Keys → edit the key (or create a new one) and set "${area}" to "${level}".`,
      'Keep "Text to Speech" and "Voices: Read" on too, then run this again.',
    ].join('\n');
  }
  if (err.statusCode === 401) {
    return `ElevenLabs rejected ELEVENLABS_API_KEY${text ? `: ${text}` : ''}. Check you copied the whole key.${ref}`;
  }
  if (err.statusCode === 404 && context.agentId) {
    return `No agent with id ${context.agentId} in this workspace. Fix ELEVENLABS_AGENT_ID, or remove it to create a new agent.${ref}`;
  }
  if (err.statusCode === 422 && Array.isArray(detail)) {
    const lines = detail.map((d) => `  - ${(d.loc ?? []).join('.')}: ${d.msg}`);
    return [`ElevenLabs rejected the agent config${ref}:`, ...lines].join('\n');
  }
  if (err.statusCode === 429) {
    return `ElevenLabs is rate-limiting this key. Wait a minute and try again.${ref}`;
  }
  const summary = text || (typeof err.body === 'string' ? err.body : JSON.stringify(err.body ?? err.message));
  return `ElevenLabs returned ${err.statusCode ?? 'an error'}: ${summary}${ref}`;
}

/** @param {number} talkSeconds */
function durationNote(talkSeconds) {
  const seconds = maxDurationSeconds(talkSeconds);
  const capped = seconds !== talkSeconds + DURATION_GRACE_SECONDS ? ", kept within ElevenLabs' 60–7200 s" : '';
  return `ElevenLabs ends calls after ${seconds} s (TALK_SECONDS=${talkSeconds} + ${DURATION_GRACE_SECONDS} s grace${capped}).`;
}

/**
 * Finds the workspace secret by name and overwrites its value (PATCH
 * /v1/convai/secrets/{id}), or creates it. The agent is then pointed at the
 * returned id, so it always uses the value just written.
 * @param {ElevenLabsClient} client
 * @param {string} name
 * @param {string} value
 * @returns {Promise<{ secretId: string, created: boolean }>}
 */
async function upsertSecret(client, name, value) {
  const { secrets } = await client.conversationalAi.secrets.list({ search: name });
  const existing = secrets.find((s) => s.name === name);
  if (existing) {
    const { secretId } = await client.conversationalAi.secrets.update(existing.secretId, { name, value });
    return { secretId: secretId || existing.secretId, created: false };
  }
  const { secretId } = await client.conversationalAi.secrets.create({ name, value });
  return { secretId, created: true };
}

/**
 * @param {ElevenLabsClient} client
 * @param {string} name
 * @returns {Promise<string | undefined>}
 */
async function findAgentByName(client, name) {
  const { agents } = await client.conversationalAi.agents.list({ search: name, pageSize: 100 });
  const matches = agents.filter((a) => a.name === name && !a.archived);
  if (matches.length > 1) {
    throw new Error(
      `Found ${matches.length} agents named "${name}" (${matches.map((a) => a.agentId).join(', ')}). ` +
        'Set ELEVENLABS_AGENT_ID to the one to update.',
    );
  }
  return matches[0]?.agentId;
}

/**
 * @param {object} deps
 * @param {string[]} deps.argv
 * @param {Record<string, string | undefined>} deps.env
 * @param {typeof fetch} [deps.fetch]  for tests
 * @param {(line: string) => void} [deps.log]
 * @param {(line: string) => void} [deps.error]
 * @returns {Promise<number>} exit code
 */
export async function main({ argv, env, fetch, log = console.log, error = console.error }) {
  /** @type {ReturnType<typeof parseArgs>} */
  let args;
  try {
    args = parseArgs({ args: argv, options: { 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  } catch (e) {
    error(`${e instanceof Error ? e.message : e}\n\n${HELP}`);
    return 2;
  }
  if (args.values.help) {
    log(HELP);
    return 0;
  }

  const { settings, missing, problems } = readSettings(env);
  for (const p of problems) error(`✗ ${p}`);
  if (problems.length) return 1;

  if (args.values['dry-run']) {
    const body = buildAgentBody({
      name: settings.name,
      voiceId: settings.voiceId ?? '<ELEVENLABS_VOICE_ID>',
      baseUrl: settings.baseUrl,
      secretId: `<id of workspace secret "${SECRET_NAME}">`,
      talkSeconds: settings.talkSeconds,
    });
    log(JSON.stringify(toWire(body), null, 2));
    const target = settings.agentId ? `update agent ${settings.agentId}` : `create agent "${settings.name}" (or update the one with that name)`;
    error(
      `\nDry run: nothing was sent. A real run would write CUSTOM_LLM_SECRET to workspace secret "${SECRET_NAME}" ` +
        `(creating it, or replacing the value it holds), then ${target}.`,
    );
    error(durationNote(settings.talkSeconds));
    if (missing.length) error(`Still needed for a real run: ${missing.join(', ')}.`);
    return 0;
  }

  if (missing.length) {
    error(`✗ Missing ${missing.join(', ')}. Put them in your shell (or a .env you source) and run again. See README → "Talk to me".`);
    return 1;
  }
  const apiKey = /** @type {string} */ (settings.apiKey);
  const voiceId = /** @type {string} */ (settings.voiceId);
  const secret = /** @type {string} */ (settings.secret);

  const client = new ElevenLabsClient({ apiKey, maxRetries: 1, ...(fetch ? { fetch } : {}) });
  try {
    log(`Custom LLM: ${customLlmUrl(settings.baseUrl)}/chat/completions`);
    const { secretId, created } = await upsertSecret(client, SECRET_NAME, secret);
    log(created ? `Stored CUSTOM_LLM_SECRET as workspace secret "${SECRET_NAME}".` : `Replaced the value of workspace secret "${SECRET_NAME}" with CUSTOM_LLM_SECRET.`);
    log(durationNote(settings.talkSeconds));

    const body = buildAgentBody({ name: settings.name, voiceId, baseUrl: settings.baseUrl, secretId, talkSeconds: settings.talkSeconds });
    toWire(body); // fail here, not halfway through, if a field name is wrong

    let agentId = settings.agentId;
    let action = 'Updated';
    if (!agentId) {
      agentId = await findAgentByName(client, settings.name);
      if (agentId) log(`Found an existing agent named "${settings.name}"; updating it.`);
    }
    if (agentId) {
      await client.conversationalAi.agents.update(agentId, { ...body, versionDescription: 'npm run setup:agent' });
    } else {
      ({ agentId } = await client.conversationalAi.agents.create(body));
      action = 'Created';
    }

    log(`\n✓ ${action} agent "${settings.name}": ${agentId}\n`);
    log('Next steps:');
    if (settings.agentId !== agentId) log(`  1. In your host's environment, set ELEVENLABS_AGENT_ID=${agentId} (the site redeploys).`);
    else log('  1. ELEVENLABS_AGENT_ID is already set; nothing to change on your host.');
    log('  2. Check CUSTOM_LLM_SECRET on your host is the same value you used here.');
    log(`  3. Test the guardrails: npm run eval:guardrails -- --base ${settings.baseUrl} --secret "$CUSTOM_LLM_SECRET"`);
    log('  4. Open the site and press "Talk to me".');
    return 0;
  } catch (e) {
    error(`✗ ${explainError(e, { agentId: settings.agentId })}`);
    if (env.DEBUG) error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main({ argv: process.argv.slice(2), env: process.env });
}

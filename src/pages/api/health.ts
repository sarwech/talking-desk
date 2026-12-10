/**
 * GET /api/health: which parts of "Talk to me" are configured, and whether the
 * journal can save entries. Booleans only, never values. The bare liveness
 * check is /healthz in server.mjs.
 */
import type { APIRoute } from 'astro';
import { json, methodNotAllowed } from '../../lib/talk/http';
import { runtime } from '../../lib/talk/runtime';
import { journalRuntime } from '../../lib/journal/runtime';
import { statsStore } from '../../lib/stats/runtime';

export const prerender = false;

export const GET: APIRoute = async () => {
  const { config: c } = runtime();
  const journal = journalRuntime();
  return json(200, {
    ok: true,
    configured: {
      anthropic: !!c.anthropicApiKey,
      elevenlabs: !!c.elevenLabsApiKey,
      voice: !!c.voiceId,
      session: !!c.sessionSecret,
      // Live answers (TALK_LIVE=on); off, the home page only plays answers made ahead of time.
      live: c.live,
      // Legacy and optional: only the ElevenLabs-agent endpoint and the guardrail eval use these.
      agent: !!c.agentId,
      customLlm: !!c.customLlmSecret,
    },
    journal: {
      // Where the disk is wiped on deploy, the entries only outlive one with a persistent volume at JOURNAL_DIR: `dirSet` says the
      // variable is set (not where it points), `writable` that the folder can be written to.
      writable: await journal.store.writable(),
      dirSet: journal.config.dirSet,
      admin: !!journal.config.adminToken,
      moderation: journal.config.moderation,
    },
    // Visits are counted (src/lib/stats): there is a folder for them (STATS_DIR, or inside JOURNAL_DIR).
    stats: { on: statsStore().enabled },
  });
};

export const HEAD: APIRoute = (context) => GET(context);

export const ALL: APIRoute = () => methodNotAllowed(['GET', 'HEAD']);

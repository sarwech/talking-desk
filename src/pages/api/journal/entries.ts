/**
 * GET /api/journal/entries/: published journal entries, newest first
 *   (?limit=, ?before=<next>, ?check=<id,id> for a visitor's own entries).
 * POST /api/journal/entries/ {name?, from?, message?, ink?}: begin a note (words,
 *   a drawing, or both).
 * PUT /api/journal/entries/ {id, key, name?, from?, message?, ink?}: the same note
 *   as it is now (it saves itself as it is written). See src/lib/journal/handlers.ts.
 */
import type { APIRoute } from 'astro';
import { methodNotAllowed, socketAddress } from '../../../lib/talk/http';
import { createEntry, listEntries, updateEntry } from '../../../lib/journal/handlers';
import { journalRuntime } from '../../../lib/journal/runtime';

export const prerender = false;

export const GET: APIRoute = ({ request }) => listEntries(request, journalRuntime());

export const HEAD: APIRoute = (context) => GET(context);

export const POST: APIRoute = (context) => createEntry(context.request, journalRuntime(), socketAddress(context));

export const PUT: APIRoute = (context) => updateEntry(context.request, journalRuntime(), socketAddress(context));

export const ALL: APIRoute = () => methodNotAllowed(['GET', 'HEAD', 'POST', 'PUT']);

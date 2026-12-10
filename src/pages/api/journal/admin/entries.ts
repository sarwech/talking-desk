/**
 * The journal's moderation queue, for the owner (/fun/journal/admin/).
 * Both need `Authorization: Bearer <JOURNAL_ADMIN_TOKEN>`; 503 without one set.
 *   GET  → {pending, published}
 *   POST {id, action: approve | reject | delete}
 */
import type { APIRoute } from 'astro';
import { methodNotAllowed } from '../../../../lib/talk/http';
import { adminAction, adminList } from '../../../../lib/journal/handlers';
import { journalRuntime } from '../../../../lib/journal/runtime';

export const prerender = false;

export const GET: APIRoute = ({ request }) => adminList(request, journalRuntime());

export const POST: APIRoute = ({ request }) => adminAction(request, journalRuntime());

export const ALL: APIRoute = () => methodNotAllowed(['GET', 'POST']);

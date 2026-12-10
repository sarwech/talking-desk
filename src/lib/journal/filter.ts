/**
 * The deterministic half of journal moderation: cleans what a visitor typed
 * and turns down links, contact details and slurs before anything is stored.
 * Nothing here is clever on purpose; Claude (auto mode) and the owner (the
 * queue) do the judging. A drawing is only checked for its shape (shape.ts):
 * what it shows is for the owner alone to judge (moderate.ts).
 *
 * Words written on the page in the book come as blocks, each where it was
 * written (shape.ts). Their words, read down the page, are the note's message:
 * that is what is filtered, judged and shown wherever there is no page, so
 * a note is checked the same however it was written.
 */

import { blocksText, checkBlocks, checkInk, LIMITS, type Block, type Ink, type InkProblem } from './shape';

export { LIMITS };

export interface EntryInput {
  /** Signed under the note: from the days when a note was a line, a name and a place. Empty for a note written on the page. */
  name: string;
  from: string;
  /** Its words: for a note written on the page, its blocks' words, read down the page. May be empty when there is a drawing. */
  message: string;
  /** Where on the page its words were written, if they were (shape.ts). Never an empty list. */
  blocks?: Block[];
  /** What was drawn by hand, if anything (shape.ts). Never an empty list. */
  ink?: Ink;
}

export type RejectReason = 'empty' | 'too_long' | 'link' | 'contact' | 'language' | 'bad_blocks' | InkProblem;

export type CheckResult = { ok: true; entry: EntryInput } | { ok: false; reason: RejectReason; field: keyof EntryInput };

// Control characters (newlines are handled separately), zero-width and bidi overrides.
const INVISIBLE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F­​-‏‪-‮⁠-⁩﻿￹-￻]/g;

/** Length in characters as a person counts them (code points, not UTF-16 units). */
export const chars = (s: string) => [...s].length;

/** One line: no control characters, single spaces, trimmed. */
export function cleanLine(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFC').replace(/\r\n?|\n/g, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
}

/** Lines of words, each like a line, with no run of blank lines and none at either end. */
function cleanLines(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const lines = raw
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim());
  const kept: string[] = [];
  for (const l of lines) if (l || (kept.length && kept.at(-1))) kept.push(l);
  while (kept.length && !kept.at(-1)) kept.pop();
  return kept;
}

/** A message: like a line, but up to LIMITS.lines short lines survive (anything past them is folded into the last). */
export function cleanMessage(raw: unknown): string {
  const kept = cleanLines(raw);
  if (kept.length > LIMITS.lines) kept.splice(LIMITS.lines - 1, Infinity, kept.slice(LIMITS.lines - 1).filter(Boolean).join(' '));
  return kept.join('\n');
}

/** One block's words: cleaned as a message is, but never folded. A note's blocks are held to a message's limits all together (`checkEntry`). */
export const cleanBlock = (raw: unknown): string => cleanLines(raw).join('\n');

// ── Links and contact details ────────────────────────────────────────────────

const TLDS =
  'com|net|org|io|ai|co|dev|app|xyz|me|ly|gg|tv|info|biz|online|site|shop|store|link|click|top|ru|cn|uk|us|de|fr|nl|in|tk|ml|ga|cf|gq|cc|ws|to|so|sh|is|it|es|eu|ca|au|nz|jp|kr|br|mx|pl|se|no|fi|dk|ch|at|be|cz|pt|gr|tr|ua|vn|id|ph|sg|hk|tw|za|ng|ke|bit|lol|fun|live|news|blog|club|vip|pro|work|tech|space|website|page|art|one|win|bet|casino|porn|sex|xxx|onion';
const LINK_PATTERNS = [
  /\b(?:https?|ftp):\/\//i,
  /\bwww\s*\.\s*\S/i,
  new RegExp(`\\b[a-z0-9][a-z0-9-]*\\s*(?:\\.|\\(\\s*dot\\s*\\)|\\[\\s*dot\\s*\\]|\\s+dot\\s+)\\s*(?:${TLDS})\\b`, 'i'),
  /\b(?:t\.me|wa\.me|discord\.gg|bit\.ly)\b/i,
];
const EMAIL_PATTERNS = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/,
  // An address spelled out: "ana (at) gmail.com", "ana [at] gmail dot com".
  /\b[a-z0-9._-]+\s*(?:\(\s*at\s*\)|\[\s*at\s*\])\s*[a-z0-9-]+\s*(?:\(\s*dot\s*\)|\[\s*dot\s*\]|\s+dot\s+|\.)\s*[a-z]{2,}\b/i,
  // A plain " at " only counts with a domain straight after it ("ana at gmail.com", "ana at gmail dot com"):
  // "Learning to code at 41. Your story…" and "I work at a bakery. It's great." are sentences.
  /\b[a-z0-9._-]+\s+at\s+[a-z0-9-]+(?:\s*(?:\(\s*dot\s*\)|\[\s*dot\s*\])\s*|\s+dot\s+|\.)[a-z]{2,}\b/i,
];
// Seven or more digits held together by phone punctuation (years and "3 of 10" stay fine).
const PHONE = /(?:\+|\b)\d(?:[\s().\-/]{0,3}\d){6,}/;
// Social handles to follow ("@someone") count as contact details too.
const HANDLE = /(?:^|[\s(])@[a-z0-9_.]{3,}/i;

export function hasLink(text: string): boolean {
  return LINK_PATTERNS.some((re) => re.test(text));
}

export function hasContact(text: string): boolean {
  return EMAIL_PATTERNS.some((re) => re.test(text)) || PHONE.test(text) || HANDLE.test(text);
}

// ── Slurs and strong profanity ──────────────────────────────────────────────

/**
 * Matched as whole words after folding case, accents and l33t spelling, so
 * Scunthorpe, Essex and "class" are fine. Kept short and blunt: the queue and
 * the classifier catch the rest.
 */
const BLOCKED_WORDS = [
  // Slurs.
  'nigger', 'niggers', 'nigga', 'niggas', 'faggot', 'faggots', 'fag', 'fags', 'dyke', 'dykes', 'tranny', 'trannies',
  'retard', 'retards', 'retarded', 'spic', 'spics', 'chink', 'chinks', 'gook', 'gooks', 'kike', 'kikes', 'wetback',
  'wetbacks', 'paki', 'pakis', 'raghead', 'ragheads', 'towelhead', 'beaner', 'beaners', 'golliwog',
  'sandnigger', 'shemale', 'gypo', 'pikey',
  // Strong profanity.
  'fuck', 'fucks', 'fucking', 'fucked', 'fucker', 'fuckers', 'motherfucker', 'motherfuckers', 'fck', 'fuk', 'fuking',
  'cunt', 'cunts', 'shit', 'shits', 'shitty', 'bullshit', 'bitch', 'bitches', 'whore', 'whores', 'slut', 'sluts',
  'dickhead', 'pussy', 'pussies', 'asshole', 'assholes', 'arsehole', 'bastard', 'bastards', 'wanker', 'wankers',
  'twat', 'twats', 'rape', 'raped', 'rapist', 'kys',
];
const BLOCKED = new Set(BLOCKED_WORDS);
// Phrases that only mean one thing.
const BLOCKED_PHRASES = [/\bkill\s+(?:your|ur)\s*self\b/, /\bsieg\s+heil\b/, /\bwhite\s+power\b/, /\bgas\s+the\b/];

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i', '|': 'i' };

/**
 * Lowercase, no accents, letters and single spaces only. Inside a word that
 * has letters, l33t spelling is folded and dots or stars are dropped, so
 * "5h1t" and "f.u.c.k" read as words; punctuation around words is not.
 */
export function fold(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .split(/\s+/)
    .map((token) => {
      const core = token.replace(/^[^a-z0-9@$]+|[^a-z0-9]+$/g, '');
      if (!/[a-z]/.test(core)) return ' ';
      return core
        .replace(/[013457@$!|]/g, (c) => LEET[c] ?? c)
        .replace(/[.\-_*'’]/g, '')
        .replace(/[^a-z]+/g, ' ');
    })
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasBlockedLanguage(text: string): boolean {
  const folded = fold(text);
  if (BLOCKED_PHRASES.some((re) => re.test(folded))) return true;
  const words = folded.split(' ');
  if (words.some((w) => BLOCKED.has(w) || BLOCKED.has(w.replace(/(.)\1+/g, '$1')))) return true;
  // "f u c k": letters spelled out one at a time.
  const spaced = folded.replace(/\b([a-z]) (?=[a-z]\b)/g, '$1');
  return spaced !== folded && spaced.split(' ').some((w) => w.length > 2 && BLOCKED.has(w));
}

// ── The whole check ─────────────────────────────────────────────────────────

/**
 * Cleans a raw entry and returns it, or the first reason to turn it down. A note needs words or a
 * drawing. Words written on the page (`blocks`) are its words: a `message` sent beside them is not
 * used. A block with no words left once cleaned is no block.
 */
export function checkEntry(raw: { name?: unknown; from?: unknown; message?: unknown; blocks?: unknown; ink?: unknown }): CheckResult {
  const placed = checkBlocks(raw.blocks);
  if (!placed.ok) return { ok: false, reason: placed.reason, field: 'blocks' };
  const blocks = placed.blocks.map((b) => ({ ...b, text: cleanBlock(b.text) })).filter((b) => b.text);
  const written = placed.blocks.length > 0;
  const entry: EntryInput = { name: cleanLine(raw.name), from: cleanLine(raw.from), message: written ? blocksText(blocks) : cleanMessage(raw.message) };
  if (blocks.length) entry.blocks = blocks;
  const drawn = checkInk(raw.ink);
  if (!drawn.ok) return { ok: false, reason: drawn.reason, field: 'ink' };
  if (drawn.ink.length) entry.ink = drawn.ink;
  if (!entry.message && !entry.ink) return { ok: false, reason: 'empty', field: 'message' };
  for (const field of ['name', 'from', 'message'] as const) {
    if (chars(entry[field]) > LIMITS[field]) return { ok: false, reason: 'too_long', field };
  }
  // A message's lines past the limit are folded into its last; blocks are where they were written, so too many lines is too much.
  if (written && entry.message.split('\n').length > LIMITS.lines) return { ok: false, reason: 'too_long', field: 'blocks' };
  for (const field of ['message', 'name', 'from'] as const) {
    const text = entry[field];
    if (!text) continue;
    if (hasLink(text)) return { ok: false, reason: 'link', field };
    if (hasContact(text)) return { ok: false, reason: 'contact', field };
    if (hasBlockedLanguage(text)) return { ok: false, reason: 'language', field };
  }
  return { ok: true, entry };
}

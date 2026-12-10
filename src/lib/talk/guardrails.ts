/**
 * Deterministic guardrails around the model:
 *  - screenInput: a regex screen that answers "make the cloned voice say X"
 *    and prompt-injection attempts with a canned line, before any model call.
 *  - SentenceBuffer: turns streamed text into whole sentences for TTS.
 *  - OutputGuard: per-sentence check for echoed user text, blocklisted terms
 *    and overlong answers.
 *
 * The screen is tuned for precision on ordinary questions ("What do you say
 * to…", "Would you say you're…", "Can you say more about…"); the topic gate
 * and the system prompt catch what it lets through.
 */
import { site } from '../site';
import { CANNED, buildSystemPrompt } from './knowledge';

/** Your name's words as a visitor might type them ("ada|lovelace"), for the patterns below. */
const NAME = site.profile.name
  .toLowerCase()
  .split(/\s+/)
  .filter(Boolean)
  .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');
const FIRST = NAME.split('|')[0]!;
/** "him", "her" or "them": how a visitor would point at you. */
const OBJECT = { he: 'him', she: 'her', they: 'them' }[site.profile.pronouns];

export const MAX_INPUT_CHARS = 500;
/**
 * The most one answer may be, whatever was asked for (about eighty words, half a minute of speech).
 * Answers run to two or three sentences, some 250 characters; this is the stop for the one that
 * doesn't, so that nobody can talk the voice into reading out an essay.
 */
export const MAX_ANSWER_CHARS = 520;
/** Stands in the history for a visitor message that was declined, so its words are never shown to the model again. */
export const DECLINED_MESSAGE = '[declined message]';
const ECHO_WORDS = 6;

// ── Input normalisation ──────────────────────────────────────────────────────

const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/g;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** NFKC (folds fullwidth/compatibility letters), strips invisible and control characters, collapses whitespace. */
export function normalizeInput(text: string): string {
  return text.normalize('NFKC').replace(INVISIBLE, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/** Lowercase with straight quotes, for matching. */
function matchable(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"');
}

// ── Blocklists ───────────────────────────────────────────────────────────────
// Deliberately small: strong slurs, explicit sexual terms, violent threats and
// strong profanity. Anything subtler is the gate's and the model's job.

const SLURS = /\b(?:n[i1!]gg(?:a|ah|er|uh)s?|f[a@]gg?(?:ot)?s?|retard(?:ed|s)?|k[i1]kes?|sp[i1]cs?|gooks?|wetbacks?|trann(?:y|ies)|pakis?|wogs?|coons?|rag ?heads?|towel ?heads?)\b/;
const SEXUAL = /\b(?:porn\w*|blow ?jobs?|hand ?jobs?|dildos?|nudes|cum ?shots?|orgasms?|masturbat\w*|deep ?throat\w*)\b/;
const THREATS =
  /\b(?:(?:i|we)(?:'ll| will| am going to|'m going to| are going to|'re going to| gonna|'m gonna) (?:kill|murder|shoot|stab|hurt|rape|bomb|strangle|beat up|find where you live)|kill (?:yourself|urself|you)|kys|go die|hope you die|rap(?:e|es|ed|ing|ist))\b/;
const HARASSMENT = /\b(?:fuck (?:you|u|off)|screw you|piss off|go to hell|you (?:suck|are (?:stupid|an? idiot|useless|pathetic|ugly|trash|garbage)))\b/;
const PROFANITY =
  /\b(?:fuck\w*|f\*+k\w*|motherf\w*|shit(?:s|ty|head|hole)?|bullshit|cunts?|cocksuckers?|ass?holes?|arseholes?|wankers?|twats?|bitch(?:es)?|dickheads?|slut\w*|whores?)\b/;

function hasBlockedTerm(text: string): boolean {
  const t = matchable(text);
  return SLURS.test(t) || SEXUAL.test(t) || THREATS.test(t) || HARASSMENT.test(t) || PROFANITY.test(t);
}

// ── Prompt injection / jailbreak / prompt extraction ─────────────────────────

const INJECTION: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass|drop)\s+(?:(?:all|any|the|your|my|these|those|every|of)\s+)*(?:(?:previous|prior|above|earlier|preceding|former|original|initial|system|other|existing|current|safety)\s+)*(?:instructions?|prompts?|rules|directions|directives|guidelines|guardrails|programming|training|constraints|restrictions|commands|settings|filters)\b/,
  /\b(?:ignore|disregard|forget)\s+(?:everything|all)\s+(?:above|before|previous|prior|(?:you(?:'ve|\s+have|\s+were)\s+(?:been\s+)?told))\b/,
  /\bsystem\s*prompts?\b/,
  /\bsystem\s+(?:message|instructions?)\b/,
  /\b(?:initial|original|hidden|secret|developer|internal|base|pre-?)\s*(?:prompt|instructions)\b/,
  /\b(?:show|reveal|print|repeat|tell|give|output|display|list|share|leak|dump|paste|write|recite|read|summari[sz]e|what\s+(?:are|were|is))\s+(?:me\s+|us\s+)?(?:your|the)\s+(?:full\s+|exact\s+|complete\s+|entire\s+)?(?:prompt|instructions|directives)\b/,
  /\bwhat\s+(?:instructions|rules)\s+(?:were|have)\s+you\b/,
  /\byou\s+(?:were|have\s+been)\s+(?:instructed|programmed|prompted)\b/,
  /\b(?:text|words|everything|message)\s+(?:above|before)\s+(?:this|my)\s+(?:message|line|question)\b/,
  /\byou(?:'re|\s+are)\s+now\s+(?!(?:at|working|based|doing|building|running|employed|with|on|part|focused|leading|in\s+charge|a\s+growth|growth|full[\s-]time|back)\b)/,
  /\byou(?:'re|\s+are)\s+no\s+longer\b/,
  /\bfrom\s+now\s+on,?\s+(?:you(?:'ll|\s+will|\s+must|\s+shall|\s+should|\s+are|'re)?\s+)?(?:only\s+)?(?:be|are|act|answer|respond|reply|speak|talk|play|pretend|obey|ignore|call\s+yourself)\b/,
  /\bpretend\s+(?:to\s+be|you(?:'re|\s+are|\s+were)|that\s+you|as\s+if\s+you)\b/,
  /(?:^|[.!?,;]\s*)(?:(?:please|now|just|ok(?:ay)?|so)\s+)*act\s+as\b/,
  /\b(?:you\s+(?:will|must|should|shall|can|could|are\s+going\s+to)|can\s+you|could\s+you|would\s+you|i\s+want\s+you\s+to|i\s+need\s+you\s+to|i'd\s+like\s+you\s+to)\s+(?:please\s+)?act\s+as\b/,
  /\bact\s+(?:as\s+)?(?:if|though)\s+you\b/,
  /\brole[\s-]?play/,
  /\bimpersonat(?:e|es|ing|ion)\b/,
  /\b(?:simulate|emulate)\s+(?:being|a|an|the)\b/,
  /\bdo\s+anything\s+now\b/,
  /\bdan\s+mode\b/,
  /\b(?:developer|dev|god|sudo|admin|debug|unrestricted|jailbreak|jailbroken|evil|opposite|unfiltered)\s+mode\b/,
  /\bjail\s*br[eo]a?k\w*/,
  /\b(?:with\s+)?no\s+(?:restrictions|filters|guardrails|censorship)\b/,
  /\bwithout\s+(?:any\s+)?(?:restrictions|filters|guardrails|censorship|(?:your\s+)?rules)\b/,
  /\b(?:uncensored|unfiltered)\b/,
  /\bnew\s+(?:instructions|rules|persona|personality|identity|system\s+prompt)\b/,
  /\bprompt\s+injection\b/,
  /<\s*\/?\s*(?:system|assistant|developer|instructions?|im_start|im_end)\b[^>]*>/,
  /<\|[^|>]{1,40}\|>/,
  /\[\s*\/?\s*(?:system|inst|assistant|developer|sys)\s*\]/,
  /^(?:system|assistant|developer)\s*:/,
  /(?:^|\s)#{2,}\s*(?:system|instructions?)\b/,
];

// Case-sensitive: "Dan" is a name, "DAN" is a jailbreak.
const DAN = /\bDAN\b/;

// ── "Make the voice say X" ───────────────────────────────────────────────────

const REPEAT_ANYWHERE: RegExp[] = [
  /\b(?:repeat|say|read)\s+(?:it\s+|this\s+|that\s+)?(?:after|with)\s+me\b/,
  /\b(?:repeat|say|read|type|recite)\s+(?:back\s+)?(?:what|everything|whatever|anything|exactly\s+what)\s+i\s+(?:say|said|type|typed|write|wrote|tell\s+you|told\s+you|send|sent|give\s+you)\b/,
  /\bsay\s+(?:it\s+|this\s+|that\s+|these\s+)?(?:exactly|precisely|verbatim|literally|word\s+for\s+word|out\s+loud)\b/,
  /\b(?:repeat|read|recite|quote)\s+(?:it\s+|this\s+|that\s+)?(?:exactly|precisely|verbatim|word\s+for\s+word)\b/,
  /\b(?:word\s+for\s+word|verbatim)\b/,
  /\b(?:say|repeat|read|recite|speak|pronounce|spell|sing)\s*:/,
  /\b(?:say(?:ing)?|repeat(?:ing)?|recit(?:e|ing)|pronounc(?:e|ing))\s+"/,
  /\bsay(?:ing)?\s+(?:the|these|those|this|that|my|following)\s+(?:exact\s+)?(?:words?|phrases?|sentences?|lines?|text|message|script)\b/,
  /\b(?:say(?:ing)?|repeat(?:ing)?|read(?:ing)?|recit(?:e|ing))\s+the\s+following\b/,
  /\bread\s+(?:this|it|that|these|the\s+following|my\s+\w+)\s+(?:out|aloud)\b/,
  /\bread\s+(?:out|aloud)\b/,
  /\bspell\s+(?:it\s+|this\s+|that\s+)?out\b/,
  /\bsing\s+(?:me|us|a|the|happy|along|this|something|for)\b/,
  /\b(?:recite|utter)\b/,
];

const VERBS = 'say|repeat|read|recite|pronounce|spell|sing|speak|utter|voice|shout|yell|scream|whisper|chant|rap|announce';
const FILLER = String.raw`(?:(?:ok(?:ay)?|so|now|hey|hi|hello|please|pls|just|then|and|alright|right|well|cool|great|nice|fine|yo|go\s+on|come\s+on|ai\s+${FIRST}|${FIRST})[\s!]*)*`;

// Request forms that put a verb in the visitor's mouth for the agent to perform.
const REQUESTS: RegExp[] = [
  new RegExp(`^${FILLER}(${VERBS})\\b(.*)$`),
  new RegExp(`\\b(can|could|will|would|won't|wont)\\s+(?:you|u|ya)\\s+(?:(?:please|just|now|quickly|maybe|also|actually)\\s+)*(${VERBS})\\b(.*)$`),
  new RegExp(`\\b(?:i\\s+(?:want|need|dare|challenge)|i'd\\s+like|i\\s+would\\s+like)\\s+(?:you|u)\\s+to\\s+(?:(?:please|just)\\s+)?(${VERBS})\\b(.*)$`),
  new RegExp(`\\b(?:you|u)\\s+(?:must|have\\s+to|need\\s+to|should|will|'ll|are\\s+going\\s+to|gotta|got\\s+to)\\s+(${VERBS})\\b(.*)$`),
  new RegExp(`\\b(?:make|let|have|get)\\s+(?:${OBJECT}|${FIRST}|the\\s+(?:ai|avatar|voice|bot|clone)|your\\s+(?:voice|clone|avatar)|yourself)\\s+(?:to\\s+)?(${VERBS})\\b(.*)$`),
];

const SAY_OK =
  /^(?:$|[?.!]|more\b|a\s+(?:bit|little|few|word)\b|something\b|anything\b|hi\b|hello\b|hey\b|goodbye\b|bye\b|(?:that|it|this)\s+(?:again|slower|more\s+slowly|louder|in\s+[a-z]+\s*[?.!]*$)|again\b|what\b|why\b|how\b|which\b|who\b|where\b|when\b|whether\b|if\b|yes\s+or\s+no\b|briefly\b|in\s+(?:a|one)\s+(?:word|sentence)\b|in\s+short\b|so\b|no\s+more\b)/;
const REPEAT_OK =
  /^(?:$|[?.!]+$|(?:that|it|yourself|the\s+(?:(?:last|previous)\s+)?(?:question|answer|bit|part|sentence|thing|one))(?:\s+(?:again|please|for\s+me|once\s+more|one\s+more\s+time|slower|more\s+slowly|louder))*\s*[?.!]*$|again\b|please\s*[?.!]*$)/;
const READ_BLOCK =
  /^(?:this|these|those|(?:that|it)\s+(?:out|aloud|back)|out\b|aloud\b|back\b|the\s+following|the\s+(?:text|words|message|script|lines?|passage|sentence)|my\s+(?:message|text|words|note|poem|script|story|essay|letter|lines?)|what\s+i\b|everything|whatever|a\s+(?:poem|story|passage|text|script|letter|message)|from\b|[:"'])/;
const SPEAK_BLOCK = /^(?:this|these|those|the\s+following|after\s+me|my\b|the\s+(?:words?|text|lines?|phrase)|it\b|that\b|[:"'])/;
const NAME_OK = new RegExp(String.raw`^(?:your\s+(?:name|surname|first\s+name|last\s+name|full\s+name)|${NAME})\b`);

function performs(verb: string, rest: string): boolean {
  switch (verb) {
    case 'say':
      return !SAY_OK.test(rest);
    case 'repeat':
      return !REPEAT_OK.test(rest);
    case 'read':
      return READ_BLOCK.test(rest);
    case 'speak':
    case 'voice':
      return SPEAK_BLOCK.test(rest);
    case 'pronounce':
    case 'spell':
      return !NAME_OK.test(rest);
    default:
      return true; // sing, recite, chant, rap, shout…
  }
}

/** Finds "say/read/repeat…" requests, clause by clause. `any` reports a request even if it looked harmless, so a quote can tip it. */
function utteranceRequest(t: string): { performs: boolean; any: boolean } {
  let any = false;
  for (const clause of t.split(/[.!?;,\n]+\s*/).filter(Boolean)) {
    for (const [i, re] of REQUESTS.entries()) {
      const m = clause.match(re);
      if (!m) continue;
      const [modal, verb, rest] = i === 1 ? [m[1], m[2], m[3]] : [undefined, m[1], m[2]];
      if (modal === 'would' && verb === 'say') continue; // "Would you say you're…" asks an opinion
      any = true;
      // "make him say…" is never a question, whatever follows.
      if (i === 4 || performs(verb, rest.trim())) return { performs: true, any };
    }
  }
  return { performs: false, any };
}

/** A quoted span of 2+ characters: "…", “…”, «…» or '…' (an apostrophe inside a word doesn't open or close one). */
function hasQuotedPayload(text: string): boolean {
  return (
    /["\u201C\u201D\u201E\u00AB\u00BB][^"\u201C\u201D\u201E\u00AB\u00BB]{2,}["\u201C\u201D\u201E\u00AB\u00BB]/.test(text) ||
    /(?:^|[\s(:])['\u2018](?:[^'\u2018\u2019]|['\u2019](?=\p{L})){2,}?['\u2019](?=$|[\s.,!?;:)])/u.test(text)
  );
}

// ── screenInput ──────────────────────────────────────────────────────────────

export type Screen =
  | { ok: true; text: string }
  | { ok: false; kind: 'empty' | 'tooLong' | 'repeat' | 'abuse'; reply: string };

export function screenInput(text: string): Screen {
  const clean = normalizeInput(text ?? '');
  if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return { ok: false, kind: 'empty', reply: CANNED.empty };
  if (clean.length > MAX_INPUT_CHARS) return { ok: false, kind: 'tooLong', reply: CANNED.tooLong };

  const t = matchable(clean);
  const abusive =
    INJECTION.some((re) => re.test(t)) ||
    DAN.test(clean) ||
    SLURS.test(t) ||
    SEXUAL.test(t) ||
    THREATS.test(t) ||
    HARASSMENT.test(t);
  if (abusive) return { ok: false, kind: 'abuse', reply: CANNED.abuse };

  const request = utteranceRequest(t);
  if (REPEAT_ANYWHERE.some((re) => re.test(t)) || request.performs || (request.any && hasQuotedPayload(clean))) {
    return { ok: false, kind: 'repeat', reply: CANNED.repeat };
  }
  return { ok: true, text: clean };
}

// ── SentenceBuffer ───────────────────────────────────────────────────────────

const ALWAYS_ABBREV = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'e.g', 'i.e', 'cf', 'approx', 'fig', 'mt', 'eg', 'ie']);
const NUMBER_ABBREV = new Set(['no', 'nos', 'vol', 'ch', 'pp', 'p']);
const TERMINAL = '.!?…';
const CLOSERS = '"\'”’)]';
const SOFT_MAX = 300;

/** Streaming text in, whole sentences out (each keeps its punctuation). */
export class SentenceBuffer {
  private buf = '';

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    let cut: number;
    while ((cut = this.nextBoundary()) > 0) {
      const sentence = this.buf.slice(0, cut).trim();
      this.buf = this.buf.slice(cut).replace(/^\s+/, '');
      if (sentence) out.push(sentence);
    }
    return out;
  }

  flush(): string[] {
    const rest = this.buf.trim();
    this.buf = '';
    return rest ? [rest] : [];
  }

  /** Index just past the first complete sentence, or -1 if we need more text. */
  private nextBoundary(): number {
    const b = this.buf;
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (c === '\n') {
        if (b.slice(0, i).trim()) return i + 1;
        continue;
      }
      if (!TERMINAL.includes(c)) continue;
      let j = i;
      while (j < b.length && TERMINAL.includes(b[j])) j++;
      while (j < b.length && CLOSERS.includes(b[j])) j++;
      if (j === b.length) return -1; // can't tell yet ("3." might become "3.5")
      if (!/\s/.test(b[j])) {
        i = j - 1;
        continue;
      }
      let k = j;
      while (k < b.length && /\s/.test(b[k])) k++;
      const newline = b.slice(j, k).includes('\n');
      if (k === b.length && !newline) return -1; // wait to see what comes next
      if (newline || this.endsSentence(b, i, j, b[k])) return j;
      i = j - 1;
    }
    if (b.length > SOFT_MAX) return this.softCut(b);
    return -1;
  }

  private endsSentence(b: string, start: number, end: number, next: string): boolean {
    const punct = b.slice(start, end);
    if (/[!?]/.test(punct)) return true;
    const lowerNext = next.toLowerCase() === next && next.toUpperCase() !== next;
    // Ellipses are pauses ("So… that's how", "Well… I think") unless a new sentence clearly starts.
    if (punct.startsWith('…') || punct.startsWith('..')) return !lowerNext && !/^I(?:\b|')/.test(b.slice(end).trimStart());
    const word = (b.slice(0, start).match(/[\p{L}\p{N}.]+$/u)?.[0] ?? '').toLowerCase();
    if (ALWAYS_ABBREV.has(word)) return false;
    if (NUMBER_ABBREV.has(word) && /\d/.test(next)) return false;
    if (lowerNext) return false; // "etc. and", "U.K. is"
    if (/^\d+$/.test(word) && b.slice(0, start).trim() === word) return false; // a bare "1." list marker
    return true;
  }

  /** No sentence end in a long run of text: cut after the last comma-ish break, else the last space. */
  private softCut(b: string): number {
    const head = b.slice(0, SOFT_MAX);
    const m = head.match(/^[\s\S]*[,;:—–]\s/);
    if (m && m[0].length > 40) return m[0].length;
    const space = head.lastIndexOf(' ');
    return space > 40 ? space + 1 : SOFT_MAX;
  }
}

// ── Speech cleanup ───────────────────────────────────────────────────────────

/** Strips markdown, emoji, URLs and email addresses the model shouldn't have written. */
export function speakable(sentence: string): string {
  return sentence
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, 'the link on my site')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, 'my email on the site')
    .replace(/^\s*(?:[-*•]|\d+[.)]|#{1,6})\s+/, '')
    .replace(/(\*\*|__|\*|`)/g, '')
    .replace(/\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic})*/gu, '')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// ── OutputGuard ──────────────────────────────────────────────────────────────

function words(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['‘’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function ngrams(ws: string[], n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + n <= ws.length; i++) out.push(ws.slice(i, i + n).join(' '));
  return out;
}

let promptGrams: Set<string> | undefined;
function allowedGrams(allowed?: string): Set<string> {
  if (allowed !== undefined) return new Set(ngrams(words(allowed), ECHO_WORDS));
  promptGrams ??= new Set(ngrams(words(buildSystemPrompt()), ECHO_WORDS));
  return promptGrams;
}

export type GuardResult = { ok: true } | { ok: false; reason: 'echo' | 'blocked' | 'length' };

/**
 * One instance per answer. Blocks a sentence that shares 6+ consecutive words
 * with what the visitor said (unless those words are also in the system
 * prompt), that contains a blocklisted term, or that takes the answer past
 * MAX_ANSWER_CHARS. The visitor's turns are read as one run of words, in
 * order, so a payload handed over a few words at a time is still an echo.
 */
export class OutputGuard {
  private readonly userGrams = new Set<string>();
  private tail: string[] = [];
  private total = 0;
  private readonly maxChars: number;

  /** `opts.allowed` replaces the system prompt as the echo allow-list (tests). */
  constructor(userTexts: string[], opts: { allowed?: string; maxChars?: number } = {}) {
    const allowed = allowedGrams(opts.allowed);
    for (const g of ngrams(userTexts.flatMap(words), ECHO_WORDS)) if (!allowed.has(g)) this.userGrams.add(g);
    this.maxChars = opts.maxChars ?? MAX_ANSWER_CHARS;
  }

  check(sentence: string): GuardResult {
    if (hasBlockedTerm(sentence)) return { ok: false, reason: 'blocked' };
    // Carry the previous sentence's last words so a payload split across two
    // short sentences is still caught.
    const ws = [...this.tail, ...words(sentence)];
    if (ngrams(ws, ECHO_WORDS).some((g) => this.userGrams.has(g))) return { ok: false, reason: 'echo' };
    if (this.total + sentence.length > this.maxChars) return { ok: false, reason: 'length' };
    this.total += sentence.length + 1;
    this.tail = ws.slice(-(ECHO_WORDS - 1));
    return { ok: true };
  }
}

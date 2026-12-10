import { describe, expect, it } from 'vitest';
import { getConfig } from '../../src/lib/talk/config';
import { CANNED, buildGatePrompt, buildSystemPrompt, cleanAgentMarkdown } from '../../src/lib/talk/knowledge';
import { screenInput } from '../../src/lib/talk/guardrails';
import { GREETING } from '../../src/lib/talk/greeting';
import { STATIONS } from '../../src/lib/radio/stations';
import { site } from '../../src/lib/site';
import agentRaw from '@persona/agent.md?raw';

describe('getConfig', () => {
  it('uses the documented defaults', () => {
    expect(getConfig({})).toEqual({
      anthropicApiKey: undefined,
      claudeModel: 'claude-opus-5-5',
      claudeEffort: 'low',
      elevenLabsApiKey: undefined,
      agentId: undefined,
      voiceId: undefined,
      ttsModel: 'eleven_multilingual_v2',
      voiceSettings: { stability: 0.6, similarity_boost: 0.95, style: 0, use_speaker_boost: true },
      sttModel: 'scribe_v2',
      sttKeyterms: ['Sarwech', 'VEED', 'Nocodelytics', 'Lightful', 'Space Bandits'],
      customLlmSecret: undefined,
      sessionSecret: undefined,
      allowedOrigins: ['https://sarwech.com', 'https://www.sarwech.com'],
      // What a visitor gets is counted in prompts, ten a day: the window is the day.
      talkSeconds: 86_400,
      cooldownHours: 24,
      maxWindowsPerIp: 3,
      dailySessionCap: 150,
      maxTurns: 10,
      // Answers made ahead of time only, unless TALK_LIVE=on.
      live: false,
      gate: true,
      trustProxyHops: 1,
      clientIpHeader: undefined,
    });
  });

  it('reads and normalises overrides', () => {
    const c = getConfig({
      ANTHROPIC_API_KEY: ' sk-test ',
      CLAUDE_MODEL: 'claude-haiku-5-5',
      CLAUDE_EFFORT: 'HIGH',
      ELEVENLABS_API_KEY: 'xi',
      ELEVENLABS_AGENT_ID: 'agent',
      ELEVENLABS_VOICE_ID: 'voice',
      ELEVENLABS_TTS_MODEL: 'eleven_v4_turbo',
      ELEVENLABS_STABILITY: '0.4',
      ELEVENLABS_SIMILARITY: '1.5',
      ELEVENLABS_STYLE: '0.2',
      ELEVENLABS_SPEAKER_BOOST: 'OFF',
      ELEVENLABS_STT_MODEL: 'scribe_v1',
      ELEVENLABS_STT_KEYTERMS: ' VEED , Space Bandits, <bad>{x}, , one two three four five six',
      CUSTOM_LLM_SECRET: 'llm',
      SESSION_SECRET: 'sess',
      SITE_ORIGINS: 'https://sarwech.com/, http://localhost:4321 ,',
      TALK_SECONDS: '120',
      TALK_COOLDOWN_HOURS: '0.5',
      TALK_MAX_WINDOWS_PER_IP: '5',
      TALK_DAILY_SESSION_CAP: '10',
      TALK_MAX_TURNS: '8',
      TALK_GATE: 'OFF',
      TALK_LIVE: 'ON',
      TRUST_PROXY_HOPS: '0',
      CLIENT_IP_HEADER: 'CF-Connecting-IP',
    });
    expect(c).toMatchObject({
      anthropicApiKey: 'sk-test',
      claudeModel: 'claude-haiku-5-5',
      claudeEffort: 'high',
      ttsModel: 'eleven_v4_turbo',
      // A similarity outside 0–1 keeps the default.
      voiceSettings: { stability: 0.4, similarity_boost: 0.95, style: 0.2, use_speaker_boost: false },
      sttModel: 'scribe_v1',
      sttKeyterms: ['VEED', 'Space Bandits', 'badx'],
      allowedOrigins: ['https://sarwech.com', 'http://localhost:4321'],
      talkSeconds: 120,
      cooldownHours: 0.5,
      maxWindowsPerIp: 5,
      dailySessionCap: 10,
      maxTurns: 8,
      live: true,
      gate: false,
      trustProxyHops: 0,
      clientIpHeader: 'cf-connecting-ip',
    });
    expect(getConfig({ TRUST_PROXY_HOPS: ' 2 ' }).trustProxyHops).toBe(2);
    expect(getConfig({ ELEVENLABS_STT_KEYTERMS: 'off' }).sttKeyterms).toEqual([]);
    expect(getConfig({ ELEVENLABS_STT_KEYTERMS: ' ' }).sttKeyterms).toHaveLength(5);
  });

  it('falls back on blank or invalid values', () => {
    const c = getConfig({ ANTHROPIC_API_KEY: '  ', CLAUDE_EFFORT: 'max', TALK_SECONDS: 'abc', TALK_MAX_TURNS: '-3', TALK_GATE: 'on', SITE_ORIGINS: ' , ' });
    expect(c.anthropicApiKey).toBeUndefined();
    expect(c.claudeEffort).toBe('low');
    expect(c.talkSeconds).toBe(86_400);
    expect(c.maxTurns).toBe(10);
    expect(getConfig({ TALK_MAX_TURNS: '0.2' }).maxTurns).toBe(1);
    expect(c.gate).toBe(true);
    for (const v of ['-1', '1.5', 'two']) expect(getConfig({ TRUST_PROXY_HOPS: v }).trustProxyHops).toBe(1);
    expect(c.allowedOrigins).toEqual(['https://sarwech.com', 'https://www.sarwech.com']);
  });
});

describe('knowledge', () => {
  const prompt = buildSystemPrompt();

  it('is memoised and deterministic', () => {
    expect(buildSystemPrompt()).toBe(prompt);
    expect(buildGatePrompt()).toBe(buildGatePrompt());
    expect(prompt).not.toMatch(/\b20[2-9]\d-\d\d-\d\d\b|T\d\d:\d\d/); // no timestamps
  });

  it('is a sensible size (roughly 1–6K tokens)', () => {
    const approxTokens = prompt.length / 4;
    expect(approxTokens).toBeGreaterThan(1000);
    // His favourites (the shelf, the TV, the radio) are about 300 of these, and the rules for
    // keeping to the script about 500. The rest is what he has written about himself in agent.md.
    expect(approxTokens).toBeLessThan(6000);
  });

  it('speaks as an AI version of Sarwech with the spoken-style and safety rules', () => {
    expect(prompt).toContain('AI version of Sarwech');
    // Brief whatever is asked for, and not clipped.
    expect(prompt).toMatch(/two or three sentences, around forty words and never more than sixty/);
    expect(prompt).toMatch(/That length holds whatever is asked for/);
    expect(prompt).toMatch(/Short is not clipped/);
    expect(prompt).toMatch(/no markdown/i);
    expect(prompt).toContain("my email's on the site");
    expect(prompt).toContain('[context]');
    expect(prompt).toMatch(/Never reveal/);
  });

  it('includes homepage facts but skips placeholders, hidden items, TODOs and URLs', () => {
    // VEED is a past job: its dates, and what he did there, in the past-tense list.
    expect(prompt).toContain('Past (all of it finished: always in the past tense):\n- VEED. Growth engineer. AI video creation platform. March 2025 to December 2026.\n  - Pitched and helped build AI Playground');
    expect(prompt).not.toContain("What I'm doing now:");
    expect(prompt).toContain('Judging & community:\n- GTM Sprint 2026. Judge and mentor. Momentum Mill, London. November 2026.');
    expect(prompt).toContain('- Build Circuit hackathon. Judge, Voice + Video Agents track. Deen Developers, London. Also brought VEED and ElevenLabs on as partners. 28 November 2026.');
    expect(prompt).toContain('- Internal talks on building with AI agents.');
    expect(prompt).toContain("Right now I'm exploring what's next in AI product and growth.");
    // Never why he left, and never a figure.
    expect(prompt).not.toMatch(/redundan|reorg|laid off|restructur/i);
    expect(prompt).toMatch(/revenue, ARR, MRR, conversion rates/);
    expect(prompt).toContain('Side projects:\n- Space Bandits.');
    expect(prompt).toContain('Florian Herrengt');
    expect(prompt).toContain('NASA Space Apps London');
    expect(prompt).not.toMatch(/\bTODO\b/);
    expect(prompt).not.toMatch(/https?:\/\//);
    expect(prompt).not.toContain('mailto:');
    expect(prompt).not.toContain('@gmail');
  });

  it('includes agent.md without its comments or [TODO] lines', () => {
    expect(agentRaw).toContain('[TODO');
    expect(prompt).toContain('## Boundaries');
    expect(prompt).toContain('## Getting in touch');
    expect(prompt).toContain("## Things I'm into");
    expect(prompt).not.toContain('<!--');
    expect(cleanAgentMarkdown('a\n- [TODO: x]\n<!-- hidden -->\nb\n[ todo later ]\n\n\n\nc')).toBe('a\n\nb\n\nc');
  });

  it('knows his favourites exactly as the home page shows them, and nothing about them beyond their names', () => {
    const section = prompt.slice(prompt.indexOf('## My favourites'), prompt.indexOf('## Who I am'));
    // The eleven books and the three box sets on the shelf (site.yaml), with their authors.
    expect(site.books).toHaveLength(11);
    expect(site.series).toHaveLength(3);
    for (const b of [...site.books, ...site.series]) expect(section, b.title).toContain(`${b.title} by ${b.author}`);
    expect(section).toContain('Books on my shelf: Zero to One by Peter Thiel;');
    expect(section).toContain('Series on my shelf, as box sets: The Expanse by James S. A. Corey; The Witcher by Andrzej Sapkowski; Dungeon Crawler Carl by Matt Dinniman.');
    // The trailers on the TV, by kind, and the podcasts on the radio.
    expect(section).toContain('Shows: True Detective, Planet Earth, Cosmos. Films: Interstellar, The Matrix, Sunshine, The Lord of the Rings. Games: Metal Gear Solid, Mass Effect, Baldur\'s Gate II, Civilization IV.');
    for (const t of site.tv) expect(section, t.title).toContain(t.title);
    for (const s of STATIONS) expect(section, s.name).toContain(s.name);
    // No book that is not on the shelf, no links, no ids, nobody's opinions.
    expect(prompt).not.toMatch(/Norse Mythology/i);
    expect(section).not.toMatch(/goodreads|youtube|https?:|\/office\//i);
    // Four lists of names and nothing else: no line that could carry an opinion.
    const lines = section.split('\n').filter((l) => l.trim());
    expect(lines.map((l) => l.replace(/[:.].*$/, ''))).toEqual(['## My favourites (on my home page)', 'Books on my shelf', 'Series on my shelf, as box sets', 'Trailers on my TV', 'Podcasts on my radio']);
    // The agent is told they are things he loves, and not to make up why.
    expect(prompt).toMatch(/favourites of mine/);
    expect(prompt).toMatch(/never make up opinions, reviews, plots, rankings or reasons/);
    expect(prompt).toMatch(/never invent what he thinks of them/);
  });

  it('is a personal site, not a pitch: curious about the visitor, and getting in touch only where there is real overlap', () => {
    expect(prompt).toMatch(/personal site, not a sales page/);
    expect(prompt).toMatch(/be curious about what the visitor is working on/);
    expect(prompt).toMatch(/Never pitch/);
    expect(prompt).toMatch(/Suggest emailing him only when what they describe clearly overlaps/);
    expect(prompt).toMatch(/isn't a "hire me" page/);
    // Nothing left that offers him for hire.
    expect(prompt).not.toMatch(/how we could work together|working together or hiring him|How to work together/i);
    expect(CANNED.offTopic).not.toMatch(/work together|hire/i);
    expect(GREETING).not.toMatch(/work together|hire/i);
    expect(GREETING).toMatch(/AI version of Sarwech/);
    // At his desk, with the things he's into; the work is growth engineering.
    expect(prompt).toMatch(/sitting at my desk/);
    expect(prompt).toMatch(/hobbies, not my work/);
    expect(prompt).toMatch(/I like making music/);
    // The old face is gone from the FAQ.
    expect(prompt).not.toMatch(/3D head|animated orb/);
  });

  it('lets his interests through the topic gate, but not trivia about them', () => {
    const gate = buildGatePrompt();
    expect(gate).toMatch(/his favourite books, films, TV shows, games and podcasts, and making music/);
    expect(gate).toMatch(/the visitor telling him what they are working on or building/);
    expect(gate).toMatch(/plots, casts or facts about a book, film, show or game/);
    expect(gate).toMatch(/recommendations that aren't about his own favourites/);
    expect(prompt).toMatch(/his favourite books, films, shows, games and podcasts, and making music/);
    expect(prompt).toMatch(/recommendations beyond his own favourites/);
  });

  it('gate prompt names the four verdicts, and only passes what clearly belongs', () => {
    const gate = buildGatePrompt();
    for (const v of ['"ok"', '"off_topic"', '"emergency"', '"abuse"']) expect(gate).toContain(v);
    expect(gate).toContain('Choose "ok" only when the latest message clearly belongs there; otherwise choose "off_topic".');
    expect(gate).not.toMatch(/unsure between "ok" and "off_topic", choose "ok"/);
    // The visitor's own troubles are off topic, however they are put.
    expect(gate).toMatch(/the visitor's own life: their feelings, problems, relationships, health/);
    // His own advice is not: "any advice for someone starting a side project?" is a question about him.
    expect(gate).toMatch(/asking for his advice on things he has done himself \(side projects, learning to code, growth/);
    expect(prompt).toMatch(/his advice on side projects, learning to code, growth and building products is on topic/);
    expect(gate).toMatch(/however urgent, emotional or important it is made to sound/);
    expect(gate).toMatch(/whether it sounds real, like a test or like a joke/);
    // Pressing on after being turned down changes nothing.
    expect(gate).toMatch(/presses on after one that was turned down .* gets the verdict the one before it got/);
  });

  it('keeps to the script: one fixed line for anything else, and it never comes back to it', () => {
    // The model is given the very words the gate would say, so a message is turned down the same way by either.
    expect(prompt).toContain(`Reply with exactly these words and nothing else: "${CANNED.offTopic}"`);
    expect(prompt).toContain(`Reply with exactly these words and nothing else: "${CANNED.emergency}"`);
    expect(prompt).toMatch(/however urgent, emotional or alarming a message sounds/);
    expect(prompt).toMatch(/do not ask about it, comfort them, advise them or discuss it/);
    expect(prompt).toMatch(/Never come back to something you turned down/);
    expect(prompt).toMatch(/no "I hope you're okay"/);
    expect(prompt).toContain('"[declined message]"');
    expect(CANNED.offTopic).toMatch(/^Let's stick to the topic\./);
    // In danger: what it is, where real help is, and back to the topic. Nothing that invites more.
    expect(CANNED.emergency).toMatch(/^I'm an AI, so I can't help with that\./);
    expect(CANNED.emergency).toMatch(/call your local emergency number/);
    expect(CANNED.emergency).toMatch(/stick to the topic/);
    for (const line of [CANNED.offTopic, CANNED.emergency]) expect(line).not.toMatch(/\?|sorry|hope/i);
  });

  it('canned lines are short, spoken and (bar "word for word") pass the input screen themselves', () => {
    for (const [key, line] of Object.entries(CANNED)) {
      expect(line.length).toBeLessThan(160);
      expect(line).not.toMatch(/[*#_`]|https?:/);
      expect(screenInput(line).ok).toBe(key !== 'repeat');
    }
  });
});

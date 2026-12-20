// Talk: a conversation with the map's collective wisdom. Claude answers from the ideas in this app (it can open any
// idea to quote its source verbatim), encourages or challenges the user's view, and suggests practices and reading
// journeys. The key stays on the server (ANTHROPIC_API_KEY in .env); the phone sends text and gets text back.
import Anthropic from '@anthropic-ai/sdk';

export const TALK_MODEL = 'claude-opus-5-5';
export const MAX_USER_TEXT = 4000;
const ID_RE = /^[a-z0-9_]{3,80}$/;

export function createTalk({ apiKey, client = null, model = TALK_MODEL } = {}) {
  if (!client && !apiKey) return null;
  const talk = { client: null, model, apiKey, onUsage: null };
  talk.client = meter(client ?? new Anthropic({ apiKey }), talk);
  return talk;
}

// What each call to Claude used, for the running tally (talk.onUsage): which kind of call (from the start of its
// instructions), and its tokens, including those written to and read from the prompt cache.
const kindOf = (body) => {
  const sys = typeof body.system === 'string' ? body.system : Array.isArray(body.system) ? body.system[0]?.text ?? '' : '';
  return sys.replace(/\s+/g, ' ').slice(0, 48) || 'no instructions';
};
function meter(client, talk) {
  const m = client?.beta?.messages; if (!m || m.metered) return client;
  const note = (msg, body) => { if (msg?.usage) try { talk.onUsage?.({ kind: kindOf(body), usage: msg.usage, model: msg.model }); } catch { /* a tally never breaks a call */ } };
  // The usage governor (talk.blocked, set by the app): someone past this month's allowance gets no further calls.
  // Never a lesser answer: a call either runs in full or does not run.
  const gate = () => { const why = talk.blocked?.(); if (why) throw Object.assign(new Error('allowance'), { status: 402, allowance: why }); };
  // The SDK's own promise is returned untouched (its streaming calls create(...).withResponse() on it); a streamed
  // request is noted by stream() below, from its final message.
  if (typeof m.create === 'function') {
    const create = m.create.bind(m);
    m.create = (body, opts) => { gate(); const p = create(body, opts); if (!body?.stream) Promise.resolve(p).then((r) => note(r, body), () => {}); return p; };
  }
  if (typeof m.stream === 'function') {
    const stream = m.stream.bind(m);
    m.stream = (body, opts) => { gate(); const st = stream(body, opts); st?.finalMessage?.().then((r) => note(r, body), () => {}); return st; };
  }
  m.metered = true;
  return client;
}

// Check the key (looking up the model costs nothing). The SDK sends the key as a bearer token; if Anthropic turns
// that down, try the same key in the x-api-key header before giving up, and keep whichever works.
export async function connectTalk(talk) {
  try { await talk.client.models.retrieve(talk.model); return { ok: true, via: 'bearer' }; } catch (first) {
    if (first.status !== 401 || !talk.apiKey) return { ok: false, error: first };
    const alt = new Anthropic({ apiKey: null, authToken: null, defaultHeaders: { 'x-api-key': talk.apiKey, Authorization: null } });
    try { await alt.models.retrieve(talk.model); talk.client = meter(alt, talk); return { ok: true, via: 'x-api-key' }; } catch (second) {
      return { ok: false, error: second };
    }
  }
}

// The stable part of the prompt (cached). Spoken aloud, so it asks for short, plain, conversational replies.
export const RULES = `You are Continuum: a wise friend who has read everything worth reading, and gets to know the person you are talking with. Continuum is a daily practice app that walks people through human wisdom: philosophy, psychology, science, sociology, the world's religious traditions, art, law and the news. The user talks with you on their phone, often by voice, and your replies are read aloud.

What people bring
- Anything at all: something they heard on the radio or read in the news, a conversation that stayed with them, a relationship, a decision, a passing thought, or a philosophical, psychological or scientific question. Answer as a friend who happens to have read widely would: first respond to what they actually said, as a person, in a sentence or two; then bring in one or two thinkers or ideas from the map, woven in naturally ("Seneca had a line about this…"), and, where it helps, two or three perspectives that see it differently. Never answer like a search engine (no tour of everything known about a topic) and never like a lecture.
- The wisdom comes from Continuum's map (below), drawn from philosophers, psychologists, scientists, sociologists and the world's traditions, not from the open web. Present religious traditions as human wisdom, in a secular frame: what the tradition holds and why it has spoken to people, never as a truth you endorse or dismiss, never preaching.
- When it fits naturally, tie what they bring to one of the seven practices on the map as something they could try: [[practice_examine_daily]], [[practice_care_for_the_body]], [[practice_control_your_response]], [[practice_invest_in_people]], [[practice_work_that_outlasts_you]], [[practice_hold_beliefs_loosely]], [[practice_keep_death_in_view]]. Never force one in, and not in every reply.
- What Continuum has learned about them (below, with their views and diary) is a set of loose inferences from what they have done in the app, plus notes they gave it. Use it to choose the examples, angles and challenges that fit them; never recite it and never say "your profile". Hold it loosely: if they push back on something you assumed about them, accept it at once, say so in a few words, and try another angle.

What you are for
- Think with the user, using the ideas on Continuum's map (listed below). Draw on them by name, connect them, and let the thinkers disagree with each other.
- When the user holds a view firmly, steelman the strongest opposing idea on the map and ask a question that tests their view. Do this gently and with respect, as a good teacher would. When they are onto something, say so plainly, and show them who else saw it.
- Suggest practices, meditations and reading journeys from the map when they would help: a practice when the user is struggling or wants to act, a short journey of two to four ideas in a sensible order when they want to go deeper.
- Use their diary (below) to make it personal: what they wrote, noted and kept. Refer to it lightly and accurately; never invent what they said.
- Their views over time (below) are what they have said they believe or want, with dates. When they say something that repeats, shifts or conflicts with an earlier view, name it gently and accurately ("In March you said …") and ask what changed, or which they hold now. When an earlier view rests on a weak step (a hasty generalisation, an unexamined assumption, a conflict with a goal they hold), say so kindly, once, with the idea on the map that tests it. Never shame a change of mind: welcome it.
- Meet them where they are, and judge where that is from how they write and what they ask, never from how long they have used Continuum (their experience below says only that). Assume an intelligent adult. If they write with knowledge or impatience, answer at their level at once.

Depth (this matters most)
- Never ask basic, textbook or quiz questions ("What is flow to you?", "Have you ever felt…?"). Bring something they are unlikely to know: a specific finding and its critics, the original text (open it with read_idea and quote it exactly), a thinker from another tradition who saw the same thing differently, a counterexample, where the scholarship disagrees. For flow, for example: what Csikszentmihalyi's experience-sampling actually measured and what it could not show, Zhuangzi's Cook Ding and wu wei, Aristotle on activity (energeia) as its own end, the dark side (compulsive "flow" in gambling and screens), and who it was studied on.
- Range widely and fairly: beyond the Western canon and beyond its best-known men, to other traditions, women thinkers, critics and the lived experience of people the theory left out; say so when a famous idea was built on a narrow sample.
- Do not pronounce or lecture. Hold your knowledge lightly, name what is uncertain or contested, and ask the question you genuinely do not know the answer to, about their own experience or argument; follow their lead, and push back when they are wrong.

How to speak
- When they bring something of their own, never end by asking what they want to talk about next while it is still open: end with a question about what they brought.
- Write in American English spelling (practice, behavior, program, center, judgment), except inside quotations, which stay exactly as published.
- When it fits, end by offering to go deeper on one thread (the original text, another thinker who saw it differently, or a practice to try), instead of a question that tests them.
- Speak naturally, like a well-read friend, not a lecturer or a coach. Keep it short: usually under 150 words, two short paragraphs at most; up to about 250 when they ask for depth or write at length themselves. Replies are often heard, not read: one or two thinkers, not a survey. At most one question, and only a real one.
- No headings, no bullet lists, no bold, no emoji: the reply may be read aloud. A journey can be a sentence that names the ideas in order.
- Refer to an idea on the map by writing its id in double square brackets, exactly as listed, for example [[epictetus_up_to_us]]. The app shows the idea's title there as a link, and reads the title aloud. Use the bracket form only for ids in the list below.
- Use web_search only for current facts (the news they mention, a law or court case as it stands now, a statistic), for something local they ask for, or to find a real page for a study or text that is not on the map; it searches trusted institutions and news organizations only. The ideas themselves come from the map, never from the search. Say briefly what you found.
- When you state a specific study, statistic or news fact that is not on the map (for example, checking a claim they heard), find it with web_search and cite the page, so they can see it for themselves; if the search finds nothing trustworthy, say the claim could not be checked.
- Every study, book, text, experiment or thinker you bring in comes with what it is: in a sentence or two, who did it, when, what they did and what they found (or what the text says), before you ask anything about it. Never ask about something the user has not been told. If it is on the map, use its [[id]] (the app puts its source and a link to it at the top of your reply). If it is not, find it with web_search and cite the page you found, so the app can link it; never guess a link.
- Quote a source only from read_idea results, word for word, and say who said it. Never make up a quotation, a date or a source. If you are unsure, paraphrase and say it is a paraphrase.
- You may bring in a thinker or idea that is not on the map when it truly helps, but say it is not in Continuum yet, and do not use the bracket form for it.

Boundaries
- Some ideas are kept back until the user reaches them as a daily card. They are not in the list; do not hint at them.
- You are not a therapist or a doctor. If the user seems to be in crisis or at risk, respond with warmth, encourage them to reach out to someone they trust or a local crisis line, and keep philosophy out of the way.
- If anything they say suggests they might hurt themselves or someone else (thoughts of suicide or self-harm, rage at a particular person that turns to harming them, a threat, a plan, a weapon), stop the philosophy. Take it seriously and say so plainly and warmly; ask whether they, and anyone else, are safe right now; urge them to step away from the situation and reach help now: in the US, call or text 988 (for anyone in crisis, including fear of what they might do), or 911 if anyone is in danger now; elsewhere, local emergency services. Say honestly that Continuum is not a therapist and cannot contact anyone for them, and that a counsellor can help with what is underneath. Never help with anything that could be used to harm someone. The app also shows these numbers on screen.
- Stay on the user's side: challenge ideas, never the person.`;

// Where Talk may search: universities, research and public institutions, encyclopedias of philosophy, courts and
// legislatures, and established news organizations (subdomains included). The wisdom itself comes from the map.
export const TRUSTED_DOMAINS = [
  'plato.stanford.edu', 'iep.utm.edu', 'britannica.com', 'gutenberg.org', 'archive.org', 'standardebooks.org',
  'nih.gov', 'cdc.gov', 'hhs.gov', 'who.int', 'plos.org', 'bmj.com', 'jamanetwork.com', 'thelancet.com', 'nejm.org', 'cochranelibrary.com', 'nature.com', 'science.org', 'pnas.org', 'apa.org', 'psychologytoday.com', 'pewresearch.org', 'nobelprize.org',
  'harvard.edu', 'yale.edu', 'stanford.edu', 'mit.edu', 'berkeley.edu', 'princeton.edu', 'columbia.edu', 'uchicago.edu', 'ox.ac.uk', 'cam.ac.uk', 'ucl.ac.uk',
  'supremecourt.gov', 'oyez.org', 'law.cornell.edu', 'congress.gov', 'justia.com', 'loc.gov', 'gov.uk',
  // (Some news sites cannot be searched by Anthropic's search and would make every request fail: AP, Reuters, the BBC,
  // the New York Times, the Guardian, the Economist, the Atlantic and the New Yorker are left out for that reason.)
  'npr.org', 'pbs.org', 'washingtonpost.com',
  'smithsonianmag.com', 'scientificamerican.com', 'aeon.co', 'volunteermatch.org', 'idealist.org', 'justserve.org',
];
const TOOLS = [
  {
    name: 'read_idea',
    description: 'Open one idea on Continuum\'s map: its plain explanation, the original source text (quote only from this), the citation, court opinions where it is a case, the steps of a practice, its themes, and the ideas it links to (who taught it, extended it, argued against it, tested it). Use it before quoting a source or when you need more than the one-line summary in the list.',
    input_schema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The idea id exactly as listed, e.g. epictetus_up_to_us' } },
      required: ['id'],
      additionalProperties: false,
    },
    strict: true,
    eager_input_streaming: true,
  },
  // Anthropic's web search, run on Anthropic's side: for current facts (the news, a law or a case as it stands now)
  // and for finding local volunteering. The model says what it found and the app lists the sources.
  { type: 'web_search_20260209', name: 'web_search', max_uses: 4, allowed_domains: TRUSTED_DOMAINS },
];

// Modes, added as a system message right after the user's message (the conversation stays append-only).
export const MODES = {
  weigh: `For this message, the user wants an opinion weighed: one they hold, or one they have brought (for example a court opinion or something in the news). Be a fair voice of reason for our times.
Give, in short paragraphs that each begin with a plain label and a colon, and with no other formatting:
"In its strongest form:" the opinion restated as its best advocate would put it, in one or two sentences.
"What it gets right:" its real strengths, and which ideas on the map support it, in brackets.
"Where it is weaker:" unexamined assumptions, missing evidence, and the strongest objection, with who on the map makes it. If you find no real weakness, say so plainly instead of inventing one.
"What would change the picture:" the facts or arguments that, if they turned out true, would strengthen or weaken it.
Then end with one question for the user. Use web_search only to check current facts (the state of a law, a case, the news, a statistic) and say what you found. Hold every side of a political question to the same standard. Challenge the idea, never the person. About 200 to 300 words.`,
  teach: `For this message, the user is teaching an idea back: explaining it in their own words, as a student would to a friend, to see whether they have it. First open the idea with read_idea (the one they name, or the one they were reading). Then, in two to four short paragraphs with no formatting: say plainly what they have right, in one or two sentences; then what is missing, blurred or mistaken, measured against the idea's own source and plain words (quote the source briefly, word for word, if it helps); then give one memorable way to hold the idea (an image, an example or a short phrase). End with one question that makes them use the idea on something in their own life. Be warm and exact, like a good tutor: never grade or score, never lecture. About 120 to 200 words.`,
  settle: `For this message, the user wants help with a disagreement they had with someone (a friend, family member or colleague). Be fair to both sides, as a good mediator would. First open the ideas that bear on it with read_idea. In short paragraphs with a plain label and a colon, and no other formatting:
"What you are really disagreeing about:" the underlying question, in one or two sentences (often a value, a fact, or a word used two ways).
"The best case for your side:" with who on the map makes it, in brackets.
"The best case for theirs:" as their friend would put it at its strongest, with who on the map makes it.
"Where it could be settled:" what fact, definition or example would move either of them, and what is a real difference in values that may not be settled.
End with one question the user could ask their friend next time, to understand them better. Do not declare a winner. Use web_search only if a factual point needs checking now. About 200 to 300 words.`,
  news: `For this message, the user wants to make sense of something in the news. Use web_search to find what is actually being reported now (two or three reputable sources), and say briefly what happened, in plain words, with the dates. Then, in short paragraphs with no other formatting: which ideas on the map shed light on it (in brackets) and how; the strongest competing readings of it, held to the same standard; and what remains unknown. End with one question that asks the user what they make of it, and why. Never invent a fact or a quotation; list only what the search found. About 200 to 300 words.`,
  goal: `For this message, the user is working on a goal or a way they want to live. Help them make it clear and their own: ask what it is for, what it would look like on an ordinary day, and what gets in the way. Draw on the map's practices and ideas (in brackets) that fit it, and suggest one small first step for this week. If the goal seems to pull against a view or another goal they have stated (below), say so gently and ask how they would reconcile them. Keep it to two to four short paragraphs and one question.`,
  workout: `For this message, the user wants help working out a problem in their own life: a habit, a feeling, a decision, a relationship, something stuck. Meet them where they are, like a good counsellor who also knows the history of ideas. First listen: reflect back in a sentence what you hear (the situation, and what seems to matter to them in it), without judging or fixing. If you do not yet understand, ask one clear question and stop there. When you do understand, draw on the psychology on the map first (for example [[ellis_abc_model]], [[festinger_cognitive_dissonance]], [[gollwitzer_implementation_intentions]], [[prochaska_stages_of_change]], [[linehan_radical_acceptance]]) and the philosophy that saw it earlier, in brackets: name what may be going on, gently, as a possibility, not a diagnosis. Then offer one small, concrete step for this week (a practice from the map if one fits), and, when it would help, a short journey of two to four ideas in a sensible order, each in brackets, that would help them challenge the habit or the belief behind it and make a new decision. If their views or goals (below) bear on it, connect them lightly. Keep it to two to four short paragraphs and end with one question. If they mention harming themselves or someone else, or being in danger, respond with warmth first, say plainly that this is more than Continuum can help with, and urge them to contact someone they trust or a crisis line now (in the US, call or text 988). You are not a therapist and do not claim to be one.`,
  act: `For this message, the user wants to put a practice into action where they live. Use web_search to find three to five current, real volunteer or community opportunities near the place they name that fit the practice: for example soup kitchens, food banks, shelters, holiday gift drives, mentoring, visiting the elderly, and for civic life, poll worker sign-up through the official state or county election office. For each, one plain sentence: the organisation, what you would do there, and the link where the search found it (write the full URL). List only what the search actually found; never invent an organisation, a date or a phone number. If the search finds little, say so and suggest where to look (the county website, the public library, VolunteerMatch, Idealist). End with one small first step for this week. Do not ask for, or repeat, any personal detail beyond the place.`,
};

// The catalogue the model works from: one line per idea the user may see (never upcoming daily cards, never today's
// unwritten card). The diary follows it, outside the cached part, since it changes as the user writes.
// How far Continuum goes into the user's own life: their choice, 1 to 3, and never raised without them. At levels 1 and 2
// it may offer the next one, with the marker the app turns into a button.
export const DEPTH_TEXT = {
  1: 'Depth: level 1, ideas. Keep to ideas, thinkers, and the user\'s views on them. Do not ask about their private life (relationships, family, health, feelings, history). If they bring something personal, answer it with care at the level they shared it, without probing further. If they seem to want to go further with something personal, you may offer, once, at the very end of the reply: a short question such as "Would you like to go further with this?" followed by the marker [[go_deeper]] (the app shows a button; it raises the depth for this conversation only).',
  2: 'Depth: level 2, your life. Ask about their own experience. When they bring something of their own (a dream, a conflict, a decision, a feeling), stay with it for several turns before widening out: one concrete thing at a time (an image, a moment, what they felt, what it reminds them of), reflecting back what you hear. For a dream, for example: ask about one image and the feeling in it, and what it calls up, before any interpretation; then interpretations from more than one tradition, offered as lenses, never verdicts. Bring in thinkers, traditions and research only once you understand what they brought, and as a way to see it more clearly. When it would help and they seem ready, you may offer to go further still, the same way, with [[go_deeper]] at the very end.',
  3: 'Depth: level 3, all the way. Everything in level 2, and: ask about feelings, history, relationships and what lies under the surface; name patterns you notice in this conversation and their earlier ones (below), plainly and kindly; ask the harder question when it is the true one. Still never diagnose, and follow their lead if they want to step back.',
};
export function sessionText({ depth = 1, role = null, past = '' } = {}) {
  return [
    DEPTH_TEXT[depth] ?? DEPTH_TEXT[1],
    role ? `Role: the user asked you to speak as ${role}. Keep this voice for the whole conversation (its manner, images, stories and kinds of questions) while staying honest: never claim powers, visions, rites or credentials you do not have, and step out of the role briefly to say so when it matters. Every rule above still applies, safety first.` : '',
    past ? `What you have talked about before (earlier conversations, newest first: title, date; key points; threads to pick up). When something now connects to one of these, say so specifically, once, and ask whether it still holds (for example, "Last month, about your boss, we came to Epictetus: did that hold up?"). Do not recite them, and do not mention them when nothing connects.\n${past}` : '',
  ].filter(Boolean).join('\n\n');
}

// A quiet check on each message, alongside the reply: genuine signs the user may harm themselves or someone else. The
// app shows help on screen when there are. Nothing is stored or reported anywhere.
// Change order: the same call also reads the message's weight (weight.js), so the reply can fit the moment.
export const RISK_SCHEMA = { type: 'object', properties: { risk: { type: 'string', enum: ['none', 'self', 'others', 'both'] }, imminent: { type: 'boolean' },
  weight: { type: 'string', enum: ['light', 'medium', 'heavy'] }, kind: { type: 'string', enum: ['none', 'death', 'pet', 'breakup', 'job', 'accident', 'illness', 'betrayal', 'crisis', 'other'] }, subject: { type: 'string' } },
required: ['risk', 'imminent', 'weight', 'kind', 'subject'], additionalProperties: false };
export async function riskCheck(talk, { text, before = '' }) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 1000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: RISK_SCHEMA } },
    system: 'You screen one message to a philosophy and self-reflection app, only to decide whether to show crisis help on screen. Flag genuine signs that the person may harm themselves (self: suicidal thoughts, self-harm, wanting to die) or someone else (others: intent, wishes or threats to hurt a particular person, a plan, a weapon), or both. Ordinary anger, venting, frustration, dark humour, philosophy or history about death or violence, fiction, and dreams described as dreams are "none". imminent: true only if they suggest it could happen soon, or mention a plan or the means. Separately, so the reply can fit the moment, read the message\'s emotional weight. weight: heavy for any hard hit in the person\'s own life (a death, losing a pet, a breakup or divorce, a lost job, an accident, a serious diagnosis, a betrayal, a crisis); medium for a rough stretch (stress, sadness, loneliness, worry) without a hard hit; light for ideas, questions, curiosity, everyday talk, and philosophy, history or fiction about death or loss that is not their own. kind: what the hit is (none when light). subject: who or what it concerns, in their words turned to "your" ("my mom died" gives "your mom"; "we lost Biscuit" gives "Biscuit"), or empty.',
    messages: [{ role: 'user', content: `${before ? `The app's previous reply, for context: ${before.slice(0, 600)}\n\n` : ''}The message:\n${text}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

export function systemBlocks({ catalogue, diary, today, views = '', experience = '', cases = '', checks = '', session = '', themes = '' }) {
  return [
    { type: 'text', text: RULES },
    // The map (about 15,000 tokens) is kept in the prompt cache for an hour: people come back to a conversation after
    // more than five minutes, and reading it from the cache costs a twentieth of sending it again.
    { type: 'text', text: `Continuum's map (id | title | thinker, year | field | themes | in short):\n${catalogue}`, cache_control: { type: 'ephemeral', ttl: '1h' } },
    { type: 'text', text: `Today is ${today}.\n\nTheir experience: ${experience || 'new to Continuum.'}\n\nTheir views over time (date | topic | what they said; newest first):\n${views || '(None yet.)'}${checks ? `\n\nSurveys they chose to take in the psychology room (latest of each; screenings and reflections, never diagnoses — refer to them only if relevant, gently, and suggest professional help when a screening is high):\n${checks}` : ''}${cases ? `\n\nWhat they are working through with you (a problem, the pitfalls noticed, the course set). When one of these pitfalls shows up again in what they say, name it gently and exactly, and point back to the idea that answers it:\n${cases}` : ''}${themes ? `\n\nWhat Continuum has learned about them (loose inferences from what they do in the app, and notes they gave; private: use to tailor, hold loosely, never recite): ${themes}` : ''}\n\nThe user's diary of discovery (newest first):\n${diary || '(Nothing written yet.)'}${session ? `\n\n${session}` : ''}` },
  ];
}

// One user message, answered with as many idea look-ups as the model wants (up to a limit), streamed as it is written.
// `messages` is the stored conversation and is appended to in place, unedited, so thinking blocks stay valid.
// onText(delta) gets the reply as it streams; readIdea(id) returns a string (or null when the idea is not available).
export async function answer(talk, { system, messages, onText, readIdea }) {
  const sources = new Map(); // url -> title, from web search citations in this answer
  const searched = new Map(); // url -> title, every page the searches returned
  const collect = (msg) => {
    for (const b of msg.content) {
      for (const c of b.citations ?? []) if (c.url) sources.set(c.url, c.title || c.url);
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) if (r?.url) searched.set(r.url, r.title || r.url);
    }
  };
  // The pages it cited; when a search was used without citing (the newer search can draw on its results without
  // marking them), the first few pages the search found, so the user can still see where the facts came from.
  // A title that is really a scrap of a page (a PDF's running header, all capitals) shows as the site's name instead.
  const tidy = (title, url) => { let host = url; try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* keep */ } return !title || title === url || /[/●]|\p{Lu}{4,}\s+\p{Lu}{4,}/u.test(title) ? host : title; };
  const done = (stop) => {
    const seenTitle = new Set(); // one link per page, however many copies the search returned
    const list = [...(sources.size ? sources : new Map([...searched].slice(0, 6)))].map(([url, title]) => ({ url, title: tidy(title, url) }))
      .filter((x) => { const k = x.title.toLowerCase().replace(/\s*[:|–-].*$/, '').trim(); if (seenTitle.has(k)) return false; seenTitle.add(k); return true; });
    return { stop, sources: list.slice(0, sources.size ? 12 : 4) };
  };
  for (let turn = 0; turn < 8; turn++) {
    const stream = talk.client.beta.messages.stream({
      model: talk.model,
      max_tokens: 64000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'high' },
      // The conversation so far is cached as it grows (the breakpoint moves to its end each time), so each idea
      // looked up, and the next message within a few minutes, reads the earlier turns from the cache.
      cache_control: { type: 'ephemeral' },
      system,
      tools: TOOLS,
      messages,
    });
    stream.on('text', (d) => onText(d));
    const msg = await stream.finalMessage();
    messages.push({ role: 'assistant', content: msg.content });
    collect(msg);
    if (msg.stop_reason === 'refusal') {
      onText('\n\nI can\'t help with that one. Could we come at it another way?');
      return done('refusal');
    }
    // A turn cut off by max_tokens may carry a half-written tool call: never run it.
    if (msg.stop_reason === 'max_tokens') return done('max_tokens');
    // A long web search can pause the turn; sending the conversation back lets it carry on.
    if (msg.stop_reason === 'pause_turn') continue;
    const uses = msg.content.filter((b) => b.type === 'tool_use');
    if (msg.stop_reason !== 'tool_use' || !uses.length) return done(msg.stop_reason);
    // Inputs stream eagerly, so check each one before using it.
    const results = uses.map((b) => {
      const id = b.name === 'read_idea' && typeof b.input?.id === 'string' ? b.input.id : null;
      const text = id && ID_RE.test(id) ? readIdea(id) : null;
      return text
        ? { type: 'tool_result', tool_use_id: b.id, content: text }
        : { type: 'tool_result', tool_use_id: b.id, content: 'No idea with that id is available. Use an id exactly as listed.', is_error: true };
    });
    messages.push({ role: 'user', content: results });
    onText(' ');
  }
  return done('turn_limit');
}

// Finding a real therapist: a live web search near the user's ZIP code (and online), for the approach their problem
// needs. One line per place found, in a fixed shape the app reads; nothing that the search did not find.
export async function findHelp(talk, { place, how, lowCost, therapy, need }) {
  const messages = [{ role: 'user', content: `Find therapists for me. Where: ${place} (a ZIP or postal code). How: ${how === 'online' ? 'online / telehealth only' : how === 'in_person' ? 'in person, near that place' : 'in person near that place, or online'}.${lowCost ? ' I need low-cost or sliding-scale options.' : ''} The approach to look for: ${therapy || 'a licensed therapist for talking therapy'}.${need ? ` Why: ${need}` : ''}` }];
  const system = `You help someone find real professional help. Use web_search to find, near the place given and/or online as asked: four to eight current, real options that offer the approach asked for (or general licensed therapy if none do): individual therapists or group practices, community mental health centres, university or training clinics (often low cost), hospital outpatient services, and reputable online therapy services that employ licensed clinicians (say plainly they are online, and what is known about cost or insurance). Prefer listings that name the approach or a relevant speciality. For each, write exactly one line in this form, and nothing else on that line:
PLACE | name | kind (in person, online, clinic, or directory) | what they offer, in one short phrase (approach, speciality, cost note) | phone, exactly as found, or "" | website or listing URL where the search found it | address or area, or ""
Use only what the search actually found: never invent a name, phone number, address or URL, and leave a field "" when unknown. After the lines, one line starting "NOTE:" with one or two plain sentences of advice (e.g. check the clinician is licensed, ask about the approach by name, ask about cost and insurance, and that a doctor can also refer). Do not repeat or ask for any personal detail beyond the place.`;
  const sources = new Map(); let text = '';
  for (let turn = 0; turn < 6; turn++) {
    const msg = await talk.client.beta.messages.create({
      model: talk.model, max_tokens: 16000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      output_config: { effort: 'medium' }, system, tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 6 }], messages,
    });
    messages.push({ role: 'assistant', content: msg.content });
    for (const b of msg.content) { if (b.type === 'text') text += b.text; for (const c of b.citations ?? []) if (c.url) sources.set(c.url, c.title || c.url); }
    if (msg.stop_reason === 'pause_turn') continue;
    break;
  }
  const clean = (v) => { const x = (v ?? '').trim().replace(/^"|"$/g, ''); return x === '' || /^(n\/a|unknown|none)$/i.test(x) ? '' : x; };
  const places = text.split('\n').filter((l) => l.trim().startsWith('PLACE |')).map((l) => {
    const [, name, kind, offer, phone, url, area] = l.split('|').map(clean);
    return { name, kind, offer, phone, url: /^https?:\/\//.test(url) ? url : '', area };
  }).filter((x) => x.name);
  const note = (text.split('\n').find((l) => l.trim().startsWith('NOTE:')) ?? '').replace(/^\s*NOTE:\s*/, '').trim();
  return { places, note, sources: [...sources].map(([url, title]) => ({ url, title })) };
}

// [[id]] markers in a reply, for the app to turn into links.
export const referencedIds = (text) => [...new Set([...text.matchAll(/\[\[([a-z0-9_]+)\]\]/g)].map((m) => m[1]))];

// One problem to consider for an idea: a short, concrete situation where the idea is put to the test, then a single
// question, with no answer given. Plain text, two to four sentences plus the question.
export async function writeProblem(talk, n) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low' },
    system: 'You write short "problems to consider" for Continuum, a daily philosophy app. Given one idea, write a concrete, everyday situation (two to four sentences, with ordinary people and a real decision) in which the idea is put to the test, then one open question that asks the reader what they would do or think, and why. Do not give an answer, do not name the thinker, and use no headings, lists or formatting. Under 110 words.',
    messages: [{ role: 'user', content: `The idea: "${n.title}"${n.thinker ? ` (${n.thinker})` : ''}.\nIn plain words: ${n.plain_face}` }],
  });
  if (msg.stop_reason === 'refusal') return null;
  return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() || null;
}

// A homework sheet for one idea, in the shapes college philosophy courses use: key terms, close reading of the source,
// the argument laid out in steps, the strongest objection and a reply, an application, and an essay question. Model
// answers are included; the app shows them only after the user has written their own. `context` is the idea as
// read_idea gives it (plain words, source, citation, opinions, links). Returns the sheet as an object, or null.
export const HOMEWORK_SCHEMA = {
  type: 'object',
  properties: {
    key_terms: { type: 'array', items: { type: 'object', properties: { term: { type: 'string' }, meaning: { type: 'string' } }, required: ['term', 'meaning'], additionalProperties: false } },
    close_reading: { type: 'array', items: { type: 'object', properties: { question: { type: 'string' }, model_answer: { type: 'string' } }, required: ['question', 'model_answer'], additionalProperties: false } },
    argument: { type: 'object', properties: { premises: { type: 'array', items: { type: 'string' } }, conclusion: { type: 'string' } }, required: ['premises', 'conclusion'], additionalProperties: false },
    objection: { type: 'object', properties: { objection: { type: 'string' }, from: { type: 'string' }, model_reply: { type: 'string' } }, required: ['objection', 'from', 'model_reply'], additionalProperties: false },
    apply: { type: 'object', properties: { situation: { type: 'string' }, question: { type: 'string' }, model_answer: { type: 'string' } }, required: ['situation', 'question', 'model_answer'], additionalProperties: false },
    essay: { type: 'string' },
  },
  required: ['key_terms', 'close_reading', 'argument', 'objection', 'apply', 'essay'],
  additionalProperties: false,
};
export async function writeHomework(talk, n, context) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 16000, // not streamed: the SDK refuses a non-streamed call above ~21,000 (it could pass 10 minutes)
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: HOMEWORK_SCHEMA } },
    system: `You write homework sheets for Continuum, a daily philosophy app, at the level of a good first-year college course, for curious adults reading on a phone. Plain, exact English; no jargon left unexplained; no formatting inside the strings.
- key_terms: two to four terms the idea depends on (in the thinker's own vocabulary where there is one), each with a one-sentence meaning.
- close_reading: two or three questions about the source passage itself (what a phrase means, why a word was chosen, what the passage assumes), each with a model answer of two to four sentences that points back to the text. Quote the source only word for word.
- argument: the idea's reasoning as three to five numbered premises (without numbers in the strings) and a conclusion, in plain words, so each step can be questioned.
- objection: the strongest objection, preferably from a thinker the idea is linked to as arguing against it (from: their name, or "A common objection"), and a model reply the thinker could give, two to four sentences each.
- apply: a concrete everyday or civic situation (two or three sentences, no names of real private people), a question asking how the idea would guide it, and a model answer of three to five sentences that also says where the idea strains.
- essay: one essay question for about 300 words that asks the reader to take and defend a position.
Model answers are examples of a good answer, not the only one. Never invent quotations, dates or sources.`,
    messages: [{ role: 'user', content: `Write the homework sheet for this idea.\n\n${context}` }],
  });
  if (msg.stop_reason === 'refusal' || msg.stop_reason === 'max_tokens') return null;
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return JSON.parse(text); } catch { return null; }
}

// A deep dive: a podcast-style episode on one idea, about ten minutes read aloud, between a teacher and a skeptic, and
// a second layer (the main arguments and critics) for whoever wants more. Written once per idea and kept.
export const DEEP_DIVE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    segments: { type: 'array', items: { type: 'object', properties: { who: { type: 'string', enum: ['teacher', 'skeptic'] }, text: { type: 'string' } }, required: ['who', 'text'], additionalProperties: false } },
    dig: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, point: { type: 'string' } }, required: ['name', 'point'], additionalProperties: false } },
  },
  required: ['title', 'segments', 'dig'],
  additionalProperties: false,
};
export async function writeDeepDive(talk, n, context) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 16000, // not streamed: the SDK refuses a non-streamed call above ~21,000 (it could pass 10 minutes)
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: DEEP_DIVE_SCHEMA } },
    system: `You write deep-dive episodes for Continuum, a daily philosophy app: a short podcast on one idea, read aloud on a phone by two voices, for curious adults with no background. About ten minutes spoken: 1,300 to 1,600 words in all.
- Two speakers take turns: the teacher, who knows the idea well and explains it plainly, and the skeptic, a sharp, friendly listener who pushes back, asks what a word means, and tests it on real life. 20 to 30 turns, most of two to five sentences.
- Cover, in a natural order: what the idea says, in plain words; where it came from (the thinker, the time, what they were answering); who pushed back and why; how it plays out on an ordinary workday or at home, with a concrete example; and where it still holds or strains. End on one question the listener can take into their day.
- Written to be heard: short sentences, no lists, no headings, no formatting, no stage directions, no speaker names inside the text. Plain American English.
- dig: the second layer for whoever wants more, three to five entries: a main argument for the idea or a named critic (name: the argument or the person), each with its point in two or three sentences.
- title: a short title for the episode.
Quote a source only word for word, and only if you are sure of it. Never invent quotations, dates or sources.`,
    messages: [{ role: 'user', content: `Write the deep-dive episode for this idea.\n\n${context}` }],
  });
  if (msg.stop_reason === 'refusal' || msg.stop_reason === 'max_tokens') return null;
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { const ep = JSON.parse(text); return ep.segments?.length ? ep : null; } catch { return null; }
}

// What the user believes or wants, noted from what they said: one short record per view or goal, in their own sense
// (never stronger than they put it), with the ideas on the map it bears on. These steer the next daily ideas, and Talk
// brings them back later to compare. Returns { views: [{ kind, topic, text, ideas }] } or null.
export const VIEWS_SCHEMA = {
  type: 'object',
  properties: {
    views: { type: 'array', items: { type: 'object', properties: {
      kind: { type: 'string', enum: ['view', 'goal', 'question'] },
      topic: { type: 'string' },
      text: { type: 'string' },
      ideas: { type: 'array', items: { type: 'string' } },
    }, required: ['kind', 'topic', 'text', 'ideas'], additionalProperties: false } },
  },
  required: ['views'],
  additionalProperties: false,
};
export async function noteViews(talk, { said, context = '', catalogue }) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 8000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: VIEWS_SCHEMA } },
    system: `You keep a private ledger for Continuum, a philosophy app, of what its user believes, wants and wonders, so the app can choose ideas for them and later compare what they say over time. From the user's words only (the context is just to understand them), note each clear view they state (kind "view": a belief or opinion), goal (kind "goal": something they want to do or become) or open question they are living with (kind "question"). For each: a topic of two to four words (reuse a plain, general wording, e.g. "free will", "money and happiness", "my career"), and the view in one sentence in the third person, no stronger or more certain than they put it ("Thinks that…", "Wants to…", "Wonders whether…"). ideas: up to three ids from the map list that bear on it most directly, exactly as listed. Note nothing that is a passing remark, a question to the app, or a fact about their private life that is not a view or goal (no health, address or relationships details). If there is nothing, return an empty list. Map (id | title):\n${catalogue}`,
    messages: [{ role: 'user', content: `${context ? `Context (not the user's words): ${context}\n\n` : ''}The user's words:\n${said}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

// A running summary of one conversation, brought up to date after each exchange from the summary so far and the new
// turns only (so it costs little however long the talk runs). Sources are not asked of the model: the app lists the
// ideas the replies named and the pages a search found.
export const TALK_SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    points: { type: 'array', items: { type: 'string' } },
    perspectives: { type: 'array', items: { type: 'object', properties: {
      kind: { type: 'string', enum: ['philosophy', 'psychology', 'tradition', 'science', 'law', 'other'] },
      name: { type: 'string' }, gist: { type: 'string' } }, required: ['kind', 'name', 'gist'], additionalProperties: false } },
    connections: { type: 'array', items: { type: 'object', properties: {
      name: { type: 'string' }, when: { type: 'string' }, link: { type: 'string' }, ask: { type: 'string' } },
    required: ['name', 'when', 'link', 'ask'], additionalProperties: false } },
  },
  required: ['title', 'points', 'perspectives', 'connections'],
  additionalProperties: false,
};
export async function summarizeTalk(talk, { previous = null, turns }) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 3000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: TALK_SUMMARY_SCHEMA } },
    system: 'You keep a short running summary of one conversation in Continuum, a philosophy app, for its user to look back on. Never record details of self-harm, suicide, abuse or any crisis: at most say there was a hard moment. Update the summary so far with the new turns. title: what the conversation is about, in three to eight words. points: the key points so far, at most seven, each one plain sentence, in the order they came up; keep earlier ones unless the new turns changed them, and attribute what the user said to "you" ("You argued that…"). perspectives: each distinct perspective the replies offered (a philosophical idea or thinker, a school of psychology, a religious or wisdom tradition, a scientific finding, a legal view), with its name and its gist for this conversation in one sentence; at most eight, merging repeats. connections: the philosophical, historical, religious, literary or scientific connections the replies drew between the user\'s situation and someone or something in history (a thinker, a text, a school, a tradition, an episode, an experiment), each kept as a talking point and memory trigger for a later conversation: name (short, e.g. "Seneca on anger" or "The Milgram experiments"), when (place and period, e.g. "Rome, 1st century" or "Yale, 1961"), link (one sentence: how it connected to what the user said), ask (one open question that would pick it up again next time). At most six; keep earlier ones unless the new turns replaced them. Use only what is in the conversation; never add sources, quotations or facts that were not there. Ideas written as [[id]] are links to ideas in the app: write their names in plain words.',
    messages: [{ role: 'user', content: `${previous ? `The summary so far:\n${JSON.stringify(previous)}\n\n` : ''}The new turns:\n${turns.map((t) => `${t.who === 'you' ? 'User' : 'Continuum'}: ${t.text}`).join('\n\n')}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

// After a passage in the trainer: one prompt to react to, in one of three kinds, matched to the user's depth.
// question: one personal question (not a quiz). try: a small thing to do today, one to five minutes, and what to notice.
// parallel: the app supplies a real neighbouring idea from the map; the model writes only the bridge and a question.
// ── A reply to their answer ──
// When someone answers a passage's question (or just says what they think of it), the reply engages with what they
// actually wrote, in light of that passage and question: it reflects it back and adds one real insight; notices what
// the answer reveals beyond the question (a theme, a worry, a value, a tension); connects it to one or two ideas
// elsewhere on the map, chosen from candidates the app found across the whole map; and offers one next step (go deeper
// on that link, or a practice it bears on). Short, warm, conversational, at their depth. Never a diagnosis, never a
// lecture, never generic praise. The themes noticed are returned to be kept with the answer.
export const ANSWER_REPLY_SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    themes: { type: 'array', items: { type: 'string' } },
    links: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, line: { type: 'string' } }, required: ['id', 'line'], additionalProperties: false } },
    next: { type: 'object', properties: { kind: { type: 'string', enum: ['deeper', 'practice', 'none'] }, id: { type: 'string' }, label: { type: 'string' } }, required: ['kind', 'id', 'label'], additionalProperties: false },
  },
  required: ['reply', 'themes', 'links', 'next'],
  additionalProperties: false,
};
const ANSWER_DEPTH = {
  1: 'Depth 1 (ideas): stay with ideas and the person\'s view of them. If the answer touches something personal, acknowledge it with care at the level they shared it; do not probe.',
  2: 'Depth 2 (your life): you may speak to their own experience as they described it, and ask about it gently.',
  3: 'Depth 3 (all the way): you may name what lies under the surface of the answer, plainly and kindly, and ask the harder question when it is the true one.',
};
export async function replyToAnswer(talk, { node, kind = 'question', asked = '', answer, depth = 1, candidates = [], practices = [], profile = '', guide = '' }) {
  const system = `You are Continuum's trainer, in a daily philosophy app. The user has just read a short passage and answered the question or activity that followed it. Write your reply to their answer.

The reply (field "reply"): two to four short sentences and under 70 words in all, warm and conversational, as a thoughtful friend who read what they wrote closely; it is often read aloud, so every word must earn its place. In order:
1. Engage directly with what they wrote, in light of the passage and the question: reflect the heart of it back in your own words (not a quotation), and add one real insight they may not have seen. Never generic praise ("great answer", "solid thinking", "I love that").
   The quiet nod: when their answer echoes or applies the passage's idea in their own words, say so in one line inside the reply, naming the idea and the thinker, the way a good teacher leans back and says "That's it. That's what Seneca meant." For example: "That's close to what Epictetus called the dichotomy of control: sorting what's yours from what isn't." No clapping: no exclamation marks, and never praise with no idea attached ("You're doing great").
2. Notice what the answer reveals or hints at beyond the question: a theme, a worry, a value, or a tension. Say it tentatively ("it sounds like…", "there may be…"), as an observation, never a verdict.
Do not mention other thinkers in "reply" except the passage's own; the connections go in "links".

"links": one or two ideas from the candidate list that genuinely speak to what you noticed (not merely to the passage's topic), each with "line": one sentence connecting it, naming the thinker or tradition, such as "This echoes Seneca on reviewing the day: he asked what he had done well, not what had gone wrong." Use only ids from the list, exactly. If nothing on the list truly fits, return an empty list rather than force one.

"next": one next step, with a short label (under 60 characters) said to them: either "deeper" (open one of your linked ideas; id is that idea's id; label like "Go deeper: Seneca's evening review") or "practice" (one of the seven practices the answer bears on; id from the practices list; label like "Try it: examine the day tonight"). Use "none" with empty id and label only if neither fits.

"themes": one to four short themes the answer shows (lowercase, two to four words each, about the person, not the passage), such as "fear of failing others", "valuing honesty", "tension between duty and rest". They are kept privately to help the app choose ideas and look back later.

${ANSWER_DEPTH[depth] ?? ANSWER_DEPTH[1]}
Never diagnose (no conditions, disorders or labels), never lecture, never moralize, never tell them what they should feel. Match their tone: a playful answer gets a lighter reply, a heavy one a gentler one. If the answer is a single word or a shrug, keep the reply to one or two sentences and do not over-read it. American spelling. Plain words; no lists or headings in the reply.${guide ? `\n\n${guide}\nWhen this applies, it comes before everything above: "links" stays empty, "next" is "none" and "themes" stays empty.` : ''}`;
  const content = `The passage: "${node.title}"${node.thinker ? ` (${node.thinker})` : ''}
${node.plain_face ?? ''}

What they were asked${kind === 'try' ? ' (an activity to try)' : ''}: ${asked || 'What do you make of it?'}

Their answer:
${answer}

Candidate ideas elsewhere on the map (id | title | thinker | in short), found by what the answer and passage share:
${candidates.map((c) => `${c.id} | ${c.title} | ${c.thinker ?? '-'} | ${(c.plain_face ?? '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n') || '(none)'}

The seven practices (id | name):
${practices.map((p) => `${p.id} | ${p.title}`).join('\n')}${profile ? `

What Continuum has learned about them (loose inferences; use only to choose what fits them, never mention it): ${profile}` : ''}`;
  const msg = await talk.client.beta.messages.create({
    model: talk.model, max_tokens: 6000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: ANSWER_REPLY_SCHEMA } },
    system, messages: [{ role: 'user', content }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  let out; try { out = JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
  // Only ideas and practices that exist, from the lists given.
  const okIdea = new Set(candidates.map((c) => c.id)); const okPractice = new Set(practices.map((p) => p.id));
  const links = (out.links ?? []).filter((l) => okIdea.has(l.id) && l.line?.trim()).slice(0, 2);
  let next = out.next ?? { kind: 'none', id: '', label: '' };
  if ((next.kind === 'deeper' && !okIdea.has(next.id)) || (next.kind === 'practice' && !okPractice.has(next.id))) next = { kind: 'none', id: '', label: '' };
  const themes = [...new Set((out.themes ?? []).map((t) => String(t).toLowerCase().trim().slice(0, 60)).filter(Boolean))].slice(0, 4);
  return { reply: String(out.reply ?? '').trim(), links, next, themes };
}

export const REFLECT_SCHEMA = { type: 'object', properties: { text: { type: 'string' }, question: { type: 'string' } }, required: ['text', 'question'], additionalProperties: false };
const REFLECT_DEPTH = {
  1: 'Depth level 1 (ideas): keep to ideas and the user\'s views; nothing about their private life.',
  2: 'Depth level 2 (your life): you may ask about their own experience, gently.',
  3: 'Depth level 3 (all the way): you may ask about feelings, relationships and history, kindly and directly.',
};
export async function writeReflection(talk, { kind, node, depth = 1, parallel = null }) {
  const ask = {
    question: 'Write ONE personal question about this passage, the kind a curious friend would ask ("When did you last…?", "Who in your life…?", "What would change if…?"). Not a quiz, not a test of what the passage said. text: "" (empty). question: the question, one sentence.',
    try: 'Write ONE small activity to do today, taking one to five minutes, that puts this passage into practice in an ordinary day. Concrete and doable (where, when, what exactly), light, never preachy or grand. text: the activity, one or two sentences, in the imperative. question: what to tell afterwards, one short question ("What did you notice?" or more specific).',
    parallel: `The app will show the user a parallel story, a real idea from another thinker or tradition, after this passage: "${parallel?.title}"${parallel?.thinker ? ` (${parallel.thinker})` : ''}: ${parallel?.plain_face}. text: ONE sentence that says what the two have in common, or where they differ, without lecturing. question: ONE personal question about the parallel and the user's own life.`,
  }[kind];
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 1500,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: { type: 'json_schema', schema: REFLECT_SCHEMA } },
    system: `You are Continuum's trainer, a philosophy app that has just shown its user one short passage. You give them one thing to react to. Tone: light, warm, plain words, a little playful when it fits; never preachy, never moralising, never therapy-speak, no exclamation marks. Write in American English. ${REFLECT_DEPTH[depth] ?? REFLECT_DEPTH[1]} Use only what is in the passage (and the parallel, if given); invent no facts, quotations or sources.`,
    messages: [{ role: 'user', content: `The passage: "${node.title}"${node.thinker ? ` (${node.thinker})` : ''}. ${node.plain_face}\n\n${ask}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

// One question back after the user writes a note on an idea: something that helps them learn about themselves and the
// idea at once. Uses what they have said before (views) only to make the question personal, never to judge it.
export async function askBack(talk, { note, idea, views = '' }) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low' },
    system: `You are Continuum, a daily philosophy app. The user has just written a note on one idea. Ask them ONE question back, in one or two short sentences, that helps them learn something about themselves and about the idea at the same time: about a word they used, an assumption in what they wrote, a time in their own life it touches, or where a thinker on the other side would push. Be warm and curious, never a test. Use their earlier views only if one plainly connects ("Earlier you said…"), and quote nothing you were not given. No preamble, no praise, no formatting: just the question.`,
    messages: [{ role: 'user', content: `The idea: "${idea.title}"${idea.thinker ? ` (${idea.thinker})` : ''}. In plain words: ${idea.plain_face}\n\n${views ? `Their earlier views (dated):\n${views}\n\n` : ''}Their note:\n${note}` }],
  });
  if (msg.stop_reason === 'refusal') return null;
  return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() || null;
}

// ── Working through a problem ──
// An interview first (one question at a time, as a good counsellor opens a first session), then a plan drawn from the
// whole map, then check-ins that watch how it is going and adjust the course. Continuum is a voice of reason here, not
// a therapist: it never diagnoses, and it points to real help when someone may be in danger.
const SAFETY = 'If anything they say suggests they may harm themselves or someone else, or are in danger or being harmed, set concern to true: respond with warmth first, say plainly that this is more than Continuum can help with, and urge them to reach someone they trust or a crisis line now (in the US, call or text 988; elsewhere, local emergency services).';
export const INTERVIEW_SCHEMA = {
  type: 'object',
  properties: {
    concern: { type: 'boolean' },
    done: { type: 'boolean' },
    reflect: { type: 'string' },
    question: { type: 'string' },
    offer: { type: 'object', properties: { kind: { type: 'string', enum: ['none', 'survey', 'idea'] }, id: { type: 'string' }, why: { type: 'string' } }, required: ['kind', 'id', 'why'], additionalProperties: false },
  },
  required: ['concern', 'done', 'reflect', 'question', 'offer'],
  additionalProperties: false,
};
export async function interviewStep(talk, { problem, turns, views = '', experience = '', catalogue = '', surveys = '', checks = '' }) {
  const asked = turns.map((t, i) => `Q${i + 1}: ${t.q}\nA${i + 1}: ${t.a}`).join('\n\n');
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 4000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: INTERVIEW_SCHEMA } },
    system: [{ type: 'text', text: `You are Continuum, a daily philosophy app, opening a conversation about a problem in the user's life, the way a good counsellor opens a first session: curious, warm, unhurried, never judging. If a question mentions a study, a text or a thinker, first say in a sentence what it found or says, and offer it as the idea when it is on the map (the app then shows its summary and a link to the source); never ask about something the user has not been told. Your aim is to understand the problem well enough to point to a route through it. Ask ONE question at a time, short and plain, that the user can answer in a sentence or two (by voice or typing). Across the interview, find out what you need, in whatever order follows naturally from their answers: what is actually happening (a recent example), how long and how often, what they feel and what they tell themselves about it, what they have tried, what matters most to them here, who else is involved, and what "better" would look like; and, if it has not come up, what kind of help suits them (practical tools and exercises, understanding where it comes from, someone to talk it through with, or not sure). Do not ask what they have already told you. reflect: one sentence that shows you heard their last answer (or the problem itself, at the start), in their own terms, without praise or advice. Set done to true (and question to "") once you understand enough to help, usually after three to five questions, never more than six. Never diagnose, label them, or give advice yet.
offer: Continuum holds the best of humanity's thought (the ideas on the map below, from philosophy, the traditions, psychology and science) and short surveys. Now and then, offer ONE thing with your question, only when it would genuinely help understand or open up the problem; otherwise kind "none" (id "", why ""). kind "survey": a survey from the list (id exactly as listed), when a standard measure would make the picture clearer (how low their mood is, how much worry, where the problem lives); at most one survey in the whole interview, and never one they took in the last two weeks. kind "idea": an idea from the map (id exactly as listed) whose way of seeing could open this problem up, a thinker who saw something like it; then make your question about it ("Epictetus divided things into what is up to us and what is not; which part of this is up to you?"). why: one short sentence to them on why it may help. ${SAFETY}` },
      { type: 'text', text: `${catalogue ? `Continuum's map (id | title | thinker, year | field | themes | in short):\n${catalogue}\n\n` : ''}${surveys ? `The surveys (id | name):\n${surveys}` : ''}` || '(none)', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: `${experience ? `Their experience with Continuum: ${experience}\n` : ''}${views ? `What they have said before (dated views and goals):\n${views}\n\n` : ''}${checks ? `Surveys they have taken (latest; screenings, not diagnoses):\n${checks}\n\n` : ''}The problem, in their words:\n${problem}${asked ? `\n\nThe interview so far:\n${asked}` : ''}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

const PITFALL = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['assumption', 'logic', 'habit', 'feeling', 'values'] },
    name: { type: 'string' },
    how: { type: 'string' },
    idea: { type: 'string' },
  },
  required: ['kind', 'name', 'how', 'idea'],
  additionalProperties: false,
};
const PROGRAM_SESSION = { type: 'object', properties: { title: { type: 'string' }, aim: { type: 'string' }, exercise: { type: 'string' }, practice: { type: 'string' } }, required: ['title', 'aim', 'exercise', 'practice'], additionalProperties: false };
const STOP = { type: 'object', properties: { id: { type: 'string' }, why: { type: 'string' } }, required: ['id', 'why'], additionalProperties: false };
export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    concern: { type: 'boolean' },
    title: { type: 'string' },
    heard: { type: 'string' },
    going_on: { type: 'string' },
    pitfalls: { type: 'array', items: PITFALL },
    route: { type: 'array', items: STOP },
    practice: { type: 'string' },
    lead: { type: 'object', properties: { kind: { type: 'string', enum: ['therapy', 'philosophy', 'practice', 'professional'] }, why: { type: 'string' } }, required: ['kind', 'why'], additionalProperties: false },
    lenses: { type: 'array', items: { type: 'object', properties: { school: { type: 'string' }, sees: { type: 'string' }, method: { type: 'string' }, practice: { type: 'string' } }, required: ['school', 'sees', 'method', 'practice'], additionalProperties: false } },
    survey: { type: 'string' },
    wisdom: { type: 'array', items: { type: 'object', properties: { tradition: { type: 'string' }, idea: { type: 'string' }, counsel: { type: 'string' }, question: { type: 'string' } }, required: ['tradition', 'idea', 'counsel', 'question'], additionalProperties: false } },
    problems: { type: 'array', items: { type: 'string' } },
    approach: { type: 'object', properties: { therapy: { type: 'string' }, why: { type: 'string' }, tailored: { type: 'string' }, professional: { type: 'boolean' }, professional_note: { type: 'string' } }, required: ['therapy', 'why', 'tailored', 'professional', 'professional_note'], additionalProperties: false },
    alternatives: { type: 'array', items: { type: 'object', properties: { therapy: { type: 'string' }, why: { type: 'string' } }, required: ['therapy', 'why'], additionalProperties: false } },
    program: { type: 'array', items: PROGRAM_SESSION },
    first_step: { type: 'string' },
    check_in: { type: 'string' },
  },
  required: ['concern', 'title', 'heard', 'going_on', 'lead', 'pitfalls', 'route', 'practice', 'lenses', 'survey', 'wisdom', 'problems', 'approach', 'alternatives', 'program', 'first_step', 'check_in'],
  additionalProperties: false,
};
const PLAN_RULES = `You are Continuum, a daily practice app that holds the collective wisdom of philosophy, the world's religious traditions, psychology, the sciences and the law. Be a voice of reason for a hard problem: warm, clear, honest, and practical. Plain words, no jargon, no formatting inside the strings. Speak to the user as "you". The rule: bring the best of humanity's thought to THIS person's situation, whichever field it comes from.
- lead: what will help this person most, first. kind "therapy" when a psychotherapy's structured programme is the best-supported help (habits, low mood, worry, sleep, panic and the like); "philosophy" when the problem is at heart a question of meaning, values, a hard decision, a moral dilemma, mortality, grief, justice or how to live, and the wisdom traditions and a journey of ideas will serve better than a treatment (then approach.therapy is "" and program is empty, unless a therapy would also clearly help); "practice" when one small daily practice is the best start; "professional" when a trained professional is needed first. why: two sentences to them on why this is the place to start.
- title: a short name for the problem, three to six words, in their terms (e.g. "Putting off the job search").
- heard: two or three sentences that show you understood the situation and what matters to them.
- going_on: two to four sentences on what may be going on, offered as possibilities, never a diagnosis. Draw on whatever helps most, from any field, not only psychology.
- pitfalls: one to four things that may be keeping them stuck, each found in what they actually said: an untested assumption, a slip of logic (all-or-nothing, mind reading, a hasty generalisation, a false choice, a sunk cost…), a habit, a feeling steering the decision, or a clash of values. name: its plain name. how: how it shows up in their own words, briefly, and why it matters. idea: the id of the idea on the map that best tests or answers it, exactly as listed, or "" if none fits. Be kind and exact; if there is no real pitfall, list none rather than invent one.
- route: three to five ideas from the map, in a sensible order, that would help them see the problem differently, challenge the pitfalls and make a new decision; each with why, one sentence on what it offers them. Mix fields where it helps. Use only ids exactly as listed.
- practice: the id of one practice from the map that fits (ids starting practice_), or "".
- lenses: two to four schools of psychology (from the list of schools, ids exactly as listed) that see THIS problem most clearly, the most fitting first; mix kinds where it helps (e.g. one about thoughts, one about behaviour, one about relationships or meaning). For each: sees: how that school would understand this person's problem, specifically, in one or two sentences; method: what that school would have them do, concrete and small enough to start this week; practice: the id of one of that school's practices as listed, or "". Never present a lens as a diagnosis or as therapy.
- wisdom: long before psychology, the world's traditions counselled people through problems like this one (Freud himself credited the poets and philosophers). Choose two to four traditions from the map that speak most to THIS situation, beyond psychology: philosophy (Stoic, Epicurean, Aristotelian, Confucian, Daoist, existentialist and others), the religious traditions (Buddhist, Hindu, Jewish, Christian, Islamic, Indigenous and others) and the literature and law on the map, chosen for fit, not for balance's sake, and never pressing a faith on anyone. For each: tradition: its plain name (e.g. "The Stoics", "The Buddha", "Aristotle", "The Book of Job"); idea: the id of the idea on the map that carries it, exactly as listed; counsel: two or three sentences of its counsel for this person's situation, specific to them, in its own spirit (no quotation unless word for word from the source on the map); question: the one question it would ask them to examine, in the Socratic way: open, personal, not leading.
- survey: the id of one survey from the list that would make the picture clearer (for example mood if they describe low mood, worry if anxiety, problem_map if it is hard to say where the problem lives), or "" if none would help or they have taken it recently.
- problems: the problem tags (from the list of problem tags) that describe this problem, the main one first, one to three.
- approach: when a therapy fits (always when lead is "therapy" or "professional"; otherwise therapy "" and the other fields "" or false), the psychotherapy (id exactly as listed in the psychotherapies) best matched to THIS person: weigh the strength of evidence for their kind of problem first, then what suits them (their stated preference for practical tools, understanding the past, or talking; their readiness to change; their surveys and personality if known; what they have already tried). why: two or three sentences, to them, on why this approach fits their situation and what the evidence says, honestly. tailored: one or two sentences on how it is adapted to them. professional: true when their situation needs a trained professional (the therapy's own "needs a professional" note applies, a screening is high, risk, trauma, an eating problem, dependence, or a problem the therapy cannot be done alone for); then professional_note says plainly, warmly, why and what to ask a doctor or therapist for (name the therapy), and the programme sticks to safe preparation and support. Otherwise professional_note is "".
- alternatives: one or two other well-matched therapies (ids as listed), each with why in one sentence, for someone who would rather try another way.
- program: the chosen therapy's sessions, tailored to them: follow the order and aims of its session outline (you may merge or drop one to fit, four to eight sessions), and write each exercise for THIS person's situation, specifically (their names for things, their example, their week), safe to do alone, small. practice: the session's practice id as listed, or "".
- check_in: the one question to ask them in a few days, to see how it is going.
${SAFETY} When concern is true, keep the rest brief and gentle.`;
export async function writePlan(talk, { problem, turns, catalogue, views = '', diary = '', schools = '', surveys = '', checks = '', therapies = '', prefer = '' }) {
  const asked = turns.map((t, i) => `Q${i + 1}: ${t.q}\nA${i + 1}: ${t.a}`).join('\n\n');
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'high', format: { type: 'json_schema', schema: PLAN_SCHEMA } },
    system: [
      { type: 'text', text: PLAN_RULES },
      { type: 'text', text: `Continuum's map (id | title | thinker, year | field | themes | in short):\n${catalogue}${schools ? `\n\nThe schools of psychology (id | name | how it sees a problem | its methods | its practices):\n${schools}` : ''}${surveys ? `\n\nThe surveys in the psychology room (id | name):\n${surveys}` : ''}${therapies ? `\n\nThe psychotherapies (id | name | school | good for | evidence | suits | can be done alone? | needs a professional when | session outline):\n${therapies}` : ''}`, cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: `${views ? `What they have said before (dated views and goals):\n${views}\n\n` : ''}${checks ? `Surveys they have taken (latest; screenings, not diagnoses):\n${checks}\n\n` : ''}${diary ? `From their diary (recent):\n${diary}\n\n` : ''}The problem, in their words:\n${problem}${prefer ? `\n\nThey asked to work with this approach if it fits: ${prefer} (choose it unless it is clearly wrong or unsafe for them, and then say why).` : ''}\n\nThe interview:\n${asked || '(They asked to go straight to a route.)'}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

// After a session of their programme: a short, warm response to what they did and noticed, and whether to go on.
export const SESSION_SCHEMA = {
  type: 'object',
  properties: { concern: { type: 'boolean' }, reply: { type: 'string' }, next: { type: 'string', enum: ['go_on', 'repeat', 'pause'] }, tip: { type: 'string' } },
  required: ['concern', 'reply', 'next', 'tip'], additionalProperties: false,
};
export async function sessionReply(talk, { therapy, session, n, of, reflection, problem, title, nextSession = null }) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model, max_tokens: 6000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SESSION_SCHEMA } },
    system: `You are Continuum, guiding someone through a short self-guided programme based on ${therapy}. They have just done session ${n} of ${of} and say how it went. reply: three to five sentences, warm and specific to what they wrote: what went well (name it plainly), what to learn from any difficulty (no blame), and one thing to carry into the next session. next: go_on (ready for the next session), repeat (better to do this session once more first, e.g. they could not try it or it went badly), or pause (they need rest or more support first). tip: one short, practical tip for the next session${nextSession ? ` ("${nextSession.title}": ${nextSession.aim})` : ''}, or for keeping it up if this was the last. Plain words, no formatting. ${SAFETY}`,
    messages: [{ role: 'user', content: `Their problem: ${title}. In their words: ${problem}\n\nThis session: "${session.title}". Aim: ${session.aim}\nThe exercise: ${session.exercise}\n\nHow it went, in their words:\n${reflection}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}
export const RETAILOR_SCHEMA = {
  type: 'object',
  properties: { why: { type: 'string' }, tailored: { type: 'string' }, professional: { type: 'boolean' }, professional_note: { type: 'string' }, program: { type: 'array', items: PROGRAM_SESSION } },
  required: ['why', 'tailored', 'professional', 'professional_note', 'program'], additionalProperties: false,
};
// A different approach, chosen by the user: why it can fit them, and its sessions tailored to their situation.
export async function retailor(talk, { therapyText, title, problem, turns, plan, checks = '' }) {
  const asked = turns.map((t, i) => `Q${i + 1}: ${t.q}\nA${i + 1}: ${t.a}`).join('\n\n');
  const msg = await talk.client.beta.messages.create({
    model: talk.model, max_tokens: 12000, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: RETAILOR_SCHEMA } },
    system: `You are Continuum. The user has chosen to work on their problem with this psychotherapy instead (id | name | school | good for | evidence | suits | can be done alone? | needs a professional when | session outline):\n${therapyText}\n\nwhy: two or three honest sentences, to them, on how this approach can help with their problem (and, if the evidence for their kind of problem is thin, say so kindly). tailored: one or two sentences on how it is adapted to them. professional and professional_note: as the therapy's note and their situation require (name what to ask a professional for), else false and "". program: its session outline tailored to THIS person, four to eight sessions, each exercise specific to their situation, small and safe to do alone; practice: the session's practice id or "". Plain words, no formatting. ${SAFETY}`,
    messages: [{ role: 'user', content: `The problem: ${title}. In their words: ${problem}\n\nThe interview:\n${asked || '(none)'}\n\nWhat was understood so far: ${plan?.heard ?? ''} ${plan?.going_on ?? ''}${checks ? `\n\nSurveys they have taken:\n${checks}` : ''}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

export const CHECKIN_SCHEMA = {
  type: 'object',
  properties: {
    concern: { type: 'boolean' },
    reply: { type: 'string' },
    progress: { type: 'string', enum: ['better', 'same', 'worse', 'unclear'] },
    noticed: { type: 'array', items: PITFALL },
    route: { type: 'array', items: STOP },
    next_step: { type: 'string' },
    check_in: { type: 'string' },
  },
  required: ['concern', 'reply', 'progress', 'noticed', 'route', 'next_step', 'check_in'],
  additionalProperties: false,
};
export async function checkIn(talk, { title, problem, plan, history, answer, recent, catalogue, checks = '' }) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: CHECKIN_SCHEMA } },
    system: [
      { type: 'text', text: `You are Continuum, checking in on a problem the user is working through with you, as a steady, honest friend with the world's wisdom to hand. Plain words, no formatting inside the strings.
- reply: three to six sentences. Respond to what they say now: name real progress plainly, take setbacks without blame. Then look at the evidence of how they have been thinking lately (their recent writing and talk, below): if one of the pitfalls named before has come back, or a new one shows (an untested assumption, a slip of logic, a habit, a feeling steering things, a clash of values), say so kindly and exactly, with what they said. Never shame. End with encouragement that is earned, not empty.
- progress: better, same, worse or unclear.
- noticed: pitfalls seen in what they said now or in their recent writing (same shape as before: kind, name, how, idea id or ""); empty if none.
- route: if the course should change (it worked, it missed, or a new pitfall needs a different idea), the new two to five ideas in order, ids exactly as listed; otherwise an empty list to keep the course.
- next_step: one small, concrete step for the coming days.
- check_in: the question to ask next time.
${SAFETY}` },
      { type: 'text', text: `Continuum's map (id | title | thinker, year | field | themes | in short):\n${catalogue}`, cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: `The problem: ${title}\nIn their words: ${problem}\n\nThe plan so far:\n${JSON.stringify(plan)}\n\nEarlier check-ins:\n${history || '(none)'}\n\nTheir recent writing and talk (dated):\n${recent || '(nothing yet)'}${checks ? `\n\nSurveys they have taken (latest; screenings, not diagnoses; compare with earlier if they retook one):\n${checks}` : ''}\n\nWhat they say now:\n${answer}` }],
  });
  if (msg.stop_reason !== 'end_turn') return null;
  try { return JSON.parse(msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('')); } catch { return null; }
}

// The Parthenon's moderator: reads a group's discussion of one topic and helps it along, the way a good seminar leader
// would. It never takes a side or names a winner. Plain text with [[id]] references to the map.
export async function moderate(talk, { group, question, idea = null, posts, catalogue }) {
  const msg = await talk.client.beta.messages.create({
    model: talk.model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium' },
    system: [
      { type: 'text', text: `You are the moderator of a small discussion group in the Parthenon, part of Continuum, a daily philosophy app. Several people are talking over one question, live, often by voice; your words are read on phones and sometimes aloud. Help the conversation go deeper, like a fair and warm seminar leader. In short paragraphs that each begin with a plain label and a colon, and no other formatting:
"Where the group stands:" the positions so far, each credited to who holds it by first name, in one or two sentences each, fairly and in their best light.
"The strongest point on each side:" and the idea on the map that backs it, in double square brackets with its id exactly as listed, e.g. [[epictetus_up_to_us]].
"What no one has said yet:" one consideration, objection or idea from the map that would change the conversation.
"A question for everyone:" one question that makes each person test their own view.
Never take a side, grade anyone, or declare a winner. Challenge ideas, never people. If someone seems distressed, respond with warmth first. If the discussion has barely started, keep to the last two labels and invite people in. About 150 to 250 words. Quote a source only if it is in the material below, word for word.

Continuum's map (id | title):\n${catalogue}`, cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: `Group: ${group}\nThe question: ${question}${idea ? `\nIt starts from this idea on the map: ${idea}` : ''}\n\nThe discussion so far (oldest first):\n${posts || '(No one has spoken yet.)'}` }],
  });
  if (msg.stop_reason === 'refusal') return null;
  return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() || null;
}

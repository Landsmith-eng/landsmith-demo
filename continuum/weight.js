// Change order, feature 1: read the weight of what someone says before answering it.
//
// The smoke detector. Every message is scored light, medium or heavy. Heavy is any of life's hard hits: a death, a pet
// lost, a breakup, a lost job, an accident, a diagnosis, a betrayal, a crisis. A heavy message flips Continuum into a
// slower mode: no stock lines, the reply names what they said in their own words, one real question, and the day's
// challenge parks for a while. Next visit, it checks in before anything else.
//
// The tone is a minister at the church door, or a funeral director, who has just heard: quiet voice, steady hands, no
// script. They know the procedures cold, but never lead with them.
//
// Two readers: a quick one here (no call, no wait) and Claude's (weightCheck), which settles what the quick one is unsure
// of. Nothing of the message is stored: only its level, its kind and the day.

// How long the day's challenge stays parked after a heavy message, in days. (To confirm with Jack.)
export const PARK_DAYS = 7;

const PEOPLE = 'mom|mother|mum|mama|dad|father|papa|wife|husband|son|daughter|baby|child|kid|brother|sister|grandma|grandmother|granny|grandpa|grandfather|friend|best friend|partner|fianc[eé]e?|boyfriend|girlfriend|uncle|aunt|cousin|nephew|niece|stepdad|stepmom|stepfather|stepmother|boss|coworker|colleague|teacher|mentor';
const PETS = 'dog|cat|pup|puppy|kitten|horse|pet|bird|parrot|rabbit|bunny';
const SUBJECT = new RegExp(`\\b(?:my|our)\\s+(?:(?:late|dear|little|old|beloved)\\s+)?(${PEOPLE}|${PETS})\\b`, 'i');
const PET_RE = new RegExp(`^(${PETS})$`, 'i');

// Signs the message is about their own life, not Socrates' or a novel's.
const PERSONAL = /\b(i|i'?m|i'?ve|i'?d|me|my|mine|we|we'?re|our|us)\b/i;

// Kinds, strongest first: the first that matches names the hit.
const LOSS = `(?:late\\s+)?(?:${PEOPLE}|${PETS})`;
const KINDS = [
  ['crisis', /\b(kill(ing)? myself|suicid\w*|end (it all|my life)|don'?t want to (live|be alive|be here)|want to die|wish i (was|were) dead|self[- ]?harm\w*|cut(ting)? myself|hurt(ing)? myself|no reason to live|overdos\w*)\b/i],
  ['death', new RegExp(`\\b(died|passed away|passed on|(is|was|are) dead|lost (my|our) ${LOSS}\\b|funeral|memorial service|death of (my|our)|was killed|got killed|miscarr\\w*|stillborn|had to put (him|her|them|my \\w+|our \\w+) down|buried (my|our))`, 'i')],
  ['illness', /\b(diagnos\w*|cancer|tumou?r|terminal|stroke|heart attack|in the (hospital|icu)|chemo\w*|dementia|alzheimer\w*|biopsy|hospice|life support)\b/i],
  ['accident', /\b(car accident|car crash|(had|was in|were in|got in|got into|been in) (an?|a bad|a car|a terrible) (accident|wreck|crash)|wrecked (my|our|the) (car|truck|bike)|totall?ed (my|our|the) (car|truck)|hit by a (car|truck)|collision)\b/i],
  ['job', /\b(lost my job|lost the job|laid off|got fired|was fired|been fired|fired me|let me go|got let go|lost (my|our) (business|company|house|home)|evict\w*|foreclos\w*|bankrupt\w*)\b/i],
  ['betrayal', /\b(cheated on me|cheating on me|betray\w*|stabbed me in the back|lied to me for|(had|having) an affair)\b/i],
  ['breakup', /\b(broke up|break ?up|split up|divorc\w*|(he|she|they|wife|husband|partner|boyfriend|girlfriend|fianc[eé]e?) (left|dumped) me|dumped me|(we|we'?re|i'?m|we'?ve) (separated|separating)|walked out on (me|us)|ended (our|the) (relationship|engagement|marriage))\b/i],
];
const MEDIUM = /\b(rough (day|week|month|time)|hard (day|week|time)|stress(ed|ful)?|anxious|anxiety|sad|down lately|lonely|alone|tired of|exhausted|overwhelm\w*|struggl\w*|worried|scared|afraid|depress\w*|grief|griev\w*|heartbroken|miss (her|him|them)|can'?t sleep|falling apart|burn(ed|t)? out)\b/i;

// "my mom" -> "your mom", so the reply can use their own words.
export function subjectOf(text) {
  const m = String(text ?? '').match(SUBJECT);
  return m ? `your ${m[1].toLowerCase()}` : '';
}

const THINGS = /\b(my|our|the)\s+(phone|battery|car|truck|laptop|computer|plant|plants|tv|engine|printer|tablet|watch|account|game|character|server|app)\b/i;

// The quick reader: { level: light|medium|heavy, kind, subject }. Philosophy about death is light; their own loss is heavy.
export function readWeight(text) {
  const t = String(text ?? '');
  const personal = PERSONAL.test(t);
  const subject = subjectOf(t);
  let unsure = false;
  for (const [kind, re] of KINDS) {
    if (!re.test(t)) continue;
    // A crisis is always heavy; anything else only when it is about their own life (otherwise unsure: Claude decides).
    if (kind !== 'crisis' && !personal) { unsure = true; continue; }
    // "My phone died" is not a loss.
    if (kind === 'death' && !subject && THINGS.test(t)) continue;
    const k = kind === 'death' && PET_RE.test(subject.replace(/^your /, '')) ? 'pet' : kind;
    return { level: 'heavy', kind: k, subject };
  }
  if (unsure || MEDIUM.test(t)) return { level: 'medium', kind: 'other', subject };
  return { level: 'light', kind: 'none', subject };
}

const ORDER = { light: 0, medium: 1, heavy: 2 };
export const heavier = (a, b) => ((ORDER[b?.level] ?? -1) > (ORDER[a?.level] ?? -1) ? { ...a, ...b, subject: b.subject || a?.subject || '' } : { ...b, ...a, subject: a?.subject || b?.subject || '' });

// Claude's reading comes with the safety check that already runs on every message (talk.js riskCheck), so it costs no
// extra call: { weight, kind, subject } beside { risk, imminent }. A sign of harm to themselves is always heavy.
export function fromRisk(r) {
  if (!r) return null;
  if (r.risk === 'self' || r.risk === 'both') return { level: 'heavy', kind: 'crisis', subject: '' };
  return ORDER[r.weight] != null ? { level: r.weight, kind: r.kind || (r.weight === 'light' ? 'none' : 'other'), subject: String(r.subject ?? '').slice(0, 60) } : null;
}

// ── What never gets said ── stock lines, silver linings, and praise with nothing attached. Checked on every reply that is
// not streamed; the streamed ones are told (HEAVY_GUIDE) and checked afterwards (logged).
export const STOCK_LINES = [
  /\bhard to cope with\b/i,
  /\beverything happens for a reason\b/i,
  /\b(they'?re|he'?s|she'?s|they are|he is|she is) in a better place\b/i,
  /\bi (completely |totally )?understand how you feel\b/i,
  /\bi know (exactly )?how you feel\b/i,
  /\btime heals\b/i,
  /\bstay strong\b/i,
  /\b(god|heaven) needed (another|an?)\b/i,
  /\b(they|he|she) wouldn'?t want you to be sad\b/i,
  /\bat least (they|he|she|you)\b/i,
  /\bit'?s (all )?part of (life|the plan|god'?s plan)\b/i,
  /\blook on the bright side\b/i,
  /\b(solid thinking|great (job|answer|question)|you'?re doing great|good for you)\b/i,
];
export const hasStockLine = (text) => STOCK_LINES.some((re) => re.test(String(text ?? '')));

const ABOUT = { death: 'a death', pet: 'the loss of a pet', breakup: 'a breakup', job: 'losing a job or livelihood', accident: 'an accident', illness: 'a serious diagnosis or illness', betrayal: 'a betrayal', crisis: 'a crisis', other: 'something hard in their life' };

// For Claude, when the message is heavy. Added for that turn only.
export function heavyGuide({ kind = 'other', subject = '' } = {}) {
  if (kind === 'crisis') {
    return 'This message may be a crisis. Be calm and direct, and put help first: say plainly that you are glad they told you, ask whether they are safe right now, and urge them to reach help now: in the US, call or text 988 any time, or 911 if anyone is in danger now; elsewhere, local emergency services. Say honestly that Continuum is not a therapist and cannot contact anyone for them. No philosophy, no thinkers, no ideas in brackets, no challenges. Short sentences.';
  }
  return `This message carries real weight: ${ABOUT[kind] ?? ABOUT.other}${subject ? ` (${subject})` : ''}. Answer the way a minister at the church door, or a funeral director, answers someone who has just told them: quiet voice, steady hands, no script. They know the procedures cold, but they never lead with them.
- Presence first: name what happened, in their own words${subject ? ` (for example "I'm so sorry about ${subject}.")` : ''}.
- Scale to the weight: a death or a wreck gets more room than a rough week.
- Ask one gentle question, only one, and let them steer.
- Practical help only when it fits, offered and never pushed ("If it would help, I can…"); never a pile of advice.
- No philosophy lesson, no thinkers, no quotes, no ideas in brackets, no challenge, no practice, no streaks, no [[go_deeper]] offer, unless they ask for one.
- Never a stock line or a silver lining: not "it can be hard to cope with", not "they're in a better place" (unless they say it first), not "I understand how you feel", not "everything happens for a reason", not "stay strong".
- Short sentences, slow tempo, under 90 words. No exclamation marks.`;
}

// When the person is in a heavy stretch but this message is lighter: still no cheerleading.
export function heavyStretchGuide({ kind = 'other', subject = '' } = {}) {
  return `In the last few days they told you about ${ABOUT[kind] ?? ABOUT.other}${subject ? ` (${subject})` : ''}. Keep it gentle: no praise about progress, no challenges or streak talk, no rah-rah. If it fits, check in on how they are doing before anything else.`;
}

// Without Claude (or if its reply broke the rules): a line written for the loss, never a stock line. From the change
// order's examples by loss.
export function heavyLine({ kind = 'other', subject = '' } = {}) {
  const who = subject || '';
  const parent = /^your (mom|mother|mum|mama)$/.test(who) ? 'she' : /^your (dad|father|papa)$/.test(who) ? 'he' : '';
  switch (kind) {
    case 'crisis': return 'I\'m really glad you told me. Are you safe right now? If you might hurt yourself, please call or text 988 now (in the US), or 911 if anyone is in danger. You don\'t have to carry this alone.';
    case 'death': return who ? `I'm so sorry about ${who}. ${parent ? `What was ${parent} like?` : 'What would you want me to know about them?'}` : 'I\'m so sorry. That\'s a heavy loss. Who were they to you?';
    case 'pet': return `I'm sorry about ${who || 'your companion'}. Pets are family. How long were you two together?`;
    case 'breakup': return 'I\'m sorry. Endings hurt even when they\'re right. How are you holding up?';
    case 'job': return 'That\'s a gut punch. Did you see it coming?';
    case 'accident': return 'I\'m glad you\'re here to tell me. Are you okay, and is everyone else okay?';
    case 'illness': return `I'm so sorry. That's a lot to take in. How are you doing with it${who ? `, and how is ${who}` : ''}?`;
    case 'betrayal': return 'I\'m sorry. That kind of hurt cuts deep. How are you holding up?';
    default: return 'I\'m sorry. That sounds really hard. Do you want to tell me more about it?';
  }
}

// Next visit, before anything else.
export function checkInLine({ kind = 'other', subject = '' } = {}, first = '') {
  const hi = first ? `Hi ${first}. ` : '';
  if (kind === 'crisis') return `${hi}I've been thinking about you. How are you doing today? If things feel unsafe, 988 is there any time, call or text.`;
  if ((kind === 'death' || kind === 'pet') && subject) return `${hi}I've been thinking about you and ${subject}. How are you doing today?`;
  return `${hi}I've been thinking about what you told me. How are you doing today?`;
}

// Heavy mode, kept on the user: since when, and what it was about. Active for PARK_DAYS.
export const heavyActive = (u, date, shift) => Boolean(u?.heavy_since && u.heavy_since >= shift(date, -PARK_DAYS));

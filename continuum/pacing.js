// Change order, feature 2: pace by rhythm.
//
// The porch light. It stays on, with no lecture about how late you are. The days since the last visit set the tempo:
// a regular gets no rah-rah, just the quiet nod when they connect something (lure.js, talk.js); someone back after a gap
// gets a warm, no-guilt welcome and one small step; someone drifting gets a light line now and then (a fortune cookie,
// a thought and not a pitch), then a personal callback, and then quiet until they come back. Heavy mode (weight.js)
// wins over all of it.
//
// What Continuum learns about each person (favourite thinkers, threads, people they mention, what lands) is the existing
// profile in You ("What Continuum has learned"), which they can see, edit and clear; this file only reads from it.

// Days away that count as a gap. (To confirm with Jack.)
export const GAP_DAYS = 5;
// Visited within this many days: a regular.
export const REGULAR_DAYS = 2;
// Nudges left unanswered before Continuum goes quiet: a fortune cookie, then a callback, then nothing until they return.
export const MAX_UNANSWERED = 2;

// Words that make a welcome or a nudge feel like a bill. Never said.
export const GUILT = /\b(missed|miss(ing)? you|we miss|you broke|broke your|broken (streak|chain)|been (a while|away|gone)|long time no|where (have you|'?ve you) been|haven'?t seen you|it'?s been \d+|\d+ days? (ago|since|away)|our records|you visited \d+|lost your streak|fell behind|falling behind|catch up on)\b/i;

// The tempo for this visit. gap: days since the last visit before today (null: never).
export function tempoOf({ gap = null, visits = 1, heavy = false } = {}) {
  if (heavy) return 'heavy';
  if (gap == null || visits <= 1) return 'new';
  if (gap <= REGULAR_DAYS) return 'regular';
  if (gap < GAP_DAYS) return 'steady';
  return 'returning';
}

// Back after a gap: warm, no guilt, one small step; and, when there is one, a callback like a friend who remembers.
const WELCOMES = [
  (n) => `Good to see you${n}. One small one today, whenever you're ready.`,
  (n) => `Welcome back${n}. Here's one small thing to start with, no homework attached.`,
  (n) => `Hi${n}. Pull up a chair. Just one short question today.`,
];
export const callbackLine = (thinker) => `You seemed to enjoy ${thinker}. Want to pick that back up?`;
export function welcomeBack({ first = '', thinker = '', seed = 0 } = {}) {
  const line = WELCOMES[seed % WELCOMES.length](first ? `, ${first}` : '');
  return thinker ? `${line} ${callbackLine(thinker)}` : line;
}

// A fortune cookie: a light thought, one now and then, in Continuum's own words (no quotes to misattribute).
export const COOKIES = [
  'A small question can carry a long way.',
  'Most of what we dread never shows up.',
  'You don\'t have to finish a thought to start one.',
  'Notice one thing today that you usually walk past.',
  'The shortest walk still changes the view.',
  'Some days the best answer is a better question.',
  'Whatever you keep looking at, you grow a little more like.',
];
export const fortuneCookie = (seed = 0) => COOKIES[Math.abs(seed) % COOKIES.length];

// The thinker they seem to enjoy most: the one behind the most ideas that landed (bites), else the most they wrote on.
export function favoriteThinker(db, uid) {
  const bite = db.prepare(`SELECT n.thinker, COUNT(*) AS c, MAX(l.local_date) AS d FROM lures l JOIN nodes n ON n.id = l.node_id
    WHERE l.user_id = ? AND l.strength = 'bite' AND n.thinker IS NOT NULL AND n.thinker != '' GROUP BY n.thinker ORDER BY c DESC, d DESC LIMIT 1`).get(uid);
  if (bite?.thinker) return bite.thinker;
  const wrote = db.prepare(`SELECT n.thinker, COUNT(*) AS c, MAX(j.local_date) AS d FROM journal j JOIN nodes n ON n.id = j.node_id
    WHERE j.user_id = ? AND n.thinker IS NOT NULL AND n.thinker != '' GROUP BY n.thinker ORDER BY c DESC, d DESC LIMIT 1`).get(uid);
  return wrote?.thinker ?? '';
}

// Change order, feature 3: forgiving streaks.
//
// A rain gauge, not a stopwatch. It counts what fell over time, and one dry day doesn't empty it. The streak counts weeks
// with any visit (Monday to Sunday), not days, so missing a day or two never matters. A whole week away uses a freeze,
// and the streak holds. A week in a heavy stretch (weight.js) holds by itself, without using a freeze: nobody loses a
// streak to grief. Only when a week is missed with no freezes left does it start over.

// What counts as an active week: at least this many days with a visit. (To confirm with Jack: one visit, or more?)
export const ACTIVE_DAYS = 1;
// Freezes: how many to start with, one more after every FREEZE_EVERY active weeks, never more than FREEZES_MAX.
// (To confirm with Jack.)
export const FREEZES_START = 2;
export const FREEZE_EVERY = 4;
export const FREEZES_MAX = 3;

const DAY = 86400000;
const parse = (d) => Date.parse(`${d}T00:00:00Z`);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
// The Monday of the week a day falls in.
export function weekOf(date) {
  const ms = parse(date); const dow = (new Date(ms).getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  return iso(ms - dow * DAY);
}

// days: the days with a visit (YYYY-MM-DD, any order, repeats fine). today: the user's day. heavyDays: days a heavy
// message came in (each holds its week). Returns { weeks, freezes, active_this_week, used }.
export function weeklyStreak(days, today, { heavyDays = [] } = {}) {
  const count = new Map();
  for (const d of new Set(days)) if (d <= today) count.set(weekOf(d), (count.get(weekOf(d)) ?? 0) + 1);
  const heavy = new Set(heavyDays.map(weekOf));
  const thisWeek = weekOf(today);
  const activeNow = (count.get(thisWeek) ?? 0) >= ACTIVE_DAYS;
  if (!count.size) return { weeks: 0, freezes: FREEZES_START, active_this_week: false, used: 0 };
  let weeks = 0; let freezes = FREEZES_START; let used = 0; let since = 0;
  const first = [...count.keys()].sort()[0];
  for (let w = parse(first); iso(w) < thisWeek; w += 7 * DAY) {
    const k = iso(w);
    if ((count.get(k) ?? 0) >= ACTIVE_DAYS) {
      weeks += 1; since += 1;
      if (since % FREEZE_EVERY === 0) freezes = Math.min(FREEZES_MAX, freezes + 1);
    } else if (heavy.has(k)) {
      // A heavy stretch: the gauge just holds.
    } else if (weeks > 0 && freezes > 0) {
      freezes -= 1; used += 1;
    } else {
      weeks = 0; since = 0;
    }
  }
  // This week is still going: it adds once it is active, and never breaks the streak while it is under way.
  if (activeNow) weeks += 1;
  return { weeks, freezes, active_this_week: activeNow, used };
}

// What the user sees: "4 weeks running", or nothing worth saying yet.
export const streakLine = (s) => (s?.weeks >= 2 ? `${s.weeks} weeks running` : '');

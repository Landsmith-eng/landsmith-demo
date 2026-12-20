// Express app for Continuum. Kept separate from server.js so tests can mount it on an in-memory DB.
import express from 'express';
import { fileURLToPath } from 'node:url';
import { existsSync, readdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, join } from 'node:path';
import { rooms } from './content/rooms.js';
import { themes } from './content/themes.js';
import { TYPES, FIELDS, RELS, REL_HELP } from './content/model.js';
import { practiceSteps, SIZES, SIZE_ORDER, ARRIVE } from './content/practice_steps.js';
import { MAX_TEXT as TTS_MAX } from './tts.js';
import { stances, BASIS } from './content/stances.js';
import { createLure, readReaction, ackFor } from './lure.js';
import { readWeight, fromRisk, heavier, heavyGuide, heavyStretchGuide, heavyLine, checkInLine, hasStockLine, heavyActive } from './weight.js';
import { tempoOf, welcomeBack, favoriteThinker } from './pacing.js';
import { weeklyStreak } from './streaks.js';
import { createSources } from './sources.js';
const { BOOKS } = await import('./content/books.js').catch(() => ({ BOOKS: {} }));
import { PATHS, ANCHORS, WHY_IDEAS, THESIS, PRACTICE_ORDER, planFor, pathById } from './content/paths.js';
import { SURVEYS, surveyById, checkAnswers } from './public/surveys.js';
import { SCHOOLS } from './content/schools.js';
// The guide to the psychotherapies (content/therapies.js); without it, plans simply have no programme.
const { THERAPIES = [], PROBLEMS = {} } = await import('./content/therapies.js').catch(() => ({}));
import { RULES as CACHE_PROBE, replyToAnswer, systemBlocks, answer, referencedIds, MAX_USER_TEXT, MODES, writeProblem, writeHomework, writeDeepDive, noteViews, moderate, askBack, summarizeTalk, writeReflection, sessionText, riskCheck, interviewStep, writePlan, checkIn, sessionReply, retailor, findHelp } from './talk.js';
// Free college courses to go further (links only); absent until content/courses.js exists.
const { COURSES = [], COURSE_LINKS = {} } = await import('./content/courses.js').catch(() => ({}));
import { computeLayouts, ERAS, eraOf, LANES, TIME_TICKS } from './map.js';
// Welcoming first questions, for a first day with nothing to go on yet: short, vivid, and open to anyone.
export const STARTERS = ['socrates_unexamined_life', 'plato_ring_of_gyges', 'nozick_experience_machine', 'singer_drowning_child', 'epictetus_up_to_us'];

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BODY = 5000;

const DAILY_PICK_TABLE = `
CREATE TABLE IF NOT EXISTS daily_pick (
  user_id INTEGER NOT NULL REFERENCES users(id),
  local_date TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  PRIMARY KEY (user_id, local_date)
)`;

export function createApp(db, { adminKey, tts = null, talk = null, talkDailyLimit = 80, probeStt = false, sourceFetch = fetch } = {}) {
  db.exec(DAILY_PICK_TABLE);
  // Why the day's card was chosen, shown on the card.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('daily_pick') WHERE name = 'why'").get()) db.exec('ALTER TABLE daily_pick ADD COLUMN why TEXT');
  const app = express();
  app.set('trust proxy', 1); // behind Render's (or a tunnel's) HTTPS proxy, links use https
  app.use(express.json({ limit: '32kb' }));

  const q = {
    userByToken: db.prepare('SELECT id, name, created_at FROM users WHERE token = ?'),
    visitDays: db.prepare("SELECT COUNT(DISTINCT local_date) AS n FROM events WHERE user_id = ? AND kind = 'open'"),
    lineCount: db.prepare('SELECT COUNT(*) AS n FROM nodes WHERE seq IS NOT NULL'),
    node: db.prepare('SELECT * FROM nodes WHERE id = ?'),
    pickFor: db.prepare('SELECT node_id, why FROM daily_pick WHERE user_id = ? AND local_date = ?'),
    savePick: db.prepare('INSERT INTO daily_pick (user_id, local_date, node_id, why) VALUES (?, ?, ?, ?)'),
    dropPick: db.prepare('DELETE FROM daily_pick WHERE user_id = ? AND local_date = ?'),
    lastWritten: db.prepare('SELECT node_id FROM journal WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1'),
    // Daily pick (concept doc): an unvisited neighbour of yesterday's node, else the next node in the starter line.
    // "Unvisited" = not written; among those, prefer ones the user hasn't already walked to and read.
    writtenOn: db.prepare('SELECT node_id FROM journal WHERE user_id = ? AND local_date = ?'),
    entry: db.prepare('SELECT body, local_date FROM journal WHERE user_id = ? AND node_id = ?'),
    writtenCount: db.prepare('SELECT COUNT(*) AS n FROM journal WHERE user_id = ?'),
    insertEntry: db.prepare('INSERT INTO journal (user_id, node_id, body, local_date) VALUES (?, ?, ?, ?)'),
    insertEvent: db.prepare('INSERT INTO events (user_id, kind, node_id, local_date) VALUES (?, ?, ?, ?)'),
    neighbours: db.prepare(`
      SELECT e.relation, e.note, e.year AS edge_year, 'in' AS dir, n.id, n.type, n.field, n.title, n.thinker, n.year
        FROM edges e JOIN nodes n ON n.id = e.from_id WHERE e.to_id = :id
      UNION ALL
      SELECT e.relation, e.note, e.year, 'out', n.id, n.type, n.field, n.title, n.thinker, n.year
        FROM edges e JOIN nodes n ON n.id = e.to_id WHERE e.from_id = :id
      ORDER BY 10`),
    journal: db.prepare(`
      SELECT n.id, n.title, n.thinker, n.field, j.body, j.local_date, r.value AS reaction FROM journal j
      JOIN nodes n ON n.id = j.node_id
      LEFT JOIN reactions r ON r.user_id = j.user_id AND r.node_id = j.node_id
      WHERE j.user_id = ? ORDER BY j.created_at, j.rowid`),
    favorites: db.prepare(`
      SELECT n.id, n.title, n.thinker, n.field, n.source_face, n.source_citation, f.created_at FROM favorites f
      JOIN nodes n ON n.id = f.node_id WHERE f.user_id = ? ORDER BY f.created_at DESC`),
    isFavorite: db.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND node_id = ?'),
    addFavorite: db.prepare('INSERT OR IGNORE INTO favorites (user_id, node_id) VALUES (?, ?)'),
    removeFavorite: db.prepare('DELETE FROM favorites WHERE user_id = ? AND node_id = ?'),
    reaction: db.prepare('SELECT value FROM reactions WHERE user_id = ? AND node_id = ?'),
    setReaction: db.prepare(`INSERT INTO reactions (user_id, node_id, value, local_date) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, node_id) DO UPDATE SET value = excluded.value, local_date = excluded.local_date`),
    // Review: entries in a date range, the nodes walked to most, and the practices those walks landed on.
    entriesBetween: db.prepare(`
      SELECT n.id, n.title, n.thinker, n.field, n.prompt, j.body, j.local_date, r.value AS reaction FROM journal j
      JOIN nodes n ON n.id = j.node_id
      LEFT JOIN reactions r ON r.user_id = j.user_id AND r.node_id = j.node_id
      WHERE j.user_id = ? AND j.local_date BETWEEN ? AND ? ORDER BY j.local_date, j.rowid`),
    walkedBetween: db.prepare(`
      SELECT n.id, n.title, n.thinker, n.field, n.type, COUNT(*) AS count FROM events v
      JOIN nodes n ON n.id = v.node_id
      WHERE v.user_id = ? AND v.kind = 'walk' AND v.local_date BETWEEN ? AND ?
      GROUP BY n.id ORDER BY count DESC, MAX(v.at) DESC`),
    // Timeline: every idea node in date order, with this user's relation to it.
    timeline: db.prepare(`
      SELECT n.id, n.title, n.thinker, n.year, n.field, n.type, n.seq, n.room, n.image,
        EXISTS (SELECT 1 FROM journal j WHERE j.user_id = :uid AND j.node_id = n.id) AS written,
        EXISTS (SELECT 1 FROM events v WHERE v.user_id = :uid AND v.kind = 'walk' AND v.node_id = n.id) AS visited
      FROM nodes n WHERE n.type != 'practice'
      ORDER BY n.year, n.seq IS NULL, n.seq, n.thinker, n.title`),
    searchable: db.prepare(`SELECT id, title, thinker, plain_face, source_face, prompt, opinions FROM nodes WHERE type != 'practice'`),
    reactionCounts: db.prepare(`
      SELECT value, COUNT(*) AS n FROM reactions WHERE user_id = ? AND local_date BETWEEN ? AND ? GROUP BY value`),
    daysActive: db.prepare(`SELECT COUNT(DISTINCT local_date) AS n FROM events WHERE user_id = ? AND local_date BETWEEN ? AND ?`),
    firstAndLast: db.prepare(`
      SELECT n.id, n.title, n.thinker, n.prompt, j.body, j.local_date FROM journal j JOIN nodes n ON n.id = j.node_id
      WHERE j.user_id = ? ORDER BY j.local_date, j.created_at`),
  };

  // The diary of discovery: notes, and what they connect to.
  const dq = {
    noteOn: db.prepare('SELECT body FROM notes WHERE user_id = ? AND node_id = ?'),
    saveNote: db.prepare(`INSERT INTO notes (user_id, node_id, body, local_date) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, node_id) DO UPDATE SET body = excluded.body, local_date = excluded.local_date, updated_at = datetime('now')`),
    deleteNote: db.prepare('DELETE FROM notes WHERE user_id = ? AND node_id = ?'),
    notes: db.prepare(`SELECT n.id, n.title, n.thinker, n.field, t.body, t.local_date, t.updated_at FROM notes t JOIN nodes n ON n.id = t.node_id
      WHERE t.user_id = ? ORDER BY t.updated_at DESC`),
    answers: db.prepare(`SELECT n.id, n.title, n.thinker, n.field, n.prompt, j.body, j.local_date, j.created_at FROM journal j
      JOIN nodes n ON n.id = j.node_id WHERE j.user_id = ? ORDER BY j.created_at DESC`),
    walked: db.prepare("SELECT DISTINCT node_id AS id FROM events WHERE user_id = ? AND kind = 'walk' AND node_id IS NOT NULL"),
    edges: db.prepare('SELECT from_id, to_id, relation, note FROM edges'),
  };

  const aq = {
    // Ideas that can be a daily card: not written on yet, not a practice, with a question.
    pool: db.prepare(`SELECT n.id, n.room, EXISTS (SELECT 1 FROM events v WHERE v.user_id = :uid AND v.kind = 'walk' AND v.node_id = n.id) AS walked
      FROM nodes n WHERE n.type != 'practice' AND n.prompt IS NOT NULL AND n.prompt != ''
        AND NOT EXISTS (SELECT 1 FROM journal j WHERE j.user_id = :uid AND j.node_id = n.id) ORDER BY n.id`),
    adaptiveCount: db.prepare('SELECT COUNT(*) AS n FROM journal WHERE user_id = ?'),
    offered: db.prepare('SELECT DISTINCT node_id FROM lures WHERE user_id = ? AND local_date < ?'),
    writtenRooms: db.prepare('SELECT DISTINCT n.room FROM journal j JOIN nodes n ON n.id = j.node_id WHERE j.user_id = ? AND n.room IS NOT NULL'),
    writtenDays: db.prepare('SELECT DISTINCT local_date FROM journal WHERE user_id = ? ORDER BY local_date DESC'),
    firstDay: db.prepare('SELECT MIN(local_date) AS d FROM journal WHERE user_id = ?'),
    metCount: db.prepare(`SELECT COUNT(*) AS n FROM (
      SELECT node_id FROM journal WHERE user_id = :uid UNION SELECT node_id FROM favorites WHERE user_id = :uid
      UNION SELECT node_id FROM notes WHERE user_id = :uid
      UNION SELECT node_id FROM events WHERE user_id = :uid AND kind = 'walk' AND node_id IS NOT NULL)`),
  };

  // Room backgrounds: public/img/rooms/<room id>.webp (or .jpg, .png). Decorative, so no alt text; picked up at start.
  const ROOM_IMG_DIR = new URL('./public/img/rooms/', import.meta.url);
  const roomBg = new Map();
  for (const r of rooms) for (const ext of ['webp', 'jpg', 'png']) {
    if (existsSync(new URL(`${r.id}.${ext}`, ROOM_IMG_DIR))) { roomBg.set(r.id, `/img/rooms/${r.id}.${ext}`); break; }
  }
  // Daily-life scenes (public/img/spares/) take turns with a room's own plate, one per day, where they fit the room.
  const SPARE_DIR = new URL('./public/img/spares/', import.meta.url);
  const ROOM_ROTATION = {
    nineteenth: ['daily_station', 'daily_bridge_rain', 'daily_laundry_yard', 'daily_fish_market'],
    twentieth: ['daily_tram_snow', 'daily_cafe_terrace', 'daily_library_steps', 'daily_bakery_window'],
    culture: ['daily_fish_market', 'daily_cafe_terrace', 'daily_laundry_yard', 'daily_bakery_window'],
    now: ['daily_station', 'daily_bridge_rain', 'daily_tram_snow', 'daily_library_steps'],
  };
  const roomRotation = new Map();
  for (const [room, names] of Object.entries(ROOM_ROTATION)) {
    const own = roomBg.get(room);
    const extra = names.filter((f) => existsSync(new URL(`${f}.webp`, SPARE_DIR))).map((f) => `/img/spares/${f}.webp`);
    if (own && extra.length) roomRotation.set(room, [own, ...extra]);
  }
  const roomBgOn = (room, date) => {
    const list = roomRotation.get(room);
    if (!list) return roomBg.get(room) ?? null;
    return list[Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000) % list.length];
  };

  // Index: which themes each idea belongs to.
  const themesByNode = new Map();
  for (const t of themes) for (const id of t.nodes) themesByNode.set(id, [...(themesByNode.get(id) ?? []), { id: t.id, name: t.name, kind: t.kind }]);
  const themesOf = (id) => themesByNode.get(id) ?? [];

  const localDate = (raw) => (typeof raw === 'string' && DATE_RE.test(raw) ? raw : new Date().toISOString().slice(0, 10));
  const shiftDate = (ymd, delta) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
  };

  // Today's card is fixed once chosen, so walking the graph mid-day can't swap it out.
  function todaysPick(uid, date) {
    const saved = q.pickFor.get(uid, date);
    // A remembered pick can go stale if that card was since written on another date (moving the test date back
    // and forth, or a clock change). Choose again rather than serve a card that is already answered.
    // (A pick saved before the rule against repeats, already offered on an earlier day, is chosen again too.)
    const stale = saved && aq.offered.all(uid, date).some((r) => r.node_id === saved.node_id);
    if (saved && !q.entry.get(uid, saved.node_id) && !stale) return saved.node_id;
    if (saved) q.dropPick.run(uid, date);
    const pick = adaptivePick(uid, date);
    if (!pick) return null;
    q.savePick.run(uid, date, pick.id, pick.why ?? null);
    lure.record(uid, date, pick.id, pick.move ?? 'other');
    return pick.id;
  }

  // Each day's card comes from the whole map, from the first day: their journey from the debates first, then the
  // user's own discoveries (the same scoring as the diary's roads), preferring ideas they have not yet read. Every
  // fifth day is a gentle challenge instead: an idea from a room they have never written in. With nothing to go on
  // yet (no debates answered, nothing written), the first days open with one of a few welcoming questions.
  function adaptivePick(uid, date) {
    // An idea already offered as the day's idea on an earlier day, and left unanswered, is not offered again: whatever
    // chose it (a conversation, a path, a journey) moves on to its next idea instead of repeating it day after day.
    const offered = new Set(aq.offered.all(uid, date).map((r) => r.node_id));
    const all = aq.pool.all({ uid }); const fresher = all.filter((n) => !offered.has(n.id));
    const pool = fresher.length ? fresher : all;
    if (!pool.length) return null;
    const d = discovery(uid, () => false);
    const fresh = pool.filter((n) => !n.walked);
    const inPool = new Set(pool.map((n) => n.id));
    // A problem they are working through comes first: the next idea on the course it set, not yet written on.
    for (const c of kq.started.all(uid)) {
      const route = JSON.parse(c.route); const k = route.findIndex((r) => inPool.has(r.id) && fresh.some((n) => n.id === r.id));
      if (k >= 0) return { id: route[k].id, move: 'route', why: `For what you are working through ("${c.title}"), step ${k + 1} of ${route.length}: ${route[k].why}` };
    }
    // A path they have committed to: on its idea days, one of the ideas that land on the practice in focus.
    const pathPick = pathIdea(uid, date, inPool, fresh);
    if (pathPick) return pathPick;
    // What they have been talking about lately comes first: an idea that bears on a view, goal or question they
    // voiced in the last week, not yet written on (fresh ones first).
    for (const v of vq.since.all(uid, shiftDay(date, -7))) {
      const ids = JSON.parse(v.ideas).filter((id) => inPool.has(id));
      const id = ids.find((x) => fresh.some((n) => n.id === x)) ?? ids[0];
      if (id) return { id, move: 'talk', why: `You talked about ${v.topic} (${v.local_date}). This idea speaks to it.` };
    }
    // Then a journey they started on the Map: its next stop not yet written on.
    const trail = trq.get.get(uid);
    if (trail) {
      const ids = JSON.parse(trail.ids); const k = ids.findIndex((id) => inPool.has(id));
      if (k >= 0) return { id: ids[k], move: 'trail', why: `On the journey you started from "${q.node.get(trail.from_id)?.title ?? 'the Map'}": stop ${k + 1} of ${ids.length}.` };
    }
    // Then their journey from the debates: the next stop they have not written on.
    for (const stop of journeyFor(uid).stops) {
      for (const [card, why] of [[stop.shares, 'makes the case that spoke to you, at its best'], [stop.differs, 'makes the other camp\'s case, at its best']]) {
        if (card && inPool.has(card.id)) return { id: card.id, move: 'journey', why: `From your journey: on "${stop.question}", this one ${why}.` };
      }
    }
    // Then the line in the water: the course, once one has started (its first lure comes from the ways below).
    const fished = lure.next(uid, date, fresh.length ? fresh : pool);
    if (fished) return fished;
    const start = startPick(uid, date, pool, fresh, d);
    return start && { ...start, move: 'start' };
  }
  function startPick(uid, date, pool, fresh, d) {
    const inPool = new Set(pool.map((n) => n.id));
    const adaptiveDays = aq.adaptiveCount.get(uid).n;
    if (!adaptiveDays && !d.met.size) {
      const start = STARTERS.filter((id) => inPool.has(id));
      if (start.length) return { id: start[hash(`${uid}|start`) % start.length], why: 'A first question, to begin anywhere.' };
    }
    if (adaptiveDays % 5 === 4) {
      const wroteIn = new Set(aq.writtenRooms.all(uid).map((r) => r.room));
      const away = (fresh.length ? fresh : pool).filter((n) => n.room && !wroteIn.has(n.room));
      if (away.length) {
        const n = away[hash(`${uid}|${date}|away`) % away.length];
        return { id: n.id, why: `A gentle challenge: you have not yet written in ${roomName.get(n.room) ?? 'this room'}. The same questions look different from here.` };
      }
    }
    for (const list of [fresh, pool]) {
      const best = d.rank(list.map((n) => n.id))[0];
      if (best) return { id: best.id, why: best.why };
    }
    const list = fresh.length ? fresh : pool;
    return { id: list[hash(`${uid}|${date}`) % list.length].id, why: null };
  }

  // ── Paths ──
  const paq = {
    active: db.prepare("SELECT * FROM path_runs WHERE user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1"),
    runs: db.prepare('SELECT * FROM path_runs WHERE user_id = ? ORDER BY id DESC LIMIT 10'),
    run: db.prepare('SELECT * FROM path_runs WHERE id = ? AND user_id = ?'),
    start: db.prepare("INSERT INTO path_runs (user_id, path_id, started, first_practice) VALUES (?, ?, ?, ?)"),
    end: db.prepare('UPDATE path_runs SET status = ?, ended = ? WHERE id = ?'),
    days: db.prepare('SELECT DISTINCT local_date FROM path_entries WHERE run_id = ? ORDER BY local_date'),
    entries: db.prepare('SELECT day, anchor, body, local_date FROM path_entries WHERE run_id = ? ORDER BY day, rowid'),
    on: db.prepare('SELECT anchor, body FROM path_entries WHERE run_id = ? AND day = ?'),
    put: db.prepare(`INSERT INTO path_entries (run_id, user_id, day, anchor, body, local_date) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (run_id, day, anchor) DO UPDATE SET body = excluded.body`),
    landing: db.prepare("SELECT n.id, n.year FROM edges e JOIN nodes n ON n.id = e.from_id WHERE e.to_id = ? AND e.relation = 'lands_on' AND n.prompt IS NOT NULL AND n.prompt != '' ORDER BY n.year, n.id"),
  };
  // Which day of the path it is: the days already practised, plus today if nothing is written yet today. Days
  // when they did not come are not counted, so a path never fails; it waits.
  function pathDay(run, date) {
    const days = paq.days.all(run.id).map((r) => r.local_date);
    const done = days.filter((d) => d < date).length;
    return Math.min(done + 1, pathById(run.path_id)?.days ?? done + 1);
  }
  function pathIdea(uid, date, inPool, fresh) {
    const run = paq.active.get(uid); if (!run) return null;
    const path = pathById(run.path_id); const day = pathDay(run, date); const plan = planFor(run.path_id, day, run.first_practice);
    if (!plan.idea) return null;
    const freshIds = new Set(fresh.map((n) => n.id));
    // Through the ideas that land on the practice, oldest first: from the first people who found it to the evidence.
    const cands = paq.landing.all(plan.focus).filter((n) => inPool.has(n.id));
    const n = cands.find((x) => freshIds.has(x.id)) ?? cands[0];
    const practice = q.node.get(plan.focus);
    return n && { id: n.id, move: 'path', why: `${path.name}, day ${day} of ${path.days}: one of the people behind "${practice?.title}".` };
  }
  function pathToday(uid, date) {
    const run = paq.active.get(uid); if (!run) return null;
    const path = pathById(run.path_id); const day = pathDay(run, date); const plan = planFor(run.path_id, day, run.first_practice);
    const said = Object.fromEntries(paq.on.all(run.id, day).map((e) => [e.anchor, e.body]));
    const anchor = (id) => ({ id, ...ANCHORS[id], answer: said[id] ?? null });
    const pick = q.pickFor.get(uid, date); const idea = pick && lq2.move(uid, date) === 'path' ? q.node.get(pick.node_id) : null;
    const focus = q.node.get(plan.focus);
    const views = plan.evening.includes('monthly') ? vq.since.all(uid, shiftDay(date, -31)).map((v) => ({ topic: v.topic, body: v.body, date: v.local_date })) : [];
    const all = [...plan.morning, ...plan.evening];
    return {
      run: run.id, id: path.id, name: path.name, days: path.days, day, started: run.started,
      practised: paq.days.all(run.id).length,
      morning: plan.morning.map(anchor), evening: plan.evening.map(anchor),
      done: { morning: plan.morning.every((a) => said[a]), evening: plan.evening.every((a) => said[a]), all: all.every((a) => said[a]) },
      focus: focus && { id: focus.id, title: focus.title, full: Boolean(plan.full) },
      idea: idea && { id: idea.id, title: idea.title, thinker: idea.thinker },
      named: said.body_am ?? null, views,
    };
  }
  // What a path came to, from the user's own entries: the days, the answers by anchor, what changed their mind.
  function pathOutcome(run) {
    const path = pathById(run.path_id); const entries = paq.entries.all(run.id);
    const by = {}; for (const e of entries) (by[e.anchor] ??= []).push({ day: e.day, body: e.body, date: e.local_date });
    return { id: path.id, name: path.name, days: path.days, started: run.started, status: run.status, ended: run.ended,
      practised: paq.days.all(run.id).length, answers: entries.length,
      anchors: Object.entries(by).map(([id, list]) => ({ id, label: ANCHORS[id]?.label ?? id, when: ANCHORS[id]?.when, list })) };
  }
  const lq2 = { move: (uid, date) => db.prepare('SELECT move FROM lures WHERE user_id = ? AND local_date = ?').get(uid, date)?.move ?? null };

  const card = (n) => ({ id: n.id, type: n.type, field: n.field, title: n.title, thinker: n.thinker, year: n.year, prompt: n.prompt, daily: n.seq != null });

  // The whole idea: its plain words, the source text, the user's entry and its links.
  function fullNode(n, uid, date = localDate()) {
    const entry = q.entry.get(uid, n.id) ?? null;
    return {
      ...card(n),
      plain_face: n.plain_face,
      source_face: n.source_face,
      source_citation: n.source_citation,
      source_url: n.source_url,
      analysis_url: n.analysis_url,
      // Both belong to the reveal: withheld until this user has written on the node, even when they walk to it.
      misreading: entry ? n.misreading : null,
      image: entry && n.image ? JSON.parse(n.image) : null,
      entry,
      note: dq.noteOn.get(uid, n.id)?.body ?? null,
      favorite: Boolean(q.isFavorite.get(uid, n.id)),
      reaction: q.reaction.get(uid, n.id)?.value ?? null,
      neighbours: q.neighbours.all({ id: n.id }),
      themes: themesOf(n.id),
      room: n.room,
      // Behind the stage: the idea's own picture once it is revealed, otherwise its room's.
      background: (entry && n.image ? JSON.parse(n.image).src : null) ?? roomBgOn(n.room, date),
      as_of: n.as_of,
      // A court case's opinions, each with the older idea it echoes (if any) resolved for linking.
      opinions: n.opinions ? JSON.parse(n.opinions).map((o) => {
        const e = o.echoes && q.node.get(o.echoes);
        return { ...o, echoes: e ? { id: e.id, title: e.title, thinker: e.thinker, field: e.field } : null };
      }) : null,
    };
  }

  app.use((req, res, next) => claudeGate(req, res, next)); // the usage governor, before any screen that starts Claude (see below)
  function auth(req, res, next) {
    const user = q.userByToken.get(req.get('x-continuum-token') ?? '');
    if (!user) return res.status(401).json({ error: 'invite_required' });
    req.user = user;
    asking.run({ uid: user.id }, next); // every call to Claude made while answering them counts toward their allowance
  }

  // The user's walk so far: which day of it this is (days they wrote, counting today), ideas met, and the current run
  // of consecutive writing days (ending today, or yesterday if today is not written yet).
  function journey(uid, date, writtenToday) {
    const days = aq.writtenDays.all(uid).map((r) => r.local_date);
    let streak = 0;
    for (let d = writtenToday ? date : shiftDay(date, -1); days.includes(d); d = shiftDay(d, -1)) streak++;
    // Change order: the forgiving streak, in weeks with any visit, with freezes, held through a heavy stretch; and not
    // mentioned at all while they are in one (quiet).
    const visited = db.prepare('SELECT DISTINCT local_date FROM events WHERE user_id = ?').all(uid).map((r) => r.local_date);
    const weekly = weeklyStreak([...visited, date], date, { heavyDays: wq.heavyDays.all(uid).map((r) => r.local_date) });
    return { day: days.length + (writtenToday ? 0 : 1), met: aq.metCount.get({ uid }).n, streak, weeks: weekly.weeks, freezes: weekly.freezes, quiet: Boolean(heavyOf(uid, date)) };
  }
  const shiftDay = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

  // ── Change order, feature 1: the weight of what they said (weight.js) ──
  // Heavy mode lives on the user: since when, and what about. While it lasts (PARK_DAYS) the day's challenge parks, the
  // opening screen checks in first, nudges go quiet and the streak is not mentioned.
  const wq = {
    add: db.prepare('INSERT INTO weights (user_id, local_date, level, kind, source) VALUES (?, ?, ?, ?, ?)'),
    user: db.prepare('SELECT heavy_since, heavy_kind, heavy_subject FROM users WHERE id = ?'),
    setHeavy: db.prepare('UPDATE users SET heavy_since = ?, heavy_kind = ?, heavy_subject = ? WHERE id = ?'),
    clear: db.prepare('UPDATE users SET heavy_since = NULL, heavy_kind = NULL, heavy_subject = NULL WHERE id = ?'),
    heavyDays: db.prepare("SELECT DISTINCT local_date FROM weights WHERE user_id = ? AND level = 'heavy'"),
  };
  function heavyOf(uid, date) {
    const u = wq.user.get(uid);
    return heavyActive(u, date, shiftDay) ? { since: u.heavy_since, kind: u.heavy_kind ?? 'other', subject: u.heavy_subject ?? '' } : null;
  }
  function markWeight(uid, date, w, source) {
    if (!w) return;
    wq.add.run(uid, date, w.level, w.kind ?? 'none', source);
    if (w.level === 'heavy') wq.setHeavy.run(date, w.kind ?? 'other', w.subject ?? '', uid);
  }
  // Before a reply is written: the quick reading, and Claude's when the quick one is unsure (at most a few seconds;
  // if it does not answer in time, the quick reading stands and Claude's is still kept when it comes).
  // risk: the safety check's promise for this message (it carries Claude's reading of the weight), or null.
  async function weigh(uid, date, text, source, risk = null, { wait = 4000 } = {}) {
    const quick = readWeight(text);
    if (!risk || quick.level === 'heavy') { markWeight(uid, date, quick, source); return quick; }
    const settle = Promise.resolve(risk).then((r) => { const final = heavier(quick, fromRisk(r)); markWeight(uid, date, final, source); return final; });
    if (quick.level === 'light') return quick; // sure enough: answer now; Claude's reading still lands in the background
    return Promise.race([settle, new Promise((r) => setTimeout(() => r(quick), wait))]);
  }
  app.post('/api/heavy/clear', auth, (req, res) => { wq.clear.run(req.user.id); res.json({ ok: true }); });

  // The welcome guide: on for a new user; remembers the step; Skip turns it off and it stays off until they turn it on in You.
  const guq = {
    get: db.prepare('SELECT guide, guide_step, guide_voice FROM users WHERE id = ?'),
    set: db.prepare('UPDATE users SET guide = ?, guide_step = ?, guide_voice = ? WHERE id = ?'),
  };
  const guideOf = (uid) => {
    const r = guq.get.get(uid) || {};
    return { on: r.guide !== 'off', step: r.guide_step ?? 0, voice: r.guide_voice !== 'off' };
  };
  app.get('/api/guide', auth, (req, res) => res.json(guideOf(req.user.id)));
  app.post('/api/guide', auth, (req, res) => {
    const b = req.body || {}, g = guideOf(req.user.id);
    if (b.step !== undefined && !(Number.isInteger(b.step) && b.step >= 0 && b.step < 50)) return res.status(400).json({ error: 'step' });
    if (typeof b.on === 'boolean') g.on = b.on;
    if (typeof b.voice === 'boolean') g.voice = b.voice;
    if (b.step !== undefined) g.step = b.step;
    guq.set.run(g.on ? 'on' : 'off', g.step, g.voice ? 'on' : 'off', req.user.id);
    res.json(g);
  });

  app.get('/api/today', auth, (req, res) => res.json(todayData(req, localDate(req.query.date))));
  function todayData(req, date) {
    const uid = req.user.id;
    const total = q.lineCount.get().n;
    const done = q.writtenCount.get(uid).n;
    const written = q.writtenOn.get(uid, date);
    let state, node;
    if (written) {
      state = 'done_today';
      node = fullNode(q.node.get(written.node_id), uid, date);
    } else {
      const pick = todaysPick(uid, date);
      state = pick ? 'write' : 'complete';
      const n = pick ? q.node.get(pick) : null;
      // The closed card carries only the picture's address (its own, or else its room's), shown faded behind the title.
      // The picture itself, with alt text and credit, belongs to the reveal after writing.
      // The synopsis and the source come first, so the question is never about something the user cannot see.
      node = n ? { ...card(n), plain_face: n.plain_face, source_citation: n.source_citation ?? null, source_url: n.source_url ?? null, analysis_url: n.analysis_url ?? null, backdrop: (n.image ? JSON.parse(n.image).src : null) ?? roomBgOn(n.room, date), why: q.pickFor.get(uid, date)?.why ?? null } : null;
    }
    // Change order (pacing): days since the last visit before today, read before this one is counted.
    const last = db.prepare('SELECT MAX(local_date) AS d FROM events WHERE user_id = ? AND local_date < ?').get(uid, date)?.d ?? null;
    const gap = last ? Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / 86400000) : null;
    q.insertEvent.run(uid, 'open', node?.id ?? null, date);
    const due = kq.due.get(uid, shiftDay(date, -CHECKIN_DAYS));
    const checkin = due ? { id: due.id, title: due.title, question: lastQuestion(due) } : null;
    // The next session of a programme, when one is ready today.
    let session = null;
    for (const c of kq.withProgram.all(uid)) {
      const p = programOf(c, JSON.parse(c.plan), date);
      if (p && !p.finished && !p.opens) { session = { id: c.id, title: c.title, therapy: p.name, n: p.current + 1, of: p.sessions.length, name: p.sessions[p.current].title }; break; }
    }
    // Days they have opened Continuum (counting today): the first few times it asks what brought them.
    const visits = q.visitDays.get(uid).n;
    const heavy = heavyOf(uid, date);
    return { name: req.user.name, state, done, total, node, journey: journey(uid, date, Boolean(written)), checkin, session, visits,
      gap, tempo: tempoOf({ gap, visits, heavy: Boolean(heavy) }), heavy: heavy && { since: heavy.since, kind: heavy.kind, subject: heavy.subject, check: checkInLine(heavy, (req.user.name ?? '').split(' ')[0]) } };
  }

  // The opening screen: one line in the water. Today's idea as a friend would put it, what the user said back (and
  // what the app said to that, often nothing), and now and then a look back over the road. Seeing it counts: a lure
  // shown and never answered is a miss.
  app.get('/api/lure', auth, (req, res) => {
    const date = localDate(req.query.date); const uid = req.user.id;
    const t = todayData(req, date);
    if (t.state === 'write' && !req.query.peek) lure.shown(uid, date); // the trainer's welcome only peeks
    const l = lure.today(uid, date);
    const first = (req.user.name ?? '').split(' ')[0];
    const nudge = lure.unseenNudge(uid); lure.seeNudges(uid);
    // Change order: in a heavy stretch the challenge parks and the screen checks in first (no nudge, dare, look back or
    // thread to pick up). Back after a gap: a warm welcome, one small step, and a callback when there is one.
    const heavy = t.heavy;
    const revisit = t.state === 'write' && !nudge && !heavy ? revisitFor(uid, date) : null;
    if (!heavy) lure.maybeSynthesize(uid, date); // in the background: ready for next time if it is due
    const welcome = t.tempo === 'returning' ? welcomeBack({ first, thinker: favoriteThinker(db, uid), seed: hash(`${uid}|${date}|back`) }) : null;
    res.json({ ...t, parked: Boolean(heavy), opener: heavy ? heavy.check : t.state === 'write' ? (welcome ?? nudge?.text ?? lure.opener(uid, date, first)) : welcome,
      reaction: t.state === 'done_today' && l?.reaction ? { text: l.reaction, ack: l.ack ?? '' } : null,
      // The trainer's welcome: a painting not seen lately, a different one most times the app is opened.
      welcome: req.query.peek ? (() => { const seen = new Set(tnq.recent.all(uid).map((r) => r.img).filter(Boolean).slice(0, 15)); const f = PAINTINGS.filter((p) => !seen.has(p)); return f[Math.floor(Math.random() * f.length)] ?? PAINTINGS[0] ?? null; })() : undefined,
      dare: req.query.peek && !heavy ? (() => { const d = tnq.openDare.get(uid, date, shiftDay(date, -3)); return d ? { id: d.id, text: d.text, date: d.local_date, practice: q.node.get(d.practice)?.title } : null; })() : undefined,
      revisit, path: (() => { const p = pathToday(uid, date); return p && { name: p.name, day: p.day, days: p.days, morning: p.done.morning, evening: p.done.evening }; })(),
      synthesis: heavy ? null : lure.unseenSynthesis(uid), nudges: { offered: lure.subscribed(uid) ? 'on' : null, answered: q.writtenCount.get(uid).n } });
  });
  // A thread to pick up from a conversation three to forty-five days old, at most every four days, each thread once.
  const rvq = {
    last: db.prepare('SELECT MAX(local_date) AS d FROM revisits WHERE user_id = ?'),
    seen: db.prepare('SELECT 1 FROM revisits WHERE user_id = ? AND talk_id = ? AND name = ?'),
    add: db.prepare('INSERT OR IGNORE INTO revisits (user_id, talk_id, name, local_date) VALUES (?, ?, ?, ?)'),
    today: db.prepare('SELECT talk_id, name FROM revisits WHERE user_id = ? AND local_date = ?'),
  };
  function revisitFor(uid, date) {
    const shown = rvq.today.get(uid, date);
    const last = rvq.last.get(uid)?.d;
    if (!shown && last && last > shiftDay(date, -4)) return null;
    for (const t of tq.list.all(uid)) {
      if (!t.summary) continue;
      const day = t.updated_at.slice(0, 10);
      if (!shown && (day > shiftDay(date, -3) || day < shiftDay(date, -45))) continue;
      const sum = JSON.parse(t.summary);
      for (const c of sum.connections ?? []) {
        const match = shown ? shown.talk_id === t.id && shown.name === c.name : !rvq.seen.get(uid, t.id, c.name);
        if (!match) continue;
        rvq.add.run(uid, t.id, c.name, date);
        return { talk: t.id, title: sum.title, date: day, name: c.name, when: c.when, link: c.link, ask: c.ask };
      }
    }
    return null;
  }

  // Paths: what there is to commit to (with examples of what it can look like, and the ideas that show why), the one
  // under way and today's part of it, and the ones done.
  app.get('/api/paths', auth, (req, res) => {
    const date = localDate(req.query.date); const uid = req.user.id;
    const why = WHY_IDEAS.map((id) => q.node.get(id)).filter(Boolean).map((n) => ({ id: n.id, title: n.title, thinker: n.thinker }));
    res.json({ thesis: THESIS, paths: PATHS, why, current: pathToday(uid, date),
      past: paq.runs.all(uid).filter((r) => r.status !== 'active').map((r) => ({ run: r.id, id: r.path_id, name: pathById(r.path_id)?.name, started: r.started, status: r.status, ended: r.ended, practised: paq.days.all(r.id).length })) });
  });
  app.post('/api/paths/start', auth, (req, res) => {
    const date = localDate(req.body?.date); const uid = req.user.id; const path = pathById(req.body?.path);
    if (!path) return res.status(400).json({ error: 'bad_path' });
    const was = paq.active.get(uid); if (was) paq.end.run('left', date, was.id);
    paq.start.run(uid, path.id, date, PRACTICE_ORDER.includes(req.body?.first) ? req.body.first : null);
    // Today's idea may change to the path's (only if today's card is not yet written).
    if (!q.writtenOn.get(uid, date)) q.dropPick.run(uid, date);
    res.json({ current: pathToday(uid, date) });
  });
  app.post('/api/paths/entry', auth, (req, res) => {
    const date = localDate(req.body?.date); const uid = req.user.id;
    const run = paq.active.get(uid); if (!run) return res.status(404).json({ error: 'no_path' });
    const day = pathDay(run, date); const plan = planFor(run.path_id, day, run.first_practice);
    const anchor = String(req.body?.anchor ?? ''); const body = typeof req.body?.body === 'string' ? req.body.body.trim().slice(0, 4000) : '';
    if (![...plan.morning, ...plan.evening].includes(anchor)) return res.status(400).json({ error: 'not_today' });
    if (!body) return res.status(400).json({ error: 'empty' });
    paq.put.run(run.id, uid, day, anchor, body, date);
    let finished = null;
    const now = pathToday(uid, date);
    if (day >= pathById(run.path_id).days && now.done.all) { paq.end.run('done', date, run.id); finished = pathOutcome(paq.run.get(run.id, uid)); }
    res.json({ current: finished ? null : now, finished });
  });
  app.post('/api/paths/stop', auth, (req, res) => {
    const run = paq.active.get(req.user.id); if (run) paq.end.run('left', localDate(req.body?.date), run.id);
    res.json({ ok: true });
  });
  app.get('/api/paths/:run', auth, (req, res) => {
    const run = paq.run.get(Number(req.params.run), req.user.id);
    if (!run) return res.status(404).json({ error: 'not_found' });
    res.json(pathOutcome(run));
  });

  // ── The trainer ──
  // One story at a time, each a real one from the map (an idea's own plain telling, with its source), each over a
  // different painting. After it, a few choices that change with the story: another (near, far, or a surprise), a way
  // to respond that fits it (what would you do, is it true of you, argue with it), and a way deeper that it actually
  // has (its original words, who argued back, where it went next, the practice it leads to, its room). Now and then
  // the trainer pushes: stay with this one, be honest, here is the strongest case against it, try it today. Every
  // choice is kept and tunes the next story; the day's own idea comes first.
  const PAINTINGS = ['rooms', 'spares', 'bright', 'nodes'].flatMap((d) => {
    try { return readdirSync(join(PUBLIC_DIR, 'img', d)).filter((f) => f.endsWith('.webp')).map((f) => `/img/${d}/${f}`); } catch { return []; }
  });
  const tnq = {
    log: db.prepare('INSERT INTO trainer_log (user_id, node_id, action, img, local_date) VALUES (?, ?, ?, ?, ?)'),
    recent: db.prepare('SELECT node_id, action, img FROM trainer_log WHERE user_id = ? ORDER BY id DESC LIMIT 120'),
    shownCount: db.prepare("SELECT COUNT(*) AS n FROM trainer_log WHERE user_id = ? AND action = 'shown'"),
    shownBefore: db.prepare("SELECT COUNT(*) AS n FROM trainer_log WHERE user_id = ? AND node_id = ? AND action = 'shown'"),
    passedToday: db.prepare("SELECT 1 FROM trainer_log WHERE user_id = ? AND node_id = ? AND action = 'more' AND local_date = ? LIMIT 1"),
    byRoom: db.prepare(`SELECT n.room, l.action, COUNT(*) AS n FROM trainer_log l JOIN nodes n ON n.id = l.node_id
      WHERE l.user_id = ? AND l.action IN ('more', 'respond', 'deeper', 'look') GROUP BY n.room, l.action`),
    edges: db.prepare('SELECT from_id, to_id, relation FROM edges WHERE from_id = ? OR to_id = ?'),
    stories: db.prepare("SELECT * FROM nodes WHERE plain_face IS NOT NULL AND plain_face != '' AND type != 'practice'"),
    // The practices that the stories they stayed with lead to, most first; and who those stories were by.
    pull: db.prepare(`SELECT e.to_id AS practice, COUNT(*) AS n FROM trainer_log l JOIN edges e ON e.from_id = l.node_id AND e.relation = 'lands_on'
      WHERE l.user_id = ? AND l.action IN ('respond', 'deeper', 'look') GROUP BY e.to_id ORDER BY n DESC, e.to_id`),
    pullWho: db.prepare(`SELECT n.thinker, MAX(l.id) AS last FROM trainer_log l JOIN edges e ON e.from_id = l.node_id AND e.relation = 'lands_on' JOIN nodes n ON n.id = l.node_id
      WHERE l.user_id = ? AND e.to_id = ? AND l.action IN ('respond', 'deeper', 'look') AND n.thinker IS NOT NULL GROUP BY n.thinker ORDER BY last DESC LIMIT 3`),
    engaged: db.prepare("SELECT COUNT(*) AS n FROM trainer_log WHERE user_id = ? AND action IN ('respond', 'deeper')"),
    lastInvite: db.prepare("SELECT MAX(local_date) AS d FROM trainer_log WHERE user_id = ? AND action = 'invite'"),
    dareToday: db.prepare('SELECT 1 FROM dares WHERE user_id = ? AND local_date = ?'),
    addDare: db.prepare('INSERT INTO dares (user_id, practice, text, local_date) VALUES (?, ?, ?, ?)'),
    openDare: db.prepare('SELECT * FROM dares WHERE user_id = ? AND did IS NULL AND local_date < ? AND local_date >= ? ORDER BY id DESC LIMIT 1'),
    answerDare: db.prepare('UPDATE dares SET did = ?, answer = ?, answered_date = ? WHERE id = ? AND user_id = ?'),
  };
  const nodeOk = (states, n) => n && !hiddenIn(states, n);
  function choicesFor(n, uid, k, states, date) {
    const pick = (arr, salt) => arr[hash(`${uid}|${n.id}|${k}|${salt}`) % arr.length];
    const near = tnq.edges.all(n.id, n.id).map((e) => ({ ...e, other: e.from_id === n.id ? e.to_id : e.from_id, out: e.from_id === n.id }))
      .filter((e) => nodeOk(states, q.node.get(e.other)));
    const opp = near.find((e) => e.relation === 'refuted');
    const next = near.find((e) => e.out && ['extended', 'taught', 'secularized', 'measured', 'echoes'].includes(e.relation));
    const prev = near.find((e) => !e.out && e.relation !== 'lands_on' && e.relation !== 'converged');
    const kin = near.find((e) => e.relation === 'converged');
    const practice = near.find((e) => e.relation === 'lands_on' && e.out);
    const more = pick([{ label: 'Another', go: 'more' }, { label: 'Something else', go: 'more' }, { label: 'Surprise me', go: 'far' },
      { label: 'Somewhere far from here', go: 'far' }, { label: `More from ${roomName.get(n.room) ?? 'this room'}`, go: 'near' }], 'more');
    const RESPOND = { dilemma: ['What would you do?'], puzzle: ['What is your answer?'], case: ['Was the court right?', 'How would you have ruled?'], quote: ['Is it true?', 'Is this true of you?', 'Argue with it'],
      work: ['What do you see in it?'], event: ['What do you make of it?'] };
    const respond = { label: pick(RESPOND[n.type] ?? ['Say what you think', 'Is this true of you?', 'Argue with it', 'Where have you seen this?'], 'respond'), go: 'respond' };
    const ways = [
      n.source_face && { label: 'Read the original words', go: 'source' },
      opp && { label: 'Who argued back?', go: 'node', id: opp.other },
      next && { label: 'Where it went next', go: 'node', id: next.other },
      prev && { label: 'Where it came from', go: 'node', id: prev.other },
      kin && { label: 'Who saw the same, elsewhere', go: 'node', id: kin.other },
      practice && { label: 'The practice it leads to', go: 'practice', id: practice.other },
      { label: 'Talk it through', go: 'talk' },
      n.room && { label: 'Walk through its room', go: 'room' },
    ].filter(Boolean);
    const deeper = pick(ways, 'deeper');
    const second = pick(ways.filter((w) => w !== deeper), 'deeper2');
    // Not always the same three: sometimes two ways deeper and no "another", sometimes the order turns.
    const shape = hash(`${uid}|${n.id}|${k}|shape`) % 6;
    const set = shape === 0 && second ? [respond, deeper, second] : shape === 1 ? [deeper, respond, more] : shape === 2 ? [more, deeper, respond] : [respond, deeper, more];
    // The push: now and then, a nudge to think harder or be honest.
    // How many stories in a row they have passed by: the push comes once, at the fourth, not every time after.
    const acts = tnq.recent.all(uid).filter((r) => r.action !== 'shown'); let run = 0;
    while (run < acts.length && acts[run].action === 'more') run += 1;
    let push = null;
    // An invitation, made of their own trail: who they keep stopping at, and the one practice those all point to; then
    // a question, so the choice of a path is theirs. At most once a week, only once they have stayed with a few, and
    // never while a path is under way.
    const pulls = paq.active.get(uid) ? [] : tnq.pull.all(uid).filter((p) => PRACTICE_ORDER.includes(p.practice));
    const lastInvite = tnq.lastInvite.get(uid)?.d;
    const invite = pulls.length && pulls[0].n >= 3 && tnq.engaged.get(uid).n >= 5 && (!lastInvite || lastInvite <= shiftDay(date, -7)) && k % 3 === 2;
    if (run === 4) push = { text: 'You have passed four by. Stay with this one for a minute: where does it touch your own life?', label: 'Stay with it', go: 'respond' };
    else if (invite) {
      const top = pulls[0]; const who = tnq.pullWho.all(uid, top.practice).map((r) => r.thinker);
      const names = who.length > 1 ? `${who.slice(0, -1).join(', ')} and ${who.at(-1)}` : who[0];
      push = { kind: 'invite', text: `Something I have noticed: you keep stopping at ${names ?? 'the same few ideas'}. Different times, different places, and they all point to one thing people actually do: "${q.node.get(top.practice)?.title}".`,
        ask: 'If you tried one of these for yourself, which would it be?', options: pulls.slice(0, 3).map((p) => ({ id: p.practice, title: q.node.get(p.practice)?.title })) };
      tnq.log.run(uid, top.practice, 'invite', null, date);
    }
    else if (practice && practiceSteps[practice.other]?.tiny && k % 4 === 1 && !tnq.dareToday.get(uid, date)) push = { kind: 'dare', text: 'A small dare, if you want one, for today:', dare: practiceSteps[practice.other].tiny, practice: practice.other, label: 'I will try it today' };
    else if (k % 6 === 5 && opp) push = { text: 'Easy to nod along. Here is the strongest case against it.', label: 'Hear it', go: 'node', id: opp.other };
    else if (k % 7 === 6 && practice) push = { text: 'Knowing it is not doing it. Ten seconds, today?', label: 'Try it', go: 'practice', id: practice.other };
    // The honest question: written for this passage by Claude when the page asks (/api/trainer/push); this plain one
    // stands in until then, or if Claude cannot be reached.
    else if (k % 5 === 4) push = { kind: 'honest', text: pick(['If you actually lived by this, what would you have to give up?', 'Do you live by this, or do you just agree with it?', 'Where in your own life do you not quite do this?'], 'push'), label: 'Answer honestly', go: 'respond' };
    return { choices: set.filter(Boolean), push };
  }
  function trainerStory(n, uid, date, { img = null, today = false, k = 0, states }) {
    return {
      id: n.id, title: n.title, thinker: n.thinker, year: n.year, type: n.type, field: n.field, room: n.room, room_name: roomName.get(n.room) ?? null,
      story: n.plain_face, prompt: n.prompt, citation: n.source_citation, url: n.source_url, analysis_url: n.analysis_url, img, today,
      saved: Boolean(voteq.saved.get(uid, n.id)), vote: voteq.get.get(uid, n.id)?.vote ?? 0,
      ...choicesFor(n, uid, k, states, date),
    };
  }
  // ── Votes, and what was read ──
  const voteq = {
    get: db.prepare('SELECT vote FROM votes WHERE user_id = ? AND node_id = ?'),
    set: db.prepare("INSERT INTO votes (user_id, node_id, vote) VALUES (?, ?, ?) ON CONFLICT(user_id, node_id) DO UPDATE SET vote = excluded.vote, at = datetime('now')"),
    clear: db.prepare('DELETE FROM votes WHERE user_id = ? AND node_id = ?'),
    saved: db.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND node_id = ?'),
    byRoom: db.prepare(`SELECT n.room, SUM(v.vote = 1) AS up, SUM(v.vote = -1) AS down FROM votes v JOIN nodes n ON n.id = v.node_id
      WHERE v.user_id = ? GROUP BY n.room`),
  };
  // Thumbs up or down on a passage (vote 1 or -1; 0 takes it back).
  app.post('/api/vote', auth, (req, res) => {
    const n = q.node.get(String(req.body?.node_id ?? '')); const vote = Number(req.body?.vote);
    if (!n || ![1, -1, 0].includes(vote)) return res.status(400).json({ error: 'bad' });
    if (vote) voteq.set.run(req.user.id, n.id, vote); else voteq.clear.run(req.user.id, n.id);
    res.json({ vote });
  });
  // What they have read, newest first: passages the trainer showed them and ideas they opened, each once (its latest
  // time), with the painting it was shown on, so it reopens as it was. q: a loose search (every word, any form of it,
  // in the title, the thinker, the passage, the field or the room).
  // (Within the same second, the later row first.)
  const recentQ = db.prepare(`SELECT node_id, MAX(at) AS at, MAX(local_date) AS date, kind, img, MAX(seq) AS seq FROM (
      SELECT node_id, at, local_date, 'story' AS kind, img, id AS seq FROM trainer_log WHERE user_id = :uid AND action = 'shown'
      UNION ALL SELECT node_id, at, local_date, 'idea' AS kind, NULL AS img, id AS seq FROM events WHERE user_id = :uid AND kind = 'walk' AND node_id IS NOT NULL)
    GROUP BY node_id ORDER BY at DESC, seq DESC LIMIT 400`);
  const stem = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/(ings?|ed|es|s|ly)$/, (m, _x, i, str) => (str.length - m.length >= 4 ? '' : m));
  app.get('/api/recent', auth, (req, res) => {
    const words = String(req.query.q ?? '').split(/\s+/).map(stem).filter((w) => w.length >= 2).slice(0, 8);
    const out = [];
    for (const r of recentQ.all({ uid: req.user.id })) {
      const n = q.node.get(r.node_id); if (!n) continue;
      if (words.length) {
        const noticed = atq.forNode.all(req.user.id, n.id).map((t) => t.themes).join(' ');
        const hay = [n.title, n.thinker, n.plain_face, n.field, roomName.get(n.room), n.source_citation, noticed].filter(Boolean).join(' ').toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
      }
      // The latest painting it was shown on (for a passage).
      const img = r.kind === 'story' ? db.prepare("SELECT img FROM trainer_log WHERE user_id = ? AND node_id = ? AND action = 'shown' AND img IS NOT NULL ORDER BY id DESC LIMIT 1").get(req.user.id, n.id)?.img ?? null : null;
      out.push({ id: n.id, title: n.title, thinker: n.thinker, date: r.date, at: r.at, kind: r.kind, img, snippet: clip(n.plain_face ?? '', 170) });
      if (out.length >= 60) break;
    }
    res.json({ items: out });
  });
  app.get('/api/trainer/next', auth, (req, res) => {
    const date = localDate(req.query.date); const uid = req.user.id;
    const from = q.node.get(String(req.query.from ?? '')); const how = String(req.query.how ?? '');
    if (from && ['more', 'near', 'far'].includes(how)) tnq.log.run(uid, from.id, 'more', null, date);
    const states = talkStates(uid, date);
    const recent = tnq.recent.all(uid);
    const shownIds = new Set(recent.filter((r) => r.action === 'shown').map((r) => r.node_id));
    let n = null; let today = false;
    // Asked for by name (who argued back, where it went next).
    const asked = q.node.get(String(req.query.id ?? ''));
    if (asked && nodeOk(states, asked)) n = asked;
    // The day's own idea first, while it is unanswered.
    if (!n && !req.query.from && !q.writtenOn.get(uid, date)) {
      // (Unless they have already moved on from it today: then it does not come back every time the app opens.)
      const pick = todaysPick(uid, date); if (pick && !tnq.passedToday.get(uid, pick, date)) { n = q.node.get(pick); today = true; lure.shown(uid, date); }
    }
    if (!n) {
      const count = {}; for (const r of tnq.byRoom.all(uid)) (count[r.room] ??= {})[r.action] = r.n;
      for (const r of voteq.byRoom.all(uid)) { const c = (count[r.room] ??= {}); c.up = r.up; c.down = r.down; }
      const lastRooms = recent.filter((r) => r.action === 'shown').slice(0, 5).map((r) => q.node.get(r.node_id)?.room);
      const cands = tnq.stories.all().filter((x) => nodeOk(states, x) && x.id !== pickToday(uid, date) && !shownIds.has(x.id));
      const pool = cands.length ? cands : tnq.stories.all().filter((x) => nodeOk(states, x) && x.id !== from?.id);
      let best = null; let score = -Infinity;
      for (const x of pool) {
        const c = count[x.room] ?? {}; const total = (c.more ?? 0) + (c.respond ?? 0) + (c.deeper ?? 0) + (c.look ?? 0) + 2;
        let v = (hash(`${uid}|${x.id}|${recent.length}`) % 1000) / 1000;
        v += 1.2 * ((c.respond ?? 0) + (c.deeper ?? 0) + .5 * (c.look ?? 0)) / total - .8 * (c.more ?? 0) / total;
        v += 1.1 * ((c.up ?? 0) - (c.down ?? 0)) / ((c.up ?? 0) + (c.down ?? 0) + 2); // what they said landed, and what did not
        if (how === 'near' && from && x.room === from.room) v += 3;
        if (how === 'far' && from && x.room !== from.room && !lastRooms.includes(x.room)) v += 3;
        if (!how && lastRooms.slice(0, 2).includes(x.room)) v -= .6;
        if (v > score) { score = v; best = x; }
      }
      n = best;
    }
    if (!n) return res.json({ story: null });
    // A different painting each time: its own, else its room's, else one not seen lately.
    const seen = new Set(recent.filter((r) => r.img).slice(0, 15).map((r) => r.img).concat(String(req.query.img ?? '')));
    const own = n.image ? JSON.parse(n.image).src : null; const roomImg = roomBgOn(n.room, date);
    const fresh = PAINTINGS.filter((p) => !seen.has(p));
    const img = [own, roomImg].find((p) => p && !seen.has(p)) ?? (fresh.length ? fresh[hash(`${uid}|${n.id}|${recent.length}`) % fresh.length] : own ?? roomImg);
    const k = tnq.shownCount.get(uid).n;
    const before = tnq.shownBefore.get(uid, n.id).n; // how many times this story has been shown before: a return, not a first meeting
    tnq.log.run(uid, n.id, 'shown', img, date);
    res.json({ story: { ...trainerStory(n, uid, date, { img, today, k, states }), seen: before } });
  });
  const pickToday = (uid, date) => q.pickFor.get(uid, date)?.node_id ?? null;
  app.post('/api/trainer/log', auth, (req, res) => {
    const action = String(req.body?.action ?? ''); const n = q.node.get(req.body?.node);
    if (!n || !['deeper', 'look', 'respond'].includes(action)) return res.status(400).json({ error: 'bad' });
    tnq.log.run(req.user.id, n.id, action, null, localDate(req.body?.date));
    res.json({ ok: true });
  });
  // ── After a passage: one thing to react to ──
  // Rotating through a personal question, a small thing to try today, and a parallel story (a real neighbouring idea on
  // the map, in its own words). Written by Claude to the user's depth when it can; otherwise from the map itself.
  const rfq = {
    today: db.prepare('SELECT * FROM reflections WHERE user_id = ? AND node_id = ? AND local_date = ? ORDER BY id DESC LIMIT 1'),
    count: db.prepare('SELECT COUNT(*) AS n FROM reflections WHERE user_id = ?'),
    add: db.prepare('INSERT INTO reflections (user_id, node_id, kind, prompt, local_date) VALUES (?, ?, ?, ?, ?)'),
    get: db.prepare('SELECT * FROM reflections WHERE id = ? AND user_id = ?'),
    answer: db.prepare("UPDATE reflections SET response = ?, skipped = ?, via = ?, answered_at = datetime('now') WHERE id = ? AND user_id = ?"),
    recent: db.prepare(`SELECT r.*, n.title FROM reflections r JOIN nodes n ON n.id = r.node_id WHERE r.user_id = ? AND r.response IS NOT NULL
      ORDER BY r.id DESC LIMIT 6`),
  };
  const REFLECT_LABEL = { question: 'Question', try: 'Try this', parallel: 'A parallel story' };
  // ── Replying to an answer ──
  // The ideas that might speak to an answer: every idea on the map they may see, scored by the words it shares with
  // what they wrote (counted twice), the question and the passage's title, plus a little for the passage's own
  // neighbours on the map; the best fourteen go to Claude to choose from.
  const REPLY_STOP = new Set(('the a an and or but of to in on at for with is are was were be been being it this that these those i you he she we they me my your our their '
    + 'as by from not no so if then than what when where how why who which do does did have has had just very really about into out up down over more most some any all '
    + 'can could would should will shall may might must its im dont also there here them him her his hers mine yours ours one get got like think thing things way much many even still').split(' '));
  const replyWords = (t) => (String(t ?? '').toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => !REPLY_STOP.has(w)).map((w) => (w.length > 5 ? w.replace(/(ings?|ed|es|s|ly)$/, '') : w));
  const storyWords = new Map(); // node id -> { title, body } word sets (the map does not change while running)
  function relatedTo(uid, date, n, text, asked) {
    const states = talkStates(uid, date);
    const want = new Map(); for (const w of [...replyWords(text), ...replyWords(text), ...replyWords(asked), ...replyWords(n.title)]) want.set(w, (want.get(w) ?? 0) + 1);
    const near = new Set(tnq.edges.all(n.id, n.id).map((e) => (e.from_id === n.id ? e.to_id : e.from_id)));
    const scored = [];
    for (const x of tnq.stories.all()) {
      if (x.id === n.id || hiddenIn(states, x)) continue;
      let ws = storyWords.get(x.id);
      if (!ws) { ws = { title: new Set(replyWords(`${x.title} ${x.thinker ?? ''}`)), body: new Set(replyWords(`${x.plain_face} ${themesOf(x.id).map((t) => t.name).join(' ')}`)) }; storyWords.set(x.id, ws); }
      let score = near.has(x.id) ? 2 : 0;
      for (const [w, k] of want) { if (ws.title.has(w)) score += 3 * k; else if (ws.body.has(w)) score += k; }
      if (score > 0) scored.push([score, x]);
    }
    return scored.sort((a, b) => b[0] - a[0]).slice(0, 14).map(([, x]) => x);
  }
  const atq = {
    add: db.prepare('INSERT INTO answer_themes (user_id, node_id, source, ref_id, themes, local_date) VALUES (?, ?, ?, ?, ?, ?)'),
    recent: db.prepare('SELECT themes FROM answer_themes WHERE user_id = ? ORDER BY id DESC LIMIT 12'),
    forNode: db.prepare('SELECT themes FROM answer_themes WHERE user_id = ? AND node_id = ?'),
  };
  // ── What Continuum has learned about them ──
  // A private, evolving picture made from what they do (nothing extra is asked of Claude to make it): themes noticed in
  // their answers, which rooms of the map land or fall flat (thumbs, answers, going deeper, passing on), the practices
  // they are drawn to, their answers in the seven great debates, how deep they like to go, and notes they add
  // themselves. They can see it, reword or remove any of it, add to it, or have it all forgotten (Settings: "What
  // Continuum has learned"). It stays with their account; it is never logged in plain text, sold or shared.
  // Forgetting everything starts it again from that moment (profile_since), without touching what they wrote.
  const lq = {
    themes: db.prepare('SELECT themes FROM answer_themes WHERE user_id = ? AND at > ? ORDER BY id DESC LIMIT 200'),
    rooms: db.prepare(`SELECT n.room, l.action, COUNT(*) AS n FROM trainer_log l JOIN nodes n ON n.id = l.node_id
      WHERE l.user_id = ? AND l.at > ? AND l.action IN ('more', 'respond', 'deeper', 'look') GROUP BY n.room, l.action`),
    votes: db.prepare(`SELECT n.room, SUM(v.vote = 1) AS up, SUM(v.vote = -1) AS down FROM votes v JOIN nodes n ON n.id = v.node_id
      WHERE v.user_id = ? AND v.at > ? GROUP BY n.room`),
    pull: db.prepare(`SELECT e.to_id AS practice, COUNT(*) AS n FROM trainer_log l JOIN edges e ON e.from_id = l.node_id AND e.relation = 'lands_on'
      WHERE l.user_id = ? AND l.at > ? AND l.action IN ('respond', 'deeper', 'look') GROUP BY e.to_id ORDER BY n DESC LIMIT 3`),
    stances: db.prepare('SELECT stance_id, agree, basis FROM stances WHERE user_id = ? AND agree != 0'),
    overrides: db.prepare('SELECT key, text FROM profile_overrides WHERE user_id = ?'),
    setOverride: db.prepare("INSERT INTO profile_overrides (user_id, key, text) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET text = excluded.text, at = datetime('now')"),
    notes: db.prepare('SELECT id, text, at FROM profile_notes WHERE user_id = ? ORDER BY id DESC'),
    addNote: db.prepare('INSERT INTO profile_notes (user_id, text) VALUES (?, ?)'),
    dropNote: db.prepare('DELETE FROM profile_notes WHERE id = ? AND user_id = ?'),
  };
  const DEPTH_NAME = { 1: 'ideas', 2: 'your life', 3: 'all the way' };
  // The safety check's verdict: only an actual finding counts (not a missing or malformed answer).
  const flaggedRisk = (r) => Boolean(r && ['self', 'others', 'both'].includes(r.risk));
  const PEOPLE_RE = /\bmy (wife|husband|partner|girlfriend|boyfriend|fianc[ée]e?|ex|son|daughter|kids|children|baby|mother-in-law|father-in-law|in-laws|mother|mom|mum|father|dad|parents|sister|brother|siblings|grandmother|grandfather|grandma|grandpa|grandson|granddaughter|aunt|uncle|cousin|niece|nephew|boss|manager|colleague|coworker|co-worker|team|employees|students|teacher|friend|best friend|friends|neighbou?r|roommate|therapist|doctor|pastor|priest|rabbi|imam|dog|cat)\b/gi;
  const PEOPLE_SAME = { mom: 'mother', mum: 'mother', dad: 'father', grandma: 'grandmother', grandpa: 'grandfather', 'co-worker': 'coworker', neighbour: 'neighbor', kids: 'children', 'fiancée': 'fiancé', fiancee: 'fiancé' };
  const pplq = { add: db.prepare("INSERT INTO people_mentioned (user_id, who) VALUES (?, ?) ON CONFLICT(user_id, who) DO UPDATE SET n = n + 1, last_at = datetime('now')"),
    all: db.prepare('SELECT who, n FROM people_mentioned WHERE user_id = ? AND last_at > ? ORDER BY n DESC, last_at DESC LIMIT 12') };
  function notePeople(uid, text) {
    const found = new Set([...String(text ?? '').matchAll(PEOPLE_RE)].map((m) => { const w = m[1].toLowerCase(); return PEOPLE_SAME[w] ?? w; }));
    for (const who of found) pplq.add.run(uid, who);
  }
  const profileSince = (uid) => usageGet.get(`profile_since:${uid}`)?.v ?? '0000';
  function profileItems(uid) {
    const since = profileSince(uid); const items = [];
    // Themes in their answers, most often noticed first.
    const seen = new Map();
    for (const r of lq.themes.all(uid, since)) { let ts = []; try { ts = JSON.parse(r.themes); } catch { /* none */ } for (const t of ts) seen.set(t, (seen.get(t) ?? 0) + 1); }
    for (const [t, n] of [...seen].sort((a, b) => b[1] - a[1]).slice(0, 8)) items.push({ key: `theme:${t}`, kind: 'theme', text: t, from: n > 1 ? `noticed in ${n} of your answers` : 'noticed in one of your answers' });
    // What lands and what falls flat, by room of the map.
    const room = {};
    for (const r of lq.rooms.all(uid, since)) (room[r.room] ??= {})[r.action] = r.n;
    for (const r of lq.votes.all(uid, since)) Object.assign((room[r.room] ??= {}), { up: r.up, down: r.down });
    const scored = Object.entries(room).map(([id, c]) => [id, 2 * (c.up ?? 0) + (c.respond ?? 0) + (c.deeper ?? 0) + .5 * (c.look ?? 0) - 2 * (c.down ?? 0) - .7 * (c.more ?? 0)]).filter(([id]) => roomName.get(id));
    for (const [id] of scored.filter(([, v]) => v >= 2).sort((a, b) => b[1] - a[1]).slice(0, 3)) items.push({ key: `lands:${id}`, kind: 'lands', text: `Ideas from ${roomName.get(id)} tend to land with you`, from: 'from what you answer, explore and give a thumbs up' });
    for (const [id] of scored.filter(([, v]) => v <= -1.5).sort((a, b) => a[1] - b[1]).slice(0, 2)) items.push({ key: `flat:${id}`, kind: 'flat', text: `Ideas from ${roomName.get(id)} often fall flat for you`, from: 'from what you pass on and give a thumbs down' });
    // The practices ("frogs") the passages they stay with lead to.
    for (const r of lq.pull.all(uid, since)) { const n = q.node.get(r.practice); if (n) items.push({ key: `practice:${n.id}`, kind: 'practice', text: `Drawn to the practice "${n.title}"`, from: 'from the passages you stay with' }); }
    // The seven great debates, where they took a side.
    for (const a of lq.stances.all(uid)) {
      const st = stances.find((x) => x.id === a.stance_id); if (!st) continue;
      const side = a.agree > 0 ? st.a : st.b;
      items.push({ key: `stance:${st.id}`, kind: 'stance', text: `On "${st.question}" you lean toward ${side.who}${Math.abs(a.agree) === 2 ? ', clearly' : ''}`, from: 'from your answers in the great debates' });
    }
    // The people in their life they have mentioned.
    for (const p of pplq.all.all(uid, since)) items.push({ key: `person:${p.who}`, kind: 'people', text: `Your ${p.who}`, from: p.n > 1 ? `mentioned ${p.n} times` : 'mentioned once' });
    // How deep to go.
    const depth = tq.userDepth.get(uid)?.depth ?? 1;
    items.push({ key: 'depth', kind: 'depth', text: `Likes to go ${depth === 1 ? 'into ideas, not private life' : depth === 2 ? 'into your own life' : 'all the way'} (depth ${depth}: ${DEPTH_NAME[depth]})`, from: 'your choice in Talk', fixed: true });
    // Their own rewording, or a removal.
    const over = new Map(lq.overrides.all(uid).map((o) => [o.key, o.text]));
    const out = items.filter((i) => !(over.has(i.key) && over.get(i.key) === null)).map((i) => (over.get(i.key) ? { ...i, text: over.get(i.key), edited: true } : i));
    for (const n of lq.notes.all(uid)) out.push({ key: `note:${n.id}`, kind: 'note', text: n.text, from: 'you told Continuum', note: n.id });
    return out;
  }
  // For Talk and replies: what has been learned, to be held loosely.
  const profileText = (uid) => profileItems(uid).filter((i) => i.kind !== 'depth').map((i) => `${i.kind === 'note' ? 'They told us: ' : ''}${i.text}`).join('; ');
  const themesText = profileText;
  app.get('/api/me/profile', auth, (req, res) => res.json({ items: profileItems(req.user.id) }));
  // Reword an item (text) or take it away (text null); a note of their own (POST note), removed by id.
  app.post('/api/me/profile/item', auth, (req, res) => {
    const key = typeof req.body?.key === 'string' ? req.body.key.slice(0, 200) : '';
    if (!key || key === 'depth' || key.startsWith('note:')) return res.status(400).json({ error: 'bad' });
    const text = typeof req.body?.text === 'string' && req.body.text.trim() ? req.body.text.trim().slice(0, 300) : null;
    lq.setOverride.run(req.user.id, key, text);
    res.json({ items: profileItems(req.user.id) });
  });
  app.post('/api/me/profile/note', auth, (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 300) : '';
    if (!text) return res.status(400).json({ error: 'bad' });
    lq.addNote.run(req.user.id, text);
    res.json({ items: profileItems(req.user.id) });
  });
  app.delete('/api/me/profile/note/:id', auth, (req, res) => { lq.dropNote.run(Number(req.params.id), req.user.id); res.json({ items: profileItems(req.user.id) }); });
  // Forget everything learned: the themes noticed and their own notes go, and the picture starts again from now (what
  // they wrote, kept and voted stays theirs, but no longer feeds it).
  app.post('/api/me/profile/forget', auth, (req, res) => {
    const uid = req.user.id;
    db.prepare('DELETE FROM answer_themes WHERE user_id = ?').run(uid);
    db.prepare('DELETE FROM profile_notes WHERE user_id = ?').run(uid);
    db.prepare('DELETE FROM profile_overrides WHERE user_id = ?').run(uid);
    db.prepare('DELETE FROM people_mentioned WHERE user_id = ?').run(uid);
    usageSet.run(`profile_since:${uid}`, new Date().toISOString().replace('T', ' ').slice(0, 19));
    res.json({ items: profileItems(uid) });
  });
  // A reply written for their answer (null without Claude, or if it fails: the short line stands in). save: keep the
  // themes noticed with the answer.
  async function answerReply({ uid, date, n, kind = 'question', asked = '', text, source, refId = null, save = true, depth = null, weight = null, risk: given = null }) {
    if (!talk) return null;
    // Change order: a heavy answer gets presence, not a lesson; in a heavy stretch, no cheerleading.
    const heavy = weight?.level === 'heavy' ? weight : null;
    const stretch = heavy ? null : heavyOf(uid, date);
    const guide = heavy ? heavyGuide(heavy) : stretch ? heavyStretchGuide(stretch) : '';
    const candidates = relatedTo(uid, date, n, text, asked);
    const practices = PRACTICE_ORDER.map((id) => q.node.get(id)).filter(Boolean);
    let out = null;
    const risk = given ?? riskCheck(talk, { text }).catch(() => null);
    try { out = await replyToAnswer(talk, { node: n, kind, asked, answer: text, depth: depth ?? tq.userDepth.get(uid)?.depth ?? 1, candidates, practices, profile: profileText(uid), guide }); }
    catch (e) { console.warn(`Answer reply: Claude failed (${e.status ?? ''} ${e.allowance ? 'allowance' : e.name ?? 'error'})`); return null; }
    if (!out?.reply) return null;
    // Never a stock line; and a heavy reply carries no links, next step or themes.
    if (hasStockLine(out.reply) && (heavy || stretch)) out.reply = heavyLine(heavy ?? stretch);
    if (heavy) { out.links = []; out.next = { kind: 'none', id: '', label: '' }; out.themes = []; }
    const flagged = await risk; const unsafe = flaggedRisk(flagged);
    if (save && !unsafe) { if (out.themes.length) atq.add.run(uid, n.id, source, refId, JSON.stringify(out.themes), date); notePeople(uid, text); }
    const title = (id) => q.node.get(id)?.title ?? '';
    return { text: out.reply, links: out.links.map((l) => ({ id: l.id, title: title(l.id), line: l.line })),
      next: out.next.kind === 'none' ? null : { kind: out.next.kind, id: out.next.id, label: out.next.label, title: title(out.next.id) }, themes: unsafe ? [] : out.themes, considered: candidates.length,
      ...(unsafe ? { safety: { risk: flagged.risk, imminent: Boolean(flagged.imminent) } } : {}) };
  }
  const reflectOut = (r) => { const p = JSON.parse(r.prompt); return { id: r.id, kind: r.kind, label: REFLECT_LABEL[r.kind], text: p.text, question: p.question, parallel: p.parallel ?? null, response: r.response, skipped: Boolean(r.skipped) }; };
  app.get('/api/trainer/reflect', auth, async (req, res) => {
    const date = localDate(req.query.date); const uid = req.user.id; const n = q.node.get(String(req.query.node ?? ''));
    if (!n) return res.status(404).json({ error: 'not_found' });
    const had = rfq.today.get(uid, n.id, date); if (had) return res.json(reflectOut(had));
    const states = talkStates(uid, date);
    const near = tnq.edges.all(n.id, n.id).map((e) => ({ rel: e.relation, other: e.from_id === n.id ? e.to_id : e.from_id }));
    const parallelNode = ['converged', 'echoes', 'extended', 'refuted', 'taught', 'measured'].map((rel) => near.find((x) => x.rel === rel))
      .map((x) => x && q.node.get(x.other)).find((x) => x && x.type !== 'practice' && x.plain_face && !hiddenIn(states, x));
    const practice = near.find((x) => x.rel === 'lands_on' && practiceSteps[x.other]?.tiny)?.other;
    const kinds = ['question', 'try', 'parallel'].filter((k) => k !== 'parallel' || parallelNode).filter((k) => k !== 'try' || talk || practice);
    const kind = kinds[rfq.count.get(uid).n % kinds.length];
    const depth = tq.userDepth.get(uid)?.depth ?? 1;
    let out = null;
    if (talk) {
      try { out = await writeReflection(talk, { kind, node: n, depth, parallel: kind === 'parallel' ? parallelNode : null }); } catch (e) { console.warn(`Reflection: Claude failed (${e.status ?? ''} ${e.name ?? 'error'})`); }
    }
    // Without Claude: from the map's own words.
    if (!out?.question) out = kind === 'question' ? { text: '', question: n.prompt || `Where have you seen "${n.title}" in your own life?` }
      : kind === 'try' ? { text: practice ? practiceSteps[practice].tiny : `Some time today, for two minutes, look for one place where "${n.title}" shows up around you.`, question: 'What did you notice?' }
        : { text: 'Another time, another place, a similar thought.', question: 'Where do the two meet in your own life, if they do?' };
    const prompt = { text: out.text ?? '', question: out.question, ...(kind === 'parallel' ? { parallel: { id: parallelNode.id, title: parallelNode.title, thinker: parallelNode.thinker, story: parallelNode.plain_face } } : {}) };
    const r = rfq.add.run(uid, n.id, kind, JSON.stringify(prompt), date);
    res.json(reflectOut(rfq.get.get(Number(r.lastInsertRowid), uid)));
  });
  app.post('/api/trainer/reflect/:id', auth, async (req, res) => {
    const date = localDate(req.body?.date); const uid = req.user.id; const r = rfq.get.get(Number(req.params.id), uid);
    if (!r) return res.status(404).json({ error: 'not_found' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > MAX_BODY) return res.status(400).json({ error: 'bad_text' });
    const skipped = req.body?.skipped === true; const via = req.body?.via === 'voice' ? 'voice' : 'typed';
    rfq.answer.run(text, skipped ? 1 : 0, via, r.id, uid);
    // Also on the idea's note (never replacing it), into the views ledger, and logged for the trainer.
    const n = q.node.get(r.node_id); const p = JSON.parse(r.prompt);
    const asked = skipped ? 'Thoughts' : `${REFLECT_LABEL[r.kind]}: ${[p.text, p.question].filter(Boolean).join(' ')}`;
    const had = dq.noteOn.get(uid, n.id)?.body;
    dq.saveNote.run(uid, n.id, `${had ? `${had}\n\n` : ''}${asked}\n${text}`.slice(0, MAX_BODY), date);
    tnq.log.run(uid, n.id, 'respond', null, date);
    noteFrom(uid, date, text, `Their answer to ${skipped ? `the passage "${n.title}"` : `"${p.question}" (${REFLECT_LABEL[r.kind]}, after "${n.title}")`}.`, 'note');
    const reply = await answerReply({ uid, date, n, kind: skipped ? 'question' : r.kind, asked: skipped ? `What do you make of "${n.title}"?` : [p.text, p.question].filter(Boolean).join(' '), text, source: 'reflect', refId: r.id });
    const rd = readReaction(text);
    res.json({ ack: reply ? '' : ackFor(rd.strength, hash(`${uid}|${r.id}|ack`)), reply, reflection: reflectOut(rfq.get.get(r.id, uid)) });
  });

  // ── Source links that do not die: checked before they are shown or opened, with Gutenberg's mirrors, Standard Ebooks
  // and the Internet Archive behind Gutenberg. Failures are logged by site and time only. ──
  const failQ = db.prepare('INSERT INTO source_failures (host, why) VALUES (?, ?)');
  const sources = createSources({ fetchImpl: sourceFetch, books: BOOKS, onFailure: (host, why) => { failQ.run(host, why); console.warn(`Source unavailable: ${host} (${why}) at ${new Date().toISOString()}`); } });
  const pageCheck = sources; // the same checker, by a name the Talk handler's own `sources` does not hide
  const UNAVAILABLE = 'Source temporarily unavailable — try again later';
  app.get('/api/source/:id', auth, async (req, res) => {
    const n = q.node.get(req.params.id);
    if (!n?.source_url) return res.status(404).json({ error: 'no_source' });
    const r = await sources.resolve(n.source_url);
    res.json(r.ok ? { ok: true, url: r.url, via: r.via, book: r.book } : { ok: false, message: UNAVAILABLE, book: r.book ?? null });
  });
  // Opening a source: the working place for it, or a plain page saying it is unavailable (never a dead link). Public:
  // sources are public pages, and the answer is cached, so it costs a check at most every fifteen minutes.
  app.get('/go/:id', async (req, res) => {
    const n = q.node.get(req.params.id);
    const r = n?.source_url ? await sources.resolve(n.source_url) : { ok: false };
    if (r.ok) return res.redirect(302, r.url);
    const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
    res.status(503).type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Source unavailable</title>
<body style="font-family:Georgia,serif;background:#0d1410;color:#e8f0e8;padding:28px;line-height:1.5"><p style="font-size:1.2rem">${UNAVAILABLE}.</p>
${n ? `<p style="opacity:.8">${esc(n.source_citation ?? n.title)}</p>` : ''}<p><a href="javascript:history.length>1?history.back():window.close()" style="color:#7fd1a8">Back to Continuum</a></p></body>`);
  });
  app.get('/admin/api/sources', (req, res, next) => admin(req, res, next), (req, res) => {
    res.json({
      by_site: db.prepare("SELECT host, COUNT(*) AS failures, MAX(at) AS last FROM source_failures WHERE at > datetime('now', '-7 days') GROUP BY host ORDER BY failures DESC").all(),
      recent: db.prepare('SELECT host, why, at FROM source_failures ORDER BY id DESC LIMIT 50').all(),
    });
  });

  // What to tell someone when Claude does not answer: plainly, and when it comes back if Anthropic said.
  function claudeTrouble(e) {
    if (e?.allowance) return `You have used this month's conversations on the ${e.allowance.name} plan. They renew on ${new Date(`${e.allowance.renews}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}, or a bigger plan opens them again now. The stories, the map and everything else still work.`;
    const m = String(e?.error?.error?.message ?? e?.message ?? '');
    if (/usage limit/i.test(m)) {
      const when = m.match(/(\d{4}-\d{2}-\d{2})/)?.[1];
      return `Talk is resting${when ? ` until ${new Date(`${when}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}` : ' for now'}: Continuum has used this month's allowance with Claude. The stories, the map and everything else still work.`;
    }
    if (e?.status === 401) return 'The Anthropic key did not work. The server window says more.';
    if (e?.status === 429 || e?.status === 529) return 'Claude is busy just now. Try again in a minute.';
    return 'Something went wrong reaching Claude. Try again in a moment.';
  }
  // ── What Claude costs ──
  // Every call is tallied by day and by kind (from the start of its instructions): calls, tokens sent, tokens written
  // to and read from the prompt cache, tokens written back (thinking included), and an estimate in dollars at the
  // model's list prices. Kept in the database (settings: usage:<date>) through restarts. Counts only, never content.
  const PRICE = { in: 4, out: 20, read: .2, write5m: 5, write1h: 8 }; // dollars per million tokens (Claude Opus 5.5)
  const asking = new AsyncLocalStorage(); // who the current request is for, so each call to Claude is counted to them
  const usageGet = db.prepare('SELECT v FROM settings WHERE k = ?'); const usageSet = db.prepare('INSERT OR REPLACE INTO settings (k, v) VALUES (?, ?)');
  const usageDay = (d) => { try { return JSON.parse(usageGet.get(`usage:${d}`)?.v ?? 'null') ?? {}; } catch { return {}; } };
  const costOf = (u) => (u.in * PRICE.in + u.out * PRICE.out + u.read * PRICE.read + u.w5 * PRICE.write5m + u.w1 * PRICE.write1h) / 1e6;
  if (talk) talk.onUsage = ({ kind, usage }) => {
    const d = new Date().toISOString().slice(0, 10); const day = usageDay(d);
    const uid = asking.getStore()?.uid;
    if (uid) {
      const w1u = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const one = costOf({ in: usage.input_tokens ?? 0, out: usage.output_tokens ?? 0, read: usage.cache_read_input_tokens ?? 0, w1: w1u,
        w5: usage.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, (usage.cache_creation_input_tokens ?? 0) - w1u) });
      gov.add.run(uid, d.slice(0, 7), one);
    }
    const k = (day[kind] ??= { calls: 0, in: 0, out: 0, read: 0, w5: 0, w1: 0 });
    const w1 = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const w5 = usage.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, (usage.cache_creation_input_tokens ?? 0) - w1);
    k.calls += 1; k.in += usage.input_tokens ?? 0; k.out += usage.output_tokens ?? 0; k.read += usage.cache_read_input_tokens ?? 0; k.w5 += w5; k.w1 += w1;
    usageSet.run(`usage:${d}`, JSON.stringify(day));
  };
  // ── The usage governor ──
  // Each person has a plan, and each plan a monthly allowance of Claude (in dollars at list prices; shown to people
  // as a share, never as money). The governor has two modes, switched on the admin page:
  //   watch (alpha testing): it measures and limits no one, and people see nothing of it;
  //   on (after alpha): near the allowance a quiet heads-up; past it, Claude rests for that person until the month
  //   turns or they move to a bigger plan, and everything else in the app goes on as before.
  // Quality is never traded down: a call either runs in full, on the same model, or does not run.
  const PLANS = [
    { id: 'free', name: 'Free', usd: 1.5, line: 'A few conversations a week, the daily idea, and everything on the map.' },
    { id: 'plus', name: 'Plus', usd: 8, line: 'A conversation most days, Thoughts on every passage, problems worked through.' },
    { id: 'deep', name: 'Deep', usd: 25, line: 'As much as a daily practice asks: long conversations, courses and programmes.' },
    { id: 'unlimited', name: 'Unlimited', usd: Infinity, line: 'No allowance (given by the owner).', hidden: true },
  ];
  const planOf = (u) => PLANS.find((p) => p.id === u?.plan) ?? PLANS[0];
  const gov = {
    add: db.prepare('INSERT INTO usage_month (user_id, month, usd, calls) VALUES (?, ?, ?, 1) ON CONFLICT(user_id, month) DO UPDATE SET usd = usd + excluded.usd, calls = calls + 1'),
    used: db.prepare('SELECT usd, calls FROM usage_month WHERE user_id = ? AND month = ?'),
    user: db.prepare('SELECT id, name, plan FROM users WHERE id = ?'),
    setPlan: db.prepare('UPDATE users SET plan = ? WHERE id = ?'),
    request: db.prepare('INSERT INTO plan_requests (user_id, plan) VALUES (?, ?)'),
    requests: db.prepare('SELECT r.plan, r.at, u.name, u.id AS user_id FROM plan_requests r JOIN users u ON u.id = r.user_id ORDER BY r.id DESC LIMIT 50'),
  };
  let govSaved = null; // the switch, read once and kept (it is checked on every request)
  const govMode = () => { if (govSaved === null) { try { govSaved = JSON.parse(usageGet.get('governor')?.v ?? 'null')?.mode === 'on' ? 'on' : 'watch'; } catch { govSaved = 'watch'; } } return govSaved; };
  const thisMonth = () => new Date().toISOString().slice(0, 7);
  const renews = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10); };
  function allowance(uid) {
    const u = gov.user.get(uid); const plan = planOf(u); const used = gov.used.get(uid, thisMonth())?.usd ?? 0;
    const share = Number.isFinite(plan.usd) ? used / plan.usd : 0;
    return { mode: govMode(), plan: plan.id, name: plan.name, share: Math.round(share * 100) / 100, over: share >= 1, near: share >= .8, renews: renews(), used };
  }
  // Past the allowance, with the governor on: no more calls for them (the client wrapper asks this before each one).
  if (talk) talk.blocked = () => { const uid = asking.getStore()?.uid; if (!uid || govMode() !== 'on') return null; const a = allowance(uid); return a.over ? a : null; };
  // The screens whose whole point is Claude say so before starting, rather than failing part-way.
  // (Only starting new work: reading a conversation, a plan or a sheet already written is never stopped.)
  const CLAUDE_ROUTES = [['POST', /^\/api\/talk$/], ['GET', /^\/api\/trainer\/reflect$/], ['POST', /^\/api\/cases(\/\d+\/(answer|start|checkin|session|approach))?$/],
    ['POST', /^\/api\/lure\/topic$/], ['POST', /^\/api\/help\/find$/]];
  function claudeGate(req, res, next) {
    if (govMode() !== 'on' || !CLAUDE_ROUTES.some(([m, re]) => m === req.method && re.test(req.path))) return next();
    const user = q.userByToken.get(req.get('x-continuum-token') ?? ''); if (!user) return next();
    const a = allowance(user.id);
    return a.over ? res.status(402).json({ error: 'allowance', allowance: { ...a, used: undefined } }) : next();
  }
  // Their own plan and how much of this month's allowance is used (a share only); the plans to choose from.
  app.get('/api/me/allowance', auth, (req, res) => {
    const a = allowance(req.user.id);
    res.json({ ...a, used: undefined, plans: PLANS.filter((p) => !p.hidden).map(({ id, name, line }) => ({ id, name, line })) });
  });
  // Asking for a bigger plan. Before payments exist, the owner sees the request on the admin page and moves them.
  app.post('/api/plan/request', auth, (req, res) => {
    const plan = PLANS.find((p) => p.id === req.body?.plan && !p.hidden); if (!plan) return res.status(400).json({ error: 'bad' });
    gov.request.run(req.user.id, plan.id);
    console.log(`Plan request: ${req.user.name} asks for ${plan.name}.`);
    res.json({ ok: true });
  });
  // The tally for the last few days: totals, the share of the prompt read from the cache, and the costliest kinds.
  app.get('/api/diag/usage', auth, (req, res) => {
    const days = Math.min(31, Math.max(1, Number(req.query.days) || 7)); const out = [];
    for (let i = 0; i < days; i++) {
      const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10); const day = usageDay(d);
      const kinds = Object.entries(day).map(([kind, u]) => ({ kind, ...u, usd: Number(costOf(u).toFixed(4)) })).sort((a, b) => b.usd - a.usd);
      if (!kinds.length) continue;
      const t = kinds.reduce((a, k) => ({ calls: a.calls + k.calls, in: a.in + k.in, out: a.out + k.out, read: a.read + k.read, w5: a.w5 + k.w5, w1: a.w1 + k.w1 }), { calls: 0, in: 0, out: 0, read: 0, w5: 0, w1: 0 });
      const prompt = t.in + t.read + t.w5 + t.w1;
      out.push({ date: d, calls: t.calls, usd: Number(costOf(t).toFixed(3)), cached_share: prompt ? Number((t.read / prompt).toFixed(2)) : 0, kinds: kinds.slice(0, 8) });
    }
    res.json({ prices_per_million: PRICE, days: out });
  });
  // Does the prompt cache work on this account? The same ~1,700-token instructions sent twice: the first writes them
  // to the cache, the second should read them back. About two cents.
  app.get('/api/diag/cache', auth, async (req, res) => {
    if (!talk) return res.json({ ok: false, why: 'no ANTHROPIC_API_KEY on the server' });
    const system = [{ type: 'text', text: `${CACHE_PROBE}\n\nProbe ${new Date().toISOString().slice(0, 13)}`, cache_control: { type: 'ephemeral' } }];
    const call = () => talk.client.beta.messages.create({ model: talk.model, max_tokens: 20, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', output_config: { effort: 'low' }, system, messages: [{ role: 'user', content: 'Say OK.' }] });
    try {
      const a = await call(); const b = await call();
      const pick = (m) => ({ written: m.usage.cache_creation_input_tokens ?? 0, read: m.usage.cache_read_input_tokens ?? 0, uncached: m.usage.input_tokens });
      res.json({ ok: true, first: pick(a), second: pick(b), caching: (b.usage.cache_read_input_tokens ?? 0) > 0 });
    } catch (e) { res.json({ ok: false, status: e.status ?? null, message: String(e.error?.error?.message ?? e.message ?? '').slice(0, 300) }); }
  });
  // Is Claude reachable? One tiny call, the same way the app makes them; reports only the status and Anthropic's own
  // error message (no one's content). For diagnosing "Something went wrong reaching Claude".
  app.get('/api/diag/claude', auth, async (req, res) => {
    if (!talk) return res.json({ ok: false, why: 'no ANTHROPIC_API_KEY on the server' });
    const t0 = Date.now();
    try {
      const msg = await talk.client.beta.messages.create({ model: talk.model, max_tokens: 20, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', messages: [{ role: 'user', content: 'Say OK.' }] });
      res.json({ ok: true, model: talk.model, served: msg.model, stop: msg.stop_reason, ms: Date.now() - t0 });
    } catch (e) {
      res.json({ ok: false, model: talk.model, status: e.status ?? null, type: e.error?.error?.type ?? e.name, message: String(e.error?.error?.message ?? e.message ?? '').slice(0, 300), ms: Date.now() - t0 });
    }
  });

  const frozenSystem = new Map(); // conversation|day -> its instructions (see /api/talk)
  // The honest question for one passage, in plain words: concrete, specific to it, short (kept for the day).
  const honestCache = new Map();
  app.get('/api/trainer/push', auth, async (req, res) => {
    const date = localDate(req.query.date); const uid = req.user.id; const n = q.node.get(String(req.query.node ?? ''));
    if (!n) return res.status(404).json({ error: 'not_found' });
    const key = `${uid}|${n.id}|${date}`;
    if (honestCache.has(key)) return res.json({ text: honestCache.get(key) });
    let text = null;
    if (talk) {
      try {
        const msg = await talk.client.beta.messages.create({
          model: talk.model, max_tokens: 600, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', output_config: { effort: 'low' },
          system: `Continuum, a philosophy app, has just shown its user a short passage. Write ONE question that pushes them, kindly, to be honest with themselves about it: does their own life match what this passage says? Make it concrete and specific to this passage, in plain everyday words, about something they actually do, own, say or avoid. Under twenty words. No abstractions ("take this seriously", "live this"), no jargon, no lecturing, no exclamation marks. American English. Example, for Singer's drowning child: "If Singer is right, what's one thing you bought this month you'd have to give up?" ${{ 1: 'Keep it about ideas and choices, not their private life.', 2: 'It may touch their own experience.', 3: 'It may touch feelings and relationships, kindly.' }[tq.userDepth.get(uid)?.depth ?? 1]} Answer with the question only.`,
          messages: [{ role: 'user', content: `"${n.title}"${n.thinker ? ` (${n.thinker})` : ''}. ${n.plain_face}` }],
        });
        if (msg.stop_reason === 'end_turn') text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim().replace(/^["“]|["”]$/g, '') || null;
      } catch (e) { console.warn(`Honest question: Claude failed (${e.status ?? ''} ${e.name ?? 'error'})`); }
    }
    if (text) honestCache.set(key, text);
    res.json({ text });
  });

  // Dares: taken today, asked about next time.
  app.post('/api/trainer/dare', auth, (req, res) => {
    const date = localDate(req.body?.date); const p = String(req.body?.practice ?? ''); const text = practiceSteps[p]?.tiny;
    if (!text) return res.status(400).json({ error: 'bad_practice' });
    if (!tnq.dareToday.get(req.user.id, date)) tnq.addDare.run(req.user.id, p, text, date);
    tnq.log.run(req.user.id, p, 'deeper', null, date);
    res.json({ ok: true });
  });
  app.post('/api/trainer/dare/:id', auth, (req, res) => {
    const date = localDate(req.body?.date); const did = req.body?.did === true ? 1 : req.body?.did === false ? 0 : null;
    if (did === null) return res.status(400).json({ error: 'did_required' });
    const answer = typeof req.body?.answer === 'string' ? req.body.answer.trim().slice(0, 2000) || null : null;
    const r = tnq.answerDare.run(did, answer, date, Number(req.params.id), req.user.id);
    if (!r.changes) return res.status(404).json({ error: 'not_found' });
    res.json({ ack: did ? ackFor('bite', hash(`${req.user.id}|${req.params.id}`)) || 'Good. That is how it starts.' : 'Fair. Tomorrow is another go, if you want it.' });
  });

  // A response to a story that is not the day's own: added to the user's note on that idea (never replacing it).
  app.post('/api/trainer/respond', auth, async (req, res) => {
    const date = localDate(req.body?.date); const uid = req.user.id; const n = q.node.get(req.body?.node);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!n) return res.status(404).json({ error: 'not_found' });
    if (!text || text.length > MAX_BODY) return res.status(400).json({ error: 'bad_text' });
    const had = dq.noteOn.get(uid, n.id)?.body;
    const q2 = typeof req.body?.question === 'string' ? req.body.question.slice(0, 200) : '';
    dq.saveNote.run(uid, n.id, `${had ? `${had}\n\n` : ''}${q2 ? `${q2} ` : ''}${text}`.slice(0, MAX_BODY), date);
    tnq.log.run(uid, n.id, 'respond', null, date);
    noteFrom(uid, date, text, `Their response to "${n.title}"${q2 ? ` (asked: ${q2})` : ''}.`, 'note');
    const risk = talk ? riskCheck(talk, { text }).catch(() => null) : null;
    const weight = await weigh(uid, date, text, 'answer', risk);
    const reply = await answerReply({ uid, date, n, asked: q2, text, source: 'respond', weight, risk });
    const r = readReaction(text);
    res.json({ ack: reply ? '' : weight.level === 'heavy' ? heavyLine(weight) : ackFor(r.strength, hash(`${uid}|${n.id}|${date}|ack`), n), reply });
  });
  // The reply alone, for an answer already kept elsewhere (the day's idea, answered through its own route).
  app.post('/api/trainer/reply', auth, async (req, res) => {
    const date = localDate(req.body?.date); const uid = req.user.id; const n = q.node.get(req.body?.node);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!n || !text || text.length > MAX_BODY) return res.status(400).json({ error: 'bad' });
    const q2 = typeof req.body?.question === 'string' ? req.body.question.slice(0, 200) : '';
    // The answer itself was weighed when it was kept (/api/respond); read it again here without keeping it twice.
    const today = heavyOf(uid, date);
    const weight = today?.since === date ? { level: 'heavy', kind: today.kind, subject: today.subject } : readWeight(text);
    const reply = await answerReply({ uid, date, n, asked: q2, text, source: 'today', weight });
    res.json({ reply, ack: reply ? '' : weight.level === 'heavy' ? heavyLine(weight) : ackFor(readReaction(text).strength, hash(`${uid}|${n.id}|${date}|ack`), n) });
  });
  // For trying the replies out: before (the short line it used to give) and after, for an answer to a passage's
  // question, nothing kept. depth: 1 to 3 (else theirs).
  app.post('/api/diag/answer-reply', auth, async (req, res) => {
    const date = localDate(req.body?.date); const uid = req.user.id; const n = q.node.get(req.body?.node);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 2000) : '';
    if (!n || !text) return res.status(400).json({ error: 'bad' });
    const depth = [1, 2, 3].includes(Number(req.body?.depth)) ? Number(req.body.depth) : null;
    const before = ackFor(readReaction(text).strength, hash(`${uid}|${n.id}|${date}|ack`)) || '(no reply: silence)';
    const after = await answerReply({ uid, date, n, asked: String(req.body?.question ?? n.prompt ?? ''), text, source: 'diag', save: false, depth });
    res.json({ passage: n.title, question: String(req.body?.question ?? n.prompt ?? ''), answer: text, before, after });
  });

  // Something else on their mind: today's line goes there instead (until they have answered today's).
  app.post('/api/lure/topic', auth, async (req, res) => {
    const date = localDate(req.body?.date); const uid = req.user.id;
    const topic = typeof req.body?.topic === 'string' ? req.body.topic.trim().slice(0, 300) : '';
    if (!topic) return res.status(400).json({ error: 'topic_required' });
    if (q.writtenOn.get(uid, date)) return res.status(409).json({ error: 'already_answered_today' });
    const id = await lure.forTopic(topic, aq.pool.all({ uid }));
    if (!id) return res.json({ found: false });
    q.dropPick.run(uid, date);
    q.savePick.run(uid, date, id, `You said ${topic.length > 60 ? `${topic.slice(0, 60)}…` : topic} was on your mind.`);
    lure.record(uid, date, id, 'topic', topic);
    lure.shown(uid, date);
    res.json({ found: true, ...todayData(req, date), opener: lure.opener(uid, date) });
  });
  app.post('/api/lure/seen', auth, (req, res) => {
    const id = Number(req.body?.synthesis);
    if (id) lure.seeSynthesis(req.user.id, id);
    res.json({ ok: true });
  });
  // The road so far: every lure, how it went, and the looks back.
  app.get('/api/road', auth, (req, res) => {
    const date = localDate(req.query.date); const s = lure.course(req.user.id, date);
    res.json({ stops: s.rows.map((r) => ({ id: r.node_id, title: r.title, thinker: r.thinker, date: r.local_date, room: roomName.get(r.room) ?? null, move: r.move,
      outcome: r.strength ?? (r.shown_at && r.local_date < date ? 'miss' : null), reaction: r.reaction })).reverse(),
    syntheses: lure.syntheses(req.user.id) });
  });
  // Nudges: the phone's push subscription, given only when the user says yes.
  app.get('/api/push/key', auth, async (req, res) => res.json({ key: await lure.publicKey(), on: lure.subscribed(req.user.id) }));
  app.post('/api/push', auth, (req, res) => {
    if (!lure.subscribe(req.user.id, req.body?.subscription, req.body?.tz)) return res.status(400).json({ error: 'bad_subscription' });
    res.json({ on: true });
  });
  app.delete('/api/push', auth, (req, res) => { lure.unsubscribe(req.user.id, req.body?.endpoint); res.json({ on: lure.subscribed(req.user.id) }); });

  app.post('/api/respond', auth, async (req, res) => {
    const { node_id: nodeId, body } = req.body ?? {};
    const date = localDate(req.body?.date);
    const uid = req.user.id;
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text) return res.status(400).json({ error: 'empty_response' });
    if (text.length > MAX_BODY) return res.status(400).json({ error: 'too_long' });
    if (q.writtenOn.get(uid, date)) return res.status(409).json({ error: 'already_answered_today' });
    if (q.entry.get(uid, nodeId) || todaysPick(uid, date) !== nodeId) return res.status(409).json({ error: 'not_todays_node' });
    q.insertEntry.run(uid, nodeId, text, date);
    db.prepare("INSERT OR IGNORE INTO recall (user_id, node_id, step, due_date) VALUES (?, ?, 0, date(?, '+1 day'))").run(uid, nodeId, date);
    q.insertEvent.run(uid, 'respond', nodeId, date);
    const answered = q.node.get(nodeId);
    noteFrom(uid, date, text, `Their answer to "${answered.prompt}" (on "${answered.title}"), written before reading it.`, 'answer');
    // Only an answer the quick reader is unsure of is sent to Claude to be read (the day's answer has no reply of its own).
    const weight = await weigh(uid, date, text, 'respond', talk && readWeight(text).level === 'medium' ? riskCheck(talk, { text }).catch(() => null) : null);
    const { ack } = lure.reacted(uid, date, nodeId, text, weight.level === 'heavy' ? heavyLine(weight) : null);
    res.json({ node: fullNode(answered, uid, date), ack, ...(weight.level === 'heavy' ? { heavy: true } : {}) });
  });

  // The rabbit hole: any node opens fully, with no bottom enforced. The one exception is today's
  // unwritten card, which stays closed so the user still writes before they read.
  app.get('/api/node/:id', auth, (req, res) => {
    const node = q.node.get(req.params.id);
    if (!node) return res.status(404).json({ error: 'not_found' });
    const uid = req.user.id;
    const date = localDate(req.query.date);
    if (!q.writtenOn.get(uid, date) && q.pickFor.get(uid, date)?.node_id === node.id) {
      return res.json({ node: card(node), today: true });
    }
    q.insertEvent.run(uid, 'walk', node.id, date);
    res.json({ node: fullNode(node, uid, date) });
  });

  app.post('/api/event', auth, (req, res) => {
    const { kind, node_id: nodeId } = req.body ?? {};
    if (kind !== 'flip') return res.status(400).json({ error: 'bad_kind' });
    q.insertEvent.run(req.user.id, kind, typeof nodeId === 'string' ? nodeId : null, localDate(req.body?.date));
    res.json({ ok: true });
  });

  // ── Their data, theirs to take or erase ──
  // Every table that holds a user's rows (found from the schema, so a table added later is never missed).
  const userTables = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
    .filter((t) => t !== 'users' && db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(t, 'user_id'));
  const SECRET_COLUMNS = { push_subs: ['keys', 'endpoint'] };
  app.get('/api/me/export', auth, (req, res) => {
    const uid = req.user.id; const out = { exported_at: new Date().toISOString(), you: { name: req.user.name, since: req.user.created_at } };
    for (const t of userTables()) {
      const rows = db.prepare(`SELECT * FROM ${t} WHERE user_id = ?`).all(uid);
      if (!rows.length) continue;
      out[t] = rows.map((r) => {
        const x = { ...r }; delete x.user_id; for (const c of SECRET_COLUMNS[t] ?? []) delete x[c];
        if (t === 'talks') { x.conversation = transcript(JSON.parse(x.messages)); delete x.messages; x.summary = x.summary && JSON.parse(x.summary); }
        return x;
      });
    }
    out.case_sessions = db.prepare('SELECT s.* FROM case_sessions s JOIN cases c ON c.id = s.case_id WHERE c.user_id = ?').all(uid);
    res.set('content-disposition', `attachment; filename="continuum-${new Date().toISOString().slice(0, 10)}.json"`);
    res.type('application/json').send(JSON.stringify(out, null, 2));
  });
  // Delete everything: every row of theirs, then the account. A group they started passes to another member (or goes, if
  // they were its only one). Nothing is kept, except in the nightly backups, which roll off within fourteen days.
  app.post('/api/me/delete', auth, (req, res) => {
    if (String(req.body?.confirm ?? '').trim().toLowerCase() !== 'delete') return res.status(400).json({ error: 'confirm_required' });
    const uid = req.user.id;
    db.exec('BEGIN');
    try {
      for (const g of db.prepare('SELECT id FROM groups WHERE created_by = ?').all(uid)) {
        const heir = db.prepare('SELECT user_id FROM group_members WHERE group_id = ? AND user_id != ? ORDER BY joined_at LIMIT 1').get(g.id, uid);
        if (heir) db.prepare('UPDATE groups SET created_by = ? WHERE id = ?').run(heir.user_id, g.id);
        else {
          db.prepare('DELETE FROM posts WHERE topic_id IN (SELECT id FROM topics WHERE group_id = ?)').run(g.id);
          db.prepare('DELETE FROM topics WHERE group_id = ?').run(g.id);
          db.prepare('DELETE FROM group_members WHERE group_id = ?').run(g.id);
          db.prepare('DELETE FROM groups WHERE id = ?').run(g.id);
        }
      }
      db.prepare('UPDATE topics SET created_by = (SELECT created_by FROM groups WHERE groups.id = topics.group_id) WHERE created_by = ?').run(uid);
      db.prepare('DELETE FROM case_sessions WHERE case_id IN (SELECT id FROM cases WHERE user_id = ?)').run(uid);
      db.prepare('DELETE FROM path_entries WHERE run_id IN (SELECT id FROM path_runs WHERE user_id = ?)').run(uid);
      for (const t of userTables()) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(uid);
      db.prepare('DELETE FROM users WHERE id = ?').run(uid);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); console.warn(`Delete account failed: ${e.message}`); return res.status(500).json({ error: 'delete_failed' }); }
    res.json({ deleted: true });
  });

  // The user's own details: only their name is kept. They can correct it here (it shows in greetings and the Parthenon).
  app.get('/api/me', auth, (req, res) => res.json({ name: req.user.name, since: req.user.created_at.slice(0, 10) }));
  app.post('/api/me', auth, (req, res) => {
    const name = personName(req.body?.name); if (!name) return res.status(400).json({ error: 'name_required' });
    renameUser.run(name, req.user.id);
    res.json({ name });
  });

  app.get('/api/journal', auth, (req, res) => {
    res.json({ journal: q.journal.all(req.user.id), favorites: q.favorites.all(req.user.id) });
  });

  // A discovery note on any idea: one per idea, editable; saving an empty note removes it.
  app.post('/api/note', auth, (req, res) => {
    const { node_id: nodeId, body } = req.body ?? {};
    const date = localDate(req.body?.date);
    if (!q.node.get(nodeId)) return res.status(404).json({ error: 'not_found' });
    const text = typeof body === 'string' ? body.trim() : '';
    if (text.length > MAX_BODY) return res.status(400).json({ error: 'too_long' });
    if (text) dq.saveNote.run(req.user.id, nodeId, text, date); else dq.deleteNote.run(req.user.id, nodeId);
    res.json({ note: text || null });
  });
  // After a note: one question back, to learn about themselves and the idea. What they say to it is added to the note.
  app.post('/api/note/question', auth, async (req, res) => {
    const n = q.node.get(req.body?.node_id);
    const note = dq.noteOn.get(req.user.id, n?.id)?.body;
    if (!n || !note) return res.status(404).json({ error: 'not_found' });
    if (!talk) return res.json({ question: null });
    try {
      const question = await askBack(talk, { note: clip(note, 3000), idea: n, views: viewsText(req.user.id) });
      res.json({ question });
    } catch (e) { console.warn(`Asking back: ${e.status ?? ''} ${e.message}`); res.json({ question: null }); }
  });
  app.post('/api/note/reply', auth, (req, res) => {
    const { node_id: nodeId, question, reply } = req.body ?? {};
    const old = dq.noteOn.get(req.user.id, nodeId)?.body;
    const said = typeof reply === 'string' ? reply.trim() : '';
    if (!old || !said || typeof question !== 'string') return res.status(400).json({ error: 'bad_reply' });
    const date = localDate(req.body?.date);
    const body = `${old}\n\nContinuum asked: ${clip(question, 400)}\nI said: ${said}`.slice(0, MAX_BODY);
    dq.saveNote.run(req.user.id, nodeId, body, date);
    noteFrom(req.user.id, date, said, `Their reply to the question "${clip(question, 300)}", asked after their note on "${q.node.get(nodeId)?.title}".`, 'note');
    res.json({ note: body });
  });

  // Thread sentences for the diary: which side of the link comes first, and the verb.
  const THREAD = {
    taught: ['a', 'taught', 'b'], extended: ['b', 'built on', 'a'], refuted: ['b', 'argued against', 'a'],
    converged: ['a', 'and', 'b', 'reached the same idea separately'], measured: ['b', 'put to the test', 'a'],
    secularized: ['b', 'kept the practice of', 'a'], lands_on: ['a', 'lands on the practice', 'b'], echoes: ['b', 'echoes', 'a'],
  };
  const STOP = new Set(('about above after again against among because before being below between could didn doesn during every '
    + 'from have having into itself just like make more most much myself never only other ought ourselves over really same '
    + 'should since some such than that their them themselves then there these they thing things think this those through '
    + 'under until very what when where which while whom whose will with would your yours yourself always maybe still '
    + 'something someone anything nothing everything people person world life lives being kind sort part seems seem today '
    + 'idea ideas whole first last also even well good great little lot back come comes take takes makes made know knows').split(' '));
  // Words of five letters or more, minus common ones, as stem -> the word as written ("choices" and "choice" match).
  const words = (text) => {
    const out = new Map();
    for (const w of text.toLowerCase().match(/\p{L}{5,}/gu) ?? []) {
      const stem = w.replace(/(ies|es|s)$/, (m) => (m === 'ies' ? 'y' : ''));
      if (!STOP.has(w) && !STOP.has(stem) && stem.length >= 4 && !out.has(stem)) out.set(stem, w);
    }
    return out;
  };

  // What the user has met and written, and a ranking of other ideas by how well they follow from it: links to what
  // they met, the themes of what they wrote about, and the words they used in their own notes and answers. Each
  // ranked idea comes with the reason, in their terms. hidden(id) = a daily card not reached yet (never counted).
  function discovery(uid, hidden) {
    const answers = dq.answers.all(uid);
    const notes = dq.notes.all(uid);
    const kept = q.favorites.all(uid);
    // How much each idea they met seems to matter: wrote or noted (3), kept (2), walked (1).
    const met = new Map();
    const bump = (id, w) => { if (!hidden(id)) met.set(id, Math.max(met.get(id) ?? 0, w)); };
    for (const r of dq.walked.all(uid)) bump(r.id, 1);
    for (const r of kept) bump(r.id, 2);
    for (const r of [...answers, ...notes]) bump(r.id, 3);
    const title = (id) => q.node.get(id)?.title;
    const edges = dq.edges.all();
    const writings = [...notes.map((n) => ({ ...n, kind: 'note' })), ...answers.map((a) => ({ ...a, kind: 'answer' }))];
    const vocab = new Map(); // stem -> { word as they wrote it, the writing it came from (most recent first) }
    for (const w of writings) for (const [stem, word] of words(w.body)) if (!vocab.has(stem)) vocab.set(stem, { word, from: w });
    const themeWeight = new Map();
    for (const w of writings) for (const t of themesOf(w.id)) themeWeight.set(t.id, (themeWeight.get(t.id) ?? 0) + 1);
    const rank = (ids) => ids.filter((id) => !met.has(id)).map((id) => {
      const n = q.node.get(id);
      let score = 0; const links = [];
      for (const ed of edges) {
        const other = ed.from_id === id ? ed.to_id : ed.to_id === id ? ed.from_id : null;
        if (other && met.has(other)) { score += met.get(other) >= 3 ? 2 : 1; links.push(other); }
      }
      const shared = themesOf(id).filter((t) => themeWeight.has(t.id)).sort((x, y) => themeWeight.get(y.id) - themeWeight.get(x.id));
      score += 1.5 * Math.min(2, shared.length);
      const own = words(`${n.title} ${n.plain_face}`);
      const hits = [...vocab.keys()].filter((w) => own.has(w));
      score += 2.5 * Math.min(2, hits.length); // their own words count most
      let why = null;
      const linked = [...new Set(links)].sort((x, y) => met.get(y) - met.get(x));
      if (hits.length) {
        const { word, from } = vocab.get(hits[0]);
        why = `You wrote "${word}" in your ${from.kind} on "${from.title}". This idea takes that word somewhere new.`;
      } else if (linked.length >= 2) why = `It connects "${title(linked[0])}" and "${title(linked[1])}", two ideas you have met.`;
      else if (linked.length) why = `It is linked to "${title(linked[0])}", which you ${met.get(linked[0]) >= 3 ? 'wrote about' : 'met'}.`;
      else if (shared.length) why = `Another answer to "${shared[0].name}", a question your writing keeps returning to.`;
      return { id, title: n.title, thinker: n.thinker, year: n.year, field: n.field, type: n.type, score, why, byWords: hits.length > 0 };
    }).filter((r) => r.score > 0 && r.why).sort((x, y) => y.score - x.score || x.id.localeCompare(y.id));
    return { answers, notes, kept, met, edges, title, rank };
  }

  // The diary of discovery: everything the user has written, the links they have found between the ideas they met,
  // and new roads, chosen from their own notes. Daily cards not yet reached are never suggested or named.
  app.get('/api/diary', auth, (req, res) => {
    const uid = req.user.id; const date = localDate(req.query.date);
    const entries = mapEntries(uid, date);
    const state = new Map(entries.map((e) => [e.id, e.state]));
    const { answers, notes, kept, met, edges, title, rank } = discovery(uid, (id) => state.get(id) === 'upcoming');

    // Threads: links between two ideas they have met, the ones they wrote about first.
    const threads = edges.filter((e) => met.has(e.from_id) && met.has(e.to_id))
      .sort((x, y) => (met.get(y.from_id) + met.get(y.to_id)) - (met.get(x.from_id) + met.get(x.to_id)))
      .slice(0, 8).map((e) => {
        const [first, verb, second, after] = THREAD[e.relation] ?? ['a', 'connects to', 'b'];
        const side = (k) => { const id = k === 'a' ? e.from_id : e.to_id; return { id, title: title(id) }; };
        return { first: side(first), verb, second: side(second), after: after ?? null, note: e.note };
      });

    // Roads: ideas not yet opened. Lead with the best one found through their own words, then the strongest others.
    const ranked = rank(entries.filter((e) => e.state === 'unseen').map((e) => e.id));
    const lead = ranked.find((r) => r.byWords);
    const roads = [lead, ...ranked.filter((r) => r !== lead)].filter(Boolean).slice(0, 3).map(({ byWords, ...r }) => r);

    // Entries: answers, notes, kept lines and highlights, newest first.
    const highlights = hq.all.all(uid);
    const items = [
      ...answers.map((a) => ({ kind: 'answer', id: a.id, title: a.title, thinker: a.thinker, field: a.field, prompt: a.prompt, body: a.body, date: a.local_date, at: a.created_at })),
      ...notes.map((n) => ({ kind: 'note', id: n.id, title: n.title, thinker: n.thinker, field: n.field, body: n.body, date: n.local_date, at: n.updated_at })),
      ...kept.map((f) => ({ kind: 'kept', id: f.id, title: f.title, thinker: f.thinker, field: f.field, body: firstLine(f.source_face) || f.title, date: f.created_at.slice(0, 10), at: f.created_at })),
      ...highlights.map((x) => ({ kind: 'highlight', hid: x.hid, id: x.id, title: x.title, thinker: x.thinker, field: x.field, body: x.body, date: x.created_at.slice(0, 10), at: x.created_at })),
    ].sort((x, y) => (y.date + y.at).localeCompare(x.date + x.at));
    const views = vq.recent.all(uid, 80).map((v) => ({ id: v.id, kind: v.kind, topic: v.topic, body: v.body, date: v.local_date, source: v.source }));
    res.json({ counts: { met: met.size, notes: notes.length, answers: answers.length, kept: kept.length + highlights.length }, roads, threads, entries: items, views, experience: experienceOf(uid) });
  });
  // A noted view can be taken out of the ledger (it was noted wrongly, or the user would rather it were not kept).
  app.delete('/api/views/:id', auth, (req, res) => {
    vq.drop.run(Number(req.params.id), req.user.id);
    res.json({ ok: true });
  });

  // "Keep this line": a favourite is a source passage the user wants to find again.
  app.post('/api/favorite', auth, (req, res) => {
    const { node_id: nodeId, on } = req.body ?? {};
    if (!q.node.get(nodeId)) return res.status(404).json({ error: 'not_found' });
    if (on === false) q.removeFavorite.run(req.user.id, nodeId); else q.addFavorite.run(req.user.id, nodeId);
    res.json({ favorite: on !== false });
  });

  // A highlight: any words the user chose on an idea's page and kept. The same words are kept once.
  const hq = {
    add: db.prepare('INSERT INTO highlights (user_id, node_id, body) VALUES (?, ?, ?)'),
    has: db.prepare('SELECT id FROM highlights WHERE user_id = ? AND node_id = ? AND body = ?'),
    drop: db.prepare('DELETE FROM highlights WHERE id = ? AND user_id = ?'),
    all: db.prepare(`SELECT h.id AS hid, n.id, n.title, n.thinker, n.field, h.body, h.created_at FROM highlights h JOIN nodes n ON n.id = h.node_id
      WHERE h.user_id = ? ORDER BY h.created_at DESC`),
  };
  app.post('/api/highlight', auth, (req, res) => {
    const { node_id: nodeId } = req.body ?? {};
    const text = typeof req.body?.text === 'string' ? req.body.text.replace(/\s+/g, ' ').trim() : '';
    if (!q.node.get(nodeId)) return res.status(404).json({ error: 'not_found' });
    if (text.length < 2 || text.length > 2000) return res.status(400).json({ error: 'bad_text' });
    const id = hq.has.get(req.user.id, nodeId, text)?.id ?? Number(hq.add.run(req.user.id, nodeId, text).lastInsertRowid);
    res.json({ id });
  });
  app.delete('/api/highlight/:id', auth, (req, res) => {
    hq.drop.run(Number(req.params.id), req.user.id);
    res.json({ ok: true });
  });

  // One question after reading: did the source change your mind? The answer steers the suggested next step.
  app.post('/api/reaction', auth, (req, res) => {
    const { node_id: nodeId, value } = req.body ?? {};
    const date = localDate(req.body?.date);
    if (!['changed', 'somewhat', 'unchanged'].includes(value)) return res.status(400).json({ error: 'bad_value' });
    if (!q.entry.get(req.user.id, nodeId)) return res.status(409).json({ error: 'write_first' });
    q.setReaction.run(req.user.id, nodeId, value, date);
    res.json({ reaction: value });
  });

  // Review of a span of days (default 7; 0 = everything): what you wrote, where you walked, what landed.
  app.get('/api/review', auth, (req, res) => {
    const uid = req.user.id;
    const to = localDate(req.query.date);
    const days = Number.isInteger(Number(req.query.days)) ? Number(req.query.days) : 7;
    const from = days > 0 ? shiftDate(to, 1 - days) : '0000-00-00';
    const walked = q.walkedBetween.all(uid, from, to);
    const counts = Object.fromEntries(q.reactionCounts.all(uid, from, to).map((r) => [r.value, r.n]));
    const line = q.firstAndLast.all(uid);
    res.json({
      from: days > 0 ? from : null, to, days,
      days_active: q.daysActive.get(uid, from, to).n,
      entries: q.entriesBetween.all(uid, from, to),
      walked: walked.filter((n) => n.type !== 'practice').slice(0, 8),
      practices: walked.filter((n) => n.type === 'practice'),
      reactions: { changed: counts.changed ?? 0, somewhat: counts.somewhat ?? 0, unchanged: counts.unchanged ?? 0 },
      bookends: line.length >= 2 ? { first: line[0], last: line[line.length - 1] } : null,
    });
  });

  // Timeline of everyone on the map. Daily cards the user has not reached yet keep their idea hidden (thinker and
  // year only, not clickable) so the daily practice still starts with writing; today's card links to Today.
  // Every idea with this user's relation to it. Daily cards not yet reached keep their idea hidden.
  function mapEntries(uid, date) {
    const todayId = q.writtenOn.get(uid, date) ? null : todaysPick(uid, date);
    return q.timeline.all({ uid }).map((n) => {
      const daily = n.seq != null;
      const state = n.written ? 'written' : n.id === todayId ? 'today' : n.visited ? 'visited' : 'unseen';
      const hidden = state === 'upcoming';
      return {
        id: n.id, thinker: n.thinker, year: n.year, field: n.field, type: n.type, room: n.room, daily, state,
        title: hidden ? null : n.title,
        // A daily card's picture, faded on its gallery tile, once the user has reached that card.
        backdrop: !hidden && n.image ? JSON.parse(n.image).src : null,
      };
    });
  }

  const practiceEntry = (id) => {
    const n = q.node.get(id);
    return n && n.type === 'practice'
      ? { id: n.id, title: n.title, thinker: null, year: null, field: 'practice', type: 'practice', daily: false, state: 'unseen' }
      : null;
  };

  app.get('/api/timeline', auth, (req, res) => {
    res.json({ nodes: mapEntries(req.user.id, localDate(req.query.date)), rooms });
  });

  // The Map: every idea on the walls laid out two ways (by influence, by meaning), worked out once at start-up.
  const mapQ = {
    nodes: db.prepare(`SELECT id, title, thinker, year, plain_face, prompt, field, room FROM nodes WHERE type != 'practice'`),
    edges: db.prepare(`SELECT e.from_id, e.to_id, e.relation FROM edges e JOIN nodes a ON a.id = e.from_id JOIN nodes b ON b.id = e.to_id
      WHERE a.type != 'practice' AND b.type != 'practice'`),
    // The road walked: each idea in the order first met (written about, or walked to).
    road: db.prepare(`SELECT node_id, MIN(d) AS d FROM (
        SELECT node_id, local_date AS d FROM journal WHERE user_id = :uid
        UNION ALL SELECT node_id, local_date AS d FROM events WHERE user_id = :uid AND kind = 'walk' AND node_id IS NOT NULL)
      GROUP BY node_id ORDER BY d, node_id`),
    fuzzy: db.prepare(`SELECT node_id FROM recall WHERE user_id = ? AND step = 0 AND last_date IS NOT NULL`),
  };
  const mapEdges = mapQ.edges.all();
  const trq = {
    get: db.prepare('SELECT from_id, ids, local_date FROM trails WHERE user_id = ?'),
    set: db.prepare(`INSERT INTO trails (user_id, from_id, ids, local_date) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET from_id = excluded.from_id, ids = excluded.ids, local_date = excluded.local_date`),
    drop: db.prepare('DELETE FROM trails WHERE user_id = ?'),
  };
  // Start a journey from the Map: up to six ideas in order (never today's unwritten card). It replaces any earlier one.
  app.post('/api/trail', auth, (req, res) => {
    const uid = req.user.id; const date = localDate(req.body?.date);
    const states = new Map(mapEntries(uid, date).map((e) => [e.id, e.state]));
    const from = String(req.body?.from_id ?? '');
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(String)
      .filter((id, i, a) => a.indexOf(id) === i && q.node.get(id) && states.get(id) !== 'today').slice(0, 6);
    if (!q.node.get(from) || !ids.length) return res.status(400).json({ error: 'bad_trail' });
    trq.set.run(uid, from, JSON.stringify(ids), date);
    // Let the journey lead from today, if today's card is not written yet.
    if (!q.writtenOn.get(uid, date)) q.dropPick.run(uid, date);
    res.json({ ok: true });
  });
  app.delete('/api/trail', auth, (req, res) => { trq.drop.run(req.user.id); res.json({ ok: true }); });
  const layouts = computeLayouts(mapQ.nodes.all(), mapEdges, themes);
  let lineOf = null; // each idea's first sentence, made on first use (firstLine is defined further down)
  app.get('/api/map', auth, (req, res) => {
    const uid = req.user.id;
    lineOf ??= new Map(mapQ.nodes.all().map((n) => [n.id, firstLine(n.plain_face).split(/(?<=[.!?])\s/)[0]]));
    const entries = mapEntries(uid, localDate(req.query.date));
    const hidden = new Set(entries.filter((n) => n.state === 'upcoming').map((n) => n.id));
    const fuzzy = new Set(mapQ.fuzzy.all(uid).map((r) => r.node_id));
    res.json({
      eras: ERAS.map(({ id, name }) => ({ id, name })),
      rooms: rooms.map(({ id, name }) => ({ id, name })),
      nodes: entries.map((n) => ({
        id: n.id, title: n.title, thinker: hidden.has(n.id) ? null : n.thinker, year: hidden.has(n.id) ? null : n.year,
        field: n.field ?? 'philosophy', room: n.room, state: n.state, era: hidden.has(n.id) ? null : eraOf(n.year),
        line: hidden.has(n.id) ? null : lineOf.get(n.id) ?? null, fuzzy: fuzzy.has(n.id),
        influence: layouts.influence[n.id], semantic: layouts.semantic[n.id], time: layouts.time[n.id],
      })),
      lanes: LANES.map((l, i) => ({ ...l, y: +(.05 + (i / LANES.length) * .9).toFixed(4), h: +(.9 / LANES.length).toFixed(4) })), ticks: TIME_TICKS,
      edges: mapEdges.map((e) => ({ from: e.from_id, to: e.to_id, relation: e.relation })),
      road: mapQ.road.all({ uid }).map((r) => r.node_id).filter((id) => !hidden.has(id)),
      trail: (() => { const t = trq.get.get(uid); return t ? { from: t.from_id, ids: JSON.parse(t.ids), since: t.local_date } : null; })(),
    });
  });

  // The index: themes, conflicts and dilemmas with the ideas they link, in date order.
  app.get('/api/themes', auth, (req, res) => {
    const byId = new Map(mapEntries(req.user.id, localDate(req.query.date)).map((n) => [n.id, n]));
    res.json({
      themes: themes.map((t) => ({
        id: t.id, kind: t.kind, name: t.name, question: t.question,
        // Practices are not on the gallery walls (no date) but belong in their themes, after the dated ideas.
        nodes: t.nodes.map((id) => byId.get(id) ?? practiceEntry(id)).filter(Boolean)
          .sort((a, b) => (a.year ?? Infinity) - (b.year ?? Infinity)),
      })),
    });
  });

  // Search across the index and every idea: titles, thinkers, both faces, prompts and court opinions. Ideas on
  // daily cards not yet reached are left out of the matches (they still show, hidden, inside their themes).
  app.get('/api/search', auth, (req, res) => {
    const raw = String(req.query.q ?? '').trim().toLowerCase().slice(0, 80);
    if (raw.length < 2) return res.json({ q: raw, themes: [], ideas: [] });
    const words = raw.split(/\s+/).filter(Boolean);
    const has = (text) => { const t = (text ?? '').toLowerCase(); return words.every((w) => t.includes(w)); };
    const entries = new Map(mapEntries(req.user.id, localDate(req.query.date)).map((n) => [n.id, n]));
    const themeHits = themes.filter((t) => has(`${t.name} ${t.question} ${t.kind}`))
      .map((t) => ({ id: t.id, kind: t.kind, name: t.name, question: t.question, count: t.nodes.length }));
    const ideaHits = [];
    for (const n of q.searchable.all()) {
      const e = entries.get(n.id);
      if (!e || e.state === 'upcoming') continue;
      const strong = has(`${n.title} ${n.thinker}`);
      const where = strong ? null : [['plain_face', 'the plain face'], ['source_face', 'the source'], ['prompt', 'the question'], ['opinions', 'a court opinion']]
        .find(([col]) => has(n[col]))?.[1];
      if (strong || where) ideaHits.push({ ...e, matched: where ?? 'title', rank: strong ? 0 : 1 });
    }
    ideaHits.sort((a, b) => a.rank - b.rank || a.year - b.year);
    res.json({ q: raw, themes: themeHits, ideas: ideaHits.slice(0, 40).map(({ rank, ...rest }) => rest) });
  });

  // ── Practice: wisdom is easy, practice is hard ────────────────────────────────────────────────────────────
  // A small daily exercise built from what the user keeps. The practice is chosen from the lines they kept (and,
  // more weakly, what they wrote on and walked to) by the practices those ideas land on; with no signal yet it is the
  // day's practice. Its size grows with the habit and shrinks after a gap, so the first step is always small.
  const pq = {
    practices: db.prepare("SELECT id, title, plain_face FROM nodes WHERE type = 'practice' ORDER BY id"),
    landings: db.prepare(`
      SELECT e.to_id AS practice, e.from_id AS node,
        EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = :uid AND f.node_id = e.from_id) AS kept,
        EXISTS (SELECT 1 FROM journal j WHERE j.user_id = :uid AND j.node_id = e.from_id) AS wrote,
        EXISTS (SELECT 1 FROM events v WHERE v.user_id = :uid AND v.kind = 'walk' AND v.node_id = e.from_id) AS walked
      FROM edges e WHERE e.relation = 'lands_on'`),
    logs: db.prepare('SELECT local_date, practice_id, size, seconds FROM practice_log WHERE user_id = ? AND local_date <= ? ORDER BY local_date DESC LIMIT 60'),
    logOn: db.prepare('SELECT practice_id, size, seconds, intention FROM practice_log WHERE user_id = ? AND local_date = ?'),
    saveLog: db.prepare(`INSERT INTO practice_log (user_id, local_date, practice_id, size, seconds, intention) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, local_date) DO UPDATE SET practice_id = excluded.practice_id, size = excluded.size,
        seconds = excluded.seconds, intention = excluded.intention, created_at = datetime('now')`),
    openDays: db.prepare("SELECT COUNT(DISTINCT local_date) AS n FROM events WHERE user_id = ? AND kind = 'open' AND local_date BETWEEN ? AND ?"),
    keptFor: db.prepare(`
      SELECT n.id, n.title, n.thinker, n.source_face FROM favorites f JOIN nodes n ON n.id = f.node_id
      WHERE f.user_id = :uid AND (:practice IS NULL OR EXISTS (SELECT 1 FROM edges e WHERE e.from_id = n.id AND e.to_id = :practice AND e.relation = 'lands_on'))
      ORDER BY f.created_at DESC, n.id`),
  };
  // The line kept that goes with a practice: a different one of their kept lines each day (not always the newest).
  const keptOn = (uid, practice, date) => {
    const all = pq.keptFor.all({ uid, practice });
    return all.length ? all[Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000) % all.length] : null;
  };
  const WEEKDAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  const firstLine = (t) => (t ?? '').replace(/^(Summary|Short quotation) \([^)]*\):\s*/, '').split(/\s*…\s*|\n\n/)[0];

  function practicePlan(uid, date) {
    const practices = pq.practices.all();
    const weekday = WEEKDAY[new Date(`${date}T12:00:00Z`).getUTCDay()];
    const ofDay = practices.find((p) => p.plain_face.startsWith(`${weekday}'s practice`)) ?? practices[0];
    const logs = pq.logs.all(uid, date);
    const today = pq.logOn.get(uid, date);
    // Choose: what the user keeps counts three times, what they wrote on twice, where they walked once.
    const score = new Map(practices.map((p) => [p.id, 0]));
    for (const l of pq.landings.all({ uid })) if (score.has(l.practice)) score.set(l.practice, score.get(l.practice) + 3 * l.kept + 2 * l.wrote + l.walked);
    const lastDone = new Map(); for (const l of logs) if (!lastDone.has(l.practice_id)) lastDone.set(l.practice_id, l.local_date);
    const ranked = [...practices].sort((a, b) => score.get(b.id) - score.get(a.id)
      || (lastDone.get(a.id) ?? '') .localeCompare(lastDone.get(b.id) ?? ''));
    let chosen = today ? practices.find((p) => p.id === today.practice_id) : ranked[0];
    let reason = 'kept';
    if (!today && score.get(ranked[0].id) === 0) { chosen = ofDay; reason = 'weekday'; }
    // Don't repeat yesterday's practice when another is nearly as strong: variety keeps it alive.
    if (!today && reason === 'kept' && logs[0] && daysBetween(logs[0].local_date, date) === 1 && logs[0].practice_id === chosen.id) {
      const alt = ranked.find((p) => p.id !== chosen.id && score.get(p.id) >= score.get(chosen.id) - 2);
      if (alt) chosen = alt;
    }
    // Size: the habit ladder.
    const past = logs.filter((l) => l.local_date < date);
    let streak = 0;
    for (let i = 0, d = today ? date : past[0]?.local_date; i < past.length + 1 && d; i++) {
      const has = d === date ? Boolean(today) : past.some((l) => l.local_date === d);
      if (!has) break;
      streak++; d = new Date(Date.parse(`${d}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    }
    const last = past[0];
    const gap = last ? daysBetween(last.local_date, date) : null;
    if (!today && gap > 1) streak = 0; // a run that ended before yesterday is over
    let size = last ? last.size : 'tiny';
    let nudge = null;
    const step = (dir) => SIZE_ORDER[Math.max(0, Math.min(2, SIZE_ORDER.indexOf(size) + dir))];
    if (!last) nudge = 'Start with ten seconds. That is the whole practice today.';
    else if (gap >= 3) { size = step(-1); nudge = 'Welcome back. Start small again: ten seconds is enough to begin.'; }
    else if (gap === 2) nudge = 'Yesterday slipped by. That happens; ten seconds today keeps the thread.';
    // Reluctance: opening the app most days but practising on few of them predicts skipping. Make today's step small.
    const from = new Date(Date.parse(`${date}T00:00:00Z`) - 6 * 86400000).toISOString().slice(0, 10);
    const opened = pq.openDays.get(uid, from, date).n;
    const practised = logs.filter((l) => l.local_date >= from).length;
    const reluctant = !today && opened >= 4 && practised * 2 < opened;
    if (reluctant) { size = 'tiny'; nudge ??= 'On busy days the smallest version is the one that sticks. Ten seconds.'; }
    const streakAtSize = (() => { let n = 0; for (const l of past) { if (l.size !== size) break; n++; } return n; })();
    const offerBigger = !today && size !== 'full' && gap === 1 && streakAtSize >= 3 ? step(1) : null;
    if (today) size = today.size;
    // The plate behind the practice carries the day's situation: done for today, coming back, a reluctant
    // stretch, or ready to grow. null = the usual one.
    const mood = today ? 'stillness' : last && gap >= 3 ? 'return' : reluctant ? 'patience' : offerBigger ? 'change' : null;
    const kept = keptOn(uid, chosen.id, date) ?? keptOn(uid, null, date);
    return {
      practice: { id: chosen.id, title: chosen.title, plain_face: chosen.plain_face, steps: practiceSteps[chosen.id] ?? null },
      reason: reason === 'weekday' ? `${weekday}'s practice` : kept ? `Because you kept ${kept.thinker ? `${kept.thinker}'s line` : `"${kept.title}"`}` : 'Built from the ideas you have written on and walked to',
      size, sizes: SIZES, arrive: ARRIVE, nudge, offer_bigger: offerBigger, streak, done_today: today ?? null, mood,
      anchor: kept ? { id: kept.id, title: kept.title, thinker: kept.thinker, line: firstLine(kept.source_face) || kept.title } : null,
      choices: practices.map((p) => ({ id: p.id, title: p.title })),
    };
  }

  app.get('/api/practice', auth, (req, res) => {
    const date = localDate(req.query.date);
    const plan = practicePlan(req.user.id, date);
    if (req.query.practice && plan.choices.some((c) => c.id === req.query.practice)) {
      const p = pq.practices.all().find((x) => x.id === req.query.practice);
      plan.practice = { id: p.id, title: p.title, plain_face: p.plain_face, steps: practiceSteps[p.id] ?? null };
      plan.reason = 'Your choice today';
      const kept = keptOn(req.user.id, p.id, date);
      if (kept) plan.anchor = { id: kept.id, title: kept.title, thinker: kept.thinker, line: firstLine(kept.source_face) || kept.title };
    }
    res.json(plan);
  });

  app.post('/api/practice', auth, (req, res) => {
    const { practice_id: pid, size } = req.body ?? {};
    const date = localDate(req.body?.date);
    if (!pq.practices.all().some((p) => p.id === pid)) return res.status(400).json({ error: 'bad_practice' });
    if (!SIZE_ORDER.includes(size)) return res.status(400).json({ error: 'bad_size' });
    const seconds = Number.isFinite(Number(req.body?.seconds)) ? Math.max(0, Math.min(3600, Math.round(Number(req.body.seconds)))) : null;
    const intention = typeof req.body?.intention === 'string' ? req.body.intention.trim().slice(0, 500) || null : null;
    pq.saveLog.run(req.user.id, date, pid, size, seconds, intention);
    q.insertEvent.run(req.user.id, 'practice', pid, date);
    res.json(practicePlan(req.user.id, date));
  });

  // ── Compass: where the user's curiosity points, and a gentle challenge when their pattern looks one-sided ──
  // Signals are only what they do here (walks, reactions, kept lines); their writing is never judged.
  const cq = {
    walkedRooms: db.prepare(`SELECT n.room, n.field, COUNT(*) AS n FROM events v JOIN nodes n ON n.id = v.node_id
      WHERE v.user_id = ? AND v.kind = 'walk' AND n.type != 'practice' GROUP BY n.room, n.field`),
    recentReactions: db.prepare('SELECT node_id, value FROM reactions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 4'),
    reactionOn: db.prepare('SELECT value FROM reactions WHERE user_id = ? AND node_id = ?'),
    signals: db.prepare(`SELECT n.id,
        EXISTS (SELECT 1 FROM favorites f WHERE f.user_id = :uid AND f.node_id = n.id) AS kept,
        EXISTS (SELECT 1 FROM journal j WHERE j.user_id = :uid AND j.node_id = n.id) AS wrote,
        EXISTS (SELECT 1 FROM events v WHERE v.user_id = :uid AND v.kind = 'walk' AND v.node_id = n.id) AS walked
      FROM nodes n WHERE n.type != 'practice'`),
    opponents: db.prepare(`SELECT CASE WHEN from_id = :id THEN to_id ELSE from_id END AS other FROM edges
      WHERE relation = 'refuted' AND (from_id = :id OR to_id = :id)`),
  };
  const roomName = new Map(rooms.map((r) => [r.id, r.name]));
  const themeName = new Map(themes.map((t) => [t.id, t.name]));
  // Stable per user and day, so the suggestion doesn't flicker on every visit.
  const hash = (str) => { let x = 2166136261; for (const ch of str) x = Math.imul(x ^ ch.charCodeAt(0), 16777619); return x >>> 0; };
  // The line in the water: the course each day's idea is fished from, the trail, the looking back, and the nudges.
  const lure = createLure(db, { talk, hash, roomName, themesOf, profileOf: (uid) => profileText(uid), quietFor: (uid, date) => Boolean(heavyOf(uid, date)), log: (m) => console.warn(m) });
  app.nudgeTick = (now) => lure.nudgeTick(now);

  app.get('/api/compass', auth, (req, res) => {
    const uid = req.user.id; const date = localDate(req.query.date); const from = String(req.query.from ?? '');
    const entries = mapEntries(uid, date);
    const open = entries.filter((e) => e.state !== 'upcoming' && e.state !== 'today' && e.id !== from);
    const fresh = open.filter((e) => e.state === 'unseen');
    const pick = (list, salt) => (list.length ? list[hash(`${uid}|${date}|${salt}`) % list.length] : null);
    // Curiosity: the themes they return to, weighted by keeping (3), writing (2) and walking (1).
    const tScore = new Map();
    for (const s of cq.signals.all({ uid })) {
      const w = 3 * s.kept + 2 * s.wrote + s.walked; if (!w) continue;
      for (const t of themesOf(s.id)) tScore.set(t.id, (tScore.get(t.id) ?? 0) + w);
    }
    const topThemes = [...tScore.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id);
    const curious = (not = null) => {
      for (const tid of topThemes) {
        const c = pick(fresh.filter((e) => e.id !== not && themesOf(e.id).some((t) => t.id === tid)), tid);
        if (c) return { entry: c, why: `You keep coming back to "${themeName.get(tid)}". This one asks the same question another way.` };
      }
      return null;
    };
    let curiosity = curious();
    // Challenges, in order of how clear the signal is.
    let challenge = null;
    const recent = cq.recentReactions.all(uid);
    const held = recent.filter((r) => r.value === 'unchanged').length;
    const here = from && cq.reactionOn.get(uid, from)?.value;
    const againstFor = (id) => cq.opponents.all({ id }).map((o) => o.other).map((oid) => open.find((e) => e.id === oid)).filter(Boolean);
    if (here === 'unchanged' || (recent.length >= 3 && held >= 3)) {
      const base = here === 'unchanged' ? from : recent.find((r) => r.value === 'unchanged').node_id;
      const baseTitle = q.node.get(base)?.title;
      const opp = pick(againstFor(base).filter((e) => e.state !== 'written'), 'held');
      if (opp) challenge = { entry: opp, kind: 'held', why: here === 'unchanged'
        ? 'You held your ground here. Strong views are worth testing against their best critic.'
        : `You held your ground on your last few readings. Here is someone who argued against "${baseTitle}".` };
      // The critic may be a daily card not reached yet (kept hidden). Offer a different voice on the same question,
      // from another room, instead.
      if (!challenge) {
        const baseNode = q.node.get(base);
        const shared = new Set(themesOf(base).map((t) => t.id));
        const other = pick(fresh.filter((e) => e.room !== baseNode?.room && themesOf(e.id).some((t) => shared.has(t.id))), 'held-theme');
        if (other) challenge = { entry: other, kind: 'held', why: `You held your ground on "${baseTitle}". Here is a very different answer to the same question.` };
      }
    }
    const walks = cq.walkedRooms.all(uid);
    const total = walks.reduce((a, r) => a + r.n, 0);
    if (!challenge && total >= 8) {
      const byRoom = new Map(); for (const r of walks) byRoom.set(r.room, (byRoom.get(r.room) ?? 0) + r.n);
      const [topRoom, topN] = [...byRoom.entries()].sort((a, b) => b[1] - a[1])[0];
      if (topN / total >= .6) {
        const elsewhere = fresh.filter((e) => e.room !== topRoom && !byRoom.has(e.room) && themesOf(e.id).some((t) => topThemes.includes(t.id)));
        const other = pick(elsewhere.length ? elsewhere : fresh.filter((e) => !byRoom.has(e.room)), 'room');
        if (other) challenge = { entry: other, kind: 'room', why: `Most of your walks stay in ${roomName.get(topRoom)}. The same questions look different from ${roomName.get(other.room)}.` };
      }
      if (!challenge) {
        const fields = new Set(walks.map((r) => r.field));
        const missing = ['religion', 'science', 'philosophy'].find((f) => !fields.has(f));
        const other = missing && pick(fresh.filter((e) => e.field === missing), 'field');
        if (other) challenge = { entry: other, kind: 'field', why: `You haven't walked into ${missing === 'religion' ? 'the religious traditions' : missing} yet. A different kind of answer to the same questions.` };
      }
    }
    if (challenge && curiosity && challenge.entry.id === curiosity.entry.id) curiosity = curious(challenge.entry.id);
    const practisedToday = Boolean(pq.logOn.get(uid, date));
    res.json({ curiosity, challenge, practice_nudge: practisedToday ? null : 'Ten seconds of practice' });
  });

  // Propose a connection (admin only). A proposal links two ideas, or brings in a new one (an artwork, a court case, a
  // news story, a thinker) and links it to the map. Nothing goes on the map from here: proposals queue up to be
  // verified and written into content/ in a later session (`npm run proposals` or the page's copy button).
  // The admin key, compared without stray spaces (a key copied from a dashboard often brings one along).
  const ADMIN = String(adminKey ?? '').trim();
  const isAdmin = (req) => {
    const given = String(req.get('x-admin-key') ?? '').trim();
    const ok = Boolean(ADMIN) && given === ADMIN;
    if (!ok && given) console.warn(`Admin key refused: ${ADMIN ? `the key given is ${given.length} characters, the server's is ${ADMIN.length}` : 'CONTINUUM_ADMIN_KEY is not set on the server'}.`);
    return ok;
  };
  const admin = (req, res, next) => (isAdmin(req) ? next() : res.status(403).json({ error: 'forbidden' }));
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

  function cleanEnd(v, label, errors) {
    if (typeof v === 'string') {
      if (!q.node.get(v)) errors.push(`${label}: unknown idea ${v}`);
      return { id: v };
    }
    if (!v || typeof v !== 'object') { errors.push(`${label}: pick an idea or describe a new one`); return null; }
    const idea = {
      title: str(v.title, 200), who: str(v.who, 160), field: str(v.field, 20), type: str(v.type, 20),
      year: Number.isInteger(Number(v.year)) && String(v.year).trim() !== '' ? Number(v.year) : null,
      description: str(v.description, 2000), as_of: str(v.as_of, 10) || null,
    };
    if (!idea.title) errors.push(`${label}: a new idea needs a title`);
    if (!FIELDS.includes(idea.field)) errors.push(`${label}: pick a kind (field)`);
    if (!TYPES.includes(idea.type)) errors.push(`${label}: pick a type`);
    if (idea.as_of && !DATE_RE.test(idea.as_of)) errors.push(`${label}: date must be YYYY-MM-DD`);
    return { new: idea };
  }

  app.get('/admin/api/model', admin, (req, res) => {
    res.json({
      types: TYPES, fields: FIELDS, relations: RELS.map((r) => ({ id: r, help: REL_HELP[r] })),
      themes: themes.map((t) => ({ id: t.id, name: t.name })),
      nodes: db.prepare('SELECT id, title, thinker, year, field, type FROM nodes ORDER BY year, thinker').all(),
    });
  });

  app.get('/admin/api/proposals', admin, (req, res) => {
    const rows = db.prepare('SELECT id, payload, status, reply, created_at, updated_at FROM proposals ORDER BY id DESC').all();
    res.json({ proposals: rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) })) });
  });

  app.post('/admin/api/proposals', admin, (req, res) => {
    const b = req.body ?? {};
    const errors = [];
    const from = cleanEnd(b.from, 'Earlier idea', errors);
    const to = cleanEnd(b.to, 'Later idea', errors);
    const relation = str(b.relation, 20);
    if (!RELS.includes(relation)) errors.push('Pick how they connect');
    const why = str(b.why, 600);
    if (!why) errors.push('Say in a line why they connect');
    const sources = (Array.isArray(b.sources) ? b.sources : []).map((u) => str(u, 500)).filter(Boolean).slice(0, 10);
    if (sources.some((u) => !/^https?:\/\//.test(u))) errors.push('Sources must be web links (http or https)');
    const themeIds = (Array.isArray(b.themes) ? b.themes : []).filter((t) => themes.some((x) => x.id === t)).slice(0, 10);
    const newTheme = str(b.new_theme, 160) || null;
    if (from?.id && to?.id && from.id === to.id) errors.push('Pick two different ideas');
    if (errors.length) return res.status(400).json({ error: 'invalid', errors });
    const payload = { from, to, relation, why, sources, themes: themeIds, new_theme: newTheme };
    const { lastInsertRowid } = db.prepare('INSERT INTO proposals (payload) VALUES (?)').run(JSON.stringify(payload));
    res.json({ id: Number(lastInsertRowid) });
  });

  app.post('/admin/api/proposals/:id', admin, (req, res) => {
    const status = str(req.body?.status, 10);
    if (!['open', 'added', 'declined'].includes(status)) return res.status(400).json({ error: 'bad_status' });
    const r = db.prepare("UPDATE proposals SET status = ?, reply = ?, updated_at = datetime('now') WHERE id = ?")
      .run(status, str(req.body?.reply, 600) || null, Number(req.params.id));
    if (!r.changes) return res.status(404).json({ error: 'not_found' });
    res.json({ ok: true });
  });

  // Retention view for Jack. Disabled unless CONTINUUM_ADMIN_KEY is set.
  // A personal link for someone new, made from the admin page (the same as `npm run invite`, for a hosted server).
  // A person's name as it may be kept: no control characters, single spaces, at most 40 characters.
  const personName = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) : '');
  const renameUser = db.prepare('UPDATE users SET name = ? WHERE id = ?');
  // Correcting a tester's name (a misspelling at invite): it changes everywhere it shows.
  // The governor on the admin page: the switch (watch for alpha, on after), each tester's plan and month so far, and
  // requests for a bigger plan.
  app.get('/admin/api/usage', admin, (req, res) => {
    const users = db.prepare('SELECT id, name, plan FROM users ORDER BY id').all();
    res.json({ mode: govMode(), month: thisMonth(), plans: PLANS.map(({ id, name, usd }) => ({ id, name, usd: Number.isFinite(usd) ? usd : null })),
      people: users.map((u) => { const a = allowance(u.id); const m = gov.used.get(u.id, thisMonth()); return { id: u.id, name: u.name, plan: a.plan, usd: Number((m?.usd ?? 0).toFixed(3)), calls: m?.calls ?? 0, share: a.share }; }),
      requests: gov.requests.all() });
  });
  app.post('/admin/api/governor', admin, (req, res) => {
    const mode = req.body?.mode === 'on' ? 'on' : 'watch';
    usageSet.run('governor', JSON.stringify({ mode, at: new Date().toISOString() })); govSaved = mode;
    console.log(`Usage governor: ${mode}.`);
    res.json({ mode });
  });
  app.post('/admin/api/users/:id/plan', admin, (req, res) => {
    const plan = PLANS.find((p) => p.id === req.body?.plan); const u = gov.user.get(Number(req.params.id));
    if (!plan || !u) return res.status(400).json({ error: 'bad' });
    gov.setPlan.run(plan.id, u.id); res.json({ ok: true, plan: plan.id });
  });
  app.post('/admin/api/users/:id', admin, (req, res) => {
    const name = personName(req.body?.name); if (!name) return res.status(400).json({ error: 'name_required' });
    const r = renameUser.run(name, Number(req.params.id));
    if (!r.changes) return res.status(404).json({ error: 'not_found' });
    res.json({ name });
  });
  app.post('/admin/api/invite', admin, (req, res) => {
    const name = personName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'name_required' });
    const token = randomBytes(12).toString('base64url');
    db.prepare('INSERT INTO users (token, name) VALUES (?, ?)').run(token, name);
    res.json({ name, link: `${req.protocol}://${req.get('host')}/?u=${token}` });
  });
  app.get('/admin/api/stats', admin, (req, res) => {
    const users = db.prepare('SELECT id, name, created_at FROM users ORDER BY id').all();
    const days = db.prepare('SELECT DISTINCT local_date FROM events WHERE user_id = ? ORDER BY local_date');
    const wrote = db.prepare('SELECT local_date FROM journal WHERE user_id = ? ORDER BY local_date');
    const walks = db.prepare("SELECT COUNT(*) AS n FROM events WHERE user_id = ? AND kind = 'walk'");
    const lastSeen = db.prepare('SELECT MAX(at) AS at FROM events WHERE user_id = ?');
    res.json({
      testers: users.map((u) => {
        const openDays = days.all(u.id).map((r) => r.local_date);
        return {
          id: u.id, name: u.name,
          invited_at: u.created_at,
          open_days: openDays,
          response_days: wrote.all(u.id).map((r) => r.local_date),
          walk_steps: walks.get(u.id).n,
          came_back: openDays.length > 1,
          last_seen: lastSeen.get(u.id).at,
        };
      }),
    });
  });

  // ── The interview and the journey it suggests ──
  const sq = {
    all: db.prepare('SELECT stance_id, agree, basis FROM stances WHERE user_id = ?'),
    save: db.prepare(`INSERT INTO stances (user_id, stance_id, agree, basis) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, stance_id) DO UPDATE SET agree = excluded.agree, basis = excluded.basis, updated_at = datetime('now')`),
    clear: db.prepare('DELETE FROM stances WHERE user_id = ? AND stance_id = ?'),
    log: db.prepare('INSERT INTO stance_history (user_id, stance_id, agree, local_date) VALUES (?, ?, ?, ?)'),
    lastOn: db.prepare('SELECT stance_id, MAX(local_date) AS d FROM stance_history WHERE user_id = ? GROUP BY stance_id'),
    one: db.prepare('SELECT agree, basis, updated_at FROM stances WHERE user_id = ? AND stance_id = ?'),
  };
  const stanceById = new Map(stances.map((q) => [q.id, q]));
  // The journey: the views held most firmly with the least looking-into come first. For each, a voice that shares the
  // view and gives it reasons, then one that sees it another way, then a practice. Views they are unsure of become
  // open questions. Nothing here judges: it only orders the road.
  function journeyFor(uid) {
    const answers = sq.all.all(uid);
    const weight = { instinct: 2, some: 1, thought: 0 };
    const card = (id) => { const n = q.node.get(id); return n && { id: n.id, title: n.title, thinker: n.thinker, field: n.field, type: n.type }; };
    const stops = answers.filter((a) => a.agree !== 0).map((a) => ({ a, st: stanceById.get(a.stance_id), w: Math.abs(a.agree) * 2 + (weight[a.basis] ?? 1) }))
      .filter((x) => x.st).sort((x, y) => y.w - x.w || x.st.id.localeCompare(y.st.id)).slice(0, 4).map(({ a, st }) => {
        const agrees = a.agree > 0;
        return {
          stance: st.id, question: st.question, agree: a.agree, basis: a.basis,
          lead: `On "${st.question}", ${(agrees ? st.a : st.b).who}'s case spoke to you${Math.abs(a.agree) === 2 ? ' clearly' : ' a little more'}.`,
          shares: card((agrees ? st.a : st.b).idea), differs: card((agrees ? st.b : st.a).idea), practice: card(st.practice),
        };
      });
    const open = answers.filter((a) => a.agree === 0).map((a) => stanceById.get(a.stance_id)).filter(Boolean)
      .map((st) => ({ stance: st.id, question: st.question, ideas: [card(st.a.idea), card(st.b.idea)] }));
    return { answered: answers.length, stops, open };
  }
  // Bearings: on every seventh day of the walk, once today is written, one debate comes back: the one not visited for
  // longest (never answered first). It shows the earlier choice, and asks again; a move is welcomed, not scored.
  app.get('/api/bearings', auth, (req, res) => {
    const uid = req.user.id; const date = localDate(req.query.date);
    const written = Boolean(q.writtenOn.get(uid, date));
    const j = journey(uid, date, written);
    const last = new Map(sq.lastOn.all(uid).map((r) => [r.stance_id, r.d]));
    // By the calendar, not the walk: a week or more since the last check (or since they started), on their next visit.
    const lastCheck = [...last.values()].sort().at(-1) ?? aq.firstDay.get(uid)?.d;
    if (!written || j.day < 3 || !lastCheck || daysBetween(lastCheck, date) < 7) return res.json({ due: false });
    const pick = [...stances].sort((x, y) => (last.get(x.id) ?? '').localeCompare(last.get(y.id) ?? '') || x.id.localeCompare(y.id))[0];
    const before = sq.one.get(uid, pick.id);
    res.json({ due: true, day: j.day, debate: { id: pick.id, question: pick.question, a: { who: pick.a.who, claim: pick.a.claim }, b: { who: pick.b.who, claim: pick.b.claim } },
      before: before ? { agree: before.agree, date: last.get(pick.id) ?? before.updated_at.slice(0, 10) } : null });
  });
  // ── Daily review: spaced recall of the ideas they wrote on, by calendar days ──
  const RECALL_DAYS = [1, 3, 7, 16, 35];
  const rq = {
    backfill: db.prepare(`INSERT OR IGNORE INTO recall (user_id, node_id, step, due_date)
      SELECT j.user_id, j.node_id, 0, date(j.local_date, '+1 day') FROM journal j WHERE j.user_id = ?`),
    due: db.prepare(`SELECT r.node_id, r.step, r.due_date, n.title, n.thinker, n.plain_face, n.prompt, j.body, j.local_date FROM recall r
      JOIN nodes n ON n.id = r.node_id JOIN journal j ON j.user_id = r.user_id AND j.node_id = r.node_id
      WHERE r.user_id = ? AND r.due_date <= ? AND j.local_date < ? AND r.step < ? AND (r.last_date IS NULL OR r.last_date < ?)
      ORDER BY r.due_date, j.local_date LIMIT 1`),
    get: db.prepare('SELECT step FROM recall WHERE user_id = ? AND node_id = ?'),
    set: db.prepare('UPDATE recall SET step = ?, due_date = ?, last_date = ? WHERE user_id = ? AND node_id = ?'),
    doneToday: db.prepare('SELECT 1 FROM recall WHERE user_id = ? AND last_date = ?'),
  };
  app.get('/api/recall', auth, (req, res) => {
    const uid = req.user.id; const date = localDate(req.query.date);
    rq.backfill.run(uid);
    if (rq.doneToday.get(uid, date)) return res.json({ due: null });
    const r = rq.due.get(uid, date, date, RECALL_DAYS.length, date);
    res.json({ due: r ? { id: r.node_id, title: r.title, thinker: r.thinker, line: firstLine(r.plain_face).split(/(?<=[.!?])\s/)[0], prompt: r.prompt, yours: r.body, wrote_on: r.local_date, step: r.step } : null });
  });
  app.post('/api/recall', auth, (req, res) => {
    const uid = req.user.id; const date = localDate(req.body?.date);
    const { node_id: id, result } = req.body ?? {};
    const row = rq.get.get(uid, id);
    if (!row || !['got', 'fuzzy'].includes(result)) return res.status(400).json({ error: 'bad_recall' });
    const step = result === 'got' ? row.step + 1 : 0;
    const next = step < RECALL_DAYS.length ? shiftDay(date, RECALL_DAYS[step]) : shiftDay(date, 3650);
    rq.set.run(step, next, date, uid, id);
    res.json({ step, next: step < RECALL_DAYS.length ? next : null });
  });

  // ── A problem to consider: one concrete situation that tests the idea, ending in a question. Written once by
  // Claude (when Talk is on) and kept; only for ideas the user may already read. ──
  const pq2 = { get: db.prepare('SELECT body FROM problems WHERE node_id = ?'), put: db.prepare('INSERT OR IGNORE INTO problems (node_id, body) VALUES (?, ?)') };
  const writing = new Map(); // node id -> the promise of a problem being written (so two requests share one call)
  app.get('/api/problem/:id', auth, async (req, res) => {
    const n = q.node.get(req.params.id);
    if (!n || n.type === 'practice') return res.status(404).json({ error: 'not_found' });
    const states = talkStates(req.user.id, localDate(req.query.date));
    if (hiddenIn(states, n)) return res.status(404).json({ error: 'not_found' });
    const have = pq2.get.get(n.id);
    if (have) return res.json({ problem: have.body });
    if (!talk) return res.json({ problem: null });
    try {
      if (!writing.has(n.id)) writing.set(n.id, writeProblem(talk, n).finally(() => writing.delete(n.id)));
      const body = await writing.get(n.id);
      if (body) pq2.put.run(n.id, body);
      res.json({ problem: body });
    } catch (e) { console.warn(`Problem for ${n.id}: ${e.status ?? ''} ${e.message}`); res.json({ problem: null }); }
  });

  // ── Homework sheets: one per idea, written once by Claude and kept for everyone, from the idea as Talk sees it. ──
  const hwq = {
    get: db.prepare('SELECT body FROM homework WHERE node_id = ?'),
    put: db.prepare('INSERT OR IGNORE INTO homework (node_id, body) VALUES (?, ?)'),
    answers: db.prepare('SELECT part, body, local_date FROM homework_answers WHERE user_id = ? AND node_id = ?'),
    answer: db.prepare(`INSERT INTO homework_answers (user_id, node_id, part, body, local_date) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id, node_id, part) DO UPDATE SET body = excluded.body, local_date = excluded.local_date`),
    clear: db.prepare('DELETE FROM homework_answers WHERE user_id = ? AND node_id = ? AND part = ?'),
  };
  const PART_RE = /^(terms|reading_[0-9]|argument|objection|apply|essay)$/;
  const homeworkWriting = new Map();
  const coursesFor = (id) => (COURSE_LINKS[id] ?? []).map((cid) => COURSES.find((c) => c.id === cid)).filter(Boolean)
    .map(({ source, course, title, url }) => ({ source, course, title, url }));
  app.get('/api/homework/:id', auth, async (req, res) => {
    const uid = req.user.id; const date = localDate(req.query.date);
    const n = q.node.get(req.params.id);
    if (!n || n.type === 'practice') return res.status(404).json({ error: 'not_found' });
    if (hiddenIn(talkStates(uid, date), n)) return res.status(404).json({ error: 'not_found' });
    const answers = Object.fromEntries(hwq.answers.all(uid, n.id).map((a) => [a.part, a.body]));
    const base = { id: n.id, title: n.title, thinker: n.thinker, field: n.field ?? 'philosophy', answers, courses: coursesFor(n.id) };
    const have = hwq.get.get(n.id);
    if (have) return res.json({ ...base, sheet: JSON.parse(have.body) });
    if (!talk) return res.json({ ...base, sheet: null, talk: false });
    try {
      if (!homeworkWriting.has(n.id)) {
        homeworkWriting.set(n.id, writeHomework(talk, n, talkIdea(uid, date, new Map(), n.id)).finally(() => homeworkWriting.delete(n.id)));
      }
      const sheet = await homeworkWriting.get(n.id);
      if (sheet) hwq.put.run(n.id, JSON.stringify(sheet));
      res.json({ ...base, sheet });
    } catch (e) { console.warn(`Homework for ${n.id}: ${e.status ?? ''} ${e.message}`); res.json({ ...base, sheet: null }); }
  });
  // Change order 7, the deep dive: written on the first tap for an idea (one Claude call), then kept for everyone. Not
  // offered in a heavy stretch. Where each person stopped is kept, so a pause picks up there.
  const ddq = {
    get: db.prepare('SELECT body FROM deep_dives WHERE node_id = ?'),
    put: db.prepare('INSERT OR IGNORE INTO deep_dives (node_id, body) VALUES (?, ?)'),
    spot: db.prepare('SELECT part FROM deep_dive_spots WHERE user_id = ? AND node_id = ?'),
    seen: db.prepare("SELECT 1 FROM trainer_log WHERE user_id = ? AND node_id = ? AND action = 'shown' LIMIT 1"),
    wrote: db.prepare('SELECT 1 FROM journal WHERE user_id = ? AND node_id = ? LIMIT 1'),
    setSpot: db.prepare(`INSERT INTO deep_dive_spots (user_id, node_id, part) VALUES (?, ?, ?)
      ON CONFLICT (user_id, node_id) DO UPDATE SET part = excluded.part`),
  };
  const diveWriting = new Map();
  app.get('/api/deepdive/:id', auth, async (req, res) => {
    const uid = req.user.id; const date = localDate(req.query.date);
    const n = q.node.get(req.params.id);
    // An idea still ahead on their daily line stays hidden, unless the trainer has already shown it or they wrote on it.
    const met = n && (ddq.seen.get(uid, n.id) || ddq.wrote.get(uid, n.id));
    if (!n || n.type === 'practice' || (!met && hiddenIn(talkStates(uid, date), n))) return res.status(404).json({ error: 'not_found' });
    const base = { id: n.id, title: n.title, thinker: n.thinker, part: ddq.spot.get(uid, n.id)?.part ?? 0 };
    const have = ddq.get.get(n.id);
    if (have) return res.json({ ...base, episode: JSON.parse(have.body) });
    if (heavyOf(uid, date) && req.query.anyway !== '1') return res.status(409).json({ error: 'heavy' });
    if (!talk) return res.json({ ...base, episode: null, talk: false });
    try {
      if (!diveWriting.has(n.id)) diveWriting.set(n.id, writeDeepDive(talk, n, talkIdea(uid, date, new Map(), n.id)).finally(() => diveWriting.delete(n.id)));
      const episode = await diveWriting.get(n.id);
      if (episode) ddq.put.run(n.id, JSON.stringify(episode));
      res.json({ ...base, episode });
    } catch (e) {
      if (e.status === 402) return res.status(402).json({ error: 'allowance', allowance: e.allowance });
      console.warn(`Deep dive for ${n.id}: ${e.status ?? ''} ${e.message}`); res.json({ ...base, episode: null });
    }
  });
  app.post('/api/deepdive/:id/spot', auth, (req, res) => {
    const n = q.node.get(req.params.id); const part = req.body?.part;
    if (!n) return res.status(404).json({ error: 'not_found' });
    if (!Number.isInteger(part) || part < 0 || part > 200) return res.status(400).json({ error: 'bad_part' });
    ddq.setSpot.run(req.user.id, n.id, part); res.json({ ok: true });
  });
  app.post('/api/homework/:id', auth, (req, res) => {
    const uid = req.user.id; const date = localDate(req.body?.date);
    const n = q.node.get(req.params.id);
    const { part } = req.body ?? {};
    const body = typeof req.body?.body === 'string' ? req.body.body.trim().slice(0, 6000) : '';
    if (!n || n.type === 'practice' || hiddenIn(talkStates(uid, date), n)) return res.status(404).json({ error: 'not_found' });
    if (!PART_RE.test(part ?? '')) return res.status(400).json({ error: 'bad_part' });
    if (body) hwq.answer.run(uid, n.id, part, body, date); else hwq.clear.run(uid, n.id, part);
    res.json({ ok: true });
  });

  // ── The Parthenon: small invite-only groups, one topic at a time, with live posts from every member and Claude as a
  // moderator anyone can call on. A member shares the group's invite link; someone new joins with just a first name.
  const MAX_MEMBERS = 40;
  const gq = {
    group: db.prepare('SELECT * FROM groups WHERE id = ?'),
    byCode: db.prepare('SELECT * FROM groups WHERE invite_code = ?'),
    addGroup: db.prepare('INSERT INTO groups (name, invite_code, created_by) VALUES (?, ?, ?)'),
    member: db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?'),
    join: db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)'),
    leave: db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?'),
    count: db.prepare('SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?'),
    members: db.prepare('SELECT u.id, u.name FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY m.joined_at'),
    mine: db.prepare(`SELECT g.id, g.name, g.invite_code, (SELECT COUNT(*) FROM group_members x WHERE x.group_id = g.id) AS members
      FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY g.created_at DESC`),
    topics: db.prepare(`SELECT t.id, t.question, t.node_id, t.created_at, u.name AS by,
        (SELECT COUNT(*) FROM posts p WHERE p.topic_id = t.id) AS posts,
        (SELECT MAX(p.created_at) FROM posts p WHERE p.topic_id = t.id) AS last_at
      FROM topics t JOIN users u ON u.id = t.created_by WHERE t.group_id = ? ORDER BY COALESCE(last_at, t.created_at) DESC LIMIT 30`),
    topic: db.prepare('SELECT * FROM topics WHERE id = ?'),
    addTopic: db.prepare('INSERT INTO topics (group_id, question, node_id, created_by) VALUES (?, ?, ?, ?)'),
    posts: db.prepare(`SELECT p.id, p.user_id, p.body, p.refs, p.created_at, u.name FROM posts p LEFT JOIN users u ON u.id = p.user_id
      WHERE p.topic_id = ? ORDER BY p.id`),
    post: db.prepare(`SELECT p.id, p.user_id, p.body, p.refs, p.created_at, u.name FROM posts p LEFT JOIN users u ON u.id = p.user_id WHERE p.id = ?`),
    addPost: db.prepare('INSERT INTO posts (topic_id, user_id, body, refs) VALUES (?, ?, ?, ?)'),
    addUser: db.prepare('INSERT INTO users (token, name) VALUES (?, ?)'),
  };
  const code = () => randomBytes(9).toString('base64url');
  const cleanName = (x, max) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const postOut = (p) => ({ id: p.id, mine: false, by: p.user_id == null ? null : p.name, user_id: p.user_id, moderator: p.user_id == null, body: p.body, refs: p.refs ? JSON.parse(p.refs) : null, at: p.created_at });
  // Live: everyone with a topic open holds a stream; a new post or someone writing is sent to all of them at once.
  const live = new Map(); // topic id -> Set of { res, uid }
  const broadcast = (topicId, msg) => { for (const c of live.get(topicId) ?? []) c.res.write(`${JSON.stringify(msg)}\n`); };
  const topicFor = (req, res) => {
    const t = gq.topic.get(Number(req.params.id));
    if (!t || !gq.member.get(t.group_id, req.user.id)) { res.status(404).json({ error: 'not_found' }); return null; }
    return t;
  };

  // Joining from an invite link: who invited you (no sign-in needed to see the group's name).
  app.get('/api/join/:code', (req, res) => {
    const g = gq.byCode.get(String(req.params.code));
    if (!g) return res.status(404).json({ error: 'not_found' });
    res.json({ group: g.name, members: gq.count.get(g.id).n, full: gq.count.get(g.id).n >= MAX_MEMBERS });
  });
  // Someone new joins with a first name, and gets their own Continuum (a personal link, kept on their phone).
  app.post('/api/join', (req, res) => {
    const g = gq.byCode.get(String(req.body?.code ?? ''));
    const name = cleanName(req.body?.name, 40);
    if (!g) return res.status(404).json({ error: 'not_found' });
    if (!name) return res.status(400).json({ error: 'name_required' });
    if (gq.count.get(g.id).n >= MAX_MEMBERS) return res.status(409).json({ error: 'group_full' });
    const token = randomBytes(12).toString('base64url');
    const uid = Number(gq.addUser.run(token, name).lastInsertRowid);
    gq.join.run(g.id, uid);
    res.json({ token, group_id: g.id });
  });
  // Someone already on Continuum joins a group from its link.
  app.post('/api/groups/join', auth, (req, res) => {
    const g = gq.byCode.get(String(req.body?.code ?? ''));
    if (!g) return res.status(404).json({ error: 'not_found' });
    if (!gq.member.get(g.id, req.user.id) && gq.count.get(g.id).n >= MAX_MEMBERS) return res.status(409).json({ error: 'group_full' });
    gq.join.run(g.id, req.user.id);
    res.json({ group_id: g.id });
  });
  app.get('/api/groups', auth, (req, res) => {
    res.json({ name: req.user.name, groups: gq.mine.all(req.user.id).map((g) => ({ ...g, topics: gq.topics.all(g.id) })) });
  });
  app.post('/api/groups', auth, (req, res) => {
    const name = cleanName(req.body?.name, 60);
    if (!name) return res.status(400).json({ error: 'name_required' });
    const id = Number(gq.addGroup.run(name, code(), req.user.id).lastInsertRowid);
    gq.join.run(id, req.user.id);
    res.json({ id });
  });
  app.post('/api/groups/:id/leave', auth, (req, res) => { gq.leave.run(Number(req.params.id), req.user.id); res.json({ ok: true }); });
  app.post('/api/groups/:id/topics', auth, (req, res) => {
    const g = gq.group.get(Number(req.params.id));
    if (!g || !gq.member.get(g.id, req.user.id)) return res.status(404).json({ error: 'not_found' });
    const question = cleanName(req.body?.question, 300);
    if (!question) return res.status(400).json({ error: 'question_required' });
    const n = req.body?.node_id ? q.node.get(String(req.body.node_id)) : null;
    const id = Number(gq.addTopic.run(g.id, question, n?.id ?? null, req.user.id).lastInsertRowid);
    res.json({ id });
  });
  app.get('/api/topics/:id', auth, (req, res) => {
    const t = topicFor(req, res); if (!t) return;
    const g = gq.group.get(t.group_id); const n = t.node_id ? q.node.get(t.node_id) : null;
    res.json({
      id: t.id, question: t.question, group: { id: g.id, name: g.name, invite_code: g.invite_code },
      idea: n ? { id: n.id, title: n.title, thinker: n.thinker, field: n.field } : null,
      members: gq.members.all(g.id).map((m) => m.name), me: req.user.id,
      posts: gq.posts.all(t.id).map(postOut), moderator: Boolean(talk),
    });
  });
  app.post('/api/topics/:id/posts', auth, (req, res) => {
    const t = topicFor(req, res); if (!t) return;
    const body = typeof req.body?.body === 'string' ? req.body.body.trim().slice(0, 4000) : '';
    if (!body) return res.status(400).json({ error: 'empty' });
    const p = gq.post.get(Number(gq.addPost.run(t.id, req.user.id, body, null).lastInsertRowid));
    broadcast(t.id, { t: 'post', post: postOut(p) });
    noteFrom(req.user.id, localDate(req.body?.date), body, `In a group discussion of: ${t.question}`, 'parthenon');
    res.json({ post: postOut(p) });
  });
  app.post('/api/topics/:id/typing', auth, (req, res) => {
    const t = topicFor(req, res); if (!t) return;
    broadcast(t.id, { t: 'typing', name: req.user.name, user_id: req.user.id });
    res.json({ ok: true });
  });
  const moderating = new Set();
  app.post('/api/topics/:id/moderator', auth, async (req, res) => {
    const t = topicFor(req, res); if (!t) return;
    if (!talk) return res.status(404).json({ error: 'talk_off' });
    const date = localDate(req.body?.date);
    if (tq.today.get(req.user.id, date).n >= talkDailyLimit) return res.status(429).json({ error: 'daily_limit' });
    if (moderating.has(t.id)) return res.status(409).json({ error: 'busy' });
    moderating.add(t.id);
    broadcast(t.id, { t: 'typing', name: 'Continuum', user_id: null });
    try {
      q.insertEvent.run(req.user.id, 'talk', null, date);
      const g = gq.group.get(t.group_id); const n = t.node_id ? q.node.get(t.node_id) : null;
      // The map as a list of ids and titles (the moderator names ideas by id; nothing about members' own walks).
      const catalogue = db.prepare("SELECT id, title FROM nodes ORDER BY id").all().map((x) => `${x.id} | ${x.title}`).join('\n');
      const posts = gq.posts.all(t.id).slice(-60).map((p) => `${p.user_id == null ? 'Moderator' : p.name}: ${clip(p.body, 900)}`).join('\n');
      const text = await moderate(talk, { group: g.name, question: t.question, idea: n ? `"${n.title}" (${n.thinker ?? n.field}): ${clip(n.plain_face, 600)}` : null, posts, catalogue });
      if (!text) return res.status(502).json({ error: 'no_reply' });
      const refs = Object.fromEntries(referencedIds(text).map((id) => q.node.get(id)).filter(Boolean).map((x) => [x.id, { title: x.title, type: x.type, field: x.field, thinker: x.thinker }]));
      const p = gq.post.get(Number(gq.addPost.run(t.id, null, text, JSON.stringify(refs)).lastInsertRowid));
      broadcast(t.id, { t: 'post', post: postOut(p) });
      res.json({ post: postOut(p) });
    } catch (e) {
      console.warn(`Moderator: ${e.status ?? ''} ${e.message}`);
      res.status(502).json({ error: 'moderator_failed' });
    } finally { moderating.delete(t.id); }
  });
  app.get('/api/topics/:id/live', auth, (req, res) => {
    const t = topicFor(req, res); if (!t) return;
    res.set({ 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.flushHeaders?.();
    const c = { res, uid: req.user.id };
    if (!live.has(t.id)) live.set(t.id, new Set());
    live.get(t.id).add(c);
    res.write(`${JSON.stringify({ t: 'hello' })}\n`);
    const ping = setInterval(() => res.write(`${JSON.stringify({ t: 'ping' })}\n`), 20000);
    req.on('close', () => { clearInterval(ping); live.get(t.id)?.delete(c); });
  });

  app.get('/api/stance', auth, (req, res) => {
    const saved = Object.fromEntries(sq.all.all(req.user.id).map((a) => [a.stance_id, { agree: a.agree, basis: a.basis }]));
    res.json({ questions: stances.map((x) => ({ id: x.id, question: x.question, a: { who: x.a.who, claim: x.a.claim }, b: { who: x.b.who, claim: x.b.claim } })), basis: BASIS, saved, journey: journeyFor(req.user.id) });
  });
  app.post('/api/stance', auth, (req, res) => {
    const answers = Array.isArray(req.body?.answers) ? req.body.answers : [];
    for (const a of answers) {
      if (!stanceById.has(a?.id)) return res.status(400).json({ error: 'bad_stance' });
      if (a.agree === null) { sq.clear.run(req.user.id, a.id); continue; }
      if (!Number.isInteger(a.agree) || a.agree < -2 || a.agree > 2) return res.status(400).json({ error: 'bad_agree' });
      if (a.basis != null && !(a.basis in BASIS)) return res.status(400).json({ error: 'bad_basis' });
      const before = sq.one.get(req.user.id, a.id);
      sq.save.run(req.user.id, a.id, a.agree, a.basis ?? before?.basis ?? null);
      sq.log.run(req.user.id, a.id, a.agree, localDate(req.body?.date));
    }
    // Answers change the journey: if today's card is not written yet, let it be chosen again from the new journey.
    const day = localDate(req.body?.date);
    if (!q.writtenOn.get(req.user.id, day)) q.dropPick.run(req.user.id, day);
    res.json({ journey: journeyFor(req.user.id) });
  });

  // ── Talk: a conversation with the map's collective wisdom (when ANTHROPIC_API_KEY is set). ──
  const vq = {
    add: db.prepare('INSERT INTO views (user_id, kind, topic, body, ideas, source, local_date) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    recent: db.prepare('SELECT id, kind, topic, body, ideas, source, local_date FROM views WHERE user_id = ? ORDER BY local_date DESC, id DESC LIMIT ?'),
    since: db.prepare('SELECT id, kind, topic, body, ideas, local_date FROM views WHERE user_id = ? AND local_date >= ? ORDER BY local_date DESC, id DESC'),
    drop: db.prepare('DELETE FROM views WHERE id = ? AND user_id = ?'),
    talkCount: db.prepare("SELECT COUNT(*) AS n FROM events WHERE user_id = ? AND kind = 'talk'"),
  };
  const tq = {
    create: db.prepare('INSERT INTO talks (user_id) VALUES (?)'),
    get: db.prepare('SELECT id, messages, vias, sources, summary, updated_at, depth, role FROM talks WHERE id = ? AND user_id = ?'),
    setTalk: db.prepare('UPDATE talks SET depth = ?, role = ? WHERE id = ? AND user_id = ?'),
    userDepth: db.prepare('SELECT depth FROM users WHERE id = ?'),
    setUserDepth: db.prepare('UPDATE users SET depth = ? WHERE id = ?'),
    past: db.prepare("SELECT id, summary, updated_at FROM talks WHERE user_id = ? AND id != ? AND summary IS NOT NULL ORDER BY updated_at DESC LIMIT 8"),
    save: db.prepare("UPDATE talks SET messages = ?, vias = ?, sources = ?, updated_at = datetime('now') WHERE id = ?"),
    setSummary: db.prepare('UPDATE talks SET summary = ? WHERE id = ? AND user_id = ?'),
    list: db.prepare("SELECT id, messages, summary, updated_at FROM talks WHERE user_id = ? AND messages != '[]' ORDER BY updated_at DESC, id DESC LIMIT 50"),
    latest: db.prepare('SELECT id FROM talks WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1'),
    today: db.prepare("SELECT COUNT(*) AS n FROM events WHERE user_id = ? AND kind = 'talk' AND local_date = ?"),
  };
  const clip = (t, n) => { const x = (t ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };

  // ── The views ledger: what the user said they believe, want or wonder, noted by Claude after a conversation or a
  // daily answer (quietly, in the background). It steers the next daily ideas and comes back in Talk to compare. ──
  function noteFrom(uid, date, said, context, source) {
    if (!talk || !said || said.length < 25) return Promise.resolve(null);
    const states = talkStates(uid, date);
    const visible = [...states].filter(([, st]) => st !== 'today').map(([id]) => id).concat(tq.practices.all().map((p) => p.id));
    const catalogue = visible.map((id) => q.node.get(id)).filter(Boolean).map((n) => `${n.id} | ${n.title}`).join('\n');
    const known = new Set(visible);
    return noteViews(talk, { said: clip(said, 4000), context: clip(context, 600), catalogue })
      .then((r) => {
        for (const v of r?.views ?? []) {
          if (!['view', 'goal', 'question'].includes(v.kind) || !v.topic || !v.text) continue;
          const ideas = (v.ideas ?? []).filter((id) => known.has(id)).slice(0, 3);
          vq.add.run(uid, v.kind, clip(v.topic, 60), clip(v.text, 400), JSON.stringify(ideas), source, date);
        }
        return r;
      })
      .catch((e) => { console.warn(`Noting views: ${e.status ?? ''} ${e.message}`); return null; });
  }
  // How far along they are, so Talk can meet them there and the walk can go deeper with time.
  function experienceOf(uid) {
    const written = q.writtenCount.get(uid).n;
    const talks = vq.talkCount.get(uid).n;
    const stage = written < 5 ? 'beginning' : written < 20 ? 'exploring' : written < 60 ? 'deepening' : 'seasoned';
    const how = {
      beginning: 'new to Continuum (this says nothing about what they know: judge that from how they write; connect to the ideas they have met as they meet them).',
      exploring: 'they have met a handful of ideas here; connect new ones to those.',
      deepening: 'they have met many ideas here; connect widely across them, and to how their own views have moved.',
      seasoned: 'a long-time reader here; connect across everything they have met and written.',
    }[stage];
    return { stage, written, talks, text: `${written} ideas written on, ${talks} conversations; ${how}` };
  }
  const viewsText = (uid) => vq.recent.all(uid, 40).map((v) => `${v.local_date} | ${v.kind}: ${v.topic} | ${v.body}`).join('\n');
  // What the user may see, one line each: never an upcoming daily card or today's unwritten card.
  // states: id -> the user's state for it (mapEntries), computed once per request.
  const hiddenIn = (states, n) => n.type !== 'practice' && ['upcoming', 'today'].includes(states.get(n.id));
  const talkStates = (uid, date) => new Map(mapEntries(uid, date).map((e) => [e.id, e.state]));
  tq.practices = db.prepare("SELECT id FROM nodes WHERE type = 'practice'");
  function talkCatalogue(states) {
    const ids = [...[...states].filter(([, st]) => st !== 'upcoming' && st !== 'today').map(([id]) => id), ...tq.practices.all().map((p) => p.id)];
    return [...new Set(ids)].map((id) => q.node.get(id)).filter(Boolean).sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.id.localeCompare(b.id))
      .map((n) => [n.id, n.title, [n.thinker, n.year != null ? (n.year < 0 ? `${-n.year} BCE` : n.year) : null].filter(Boolean).join(', ') || '-',
        n.type === 'practice' ? 'practice' : n.field, themesOf(n.id).map((t) => t.name).join('; ') || '-', clip(n.plain_face, 150)].join(' | '))
      .join('\n');
  }
  const AGREE = { 2: 'clearly finds the first camp\'s case stronger', 1: 'leans to the first camp', 0: 'finds both have a point', '-1': 'leans to the second camp', '-2': 'clearly finds the second camp\'s case stronger' };
  const interviewLines = (uid) => {
    const rows = sq.all.all(uid);
    if (!rows.length) return '';
    return `\n\nFrom the great debates, the welcome interview (for planning their journey; these are open questions, never a position to attack):\n${rows.map((a) => {
      const qn = stanceById.get(a.stance_id); return qn ? `- "${qn.question}" (first camp: ${qn.a.who}; second: ${qn.b.who}): ${AGREE[a.agree]}${a.basis ? ` (${BASIS[a.basis].toLowerCase()})` : ''}` : '';
    }).filter(Boolean).join('\n')}`;
  };
  function talkDiary(uid, states) {
    const { answers, notes, kept } = discovery(uid, (id) => states.get(id) === 'upcoming');
    return [
      ...answers.map((a) => ({ at: a.created_at, line: `${a.local_date} answer on [[${a.id}]] ("${clip(a.prompt, 160)}"): ${clip(a.body, 500)}` })),
      ...notes.map((n) => ({ at: n.updated_at, line: `${n.local_date} note on [[${n.id}]]: ${clip(n.body, 500)}` })),
      ...kept.map((f) => ({ at: f.created_at, line: `${f.created_at.slice(0, 10)} kept a line from [[${f.id}]]: ${clip(firstLine(f.source_face), 200)}` })),
    ].sort((x, y) => y.at.localeCompare(x.at)).slice(0, 40).map((x) => x.line).join('\n')
      + interviewLines(uid);
  }
  // One idea, opened for the conversation partner: the same reveal rules as the app (misreadings after writing).
  function talkIdea(uid, date, states, id) {
    const n = q.node.get(id);
    if (!n || hiddenIn(states, n)) return null;
    const full = fullNode(n, uid, date);
    const steps = practiceSteps[n.id];
    return JSON.stringify({
      id: n.id, title: n.title, type: n.type, thinker: n.thinker, year: n.year, field: n.field,
      plain: n.plain_face, source: n.source_face, citation: n.source_citation, misreading: full.misreading,
      opinions: full.opinions?.map((o) => ({ role: o.role, author: o.author, gist: o.gist, quote: o.quote })) ?? null,
      practice_steps: steps ? { ten_seconds: steps.tiny, one_minute: steps.small, five_minutes: steps.full } : null,
      themes: full.themes.map((t) => t.name),
      links: full.neighbours.filter((r) => !hiddenIn(states, r))
        .map((r) => ({ id: r.id, title: r.title, relation: r.relation, direction: r.dir === 'in' ? 'this idea came from it' : 'it came from this idea', note: r.note })),
    });
  }
  const talkRefs = (states, ids) => Object.fromEntries(ids.map((id) => {
    const n = q.node.get(id);
    return n && !hiddenIn(states, n) ? [id, { title: n.title, type: n.type, field: n.field, thinker: n.thinker, citation: n.source_citation ?? null, url: n.source_url ?? null }] : null;
  }).filter(Boolean));
  // The user-visible transcript: their words and the replies, not the look-ups or the model's thinking.
  const transcript = (messages) => messages.flatMap((m) => {
    if (m.role === 'user' && typeof m.content === 'string') return [{ who: 'you', text: m.content }];
    if (m.role === 'assistant') {
      const text = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
      return text ? [{ who: 'map', text }] : [];
    }
    return [];
  }).reduce((out, x) => { const last = out.at(-1); if (last && last.who === x.who && x.who === 'map') last.text += ` ${x.text}`; else out.push({ ...x }); return out; }, []);

  app.get('/api/talk', auth, (req, res) => {
    const date = localDate(req.query.date);
    const id = Number(req.query.id) || tq.latest.get(req.user.id)?.id;
    const t = id && tq.get.get(id, req.user.id);
    const turns = t ? withVias(transcript(JSON.parse(t.messages)), t.vias) : [];
    const dflt = tq.userDepth.get(req.user.id)?.depth ?? 1;
    res.json({ enabled: Boolean(talk), id: t?.id ?? null, turns, depth: t?.depth ?? dflt, depth_default: dflt, depth_here: t?.depth ?? null, role: t?.role ?? null, refs: talkRefs(talkStates(req.user.id, date), referencedIds(turns.map((x) => x.text).join(' '))) });
  });
  app.post('/api/talk/new', auth, (req, res) => res.json({ id: Number(tq.create.run(req.user.id).lastInsertRowid) }));

  // How deep Continuum goes, and in what voice. The level is the user's (their default, or raised for one conversation
  // when they accept an offer); a role (e.g. "a shaman") belongs to one conversation.
  const depthOf = (uid, t) => t?.depth ?? tq.userDepth.get(uid)?.depth ?? 1;
  app.post('/api/talk/settings', auth, (req, res) => {
    const uid = req.user.id; const b = req.body ?? {};
    const level = Number(b.depth);
    if (b.depth != null && ![1, 2, 3].includes(level)) return res.status(400).json({ error: 'bad_depth' });
    let t = Number(b.id) ? tq.get.get(Number(b.id), uid) : null;
    if (b.id && !t) return res.status(404).json({ error: 'not_found' });
    if (b.depth != null && b.scope === 'default') { tq.setUserDepth.run(level, uid); if (t) { tq.setTalk.run(null, t.role, t.id, uid); t = tq.get.get(t.id, uid); } }
    const needTalk = (b.depth != null && b.scope === 'talk') || 'role' in b;
    if (needTalk && !t) t = tq.get.get(Number(tq.create.run(uid).lastInsertRowid), uid);
    if (t && needTalk) {
      const role = 'role' in b ? (typeof b.role === 'string' ? b.role.replace(/\s+/g, ' ').trim().slice(0, 80) || null : null) : t.role;
      tq.setTalk.run(b.depth != null && b.scope === 'talk' ? level : t.depth, role, t.id, uid); t = tq.get.get(t.id, uid);
    }
    const dflt = tq.userDepth.get(uid)?.depth ?? 1;
    res.json({ id: t?.id ?? null, depth: depthOf(uid, t), depth_default: dflt, depth_here: t?.depth ?? null, role: t?.role ?? null });
  });
  // Earlier conversations, as Continuum sees them: their summaries (title, key points, threads to pick up).
  function pastText(uid, exceptId) {
    const reflections = rfq.recent.all(uid).map((r) => { const p = JSON.parse(r.prompt);
      return `- ${r.local_date} · after "${r.title}"${r.skipped ? ', their thoughts' : `, ${REFLECT_LABEL[r.kind].toLowerCase()} "${p.question}"`}: "${clip(r.response, 200)}"`; });
    return [...(reflections.length ? ['Lately, after passages in the trainer:', ...reflections] : []), ...tq.past.all(uid, exceptId ?? 0).map((t) => {
      const s = JSON.parse(t.summary);
      const threads = (s.connections ?? []).map((c) => `${c.name} (${c.link}) next time: ${c.ask}`).join('; ');
      return `- ${s.title} · ${t.updated_at.slice(0, 10)}. ${(s.points ?? []).join(' ')}${threads ? ` Threads: ${threads}` : ''}`;
    })].join('\n');
  }

  // How each of the user's messages was given (voice or typed), in order.
  const withVias = (turns, vias) => { const v = JSON.parse(vias ?? '[]'); let k = 0; return turns.map((x) => (x.who === 'you' ? { ...x, via: v[k++] ?? 'typed' } : x)); };

  // ── A running summary of each conversation: what it is about, the key points, the perspectives the replies offered,
  // and the sources (the ideas named and the pages found, listed by the app, not written by the model). Brought up to
  // date in the background after each exchange; kept with the conversation, for that user only, and never logged.
  const summarizing = new Map(); // talk id -> promise
  function summaryOf(t, uid, date) {
    const turns = transcript(JSON.parse(t.messages));
    const s = t.summary ? JSON.parse(t.summary) : null;
    const states = talkStates(uid, date);
    const ideas = Object.entries(talkRefs(states, referencedIds(turns.filter((x) => x.who === 'map').map((x) => x.text).join(' '))))
      .map(([id, r]) => ({ id, title: r.title, thinker: r.thinker, citation: r.citation, url: r.url }));
    return {
      id: t.id, title: s?.title ?? clip(turns.find((x) => x.who === 'you')?.text, 60), points: s?.points ?? [], perspectives: s?.perspectives ?? [], connections: s?.connections ?? [],
      sources: { ideas, pages: JSON.parse(t.sources ?? '[]') }, upto: s?.upto ?? 0, turns: turns.length, updated: t.updated_at,
      pending: summarizing.has(t.id) || (s?.upto ?? 0) < turns.length,
    };
  }
  function updateSummary(uid, id) {
    if (summarizing.has(id)) return summarizing.get(id);
    const job = (async () => {
      const t = tq.get.get(id, uid); if (!t) return;
      const turns = transcript(JSON.parse(t.messages)).map((x) => ({ ...x, text: x.text.replace(/\[\[([a-z0-9_]+)\]\]/g, (_, nid) => q.node.get(nid)?.title ?? nid) }));
      const prev = t.summary ? JSON.parse(t.summary) : null;
      const fresh = turns.slice(prev?.upto ?? 0);
      if (!fresh.length) return;
      let next = null;
      if (talk) {
        try { next = await summarizeTalk(talk, { previous: prev && { title: prev.title, points: prev.points, perspectives: prev.perspectives, connections: prev.connections ?? [] }, turns: fresh }); } catch (e) { console.warn(`Talk summary: Claude failed (${e.status ?? ''} ${e.name ?? 'error'})`); }
      }
      // Without Claude (or if it fails): what the user said, in order, so the summary is never empty.
      if (!next) next = { title: prev?.title ?? clip(turns.find((x) => x.who === 'you')?.text, 60), points: [...(prev?.points ?? []), ...fresh.filter((x) => x.who === 'you').map((x) => `You said: ${clip(x.text, 140)}`)].slice(-7), perspectives: prev?.perspectives ?? [], connections: prev?.connections ?? [] };
      tq.setSummary.run(JSON.stringify({ ...next, upto: turns.length }), id, uid);
    })().catch((e) => console.warn(`Talk summary: the update failed (${e.status ?? ''} ${e.name ?? 'error'})`)) // no content in the log
      .finally(() => summarizing.delete(id));
    summarizing.set(id, job);
    return job;
  }
  app.get('/api/talk/:id/summary', auth, (req, res) => {
    const t = tq.get.get(Number(req.params.id), req.user.id);
    if (!t) return res.status(404).json({ error: 'not_found' });
    const s = summaryOf(t, req.user.id, localDate(req.query.date));
    if (s.pending && !summarizing.has(t.id)) updateSummary(req.user.id, t.id); // catch up anything missed (a restart)
    res.json(s);
  });
  // The conversations so far, newest first, each with its summary's title and first points.
  app.get('/api/talks', auth, (req, res) => {
    res.json({ talks: tq.list.all(req.user.id).map((t) => {
      const s = t.summary ? JSON.parse(t.summary) : null; const turns = transcript(JSON.parse(t.messages));
      return { id: t.id, title: s?.title ?? clip(turns.find((x) => x.who === 'you')?.text, 60), points: (s?.points ?? []).slice(0, 2), turns: turns.length, updated: t.updated_at };
    }).filter((t) => t.turns > 0) });
  });
  // A message in, the reply streamed back as lines of JSON: {t:'text', d} while it is written, then {t:'done', refs}.
  // For trying Talk out: one message answered exactly as Talk would (their map, what has been learned, their depth),
  // with nothing kept: no conversation, no views noted, no themes. The reply, the ideas it named and the pages it found.
  app.post('/api/diag/talk', auth, async (req, res) => {
    if (!talk) return res.json({ ok: false, why: 'no ANTHROPIC_API_KEY on the server' });
    const date = localDate(req.body?.date); const uid = req.user.id; const text = String(req.body?.text ?? '').trim().slice(0, 2000);
    if (!text) return res.status(400).json({ error: 'bad' });
    const states = talkStates(uid, date); const depth = [1, 2, 3].includes(Number(req.body?.depth)) ? Number(req.body.depth) : (tq.userDepth.get(uid)?.depth ?? 1);
    const system = systemBlocks({ catalogue: talkCatalogue(states), diary: talkDiary(uid, states), today: date, views: viewsText(uid), experience: experienceOf(uid).text, cases: casesText(uid), checks: surveysText(uid, date), session: sessionText({ depth }), themes: themesText(uid) });
    let reply = ''; const messages = [{ role: 'user', content: text }];
    try {
      const found = await answer(talk, { system, messages, onText: (d) => { reply += d; }, readIdea: (id) => talkIdea(uid, date, states, id) });
      const sources = (await Promise.all(found.sources.map(async (p) => ((await pageCheck.check(p.url).catch(() => false)) ? p : null)))).filter(Boolean);
      const refs = talkRefs(states, referencedIds(reply));
      res.json({ ok: true, found: found.sources.length, text, depth, reply: reply.trim().replace(/\[\[([a-z0-9_]+)\]\]/g, (m, id) => (refs[id] ? `«${refs[id].title}»` : m)), ideas: Object.values(refs).map((r) => `${r.title}${r.thinker ? ` (${r.thinker})` : ''}`), sources });
    } catch (e) { res.json({ ok: false, why: claudeTrouble(e), status: e.status ?? null, message: String(e.error?.error?.message ?? e.message ?? '').slice(0, 300) }); }
  });
  app.post('/api/talk', auth, async (req, res) => {
    if (!talk) return res.status(404).json({ error: 'talk_off' });
    const uid = req.user.id; const date = localDate(req.body?.date);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'empty' });
    if (text.length > MAX_USER_TEXT) return res.status(400).json({ error: 'too_long' });
    if (tq.today.get(uid, date).n >= talkDailyLimit) return res.status(429).json({ error: 'daily_limit' });
    const mode = req.body?.mode;
    if (mode != null && !(mode in MODES)) return res.status(400).json({ error: 'bad_mode' });
    // Finding local volunteering is a one-off: the place they name is not kept (no conversation is stored).
    const keep = mode !== 'act';
    let t = keep && Number(req.body?.id) ? tq.get.get(Number(req.body.id), uid) : null;
    if (!t) t = keep ? { id: Number(tq.create.run(uid).lastInsertRowid), messages: '[]' } : { id: null, messages: '[]' };
    const messages = JSON.parse(t.messages);
    const vias = JSON.parse(t.vias ?? '[]'); vias.push(req.body?.via === 'voice' ? 'voice' : 'typed');
    messages.push({ role: 'user', content: text });
    if (mode) messages.push({ role: 'system', content: MODES[mode] });
    // Change order: read the weight before writing the reply. Heavy: the slower, gentler way, for this turn. In a heavy
    // stretch: still no cheerleading.
    // Alongside the reply, a quiet check for signs of danger to themselves or others: help goes on screen. Nothing is
    // stored, logged or sent anywhere else. It also carries Claude's reading of the message's weight.
    const lastReply = transcript(messages.slice(0, -1)).filter((x) => x.who === 'map').at(-1)?.text ?? '';
    const risk = riskCheck(talk, { text, before: lastReply }).catch(() => null);
    const weight = await weigh(uid, date, text, 'talk', risk);
    const stretch = weight.level === 'heavy' ? null : heavyOf(uid, date);
    if (weight.level === 'heavy') messages.push({ role: 'system', content: heavyGuide(weight) });
    else if (stretch) messages.push({ role: 'system', content: heavyStretchGuide(stretch) });
    q.insertEvent.run(uid, 'talk', null, date);
    res.set({ 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const send = (o) => res.write(`${JSON.stringify(o)}\n`);
    send({ t: 'start', id: t.id });
    let reply = '';
    try {
      const states = talkStates(uid, date);
      const depth = depthOf(uid, t);
      const session = keep ? sessionText({ depth, role: t.role ?? null, past: pastText(uid, t.id) }) : '';
      // What the instructions say about this person is set once per conversation per day: their views are noted after
      // every message, and changing the instructions each time would make the whole conversation uncacheable. What
      // they said since is in the conversation itself.
      const fkey = t.id ? `${t.id}|${date}|${session.length}` : null;
      let system = fkey && frozenSystem.get(fkey);
      if (!system) {
        system = systemBlocks({ catalogue: talkCatalogue(states), diary: talkDiary(uid, states), today: date, views: viewsText(uid), experience: experienceOf(uid).text, cases: casesText(uid), checks: surveysText(uid, date), session, themes: themesText(uid) });
        if (fkey) { frozenSystem.set(fkey, system); if (frozenSystem.size > 300) frozenSystem.delete(frozenSystem.keys().next().value); }
      }
      const found = await answer(talk, { system, messages, onText: (d) => { reply += d; send({ t: 'text', d }); }, readIdea: (id) => talkIdea(uid, date, states, id) });
      // Every page a reply cites is checked (quickly, and remembered for fifteen minutes) before it is shown: a page that
      // does not answer is left out, never shown as a dead link.
      const sources = (await Promise.all(found.sources.map(async (p) => ((await pageCheck.check(p.url).catch(() => false)) ? p : null)))).filter(Boolean);
      if (keep) {
        const pages = JSON.parse(t.sources ?? '[]');
        for (const p of sources) if (!pages.some((x) => x.url === p.url)) pages.push(p);
        tq.save.run(JSON.stringify(messages), JSON.stringify(vias), JSON.stringify(pages), t.id);
      }
      // Nothing about them is kept from a message the safety check flags (no views, no people, no summary of it).
      const r = await risk;
      if (keep && !flaggedRisk(r)) {
        updateSummary(uid, t.id);
        noteFrom(uid, date, text, `In a conversation${mode ? ` (${mode})` : ''}; the reply began: ${reply.slice(0, 300)}`, 'talk');
        notePeople(uid, text);
      }
      if (r && r.risk !== 'none') send({ t: 'safety', risk: r.risk, imminent: Boolean(r.imminent) });
      // A stock line that slipped through a heavy reply is logged (the kind only), to tighten the guide.
      if (weight.level === 'heavy' && hasStockLine(reply)) console.warn(`Talk: a stock line slipped into a heavy reply (${weight.kind})`);
      // Near the end of this month's allowance (governor on): a quiet heads-up under the reply.
      const al = govMode() === 'on' ? allowance(uid) : null;
      send({ t: 'done', refs: talkRefs(states, referencedIds(reply)), sources, offer: keep && depth < 3 && weight.level !== 'heavy' && reply.includes('[[go_deeper]]') ? depth + 1 : null, weight: weight.level, ...(al?.near ? { allowance: { ...al, used: undefined } } : {}) });
    } catch (e) {
      console.warn(`Talk: the request to Claude failed: ${e.status ?? ''} ${e.message}`);
      send({ t: 'error', error: claudeTrouble(e), ...(e?.allowance ? { allowance: { ...e.allowance, used: undefined } } : {}) });
    }
    res.end();
  });

  // ── Working through a problem: an interview, a plan from the whole map, a course, and check-ins ──
  const CHECKIN_DAYS = 3; const MAX_QUESTIONS = 6;
  const kq = {
    add: db.prepare('INSERT INTO cases (user_id, problem, turns, local_date, touched_date, prefer) VALUES (?, ?, ?, ?, ?, ?)'),
    sessions: db.prepare('SELECT idx, reflection, reply, next, local_date FROM case_sessions WHERE case_id = ? AND therapy = ? ORDER BY idx, id'),
    allSessions: db.prepare('SELECT therapy, idx, reflection, local_date FROM case_sessions WHERE case_id = ? ORDER BY id'),
    addSession: db.prepare('INSERT INTO case_sessions (case_id, therapy, idx, reflection, reply, next, local_date) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    setPlan: db.prepare('UPDATE cases SET plan = ?, touched_date = ? WHERE id = ?'),
    withProgram: db.prepare("SELECT * FROM cases WHERE user_id = ? AND status = 'open' AND plan LIKE '%\"program\":[{%' ORDER BY touched_date DESC"),
    get: db.prepare('SELECT * FROM cases WHERE id = ? AND user_id = ?'),
    all: db.prepare("SELECT * FROM cases WHERE user_id = ? ORDER BY status = 'closed', touched_date DESC, id DESC"),
    open: db.prepare("SELECT * FROM cases WHERE user_id = ? AND status = 'open' ORDER BY touched_date DESC LIMIT 3"),
    started: db.prepare("SELECT title, route FROM cases WHERE user_id = ? AND status = 'open' AND started = 1 ORDER BY touched_date DESC"),
    due: db.prepare("SELECT * FROM cases WHERE user_id = ? AND status = 'open' AND touched_date <= ? ORDER BY touched_date LIMIT 1"),
    turns: db.prepare('UPDATE cases SET turns = ?, touched_date = ? WHERE id = ?'),
    plan: db.prepare("UPDATE cases SET plan = ?, title = ?, route = ?, status = 'open', touched_date = ? WHERE id = ?"),
    checkin: db.prepare('UPDATE cases SET checkins = ?, route = ?, touched_date = ? WHERE id = ?'),
    start: db.prepare('UPDATE cases SET started = 1, touched_date = ? WHERE id = ?'),
    status: db.prepare('UPDATE cases SET status = ? WHERE id = ?'),
  };
  function cleanOffer(o, uid, date) {
    if (o?.kind === 'survey' && surveyById(o.id)) {
      const recent = svq.since.all(uid, shiftDay(date, -14)).some((r) => r.survey_id === o.id);
      return recent ? null : { kind: 'survey', id: o.id, why: o.why ?? '' };
    }
    if (o?.kind === 'idea') { const n = q.node.get(o.id); if (n && !hiddenIn(caseStates(uid, date), n)) return { kind: 'idea', id: n.id, why: o.why ?? '' }; }
    return null;
  }
  const lastQuestion = (c) => JSON.parse(c.checkins).at(-1)?.check_in ?? JSON.parse(c.plan ?? '{}').check_in ?? 'How is it going?';
  // The programme: the chosen therapy tailored to the problem, its sessions (done ones with the reflection and the
  // reply), the one to do next, and when it opens (one session a day at most; a "repeat" keeps the same one).
  function programOf(c, plan, date = localDate()) {
    const a = plan?.approach; const t = a && THERAPIES.find((x) => x.id === a.therapy);
    if (!t || !plan.program?.length) return null;
    const done = kq.sessions.all(c.id, t.id);
    const passed = done.filter((d) => d.next !== 'repeat'); const current = Math.min(passed.length, plan.program.length);
    const last = done.at(-1);
    return {
      therapy: t.id, name: t.name, short: t.short ?? null, school: t.school, self_help: t.self_help, needs_professional: t.needs_professional,
      why: a.why, tailored: a.tailored, professional: Boolean(a.professional), professional_note: a.professional_note,
      sessions: plan.program.map((x, i) => ({ ...x, done: done.filter((d) => d.idx === i).map((d) => ({ date: d.local_date, reflection: d.reflection, reply: d.reply, next: d.next })) })),
      current, finished: current >= plan.program.length, opens: last && last.local_date >= date ? shiftDay(last.local_date, 1) : null,
      alternatives: (plan.alternatives ?? []).map((x) => ({ ...x, name: THERAPIES.find((y) => y.id === x.therapy)?.name })).filter((x) => x.name),
    };
  }
  function caseOut(c, states, date) {
    const turns = JSON.parse(c.turns); const plan = c.plan ? JSON.parse(c.plan) : null; const route = JSON.parse(c.route);
    const ids = [...turns.filter((x) => x.offer?.kind === 'idea').map((x) => x.offer.id), ...route.map((r) => r.id), ...(plan?.pitfalls ?? []).map((p) => p.idea), plan?.practice, ...(plan?.lenses ?? []).map((l) => l.practice), ...(plan?.wisdom ?? []).map((w) => w.idea),
      ...JSON.parse(c.checkins).flatMap((x) => (x.noticed ?? []).map((p) => p.idea))].filter(Boolean);
    const program = programOf(c, plan, date);
    for (const x of program?.sessions ?? []) if (x.practice) ids.push(x.practice);
    return {
      program,
      id: c.id, title: c.title, problem: c.problem, status: c.status, started: Boolean(c.started), date: c.local_date, touched: c.touched_date,
      turns, plan, route, checkins: JSON.parse(c.checkins), question: c.status === 'open' ? lastQuestion(c) : null,
      refs: talkRefs(states, [...new Set(ids)]),
    };
  }
  // Only ideas the user may see, practices aside; a pitfall's idea is dropped (kept blank) when it is not one of them.
  function cleanPlan(plan, states) {
    const ok = (id) => { const n = id && q.node.get(id); return Boolean(n && !hiddenIn(states, n)); };
    const route = (plan.route ?? []).filter((r) => ok(r.id) && q.node.get(r.id).type !== 'practice')
      .filter((r, i, a) => a.findIndex((x) => x.id === r.id) === i).slice(0, 6);
    const pit = (p) => ({ ...p, idea: ok(p.idea) ? p.idea : '' });
    const known = (id) => THERAPIES.some((t) => t.id === id);
    const practiceOk = (id) => ok(id) && q.node.get(id).type === 'practice';
    const approach = plan.approach && known(plan.approach.therapy) ? { ...plan.approach } : null;
    const program = approach ? (plan.program ?? []).slice(0, 8).map((x) => ({ title: x.title, aim: x.aim, exercise: x.exercise, practice: practiceOk(x.practice) ? x.practice : '' })) : [];
    const alternatives = (plan.alternatives ?? []).filter((x) => known(x.therapy) && x.therapy !== approach?.therapy).slice(0, 2);
    const problems = (plan.problems ?? []).filter((x) => PROBLEMS[x]).slice(0, 3);
    const lenses = (plan.lenses ?? []).map((l) => { const sc = SCHOOLS.find((x) => x.id === l.school); return sc && { school: sc.id, name: sc.name, sees: l.sees, method: l.method, practice: ok(l.practice) && q.node.get(l.practice).type === 'practice' ? l.practice : '' }; }).filter(Boolean).slice(0, 4);
    const wisdom = (plan.wisdom ?? []).filter((w) => w.counsel && w.question).map((w) => ({ tradition: w.tradition, idea: ok(w.idea) ? w.idea : '', counsel: w.counsel, question: w.question })).slice(0, 4);
    const lead = ['therapy', 'philosophy', 'practice', 'professional'].includes(plan.lead?.kind) ? { kind: plan.lead.kind, why: plan.lead.why ?? '' } : null;
    return { ...plan, lead, approach, program, alternatives, problems, wisdom, route, lenses, survey: surveyById(plan.survey) ? plan.survey : '', pitfalls: (plan.pitfalls ?? []).slice(0, 4).map(pit), noticed: plan.noticed?.map(pit),
      practice: ok(plan.practice) && q.node.get(plan.practice).type === 'practice' ? plan.practice : '' };
  }
  // For Talk: the problems they are working through, with the pitfalls named so far.
  function casesText(uid) {
    return kq.open.all(uid).map((c) => {
      const plan = JSON.parse(c.plan ?? '{}'); const seen = JSON.parse(c.checkins).flatMap((x) => x.noticed ?? []);
      const pits = [...(plan.pitfalls ?? []), ...seen].map((p) => `${p.name} (${p.kind}${p.idea ? `, answered by [[${p.idea}]]` : ''})`);
      return `- ${c.local_date}: "${c.title}". Pitfalls: ${[...new Set(pits)].join('; ') || 'none named'}. Course: ${JSON.parse(c.route).map((r) => `[[${r.id}]]`).join(', ')}.`;
    }).join('\n');
  }
  // Their recent writing and talk, dated, for a check-in to look at how they have been thinking.
  function recentLines(uid, since) {
    const answers = db.prepare("SELECT n.title, j.body, j.local_date FROM journal j JOIN nodes n ON n.id = j.node_id WHERE j.user_id = ? AND j.local_date >= ? ORDER BY j.local_date DESC LIMIT 12").all(uid, since);
    const notes = db.prepare('SELECT n.title, t.body, t.local_date FROM notes t JOIN nodes n ON n.id = t.node_id WHERE t.user_id = ? AND t.local_date >= ? ORDER BY t.local_date DESC LIMIT 12').all(uid, since);
    const said = vq.since.all(uid, since).slice(0, 20);
    return [
      ...answers.map((a) => `${a.local_date} answer on "${a.title}": ${clip(a.body, 400)}`),
      ...notes.map((n) => `${n.local_date} note on "${n.title}": ${clip(n.body, 400)}`),
      ...said.map((v) => `${v.local_date} said (${v.kind}, ${v.topic}): ${v.body}`),
    ].join('\n');
  }
  const caseStates = (uid, date) => talkStates(uid, date);
  const catalogueFor = (states) => talkCatalogue(states);
  function guardTalk(req, res) {
    if (!talk) { res.status(404).json({ error: 'talk_off' }); return false; }
    if (tq.today.get(req.user.id, localDate(req.body?.date)).n >= talkDailyLimit) { res.status(429).json({ error: 'daily_limit' }); return false; }
    q.insertEvent.run(req.user.id, 'talk', null, localDate(req.body?.date));
    return true;
  }
  const failed = (res, e, what) => { console.warn(`${what}: ${e.status ?? ''} ${e.message}`); res.status(502).json({ error: 'claude_failed' }); };
  async function makePlan(uid, date, c, states) {
    const plan = await writePlan(talk, { problem: c.problem, turns: JSON.parse(c.turns).filter((t) => t.a), catalogue: catalogueFor(states), views: viewsText(uid), diary: talkDiary(uid, states), schools: schoolsText, surveys: surveysList, checks: surveysText(uid, date), therapies: therapiesText + `\n\nThe problem tags: ${problemsText}`, prefer: c.prefer ? THERAPIES.find((t) => t.id === c.prefer)?.name ?? '' : '' });
    if (!plan) return null;
    const clean = cleanPlan(plan, states);
    kq.plan.run(JSON.stringify(clean), clip(clean.title, 80) || 'A problem to work through', JSON.stringify(clean.route), date, c.id);
    return clean;
  }

  app.get('/api/cases', auth, (req, res) => {
    const date = localDate(req.query.date); const states = caseStates(req.user.id, date);
    res.json({ enabled: Boolean(talk), cases: kq.all.all(req.user.id).map((c) => caseOut(c, states, date)) });
  });
  app.get('/api/cases/:id', auth, (req, res) => {
    const c = kq.get.get(Number(req.params.id), req.user.id);
    if (!c) return res.status(404).json({ error: 'not_found' });
    res.json({ case: caseOut(c, caseStates(req.user.id, localDate(req.query.date)), localDate(req.query.date)) });
  });
  // A problem, in the user's words: the first question back.
  app.post('/api/cases', auth, async (req, res) => {
    const problem = typeof req.body?.problem === 'string' ? req.body.problem.trim() : '';
    if (problem.length < 3 || problem.length > MAX_USER_TEXT) return res.status(400).json({ error: 'bad_problem' });
    if (!guardTalk(req, res)) return;
    const uid = req.user.id; const date = localDate(req.body?.date);
    try {
      const step = await interviewStep(talk, { problem, turns: [], views: viewsText(uid), experience: experienceOf(uid).text, catalogue: catalogueFor(caseStates(uid, date)), surveys: surveysList, checks: surveysText(uid, date) });
      if (!step) return res.status(502).json({ error: 'claude_failed' });
      const prefer = THERAPIES.some((t) => t.id === req.body?.prefer) ? req.body.prefer : null; // started from a therapy's page
      const id = Number(kq.add.run(uid, problem, JSON.stringify([{ q: step.question, reflect: step.reflect, a: null, concern: step.concern, offer: cleanOffer(step.offer, uid, date) }]), date, date, prefer).lastInsertRowid);
      noteFrom(uid, date, problem, 'A problem they brought to Continuum to work through.', 'problem');
      res.json({ case: caseOut(kq.get.get(id, uid), caseStates(uid, date), date), concern: step.concern });
    } catch (e) { failed(res, e, 'Interview'); }
  });
  // An answer to the waiting question: the next question, or (when understood, or asked for) the plan.
  app.post('/api/cases/:id/answer', auth, async (req, res) => {
    const uid = req.user.id; const date = localDate(req.body?.date);
    const c = kq.get.get(Number(req.params.id), uid);
    if (!c || c.status !== 'interview') return res.status(404).json({ error: 'not_found' });
    const answer = typeof req.body?.answer === 'string' ? req.body.answer.trim() : '';
    const enough = req.body?.enough === true;
    if (!answer && !enough) return res.status(400).json({ error: 'empty' });
    if (answer.length > MAX_USER_TEXT) return res.status(400).json({ error: 'too_long' });
    if (!guardTalk(req, res)) return;
    const turns = JSON.parse(c.turns);
    if (answer && turns.at(-1) && turns.at(-1).a == null) turns.at(-1).a = answer;
    else if (turns.at(-1)?.a == null) turns.pop(); // "enough" with the question unanswered
    kq.turns.run(JSON.stringify(turns), date, c.id);
    if (answer) noteFrom(uid, date, answer, `Answering "${turns.at(-1).q}" about a problem: ${clip(c.problem, 200)}`, 'problem');
    const states = caseStates(uid, date);
    try {
      let step = null;
      if (!enough && turns.length < MAX_QUESTIONS) {
        step = await interviewStep(talk, { problem: c.problem, turns, views: viewsText(uid), experience: experienceOf(uid).text, catalogue: catalogueFor(states), surveys: surveysList, checks: surveysText(uid, date) });
        if (!step) return res.status(502).json({ error: 'claude_failed' });
        if (!step.done || step.concern) {
          turns.push({ q: step.question, reflect: step.reflect, a: null, concern: step.concern, offer: cleanOffer(step.offer, uid, date) });
          kq.turns.run(JSON.stringify(turns), date, c.id);
          return res.json({ case: caseOut(kq.get.get(c.id, uid), states, date), concern: step.concern });
        }
      }
      if (step?.reflect) { turns.push({ q: null, reflect: step.reflect, a: null }); kq.turns.run(JSON.stringify(turns), date, c.id); }
      const plan = await makePlan(uid, date, kq.get.get(c.id, uid), states);
      if (!plan) return res.status(502).json({ error: 'claude_failed' });
      res.json({ case: caseOut(kq.get.get(c.id, uid), states, date), concern: plan.concern });
    } catch (e) { failed(res, e, 'Interview'); }
  });
  // Set the route as their course: it leads the daily ideas, one stop a day.
  app.post('/api/cases/:id/start', auth, (req, res) => {
    const date = localDate(req.body?.date);
    const c = kq.get.get(Number(req.params.id), req.user.id);
    if (!c || c.status !== 'open') return res.status(404).json({ error: 'not_found' });
    kq.start.run(date, c.id);
    if (!q.writtenOn.get(req.user.id, date)) q.dropPick.run(req.user.id, date);
    res.json({ ok: true });
  });
  // How is it going: a reply, pitfalls noticed (now and in their recent writing), and the course kept or changed.
  app.post('/api/cases/:id/checkin', auth, async (req, res) => {
    const uid = req.user.id; const date = localDate(req.body?.date);
    const c = kq.get.get(Number(req.params.id), uid);
    if (!c || c.status !== 'open') return res.status(404).json({ error: 'not_found' });
    const answer = typeof req.body?.answer === 'string' ? req.body.answer.trim() : '';
    if (!answer || answer.length > MAX_USER_TEXT) return res.status(400).json({ error: 'bad_answer' });
    if (!guardTalk(req, res)) return;
    const states = caseStates(uid, date);
    const history = JSON.parse(c.checkins);
    try {
      const r = await checkIn(talk, {
        title: c.title, problem: c.problem, plan: { ...JSON.parse(c.plan), route: JSON.parse(c.route) },
        history: history.map((x) => `${x.date} (${x.progress}): they said "${clip(x.answer, 300)}"`).join('\n'),
        answer, recent: recentLines(uid, history.at(-1)?.date ?? c.local_date), catalogue: catalogueFor(states), checks: surveysText(uid, date),
      });
      if (!r) return res.status(502).json({ error: 'claude_failed' });
      const clean = cleanPlan({ ...r, pitfalls: [] }, states);
      const route = clean.route.length >= 2 ? clean.route : JSON.parse(c.route);
      history.push({ date, answer, question: lastQuestion(c), reply: r.reply, progress: r.progress, noticed: clean.noticed ?? [], next_step: r.next_step, check_in: r.check_in, rerouted: clean.route.length >= 2 });
      kq.checkin.run(JSON.stringify(history), JSON.stringify(route), date, c.id);
      noteFrom(uid, date, answer, `A check-in on a problem they are working through: ${c.title}`, 'problem');
      res.json({ case: caseOut(kq.get.get(c.id, uid), states, date), concern: r.concern });
    } catch (e) { failed(res, e, 'Check-in'); }
  });
  // A session of the programme done: what they did and noticed, a reply, and whether to go on, repeat or pause.
  app.post('/api/cases/:id/session', auth, async (req, res) => {
    const uid = req.user.id; const date = localDate(req.body?.date);
    const c = kq.get.get(Number(req.params.id), uid);
    if (!c || c.status !== 'open') return res.status(404).json({ error: 'not_found' });
    const plan = JSON.parse(c.plan ?? 'null'); const prog = programOf(c, plan, date);
    if (!prog || prog.finished) return res.status(409).json({ error: 'no_session' });
    if (prog.opens) return res.status(409).json({ error: 'tomorrow', opens: prog.opens });
    const reflection = typeof req.body?.reflection === 'string' ? req.body.reflection.trim() : '';
    if (!reflection || reflection.length > MAX_USER_TEXT) return res.status(400).json({ error: 'bad_reflection' });
    if (!guardTalk(req, res)) return;
    try {
      const t = THERAPIES.find((x) => x.id === prog.therapy); const session = plan.program[prog.current];
      const r = await sessionReply(talk, { therapy: t.name, session, n: prog.current + 1, of: plan.program.length, reflection, problem: c.problem, title: c.title, nextSession: plan.program[prog.current + 1] ?? null });
      if (!r) return res.status(502).json({ error: 'claude_failed' });
      kq.addSession.run(c.id, t.id, prog.current, reflection, `${r.reply}${r.tip ? `\n\n${r.tip}` : ''}`, ['go_on', 'repeat', 'pause'].includes(r.next) ? r.next : 'go_on', date);
      kq.checkin.run(c.checkins, c.route, date, c.id);
      noteFrom(uid, date, reflection, `After session ${prog.current + 1} ("${session.title}") of a ${t.name} programme for: ${c.title}`, 'problem');
      res.json({ case: caseOut(kq.get.get(c.id, uid), caseStates(uid, date), date), concern: r.concern });
    } catch (e) { failed(res, e, 'Session'); }
  });
  // A different approach, chosen by the user: the new therapy tailored to their problem.
  app.post('/api/cases/:id/approach', auth, async (req, res) => {
    const uid = req.user.id; const date = localDate(req.body?.date);
    const c = kq.get.get(Number(req.params.id), uid);
    const t = THERAPIES.find((x) => x.id === req.body?.therapy);
    if (!c || c.status !== 'open' || !t) return res.status(404).json({ error: 'not_found' });
    if (!guardTalk(req, res)) return;
    const states = caseStates(uid, date); const plan = JSON.parse(c.plan);
    try {
      const r = await retailor(talk, { therapyText: therapyLine(t), title: c.title, problem: c.problem, turns: JSON.parse(c.turns).filter((x) => x.a), plan, checks: surveysText(uid, date) });
      if (!r) return res.status(502).json({ error: 'claude_failed' });
      const old = plan.approach && { therapy: plan.approach.therapy, why: 'The approach you started with.' };
      const next = cleanPlan({ ...plan, approach: { therapy: t.id, why: r.why, tailored: r.tailored, professional: r.professional, professional_note: r.professional_note }, program: r.program,
        alternatives: [old, ...(plan.alternatives ?? [])].filter(Boolean) }, states);
      kq.setPlan.run(JSON.stringify(next), date, c.id);
      res.json({ case: caseOut(kq.get.get(c.id, uid), states, date) });
    } catch (e) { failed(res, e, 'Changing approach'); }
  });
  // Finding a real therapist near a ZIP code (or online), for the approach this problem needs. The place is used
  // for the search only, never kept.
  app.post('/api/help/find', auth, async (req, res) => {
    const place = typeof req.body?.place === 'string' ? req.body.place.trim() : '';
    if (!/^[A-Za-z0-9 -]{3,10}$/.test(place)) return res.status(400).json({ error: 'bad_place' });
    const how = ['in_person', 'online', 'either'].includes(req.body?.how) ? req.body.how : 'either';
    const c = req.body?.case ? kq.get.get(Number(req.body.case), req.user.id) : null;
    const plan = c?.plan ? JSON.parse(c.plan) : null;
    const t = THERAPIES.find((x) => x.id === plan?.approach?.therapy);
    if (!guardTalk(req, res)) return;
    try {
      const r = await findHelp(talk, { place, how, lowCost: req.body?.low_cost === true, therapy: t ? `${t.name}${t.short ? ` (${t.short})` : ''}` : '', need: plan?.approach?.professional_note || c?.title || '' });
      res.json(r);
    } catch (e) { failed(res, e, 'Finding help'); }
  });
  // A summary for a therapist, written from the user's own entries (no AI wording), for them to read, edit and send.
  app.get('/api/cases/:id/handover', auth, (req, res) => {
    const uid = req.user.id; const c = kq.get.get(Number(req.params.id), uid);
    if (!c) return res.status(404).json({ error: 'not_found' });
    const date = localDate(req.query.date); const plan = JSON.parse(c.plan ?? 'null'); const prog = plan && programOf(c, plan, date);
    const t = prog && THERAPIES.find((x) => x.id === prog.therapy);
    const L = [];
    L.push('A summary for my therapist', '');
    L.push(`Prepared with Continuum, a self-guided reflection app, on ${date}. It is my own account and my own self-guided work, not a clinical assessment or a diagnosis.`, '');
    L.push(`What I would like help with: ${c.title ?? c.problem}`, `In my own words: ${c.problem}`, '');
    const turns = JSON.parse(c.turns).filter((x) => x.q && x.a);
    if (turns.length) { L.push('Questions I was asked, and my answers:'); for (const x of turns) L.push(`- ${x.q}`, `  ${x.a}`); L.push(''); }
    if (plan) {
      L.push('What was reflected back to me:', `${plan.heard ?? ''} ${plan.going_on ?? ''}`.trim(), '');
      const pits = [...(plan.pitfalls ?? []), ...JSON.parse(c.checkins).flatMap((x) => x.noticed ?? [])];
      if (pits.length) { L.push('Patterns that may keep me stuck (possible, not established):'); for (const p of pits) L.push(`- ${p.name}: ${p.how}`); L.push(''); }
    }
    const seen = new Set(); const surveys = svq.since.all(uid, shiftDay(date, -183)).filter((r) => { const s = surveyById(r.survey_id); return s?.kind === 'screen'; });
    if (surveys.length) {
      L.push('Questionnaires I took (screenings, not diagnoses; newest first):');
      for (const r of surveys) { const s = surveyById(r.survey_id); const x = JSON.parse(r.result); const again = seen.has(s.id); seen.add(s.id); L.push(`- ${r.local_date} ${s.short} (${s.name.toLowerCase()}): ${x.summary}${x.crisis && !again ? ' I answered above zero to the question about thoughts of being better off dead or of hurting myself.' : ''}`); }
      L.push('');
    }
    if (t) {
      L.push(`The approach suggested for me: ${t.name}${t.short ? ` (${t.short})` : ''}.`, prog.why ?? '');
      if (prog.professional && prog.professional_note) L.push(prog.professional_note);
      L.push('');
    }
    // Every session done, under whichever approach (someone may have changed approach along the way).
    const all = kq.allSessions.all(c.id);
    if (all.length) {
      L.push('Self-guided sessions I did, and what I noticed:');
      for (const d of all) { const name = THERAPIES.find((x) => x.id === d.therapy)?.name ?? d.therapy; const title = d.therapy === prog?.therapy ? plan.program[d.idx]?.title : null; L.push(`- ${d.local_date}, ${name}, session ${d.idx + 1}${title ? ` "${title}"` : ''}: ${d.reflection}`); }
      L.push('');
    }
    const checks = JSON.parse(c.checkins);
    if (checks.length) { L.push('How it has gone since (my check-ins):'); for (const x of checks) L.push(`- ${x.date}${x.progress && x.progress !== 'unclear' ? ` (${x.progress})` : ''}: ${x.answer}`); L.push(''); }
    L.push('What I hope for from therapy:', '', '', 'Thank you for reading this.');
    res.json({ title: c.title ?? 'My summary', text: L.join('\n') });
  });
  // Resolved, or set aside (closed); or opened again.
  app.post('/api/cases/:id/status', auth, (req, res) => {
    const c = kq.get.get(Number(req.params.id), req.user.id);
    const to = req.body?.status;
    if (!c || !['open', 'closed'].includes(to) || c.status === 'interview') return res.status(404).json({ error: 'not_found' });
    kq.status.run(to, c.id);
    res.json({ ok: true });
  });

  // ── Surveys (the psychology room): answers scored with the published scoring, kept, and the latest of each lent to
  // Talk and to working through a problem, so they can meet the user where they are. ──
  const svq = {
    add: db.prepare('INSERT INTO survey_results (user_id, survey_id, answers, result, local_date) VALUES (?, ?, ?, ?, ?)'),
    all: db.prepare('SELECT id, survey_id, result, local_date, created_at FROM survey_results WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 200'),
    since: db.prepare('SELECT survey_id, result, local_date FROM survey_results WHERE user_id = ? AND local_date >= ? ORDER BY created_at DESC, id DESC'),
    drop: db.prepare('DELETE FROM survey_results WHERE id = ? AND user_id = ?'),
  };
  const resultOut = (r) => ({ id: r.id, survey: r.survey_id, date: r.local_date, ...JSON.parse(r.result) });
  app.get('/api/surveys', auth, (req, res) => {
    res.json({ results: svq.all.all(req.user.id).map(resultOut) });
  });
  app.post('/api/surveys/:id', auth, (req, res) => {
    const survey = surveyById(req.params.id); if (!survey) return res.status(404).json({ error: 'not_found' });
    const answers = checkAnswers(survey, req.body?.answers); if (!answers) return res.status(400).json({ error: 'incomplete' });
    const result = survey.score(answers); const date = localDate(req.body?.date);
    const id = Number(svq.add.run(req.user.id, survey.id, JSON.stringify(answers), JSON.stringify(result), date).lastInsertRowid);
    res.json({ result: { id, survey: survey.id, date, ...result }, refs: talkRefs(talkStates(req.user.id, date), [...(result.practices ?? []), ...(result.ideas ?? [])]) });
  });
  app.delete('/api/surveys/results/:id', auth, (req, res) => { svq.drop.run(Number(req.params.id), req.user.id); res.json({ ok: true }); });
  // The schools of psychology, with the titles of their ideas and practices for linking.
  app.get('/api/schools', auth, (req, res) => {
    const states = talkStates(req.user.id, localDate(req.query.date));
    res.json({ schools: SCHOOLS, refs: talkRefs(states, [...new Set(SCHOOLS.flatMap((x) => [...x.ideas, ...x.practices]))]) });
  });
  const schoolsText = SCHOOLS.map((x) => `${x.id} | ${x.name} | ${x.sees} | ${x.methods.join('; ')} | ${x.practices.join(', ') || '-'}`).join('\n');
  const therapyLine = (t) => `${t.id} | ${t.name}${t.short ? ` (${t.short})` : ''} | ${t.school} | ${t.for.map((x) => PROBLEMS[x] ?? x).join(', ')} | ${t.evidence} | ${t.suits} | ${t.self_help} | ${t.needs_professional} | ${t.sessions.map((x, i) => `${i + 1}. ${x.title}: ${x.aim}`).join(' ')}`;
  const therapiesText = THERAPIES.map(therapyLine).join('\n');
  const problemsText = Object.entries(PROBLEMS).map(([k, v]) => `${k} (${v})`).join(', ');
  app.get('/api/therapies', auth, (req, res) => {
    const states = talkStates(req.user.id, localDate(req.query.date));
    res.json({ therapies: THERAPIES, problems: PROBLEMS, refs: talkRefs(states, [...new Set(THERAPIES.flatMap((t) => [...t.practices, ...t.ideas, ...t.sessions.map((x) => x.practice)]).filter(Boolean))]) });
  });
  const surveysList = SURVEYS.map((x) => `${x.id} | ${x.name}${x.kind === 'screen' ? ` (${x.short})` : ' (reflection)'}`).join('\n');
  // The latest of each survey in the last two months, one line each, for Talk and for working through a problem.
  function surveysText(uid, date = localDate()) {
    const seen = new Set();
    return svq.since.all(uid, shiftDay(date, -60)).filter((r) => !seen.has(r.survey_id) && seen.add(r.survey_id)).map((r) => {
      const s = surveyById(r.survey_id); const x = JSON.parse(r.result);
      return `${r.local_date} ${s?.name ?? r.survey_id}${s?.kind === 'screen' ? ` (${s.short}, a screening, not a diagnosis)` : ' (a reflection)'}: ${x.summary}${x.crisis ? ' They marked thoughts of being better off dead or of self-harm.' : ''}`;
    }).join('\n');
  }
  void SURVEYS;

  // ElevenLabs problems show in the server window, so they can be fixed (the phone falls back to its own voice).
  const ttsWarn = (what, e) => console.warn(`ElevenLabs refused ${what}: ${e.message}${e.why ? ` (${e.why})` : ''}`);
  // ── Reading aloud with ElevenLabs (when ELEVENLABS_API_KEY is set). The key never leaves the server. ──
  // Bright plates (public/img/bright/*.webp): sunlit, happy scenes the phone shows by day. Listed fresh each time,
  // so a new picture dropped into the folder is used at once.
  const BRIGHT_DIR = join(PUBLIC_DIR, 'img', 'bright');
  app.get('/api/plates', (req, res) => {
    let bright = [];
    try { bright = readdirSync(BRIGHT_DIR).filter((f) => /\.webp$/.test(f)).sort().map((f) => `/img/bright/${f}`); } catch { /* none yet */ }
    res.json({ bright });
  });
  app.get('/api/tts', auth, (req, res) => res.json({ enabled: Boolean(tts), voice_id: tts?.voiceId ?? null }));
  // An error on a phone shows in the server window, so a glitch can be traced (message, where, and the page).
  app.post('/api/clientlog', (req, res) => {
    const clean = (x) => String(x ?? '').replace(/[\r\n]+/g, ' ').slice(0, 400);
    const who = q.userByToken.get(req.get('x-continuum-token') ?? '')?.name ?? 'someone';
    console.warn(`Phone error (${who}): ${clean(req.body?.message)}${req.body?.where ? ` at ${clean(req.body.where)}` : ''}${req.body?.view ? ` [${clean(req.body.view)}]` : ''}`);
    res.json({ ok: true });
  });
  // The phone reports each step of speaking in, so a glitch shows in the server window.
  app.post('/api/voicelog', auth, (req, res) => {
    const clean = (x) => String(x ?? '').replace(/[\r\n]+/g, ' ').slice(0, 300);
    console.log(`Voice (${req.user.name}): ${clean(req.body?.event)}${req.body?.detail ? ` · ${clean(req.body.detail)}` : ''}`);
    res.json({ ok: true });
  });
  // Speech to text: the phone records, the server has ElevenLabs write it down (when ELEVENLABS_API_KEY is set).
  // When ElevenLabs refuses the key itself (no speech-to-text permission, or a bad key), it is off for every phone until
  // the key is fixed (a new key restarts the server) or six hours pass, so phones go straight to their own voice
  // typing instead of recording, uploading and failing on every first try.
  // Remembered in the database, through restarts (each update restarts the server), for this key only: a new key
  // clears it at once.
  const sttMemo = db.prepare("SELECT v FROM settings WHERE k = 'stt_down'");
  const sttSave = db.prepare("INSERT OR REPLACE INTO settings (k, v) VALUES ('stt_down', ?)");
  let sttDown = (() => { try { const m = JSON.parse(sttMemo.get()?.v ?? 'null'); return m && m.key === tts?.keyTag && m.until > Date.now() ? m : null; } catch { return null; } })();
  const sttLive = () => Boolean(tts?.transcribe) && !(sttDown && Date.now() < sttDown.until);
  // At each start (every update restarts the server): half a second of silence to ElevenLabs, to learn whether this key
  // may transcribe. Refused: phones use their own voice typing from the first tap. Allowed: any earlier refusal is
  // forgotten, so a fixed key works at once. Anything else (the network, a busy service) changes nothing.
  async function checkStt() {
    if (!tts?.transcribe) return null;
    const rate = 16000; const n = rate / 2; const wav = Buffer.alloc(44 + n * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 2, 40);
    try {
      await tts.transcribe(wav, 'audio/wav');
      if (sttDown) { sttDown = null; sttSave.run('null'); }
      console.log('Speech to text: the ElevenLabs key may transcribe.');
      return true;
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        sttDown = { until: Date.now() + 365 * 86400_000, key: tts.keyTag }; sttSave.run(JSON.stringify(sttDown));
        console.warn('Speech to text is OFF: the ElevenLabs key lacks the "Speech to Text" permission (ElevenLabs > Developers > API keys). Phones use their own voice typing until the key is fixed; the next restart checks again.');
        return false;
      }
      console.warn(`Speech to text check: ${e.message} (left as it was)`);
      return null;
    }
  }
  if (probeStt) setTimeout(() => checkStt(), 3000);
  app.checkStt = checkStt;
  app.get('/api/stt', auth, (req, res) => res.json({ enabled: sttLive() }));
  app.post('/api/stt', auth, express.raw({ type: ['audio/*', 'video/webm', 'application/octet-stream'], limit: '25mb' }), async (req, res) => {
    if (!sttLive()) return res.status(503).json({ error: 'stt_off' });
    if (!Buffer.isBuffer(req.body) || req.body.length < 1000) {
      console.warn(`Speech to text: no usable audio arrived (${Buffer.isBuffer(req.body) ? `${req.body.length} bytes` : `content-type ${req.get('content-type')}`}).`);
      return res.status(400).json({ error: 'no_audio' });
    }
    const mime = String(req.get('content-type') ?? 'audio/webm').split(';')[0];
    const lang = /^[a-z]{2}$/.test(String(req.query.lang ?? '')) ? String(req.query.lang) : null;
    try {
      const r = await tts.transcribe(req.body, mime, { language: lang });
      console.log(`Speech to text: ${Math.round(req.body.length / 1024)} KB of ${mime} -> ${r.text.length} characters (${r.model}).`);
      res.json({ text: r.text });
    } catch (e) {
      // The real reason, for the server log (never the words: none came back). The phone gets a plain one.
      console.warn(`ElevenLabs refused speech to text: ${e.message}${e.why ? ` (${e.why})` : ''}`);
      if (e.status === 401 || e.status === 403) {
        sttDown = { until: Date.now() + 6 * 3600_000, key: tts.keyTag }; sttSave.run(JSON.stringify(sttDown));
        console.warn('Speech to text is off for six hours: the ElevenLabs key needs the "Speech to Text" permission (ElevenLabs > Developers > API keys). Phones will use their own voice typing until then.');
      }
      res.status(502).json({ error: e.status === 401 || e.status === 403 ? 'stt_key' : 'stt_failed' });
    }
  });
  app.get('/api/tts/voices', auth, async (req, res) => {
    if (!tts) return res.status(404).json({ error: 'tts_off' });
    try { res.json({ voices: await tts.voices(), default: tts.voiceId }); } catch (e) { ttsWarn('listing voices', e); res.status(502).json({ error: e.message, why: e.why ?? null }); }
  });
  app.post('/api/tts', auth, async (req, res) => {
    if (!tts) return res.status(404).json({ error: 'tts_off' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'empty_text' });
    if (text.length > TTS_MAX) return res.status(400).json({ error: 'too_long' });
    const voice = req.body?.voice_id ?? tts.voiceId;
    if (!tts.validVoice(voice)) return res.status(400).json({ error: 'bad_voice' });
    try {
      const { audio, cached } = await tts.speak(text, voice);
      res.set({ 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=86400', 'x-tts-cache': cached ? 'hit' : 'miss' }).send(audio);
    } catch (e) { ttsWarn('reading aloud', e); res.status(502).json({ error: e.message, why: e.why ?? null }); }
  });

  // Reading with the words lit as they are spoken: the clip and each letter's start time, in one reply.
  app.post('/api/tts/timed', auth, async (req, res) => {
    if (!tts) return res.status(404).json({ error: 'tts_off' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'empty_text' });
    if (text.length > TTS_MAX) return res.status(400).json({ error: 'too_long' });
    const voice = req.body?.voice_id ?? tts.voiceId;
    if (!tts.validVoice(voice)) return res.status(400).json({ error: 'bad_voice' });
    try {
      const { audio, starts, cached } = await tts.speakTimed(text, voice);
      res.set({ 'cache-control': 'private, max-age=86400', 'x-tts-cache': cached ? 'hit' : 'miss' }).json({ text, audio: audio.toString('base64'), starts });
    } catch (e) { ttsWarn('reading aloud (timed)', e); res.status(502).json({ error: e.message, why: e.why ?? null }); }
  });

  // The app's own code and page are checked for a newer copy on every load (no stale mix of old and new after an
  // update); pictures, fonts and sounds may be kept by the phone.
  // The home-screen app: its start address carries the user's personal link, so the icon always opens signed in,
  // even after the browser clears what the site stored.
  app.get('/manifest.webmanifest', (req, res) => {
    const u = typeof req.query.u === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(req.query.u) ? req.query.u : null;
    res.type('application/manifest+json').set('Cache-Control', 'no-cache').send(JSON.stringify({
      name: 'Continuum', short_name: 'Continuum', description: 'One small idea a day.',
      start_url: u ? `/?u=${u}` : '/', scope: '/', display: 'standalone', orientation: 'portrait',
      background_color: '#0d120f', theme_color: '#0d120f',
      icons: [
        { src: '/img/icon/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/img/icon/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
      // Press and hold the icon: straight to a place.
      shortcuts: [
        ['Today\'s idea', 'Wander', 'wander'], ['Think something through', 'Think', 'think'],
        ['Work through a problem', 'A problem', 'problem'], ['Your diary', 'Diary', 'you'],
      ].map(([name, short_name, go]) => ({ name, short_name, url: `/?${u ? `u=${u}&` : ''}go=${go}`, icons: [{ src: '/img/icon/icon-192.png', sizes: '192x192', type: 'image/png' }] })),
    }));
  });
  app.use(express.static(PUBLIC_DIR, {
    extensions: ['html'],
    setHeaders: (res, file) => { if (/\.(html|js|css)$/.test(file)) res.setHeader('cache-control', 'no-cache'); },
  }));
  return app;
}

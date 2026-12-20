// SQLite access for Continuum. Two content tables (nodes, edges) carry the app;
// users/journal/events exist only to answer the MVP question: did they come back?
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { TYPES, FIELDS, RELS } from './content/model.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,                 -- 'epicurus_pleasure_absence_pain'
  type TEXT NOT NULL,                  -- one of TYPES in content/model.js (checked on seeding)
  title TEXT NOT NULL,                 -- 'Pleasure is the absence of pain'
  plain_face TEXT NOT NULL,            -- short, one analogy, no jargon
  source_face TEXT,                    -- authentic passage (nullable for thinker/practice nodes)
  source_citation TEXT,                -- work, section, translator, edition
  source_url TEXT,                     -- link to the full text, where one exists
  field TEXT NOT NULL DEFAULT 'philosophy', -- one of FIELDS in content/model.js
  thinker TEXT,                        -- display name of the originating thinker
  year INTEGER,                        -- approximate year (negative = BCE)
  prompt TEXT,                         -- what the user is asked to write about
  seq INTEGER UNIQUE,                  -- order in the starter line (NULL = never a daily card, e.g. practices)
  misreading TEXT,                     -- a common misreading and what the thinker meant; shown only after writing
  analysis_url TEXT,                   -- deeper analysis (Stanford Encyclopedia of Philosophy where it has an entry)
  image TEXT,                          -- JSON {src, kind, alt, credit, credit_url}; daily nodes only, shown after writing
  room TEXT,                           -- gallery room id (content/rooms.js)
  opinions TEXT,                       -- court cases: JSON [{role, author, gist, quote, echoes}]
  as_of TEXT                           -- news events: the date the summary describes (YYYY-MM-DD)
);

CREATE TABLE IF NOT EXISTS edges (
  from_id TEXT NOT NULL REFERENCES nodes(id),  -- the earlier idea (A)
  to_id TEXT NOT NULL REFERENCES nodes(id),    -- B, which did <relation> to A
  relation TEXT NOT NULL,                      -- one of RELS in content/model.js
  year INTEGER,                                -- when B acted on A, where known
  note TEXT,                                   -- one line: what B did with A
  PRIMARY KEY (from_id, to_id, relation)
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS journal (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  body TEXT NOT NULL,
  local_date TEXT NOT NULL,            -- user's calendar day (YYYY-MM-DD) when written
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, node_id)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,                  -- open|respond|flip|walk
  node_id TEXT,
  local_date TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS events_user_date ON events(user_id, local_date);

CREATE TABLE IF NOT EXISTS favorites (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, node_id)
);

-- Connections proposed on /propose, waiting to be verified and written into content/. payload is the form as JSON.
CREATE TABLE IF NOT EXISTS proposals (
  id INTEGER PRIMARY KEY,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','added','declined')),
  reply TEXT,                          -- why it was declined, or where it went
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT
);

-- One practice session per user per day (the latest wins). size grows with the habit: tiny, small, full.
CREATE TABLE IF NOT EXISTS practice_log (
  user_id INTEGER NOT NULL REFERENCES users(id),
  local_date TEXT NOT NULL,
  practice_id TEXT NOT NULL REFERENCES nodes(id),
  size TEXT NOT NULL CHECK (size IN ('tiny','small','full')),
  seconds INTEGER,
  intention TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, local_date)
);

-- The interview: where the user stands on each view (-2..2) and how they came to it (thought, some, instinct).
CREATE TABLE IF NOT EXISTS stances (
  user_id INTEGER NOT NULL REFERENCES users(id),
  stance_id TEXT NOT NULL,
  agree INTEGER NOT NULL CHECK (agree BETWEEN -2 AND 2),
  basis TEXT CHECK (basis IN ('thought','some','instinct')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, stance_id)
);

-- Every choice in the debates, kept, so a later check-in can show how the user's bearings have moved.
CREATE TABLE IF NOT EXISTS stance_history (
  user_id INTEGER NOT NULL REFERENCES users(id),
  stance_id TEXT NOT NULL,
  agree INTEGER NOT NULL,
  local_date TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Daily review: each idea the user wrote on comes back on a spaced schedule (calendar days 1, 3, 7, 16, 35).
CREATE TABLE IF NOT EXISTS recall (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  step INTEGER NOT NULL DEFAULT 0,
  due_date TEXT NOT NULL,
  last_date TEXT,
  PRIMARY KEY (user_id, node_id)
);

-- A problem to consider for an idea: written once (by Claude, when Talk is on) and kept for everyone.
-- A journey the user started from the Map: a few ideas in order, followed by the daily pick until walked.
CREATE TABLE IF NOT EXISTS trails (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  from_id TEXT NOT NULL REFERENCES nodes(id),
  ids TEXT NOT NULL,                    -- JSON: node ids, in order
  local_date TEXT NOT NULL
);
-- The Parthenon: small invite-only groups that talk over one topic at a time, live, with Claude as moderator.
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,     -- the link a member shares to bring someone in
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  joined_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS topics (
  id INTEGER PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  question TEXT NOT NULL,
  node_id TEXT REFERENCES nodes(id),    -- the idea it starts from, if any
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL REFERENCES topics(id),
  user_id INTEGER REFERENCES users(id), -- NULL: the moderator (Claude)
  body TEXT NOT NULL,
  refs TEXT,                            -- JSON: ideas the moderator named, for links
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- The user's views over time: what they said they believe, want or wonder, noted from Talk and their answers. Used to
-- choose their next ideas and, later, to compare what they say now with what they said then.
-- What Continuum has learned about someone, as they shaped it: an item they reworded (text) or took away (text NULL),
-- by its key; and notes they added themselves ("something to know about me").
CREATE TABLE IF NOT EXISTS profile_overrides (
  user_id INTEGER NOT NULL REFERENCES users(id),
  key TEXT NOT NULL,
  text TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, key)
);
-- The people in their life they have mentioned ("my wife", "my boss"): how often, and when last. From their own words,
-- never from a message the safety check flagged.
CREATE TABLE IF NOT EXISTS people_mentioned (
  user_id INTEGER NOT NULL REFERENCES users(id),
  who TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 1,
  last_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, who)
);
CREATE TABLE IF NOT EXISTS profile_notes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Themes noticed in an answer to a passage (by the reply to it): kept with the answer for summaries, search, Talk and
-- nudges. source: reflect (Thoughts; ref_id is the reflection) | respond (a passage's question) | today (the day's idea).
CREATE TABLE IF NOT EXISTS answer_themes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL,
  source TEXT NOT NULL,
  ref_id INTEGER,
  themes TEXT NOT NULL,                 -- JSON array of short phrases
  local_date TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS answer_themes_user ON answer_themes(user_id, id);
-- Thumbs up or down on a passage: one per person per passage, changed or cleared at will. They feed the trainer's
-- read on what lands (which rooms to bring more of).
CREATE TABLE IF NOT EXISTS votes (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  vote INTEGER NOT NULL,                -- 1 up, -1 down
  at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, node_id)
);
-- What each person's use of Claude has cost this month (dollars, at list prices), for the usage governor.
CREATE TABLE IF NOT EXISTS usage_month (
  user_id INTEGER NOT NULL REFERENCES users(id),
  month TEXT NOT NULL,                  -- YYYY-MM (UTC)
  usd REAL NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, month)
);
-- Asking for a bigger plan (before payments exist, a request the owner sees on the admin page).
CREATE TABLE IF NOT EXISTS plan_requests (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  plan TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS views (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,                   -- view | goal | question
  topic TEXT NOT NULL,
  body TEXT NOT NULL,
  ideas TEXT NOT NULL DEFAULT '[]',     -- JSON: node ids it bears on
  source TEXT NOT NULL,                 -- talk | answer
  local_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Homework sheets: one per idea, written once by Claude and kept (JSON, see HOMEWORK_SCHEMA in talk.js).
CREATE TABLE IF NOT EXISTS homework (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Deep dives: one two-voice episode per idea, written once by Claude on the first tap and kept (JSON, see
-- DEEP_DIVE_SCHEMA in talk.js); and where each person stopped listening (a part number), to pick up there.
CREATE TABLE IF NOT EXISTS deep_dives (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS deep_dive_spots (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  part INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, node_id)
);
-- What the user wrote on a sheet: one answer per part (e.g. "reading_0", "argument", "essay").
CREATE TABLE IF NOT EXISTS homework_answers (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  part TEXT NOT NULL,
  body TEXT NOT NULL,
  local_date TEXT NOT NULL,
  PRIMARY KEY (user_id, node_id, part)
);
CREATE TABLE IF NOT EXISTS problems (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Conversations with the map (Talk). messages is the API conversation as JSON, appended to and never edited.
CREATE TABLE IF NOT EXISTS talks (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  messages TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Discovery notes: one editable note per user per idea, on any idea (the daily answer stays in journal).
CREATE TABLE IF NOT EXISTS notes (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  body TEXT NOT NULL,
  local_date TEXT NOT NULL,            -- the day it was last written
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, node_id)
);

-- Working through a problem: the interview, the plan drawn from the map, the course, and the check-ins (JSON).
CREATE TABLE IF NOT EXISTS cases (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  problem TEXT NOT NULL,
  title TEXT,
  turns TEXT NOT NULL DEFAULT '[]',      -- [{q, reflect, a}]; the last may wait for its answer (a null)
  plan TEXT,                              -- PLAN_SCHEMA in talk.js, once written
  route TEXT NOT NULL DEFAULT '[]',       -- the current course: [{id, why}]; check-ins may change it
  checkins TEXT NOT NULL DEFAULT '[]',    -- [{date, answer, reply, progress, noticed, next_step}]
  status TEXT NOT NULL DEFAULT 'interview' CHECK (status IN ('interview','open','closed')),
  started INTEGER NOT NULL DEFAULT 0,     -- 1 once the user set the route as their course
  local_date TEXT NOT NULL,
  touched_date TEXT NOT NULL,             -- the last day it was worked on (for check-ins)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS cases_user ON cases(user_id, status);

-- The sessions of a problem's programme (a psychotherapy tailored to it): what the user did and noticed, and the reply.
CREATE TABLE IF NOT EXISTS case_sessions (
  id INTEGER PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES cases(id),
  therapy TEXT NOT NULL,
  idx INTEGER NOT NULL,
  reflection TEXT NOT NULL,
  reply TEXT NOT NULL,
  next TEXT NOT NULL,
  local_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS case_sessions_case ON case_sessions(case_id, therapy, idx);

-- Surveys from the psychology room (public/surveys.js): the answers and the score, as JSON, one row each time.
CREATE TABLE IF NOT EXISTS survey_results (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  survey_id TEXT NOT NULL,
  answers TEXT NOT NULL,
  result TEXT NOT NULL,
  local_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS survey_results_user ON survey_results(user_id, survey_id, created_at);

-- Highlights: any words the user chose on a page and kept, found again in the Diary.
CREATE TABLE IF NOT EXISTS highlights (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS highlights_user ON highlights(user_id, created_at);

CREATE TABLE IF NOT EXISTS reactions (
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL REFERENCES nodes(id),
  value TEXT NOT NULL CHECK (value IN ('changed','somewhat','unchanged')),
  local_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, node_id)
);

-- The line in the water: one lure a day (the day's idea), how it was chosen and how the user took it. This is the
-- trail. The course (which part of the map it is fishing in, and how many tries have not landed) is replayed from it.
CREATE TABLE IF NOT EXISTS lures (
  user_id INTEGER NOT NULL REFERENCES users(id),
  local_date TEXT NOT NULL,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  room TEXT,
  move TEXT NOT NULL,                  -- start|stay|follow|adjacent|galaxy|topic, or route|talk|trail|journey|other
  topic TEXT,                          -- what the user said was on their mind (move = topic)
  shown_at TEXT,                       -- first shown on the opening screen
  reaction TEXT,
  reacted_at TEXT,
  strength TEXT,                       -- bite|nibble|miss (no reaction after being shown counts as a miss)
  sentiment TEXT,                      -- warm|neutral|cool
  words INTEGER,
  seconds INTEGER,                     -- from shown to reaction
  ack TEXT,                            -- what the app said back ('' for just a nod)
  PRIMARY KEY (user_id, local_date)
);

-- Now and then, looking back over the trail: the thread through it, or an honest dead end.
CREATE TABLE IF NOT EXISTS syntheses (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  local_date TEXT NOT NULL,
  upto TEXT NOT NULL,                  -- the last trail day it covers
  text TEXT NOT NULL,
  thread TEXT,
  stops TEXT NOT NULL,                 -- JSON [{id, title, thinker, outcome}]
  seen_at TEXT
);

-- Notes like a text from a friend, a couple of times a week at most, fewer when the user goes quiet.
CREATE TABLE IF NOT EXISTS nudges (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  delivered INTEGER NOT NULL DEFAULT 0,
  seen_at TEXT
);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  keys TEXT NOT NULL,                  -- JSON {p256dh, auth}
  tz TEXT,                             -- the phone's time zone, to write only in the daytime
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- The trainer: each story shown, the painting behind it, and what the user chose to do with it (another, respond,
-- deeper, look). It tunes what comes next.
CREATE TABLE IF NOT EXISTS trainer_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL,
  action TEXT NOT NULL,                 -- shown|more|respond|deeper|look
  img TEXT,
  local_date TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS trainer_user ON trainer_log(user_id, id);
-- When a source site did not answer: the site and the time only (no user, no page), to see which are flaky.
CREATE TABLE IF NOT EXISTS source_failures (
  id INTEGER PRIMARY KEY,
  host TEXT NOT NULL,
  why TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- After a passage, the one thing given to react to (a question, something to try, a parallel story) and what the user
-- said: kept so Talk, summaries and later recall can come back to it.
CREATE TABLE IF NOT EXISTS reflections (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  node_id TEXT NOT NULL,
  kind TEXT NOT NULL,                  -- question|try|parallel
  prompt TEXT NOT NULL,                -- JSON {text, question, parallel}
  response TEXT,
  skipped INTEGER NOT NULL DEFAULT 0,  -- 1: skipped the prompt, and shared thoughts on the passage itself
  via TEXT,                            -- voice|typed
  local_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  answered_at TEXT
);

-- A small dare from the trainer: one practice, today. The next time the app opens, it asks how it went.
CREATE TABLE IF NOT EXISTS dares (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  practice TEXT NOT NULL,
  text TEXT NOT NULL,
  local_date TEXT NOT NULL,
  did INTEGER,                          -- 1 did it, 0 did not, null not asked yet
  answer TEXT,
  answered_date TEXT
);

-- Paths: a practice the user commits to (light, a month, or the long course). A day counts when they show up.
CREATE TABLE IF NOT EXISTS path_runs (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  path_id TEXT NOT NULL,
  started TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- active|done|left
  ended TEXT
);
CREATE TABLE IF NOT EXISTS path_entries (
  run_id INTEGER NOT NULL REFERENCES path_runs(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  day INTEGER NOT NULL,
  anchor TEXT NOT NULL,
  body TEXT NOT NULL,
  local_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (run_id, day, anchor)
);

-- Threads from earlier conversations brought back on the opening screen, so each comes back once.
CREATE TABLE IF NOT EXISTS revisits (
  user_id INTEGER NOT NULL REFERENCES users(id),
  talk_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  local_date TEXT NOT NULL,
  PRIMARY KEY (user_id, talk_id, name)
);
-- Change order: the weight of what they said, by day: its level and kind only, never the words (weight.js).
CREATE TABLE IF NOT EXISTS weights (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  local_date TEXT NOT NULL,
  level TEXT NOT NULL,                 -- light|medium|heavy
  kind TEXT NOT NULL,                  -- none|death|pet|breakup|job|accident|illness|betrayal|crisis|other
  source TEXT NOT NULL,                -- talk|answer|respond
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS weights_user ON weights(user_id, local_date);

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
`;

// Columns added after the first testers' databases were created. SQLite has no ADD COLUMN IF NOT EXISTS.
const LATER_COLUMNS = [['nodes', 'misreading', 'TEXT'], ['nodes', 'analysis_url', 'TEXT'], ['nodes', 'image', 'TEXT'], ['nodes', 'room', 'TEXT'],
  ['nodes', 'opinions', 'TEXT'], ['nodes', 'as_of', 'TEXT'], ['cases', 'prefer', 'TEXT'],
  ['talks', 'vias', 'TEXT'], ['talks', 'sources', 'TEXT'], ['talks', 'summary', 'TEXT'],
  ['users', 'depth', 'INTEGER'], ['users', 'plan', 'TEXT'], ['talks', 'depth', 'INTEGER'], ['talks', 'role', 'TEXT'], ['path_runs', 'first_practice', 'TEXT'],
  // Change order: heavy mode (since when, about what), and the welcome guide (on/off, last step, voice).
  ['users', 'heavy_since', 'TEXT'], ['users', 'heavy_kind', 'TEXT'], ['users', 'heavy_subject', 'TEXT'],
  ['users', 'guide', 'TEXT'], ['users', 'guide_step', 'INTEGER'], ['users', 'guide_voice', 'TEXT']];

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  dropOldChecks(db);
  db.exec(SCHEMA);
  for (const [table, column, type] of LATER_COLUMNS) {
    const have = db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name = ?`).get(table, column);
    if (!have) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  return db;
}

// Databases made before art, law and the news existed hard-coded the allowed types, fields and links in CHECK
// constraints, which SQLite cannot alter. Rebuild those two content tables once, keeping every row; journals,
// favourites and reactions point at node ids, which do not change. (SQLite's documented table-rebuild procedure.)
function dropOldChecks(db) {
  const sqlOf = (t) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)?.sql ?? '';
  const nodesOld = /CHECK \(type IN/.test(sqlOf('nodes'));
  const edgesOld = /CHECK \(relation IN/.test(sqlOf('edges'));
  if (!nodesOld && !edgesOld) return;
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    if (edgesOld) db.exec('DROP TABLE edges'); // edges are content only; the next seed rewrites them all
    if (nodesOld) {
      const cols = db.prepare('SELECT name FROM pragma_table_info(?)').all('nodes').map((c) => c.name).join(', ');
      // Build the new table under a temporary name, copy, drop the old, then rename the new one into place.
      // (Renaming the old table instead would make SQLite repoint journal, favorites and picks at it.)
      const create = SCHEMA.slice(0, SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS edges'))
        .replace('CREATE TABLE IF NOT EXISTS nodes (', 'CREATE TABLE nodes_new (');
      db.exec(create);
      const newCols = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all('nodes_new').map((c) => c.name));
      const keep = cols.split(', ').filter((c) => newCols.has(c)).join(', ');
      db.exec(`INSERT INTO nodes_new (${keep}) SELECT ${keep} FROM nodes`);
      db.exec('DROP TABLE nodes');
      db.exec('ALTER TABLE nodes_new RENAME TO nodes');
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; } finally { db.exec('PRAGMA foreign_keys = ON'); }
}

// Replaces all content (nodes + edges). User data is untouched; journal entries keep
// pointing at node ids, so ids must stay stable across content edits.
export function seedContent(db, { nodes, edges }) {
  db.exec('BEGIN');
  try {
    db.exec('PRAGMA defer_foreign_keys = ON');
    db.exec('DELETE FROM edges');
    const upsert = db.prepare(`
      INSERT INTO nodes (id, type, title, plain_face, source_face, source_citation, source_url, field, thinker, year, prompt, seq, misreading, analysis_url, image, room, opinions, as_of)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET type=excluded.type, title=excluded.title, plain_face=excluded.plain_face,
        source_face=excluded.source_face, source_citation=excluded.source_citation, source_url=excluded.source_url,
        field=excluded.field, thinker=excluded.thinker, year=excluded.year, prompt=excluded.prompt, seq=excluded.seq,
        misreading=excluded.misreading, analysis_url=excluded.analysis_url, image=excluded.image, room=excluded.room,
        opinions=excluded.opinions, as_of=excluded.as_of`);
    db.exec('UPDATE nodes SET seq = NULL');
    for (const n of nodes) {
      // Concept doc rule: a non-thinker node is not published until both faces exist.
      if (!['thinker', 'practice'].includes(n.type) && !n.source_face) throw new Error(`${n.id}: missing source face`);
      if (!TYPES.includes(n.type)) throw new Error(`${n.id}: unknown type ${n.type}`);
      if (!FIELDS.includes(n.field ?? 'philosophy')) throw new Error(`${n.id}: unknown field ${n.field}`);
      upsert.run(n.id, n.type, n.title, n.plain_face, n.source_face ?? null, n.source_citation ?? null, n.source_url ?? null,
        n.field ?? 'philosophy', n.thinker ?? null, n.year ?? null, n.prompt ?? null, n.seq ?? null,
        n.misreading ?? null, n.analysis_url ?? null, n.image ? JSON.stringify(n.image) : null, n.room ?? null,
        n.opinions ? JSON.stringify(n.opinions) : null, n.as_of ?? null);
    }
    const insEdge = db.prepare('INSERT INTO edges (from_id, to_id, relation, year, note) VALUES (?, ?, ?, ?, ?)');
    for (const e of edges) {
      if (!RELS.includes(e.relation)) throw new Error(`edge ${e.from} -> ${e.to}: unknown relation ${e.relation}`);
      insEdge.run(e.from, e.to, e.relation, e.year ?? null, e.note ?? null);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

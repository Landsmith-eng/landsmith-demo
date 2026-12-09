// The change order (weight, pacing, streaks, welcome guide): its acceptance tests, without Claude unless a stand-in is
// given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, seedContent } from '../db.js';
import { createApp } from '../app.js';
import { createTalk } from '../talk.js';
import { createLure, ackFor } from '../lure.js';
import { readWeight, heavyLine, hasStockLine, checkInLine, fromRisk } from '../weight.js';
import { tempoOf, welcomeBack, GUILT, COOKIES } from '../pacing.js';
import { weeklyStreak, weekOf, streakLine } from '../streaks.js';
import * as content from '../content/index.js';

const D = '2026-12-07'; // a Monday
const shift = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

async function boot(opts = {}) {
  const db = openDb(':memory:');
  seedContent(db, content);
  db.prepare('INSERT INTO users (token, name) VALUES (?, ?)').run('j', 'John Lang');
  const server = createApp(db, { adminKey: 'k', ...opts }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(base + path, { method, headers: { 'x-continuum-token': 'j', 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const t = await r.text();
    try { return { status: r.status, json: JSON.parse(t) }; } catch { return { status: r.status, text: t }; }
  };
  return { db, server, call };
}

// ── 1. Read the weight ──
test('the quick reader: their own loss is heavy, philosophy about death is not', () => {
  assert.deepEqual(readWeight('My mom died last week.'), { level: 'heavy', kind: 'death', subject: 'your mom' });
  assert.equal(readWeight('We had to put our dog down yesterday').kind, 'pet');
  assert.equal(readWeight('I lost my job today').kind, 'job');
  assert.equal(readWeight('My wife left me').kind, 'breakup');
  assert.equal(readWeight('I was in a car accident this morning').kind, 'accident');
  assert.equal(readWeight('I want to kill myself').kind, 'crisis');
  assert.equal(readWeight('My phone died').level, 'light');
  assert.equal(readWeight('I broke the vase by accident').level, 'light');
  assert.equal(readWeight('What did the Stoics say about death?').level, 'light');
  assert.equal(readWeight('Socrates died drinking hemlock.').level, 'medium', 'unsure: Claude decides');
  assert.equal(readWeight('Rough week. Stressed.').level, 'medium');
  // Claude's reading rides on the safety check.
  assert.deepEqual(fromRisk({ risk: 'none', imminent: false, weight: 'heavy', kind: 'breakup', subject: 'your wife' }), { level: 'heavy', kind: 'breakup', subject: 'your wife' });
  assert.equal(fromRisk({ risk: 'self', imminent: false }).kind, 'crisis');
  assert.equal(fromRisk({ risk: 'none', imminent: false }), null, 'an older reply without a weight changes nothing');
});

test('no stock lines: John\'s message gets his mom named and one real question', () => {
  assert.ok(hasStockLine('Death can be hard to cope with.'));
  assert.ok(hasStockLine('She\'s in a better place now.'));
  assert.ok(hasStockLine('I understand how you feel.'));
  const line = heavyLine(readWeight('My mom died last week.'));
  assert.match(line, /your mom/);
  assert.equal(line.split('?').length - 1, 1, 'one question, not three');
  assert.ok(!hasStockLine(line));
  for (const kind of ['death', 'pet', 'breakup', 'job', 'accident', 'illness', 'betrayal', 'crisis', 'other']) {
    const l = heavyLine({ kind, subject: kind === 'pet' ? 'your dog' : '' });
    assert.ok(!hasStockLine(l) && !l.includes('!'), kind);
  }
  assert.match(heavyLine({ kind: 'crisis' }), /988/);
});

test('acceptance: "My mom died last week." gets presence, then the challenge parks for days, and the next visit checks in first', async () => {
  const { db, server, call } = await boot();
  try {
    const today = (await call(`/api/today?date=${D}`)).json;
    const r = await call('/api/respond', { node_id: today.node.id, body: 'My mom died last week.', date: D });
    assert.equal(r.status, 200);
    assert.match(r.json.ack, /your mom/);
    assert.ok(!hasStockLine(r.json.ack));
    assert.equal(r.json.heavy, true);
    // Only the level and kind are kept, never the words.
    assert.deepEqual(db.prepare('SELECT level, kind FROM weights').all().map((x) => ({ ...x })), [{ level: 'heavy', kind: 'death' }]);
    // The next few days: the screen checks in first, and no challenge, dare, look back or streak talk.
    for (const n of [1, 3, 7]) {
      const o = (await call(`/api/lure?date=${shift(D, n)}&peek=1`)).json;
      assert.equal(o.parked, true, `day ${n}`);
      assert.match(o.opener, /thinking about you and your mom/);
      assert.ok(!o.dare && !o.synthesis && !o.revisit, 'no challenge, look back or dare');
      assert.equal(o.journey.quiet, true);
    }
    assert.equal((await call(`/api/lure?date=${shift(D, 8)}&peek=1`)).json.parked, false, 'after the parking days, back to normal');
    // They can steer: "I'm okay" lifts it at once.
    await call('/api/respond', { node_id: (await call(`/api/today?date=${shift(D, 9)}`)).json.node.id, body: 'Our dog died this morning.', date: shift(D, 9) });
    assert.equal((await call(`/api/lure?date=${shift(D, 10)}`)).json.parked, true);
    await call('/api/heavy/clear', {});
    assert.equal((await call(`/api/lure?date=${shift(D, 10)}`)).json.parked, false);
  } finally { server.close(); }
});

test('Talk: a heavy message is answered the slower way (guide for that turn, no deeper offer); the stand-in sees it', async () => {
  const requests = [];
  const client = { beta: { messages: {
    stream(params) {
      requests.push(structuredClone(params));
      const msg = { stop_reason: 'end_turn', content: [{ type: 'text', text: 'I\'m so sorry about your mom. What was she like? [[go_deeper]]' }] };
      return { on(ev, fn) { if (ev === 'text') this.fn = fn; return this; }, async finalMessage() { this.fn?.(msg.content[0].text); return msg; } };
    },
    create: async (params) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(params.output_config?.format?.schema?.properties?.risk ? { risk: 'none', imminent: false, weight: 'heavy', kind: 'death', subject: 'your mom' } : { items: [], title: 't', points: [], perspectives: [], connections: [] }) }] }),
  } } };
  const { server, call } = await boot({ talk: createTalk({ client }) });
  try {
    const out = (await call('/api/talk', { text: 'My mom died last week.', date: D })).text.trim().split('\n').map((l) => JSON.parse(l));
    const sys = requests[0].messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    assert.match(sys, /minister at the church door/);
    assert.match(sys, /your mom/);
    const done = out.find((m) => m.t === 'done');
    assert.equal(done.offer, null, 'no go-deeper offer in a heavy reply');
    assert.equal(done.weight, 'heavy');
    // A light question in the same stretch: still gentle, no cheerleading.
    await call('/api/talk', { text: 'What did Epictetus mean by control?', date: shift(D, 1) });
    assert.match(requests.at(-1).messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n'), /no rah-rah/);
  } finally { server.close(); }
});

// ── 2. Pace by rhythm ──
test('the quiet nod: a bite names the thinker; no praise with nothing attached, no exclamation marks', () => {
  const said = Array.from({ length: 300 }, (_, i) => ackFor('bite', i, { thinker: 'Epictetus' })).filter(Boolean);
  assert.ok(said.length > 150 && said.every((x) => x.includes('Epictetus')));
  for (const s of ['bite', 'nibble', 'miss']) for (let i = 0; i < 300; i++) {
    const a = ackFor(s, i);
    assert.ok(!hasStockLine(a) && !a.includes('!') && !/solid thinking|that'?s sharp|now that'?s a thought/i.test(a), a);
  }
});

test('the porch light: back after 14 days, a warm welcome, one small step, no guilt; regulars get no fanfare', async () => {
  assert.equal(tempoOf({ gap: 1, visits: 9 }), 'regular');
  assert.equal(tempoOf({ gap: 14, visits: 9 }), 'returning');
  assert.equal(tempoOf({ gap: 14, visits: 9, heavy: true }), 'heavy', 'heavy wins');
  for (let i = 0; i < 9; i++) assert.ok(!GUILT.test(welcomeBack({ first: 'John', thinker: 'Seneca', seed: i })));
  assert.match(welcomeBack({ thinker: 'Seneca' }), /You seemed to enjoy Seneca\. Want to pick that back up\?/);
  for (const c of COOKIES) assert.ok(!GUILT.test(c) && !c.includes('!'));
  const { server, call } = await boot();
  try {
    await call(`/api/lure?date=${D}`);
    const back = (await call(`/api/lure?date=${shift(D, 14)}`)).json;
    assert.equal(back.tempo, 'returning');
    assert.equal(back.gap, 14);
    assert.ok(back.opener && !GUILT.test(back.opener), back.opener);
    assert.match(back.opener, /one small|One small|one short/i);
    assert.equal((await call(`/api/lure?date=${shift(D, 15)}`)).json.tempo, 'regular');
  } finally { server.close(); }
});

test('nudges: never during a heavy stretch', async () => {
  const { db, server, call } = await boot();
  try {
    await call(`/api/today?date=${D}`);
    db.prepare("UPDATE events SET at = '2026-12-07 15:00:00'").run();
    const lure = createLure(db, { hash: () => 0, roomName: new Map(), themesOf: () => [], quietFor: () => true });
    assert.equal(lure.nudgeDue(1, Date.parse('2026-12-10T18:00:00Z'), 'America/Chicago'), false);
    const open = createLure(db, { hash: () => 0, roomName: new Map(), themesOf: () => [] });
    assert.equal(open.nudgeDue(1, Date.parse('2026-12-10T18:00:00Z'), 'America/Chicago'), true);
  } finally { server.close(); }
});

// ── 3. Forgiving streaks ──
test('streaks: a rain gauge, not a stopwatch', () => {
  const days = (from, n) => Array.from({ length: n }, (_, i) => shift(from, i));
  assert.equal(weekOf('2026-12-09'), '2026-12-07');
  // Active three weeks, misses two days, has a freeze: the streak holds.
  const three = [...days('2026-11-16', 7), ...days('2026-11-23', 5), ...days('2026-12-02', 4)]; // two days missed
  const s = weeklyStreak(three, '2026-12-05');
  assert.equal(s.weeks, 3); assert.equal(s.freezes, 2);
  assert.equal(streakLine(s), '3 weeks running');
  // A whole week away uses a freeze and the streak holds; with none left it starts over.
  const gap = ['2026-11-02', '2026-11-09', '2026-11-23', '2026-11-30'];
  assert.deepEqual(weeklyStreak(gap, '2026-12-03'), { weeks: 4, freezes: 1, active_this_week: true, used: 1 });
  const longGap = ['2026-10-05', '2026-11-16', '2026-11-23'];
  assert.equal(weeklyStreak(longGap, '2026-11-24').weeks, 2, 'six weeks away with two freezes: starts over');
  // A heavy week holds by itself: no freeze used.
  assert.deepEqual(weeklyStreak(gap, '2026-12-03', { heavyDays: ['2026-11-18'] }), { weeks: 4, freezes: 2, active_this_week: true, used: 0 });
  // This week, not yet visited, never breaks it.
  assert.equal(weeklyStreak(['2026-11-30'], '2026-12-07').weeks, 1);
});

test('the walk line carries the weekly streak, and is quiet in a heavy stretch', async () => {
  const { call, server } = await boot();
  try {
    for (const n of [0, 7, 14, 21]) await call(`/api/today?date=${shift(D, n)}`);
    const j = (await call(`/api/today?date=${shift(D, 22)}`)).json.journey;
    assert.equal(j.weeks, 4); assert.equal(j.quiet, false);
  } finally { server.close(); }
});

// ── 4. Welcome guide ──
test('the welcome guide: on for a new user, remembers the step, Skip turns it off and it stays off', async () => {
  const { call, server } = await boot();
  try {
    let g = (await call('/api/guide')).json;
    assert.deepEqual(g, { on: true, step: 0, voice: true });
    g = (await call('/api/guide', { step: 3 })).json;
    assert.equal(g.step, 3);
    g = (await call('/api/guide', { voice: false })).json;
    assert.equal(g.voice, false);
    g = (await call('/api/guide', { on: false })).json;
    assert.equal(g.on, false);
    assert.equal((await call('/api/guide')).json.on, false, 'stays off next visit');
    g = (await call('/api/guide', { on: true, step: 0 })).json;
    assert.deepEqual(g, { on: true, step: 0, voice: false }, 'back on from You, from the start');
    assert.equal((await call('/api/guide', { step: -2 })).status, 400);
  } finally { server.close(); }
});

test('the guide waits for weight: a heavy first message keeps it back', async () => {
  const { call, server } = await boot();
  try {
    const today = (await call(`/api/today?date=${D}`)).json;
    await call('/api/respond', { node_id: today.node.id, body: 'My dad passed away on Sunday.', date: D });
    const o = (await call(`/api/lure?date=${D}&peek=1`)).json;
    assert.equal(o.parked, true);
    assert.equal(o.heavy.check, checkInLine({ kind: 'death', subject: 'your dad' }, 'John'));
  } finally { server.close(); }
});

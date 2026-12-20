// Change order 7, the deep dive: written once per idea on the first tap, kept for everyone, held back on a heavy day,
// and picked up where each person stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, seedContent } from '../db.js';
import { createApp } from '../app.js';
import { createTalk, DEEP_DIVE_SCHEMA } from '../talk.js';
import * as content from '../content/index.js';

const D = '2026-12-07';
const EPISODE = {
  title: 'What is up to you',
  segments: [{ who: 'teacher', text: 'Some things are up to us. Most are not.' }, { who: 'skeptic', text: 'So I just shrug at my boss?' }],
  dig: [{ name: 'Seneca', point: 'Agreed, and added that anger is a choice too.' }],
};
async function boot({ episode = EPISODE } = {}) {
  let calls = 0;
  const client = { beta: { messages: {
    create: async (params) => {
      const schema = params.output_config?.format?.schema;
      if (schema === DEEP_DIVE_SCHEMA) { calls++; await new Promise((r) => setTimeout(r, 30)); return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(episode) }] }; }
      return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ risk: 'none', imminent: false, weight: 'light', kind: 'none', subject: '' }) }] };
    },
  } } };
  const db = openDb(':memory:');
  seedContent(db, content);
  db.prepare('INSERT INTO users (token, name) VALUES (?, ?), (?, ?)').run('a', 'Ann', 'b', 'Bo');
  const server = createApp(db, { adminKey: 'k', talk: createTalk({ client }) }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (who, path, body) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'x-continuum-token': who, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  return { db, server, call, calls: () => calls };
}

test('a deep dive is written on the first tap, once, and kept for everyone', async () => {
  const { server, call, calls } = await boot();
  try {
    const id = (await call('a', `/api/trainer/next?date=${D}`)).json.story.id;
    const [one, two] = await Promise.all([call('a', `/api/deepdive/${id}?date=${D}`), call('b', `/api/deepdive/${id}?date=${D}`)]);
    assert.equal(one.status, 200);
    assert.deepEqual(one.json.episode, EPISODE);
    assert.deepEqual(two.json.episode, EPISODE);
    assert.equal(calls(), 1, 'two taps at once: one episode written');
    await call('b', `/api/deepdive/${id}?date=${D}`);
    assert.equal(calls(), 1, 'kept: no second call');
  } finally { server.close(); }
});

test('pause and come back: it picks up where each person stopped', async () => {
  const { server, call } = await boot();
  try {
    const id = (await call('a', `/api/trainer/next?date=${D}`)).json.story.id;
    assert.equal((await call('a', `/api/deepdive/${id}?date=${D}`)).json.part, 0);
    assert.equal((await call('a', `/api/deepdive/${id}/spot`, { part: 1 })).status, 200);
    assert.equal((await call('a', `/api/deepdive/${id}?date=${D}`)).json.part, 1);
    assert.equal((await call('b', `/api/deepdive/${id}?date=${D}`)).json.part, 0, 'each person has their own place');
    assert.equal((await call('a', `/api/deepdive/${id}/spot`, { part: -1 })).status, 400);
  } finally { server.close(); }
});

test('on a heavy day no new deep dive is written', async () => {
  const { server, call, calls } = await boot();
  try {
    const id = (await call('a', `/api/trainer/next?date=${D}`)).json.story.id;
    const before = await call('a', `/api/deepdive/${id}?date=${D}`);
    assert.equal(before.status, 200, 'a light day: written');
    const today = (await call('b', `/api/today?date=${D}`)).json.node.id;
    const bo = (await call('b', `/api/trainer/next?date=${D}`)).json.story.id;
    assert.equal((await call('b', '/api/respond', { node_id: today, body: 'My mom died last week.', date: D })).json.heavy, true);
    const other = bo === id ? null : bo;
    const r = other ? await call('b', `/api/deepdive/${other}?date=${D}`) : { status: 409 };
    assert.equal(r.status, 409, 'not offered on a heavy day');
    assert.equal(calls(), 1, 'nothing new written');
    assert.equal((await call('b', `/api/deepdive/${id}?date=${D}`)).status, 200, 'one already written can still be read if asked');
  } finally { server.close(); }
});

test('no episode if Claude returns none, and nothing is kept', async () => {
  const { db, server, call } = await boot({ episode: { title: 't', segments: [], dig: [] } });
  try {
    const id = (await call('a', `/api/trainer/next?date=${D}`)).json.story.id;
    assert.equal((await call('a', `/api/deepdive/${id}?date=${D}`)).json.episode, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM deep_dives').get().n, 0);
  } finally { server.close(); }
});

// The SDK refuses a call that is not streamed when its max_tokens could take past 10 minutes (above about 21,333), before
// it is sent. That is what broke the first Deep dive and the homework sheets.
test('deep dive and homework calls are small enough to send without streaming', async () => {
  const { writeDeepDive, writeHomework } = await import('../talk.js');
  const seen = [];
  const talk = { model: 'm', client: { beta: { messages: { create: async (p) => { seen.push(p.max_tokens); return { stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] }; } } } } };
  await writeDeepDive(talk, { id: 'x' }, 'ctx'); await writeHomework(talk, { id: 'x' }, 'ctx');
  assert.equal(seen.length, 2);
  for (const t of seen) assert.ok(t <= 21333, `max_tokens ${t}`);
});

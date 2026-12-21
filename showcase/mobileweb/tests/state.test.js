// Pure-logic tests for lib/state.js — node --test.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  applyChatReply,
  DEFAULT_VIEW,
  VIEWS,
  buildHash,
  filterSessions,
  initialViewState,
  initialViews,
  normalizeError,
  parseHash,
  routeChatKey,
  reduceViews,
  sessionProfiles,
  sortSessionsByUpdated,
  viewReducer,
} from '../lib/state.js';

test('routeChatKey maps each route to its chat surface', () => {
  assert.equal(routeChatKey('chat', null), 'chat:new');
  assert.equal(routeChatKey('chat', ''), 'chat:new');
  assert.equal(routeChatKey('chat', 's1'), 'session:s1', 'the chat tab thread IS the session');
  assert.equal(routeChatKey('sessions', 's1'), 'session:s1');
  assert.equal(routeChatKey('sessions', null), null);
  assert.equal(routeChatKey('home', null), null);
});

// ── Routing ───────────────────────────────────────────────────────────

test('parseHash: valid routes', () => {
  assert.deepEqual(parseHash('#/profiles'), { view: 'profiles', param: null });
  assert.deepEqual(parseHash('#/sessions'), { view: 'sessions', param: null });
  assert.deepEqual(parseHash('#/cron'), { view: 'cron', param: null });
  assert.deepEqual(parseHash('#/status'), { view: 'status', param: null });
  assert.deepEqual(parseHash('#/sessions/abc123'), { view: 'sessions', param: 'abc123' });
  assert.deepEqual(parseHash('sessions'), { view: 'sessions', param: null });
  assert.deepEqual(parseHash('#/profiles/my%20profile'), { view: 'profiles', param: 'my profile' });
  assert.deepEqual(parseHash('#/chat'), { view: 'chat', param: null });
});

test('parseHash: empty, garbage, unknown views fall back to default', () => {
  for (const input of ['', '#', '#/', null, undefined]) {
    assert.deepEqual(
      parseHash(input),
      { view: DEFAULT_VIEW, param: null },
      `input ${JSON.stringify(input)}`,
    );
  }
  assert.deepEqual(parseHash('#/bogus'), { view: DEFAULT_VIEW, param: null });
  assert.deepEqual(parseHash('#/sessions/oops/%broken'), {
    view: 'sessions',
    param: 'oops/%broken',
  });
});

test('buildHash: round-trips through parseHash', () => {
  for (const view of VIEWS) {
    assert.deepEqual(parseHash(buildHash(view)), { view, param: null });
  }
  assert.equal(buildHash('sessions', 'abc'), '#/sessions/abc');
  assert.equal(buildHash('sessions', null), '#/sessions');
  assert.equal(buildHash('sessions', ''), '#/sessions');
  assert.equal(buildHash('bogus'), `#/${DEFAULT_VIEW}`);
  // Params with special characters survive encode -> decode.
  const tricky = 'a/b c?d#e';
  assert.deepEqual(parseHash(buildHash('profiles', tricky)), { view: 'profiles', param: tricky });
});

// ── View state machine ────────────────────────────────────────────────

test('viewReducer: idle -> loading -> ready', () => {
  let s = initialViewState();
  assert.equal(s.phase, 'idle');
  s = viewReducer(s, { type: 'load' });
  assert.equal(s.phase, 'loading');
  s = viewReducer(s, { type: 'ready', data: [1, 2] });
  assert.equal(s.phase, 'ready');
  assert.deepEqual(s.data, [1, 2]);
  assert.equal(s.error, null);
});

test('viewReducer: loading -> error carries normalized error', () => {
  let s = viewReducer(initialViewState(), { type: 'load' });
  s = viewReducer(s, { type: 'error', error: { code: 'unauthorized', message: 'nope' } });
  assert.equal(s.phase, 'error');
  assert.deepEqual(s.error, { code: 'unauthorized', message: 'nope' });
  assert.equal(s.data, null);
});

test('viewReducer: unknown action returns same state; reset clears', () => {
  const loaded = viewReducer(viewReducer(initialViewState(), { type: 'load' }), {
    type: 'ready',
    data: 'x',
  });
  assert.equal(viewReducer(loaded, { type: 'nonsense' }), loaded);
  assert.deepEqual(viewReducer(loaded, { type: 'reset' }), initialViewState());
});

test('normalizeError: shapes', () => {
  assert.deepEqual(normalizeError(null), { code: 'unknown', message: 'Unknown error.' });
  assert.deepEqual(normalizeError({ code: 'network', message: 'down' }), {
    code: 'network',
    message: 'down',
  });
  const e = new Error('boom');
  e.status = 502;
  assert.deepEqual(normalizeError(e), { code: 'http_502', message: 'boom' });
  assert.equal(normalizeError('string failure').message, 'string failure');
});

test('reduceViews: updates only the named view; unknown view is a no-op', () => {
  let views = initialViews();
  assert.deepEqual(Object.keys(views).sort(), [...VIEWS].sort());
  views = reduceViews(views, 'cron', { type: 'load' });
  assert.equal(views.cron.phase, 'loading');
  assert.equal(views.sessions.phase, 'idle');
  const before = views;
  assert.equal(reduceViews(views, 'nope', { type: 'load' }), before);
});

// ── Chat reply folding (applyChatReply) ───────────────────────────────

test('applyChatReply: appends the exchange and keeps an existing session id', () => {
  const body = { session: { id: 'local-abc' }, messages: [{ role: 'user', text: 'old' }] };
  const next = applyChatReply(body, { userText: 'hello', reply: 'pong', sessionId: 'local-abc' });
  assert.equal(next.messages.length, 3);
  assert.deepEqual(next.messages[1], { role: 'user', text: 'hello', at: null });
  assert.deepEqual(next.messages[2], { role: 'assistant', text: 'pong', at: null });
  assert.equal(next.session.id, 'local-abc');
  assert.equal(body.messages.length, 1, 'the input body is never mutated');
  assert.notEqual(next, body);
});

test('applyChatReply: adopts the id when the session had none (a new chat)', () => {
  const next = applyChatReply(
    { session: {} },
    {
      userText: 'hi',
      reply: 'pong',
      sessionId: 'local-new',
    },
  );
  assert.equal(next.session.id, 'local-new');
});

test('applyChatReply: skips blank text and tolerates a missing body/messages', () => {
  const next = applyChatReply({}, { userText: '  ', reply: '', sessionId: null });
  assert.deepEqual(next.messages, []);
  const next2 = applyChatReply(null, { userText: 'hi', reply: 'pong' });
  assert.equal(next2.messages.length, 2);
  assert.deepEqual(next2.session, {});
});

// ── Session filtering / sorting ───────────────────────────────────────

const sessions = [
  { id: 'a', title: 'Alpha task', profile: 'joseph', updatedAt: '2026-06-01T10:00:00Z' },
  { id: 'b', title: null, profile: 'default', updatedAt: '2026-06-03T10:00:00Z' },
  { id: 'c', title: 'Gamma', profile: 'joseph', updatedAt: null },
  { id: 'd', title: 'alpha lowercase', profile: 'edith', updatedAt: '2026-05-01T10:00:00Z' },
];

test('filterSessions: query matches title or id, case-insensitive', () => {
  assert.deepEqual(
    filterSessions(sessions, { query: 'alpha' }).map((s) => s.id),
    ['a', 'd'],
  );
  // Null title falls back to id matching.
  assert.deepEqual(
    filterSessions(sessions, { query: 'b' }).map((s) => s.id),
    ['b'],
  );
  // Empty / whitespace query is a no-op.
  assert.equal(filterSessions(sessions, { query: '' }).length, 4);
  assert.equal(filterSessions(sessions, { query: '   ' }).length, 4);
  assert.equal(filterSessions(sessions, { query: null }).length, 4);
});

test('filterSessions: profile / source exact match, combined with query', () => {
  assert.deepEqual(
    filterSessions(sessions, { profile: 'joseph' }).map((s) => s.id),
    ['a', 'c'],
  );
  assert.deepEqual(
    filterSessions(sessions, { profile: 'joseph', query: 'gamma' }).map((s) => s.id),
    ['c'],
  );
  assert.deepEqual(filterSessions(sessions, { source: 'cli' }), []);
});

test('filterSessions: empty list, non-list, junk items', () => {
  assert.deepEqual(filterSessions([]), []);
  assert.deepEqual(filterSessions(null), []);
  assert.deepEqual(filterSessions(undefined), []);
  assert.deepEqual(filterSessions([null, 'junk', 42, { id: 'ok' }], { query: null }), [
    { id: 'ok' },
  ]);
});

test('sortSessionsByUpdated: newest first, nulls sink, input not mutated', () => {
  const input = [...sessions];
  const sorted = sortSessionsByUpdated(input);
  assert.deepEqual(
    sorted.map((s) => s.id),
    ['b', 'a', 'd', 'c'], // c has null updatedAt -> last
  );
  assert.deepEqual(
    input.map((s) => s.id),
    ['a', 'b', 'c', 'd'],
    'original array untouched',
  );
  assert.deepEqual(sortSessionsByUpdated([]), []);
  assert.deepEqual(sortSessionsByUpdated(null), []);
});

test('sessionProfiles: distinct, non-empty, sorted', () => {
  assert.deepEqual(sessionProfiles(sessions), ['default', 'edith', 'joseph']);
  assert.deepEqual(sessionProfiles([]), []);
  assert.deepEqual(sessionProfiles(null), []);
  assert.deepEqual(sessionProfiles([{ profile: '' }, { profile: null }, {}]), []);
});

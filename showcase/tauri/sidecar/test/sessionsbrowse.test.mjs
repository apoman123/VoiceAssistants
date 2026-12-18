// Composite-dispatch tests for the sidekick's handleHermesGateway: the sessions browse/search,
// transcript/open/export and usage methods must route to their hermes-gateway helpers, round-trip
// the echo key, and keep the shared 'gateway not connected' envelope. sidekick.mjs boots the
// whole app on import, so the handler is lifted from source (the hermeslogs.test.mjs pattern) and
// run in a vm sandbox with fake deps — which makes the dispatch assertions executable instead of
// regex-pinned. Objects crossing the vm boundary carry the sandbox's prototypes, so every
// comparison round-trips through JSON first. Run: node test/sessionsbrowse.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
const start = src.indexOf('function gatewayRpcReply(');
assert.ok(start >= 0, 'gatewayRpcReply exists in sidekick.mjs');
// Phase 2: the boot path moved into bringUpHermesGateway() — end the slice just before that
// declaration so the cut lands between two complete top-level functions, never inside one.
const end = src.indexOf('function bringUpHermesGateway(', start);
assert.ok(end > start, 'the handler slice terminates before bringUpHermesGateway');
const handlerSrc = src.slice(start, end);

// vm-realm objects fail strict deepEqual on prototypes alone: compare JSON shapes instead.
// (JSON also drops undefined-valued keys and turns undefined array entries into null.)
const plain = (x) => JSON.parse(JSON.stringify(x ?? null));
const same = (actual, expected, note) => assert.deepEqual(plain(actual), plain(expected), note);

// Build a fresh sandbox per test: the fakes record every call so the dispatch can be asserted.
const makeSandbox = ({ gateway = null } = {}) => {
  const calls = [];
  const ok =
    (payload) =>
    async (...args) => {
      calls.push(args);
      return { ok: true, ...payload };
    };
  const sandbox = {
    hermesGateway: gateway,
    // Phase 2: the not-connected guard reads the recorded failure's copy from gatewayStatus;
    // with error null it answers the bare 'gateway not connected' fallback.
    gatewayStatus: { connected: false, baseUrl: null, error: null },
    gatewayLogs: ok({ file: 'agent', lines: ['l1'] }),
    // gatewaySessionActivity returns {processes, subagents} raw — the branch passes it through.
    gatewaySessionActivity: async () => ({ processes: [], subagents: [] }),
    listSessionsRest: ok({ data: { sessions: [{ id: 's1' }], total: 1 } }),
    searchSessionsRest: ok({ data: { results: [{ session_id: 's1' }] } }),
    gatewaySessionTranscript: ok({ data: { sessionId: 's1', messages: [] } }),
    gatewaySessionOpen: ok({ data: { sessionId: 's1', meta: { id: 's1' } } }),
    gatewaySessionExport: ok({ data: { session: { id: 's1' }, messages: [] } }),
    sessionUsage: ok({ usage: { tokens: { input: 1, output: 2, total: 3, calls: 1 } } }),
    gatewayUsageOverview: ok({ data: { usage: {}, models: {}, days: 30 } }),
    process: { env: { SIDECAR_TEST: '1' } },
    calls,
  };
  vm.runInNewContext(handlerSrc, sandbox, { filename: 'sidekick-handleHermesGateway.js' });
  return { sandbox, handle: sandbox.handleHermesGateway, calls };
};

// ── the not-connected guard keeps its exact shape and precedes every branch ────────────────────
{
  const { handle } = makeSandbox({ gateway: null });
  for (const m of [
    { action: 'logs', echo: 'e0' },
    { method: 'sessions.list', echo: 'e0' },
    { method: 'session.usage', params: { session_id: 's1' }, echo: 'e0' },
    { method: 'anything.else', echo: 'e0' },
  ]) {
    const r = await handle(m);
    same(
      r,
      {
        type: 'panel',
        msg: {
          kind: 'agents',
          view: 'gatewayRpc',
          echo: 'e0',
          error: { message: 'gateway not connected' },
        },
      },
      `the guard fires first for ${JSON.stringify(m)}`,
    );
  }
  // A missing echo reads as null, not undefined.
  const r = await handle({ method: 'sessions.list' });
  assert.equal(r.msg.echo, null);
}

// ── sessions.list / sessions.search: params ride through, the echo round-trips ──────────────────
{
  const { handle, calls } = makeSandbox({ gateway: { tag: 'gw' } });
  const r = await handle({
    method: 'sessions.list',
    params: { limit: 20, offset: 0, order: 'recent', profile: 'edith' },
    echo: 'gwlist',
  });
  same(r, {
    type: 'panel',
    msg: {
      kind: 'agents',
      view: 'gatewayRpc',
      echo: 'gwlist',
      method: 'sessions.list',
      result: { sessions: [{ id: 's1' }], total: 1 },
    },
  });
  same(calls[0], [{ tag: 'gw' }, { limit: 20, offset: 0, order: 'recent', profile: 'edith' }]);

  const r2 = await handle({
    method: 'sessions.search',
    params: { q: 'deploy', limit: 20 },
    echo: 'gwsearch',
  });
  assert.equal(r2.msg.echo, 'gwsearch');
  assert.equal(r2.msg.method, 'sessions.search');
  same(r2.msg.result, { results: [{ session_id: 's1' }] });
  same(calls[1], [{ tag: 'gw' }, { q: 'deploy', limit: 20 }]);

  // Missing params object -> the helper still gets one (empty), never undefined.
  await handle({ method: 'sessions.list', echo: 'x' });
  same(calls[2], [{ tag: 'gw' }, {}]);
}

// ── session.transcript / session.open / session.export route to their composites ───────────────
{
  const { handle, calls } = makeSandbox({ gateway: { tag: 'gw' } });
  await handle({
    method: 'session.transcript',
    params: { sessionId: 's1', limit: 200 },
    echo: 'gwsess',
  });
  same(calls[0], [{ tag: 'gw' }, { sessionId: 's1', limit: 200 }]);
  await handle({
    method: 'session.open',
    params: { sessionId: 's1', profile: 'edith' },
    echo: 'gwo',
  });
  same(calls[1], [{ tag: 'gw' }, { sessionId: 's1', profile: 'edith' }]);
  await handle({ method: 'session.export', params: { sessionId: 's1' }, echo: 'gwe' });
  // The CLI fallback needs the real environment to find the hermes binary.
  same(calls[2], [{ tag: 'gw' }, { sessionId: 's1' }, { env: { SIDECAR_TEST: '1' } }]);
}

// ── session.usage: the panel's session_id naming (and the sessionId alias) reach the helper ────
{
  const { handle, calls } = makeSandbox({ gateway: { tag: 'gw' } });
  const r = await handle({ method: 'session.usage', params: { session_id: 's1' }, echo: 'gwu' });
  assert.equal(r.msg.echo, 'gwu');
  assert.equal(r.msg.method, 'session.usage');
  // The usage object itself rides as the result, not a wrapper.
  same(r.msg.result, { tokens: { input: 1, output: 2, total: 3, calls: 1 } });
  // The JSON shape drops the undefined profile key — the helper sees no profile pick.
  same(calls[0], [{ tag: 'gw' }, 's1', {}]);
  await handle({
    method: 'session.usage',
    params: { sessionId: 's2', profile: 'edith' },
    echo: 'y',
  });
  same(calls[1], [{ tag: 'gw' }, 's2', { profile: 'edith' }]);
  // No params at all: the id is undefined (null in JSON), and the helper owns bad_request.
  await handle({ method: 'session.usage', echo: 'z' });
  same(calls[2], [{ tag: 'gw' }, null, {}]);
}

// ── usage.overview merges through the helper ────────────────────────────────────────────────────
{
  const { handle, calls } = makeSandbox({ gateway: { tag: 'gw' } });
  const r = await handle({ method: 'usage.overview', params: { days: 7 }, echo: 'gwov' });
  assert.equal(r.msg.method, 'usage.overview');
  same(r.msg.result, { usage: {}, models: {}, days: 30 });
  same(calls[0], [{ tag: 'gw' }, { days: 7 }]);
}

// ── typed errors ride the same envelope: error in, result out ───────────────────────────────────
{
  const { sandbox, handle } = makeSandbox({ gateway: { tag: 'gw' } });
  sandbox.listSessionsRest = async () => ({
    ok: false,
    error: { code: 'not_found', message: 'Session not found', status: 404 },
  });
  const r = await handle({ method: 'sessions.list', params: {}, echo: 'gwerr' });
  same(r, {
    type: 'panel',
    msg: {
      kind: 'agents',
      view: 'gatewayRpc',
      echo: 'gwerr',
      method: 'sessions.list',
      error: { code: 'not_found', message: 'Session not found', status: 404 },
    },
  });
  assert.equal('result' in r.msg, false, 'a typed error never carries a result key');
}

// ── the pre-existing branches keep working: logs, respond, session.activity, the RPC proxy ─────
{
  const sent = [];
  const gateway = {
    tag: 'gw',
    respond: (id, result) => sent.push({ respond: [id, result] }),
    send: async (method, params) => {
      sent.push({ send: [method, params] });
      return { status: 'ok' };
    },
  };
  const { handle } = makeSandbox({ gateway });
  // respond answers a pending server request and sends nothing back to the panel.
  assert.equal(await handle({ action: 'respond', id: 'srv1', result: { choice: 0 } }), null);
  same(sent[0], { respond: ['srv1', { choice: 0 }] });
  // logs keeps its exact result shape.
  const logs = await handle({ action: 'logs', file: 'errors', echo: 'lg' });
  same(logs.msg, {
    kind: 'agents',
    view: 'gatewayRpc',
    echo: 'lg',
    method: 'logs',
    result: { file: 'agent', lines: ['l1'] },
  });
  // session.activity is untouched.
  const act = await handle({ method: 'session.activity', params: { session_id: 's1' }, echo: 'a' });
  same(act.msg.result, { processes: [], subagents: [] });
  // Unknown methods still proxy over the WS gateway.
  const proxied = await handle({
    method: 'session.title',
    params: { session_id: 's1' },
    echo: 'p',
  });
  same(proxied.msg.result, { status: 'ok' });
  same(sent.slice(1), [{ send: ['session.title', { session_id: 's1' }] }]);
}

console.log('sessions browse tests: passed');

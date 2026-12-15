// Phase 2 parity LAN routes over real HTTP on an ephemeral port (fixtures follow test/lan.test.mjs):
// the Home card — GET /api/hermes/home assembles presence, gateway state and recent sessions, each
// leg degrading to null/[] when its CLI call fails — the Memory page's store routes
// (GET /api/memory/facts and GET /api/memory/commitments: the real store.mjs the LAN server runs
// in, asserted for shape and against the store directly), and GET /api/hermes/memory?profile=
// (name validation → 400, profile without a path → 404, failing profile show → 502, unreadable
// MEMORY.md → 500, missing MEMORY.md → empty text, content served and truncated at 200 KB).
// Run: node --test test/lanparity.test.mjs   (npm test picks this file up automatically)
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HermesCliError } from '../hermes.mjs';
import { startLanServer } from '../lan.mjs';
import { listFacts, openCommitments } from '../store.mjs';

// ---------- fixtures (the same shapes test/lan.test.mjs pins) ----------
const PROFILES_OUT = [
  ' Profile          Model                        Gateway      Alias        Distribution',
  ' ───────────────    ───────────────────────────    ───────────    ───────────    ────────────────────',
  '  default         orcarouter/Qwen3.8-27B-Unc   running      —            —',
  ' ◆edith           Qwen4-35B-A3B                running      edith        —',
].join('\n');
const SESSIONS_OUT = [
  'Title                        Workspace          Last Active   ID',
  '────────────────────────────────────────────────────────────────────────────',
  'Fixture session              —                  5m ago        local-abc',
  '  … more not shown (use --limit 5 to see more)',
].join('\n');
const CRON_STATUS_OUT = [
  '  Scheduler host: the host gateway (PID 18520) serving profiles default, edith',
  '✓ Gateway is running — cron jobs will fire automatically',
  '  PID: 18520',
  '  Ticker heartbeat: 19s ago',
  '',
  '  No active jobs',
].join('\n');
const VERSION_OUT = 'Hermes Agent v0.23.0 · stable 2026.6.5';
const MEMORY_MD = '# Memory for edith\n- the user prefers concise answers\n';

/**
 * The fixture runner: answers --version, profile list, sessions list and cron status from the
 * fixtures. `opts` toggles the failure modes the home route must survive (failVersion,
 * failCronStatus, failProfiles), swaps the cron status output (statusOut) and adds extra session
 * rows past the recent-list cap (extraSessions).
 */
const makeRun = (calls, opts = {}) => {
  const {
    failVersion = false,
    failCronStatus = false,
    failProfiles = false,
    extraSessions = 0,
    statusOut = CRON_STATUS_OUT,
  } = opts;
  return async (args) => {
    calls.push(args);
    const key = args.join(' ');
    if (key === '--version') {
      if (failVersion) throw new HermesCliError('hermes_missing', 'hermes CLI not found');
      return VERSION_OUT;
    }
    if (key === 'profile list') {
      if (failProfiles) throw new HermesCliError('hermes_failed', 'profile list failed');
      return PROFILES_OUT;
    }
    if (args.includes('sessions') && args.includes('list')) {
      const lines = [SESSIONS_OUT];
      for (let i = 1; i <= extraSessions; i += 1)
        lines.push(
          `Extra session ${i}           —                  ${10 + i}m ago        local-x${i}`,
        );
      return lines.join('\n');
    }
    if (args.includes('status') && args.includes('cron')) {
      if (failCronStatus) throw new HermesCliError('hermes_failed', 'cron status failed');
      return statusOut;
    }
    throw new HermesCliError('hermes_failed', `unexpected hermes command: ${key}`);
  };
};

/** Starts a tokenless LAN server with the given opts (an inert hermes fixture by default). */
async function withServer(opts, fn) {
  const lan = startLanServer({ hermes: { env: {}, run: async () => '' }, ...opts });
  await lan.ready;
  try {
    await fn(lan.address().port);
  } finally {
    await lan.close();
  }
}

const get = (port, pathname, init) => fetch(`http://127.0.0.1:${port}${pathname}`, init);

// ---------- GET /api/hermes/home ----------
test('home assembles presence, gateway and recent sessions', async () => {
  const calls = [];
  await withServer({ hermes: { env: {}, run: makeRun(calls) } }, async (port) => {
    const res = await get(port, '/api/hermes/home');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      found: true,
      version: '0.23.0',
      gateway: { running: true, pid: 18520, heartbeat: '19s ago' },
      // both fixture profiles list the same session; the dedupe keeps the first profile's row
      recent: [
        { id: 'local-abc', title: 'Fixture session', profile: 'default', lastActive: '5m ago' },
      ],
    });
    assert.ok(
      calls.some((a) => a.join(' ') === '--version'),
      'presence ran --version',
    );
    assert.ok(
      calls.some((a) => a.includes('cron') && a.includes('status')),
      'the gateway leg ran cron status',
    );
    assert.ok(
      calls.some((a) => a.includes('sessions') && a.includes('--limit') && a.includes('6')),
      'recent sessions are asked for six rows',
    );
  });
});

test('home degrades every leg when the CLI is missing or broken', async () => {
  await withServer(
    {
      hermes: {
        env: {},
        run: makeRun([], { failVersion: true, failCronStatus: true, failProfiles: true }),
      },
    },
    async (port) => {
      const res = await get(port, '/api/hermes/home');
      assert.equal(res.status, 200, 'the card still answers when hermes is gone');
      assert.deepEqual(await res.json(), {
        found: false,
        version: null,
        gateway: null,
        recent: [],
      });
    },
  );
});

test('home keeps presence and sessions when only the gateway status fails', async () => {
  await withServer(
    { hermes: { env: {}, run: makeRun([], { failCronStatus: true }) } },
    async (port) => {
      const body = await (await get(port, '/api/hermes/home')).json();
      assert.equal(body.found, true);
      assert.equal(body.version, '0.23.0');
      assert.equal(body.gateway, null);
      assert.equal(body.recent.length, 1);
    },
  );
});

test('home maps a bare gateway status to running with null pid and heartbeat', async () => {
  await withServer(
    {
      hermes: {
        env: {},
        run: makeRun([], {
          statusOut: '✓ Gateway is running — cron jobs will fire automatically',
        }),
      },
    },
    async (port) => {
      const body = await (await get(port, '/api/hermes/home')).json();
      assert.deepEqual(body.gateway, { running: true, pid: null, heartbeat: null });
    },
  );
});

test('home caps the recent list at six, newest first', async () => {
  await withServer(
    { hermes: { env: {}, run: makeRun([], { extraSessions: 8 }) } },
    async (port) => {
      const body = await (await get(port, '/api/hermes/home')).json();
      // fixture session (5m) plus eight extras (11m…18m): the six newest survive the slice
      assert.deepEqual(
        body.recent.map((r) => r.id),
        ['local-abc', 'local-x1', 'local-x2', 'local-x3', 'local-x4', 'local-x5'],
      );
    },
  );
});

// ---------- GET /api/memory/facts and /api/memory/commitments ----------
// store.mjs computes its data dir at import time, so these assert the route against the real
// store in this process (empty lists are fine) rather than pointing it at a temp dir.
test('GET /api/memory/facts serves the store facts', async () => {
  await withServer({}, async (port) => {
    const res = await get(port, '/api/memory/facts');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.facts), 'facts is a list');
    assert.deepEqual(body.facts, listFacts(), 'the route serves exactly what store.mjs holds');
    for (const f of body.facts) {
      assert.equal(typeof f.id, 'string');
      assert.equal(typeof f.text, 'string');
    }
  });
});

test('GET /api/memory/commitments serves the open commitments', async () => {
  await withServer({}, async (port) => {
    const res = await get(port, '/api/memory/commitments');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.commitments), 'commitments is a list');
    assert.deepEqual(
      body.commitments,
      openCommitments(),
      'the route serves exactly what store.mjs holds',
    );
    for (const c of body.commitments) {
      assert.equal(typeof c.id, 'string');
      assert.equal(typeof c.text, 'string');
    }
  });
});

// ---------- GET /api/hermes/memory?profile= ----------
// The fixture's `profile show` answers with a Path line pointing at real temp folders, so the
// success, missing-file and truncation branches run against the filesystem for real.
const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'lanparity-mem-'));
const makeProfileDir = (name, memoryText) => {
  const dir = path.join(tmpParent, name);
  fs.mkdirSync(path.join(dir, 'memories'), { recursive: true });
  if (memoryText != null) fs.writeFileSync(path.join(dir, 'memories', 'MEMORY.md'), memoryText);
  return dir;
};
const PROFILE_DIRS = {
  edith: makeProfileDir('edith', MEMORY_MD),
  nomem: makeProfileDir('nomem', null),
  bigmem: makeProfileDir('bigmem', 'x'.repeat(250_000)),
};
// A directory named MEMORY.md can never be read: the error is not ENOENT, so the route rethrows.
PROFILE_DIRS.dirprof = (() => {
  const dir = path.join(tmpParent, 'dirprof');
  fs.mkdirSync(path.join(dir, 'memories', 'MEMORY.md'), { recursive: true });
  return dir;
})();

const makeMemRun = (calls) => async (args) => {
  calls.push(args);
  if (args[0] === 'profile' && args[1] === 'show') {
    const name = args[2];
    if (name === 'gone') throw new HermesCliError('hermes_failed', `${name} is not a profile`);
    const dir = PROFILE_DIRS[name];
    if (dir) return `Profile: ${name}\nPath:    ${dir}\nModel:   m1`;
    return `Profile: ${name}\nModel:   m1`; // no Path line → the route's 404
  }
  throw new HermesCliError('hermes_failed', `unexpected hermes command: ${args.join(' ')}`);
};

test('memory returns the profile MEMORY.md text', async () => {
  await withServer({ hermes: { env: {}, run: makeMemRun([]) } }, async (port) => {
    const res = await get(port, '/api/hermes/memory?profile=edith');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { profile: 'edith', text: MEMORY_MD });
  });
});

test('memory trims whitespace around the profile name', async () => {
  const calls = [];
  await withServer({ hermes: { env: {}, run: makeMemRun(calls) } }, async (port) => {
    const res = await get(port, '/api/hermes/memory?profile=%20%20edith%20%20');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { profile: 'edith', text: MEMORY_MD });
    assert.ok(
      calls.some((a) => a[2] === 'edith'),
      'the trimmed name reaches the CLI',
    );
  });
});

test('memory answers empty text when the profile has no MEMORY.md yet', async () => {
  await withServer({ hermes: { env: {}, run: makeMemRun([]) } }, async (port) => {
    const res = await get(port, '/api/hermes/memory?profile=nomem');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { profile: 'nomem', text: '' });
  });
});

test('memory truncates a huge MEMORY.md at 200 KB', async () => {
  await withServer({ hermes: { env: {}, run: makeMemRun([]) } }, async (port) => {
    const res = await get(port, '/api/hermes/memory?profile=bigmem');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.profile, 'bigmem');
    assert.equal(body.text.length, 200_000, 'the text is sliced at the 200 KB cap');
  });
});

test('memory is 404 when the profile has no path', async () => {
  await withServer({ hermes: { env: {}, run: makeMemRun([]) } }, async (port) => {
    const res = await get(port, '/api/hermes/memory?profile=nopath');
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error.code, 'not_found');
    assert.match(body.error.message, /no path/);
  });
});

test('memory maps a failing profile show to 502', async () => {
  await withServer({ hermes: { env: {}, run: makeMemRun([]) } }, async (port) => {
    const res = await get(port, '/api/hermes/memory?profile=gone');
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'hermes_failed');
  });
});

test('memory maps an unreadable MEMORY.md to 500', async () => {
  await withServer({ hermes: { env: {}, run: makeMemRun([]) } }, async (port) => {
    const res = await get(port, '/api/hermes/memory?profile=dirprof');
    assert.equal(res.status, 500, 'a non-ENOENT read error is not swallowed as empty text');
    assert.equal((await res.json()).error.code, 'internal');
  });
});

test('memory rejects blank or invalid profile names with 400', async () => {
  await withServer({ hermes: { env: {}, run: makeMemRun([]) } }, async (port) => {
    for (const q of [
      '', // no profile parameter at all
      '?profile=',
      '?profile=%20',
      '?profile=bad%20name',
      '?profile=a%2Fb',
      '?profile=na%24me', // '$' is outside [A-Za-z0-9._-]
    ]) {
      const res = await get(port, `/api/hermes/memory${q}`);
      assert.equal(res.status, 400, `${q || '(no query)'} must be rejected`);
      assert.equal((await res.json()).error.code, 'bad_request');
    }
  });
});

test('memory caps the profile name at 100 characters', async () => {
  const calls = [];
  await withServer({ hermes: { env: {}, run: makeMemRun(calls) } }, async (port) => {
    const res = await get(port, `/api/hermes/memory?profile=${'a'.repeat(150)}`);
    assert.equal(res.status, 404, 'the truncated name has no path in the fixture');
    assert.ok(
      calls.some((a) => a[2] === 'a'.repeat(100)),
      'the CLI is asked for the 100-character truncation, not the full name',
    );
  });
});

// ---------- the parity routes ride the pairing-token gate like every other /api route ----------
test('the parity routes require the pairing token off loopback', async () => {
  await withServer(
    { token: 'tok-parity', hermes: { env: {}, run: makeRun([]) }, isLoopback: () => false },
    async (port) => {
      for (const p of [
        '/api/hermes/home',
        '/api/memory/facts',
        '/api/memory/commitments',
        '/api/hermes/memory?profile=edith',
      ]) {
        const res = await get(port, p);
        assert.equal(res.status, 401, `${p} needs the token off loopback`);
        assert.equal((await res.json()).error.code, 'unauthorized');
      }
      const ok = await get(port, '/api/hermes/home', {
        headers: { authorization: 'Bearer tok-parity' },
      });
      assert.equal(ok.status, 200, 'the token opens the gate');
    },
  );
});

after(() => fs.rmSync(tmpParent, { recursive: true, force: true }));

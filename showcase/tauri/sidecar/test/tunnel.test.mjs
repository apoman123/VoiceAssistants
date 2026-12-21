// The remote tunnel module, end to end and fully offline: the pinned-binary install (fake fetch,
// fake tar, checksum verify, version marker, idempotence) and the tunnel state machine (fake
// spawner, URL parse off stderr, the one post-ready restart, stop semantics). globalThis.fetch is
// replaced with a tripwire and cloudflared is never spawned for real; every data dir is a temp
// VOICEASSISTANTS_DATA_DIR root, so the real ~/VoiceAssistantsData is never touched. Run: npm test
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'voiceassistants-tunnel-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
// The data root must move before tunnel.mjs (and datadir.mjs with it) is imported.
process.env.HOME = process.env.USERPROFILE = TMP;
process.env.VOICEASSISTANTS_DATA_DIR = path.join(TMP, 'main');
// Tripwire: any code path reaching the real network fails the suite loudly.
globalThis.fetch = () => {
  throw new Error('tunnel tests must stay offline');
};

const { TUNNEL_VERSION, platformAssetName, binaryPath, ensureBinary, createTunnel } =
  await import('../tunnel.mjs');

/** Points the datadir helper at a fresh isolated root so sections cannot see each other's files. */
const useDataDir = (name) => {
  process.env.VOICEASSISTANTS_DATA_DIR = path.join(TMP, name);
};
/** The sha256 hex of a buffer — fixture checksums are computed, never guessed. */
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
/** Resolves after ms milliseconds; the suite only waits on tiny real timeouts, never fake ones. */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fake cloudflared child: stderr plus error/exit events and a counted kill.
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stderr = new EventEmitter();
    this.killCount = 0;
    this.killError = null;
  }
  kill() {
    this.killCount++;
    if (this.killError) throw this.killError;
    return true;
  }
  say(text) {
    this.stderr.emit('data', Buffer.from(text));
  }
  die(code = 1, signal = null) {
    this.emit('exit', code, signal);
  }
  fail(message) {
    this.emit('error', new Error(message));
  }
}

/** A spawnImpl recorder: every call is logged and hands out the next scripted FakeChild. */
const spawner = () => {
  const calls = [];
  const kids = [];
  const impl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const kid = new FakeChild();
    kids.push(kid);
    return kid;
  };
  return { impl, calls, kids };
};

const fetchedUrls = [];
/** A fetchImpl serving the fixture bytes in two chunks for one release URL. */
const okFetch = (bytes) => async (url) => {
  fetchedUrls.push(url);
  return {
    ok: true,
    status: 200,
    body: (async function* () {
      yield bytes.subarray(0, 10);
      yield bytes.subarray(10);
    })(),
  };
};

const FIXTURE = Buffer.from(`fake cloudflared stand-in ${'x'.repeat(48)}`);
const URL1 = 'https://clean-line.trycloudflare.com';
const URL2 = 'https://second-choice.trycloudflare.com';

// ---------- the pinned version and the five checksums ----------
{
  // The pins below were taken from the GitHub release API's per-asset digests on 2026-12-20 and
  // verified by downloading each file and hashing it; this block re-checks they are in the source.
  const PINS = {
    'cloudflared-windows-amd64.exe':
      '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264',
    'cloudflared-linux-amd64': '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2',
    'cloudflared-linux-arm64': '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947',
    'cloudflared-darwin-amd64.tgz':
      'f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97',
    'cloudflared-darwin-arm64.tgz':
      '9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3',
  };
  assert.equal(TUNNEL_VERSION, '2026.12.2');
  const src = fs.readFileSync(new URL('../tunnel.mjs', import.meta.url), 'utf8');
  for (const [asset, pin] of Object.entries(PINS)) {
    assert.ok(src.includes(pin), `the pinned sha256 for ${asset} is in tunnel.mjs`);
    assert.ok(src.includes(asset), `${asset} is named in tunnel.mjs`);
  }
}

// ---------- platformAssetName per platform/arch (pairs injected; the process is never stubbed) ----------
{
  assert.equal(platformAssetName('win32', 'x64'), 'cloudflared-windows-amd64.exe');
  assert.equal(platformAssetName('linux', 'x64'), 'cloudflared-linux-amd64');
  assert.equal(platformAssetName('linux', 'arm64'), 'cloudflared-linux-arm64');
  assert.equal(platformAssetName('darwin', 'x64'), 'cloudflared-darwin-amd64.tgz');
  assert.equal(platformAssetName('darwin', 'arm64'), 'cloudflared-darwin-arm64.tgz');
  // Pairs Cloudflare does not publish (no windows-arm64 at this tag) refuse instead of guessing.
  assert.throws(
    () => platformAssetName('win32', 'arm64'),
    (e) => e.code === 'unsupported_platform',
  );
  assert.throws(
    () => platformAssetName('sunos', 'x64'),
    (e) => e.code === 'unsupported_platform',
  );
  // The no-arg contract call follows the real process values (the host may be any CI runner).
  try {
    assert.ok(platformAssetName().startsWith('cloudflared-'));
    assert.equal(platformAssetName(), platformAssetName(process.platform, process.arch));
  } catch (e) {
    assert.equal(e.code, 'unsupported_platform', 'an unsupported host fails closed, clearly');
  }
}

// ---------- binaryPath under the fake datadir root ----------
{
  useDataDir('paths');
  const p = binaryPath();
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  assert.equal(p, path.join(TMP, 'paths', 'VoiceAssistantsData', 'bin', exe));
  assert.ok(p.startsWith(TMP), 'the binary path never leaves the fake datadir');
}

// ---------- ensureBinary: download, verify, install ----------
{
  useDataDir('ensure');
  const asset = 'cloudflared-linux-arm64';
  const states = [];
  const logs = [];
  const dest = await ensureBinary({
    fetchImpl: okFetch(FIXTURE),
    checksums: { [asset]: sha256(FIXTURE) },
    platform: 'linux',
    arch: 'arm64',
    log: (m) => logs.push(m),
    onState: (s) => states.push(s),
  });
  assert.equal(dest, path.join(TMP, 'ensure', 'VoiceAssistantsData', 'bin', 'cloudflared'));
  assert.deepEqual(fs.readFileSync(dest), FIXTURE, 'the verified bytes are installed as-is');
  assert.deepEqual(states, ['downloading', 'ready'], 'the documented state pair');
  assert.ok(
    logs.some((l) => l.includes('installed')),
    'the install is logged',
  );
  assert.equal(
    fs.readFileSync(`${dest}.version`, 'utf8').trim(),
    TUNNEL_VERSION,
    'the version marker records the pin',
  );
  assert.equal(fs.existsSync(`${dest}.part`), false, 'no partial file survives a success');
  assert.equal(
    fetchedUrls.at(-1),
    `https://github.com/cloudflare/cloudflared/releases/download/${TUNNEL_VERSION}/${asset}`,
  );
  // The Windows naming branch (cloudflared.exe) is covered on every host this way.
  const winDest = await ensureBinary({
    fetchImpl: okFetch(FIXTURE),
    checksums: { 'cloudflared-windows-amd64.exe': sha256(FIXTURE) },
    platform: 'win32',
    arch: 'x64',
  });
  assert.ok(winDest.endsWith('cloudflared.exe'));
  assert.deepEqual(fs.readFileSync(winDest), FIXTURE);
}

// ---------- ensureBinary: idempotent while the marker and a non-empty binary are in place ----------
{
  useDataDir('idempotent');
  const asset = 'cloudflared-linux-amd64';
  const serve = okFetch(FIXTURE);
  let fetched = 0;
  const countingFetch = async (url) => {
    fetched++;
    return serve(url);
  };
  const opts = {
    fetchImpl: countingFetch,
    checksums: { [asset]: sha256(FIXTURE) },
    platform: 'linux',
    arch: 'x64',
  };
  const dest = await ensureBinary(opts);
  assert.equal(fetched, 1);
  const again = await ensureBinary(opts);
  assert.equal(fetched, 1, 'the version marker skips the download');
  assert.equal(again, dest);
  // A marker from an older version forces a re-download.
  fs.writeFileSync(`${dest}.version`, '2025.1.1\n');
  await ensureBinary(opts);
  assert.equal(fetched, 2, 'a stale marker re-downloads');
  // A zero-byte binary (interrupted write) with a fresh marker also re-downloads.
  fs.writeFileSync(dest, '');
  await ensureBinary(opts);
  assert.equal(fetched, 3, 'an empty binary re-downloads');
  assert.deepEqual(fs.readFileSync(dest), FIXTURE);
}

// ---------- ensureBinary: typed failures ----------
{
  useDataDir('fails');
  const base = { platform: 'linux', arch: 'x64' };
  await assert.rejects(
    ensureBinary({
      ...base,
      fetchImpl: async () => {
        throw new Error('network is down');
      },
    }),
    (e) => e.code === 'download_failed' && /network is down/.test(e.message),
  );
  await assert.rejects(
    ensureBinary({ ...base, fetchImpl: async () => ({ ok: false, status: 503 }) }),
    (e) => e.code === 'download_failed' && /HTTP 503/.test(e.message),
  );
  await assert.rejects(
    ensureBinary({ ...base, fetchImpl: async () => ({ ok: true }) }),
    (e) => e.code === 'download_failed' && /no body/.test(e.message),
  );
  // Wrong bytes for the pinned checksum: refuse, and leave nothing behind.
  await assert.rejects(
    ensureBinary({
      ...base,
      fetchImpl: okFetch(Buffer.from('tampered fixture bytes')),
      checksums: { 'cloudflared-linux-amd64': sha256(FIXTURE) },
    }),
    (e) => e.code === 'checksum_mismatch',
  );
  const dest = path.join(TMP, 'fails', 'VoiceAssistantsData', 'bin', 'cloudflared');
  assert.equal(fs.existsSync(dest), false, 'a checksum mismatch installs nothing');
  assert.equal(fs.existsSync(`${dest}.part`), false, 'the partial file is cleaned up');
  // An unsupported platform fails before any fetch.
  let fetched = 0;
  await assert.rejects(
    ensureBinary({
      platform: 'sunos',
      arch: 'x64',
      fetchImpl: async () => {
        fetched++;
        return { ok: true };
      },
    }),
    (e) => e.code === 'unsupported_platform',
  );
  assert.equal(fetched, 0);
  // A destination that cannot be written to (a directory in place of the binary) is extract_failed.
  fs.mkdirSync(dest, { recursive: true });
  await assert.rejects(
    ensureBinary({
      ...base,
      fetchImpl: okFetch(FIXTURE),
      checksums: { 'cloudflared-linux-amd64': sha256(FIXTURE) },
    }),
    (e) => e.code === 'extract_failed',
  );
  assert.equal(fs.existsSync(`${dest}.part`), false, 'the partial file is cleaned up again');
}

// ---------- ensureBinary: macOS .tgz extraction through the injectable tar spawner ----------
{
  useDataDir('tgz');
  const asset = 'cloudflared-darwin-arm64.tgz';
  const dir = path.join(TMP, 'tgz', 'VoiceAssistantsData', 'bin');
  const dest = path.join(dir, 'cloudflared');
  const clear = () => {
    for (const f of [dest, `${dest}.version`, `${dest}.part`]) fs.rmSync(f, { force: true });
  };
  const base = {
    fetchImpl: okFetch(FIXTURE),
    checksums: { [asset]: sha256(FIXTURE) },
    platform: 'darwin',
    arch: 'arm64',
  };
  /** A tar spawner whose child behaves per mode: write the file, exit 1, error, or exit 0 empty. */
  const tarSpawner = (mode) => {
    const calls = [];
    const impl = (cmd, args) => {
      calls.push({ cmd, args });
      const kid = new FakeChild();
      setTimeout(() => {
        if (mode === 'write') {
          fs.writeFileSync(path.join(args[3], 'cloudflared'), FIXTURE);
          kid.emit('exit', 0, null);
        } else if (mode === 'exit1') kid.emit('exit', 1, null);
        else if (mode === 'error') kid.emit('error', new Error('tar blew up'));
        else kid.emit('exit', 0, null);
      }, 0);
      return kid;
    };
    return { impl, calls };
  };
  // Success: the system tar -xzf unpacks `cloudflared` into the bin folder.
  const ok = tarSpawner('write');
  const installed = await ensureBinary({ ...base, spawnImpl: ok.impl });
  assert.equal(installed, dest);
  assert.deepEqual(fs.readFileSync(dest), FIXTURE);
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].cmd, 'tar');
  assert.deepEqual(ok.calls[0].args, ['-xzf', `${dest}.part`, '-C', dir]);
  assert.equal(fs.existsSync(`${dest}.part`), false, 'the tarball is removed after unpacking');
  clear();
  // tar exits non-zero.
  await assert.rejects(
    ensureBinary({ ...base, spawnImpl: tarSpawner('exit1').impl }),
    (e) => e.code === 'extract_failed' && /code 1/.test(e.message),
  );
  clear();
  // tar errors (could not run).
  await assert.rejects(
    ensureBinary({ ...base, spawnImpl: tarSpawner('error').impl }),
    (e) => e.code === 'extract_failed' && /tar blew up/.test(e.message),
  );
  clear();
  // The spawner itself throws.
  await assert.rejects(
    ensureBinary({
      ...base,
      spawnImpl: () => {
        throw new Error('no tar here');
      },
    }),
    (e) => e.code === 'extract_failed' && /no tar here/.test(e.message),
  );
  clear();
  // tar exits 0 but produced no binary.
  await assert.rejects(
    ensureBinary({ ...base, spawnImpl: tarSpawner('empty').impl }),
    (e) => e.code === 'extract_failed' && /is not there/.test(e.message),
  );
  clear();
}

// ---------- createTunnel: the state machine over a fake spawner ----------
{
  useDataDir('tunnel');
  // Pre-install so start() takes the cached path; the binary content is irrelevant to the machine.
  fs.mkdirSync(path.dirname(binaryPath()), { recursive: true });
  fs.writeFileSync(binaryPath(), 'fake binary');
  fs.writeFileSync(`${binaryPath()}.version`, `${TUNNEL_VERSION}\n`);
  /** A tunnel over a fresh fake spawner with the transition log attached. */
  const makeTunnel = (over = {}) => {
    const sp = spawner();
    const seen = [];
    const t = createTunnel({
      spawnImpl: sp.impl,
      restartDelay: 5,
      onState: (s, d) => seen.push([s, d]),
      ...over,
    });
    return { t, ...sp, seen };
  };
  {
    // Initial status, the spawn command, and the default port.
    const { t, calls } = makeTunnel();
    assert.deepEqual(t.status(), { state: 'off', url: null, detail: null });
    await t.start();
    assert.equal(t.status().state, 'starting');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, binaryPath());
    assert.deepEqual(calls[0].args, [
      'tunnel',
      '--url',
      'http://localhost:8742',
      '--no-autoupdate',
    ]);
    assert.equal(calls[0].opts.stdio[2], 'pipe', 'stderr is piped for the URL');
    const noPort = createTunnel({ spawnImpl: spawner().impl, restartDelay: 5 });
    await noPort.start();
    noPort.stop();
  }
  {
    // URL parse: garbage first, then a realistic INF block; the first match wins and later noise
    // is ignored once ready.
    const { t, kids } = makeTunnel();
    await t.start();
    kids[0].say('2026-12-20T12:00:00Z\tINF\tRegistered tunnel connection connIndex=0\n');
    assert.equal(t.status().state, 'starting', 'garbage keeps the tunnel starting');
    assert.equal(t.status().url, null);
    kids[0].say('2026-12-20T12:00:04Z\tINF\t |\thttps://split-chunk.trycloudflare.com\t |\n');
    assert.equal(t.status().url, 'https://split-chunk.trycloudflare.com');
    assert.equal(t.status().state, 'ready');
    assert.equal(t.status().detail, null);
    kids[0].say(`more noise ${URL1} and ${URL2}\n`);
    assert.equal(t.status().url, 'https://split-chunk.trycloudflare.com', 'first match wins');
    t.stop();
  }
  {
    // A URL split across two stderr chunks still parses (the buffer accumulates).
    const { t, kids } = makeTunnel();
    await t.start();
    kids[0].say('INF |\thttps://split-');
    kids[0].say('chunk.trycloudflare.com\t|\n');
    assert.equal(t.status().url, 'https://split-chunk.trycloudflare.com');
    t.stop();
  }
  {
    // Uppercase never matches the contract's lowercase character class.
    const { t, kids } = makeTunnel();
    await t.start();
    kids[0].say('INF |\tHTTPS://SHOUTY.trycloudflare.com\t|\n');
    assert.equal(t.status().state, 'starting', 'the regex is case-sensitive by contract');
    t.stop();
  }
  {
    // Dispatch-C1: a pre-ready exit gets ONE restart with backoff — nothing was handed out
    // yet, so a fresh URL is safe.
    const { t, kids, calls, seen } = makeTunnel();
    await t.start();
    kids[0].die(7);
    assert.equal(t.status().state, 'starting', 'a pre-ready exit restarts once');
    assert.match(t.status().detail, /code 7/);
    assert.match(t.status().detail, /restarting once/);
    assert.equal(t.status().url, null);
    assert.ok(seen.some(([s, d]) => s === 'starting' && /restarting once/.test(d ?? '')));
    await sleep(25);
    assert.equal(calls.length, 2, 'the restart spawned a second cloudflared');
    // A second pre-ready exit spends the budget: error with the exit detail.
    kids[1].die(8);
    assert.equal(t.status().state, 'error');
    assert.match(t.status().detail, /code 8/);
    assert.match(t.status().detail, /did not help/);
    // A signal death counts the same as a coded exit.
    const { t: tb, kids: kb } = makeTunnel();
    await tb.start();
    kb[0].die(null, 'SIGTERM');
    assert.equal(tb.status().state, 'starting');
    assert.match(tb.status().detail, /SIGTERM/);
    tb.stop();
  }
  {
    // Dispatch-C1: a post-ready exit is an error right away — the phone's QR already carries
    // this URL, and a silent restart would hand out a different one.
    const { t, kids, calls } = makeTunnel();
    await t.start();
    kids[0].say(`INF |\t${URL1}\t|\n`);
    assert.equal(t.status().state, 'ready');
    kids[0].die(0);
    assert.equal(t.status().state, 'error');
    assert.match(t.status().detail, /after the tunnel was ready/);
    await sleep(25);
    assert.equal(calls.length, 1, 'a post-ready crash does not restart');
    t.stop();
  }
  {
    // The pre-ready restart can recover: the second child prints its URL and is ready.
    const { t, kids } = makeTunnel();
    await t.start();
    kids[0].die(1);
    await sleep(25);
    kids[1].say(`INF |\t${URL2}\t|\n`);
    assert.equal(t.status().state, 'ready');
    assert.equal(t.status().url, URL2, 'the restarted tunnel reports its new URL');
    t.stop();
  }
  {
    // stop(): kills the child, goes off, is idempotent, and never throws.
    const { t, kids } = makeTunnel();
    await t.start();
    t.stop();
    assert.equal(t.status().state, 'off');
    assert.equal(t.status().url, null);
    assert.equal(kids[0].killCount, 1);
    t.stop();
    t.stop();
    assert.equal(kids[0].killCount, 1, 'a second stop does not kill again');
    // Late stderr/exit from a stopped child are ignored.
    kids[0].say(URL1);
    kids[0].die(0);
    assert.equal(t.status().state, 'off');
    // A kill that throws (already dead) is swallowed.
    const { t: t2, kids: k2 } = makeTunnel();
    await t2.start();
    k2[0].killError = new Error('ESRCH');
    t2.stop();
    assert.equal(t2.status().state, 'off');
    // A stale child from a previous generation cannot move the machine.
    const { t: ts, kids: ks } = makeTunnel();
    await ts.start();
    ts.stop();
    await ts.start(); // a new generation with a new child
    ks[0].say(URL1);
    ks[0].die(0);
    assert.equal(ts.status().state, 'starting', 'stale-generation events are ignored');
    await sleep(10);
    assert.equal(ks.length, 2, 'the stale child caused no restart');
    ts.stop();
  }
  {
    // stop() during the restart backoff cancels the pending respawn.
    const { t, kids, calls } = makeTunnel();
    await t.start();
    kids[0].die(0); // pre-ready exit schedules the one restart
    t.stop();
    await sleep(25);
    assert.equal(calls.length, 1, 'the cancelled restart never spawns');
    assert.equal(t.status().state, 'off');
  }
  {
    // stop() while starting kills the child and silences it.
    const { t, kids } = makeTunnel();
    await t.start();
    t.stop();
    assert.equal(kids[0].killCount, 1);
    kids[0].say(URL1);
    assert.equal(t.status().state, 'off', 'a stopped tunnel does not become ready');
  }
  {
    // start() is a no-op while starting or ready, and works again after an error.
    const { t, kids, calls } = makeTunnel();
    const first = t.start();
    const second = t.start();
    await Promise.all([first, second]);
    assert.equal(calls.length, 1, 'a double start spawns once');
    kids[0].say(URL1);
    await t.start();
    assert.equal(calls.length, 1, 'start() while ready is a no-op');
    t.stop();
    const afterError = makeTunnel();
    await afterError.t.start();
    afterError.kids[0].die(9); // pre-ready exit: the one restart is spent on kids[1]
    await sleep(25);
    afterError.kids[1].die(9);
    assert.equal(afterError.t.status().state, 'error');
    await afterError.t.start();
    assert.equal(afterError.calls.length, 3, 'start() after an error spawns again');
    afterError.kids[2].die(1); // the restart budget reset with the new start
    await sleep(25);
    assert.equal(afterError.calls.length, 4, 'a fresh start may restart once again');
    afterError.t.stop();
  }
  {
    // A spawner that throws, and a child error event, both land in 'error' with the message.
    const boom = createTunnel({
      spawnImpl: () => {
        throw new Error('spawn exploded');
      },
      restartDelay: 5,
    });
    await boom.start();
    assert.equal(boom.status().state, 'error');
    assert.match(boom.status().detail, /spawn exploded/);
    const { t, kids } = makeTunnel();
    await t.start();
    kids[0].fail('ENOENT cloudflared');
    assert.equal(t.status().state, 'error');
    assert.match(t.status().detail, /ENOENT/);
    kids[0].die(1); // the error state is terminal for this generation
    assert.match(t.status().detail, /ENOENT/);
    t.stop();
  }
  {
    // Listener safety: a throwing listener or onState callback — Error or bare value — cannot
    // break a transition.
    const { t, kids } = makeTunnel({
      onState: () => {
        throw new Error('listener blew up');
      },
    });
    t.on('state', () => {
      throw new Error('subscriber blew up');
    });
    t.on('state', () => {
      throw 'bare string subscriber';
    });
    await t.start();
    kids[0].say(URL1);
    assert.equal(t.status().state, 'ready', 'the machine survives misbehaving listeners');
    t.stop();
    const str = createTunnel({
      spawnImpl: spawner().impl,
      restartDelay: 5,
      onState: () => {
        throw 'bare string onState';
      },
    });
    await str.start();
    assert.equal(str.status().state, 'starting', 'a throwing onState cannot block the machine');
    str.stop();
  }
  {
    // on(): only 'state' subscribes, the unsubscribe removes the listener, junk is inert.
    const { t, kids } = makeTunnel();
    const snaps = [];
    const off = t.on('state', (event, snap) => {
      assert.equal(event, 'state');
      snaps.push(snap.state);
    });
    await t.start();
    kids[0].say(URL1);
    t.stop();
    assert.deepEqual(snaps, ['starting', 'ready', 'off']);
    off();
    await t.start();
    t.stop();
    const junkA = t.on('bogus', () => snaps.push('junkA'));
    junkA();
    const junkB = t.on('state', 'not a function');
    junkB();
    assert.deepEqual(
      snaps,
      ['starting', 'ready', 'off'],
      'removed listeners and junk registrations stay silent',
    );
  }
}

// ---------- createTunnel: the downloading leg and its failures (ensureOpts passthrough) ----------
{
  // The full chain: off -> downloading -> starting -> ready, with the binary installed on the way.
  // Pinned to a plain-binary asset on every host: the darwin .tgz leg needs a real tar and this
  // section's FakeChild never exits, so the chain is exercised through the rename path here
  // (the tgz leg has its own injected-tar tests in the ensureBinary section).
  useDataDir('downloading');
  const asset = 'cloudflared-windows-amd64.exe';
  const bin = path.join(TMP, 'downloading', 'VoiceAssistantsData', 'bin', 'cloudflared.exe');
  {
    const sp = spawner();
    const seen = [];
    const t = createTunnel({
      spawnImpl: sp.impl,
      restartDelay: 5,
      onState: (s) => seen.push(s),
      ensureOpts: {
        fetchImpl: okFetch(FIXTURE),
        checksums: { [asset]: sha256(FIXTURE) },
        platform: 'win32',
        arch: 'x64',
      },
    });
    assert.equal(fs.existsSync(bin), false);
    await t.start();
    assert.deepEqual(seen, ['downloading', 'starting'], 'the download is surfaced, then the spawn');
    assert.deepEqual(fs.readFileSync(bin), FIXTURE, 'start() installed the pinned binary');
    assert.equal(fs.existsSync(`${bin}.version`), true);
    sp.kids[0].say('INF |\thttps://downloaded-tunnel.trycloudflare.com\t|\n');
    assert.equal(t.status().state, 'ready');
    t.stop();
  }
  // A download failure surfaces as the error detail; nothing spawns.
  {
    useDataDir('dl-fail');
    const sp = spawner();
    const t = createTunnel({
      spawnImpl: sp.impl,
      restartDelay: 5,
      ensureOpts: {
        fetchImpl: async () => {
          throw new Error('network is down');
        },
      },
    });
    await t.start();
    assert.equal(t.status().state, 'error');
    assert.match(t.status().detail, /network is down/);
    assert.equal(sp.calls.length, 0, 'a failed install never spawns');
  }
  // Stopping mid-download wins: the machine goes off and the late continuation stays inert.
  {
    useDataDir('dl-stop');
    const sp = spawner();
    let release;
    const gate = new Promise((r) => (release = r));
    const t = createTunnel({
      spawnImpl: sp.impl,
      restartDelay: 5,
      ensureOpts: {
        fetchImpl: async () => {
          await gate;
          return {
            ok: true,
            status: 200,
            body: (async function* () {
              yield FIXTURE;
            })(),
          };
        },
        checksums: { [asset]: sha256(FIXTURE) },
        platform: 'win32',
        arch: 'x64',
      },
    });
    const pending = t.start();
    const dup = t.start(); // the downloading guard: a second start is a no-op
    await sleep(5);
    assert.equal(t.status().state, 'downloading', 'the gated fetch holds the machine');
    assert.equal(await dup, undefined, 'the duplicate start resolved without spawning');
    t.stop();
    release();
    await pending;
    assert.equal(t.status().state, 'off', 'a stop during the download wins');
    assert.equal(sp.calls.length, 0, 'the stopped start never spawns');
  }
}

// ---------- defensive branches: odd throw shapes, odd events, failure after stop ----------
{
  // fetch answers with nothing at all: the '?' status branch.
  useDataDir('defensive');
  await assert.rejects(
    ensureBinary({ platform: 'linux', arch: 'x64', fetchImpl: async () => undefined }),
    (e) => e.code === 'download_failed' && /HTTP \?/.test(e.message),
  );
  // Non-Error throw values still become typed errors with a readable message.
  await assert.rejects(
    ensureBinary({
      platform: 'linux',
      arch: 'x64',
      fetchImpl: async () => {
        throw 'plain string failure';
      },
    }),
    (e) => e.code === 'download_failed' && /plain string failure/.test(e.message),
  );
  // tar that errors with a non-Error, and a spawner that throws a non-Error.
  const tgzBase = {
    platform: 'darwin',
    arch: 'arm64',
    fetchImpl: okFetch(FIXTURE),
    checksums: { 'cloudflared-darwin-arm64.tgz': sha256(FIXTURE) },
  };
  await assert.rejects(
    ensureBinary({
      ...tgzBase,
      spawnImpl: () => {
        const kid = new FakeChild();
        setTimeout(() => kid.emit('error', 'tar said no'), 0);
        return kid;
      },
    }),
    (e) => e.code === 'extract_failed' && /tar said no/.test(e.message),
  );
  await assert.rejects(
    ensureBinary({
      ...tgzBase,
      spawnImpl: () => {
        throw 'no tar';
      },
    }),
    (e) => e.code === 'extract_failed' && /no tar/.test(e.message),
  );
  // A tunnel whose spawnImpl or child error carries a non-Error, and a second error event that
  // the terminal-state guard must ignore. The binary is pre-installed first so start() reaches
  // the spawner instead of the download leg.
  fs.mkdirSync(path.dirname(binaryPath()), { recursive: true });
  fs.writeFileSync(binaryPath(), 'fake binary');
  fs.writeFileSync(`${binaryPath()}.version`, `${TUNNEL_VERSION}\n`);
  const boom = createTunnel({
    spawnImpl: () => {
      throw 'spawn said no';
    },
    restartDelay: 5,
  });
  await boom.start();
  assert.match(boom.status().detail, /spawn said no/);
  const sp = spawner();
  const t = createTunnel({ spawnImpl: sp.impl, restartDelay: 5 });
  await t.start();
  sp.kids[0].emit('error', 'child said no');
  assert.match(t.status().detail, /child said no/);
  sp.kids[0].emit('error', 'second error is ignored');
  assert.match(t.status().detail, /child said no/, 'the error state is terminal');
  t.stop();
  // ensureBinary failing after a stop: the machine stays off, the error is dropped.
  useDataDir('defensive2');
  let release;
  const gate = new Promise((r) => (release = r));
  const sp2 = spawner();
  const t2 = createTunnel({
    spawnImpl: sp2.impl,
    restartDelay: 5,
    ensureOpts: {
      fetchImpl: async () => {
        await gate;
        return { ok: false, status: 500 };
      },
    },
  });
  const pending = t2.start();
  await sleep(5);
  t2.stop();
  release();
  await pending;
  assert.equal(t2.status().state, 'off', 'a failure after stop does not resurrect the error');
  assert.equal(sp2.calls.length, 0);
}

// ---------- the DNS gate: 'ready' waits for the record to exist, and fails open ----------
/** Pre-installs a fake binary so start() takes the cached path in a fresh data dir. */
const preinstallFakeBinary = () => {
  fs.mkdirSync(path.dirname(binaryPath()), { recursive: true });
  fs.writeFileSync(binaryPath(), 'fake binary');
  fs.writeFileSync(`${binaryPath()}.version`, `${TUNNEL_VERSION}\n`);
};
{
  // A quick-tunnel hostname needs seconds of DNS publication after the edge says ready, and
  // resolvers negatively cache the NXDOMAIN seen meanwhile — so 'ready' (and with it the QR)
  // waits for a fresh authoritative answer. Two NXDOMAIN polls, then Status 0: ready.
  useDataDir('dns-publish');
  preinstallFakeBinary();
  let polls = 0;
  const sp = spawner();
  const t = createTunnel({
    spawnImpl: sp.impl,
    restartDelay: 5,
    dnsPollMs: 5,
    dohFetch: async () => {
      polls += 1;
      const published = polls >= 3;
      return {
        json: async () => ({
          Status: published ? 0 : 3,
          Answer: published ? [{ data: '104.16.0.1' }] : [],
        }),
      };
    },
  });
  await t.start();
  sp.kids[0].say(`INF |\t${URL1}\t|\n`);
  assert.equal(t.status().state, 'starting', 'NXDOMAIN polls keep the QR unpublished');
  assert.equal(t.status().url, null);
  await sleep(60);
  assert.equal(t.status().state, 'ready');
  assert.equal(t.status().url, URL1);
  assert.ok(polls >= 3, 'the gate polled until the record existed');
  t.stop();
}
{
  // Fail-open, same tick: the default dohFetch is the offline tripwire, which throws
  // synchronously — an unreachable resolver must never hold the QR hostage.
  useDataDir('dns-failopen');
  preinstallFakeBinary();
  const sp = spawner();
  const t = createTunnel({ spawnImpl: sp.impl, restartDelay: 5 });
  await t.start();
  sp.kids[0].say(`INF |\t${URL1}\t|\n`);
  assert.equal(t.status().state, 'ready', 'the synchronous throw fails open at once');
  assert.equal(t.status().url, URL1);
  t.stop();
}
{
  // The window expires without a published record: fail open to 'ready', URL intact.
  useDataDir('dns-window');
  preinstallFakeBinary();
  const sp = spawner();
  const t = createTunnel({
    spawnImpl: sp.impl,
    restartDelay: 5,
    dnsPollMs: 5,
    dnsWaitMs: 30,
    dohFetch: async () => ({ json: async () => ({ Status: 3, Answer: [] }) }),
  });
  await t.start();
  sp.kids[0].say(`INF |\t${URL1}\t|\n`);
  assert.equal(t.status().state, 'starting');
  await sleep(80);
  assert.equal(t.status().state, 'ready', 'the wait window expires into ready');
  assert.equal(t.status().url, URL1);
  t.stop();
}
{
  // A stop during the wait is final: the gated dohFetch resolves after stop() and must not
  // resurrect the machine.
  useDataDir('dns-stop');
  preinstallFakeBinary();
  let release;
  const gate = new Promise((r) => (release = r));
  const sp = spawner();
  const t = createTunnel({
    spawnImpl: sp.impl,
    restartDelay: 5,
    dnsPollMs: 5,
    dohFetch: async () => {
      await gate;
      return { json: async () => ({ Status: 0, Answer: [{ data: '104.16.0.1' }] }) };
    },
  });
  await t.start();
  sp.kids[0].say(`INF |\t${URL1}\t|\n`);
  await sleep(5); // the wait is suspended inside the gated dohFetch
  t.stop();
  release();
  await sleep(20);
  assert.equal(t.status().state, 'off', 'a stop during the DNS wait is final');
}
{
  // A restart mid-wait: the epoch guard silences the stale wait; the restarted child runs its
  // own wait, and neither URL is handed out before its record exists.
  useDataDir('dns-restart');
  preinstallFakeBinary();
  const sp = spawner();
  const t = createTunnel({
    spawnImpl: sp.impl,
    restartDelay: 5,
    dnsPollMs: 5,
    dnsWaitMs: 2000,
    dohFetch: async () => ({ json: async () => ({ Status: 3, Answer: [] }) }),
  });
  await t.start();
  sp.kids[0].say(`INF |\t${URL1}\t|\n`);
  await sleep(15); // the first wait is polling; nothing published
  sp.kids[0].die(1); // a pre-ready crash restarts even mid-wait
  assert.equal(t.status().state, 'starting');
  assert.match(t.status().detail, /restarting once/);
  await sleep(25);
  sp.kids[1].say(`INF |\t${URL2}\t|\n`);
  await sleep(15);
  assert.equal(t.status().url, null, 'the stale wait never readies; the new one is still polling');
  assert.equal(t.status().state, 'starting');
  t.stop();
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('tunnel tests: passed');

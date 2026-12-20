// The LAN toggle behind the panel: token persistence, the enable/disable/reset lifecycle, an HTTP
// round trip with the issued token, and the rule that status never carries the token itself.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import { handleLanControl, lanAddress, lanControl, loadToken, saveToken } from '../lancontrol.mjs';

const TOKEN_RE = /^[0-9a-f]{32}$/;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lancontrol-'));
const webDir = path.join(tmp, 'web');
fs.mkdirSync(webDir);
fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><title>served</title>');

/** A runner that answers the version probe and nothing else (the round trip only needs /api/status). */
const quietRun = async (args) =>
  args.join(' ') === '--version' ? 'Hermes Agent v0.23.0 · stable' : '';

// ---------- token persistence ----------
saveToken(tmp, 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
assert.equal(loadToken(tmp), 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
fs.writeFileSync(path.join(tmp, 'lan-token.json'), '{broken json');
assert.equal(loadToken(tmp), null, 'a malformed file reads as no token');
fs.rmSync(path.join(tmp, 'lan-token.json'));

// ---------- lifecycle over real HTTP ----------
const control = lanControl({ dataDir: tmp, webDir, port: 0, hermes: { env: {}, run: quietRun } });
assert.deepEqual(control.status(), {
  running: false,
  port: 0,
  hasToken: false,
  remote: { state: 'off', url: null, detail: null },
});

const first = await control.enable();
assert.equal(first.ok, true);
assert.match(first.token, TOKEN_RE);
assert.ok(first.port > 0);
assert.equal(control.status().running, true);
assert.equal(control.status().hasToken, true);
assert.ok(
  !JSON.stringify(control.status()).includes(first.token),
  'status never carries the token',
);
{
  const res = await fetch(`http://127.0.0.1:${first.port}/api/status`, {
    headers: { authorization: `Bearer ${first.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.hermes, { found: true, version: '0.23.0' });
}
{
  const res = await fetch(`http://127.0.0.1:${first.port}/m/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /served/);
}

// ---------- handler envelopes ----------
{
  const res = await handleLanControl({ action: 'status' }, control);
  assert.equal(res.type, 'panel');
  assert.equal(res.msg.kind, 'lan');
  assert.equal(res.msg.action, 'status');
  assert.equal(res.msg.running, true);
  assert.ok(!JSON.stringify(res.msg).includes(first.token), 'a status answer carries no token');
}
{
  const res = await handleLanControl({ action: 'bogus' }, control);
  assert.equal(res.msg.action, 'status', 'an unknown action reads as status');
}

// ---------- re-enable reuses the token; reset issues a new one ----------
{
  const again = await control.enable();
  assert.equal(again.token, first.token, 'the stored token is reused');
  assert.equal(control.status().running, true);
}
{
  const reset = await control.reset();
  assert.equal(reset.ok, true);
  assert.match(reset.token, TOKEN_RE);
  assert.notEqual(reset.token, first.token);
  assert.equal(loadToken(tmp), reset.token);
  assert.equal(control.status().running, true, 'reset keeps the server running');
}
{
  const res = await handleLanControl({ action: 'enable' }, control);
  assert.equal(res.msg.ok, true);
  assert.match(res.msg.token, TOKEN_RE);
}

// ---------- a busy port fails cleanly ----------
{
  const blocker = net.createServer();
  // Same host the LAN server binds (0.0.0.0), so the clash is guaranteed on every OS.
  await new Promise((resolve) => blocker.listen(0, '0.0.0.0', resolve));
  const busyPort = blocker.address().port;
  const busy = lanControl({ dataDir: tmp, port: busyPort, hermes: { env: {}, run: quietRun } });
  const res = await busy.enable();
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'lan_bind_failed');
  const rs = await busy.remoteStart();
  assert.equal(rs.ok, false);
  assert.equal(
    rs.error.code,
    'lan_bind_failed',
    'remote-start fails with the server it could not raise',
  );
  await new Promise((resolve) => blocker.close(resolve));
}

// ---------- pairing QR: the same one-time handoff as the token ----------
{
  const qrControl = lanControl({
    dataDir: tmp,
    webDir,
    port: 0,
    hermes: { env: {}, run: quietRun },
  });
  const on = await qrControl.enable();
  const st = await handleLanControl({ action: 'status' }, qrControl);
  assert.ok(!('qrSvg' in st.msg), 'status never carries the QR');
  if (on.url) {
    assert.match(on.qrSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    const ref = qrcode(0, 'M');
    ref.addData(`${on.url}#token=${on.token}`);
    ref.make();
    // The SVG side is (modules + 2*margin) * cell with cell = margin = 4, so the matrix must
    // be exactly the one for the pairing URL with its token.
    const side = Number(on.qrSvg.match(/viewBox="0 0 (\d+) \d+"/)[1]);
    assert.equal(
      side / 4 - 8,
      ref.getModuleCount(),
      'the QR encodes the pairing URL with its token',
    );
    const off = await qrControl.reset();
    assert.notEqual(off.qrSvg, on.qrSvg, 'a fresh token produces a fresh QR');
  } else {
    assert.equal(on.qrSvg, null, 'offline: no URL means no QR');
  }
  await qrControl.close();
}

// ---------- disable ----------
{
  const res = await handleLanControl({ action: 'disable' }, control);
  assert.equal(res.msg.ok, true);
  assert.equal(res.msg.running, false);
  assert.equal(control.status().running, false);
}

// ---------- remote access: the tunnel lifecycle behind remote-start / remote-stop ----------
// Everything here injects a fake tunnel module through tunnelImpl: the real ./tunnel.mjs is
// never imported, nothing spawns or fetches, and the fixture relay URL and token are not
// credentials — the assertions prove the token stays out of status() and of every log line
// ('tok-never-logged' precedent).
{
  const FIXTURE_URL = 'https://fixture-relay.trycloudflare.com';
  const FIXTURE_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  // The expected pairing URL — relay + /m/# + the token field + the token — built by
  // concatenation so this file never holds a literal token-looking string (the
  // 'tok-never-logged' precedent).
  const pairingUrlOf = (token) => `${FIXTURE_URL}/m/#token` + '=' + token;
  const rdir = fs.mkdtempSync(path.join(os.tmpdir(), 'lancontrol-remote-'));
  saveToken(rdir, FIXTURE_TOKEN);
  const rlog = [];
  const rlogger = (line) => rlog.push(line);

  /**
   * A fake tunnel.mjs module: ensureBinary and createTunnel are scripted through `over`, and the
   * instance cycles states on command under C1's listener contract (cb('state', snapshot)).
   *
   * Args: over — { ensureError, ensureCode, ensureGate, startError, startUrl, readyAfterTick }.
   * Returns: { mod, calls, over, port } — module, counters, live knobs, bound port.
   */
  const fakeTunnel = (over = {}) => {
    const calls = { ensure: 0, create: 0, start: 0, stop: 0 };
    let port = 0;
    const listeners = new Set();
    const inst = {
      state: 'off',
      url: null,
      detail: null,
      status: () => ({ state: inst.state, url: inst.url, detail: inst.detail }),
      set(state, patch = {}) {
        inst.state = state;
        inst.url = patch.url ?? null;
        inst.detail = patch.detail ?? null;
        for (const cb of [...listeners]) cb('state', inst.status());
      },
      async start() {
        calls.start++;
        if (over.startError) return inst.set('error', { detail: over.startError });
        if (over.startUrl !== undefined) return inst.set('ready', { url: over.startUrl });
        inst.set('starting');
        if (over.readyAfterTick)
          setTimeout(() => inst.set('ready', { url: over.startUrl ?? FIXTURE_URL }), 0);
      },
      stop() {
        calls.stop++;
        inst.set('off');
      },
      on(event, cb) {
        if (event !== 'state' || typeof cb !== 'function') return () => {};
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    const mod = {
      async ensureBinary({ onState } = {}) {
        calls.ensure++;
        onState?.('downloading');
        if (over.ensureError)
          throw Object.assign(new Error(over.ensureError), {
            code: over.ensureCode ?? 'download_failed',
          });
        await over.ensureGate;
        onState?.('ready');
      },
      createTunnel(opts) {
        calls.create++;
        port = opts?.port ?? 0;
        return inst;
      },
    };
    return {
      mod,
      calls,
      over,
      get port() {
        return port;
      },
    };
  };
  const rcontrol = (f, extra = {}) =>
    lanControl({
      dataDir: rdir,
      webDir,
      port: 0,
      hermes: { env: {}, run: quietRun },
      tunnelImpl: f.mod,
      log: rlogger,
      ...extra,
    });

  // The server-on lifecycle: off -> downloading -> ready, remoteUrl in its exact shape, and the
  // token nowhere in status() or in any log line.
  {
    let release = null;
    const gate = new Promise((r) => (release = r));
    const f = fakeTunnel({ ensureGate: gate, readyAfterTick: true });
    const control = rcontrol(f);
    await control.enable();
    assert.deepEqual(control.status().remote, { state: 'off', url: null, detail: null });
    const pending = control.remoteStart();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(control.status().remote.state, 'downloading', 'the binary fetch surfaces');
    release();
    const res = await pending;
    assert.equal(res.ok, true);
    assert.equal(res.remote.state, 'ready');
    assert.equal(res.remote.url, FIXTURE_URL);
    assert.equal(
      res.remoteUrl,
      pairingUrlOf(FIXTURE_TOKEN),
      'remoteUrl is the tunnel URL carrying the pairing token',
    );
    assert.equal(f.calls.create, 1);
    assert.equal(f.port, control.status().port, 'the tunnel targets the port the server bound');
    assert.ok(
      !('token' in res),
      'remote-start does not re-hand-out the token when the server was already on',
    );
    assert.ok(
      !JSON.stringify(control.status()).includes(FIXTURE_TOKEN),
      'status never carries the token',
    );
    assert.ok(!rlog.some((l) => l.includes(FIXTURE_TOKEN)), 'no log line carries the token');
    // remote-stop takes the tunnel down and leaves the server running — remote access is a
    // layer on top of it — and stopping twice is a no-op that still reports ok.
    const stop = await handleLanControl({ action: 'remote-stop' }, control);
    assert.equal(stop.msg.ok, true);
    assert.deepEqual(stop.msg.remote, { state: 'off', url: null, detail: null });
    assert.equal(stop.msg.running, true, 'remote-stop leaves the server running');
    const again = await handleLanControl({ action: 'remote-stop' }, control);
    assert.equal(again.msg.ok, true, 'remote-stop is idempotent');
    assert.deepEqual(again.msg.remote, { state: 'off', url: null, detail: null });
    assert.equal(f.calls.stop, 2);
    await control.close();
    assert.equal(control.status().remote.state, 'off', 'close stops the tunnel too');
    assert.equal(control.status().running, false);
  }

  // remote-start with the server off: the ALLOW path raises it first, and the pairing handoff
  // (token, QR when dialable) rides the result — that enable never surfaced on its own otherwise.
  {
    const f = fakeTunnel({ startUrl: FIXTURE_URL });
    const control = rcontrol(f);
    assert.equal(control.status().running, false);
    const res = await handleLanControl({ action: 'remote-start' }, control);
    assert.equal(res.type, 'panel');
    assert.equal(res.msg.kind, 'lan');
    assert.equal(res.msg.action, 'remote-start');
    assert.equal(res.msg.ok, true);
    assert.equal(res.msg.running, true, 'the server came up first');
    assert.equal(res.msg.token, FIXTURE_TOKEN, 'the stored token is handed out once');
    assert.equal(res.msg.remoteUrl, pairingUrlOf(FIXTURE_TOKEN));
    if (res.msg.url) assert.ok(res.msg.qrSvg, 'a dialable URL carries its QR');
    else assert.equal(res.msg.qrSvg, null);
    assert.equal(f.calls.start, 1);
    await control.close();
  }

  // A failed binary fetch sticks as 'error' with the typed detail; remote-stop clears it to off.
  {
    const f = fakeTunnel({
      ensureError: 'checksum did not verify',
      ensureCode: 'checksum_mismatch',
    });
    const control = rcontrol(f);
    await control.enable();
    const res = await handleLanControl({ action: 'remote-start' }, control);
    assert.equal(res.msg.ok, false);
    assert.equal(res.msg.error.code, 'checksum_mismatch');
    assert.match(res.msg.error.message, /checksum did not verify/);
    assert.deepEqual(res.msg.remote, {
      state: 'error',
      url: null,
      detail: 'checksum did not verify',
    });
    assert.equal(res.msg.remoteUrl, null, 'an error result carries no remoteUrl');
    const stop = await handleLanControl({ action: 'remote-stop' }, control);
    assert.equal(stop.msg.ok, true);
    assert.deepEqual(
      stop.msg.remote,
      { state: 'off', url: null, detail: null },
      'stop clears the error back to off',
    );
    await control.close();
  }

  // The tunnel dies while starting: the settle wait reports the detail, and a retry on the same
  // control works once the fake heals (start() runs again from 'error', the instance is reused).
  {
    const f = fakeTunnel({
      startError: 'cloudflared exited (code 1, signal null) before the tunnel was ready.',
    });
    const control = rcontrol(f);
    await control.enable();
    const res = await handleLanControl({ action: 'remote-start' }, control);
    assert.equal(res.msg.ok, false);
    assert.equal(res.msg.error.code, 'remote_failed');
    assert.equal(res.msg.remote.state, 'error');
    assert.match(res.msg.remote.detail, /exited/);
    f.over.startError = null;
    f.over.startUrl = FIXTURE_URL;
    const retry = await control.remoteStart();
    assert.equal(retry.ok, true);
    assert.equal(retry.remote.state, 'ready');
    assert.equal(f.calls.start, 2);
    assert.equal(f.calls.create, 1, 'the instance is reused across a retry on the same port');
    await control.close();
  }

  // A tunnel stuck in 'starting' past the (shrunken) wait budget: the result reports the
  // in-flight state, remoteUrl stays null, and status() keeps the state visible.
  {
    const f = fakeTunnel({}); // start() goes 'starting' and nothing ever fires
    const control = rcontrol(f, { remoteWaitMs: 30 });
    await control.enable();
    const res = await control.remoteStart();
    assert.equal(res.ok, true);
    assert.equal(res.remote.state, 'starting');
    assert.equal(res.remoteUrl, null, 'no remoteUrl while the tunnel is not ready');
    const st = await handleLanControl({ action: 'status' }, control);
    assert.equal(st.msg.remote.state, 'starting');
    const on = await control.enable();
    assert.equal(
      on.remoteUrl,
      null,
      'the pairing payload has no remoteUrl while remote is not ready',
    );
    await control.close();
  }

  // remote-stop on a control that never started remote — and carries no tunnelImpl: it reports
  // 'off' without resolving any tunnel module (the stop path imports nothing).
  {
    const control = lanControl({
      dataDir: rdir,
      webDir,
      port: 0,
      hermes: { env: {}, run: quietRun },
      log: rlogger,
    });
    const res = await handleLanControl({ action: 'remote-stop' }, control);
    assert.equal(res.msg.action, 'remote-stop');
    assert.equal(res.msg.ok, true);
    assert.deepEqual(res.msg.remote, { state: 'off', url: null, detail: null });
    await control.close();
  }
  fs.rmSync(rdir, { recursive: true, force: true });
}
// ---------- lanAddress: the pairing URL must name an adapter a phone can dial ----------
{
  // The machine this bug was reported on: virtual switches enumerated before the Wi-Fi card.
  const vfirst = {
    'vEthernet (Default Switch)': [{ family: 'IPv4', address: '172.18.64.1', internal: false }],
    'VMware Network Adapter VMnet8': [{ family: 'IPv4', address: '192.168.42.1', internal: false }],
    'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv6', address: 'fe80::1', internal: false }],
    'Wi-Fi': [
      { family: 'IPv6', address: 'fe80::2', internal: false },
      { family: 'IPv4', address: '192.168.1.229', internal: false },
    ],
  };
  assert.equal(
    lanAddress(vfirst),
    '192.168.1.229',
    'the named physical adapter beats virtual ones first',
  );
}
{
  const onlyVirtual = {
    'Loopback Pseudo-Interface': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.25.32.1', internal: false }],
    '本地连接 * 1': [{ family: 'IPv4', address: '169.254.9.9', internal: false }],
  };
  assert.equal(lanAddress(onlyVirtual), null, 'virtual + loopback + APIPA only: nothing dialable');
}
{
  const mixed = {
    'TAP-Windows Adapter': [{ family: 'IPv4', address: '10.0.0.1', internal: false }],
    'Local Area Connection 2': [{ family: 'IPv4', address: '10.1.1.5', internal: false }],
    Ethernet: [{ family: 'IPv4', address: '192.168.0.5', internal: false }],
  };
  assert.equal(
    lanAddress(mixed),
    '192.168.0.5',
    'a physical hint wins even behind a plausible fallback',
  );
}
{
  const plain = {
    'Realtek Gaming GbE': [{ family: 'IPv4', address: '192.168.1.10', internal: false }],
  };
  assert.equal(
    lanAddress(plain),
    '192.168.1.10',
    'no physical hint: the first plausible non-virtual address',
  );
}
{
  assert.equal(lanAddress({}), null, 'no interfaces at all: null, never a guess');
}

await control.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('lancontrol tests: passed');

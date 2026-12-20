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
assert.deepEqual(control.status(), { running: false, port: 0, hasToken: false });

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

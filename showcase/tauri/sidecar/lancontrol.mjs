// lancontrol.mjs — the desktop side of "Allow phone connection": it starts and stops the LAN server,
// persists the pairing token in the data dir (atomic write, the store.mjs pattern), and reports status
// without ever putting the token into a log line or a status payload. The token is handed out exactly
// once, in the enable()/reset() result, so the user can pair their phone; after that only a reset shows
// it again. That result also carries a scannable QR of the pairing URL (the same one-time handoff).
// Remote access layers a Cloudflare quick tunnel on top (tunnel.mjs — lazy-imported inside the
// remote-start path, never at boot): status() mirrors its lifecycle, and the pairing payloads gain
// remoteUrl while the tunnel is ready. Tests in test/lancontrol.test.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import { generateToken, startLanServer } from './lan.mjs';

const TOKEN_FILE = 'lan-token.json';
const TOKEN_RE = /^[0-9a-f]{32}$/;
const DEFAULT_PORT = 8742;
// How long remote-start waits for a tunnel to leave its in-flight states before reporting the
// in-flight state anyway (quick tunnels normally print their URL within a couple of seconds;
// the budget only caps the pathological case — the state stays visible through status()).
const REMOTE_START_WAIT_MS = 20_000;
/** The lan_control wire actions; anything else reads as 'status'. */
const LAN_ACTIONS = ['status', 'enable', 'disable', 'reset', 'remote-start', 'remote-stop'];
/** The dashed wire action names map onto the camelCase lanControl methods. */
const LAN_METHODS = { 'remote-start': 'remoteStart', 'remote-stop': 'remoteStop' };

/** The saved pairing token, or null when there is none or the file is malformed. */
export function loadToken(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, TOKEN_FILE), 'utf8'));
    return TOKEN_RE.test(raw.token ?? '') ? raw.token : null;
  } catch {
    return null;
  }
}

/** Saves the pairing token atomically (temp file + rename), creating the data dir when needed. */
export function saveToken(dataDir, token) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, TOKEN_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ token }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * Adapter-name patterns that are never the LAN address a phone should dial: virtual switches
 * (WSL/Hyper-V "vEthernet", VMware, VirtualBox), tunnels and VPN overlays (utun, TAP,
 * ZeroTier, Tailscale), container bridges and the loopback pseudo-interface.
 */
const VIRTUAL_IF =
  /^(vEthernet|VMware|VirtualBox|Virtual\s*Host|Hyper-V|Loopback|TAP|ZeroTier|Tailscale|utun|WAN\s*Miniport|docker|br-|virbr|veth|lxc)/i;
/** Adapter names that identify a physical LAN card (Wi-Fi or wired), Windows, macOS or Linux style. */
const PHYSICAL_IF =
  /(Wi-?Fi|Wireless|Ethernet|以太网|區域網路|区域网络|^(eth|wlan|wlp|enp|ens|eno)\d?)/i;

/**
 * The IPv4 a phone on the same network can actually dial, for the "open on your phone" URL.
 * A named physical adapter (Wi-Fi/Ethernet) wins at once; otherwise the first plausible
 * non-virtual, non-link-local address is kept. A machine with only virtual adapters has no
 * dialable address and yields null — a wrong-but-confident IP strands the phone on
 * "Connecting…" forever (it happened with Hyper-V/VMware adapters enumerated first).
 *
 * Args: ifaces — an os.networkInterfaces()-shaped object; injectable for tests.
 * Returns: the chosen IPv4 address, or null when nothing is dialable.
 */
export function lanAddress(ifaces = os.networkInterfaces()) {
  let fallback = null;
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue; // APIPA: offline, not dialable
      if (VIRTUAL_IF.test(name)) continue;
      if (PHYSICAL_IF.test(name)) return a.address;
      fallback ??= a.address;
    }
  }
  return fallback;
}

/**
 * Renders a pairing URL as an SVG QR code the phone's camera can scan instead of typing the token.
 *
 * Args: url — the full pairing URL including its #token= fragment; null or empty encodes nothing.
 * Returns: a self-contained SVG string, or null when there is no URL to encode.
 */
function pairingQr(url) {
  if (!url) return null;
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const count = qr.getModuleCount(),
    cell = 4,
    margin = 4,
    size = (count + margin * 2) * cell;
  let d = '';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c))
        d += `M${(c + margin) * cell} ${(r + margin) * cell}h${cell}v${cell}h-${cell}z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${d}" fill="#111111"/></svg>`;
}

/**
 * Waits for a tunnel to leave its in-flight 'starting' state, bounded by a timeout, so
 * remote-start reports the settled lifecycle — and a ready remoteUrl — instead of a half-open
 * tunnel. The budget only caps the pathological case: quick tunnels normally print their URL
 * within a couple of seconds, and the state stays visible through status() either way.
 *
 * Args: tunnel — a C1 instance; ms — the wait budget.
 * Returns: the settled { state, url, detail } snapshot (the in-flight one when the budget runs out).
 */
const settleTunnel = (tunnel, ms) =>
  new Promise((resolve) => {
    const now = tunnel.status();
    if (now.state !== 'starting') return resolve(now);
    let timer = null;
    let off = () => {};
    const finish = (snap) => {
      clearTimeout(timer);
      off();
      resolve(snap);
    };
    // C1 delivers ('state', snapshot) to every listener; anything else never settles the wait.
    off = tunnel.on('state', (event, snap) => {
      if (event === 'state' && snap?.state && snap.state !== 'starting') finish(snap);
    });
    timer = setTimeout(() => finish(tunnel.status()), ms);
  });

/** Wraps a LAN control result in the panel envelope Rust forwards to window.__panel. */
const lanMsg = (msg) => ({ type: 'panel', msg: { kind: 'lan', ...msg } });

/**
 * The LAN server lifecycle behind the panel toggle.
 *
 * Args:
 *   opts.dataDir: where the pairing token is stored (required for enable/reset).
 *   opts.webDir: folder served at /m. opts.hermes/opts.version: forwarded to startLanServer.
 *   opts.phoneExec: the shared phone-exec job queue forwarded to startLanServer (the sidekick
 *   passes the same instance it gives the pane's protocol views; a fresh queue when omitted).
 *   opts.lanPromptHub/opts.getGateway: forwarded to startLanServer as-is (mobile parity, gap 2
 *   + D1) — the prompt hub the gateway forwarders feed, and a getter for the live gateway
 *   instance. Pure pass-through: nothing here reads or logs them, and the token/QR lifecycle
 *   is untouched.
 *   opts.port: preferred port (default 8742). opts.log: line logger (never receives the token).
 *   opts.tunnelImpl: a fake tunnel module ({ ensureBinary, createTunnel }) for offline tests —
 *   the same seam pattern as the runner/log injections; the real ./tunnel.mjs is lazy-imported
 *   inside remote-start only, so this module neither needs nor loads it at boot.
 *   opts.remoteWaitMs: how long remote-start waits for a tunnel to settle (default
 *   REMOTE_START_WAIT_MS; tests shrink it — the same seam pattern as tunnel.mjs's restartDelay).
 *
 * Returns: { status, enable, disable, reset, remoteStart, remoteStop, close }.
 */
export function lanControl(opts = {}) {
  const {
    dataDir,
    webDir = null,
    hermes = {},
    version = null,
    phoneExec = null,
    lanConfig = null,
    lanPromptHub = null,
    getGateway = null,
    port = DEFAULT_PORT,
    log = () => {},
    tunnelImpl = null,
    remoteWaitMs = REMOTE_START_WAIT_MS,
  } = opts;
  let server = null;
  let boundPort = 0;
  // Remote-access state: the C1 tunnel instance once one has been created, the port it was
  // bound to, the lazy module reference (real ./tunnel.mjs or the injected tunnelImpl), and an
  // overlay for the phases no instance reports ('downloading' during the binary fetch,
  // 'error' when the fetch fails).
  let tunnel = null;
  let tunnelPort = 0;
  let tunnelMod = null;
  let remoteOverlay = null;

  /** Whether the server runs, on which port, whether a token is stored, and the remote lifecycle — never the token itself. */
  const status = () => ({
    running: !!server,
    port: boundPort,
    hasToken: !!loadToken(dataDir),
    remote: remoteStatus(),
  });

  /**
   * The remote-access lifecycle for status(): the overlay first (it wins while a download is in
   * flight or has failed — an older tunnel instance must not mask those phases), then the
   * tunnel instance's own C1 snapshot, then 'off' when remote access was never started.
   *
   * Args: none — reads closure state only.
   * Returns: { state, url, detail } with state in 'off'|'downloading'|'starting'|'ready'|'error'.
   */
  const remoteStatus = () => {
    if (remoteOverlay) return { ...remoteOverlay };
    if (tunnel) return { ...tunnel.status() };
    return { state: 'off', url: null, detail: null };
  };

  /**
   * The pairing payload's remoteUrl: `<tunnel url>/m/#token=<token>` while the tunnel is ready,
   * null in every other state. The token is only ever interpolated here — into action results
   * that already hand it out once — never into status(), a log line, or the QR itself.
   *
   * Args: token — the stored pairing token (may be null when none exists).
   * Returns: the remote pairing URL string, or null when remote is not ready.
   */
  const remoteUrlFor = (token) => {
    const remote = remoteStatus();
    return remote.state === 'ready' && remote.url && token
      ? `${remote.url}/m/#token=${token}`
      : null;
  };

  /** Stops the server if it runs; resolves either way. */
  const disable = async () => {
    if (!server) return { ok: true, ...status() };
    const lan = server;
    server = null;
    boundPort = 0;
    await lan.close();
    return { ok: true, ...status() };
  };

  /** Starts the server on all interfaces with the stored or a fresh token; returns the token and a pairing QR once. */
  const enable = async () => {
    await disable();
    if (!dataDir)
      return { ok: false, error: { code: 'lan_failed', message: 'No data dir for the token.' } };
    let token = loadToken(dataDir);
    if (!token) {
      token = generateToken();
      saveToken(dataDir, token);
    }
    const lan = startLanServer({
      host: '0.0.0.0',
      port,
      token,
      webDir,
      hermes,
      version,
      phoneExec,
      lanConfig,
      lanPromptHub,
      getGateway,
      log,
    });
    try {
      await lan.ready;
    } catch (error) {
      log(`lan: could not bind: ${error.message}`);
      await lan.close().catch(() => {});
      return {
        ok: false,
        error: { code: 'lan_bind_failed', message: `Could not bind port ${port}.` },
      };
    }
    server = lan;
    boundPort = lan.address().port;
    const addr = lanAddress();
    const url = addr ? `http://${addr}:${boundPort}/m/` : null;
    log(`lan: serving on port ${boundPort}`);
    return {
      ok: true,
      token,
      port: boundPort,
      url,
      qrSvg: pairingQr(url ? `${url}#token=${token}` : null),
      remoteUrl: remoteUrlFor(token),
      ...status(),
    };
  };

  /** Issues a fresh token (and restarts the server with it when running). */
  const reset = async () => {
    if (!dataDir)
      return { ok: false, error: { code: 'lan_failed', message: 'No data dir for the token.' } };
    const token = generateToken();
    saveToken(dataDir, token);
    if (!server) return { ok: true, token, remoteUrl: remoteUrlFor(token), ...status() };
    return { ...(await enable()), token };
  };

  /**
   * Brings remote access up: the LAN server first (the same code path as the ALLOW button when
   * it is off — a tunnel to nothing pairs nobody), then the cloudflared binary (surfaced as
   * 'downloading'; a failed fetch sticks as 'error' with the typed detail), then the tunnel,
   * waited out to its settled state so the result can carry remoteUrl. The tunnel module is
   * lazy-imported here and only here — or replaced wholesale by the injected tunnelImpl — so
   * nothing remote loads at boot and offline tests never touch the real module.
   *
   * Args: none — reads opts and closure state only.
   * Returns: { ok, remoteUrl, ...status() } plus the pairing handoff (token/url/qrSvg) when this
   * call enabled the server; ok:false with the typed error when the server or the tunnel fails.
   */
  const remoteStart = async () => {
    let pairing = {};
    let token = loadToken(dataDir);
    if (!server) {
      const on = await enable();
      if (!on.ok) return on;
      token = on.token;
      pairing = { token: on.token, url: on.url, qrSvg: on.qrSvg };
    }
    const mod = tunnelImpl ?? (tunnelMod ??= await import('./tunnel.mjs'));
    remoteOverlay = null;
    try {
      await mod.ensureBinary({
        log,
        onState: (s) => {
          if (s === 'downloading')
            remoteOverlay = { state: 'downloading', url: null, detail: null };
        },
      });
    } catch (e) {
      const detail = e?.message ?? 'Could not set up the tunnel binary.';
      remoteOverlay = { state: 'error', url: null, detail };
      log(`remote: ${detail}`);
      return {
        ok: false,
        error: { code: e?.code ?? 'remote_failed', message: detail },
        ...pairing,
        remoteUrl: null,
        ...status(),
      };
    }
    remoteOverlay = null;
    const target = boundPort || port;
    if (!tunnel || tunnelPort !== target) {
      // The server moved ports: the old tunnel would forward to a dead endpoint.
      if (tunnel) tunnel.stop();
      tunnel = mod.createTunnel({ port: target, log });
      tunnelPort = target;
    }
    // C1's start is async and settles once the child is spawned (or the machine hit 'error');
    // only then is the state stable enough to wait out the rest of the lifecycle.
    await tunnel.start();
    const settled = await settleTunnel(tunnel, remoteWaitMs);
    if (settled.state === 'error') {
      const detail = settled.detail ?? 'The tunnel did not come up.';
      log(`remote: ${detail}`);
      return {
        ok: false,
        error: { code: 'remote_failed', message: detail },
        ...pairing,
        remoteUrl: null,
        ...status(),
      };
    }
    log(`remote: ${settled.state}${settled.url ? ` at ${settled.url}` : ''}`);
    return { ok: true, ...pairing, remoteUrl: remoteUrlFor(token), ...status() };
  };

  /**
   * Takes remote access back down: the tunnel stops (C1: stop is synchronous, idempotent and
   * never throws) and the LAN server is deliberately left running — remote access is a layer on
   * top of it. Stopping something that was never started is a no-op that still reports ok, and
   * the stop path resolves no tunnel module (it imports nothing).
   *
   * Args: none.
   * Returns: { ok: true, ...status() } with remote back at 'off'.
   */
  const remoteStop = async () => {
    remoteOverlay = null;
    if (tunnel) tunnel.stop();
    return { ok: true, ...status() };
  };

  /** Stops the tunnel and the server (sidekick shutdown and tests). */
  const close = async () => {
    // The stop is synchronous, so a sidekick exit race can never orphan the cloudflared child.
    if (tunnel) tunnel.stop();
    remoteOverlay = null;
    return disable();
  };

  return { status, enable, disable, reset, remoteStart, remoteStop, close };
}

/**
 * Handles one panel message of type lan_control.
 *
 * Args:
 *   msg: { action: 'status' | 'enable' | 'disable' | 'reset' | 'remote-start' | 'remote-stop' };
 *     an unknown action reads as 'status'.
 *   control: the lanControl() instance to act on.
 *
 * Returns: { type: 'panel', msg: { kind: 'lan', action, ... } }; the token and its QR appear only in
 * the pairing handoff (enable/reset, and remote-start when it enabled the server), never in a status payload.
 */
export async function handleLanControl(msg = {}, control) {
  const action = LAN_ACTIONS.includes(msg.action) ? msg.action : 'status';
  try {
    if (action === 'status') return lanMsg({ action, ...control.status() });
    const method = LAN_METHODS[action] ?? action;
    return lanMsg({ action, ...(await control[method]()) });
  } catch (error) {
    return lanMsg({
      action,
      ok: false,
      error: { code: 'lan_failed', message: error?.message ?? 'LAN control failed.' },
    });
  }
}

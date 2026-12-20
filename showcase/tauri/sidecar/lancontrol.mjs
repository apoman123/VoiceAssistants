// lancontrol.mjs — the desktop side of "Allow phone connection": it starts and stops the LAN server,
// persists the pairing token in the data dir (atomic write, the store.mjs pattern), and reports status
// without ever putting the token into a log line or a status payload. The token is handed out exactly
// once, in the enable()/reset() result, so the user can pair their phone; after that only a reset shows
// it again. That result also carries a scannable QR of the pairing URL (the same one-time handoff). Tests
// in test/lancontrol.test.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import { generateToken, startLanServer } from './lan.mjs';

const TOKEN_FILE = 'lan-token.json';
const TOKEN_RE = /^[0-9a-f]{32}$/;
const DEFAULT_PORT = 8742;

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
 *
 * Returns: { status, enable, disable, reset, close }.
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
  } = opts;
  let server = null;
  let boundPort = 0;

  /** Whether the server runs, on which port, and whether a token is stored — never the token itself. */
  const status = () => ({ running: !!server, port: boundPort, hasToken: !!loadToken(dataDir) });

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
      ...status(),
    };
  };

  /** Issues a fresh token (and restarts the server with it when running). */
  const reset = async () => {
    if (!dataDir)
      return { ok: false, error: { code: 'lan_failed', message: 'No data dir for the token.' } };
    const token = generateToken();
    saveToken(dataDir, token);
    if (!server) return { ok: true, token, ...status() };
    return { ...(await enable()), token };
  };

  /** Stops the server (sidekick shutdown and tests). */
  const close = () => disable();

  return { status, enable, disable, reset, close };
}

/**
 * Handles one panel message of type lan_control.
 *
 * Args:
 *   msg: { action: 'status' | 'enable' | 'disable' | 'reset' }; an unknown action reads as 'status'.
 *   control: the lanControl() instance to act on.
 *
 * Returns: { type: 'panel', msg: { kind: 'lan', action, ... } }; the token and its QR appear only in
 * an enable/reset result, never in a status payload.
 */
export async function handleLanControl(msg = {}, control) {
  const action = ['status', 'enable', 'disable', 'reset'].includes(msg.action)
    ? msg.action
    : 'status';
  try {
    if (action === 'status') return lanMsg({ action, ...control.status() });
    return lanMsg({ action, ...(await control[action]()) });
  } catch (error) {
    return lanMsg({
      action,
      ok: false,
      error: { code: 'lan_failed', message: error?.message ?? 'LAN control failed.' },
    });
  }
}

// tunnel.mjs — remote access through a Cloudflare quick tunnel: keeps the pinned cloudflared
// release installed under the data dir, runs it as a child process
// (`cloudflared tunnel --url http://localhost:<port> --no-autoupdate`), lifts the assigned
// https://<random>.trycloudflare.com URL off its stderr, holds 'starting' until the hostname's
// DNS record exists (quick-tunnel DNS lags the edge by seconds and resolvers negatively cache
// the NXDOMAIN seen meanwhile — a QR outrunning DNS strands the phone on a misleading timeout),
// and reports the whole lifecycle ('off' → 'downloading' → 'starting' → 'ready', or 'error'
// with a detail) to lancontrol.
// This module never sees or logs the pairing token — it only ever carries the public tunnel URL.
// Tests in test/tunnel.test.mjs (fully offline: the spawner and fetch are injected there, and
// globalThis.fetch is replaced with a tripwire so a stray network call fails loudly).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { dataPaths } from './datadir.mjs';

/** The pinned cloudflared release this module installs and runs. */
export const TUNNEL_VERSION = '2026.12.2';

/** The GitHub download base for the pinned release. */
const RELEASE_BASE = `https://github.com/cloudflare/cloudflared/releases/download/${TUNNEL_VERSION}`;

// SHA-256 pins for the five published assets. The release's checksums.txt asset 404s at this tag
// and the Checksums block in the release body is stale for the two darwin .tgz files, so these
// come from the GitHub release API's per-asset digests, taken on 2026-12-20 and verified by
// downloading every file and hashing it. test/tunnel.test.mjs re-checks the five strings against
// this source so a typo can never slip in.
const CHECKSUMS = {
  'cloudflared-windows-amd64.exe':
    '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264',
  'cloudflared-linux-amd64': '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2',
  'cloudflared-linux-arm64': '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947',
  'cloudflared-darwin-amd64.tgz':
    'f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97',
  'cloudflared-darwin-arm64.tgz':
    '9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3',
};

/** The release asset name per `platform/arch` pair, for the five published builds. */
const ASSET_BY_KEY = {
  'win32/x64': 'cloudflared-windows-amd64.exe',
  'linux/x64': 'cloudflared-linux-amd64',
  'linux/arm64': 'cloudflared-linux-arm64',
  'darwin/x64': 'cloudflared-darwin-amd64.tgz',
  'darwin/arm64': 'cloudflared-darwin-arm64.tgz',
};

/** The URL cloudflared prints on stderr once the quick tunnel is up (first match wins). */
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

/** Builds an Error tagged with a code callers can branch on (the voicemodel/store pattern). */
const fail = (code, message) => Object.assign(new Error(message), { code });

/** The folder the cloudflared binary lives in: <datadir>/bin (VOICEASSISTANTS_DATA_DIR moves it). */
const binDir = () => path.join(dataPaths().root, 'bin');

/** The binary path for one platform: <datadir>/bin/cloudflared, plus .exe on Windows. */
function binaryFor(platform) {
  return path.join(binDir(), platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}

/**
 * Maps a platform/arch pair to its cloudflared release asset name.
 *
 * Args: platform/arch — default to process.platform/process.arch; tests inject pairs.
 * Returns: the release asset file name for that pair.
 * Throws: an Error coded 'unsupported_platform' for pairs Cloudflare does not publish.
 */
export function platformAssetName(platform = process.platform, arch = process.arch) {
  const key = `${platform}/${arch}`;
  const asset = ASSET_BY_KEY[key];
  if (!asset)
    throw fail('unsupported_platform', `No cloudflared ${TUNNEL_VERSION} asset for ${key}.`);
  return asset;
}

/**
 * Where the cloudflared binary lives on this machine.
 *
 * Returns: the absolute path <datadir>/bin/cloudflared[.exe]; the data root comes from datadir.mjs,
 * so VOICEASSISTANTS_DATA_DIR moves it (tests never touch the real ~/VoiceAssistantsData).
 */
export function binaryPath() {
  return binaryFor(process.platform);
}

/** True when the cached binary is present, non-empty, and matches the version marker. */
function isCached(dest, marker) {
  try {
    return readFileSync(marker, 'utf8').trim() === TUNNEL_VERSION && statSync(dest).size > 0;
  } catch {
    return false;
  }
}

/**
 * Unpacks one downloaded .tgz with the system tar through the injectable spawner.
 *
 * Args: spawnImpl — spawner function (command, args, options); args — the tar arguments.
 * Returns: a promise that resolves once tar exits 0.
 * Throws: an Error coded 'extract_failed' when tar cannot start, errors, or exits non-zero.
 */
function runTar(spawnImpl, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl('tar', args, { stdio: 'ignore' });
    } catch (e) {
      reject(fail('extract_failed', `Could not start tar: ${e?.message ?? e}`));
      return;
    }
    child.on('error', (e) => reject(fail('extract_failed', `tar failed: ${e?.message ?? e}`)));
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(fail('extract_failed', `tar exited with code ${code}.`));
    });
  });
}

/**
 * Downloads, verifies and installs the pinned cloudflared binary; idempotent while the version
 * marker and a non-empty binary are both in place (then nothing is fetched).
 *
 * Args:
 *   fetchImpl: fetch-shaped function for the release download (default: global fetch).
 *   spawnImpl: spawner for the system tar used on macOS .tgz assets (default: node spawn).
 *   log: line logger. onState: (state) on the 'downloading' → 'ready' transitions.
 *   platform/arch: inject the asset selection (default: the real process values).
 *   checksums: per-asset SHA-256 overrides merged over the pinned map (tests only).
 *
 * Returns: the installed binary path.
 * Throws: Errors coded 'download_failed', 'checksum_mismatch' or 'extract_failed'.
 */
export async function ensureBinary({
  fetchImpl = fetch,
  spawnImpl = spawn,
  log = () => {},
  onState = () => {},
  platform = process.platform,
  arch = process.arch,
  checksums = {},
} = {}) {
  const asset = platformAssetName(platform, arch);
  const dest = binaryFor(platform);
  const marker = `${dest}.version`;
  if (isCached(dest, marker)) {
    log(`tunnel: cloudflared ${TUNNEL_VERSION} is already installed`);
    onState('ready');
    return dest;
  }
  onState('downloading');
  const dir = path.dirname(dest);
  const part = `${dest}.part`;
  const pinned = { ...CHECKSUMS, ...checksums }[asset];
  await fsp.mkdir(dir, { recursive: true });
  const hash = createHash('sha256');
  try {
    const res = await fetchImpl(`${RELEASE_BASE}/${asset}`);
    if (!res?.ok)
      throw fail('download_failed', `Download of ${asset} answered HTTP ${res?.status ?? '?'}.`);
    if (!res.body) throw fail('download_failed', `Download of ${asset} came back with no body.`);
    const fh = await fsp.open(part, 'w');
    try {
      for await (const chunk of res.body) {
        hash.update(chunk);
        await fh.write(chunk);
      }
    } finally {
      await fh.close();
    }
  } catch (e) {
    await fsp.rm(part, { force: true });
    throw e?.code === 'download_failed' ? e : fail('download_failed', e?.message ?? String(e));
  }
  if (hash.digest('hex') !== pinned) {
    await fsp.rm(part, { force: true });
    throw fail(
      'checksum_mismatch',
      `${asset} did not match its pinned SHA-256; refusing to install it.`,
    );
  }
  try {
    if (asset.endsWith('.tgz')) {
      // The macOS tarball holds one file, `cloudflared`; the system tar unpacks it into the bin folder.
      await runTar(spawnImpl, ['-xzf', part, '-C', dir]);
      await fsp.rm(part, { force: true });
      if (!existsSync(dest)) throw fail('extract_failed', `tar finished but ${dest} is not there.`);
    } else {
      await fsp.rename(part, dest);
    }
    await fsp.chmod(dest, 0o755); // matters on linux/macos; on Windows it only clears read-only
    await fsp.writeFile(marker, `${TUNNEL_VERSION}\n`);
  } catch (e) {
    await fsp.rm(part, { force: true });
    throw e?.code === 'extract_failed' ? e : fail('extract_failed', e?.message ?? String(e));
  }
  log(`tunnel: cloudflared ${TUNNEL_VERSION} installed at ${dest}`);
  onState('ready');
  return dest;
}

/**
 * The tunnel lifecycle behind the panel's remote toggle.
 *
 * Args:
 *   port: local port to tunnel (default 8742).
 *   spawnImpl: spawner for cloudflared (default: node spawn); tests inject a fake.
 *   log: line logger (never receives the pairing token — this module never sees it).
 *   onState: (state, detail) on every transition.
 *   restartDelay: ms to wait before the one pre-ready restart (default 2000; tests shrink it).
 *   ensureOpts: extra options merged into the internal ensureBinary call (test seam only; the
 *   spawner, log and onState wired here always win).
 *   dohFetch: fetch-shaped call to the authoritative DNS check (default: global fetch).
 *   dnsWaitMs/dnsPollMs: the DNS gate's window and cadence (defaults 60000/5000; tests shrink both).
 *
 * Returns: { start, stop, status, on }.
 */
export function createTunnel({
  port = 8742,
  spawnImpl = spawn,
  log = () => {},
  onState = () => {},
  restartDelay = 2000,
  ensureOpts = {},
  dohFetch = fetch,
  dnsWaitMs = 60_000,
  dnsPollMs = 5_000,
} = {}) {
  let state = 'off';
  let url = null;
  let detail = null;
  let child = null;
  let gen = 0; // bumped per start(): stale continuations (stopped or superseded) do nothing
  let stopping = false;
  let restarts = 0;
  let timer = null;
  let dnsTimer = null; // the DNS gate's polling sleep; stop() clears it like the restart timer
  let urlSeen = false; // one DNS wait per spawned child, reset by every spawn
  let urlEpoch = 0; // bumped per spawn: a restart silently abandons the previous wait
  let stderrBuf = '';
  const listeners = new Set();

  /** The current status snapshot: { state, url, detail } — url only while 'ready'. */
  const status = () => ({ state, url, detail });

  /** Tells every 'state' listener; a throwing listener can never break the machine. */
  const notify = () => {
    const snap = status();
    for (const cb of listeners) {
      try {
        cb('state', snap);
      } catch (e) {
        log(`tunnel: state listener failed: ${e?.message ?? e}`);
      }
    }
  };

  /** Moves the machine to a new state, resetting url/detail unless patched, then notifies. */
  const setStatus = (next, patch = {}) => {
    state = next;
    url = patch.url ?? null;
    detail = patch.detail ?? null;
    try {
      onState(state, detail);
    } catch (e) {
      log(`tunnel: onState failed: ${e?.message ?? e}`);
    }
    notify();
  };

  /**
   * Holds 'ready' until the tunnel hostname's DNS record exists, or the window expires.
   *
   * Quick-tunnel DNS lags the edge connection by seconds, and resolvers negatively cache the
   * NXDOMAIN seen meanwhile, so a QR handed out at edge-ready can strand the phone on a
   * misleading timeout. Polling a fresh authoritative resolver (DoH) keeps the QR honest. The
   * check fails open: an unreachable DoH goes 'ready' at once rather than holding it hostage.
   *
   * Args: foundUrl — the URL lifted off stderr. myGen/myEpoch — the generation and the URL epoch
   *   at discovery; a stop, a superseding start or a restart abandons this wait silently.
   * Returns: nothing; the machine reaches 'ready' on its own, or never.
   */
  const waitForDns = async (foundUrl, myGen, myEpoch) => {
    let host = null;
    try {
      host = new URL(foundUrl).hostname;
    } catch {
      host = null;
    }
    const deadline = Date.now() + dnsWaitMs;
    let published = false;
    while (host && Date.now() < deadline) {
      if (myGen !== gen || myEpoch !== urlEpoch || stopping) return;
      try {
        const res = await dohFetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, {
          headers: { accept: 'application/dns-json' },
        });
        const body = await res?.json?.();
        if (body?.Status === 0 && (body.Answer?.length ?? 0) > 0) {
          published = true;
          break;
        }
      } catch {
        break; // fail-open fast: never hold the QR hostage to an unreachable resolver
      }
      await new Promise((resolve) => {
        dnsTimer = setTimeout(resolve, dnsPollMs);
      });
    }
    if (myGen !== gen || myEpoch !== urlEpoch || stopping || state !== 'starting') return;
    log(`tunnel: ready at ${foundUrl}${published ? '' : ' (DNS not confirmed yet)'}`);
    setStatus('ready', { url: foundUrl });
  };

  /** Spawns cloudflared for this generation and wires its stderr, error and exit events. */
  const spawnChild = (myGen) => {
    stderrBuf = '';
    urlSeen = false;
    urlEpoch += 1;
    let ch;
    try {
      ch = spawnImpl(
        binaryPath(),
        ['tunnel', '--url', `http://localhost:${port}`, '--no-autoupdate'],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
    } catch (e) {
      setStatus('error', { detail: e?.message ?? String(e) });
      return;
    }
    child = ch;
    ch.stderr?.on('data', (chunk) => {
      // Only pre-ready output can carry the URL; old unmatched text is dropped past 64KB so a
      // long 'starting' phase cannot grow the buffer without bound.
      if (state !== 'starting' || myGen !== gen) return;
      stderrBuf = (stderrBuf + String(chunk)).slice(-65536);
      const m = URL_RE.exec(stderrBuf);
      if (m && !urlSeen) {
        // One wait per child: the DNS gate holds 'starting' until the record exists, so the
        // QR the panel renders at 'ready' is resolvable worldwide before anyone scans it.
        urlSeen = true;
        log(`tunnel: edge is up at ${m[0]}; waiting for its DNS to exist`);
        void waitForDns(m[0], myGen, urlEpoch);
      }
    });
    // A spawn failure (missing binary, no permission) is fatal, not restartable.
    ch.on('error', (e) => {
      if (stopping || myGen !== gen || state === 'off' || state === 'error') return;
      child = null;
      setStatus('error', { detail: e?.message ?? String(e) });
    });
    ch.on('exit', (code, signal) => {
      if (stopping || myGen !== gen || state === 'off' || state === 'error') return;
      child = null;
      const why = `cloudflared exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`;
      // Restart policy (the dispatch's C1 summary + the plan's T1 list; the plan's C1 comment
      // transposes the two clauses — reported): a pre-ready crash gets ONE restart with
      // backoff, because nothing was handed out yet so a fresh URL is safe; a post-ready crash
      // is an error right away, because the phone already carries the old URL in its QR.
      if (state === 'ready') {
        setStatus('error', { detail: `${why} after the tunnel was ready.` });
        return;
      }
      if (restarts >= 1) {
        setStatus('error', {
          detail: `${why} before the tunnel was ready, and the one restart did not help.`,
        });
        return;
      }
      restarts += 1;
      setStatus('starting', { detail: `${why} before the tunnel was ready; restarting once.` });
      timer = setTimeout(() => {
        timer = null;
        if (myGen === gen && !stopping && state === 'starting') spawnChild(myGen);
      }, restartDelay);
    });
  };

  return {
    /**
     * Brings the tunnel up: ensures the binary (surfacing 'downloading'), then spawns cloudflared
     * ('starting'). A no-op while downloading/starting/ready.
     *
     * Returns: a promise that settles once the child is spawned, the machine hit 'error' (the
     * typed ensureBinary failure becomes the detail), or the start was stopped — it never rejects.
     */
    start: async () => {
      if (state === 'starting' || state === 'ready' || state === 'downloading') return;
      const myGen = ++gen;
      stopping = false;
      restarts = 0;
      try {
        await ensureBinary({
          ...ensureOpts,
          spawnImpl,
          log,
          onState: (s) => {
            if (s === 'downloading' && myGen === gen && !stopping) setStatus('downloading');
          },
        });
      } catch (e) {
        if (myGen !== gen || stopping) return;
        setStatus('error', { detail: e?.message ?? String(e) });
        return;
      }
      if (myGen !== gen || stopping) return;
      setStatus('starting');
      spawnChild(myGen);
    },
    /**
     * Kills the child (and any pending restart) and goes 'off'.
     *
     * Returns: nothing; idempotent, and never throws even when the child is already dead or a
     * listener misbehaves.
     */
    stop: () => {
      stopping = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (dnsTimer) {
        clearTimeout(dnsTimer);
        dnsTimer = null; // the suspended wait wakes never; its guards would hold anyway
      }
      const ch = child;
      child = null;
      try {
        ch?.kill();
      } catch {
        /* the child is already gone */
      }
      if (state !== 'off') setStatus('off');
    },
    status,
    /**
     * Subscribes to lifecycle events.
     *
     * Args: event — 'state' is the only event; cb — listener called (event, statusSnapshot) on
     *   every transition. Anything else subscribes to nothing.
     * Returns: a function that removes the listener.
     */
    on: (event, cb) => {
      if (event !== 'state' || typeof cb !== 'function') return () => {};
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

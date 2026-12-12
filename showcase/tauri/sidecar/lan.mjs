// lan.mjs — the desktop's LAN server: it serves the Hermes console API (hermes.mjs) and the mobile web UI
// (showcase/mobileweb, served at /m) to the phone app. Loopback-only by default; binding the LAN interface is an
// explicit choice that comes with a Bearer pairing token, and the token is never logged. No new dependencies:
// node:http plus the static files as they are. Tests in test/lan.test.mjs drive it with real HTTP on an
// ephemeral port and a fixture hermes runner.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  HermesCliError,
  cronRuns,
  cronStatus,
  exportSessionAnywhere,
  hermesPresence,
  listAllSessions,
  listCron,
  listProfiles,
  listSessions,
  profileInfo,
} from './hermes.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** A fresh pairing token: 32 hex characters, for the phone to present as a Bearer token. */
export const generateToken = () => crypto.randomBytes(16).toString('hex');

/** True when the request comes from this machine (loopback is exempt from the pairing token). */
export const isLoopbackRequest = (req) => {
  const addr = req.socket?.remoteAddress ?? '';
  return LOOPBACK.has(addr) || addr.startsWith('::ffff:127.');
};

/** Send one JSON body with a status; HEAD gets the headers only. */
const sendJson = (req, res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
};

/** The API error shape the mobile UI expects: { error: { code, message? } }. */
const sendError = (req, res, status, code, message) =>
  sendJson(req, res, status, { error: message ? { code, message } : { code } });

/**
 * Start the console server.
 *
 * Args:
 *   opts.port: listen port (0 picks one; address() reports the real one).
 *   opts.host: bind address; '127.0.0.1' by default, '0.0.0.0' once the user allows phone connections.
 *   opts.token: pairing token; when set, non-loopback requests must send it as a Bearer token.
 *   opts.webDir: folder served at /m (the mobile web UI); missing files 404.
 *   opts.hermes: { env, run, profile } forwarded to hermes.mjs (tests inject fixtures).
 *   opts.version: the app version reported by /api/status.
 *   opts.isLoopback: override for tests; defaults to the socket address check.
 *   opts.log: line logger (never receives the token).
 *
 * Returns: { server, ready, address, close } — ready resolves once listening started, close() ends the server.
 */
export function startLanServer(opts = {}) {
  const {
    port = 0,
    host = '127.0.0.1',
    token = null,
    webDir = null,
    hermes = {},
    version = null,
    isLoopback = isLoopbackRequest,
    log = () => {},
  } = opts;
  const webRoot = webDir ? path.resolve(webDir) : null;

  /** One API route result as JSON, with hermes failures normalised to 502. */
  const api = async (req, res, pathname, query) => {
    const hermesOpts = { ...hermes };
    try {
      if (pathname === '/api/status') {
        return sendJson(req, res, 200, {
          ok: true,
          version,
          hermes: await hermesPresence(hermesOpts),
        });
      }
      if (pathname === '/api/hermes/profiles') {
        return sendJson(req, res, 200, { profiles: await listProfiles(hermesOpts) });
      }
      const profileMatch = /^\/api\/hermes\/profiles\/([^/]+)$/.exec(pathname);
      if (profileMatch) {
        return sendJson(req, res, 200, { profile: await profileInfo(profileMatch[1], hermesOpts) });
      }
      if (pathname === '/api/hermes/sessions') {
        const limit = Number(query.get('limit')) || 20;
        const source = query.get('source') || undefined;
        const profile = query.get('profile') || undefined;
        // No profile filter: every profile's sessions merged newest-first — the phone's default.
        if (profile) {
          const sessOpts = { ...hermesOpts };
          sessOpts.profile = profile;
          return sendJson(req, res, 200, {
            sessions: await listSessions({ limit, source, ...sessOpts }),
          });
        }
        const all = await listAllSessions({ limit, source, ...hermesOpts });
        return sendJson(req, res, 200, { sessions: all.sessions, warnings: all.warnings });
      }
      const sessionMatch = /^\/api\/hermes\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        // ?profile= pins the store; without it the export searches every profile for the id.
        const detailOpts = { ...hermesOpts };
        const qProfile = query.get('profile');
        if (qProfile) detailOpts.profile = qProfile;
        const { session, messages } = await exportSessionAnywhere(sessionMatch[1], detailOpts);
        return sendJson(req, res, 200, { session, messages });
      }
      if (pathname === '/api/hermes/cron') {
        const all = query.get('all') !== '0';
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        return sendJson(req, res, 200, await listCron({ all, ...cronOpts }));
      }
      const cronMatch = /^\/api\/hermes\/cron\/([^/]+)$/.exec(pathname);
      if (cronMatch) {
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        const listing = await listCron(cronOpts);
        const job = listing.jobs.find((j) => j.id === cronMatch[1]) ?? null;
        const runs = job ? await cronRuns(job.id, cronOpts) : [];
        return sendJson(req, res, 200, { job, runs });
      }
      if (pathname === '/api/hermes/status') {
        const cronOpts = { ...hermesOpts };
        const profile = query.get('profile');
        if (profile) cronOpts.profile = profile;
        return sendJson(req, res, 200, await cronStatus(cronOpts));
      }
      return sendError(req, res, 404, 'not_found');
    } catch (error) {
      if (error instanceof HermesCliError) {
        log(`lan: hermes ${error.code}: ${error.message}`);
        return sendError(req, res, 502, error.code, error.message);
      }
      log(`lan: internal: ${error?.message ?? error}`);
      return sendError(req, res, 500, 'internal');
    }
  };

  /** A static file under webDir for a /m/... path; traversal attempts and misses 404. */
  const staticFile = (req, res, pathname) => {
    if (!webRoot) return sendError(req, res, 404, 'not_found');
    let rel;
    try {
      rel = decodeURIComponent(pathname === '/m' ? '/' : pathname.slice(2));
    } catch {
      return sendError(req, res, 400, 'bad_path');
    }
    if (rel.includes('\0')) return sendError(req, res, 400, 'bad_path');
    const file = path.resolve(
      webRoot,
      rel.replace(/^\/+/, '') === '' ? 'index.html' : rel.replace(/^\/+/, ''),
    );
    const root = webRoot.endsWith(path.sep) ? webRoot : webRoot + path.sep;
    if (file !== webRoot && !file.startsWith(root)) return sendError(req, res, 404, 'not_found');
    fs.readFile(file, (error, data) => {
      if (error) return sendError(req, res, 404, 'not_found');
      res.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-length': data.length,
        'cache-control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  };

  const server = http.createServer((req, res) => {
    let pathname;
    let query;
    try {
      const url = new URL(req.url ?? '/', 'http://lan.internal');
      pathname = url.pathname;
      query = url.searchParams;
    } catch {
      return sendError(req, res, 400, 'bad_path');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendError(req, res, 405, 'method_not_allowed');
    }
    if (pathname === '/') {
      res.writeHead(302, { location: '/m/' });
      return res.end();
    }
    if (pathname.startsWith('/api/')) {
      if (token && !isLoopback(req) && req.headers.authorization !== `Bearer ${token}`) {
        log('lan: rejected a request without the pairing token');
        return sendError(req, res, 401, 'unauthorized');
      }
      return api(req, res, pathname, query);
    }
    if (pathname === '/m' || pathname.startsWith('/m/')) return staticFile(req, res, pathname);
    return sendError(req, res, 404, 'not_found');
  });

  server.listen(port, host);
  server.on('error', (error) => log(`lan: server error: ${error.message}`));
  const ready = new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  ready.catch(() => {}); // an awaited ready still sees the error; an unawaited one never warns
  return {
    server,
    ready,
    /** The bound address (port is real once listening has started). */
    address: () => server.address(),
    /** Stop the server, drop keep-alive connections, and wait for it to finish. */
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

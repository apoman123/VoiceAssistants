// hermesconsole.mjs — maps the panel's Hermes console requests onto hermes.mjs calls and shapes the
// results as panel messages ({ type: 'panel', msg: { kind: 'hermes', ... } }) that Rust forwards to the
// webview verbatim. Pure mapping, no I/O of its own: callers inject { hermes } (env/run) and the
// phone-exec queue in tests; a CLI failure becomes a typed error state in the message, never a throw
// into the protocol loop.
import {
  HermesCliError,
  chatSend,
  cronRuns,
  cronStatus,
  exportSessionAnywhere,
  hermesPresence,
  listAllSessions,
  listCron,
  listProfiles,
  listSessions,
} from './hermes.mjs';
import { PhoneExecError } from './phoneexec.mjs';

const VIEWS = new Set([
  'status',
  'profiles',
  'sessions',
  'session',
  'cron',
  'cronJob',
  'chatSend',
  'execJobEnqueue',
  'execJobStatus',
]);
const ECHO_KEYS = ['profile', 'sessionId', 'jobId', 'limit'];

/** Wraps console data in the panel envelope; Rust evals msg straight into window.__panel. */
const panelMsg = (msg) => ({ type: 'panel', msg: { kind: 'hermes', ...msg } });

/** The request fields the panel needs echoed back to correlate a response with its request. */
const echoOf = (msg) =>
  Object.fromEntries(ECHO_KEYS.filter((k) => msg[k] !== undefined).map((k) => [k, msg[k]]));

/** One console view as data (or a bad-request error); throws HermesCliError for CLI failures. */
async function viewData(viewName, msg, hermesOpts, phoneExec) {
  switch (viewName) {
    case 'profiles':
      return { profiles: await listProfiles(hermesOpts) };
    case 'sessions': {
      const limit = Number(msg.limit) > 0 ? Number(msg.limit) : 20;
      // No profile named (and none injected): the console's default is EVERY profile's
      // sessions, merged newest-first; a named profile keeps the single-store list.
      if (hermesOpts.profile)
        return { sessions: await listSessions({ limit, ...hermesOpts }), limit };
      const all = await listAllSessions({ limit, ...hermesOpts });
      return { sessions: all.sessions, warnings: all.warnings, limit };
    }
    case 'session': {
      if (!msg.sessionId) return { error: { code: 'bad_request', message: 'Missing session id.' } };
      return await exportSessionAnywhere(msg.sessionId, hermesOpts);
    }
    case 'cron': {
      const cron = await listCron(hermesOpts);
      return { cron };
    }
    case 'cronJob': {
      if (!msg.jobId) return { error: { code: 'bad_request', message: 'Missing job id.' } };
      const listing = await listCron(hermesOpts);
      const job = listing.jobs.find((j) => j.id === msg.jobId) ?? null;
      const runs = job ? await cronRuns(job.id, hermesOpts) : [];
      return { job, runs };
    }
    case 'chatSend': {
      // The console's write path: one user message to the agent, one reply back. The text is
      // validated here (never in the CLI args); an empty message is a bad request, not a CLI run.
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!text) return { error: { code: 'bad_request', message: 'Missing chat text.' } };
      const { reply, sessionId } = await chatSend({
        sessionId: msg.sessionId || undefined,
        text,
        execMode: msg.execMode === 'phone' ? 'phone' : 'desktop',
        ...hermesOpts,
      });
      return { reply, sessionId };
    }
    case 'execJobEnqueue': {
      // The pane's door into the phone-exec relay: agent-authored code queued for the phone to
      // claim and run. Queue rejections become typed error states, never protocol-loop throws.
      if (!phoneExec)
        return { error: { code: 'internal', message: 'The exec queue is unavailable.' } };
      try {
        return phoneExec.enqueue({
          code: msg.code,
          lang: msg.lang,
          source: 'pane',
          sessionId: msg.sessionId,
          profile: msg.profile,
        });
      } catch (error) {
        if (error instanceof PhoneExecError)
          return { error: { code: error.code, message: error.message } };
        throw error;
      }
    }
    case 'execJobStatus': {
      if (!msg.jobId) return { error: { code: 'bad_request', message: 'Missing job id.' } };
      if (!phoneExec)
        return { error: { code: 'internal', message: 'The exec queue is unavailable.' } };
      return phoneExec.status(msg.jobId);
    }
    default: {
      const [presence, status] = await Promise.all([
        hermesPresence(hermesOpts),
        cronStatus(hermesOpts),
      ]);
      return { presence, status };
    }
  }
}

/**
 * Handles one panel message of type hermes_console.
 *
 * Args:
 *   msg: { view, profile?, sessionId?, jobId?, limit?, text?, code?, lang?, execMode? }; an unknown
 *   view falls back to 'status'.
 *   opts: { hermes, phoneExec } — { env, run, profile } forwarded to hermes.mjs and the shared
 *   phone-exec queue (both injected by the caller; tests use fixtures).
 *
 * Returns: { type: 'panel', msg: { kind: 'hermes', view, echo, ...data-or-error } }.
 */
export async function handleHermesConsole(msg = {}, opts = {}) {
  const viewName = VIEWS.has(msg.view) ? msg.view : 'status';
  const hermesOpts = { ...(opts.hermes ?? {}) };
  if (msg.profile) hermesOpts.profile = msg.profile;
  try {
    const data = await viewData(viewName, msg, hermesOpts, opts.phoneExec ?? null);
    return panelMsg({ view: viewName, echo: echoOf(msg), ...data });
  } catch (error) {
    if (error instanceof PhoneExecError) {
      return panelMsg({
        view: viewName,
        echo: echoOf(msg),
        error: { code: error.code, message: error.message },
      });
    }
    if (error instanceof HermesCliError) {
      return panelMsg({
        view: viewName,
        echo: echoOf(msg),
        error: { code: error.code, message: error.message },
      });
    }
    return panelMsg({
      view: viewName,
      echo: echoOf(msg),
      error: { code: 'internal', message: 'Unexpected console failure.' },
    });
  }
}

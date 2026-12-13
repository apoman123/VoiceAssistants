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
  'speak',
  'voiceListen',
  'gitStatus',
  'gitDiff',
  'gitCommit',
  'gitPush',
  'gitPr',
]);
const ECHO_KEYS = ['profile', 'sessionId', 'jobId', 'limit'];

/** Wraps console data in the panel envelope; Rust evals msg straight into window.__panel. */
const panelMsg = (msg) => ({ type: 'panel', msg: { kind: 'hermes', ...msg } });

/** The request fields the panel needs echoed back to correlate a response with its request. */
const echoOf = (msg) =>
  Object.fromEntries(ECHO_KEYS.filter((k) => msg[k] !== undefined).map((k) => [k, msg[k]]));

/** The typed answer when no git workspace was wired into the handler. */
const noGit = () => ({ error: { code: 'internal', message: 'The git workspace is unavailable.' } });

/** Shapes one git write result: success carries the output, every failure is a typed error state. */
const gitWrite = async (fn) => {
  const r = await fn();
  return r.ok ? { output: r.output } : { error: { code: r.code, message: r.message } };
};

/** One console view as data (or a bad-request error); throws HermesCliError for CLI failures. */
async function viewData(viewName, msg, hermesOpts, phoneExec, opts = {}) {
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
    case 'speak': {
      // The voice bridge: the pane hands reply text to the app's speaker (Fish/Gemini/VoiceStudio).
      if (typeof opts.speak !== 'function')
        return { error: { code: 'internal', message: 'Voice output is unavailable.' } };
      const text = typeof msg.text === 'string' ? msg.text.trim() : '';
      if (!text) return { error: { code: 'bad_request', message: 'Missing text to speak.' } };
      const r = await opts.speak(text);
      if (r?.ok) return { spoken: true };
      const off = r?.reason === 'voice_off';
      return {
        error: {
          code: off ? 'voice_off' : 'voice_failed',
          message: off ? 'Voice output is off.' : 'The reply could not be spoken.',
        },
      };
    }
    case 'voiceListen': {
      // The dictation bridge: ask the sidekick to listen once; the transcript arrives later as a
      // voiceCapture message, so this answer only confirms the listen was armed.
      if (typeof opts.voiceListen !== 'function')
        return { error: { code: 'internal', message: 'Voice input is unavailable.' } };
      const r = opts.voiceListen();
      if (r?.ok === false)
        return {
          error: {
            code: r.reason === 'voice_off' ? 'voice_off' : 'voice_failed',
            message:
              r.reason === 'voice_off'
                ? 'Voice input is off.'
                : 'The microphone could not be armed.',
          },
        };
      return { listening: true };
    }
    case 'gitStatus': {
      if (!opts.git) return noGit();
      return opts.git.status();
    }
    case 'gitDiff': {
      if (!opts.git) return noGit();
      return opts.git.diff({ staged: msg.staged === true });
    }
    case 'gitCommit': {
      if (!opts.git) return noGit();
      return gitWrite(() =>
        opts.git.commit({
          message: msg.message,
          mode: msg.mode,
          confirm: msg.confirm === true,
        }),
      );
    }
    case 'gitPush': {
      if (!opts.git) return noGit();
      return gitWrite(() => opts.git.push({ mode: msg.mode, confirm: msg.confirm === true }));
    }
    case 'gitPr': {
      if (!opts.git) return noGit();
      return gitWrite(() =>
        opts.git.pr({
          title: msg.title,
          body: msg.body,
          mode: msg.mode,
          confirm: msg.confirm === true,
        }),
      );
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
 *   opts: { hermes, phoneExec, git, speak, voiceListen } — { env, run, profile } forwarded to
 *   hermes.mjs, plus the shared phone-exec queue, the git workspace and the two voice bridges (all
 *   injected by the caller; tests use fixtures).
 *
 * Returns: { type: 'panel', msg: { kind: 'hermes', view, echo, ...data-or-error } }.
 */
export async function handleHermesConsole(msg = {}, opts = {}) {
  const viewName = VIEWS.has(msg.view) ? msg.view : 'status';
  const hermesOpts = { ...(opts.hermes ?? {}) };
  if (msg.profile) hermesOpts.profile = msg.profile;
  try {
    const data = await viewData(viewName, msg, hermesOpts, opts.phoneExec ?? null, opts);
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

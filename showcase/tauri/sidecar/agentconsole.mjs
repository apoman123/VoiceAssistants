// agentconsole.mjs — maps the panel's agent-console requests onto the provider registry and the
// app's own agent layer, and shapes the results as panel messages ({type:'panel', msg:{kind:
// 'agents', …}}) that Rust forwards to the webview verbatim. Pure mapping, no I/O of its own:
// callers inject { phoneExec, git, speak, voiceListen } and tests inject fake adapters. A missing
// binary or an unsupported view becomes a typed error state in the message, never a throw into the
// protocol loop. The legacy hermes_console route (hermesconsole.mjs) stays untouched for the
// installed builds and the phone apps.

import { listJobs, nextJobDue } from './jobs.mjs';
import { listSkills } from './skills.mjs';
import { HermesCliError, deleteSessionAnywhere } from './hermes.mjs';
import { PhoneExecError } from './phoneexec.mjs';
import { ProviderError } from './agenterror.mjs';
import { agentView, listProviders } from './agentregistry.mjs';

/** The views this protocol answers: providers, the app's own layer, and one per provider view. */
const VIEWS = new Set([
  'providers',
  'sessions',
  'session',
  'sessionDelete',
  'cron',
  'cronJob',
  'skills',
  'artifacts',
  'chatSend',
  'status',
  'profiles',
  'appJobs',
  'appSkills',
  'speak',
  'voiceListen',
  'execJobEnqueue',
  'execJobStatus',
  'gitStatus',
  'gitDiff',
  'gitCommit',
  'gitPush',
  'gitPr',
]);
const ECHO_KEYS = ['provider', 'profile', 'sessionId', 'jobId', 'limit'];

/** Wraps console data in the panel envelope; Rust evals msg straight into window.__panel. */
const panelMsg = (msg) => ({ type: 'panel', msg: { kind: 'agents', ...msg } });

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

/** The app's own scheduled jobs (jobs.mjs) — the middleware's cron, provider-independent. */
const appJobsData = () => ({ jobs: listJobs(), nextDue: nextJobDue() });

/** The app's own skills (skills.mjs), as one line each for the console. */
const appSkillsData = () => ({
  skills: listSkills().map((s) => ({
    name: s.name || s.slug,
    description: s.description ?? null,
  })),
});

/**
 * One console view as data (or a bad-request error); adapter and CLI failures stay typed errors.
 *
 * Raises: ProviderError, HermesCliError or PhoneExecError for the caller to shape.
 */
async function viewData(viewName, msg, opts) {
  switch (viewName) {
    case 'providers':
      return { providers: await listProviders(opts) };
    case 'appJobs':
      return appJobsData();
    case 'appSkills':
      return appSkillsData();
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
    case 'execJobEnqueue': {
      // The pane's door into the phone-exec relay: agent-authored code queued for the phone to
      // claim and run. Queue rejections become typed error states, never protocol-loop throws.
      if (!opts.phoneExec)
        return { error: { code: 'internal', message: 'The exec queue is unavailable.' } };
      try {
        return opts.phoneExec.enqueue({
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
      if (!opts.phoneExec)
        return { error: { code: 'internal', message: 'The exec queue is unavailable.' } };
      return opts.phoneExec.status(msg.jobId);
    }
    case 'gitStatus':
      return opts.git ? opts.git.status() : noGit();
    case 'gitDiff':
      return opts.git ? opts.git.diff({ staged: msg.staged === true }) : noGit();
    case 'gitCommit':
      return opts.git
        ? gitWrite(() =>
            opts.git.commit({
              message: msg.message,
              mode: msg.mode,
              confirm: msg.confirm === true,
            }),
          )
        : noGit();
    case 'gitPush':
      return opts.git
        ? gitWrite(() => opts.git.push({ mode: msg.mode, confirm: msg.confirm === true }))
        : noGit();
    case 'gitPr':
      return opts.git
        ? gitWrite(() =>
            opts.git.pr({
              title: msg.title,
              body: msg.body,
              mode: msg.mode,
              confirm: msg.confirm === true,
            }),
          )
        : noGit();
    case 'sessionDelete': {
      // A write, handled here like the git writes: delete one session by id. The profile is only a
      // hint — deleteSessionAnywhere verifies it and scans every profile when the id is not there,
      // so a stale or missing profile can no longer turn the delete into a silent no-op.
      if (!msg.sessionId) return { error: { code: 'bad_request', message: 'Missing session id.' } };
      const res = await deleteSessionAnywhere(msg.sessionId, { profile: msg.profile || undefined });
      return { ok: true, sessionId: msg.sessionId, profile: res.profile };
    }
    default: {
      // A provider view: the registry routes it, capability-gated, to the provider's adapter.
      if (!msg.provider)
        return { error: { code: 'bad_request', message: 'Missing agent provider.' } };
      return agentView(msg.provider, viewName, msg, opts);
    }
  }
}

/**
 * Handles one panel message of type agent_console.
 *
 * Args:
 *   msg: { view, provider?, profile?, sessionId?, jobId?, limit?, text?, code?, lang?, execMode? };
 *   an unknown view falls back to 'providers'.
 *   opts: { env, adapters, phoneExec, git, speak, voiceListen } — forwarded to the registry and
 *   the bridges; tests inject fake adapters and queue/workspace doubles.
 *
 * Returns: { type: 'panel', msg: { kind: 'agents', view, echo, ...data-or-error } }.
 */
export async function handleAgentConsole(msg = {}, opts = {}) {
  const viewName = VIEWS.has(msg.view) ? msg.view : 'providers';
  try {
    const data = await viewData(viewName, msg, opts);
    return panelMsg({ view: viewName, echo: echoOf(msg), ...data });
  } catch (error) {
    const typed =
      error instanceof ProviderError ||
      error instanceof HermesCliError ||
      error instanceof PhoneExecError
        ? { code: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}) }
        : { code: 'internal', message: 'Unexpected console failure.' };
    return panelMsg({ view: viewName, echo: echoOf(msg), error: typed });
  }
}

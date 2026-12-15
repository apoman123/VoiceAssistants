// hermesengine.mjs — the Hermes agent as the chat's engine: one turn per prompt() through
// `hermes chat -Q --format stream-json`, the session resumed across turns with --resume and the
// model picked with -m. Hermes keeps its own tools and skills; VoiceAssistants's tools are not bridged
// (v1) — the agent answers with what it has. The stream-json events are claude-code-shaped:
// system/init, text and result lines, one JSON object each.
import { spawn } from 'node:child_process';
import { AgentStream } from '@kenkaiiii/gg-agent';
import {
  hermesBin,
  HermesCliError,
  PHONE_EXEC_INSTRUCTION,
  CHAT_RUN_BUDGET_S,
  CHAT_MAX_TURNS,
} from './hermes.mjs';

/**
 * Parses one line of `hermes chat --format stream-json` output.
 *
 * Args:
 *   line: one raw stdout line.
 *
 * Returns: { type: 'system'|'text'|'result', ... } or null when the line is not a JSON event
 * (blank lines, stray output and unparseable text are skipped, never thrown on).
 */
export function parseHermesLine(line) {
  const text = String(line ?? '').trim();
  if (!text || !text.startsWith('{')) return null;
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  if (j.type === 'system') return { type: 'system', sessionId: j.session_id ?? null };
  if (j.type === 'text') return { type: 'text', text: typeof j.text === 'string' ? j.text : '' };
  if (j.type === 'result')
    return {
      type: 'result',
      sessionId: j.session_id ?? null,
      exitCode: typeof j.exit_code === 'number' ? j.exit_code : 0,
      text: typeof j.text === 'string' ? j.text : '',
      usage: j.tokens && typeof j.tokens === 'object' ? j.tokens : null,
      error: typeof j.error === 'string' && j.error ? j.error : null,
    };
  return null;
}

/**
 * The Hermes engine for the chat: prompt(content) runs one `hermes chat` turn and yields the
 * chat loop's events (text_delta, agent_done, error). The session id of a finished turn is kept
 * so the next prompt resumes the same Hermes conversation.
 */
export class HermesEngine {
  #running = false;
  /** The last turn's Hermes session id (null until the first reply lands). */
  sessionId = null;
  /**
   * Stores the options.
   *
   * Args:
   *   options: { model?, profile?, signal?, env?, spawn?, priorMessages? } — model rides `-m`, profile rides
   *   `-p` before the subcommand (the same shape hermes.mjs's chatSend uses), signal aborts.
   */
  constructor(options = {}) {
    this.options = options;
    /** The conversation transcript so far, seeded from priorMessages; grown one turn at a time. */
    this.messages = [...(options.priorMessages ?? [])];
  }
  /** Whether a run is in flight. */
  get running() {
    return this.#running;
  }
  /** No mid-run steering: the chat queue holds the next turn. */
  steer() {}
  /**
   * Swaps in the abort signal for the next turn. The desktop chat builds a fresh AbortController
   * per turn and hands it over here; the constructor's signal only covers the first turn.
   *
   * Args: signal: an AbortSignal. #run re-reads the options on the next turn to arm cancellation.
   */
  setSignal(signal) {
    this.options = { ...this.options, signal };
  }
  /** A copy of the conversation transcript; the desktop chat persists it after each turn. */
  getMessages() {
    return [...this.messages];
  }
  /** Starts one turn for this content as an AgentStream. */
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    this.messages.push({ role: 'user', content });
    return new AgentStream(this.#run(content), () => {
      this.#running = false;
    });
  }
  /** Spawns `hermes chat`, feeds the query on stdin and relays its stream-json events. */
  async *#run(content) {
    const o = this.options;
    let reply = ''; // the assistant's text this turn, pushed to the transcript on success
    const text =
      typeof content === 'string'
        ? content
        : (content ?? [])
            .map((p) => p?.text ?? '')
            .filter(Boolean)
            .join('\n');
    if (!text.trim()) {
      yield { type: 'error', error: new Error('Empty message to the Hermes agent.') };
      return;
    }
    const args = [
      ...(o.profile ? ['-p', o.profile] : []),
      'chat',
      '-Q',
      '--format',
      'stream-json',
      '--query-file',
      '-',
    ];
    if (this.sessionId) args.push('--resume', this.sessionId);
    // Tag a brand-new voice session 'cli' the same way the Chat tab's chatSend does, so it
    // surfaces in the Hermes desktop GUI and any source-filtered session view instead of
    // hiding under whatever default tag a bare `hermes chat -Q` gets.
    else args.push('--source', 'cli');
    if (o.model) args.push('-m', o.model);
    const spawnFn = o.spawn ?? spawn; // tests inject a fake child
    let child;
    try {
      child = spawnFn(hermesBin(o.env), args, {
        env: o.env ?? process.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      yield { type: 'error', error: new Error(`Hermes could not start: ${e?.message ?? e}`) };
      return;
    }
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    const abort = () => {
      try {
        child.kill();
      } catch {}
    };
    if (o.signal) {
      if (o.signal.aborted) {
        abort();
        yield { type: 'error', error: new Error('The turn was cancelled.') };
        return;
      }
      o.signal.addEventListener('abort', abort, { once: true });
    }
    child.stdin.on('error', () => {}); // the child may exit before the query is flushed
    child.stdin.end(text);
    let buffer = '';
    let failure = null;
    let done = false;
    try {
      for await (const chunk of child.stdout) {
        buffer += chunk;
        let i;
        while ((i = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 1);
          const event = parseHermesLine(line);
          if (!event) continue;
          if (event.type === 'text' && event.text) {
            reply += event.text;
            yield { type: 'text_delta', text: event.text };
          } else if (event.type === 'result') {
            if (event.sessionId) this.sessionId = event.sessionId;
            if (event.error || event.exitCode !== 0)
              failure = event.error || `hermes chat exited with code ${event.exitCode}`;
            done = true;
          }
        }
      }
      // A trailing line without its newline still counts.
      if (buffer.trim()) {
        const event = parseHermesLine(buffer);
        if (event?.type === 'text' && event.text) {
          reply += event.text;
          yield { type: 'text_delta', text: event.text };
        } else if (event?.type === 'result') {
          if (event.sessionId) this.sessionId = event.sessionId;
          if (event.error || event.exitCode !== 0)
            failure = event.error || `hermes chat exited with code ${event.exitCode}`;
          done = true;
        }
      }
    } catch (e) {
      failure = failure ?? `Hermes stopped answering: ${e?.message ?? e}`;
    }
    const code = await new Promise((resolve) => child.on('close', resolve));
    if (!done && !failure)
      failure =
        code === 0
          ? 'Hermes ended the turn without a result.'
          : `hermes chat failed (code ${code ?? 'killed'}): ${stderr.trim().slice(-400)}`;
    if (failure) yield { type: 'error', error: new Error(failure) };
    else {
      this.messages.push({ role: 'assistant', content: reply });
      yield { type: 'agent_done', totalTurns: 1, totalUsage: undefined };
    }
  }
}

/**
 * Streams one console `hermes chat` turn: spawns the CLI with --format stream-json, calls
 * onDelta for every text chunk as it lands (so the panel renders the reply live) and resolves
 * with the whole reply and the session id. Same guardrails as chatSend — run budget, max turns,
 * the phone instruction — but it streams instead of collecting.
 *
 * Args:
 *   opts: { profile?, sessionId?, text, execMode?, runBudget?, maxTurns?, env?, onDelta?, spawn? }
 *   — spawn is injectable for tests (a fake child yielding stream-json lines on stdout).
 *
 * Returns: { reply, sessionId } — reply is the concatenated streamed text; sessionId is the
 *   resumed id, or the one a system/result event named (the id of a brand-new turn).
 *
 * Raises: HermesCliError — when the CLI cannot start, exits non-zero, or ends without a result,
 *   matching chatSend so the caller's typed-error handling is unchanged.
 */
export async function chatStream({
  profile,
  sessionId,
  text,
  execMode = 'desktop',
  runBudget = CHAT_RUN_BUDGET_S,
  maxTurns = CHAT_MAX_TURNS,
  env,
  onDelta,
  spawn: spawnFn = spawn,
} = {}) {
  const args = [
    ...(profile ? ['-p', profile] : []),
    'chat',
    '-Q',
    '--format',
    'stream-json',
    '--query-file',
    '-',
    // --max-turns is a creation-time override: the gateway rejects creation overrides on
    // resume, so it only tags along with a brand-new session. --run-budget is dropped for the
    // same reason; runBudget is enforced below as a process-kill timeout instead.
    ...(sessionId ? ['--resume', sessionId] : ['--source', 'cli', '--max-turns', String(maxTurns)]),
  ];
  const input = execMode === 'phone' ? `${PHONE_EXEC_INSTRUCTION}\n\n${text}` : text;
  let child;
  try {
    child = spawnFn(hermesBin(env), args, {
      env: env ?? process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    throw new HermesCliError('hermes_failed', `Hermes could not start: ${e?.message ?? e}`);
  }
  // The gateway will not cap the run for us (--run-budget is rejected there), so enforce the
  // budget here: kill the child if it outlives the budget plus a margin.
  const killer = setTimeout(
    () => {
      try {
        child.kill();
      } catch {
        /* the child already exited */
      }
    },
    (runBudget + 60) * 1000,
  );
  child.stdin.on('error', () => {}); // the child may exit before the query is flushed
  child.stdin.end(input);
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  child.stdout.setEncoding('utf8');
  let buffer = '';
  let reply = '';
  let sid = sessionId ?? null;
  let failure = null;
  let done = false;
  const handle = (line) => {
    const event = parseHermesLine(line);
    if (!event) return;
    if (event.type === 'system') {
      if (event.sessionId) sid = event.sessionId;
    } else if (event.type === 'text') {
      if (event.text) {
        reply += event.text;
        onDelta?.(event.text);
      }
    } else if (event.type === 'result') {
      if (event.sessionId) sid = event.sessionId;
      if (event.error || event.exitCode !== 0)
        failure = event.error || `hermes chat exited with code ${event.exitCode}`;
      done = true;
    }
  };
  try {
    for await (const chunk of child.stdout) {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        handle(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    if (buffer.trim()) handle(buffer); // a trailing line without its newline still counts
  } catch (e) {
    failure = failure ?? `Hermes stopped answering: ${e?.message ?? e}`;
  }
  const code = await new Promise((resolve) =>
    child.on('close', (closeCode) => {
      clearTimeout(killer);
      resolve(closeCode);
    }),
  );
  if (!done && !failure)
    failure =
      code === 0
        ? 'Hermes ended the turn without a result.'
        : `hermes chat failed (code ${code ?? 'killed'}): ${stderr.trim().slice(-400)}`;
  if (failure) throw new HermesCliError('hermes_failed', failure);
  return { reply, sessionId: sid };
}

// phoneexec.mjs — the phone-exec job queue: the relay between the consoles (the desktop pane via the
// sidekick protocol, the phone via the LAN API) and the phone that actually runs agent-authored code.
// Jobs are ephemeral (in-memory, no open timers — TTLs are swept lazily on access), single-consumer
// (claiming a pending job marks it running, so a second phone never sees it), and size-capped at the
// edge. Nothing here reaches the agent: the chat route stays the only write path to hermes. Tests in
// test/phoneexec.test.mjs.
import crypto from 'node:crypto';

/** Queue caps and TTLs; every value is overridable per queue (tests use tiny ones). */
export const PHONE_EXEC_DEFAULTS = {
  codeLimit: 32 * 1024, // max code length per job
  resultLimit: 16 * 1024, // max stdout/error length kept per result
  maxPending: 16, // open (pending + running) jobs the queue holds
  pendingTtlMs: 5 * 60 * 1000, // a job nobody claims expires
  runningTtlMs: 10 * 60 * 1000, // a claimed job whose phone vanished expires
  retainTerminalMs: 10 * 60 * 1000, // how long a finished job stays status-readable
};

/** A queue rejection; the LAN edge and the panel protocol each map `code` to their error shape. */
export class PhoneExecError extends Error {
  /** Args: code — one of bad_request, payload_too_large, queue_full, not_found, bad_state. */
  constructor(code, message) {
    super(message);
    this.name = 'PhoneExecError';
    this.code = code;
  }
}

/** Caps text at the limit and marks the cut; used for stdout/error so results stay bounded. */
function cap(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… [truncated]`;
}

/** Sanitizes optional conversation context (sessionId/profile): a non-empty string, capped, else null. */
function contextOf(value, limit = 128) {
  return typeof value === 'string' && value !== '' ? value.slice(0, limit) : null;
}

/**
 * Creates one phone-exec job queue.
 *
 * The queue is the single source of truth behind both front doors: the sidekick passes the same
 * instance to lanControl (LAN routes) and to handleHermesConsole (pane views), so a job enqueued
 * from the desktop pane is claimable by the phone and vice versa.
 *
 * Args: opts — overrides for any PHONE_EXEC_DEFAULTS entry.
 * Returns: { enqueue, pending, status, submitResult, size, sweep }.
 */
export function createPhoneExecQueue(opts = {}) {
  const limits = { ...PHONE_EXEC_DEFAULTS, ...opts };
  /** @type {Map<string, object>} every job ever seen in this sidekick's lifetime */
  const jobs = new Map();

  /**
   * Expires jobs past their TTL and prunes terminal jobs past their retention; no timers, this
   * runs lazily at the start of every queue operation.
   *
   * Returns: the number of jobs that expired in this sweep.
   */
  function sweep(now = Date.now()) {
    let expired = 0;
    for (const [id, job] of jobs) {
      const open = job.state === 'pending' || job.state === 'running';
      if (open) {
        const since = job.state === 'running' ? job.claimedAt : job.createdAt;
        const ttl = job.state === 'running' ? limits.runningTtlMs : limits.pendingTtlMs;
        if (now - since > ttl) {
          job.state = 'expired';
          job.finishedAt = now;
          expired += 1;
        }
      } else if (job.finishedAt && now - job.finishedAt > limits.retainTerminalMs) {
        jobs.delete(id);
      }
    }
    return expired;
  }

  /**
   * Adds a job to the queue.
   *
   * Args: { code, lang = 'js', source = 'phone', sessionId = null, profile = null } — code is the
   * snippet text; source says which console enqueued it, so the phone can tell its own jobs from
   * the pane's; sessionId/profile carry the originating conversation so the executing phone can
   * route results back to it (sanitized and capped at the edge).
   * Returns: { jobId }.
   * Throws: PhoneExecError — bad_request (empty code), payload_too_large (over codeLimit),
   * queue_full (maxPending open jobs already).
   */
  function enqueue({ code, lang = 'js', source = 'phone', sessionId = null, profile = null } = {}) {
    sweep();
    const text = typeof code === 'string' ? code.trim() : '';
    if (!text) throw new PhoneExecError('bad_request', 'Missing code to run.');
    if (text.length > limits.codeLimit)
      throw new PhoneExecError('payload_too_large', `Code exceeds the ${limits.codeLimit} limit.`);
    const open = [...jobs.values()].filter(
      (j) => j.state === 'pending' || j.state === 'running',
    ).length;
    if (open >= limits.maxPending)
      throw new PhoneExecError('queue_full', `The queue already holds ${open} jobs.`);
    const job = {
      id: crypto.randomUUID(),
      code: text,
      lang: typeof lang === 'string' && lang ? lang : 'js',
      source: source === 'pane' ? 'pane' : 'phone',
      sessionId: contextOf(sessionId),
      profile: contextOf(profile),
      state: 'pending',
      createdAt: Date.now(),
      claimedAt: null,
      finishedAt: null,
      result: null,
    };
    jobs.set(job.id, job);
    return { jobId: job.id };
  }

  /**
   * Delivers every open pending job to one claiming phone (single consumer): each delivered job
   * flips to running, so a second phone never sees the same job.
   *
   * Returns: [{ jobId, code, lang, source, sessionId, profile, createdAt }].
   */
  function pending() {
    sweep();
    const deliverable = [...jobs.values()].filter((j) => j.state === 'pending');
    for (const job of deliverable) {
      job.state = 'running';
      job.claimedAt = Date.now();
    }
    return deliverable.map(({ id, code, lang, source, sessionId, profile, createdAt }) => ({
      jobId: id,
      code,
      lang,
      source,
      sessionId,
      profile,
      createdAt,
    }));
  }

  /**
   * One job's current state, with the result once it is in.
   *
   * Args: jobId — the id enqueue returned.
   * Returns: { state: 'pending'|'running'|'done'|'failed'|'expired'|'unknown', job?, result? };
   * 'unknown' means the id never existed or its record was pruned — callers map that to 404.
   */
  function status(jobId) {
    sweep();
    const job = jobs.get(jobId);
    if (!job) return { state: 'unknown' };
    return {
      state: job.state,
      job: { jobId: job.id, lang: job.lang, source: job.source, createdAt: job.createdAt },
      ...(job.result ? { result: job.result } : {}),
    };
  }

  /**
   * Records a phone's execution result for a claimed job.
   *
   * Args: { jobId, ok, stdout, error, durationMs } — stdout/error are capped at resultLimit.
   * Returns: { state: 'done'|'failed' }.
   * Throws: PhoneExecError — not_found (unknown id), bad_state (job is not running).
   */
  function submitResult({ jobId, ok, stdout, error, durationMs } = {}) {
    sweep();
    const job = jobs.get(jobId);
    if (!job) throw new PhoneExecError('not_found', 'No such job.');
    if (job.state !== 'running')
      throw new PhoneExecError('bad_state', `The job is ${job.state}, not running.`);
    job.result = {
      ok: ok === true,
      stdout: cap(String(stdout ?? ''), limits.resultLimit),
      error: error == null ? null : cap(String(error), limits.resultLimit),
      durationMs: Number.isFinite(durationMs) ? durationMs : null,
    };
    job.state = job.result.ok ? 'done' : 'failed';
    job.finishedAt = Date.now();
    return { state: job.state };
  }

  /** The open (pending or running) job count — for tests and the pane's queue-full hint. */
  const size = () => {
    sweep();
    return [...jobs.values()].filter((j) => j.state === 'pending' || j.state === 'running').length;
  };

  return { enqueue, pending, status, submitResult, size, sweep };
}

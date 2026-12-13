// gitworkspace.mjs — the t3code-style git workspace the consoles drive: read the repository's state
// (branch, ahead/behind, changed files), produce diffs for review, and run the three write actions
// (commit, push, open a pull request). Writes pass the safety gatekeeper as policy — a BLOCK verdict
// is final — and the permission modes for confirmation: needs_confirm is a state the UI resolves by
// asking again with confirm, never a bypass. Only fixed argv arrays ever reach a process: no shell,
// no user-built command strings. Tests in test/gitworkspace.test.mjs.
import { classifyCommand } from './safety.mjs';
import { gitNeedsConfirm } from './permission.mjs';

/** Diff text cap: more than this is truncated for review rather than flooding the panel bridge. */
export const DIFF_LIMIT = 256 * 1024;

/**
 * Parses one `git status --porcelain --branch` transcript into branch tracking and file rows.
 *
 * Args: text — the command's stdout (anything else reads as an empty status).
 * Returns: { branch, upstream, ahead, behind, files: [{ path, status }], dirty } — a repository
 * without commits yet reports its branch with no upstream; renames keep the new path.
 */
export function parseStatus(text) {
  const out = { branch: null, upstream: null, ahead: 0, behind: 0, files: [], dirty: false };
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('## ')) {
      const head = line.slice(3).trim();
      const fresh = head.match(/^No commits yet on (.+)$/);
      if (fresh) {
        out.branch = fresh[1].trim();
        continue;
      }
      const m = head.match(/^(\S+?)(?:\.\.\.(\S+?))?(?:\s+\[(.*)\])?$/);
      if (!m) continue;
      out.branch = m[1];
      out.upstream = m[2] ?? null;
      const track = m[3] ?? '';
      out.ahead = Number(track.match(/ahead (\d+)/)?.[1] ?? 0);
      out.behind = Number(track.match(/behind (\d+)/)?.[1] ?? 0);
      continue;
    }
    if (!line.trim()) continue;
    let p = line.slice(3);
    if (p.includes(' -> ')) p = p.split(' -> ').pop(); // rename/copy: the new path is what matters
    out.files.push({ path: p, status: line.slice(0, 2).trim() });
  }
  out.dirty = out.files.length > 0;
  return out;
}

/**
 * Creates a git workspace bound to one repository.
 *
 * Args: repo — the repository directory (empty or null: the workspace reads as not configured);
 *   run — (bin, args, { cwd }) => Promise<{ stdout, stderr, code }>, execFile-style with an argv
 *   array (tests inject a fixture); classify — the gatekeeper verdict function (defaults to
 *   safety.mjs's classifyCommand, bound so paths resolve inside the repo).
 * Returns: { isConfigured, status, diff, commit, push, pr }. Reads return data or { configured:
 * false } (a failed read carries { error: { code, message } }); writes return { ok: true, output }
 * or { ok: false, code, message } — blocked and needs_confirm are results the UI resolves, and a
 * broken invocation reads as a typed git_failed, so nothing here throws into the protocol loop.
 */
export function createGitWorkspace({ repo = '', run, classify = classifyCommand } = {}) {
  const root = typeof repo === 'string' ? repo.trim() : '';
  let probed = null; // the cached rev-parse verdict

  /** True when a repository directory is set AND it really is a git work tree (probed once). */
  async function isConfigured() {
    if (!root) return false;
    if (probed == null) {
      try {
        const r = await run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root });
        probed = r.code === 0 && String(r.stdout ?? '').trim() === 'true';
      } catch {
        probed = false;
      }
    }
    return probed;
  }

  /** One invocation, with a rejected promise (missing binary, spawn failure) read as a failed exit. */
  async function attempt(bin, args) {
    try {
      return await run(bin, args, { cwd: root });
    } catch (error) {
      return {
        code: 127,
        stdout: '',
        stderr:
          error?.code === 'ENOENT'
            ? `${bin} is not installed on this machine.`
            : String(error?.message ?? error),
      };
    }
  }

  /** The write gate: a BLOCK verdict is final; otherwise the mode decides whether to ask first. */
  function gate(commandText, action, mode, confirm) {
    const v = classify(commandText, root, { cwd: root, exists: true });
    if (v?.level === 'block')
      return {
        ok: false,
        code: 'blocked',
        message: v.reason || 'The safety gatekeeper blocks that change.',
      };
    if (!confirm && gitNeedsConfirm(mode, action))
      return { ok: false, code: 'needs_confirm', message: v?.reason || '' };
    return null;
  }

  /** git's own explanation first (that is where it lives), the fallback when it stayed quiet. */
  const failMessage = (r, fallback) => String(r.stderr || r.stdout || '').trim() || fallback;

  return {
    isConfigured,

    /** Branch tracking plus the changed files; { configured: false } when no repository is set. */
    async status() {
      if (!(await isConfigured())) return { configured: false };
      const r = await attempt('git', ['status', '--porcelain', '--branch']);
      if (r.code !== 0)
        return {
          configured: true,
          error: { code: 'git_failed', message: failMessage(r, 'git status failed.') },
        };
      return { configured: true, ...parseStatus(r.stdout) };
    },

    /**
     * The review diff: everything against HEAD by default, or the index against HEAD when staged.
     * A repository without commits yet has no HEAD to diff against, so the worktree diff stands in.
     */
    async diff({ staged = false } = {}) {
      if (!(await isConfigured())) return { configured: false };
      let r = await attempt(
        'git',
        staged ? ['diff', '--cached', '--no-color'] : ['diff', 'HEAD', '--no-color'],
      );
      if (!staged && r.code !== 0) r = await attempt('git', ['diff', '--no-color']);
      if (r.code !== 0)
        return {
          configured: true,
          error: { code: 'git_failed', message: failMessage(r, 'git diff failed.') },
        };
      const text = String(r.stdout ?? '');
      const truncated = text.length > DIFF_LIMIT;
      return {
        configured: true,
        diff: truncated ? text.slice(0, DIFF_LIMIT) : text,
        truncated,
        staged,
      };
    },

    /** One commit of the current index; the mode decides whether it asks first (full: it does not). */
    async commit({ message, mode, confirm = false } = {}) {
      if (!(await isConfigured()))
        return { ok: false, code: 'not_configured', message: 'No git workspace is configured.' };
      const text = typeof message === 'string' ? message.trim() : '';
      if (!text) return { ok: false, code: 'bad_request', message: 'Missing commit message.' };
      const blocked = gate(`git commit -m ${JSON.stringify(text)}`, 'commit', mode, confirm);
      if (blocked) return blocked;
      const r = await attempt('git', ['commit', '-m', text]);
      if (r.code !== 0)
        return { ok: false, code: 'git_failed', message: failMessage(r, 'git commit failed.') };
      return { ok: true, output: String(r.stdout ?? '').trim() };
    },

    /** A plain `git push` to the configured upstream; every mode confirms it first unless told otherwise. */
    async push({ mode, confirm = false } = {}) {
      if (!(await isConfigured()))
        return { ok: false, code: 'not_configured', message: 'No git workspace is configured.' };
      const blocked = gate('git push', 'push', mode, confirm);
      if (blocked) return blocked;
      const r = await attempt('git', ['push']);
      if (r.code !== 0)
        return {
          ok: false,
          code: 'git_failed',
          message: failMessage(r, 'git push failed — is an upstream configured?'),
        };
      return { ok: true, output: String(r.stdout ?? '').trim() };
    },

    /** Opens a pull request with the GitHub CLI; the title is required, the body optional. */
    async pr({ title, body = '', mode, confirm = false } = {}) {
      if (!(await isConfigured()))
        return { ok: false, code: 'not_configured', message: 'No git workspace is configured.' };
      const t = typeof title === 'string' ? title.trim() : '';
      if (!t) return { ok: false, code: 'bad_request', message: 'Missing pull-request title.' };
      const b = typeof body === 'string' ? body : '';
      const blocked = gate(
        `gh pr create --title ${JSON.stringify(t)} --body ${JSON.stringify(b)}`,
        'pr',
        mode,
        confirm,
      );
      if (blocked) return blocked;
      const r = await attempt('gh', ['pr', 'create', '--title', t, '--body', b]);
      if (r.code !== 0)
        return {
          ok: false,
          code: 'git_failed',
          message: failMessage(
            r,
            'gh pr create failed — is the GitHub CLI installed and signed in?',
          ),
        };
      return { ok: true, output: String(r.stdout ?? '').trim() };
    },
  };
}

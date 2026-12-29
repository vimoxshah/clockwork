/**
 * Git worktree lifecycle (arch §5, ADR-006, S-84/S-85/S-38).
 * Worktree = accident isolation (NOT a security claim — ADR-012).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

export interface WorktreeResult {
  ok: boolean;
  worktreePath?: string;
  branch?: string;
  baseSha?: string;
  basedOnLocalState: boolean; // S-35
  error?: string;
  stderr?: string;
}

export function runGit(args: string[], cwd?: string, timeoutMs = 30_000): { code: number; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs });
  return {
    code: r.status ?? -1,
    out: (r.stdout ?? '').toString(),
    err: (r.stderr ?? '').toString(),
  };
}

export function isGitRepo(repoPath: string): boolean {
  if (!existsSync(repoPath)) return false;
  const r = runGit(['rev-parse', '--git-dir'], repoPath);
  return r.code === 0;
}

/** Preflight per S-36/S-69/S-87: repo exists, has commits, base branch resolvable. */
export function preflightRepo(
  repoPath: string,
  baseBranch: string | null | undefined,
): { ok: boolean; reason?: string; message?: string; defaultBranch?: string } {
  if (!existsSync(repoPath) || !isGitRepo(repoPath)) {
    return { ok: false, reason: 'repo_invalid', message: `Not a git repository: ${repoPath}` };
  }
  const head = runGit(['rev-parse', '--verify', 'HEAD'], repoPath);
  if (head.code !== 0) {
    return { ok: false, reason: 'repo_invalid', message: 'Repository has no commits yet.' };
  }
  let target = baseBranch?.trim() || null;
  if (!target) {
    const origin = runGit(['symbolic-ref', 'refs/remotes/origin/HEAD'], repoPath);
    if (origin.code === 0) {
      target = origin.out.trim().replace('refs/remotes/origin/', '');
    } else {
      // detached HEAD or no remote — fall back to current branch name
      const cur = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
      target = cur.out.trim();
      if (target === 'HEAD') return { ok: false, reason: 'repo_preflight', message: 'Detached HEAD and no remote default branch; set an explicit base branch.' };
    }
  }
  const verify = runGit(['rev-parse', '--verify', `${target}^{commit}`], repoPath);
  if (verify.code !== 0) {
    return { ok: false, reason: 'repo_preflight', message: `Base branch '${target}' does not resolve to a commit.` };
  }
  return { ok: true, defaultBranch: target };
}

export interface CreateWorktreeOpts {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseBranch: string | null;
  /** S-84: hooks disabled by default for commands the run executes. */
  hooksEnabled: boolean;
}

/**
 * Cut a worktree + branch from the task's base branch. Fetch first when a
 * remote exists; on fetch failure proceed from local HEAD with the S-35 flag.
 * One retry after 10s on failure (S-38).
 */
export async function createWorktree(opts: CreateWorktreeOpts): Promise<WorktreeResult> {
  // Reuse is only for a leftover that already existed before this call — the
  // crash-recovery case. A failed `git worktree add` in this same call (S-38),
  // including a post-checkout hook that leaves a complete tree, must still
  // retry and then fail with worktree_error rather than silently succeed.
  const allowReuse = existsSync(opts.worktreePath);
  const branchExisted = runGit(['rev-parse', '--verify', `refs/heads/${opts.branch}`], opts.repoPath).code === 0;
  let lastFailure: WorktreeResult | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    // A same-call failed add often leaves the directory (and a registered
    // worktree) behind. Clear that leftover so the S-38 retry can run
    // `git worktree add` again and surface git's stderr, not a generic refusal.
    if (attempt > 0 && !allowReuse) discardSameCallLeftover(opts, branchExisted);
    const result = createWorktreeOnce(opts, allowReuse);
    if (result.ok) return result;
    lastFailure = preferGitStderr(result, lastFailure);
    // A refused crash-recovery leftover will still be refused in 10s. Waiting
    // is for S-38's transient `git worktree add` failures (locked index,
    // permissions), not for a leftover this call has already decided not to
    // reuse or replace.
    if (existsSync(opts.worktreePath) && allowReuse) {
      return { ...lastFailure, error: lastFailure.error ?? 'worktree_error' };
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 10_000));
  }
  if (!allowReuse) discardSameCallLeftover(opts, branchExisted);
  const last = createWorktreeOnce(opts, allowReuse);
  if (last.ok) return last;
  const failed = preferGitStderr(last, lastFailure);
  return { ...failed, error: failed.error ?? 'worktree_error' };
}

function leftoverRefusalMessage(opts: CreateWorktreeOpts): string {
  return `existing worktree at ${opts.worktreePath} is not a clean unlocked leftover for branch ${opts.branch}`;
}

function preferGitStderr(current: WorktreeResult, previous: WorktreeResult | null): WorktreeResult {
  if (previous?.stderr && current.stderr?.startsWith('existing worktree at ')) {
    return { ...current, stderr: previous.stderr };
  }
  return current;
}

/**
 * Drop a worktree this createWorktree call created and then failed to finish.
 * Crash-recovery leftovers are not discarded here: `--force` cannot remove a
 * locked tree, and S-30 reuse already refused an unhealthy leftover.
 */
function discardSameCallLeftover(opts: CreateWorktreeOpts, branchExisted: boolean): void {
  if (existsSync(opts.worktreePath)) {
    runGit(['worktree', 'unlock', opts.worktreePath], opts.repoPath);
    removeWorktree(opts.repoPath, opts.worktreePath);
  }
  // The failed add may have created the branch even though checkout failed.
  // Drop it so the S-38 retry can run `git worktree add -b` again. Leave a
  // branch that already existed before this call (crash-recovery reuse).
  if (!branchExisted) runGit(['branch', '-D', opts.branch], opts.repoPath);
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

interface ListedWorktree {
  path: string;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
}

function parseWorktreeList(porcelain: string): ListedWorktree[] {
  const entries: ListedWorktree[] = [];
  let cur: ListedWorktree | null = null;
  const flush = () => {
    if (cur) entries.push(cur);
    cur = null;
  };
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) {
      flush();
      cur = { path: line.slice('worktree '.length), branch: null, locked: false, prunable: false };
    } else if (!cur) {
      continue;
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (line === 'locked' || line.startsWith('locked ')) {
      cur.locked = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      cur.prunable = true;
    } else if (line === '') {
      flush();
    }
  }
  flush();
  return entries;
}

function gitPath(worktreePath: string, name: string): string | null {
  const r = runGit(['rev-parse', '--git-path', name], worktreePath);
  if (r.code !== 0) return null;
  const p = r.out.trim();
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.join(worktreePath, p);
}

function leftoverStatusClean(worktreePath: string): boolean {
  const status = runGit(['status', '--porcelain', '--untracked-files=all'], worktreePath);
  if (status.code !== 0) return false;
  for (const line of status.out.split('\n')) {
    if (!line.trim()) continue;
    const file = line.slice(3);
    if (file === '.clockwork-hooks-empty' || file.startsWith('.clockwork-hooks-empty/')) continue;
    return false;
  }
  return true;
}

/**
 * A crash after a successful `git worktree add` leaves a complete, unlocked
 * worktree while the run is still `preparing`. Recovery may reuse only that
 * healthy leftover. A `git worktree add` killed mid-checkout leaves a
 * `locked initializing` tree, often without a finished index; that is not
 * reusable. `--force` cannot remove a locked worktree, so an unhealthy
 * leftover fails closed instead of being replaced here.
 */
function reuseExistingWorktree(opts: CreateWorktreeOpts): WorktreeResult | null {
  const { repoPath, worktreePath, branch } = opts;
  if (!existsSync(worktreePath)) return null;

  const listed = runGit(['worktree', 'list', '--porcelain'], repoPath);
  if (listed.code !== 0) return null;
  const entry = parseWorktreeList(listed.out).find((e) => samePath(e.path, worktreePath));
  if (!entry || entry.locked || entry.prunable) return null;
  if (entry.branch && entry.branch !== branch) return null;

  const inside = runGit(['rev-parse', '--is-inside-work-tree'], worktreePath);
  if (inside.code !== 0 || inside.out.trim() !== 'true') return null;
  const head = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath);
  if (head.code !== 0 || head.out.trim() !== branch) return null;

  const indexPath = gitPath(worktreePath, 'index');
  const indexLockPath = gitPath(worktreePath, 'index.lock');
  if (!indexPath || !existsSync(indexPath)) return null;
  if (indexLockPath && existsSync(indexLockPath)) return null;

  const inspected = inspectWorktree(worktreePath);
  if (!inspected.exists || inspected.interruptedOp) return null;
  if (!leftoverStatusClean(worktreePath)) return null;

  if (!opts.hooksEnabled && !ensureEmptyHooksDir(worktreePath)) return null;
  const sha = runGit(['rev-parse', 'HEAD'], worktreePath);
  return {
    ok: true,
    worktreePath,
    branch,
    baseSha: sha.out.trim() || undefined,
    basedOnLocalState: true,
  };
}

function createWorktreeOnce(opts: CreateWorktreeOpts, allowReuse: boolean): WorktreeResult {
  const { repoPath, worktreePath, branch } = opts;
  try {
    mkdirSync(path.dirname(worktreePath), { recursive: true });

    if (existsSync(worktreePath)) {
      if (allowReuse) {
        const reused = reuseExistingWorktree(opts);
        if (reused) return reused;
      }
      return {
        ok: false,
        basedOnLocalState: false,
        error: 'worktree_error',
        stderr: leftoverRefusalMessage(opts),
      };
    }

    // Determine base commit. Fetch-first when remote configured (offline-tolerant, S-35).
    let baseRef = opts.baseBranch ?? '';
    let basedOnLocal = false;
    const remotes = runGit(['remote'], repoPath);
    if (remotes.code === 0 && remotes.out.trim().length > 0 && opts.baseBranch) {
      const fetchR = runGit(['fetch', '--quiet', 'origin', opts.baseBranch], repoPath, 60_000);
      if (fetchR.code === 0) {
        const remoteOk = runGit(['rev-parse', '--verify', `origin/${opts.baseBranch}^{commit}`], repoPath);
        if (remoteOk.code === 0) baseRef = `origin/${opts.baseBranch}`;
      } else {
        basedOnLocal = true;
      }
    }
    if (!baseRef || runGit(['rev-parse', '--verify', `${baseRef}^{commit}`], repoPath).code !== 0) {
      // fall back to local HEAD of base branch or plain HEAD
      const head = runGit(['rev-parse', 'HEAD'], repoPath);
      if (head.code !== 0) return { ok: false, basedOnLocalState: false, error: 'repo_invalid', stderr: 'no commits' };
      baseRef = head.out.trim();
      basedOnLocal = true;
    }

    // Clean any stale branch/worktree rows pointing at our paths.
    runGit(['worktree', 'prune'], repoPath);

    const branchExisted = runGit(['rev-parse', '--verify', `refs/heads/${branch}`], repoPath).code === 0;
    const add = runGit(['worktree', 'add', '-b', branch, worktreePath, baseRef], repoPath, 60_000);
    if (add.code !== 0) {
      // Fallback checkout is only valid when the branch already existed. If
      // `-b` failed first, the fallback's "invalid reference" or "already
      // exists" hides the error that actually explains the failure.
      if (!branchExisted) {
        return { ok: false, basedOnLocalState: basedOnLocal, error: 'worktree_error', stderr: add.err };
      }
      const retry = runGit(['worktree', 'add', worktreePath, branch], repoPath, 60_000);
      if (retry.code !== 0) {
        return { ok: false, basedOnLocalState: basedOnLocal, error: 'worktree_error', stderr: retry.err || add.err };
      }
    }

    // S-84: disable repo-managed hooks inside Clockwork worktrees unless opted in.
    if (!opts.hooksEnabled && !ensureEmptyHooksDir(worktreePath)) {
      return { ok: false, basedOnLocalState: basedOnLocal, error: 'worktree_error', stderr: 'could not create empty hooks directory' };
    }

    const sha = runGit(['rev-parse', 'HEAD'], worktreePath);
    return {
      ok: true,
      worktreePath,
      branch,
      baseSha: sha.out.trim() || undefined,
      basedOnLocalState: basedOnLocal,
    };
  } catch (e) {
    return { ok: false, basedOnLocalState: false, error: 'worktree_error', stderr: String(e) };
  }
}

const EMPTY_HOOKS_DIR = '.clockwork-hooks-empty';

/** S-84: empty hooks dir used by the run env; no repository config is written. */
export function hooksDisabledGitEnv(worktreePath: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: path.join(worktreePath, EMPTY_HOOKS_DIR),
  };
}

function ensureEmptyHooksDir(worktreePath: string): boolean {
  try {
    mkdirSync(path.join(worktreePath, EMPTY_HOOKS_DIR), { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/** Remove worktree; keep the branch (retention policy owns branches). */
export function removeWorktree(repoPath: string, worktreePath: string): void {
  if (!existsSync(worktreePath)) return;
  runGit(['worktree', 'remove', '--force', worktreePath], repoPath, 60_000);
  rmSync(worktreePath, { recursive: true, force: true });
  runGit(['worktree', 'prune'], repoPath);
}

/** S-39: prune branch immediately when the agent committed nothing. */
export function pruneBranch(repoPath: string, branch: string): void {
  runGit(['branch', '-D', branch], repoPath);
}

export interface WorktreeState {
  exists: boolean;
  /** uncommitted or untracked changes present */
  dirty: boolean;
  /** a git operation was in flight when the process died: rebase | merge | cherry-pick | revert | bisect */
  interruptedOp: string | null;
}

/**
 * What a run left behind. Drives the finalize decision "prune or preserve" and
 * the report line that tells the human. In a LINKED worktree `.git` is a file
 * pointing into the main repo's worktrees/ dir, so the operation markers
 * (rebase-merge, MERGE_HEAD, …) are NOT under <worktree>/.git/ — the only
 * correct lookup is `git rev-parse --git-path <marker>`.
 */
export function inspectWorktree(worktreePath: string): WorktreeState {
  if (!existsSync(worktreePath)) return { exists: false, dirty: false, interruptedOp: null };
  const status = runGit(['status', '--porcelain', '--untracked-files=normal'], worktreePath);
  const dirty = status.code === 0 && status.out.trim().length > 0;
  const markers: Array<[string, string]> = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['BISECT_LOG', 'bisect'],
  ];
  let interruptedOp: string | null = null;
  for (const [marker, op] of markers) {
    const r = runGit(['rev-parse', '--git-path', marker], worktreePath);
    if (r.code !== 0) continue;
    const p = r.out.trim();
    if (p && existsSync(path.isAbsolute(p) ? p : path.join(worktreePath, p))) {
      interruptedOp = op;
      break;
    }
  }
  return { exists: true, dirty, interruptedOp };
}

/** Diffstat for the report (FR-15): name-only + numstat vs merge-base. */
export function diffStat(worktreePath: string, baseSha: string): Array<{ path: string; additions: number; deletions: number; binary: boolean }> {
  const r = runGit(['diff', '--numstat', baseSha], worktreePath);
  if (r.code !== 0) return [];
  return r.out
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((line) => {
      const [a, d, p] = line.split('\t');
      const binA = a === '-';
      return {
        path: p ?? '',
        additions: binA ? 0 : parseInt(a ?? '0', 10),
        deletions: binA ? 0 : parseInt(d ?? '0', 10),
        binary: binA,
      };
    })
    .filter((s) => s.path.length > 0);
}

/** Did the agent commit anything? (S-39 / committedSomething in report) */
export function hasCommitsBeyondBase(worktreePath: string, baseSha: string): boolean {
  const r = runGit(['rev-list', '--count', `${baseSha}..HEAD`], worktreePath);
  return r.code === 0 && parseInt(r.out.trim() || '0', 10) > 0;
}

/** Write .gitattributes-free scratch dir for no-repo tasks (FR-9). */
export function ensureScratchDir(scratchRoot: string, runId: string): string {
  const p = path.join(scratchRoot, runId);
  mkdirSync(p, { recursive: true });
  writeFileSync(path.join(p, '.clockwork-scratch'), '', { flag: 'a' });
  return p;
}

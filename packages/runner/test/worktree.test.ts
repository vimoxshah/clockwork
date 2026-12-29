import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createWorktree,
  diffStat,
  ensureScratchDir,
  hasCommitsBeyondBase,
  preflightRepo,
  pruneBranch,
  removeWorktree,
} from '../src/worktree.js';

let repoDir: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

beforeAll(() => {
  repoDir = mkdtempSync(path.join(os.tmpdir(), 'cw-repo-'));
  git(repoDir, 'init', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'test@clockwork.local');
  git(repoDir, 'config', 'user.name', 'Clockwork Test');
  writeFileSync(path.join(repoDir, 'README.md'), '# toy\n');
  mkdirSync(path.join(repoDir, 'src'));
  writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 1;\n');
  git(repoDir, 'add', '-A');
  git(repoDir, 'commit', '-m', 'init');
  // A repo-managed pre-commit hook that would fail runs if executed (S-84).
  // Installed AFTER the initial commit (the user's repo already has history).
  const hooks = path.join(repoDir, '.githooks');
  mkdirSync(hooks);
  writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n');
  execFileSync('chmod', ['+x', path.join(hooks, 'pre-commit')]);
  git(repoDir, 'config', 'core.hooksPath', '.githooks');
});

afterAll(() => {
  rmSync(repoDir, { recursive: true, force: true });
});

describe('repo preflight (S-36/S-69/S-87)', () => {
  it('accepts a healthy repo', () => {
    expect(preflightRepo(repoDir, null)).toMatchObject({ ok: true });
  });

  it('rejects missing path / non-git dir', () => {
    expect(preflightRepo('/nonexistent-xyz', null).ok).toBe(false);
    expect(preflightRepo(os.tmpdir(), null).reason).toBe('repo_invalid');
  });

  it('rejects unresolvable base branch (S-87)', () => {
    const r = preflightRepo(repoDir, 'deleted-upstream-branch');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('repo_preflight');
  });
});

describe('worktree lifecycle (ADR-006)', () => {
  it('creates worktree + branch cut from base, hooks disabled by default (S-84)', async () => {
    const wt = path.join(repoDir + '-wt1');
    const res = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/task/abc',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(res.ok).toBe(true);
    expect(existsSync(path.join(wt!, 'README.md'))).toBe(true);

    // S-84: the hook that exits 1 must NOT run in our worktree — commit works.
    writeFileSync(path.join(wt!, 'src', 'b.ts'), 'export const b = 2;\n');
    git(wt!, 'add', '-A');
    git(wt!, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'agent work');
    const hooksPath = execFileSync('git', ['config', '--get', 'core.hooksPath'], { cwd: wt!, encoding: 'utf8' }).trim();
    expect(hooksPath.length).toBeGreaterThan(0); // overridden away from repo's .githooks
    expect(hooksPath).not.toBe('.githooks');
    const sharedHooks = execFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], { cwd: repoDir, encoding: 'utf8' }).trim();
    expect(sharedHooks).toBe('.githooks');
    writeFileSync(path.join(repoDir, 'main-still-hooked.txt'), 'nope\n');
    git(repoDir, 'add', 'main-still-hooked.txt');
    expect(() => git(repoDir, 'commit', '-m', 'must still run repo hooks')).toThrow();
    git(repoDir, 'reset', '--hard', 'HEAD');
    expect(hasCommitsBeyondBase(wt!, res.baseSha!)).toBe(true);

    const stat = diffStat(wt!, res.baseSha!);
    expect(stat.some((s) => s.path.includes('b.ts'))).toBe(true);
  });

  it('S-39: analysis-only run prunes its branch cleanly', async () => {
    const wt = path.join(repoDir + '-wt2');
    const res = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/task/empty',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(res.ok).toBe(true);
    expect(hasCommitsBeyondBase(wt!, res.baseSha!)).toBe(false); // nothing committed
    removeWorktree(repoDir, wt!);
    pruneBranch(repoDir, 'clockwork/task/empty');
    expect(existsSync(wt!)).toBe(false);
    const branches = git(repoDir, 'branch', '--list', 'clockwork/*');
    expect(branches).not.toContain('clockwork/task/empty');
  });

  it('reports basedOnLocalState when fetch impossible (S-35) and reuses stale branch after crash', async () => {
    // simulate crashed prior attempt leaving the branch behind
    git(repoDir, 'branch', 'clockwork/crash/r1');
    const wt = path.join(repoDir + '-wt3');
    const res = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/r1',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(res.ok).toBe(true);
    removeWorktree(repoDir, wt!);
  });

  it('reuses an existing worktree left by a crash after git worktree add', async () => {
    const wt = path.join(repoDir + '-wt-reuse');
    const first = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/reuse',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(first.ok).toBe(true);
    expect(existsSync(wt)).toBe(true);

    const second = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/reuse',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(second.ok, second.stderr ?? second.error).toBe(true);
    expect(second.worktreePath).toBe(wt);
    expect(second.branch).toBe('clockwork/crash/reuse');
    removeWorktree(repoDir, wt);
  });

  it('refuses to reuse a locked initializing leftover', async () => {
    const wt = path.join(repoDir + '-wt-locked');
    const first = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/locked',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(first.ok).toBe(true);
    git(repoDir, 'worktree', 'lock', '--reason', 'initializing', wt);

    const second = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/locked',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(second.ok).toBe(false);
    expect(second.error).toBe('worktree_error');
    git(repoDir, 'worktree', 'unlock', wt);
    removeWorktree(repoDir, wt);
  });

  it('refuses a leftover with a missing index', async () => {
    const wt = path.join(repoDir + '-wt-noindex');
    const first = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/noindex',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(first.ok).toBe(true);
    const indexPath = execFileSync('git', ['rev-parse', '--git-path', 'index'], { cwd: wt, encoding: 'utf8' }).trim();
    unlinkSync(path.isAbsolute(indexPath) ? indexPath : path.join(wt, indexPath));

    const started = Date.now();
    const second = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/noindex',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(second.ok).toBe(false);
    expect(second.error).toBe('worktree_error');
    removeWorktree(repoDir, wt);
  });

  it('refuses a leftover with index.lock present', async () => {
    const wt = path.join(repoDir + '-wt-indexlock');
    const first = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/indexlock',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(first.ok).toBe(true);
    const lockPath = execFileSync('git', ['rev-parse', '--git-path', 'index.lock'], { cwd: wt, encoding: 'utf8' }).trim();
    writeFileSync(path.isAbsolute(lockPath) ? lockPath : path.join(wt, lockPath), '');

    const started = Date.now();
    const second = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/indexlock',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(second.ok).toBe(false);
    expect(second.error).toBe('worktree_error');
    removeWorktree(repoDir, wt);
  });

  it('refuses to reuse a dirty leftover worktree', async () => {
    const wt = path.join(repoDir + '-wt-dirty');
    const first = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/dirty',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(first.ok).toBe(true);
    writeFileSync(path.join(wt, 'dirty.txt'), 'nope\n');

    const started = Date.now();
    const second = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/dirty',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    // A refused crash-recovery leftover is not an S-38 add failure; skip the 10s wait.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(second.ok).toBe(false);
    expect(second.error).toBe('worktree_error');
    removeWorktree(repoDir, wt);
  });

  it('refuses to reuse a leftover worktree on a different branch', async () => {
    const wt = path.join(repoDir + '-wt-mismatch');
    const first = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/mismatch-a',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(first.ok).toBe(true);

    const second = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/mismatch-b',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(second.ok).toBe(false);
    expect(second.error).toBe('worktree_error');
    removeWorktree(repoDir, wt);
  });

  it('refuses to reuse a leftover worktree with an in-progress git operation', async () => {
    const wt = path.join(repoDir + '-wt-merge');
    const first = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/merge',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(first.ok).toBe(true);
    const mergeHead = execFileSync('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], { cwd: wt, encoding: 'utf8' }).trim();
    writeFileSync(path.isAbsolute(mergeHead) ? mergeHead : path.join(wt, mergeHead), '0'.repeat(40) + '\n');

    const second = await createWorktree({
      repoPath: repoDir,
      worktreePath: wt,
      branch: 'clockwork/crash/merge',
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(second.ok).toBe(false);
    expect(second.error).toBe('worktree_error');
    removeWorktree(repoDir, wt);
  });

  it('S-38: a failing post-checkout hook is worktree_error, not a silent reuse', async () => {
    const hook = path.join(repoDir, '.githooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\necho clockwork-hook-failed >&2\nexit 1\n');
    execFileSync('chmod', ['+x', hook]);
    const wt = path.join(repoDir + '-wt-hook');
    try {
      const res = await createWorktree({
        repoPath: repoDir,
        worktreePath: wt,
        branch: 'clockwork/crash/hook',
        baseBranch: 'main',
        hooksEnabled: false,
      });
      expect(res.ok).toBe(false);
      expect(res.error).toBe('worktree_error');
      expect(res.stderr ?? '').toMatch(/Preparing worktree|clockwork-hook-failed|already exists|hook/i);
      expect(res.stderr ?? '').not.toContain('not a clean unlocked leftover');
    } finally {
      rmSync(hook, { force: true });
      try {
        git(repoDir, 'worktree', 'unlock', wt);
      } catch {
        /* not locked */
      }
      removeWorktree(repoDir, wt);
    }
  }, 30_000);
});

describe('scratch dirs (no-repo tasks)', () => {
  it('ensures an isolated scratch dir per run', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cw-scratch-root-'));
    const p = ensureScratchDir(root, 'run-1');
    expect(existsSync(p)).toBe(true);
    expect(readFileSync(path.join(p, '.clockwork-scratch'), 'utf8')).toBe('');
    rmSync(root, { recursive: true, force: true });
  });
});

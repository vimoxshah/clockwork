/**
 * Crash-recovery suite (fixture inventory #2): S-30 daemon crash between
 * queued and preparing, including a leftover worktree or a child that spawned
 * before the running write; S-31 crash while running (orphan terminate +
 * journal-report); S-81 reboot sweep ordering; spawn failure stays in-process.
 */
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { openDatabase, createMigrator, loadMigrationsFrom, type DB } from '../src/db.js';
import { RunManager } from '../src/run-manager.js';
import { FakeClock } from '../src/clock.js';
import { SafetyJournal, createWorktree } from '@clockwork/runner';

let db: DB;
let dir: string;
let repoDir: string;

const MIGRATIONS = loadMigrationsFrom(path.resolve(import.meta.dirname, '../migrations'));

function makeManager(): RunManager {
  return new RunManager({
    db,
    clock: new FakeClock(Date.now()),
    dataDir: path.join(dir, 'data'),
    runnerChildModule: '/nonexistent.js',
    notify: () => {},
    broadcast: () => {},
    safetyJournal: new SafetyJournal(path.join(dir, 'journal.jsonl')),
  });
}

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'cw-recover-'));
  repoDir = path.join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 't@t']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 't']);
  writeFileSync(path.join(repoDir, '.keep'), '');
  execFileSync('git', ['-C', repoDir, 'add', '-A']);
  execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'init']);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function seedRunningRow(pgid: number | null): string {
  const id = `r-${Math.random().toString(36).slice(2, 10)}`;
  const now = Date.now();
  db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES ('task-x', 't', 'p', ?, ?)`).run(now, now);
  db.prepare(
    `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, pgid, pid, started_at)
     VALUES (?, 'task-x', '{}', 'running', ?, ?, ?, ?)`,
  ).run(id, now, pgid, pgid, now);
  return id;
}

describe('S-30: transient states re-queue idempotently', () => {
  it('preparing rows without children reset to queued on startup sweep', () => {
    db = openDatabase(path.join(dir, `s30-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES ('t', 't', 'p', ?, ?)`).run(now, now);
    const id = `r-${Math.random().toString(36).slice(2, 10)}`;
    db.prepare(`INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at) VALUES (?, 't', '{}', 'preparing', ?)`).run(id, Date.now());
    const queued = `q-${Math.random().toString(36).slice(2, 10)}`;
    db.prepare(`INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at) VALUES (?, 't', '{}', 'queued', ?)`).run(queued, Date.now());

    const res = makeManager().recoverySweep();
    const states = db.prepare('SELECT id, state FROM runs').all() as any[];
    const prep = states.find((s) => s.id === id);
    expect(prep.state).toBe('queued');
    expect(res.requeued).toBeGreaterThanOrEqual(2);
  });
});

describe('S-31: orphaned runner terminated + failed/orphaned with notification', () => {
  it('live foreign process in a running row is killed by group and row marked failed/orphaned', async () => {
    db = openDatabase(path.join(dir, `s31-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();

    // spawn a real long-lived detached process to act as the "orphan"
    const child = spawn('/bin/sleep', ['120'], { detached: true, stdio: 'ignore' });
    const pgid = child.pid!;
    const runId = seedRunningRow(pgid);

    // simulate daemon death + restart: brand-new RunManager over same DB
    const notifications: string[] = [];
    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir: path.join(dir, 'data-s31'),
      runnerChildModule: '/nonexistent.js',
      notify: (kind) => notifications.push(kind),
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-s31.jsonl')),
    });
    const res = rm.recoverySweep();

    await new Promise((r) => setTimeout(r, 300));
    const aliveAfter = (() => {
      try {
        process.kill(-pgid, 0);
        return true;
      } catch {
        return false;
      }
    })();
    expect(aliveAfter).toBe(false); // orphan terminated (ADR-011)
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as any;
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('orphaned');
    expect(res.orphanedTerminated).toBe(1);
    expect(notifications.length).toBeGreaterThan(0);
  });
});

describe('S-81: reboot sweep finds dead-identity rows', () => {
  it('running rows with dead pgids go through the orphan path without killing anything live', () => {
    db = openDatabase(path.join(dir, `s81-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const runId = seedRunningRow(999_999_999); // certainly-dead group
    const rm = makeManager();
    const res = rm.recoverySweep();
    const row = db.prepare('SELECT state FROM runs WHERE id=?').get(runId) as any;
    expect(row.state).toBe('failed');
    void res;
  });
});

function completingChild(): string {
  const file = path.join(dir, `ok-child-${Math.random().toString(36).slice(2, 8)}.mjs`);
  writeFileSync(
    file,
    `process.stdout.write(JSON.stringify({ t: 'ready', nonce: process.argv[3] }) + '\\n');\n` +
      `process.stdout.write(JSON.stringify({ t: 'outcome', outcome: { state: 'completed', artifacts: [], costUsd: 0, turns: 0, summary: 'recovered' } }) + '\\n');\n` +
      `process.exit(0);\n`,
  );
  return file;
}

function repoSpec(runId: string, taskId: string) {
  return {
    runId,
    taskId,
    taskName: 'Recover probe',
    taskSlug: 'recover-probe',
    prompt: 'p',
    engine: 'cli',
    permissionMode: 'plan',
    budget: { maxUsd: 5, maxTurns: 50, timeoutSec: 30 },
    repoPath: repoDir,
    baseBranch: 'main',
    worktreePath: path.join(dir, 'data', 'worktrees', 'recover-probe', runId),
    branch: `clockwork/recover-probe/${runId}`,
    scratchPath: null,
    profile: null,
    contextFiles: [],
    occurrenceAt: Date.now(),
    scheduledFor: Date.now(),
    createdAt: Date.now(),
  };
}

async function waitForTerminal(runId: string, timeoutMs = 20_000): Promise<{ state: string; outcome_reason: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
    };
    if (['completed', 'failed', 'cancelled', 'budget_exceeded', 'timed_out'].includes(row.state)) return row;
    if (Date.now() > deadline) throw new Error(`run ${runId} stuck in ${row.state}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('S-30: crash during preparing after worktree add', () => {
  it('requeues and finishes the same run instead of failing worktree_error', async () => {
    db = openDatabase(path.join(dir, `s30-wt-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = repoSpec(runId, 'task-wt');
    db.prepare(`INSERT INTO tasks (id, name, prompt, repo_path, created_at, updated_at) VALUES ('task-wt', 't', 'p', ?, ?, ?)`).run(repoDir, now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-wt', ?, 'preparing', ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, now);

    const wt = await createWorktree({
      repoPath: repoDir,
      worktreePath: spec.worktreePath,
      branch: spec.branch,
      baseBranch: 'main',
      hooksEnabled: false,
    });
    expect(wt.ok).toBe(true);
    db.prepare('UPDATE runs SET worktree_path=?, branch=? WHERE id=?').run(wt.worktreePath, wt.branch, runId);

    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir: path.join(dir, 'data'),
      runnerChildModule: completingChild(),
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-wt.jsonl')),
    });
    rm.recoverySweep();
    const row = await waitForTerminal(runId);
    expect(row.outcome_reason).not.toBe('worktree_error');
    expect(row.state).toBe('completed');
  });
});

describe('S-30/S-31: crash after spawn while the row is still preparing', () => {
  it('terminates the orphaned child and does not start a second run', async () => {
    db = openDatabase(path.join(dir, `s30-child-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = repoSpec(runId, 'task-child');
    db.prepare(`INSERT INTO tasks (id, name, prompt, repo_path, created_at, updated_at) VALUES ('task-child', 't', 'p', ?, ?, ?)`).run(repoDir, now, now);

    const child = spawn('/bin/sleep', ['120'], { detached: true, stdio: 'ignore' });
    const pgid = child.pid!;
    child.unref();
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, pid, pgid, scheduled_for)
       VALUES (?, 'task-child', ?, 'preparing', ?, ?, ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, pgid, pgid, now);

    const notifications: string[] = [];
    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir: path.join(dir, 'data-child'),
      runnerChildModule: completingChild(),
      notify: (kind) => notifications.push(kind),
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-child.jsonl')),
    });
    const res = rm.recoverySweep();
    await new Promise((r) => setTimeout(r, 300));

    let aliveAfter = false;
    try {
      process.kill(-pgid, 0);
      aliveAfter = true;
    } catch {
      aliveAfter = false;
    }
    expect(aliveAfter).toBe(false);
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('orphaned');
    expect(res.orphanedTerminated).toBe(1);
    expect(notifications.length).toBeGreaterThan(0);

    await new Promise((r) => setTimeout(r, 200));
    const again = db.prepare('SELECT state FROM runs WHERE id=?').get(runId) as { state: string };
    expect(again.state).toBe('failed');
  });
});

describe('runner spawn failure', () => {
  it('fails the run and leaves the daemon alive when the child binary cannot be spawned', async () => {
    db = openDatabase(path.join(dir, `spawn-fail-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = {
      ...repoSpec(runId, 'task-spawn'),
      repoPath: null,
      scratchPath: path.join(dir, 'scratch', runId),
      worktreePath: path.join(dir, 'scratch', runId),
    };
    db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES ('task-spawn', 't', 'p', ?, ?)`).run(now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-spawn', ?, 'queued', ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, now);

    const uncaught: string[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(String(err));
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);

    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir: path.join(dir, 'data-spawn'),
      runnerChildModule: '/unused-runner-child.js',
      childCommandPrefix: ['/definitely/missing/clockwork-runner-bin'],
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-spawn.jsonl')),
    });
    rm.pump();
    let row: { state: string; outcome_reason: string | null };
    try {
      row = await waitForTerminal(runId, 8_000);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    }

    expect(uncaught, 'a spawn ENOENT must not become an uncaught exception').toEqual([]);
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBeTruthy();
    expect(row.state).not.toBe('running');
  });
});

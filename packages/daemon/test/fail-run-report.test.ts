/**
 * failRun reports: only a created branch is recorded, failure text is masked
 * and capped, and a no-repo / preflight failure does not invent a checkout.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, createMigrator, loadMigrationsFrom, type DB } from '../src/db.js';
import { RunManager } from '../src/run-manager.js';
import { FakeClock } from '../src/clock.js';
import { SafetyJournal } from '@clockwork/runner';

const MIGRATIONS = loadMigrationsFrom(path.resolve(import.meta.dirname, '../migrations'));

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'cw-failrun-'));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(): { db: DB; rm: RunManager } {
  const db = openDatabase(path.join(dir, `db-${Math.random().toString(36).slice(2, 8)}`)).db;
  createMigrator(db, MIGRATIONS).migrate();
  const rm = new RunManager({
    db,
    clock: new FakeClock(Date.now()),
    dataDir: path.join(dir, 'data'),
    runnerChildModule: '/nonexistent.js',
    notify: () => {},
    broadcast: () => {},
    safetyJournal: new SafetyJournal(path.join(dir, `journal-${Math.random().toString(36).slice(2, 8)}.jsonl`)),
  });
  return { db, rm };
}

function seedPreparing(db: DB, spec: Record<string, unknown>, branch: string | null = null): string {
  const now = Date.now();
  const runId = String(spec.runId);
  const taskId = String(spec.taskId);
  db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES (?, 't', 'p', ?, ?)`).run(taskId, now, now);
  db.prepare(
    `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, branch, scheduled_for) VALUES (?, ?, ?, 'preparing', ?, ?, ?)`,
  ).run(runId, taskId, JSON.stringify(spec), now, branch, now);
  return runId;
}

describe('failRun reports', () => {
  it('does not copy spec.branch when no branch was created', () => {
    const { db, rm } = setup();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    seedPreparing(db, {
      runId,
      taskId: 'task-nobranch',
      taskName: 'No branch',
      engine: 'cli',
      repoPath: null,
      branch: 'clockwork/planned/never-created',
      scratchPath: path.join(dir, 'scratch', runId),
    });
    rm.failRun(runId, 'repo_preflight', 'Not a git repository: /tmp/missing', Date.now());
    const row = db.prepare('SELECT report_json FROM runs WHERE id=?').get(runId) as { report_json: string };
    const report = JSON.parse(row.report_json) as { branch: string | null; summary: string };
    expect(report.branch).toBeNull();
    expect(report.summary).toContain('repo_preflight');
  });

  it('keeps the branch once the run row recorded a created branch', () => {
    const { db, rm } = setup();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    seedPreparing(
      db,
      {
        runId,
        taskId: 'task-branched',
        taskName: 'Branched',
        engine: 'cli',
        repoPath: '/tmp/repo',
        branch: 'clockwork/planned/created',
      },
      'clockwork/planned/created',
    );
    rm.failRun(runId, 'spawn_failed', 'spawn ENOENT', Date.now());
    const row = db.prepare('SELECT report_json FROM runs WHERE id=?').get(runId) as { report_json: string };
    const report = JSON.parse(row.report_json) as { branch: string | null };
    expect(report.branch).toBe('clockwork/planned/created');
  });

  it('masks secrets and caps a long failure message', () => {
    const { db, rm } = setup();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    seedPreparing(db, {
      runId,
      taskId: 'task-mask',
      taskName: 'Mask',
      engine: 'cli',
      repoPath: null,
      branch: 'clockwork/planned/mask',
    });
    const secret = 'AKIAABCDEFGHIJKLMNOP';
    const message = `key was ${secret} ${'x'.repeat(3_000)}`;
    rm.failRun(runId, 'internal', message, Date.now());
    const row = db.prepare('SELECT report_json FROM runs WHERE id=?').get(runId) as { report_json: string };
    const report = JSON.parse(row.report_json) as { summary: string; branch: string | null };
    expect(report.summary).not.toContain(secret);
    expect(report.summary).toContain('[AWS-KEY-MASKED]');
    expect(report.summary.length).toBeLessThan(2_100);
    expect(report.branch).toBeNull();
  });
});

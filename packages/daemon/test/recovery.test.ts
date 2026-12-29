/**
 * Crash-recovery suite (fixture inventory #2): S-30 daemon crash between
 * queued and preparing, including a leftover worktree or a child that spawned
 * before the running write; S-31 crash while running (orphan terminate +
 * journal-report); S-81 reboot sweep ordering; spawn failure stays in-process.
 */
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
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

const spawned: ChildProcess[] = [];

afterEach(() => {
  for (const child of spawned) {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
  }
  spawned.length = 0;
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function track(child: ChildProcess): ChildProcess {
  spawned.push(child);
  return child;
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('condition not met before timeout');
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function spawnRunOrphan(runId: string, dataDir: string): ChildProcess {
  const specPath = path.join(dataDir, 'runs', runId, 'jobspec.json');
  mkdirSync(path.dirname(specPath), { recursive: true });
  writeFileSync(specPath, '{}');
  const child = track(
    spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'runner-child', specPath], {
      detached: true,
      stdio: 'ignore',
    }),
  );
  child.unref();
  return child;
}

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
  it('live runner-child in a running row is killed by group and row marked failed/orphaned', async () => {
    db = openDatabase(path.join(dir, `s31-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();

    const dataDir = path.join(dir, 'data-s31');
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const child = spawnRunOrphan(runId, dataDir);
    const pgid = child.pid!;
    const now = Date.now();
    db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES ('task-x', 't', 'p', ?, ?)`).run(now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, pgid, pid, started_at)
       VALUES (?, 'task-x', '{}', 'running', ?, ?, ?, ?)`,
    ).run(runId, now, pgid, pgid, now);

    // simulate daemon death + restart: brand-new RunManager over same DB
    const notifications: string[] = [];
    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir,
      runnerChildModule: '/nonexistent.js',
      notify: (kind) => notifications.push(kind),
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-s31.jsonl')),
    });
    const res = rm.recoverySweep();

    await waitUntil(() => !groupAlive(pgid));
    expect(groupAlive(pgid)).toBe(false); // orphan terminated (ADR-011)
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as any;
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('orphaned');
    expect(res.orphanedTerminated).toBe(1);
    expect(notifications.length).toBeGreaterThan(0);
  });

  it('does not kill a reused pid that does not belong to the running run', async () => {
    db = openDatabase(path.join(dir, `s31-reuse-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();

    const stranger = track(spawn('/bin/sleep', ['120'], { detached: true, stdio: 'ignore' }));
    const pgid = stranger.pid!;
    const runId = seedRunningRow(pgid);

    const notices: string[] = [];
    const journalPath = path.join(dir, 'journal-s31-reuse.jsonl');
    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir: path.join(dir, 'data-s31-reuse'),
      runnerChildModule: '/nonexistent.js',
      notify: (_kind, _title, body) => notices.push(body),
      broadcast: () => {},
      safetyJournal: new SafetyJournal(journalPath),
    });
    const res = rm.recoverySweep();
    await new Promise((r) => setTimeout(r, 100));
    expect(groupAlive(pgid)).toBe(true);
    const row = db.prepare('SELECT state, outcome_reason, report_json FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
      report_json: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('orphaned');
    expect(row.report_json).toBeNull();
    expect(res.orphanedTerminated).toBe(0);
    expect(notices.join('\n')).not.toContain('terminated safely');
    expect(notices.join('\n')).toContain('No matching runner process was terminated');
    const journal = readFileSync(journalPath, 'utf8');
    expect(journal).toContain('"kind":"orphan_not_terminated"');
    expect(journal).not.toContain('"kind":"orphan_terminated"');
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
  it('spawnChild writes pid/pgid before the running transition', async () => {
    db = openDatabase(path.join(dir, `s30-pid-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = {
      ...repoSpec(runId, 'task-pid'),
      repoPath: null,
      scratchPath: path.join(dir, 'scratch-pid', runId),
      worktreePath: path.join(dir, 'scratch-pid', runId),
    };
    db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES ('task-pid', 't', 'p', ?, ?)`).run(now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-pid', ?, 'preparing', ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, now);

    const stub = path.join(dir, `hold-child-${runId}.mjs`);
    writeFileSync(stub, `setInterval(() => {}, 1000);\n`);
    const dataDir = path.join(dir, 'data-pid');
    const pidWrites: Array<{ state: string; pid: number | null }> = [];
    const runningWrites: Array<{ pid: number | null }> = [];
    const origPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      const origRun = stmt.run.bind(stmt);
      stmt.run = ((...args: unknown[]) => {
        if (sql.includes('UPDATE runs SET pid=')) {
          pidWrites.push(origPrepare('SELECT state, pid FROM runs WHERE id=?').get(runId) as { state: string; pid: number | null });
        }
        if (sql.includes('UPDATE runs SET state=?') && args[0] === 'running') {
          runningWrites.push(origPrepare('SELECT pid FROM runs WHERE id=?').get(runId) as { pid: number | null });
        }
        return origRun(...args);
      }) as typeof stmt.run;
      return stmt;
    }) as typeof db.prepare;

    const rm = new RunManager({
      db,
      clock: new FakeClock(now),
      dataDir,
      runnerChildModule: stub,
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-pid.jsonl')),
    });
    await rm.spawnChild(runId, spec as never, now);
    expect(pidWrites.length).toBeGreaterThan(0);
    expect(pidWrites[0]?.state).toBe('preparing');
    expect(pidWrites[0]?.pid).toBeNull();
    expect(runningWrites.length).toBeGreaterThan(0);
    expect(runningWrites[0]?.pid).toBeTruthy();
    const row = origPrepare('SELECT state, pid, pgid, proc_started_at FROM runs WHERE id=?').get(runId) as {
      state: string;
      pid: number | null;
      pgid: number | null;
      proc_started_at: number | null;
    };
    expect(row.state).toBe('running');
    expect(row.pid).toBeTruthy();
    expect(row.pgid).toBe(row.pid);
    expect(row.proc_started_at).toBe(now);
    if (row.pgid) track({ pid: row.pgid, kill: () => false } as ChildProcess);
  });

  it('a late child error after a successful spawn does not fail the run as spawn_failed', async () => {
    db = openDatabase(path.join(dir, `late-err-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = {
      ...repoSpec(runId, 'task-late'),
      repoPath: null,
      scratchPath: path.join(dir, 'scratch-late', runId),
      worktreePath: path.join(dir, 'scratch-late', runId),
    };
    db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES ('task-late', 't', 'p', ?, ?)`).run(now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-late', ?, 'preparing', ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, now);
    const stub = path.join(dir, `hold-child-late-${runId}.mjs`);
    writeFileSync(stub, `setInterval(() => {}, 1000);\n`);
    const rm = new RunManager({
      db,
      clock: new FakeClock(now),
      dataDir: path.join(dir, 'data-late'),
      runnerChildModule: stub,
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-late.jsonl')),
    });
    await rm.spawnChild(runId, spec as never, now);
    const child = (rm as unknown as { liveChildren: Map<string, ChildProcess> }).liveChildren.get(runId);
    expect(child?.pid).toBeTruthy();
    child!.emit('error', new Error('late boom'));
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
    };
    expect(row.state).toBe('running');
    expect(row.outcome_reason).toBeNull();
    if (child?.pid) track(child);
  });

  it('a synchronous spawn throw fails the run as spawn_failed and leaves the daemon alive', async () => {
    db = openDatabase(path.join(dir, `sync-spawn-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = {
      ...repoSpec(runId, 'task-sync'),
      repoPath: null,
      scratchPath: path.join(dir, 'scratch-sync', runId),
      worktreePath: path.join(dir, 'scratch-sync', runId),
    };
    db.prepare(`INSERT INTO tasks (id, name, prompt, created_at, updated_at) VALUES ('task-sync', 't', 'p', ?, ?)`).run(now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-sync', ?, 'preparing', ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, now);
    const rm = new RunManager({
      db,
      clock: new FakeClock(now),
      dataDir: path.join(dir, 'data-sync'),
      runnerChildModule: '/unused.js',
      childCommandPrefix: [null as unknown as string],
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-sync.jsonl')),
    });
    await rm.spawnChild(runId, spec as never, now);
    const row = db.prepare('SELECT state, outcome_reason, report_json FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
      report_json: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('spawn_failed');
    expect(row.report_json).toContain('spawn_failed');
  });

  it('terminates a preparing orphan whose pid was stored by the early write', async () => {
    db = openDatabase(path.join(dir, `s30-child-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = repoSpec(runId, 'task-child');
    const dataDir = path.join(dir, 'data-child');
    db.prepare(`INSERT INTO tasks (id, name, prompt, repo_path, created_at, updated_at) VALUES ('task-child', 't', 'p', ?, ?, ?)`).run(repoDir, now, now);

    const child = spawnRunOrphan(runId, dataDir);
    const pgid = child.pid!;
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, pid, pgid, proc_started_at, scheduled_for)
       VALUES (?, 'task-child', ?, 'preparing', ?, ?, ?, ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, pgid, pgid, now, now);

    const notifications: string[] = [];
    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir,
      runnerChildModule: completingChild(),
      notify: (kind) => notifications.push(kind),
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-child.jsonl')),
    });
    const res = rm.recoverySweep();
    await waitUntil(() => !groupAlive(pgid));

    expect(groupAlive(pgid)).toBe(false);
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('orphaned');
    expect(res.orphanedTerminated).toBe(1);
    expect(notifications.length).toBeGreaterThan(0);

    await waitUntil(() => (db.prepare('SELECT state FROM runs WHERE id=?').get(runId) as { state: string }).state === 'failed');
    expect((db.prepare('SELECT state FROM runs WHERE id=?').get(runId) as { state: string }).state).toBe('failed');
  });

  it('finds a preparing orphan from ps when pid was not written yet', async () => {
    db = openDatabase(path.join(dir, `s30-ps-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = repoSpec(runId, 'task-ps');
    const dataDir = path.join(dir, 'data-ps');
    db.prepare(`INSERT INTO tasks (id, name, prompt, repo_path, created_at, updated_at) VALUES ('task-ps', 't', 'p', ?, ?, ?)`).run(repoDir, now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-ps', ?, 'preparing', ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, now);

    const child = spawnRunOrphan(runId, dataDir);
    const pgid = child.pid!;
    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir,
      runnerChildModule: completingChild(),
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-ps.jsonl')),
    });
    const res = rm.recoverySweep();
    await waitUntil(() => !groupAlive(pgid));
    expect(groupAlive(pgid)).toBe(false);
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('orphaned');
    expect(res.orphanedTerminated).toBe(1);
  });

  it('does not kill a reused pid that does not belong to the preparing run', async () => {
    db = openDatabase(path.join(dir, `s30-reuse-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = repoSpec(runId, 'task-reuse');
    db.prepare(`INSERT INTO tasks (id, name, prompt, repo_path, created_at, updated_at) VALUES ('task-reuse', 't', 'p', ?, ?, ?)`).run(repoDir, now, now);

    const stranger = track(spawn('/bin/sleep', ['120'], { detached: true, stdio: 'ignore' }));
    const pgid = stranger.pid!;
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, pid, pgid, scheduled_for)
       VALUES (?, 'task-reuse', ?, 'preparing', ?, ?, ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, pgid, pgid, now);

    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir: path.join(dir, 'data-reuse'),
      runnerChildModule: completingChild(),
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-reuse.jsonl')),
    });
    rm.recoverySweep();
    await new Promise((r) => setTimeout(r, 100));
    expect(groupAlive(pgid)).toBe(true);
    const row = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
    };
    expect(row.state).toBe('failed');
    expect(row.outcome_reason).toBe('orphaned');
  });
});

describe('runner spawn failure', () => {
  it('fails the run as spawn_failed, releases mutex and keep-awake, and leaves the daemon alive', async () => {
    db = openDatabase(path.join(dir, `spawn-fail-${Date.now()}`)).db;
    createMigrator(db, MIGRATIONS).migrate();
    const now = Date.now();
    const runId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const nextId = `r-${Math.random().toString(36).slice(2, 10)}`;
    const spec = repoSpec(runId, 'task-spawn');
    const nextSpec = { ...repoSpec(nextId, 'task-spawn'), runId: nextId };
    db.prepare(`INSERT INTO tasks (id, name, prompt, repo_path, created_at, updated_at) VALUES ('task-spawn', 't', 'p', ?, ?, ?)`).run(repoDir, now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-spawn', ?, 'queued', ?, ?)`,
    ).run(runId, JSON.stringify(spec), now, now);
    db.prepare(
      `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for) VALUES (?, 'task-spawn', ?, 'queued', ?, ?)`,
    ).run(nextId, JSON.stringify(nextSpec), now + 1, now + 1);

    const uncaught: string[] = [];
    const onUncaught = (err: unknown) => {
      uncaught.push(String(err));
    };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUncaught);

    const released: string[] = [];
    const rm = new RunManager({
      db,
      clock: new FakeClock(Date.now()),
      dataDir: path.join(dir, 'data-spawn'),
      runnerChildModule: '/unused-runner-child.js',
      childCommandPrefix: ['/definitely/missing/clockwork-runner-bin'],
      notify: () => {},
      broadcast: () => {},
      safetyJournal: new SafetyJournal(path.join(dir, 'journal-spawn.jsonl')),
      keepAwake: {
        arm: () => true,
        release: (key) => {
          released.push(key);
        },
      },
    });
    rm.pump();
    try {
      await waitForTerminal(runId, 8_000);
      await waitForTerminal(nextId, 8_000);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    }

    const failed = db.prepare('SELECT state, outcome_reason, report_json FROM runs WHERE id=?').get(runId) as {
      state: string;
      outcome_reason: string | null;
      report_json: string | null;
    };
    expect(uncaught, 'a spawn ENOENT must not become an uncaught exception').toEqual([]);
    expect(failed.state).toBe('failed');
    expect(failed.outcome_reason).toBe('spawn_failed');
    expect(failed.report_json).toContain('spawn_failed');
    expect(released).toContain(runId);
    const second = db.prepare('SELECT state, outcome_reason FROM runs WHERE id=?').get(nextId) as {
      state: string;
      outcome_reason: string | null;
    };
    expect(second.state).toBe('failed');
    expect(second.outcome_reason).toBe('spawn_failed');
  });
});

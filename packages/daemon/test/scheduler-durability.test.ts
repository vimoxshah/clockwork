/** S-1/S-10/S-11/S-14: book via the API, then exercise the same tick as daemon startup. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SafetyJournal } from '@clockwork/runner';
import { buildServer } from '../src/api.js';
import { FakeClock } from '../src/clock.js';
import { openDatabase, createMigrator, loadMigrationsFrom, type DB } from '../src/db.js';
import { RunManager } from '../src/run-manager.js';
import { Scheduler } from '../src/scheduler.js';

const migrations = loadMigrationsFrom(path.resolve(import.meta.dirname, '../migrations'));
const day = 86_400_000;
const hour = 3_600_000;
const due = Math.ceil(Date.now() / day) * day + 3 * hour; // tomorrow, 03:00 UTC

let dataDir: string;
let db: DB;
let clock: FakeClock;
let scheduler: Scheduler;
let server: Awaited<ReturnType<typeof buildServer>>;
let queued: string[];
let notices: string[];
let inTransaction: boolean[];

async function boot() {
  db = openDatabase(dataDir).db;
  createMigrator(db, migrations).migrate();
  scheduler = new Scheduler({
    db, clock, dataDir,
    enqueueRun: (spec) => { queued.push(spec.runId); inTransaction.push(db.inTransaction); },
    notify: (kind) => { notices.push(kind); inTransaction.push(db.inTransaction); },
  });
  const runManager = new RunManager({
    db, clock, dataDir, runnerChildModule: 'unused', notify: () => {}, broadcast: () => {},
    safetyJournal: new SafetyJournal(path.join(dataDir, 'journal.jsonl')),
  });
  server = await buildServer({ db, dataDir, runManager, scheduler, version: 'test' });
}

async function close() {
  await server.app.close();
  db.close();
}

beforeEach(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'cw-durable-'));
  clock = new FakeClock(due);
  queued = [];
  notices = [];
  inTransaction = [];
  await boot();
});

afterEach(async () => {
  await close();
  rmSync(dataDir, { recursive: true, force: true });
});

async function book(extra: Record<string, unknown> = {}) {
  const res = await server.app.inject({
    method: 'POST', url: '/tasks', headers: { authorization: `Bearer ${server.token}` },
    payload: { name: 'Durable task', prompt: 'Test', schedule: { kind: 'once', runAt: due, tz: 'UTC' }, ...extra },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().nextFire as number;
}

const schedule = () => db.prepare('SELECT next_fire FROM schedules').pluck().get();
const ledger = () => db.prepare('SELECT disposition, run_id FROM schedule_occurrences ORDER BY occurrence_at').all();

describe('one durable transaction per occurrence', () => {
  it.each(['once', 'daily'])('retries a failed %s fire exactly once on reopen, including coalesced claims', async (kind) => {
    const daily = kind === 'daily';
    const first = await book(daily ? {
      schedule: { kind: 'cron', cron: '0 3 * * *', tz: 'UTC' }, missedWindowSec: 3 * 86_400,
    } : {});
    clock.setTo(first + (daily ? 2 * day + hour : 0));
    // Fail after the run and its event have been written. TEMP goes away on reopen.
    db.exec(`CREATE TEMP TRIGGER fail_fire AFTER UPDATE OF disposition ON schedule_occurrences
      WHEN NEW.disposition='fired' BEGIN SELECT RAISE(ABORT, 'interrupted fire'); END`);
    await scheduler.tick();
    expect(db.prepare("SELECT data_json FROM events WHERE kind='scheduler_error'").pluck().get()).toContain('interrupted fire');
    expect(queued).toEqual([]);
    expect(db.prepare('SELECT id FROM runs').all()).toEqual([]);
    expect(db.prepare('SELECT id FROM events WHERE run_id IS NOT NULL').all()).toEqual([]);
    expect(ledger()).toEqual([]);
    expect(schedule()).toBe(first);

    await close();
    await boot();
    await scheduler.tick();
    await scheduler.tick();
    expect(queued).toHaveLength(1);
    expect(inTransaction).toEqual([false]);
    expect(db.prepare('SELECT id, state, occurrence_at FROM runs').all()).toEqual([
      { id: queued[0], state: 'queued', occurrence_at: first },
    ]);
    const covered = { disposition: 'coalesced', run_id: null };
    expect(ledger()).toEqual([{ disposition: 'fired', run_id: queued[0] }, ...(daily ? [covered, covered] : [])]);
    expect(schedule()).toBe(daily ? first + 3 * day : null);
  });

  it('rolls back a failed quiet-hours reschedule without publishing a false deferral', async () => {
    await book({ delivery: { quietHours: { startHour: 1, endHour: 7 } } });
    db.exec(`CREATE TEMP TRIGGER fail_resume BEFORE UPDATE OF next_fire ON schedules
      WHEN NEW.next_fire IS NOT NULL BEGIN SELECT RAISE(ABORT, 'interrupted deferral'); END`);
    await scheduler.tick();
    expect(notices).toEqual([]);
    expect(ledger()).toEqual([]);
    expect(schedule()).toBe(due);

    db.exec('DROP TRIGGER fail_resume');
    await scheduler.tick();
    expect(notices).toEqual(['missed']);
    expect(inTransaction).toEqual([false]);
    expect(schedule()).toBe(due + 4 * hour);
    clock.advance(4 * hour);
    await scheduler.tick();
    expect(queued).toHaveLength(1);
  });

  it('keeps a committed run if the pump fails, without a second claim after restart', async () => {
    await book();
    const interrupted = new Scheduler({
      db, clock, dataDir, notify: () => {},
      enqueueRun: (spec) => {
        queued.push(spec.runId);
        inTransaction.push(db.inTransaction);
        throw new Error('pump unavailable');
      },
    });
    await interrupted.tick();
    expect(inTransaction).toEqual([false]);
    await close();
    await boot();
    await scheduler.tick();
    expect(queued).toHaveLength(1);
    expect(ledger()).toEqual([{ disposition: 'fired', run_id: queued[0] }]);
    expect(db.prepare('SELECT id, state FROM runs').all()).toEqual([{ id: queued[0], state: 'queued' }]);
    expect(schedule()).toBeNull();
  });
});

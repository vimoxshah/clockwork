/**
 * Run manager (T-104): FSM enforcement, global semaphore, per-repo mutex,
 * queue discipline, child supervision (identity-verified kills), heartbeats,
 * budget/timeout watchdogs, crash recovery sweep, report finalization.
 * The daemon is the ONLY writer of run state (ADR-003).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertTransition,
  newId,
  type JobSpec,
  type RunReport,
  type RunState,
} from '@clockwork/shared';
import {
  createWorktree,
  diffStat,
  hasCommitsBeyondBase,
  preflightRepo,
  inspectWorktree,
  pruneBranch,
  removeWorktree,
  runGit,
  maskSecrets,
  extractProposedEvents,
} from '@clockwork/runner';
import { SafetyJournal, augmentedPath } from '@clockwork/runner';
import { indexRun } from './repo.js';
import type { DB } from './db.js';
import type { Clock } from './clock.js';
import type { ChildToDaemon } from './runner-protocol.js';
import { ByokStore, keychainGet } from './byok.js';
import { buildJobSpec } from './scheduler.js';
import { noteWorkerFallback } from './workers.js';
// `formatApprovalText` is still needed here for the OS notification body —
// deps.notify() takes a string, not a payload — but no channel adapter is
// reached from this module any more: delivery-dispatch.ts owns the fan-out
// (and with it channelFor/withRetry/loadDeliveryCreds) for both directions.
import { formatApprovalText, type ApprovalNotifyPayload } from './delivery.js';
import { deliverApproval } from './delivery-dispatch.js';

/** Reachable approvals (ADR-036): where a decision on an approval came from. */
export type RespondSource = { kind: 'api' } | { kind: 'telegram'; userId: string; chatId: string };

/** Discriminated outcome of RunManager.respondToApproval — see its docstring. */
export type RespondResult =
  | { status: 'resolved'; forwarded: boolean }
  | { status: 'run_gone'; forwarded: false }
  | { status: 'already_resolved' }
  | { status: 'not_found' };

export type ApprovalDecision = 'approved' | 'denied';

export interface RunManagerDeps {
  db: DB;
  clock: Clock;
  dataDir: string;
  runnerChildModule: string; // path to compiled runner-child.js
  /** test hook: prefix command (e.g. ['tsx']) before node+module */
  childCommandPrefix?: string[];
  maxParallel?: number;
  notify(kind: string, title: string, body: string): void;
  broadcast(event: Record<string, unknown>): void;
  safetyJournal: SafetyJournal;
  /**
   * `observe`/`sleepDuring` (T1-9) are optional on top of an already-optional
   * dep so the `{ arm, release }` stubs in existing tests still typecheck.
   * The real `KeepAwake` main.ts constructs implements all four, so the wiring
   * needs no edit there.
   */
  keepAwake?: {
    arm(key: string, durationSec: number): boolean;
    release(key: string): void;
    observe?(key: string, wallNow: number): void;
    sleepDuring?(key: string): number | null;
  };
  /** bundled skill pack resolver (T-112) */
  resolveSkill?: (ref: { name: string; version: string }) => string | null;
  /** F4 sentinel-worker (plan/AGENT-WORKFORCE-SPEC.md): called after every run
   * finalize with the run's own id/taskId/report; optional so main.ts's
   * existing `new RunManager({...})` call needs no edit — api.ts wires this
   * in after construction, the same way it wires the SSE broadcast. */
  onSentinelFinalize?: (runId: string, taskId: string, reportJson: string | null, now: number) => void;
  /**
   * F1 plan-then-execute (plan/AGENT-WORKFORCE-SPEC.md §F1). Registered by
   * buildServer after construction, exactly like broadcast.
   * Optional so a bare RunManager (api.test.ts, recovery.test.ts) still builds.
   */
  planExecute?: {
    onPlanRunFinalized(runId: string, taskId: string, state: string, now?: number): { pairId: string; approvalId: string } | null;
  };
  /**
   * F8 self-healing (spec §4 F8). Assigned by buildServer, absent in every
   * existing test, so the finalize hook is a no-op unless the API wired it.
   * Inline import type: erased at compile time, so no runtime import cycle and
   * no edit to this file's import block.
   */
  selfHealing?: import('./self-healing.js').SelfHealing;
}

interface RunRow {
  id: string;
  task_id: string;
  occurrence_at: number | null;
  schedule_id: string | null;
  jobspec_json: string;
  state: RunState;
  state_changed_at: number;
  worktree_path: string | null;
  branch: string | null;
  pid: number | null;
  pgid: number | null;
  proc_started_at: number | null;
  heartbeat_at: number | null;
  cost_usd: number;
  turns: number;
  started_at: number | null;
  ended_at: number | null;
  scheduled_for: number | null;
  outcome_reason: string | null;
}

const HEARTBEAT_GAP_MS = 60_000; // S-32
/** Cap failRun text so a huge git/spawn dump cannot bloat report_json. */
const FAIL_RUN_MESSAGE_MAX = 2_000;

/**
 * T4-1 live tail: the coalescing window for `run.log`, per run.
 *
 * A `{kind:'log'}` message used to broadcast one SSE frame each, so a chatty
 * agent wrote a frame per line to every connected client — and, because
 * App.tsx bumps its data version on EVERY frame, a refetch of the whole inbox
 * per line with it. 100ms caps that at ~10 frames/sec per run while the
 * frames still carry every line (they batch, they do not sample), so nothing
 * a run said is lost to the throttle.
 */
const LOG_COALESCE_MS = 100;

export class RunManager {
  private readonly repoMutex = new Map<string, string>(); // repoPath -> runId
  private readonly liveChildren = new Map<string, ChildProcess>();
  /**
   * Log lines waiting for their coalescing window to close, per run.
   *
   * Trailing edge only: the first line of a window arms the timer and the
   * frame goes out when it fires, so the window is closed by the arrival of
   * work rather than by a clock read — which also keeps the throttle honest
   * under FakeClock, where `clock.now()` never moves.
   */
  private readonly logTails = new Map<string, { lines: string[]; timer: ReturnType<typeof setTimeout> }>();
  private readonly pendingApprovals = new Map<string, Map<string, (d: any) => void>>();
  /** Reachable approvals (outbound): dedupe key runId -> set of reqId (or approvalId when reqId is absent), so a duplicate child message never double-notifies. */
  private readonly notifiedApprovalKeys = new Map<string, Set<string>>();
  private pumping = false;
  private readonly maxParallel: number;
  /**
   * Daemon-wide pause. The MANAGER owns this flag, not the API: the API used
   * to keep a `let paused` local inside buildServer that only /health and the
   * widget snapshot ever read, so a "paused" daemon happily dequeued, started
   * and billed runs. Only the thing that starts work can honour a pause, so
   * the flag lives here and the API asks.
   *
   * Presence of the marker file IS the state (the body is diagnostics only),
   * so a pause survives a daemon restart and there is no JSON to misparse.
   */
  private readonly pauseMarker: string;
  private paused: boolean;

  constructor(private readonly deps: RunManagerDeps) {
    this.maxParallel = deps.maxParallel ?? 2;
    this.pauseMarker = path.join(deps.dataDir, 'paused');
    this.paused = existsSync(this.pauseMarker);
  }

  // ---------- pause (single source of truth, read by the API) ----------
  isPaused(): boolean {
    return this.paused;
  }

  /**
   * Flip the daemon-wide pause and persist it.
   *
   * The in-memory flag is set BEFORE the disk write: a full disk must not be
   * able to leave a user who asked for a pause still spending money. Resuming
   * pumps, because nothing else would — the held rows are already 'queued', so
   * without this they wait for some unrelated finalize to kick the queue.
   */
  setPaused(paused: boolean): void {
    this.paused = paused;
    try {
      if (paused) {
        mkdirSync(this.deps.dataDir, { recursive: true });
        writeFileSync(this.pauseMarker, JSON.stringify({ pausedAt: this.deps.clock.now() }), { mode: 0o600 });
      } else {
        rmSync(this.pauseMarker, { force: true });
      }
    } catch (e) {
      // Durability is best-effort; refusing to start work is not.
      this.deps.safetyJournal.record(
        'preflight_failure',
        `pause flag not persisted (paused=${paused}); it will not survive a restart: ${String(e).slice(0, 200)}`,
      );
    }
    if (!paused) this.pump();
  }

  // ---------- queue ----------
  pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    setImmediate(() => {
      // A pump scheduled before shutdown can fire after db.close(); never crash.
      if ((this.deps.db as unknown as { open?: boolean }).open === false) {
        this.pumping = false;
        return;
      }
      try {
        // Pause gate. `pump` is the ONLY caller of `startRun`, and every path
        // that books work — scheduler tick, run-now, webhook fire, chain
        // firing, sentinel booking, self-healing, plan-execute — inserts a
        // 'queued' row and then calls `pump`. So this one line holds all of
        // them, and it holds them the way the UI promises: "Queued and future
        // runs hold until resumed. Active runs finish." Nothing in flight is
        // touched; the rows simply stay queued (the /queue lane reports them
        // as 'paused') until setPaused(false) pumps again.
        if (this.paused) return;
        const active = this.countActive();
        let slots = Math.max(0, this.maxParallel - active);
        while (slots > 0) {
          // P4: rows carrying worker_id belong to a worker's pull protocol,
          // never to local execution — not in slots, not in the mutex wait,
          // not counted. A revoked/unpaired pin NULLs the column (workers.ts)
          // and the row becomes locally runnable again on the next pump.
          const next = this.deps.db
            .prepare(
              `SELECT * FROM runs WHERE state='queued' AND worker_id IS NULL ORDER BY scheduled_for ASC`,
            )
            .all()
            .slice(0, slots) as unknown as RunRow[];
          if (next.length === 0) break;
          let startedAny = false;
          for (const row of next) {
            const spec = JSON.parse(row.jobspec_json) as JobSpec;
            if (spec.repoPath && this.repoMutex.has(spec.repoPath)) continue; // S-3/S-28 wait for mutex
            void this.startRun(row, spec);
            startedAny = true;
            slots--;
            if (slots <= 0) break;
          }
          if (!startedAny) break; // everything waiting on mutexes
        }
      } catch (e) {
        // DB closed mid-flight or transient IO — safe to drop this tick
        if (!/not open/i.test(String(e))) {
          try {
            this.deps.db
              .prepare('INSERT INTO events (at, kind, data_json) VALUES (?, ?, ?)')
              .run(Date.now(), 'pump_error', JSON.stringify({ error: String(e).slice(0, 200) }));
          } catch {}
        }
      } finally {
        this.pumping = false;
      }
    });
  }

  countActive(): number {
    const r = this.deps.db
      .prepare(`SELECT COUNT(*) c FROM runs WHERE state IN ('preparing','running','waiting_approval','finalizing')`)
      .get() as unknown as { c: number };
    return r.c;
  }

  // ---------- lifecycle ----------
  async startRun(row: RunRow, spec: JobSpec): Promise<void> {
    const now = this.deps.clock.now();
    this.transition(row.id, 'preparing', now);
    if (spec.repoPath) this.repoMutex.set(spec.repoPath, row.id);
    // FR-25/S-15: arm keep-awake across the run's wall-clock budget
    this.deps.keepAwake?.arm(row.id, spec.budget.timeoutSec + 300);
    // T1-9's sleep window is NOT opened here, next to arm(). Everything below
    // — prompt rendering, preflight, `git worktree add` — sits between this
    // line and the first watchdog tick, so a slow repo's setup would land in
    // the first sampled gap and read as a sleep. It is opened in spawnChild,
    // beside the watchdog that samples it.

    try {
      // Event placeholders (goal #27): materialize {{event.*}} from a trigger
      // event BEFORE preflight so every runner sees the rendered prompt.
      const ev = (spec as unknown as { event?: { source: string; payload: unknown; at: number } }).event;
      if (ev && spec.prompt.includes('{{event')) {
        const { renderEventPrompt } = await import('./templates.js');
        spec.prompt = renderEventPrompt(spec.prompt, ev);
      }

      // F2 shift-handoff: materialize {{handoff.previous}} from the prior
      // occurrence's memory, before preflight, same as {{event.*}} above.
      if (spec.prompt.includes('{{handoff')) {
        const { HandoffMemory, renderHandoffPrompt } = await import('./handoff.js');
        const block = new HandoffMemory(this.deps.db).renderBlock(spec.taskId);
        spec.prompt = renderHandoffPrompt(spec.prompt, block);
      }

      // preflight (S-36/S-69/S-87)
      if (!spec.scratchPath) {
        const pf = preflightRepo(spec.repoPath!, spec.baseBranch);
        if (!pf.ok) {
          this.failRun(row.id, 'repo_preflight', pf.message ?? 'repo preflight failed', now);
          this.releaseMutex(spec);
          return;
        }
        spec.baseBranch = pf.defaultBranch ?? spec.baseBranch;
      }

      // worktree or scratch (S-38 handled inside createWorktree retry)
      if (spec.scratchPath) {
        mkdirSync(spec.scratchPath, { recursive: true });
        spec.worktreePath = spec.scratchPath; // scratch dir IS the child cwd
      } else {
        const wt = await createWorktree({
          repoPath: spec.repoPath!,
          worktreePath: spec.worktreePath,
          branch: spec.branch,
          baseBranch: spec.baseBranch,
        });
        if (!wt.ok || !wt.worktreePath) {
          this.failRun(row.id, 'worktree_error', wt.stderr ?? wt.error ?? 'worktree add failed', now);
          this.releaseMutex(spec);
          return;
        }
        this.deps.db
          .prepare('UPDATE runs SET worktree_path=?, branch=? WHERE id=?')
          .run(wt.worktreePath, wt.branch, row.id);
      }

      await this.spawnChild(row.id, spec, now);
    } catch (e) {
      this.failRun(row.id, 'internal', String(e), now);
      this.releaseMutex(spec);
    }
  }

  /**
   * Spawn the runner child and supervise it.
   *
   * Not private, so the supervision paths can be driven directly by a test with
   * a stub child module. That is deliberate: the outcome-vs-exit race this
   * method arbitrates shipped a bug that every unit test in the runner passed
   * through, because the fault lived in the seam between the two processes.
   */
  async spawnChild(runId: string, spec: JobSpec, now: number): Promise<void> {
    const runDir = path.join(this.deps.dataDir, 'runs', runId);
    mkdirSync(runDir, { recursive: true });
    const specPath = path.join(runDir, 'jobspec.json');
    writeFileSync(specPath, JSON.stringify(spec));

    const nonce = newId();
    // BYOK credential resolution happens here, in the daemon, exactly as before
    // (ADR-027/028) — but the result is held in a LOCAL and delivered to the
    // child over stdin after spawn, never through env. See the doc comment on
    // resolveByokCredential for why an env var is not a security boundary here.
    const byokCredential = this.resolveByokCredential(spec);
    // Sanitized env (arch §7.3): nothing but the minimum. No bearer token, no delivery creds.
    // USER/LOGNAME required for macOS keychain ACL identification (verified 2026-08-21).
    const env: Record<string, string> = {
      PATH: augmentedPath(process.env.PATH ?? '/usr/bin:/bin'),
      HOME: process.env.HOME ?? os.homedir(),
      TERM: 'dumb',
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      CW_ENGINE: process.env.CW_ENGINE ?? '', // test hook only
      ...(process.env.CW_MOCK_STEP_MS ? { CW_MOCK_STEP_MS: process.env.CW_MOCK_STEP_MS } : {}), // test hook
      ...(process.env.CW_SANDBOX ? { CW_SANDBOX: process.env.CW_SANDBOX } : {}), // escape hatch; journaled + stamped on the report
      ...(process.env.USER ? { USER: process.env.USER } : {}),
      ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
    };

    const prefix = this.deps.childCommandPrefix ?? [];
    // With a prefix (e.g. tsx), the module is the first arg; otherwise node runs it.
    const bin = prefix.length > 0 ? prefix[0]! : process.execPath;
    const rest =
      prefix.length > 0
        ? [...prefix.slice(1), this.deps.runnerChildModule, specPath, nonce]
        : [this.deps.runnerChildModule, specPath, nonce];
    let child: ChildProcess;
    try {
      child = spawn(bin, rest, {
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
    } catch (e) {
      // spawn() throws synchronously for some failures (E2BIG, invalid args).
      this.failRun(runId, 'spawn_failed', String(e), this.deps.clock.now());
      return;
    }
    // Node reports a failed spawn (ENOENT, EACCES, EAGAIN) as an 'error' event
    // after spawn() returns. Without a listener that event is an uncaught
    // exception and takes the daemon down with every other live run.
    // After a successful spawn, child.pid is set; a later 'error' must not
    // drop a live child — close/watchdog own unexpected death.
    child.on('error', (err) => {
      if (child.pid != null) {
        this.recordEvent(this.deps.clock.now(), runId, 'ipc_error', { error: String(err) });
        return;
      }
      this.liveChildren.delete(runId);
      const cur = this.getRun(runId);
      if (!cur || ['completed', 'failed', 'cancelled', 'budget_exceeded', 'timed_out'].includes(cur.state)) return;
      this.failRun(runId, 'spawn_failed', String(err), this.deps.clock.now());
    });
    // Successful spawn assigns pid before spawn() returns. A failed spawn
    // leaves pid undefined and emits 'error' on the next tick. Tests that mock
    // spawn() return a pid and never emit 'spawn', so waiting on that event
    // would stall credential delivery and approval IPC.
    if (child.pid == null) {
      const spawned = await waitForChildSpawn(child);
      if (!spawned.ok || child.pid == null) {
        this.failRun(runId, 'spawn_failed', spawned.ok ? 'child process had no pid' : String(spawned.error), this.deps.clock.now());
        return;
      }
    }
    const pgid = child.pid;
    this.liveChildren.set(runId, child);

    // Persist identity BEFORE marking running. A crash between spawn and this
    // write used to leave a detached child with a preparing row that recovery
    // treated as "no child yet", then started a second run beside the orphan.
    this.deps.db
      .prepare('UPDATE runs SET pid=?, pgid=?, proc_started_at=?, heartbeat_at=?, journal_path=?, started_at=? WHERE id=?')
      .run(child.pid, pgid, now, now, path.join(runDir, 'stream.jsonl'), now, runId);

    // ADR-035: BYOK credential travels over stdin, never env. macOS exposes a
    // process's exec-time environment to any other same-user process via
    // sysctl KERN_PROCARGS2 — sandboxed or not, since Node itself needs
    // sysctl-read to run, so the Seatbelt profile cannot close that door. stdin
    // is a pipe only the daemon holds the write end of, so it is the actual
    // boundary. Safe to write before 'ready': stdin is a pipe and the child's
    // readline reader is listening on 'line' from the moment it starts up, so
    // nothing here is lost to a race. Never logged, never journaled.
    if (byokCredential) {
      try {
        child.stdin!.write(
          JSON.stringify({ t: 'credential', byokKey: byokCredential.byokKey, byokBaseUrl: byokCredential.byokBaseUrl }) + '\n',
        );
      } catch {
        /* broken pipe — runner-child's credential wait times out and fails the run safely */
      }
    }

    this.deps.db
      .prepare('UPDATE runs SET state=?, state_changed_at=? WHERE id=?')
      .run('running', now, runId);
    this.recordEvent(now, runId, 'state_changed', { to: 'running' });
    this.deps.broadcast({ type: 'run.state_changed', runId, state: 'running', at: now });

    const pendingPerms = new Map<string, (d: { behavior: 'allow' } | { behavior: 'deny'; message: string }) => void>();
    this.pendingApprovals.set(runId, pendingPerms);
    let lineBuf = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      lineBuf += chunk;
      let idx: number;
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, idx);
        lineBuf = lineBuf.slice(idx + 1);
        // one malformed message must never kill the daemon (S-32-adjacent)
        this.handleChildMessage(runId, spec, line).catch((e) => {
          this.recordEvent(this.deps.clock.now(), runId, 'ipc_error', { error: String(e) });
        });
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (c: string) => {
      appendEventFile(runDir, { t: this.deps.clock.now(), kind: 'stderr', text: c.slice(-2000) });
    });

    child.on('close', () => {
      // Before anything else: stdout is at EOF, so every log line this run
      // will ever produce is already buffered. Whatever is still inside the
      // coalescing window goes out now, not never (T4-1).
      this.flushLogTail(runId);
      this.liveChildren.delete(runId);
      const cur = this.getRun(runId);
      // `finalizing` is deliberately absent: finalize() runs from that
      // transition to the terminal write with no `await` between them, so this
      // handler can never observe it. It DID observe it until 2026-09-08, but
      // only because `finalizing -> timed_out` was an illegal FSM edge and the
      // throw stranded the row — a guard here would have hidden that, not
      // fixed it. See test/interrupt-outcome-race.test.ts.
      if (cur && !['completed','failed','cancelled','budget_exceeded','timed_out'].includes(cur.state)) {
        // exited without an outcome message → S-32
        this.finalize(runId, {
          state: 'failed',
          failureReason: 'runner_crashed',
          artifacts: [],
          costUsd: cur.cost_usd,
          turns: cur.turns,
        }).catch((e) => this.onFinalizeError(runId, e));
      }
    });

    // T1-9: open the sleep window HERE, on the last line before the watchdog
    // that samples it, and with a FRESH clock read — `now` is the timestamp
    // startRun took before preflight and `git worktree add`, and seeding with
    // it would charge that setup to the first sampled gap. Nothing may await
    // between this line and the setInterval below, or the same gap reopens.
    //
    // Not gated on arm()'s return, deliberately: arm() declines on battery,
    // and a laptop on battery is the machine most likely to sleep.
    this.deps.keepAwake?.observe?.(runId, this.deps.clock.now());

    // watchdogs
    const watchdog = setInterval(() => {
      const r = this.getRun(runId);
      if (!r || ['completed','failed','cancelled','budget_exceeded','timed_out'].includes(r.state)) {
        clearInterval(watchdog);
        return;
      }
      const now2 = this.deps.clock.now();
      // T1-9: sample BEFORE the heartbeat check. A sleep longer than
      // HEARTBEAT_GAP_MS makes this very tick kill the run as `runner_crashed`
      // on wake, and that report is the one that most needs to be able to say
      // why. Sampling afterwards would lose the gap that caused the kill.
      this.deps.keepAwake?.observe?.(runId, now2);
      if (r.heartbeat_at && now2 - r.heartbeat_at > HEARTBEAT_GAP_MS) {
        clearInterval(watchdog);
        this.killGroupIdentityVerified(r); // S-32
        this.finalize(runId, { state: 'failed', failureReason: 'runner_crashed', artifacts: [], costUsd: r.cost_usd, turns: r.turns })
          .catch((e) => this.onFinalizeError(runId, e));
        return;
      }
      const specTimeoutSec = spec.budget.timeoutSec;
      if (r.started_at && now2 - r.started_at > specTimeoutSec * 1000) {
        clearInterval(watchdog);
        this.killGroupIdentityVerified(r); // S-13
        this.finalize(runId, { state: 'timed_out', artifacts: [], costUsd: r.cost_usd, turns: r.turns })
          .catch((e) => this.onFinalizeError(runId, e));
      }
    }, 15_000);
    watchdog.unref?.();
  }

  // ---------- live log tail (T4-1) ----------

  /**
   * Hold a log line for this run's coalescing window.
   *
   * The line is already on disk by the time this is called, so the buffer is
   * a delivery detail and never the record. Nothing is sampled or dropped:
   * every line put in here leaves in the next frame.
   */
  private queueLogLine(runId: string, line: string): void {
    const open = this.logTails.get(runId);
    if (open) {
      open.lines.push(line);
      return;
    }
    const timer = setTimeout(() => this.flushLogTail(runId), LOG_COALESCE_MS);
    // A pending tail must not hold the process open at shutdown; finalize()
    // and the child's 'close' both flush synchronously, so the last window
    // never depends on this timer firing.
    timer.unref?.();
    this.logTails.set(runId, { lines: [line], timer });
  }

  /**
   * Send whatever this run has buffered, now.
   *
   * Called on the window timer AND — this is the part the throttle would
   * otherwise break — synchronously from `finalize()` and from the child's
   * 'close' handler, before either writes a terminal state. A run that ends
   * 3ms into its window therefore still delivers those last lines, and
   * delivers them BEFORE the terminal event that tells the UI to stop
   * listening. Idempotent: flushing an empty or absent tail does nothing.
   */
  private flushLogTail(runId: string): void {
    const tail = this.logTails.get(runId);
    if (!tail) return;
    clearTimeout(tail.timer);
    this.logTails.delete(runId);
    if (tail.lines.length === 0) return;
    this.deps.broadcast({ type: 'run.log', runId, lines: tail.lines, at: this.deps.clock.now() });
  }

  private async handleChildMessage(
    runId: string,
    spec: JobSpec,
    line: string,
  ): Promise<void> {
    let msg: ChildToDaemon;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const now = this.deps.clock.now();
    switch (msg.t) {
      case 'ready':
        break;
      case 'usage': {
        this.deps.db.prepare('UPDATE runs SET cost_usd=?, turns=?, heartbeat_at=? WHERE id=?').run(msg.costUsd, msg.turns, now, runId);
        break;
      }
      case 'heartbeat':
        this.deps.db.prepare('UPDATE runs SET heartbeat_at=? WHERE id=?').run(now, runId);
        break;
      case 'log':
        // Two caps on purpose, and they differ: the journal on disk keeps 2000
        // chars because it is the record, the wire keeps 500 because it is a
        // tail a human reads. `GET /runs/:id/events` serves the journal, so
        // the longer form is never lost — only deferred.
        appendEventFile(path.join(this.deps.dataDir, 'runs', runId), { t: now, kind: 'log', text: msg.line.slice(0, 2000) });
        this.queueLogLine(runId, msg.line.slice(0, 500));
        break;
      case 'artifact':
        break;
      case 'rateLimit': {
        // Capacity telemetry (FR-7): persist + broadcast; UI renders estimate.
        const rlMsg = msg as unknown as { info?: Record<string, unknown> };
        const info = rlMsg.info ?? {};
        const kind = String(info.rateLimitType ?? 'unknown');
        const usedPct =
          typeof (info as any).utilization === 'number'
            ? (info as any).utilization
            : typeof (info as any).used_pct === 'number'
              ? (info as any).used_pct
              : null;
        try {
          this.deps.db
            .prepare('INSERT INTO capacity_samples (at, window_kind, used_pct, source) VALUES (?, ?, ?, ?)')
            .run(now, kind, usedPct, JSON.stringify(info));
        } catch {}
        this.deps.broadcast({ type: 'usage.updated', window: kind, at: now });
        break;
      }
      case 'sandbox': {
        this.recordEvent(now, runId, 'sandbox_status', { enabled: msg.enabled, profileVersion: msg.profileVersion });
        if (!msg.enabled) this.deps.safetyJournal.record('sandbox_disabled', 'CW_SANDBOX=off', runId);
        break;
      }
      case 'floor': {
        // PreToolUse policy-floor hit (FR-11/T-114): denied outside the normal
        // permission flow, so it gets its own event + safety-journal entry
        // rather than riding the 'permission'/approval path above.
        this.recordEvent(now, runId, 'policy_deny', { tool: msg.tool, command: msg.command.slice(0, 300), reason: msg.reason });
        this.deps.safetyJournal.record('deny_list_hit', `${msg.tool}: ${msg.reason}`, runId);
        break;
      }
      case 'permission': {
        // Record the request; the child holds its callback open until a human
        // answers or the run's wall-clock budget ends (mirrors runner-child).
        // A decision (POST /approvals/:id/respond → respondToChild) reaches the
        // live run; otherwise the child fail-safe denies and finalize resolves the row.
        const approvalId = newId();
        const reqId = (msg as { reqId?: string }).reqId ?? null;
        const startedAt = this.getRun(runId)?.started_at ?? now;
        const timeoutAt = Math.max(now + 5_000, startedAt + spec.budget.timeoutSec * 1000);
        this.deps.db
          .prepare(`INSERT INTO approvals (id, run_id, kind, payload_json, requested_at, timeout_at, fallback) VALUES (?, ?, 'permission', ?, ?, ?, ?)`)
          .run(approvalId, runId, JSON.stringify({ tool: msg.tool, reqId }), now, timeoutAt, 'deny-and-continue');
        this.recordEvent(now, runId, 'approval_requested', { tool: msg.tool, reqId });
        this.deps.broadcast({ type: 'approval.requested', approvalId, runId, at: now });
        // Reachable approvals (outbound half, FR-18 sibling): fire-and-forget —
        // never awaited here, so a slow/failing channel can never delay the
        // permission hold or the child's decision path (S-43-style guarantee).
        this.notifyApprovalRequest(runId, spec, approvalId, msg.tool, msg.input, timeoutAt, reqId).catch((e) => {
          this.recordEvent(this.deps.clock.now(), runId, 'note', { approvalNotifyError: String(e) });
        });
        break;
      }
      case 'outcome': {
        this.finalize(runId, msg.outcome).catch((e) => this.onFinalizeError(runId, e));
        break;
      }
    }
    void spec;
  }

  /**
   * Reachable approvals (outbound half, FR-18 sibling): push the permission
   * request itself to every configured channel, through the SAME fan-out that
   * carries run-outcome reports — `deliverApproval` in delivery-dispatch.ts.
   *
   * This method used to hold its own copy of that fan-out, hand-wired to
   * telegram and webhook. Slack and email then shipped into the shared one, so
   * they carried reports and silently dropped approvals: a task could watch
   * its reports land in Slack and never learn a run was waiting on it. One
   * channel list is the fix — a channel added to `selectedChannels` is now
   * reachable for both directions or neither.
   *
   * Never awaited from the permission hold's hot path (see call site); a
   * failing channel becomes a receipt recorded against the run and is never
   * surfaced to the run's outcome or the decision path (S-43 pattern).
   */
  private async notifyApprovalRequest(
    runId: string,
    spec: JobSpec,
    approvalId: string,
    tool: string,
    input: unknown,
    timeoutAt: number,
    reqId: string | null,
  ): Promise<void> {
    const dedupeKey = reqId ?? approvalId;
    let seen = this.notifiedApprovalKeys.get(runId);
    if (!seen) {
      seen = new Set<string>();
      this.notifiedApprovalKeys.set(runId, seen);
    }
    if (seen.has(dedupeKey)) return; // duplicate child message for a request already notified
    seen.add(dedupeKey);

    const commandSummary = maskSecrets(extractCommandSummary(input)).slice(0, 200);
    const payload: ApprovalNotifyPayload = {
      approvalId,
      runId,
      taskName: spec.taskName,
      engine: spec.engine,
      tool,
      commandSummary,
      timeoutAt,
    };
    const text = formatApprovalText(payload);

    // OS: same unconditional convention as run-outcome notifications below —
    // deps.notify() rides the daemon's native Notifier (main.ts); no per-task
    // config currently gates it (see note on DeliveryConfig.osNotify).
    this.deps.notify('approval_requested', `Clockwork: ${spec.taskName} needs you`, text);

    // Every other channel: the shared fan-out over this task's own
    // DeliveryConfig — the same row and the same channel list the outcome
    // report uses. It parses a corrupt row and retries each transport itself,
    // and it never throws, so there is nothing to guard here.
    const receipts = await deliverApproval(
      this.deps.dataDir,
      taskDeliveryJsonOf(this.deps.db, spec.taskId),
      payload,
    );
    const failed = receipts.filter((r) => !r.ok);
    if (failed.length > 0) {
      this.recordEvent(this.deps.clock.now(), runId, 'note', { approvalNotifyFailed: failed });
    }
  }

  // ---------- finalization ----------
  async finalize(runId: string, outcome: Partial<import('@clockwork/shared').RunOutcome> & { state: string }): Promise<void> {
    // Above the early return on purpose (T4-1). A second finalize() call is a
    // no-op for the run, but lines can have arrived since the first one — and
    // this is the last chance to send them, because the UI stops tailing a
    // run the moment it sees the terminal state.
    this.flushLogTail(runId);
    const r = this.getRun(runId);
    if (!r || ['completed','failed','cancelled','budget_exceeded','timed_out'].includes(r.state)) return;
    const now = this.deps.clock.now();
    const spec = JSON.parse(r.jobspec_json) as JobSpec;

    // FSM: running -> finalizing -> terminal
    try {
      this.transition(runId, 'finalizing', now);
    } catch {
      // e.g. timed_out already set — accept and continue to terminal below
    }

    // git outcomes
    let committedSomething = false;
    let diffRows: Array<{ path: string; additions: number; deletions: number; binary: boolean }> = [];
    if (spec.repoPath && r.worktree_path && existsSync(r.worktree_path)) {
      const base = initialShaOf(r.worktree_path);
      if (base) {
        committedSomething = hasCommitsBeyondBase(r.worktree_path, base);
        if (committedSomething) {
          diffRows = diffStat(r.worktree_path, base);
        }
      }
    }

    // S-39, narrowed (2026-09-05): "analysis-only runs leave no litter" applies
    // only when the run ENDED cleanly and the worktree IS clean. A run killed by
    // timeout, budget, cancel or crash — or one that left uncommitted work or a
    // rebase/merge in flight — keeps its worktree for the next run or the human
    // to recover. Before this, `git worktree remove --force` erased exactly the
    // half-done state a timed-out rebase leaves behind.
    let worktreeState: RunReport['worktreeState'] = null;
    if (spec.repoPath && r.worktree_path) {
      const inspected = inspectWorktree(r.worktree_path);
      if (inspected.exists) {
        const interrupted =
          outcome.state === 'timed_out' ||
          outcome.state === 'budget_exceeded' ||
          outcome.state === 'cancelled' ||
          (outcome.state === 'failed' && ('failureReason' in outcome ? outcome.failureReason : undefined) === 'runner_crashed');
        const reason = committedSomething
          ? 'committed'
          : interrupted
            ? 'interrupted'
            : inspected.interruptedOp
              ? 'in_progress_op'
              : inspected.dirty
                ? 'dirty'
                : null;
        if (reason === null && r.branch) {
          try {
            removeWorktree(spec.repoPath, r.worktree_path);
            pruneBranch(spec.repoPath, r.branch);
          } catch {}
          worktreeState = { preserved: false, path: null, dirty: false, interruptedOp: null, reason: null };
        } else {
          worktreeState = { preserved: true, path: r.worktree_path, dirty: inspected.dirty, interruptedOp: inspected.interruptedOp, reason };
        }
      }
    }

    // F9 proposed-events (spec §F9): the agent's summary is the producer. A
    // fenced ```clockwork-events block becomes report.proposedEvents, and the
    // block leaves the prose — it is a machine channel, not something a human
    // should read in their inbox or receive by email. The parse is bounded and
    // total (packages/runner/src/proposed-events-parse.ts): it never throws, so
    // a malformed or hostile block costs the suggestions and nothing else.
    // Runs BEFORE maskSecrets, because masking can rewrite a credential-shaped
    // substring inside the JSON and break the block's syntax; the parser masks
    // each title/notes itself.
    const proposals = extractProposedEvents(typeof outcome.summary === 'string' ? outcome.summary : '', now);

    // T1-9: how long this Mac was asleep inside the run's window. `null` means
    // nobody could know — off macOS, or a run this process never observed —
    // and it must stay `undefined` in the report rather than collapse to
    // `false`. This line used to be a literal `false` on every run, which is
    // how the report came to deny the one failure the README warns about
    // hardest. Read BEFORE the release() below, which drops the window.
    const sleptMs = this.deps.keepAwake?.sleepDuring?.(runId) ?? null;

    const report: RunReport = {
      runId,
      taskId: spec.taskId,
      taskName: spec.taskName,
      profile: spec.profile ? { slug: spec.profile.slug, name: spec.profile.name, color: spec.profile.color, glyph: spec.profile.glyph } : null,
      engine: spec.engine,
      cliVersion: null, // filled by CLI engine journal when present
      state: outcome.state,
      failureReason: ('failureReason' in outcome ? outcome.failureReason : undefined) ?? null,
      // S-68: best-effort credential masking — documented as such, transcripts stay local
      summary: maskSecrets(proposals.text),
      branch: spec.repoPath ? spec.branch : null,
      baseSha: null,
      basedOnLocalState: false,
      committedSomething,
      sandboxed: this.sandboxedFor(runId),
      worktreeState,
      diffStat: diffRows,
      artifacts: outcome.artifacts ?? [],
      transcriptPath: outcome.transcriptPath ?? null,
      costUsd: outcome.costUsd ?? 0,
      turns: outcome.turns ?? 0,
      softCapOvershootUsd: 0,
      startedAt: r.started_at,
      endedAt: now,
      ranLateMs: r.occurrence_at && r.started_at ? Math.max(0, r.started_at - r.occurrence_at - GRACE_NOTE_TOLERANCE_MS) : 0,
      coveredOccurrences: this.coveredOccurrences(r.schedule_id),
      sleptDuringRunMs: sleptMs ?? undefined,
      sleptThroughKeepAwake: sleptMs === null ? undefined : sleptMs > 0,
      approvals: this.approvalsFor(runId).map((a) => ({
        id: a.id,
        kind: a.kind as 'permission' | 'question',
        payload: null,
        requestedAt: a.requestedAt,
        resolvedAt: null,
        resolution: null as 'approved' | 'denied' | 'timeout-deny-and-continue' | 'timeout-abort' | null,
      })),
      // A refused proposal block is disclosed, not swallowed: the agent tried
      // to suggest something and the user gets to know it was dropped and why.
      timeline: proposals.reason
        ? [{ at: now, kind: 'note' as const, text: `Proposed calendar events: ${proposals.reason}.` }]
        : [],
      deliveries: [],
      queueDelayMs: r.started_at && r.scheduled_for ? Math.max(0, r.started_at - r.scheduled_for) : 0,
      repoLockDelayMs: 0,
      // Left `undefined` when the run proposed nothing, so `report_json` keeps
      // the "no proposals" and "predates the field" cases indistinguishable —
      // which is what every reader already assumes (`report?.proposedEvents ?? []`).
      proposedEvents: proposals.events.length > 0 ? proposals.events : undefined,
    };

    const tx = this.deps.db.transaction(() => {
      const terminalMap: Record<string, RunState> = {
        completed: 'completed',
        failed: 'failed',
        cancelled: 'cancelled',
        budget_exceeded: 'budget_exceeded',
        timed_out: 'timed_out',
      };
      const to = terminalMap[outcome.state] ?? 'failed';
      assertTransition('finalizing', to);
      this.deps.db
        .prepare('UPDATE runs SET state=?, state_changed_at=?, ended_at=?, report_json=?, outcome_reason=?, transcript_path=? WHERE id=?')
        .run(
          to,
          now,
          now,
          JSON.stringify(report),
          ('failureReason' in outcome ? outcome.failureReason : null),
          ('transcriptPath' in outcome ? (outcome as { transcriptPath?: string | null }).transcriptPath : null) ?? null,
          runId,
        );
      this.recordEvent(now, runId, 'state_changed', { to });
      // FR-29: index the report into FTS at finalize.
      indexRun(this.deps.db, runId, spec.taskName, `${report.summary}\n${report.failureReason ?? ''}`);
      // Unresolved approvals die with the run — never leave stale needs-you items.
      // M1 CLI engine is fail-safe (ADR-020): requests were auto-denied by the
      // child after its grace window; record that resolution honestly.
      this.deps.db
        .prepare(
          `UPDATE approvals SET responded_at=?, response_json=? WHERE run_id=? AND responded_at IS NULL`,
        )
        .run(now, JSON.stringify({ resolvedBy: 'run-finalized', behavior: 'deny', note: 'fail-safe auto-deny (M1 unattended mode)' }), runId);
    });
    tx();

    this.releaseMutex(spec);
    this.pendingApprovals.delete(runId);
    this.notifiedApprovalKeys.delete(runId);
    this.deps.keepAwake?.release(runId);

    // Everything below this line is ADVISORY and runs after the commit above,
    // each hook behind an `await`. Shutdown — or a test's `afterAll` — can
    // close the handle in any of those gaps. The run is already terminal and
    // durable on disk at this point, so once the database is gone there is
    // nothing left for the tail to read or write: stop, rather than throw into
    // a promise nobody is holding. Mid-tail closes are covered per hook below.
    if (!this.dbOpen) return;

    // ---- workforce finalize hooks (plan/AGENT-WORKFORCE-SPEC.md §3) ----
    // ORDER: F2 -> F1 -> F4 -> F8 (memory first, so the others can read it).
    //
    // All four sit AFTER tx() rather than at the spec's literal anchor inside
    // it. Two reasons, both load-bearing:
    //   1. The finalize transaction ends by auto-denying every still-open
    //      approvals row for this run, so an approvals row inserted inside tx
    //      (F1's pair gate, F8's proposal) would be denied the instant it was
    //      written and no human would ever see it.
    //   2. `await import(...)` cannot run inside a synchronous better-sqlite3
    //      transaction at all.
    // They also sit after `releaseMutex`, because F4 and F8 book runs through
    // callbacks that call pump(); a same-repo run booked while the mutex still
    // named this run would be skipped by that pump.

    // F2 shift-handoff: append this occurrence's outcome to the task's
    // memory, so the next occurrence's {{handoff.previous}} can read it.
    // Best-effort — a memory-write failure must never fail an
    // already-finalized run.
    try {
      const { HandoffMemory, handoffFromReport } = await import('./handoff.js');
      const parsed = handoffFromReport(JSON.stringify(report));
      if (parsed) new HandoffMemory(this.deps.db).append({ ...parsed, taskId: spec.taskId, runId }, now);
    } catch (e) {
      this.recordEvent(now, runId, 'note', { handoffError: String(e) });
    }

    // F1 plan-then-execute (spec §F1). See hazard (1) above: this MUST stay
    // outside the transaction or the pair's approval is auto-denied at birth.
    try {
      const opened = this.deps.planExecute?.onPlanRunFinalized(runId, spec.taskId, String(outcome.state), now);
      if (opened) this.deps.broadcast({ type: 'approval.requested', approvalId: opened.approvalId, runId, at: now });
    } catch (e) {
      this.recordEvent(now, runId, 'note', { planExecuteError: String(e) }); // never fail a finalized run
    }

    // F4 sentinel-worker: every finalize is an evaluation, tripped or not.
    // Same boundary as F2/F1/F8 — this hook reads and writes the database from
    // inside an already-finalized run's tail, so a fault here (including the
    // handle closing mid-tail) is a note, never a rejection.
    try {
      this.deps.onSentinelFinalize?.(runId, spec.taskId, JSON.stringify(report), now);
    } catch (e) {
      this.recordEvent(now, runId, 'note', { sentinelError: String(e) }); // advisory; never fails the run
    }

    // F8 self-healing (spec §4 F8). Same hazard (1) as F1 — the proposal's
    // inbox item would be killed before a human ever saw it. Also before
    // clearFailureStreak below, so the streak row is still intact.
    // proposeFrom runs first and self-guards on "was this a diagnostic run",
    // so a diagnostic that timed out mid-write still yields its proposal;
    // onRunFailed refuses to count a diagnostic against its own streak.
    try {
      this.deps.selfHealing?.proposeFrom(runId, spec.taskId, JSON.stringify(report), now);
      if (outcome.state !== 'completed') this.deps.selfHealing?.onRunFailed(spec.taskId, runId, now);
    } catch (e) {
      this.recordEvent(now, runId, 'note', { selfHealingError: String(e) }); // advisory; never fails the run
    }

    // S-40/S-41: consecutive auth failures auto-pause the task after 2
    const failureReason = ('failureReason' in outcome ? outcome.failureReason : undefined) ?? null;
    // The streak bookkeeping is two `await import`s away from the commit, so it
    // carries the same boundary as the hooks above. The PAUSE DECISION itself
    // is unchanged — only its failure mode is, from "reject out of a floating
    // promise" to "record a note".
    try {
      if (failureReason === 'auth') {
        const { recordAuthFailureAndMaybePause } = await import('./policies.js');
        const res = recordAuthFailureAndMaybePause(this.deps.db, spec.taskId);
        if (res.paused) {
          this.deps.notify('auto_paused', `Clockwork paused "${spec.taskName}"`, 'Two consecutive auth failures. Re-login in Claude Code, then re-enable the task.');
          this.deps.safetyJournal.record('preflight_failure', `auto-paused task ${spec.taskId} after ${res.consecutive} auth failures`, runId);
        }
      } else if (outcome.state === 'completed') {
        const { clearFailureStreak } = await import('./policies.js');
        clearFailureStreak(this.deps.db, spec.taskId);
      }
    } catch (e) {
      this.recordEvent(now, runId, 'note', { failureStreakError: String(e) });
    }

    // FR-18/S-43: delivery after persistence; failures become receipts only
    try {
      const { deliverReport } = await import('./delivery-dispatch.js');
      const receipts = await deliverReport(this.deps.dataDir, spec.taskId, taskDeliveryJsonOf(this.deps.db, spec.taskId), {
        runId,
        taskName: spec.taskName,
        state: outcome.state,
        failureReason,
        summary: report.summary,
        branch: report.branch,
        costUsd: report.costUsd,
        turns: report.turns,
        ranLateMs: report.ranLateMs,
        coveredOccurrences: report.coveredOccurrences,
        profile: report.profile ? { name: report.profile.name, slug: report.profile.slug } : null,
      });
      if (receipts.length > 0) {
        report.deliveries = receipts;
        this.deps.db.prepare('UPDATE runs SET report_json=? WHERE id=?').run(JSON.stringify(report), runId);
      }
    } catch (e) {
      this.recordEvent(now, runId, 'note', { deliveryError: String(e) }); // never fail the run (S-43)
    }

    this.deps.broadcast({ type: 'report.ready', runId, at: now });
    this.deps.notify(
      outcome.state === 'completed' ? 'report_ready' : 'run_failed',
      `Clockwork: ${spec.taskName}`,
      outcome.state === 'completed' ? `Completed · $${(outcome.costUsd ?? 0).toFixed(2)} · ${outcome.turns ?? 0} turns` : `Ended ${outcome.state}${'failureReason' in outcome && outcome.failureReason ? ` (${outcome.failureReason})` : ''}`,
    );

    // Agent chains (goal #28): fire downstream tasks waiting on this one.
    try {
      await this.fireChainedTasks(runId, spec, outcome.state, now);
    } catch (e) {
      this.recordEvent(now, runId, 'note', { chainError: String(e) });
    }

    // pump successors waiting on the freed slot/mutex
    this.pump();
  }

  /**
   * Chain firing (S-70/S-71, goal #28; P3 DAG): successors of the completed
   * task fire when their gate is satisfied. Two mechanisms, deliberately
   * different semantics:
   *
   * - legacy `chain_after` column: fires on THIS upstream's trigger state
   *   alone (unchanged shipped behavior — a fan-in through the column fires
   *   on the first completing parent, not when all are ready).
   * - `chain_edges` rows: the child fires only when ALL its parents (edges
   *   plus a legacy parent, if any) satisfy their edge conditions, and only
   *   when the child has no active run. A retried parent completing again
   *   re-fires an idle child with the fresh output — that is new output, not
   *   a duplicate.
   *
   * Prompts materialize {{previous.*}} (the completing run, legacy) and
   * {{runs.<taskId>.*}} (every parent's latest run, explicit). A {{runs.*}}
   * reference to a non-parent, or to a parent with no runs yet, refuses the
   * firing with a named reason instead of rendering "(missing)" into an
   * agent's instructions.
   */
  /**
   * Fire downstream chains for a run that reached terminal state OUTSIDE
   * finalize() — worker-reported completions and sweep-marked losses. Local
   * finalize calls fireChainedTasks directly; these paths settle rows
   * without it, and without this call a worker-finished scan would never
   * start its fix. Same gates, same events, same idempotency.
   */
  public async fireDownstream(runId: string, spec: JobSpec, terminalState: string): Promise<void> {
    await this.fireChainedTasks(runId, spec, terminalState, this.deps.clock.now());
  }

  private async fireChainedTasks(
    runId: string,
    upstreamSpec: JobSpec,
    terminalState: string,
    now: number,
  ): Promise<void> {
    const { renderChainPrompt, upstreamRefs, chainChildren, chainParents, normalizeChainOn, pathExists } = await import('./templates.js');
    // budget_exceeded counts as a usable finish everywhere chains run: the
    // run produced output (summary, transcript, possibly commits) before the
    // cap stopped it, so downstream reads it like a completion. Failed,
    // timed_out and cancelled carry no such promise and never fire
    // completed-gated children.
    const triggerOk = terminalState === 'completed' || terminalState === 'budget_exceeded';
    const anyTerminal = ['completed', 'failed', 'timed_out', 'cancelled', 'budget_exceeded'].includes(terminalState);
    const gateOk = (on: string): boolean => (on === 'any_terminal' ? anyTerminal : triggerOk);

    const latestReport = (taskId: string): { report_json: string | null } | undefined =>
      this.deps.db
        .prepare(
          `SELECT report_json FROM runs WHERE task_id=? ORDER BY COALESCE(ended_at, scheduled_for) DESC LIMIT 1`,
        )
        .get(taskId) as unknown as { report_json: string | null } | undefined;

    const latestState = (taskId: string): string | null => {
      const r = this.deps.db
        .prepare(`SELECT state FROM runs WHERE task_id=? ORDER BY COALESCE(ended_at, scheduled_for) DESC LIMIT 1`)
        .get(taskId) as unknown as { state: string } | undefined;
      return r?.state ?? null;
    };

    const childActive = (taskId: string): boolean =>
      !!(this.deps.db
        .prepare(`SELECT id FROM runs WHERE task_id=? AND state IN ('queued','preparing','running','finalizing','waiting_approval') LIMIT 1`)
        .get(taskId) as unknown as { id: string } | undefined);

    // Dedupe: a child reachable through both mechanisms fires once, through
    // the edge path (all-parents semantics) when it has edge parents.
    const seen = new Set<string>();
    const successors = chainChildren(this.deps.db, upstreamSpec.taskId).filter((s) => {
      const row = this.deps.db.prepare('SELECT enabled FROM tasks WHERE id=?').get(s.childId) as any;
      return row && Number(row.enabled) === 1;
    });
    if (successors.length === 0) return;

    for (const succ of successors) {
      if (seen.has(succ.childId)) continue;
      seen.add(succ.childId);
      const taskRow = this.deps.db.prepare('SELECT * FROM tasks WHERE id=?').get(succ.childId) as unknown as Record<string, unknown>;
      if (!taskRow) continue;
      const rawPrompt = String(taskRow.prompt ?? '');

      if (succ.via === 'column') {
        // Legacy path, byte-for-byte the old semantics (including the
        // 'success'-as-completed normalization, now in one place).
        if (!gateOk(normalizeChainOn((taskRow as any).chain_on ?? 'completed'))) {
          this.recordEvent(now, runId, 'chain_skipped', {
            successor: succ.childId,
            reason: `upstream ended '${terminalState}', chain_on='${(taskRow as any).chain_on ?? 'completed'}'`,
          });
          continue;
        }
        const materializedPrompt = rawPrompt.includes('{{previous')
          ? renderChainPrompt(rawPrompt, latestReport(upstreamSpec.taskId))
          : rawPrompt;
        this.enqueueChainedRun(taskRow, materializedPrompt, runId, upstreamSpec, terminalState, now, pathExists);
        continue;
      }

      // Edge path: every parent must satisfy its own edge condition.
      const parents = chainParents(this.deps.db, succ.childId);
      const parentStates = new Map(parents.map((p) => [
        p.parentId,
        p.parentId === upstreamSpec.taskId ? terminalState : latestState(p.parentId),
      ] as const));
      const gateHit = (on: string, st: string | null): boolean =>
        st !== null && (on === 'any_terminal'
          ? ['completed', 'failed', 'timed_out', 'cancelled', 'budget_exceeded'].includes(st)
          : st === 'completed' || st === 'budget_exceeded');
      const unready = parents.filter((p) => !gateHit(p.on, parentStates.get(p.parentId) ?? null));
      if (unready.length > 0) {
        const waiting = unready.filter((p) => parentStates.get(p.parentId) === null);
        this.recordEvent(now, runId, waiting.length > 0 ? 'chain_waiting' : 'chain_skipped', {
          successor: succ.childId,
          reason:
            waiting.length > 0
              ? `waiting on ${waiting.map((p) => p.parentId).join(',')} — no runs yet`
              : `gate failed for ${unready.map((p) => p.parentId).join(',')}`,
        });
        continue;
      }
      if (childActive(succ.childId)) {
        // No transaction around this check: none is needed. Past the single
        // `await import` at the top of this function, the per-successor path
        // (check → render → insert, all synchronous better-sqlite3) runs to
        // completion without yielding, so two parents finalizing "together"
        // still execute sequentially — the second sees the first's queued row.
        // True parallelism would need threads, which this process has none of.
        this.recordEvent(now, runId, 'chain_skipped', {
          successor: succ.childId,
          reason: 'child already has an active run — not double-firing',
        });
        continue;
      }
      // Validate {{runs.*}} references before execution: unknown ids and
      // parents with no runs yet refuse loudly here, never as agent input.
      const refs = upstreamRefs(rawPrompt);
      const parentIds = new Set(parents.map((p) => p.parentId));
      const badRef = refs.find((id) => !parentIds.has(id));
      if (badRef) {
        this.recordEvent(now, runId, 'chain_skipped', {
          successor: succ.childId,
          reason: `references unknown upstream task '${badRef}' — not a parent of this task`,
        });
        continue;
      }
      const upstreamByTask = new Map<string, { report_json: string | null } | undefined>();
      const missing: string[] = [];
      for (const p of parents) {
        const rep = latestReport(p.parentId);
        if (!rep) missing.push(p.parentId);
        upstreamByTask.set(p.parentId, rep);
      }
      const missingReferenced = missing.filter((id) => refs.includes(id));
      if (missingReferenced.length > 0) {
        this.recordEvent(now, runId, 'chain_skipped', {
          successor: succ.childId,
          reason: `references tasks with no runs yet: ${missingReferenced.join(',')}`,
        });
        continue;
      }
      const materializedPrompt =
        rawPrompt.includes('{{previous') || rawPrompt.includes('{{runs.')
          ? renderChainPrompt(rawPrompt, latestReport(upstreamSpec.taskId), 12_000, upstreamByTask)
          : rawPrompt;
      this.enqueueChainedRun(taskRow, materializedPrompt, runId, upstreamSpec, terminalState, now, pathExists);
    }
  }

  /** Shared tail of both firing paths: preflight, insert, event. */
  private enqueueChainedRun(
    taskRow: Record<string, unknown>,
    materializedPrompt: string,
    runId: string,
    upstreamSpec: JobSpec,
    terminalState: string,
    now: number,
    pathExists: (p: string) => boolean,
  ): void {
    // Repo preflight for the successor (fail loudly, never half-fire). This
    // records an event on the UPSTREAM run and notifies — failRun() would be
    // a no-op here because the upstream run is already terminal, which used
    // to drop the successor silently.
    const repoPath = (taskRow.repo_path as string | null) ?? '';
    if (repoPath && !pathExists(repoPath)) {
      this.recordEvent(now, runId, 'chain_skipped', {
        successor: String(taskRow.id),
        reason: `successor repo missing: ${repoPath}`,
      });
      this.deps.notify('chain_preflight', 'Chained task not fired', `Successor "${taskRow.name}" repo missing: ${repoPath}`);
      return;
    }
    const spec = this.buildChainedSpec(taskRow, runId, materializedPrompt, now);
    // Carry the upstream event context (if any) so {{event.*}} still resolves
    // in chained successors fired by a trigger.
    const upEv = (upstreamSpec as unknown as { event?: unknown }).event;
    if (upEv) (spec as unknown as { event?: unknown }).event = upEv;
    this.deps.db
      .prepare(
        `INSERT INTO runs (id, task_id, jobspec_json, state, state_changed_at, scheduled_for, worker_id) VALUES (?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(spec.runId, taskRow.id, JSON.stringify(spec), now, now, (spec as any).workerId ?? null);
    this.recordEvent(now, spec.runId, 'state_changed', {
      to: 'queued',
      via: 'chain',
      upstreamRunId: runId,
      upstreamState: terminalState,
    });
    noteWorkerFallback(this.deps.db, spec.runId, taskRow as any, (spec as any).workerId ?? null, now);
  }

  /** Build a JobSpec for a chain-triggered task (reuses scheduler's builder). */
  private buildChainedSpec(succ: Record<string, unknown>, upstreamRunId: string, prompt: string, now: number): JobSpec {
    const row = { ...succ, prompt } as unknown as Parameters<typeof buildJobSpec>[1];
    return buildJobSpec(newId(), row, now, now, this.deps.db);
  }

  failRun(runId: string, reason: string, message: string, now: number): void {
    const r = this.getRun(runId);
    if (!r || ['completed','failed','cancelled','budget_exceeded','timed_out'].includes(r.state)) return;
    // Mask before the length cap: maskSecrets can grow a credential-shaped
    // substring, and a raw git/spawn error can otherwise land in the report,
    // the journal, and the notification.
    const safeMessage = maskSecrets(message).slice(0, FAIL_RUN_MESSAGE_MAX);
    this.deps.safetyJournal.record('preflight_failure', `${reason}: ${safeMessage}`, runId);
    this.deps.db
      .prepare('UPDATE runs SET state=?, state_changed_at=?, ended_at=?, outcome_reason=?, report_json=? WHERE id=?')
      .run('failed', now, now, reason, JSON.stringify(this.preflightReport(r, reason, safeMessage, now)), runId);
    this.recordEvent(now, runId, 'state_changed', { to: 'failed', reason });
    this.deps.notify('run_failed', 'Clockwork run failed', `${reason}: ${safeMessage}`);
    const spec = JSON.parse(r.jobspec_json) as JobSpec;
    this.releaseMutex(spec);
    this.deps.keepAwake?.release(runId);
    this.pump();
  }

  transition(runId: string, to: RunState, at: number): void {
    const r = this.getRun(runId);
    if (!r) throw new Error(`unknown run ${runId}`);
    assertTransition(r.state as RunState, to);
    this.deps.db
      .prepare('UPDATE runs SET state=?, state_changed_at=? WHERE id=?')
      .run(to, at, runId);
    this.recordEvent(at, runId, 'state_changed', { to });
    this.deps.broadcast({ type: 'run.state_changed', runId, state: to, at });
  }

  cancel(runId: string): boolean {
    const r = this.getRun(runId);
    if (!r) return false;
    const now = this.deps.clock.now();
    if (r.state === 'queued') {
      this.transition(runId, 'cancelled', now);
      this.releaseMutex(JSON.parse(r.jobspec_json));
      this.pump();
      return true;
    }
    if (['preparing','running','waiting_approval','finalizing'].includes(r.state)) {
      this.killGroupIdentityVerified(r);
      this.finalize(runId, { state: 'cancelled' }).catch((e) => this.onFinalizeError(runId, e));
      return true;
    }
    return false;
  }

  /**
   * Forward a human decision into the LIVE run's child process (S-51/S-52).
   * Returns false when the run is gone or the child's decision window closed.
   */
  respondToChild(runId: string, reqId: string, allow: boolean): boolean {
    const child = this.liveChildren.get(runId);
    if (!child || !child.stdin?.writable) return false;
    try {
      const msg = allow
        ? { t: 'decision', reqId, behavior: 'allow' }
        : { t: 'decision', reqId, behavior: 'deny', message: 'Denied by operator from the inbox.' };
      child.stdin.write(JSON.stringify(msg) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Reachable approvals (ADR-036): the ONE place a human decision is ever
   * recorded, whichever surface it came from (the local API route, or a
   * Telegram inline-keyboard tap). CAS on responded_at (S-57, first writer
   * wins) → forward to the live child if one is still holding the decision
   * window open → broadcast → journal a remote_decision for non-local
   * sources. Both callers get identical CAS/forwarding/broadcast behaviour by
   * construction, since there is exactly one code path.
   */
  respondToApproval(
    approvalId: string,
    decision: ApprovalDecision,
    source: RespondSource,
    extra?: Record<string, unknown>,
  ): RespondResult {
    const now = this.deps.clock.now();
    const responseJson = JSON.stringify({ ...(extra ?? {}), decision, source });
    const upd = this.deps.db
      .prepare(`UPDATE approvals SET responded_at=?, response_json=? WHERE id=? AND responded_at IS NULL`)
      .run(now, responseJson, approvalId);
    if (upd.changes === 0) {
      const exists = this.deps.db.prepare('SELECT id FROM approvals WHERE id=?').get(approvalId);
      return { status: exists ? 'already_resolved' : 'not_found' };
    }

    // Forward into the live run when the child's decision window is still open.
    let forwarded = false;
    let hadReqId = false;
    let runId: string | null = null;
    try {
      const row = this.deps.db.prepare('SELECT run_id, payload_json FROM approvals WHERE id=?').get(approvalId) as any;
      if (row) {
        runId = row.run_id;
        const payload = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json ?? {};
        if (payload.reqId) {
          hadReqId = true;
          forwarded = this.respondToChild(row.run_id, String(payload.reqId), decision === 'approved');
        }
      }
    } catch {
      /* forwarding best-effort; the CAS record stands either way */
    }

    if (source.kind === 'telegram') {
      this.deps.safetyJournal.record(
        'remote_decision',
        `telegram user ${source.userId} in chat ${source.chatId}: ${decision === 'approved' ? 'allow' : 'deny'}`,
        runId ?? undefined,
      );
    }
    this.deps.broadcast({ type: 'approval.responded', approvalId, runId, decision, source: source.kind, at: now });
    this.pump();

    // A reqId means the child was actively holding a decision window open for
    // this exact approval; if respondToChild couldn't reach it, the decision
    // is durably recorded but nothing live received it (S-51/S-52 doc above).
    if (hadReqId && !forwarded) return { status: 'run_gone', forwarded: false };
    return { status: 'resolved', forwarded };
  }

  // ---------- supervision primitives ----------
  private runOwnsPgid(r: RunRow): boolean {
    if (!r.pgid || r.pgid <= 1) return false;
    if (r.pgid === daemonPgid()) return false;
    return runPsPids().some((line) => lineOwnsRun(line, r.pgid!, r.id));
  }

  /** Live pgid that still belongs to this run, or a ps lookup if the stored pid was reused. */
  private ownedLiveRunnerPgid(r: RunRow): number | null {
    if (r.pgid && isGroupAlive(r.pgid) && this.runOwnsPgid(r)) return r.pgid;
    const found = findRunnerPgidForRun(r.id);
    if (found && isGroupAlive(found)) return found;
    return null;
  }

  private preflightReport(r: RunRow, reason: string, message: string, now: number): Record<string, unknown> {
    let spec: Partial<JobSpec> = {};
    try {
      spec = JSON.parse(r.jobspec_json) as JobSpec;
    } catch {
      spec = {};
    }
    return {
      runId: r.id,
      taskId: r.task_id,
      taskName: spec.taskName ?? r.task_id,
      profile: spec.profile ? { slug: spec.profile.slug, name: spec.profile.name, color: spec.profile.color, glyph: spec.profile.glyph } : null,
      engine: spec.engine ?? 'cli',
      cliVersion: null,
      state: 'failed',
      failureReason: reason,
      summary: `${reason}: ${message}`,
      // Only a branch this run actually created. spec.branch is the planned
      // name and is present even when preflight failed or the task has no repo.
      branch: r.branch,
      baseSha: null,
      committedSomething: false,
      sandboxed: null,
      worktreeState: null,
      diffStat: [],
      artifacts: [],
      transcriptPath: null,
      costUsd: r.cost_usd ?? 0,
      turns: r.turns ?? 0,
      startedAt: r.started_at,
      endedAt: now,
    };
  }

  private killGroupIdentityVerified(r: RunRow): boolean {
    if (!r.pgid) return false;
    const pgid: number = r.pgid;
    try {
      // identity check: the pgid must still belong to our runner-child command line
      const psOut = runPsPids();
      const ours = psOut.some((l) => l.includes(String(pgid)) && l.includes('runner-child'));
      process.kill(-pgid, 'SIGTERM'); // group kill; never a bare pid (arch §7.6)
      setTimeout(() => {
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {}
      }, 5_000);
      if (!ours) {
        this.deps.safetyJournal.record('orphan_terminated', `pgid=${pgid}`, r.id);
      }
      return true;
    } catch {
      /* already dead */
      return false;
    }
  }

  private releaseMutex(spec: JobSpec): void {
    if (spec.repoPath && this.repoMutex.get(spec.repoPath) === spec.runId) {
      this.repoMutex.delete(spec.repoPath);
    }
  }

  /**
   * BYOK credential resolution (ADR-027/028; delivery moved to stdin under
   * ADR-035 — see spawnChild). Resolved lazily at spawn in the daemon process;
   * the secret is held in a local and never written to the jobspec file, env,
   * a log line, or recordEvent/journal.
   *
   * Returns null when the task is not a BYOK task at all (spawnChild uses that
   * to decide whether to write a 'credential' message — never for a non-BYOK
   * run). Returns an object with empty fields when the task IS a BYOK task but
   * resolution fails (config missing, env var unset, keychain miss) — the
   * child still gets an explicit 'credential' message, so it fails fast with
   * the same auth error as before rather than waiting out the no-message
   * timeout.
   */
  private resolveByokCredential(spec: JobSpec): { byokKey: string; byokBaseUrl: string } | null {
    const byokId = spec.byokId;
    if (!byokId) return null;
    try {
      const store = new ByokStore({ db: this.deps.db });
      const cfg = store.get(byokId);
      if (!cfg) return { byokKey: '', byokBaseUrl: '' };
      const byokBaseUrl = store.baseUrlFor(cfg);
      let byokKey = '';
      if (cfg.auth === 'env' && cfg.env_var && process.env[cfg.env_var]) {
        byokKey = process.env[cfg.env_var] as string;
      } else if (cfg.auth === 'keychain') {
        try {
          byokKey = keychainGet(cfg.id);
        } catch { /* absent key → runner fails fast with auth */ }
      }
      return { byokKey, byokBaseUrl };
    } catch {
      return { byokKey: '', byokBaseUrl: '' };
    }
  }

  getRun(id: string): RunRow | undefined {
    // Child-exit events can race daemon shutdown (db closed first) on slow CI.
    if (!this.dbOpen) return undefined;
    return this.deps.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as unknown as RunRow | undefined;
  }

  /**
   * Is the sqlite handle still usable?
   *
   * The daemon (and every test's `afterAll`) closes the database while work
   * scheduled before shutdown can still be in flight — `pump()` above and
   * `getRun()` have always had to ask this. `finalize()`'s post-commit tail
   * asks it too, because every hook in that tail sits behind an `await`.
   */
  private get dbOpen(): boolean {
    return (this.deps.db as unknown as { open?: boolean }).open !== false;
  }

  private recordEvent(at: number, runId: string, kind: string, data: unknown): void {
    // Most callers are `catch` blocks whose whole job is "record it and carry
    // on", and several of them run after `finalize()` has already committed,
    // behind an `await`. If the handle closed during that await there is
    // nowhere for the row to go, and THROWING here converts a benign teardown
    // race into an unhandled rejection with no caller left to catch it — the
    // suite then exits non-zero with every test passing.
    //
    // Only the closed handle is silent. A write that fails for any other
    // reason (constraint, disk, corruption) still throws, so a real fault
    // surfaces instead of being swallowed.
    if (!this.dbOpen) return;
    this.deps.db
      .prepare('INSERT INTO events (at, run_id, kind, data_json) VALUES (?, ?, ?, ?)')
      .run(at, runId, kind, JSON.stringify(data));
  }

  /**
   * Last net under a FLOATING `finalize()`.
   *
   * `finalize()` is fired and forgotten from five places (child close, the
   * heartbeat watchdog, the timeout watchdog, the child's outcome message and
   * `cancel()`), so a rejection there has no caller and becomes an unhandled
   * rejection that reddens the whole process. This handler is that caller.
   *
   * It must not be able to throw. The discrimination is on `db.open`, never on
   * the error text: with the handle closed the run row is already terminal and
   * durable, and there is no table left to write to. The text test below only
   * chooses the CHANNEL for the residual case — an error that is not the
   * closed-handle error still gets a voice on stderr, the one surface that
   * outlives `db.close()`.
   */
  private onFinalizeError(runId: string, e: unknown): void {
    if (!this.dbOpen) {
      if (!/database connection is not open/i.test(String(e))) {
        console.error(`[clockwork] finalize(${runId}) failed after the database closed:`, e);
      }
      return;
    }
    try {
      this.recordEvent(this.deps.clock.now(), runId, 'finalize_error', { error: String(e) });
    } catch (writeError) {
      console.error(`[clockwork] finalize(${runId}) failed and the event write failed too:`, e, writeError);
    }
  }

  coveredOccurrences(scheduleId: string | null): number[] {
    if (!scheduleId) return [];
    const rows = this.deps.db
      .prepare(`SELECT occurrence_at FROM schedule_occurrences WHERE schedule_id=? AND disposition='coalesced' ORDER BY occurrence_at DESC LIMIT 50`)
      .all(scheduleId) as unknown as Array<{ occurrence_at: number }>;
    return rows.map((r) => r.occurrence_at);
  }

  /** What the child reported before spawning its engine; null for runs that predate the protocol message. */
  private sandboxedFor(runId: string): boolean | null {
    const row = this.deps.db
      .prepare(`SELECT data_json FROM events WHERE run_id=? AND kind='sandbox_status' ORDER BY at DESC LIMIT 1`)
      .get(runId) as { data_json: string } | undefined;
    if (!row) return null;
    try {
      const d = JSON.parse(row.data_json) as { enabled?: unknown };
      return typeof d.enabled === 'boolean' ? d.enabled : null;
    } catch {
      return null;
    }
  }

  approvalsFor(runId: string): Array<{ id: string; kind: string; requestedAt: number }> {
    return (this.deps.db
      .prepare('SELECT id, kind, requested_at FROM approvals WHERE run_id=?')
      .all(runId) as unknown as Array<{ id: string; kind: string; requested_at: number }>).map((a) => ({ id: a.id, kind: a.kind, requestedAt: a.requested_at }));
  }

  // ---------- recovery (S-30/S-31/S-81/S-33) ----------
  recoverySweep(): { requeued: number; orphanedTerminated: number; quarantinedWorktrees: string[] } {
    const now = this.deps.clock.now();
    let requeued = 0;
    let orphaned = 0;

    // S-30: transient states with no child → back to queued (idempotent)
    const transient = this.deps.db
      .prepare(`SELECT * FROM runs WHERE state IN ('queued') `)
      .all() as unknown as RunRow[];
    requeued = transient.length; // queued rows are simply re-pumped

    // preparing rows: a leftover worktree is reused on the next start (S-30).
    // A child that was already spawned is an orphan even if the running write
    // never landed — requeueing that row would start a second run beside it.
    const prep = this.deps.db.prepare(`SELECT * FROM runs WHERE state='preparing'`).all() as unknown as RunRow[];
    const started: RunRow[] = [];
    for (const r of prep) {
      const pgid = r.pgid ?? findRunnerPgidForRun(r.id);
      if (pgid || r.pid) {
        started.push({ ...r, pgid: pgid ?? r.pgid });
        continue;
      }
      this.deps.db.prepare('UPDATE runs SET state=?, state_changed_at=? WHERE id=?').run('queued', now, r.id);
      requeued++;
    }

    // S-31: running/waiting/finalizing rows, plus preparing rows whose child
    // already spawned — terminate orphans, journal-based reports
    const actives = [
      ...started,
      ...(this.deps.db
        .prepare(`SELECT * FROM runs WHERE state IN ('running','waiting_approval','finalizing')`)
        .all() as unknown as RunRow[]),
    ];
    for (const r of actives) {
      // Kill only a live group that still identifies as this run's
      // runner-child. A reused pid must not take down an unrelated process,
      // including on the historical S-31 running/waiting/finalizing path.
      const ownedPgid = this.ownedLiveRunnerPgid(r);
      if (ownedPgid && this.killGroupIdentityVerified({ ...r, pgid: ownedPgid })) {
        orphaned++;
        this.deps.safetyJournal.record('orphan_terminated', `pgid=${ownedPgid}`, r.id);
        this.deps.notify('run_failed', 'Clockwork run interrupted', 'The daemon restarted during this run; the runner was terminated (orphaned).');
      } else {
        // ps failed, the stored pid was reused, or the runner-child already
        // exited. A leftover group whose runner-child is gone is not killed.
        this.deps.safetyJournal.record('orphan_not_terminated', `pgid=${r.pgid ?? '?'}`, r.id);
        this.deps.notify('run_failed', 'Clockwork run interrupted', 'The daemon restarted during this run; it was marked orphaned. No matching runner process was terminated.');
      }
      this.deps.db
        .prepare('UPDATE runs SET state=?, state_changed_at=?, ended_at=?, outcome_reason=? WHERE id=?')
        .run('failed', now, now, 'orphaned', r.id);
      this.recordEvent(now, r.id, 'state_changed', { to: 'failed', reason: 'orphaned' });
    }

    // S-33: orphan worktree reconciliation — quarantine list, NEVER auto-delete
    const quarantined = this.reconcileWorktrees();

    this.pump();
    return { requeued, orphanedTerminated: orphaned, quarantinedWorktrees: quarantined };
  }

  private reconcileWorktrees(): string[] {
    const root = path.join(this.deps.dataDir, 'worktrees');
    const known = new Set<string>(
      (this.deps.db.prepare(`SELECT worktree_path FROM runs WHERE worktree_path IS NOT NULL AND state IN ('preparing','running','waiting_approval','finalizing','queued')`).all() as unknown as any[])
        .map((r: any) => r.worktree_path as string),
    );
    const orphans: string[] = [];
    if (!existsSync(root)) return orphans;
    for (const taskDir of listDirs(root)) {
      for (const runDir of listDirs(taskDir)) {
        if (!known.has(runDir)) orphans.push(runDir);
      }
    }
    return orphans;
  }
}

const GRACE_NOTE_TOLERANCE_MS = 120_000;

/** Exported for the Telegram inbound poller's per-task trust check (ADR-036). */
export function taskDeliveryJsonOf(db: DB, taskId: string): string {
  const r = db.prepare('SELECT delivery_json FROM tasks WHERE id=?').get(taskId) as any;
  return r?.delivery_json ?? '{}';
}

/** Best-effort human-readable form of a tool's input, before masking/truncation. */
function extractCommandSummary(input: unknown): string {
  if (input && typeof input === 'object') {
    const i = input as Record<string, unknown>;
    if (typeof i.command === 'string') return i.command;
    try {
      return JSON.stringify(input);
    } catch {
      return String(input);
    }
  }
  return String(input ?? '');
}

function listDirs(p: string): string[] {
  try {
    return readdirAbs(p);
  } catch {
    return [];
  }
}

function readdirAbs(dir: string): string[] {
  const out: string[] = [];
  try {
    const entries = readDirEntries(dir);
    for (const e of entries) {
      const full = path.join(dir, e);
      if (isDirectory(full)) out.push(full);
    }
  } catch {}
  return out;
}

import { readdirSync, statSync, appendFileSync } from 'node:fs';
function readDirEntries(dir: string): string[] {
  return readdirSync(dir);
}
function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function appendEventFile(runDir: string, obj: unknown): void {
  try {
    mkdirSync(runDir, { recursive: true });
    appendFileSync(path.join(runDir, 'stream.jsonl'), JSON.stringify(obj) + '\n');
  } catch {}
}
function runPsPids(): string[] {
  // -ww: do not truncate long runner-child command lines, or the run id falls off.
  const r = spawnSyncCapture('/bin/ps', ['-ww', '-eo', 'pgid,pid,command']);
  return r.split('\n');
}

function daemonPgid(): number | null {
  const r = spawnSyncCapture('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)]).trim();
  const pgid = parseInt(r, 10);
  return Number.isFinite(pgid) ? pgid : null;
}

function parsePsPgid(line: string): number | null {
  const pgid = parseInt(line.trim().split(/\s+/)[0] ?? '', 10);
  return Number.isFinite(pgid) ? pgid : null;
}

function commandHasToken(command: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9._-])${escaped}(?:[^A-Za-z0-9._-]|$)`).test(command);
}

function lineOwnsRun(line: string, pgid: number, runId: string): boolean {
  if (parsePsPgid(line) !== pgid) return false;
  if (!line.includes('runner-child')) return false;
  return commandHasToken(line, runId) || line.includes(`${path.sep}runs${path.sep}${runId}${path.sep}`);
}
function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolve spawn success/failure. The 'error' listener also keeps ENOENT from crashing the daemon. */
function waitForChildSpawn(child: ChildProcess): Promise<{ ok: true } | { ok: false; error: Error }> {
  return new Promise((resolve) => {
    const onSpawn = () => {
      child.off('error', onError);
      resolve({ ok: true });
    };
    const onError = (error: Error) => {
      child.off('spawn', onSpawn);
      resolve({ ok: false, error });
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

/**
 * Find a detached runner-child whose argv names this run, for the crash window
 * after spawn and before pid/pgid were written.
 */
function findRunnerPgidForRun(runId: string): number | null {
  const self = daemonPgid();
  for (const line of runPsPids()) {
    const pgid = parsePsPgid(line);
    if (pgid == null || pgid <= 1 || pgid === self) continue;
    if (!lineOwnsRun(line, pgid, runId)) continue;
    return pgid;
  }
  return null;
}
function spawnSyncCapture(bin: string, args: string[]): string {
  const r = spawnSync(bin, args, { encoding: 'utf8' });
  return r.stdout ?? '';
}/** SHA of the first commit on HEAD's history — diffstat baseline in fresh worktrees. */
function initialShaOf(worktreePath: string): string | null {
  const r = runGit(['rev-list', '--max-parents=0', 'HEAD'], worktreePath, 30_000, true);
  const lines = r.out.trim().split('\n').filter(Boolean);
  return lines[lines.length - 1] ?? null;
}

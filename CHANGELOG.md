# Changelog

Every entry says what changed and, where it matters, what is still not true.
That is the same rule the README and the honesty test suite hold each other to
(`packages/daemon/test/claims-honesty.test.ts`): a release note that oversells
is a red build here, not a marketing choice.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Preflight and spawn-failure reports no longer copy a planned branch that
  was never created, so `clockwork open` does not suggest checking out a
  missing branch. Failure text is passed through `maskSecrets` and capped
  before it is stored. Proof-of-work `redactPaths` also strips the repo path,
  worktree path, and branch from the summary and failure text, including the
  resolved path and the unresolved macOS `/var` or `/tmp` spelling.
- A failed `git worktree add` that leaves a directory behind keeps git's
  stderr on the S-38 retry instead of replacing it with a generic leftover
  refusal. A crash-recovery leftover that is refused still fails immediately:
  waiting 10s cannot make a locked, dirty, or mismatched leftover reusable.
- Recovery of `running`, `waiting_approval`, and `finalizing` rows kills a
  process group only when it still identifies as that run's `runner-child`.
  A reused pid is left alone; a leftover group whose runner-child has already
  exited is not killed; a genuine orphaned runner is still terminated. The
  sweep journals `orphan_terminated` and tells the user the runner was
  terminated only when that kill ran. Recovery marks the row orphaned and
  does not write a journal-based `report_json`.
- Disabling git hooks for a Clockwork run no longer writes `core.hooksPath`
  or `extensions.worktreeConfig` into the user's repository. Run and daemon
  git in the worktree set `core.hooksPath=/dev/null` (S-84), including
  `git push`. Bare, submodule, and `core.worktree` layouts keep working.
- Recovery reports an orphan as terminated only when the group kill was
  sent. Startup journaling no longer records `orphan_terminated` when the
  sweep only quarantined worktrees.
- A failed `git worktree add -b` reports that command's stderr. The fallback
  checkout runs only when the branch already existed, so a lock failure is
  not replaced by `invalid reference` and a hook failure is not replaced by
  `already exists`.
- Recover a run interrupted during `preparing` after a successful
  `git worktree add`, but only reuse a leftover that is unlocked, indexed,
  and clean. A locked, dirty, mismatched, or in-progress leftover fails
  closed as `worktree_error`. A failed add in the same start still follows
  S-38.
- If the daemon dies after the runner child spawned but before the row was
  marked `running`, terminate that orphan only when the process still belongs
  to the run, and do not start a second run.
- Keep the daemon alive when a runner child cannot be spawned; the run fails
  as `spawn_failed` with a report.

## [0.14.2] — 2026-12-28

### Fixed

- Recover scheduled bookings when the daemon is interrupted between claiming a
  due booking and inserting its run. A process-kill regression exercises recovery
  across restarts. This does not promise exactly-once external agent effects.
- Keep the daemon alive when a completion chime fails to launch (including a
  missing or non-executable audio player). The completed run and report remain
  available; the chime is best-effort.

### Maintenance

- Move macOS CI and release builds to the macOS 15 hosted image. Repair test
  fixtures so the real recurring-preview response and timezone checks run cleanly.

## [0.14.1] — 2026-09-29

A pre-launch check of every 0.13 and 0.14 feature, run live against two
daemons, found four things 0.14.0 shipped broken and one hole that `main`
had opened since. Each one below has a test that failed before its fix.

### Fixed

- **Worker pairing could not be finished.** 0.14.0 described an
  init/claim/approve ceremony, and nothing in the product performed the
  claim: only a test called `/workers/pairing/claim`. The worker's
  Settings › Workers now shows its key (or creates one), takes the primary's
  URL and pairing code, and signs the claim itself. The key never leaves the
  worker. The whole pairing now runs by clicks, and `docs/workers.md` names
  the real control at each step.
- **Settings › Workers hid its own inputs.** Several fields shared one grid
  cell, so the key input sat on top of the name input and the token on top
  of the join URL. Mouse users could not start pairing or join. A browser
  check now hit-tests every input on that screen.
- **Plain-English scheduling was wrong outside UTC.** The parser built its
  reference time in UTC and read it back in local time, so on a Mac in India
  after 18:30 "tomorrow 9am" meant the day after tomorrow, and in a US
  morning it meant today. The file's own comment claimed the opposite. A
  second fault made "every 15 minutes" refuse between 1 and 5 AM. Worse,
  "every 2 hours" booked a daily job and showed it with a green tick. Hour
  and multi-day steps now refuse with a pointer to a rule that works. The UI
  suite now also runs under Los Angeles and Kolkata time in CI.
- **Calendar Undo always failed** with "Undo failed: validation". It sent
  `null` where the schema takes an absent field, and the tests mocked the
  API, so they never met the real schema. They now run the Undo payload
  through it.
- **A run on a worker could read the worker's token** (`worker.json`, added
  on `main` after 0.14.0, never released). It is now on the sandbox deny
  list next to the worker key.
- **Wrapped transcript lines overlapped the next line** until you scrolled.
  A cut transcript now says "Showing the last 400 of N lines".
- **The `clockwork` CLI was not on your PATH** after a Homebrew install, and
  `--help` failed before the app had first run. The app now ships a wrapper
  that uses its own bundled Node, and the cask links it. `clockwork runs`
  shows task names instead of ids, and short ids no longer collide.
- **Pack key rotation could never be detected.** `key_changed` was keyed on
  a hash of the key, so a new key never matched an old entry. It is now keyed
  on the publisher.
- `ssh://` GitHub remotes get the SSH hint instead of "not a github.com URL".
  A queued run waiting for a worker says so, instead of "starting soon".

### Added

- **Overlap policy in the composer and in Tasks › Edit.** Skip or Queue,
  with what each does when the last run is still going or waiting for you.
  It was a hidden default before.
- **Tabbed Settings**, with worker join and the GitHub webhook secret
  settable in the app.

### Still not true

- The build is not notarised, and updates are manual.
- No task can run in Docker. The runner and its limits are tested; nothing
  selects it.
- Approvals that hold are a Claude Code feature. The other engines have no
  permission hook.

## [0.14.0] — 2026-09-26

### Added

- **One-click PRs from reports** (PAT-only, no `gh` CLI): push plus GitHub
  REST create with duplicate detection, empty/SSH/non-GitHub refusals, and
  an inline confirm. PAT lives 0600, never in git config, logs, or the
  sandbox (delivery-creds.json joined the deny list with it).
- **Natural-language scheduling** in the composer ("every Mon 2am",
  "weekdays at 9"): live interpretation with confidence and named
  assumptions, daemon-backed next-runs preview, explicit Apply into the same
  builder state. Composer shapes only; ambiguity refuses with guidance.
- **Drag/drop calendar rescheduling** with pre-release preview, Undo (which
  refuses over intervening edits), and loud refusals where a move is
  meaningless. Same validated PATCH path as the composer.
- **DAG pipelines** beside linear chains: fan-out/fan-in edges with
  all-parents gates, `{{runs.<id>}}` explicit binding under a shared context
  budget, waiting/skipped events, and a Tasks › Pipelines view with parent
  management. Linear semantics unchanged.
- **Multi-machine workers**: ed25519 pairing ceremony (init/claim/approve),
  bearer tokens, heartbeat with silence sweep (`worker_lost`, never silent
  completion), required-vs-preferred pins, atomic pull/complete/decline
  protocol, crash-resuming worker agent, Settings › Workers.
- **`clockwork` terminal CLI**: status/runs/show/tasks/queue/agents/
  approvals/approve/run/open/workers/pack, human tables plus `--json` with
  stable exit codes.
- **Signed template packs** (`clockwork.pack.v1`, TOFU trust, whole-pack red
  gate, disabled arrival, no-downgrade versions, honest uninstall), with
  `clockwork pack` commands and a Tasks › Packs section.

### Fixed

- Worker-reported completions now fire downstream chains and pump (they
  previously settled silently with successors never starting).
- Sandbox deny list covers the worker private key and pack trust pins.

## [0.13.0] — 2026-09-23

### Added

- **Keyboard-first inbox triage.** `j`/`k` move between runs, `e` expands the
  transcript, `x` closes — no mouse needed, ignored while typing.
- **Virtualized report transcripts.** Long transcripts render as a windowed
  diff list instead of one giant block: measured 117.6 fps average, p95
  9.2 ms, 42 live DOM rows for a 10,000-line transcript at 1440×900.
- **Mesh pairing foundation** (library only, no UI yet): single-use,
  10-minute, Ed25519 peer-bound pairing nonces over a new `pairing_tokens`
  table — the substrate multi-machine workers will use. Nothing books or
  consumes a pairing today.
- **Containment argv proofs.** Docker's resource caps are now unit-proven on
  the real spawn path, and a Linux bubblewrap/systemd profile builder ships
  with its deny-shape tests. Task-level Docker target selection is still not
  wired: no task runs in Docker yet.

### Fixed

- Nothing user-facing this release; see Added.

## [0.12.1] — 2026-09-10

### Fixed

- **The five bundled job templates never shipped inside the app.**
  `tools/stage-bundle.mjs` staged `resources/skill-pack` and not
  `resources/templates`, so `GET /templates/bundled` answered
  `{"templates":[]}` on a real install of 0.12.0 while 0.12.0's own notes said
  the five were reachable. The omission could not be seen from inside the
  repository: the daemon resolves those trees relative to its own compiled
  location, so a source checkout finds them and only the shipped app does not.
  The composer carries its own copy of the five, so they were always bookable —
  it was the claim that was wrong, not the button.
- **The published Homebrew tap served 0.11.0** while the current release was
  0.12.0, pinning a checksum that appeared in no current release — so
  `brew install --cask clockwork` fetched a build two releases old. 0.12.0's
  note on this was right about the mechanism and left the reason open: repair
  is manual, because `.github/workflows/release.yml` has no step that writes to
  `vimoxshah/homebrew-clockwork` and the default `GITHUB_TOKEN` could not reach
  another repository if it did. What that note could not say is why the manual
  copy had not happened: the push was failing with a bare **403** because the
  wrong one of two authenticated GitHub accounts was active locally. The tap
  now serves 0.12.1 with an `arm:`/`intel:` digest pair, verified against the
  release's own checksums file. Repair is still manual, and the nightly drift
  check still only reports.

## [0.12.0] — 2026-09-10

### Fixed

- **Quiet hours deferred forever.** The deferral pre-claimed a `pending` ledger
  row at the resume instant, and `schedule_occurrences` is keyed
  `(schedule_id, occurrence_at)` — so the tick at that instant lost its own
  claim, returned before enqueueing, and the schedule stuck there and never
  fired again. A `once` schedule was worse: dropped outright rather than
  delayed. ADR-038 described this exact hazard as the reason *office hours*
  must not pre-claim; the reasoning was written for the branch built second and
  never carried back. ADR-030, which would have argued for the original
  mechanism, had never been written at all. Both branches now follow one rule.
- **A fresh install could not save its own retention window.** The free-tier cap
  was 30 days while the seeded default is 90, and free is the only tier any
  install runs at — so `PUT /retention` answered **402** for the value it had
  just handed you, and the setter could shorten retention and never restore it.
- **`/runs` sorted a booking for next week above everything that had happened.**
  Printed as history it read "your last run was next Tuesday". Wider than that
  symptom: every insert path writes a non-null `scheduled_for`, so two
  *finished* runs were ordered by when they were booked rather than by when
  they finished.
- **`CLOCKWORK_HOME` did not isolate worktrees or scratch.** Four sites resolved
  them from `$HOME` directly, so a second daemon — how tests, CI and
  side-by-side debugging run it — wrote into the primary install's tree.
- **The accent colour never met WCAG AA in light mode, on any surface** — 3.87:1
  on plain white, while carrying a comment claiming it had been darkened for
  exactly that. `--dim` had the same shape of error in both themes.
- **Two accessibility audits could not fail.** Both exited 0 unconditionally,
  and one was scoped to a CSS class the app had stopped using, so it "passed"
  by matching zero elements.
- **The live run tail existed and lost every line it was given.** `run.log` was
  broadcast, forwarded to SSE and rendered by `LiveTail` — but `App.tsx` bumps
  `dataVersion` on every SSE frame, which set `loading = true`, which returned
  the report pane's spinner, which unmounted the tail. Once per line, losing the
  line that caused it. The feature shipped, was documented as working, and had
  no test. Log frames now coalesce on a 100 ms trailing edge with a synchronous
  final flush before the terminal state, and `GET /runs/:id/events?since=` lets a
  tab opened mid-run catch up instead of starting blank.
- **A refused execute booking stranded its plan→execute pair.** Approving a plan
  commits the verdict first and books second; when the booking was refused the
  pair sat at `approved` with no run and nothing could re-book it. A second
  approval on that exact shape is now read as a retry of the booking, carrying
  the approved plan into the prompt. The verdict is not re-taken, and a pair
  nobody approved still refuses.
- **A hazardous recurrence saved before the guard existed could wedge the
  daemon.** `guardSchedule` has refused `FREQ=HOURLY;INTERVAL=2;BYHOUR=3` at task
  save for weeks, but the tick path is deliberately unguarded, so older rows
  still hung. A one-time sweep at startup disables each one, names the rule and
  the fix in an inbox item, and lets the daemon boot.
- **The calendar called a truncated answer complete.** `bookingsTotal` counted
  only what came back, so `truncated` read `false` on a cut list. It now reports
  a floor and says so.
- **The calendar's projection walk was unbounded.** `rule.between()` was called
  bare, so rrule materialised every occurrence and the limit trimmed only the
  result: `FREQ=MINUTELY` over a year is 525,601 dates and ~1 s, identical at
  `limit=62` and `limit=5000`. Bounded inside the iterator, the same probe takes
  10.9 ms.
- **The calendar read path had no schedule guard**, so a legacy hazardous row
  could hang it. Refused schedules are now counted and reported separately from
  truncated ones — a refusal is a missing job, not a short list.
- **A run report always claimed the Mac had not slept.** `sleptThroughKeepAwake`
  was a hardcoded `false`. It is now measured.
- **`(machine slept)` was inferred from `ranLateMs`**, which a queue, a repo
  mutex or a daemon restart all produce. Removed; it asserted a sleep with no
  evidence.

### Added

- **One-button first run.** Press *Run a sample job now* and Clockwork points
  the read-only Code Reviewer at a repository it already knows about, caps it at
  $0.50, starts it, and opens the live view. It cannot change anything: `plan`
  mode frozen into the job spec, a throwaway worktree, and a sandbox profile
  that mounts the repo read-only — three reasons, none of them a prompt.
- **A menu-bar item**, so a waiting approval is visible with the window shut.
- **A morning digest** in the Inbox when runs are unread, and next actions in
  the report — check out the branch, read the diff, open a PR, run it again,
  and the verdict inline.
- **Manual check-for-updates**, from the tray and from Settings. A click, never
  a timer. The four outcomes are stated and a failed check never reports "up to
  date". This closes the gap where a shipped security fix could not reach an
  installed user; there is still no automatic or signed update path.
- **Template export**, through the same security preview an imported file gets.
- **Five bookable job templates** — Monday dependency triage, flaky-test sweep,
  Friday docs-drift check, morning repo-health digest, pre-release changelog
  draft — offered as quick-fill cards in the composer. The first three match
  `dogfood/DOGFOOD.md` exactly, so the jobs we run on ourselves and the jobs we
  ship cannot disagree.
- **The tasks list reads like a schedule.** Grouped Recurring → One-off →
  Finished, with last outcome, next fire in words, and a cost trend. A repo-less
  task now says "no repo — scratch task" instead of the internal word `scratch`.
  Delete moved behind an overflow menu; Run now stays the primary action.
- **The report says when the Mac slept**, in words, with a duration.
  `sleptDuringRunMs` is absent rather than `false` when nobody could know — off
  macOS, or for a run recovered after a daemon restart. The report declines to
  answer instead of answering "no".
- **A Playwright smoke job in CI.** It books a task, watches it reach a terminal
  state, opens the report and drives the command palette, against a real served
  daemon with the mock engine. CI previously ran vitest and a `/health` curl.
- **A nightly Homebrew tap-drift check.** It compares the live tap's version and
  checksums against the release we actually published.
- **Four new honesty tripwires** — one macOS version floor across six files, no
  claim of a capability with no transport, no Known-limit the code already
  closed, and no OS claimed as supported without a green capability-matrix row
  and a CI job on that OS.

### Changed

- The calendar projects every enabled recurring job across the visible range as
  dashed ghosts, bounded per view (week 168, month grid 1,008, year capped at the
  5,000-row ceiling) and divided across schedules so one per-minute job cannot
  spend the whole budget.

### Known issues

- **Builds are still unsigned and un-notarized.** No Apple Developer certificate
  exists for this project.
- **The Settings *Check for updates* button needs an IPC grant to work at all.**
  The window loads the daemon's own origin, which Tauri treats as remote, so
  custom commands are ACL-rejected. A capability now grants exactly that one
  command to exactly that origin — no `core:default`, and `local` off. Nobody
  has clicked it in a GUI session; the capability and its resolved permission
  table are tested, the click is not.
- **Intel Macs.** GitHub retired the `macos-13` runner and every remaining x64
  image is a Larger Runner restricted to Team and Enterprise Cloud
  organisations, so the Intel DMG is cross-compiled from the arm64 runner.

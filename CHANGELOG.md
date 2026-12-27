# Changelog

All notable changes to this project are documented here.
Entries are grouped by the date the work landed; the version line is the one recorded in `package.json`.

Version recorded in `package.json`: **0.5.5**.

`0.3.0` is the **recovered checkout**: the tree rebuilt from the session logs (see
[`docs/RECOVERY.md`](docs/RECOVERY.md)) plus the P3 changes. It was **deployed as 0.3.0 on
2026-10-25** to both install roots (`~/.dsh/plugins/…` and the desktop profile's `node_modules`), and
at that point the status banner read `0.3.0`; it replaced the build from commit `3d6dd16`, whose
`package.json` says `0.2.0`. It is still not a published release: no 0.3.0 build was published. That
deploy is history, not a current fact — `node tooling/sync-to-profile.mjs --check` reads what is
installed now, and the gitignored `handoff/P3-STATUS.md` carries live state. Entries below that say
"not deployed" record the state when they were written; the 0.3.0 deploy is the later sync that
carried them.

Deployment is not uniform: a `file:` dependency is a **copy, not a symlink**, so implemented work is not
live until it has been synced and DSH restarted.

---

## [0.5.5] — 2026-12-26

### Changed — package identity is now `dsh-workflow-manager` (pre-first-publish rename)

- **The package name is now `dsh-workflow-manager`** (unscoped). The former name was
  `src-12453345_-dsh-workflow`, a workspace/directory-derived scaffold name. The rename happens
  **before the first publish** and keeps version **0.5.5** — it is not a new release. `dsh-workflow`
  is already taken on npm by another publisher; `dsh-workflow-manager` is the available public name.
- **Runtime identity that did not change.** Loader row ids `dsh-workflow-module`,
  `dsh-workflow-core` and `dsh-workflow-panel`, the tool names (`workflow_*`), the config
  namespace/row ids, the per-project `.dsh/workflow.yml`, and persisted workflow state fields are
  unchanged. User workflow data written under the old package name remains readable as-is.
- **What did change.** `package.json` `name`, the three module specifiers in `cordis.patch.yml`
  (bare, `/core`, `/panel`), the browser module id and the `plugins.row.config` key
  (`dsh-workflow-manager#dsh-workflow-core`), the package name reported by `workflow_status`, and
  the install, sync, tooling and test references. The `exports` map and the nested component
  package names (`dsh-workflow-core`, `dsh-workflow-panel`) stay the same. No compatibility alias
  for the old package name is provided.
- **Existing installs must migrate.** In any DSH profile that already depends on this plugin,
  replace the old package name `src-12453345_-dsh-workflow` with `dsh-workflow-manager` in the
  **dependency key**, in the **`dsh.profile.bundles`** array, and in any **cordis module name**
  that names the old package; remove the old installed copy and its stale **lockfile** entry,
  then reinstall. Loader row ids and `.dsh/` workflow data need no migration; the settings
  configuration row id remains `dsh-workflow-core`.
- **Verification (repository-side, at the time of the rename; later results below).**
  `node run-unit-tests.mjs`: **861 tests, 859 pass,
  0 fail, 2 skipped**; `node run-config-check.mjs` and `node run-smoke-test.mjs` pass. Covering
  mutation harnesses passed with sources restored byte-for-byte: approval **80/80**, governance
  **9/9**, handoff **9/9**, isolation **24/24**, state **6/6**, verification **27/27**, work-unit
  **23/23**, constraint retirement (`mutation-check.mjs`) **28/28**. The three rendered-layout
  harnesses (`mutation-check-client.mjs`, `mutation-check-panel.mjs`,
  `mutation-check-project-tab.mjs`) need a headless Chromium-family browser; their baseline could
  not start one in the authoring sandbox, so at the time of that repository-side run they were
  **NOT RUN**, not passed, and the rendered plugin page, sidebar entry/body and conversation tab
  were still awaiting confirmation on the deployed candidate. Later normal-terminal runs and the
  deployed-host confirmation are recorded under "Final verification status (2026-12-27)" below.

### Fixed — project tab could not read `.dsh/workflow.yml` on DSH 0.4.0-rc.1

- **Root cause: a real host-contract change, not host corruption.** Since DSH 0.4.0-alpha.2 all six
  `workspaceFiles` RPCs take `(sessionId, location: { path, hostId? }, ...)` and require an
  absolute `location.path`. The project tab still called
  `read(sessionId, '.dsh/workflow.yml', range, signal)` with the old relative string, so the current
  gateway rejected the second argument on DSH 0.4.0-rc.1:
  `workspaceFiles/read: wire field "location" failed boundary validation`.
- **Fix (`lib/client.js`).** The browser half injects `sessions`, borrows the retained Session
  (`ctx.sessions.binding(sessionId)?.session`), resolves the selected `workingDirectoryHost`
  (`{ id, cwd }`) or the local `session.workingDirectory()` (falling back through the
  `workingDirectory` projection and the list row on 0.3 hosts), joins `.dsh/workflow.yml` for
  Windows drive, UNC and POSIX roots, and calls
  `read(sessionId, { path, hostId? }, { limit: 400 }, signal)`. A missing or throwing
  sessions/projection/list source degrades to a reported failure; no relative read is attempted.
  The tab remains read-only.
- **0.3.0-rc.5 compatibility retained.** A 0.3 host's second wire parameter is the string `path`
  and accepts relative paths. Only a Remote failure with `error.code === 'gateway/input-invalid'`,
  `details.endpoint === 'workspaceFiles/read'` and `details.field === 'path'` triggers ONE retry
  with the old relative string shape; when `details` is absent, only the exact gateway old-`path`
  message is accepted. A current-host `field: 'location'` failure is never retried and its original
  error is surfaced; not-found, permission and transport failures are not retried either.
  `package.json` engines and peer ranges are unchanged.
- **Tests and tooling.** `test/status.test.mjs` adds 17 behavioral tests for path joining, Session
  working-directory/host resolution (new and old hosts, throwing/missing services), the exact
  request shape, structured legacy detection, the non-retry of `"location"` and other failures,
  fallback error delivery, and AbortSignal. `tooling/mutation-check-project-tab.mjs` updates its
  read-path anchors and adds 14 mutants (P58–P71) covering these rules.
- **Verification (repository-side, at the time of this fix; later results below).**
  `node run-unit-tests.mjs`: **878 tests, 876 pass,
  0 fail, 2 skipped**; `node run-config-check.mjs` and `node run-smoke-test.mjs` pass. The
  non-browser covering harnesses passed with sources restored byte-for-byte: approval **80/80**,
  governance **9/9**, handoff **9/9**, isolation **24/24**, state **6/6**, verification **27/27**,
  work-unit **23/23**, constraint retirement (`mutation-check.mjs`) **28/28**. The updated
  `mutation-check-project-tab.mjs` (72 anchors, including new mutants P58–P71) could not start its
  headless Chromium baseline in the authoring sandbox, so at the time of that record its own
  verdict was **NOT RUN** (exit 2), not a pass. A sandbox-mode check that skips the browser layout
  case caught each of P58–P71 with its named test and restored the client byte-for-byte. At that
  point the fix was not yet live-verified in the rendered UI and no new CI run was claimed; it
  awaited deployment/restart and the user's re-check of the project tab. Later that day it was
  deployed to DSH 0.4.0-rc.1, restarted and re-checked, and CI run 52071558945 passed — see the
  final status below.

### Fixed — Windows CI test portability for 8.3 short-name/long-path aliases (test-only)

- **Two 0.5.4 tests compared raw path spellings.** On GitHub's Windows runners the host temp/session
  path can be spelled with an 8.3 short name (`C:\Users\RUNNER~1`) while `realpathSync.native`
  returns the long name (`C:\Users\runneradmin`). CI run 51964596796 (commit `0e46579`) failed only
  the unit suite on Node 22 and Node 24 because of these comparisons. Production behavior is
  unchanged; no production code changed.
  - `test/approval.test.mjs`: the normal-agent assertion now compares
    `realpathSync.native(normalState.projectDir)` with `realpathSync.native(fixture.work)`. It still
    proves the normal agent is scoped to the copy itself — `reviewScope` is null, the copy's own
    gate config is absent (`active: false`), and the canonical directory is the copy, not the real
    project.
  - `test/review-isolation.test.mjs`: the scope lifecycle test now asserts that `displayWorkDir`
    equals the prompt spelling reported in `outcome.isolation.reviewerWorkspace`, and that
    `workDir` equals the native realpath of that spelling, captured while the copy was live (the
    review deletes the copy before resolving). A new deterministic test runs `runReview` with an
    aliased `isolation.tempRoot` (a directory junction/symlink, skipped only where the host refuses
    directory links) and proves the same canonical `workDir` versus prompt `displayWorkDir`
    distinction and scope release without depending on a runner that has 8.3 aliases.
- **Verification and version.** `package.json` is `0.5.5` (engines and peer ranges unchanged).
  `node run-unit-tests.mjs`: **861 tests, 859 pass, 0 fail, 2 skipped** (the existing sandbox-only
  pipe/browser skips). `run-config-check.mjs` and `run-smoke-test.mjs` pass. The covering approval
  (80/80) and isolation (24/24) mutation harnesses pass with sources restored byte-for-byte. This
  is a repository-side hotfix: the 0.5.4 live deployment/acceptance status is not changed or
  claimed here; at the time of this test-only hotfix record a new CI run on the pushed commit was
  still the final confirmation. CI run 52071558945 later passed on Node 22 and Node 24 — see below.

### Final verification status (2026-12-27, after the records above)

- **Live deployment on DSH 0.4.0-rc.1.** 0.5.5 was deployed to the running host and restarted; the
  running banner reports **v0.5.5**. The settings page, the sidebar entry and the project tab were
  confirmed working. The project tab reads this project's `.dsh/workflow.yml` and displays the
  effective configuration, with no `location` boundary-validation error. The earlier alpha.2 live
  results (0.5.0–0.5.3) remain historical evidence for the alpha text path only.
- **UI mutation harnesses.** In a normal terminal with a Chromium-family browser, the user ran
  `mutation-check-client.mjs`, `mutation-check-panel.mjs` and `mutation-check-project-tab.mjs` on
  0.5.5; **all three reported CAUGHT with no failures** (project-tab: 71/71 killable mutants
  caught, 1 declared behaviourally equivalent, 0 missed; 72 defined). These supersede the
  "NOT RUN / awaits confirmation" statements in the two dated
  repository-side records above, which were accurate when written. An authoring-sandbox run of
  those three still prints `NOT RUN` (exit 2), which is not a pass.
- **Unit suite in a normal terminal.** The user re-ran the unit suite on 0.5.5 in a normal
  terminal: passed, 0 failures.
- **CI.** GitHub Actions run **52071558945**: `Node 22 on Windows` and `Node 24 on Windows` both
  **succeeded** (unit suite, smoke test, config check). This closes the "new CI run remains the
  final confirmation" note in the Windows-CI-portability record above.
- **Still not live-tested.** Stable DSH 0.3.0-rc.5 remains declared and source-contract/unit-tested
  only; DSH 0.3.0-rc.3 is not supported. The `verification.policy=enforced` host path, a remote
  execution-host project-tab read, registry installation and the package metadata gaps remain open
  as recorded in [docs/ROADMAP.md](docs/ROADMAP.md).

## [0.5.4] — 2026-12-26

### Fixed — reviewer checks can use their disposable snapshot as a shell `workdir`, under a live child-bound approval scope

- **Root cause: this plugin's approval layer, not a DSH host shell guard.** Live 0.5.3 session logs
  show the reviewer's refused temp-copy script commands returning
  `WorkflowApprovalDeniedError` (`WORKFLOW_APPROVAL_DENIED`) with the llm-only semantic reviewer's
  reason ("unverified script ... from a temporary directory outside the project"). The
  deterministic classifier also flagged a `workdir` outside the session project, and a `pwsh`
  call then reached the approval reviewer as a medium shell transport; the reviewer saw only
  `cwd` = the real project and denied the copy. Read-only inspection of the installed
  DSH 0.4.0-alpha.2 `dsh-tool-pwsh` / `dsh-pwsh-local` / `dsh-sandbox-policy` code found no
  temp-workdir refusal: the tool passes `workdir` to the shell, and the sandbox policy derives
  its workspace root from the session directory. No host version is hardcoded.
- **Formal fix: a live, per-review, child-bound scope (`lib/review-scope.js`).** Registering the
  snapshot copy grants nothing until the entry is bound to the reviewer child the host actually
  started. On `startActivation`, only when the selected provider advertises `continuable: true`
  (the alpha.2 host rejects a reserved id for a non-local/non-continuable backend), the plugin
  reserves a fresh `childId` per attempt (the published optional spec field) and binds before
  calling start; non-continuable/external providers receive no reserved id and bind from the
  activation receipt's returned `childId` after start. On the legacy `start` contract it binds
  from the returned run handle's `id` (or `childId`). `runReview` releases the entry in its
  `finally` block on completion, start failure, cancellation, retry and unwind. A lookup requires
  a subagent session with the exact bound child id, the exact parent session that started the
  review, and a snapshot copy whose native realpath is still the registered plain directory; any
  mismatch, replacement (including a junction), missing path or throw returns no scope. Scope
  containment canonicalizes the candidate's deepest existing ancestor through the native realpath
  and compares it with the canonical copy (case-insensitively on Windows), so the prompt's own copy
  spelling is accepted across `/var` vs `/private/var` and Windows 8.3/case aliases; the approval
  reviewer's ENVIRONMENT is given that same prompt spelling. Only the
  copy's `work` directory is added as an allowed work root — never `%TEMP%`/a prefix, the
  snapshot root or its marker/canary, a sibling or other active snapshot, the real project, or a
  `..`/junction escape. Concurrent reviews have independent bindings.
- **The real project's gate configuration remains authoritative.** For the bound reviewer child,
  `resolveApprovalState` takes the project from the scope entry (the real project) regardless of
  the session's working directory or a `workspace_dir` argument. Rewriting the copy's
  `.dsh/workflow.yml` (for example to `strength: off`, a higher threshold, `denyHighAlways:
  false` and `exemptTools: [pwsh]`) or deleting it does not weaken, disable or change the gate
  that judges the reviewer; the per-project monotonic memory is keyed by the real project. Normal
  agents, and a normal agent whose cwd is a temp directory, never receive a review scope and
  keep their previous configuration behavior.
- **The monotonic and opt-in gate memory is alias-insensitive.** The parent session may have
  opened the project through a junction, an 8.3 short name or a symlinked temp path, while the
  bound reviewer child reads the canonical real project. `projectKey` now canonicalizes through
  the same native realpath (falling back to the resolved spelling; lowercased on win32), so the
  parent and reviewer child share one `strongestByProject`/`optedInByProject` key. A direct
  low-risk edit that sets the real `.dsh/workflow.yml` to `strength: off`, or deletes it, cannot
  be ignored for the parent but adopted (or read as inactive) by the reviewer child on its first
  gated call. This closes the round-2 regression on aliased project paths.
- **Classification and reviewer policy stay narrow.** With an active scope, a candidate path
  that resolves inside the registered copy is treated as inside for `workdir`/destination
  containment; project containment is otherwise unchanged, so real-project paths keep their
  previous classification and are not redefined by the scope. Shell calls remain medium and
  still reach the approval reviewer; exfiltration and the monotonic high-risk guard are
  untouched. For the bound child only, the approval reviewer's ENVIRONMENT gains a
  `reviewWorkspace` path (the live copy), and its policy states that ordinary reads, writes,
  tests, builds and the project's own test/build/check scripts in that copy are project-local,
  while paths outside both the session project and the copy keep the normal rules. The reviewer
  prompt now says the copy may be passed as `workdir`/`cwd`; the 0.5.2/0.5.3 prompt-only
  "do NOT pass the workdir" workaround and its shell-quoting examples were removed.
- **What remains host-limited.** This is a plugin-side fix. It does not move the reviewer's host
  cwd/sandbox root or the default tool cwd; the real project is still protected by the unchanged
  transactional snapshot/fence/restore mechanism, not by making it read-only. On a host/provider
  that does not return the started child's identity (or ignores `childId`), no scope is bound and
  behavior falls back to the previous outside-project classification rather than widening
  anything. A non-continuable/external provider is never given a reserved `childId`; the scope
  binds from the returned receipt identity (or not at all if the host returns none). The published
  `0.3.0-rc.5` and installed `0.4.0-alpha.2` contracts include the optional `childId`/activation
  receipt identity; alpha.2 requires a continuable provider for a reserved id, which is why
  reservation is gated on that advertisement. The legacy `start` handle's `id` is used when that
  contract is selected. Stable DSH 0.3.0-rc.5 remains not installed or live-tested. This release
  commit has repository tests, mutation harnesses and independent review; **0.5.4 itself is not
  yet deployed or live-tested** (root deployment/restart and a live post-restart review are the
  remaining verification steps).
- **0.5.3 live status (observed, not a 0.5.4 claim).** The running alpha.2 host banner reports
  **v0.5.3**; after the deploy/restart the process started with main **21:10:24** and helper
  **21:10:30** (~6 s). The two pending ~11 MB reviewer snapshots left by the old cleanup were
  removed automatically after that restart, and the pending list became empty. 0.5.2 had been
  live-verified after its own restart with a real `workflow_review` overall **9.14**.
- **Tests.** `node run-unit-tests.mjs`: **860 tests, 858 pass, 0 fail, 2 skipped** (the two skips
  are the existing sandbox-only pipe/browser cases). New coverage in `test/approval.test.mjs`
  and `test/review-isolation.test.mjs`: active copy allowed only for the bound child; unbound,
  sibling, wrong-parent, non-subagent and normal-agent sessions refused; aliased temp-root prompt
  spelling accepted while the snapshot root stays outside; a non-continuable activation provider
  receives no reserved id and binds from its receipt; a bound child's `workspace_dir` cannot select
  another project's gate; an aliased-project parent and its bound reviewer child share the
  monotonic/opt-in memory after the real config is weakened or deleted; sibling snapshot,
  snapshot root/marker/canary, `..`, outside paths and a junction pointing at the real project
  refused; a replaced `work` junction invalidates the scope; real-project gate authority and copy
  `.dsh` rewrite/delete; concurrent independent scopes and release; both `start` and
  `startActivation` receipt shapes; success, error, cancellation, retry, pre-start binding and
  non-isolated review; both alpha text and native structured-output paths. Covering mutation
  harnesses were extended with approval mutants M74–M81 and isolation mutants I21–I24.

## [0.5.3] — 2026-12-26

### Fixed — reviewer snapshot cleanup survives a Windows child's working directory, and mount never waits on it

- **Confirmed root cause: current-directory occupancy, not an open handle, read-only files or
  size.** On Windows, deleting a reviewer snapshot's `work` directory with Node's `fs.rmSync`
  returns `EPERM, syscall=rm` while a child or grandchild process has its CURRENT WORKING
  DIRECTORY inside that snapshot copy. A plain open file handle was tested and did NOT reproduce
  it; read-only files/dirs did NOT; and the failure still happened with `.tmp` excluded at
  ~11 MB, so size did NOT. A child spawned with `cwd` inside the snapshot reproduced it
  immediately, and deletion succeeded once that child exited. Reviewer-spawned test runners can
  briefly outlive the reviewer and inherit a cwd inside the disposable copy.
- **Node's `rmSync` retry was not a wait for this failure class.** `maxRetries: 8, retryDelay: 250`
  returned in ~1 ms for the directory-EPERM — not the ~9 s it appeared to buy. The plugin no
  longer relies on it: the synchronous guarded delete makes one attempt per target and passes no
  `maxRetries`/`retryDelay`.
- **Genuine bounded outer retry, with every guard re-run.** The awaited removal path
  (`removeReviewSnapshotAsync`, used by review completion and the background sweep) re-runs EVERY
  safety guard before each attempt — snapshot-root realpath, `dsh-review-*` name, temp-root
  containment, root and copy reparse-point checks, project containment, full link scan, canary and
  marker — then deletes the copy and the root with `fs.promises.rm`. The canary and marker are
  now checked BEFORE the copy is removed (the old order deleted the copy first and only then
  discovered the root was not provably ours, destroying evidence it was kept for). Only transient
  busy-directory codes (`EPERM`, `EBUSY`, `ENOTEMPTY`) are retried, after real waits of 500, 1000,
  2000, 4000 and 8000 ms (15.5 s total: initial attempt + at most five retries). A guard refusal is
  never retried; a non-transient fs error (e.g. `EACCES`) is not retried by the outer schedule
  (it is kept and registered like any other failed delete, so a later sweep may try again); an
  abort during a wait stops without another attempt. When the schedule is exhausted, the
  kept/`EPERM` record is registered durably exactly as before (root + copy-paste remedy), and the
  synchronous single-attempt `removeReviewSnapshot`/`sweepPendingSnapshots` remain for
  compatibility.
- **Review completion waits out brief cwd occupancy.** `runReview` awaits the async cleanup and the
  pre-review sweep, so a child that exits during the waits no longer leaves a snapshot behind in
  the common case; only an exhausted schedule registers a pending leftover. The caller's
  cancellation reaches BOTH waits: an abort during the final cleanup wait returns promptly
  (`canceled:true`), the still-present root is registered and the janitor finishes it later. The
  pre-sweep is best effort and bounded by one outer-retry budget (`15.5 s`), shared by its wait
  for the cleanup lock and its retry waits, so a review can never wait out a background janitor's
  whole 10-minute window; when the budget expires the review proceeds and pending entries stay
  untouched. Because the pre-sweep is now awaited, cancellation is re-checked AFTER it and before
  the snapshot is created or any child is started (an independent-review round-1 finding: a review
  cancelled during that wait used to create a snapshot and call the reviewer with an already
  aborted signal).
- **Startup cleanup no longer blocks mount/UI.** `applyCore` no longer calls the synchronous sweep.
  It starts the one bounded janitor with a deferred ~5 s, unref'd first-sweep timer and logs sweep
  results through the existing logger when they actually happen. The plugin's `ctx.effect`
  disposer on unload stops the MODULE-LEVEL janitor (`stopCleanupRetry()`), not only the handle
  returned at mount: the startup controller stops itself after its first sweep, and a later failed
  review starts a new singleton, which must not survive unload (independent-review round 1). The
  timer is cleared, in-flight retry waits are aborted and the global controller reference is
  released. The janitor sweeps asynchronously, one item at a time, under a process-wide
  single-flight lock shared by background sweeps, the review-start sweep and pending-entry
  registration — so two sweeps never delete the same entry and a registration cannot be lost
  under a sweep's stale write. Lock acquisition is abort-aware: a cancelled review queued behind
  a long sweep returns at once with `skipped:true` and its queued task never runs. The janitor
  keeps the 10-minute window and hard attempt ceiling (the window also stops work BETWEEN items),
  re-reads the pending list before stopping on an empty result as a fast path — a registration
  that lands after that read is picked up by the review path's own `ensureCleanupRetry()`, which
  finds the global reference cleared and starts a fresh controller, so the durable obligation is
  never lost — and never creates the state file when nothing is pending.
- **Diagnosable pending records.** A kept reason is one line, bounded to 300 characters, and now
  names the first failing path from `error.path` (or `error.dest`), flattened of control
  characters and truncated; an error that reports no path says so instead of guessing. Registration
  stores the reason bounded, and a later sweep's `lastReason` carries the original blocking
  diagnosis (with the path) ahead of its own generic keep reason, so `workflow_status` and the
  logs identify what blocked deletion. The status view remains read-only.
- **Tests.** Deterministic outer-retry cases with injected remover/sleep/clock (exact schedule and
  attempt count, no tight loop, exhaustion → pending entry with the first failing path, missing
  path reported honestly, hostile path flattened/bounded, abort during wait, guard refusal and
  non-transient error not retried, every retry re-runs the guards, root-delete retried), a real
  win32 regression (a detached helper whose cwd is inside the copy exits by itself after 1.5 s;
  the delayed retry removes the root with no user action), async sweep/single-flight/lost-update/
  abort cases, background-controller sequential/no-overlap/window/ceiling/unload cases, a
  cancelled sweep queued behind a held lock returning immediately, cancellation during the
  awaited pre-sweep (no snapshot, no reviewer start, zero attempts) and during the final cleanup
  wait (prompt return, leftover registered), the bounded pre-sweep budget letting a review
  proceed, unload stopping a review-started janitor after the startup controller has finished,
  and `applyCore` mount tests proving no synchronous sweep and disposer cancellation. Existing
  synchronous deletion/sweep tests stay green; tests of the registering wrapper now `await` it
  (the wrapper is async) using fast injected schedules. `tooling/mutation-check-isolation.mjs`
  gains mutants I12–I20 for the new outer retry, link/canary guards, transient-error
  classification, cleanup lock, deferred startup, unload disposer, post-sweep cancellation
  re-check and final-cleanup signal, and I8's anchor is kept unique to the synchronous sweep.
- **Independent review round 1 findings (all fixed before release).** The class-security review
  returned FAIL (8.29: correctness 7, regressions 7) for: the post-pre-sweep cancellation hole;
  the final cleanup not receiving the review signal; the unload disposer leaving a later
  review-started janitor running; and lock acquisition not being abort-aware/bounded. All four
  were addressed above, with regression tests and mutation mutants; the pre-sweep budget and the
  corrected `EACCES`/re-check wording also come from that review.
- **0.5.2 live status and the `.tmp` exclusion (observed, not a 0.5.3 claim).** 0.5.2 was deployed
  to the running DSH 0.4.0-alpha.2 host and live-verified after a restart: a real
  `workflow_review` passed with overall **9.14**, parsed from the reviewer's final text. Excluding
  `.tmp` in the project's `review.snapshot.exclude` cut each reviewer snapshot from **213 MB to
  ~11 MB** and restored the observed fast startup (the 2026-12-26 19:45 startup: main 19:45:20 to
  helper 19:45:25). That exclusion is user configuration and was not changed by this release; the
  cleanup EPERM still occurred under it, confirming large size was not the trigger. This entry
  recorded 0.5.3 source changes and their repository verification: **0.5.3 was not deployed or
  live-tested when this entry was written.** It was later deployed to the running alpha.2 host and
  live-verified after a restart — see the 0.5.4 entry for the observed v0.5.3 banner, startup
  timings and automatic removal of the two pending snapshots. The stable DSH 0.3.0-rc.5 line
  remains not installed or live-tested; `engines.dsh` and the peer dependency ranges are unchanged.

## [0.5.2] — 2026-12-26

### Fixed — reviewer output is schema-validated, and the alpha text path gets one bounded corrective retry

- **Schema validation before normalisation (fail closed).** `validateReviewOutput(value)` checks
  the raw reviewer object against the schema subset actually used by `REVIEW_OUTPUT_SCHEMA`:
  top-level plain object, required fields at top level and nested in `perDimension[]`/`issues[]`,
  `additionalProperties: false` at every object level the schema closes, arrays and item types,
  string/number/boolean, the `severity` enum, and finite numbers. It returns bounded
  `{ path, message }` violations and adds no constraint the schema does not state (no invented
  score range, no required optional field). `normaliseReview` now reports `parsed`,
  `schemaValid`, `schemaErrors` and `parseError`; it no longer coerces a malformed raw payload
  into usable findings. `runReview` refuses to score output that is unparseable or
  schema-invalid: an all-10 payload with an unknown property, a missing required nested field,
  a wrong type or a bad severity enum cannot pass. After the attempt budget is spent the
  outcome is `status: 'invalid-output'`, `ok: false`, `passed: false`, `verdict: null`, with the
  bounded violations and the raw reply (capped at 4000 characters) preserved, so it can never
  mark a feature complete.
- **Bounded corrective retry on the alpha text path.** When the selected provider does not
  advertise native structured output, a child that completes with an unparseable or
  schema-invalid final message is rejected and — only while the existing attempt budget
  remains — a fresh reviewer is started with the same review request plus a concise corrective
  section: the previous final message was rejected, the parse error or at most eight bounded
  schema violation paths/messages, and the raw-JSON-only final-message requirement restated.
  Rejected prose, raw payloads and unvalidated scores are never quoted back into the retry
  prompt. The first attempt carries no correction section. A provider advertising native
  `outputSchema` support keeps its normal behavior: a valid `result.structured` is scored
  exactly as before, and an impossible malformed structured value is rejected without a retry.
- **The 2-attempt ceiling is unchanged and shared.** Transient `error`/`aborted` failures and
  rejected completed outputs spend the same budget (`DEFAULT_REVIEW_ATTEMPTS = 2`,
  `MAX_REVIEW_ATTEMPTS = 2`, attempts clamped 1..2): there is never a third child. Every
  started child is still disposed, the snapshot fence is checked after every attempt before
  any retry, and contamination or cancellation never retries. `attempts`, `maxAttempts` and
  `priorStopReason` stay accurate for both causes; `priorOutputRejected` and the rendered
  `attempt 2/2 (prior stopReason: completed; previous output rejected)` line distinguish a
  corrective retry from a transient one. The final failed reply is reported with
  `status: 'invalid-output'`.
- **Prompt-only workdir guidance for the disposable copy.** When the reviewer works on the
  isolated copy, the prompt now tells it not to pass the copy path as a shell tool's
  `workdir`/`cwd` parameter, because the copy lies outside the session project and the approval
  layer may refuse the call; it should change directory inside the command
  (`Set-Location -LiteralPath '<copy>'` on PowerShell, `cd '<copy>'` on POSIX shell) or use
  explicit paths inside the copy. The existing no-links and no-writes-outside rules are
  unchanged. **This is mitigation only and not an approval-policy change**: `lib/approval.js`,
  the gate, exemptions and classification are untouched, an approval refusal for a path
  outside the session project may still occur, and a formal workdir handling fix is deferred
  to a separate work unit.
- **Release/docs status corrected.** 0.5.1 was deployed to the running DSH 0.4.0-alpha.2
  host and a real post-restart `workflow_review` passed with overall 9.14, parsed from the
  reviewer's final text. README, `docs/ROADMAP.md` and `docs/PITFALLS.md` now record that live
  verification instead of saying the alpha path had not been live-reviewed or deployed. The
  stable DSH 0.3.0-rc.5 line remains retained from its published provider contract and covered
  by stable-shaped unit tests only: it is **not installed or live-tested**. `version` is 0.5.2;
  `engines.dsh` and the peer ranges are unchanged. This entry records the release; it is **not
  deployed by this change**.

## [0.5.1] — 2026-12-26

### Fixed — the reviewer output contract adapts to both supported host lines

- **DSH 0.4.0-alpha.2 removed `outputSchema` and `result.structured`.** The installed
  `@deepseek-ai/dsh-subagent` and `dsh-subagent-spawn-in-process` no longer expose the
  structured request/result fields; the `spawn` provider advertises only `agentOptions`,
  `agentPreset` and `depthLimit`, and a child's terminal result is now
  `{ output, stopReason, diagnostic? }` with final text blocks. Plugin 0.5.0 still sent
  `outputSchema` and expected `structured`. A live read-only `workflow_review` probe on
  alpha.2 under 0.5.0 returned PASS only because the reviewer read
  `REVIEW_OUTPUT_SCHEMA` from source and manually emitted raw JSON; ordinary reviewer
  prose would have failed the parser.
- **Stable-tag DSH 0.3.0-rc.5 still supports the old contract, so it is retained.** The
  npm `latest`/`next` channel resolved to 0.3.0-rc.5 (still a prerelease) during this
  audit, and the published `@deepseek-ai/dsh-subagent` /
  `dsh-subagent-spawn-in-process` at that version still advertise
  `capabilities.outputSchema: true`, accept `outputSchema`, and return
  `result.structured`. Deleting the old path would have regressed that stable line.
- **Capability detection selects the path per review.** `runReview` asks
  `subagents.getProvider(provider)?.capabilities?.outputSchema === true` — no DSH version
  string is checked, and a missing service/provider/flag or a throwing `getProvider`
  falls back to the newer text-only protocol. When the capability is true, the request
  carries `outputSchema: REVIEW_OUTPUT_SCHEMA`, the prompt is unchanged, and
  `result.structured` is read as before. When it is false or absent, `outputSchema` is
  omitted from the request, `buildReviewPrompt` appends a final-response section
  generated from the same `REVIEW_OUTPUT_SCHEMA` (one raw JSON object, no prose, no
  Markdown fence, no submission tool call; a prose "pass" is explicitly not a pass), and
  `normaliseReview` parses the final text blocks. The text parser accepts raw JSON or one
  whole-reply JSON code fence and fails closed on prose mixed with JSON, multiple fences,
  and non-object JSON. The legacy `result.structured` value is still checked first.
- **Both host shapes are pinned by tests.** The main review fakes and the smoke fakes are
  current-alpha-shaped: no `outputSchema` capability, text-only terminal results, no
  fabricated `structured`. Explicit stable-shaped tests advertise
  `capabilities.outputSchema: true` and return `structured`, asserting that the old
  request and gate behavior survive through both `start` and `startActivation`. New
  tests cover the generated prompt contract, raw/fenced/unparseable text, the capability
  helper, and the explicit-false capability.
- **Release manifest hygiene.** `version` is 0.5.1; `engines.dsh` is
  `"^0.3.0-rc.5 || ^0.4.0-alpha.2"`, validated with semver to include both verified lines
  (`0.3.0-rc.5` and `0.4.0-alpha.2`) and exclude older lines; the optional `react` peer is
  `"^18.2.0 || ^19.3.1"` so the current React 19 client runtime and the old React 18
  runtime are both covered. This entry records the release; it was not deployed by that
  change at the time. **Later status (2026-12-26):** 0.5.1 was deployed to the running
  DSH 0.4.0-alpha.2 host and live-verified after a restart — a real `workflow_review` passed
  with overall 9.14, parsed from the reviewer's final text, so the alpha text path is live
  proven. The stable DSH 0.3.0-rc.5 line remains not installed or live-tested
  (published-provider-contract and stable-shaped unit tests only).

## [0.5.0] — 2026-11-19

### Fixed — the review snapshot stops being a fixed-size blind spot

- **The reviewer-snapshot cap and exclusions are configurable.** `review.snapshot.maxMb` (512),
  `maxFiles` (20000) and `exclude` (`["node_modules"]`) resolve from the row and the project file,
  and the defaults reproduce the old constants apart from the one shipped exclusion. `.git` is
  **never** excluded — the fence is both the detection and the restore basis for the project's
  history — and **every exclusion is printed in the isolation evidence** as a path that was not
  snapshotted and is not verified. An over-cap refusal now names the top directories by size (or by
  entry count) and the remedy (raise the cap, or exclude a directory), instead of one number.
- **Harness discovery reads the REVIEWED project's `tooling/`, not the installed plugin's.** It was
  answering "which harnesses cover this file" with the installation's own table, so an external
  project was told to run this plugin's suite. Targets now match a normalised project-relative path
  (never a basename in another directory), and a project with no `tooling/` resolves no harnesses
  with a note that it has no harness table. The installed plugin's harnesses are never borrowed.
- **A snapshot whose delete loses to a live handle is cleaned up later.** The immediate bounded retry
  stays; on failure the snapshot **root** is recorded in a durable pending list under the OS temp
  directory, the report names the root with a copy-paste `Remove-Item -LiteralPath '…' -Recurse
  -Force`, and a bounded in-process retry (30 s, up to 10 min) plus a sweep at plugin start and
  before the next review finish what **this build registered**. Registration writes a release time,
  and after a 15 s grace the sweep trusts it instead of the host pid — otherwise the retry could
  never clear its own EPERM leftover while the host was alive. A root with no release record (an
  older build's leftover, or a hand-written entry) is never auto-deleted: it needs a `pid` that is
  no longer alive, and still passes the junction/containment/canary guards; **age alone is never a
  reason**. A snapshot kept because the fence found contamination is evidence, is never registered,
  and no sweep can reach it. A corrupt pending list is reported as a warning rather than read as
  "nothing to clean".
- **`review.snapshot.exclude` refuses `.git`.** An entry whose first segment is `.git` is dropped
  with a problem explaining that `.git` is both the fence's detection basis and its restore source,
  so the "`.git` is never excluded" invariant now holds rather than being merely documented.
- **A fractional `maxMb` is reported as configured.** `0.5` reads "0.5 MB" in an over-cap refusal,
  `0.25` reads "0.25 MB" and `0.04` reads "0.04 MB" (three significant digits with trailing zeros
  trimmed, replacing one-decimal rounding that printed "0.3" and "0"), and the value is recorded
  exactly in the isolation evidence while the byte limit stays exact. The shipped core row in
  `cordis.patch.yml` now carries the `review.snapshot` defaults with the other runtime sections.
- **The five sandbox-skipped mutation-lock cases now run in the DSH sandbox.** They capture their
  children through file descriptors (`tooling/child-output.mjs` for `spawnSync`, file-backed stdio
  for async spawn) instead of pipes, so the sandbox no longer denies them. Assertions and meaning
  are unchanged; the SIGTERM case keeps its platform gate (documented in `docs/TESTING.md`).
- **A start-failure detail carries four REAL stack frames.** The stack header (`Error: message`) was
  counted as one of the four, so the report kept three frames and repeated the message; frames are
  now taken from lines matching `^\s+at ` and the message appears once.
- **The changed-file cross-check reads each declared source directory, not only the project root.**
  A project whose root is not a checkout but whose `verification.sources` contain one is now checked
  there: each resolved source directory is read with the same collector, its paths are mapped to
  project-relative spellings, and the union is deduped and capped. Declaring sources **adds** work
  trees and never narrows the comparison: when the project root is itself a work tree it is still
  read, so `package.json`, CI files and docs are not lost. Files and non-repositories are skipped
  and named, the audit says which work trees and source directories were read, a source list that
  resolves to no work tree keeps the honest NOT CHECKED reason naming the sources, and with no
  sources declared the root-only behaviour is unchanged. `evaluator.provider` (default `spawn`) is
  a real configuration key again and is probed through the service's `getProvider(name)` before a
  reviewer starts, so a missing provider is refused by name instead of surfacing as an opaque start
  failure. The status line for an unreadable mutation-harness table now names the reviewed
  project's table, not "this installation".
- **A pending snapshot's keep reason is recorded, not only logged.** A snapshot kept because a live
  handle won the delete race used to leave its explanation in the mount log, which the next session
  never sees. Pending entries now carry `attempts`, `lastAttemptAt` and a bounded one-line
  `lastReason`, and a sweep that keeps an entry rewrites the list (it used to write only when an
  entry left), so the next occurrence records why it was kept. `workflow_status` reports the pending
  count and up to three entries with the root and keep reason, read-only — it never sweeps — and a
  corrupt list is reported rather than read as "nothing to clean". The attempt counter saturates,
  the in-process retry gained a hard attempt ceiling derived from its window, and "a machine that
  never had a failed delete grows no state file" still holds.
- **A failed nested source is no longer called "read", and case-variant paths survive.** A source
  whose `git status` threw was listed in `sourcesRead` while the combined reason named only the
  root list; it is now named in `sourcesFailed` and in the reason. The per-source union also dedupes
  exactly on a case-sensitive filesystem instead of collapsing `lib/A.js` and `lib/a.js` into one
  evidence row (case-insensitive dedupe is kept only on Windows, where they are the same file), and
  `reconcileChangedFiles` uses the same platform rule — otherwise a declared `src/App.js` would
  cover a real `src/app.js` on Linux and the changed file would never reach the reviewer. A new
  test exercises the bilibili layout with **real git** — a temp project root that is not a
  work tree, a `git init`ed `src`, a file-backed runner because the sandbox denies a piped child —
  and asserts the mapped `src/x.js`, a complete checked comparison and `mismatch: false`.

`package.json` is now **0.5.0**.

---

## [Unreleased] — 2026-11-01 (0.4.0)

### Changed — the recorded state survives a context reset, and judges staleness

Three problems, all measured in one session, all of them the same shape: the state carried a verdict
but not the reason for it.

- **The reviewer's findings are persisted.** A review's evidence row stored the score, the files and
  the digests — and nothing about what the reviewer complained about, so a later session could see
  "PASS 9.29 over these 15 files" and be blind to three unfixed minors. `workflow_advance
  action=record-review` now writes a bounded `issues` summary (dimension, severity, reachable, a
  one-sentence title; at most 10, ordered by consequence so truncation cannot drop a blocker, with
  `issuesTotal` when it does). `workflow_status` and the handoff brief print it per feature. A row
  written before this has no `issues` field and reads as "not recorded", never as "nothing found".
- **Staleness is judged, not just announced.** "re-review 6 stale feature(s)" was wrong advice: most
  of those records were stale because a document inside their declared set had been edited, and
  chasing all six cost hours. The review evidence now records a bounded per-file digest map, and
  `reviewFreshness` compares it to name the reviewed file that actually moved, so the status line and
  the brief separate `code changed` (a re-review is owed) from `documents only` (cosmetic); a mixed
  set with no per-file evidence answers `unknown` rather than guessing, and a truncated map never
  reports "documents only". The classification is the project's own
  (`verification.sources`/`security`/`ui`/`nonExecutable`), not a second extension list.
- **The brief no longer freezes at HANDOFF.** It was written only when the project entered `HANDOFF`,
  which is terminal, so every later `record-review` left the file describing a past state (it said
  7/8 complete and six stale while the state said 8/8 and five). Every state write now refreshes it —
  phase moves and `record-review` alike; `workflow_status` stays read-only; `modules.handoffDoc:
  false` still means no file. A project that never entered `HANDOFF` gets no file.
- **`docs/HANDOFF-STATE.md`** (new, tracked) records what the machine cannot: why work stopped, what
  was deliberately left stale, the unfixed minors, the open decisions. It is never declared in a
  review, so writing it costs one commit and no re-review (constraint C002, and a test asserts the
  property over this repository's own evidence).
- **Removed: `showInPluginPage`.** The panel row declared this switch, `DEFAULT_CONFIG` defaulted it
  to `true`, and `cordis.patch.yml` annotated it as unread — it never gated anything and could not:
  the plugin-list page belongs to the host, so a plugin-side boolean has nothing to act on. It is
  gone from the patch row, the schema, the defaults, the panel module's comment and the regression
  that pinned the row's scalars. `showInSidebar` and `sidebarLabel` are unchanged.

`package.json` is now **0.4.0**.

---

## [Unreleased] — 2026-11-01

### Added — the handoff brief (`modules.handoffDoc` finally writes something)

`modules.handoffDoc` (default `true`, rendered on the settings page, listed by `workflow_status`) was
declared since the first version and read by **no code**: switching it changed nothing. It now
implements the document its name promises.

- **`lib/handoff.js` (new)** renders a markdown brief from the live state — the phase, every feature
  with its pass/fail and whether its review still covers the files on disk (`FRESH` / `STALE` /
  `UNKNOWN`), the last recorded review per feature (verdict, overall score, date), the blockers
  `COMMIT`/`HANDOFF` would enforce, the open constraints and the next legal moves — and writes it to
  `.dsh/HANDOFF.md` when the project **enters `HANDOFF`** (`enterHandoff` in `lib/advance.js`).
- **The target is `.dsh/HANDOFF.md`, never the repository's tracked root `HANDOFF.md`** (the
  incident brief). The path is derived, never passed as a caller argument, and
  `assertHandoffDocTarget` refuses anything whose name is not `HANDOFF.md` directly under the
  scope's workflow directory. `.dsh/` is gitignored here, so the generated file never appears in
  `git status`, never enters a diff and can never be declared in a review's `changed_files`.
- **Regeneration is byte-idempotent.** The timestamp line defaults to the state's `updated_at`
  instead of "now", so the same state renders the same bytes; the file is replaced, never appended.
- **The switch is honoured.** `modules.handoffDoc: false` writes no file **and** removes the
  `workflow_status` section; an inert project renders no section either.
- **`workflow_status` renders a bounded summary** of the same builder — the path with its size and
  modification time, the complete/open/stale counts, and one next action. Three lines: the full
  brief is on disk, and inlining it would make an already-long status report truncated.
- **`test/handoff.test.mjs`** (12 cases) pins the brief's content, the off switch, the `.dsh/`-only
  target, the idempotent rewrite, the bounded status section with counts matching the state, and a
  project with no review evidence. A failing write is reported in the `workflow_advance` reply
  rather than turning a legal `HANDOFF` move into a failure.

### Fixed — the p3-7 review's recorded debt in the handoff brief

The review PASSed the feature and recorded four defects as debt; each is now fixed in place, with
a regression test that can go red:

- **The work unit was not in the path, only in the content** (major, reachable). Two units entering
  `HANDOFF` overwrote the same `.dsh/HANDOFF.md`, and `workflow_status work_unit=A` then paired A's
  counts with B's file. A named unit now writes `.dsh/work/<id>/HANDOFF.md`, derived from the
  project's work-unit validator (an id such as `../x` is refused, not sanitised, and the resolved
  path is containment-checked inside `.dsh/work`). `workUnit` is threaded through the target
  computation, the writer, `readHandoffDocStatus` and `buildStatus`; the brief's own header names
  the file it is. Two new tests: a two-unit canary proving separate files, separate counts and an
  untouched project-level path, and an escape test naming the refusing layer.
- **`phase` was interpolated unflattened** (minor, unreachable) in the metadata line — and in the
  next-moves line — so a hand-edited `WORKFLOW.json` could forge brief structure with a newline.
  Both are `oneLine`d now; a test with a newline-bearing phase proves no second markdown line.
- **Waiver `openFeatures` ids were joined unflattened** (minor, unreachable) while the OPEN blocker
  line flattened its ids. They are flattened consistently now; a test with a newline-bearing id
  proves the waiver line stays one line.
- **`docs/USAGE.md` overstated the STALE blocker section**: the shipped path never shows the brief
  in that state, because `HANDOFF` refuses a stale review before it writes. The docs now say the
  line is a report of the refusal `workflow_advance` would give, seen by reading the file (or
  `workflow_status`) **before** attempting the move.
- **`tooling/mutation-check-handoff.mjs` (new)** closes the harness gap the review named: it
  injects the eight defects above (switch, root-brief target, append-instead-of-replace, dropped
  stale count, dropped OPEN line, project-level path for a unit, unflattened phase, unflattened
  waiver id), runs `test/handoff.test.mjs` after each literal edit, and restores `lib/` byte-for-byte
  under the shared mutation lock. 8/8 caught.

### Fixed — a browser-only red counted as a caught mutant in the three UI harnesses

`mutation-check-client.mjs`, `mutation-check-panel.mjs` and `mutation-check-project-tab.mjs`
spawn `test/status.test.mjs` directly and judged a mutant with `caught: failed.length > 0`. In the
DSH sandbox the layout case reaches Chromium and dies with `the browser exited early with
2147483651`, so the suite was red for an **environment** reason and every mutant looked caught
(measured: `M1 CAUGHT count=2`, exit 0). The three harnesses now run the unmutated baseline first
and share `tooling/mutation-verdict.mjs`, which splits real from environment failures and answers
`caught`, `missed`, `partial` or `NOT RUN`; only a real failing assertion can catch a mutant. A
baseline that cannot produce a verdict prints one line naming the browser and exits **2** (not a
pass; a surviving mutant is 1, APPLY-FAILED 4, an integrity failure 3), and the exit-code truth
table is shared and unit-tested — including the case where a typo'd mutant filter leaves zero rows.
`test/mutation-verdict.test.mjs` pins all four outcomes with synthetic spec and TAP output, no
browser needed. The end-to-end caught counts still need a normal terminal with a Chromium-family
browser: the three harnesses are **NOT RUN in-sandbox** after this change.

### Fixed — the review fence could pass a project it had never content-hashed

`lib/review-sandbox.js` compared files by content digest only while a 64 MiB budget lasted, and the
residue was compared by size and timestamp. A file that had no digest and whose size did not change
fell through the comparison entirely, so a **same-length rewrite of an unhashed file left the fence
reporting `clean: true`** and the changed bytes in the project (reproduced by the security review with
a 65 MiB fixture). On this repository that covered hundreds of entries, including `.dsh/FEATURES.json`
and `.github/workflows/ci.yml`.

The budget is now the snapshot's own copy cap: hashing is cheaper than the copy the fence already
makes, so **every project the snapshot accepts is fully content-hashed**, and a deliberately lowered
budget cannot come back clean at all. Files without a digest are reported for what they are — no longer
`"is unchanged"` — and "possibly changed" / "unverifiable" are part of the clean predicate instead of
being printed after a PASS.

Two related guards, from the same review:

- **Git's own bookkeeping is compared structurally, not by content.** The reviewer prompt tells the
  reviewer to run `git status`, which rewrites `.git/index`; a human's concurrent push appends reflogs
  and rewrites remote-tracking refs. A file's content change in the index/reflog/remote-tracking/lock
  paths is no longer contamination, while a deletion, an addition or a kind change there still is.
- **The restore side now has the delete side's link guard.** A restore used to write through any
  directory in the project; a junction planted where a deleted directory had been received the bytes
  instead. Ancestors are checked (native realpath, contained in the project, not a reparse point), and a
  project root that has been swapped for a junction is reported as `rootSwapped` with nothing restored.

Seven cases were added to `test/review-isolation.test.mjs`; the test helper that counts links was itself
weaker than the guard (it used `lstat`, which reports a Windows junction as a directory) and now uses
the parent `Dirent` plus the native realpath.

### Fixed — the approval gate classified the host's shell tool as "unknown"

The host moved its shell tool to `ops_bash`, supplied by an ops plugin rather than by DSH core, and
`SHELL_TOOLS` is a fixed name list: a plain `ops_bash{command: …}` classified `null` — deferred, i.e.
**no review at all** — and 16 of 16 destructive commands tried against it were missed. Destinations had
the same hole a level down: they were recognised only by an enumerated key, so
`ops_bash{script_path: "C:/Windows/x.sh"}` never produced the "outside the project" escalation.

Classification is now by **shape**: a tool whose name looks like a shell, or a call that carries a
program body under a command key, is `medium` (the name list is kept as a fast path); a string value
that is an absolute path is a destination whatever its key is called — except under a key that names
TEXT (`pattern`/`queries`/`old_string`/`content`/`prompt`/…), because `ops_grep{pattern: "/etc/passwd"}`,
`edit{old_string: "/api/v1"}`, `web_search{queries: ["/usr/share/doc"]}` and `subagent{prompt: "/plan
this"}` are not destinations and the false reason was itself a denial at the default strength; and
`cwd`/`workdir`/`cd` are judged as
working directories with their own reason instead of being counted as destinations. Exemptions,
exfiltration precedence and the unknown-tool default (`null` = defer) are unchanged. The
self-deployment exemption now shares both shape tests — a shell-looking NAME cannot reach it just
because the call carries no command key, and it reads the same shape-aware destination set, so an
unlisted absolute path outside the package removes the exemption instead of being invisible to it;
the installed copy's own conditions are otherwise unchanged. Six mutants were added to
`tooling/mutation-check-approval.mjs` for these rules.

Two follow-ups the PASSing review recorded as minors, fixed in the same day: a working directory
outside the project is checked **before** the self-deployment exemption (it received destinations
only), so `write{file_path: "<package>/x.js", cd: "C:/Windows"}` can no longer be laundered to `low`;
and `TEXT_KEYS` covers the structured-output citation keys (`verified`, `where`, `reach`,
`observations`), so a report quoting an absolute path is not read as an outside destination.

### Fixed — `workflow_gc action=list` could not read back what it recorded

Found while using the tool on this project (the dogfood feature): the list branch returns the entries
under `ledger.constraints`, but the report read a top-level `constraints` key that no branch produced, so
`action=list` answered with the ledger path alone. A rule written through the confirmed `action=add` path
could only be read with `cat .dsh/CONSTRAINTS.json`. The list now prints every entry (id, status, rule)
with its `retire_when`, and a mutant in `tooling/mutation-check.mjs` pins it.

---

## [Unreleased] — 2026-10-25

### Changed — the checkout is version 0.3.0

`package.json` moved from 0.2.0 to 0.3.0. The recovered tree plus the P3 changes is a different
artefact from the 0.2.0 release and from the `3d6dd16` build, so it needs a version of its own. It is
not a published release: no 0.3.0 build was published. It **was** the version deployed on 2026-10-25,
when 0.3.0 was synced to both install roots (see the header); check what is installed now with
`node tooling/sync-to-profile.mjs --check`. It records that the tree carries the P1/P2/B1+ code, the
P3 hardening and the recovery — none of which were in the 0.2.0 release.

### Recovered — the lost workspace

A `workflow_review` reviewer created a directory junction to the workspace and ran a recursive delete;
Node followed the link and emptied the checkout, taking git history, the `.dsh` state and the
uncommitted work. The tree was rebuilt from the DSH **session logs**: all 57 workspace logs were
decompressed, every successful `write`/`edit` was indexed and replayed onto the 0.2.0 tree between the
0.2.0 commit (`2026-10-24T05:09:29Z`) and the incident (`2026-10-25T04:51Z`), with CRLF normalised
first (the logs are LF, the checkout is CRLF), and the P0 review-isolation patch merged back with
`git apply --3way`. This is reconstruction by evidence, **not** a byte-for-byte git restore. The
durable record — the exact method, the verbatim lock-probe results, the handoff corrections and what
still cannot be claimed — is [`docs/RECOVERY.md`](docs/RECOVERY.md).

Two corrections to the first handoff, which are the reason it was rewritten: the installed copy it
called "P2.B1+" was not that baseline — `lib/git-changes.js` existed nowhere on disk, and the deployed
`lib/` predated the git cross-check entirely (nothing in it referenced `git_cross_check`, while the
recovered tests exercise it); and the junction facts are narrower than first stated: a junction created
**inside the DSH sandbox** with `fs.symlinkSync(target, path, 'junction')` (its substitute name
rewritten to `\??\Global\C:\…`) is invisible to `lstat` (measured: `isSymbolicLink()` false,
`isDirectory()` true) and to `realpathSync` (it returns the link path itself), while
`realpathSync.native` resolves the target and `Dirent.isSymbolicLink()` flags the entry — but an
**ordinary** Windows junction is reported by `lstat` as a symlink and resolved by `realpathSync`, so the
guard uses native realpath plus Dirent, which see both spellings (see `docs/PITFALLS.md`). Test totals
are not restated here; they drift.

### Added — the lock probe no longer invents a verdict

`tooling/mutation-check-lock-probe.mjs` captured its child through a piped `spawnSync`. The DSH
sandbox denies that pipe (`EPERM`), so the child never started, `status` came back `null`, and the
probe read "nonzero" as "the mutant was caught": it printed `4/4 caught` with zero tests executed.
It now calls a mutant caught only when a real test failed next to a passing one, runs the unmutated
baseline first, and reports `NOT RUN` with exit **2** when no honest verdict exists (the sandbox
without `DSH_WORKFLOW_SANDBOX=1`; a normal terminal runs the real L1–L4 mutants). The exit codes are
documented as not-a-pass where they are not a pass, and `test/lock-probe.test.mjs` pins the verdict
classes.

### Fixed — the review fingerprint and `sync --check` are line-ending insensitive

The review fingerprint hashed raw bytes while this checkout holds both styles (every tracked blob is
`i/lf`, a number of files are `w/crlf` on disk), so re-materialising a file's endings — a fresh
checkout, a restore from an LF session log, an editor normalising on save — marked an unchanged
reviewed file STALE and made `COMMIT`/`HANDOFF` refuse an artefact the review had approved. The same
bug made `tooling/sync-to-profile.mjs --check` print `DIFFERS` for an installed copy that was the same
text. `lib/eol.js` is now one shared rule: CRLF and a lone CR fold to LF for identity checks only, LF
content is returned as the same Buffer (so every digest recorded before the change keeps its value),
and content containing a NUL byte is treated as binary and left byte-exact. The sync decision moved
into `tooling/sync-plan.mjs`'s `planSync` so it can be tested without a deployment. Pinned by
`test/eol.test.mjs`.

### Fixed — the small defects routed from the P3 reviews

- **Snapshot cleanup keeps trying for longer.** The guarded delete now retries 8 × 250 ms and Node
  backs off linearly, so the window is ~9 s instead of ~1.8 s (the old 5 × 120 ms); a reviewer's
  own `npm test` children were still holding the copy after the shorter window. It stays bounded,
  and a failure still reports the path to delete. A test pins the window, the fact that the delete
  guards run BEFORE the delete is attempted, and the reported path.
- **`sync-to-profile.mjs`'s exit code is now a pinned contract.** An absent `DSH_WORKFLOW_SRC`
  exits 1 with `the workspace root does not exist`; the old script printed `absent:` and exited 0,
  which made a mistyped root look like a clean run. `test/sync-to-profile.test.mjs` holds it.
- **The changed-files alias test can now fail.** The fixture is a junction ancestor instead of an
  uppercased path (which `path.win32.relative` folds), so reverting `canonicalPath` reproduces the
  `..\..\` bug on any Windows machine rather than passing.
- **Docs no longer restate drifting test totals.** The stale 576/569 figures in README, TESTING,
  CONTRIBUTING and ROADMAP say "0 fail" instead, which is the only number that must not drift.
- **`workflow_status` refuses an unusable `work_unit`, like every other tool.** The label used to be
  passed straight to `readFeatures` and `readState`, which printed the validator's sentence twice
  under `feature file problem:` — a caller whose ARGUMENT was wrong was told its feature file was
  broken — and a project that had not opted in swallowed the label entirely. It is now validated
  before anything is read and refused with `bad-work-unit`, naming the accepted characters; the
  renderer prints that refusal instead of throwing on a payload with no report sections.
  `test/work-unit.test.mjs` pins the wording, the single sentence, and the non-opted case.
- **Reviewer step 4 no longer points at a list that may be absent.** With a `changed_files` list the
  step says to compare `git status` against it; with none it says git is the only scope evidence and
  does not emit "listed above" (the file-list section is not rendered in that case either). Both
  branches are asserted in `test/review.test.mjs`; before that test existed, reverting the branch
  left the suite green. **The git cross-check section had the same defect and now reads the same
  fact**: an explicitly EMPTY `changed_files` (schema-valid) used to render "the list above" while no
  list section existed — found by the 2026-11-01 re-review, fixed, and pinned in the same test file.
- **Housekeeping:** `collectGitChanges` owns its JSDoc again; `sync-plan.mjs` no longer exports its
  internal `walk`, reuses `sameTextContent`, and its `mkdir` comment states the measured truth
  (`fs.cp` creates missing destination parents); the governance harness's `PASSEED` typo is fixed,
  its exit-code collision with the lock refusal is documented with why it is kept, and the lock
  probe's GREEN rule is aligned with it.

### Added — mutation coverage for HANDOFF governance, the waiver and the docs fast lane

`tooling/mutation-check-governance.mjs` adds seven mutants for the rules `test/governance.test.mjs`
states: the open-feature refusal, the empty-waiver-reason refusal, the waiver's durable audit record,
the docs `BUILD → EVALUATE` edge, the "no recipe adds `BUILD → COMMIT`" invariant, the immutable base
graph, and the fast-lane announcement. Unlike the other harnesses it never writes `lib/`: every mutant
runs the real suite in a unique `%TEMP%` copy, so no mutant can reach the canonical sources, and its
integrity line `canonical sources unchanged ... YES` checks `lib/tools.js` and `lib/advance.js`
byte-for-byte. It still takes the shared `tooling/.mutation-lock` like every other harness. Its verdict
logic is itself pinned by `test/governance-mutation.test.mjs` (a red baseline, a crash with no passing
test, and red-for-the-wrong-test are each NOT a catch). Measured 2026-10-25: baseline green, G01–G07
all CAUGHT (read the harness output for the counts). `lib/review.js` now discovers it, so a change to
`lib/advance.js` or `lib/tools.js` names it in the harness plan.

### Fixed — a review can no longer destroy the project it reviews

On 2026-10-25 a `workflow_review` reviewer created a directory **junction** to the workspace under
`%TEMP%` and ran a recursive delete; Node followed the link and emptied `D:\DSH_Work\WorkFlow`,
taking the git history, the `.dsh` state and the uncommitted work with it. The review result itself
labelled it "reviewer-side data loss, not a defect in the author's change" — the harness allowed it.

What the measurements showed (Node v24.18.0, Windows): a review child inherits the **parent's**
working directory and file policy — a `cwd` in the spawn request does not move its sandbox root, and a
write into the real project still succeeds. A plugin cannot make a child it does not control
read-only. A junction created *inside the DSH sandbox* with `fs.symlinkSync(target, path, 'junction')`
is invisible to `lstat` and unresolved by `realpathSync` (only `realpathSync.native` and `readdir`'s
`Dirent.isSymbolicLink()` see it); an ordinary Windows junction such as `C:\Documents and Settings` is
reported as a symlink — so the guard cannot depend on either spelling. See
[`docs/PITFALLS.md`](docs/PITFALLS.md) for both measurements.

So the guard is the **transaction**, not a prompt. `workflow_review` now snapshots the project into an
isolated temp root (a real copy, never a link; links are audited and escaping ones refused), points the
reviewer at that copy, and re-scans the real project when the child finishes: deletions are restored
byte-for-byte, modifications and additions are reported but not reverted (a concurrent human edit is not
the reviewer's doing), and any difference makes the review **contaminated** — it cannot pass at any
score, and its verdict is discarded. The copy is removed only if it is not a reparse point, contains no
link, resolves inside the snapshot root, does not contain or equal the project, and its root still
carries the marker this plugin wrote; the canary outside the copy must survive. A snapshot that cannot
be built (unreadable tree, escaping link, size caps, failed copy) means **no reviewer starts**, and a
snapshot is kept when it is the only remaining copy.

New module `lib/review-sandbox.js`; every case lives in `test/review-isolation.test.mjs` (the count
is not restated here because it moves with each added case), including an incident replay that deletes
the project through a junction and requires every byte back. Mutation check (manual,
throwaway copy): removing the restore → 3 red; ignoring the contaminated fence → 4 red; removing the
reparse-point delete guard → 1 red.

---

---

## 2026-10-25 — P2 governance (deployed at `3d6dd16`)

These are user-visible changes on top of 0.2.0. They were written before a deployment and were synced
later: the build at that point matched commit `3d6dd16`, which contains this code (measured 2026-10-25,
modulo line endings). `3d6dd16` was this code's first deployment, and the later 0.3.0 sync replaced it;
what is installed NOW is a question for `node tooling/sync-to-profile.mjs --check`, not for this entry.

### Added

- **HANDOFF refuses while features are open, and can be waived explicitly.** `workflow_advance` to
  HANDOFF returns `open-features` and names the unfinished features. The only way past it is
  `waive_open_features: true` plus a non-empty `waiver_reason`; the waiver is recorded in
  `.dsh/WORKFLOW.json` (`waivers`) and in the transition's history entry, and echoed in the reply.
  A waiver waives the **feature count only** — a stale reviewed PASS, unreadable evidence or an
  illegal transition still refuse — and a blank reason is refused. The reason is capped at 500
  characters where it is stored and rendered. **In the `3d6dd16` build.**
- **`workflow_status` reports feature counts and the open set:**
  `features: 1/2 complete, 1 open` plus one `open:` line per unfinished feature, so "phase EVALUATE"
  no longer hides remaining work. The block is additive: a project with no features renders exactly
  as before. A corrupt `FEATURES.json` now prints its `feature file problem` even when the file
  reads as zero features, which is precisely when the problem is the only useful fact. **In the
  `3d6dd16` build.**
- **`recipe: docs` has a fast lane.** The phase machine may go `BUILD → EVALUATE` directly, skipping
  `VERIFY`, and the move names what it skipped. That is the only edge the recipe adds; no recipe
  adds `BUILD → COMMIT`, and `COMMIT` itself is not review-gated (`VERIFY → COMMIT` exists). Other
  recipes keep the plain graph. **In the `3d6dd16` build.**

### Fixed

- **The declared `changed_files` is cross-checked against git.** When the reviewed project is a git
  checkout, `git status` is read through argv (never a shell) and a path the declaration omitted is
  added to the classification evidence and to the reviewer's prompt; git's own bookkeeping files are
  excluded. A capped scan (>400 sorted paths) is reported as `complete: false` and
  `workflow_review` returns `changed-files-incomplete` **before starting a reviewer or resolving a
  class**, because a security path sorted after the cap was never evidence.
  The durable evidence row's `files` / `files_fingerprint` cover the declared reviewed set plus
  **tracked** modified additions only; untracked (`??`) additions are still prompt/class evidence and
  are recorded in the bounded `git_cross_check.untracked`, but deleting a scratch file after a
  review no longer turns a fresh PASS into a false STALE. Git paths keep leading/trailing spaces, so
  a filename with a leading space is not collapsed into its sibling. **In the `3d6dd16` build.**

---

## Unreleased — P2.B1+ (code deployed at `3d6dd16`; docs and tests not)

This batch was committed on `fix/p2b1-plus` and its **code** was in the `3d6dd16` build as deployed
then (measured 2026-10-25, modulo line endings). Its tests and documentation were **not** deployed at
that point: a `file:` dependency copies the package's listed files, and `docs/`, `test/` and the
`run-*.mjs` scripts are not all in `files`. It was never exercised as a released build; do not read
the code installed from any build as a 0.3.0 release.

### Fixed
- **Mutation harnesses now run inside the DSH Windows sandbox.** Each harness captured its child through a
  pipe, which the sandbox denies (`EPERM`), so the harnesses could not start their child there. They now
  capture stdout/stderr through temp-file descriptors (`tooling/child-output.mjs`); TAP parsing, exit
  codes, the shared lock, restoration checks and printed wording are unchanged. Verified by
  `mutation-check-approval.mjs`, `mutation-check-verification.mjs` and `mutation-check-work-unit.mjs` in
  the sandbox. The settings-page, panel and project-tab harnesses still need a normal terminal because
  they launch Chromium.
- **The bootstrap `open_feature` message no longer contradicts the report.** A satisfied item used to say
  "Every feature is already complete; move to HANDOFF." while features were still open, because its todo
  branched on `counts.total > 0`. Both halves now read `counts.open > 0`; covered by
  `test/governance.test.mjs`.

### Added — governance and a docs fast lane
- `workflow_status` reports feature counts and the open feature list.
- `HANDOFF` is refused while features are open. The only way past is an explicit `waive_open_features`
  with a non-empty `waiver_reason`, recorded in the state; a waiver never waives a review.
- `recipe: docs` adds exactly one edge, `BUILD → EVALUATE`, skipping `VERIFY`; no recipe adds
  `BUILD → COMMIT`, and review still gates completion.
- The author guidance now tells the author to run `git status --porcelain` before review and declare
  every changed path; the reviewer prompt tells the reviewer to run it and report omitted paths as issues.

### Changed — the first framework cross-check prototype was dropped (later re-landed)
- A framework-side check of `changed_files` against `git status --porcelain` was prototyped and **not
  landed at that point**. `git status` sees only uncommitted changes (so it is not a security boundary), its default
  piped runner is denied in the sandbox (`EPERM`) so the check fell back to the declared list and reported
  `NOT CHECKED`, and its marginal value did not justify 649 implementation lines plus roughly 1,240 lines
  of tests and four failed reviews. The reviewer-side instruction above replaced it then; the check was
  **re-landed later** with argv-only git execution, evidence addition and a bounded scan — see the
  "P2 governance" entry above and `docs/DESIGN.md` §11.3, which records why a real design would need a
  base-commit diff.

### Testing
- Unit suite: **0 fail** in the DSH sandbox; the environment-gated cases skip with a reason (see
  `docs/TESTING.md` Layer 1.1), and a normal terminal runs them too. Totals drift as work lands, so
  they are not restated here.

---

## [0.2.0] — 2026-10-24

The A1–A5 batch, plus the follow-up hardening found by independent review. The final release candidate
was independently reviewed (security class, PASS 8.86), synced byte-for-byte to both plugin roots, and
live-verified after a DSH restart: `workflow_status` reports `startActivation=yes`, and a delegated
child's gate-weakening write was refused automatically and left the probe file unchanged. This paragraph
was corrected by a docs-only follow-up after deployment; no code changed.

### Fixed — the A1–A5 bug-fix batch

- **A1 — `workflow_status` and `workflow_review` disagreed about delegation.** Status probed `ctx.get`
    then the property; review read `exec.subagents`, the registration-time property, and the OUTER
    context, so a service reachable only through `get` was invisible to review. Both now use one
    `resolveSubagents()` at call time; `lib/index.js` passes a live getter; status prints a separate
    `review route:` line.
    The service API also has two generations: older hosts expose `subagents.start(provider, request)`,
    while the current host exposes `subagents.startActivation(spec)` and **no `start`**. Requiring
    `start()` (the first A1 fix) correctly rejected a decoy but also rejected the real current-host
    service, which is why the live status said `probe service start=NO`. Resolution now accepts either
    entry point and prefers a service-shaped property over a `get` facade; the review calls
    `startActivation({ provider, label, request, signal, delivery: 'caller' })` when that is what the
    host has. Regression tests cover a get-only service, a decoy, `startActivation`-only, and the
    get-facade/property fallback.
- **A2 — the approval gate could be lowered by the session it judges.** The refusal text named
    `workflow_set path=approval.strength value=llm-only/off`; `workflow_set` was classified `low`; the
    write needed no confirmation and took effect on the next call. That is a self-authorization, and it
    is now closed in four layers: a human-only remedy text; a tool-level refusal of weakening writes
    (root can apply one only after a real `userQuestions` confirmation, a child cannot); the pre-execute
    gate classifies gate-setting writes as `medium`; and the process keeps the strongest gate it has
    seen per project, so a direct file edit or a deleted opt-in file cannot lower or switch it off until
    a restart. A live child probe exposed two more holes in the gate layer: the pre-execute resolver
    read only the session cwd, so `workflow_set workspace_dir=<target>` could leave the gate inert;
    it now judges the explicit target project for `workflow_set`/`workflow_init`. And the shared
    confirmation helper hardcoded the constraint-ledger sentence, so a refused gate write named the
    wrong file; the wording is now parameterised, says the refusal is automatic rather than a human
    declining, and names the root-conversation/user remedy. Every write to an approval/evaluator/
    verification section is now confirmable, not only a delta the writer models; the delta for a
    non-approval write is measured against the file, so confirming a verification change cannot clear
    the approval memory and legitimise an earlier direct edit. `workflow_status` reports
    `DOWNGRADE IGNORED` / `OPT-IN FILE MISSING`. A `dry_run` of a gate-setting write now validates
    and reports without asking or writing, and the report still records that the real write would
    require confirmation. The decision to make it strict was the user's: the agent cannot change the
    gate on its own.
- **A3 — the test runner was blocked by the DSH sandbox.** `npm test` now runs `run-unit-tests.mjs`,
    which detects the sandbox's piped-child `EPERM` and sets `DSH_WORKFLOW_SANDBOX=1`; the six
    environment-dependent tests (five mutation-lock races and the Chromium layout measurement) skip with
    a visible reason, so the suite was 525 tests / 518 pass / 7 skip / 0 fail in the sandbox at the time. A
    normal terminal does not set the flag and runs them. `npm run test:sandbox` forces the mode.
    `tooling/mutation-check.mjs` also normalises CRLF for anchor matching, restores the original
    Buffer, refreshes its M15 anchor, and exits 3/2/1 on restore/apply/survivor failures. The
    standalone M6 mutant is removed because the validator masks it (M6b remains the meaningful
    mutation), and the M11/M17 must-lists now name the assertions that actually catch them. Result:
    27/27 caught, exit 0.
- **A4 — the change classifier treated an external project's `.js` as a security surface.** The
    built-in lists describe this plugin's own repository, so every unknown external source failed
    closed. A project can now declare `verification.sources` / `security` / `ui` and explicitly set
    `allowUnknownSources: true`; the built-in lists apply only to the installed plugin's own package;
    an invalid classification is ignored as a whole, not half-applied. Under `advisory`, a contradicted
    declaration now says `DECLARATION CONTRADICTED` instead of printing `CLASS REFUSED` for a refusal
    that did not happen; `enforced` still refuses. A project file the parser could not fully read is
    no longer merged as "verification not configured": the review uses the strict fallback
    (`enforced`/`always`, unusable classification) instead of silently running under `off`.
- **Release hardening (0.2.0).** `workflow_set`/`workflow_init` now refuse a present-but-unreadable
    project file instead of dereferencing `null` or overwriting it; the verification writer is
    re-validated by the same reader as the gate (policy, confirmation, report, classification, and
    unknown keys, and nested paths are refused); an unreadable harness table is carried into
    status/audit as "UNREADABLE", not read as "no harness covers this"; the static model guidance no
    longer asserts a project policy it never read; the init render carries the refusal reason; the
    status version is read from `package.json`; repairing an unreadable approval section clears the
    stale "gate broken" flag while keeping the stricter per-axis values; and the diff parser reads
    only header blocks, unquotes git paths, and handles `diff -ru` boundaries. The release tooling is
    path-portable and has a Windows CI workflow.
- **A5 — a review that did not run was recorded as a FAIL.** `workflow_review` stored every
    `runReview` outcome; `unavailable`/`misconfigured`/`exhausted`/`incomplete` then became
    `passes:false`, `attempts+1`, a `blocked_reason`, and an evidence row with null
    round/overall/fingerprint. Only `status === 'reviewed'` is stored now, and `record-review` refuses
    a non-verdict even if one arrives another way. A "review did not run" is no longer evidence for
    either outcome.

### Added

> **Deployment status as of 2026-10-25.** The items below that say "Not deployed" were written at the
> 0.2.0 release, before the P2.B1+ batch was synced. Their code was in the `3d6dd16` build as deployed
> then; the renders and real-host checks some of them call unverified are still unverified (see
> ROADMAP.md). The tags are kept as the state at the time they were written.

- **Risk-graded verification depth** (`verification.policy`). A change can be declared
  `docs` / `ui` / `logic` / `security`, and the framework checks that declaration against the files
  actually changed. The resolved depth is the **stricter** of the two, so a declaration can only add
  cost, never remove it; `security` is not degradable at any setting, and a refusal names the
  contradicting file while still reporting the class and depth that will be used. `ui` asks for a human
  to look at the rendered result in addition to the unit suite and every covering mutation harness.
  Two fail-closed rules: the shallowest class with no evidence is refused, and no declaration with no
  evidence raises the depth to the every-harness rung, with review as the substitute when no harness
  covers the files. **`verification.policy` defaults to `off`
  and changes nothing until it is enabled** — with it off, an undeclared call behaves byte-for-byte as
  before. Not deployed.
- **The conversation tab 「工作流（本工程）」**, a read-only view of this project's workflow. Not
  deployed.
- **The project tab now shows the actual effective configuration** rather than only the file's path,
  its raw text and its explicitly set top-level keys. It shows the answer first and the raw text after
  (kept as the checkable authority), one group per top-level section in the defaults layer's own key
  order, and one row per setting as dotted path + value + **layer badge**: `本工程覆盖` (project
  override, with `默认值：X` appended only when the inherited value differs), `继承自默认值`,
  `未知` (no value shown), or `已拒绝→fail-closed` (with `文件要求：X` and the reason). An overview
  line counts project overrides, inherited values, unknown values and fail-closed values, computed from
  the same rows the table renders. A project with no `.dsh/workflow.yml` says "not opted in" and shows
  **no defaults table**. Not deployed.
- **Work-unit isolation.** `workflow_advance`, `workflow_review` and `workflow_gc` take an optional
  `work_unit`; state then lives in `.dsh/work/<id>/` instead of `.dsh/`, so a delegated child can drive
  its own phase machine without colliding with its parent's. The default path is byte-for-byte
  unchanged, no existing file is migrated, and `workflow_status` lists units and reports nothing when
  there are none. Unit ids are a **path segment**, so an unusable id is refused rather than sanitised.
  **Not deployed** — the journal records this as deliberately not synced, and warns that the sync must
  carry the new `lib/work-unit.js` or tool registration fails at import. No record in this repository
  shows the later sync: an earlier revision of this paragraph pointed at "`TESTING.md` §6", which
  records the working discipline, not a work-unit run, so that pointer was wrong and the question is
  left open here.
- **The sidebar 「工作流设置」 panel.** A sidebar entry plus its body, registered from the existing
  browser bundle (not a second bundle: a `<package>/panel` row can never ship one), gated by
  `showInSidebar`. Turning the panel off leaves the six tools working — "panel disabled, tools
  unaffected" is the point. The switch can be switched back on from the panel row's own settings page,
  which is the only in-product recovery path, because `showInSidebar` lives in the profile patch above
  `.dsh/workflow.yml` and the writer rejects booleans. **The rendered result has not been seen** — see
  ROADMAP.md. Not deployed.
- **A self-deployment exemption in the approval gate.** Deployment previously had to be performed out
  of band, leaving no audit record, or by opening a configuration window to disable the gate. The
  exemption authorises file tools carrying explicit destination paths when every destination resolves
  inside the plugin's **own installed package directory**, every source is inside the session project,
  and the call is neither a shell/exec channel nor anything carrying a command/script body. The anchor
  is the directory the running module was loaded from — **not a config item**, with no way to point it
  at an arbitrary path. It runs **after** the exfiltration rule, so a call that also looks like
  exfiltration stays high and is still refused monotonically, and `approval.strength`, the risk
  threshold and `approval.denyHighAlways` all still apply. Authorised releases are counted
  (`selfDeployAuthorised`, incremented only on a real release) and logged on an `info` line naming the
  anchor; an unresolvable anchor reports **DISABLED** rather than widening the range. **This cannot
  authorise its own first deployment** — the copy currently running the gate predates the exemption, so
  the first sync still needs a human or a session the gate does not govern. Not deployed.

### Fixed

- **The sidebar switch wrote the core row while the gate read the panel row**, so the switch did nothing
  at any value — with 417 tests green, because nothing bound the namespace written to the namespace
  read. The switch and the gate now use the same panel controller, with a regression test named for
  exactly that property.
- **The panel body had no translation seat** and rendered Chinese in an English session without
  re-rendering on language change. `locale` is now declared on the body registration as well as the
  icon, and on the row settings registration, which had the same pre-existing gap. In the same change,
  the panel row registers its own settings page so the sidebar switch is no longer a one-way door.
- **The sidebar panel's label column was about one character wide**, wrapping Chinese labels one
  character per line, and the panel rendered as two columns even though the source was already
  single-column. Root cause: `minmax(0, 1fr)` resolves to 0 in a grid with no definite width, and each
  hint's `grid-column: 2` **created** the implicit second track that took the width. The row template is
  now `100%` (definite), hints and warnings span `1 / -1`, and rows carry a full-width divider. Measured
  in a real engine: `0px 244px` → `264px`, with the settings page unchanged as the control. Not
  deployed; the visual result is still a human's check.
- **Flattening of user-editable fields was incomplete** in the advance, GC and constraint reports: a
  newline in a rejected work-unit id, a phase name, feature text, a `blocked_reason`, or a constraint's
  `rule`/`why`/`signal` could forge a whole extra line in the report a model reads. `rule` was injectable
  through the legitimate `workflow_gc action=add` path, with no hand-edited file needed. One shared
  `oneLine()` now covers the C0/C1 range including U+0085, U+2028 and U+2029. The fixes that followed
  the second review round have **no independent review coverage** — the review budget was exhausted;
  see ROADMAP.md.

### Changed

- **Mutation harnesses can no longer run concurrently.** Two running at once previously left **two
  mutants permanently in the source tree while both processes printed `sources restored byte-for-byte:
  YES`** — each verified only its own restoration. A shared lock now refuses the second harness loudly,
  exiting 2 with no queueing, and one harness that had never verified its own restoration now does
  (exit 3 if it fails). Stale-lock takeover no longer treats an unreadable age as infinitely old: an
  unreadable age with a live holder is **refused**. Contributor-facing; no deployment required.

---

## 2026-10-12

### Added

- The settings page gained the nested controls that previously required `workflow_set`: a checkbox list
  of the 13 `modules.*` switches, review dimensions, each veto dimension, the subagent depth cap
  (offering only 1 and 2, because `maxDepth` is an absolute tree bound and the reviewer needs depth 2),
  the concurrent-subagent cap, approval exempt tools, and the three `retireCheck` fields. The list of
  module keys is derived from the configuration itself, so adding a module in `lib/config.js` makes the
  control appear without touching the browser code. Deployed (`sync complete: 4 copied, 19 already
  identical`) and the rendered page was verified from a user screenshot.
- The panel and page layout styles are now measured rather than asserted: a headless-Chromium tool
  resolves the grid geometry of both surfaces, and the style objects are extracted **from the shipped
  `lib/client.js`** so the test measures the published styles rather than a transcription. Where no
  Chromium-family browser exists, the case is skipped and says the geometry cannot be measured.

### Fixed

- **Lost updates when two controls in the same configuration section were clicked within one
  round-trip.** The second write expanded a stale copy of the whole section and reverted the first
  click — reachable with approval strength + risk threshold, and with the acceptance bar + independent
  review. Every nested write is now a single-key operation built by one shared helper, and the
  settings page cannot write a value the host's readers will reject (for example an empty `dimensions`
  list, which the host accepts and the gate then rejects, leaving a project where every review fails).
  Removing a dimension from the scoring list prunes it from the veto list in the same atomic write.
  Deployed.
- **Module list keys** are derived from the snapshot, and each is written as one nested operation;
  `modules.isolation`'s control had written the whole `modules` section. A non-object `modules` section
  renders a placeholder instead of crashing.

### Changed

- **The refusal message for an unsatisfiable approval policy no longer reads as a human declining.**
  When approval prompts are unavailable in a session, `approval.strength: ask-user` auto-denied every shell
  call with `the user rejected tool "pwsh"` — indistinguishable from a human declining, and it locked the
  plugin's own development environment. The gate now probes whether this session can answer an approval at
  all and, when it can prove it cannot, refuses with an explanation that says the denial was **automatic**,
  that nothing ran, and that retrying cannot help, plus the remedy. When it cannot prove it, the original
  behaviour stands — an unreadable channel is never reported as disabled. `workflow_status` marks the
  configuration as **unsatisfiable here** when it can probe, and otherwise prints an explicit IF-clause
  rather than claiming a probe. No allow/deny decision changed. Deployed.
- `evaluator.maxRounds` is **2**. Running out of review rounds returns `exhausted`, which is a
  **terminal state** — take it to real-host verification or to a human rather than trying to open another
  round. This is the review budget; `acceptance.maxRounds` stays 3, because negotiation rounds are not
  review cost.

---

## 2026-10-11

Working down from the earliest record: the journal supports only this date as the earliest dated work below.
Item A (graphical parameter editing) is not dated in the journal and is grouped here rather than assigned a
date the sources do not support; the six tools likewise include work that predates this date.

### Added

**The six tools.** Each is a name a model can call; the "writes?" column is the user-visible contract.

| Tool | What a user gets | Writes? |
|---|---|---|
| `workflow_status` | phase, effective configuration, resolved verification depth, service availability, host diagnostics. Read-only. | no |
| `workflow_init` | opts a project in by creating `.dsh/workflow.yml`. Idempotent, atomic. **The plugin is inert for a project until this file exists** — installing it does not change any existing conversation. | yes |
| `workflow_set` | reads or changes one project-level parameter, with path and enum validation; refuses to write to a project that did not opt in | yes |
| `workflow_review` | starts a fresh reviewer subagent for an independent verdict, taking a change class and `changed_files`/`diff` so the declaration can be checked rather than believed | records a verdict |
| `workflow_advance` | drives the phase machine, refuses illegal transitions and names the legal ones | yes |
| `workflow_gc` | shows which constraints are due for retirement. Only `scope=constraints` is implemented; `scope=code` and `scope=docs` **refuse** rather than pretend | asks first |

- **The phase machine**, `INIT → PLAN → PICK → NEGOTIATE → BUILD → VERIFY → EVALUATE → COMMIT →
  HANDOFF`. `BUILD` is refused until the project's own boot checklist passes, so a broken base is fixed
  before new features start. Deployed and verified on a real host.
- **Reverse self-certification.** A feature is marked complete **only** by the framework, from a review
  this session actually ran. A model claiming a pass writes nothing — even if it really did call
  `workflow_review`, if that review did not pass. Verified on a real host: with no review, the call is
  refused with "a claim that one passed is not evidence".
- **Independent review in a fresh subagent**, with the framework recomputing the total and running
  `mustPass` itself rather than trusting the reviewer's headline score. A reviewer's inflated average
  cannot override a failed veto dimension, and a duplicated dimension takes the lowest score. Missing
  reviewer, non-`completed` stop reason, or unparseable JSON all make `passed` false rather than
  "looks fine".
- **Review fingerprinting.** A pass hashes the reviewed files and the diff; editing them afterwards
  invalidates the approval, and the approval only authorises the next commit. Deployed.
- **Review calibration by reachability.** Every issue must declare whether it is reachable and give a
  concrete call sequence. Only reachable defects may push a veto dimension below the bar or block
  delivery; unreachable findings are still reported and displayed, but do not block. A low score with no
  supporting issue **does** block — a score is not evidence. This is what stopped an adversarial review
  loop that previously ran 40 minutes without converging.
- **The approval gate**: a `tools/pre-execute` listener (not `approval/request`, whose request body
  carries no tool arguments, so risk could not be judged) plus a monotonic guard that no later listener
  can flip back to allow. Three risk levels reused from the official model: `low` passes, `medium` is
  handled per strength, `high` is always denied. **Four strengths**: `ask-user`, `llm-then-user`,
  `llm-only`, `off` — where `off` still denies `high` while `denyHighAlways` is true. Anything
  unclassifiable is handed back to the host's own pipeline rather than turned into a denial. A broken
  approval section falls back to the strictest legal values, and unreachable `llm` or a protocol
  mismatch denies rather than passing. Deployed.
- **The constraint ledger with retirement conditions.** A constraint can only be retired when the
  framework has genuinely computed every declared condition, and a **natural-language retirement signal
  is always reported as needing a human** — never as satisfied, and never as unmet. Adding or retiring a
  constraint requires an exact option-label confirmation from the user; a typed custom answer is not
  consent, and a hand-built confirmation object cannot pass. Retirement is a mark, never a delete.
  Deployed and verified on a real host.
- **The graphical settings page** for the plugin's defaults, and the diagnostic line that explains it:
  `namespace census: status=ready serves=[…]` — whether `serves` contains your row is the only
  criterion for "the namespace is served". Verified on a real host.

### Fixed

- **The settings page disappeared silently.** `Config` must be a module-level static export:
  assigning it after `ctx.inject` resolves meant the host read `undefined` while building the namespace
  catalogue, dropped the entry, and closed the browser-side gate — with no error. Each Loader row must
  also carry `Config` **itself**, because the host reads the export of the module that row loaded; the
  core row had been dropped for exactly that reason. Permanent check:
  `node tooling/check-installed-config.mjs`. Deployed.
- **`maxDepth` was 1**, which forbade this plugin's own recommended architecture: main(0) → orchestrating
  child(1) → reviewer(2). Raised to 2, still bounded — the reviewer cannot delegate further. Found on a
  real host.
- **A tool call could fail with `cannot get property "subagents" without inject`** when the tool was
  registered on a context that had never declared the service. Registration now goes through
  `ctx.inject`, and the smoke test asserts the wiring.
- **`workflow_init` and `workflow_set` silently dropped `workspace_dir`** and then reported success —
  writing to the cwd project instead of the requested one. The host discards undeclared parameters with
  no error, and a delegated child's cwd is routinely not the project directory. All project-scoped tools
  now share one workspace resolver **and** a declaration test, because "not declared" is the actual
  cause. Found on a real host.
- **`action=pick` did not change phase**, and its reply said "allowed next: PICK" while already in PLAN.
  `record-review` also demanded the `diff` be retyped, and blamed the caller ("the files were changed")
  when nothing had changed. Both fixed with regression tests and mutants.
- **`bar: abc` silently disabled every veto** (`score < NaN` is always false). Values are now validated
  by type, not by coercion — `Number('')` and `Number([])` are 0 and `Number(true)` is 1, all inside the
  legal range. The same hole had a second door in a whole-section write and a third in the settings
  panel (`Number('')` → `bar: 0`, the most permissive legal value), so all four surfaces now share one
  gate definition.
- **`mustPass: []` failed every review** while `workflow_status` reported the configuration healthy:
  one function, two call sites, two different options.
- **`Date.parse` accepted garbage**, which turned three fail-closed guards into dead code:
  `added_at: 'sometime in 2026'` was reported as provably due with "283 day(s) since added_at sometime
  in 2026", and an unreadable window was treated as an open window. A strict reader is now used
  everywhere, with a UTC round-trip check so `2026-02-31` is not silently rolled forward to `2026-03-03`.
- **Self-loop log lines counted as phase transitions**, so "five BUILD entries" could be satisfied by
  five log lines that never changed phase.

### Changed

- Risks as measured against the four strengths are unchanged; `high` still always denies.
- Review verdicts gained reachability: only reachable defects may push a veto dimension below the bar or
  block delivery. See the Added entry above.

---

## Notes on what "deployed" means here

`file:` dependencies are copies, not symlinks. After any change to the plugin's own code you must sync
and restart DSH, and hard-reload the window (F12 → Network → Disable cache → F5 — `Ctrl+Shift+R` often
does nothing in Electron). Syncing **part** of the files is worse than not syncing: `lib/tools.js`
depends on `lib/work-unit.js`, and omitting the latter makes `tools.js` fail at import, removing the
plugin's entire tool surface.

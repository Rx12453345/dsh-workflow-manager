# dsh-workflow-manager

A tiered, fully switchable agent-workflow harness for [DeepSeek Harness](https://github.com/deepseek-ai) (DSH). It turns the core Harness-Engineering mechanisms — context isolation, independent review, risk-graded approval, constraint retirement — into **a block of configuration**, so "adapt the process to this task" becomes a config change instead of a prompt.

> **Design constitution: humans are lazy.**
> Every mechanism can be turned off in one sentence. The defaults run without configuration. The places that need a human decision are as few as possible, and they are the ones that genuinely need judgement.

---

## Why this exists

Long-running agent work fails in ways that extra prompting does not fix:

- **Context pollution.** Reviewer round-trips are long and mostly irrelevant to the task; when they happen in the main conversation, the signal drowns.
- **Self-certification.** An agent that graded its own work always passes. Anthropic's harness research is explicit that a self-evaluating generator is "grading its own homework".
- **Unbounded harness.** Constraints accumulate forever. Mitchell Hashimoto's rule — *when the agent makes a mistake, change the system so it cannot make that mistake again* — produces a system that only grows unless every constraint carries a retirement condition.
- **Uniform rigour.** Re-running the full review loop for a one-line CSS change, at the same cost as for an approval-gate rewrite, is how process gets abandoned.

`dsh-workflow-manager` packages the fixes for those four as switchable mechanisms, plus a phase machine and an artifact contract that make "verified" mean something a claim cannot fake.

**This plugin is inert until a project opts in.** It activates for a project only when that project contains `.dsh/workflow.yml`. Installing it does not change the behaviour of any existing conversation.

## What it does

- **Phase machine** — `INIT → PLAN → PICK → NEGOTIATE → BUILD → VERIFY → EVALUATE → COMMIT → HANDOFF`, with `BUILD` refused until the project's own sensors pass, and `HANDOFF` refused while any feature is still open (an explicit, reasoned `waive_open_features` + `waiver_reason` is the only way past it, and it is recorded in the state). With `recipe: docs` the machine may go `BUILD → EVALUATE` directly and skip `VERIFY` — that is the only edge the recipe adds, and no recipe adds `BUILD → COMMIT`; a feature is marked complete only from a review this session actually ran, while `COMMIT` itself is not review-gated (`VERIFY → COMMIT` exists).
- **Independent review** — `workflow_review` starts a *fresh* subagent that did not write the code, scores declared dimensions, and vetoes on the configured `mustPass` dimensions. A feature is marked complete **only** from a review this session actually ran. The author is told to run `git status --porcelain` before review, and the reviewer is told to run it and report any changed path the author's list omitted. The framework also reconciles the declaration with `git status` on its own (`lib/git-changes.js`) and folds an omitted path into the evidence — **evidence, not a security boundary**, because `git status` sees only uncommitted changes and a committed path must still be declared.
- **A review cannot destroy the project it reviews** — before the reviewer starts, the project is snapshotted into an isolated temp root as a **real copy** (never a link), and the reviewer is pointed at that copy. When the child finishes, the real project is re-scanned against the snapshot: deletions are **restored byte-for-byte**, modifications and additions are reported rather than reverted (a concurrent human edit is not the reviewer's doing), and any difference in a file's content, or a path appearing or disappearing, makes the review **contaminated — it cannot pass at any score**. The one carve-out is git's own bookkeeping (the index, reflogs, remote-tracking refs and transient lock files, which a read-only `git status` the reviewer is told to run — or a human's push — rewrites): those are compared by existence and kind, never by content. The copy is deleted only through guards a junction cannot satisfy (native realpath containment, a pre-delete link scan, a snapshot marker, and a canary outside the copy), and a restore is never written through a link. If a snapshot cannot be built, **no reviewer starts**. This exists because a reviewer once created a junction to the workspace and emptied it with a recursive delete; see [`docs/PITFALLS.md`](docs/PITFALLS.md).
- **Governance and a docs fast lane** — `HANDOFF` is refused while features are still open; the only way past is an explicit `waive_open_features` with a non-empty `waiver_reason`, recorded in the state, and a waiver never waives a review. The `docs` recipe adds exactly one edge, `BUILD → EVALUATE` (skipping `VERIFY`); no recipe adds `BUILD → COMMIT`. When the project is a git checkout, the declared `changed_files` is cross-checked against `git status` with argument arrays (never a shell) for **uncommitted working-tree changes**: a path git reports and the declaration omits is **added to the evidence**, so within that working tree a subset cannot buy a shallower class — a committed part of the change is not visible to `git status` and must still be declared. The omission is reported in the verdict, the reviewer's prompt, and a bounded `git_cross_check` summary persisted in the `FEATURES.json` evidence row.
- **Review fingerprinting that is rechecked** — the reviewed files are hashed. Editing them after the review invalidates the approval, and `workflow_status` reports `fresh` / `stale` / `unknown`; `COMMIT`/`HANDOFF` refuse a stale PASS for any reviewed feature. **Line endings are not content**: text is folded to LF (`lib/eol.js`) before hashing, so a CRLF checkout is not a false STALE while a real edit still changes the digest; binary files are hashed byte-exactly. A reviewer child that stops with `aborted`/`error` gets one bounded retry, with `attempts`/`stopReason` reported.
- **Context isolation** — the review round-trip runs inside a delegated child and returns only a summary, so it does not consume the main conversation.
- **Risk-graded approval gate** — `low` passes, `medium` is handled according to the configured strength, `high` is always denied through a monotonic guard that no later listener can flip back to `allow`. Classification is **by shape, not by a tool-name list**: a name that looks like a shell or a call that carries a program body is `medium`, an absolute path under any key is a destination (except under a key that names text, so a search pattern or a prompt is not one), and `cwd`/`workdir` are judged as working directories with their own reason. The single scoped exception (0.5.4) is the registered disposable copy of the exact live reviewer child; it never whitelists temp paths in general.
- **A handoff brief the next session can start from** — entering `HANDOFF` writes `.dsh/HANDOFF.md` (per work unit: `.dsh/work/<id>/HANDOFF.md`; never the tracked repository-root `HANDOFF.md`): the phase, every feature with pass/fail and review freshness, the last review per feature and what it found, the open constraints, and what blocks `COMMIT`/`HANDOFF`. Every later state write refreshes it (a phase move, or `workflow_advance action=record-review`), so `HANDOFF` being terminal no longer freezes its counts. `workflow_status` prints a bounded summary of the same builder. `modules.handoffDoc: false` turns both the file and the status section off.
- **The state remembers what the reviewer found, and judges staleness** — a review's evidence row persists a bounded summary of its findings (dimension, severity, reachability, one-sentence title; at most 10, ordered by consequence, `issuesTotal` when truncated), which `workflow_status` and the brief print per feature; a row written before this reads as "not recorded". Staleness is then **judged**: per-file digests say which reviewed file moved, so the report separates `code changed` (a re-review is owed) from `documents only` (cosmetic — the record's code claim still holds), and answers `unknown` for a mixed set with no per-file evidence rather than guessing. The classification is the project's own `verification.*` lists, not a second rule.
- **The gate is not writable by the session it judges** — a weakening `approval`/`verification` write needs a real user confirmation; a delegated child cannot ask one and refuses. The process keeps the strongest gate it has seen per project, so a direct file edit (or deleting the opt-in file) cannot lower or switch it off until a restart.
- **Constraint ledger with retirement** — constraints are recorded with a `retire_when` condition. The GC only ever suggests; it never auto-retires. A natural-language retirement signal is reported as *needs a human*, never as *satisfied*.
- **Risk-based verification depth** — optionally, a change class (`docs` / `ui` / `logic` / `security`) declares how deep verification must go, and the framework checks the declaration against the files actually changed. A project can declare its own `verification.sources` / `security` / `ui` surfaces, so an external project's ordinary `.js` is not mistaken for a security surface; an unrecognised source stays fail-closed unless the project explicitly sets `allowUnknownSources: true`. A data tree that is not executable can be listed under `verification.nonExecutable` (e.g. `data/**`): matching **non-code** files are graded `docs`, while a security/UI surface still wins and a `.js` under that tree is still not data.

## Install

The plugin is developed in a workspace, but the DSH profile lives outside it, so installation is manual.

1. Add the dependency to the profile's `package.json` — **use the directory path, not a tarball**, so code changes need no repackaging:

   ```json
   "dsh-workflow-manager": "file:<absolute-path-to-plugin-checkout>"
   ```

   **Renamed before first publish (0.5.5).** This package was previously named
   `src-12453345_-dsh-workflow`. There is no compatibility alias: in an existing profile, replace
   the old package name with `dsh-workflow-manager` in the **dependency key**, in the
   **`dsh.profile.bundles`** array, and in any **cordis module name** that names the old package;
   also remove the old installed copy and its stale **lockfile** entry, then reinstall. Loader row
   ids (`dsh-workflow-module`, `dsh-workflow-core`, `dsh-workflow-panel`), the settings config row
   id (`dsh-workflow-core`) and workflow data under `.dsh/` are unchanged.

2. Add the package name to the profile's `bundles` array, alongside the other bundles.

3. Install from the profile directory, then restart DSH:

   ```powershell
   cd <profile>
   pnpm install
   ```

The plugin's `cordis.patch.yml` is appended by the loader automatically; nothing needs to be added to the profile's patch by hand.

`file:` dependencies are **copies, not symlinks** — after editing plugin code you must re-copy and restart. See [docs/USAGE.md](docs/USAGE.md#developing-the-plugin-itself).

### Host compatibility — the reviewer output contract

The two supported DSH lines use different reviewer output contracts. The plugin selects
one per review from the selected provider's advertised capability; it does **not** check
a DSH version string.

- **Stable line (DSH 0.3.0-rc.5):** the `spawn` provider advertises
  `capabilities.outputSchema: true`; the request carries `outputSchema` and the terminal result
  returns `result.structured`. That native path is retained unchanged. It is covered by
  stable-shaped unit tests against the published provider contract only; it is **not installed
  or live-tested**.
- **0.4 line (live-tested on DSH 0.4.0-rc.1 — current):** DSH 0.4.0-alpha.2 removed
  `outputSchema` and `structured`. The request omits `outputSchema`, the reviewer prompt embeds
  a JSON-only final-response contract generated from `REVIEW_OUTPUT_SCHEMA`, and the verdict is
  parsed from the final text blocks (raw JSON, or one whole-reply JSON fence).

**Live status (2026-12-27).** **0.5.5 is deployed to the running DSH 0.4.0-rc.1 host and was
confirmed after a restart**: the settings page, the sidebar entry and the project tab were
seen working, and the project tab read this project's `.dsh/workflow.yml` and displayed the
effective configuration with no `location` boundary-validation error. GitHub Actions CI run
**52071558945** passed on **Node 22** and **Node 24** (Windows): unit suite, smoke test and
config check. This deployed build contains both the 0.5.4 reviewer-workdir approval fix and
the 0.5.5 project-tab read fix. The stable RC.5 path remains not installed or live-tested;
DSH 0.3.0-rc.3 is not supported. `package.json` declares `engines.dsh` covering both supported
lines.

**Historical alpha.2 live verification (0.5.0–0.5.3).** The alpha.2 failure was reproduced
with a live read-only `workflow_review` probe under 0.5.0. **0.5.1 and 0.5.2 were deployed to
the then-running alpha.2 host and live-reviewed after restarts: real `workflow_review` calls
passed with overall 9.14, parsed from the reviewer's final text.** 0.5.2 added schema
validation of the parsed raw object before normalisation (fail closed) and a bounded corrective
retry, sharing the existing 2-attempt ceiling with transient `error`/`aborted` retries.
**0.5.3** was deployed to that alpha.2 host and live-verified after a restart (banner
**v0.5.3**, pending ~11 MB review snapshots removed automatically). These are historical results
on the earlier DSH 0.4.0-alpha.2 line; the current live-tested host is DSH 0.4.0-rc.1.

**Reviewer workdir and approval (0.5.4).** A reviewer's disposable copy lies outside the
session project, so a shell `workdir` pointing at it used to be classified as "outside the
project" and the llm-only approval reviewer refused the call as an unverified script in a
temporary directory. 0.5.4 registers the live copy for that exact reviewer child as an approval
work root (`lib/review-scope.js`): the binding is per review, bound to the child the host
actually started (the plugin reserves the `childId` on `startActivation` only for providers that
advertise `continuable: true`, and otherwise binds from the activation receipt; the older `start`
contract uses its returned run id), valid only while the registered snapshot copy is still a
live plain directory, and released on completion, failure, cancellation and retry. `%TEMP%`,
the `dsh-review-*` prefix, the snapshot root's marker/canary, sibling snapshots and the real
project are never whitelisted by it; `..` and junction escapes remain outside. Scope containment
compares canonical native realpaths (case-insensitively on Windows), so the prompt's aliased copy
spelling (`/var` vs `/private/var`, Windows 8.3/case) is accepted without widening the root. The gate
configuration is still read from the real project (editing or deleting the copy's
`.dsh/workflow.yml` cannot weaken it, and the monotonic/opt-in gate memory key is canonicalized by
native realpath so a parent session opened through an alias shares one gate history with its
reviewer child), shell calls remain medium and still go to the approval
reviewer, and exfiltration/high-risk guards are unchanged. The reviewer prompt now permits the
copy path as `workdir`/`cwd`; the old prompt-only "do NOT pass it" workaround was removed. The
host sandbox root and default tool cwd are unchanged: the real project remains protected by the
snapshot/fence/restore transaction. This is a plugin-side fix; no host version is hardcoded.

**Reviewer snapshot cleanup and startup (0.5.3).** The reviewer's disposable copy is deleted
through the guards above. On Windows a child process whose current working directory is still
inside the copy makes the delete fail with `EPERM`; 0.5.3 waits in real time (500 ms + 1 s + 2 s +
4 s + 8 s, bounded at 15.5 s) and re-runs every guard before each retry, so a child that exits
shortly after the reviewer no longer leaves a snapshot behind. Startup cleanup is deferred (~5 s,
unref'd timer) so mounting the plugin never waits on a deletion, and is cancelled on unload. If a
delete still fails, the root is recorded in the pending-cleanup list under the OS temp directory,
reported by `workflow_status` with attempts and the failing path, and the bounded background
janitor keeps retrying for up to 10 minutes; the plugin never kills a process and never follows a
link. Cancelling a review stops the cleanup waits (a still-present root is left registered for the
janitor), and the best-effort pre-sweep wait is bounded to 15.5 s so a review can never be held up
by a long background cleanup. Excluding `.tmp` via `review.snapshot.exclude` reduced reviewer
snapshots in this repository from 213 MB to ~11 MB; that is user configuration, not a default.
`engines.dsh` and the peer dependency ranges are unchanged from 0.5.3.

**Project tab file read and the workspace-files contract (0.5.5).** DSH 0.4.0-alpha.2 changed
all six `workspaceFiles` RPCs to take a `WorkspaceLocation` (`{ path, hostId? }`) whose `path`
must be absolute. The 「工作流（本工程）」 tab therefore resolves the Session's working directory
and selected execution host on the client — `sessions.binding(sessionId)?.session`,
`session.workingDirectory()`, and the `workingDirectoryHost` projection (`{ id, cwd }` or null) —
joins `.dsh/workflow.yml` for Windows drive, UNC and POSIX roots, and calls
`read(sessionId, location, range, signal)`. DSH 0.3.0-rc.5 remains supported: its old signature is
`read(sessionId, pathString, range, signal)`, where the relative project path resolves against the
Session's current working directory. The tab retries that old string shape **once** only when a
Remote failure is `gateway/input-invalid` with
`details: { endpoint: 'workspaceFiles/read', field: 'path' }` — the old wire field's name. A
current-host `field: 'location'` failure is surfaced unchanged and is never retried; neither are
not-found, permission or transport failures. The read stays read-only, and `engines.dsh` still
declares `^0.3.0-rc.5 || ^0.4.0-alpha.2`. The failure this fixes was observed on DSH 0.4.0-rc.1.

### What you should see after installing

The plugin mounts **three** Loader rows, each independently switchable:

| Row | Package | Job |
|---|---|---|
| `dsh-workflow-module` | `dsh-workflow-manager` | Declaration only. Exists so the browser half is discoverable — see [docs/PITFALLS.md](docs/PITFALLS.md#a-slash-in-a-loader-entry-name-drops-the-browser-half-silently). |
| `dsh-workflow-core` | `dsh-workflow-manager/core` | The six model-facing tools, the phase machine, the approval gate. |
| `dsh-workflow-panel` | `dsh-workflow-manager/panel` | Owns the panel namespace and the sidebar entry. |

The host log line `dsh-workflow: core mounted. services: tools=yes, systemPrompt=yes, subagent=yes, settings=yes, approval=yes` confirms the mount.

## Quick start

In a project where you want the workflow:

1. **Opt the project in.** Ask the model to initialise the workflow, or call `workflow_init`. That creates `.dsh/workflow.yml`. Nothing happens in this project until that file exists.
2. **Ask for the work normally.** There is no need to say "use the workflow" — the model sees the project is opted in.
3. **Ask for independent verification.** The only property that matters: whoever did the work cannot declare it done.
4. **Look at the project tab** (「工作流（本工程）」) to see the values *actually in effect* for this project, and which of them are project overrides versus inherited defaults.

The full walkthrough, the three surfaces and the FAQ are in **[docs/USAGE.md](docs/USAGE.md)**.

## The six tools

| Tool | What it does | Writes? |
|---|---|---|
| `workflow_status` | Reports phase, feature counts and the open feature list, effective configuration, resolved verification depth, service availability and host diagnostics. Read-only. | no |
| `workflow_init` | Opts a project in by creating `.dsh/workflow.yml`. Idempotent, atomic. | yes |
| `workflow_set` | Reads or changes one project-level parameter, with path and enum validation. Refuses to write to a project that did not opt in. | yes |
| `workflow_review` | Starts a fresh reviewer subagent for an independent verdict. Takes a change class and `changed_files`/`diff` so the declaration can be *checked* rather than believed; a git checkout is consulted, and omitted changed paths are added to the evidence. | records a verdict |
| `workflow_advance` | Drives the phase machine. Refuses illegal transitions and names the legal ones, per recipe. This is the only path that marks a feature complete, and only from a review this session ran; `HANDOFF` needs the features finished or an explicit recorded waiver. | yes |
| `workflow_gc` | Constraint ledger: shows which constraints are due for retirement. Only `scope=constraints` is implemented; the other scopes **refuse** rather than pretend. | asks first |

## Architecture in brief

```
config (defaults) ──► project `.dsh/workflow.yml` ──► per-call arguments
                              │
                              ▼
                    phase machine (lib/advance.js)
                              │
        ┌─────────────────────┼──────────────────────┐
        ▼                     ▼                      ▼
  artifact contract     independent review     approval gate
  (features / state)    (fresh subagent)       (pre-execute)
```

- **The host half** (`lib/index.js`, `lib/config.js`, `lib/tools.js`, `lib/gc.js`, `lib/review.js`, `lib/approval.js`, `lib/advance.js`, `lib/gate.js`, `lib/work-unit.js`, `lib/git-changes.js`) registers the tools and owns all state.
- **The browser half** is a single hand-written `lib/client.js` — a lazy-CJS bundle loaded through `window.__ModuleLoader__.load({ id, factory })`. It registers both the plugin settings page and the sidebar entry. No official build toolchain is required.
- **State is JSON, narrative is Markdown.** `.dsh/FEATURES.json`, `.dsh/WORKFLOW.json`, `.dsh/CONSTRAINTS.json` are machine-owned; the documents a human reads are separate files.

Architecture, the full design rationale and every first-party source behind these decisions: **[docs/DESIGN.md](docs/DESIGN.md)**.

## Verification status

Honesty about what is proven matters more here than polish, because this project has a documented history of documents claiming things that were not true.

- **Current release status (2026-12-27).** **0.5.5** was deployed to DSH **0.4.0-rc.1** and confirmed
  after a restart: the settings page, the sidebar entry and the project tab worked, and the project
  tab read this project's `.dsh/workflow.yml` and displayed the effective configuration with no
  `location` boundary-validation error. GitHub Actions CI run **52071558945** passed on **Node 22**
  and **Node 24** (Windows). In a normal terminal the user also ran all three UI mutation harnesses
  on 0.5.5; all three reported CAUGHT — the project-tab harness caught **71/71 killable mutants**
  (1 declared behaviourally equivalent, 0 missed; 72 defined). These are dated results; run the
  checks again for a changed surface. Open items are in
  [docs/ROADMAP.md](docs/ROADMAP.md).
- **Zero failures is the bar** — run `npm test` (`node run-unit-tests.mjs`) in the environment you are
  judging; this page does not restate today's pass count. The skips are environment-gated, not
  failures: the Windows-only `SIGTERM` case always skips, and the DSH sandbox adds the cases that need a
  piped child (`EPERM`) or the Chromium layout browser. The runner detects the sandbox and the affected
  tests skip LOUDLY with a reason — **they are NOT RUN, which is not the same as passing**. In a normal
  terminal with a Chromium-family browser only the `SIGTERM` case skips; without one the layout case
  skips too. **The failure count is the number that must be zero; the totals drift as work lands, so
  they are not restated here.**
- **Mutation testing** is the layer that shows the tests have teeth: the mutation harnesses inject defects and require the suite to go red, then restore sources byte-for-byte (the governance harness instead runs every mutant in a throwaway copy, so no mutant is ever written into the canonical `lib/`; it still takes the shared lock and verifies `lib/tools.js` and `lib/advance.js` byte-for-byte). They must never be run concurrently — a shared lock refuses the second. They capture their child's output through temp files (`tooling/child-output.mjs`), not a pipe, so the constraints, approval, governance, verification, work-unit and state harnesses run **inside the DSH Windows sandbox**. The settings-page, panel and project-tab harnesses additionally run the Chromium layout test; the sandbox cannot launch that browser, so an in-sandbox run of those three hits an environment failure — not a caught mutant — and they need a normal terminal. The lock probe (`tooling/mutation-check-lock-probe.mjs`) prints `NOT RUN` and exits **2** in-sandbox **unless `DSH_WORKFLOW_SANDBOX=1` is set** — with the flag its mutants run and are caught, exit 0. The three UI harnesses refuse the same way, whatever the flag, when the browser cannot start: `NOT RUN`, exit **2**. Exit 2 is documented as not a pass.
- **This tree was reconstructed on 2026-10-25, not restored from git.** A `workflow_review` reviewer created a directory junction to the workspace and ran a recursive delete; it took git history, the `.dsh` state and the uncommitted work. The checkout was rebuilt by decompressing the 57 workspace session logs and replaying every successful `write`/`edit` onto the 0.2.0 tree between the 0.2.0 commit and the incident, with CRLF normalised first, and the P0 review-isolation patch merged back with `git apply --3way`. **That is reconstruction by evidence, not a byte-for-byte git restore.** The full inventory, the verbatim P3-1 probe results and the corrected handoff facts are in [docs/RECOVERY.md](docs/RECOVERY.md); the junction facts are in [docs/PITFALLS.md](docs/PITFALLS.md).
- **`verification.policy` defaults to `off`.** Under `off`, class/depth reporting is informational and
  changes nothing about what runs. `advisory` resolves and reports without refusing a contradicted
  declaration; `enforced` refuses one and may ask the user to confirm an override. Do not read the
  class/depth table as active behaviour under `off`.
- **Deployment scripts are not exempt; per-file deployment is.** `sync-to-profile.mjs` is still
  refused as an opaque script. The self-deployment exemption covers file tools carrying explicit
  destinations inside the plugin's own package, and the running 0.5.5 copy contains it (it shipped
  in 0.2.0 and was deployed with 0.3.0), so later per-file deployments from the session project
  into that package are authorised with an audit record. A host still running a pre-exemption copy
  still needs one out-of-band full copy, performed by a human or a session the gate does not govern.

The unverified and deliberately-unimplemented items are listed in **[docs/ROADMAP.md](docs/ROADMAP.md)** rather than implied to work.

## Documentation

Each document has exactly one job.

| Document | Job |
|---|---|
| [docs/GETTING-STARTED.zh-CN.md](docs/GETTING-STARTED.zh-CN.md) | **中文入门指南.** For someone who does not configure software: two sentences to remember, what to say for each kind of project, and what to do when it feels slow. |
| [docs/USAGE.md](docs/USAGE.md) | **For users.** The four-step start, the three surfaces, the nine phases, the FAQ. |
| [docs/DESIGN.md](docs/DESIGN.md) | **Why it is built this way.** Design decisions and the first-party sources behind them. |
| [docs/PITFALLS.md](docs/PITFALLS.md) | **What went wrong.** Every hard-won trap, with the root cause and the fix. |
| [docs/RECOVERY.md](docs/RECOVERY.md) | **Historical incident record (frozen).** The 2026-10-25 data-loss incident, the replay method, and what the reconstruction can and cannot claim. Current status is in ROADMAP.md. |
| [docs/TESTING.md](docs/TESTING.md) | **How to verify a change.** The six verification layers and the depth policy. |
| [docs/ROADMAP.md](docs/ROADMAP.md) | **Current status and open items.** What is verified now (2026-12-27, 0.5.5), what remains unverified, deliberate non-implementations and known debts. |
| [CHANGELOG.md](CHANGELOG.md) | User-visible changes, newest first. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | What must run before a change is considered done. |

---

## Development

```powershell
cd <plugin-checkout>

npm test                                   # the full unit suite; auto-detects the DSH sandbox
npm run test:sandbox                       # force sandbox mode (environment tests skip with a reason)
node run-smoke-test.mjs                    # full apply/execute/render chain on a fake ctx
node run-config-check.mjs                  # patch values vs code defaults
$env:DSH_TOOLS_BUNDLE = '<extracted>/dsh-tools/lib/index.js'; node tooling/validate-tool-definition.mjs
$env:DSH_CLIENT_MODULES_BUNDLE = '<extracted>/dsh-client-modules/lib/index.js'; node tooling/simulate-client-scan.mjs
```

Before you consider a change done, read **[CONTRIBUTING.md](CONTRIBUTING.md)**. The short version: a test that cannot be made to go red is not a test, and "the suite is green" has never once been enough to conclude that the plugin works.

## Licence

[MIT](LICENSE).

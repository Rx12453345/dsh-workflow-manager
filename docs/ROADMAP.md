# Roadmap and known gaps

What is proven, what is implemented and not yet fully exercised on a real host, what deliberately
refuses rather than pretends, and what is known to be broken.

This file exists because the project has a documented history of documents claiming things that were
not true. Nothing here is inferred to work. Where two sources disagree, both are named.

Sources: `NEXT-STEPS.md` line numbers (the development journal), `TESTING.md`, and `package.json`.
**`NEXT-STEPS.md` is NOT part of this repository** — it is the session journal the checkout was
reconstructed from, so its line references cannot be opened from a clone; they are kept because they
date every claim to the entry it came from. Where an item was checked directly against the repository
during this documentation pass, it says so.

---

## Verified and working

Each line names the evidence, not an assurance.

| Item | Evidence |
|---|---|
| Six tools register, and the shipped registry validator accepts all six definitions | `DSH_TOOLS_BUNDLE=<extracted>/dsh-tools/lib/index.js node tooling/validate-tool-definition.mjs` → `all 6 tool definitions are acceptable to the shipped registry`, exit 0 (NEXT-STEPS.md:1972, 2440) |
| The offline unit suite | `node run-unit-tests.mjs` → **0 fail**. In a normal terminal the only skip is the Windows-only `SIGTERM` limitation; in the DSH sandbox the environment-gated cases (a piped child `EPERM`, the Chromium layout browser) skip as well and report why. Counts drift as work lands, so **the failure count is the number that must be zero**, not a total restated here. |
| The full apply/execute/render chain on a fake ctx | `node run-smoke-test.mjs` → `smoke test passed` (NEXT-STEPS.md:1970) |
| Patch values match code defaults | `node run-config-check.mjs` → `OK: every patch value matches its code default`; `resolved maxDepth is 2` (NEXT-STEPS.md:3155) |
| The browser half is discoverable | `DSH_CLIENT_MODULES_BUNDLE=<extracted>/dsh-client-modules/lib/index.js node tooling/simulate-client-scan.mjs` STEP 1–5 OK (NEXT-STEPS.md:3154) |
| Phase-machine refusals | Real host: an illegal transition lists the legal ones; `BUILD` is refused without the boot checklist; `pick` **moves** `PLAN → PICK` (TESTING.md §4.3) |
| Bootstrap `open_feature` message | Fixed: `lib/advance.js` branches on `counts.open > 0`; `test/governance.test.mjs` asserts the item never says "every feature is complete" while one is open, and still names the genuinely closed cases |
| Governance: `HANDOFF` refuses open features, the audited waiver, and the `docs` fast lane | **Offline only:** `test/governance.test.mjs` covers the refusal, the waiver-with-reason path and its audit record, and the single `BUILD → EVALUATE` edge. Mutation coverage: `mutation-check-governance.mjs` G01–G07 all CAUGHT in a throwaway copy, canonical sources unchanged (2026-10-25). Not yet exercised on a real host. |
| Reverse self-certification | Real host: with no review this session, `record-review` is refused with **"a claim that one passed is not evidence"** (TESTING.md §4.4) |
| Review fingerprinting | Unit tests; mutation turns 2 tests red; real `FEATURES.json` carries `evidence[].fingerprint` (NEXT-STEPS.md:1392, 1409–1415) |
| Independent review round-trip, delegation depth, and main-context isolation | Real host: a depth-1 child created a depth-2 reviewer with no `SubagentDepthError`, and the full round-trip returned to the main conversation as a summary only (NEXT-STEPS.md:1403–1407) |
| The approval gate's decisions, messages and probe | Real host: `APPROVAL NOT SATISFIABLE HERE — this session's approval policy is "never" …`; `test/approval.test.mjs` covers the incident replay; `mutation-check-approval.mjs` catches every active mutant it defines (M32 was removed because the writer refuses its path; TESTING.md §4; NEXT-STEPS.md:2605) |
| Constraint ledger: scan, validation, `dry_run`, the refuse-to-write without confirmation path, and retirement as a mark rather than a delete | Real host: `not-confirmed` returned for an unconfirmed add; a **typed** answer was correctly judged not consent; a confirmed `C001` write recorded `confirmed_by: "user-question"` (TESTING.md §4.5) |
| The GC never claims to have evaluated a free-text signal | Real host: `workflow_gc scan` on a real constraint judged `not-due` **and explicitly stated that the framework did not evaluate that free-text signal**, and that this is not a claim the signal is unmet (TESTING.md §4.5) |
| Work-unit isolation | Real host: `.dsh/WORKFLOW.json` (PICK) and `.dsh/work/B4/WORKFLOW.json` (PLAN) coexist; `work units (1): B4@PLAN`; `../evil` refused with an explanation of why refusal beats sanitisation (TESTING.md §4.1) |
| The mutation lock | An in-run second mutator exits **2 within 0.1 s** naming the holder with the source hash unchanged; a killed run's lock is taken over by the next run; the lock probe's L1–L4 mutants are all RED (NEXT-STEPS.md:2888–2896, 3007–3015) |
| The self-deployment exemption (offline) | `test/approval.test.mjs` covers the exemption; `mutation-check-approval.mjs` had 46 active mutants then and caught every one (the harness defines the current count; M32 removed as unreachable); independent review round 1 PASS 8.71 with 1306 differential cases and 0 unexplained differences (NEXT-STEPS.md:2605, 2762–2766) |
| Risk-graded verification depth (offline) | V01–V27 all KILLED, `sources restored byte-for-byte: YES` (NEXT-STEPS.md:132–168) |

**Deployment state is not uniform.** Items are separately deployed; see CHANGELOG.md, which marks each
one. At the end of the journal, `verification.policy`, the conversation tab, the sidebar panel and its
layout fix, work-unit isolation, the self-deployment exemption and the project tab's effective-config
view were all recorded as **not yet in the installed copy**. The P2.B1+ batch on `fix/p2b1-plus` — the
harness sandbox fix, governance + docs fast lane, reviewer-side working-tree check and bootstrap fix —
was deployed in the 0.3.0 build on 2026-10-25. The framework-side cross-check from that batch was
dropped at that point and **re-landed later**; see "A framework-side cross-check of `changed_files`
against `git status` — RESOLVED (2026-10-25)" below.

---

## Unverified

Items implemented and, at the time of writing, not exercised on a real host. Listed because
"unverified is not broken, but unverified means you do not know". The three UI surfaces and the
`verification.policy` path below carry a dated, partial verification (the record directly below this
line), and one later entry names a real-host run of its own — `workflow_gc`'s `retire` refusal. The
exceptions named in this paragraph are the only entries in the section with a dated real-host record.

**Verified on a real host on 2026-11-01 — the coarse walk-through only.** After deploying 0.4.0 and
restarting, a human walked five checks and reported all of them correct: the settings page rendered
both plugin rows; `verification.policy` showed the value the project file sets (not the patch-row
default); the sidebar entry appeared in the panel list, opened its body, read fine in the narrow rail
and showed a sane icon; switching `showInSidebar` off withdrew the entry **and** the panel row's own
page switched it back on; and the conversation tab rendered per project, including the "not opted in"
message for a project without `.dsh/workflow.yml`. The `showInPluginPage` removal was confirmed on the
same pass: the panel row no longer offers it and the tab's config table no longer lists it. The three
UI mutation harnesses also ran in a normal terminal, and printed the same shape the sandbox cannot
produce: `client` **caught 14**, `panel` **caught 28**, and `project-tab` **caught 57/57 killable
mutants (58 defined, 1 declared behaviourally equivalent, 0 missed)** — with `partial 0`,
`not run 0`, `apply-failed 0` and sources restored byte-for-byte (exit 0). Those are the counts the
sandbox had never produced, because it cannot start the browser.
**What that does NOT cover.** The granular checklists below — the 11-item layout walk (divider widths,
the two-column settings page, the warning banner, console errors), the 9-item tab walk
(`approval: nope`'s fail-closed display, `evaluator.bar: abc`'s warning, the subscription refresh
without a reload, the layer badges, the 760 px cap, badge wrapping), the `whileServed` ordering,
cross-talk between the two `configForms` pages, and live withdrawal at runtime — were not individually
walked. "The surfaces exist, read correctly and the switches work" is now known; "every layout item on
the checklists is right" is still not.

### The sidebar panel rendering (B6)
The entry on `sidebar.panellist` and the body on the root-scoped `main` slot are registered from the
existing `lib/client.js`, gated by `showInSidebar`. It was **seen on a real host on 2026-11-01** (see
the "Verified on a real host on 2026-11-01" record under `## Unverified`): the entry appears in the
sidebar's global-panels group, clicking it projects the `main` body, it reads fine in the narrow rail,
the icon is sane, and the recovery path works — switching `showInSidebar` off withdraws the entry and
the panel row's own page in Settings → Plugins switches it back on. Still never looked at:
- that the two `plugins.row.config` registrations (core row, panel row) do not cross-talk — the core
  row's page must **not** show the sidebar switch;
- `whileServed` timing: it depends on the settings mirror serving `dsh-workflow-panel` first. If that
  row is disabled the entry **does not register** (deliberate: "no service, no entry"), which has never
  been observed on a real host;
- `panelVisible` behaviour when the switch is turned off at runtime: it is decided **once, at
  registration**; changing it live requires a page refresh. Live withdrawal was deliberately not
  implemented, because it would make the panel vanish under a user who is mid-edit.
**What it would take.** The hosting, reading and recovery halves are verified; the three items above
need a real disable of the panel row and a runtime toggle, i.e. B6.4's remaining items
(NEXT-STEPS.md:2257–2300).

### The sidebar layout fix (D) — 11-item manual checklist
The two-column defect is fixed and its geometry is measured in a real engine (headless Chromium:
`0px 244px` before, `264px` after). The deployment history is in CHANGELOG.md, and what is installed
right now is a `node tooling/sync-to-profile.mjs --check` question this page deliberately does not
answer. The page **was** opened once on a real host on 2026-11-01, and one item of this list was seen
as part of that walk — the sidebar switch can be turned back on from Settings → Plugins. The rest has
no recorded result; the itemised remainder is:
The checklist is NEXT-STEPS.md:2808–2820: label no longer wraps per character; single column; full-width
row dividers; left-aligned and ≤520 px; looser row gap; the settings page **still** two-column with a
200 px label column (the control group); the `llm-only` warning banner full width; the tab shows the
three new "why no editor" sections; the tab has **no** editable control; the sidebar switch can be
turned back on from Settings → Plugins (seen, above); no `[dsh-workflow]` error in the console.
Whether the dividers and 16 px spacing look *good* is an aesthetic judgement no measurement reaches.

### The project tab manual checklist — 9 items
The "actual effective configuration" view renders by answer-first-then-raw-text, with a per-row layer
badge. Its logic is covered by differential tests (the host's own functions vs the browser mirror) and
its mutant table is fully accounted for — the "Verified on a real host on 2026-11-01" record under
`## Unverified` carries the counts, including the one mutant declared behaviourally equivalent. **The
rendering was seen once, on 2026-11-01**: the tab appears per conversation, renders the effective
configuration for this project, and shows "not opted in" (never an empty table) for a project without
`.dsh/workflow.yml`. That observation is not one of the nine items below, and **none of the nine was
individually walked**:
Checklist (NEXT-STEPS.md:3164–3179): first screen is the effective config, not the file text; in this
project `tier: standard` shows **本工程覆盖** and `approval.riskThreshold: medium` shows
**继承自默认值**; the overview counts equal the table's row counts; "re-read" follows the file; changing
an inherited default in Settings → Plugins updates the tab **without a refresh** (the subscription);
`approval: nope` shows the fail-closed four values plus `文件要求：nope` and the reason; `evaluator.bar:
abc` warns while still displaying `abc`; visual checks (760 px cap, no overlap, badges wrap without
squeezing the value, the seven dimensions wrap readably); and **no writable control exists** on the page
other than "re-read".
**What it would take.** Sync, restart, walk the checklist above item by item; only the "does the tab
exist and show this project / not-opted-in" question has been answered.

### The `verification.policy` real-host path — **exercised 2026-11-01 (advisory only)**
Implemented and self-tested (V01–V27); until 2026-11-01 it had only been run through `test/review.test.mjs`
with fake `subagents`. That day it ran on a real host: four `workflow_review` calls carried
`class` + `changed_files`, and the depth report answered with what it is supposed to answer — the 0.4.0
round-1 call declared `logic` over `lib/` + `package.json`, the resolver derived `security` at depth 3
from the files, printed `DECLARATION CONTRADICTED (policy advisory: reported, not blocking; enforced
would refuse)`, named the five required harnesses, and said
`independent review is REQUIRED at this depth and cannot be confirmed away`. The `human_check`
attestation path was exercised too: round 2 of the UI change recorded `attested yes, confirmed by
caller-attestation`. The settings page also displayed the project's real `verification.policy` value
(seen in the UI walk-through above).
**Still unproven.** The **enforced** half: a policy of `enforced` (or `off`) never ran here, so neither
the user-confirmation question for an override nor the refusal-on-shallower-class path has been seen on
a host. The attestation also remains an attestation by construction — the framework records the claim,
it cannot check it.

### The panel settings page — the B5.4 checklist
B5.1–B5.3 were synced (`copied lib/approval.js / lib/client.js / lib/index.js / lib/tools.js` →
`sync complete: 4 copied, 19 already identical`), and `CHANGELOG.md` (`## 2026-10-12`, the paragraph
that records the deployment) records the rendered page as verified from a user screenshot. What is
still only source-level for the **new** controls is the nine-item B5.4 walkthrough, in particular the
**lost-update** re-test — change approval strength and then risk threshold within one round-trip,
refresh, and confirm both are the new values (NEXT-STEPS.md:2117–2143).

### Structured-output contracts — dual-path status (2026-12-26, updated for 0.5.4)
The host contract differs between the two supported DSH lines, and 0.5.1+ selects its path per
review from `subagents.getProvider(provider)?.capabilities?.outputSchema` — there is no DSH
version-string check.

- **Current alpha (DSH 0.4.0-alpha.2)** removed `outputSchema` from the start request and
  `structured` from the result; the terminal is `{ output, stopReason, diagnostic? }` and the
  `spawn` provider advertises only `{ agentOptions, agentPreset, depthLimit }`. The plugin omits
  `outputSchema`, appends a JSON-only final-response contract generated from
  `REVIEW_OUTPUT_SCHEMA` to the prompt, and parses the final text (raw JSON, or one whole-reply
  JSON fence; prose mixed with JSON fails closed). **What is proven:** the failure was
  live-probed on alpha.2 under 0.5.0 with a read-only `workflow_review` call — PASS only because
  the reviewer read the schema from source and emitted raw JSON. **0.5.1 was then deployed to
  the running alpha.2 host and live-verified after a restart: a real post-restart
  `workflow_review` passed with overall 9.14, parsed from the reviewer's final text.** The
  implementation is also covered by unit tests and the smoke test.
- **Round 1 hardening (0.5.2, deployed and live-verified on alpha.2).** On the alpha text
  path the raw parsed object is now validated against `REVIEW_OUTPUT_SCHEMA` before
  normalisation and fails closed: required top-level and nested fields, `additionalProperties:
  false` at every closed object level, array/item types, string/number/boolean types, the
  `severity` enum and finite numbers are checked, with bounded `path`/`message` violations. A
  schema-invalid payload cannot pass even with all-10 scores; the outcome after the budget is
  `status: 'invalid-output'`, `passed: false`, `verdict: null`, with the raw reply preserved.
  A completed alpha reply that is unparseable or schema-invalid now spends the next attempt
  (only within the unchanged, shared 2-attempt ceiling) on a fresh reviewer with concise
  corrective feedback (rejection, bounded violation paths, raw-JSON-only restatement; no
  rejected scores reused). Transient `error`/`aborted` retries, contamination, cancellation,
  disposal and the snapshot fence behave as before; there is no third child. The native stable
  path's normal behavior is unchanged. **What is verified for 0.5.2:** the repository's unit
  tests and the smoke test, and — after the 0.5.2 copy was deployed to the running
  DSH 0.4.0-alpha.2 host and restarted — a real post-restart `workflow_review` that passed with
  overall **9.14**, parsed from the reviewer's final text. **What is not verified:** the stable
  0.3.0-rc.5 line, which was not installed or live-tested.
- **Workdir handling (0.5.4, formal fix; supersedes the 0.5.2/0.5.3 prompt-only mitigation).** The
  0.5.2/0.5.3 prompt asked the reviewer not to pass the copy as a shell `workdir`; that was never an
  approval-policy change, and live 0.5.3 reviewers still refused temp-copy scripts with this
  plugin's `WorkflowApprovalDeniedError` (the llm-only reviewer, not a host shell guard). Inspected
  alpha.2 `dsh-tool-pwsh`/sandbox packages accept a temp `workdir`; the refusal came from the
  plugin's own gate. 0.5.4 adds a live, per-review, child-bound approval scope for the exact
  registered snapshot `work` copy (`lib/review-scope.js`), validates its realpath on every lookup,
  canonicalizes containment so aliased temp-root spellings still match, reserves a fresh `childId`
  on `startActivation` only for providers advertising `continuable: true` (other providers bind
  from the receipt; the legacy `start` contract binds its returned run id), releases
  on completion/failure/cancel/retry/unwind, keeps the real project's gate configuration
  authoritative (canonicalizing the monotonic/opt-in memory key by native realpath so an aliased
  parent and its reviewer child share gate history), keeps shells medium and the
  exfiltration/high-risk guards unchanged, and removes
  the prompt-only workaround. `%TEMP%`, the `dsh-review-*` prefix, the snapshot root's
  marker/canary, sibling snapshots and escapes are never whitelisted. The host sandbox root and
  default tool cwd are unchanged; real-project protection remains the snapshot/fence/restore
  transaction. **What is verified for 0.5.4:** repository unit tests, the covering mutation
  harnesses and independent review; 0.5.4 is not yet deployed or live-tested, and a host/provider
  without a returned child identity falls back to the previous outside-project classification
  (fail-closed) rather than widening anything. Stable RC.5 remains not installed or live-tested.
- **Cleanup/startup hardening (0.5.3, deployed and live-verified on alpha.2).** Confirmed
  root cause on Windows: while a child/grandchild process has its CURRENT WORKING DIRECTORY
  inside a reviewer snapshot copy, `fs.rmSync` returns `EPERM` for the directory remove
  (open file handles, read-only files and large size did NOT reproduce it), and `rmSync`'s
  `maxRetries`/`retryDelay` returned in ~1 ms instead of waiting. 0.5.3 replaces that reliance
  with a bounded OUTER async retry (`fs.promises.rm`; 500/1000/2000/4000/8000 ms waits, all
  guards re-run before every attempt, only `EPERM`/`EBUSY`/`ENOTEMPTY` retried, abort-friendly),
  awaits it on review completion, defers startup cleanup (~5 s unref'd timer started by mount,
  cancelled through `ctx.effect` on unload — the disposer stops the module-level janitor, not
  only the startup handle), serializes sweeps and pending registration under one abort-aware
  single-flight lock, keeps the 10-minute window/hard ceiling (also bounding work between
  items), re-reads pending state before stopping as a fast path (a registration landing after
  that read is picked up by the review path starting a fresh controller), re-checks cancellation
  after the awaited pre-sweep and passes the review signal to the final cleanup (both found by
  independent review round 1), bounds the pre-sweep by one 15.5 s budget, and records the first
  failing path in the bounded pending `lastReason`/status/log.
  **What is verified for 0.5.3:** repository unit tests (including the round-1 regression
  tests), the real win32 child-cwd regression, the smoke test, and the covering mutation
  harnesses (isolation now includes mutants I12–I20 for the new logic). 0.5.3 was then deployed
  to the running alpha.2 host and live-verified after a restart: the status banner reports
  **v0.5.3**, the process started with main **21:10:24** and helper **21:10:30** (~6 s), and the
  two pending ~11 MB review snapshots left by the old cleanup were removed automatically after
  restart; the pending list became empty. Also observed on the deployed 0.5.2: excluding `.tmp`
  via the project's
  `review.snapshot.exclude` reduced each reviewer snapshot from 213 MB to ~11 MB and restored the
  observed fast startup (main 19:45:20 → helper 19:45:25 on 2026-12-26); that is user
  configuration, not a changed default, and the cleanup EPERM still occurred under it.
- **Stable line (DSH 0.3.0-rc.5)** still advertises `capabilities.outputSchema: true`, accepts
  `outputSchema` and returns `result.structured`. The original native path is retained, chosen
  only when the provider advertises the capability, and pinned by stable-shaped unit tests
  against the published provider contract. It was **not installed or live-tested** for 0.5.1,
  0.5.2, 0.5.3 or 0.5.4.

Related, verified limitation: the model-facing `subagent` tool does **not** accept `outputSchema`
at all, which is one concrete reason `workflow_review` exists rather than a prompt asking reviewers
nicely for JSON.

### Other unverified items
- `human_check: 'yes'` (a string) would be rejected as unasserted, which is the fail-closed direction,
  but no test pins the non-boolean behaviour.
- `workflow_gc`'s `retire` **confirmation** path: the refusal side is verified on a real host; the
  approving side of `retire` has never been walked. Not a defect — retirement only ever suggests, and
  requires a confirmed constraint.
- The git-commit path: never verified, because the test project has no VCS. Not a defect.
- The strict date reader's timezone-offset local forms (`2026-01-01 10:00:00`, space-separated) are
  untested; they are judged unreadable and escalate to a human. Safe direction, worth knowing.
- `approval.strength: llm-only` produced both outcomes for the **same** command across two agents.
  Non-determinism is inherent; it is not a defect, but no test can pin it.

---

## Deliberately not implemented

These are deliberately not built, or built only far enough to refuse rather than pretend. A refusal here
is the designed behaviour, not a gap to close.

### `workflow_gc scope=code` and `scope=docs`
Both refuse as **not implemented**, by name, rather than returning an empty or optimistic report.
`scope=all` runs the constraint half and reports the other two as unimplemented.
**Why.** Code and documentation drift detection is not built. An empty report from an unimplemented
scope would read as "nothing drifted".
**What it would take.** An actual drift detector plus its own tests; it is a feature, not a wiring job.

### `retireCheck` timing is scheduled: false
`retireCheck.everyDays` is validated and stored, but **there is no scheduler**. The report says
`scheduled: false` explicitly. `every_days` is design intent only.
**Why.** A report that implied a schedule that does not exist would be passing off a non-existent safety
net as a real one.
**What it would take.** A scheduler in the host half, plus the decision of who triggers it (the plugin
has no background loop).

### The YAML recipe model in `DESIGN.md` §9.2
`DESIGN.md` §9.2 shows a recipe as a YAML document with `bases`, `steps`, `disable` and `budget` keys.
That document is **design intent, not implemented**: no code parses it. What exists is a `recipe`
**name** validated against five literals (`hotfix`, `spike`, `refactor`, `docs`, `review`) in
`lib/config.js:RECIPES`, and one phase-machine difference in `lib/advance.js:RECIPE_TRANSITIONS` —
`docs` adds `BUILD → EVALUATE` and skips `VERIFY`. The per-recipe step lists (hotfix's `max_files: 3`,
spike's `spikes/` output, refactor's structural-only sensors) are not enforced.
**Why.** The five named recipes are a useful single switch; the YAML step language is a much larger
feature with no implemented consumer, and enforcing a step list would need its own schema and tests.
**What it would take.** Parse and validate the recipe document, map each step to a phase action, and
pump every step with a test — or delete the sketch from `DESIGN.md` so the document describes only
what runs.

### A framework-side cross-check of `changed_files` against `git status` — **RESOLVED (2026-10-25)**
**Status now.** The check is implemented. `lib/git-changes.js` reads `git status` through an argv array
(never a shell), `lib/tools.js` folds a path git reports and the declaration omits into the evidence,
`lib/review.js` renders a `## Git cross-check of the changed-file list` section, and
`test/governance.test.mjs` asserts `git_cross_check` rows (see the README's review bullet and the
CHANGELOG's P2 governance entry). **It remains reviewer-visible evidence, not a security boundary**:
`git status` sees only uncommitted changes, so a committed path is invisible and must still be declared
(`DESIGN.md` §11.3).

**The first prototype was dropped rather than shipped.** The idea was to have the framework
reconcile the author's declared file list with `git status --porcelain`. It was built on a WIP branch,
failed four independent reviews, and was removed. Three measured reasons — each answered by the
re-landed version:

- **It is not a security boundary.** `git status` reports only **uncommitted** changes; a committed path
  is invisible, so the check can miss exactly the files that matter most.
- **It could not run where it was needed.** Its default runner captured git through piped stdio, which
  the DSH sandbox denies (`spawnSync git EPERM`), so in the installed environment the check could not
  run: it fell back to the declared list and reported `NOT CHECKED`. The review still proceeded, so the
  installed environment gained no completeness check.
- **The cost was not earned.** 649 implementation lines plus roughly 1,240 lines / 24 tests in the WIP
  branch's governance test file (part of a 1,908-line file), and four failed reviews, bought marginal
  completeness over an independent reviewer instructed to run `git status`.

**What the first round landed instead.** The author is told to run `git status --porcelain` before
review, and the reviewer's prompt tells it to run the same command and report omitted paths as issues.
That instruction still stands and now sits alongside the re-landed framework check; on its own it is
not an enforced boundary — an honest model can still miss generated or renamed files.
**What a real design would need.** A **base-commit diff** (`git diff <base>...HEAD` plus untracked
files) parsed and bound into the review fingerprint, with deleted and renamed paths handled explicitly;
`git status` alone is the wrong primitive.

### `showInPluginPage` had no reader — **RESOLVED (2026-11-01, deleted)**
It was declared on the panel row's schema, defaulted to `true`, and annotated as unread in
`cordis.patch.yml` — a switch that could never do anything. The reason is structural: the plugin-list
page is the HOST's, so a plugin-side boolean cannot hide it; wiring it would mean asking the host for a
capability that does not exist. It was therefore **deleted** rather than wired — from
`cordis.patch.yml`, `lib/config-schema.js`, `DEFAULT_CONFIG`, the panel module's doc comment and the
regression that pinned the row's scalars. A field nothing reads is the same defect as
`modules.handoffDoc` before 0.3.0: a knob that lies.

### The remaining nested configuration sections on the settings page
Still reachable only through `workflow_set`: `context.*`, `acceptance.*`, `guards.*`, `escalation.*`,
`budget.*`, `signoff.*`, `evaluator.maxRounds`, `subagent.keyRoles*`, `approval.denyHighAlways`,
`verifier.feedMessageStyle`.
`verifier.sensors` is the interesting one: it is **deliberately** not done, because
`validateSettingValue` has **no rule** for it. A panel control would have to invent a constraint the host
does not agree with — so the decision is to build nothing rather than build a rule the host will not
enforce.
**What it would take.** For each section, either a host-side reader that the panel can mirror (the
pattern used for `approval` and `evaluator`: mirror the decision **and** add a differential test running
the host's own function), or an explicit decision to leave it out.

### Miscellaneous deliberate refusals
- `gc.js`'s schema declares `observable.phase` as a bare string, so an illegal phase surfaces as a host
  **schema error** rather than the friendlier `validateConstraintCandidate` message. Harmless, and
  recorded so nobody "fixes" it into a duplicate validator.
- No automatic retry after a failed review: `runReview` returns `exhausted`; changing code and re-running
  is the phase machine's job, so the review tool stays side-effect free.
- Escalation suggestions require user confirmation; nothing auto-upgrades a tier.
- `tooling/mutation-check-lock-probe.mjs` is a one-shot probe, not one of the official mutators, and it is
  **not wired into the mutation lock**. Promoting it is an open decision, deliberately left to a human.

---

## Known defects and debts

### `modules.handoffDoc` — FIXED (2026-11-01): it was a switch with no implementation
**What it was.** `modules.handoffDoc` (default `true`) was declared in `lib/config.js`, rendered on the
settings page and listed by `workflow_status`, but **no code read it**: there was no handoff-document
renderer and no test. Switching it off or on changed nothing — a user-visible knob that lied.
**How it was found.** The dogfood pass (2026-11-01) went looking for the "handoff doc output" the module
name promises and there was none.
**What was decided.** The user chose to IMPLEMENT the document rather than remove the switch.
**What it does now.** Entering `HANDOFF` writes a markdown brief to `.dsh/HANDOFF.md`
(`lib/handoff.js`, triggered by `enterHandoff` in `lib/advance.js`): the phase, every feature with its
pass/fail and `FRESH` / `STALE` / `UNKNOWN` review state, the last verdict per feature, the
`COMMIT`/`HANDOFF` blockers, the open constraints and the next legal moves. `workflow_status` renders
a bounded three-line summary of the same builder. The target is a constant inside `.dsh/` — never the
tracked repository-root `HANDOFF.md` — so the generated file cannot enter a diff or a review's
`changed_files`. `modules.handoffDoc: false` writes no file and removes the status section. Pinned by
`test/handoff.test.mjs`; see `docs/USAGE.md` §4.

### The gate cannot authorise its own first deployment
**What it is.** A chicken-and-egg loop, and it is structural, not a bug in the ordinary sense. The copy
running the gate is the old copy in the profile (`file:` dependencies are copies, not symlinks), and
that copy predates the self-deployment exemption. So the first deployment still needs an **out-of-band
copy**, performed by a human or by a session the gate does not govern.
**Why it is unfinished.** Circular by construction: no in-band fix can authorise its own first run.
**What it would take.** One out-of-band `node tooling/sync-to-profile.mjs` plus a restart. After that the
loop closes and later deployments are authorised by the gate itself, with an audit record. **Never sync
partially** — `lib/tools.js` depends on `lib/work-unit.js`, and omitting the latter makes `tools.js` fail
at import, removing the plugin's entire tool surface.

### A whole-file `write` of `lib/approval.js` passes by coincidence
**What it is.** The file's own text contains both sample literal classes (`SECRET_VALUE_PATTERNS`'s
session-cookie name, and `EXTERNAL_DESTINATION`'s network-command word in a comment). When both fall
inside `MAX_SCANNED_CHARS` (20000), a whole-file write is classified **high** — the first, guard-enforced
rule, which the exemption must not weaken. Measured this time: characters **20119** and **20837**, just
outside the window, so the write was judged low. **Coincidence, not guarantee.**
**Why it is unfinished.** Any fix by editing the literals or the window would be a textual dodge, which
this project forbids.
**What it would take.** Nothing structural; the operational answer is to deploy with `edit` /
`ops_replace` fragments, or out of band. Treat the whole-file write as unstable by design.

### Post-round-2 fixes with no independent review coverage
`evaluator.maxRounds` is 2 and `exhausted` is a terminal state, so the following fixes have **no third
independent opinion**. They have recorded outputs and mutants that go red; that is not the same as
reviewed.
1. **Work-unit `oneLine()` flattening** (NEXT-STEPS.md:2451–2462). Round 2 FAILED at 8.29 with
   `correctness` 7/10 vetoing. The other channels the reviewer found were fixed afterwards: `renderAdvance`
   and `renderConstraint` fields were still unflattened (`rule` was injectable through the *legitimate*
   `workflow_gc action=add` path, no hand-edited file needed), and the character class missed
   U+0085 / U+2028 / U+2029. Now one `oneLine()` in `lib/shared.js` over
   `[\u0000-\u001f\u007f-\u009f\u2028\u2029]`, plus 3 regressions and mutants M21–M23.
2. **The exemption's round-2 text fixes** (NEXT-STEPS.md:2793–2795). Pure text — one comment, two
   numbers — with **no behaviour change**, so round 2's PASS covers byte-identical behaviour.
3. **Three round-2 observations on the project tab**, recorded and not fixed in-round
   (NEXT-STEPS.md:3202–3214): the future `mergeConfigValue` / `DEEP_KEYS` coupling;
   `projectDefaultsUnknownNote` declared but rendered nowhere; `configLayerBadge`'s fallback without a
   direct case. None blocking. Details in PITFALLS.md §8.
**What it would take.** Raise `evaluator.maxRounds` and re-run `workflow_review`, or have a human review
the diffs.

### Mutation coverage for the governance / fast-lane logic — **RESOLVED (2026-10-25)**
`test/governance.test.mjs` covered the `HANDOFF` open-feature refusal, the waiver path and its audit
record, the `docs` fast lane and the reviewer-prompt instruction, but no mutation harness injected
defects into that logic, so a regression there could survive with the suite green. `tooling/mutation-check-governance.mjs`
now closes it with seven mutants, each run in a throwaway `%TEMP%` copy and each required to turn the
suite RED for a NAMED test:

- G01 the open-feature refusal AND the empty-reason guard removed. Both, because the mutant has to
  reach the defect this case is about: with only the first guard gone, a call with no flag and no
  reason is still refused — by the empty-reason guard, whose message names that requirement instead
  of the open features — so the named test goes red for a different reason and proves nothing about
  the refusal itself. The product keeps both guards, and `handoffWaived` requires both arguments;
- G02 an empty waiver reason accepted;
- G03 the waiver echoed but never persisted to the workflow state;
- G04 the `docs` recipe gains an illegal `BUILD → COMMIT` edge;
- G05 the docs fast lane silently disappears;
- G06 the immutable base graph itself gains `BUILD → COMMIT`;
- G07 the fast lane moves `BUILD → EVALUATE` but is not announced.

Measured 2026-10-25: baseline green (0 fail, 7 environment-gated skips), `G01–G07` all CAUGHT,
canonical sources unchanged. The verdict logic itself is pinned by `test/governance-mutation.test.mjs`
(a red baseline, a crash with no passing test and a red-for-the-wrong-test run are all NOT a catch).

### The UI mutation harnesses are NOT RUN in-sandbox — the false-catch is FIXED
The three harnesses that exercise a rendered surface — `mutation-check-client.mjs`,
`mutation-check-panel.mjs`, `mutation-check-project-tab.mjs` — launch Chromium for the layout test.
The DSH sandbox cannot launch it, so the suite is red there for an **environment** reason. The old
judge (`caught: failed.length > 0`) counted that red as a caught mutant, so a red baseline made every
mutant "caught".

**Fixed (P3-3).** The three harnesses now run the unmutated baseline first and share
`tooling/mutation-verdict.mjs`, which separates REAL failures from ENVIRONMENT failures. A baseline
(and any mutant run) with no verdict is **NOT RUN**, printed with the browser reason and exiting
**2** (not a pass); a surviving mutant is exit 1, APPLY-FAILED is 4 and an integrity failure is 3.
Only a real failing assertion can catch a mutant. The classification is unit-tested without a browser
in `test/mutation-verdict.test.mjs`.

**What still needs a human.** The end-to-end proof needs a real browser, and the sandbox cannot start
one: an in-sandbox run is **NOT RUN** (exit 2, never a pass). That proof was produced once, on
**2026-11-01**, in a normal terminal with a Chromium-family browser — the counts are in the
"Verified on a real host on 2026-11-01" record under `## Unverified`, and they are the counts the
sandbox had never produced. They are a dated result, not a standing guarantee, so every future run
still needs that terminal. The other harnesses run in-sandbox through the file-backed child capture —
including `mutation-check-isolation.mjs` (added 2026-11-01 for the review fence) and
`mutation-check-state.mjs` (added 2026-11-01 for the recorded state: findings, per-file digests and
the judged staleness).

### Reviewer step 4 used to compare with a list that could be absent — **FIXED**
When `workflow_review` was called with no `changed_files`, `buildReviewPrompt` omitted the "Files the
author says changed" section, but step 4 still read "compare it with the files the author listed above" —
there was no list above. Step 4 now branches on whether the list was rendered: with a list it says to
compare against it, and with none it says git is the only scope evidence and drops the "listed above"
phrase. Both branches are asserted in `test/review.test.mjs`, so reverting the branch turns the suite red
(a review proved the wording was unpinned before that test existed). **The git cross-check section was
the same defect and is fixed the same way**: an explicitly EMPTY `changed_files` array (valid per the
schema) rendered "the list above" with no list section at all — found by the 2026-11-01 re-review,
gated on the same array, and pinned in the same test.

### `approvalMirrorable`'s conservative choice (runtime-unreachable)
The project tab requires the defaults layer to *carry* an `approval` section, so a malformed
`approval: nope` is displayed as "unknown + explanation" rather than "rejected → fail-closed" — even
though the host will definitely reject it and run fail-closed.
**Why it is unfinished.** Fixing it naively would report a fail-closed decision the host never made;
showing "unknown" is *less* information, not *wrong* information, and a plausible-looking effective
value is worse than "unknown" because users act on it.
**What it would take.** The condition
`isConfigObject(defaultsValue.approval) || effective.approval is not an object` (the latter is rejected
by the host regardless of the defaults), plus one differential case and one mutant. Runtime-unreachable
today, because `lib/config-schema.js` defaults all four approval fields.

### `run-config-check.mjs` only walks the core row's patch block
The panel row's two patch values (`showInSidebar`, `sidebarLabel`) were not checked by the existing
tool. A `test/status.test.mjs` comparison against `DEFAULT_CONFIG` substitutes as a guard.
**What it would take.** Teaching `run-config-check.mjs` about the core and panel rows; the module row
must be EXCLUDED rather than compared, because its only value is the internal marker `rowKind` whose
code default is `''` while the patch sets `module`, so a naive all-rows walk would report a divergence
that means nothing. The tool was out of scope in the round that added the panel.

### `test/review.test.mjs` mid-round flakiness
Mid-round, 8 failures appeared there (`493 / 484 / 8 / 1`) while another agent was editing `lib/review.js`
without updating its test file. By the end of the round it was green and no longer reproducible. Not a
known defect — recorded so the next person does not read it as an unexplained regression.

---

## Repository hygiene

Items that matter before this becomes a publishable repository. Verified by reading
`package.json` and listing the tree during this documentation pass.

### `package.json` `name` — resolved by the pre-first-publish rename
The workspace-scaffold name `src-12453345_-dsh-workflow` (directory-derived, not a publishable package
name) was renamed to **`dsh-workflow-manager`** in the 0.5.5 pre-first-publish rename; `dsh-workflow`
was unavailable on npm, while `dsh-workflow-manager` is the public name. See CHANGELOG 0.5.5
(2026-12-26).
**Why it mattered.** The README's install instructions and the `cordis.patch.yml` module specifiers all
referenced the old scaffold string, so this was a coordinated change, not an unrelated find-and-replace.
**What it took.** `package.json` name, the three `cordis.patch.yml` module specifiers, the browser module
id and the `plugins.row.config` key, the name reported by `workflow_status`, the README, `tooling/`,
tests and docs. The nested component package names (`dsh-workflow-core`, `dsh-workflow-panel`), the
`exports` map and every Loader row id stay unchanged; no compatibility alias was added. An already
installed profile must migrate its dependency key and installed copy to the new package name.

### `package.json` `files` is incomplete for a documentation-bearing repo
`["lib", "tooling", "cordis.patch.yml", "README.md"]`. `tooling/` is now shipped deliberately — the
installed reviewer reads the mutation-harness table from it, and `sync-to-profile.mjs` copies it — but
`docs/`, `CHANGELOG.md` and `test/` are absent. `LICENSE` is included automatically by npm.
**What it would take.** Add `docs` and `CHANGELOG.md` at minimum, if the docs are meant to reach users.

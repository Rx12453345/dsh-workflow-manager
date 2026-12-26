# Usage

For people **using** the plugin. For what it is and how to install it, see the
[README](../README.md). For why it is built this way, see [DESIGN.md](DESIGN.md).

In one sentence: **it turns a round of development into a process with phases, acceptance criteria and a
record — and it keeps the process detail out of your main conversation.**

Start with [§1 The thirty-second version](#1-the-thirty-second-version), then
[§2 First time: four steps](#2-first-time-four-steps).

---

## 1. The thirty-second version

You do two things:

1. **In a project, say "initialise the workflow"** — the model calls `workflow_init`.
2. **Then just ask for what you want** — the model drives the phases and opens its own reviewers.

You will see it in two places:

- **A tab on the conversation page, 「工作流（本工程）」** — the configuration *actually in effect* for this
  project, any time.
- **A sidebar entry, 「工作流设置」** — the plugin's defaults.

---

## 2. First time: four steps

### Step 1 — opt the project in

In the project where you want it, say:

> **初始化工作流**

The model calls `workflow_init`, which creates `.dsh/workflow.yml` in that project. **Without that file
the workflow does not apply at all** — this is deliberate, so that nothing silently takes over an existing
project.

### Step 2 — ask for the work normally

> 帮我在这个工程里加一个 X 功能

You do not need to say "use the workflow". The model sees the project is opted in and drives
`workflow_advance` through the phases.

### Step 3 (optional) — ask for independent verification

> 做完后自己开子代理验收，别自己宣布完工

That is `workflow_review`. **The property that matters: whoever did the work cannot declare it done.**

### Step 4 — look at the result

Open the **「工作流（本工程）」** tab. It shows every line of configuration *actually in effect* for this
project, and marks each one as a project override or an inherited default.

---

## 3. What the six tools do

You do not need to memorise them. This table is so that you can tell what the model is doing.

| Tool | In one line | Who calls it |
|---|---|---|
| `workflow_status` | See the current state — phase, pending features, configuration, depth | read-only; call it freely |
| `workflow_init` | Opt this project in | once per project |
| `workflow_set` | Change one parameter | when you want to tune something |
| `workflow_review` | **Start a brand-new reviewer subagent to score the work** | after finishing something |
| `workflow_advance` | Drive the phases (INIT → … → HANDOFF) | during the work |
| `workflow_gc` | Constraint ledger: which constraint is due for retirement | occasionally |

---

## 4. The nine phases

```
INIT → PLAN → PICK → NEGOTIATE → BUILD → VERIFY → EVALUATE → COMMIT → HANDOFF
初始化  规划   选一个   谈清验收     写代码   跑传感器   独立评审    提交    交接
```

**Two rules you should know about, because they decide what is allowed:**

- **`BUILD` refuses until the bootstrap checklist has run** — this prevents starting new features on
  a broken foundation.
- **A feature is marked complete only from a review this session actually ran** — *the model saying
  "the review passed" is not evidence*. The framework only trusts a review it witnessed itself.
  `COMMIT` itself is not review-gated (`VERIFY → COMMIT` exists), and the `recipe: docs` fast lane
  can skip `VERIFY`; what the review protects is the completion mark, not every phase move.

**Two more rules, added for governance:**

- **`HANDOFF` is refused while any feature is still open**, and the refusal lists them. Leaving work
  unfinished is sometimes the right call, so it can be waived — but only explicitly, and only with a
  reason:

  ```
  workflow_advance action=advance to=HANDOFF waive_open_features=true waiver_reason="F003 is blocked on the user"
  ```

  The waiver is written to `.dsh/WORKFLOW.json` (`waivers`, plus the transition's history entry) and
  echoed in the result, so a later reader can see that the handoff was deliberate. **A waiver waives
  the feature count, never the review**: a stale reviewed PASS, unreadable evidence or an illegal
  transition still refuse, and a waiver without a reason is refused.

- **`recipe: docs` has a fast lane.** For a documentation/chore project the phase machine may go
  `BUILD → EVALUATE` directly, skipping `VERIFY`, and `PICK → BUILD` already skips `NEGOTIATE`. That is
  the only edge the recipe adds; no recipe adds `BUILD → COMMIT`. A feature is still marked complete
  only by a review this session ran, while `COMMIT` itself is not review-gated (`VERIFY → COMMIT`
  exists). Every other recipe keeps the plain graph. `workflow_status` and the advance reply both
  name the extra move rather than reporting a graph the project does not have.

### The handoff brief: `.dsh/HANDOFF.md`

When a project **enters `HANDOFF`**, the framework writes a short markdown brief to
`.dsh/HANDOFF.md` — the document that lets the next session start cold. When the move names a
`work_unit`, the same brief is written to `.dsh/work/<id>/HANDOFF.md` instead: the content is
rendered from that unit's state, so one project-level file would let two units overwrite each
other, and `workflow_status work_unit=A` would pair A's counts with B's file. Neither unit touches
the project-level brief. The brief names:

- the phase and the feature counts;
- **every feature**, with pass/fail and whether its recorded review still covers the files on disk
  (`FRESH` / `STALE` / `UNKNOWN`), the last review recorded for it (verdict, overall score, date),
  and the reason a `STALE` PASS no longer applies;
- the **blockers** `COMMIT`/`HANDOFF` apply to this state: stale reviews, open features, and the
  waiver that was recorded (if any);
- the **open constraints** (`id`, rule, status) and their retirement conditions;
- the **next legal moves** the phase machine allows.

`workflow_advance` is what enforces those blockers; the brief only reports how they apply now. A
`STALE` line is therefore a **report of the refusal you would get**: `HANDOFF` itself refuses a
stale review, so you see the line when you read the file (or `workflow_status`) *before* attempting
the move — it is not a state the normal path reaches.

`workflow_status` prints a bounded summary of the same builder — the path with its size and
modification time, the complete / open / stale counts, and one next action. The full brief is on
disk; the status output deliberately does not inline it.

Switching `modules.handoffDoc` **off** (settings page, or `workflow_set path=modules.handoffDoc
value=false`) writes no file and removes the status section.

`.dsh/HANDOFF.md` is **not** the repository's own `HANDOFF.md`: the root file is a human-written
document and is never touched. `.dsh/` is the workflow's directory (gitignored), so the generated
brief never appears in `git status` and can never be declared as a reviewed file. Do not hand-edit
it — it is generated from the state.

**It is regenerated on every state write, so it is not frozen at `HANDOFF`.** Entering `HANDOFF`
writes it, and every later write of `.dsh/WORKFLOW.json` — a phase move, or `workflow_advance
action=record-review` — rewrites it from the state that was just persisted. `HANDOFF` is terminal, so
record-review is the write that matters in practice: a brief written once on entry described a past
state (measured: 7/8 complete and six stale while the state said 8/8 and five). `workflow_status`
stays read-only by contract and does not regenerate anything; it reports the file's modification
time, so you can still see how fresh it is. A project that never entered `HANDOFF` has no brief, and
nothing creates one early. Its FRESH/STALE labels are the same recheck `workflow_status` uses, and
the file carries the same judgement of which stale records owe a re-review.

---

## 5. Four mechanisms worth knowing

### ① Reverse self-certification

A feature can be marked complete **only by the framework, written from a real review**, and the record
carries a fingerprint. **A claim by the model that it passed is void.**

If the reviewed files are edited after the review, the fingerprint is invalidated and the review must be
redone. The evidence now stores a file-only fingerprint and a diff hash, so a later `workflow_status`
reports `fresh` / `stale` / `unknown` without trusting the author’s file list at read time; `COMMIT`
and `HANDOFF` recheck every reviewed feature, not just the selected one, and refuse a `stale` PASS.
Legacy or diff-only evidence is `UNKNOWN`, never fresh.

Before the review starts, the author is told to run `git status --porcelain` and declare every changed
path. The reviewer is told to run the same command and report any path that is missing from the list, and
the framework reconciles the declaration with `git status` itself (`lib/git-changes.js`), adding an
omitted path to the evidence. That cross-check is **evidence, not a security boundary**: `git status`
sees only uncommitted changes, so a committed path is invisible and must still be declared. If a later
change edits a file an earlier PASS covered, that earlier PASS becomes `stale` and must be reviewed
again.

A reviewer child that stops with `error` or `aborted` is retried **at most once**; on a host without
native structured output, a completed child whose final message is unparseable or violates
`REVIEW_OUTPUT_SCHEMA` is rejected and also retried **at most once**, with concise corrective feedback
and within that **same two-attempt ceiling** — there is never a third child. A schema-invalid output
can never pass. The result reports `attempts`, `maxAttempts`, `stopReason` and `priorStopReason`
(plus `priorOutputRejected` for a corrective retry), and `workflow_review` prints the retry record
after its PASS/FAIL line.

### ② Context isolation

Each round can start a **fresh subagent** carrying only whitelisted content. **Review round-trips do not
consume your main conversation** — that is the problem this plugin was built to solve.

### ③ The approval gate

Tool calls are intercepted according to risk. Four strengths:

| Strength | Meaning |
|---|---|
| `ask-user` | ask you every time — **but if approval prompts are unavailable in this environment, everything locks; see below** |
| `llm-then-user` | the model judges first; if it refuses, the decision goes to you |
| `llm-only` | the model decides alone |
| `off` | no interception (**a provable `high` is still refused by the monotonic guard**) |

> ⚠️ **A session must not change the gate that is judging it.** With `ask-user` in an environment whose
> approval prompts are disabled, every shell call is auto-rejected, and the host's message reads
> `the user rejected tool …` — **indistinguishable from a human refusal**. That is an environment fact
> about this session, not permission for the model to widen the gate.
>
> The way out is a **human** action: run the gated work from the **root conversation**, or ask the user
> to change `approval.strength` in the settings page or in `.dsh/workflow.yml` (a restart applies it).
> A delegated child cannot answer the question, so it refuses the write and reports the change upward.
>
> Why the old advice was removed: `workflow_set path=approval.strength value=llm-only` was a
> self-authorization. A child that had just been denied could run it, then perform the write the gate
> had refused. The tool now refuses a weakening write unless a real user confirms it, and the runtime
> keeps the stronger gate for the rest of the session even if the file is edited directly.

### ④ The constraint ledger

Lessons that would otherwise live only in someone's memory are recorded, each with a **retirement
condition**.

- **It only ever suggests; it never deletes.**
- A natural-language retirement signal is reported as **needing a human decision** — the framework
  **never pretends it evaluated that sentence**.

Example: `workflow_gc action=scan`.

---

## 6. Verification depth: how to make the process faster

**The default is `off` — until you enable it, nothing about the behaviour changes.**

Enable it:

```
workflow_set path=verification.policy value=enforced
```

Then four change classes map to four depths:

| Class | Depth | Includes |
|---|---|---|
| `docs` | 0 | the unit suite only |
| `ui` | 2 | unit suite + every covering mutation harness + **a human must look at the render** |
| `logic` | 2 | unit suite + every covering mutation harness |
| **`security`** | **3** | everything + **an independent review (not degradable)** |

**The rules that matter:**

- When calling `workflow_review`, declare `class=docs` — **but the framework checks it against the files
  you actually changed.**
- **The declaration is cross-checked against git — for uncommitted working-tree changes.** When the
  reviewed project is a git checkout, `changed_files` is compared with `git status` (through
  `execFileSync` with argument arrays — never a shell). A path git reports and the list omits is
  **added to the evidence**, so within that working tree a subset cannot buy a shallower class; a
  committed part of the change is not visible to `git status`, so it must still be declared. The
  omission is reported in the verdict, the reviewer's prompt and a bounded `git_cross_check` summary
  in the `FEATURES.json` evidence row written by `workflow_advance action=record-review`. The whole
  audit is not persisted: the durable row keeps only this bounded summary of the cross-check — whether
  git was checked (and whether the comparison was complete), the capped omitted-path list, the total,
  the capped untracked list and the reason. `git` being absent, or the
  project not being a repository, is a
  recorded note — never a crash, and never reported as agreement. The framework's own
  `.dsh/workflow.yml`, `.dsh/WORKFLOW.json`, `.dsh/FEATURES.json`, `.dsh/CONSTRAINTS.json` and
  `.dsh/work/**` are excluded: the workflow writes them itself, and grading its own bookkeeping as a
  code change would make every review of an active project a security change.
- **The durable fingerprint excludes untracked additions.** git-reported `??` paths are evidence: they
  are classified, listed in the reviewer's prompt and reported in `git_cross_check.untracked`. They are
  **not** written into the evidence row's `files` / `files_fingerprint`, which cover the **declared
  reviewed set plus tracked modified additions only**. The difference is deliberate — a scratch
  untracked file can be deleted after a review, and a fingerprint that included it would report a false
  `STALE` for a deletion that changed nothing that was reviewed. If a file is part of the change, declare
  it (or commit it); it then becomes durable.
- **A capped git scan is refused, not reported as a pass.** `git status` is bounded (400 sorted paths);
  when a working tree reports more, the comparison says `complete: false` and `workflow_review`
  returns `changed-files-incomplete` **without starting a reviewer or resolving a class** from the
  truncated subset. A security path sorted after the cap would otherwise never be evidence. Narrow the
  working tree (commit/stash/clean unrelated changes) so the change fits, then call again.
- **A declaration can only add cost, never remove it.** `class=docs` while touching `lib/approval.js` is
  **refused by name**, and the strictest depth is used instead.
- **The security class is not degradable** at any setting.

**A project that is not this plugin's own repository must declare its surfaces.** The built-in file
lists describe the plugin's own `lib/`, so an external project's ordinary `.js` is otherwise an
unclassified source and stays fail-closed (security). Add a section to the project's
`.dsh/workflow.yml`:

```yaml
verification:
  policy: advisory
  sources:          # project-relative files or trees; '*' and '**' are allowed
    - lib
    - index.js
    - tests
  security:         # wins over sources
    - lib/auth.js
  ui:               # explicit rendered surfaces
    - web
  nonExecutable:    # explicit data/docs; '*' and '**' allowed, never relabels source code
    - data
  allowUnknownSources: false   # explicit opt-in; default false keeps unknown sources security
  inferUiFromExtensions: true  # false stops `.html` etc. from counting as UI by extension
```

`nonExecutable` is the narrow declaration for a project's data tree: a matching **non-code** file
(`data/report.json`) is graded `docs` instead of failing closed as an unclassified source. It is
never an inference — with no list, `.json` and `data/` keep exactly the grading they had — and it
cannot override a `security`/`ui` surface, a declared `sources` entry, the gate file
`.dsh/workflow.yml`, a CI workflow, or `package.json`; it also cannot turn a code file
(`data/tool.js`) into data.

Only the installed plugin's own package gets the built-in lists. A typo or an absolute/`..` path in
the classification invalidates the WHOLE classification rather than dropping just the bad entry; the
fail-closed default is used and the status says so. Under `advisory`, a contradicted declaration is
reported as `DECLARATION CONTRADICTED`; only `enforced` refuses.

Once enabled, **documentation and UI changes stop going through the full review loop** — which is the
efficiency it buys.

---

## 7. What the three surfaces each change

This is the most confusing part of the product, so it is worth stating plainly.

| Surface | Changes | Affects |
|---|---|---|
| **Settings → Plugins → dsh-workflow-core** | the plugin's **defaults** | **all projects** (unless overridden) |
| **Sidebar 「工作流设置」** | the **same defaults** | the same |
| **Conversation tab 「工作流（本工程）」** | **read-only**; shows this project's effective values | view only |

The layer relationship:

```
plugin defaults              ← the settings page / sidebar change this
   ↓ overridden by
this project's .dsh/workflow.yml    ← workflow_set changes this
   = the effective value            ← the 「工作流（本工程）」 tab shows this
```

**To make a specific project behave differently**: run `workflow_init` **in that project**, then override
with `workflow_set`.

**Why can the project tab not be edited?** The browser's `workspaceFiles` interface **provides no write
operation by design** (three host constraints block it; this was checked). It is therefore a **read-only
window**, and writes go through `workflow_set`. The page says so explicitly.

---

## 8. FAQ

**Q: I changed a setting and the project did not react.**
A: You changed a **default**. Defaults only affect projects that have not overridden them. To change *this*
project, use `workflow_set` **inside that project**.

**Q: The model says the review passed, but the feature is not marked complete.**
A: **What it says does not count.** Only after `workflow_review` has genuinely run once can
`workflow_advance action=record-review` mark the feature complete.

**Q: A review left a `dsh-review-*` folder in my temp directory, or DSH seemed slow to start
after a review.**
A: The reviewer works on a disposable copy. Its cleanup waits a few seconds when a child process
still has that copy as its working directory (Windows refuses the delete with `EPERM` until the
child exits), then records the root in the pending-cleanup list if the wait is exhausted. Since
0.5.3, startup cleanup runs about five seconds after mount — never during mount — and retries in
the background for up to ten minutes; `workflow_status` shows any pending leftovers with attempts
and the failing path. Cancelling a review stops waiting for its cleanup; any still-present root
stays listed for the background janitor. The plugin never kills a process and never follows a link. If a root is
still listed after the review's children have exited, delete it with the
`Remove-Item -LiteralPath '<root>' -Recurse -Force` command in the report or status. Excluding
`.tmp` in `review.snapshot.exclude` keeps snapshots small in a repository with a large temp
directory.

**Q: Why was my tool call refused?**
A: Read the refusal — it states **the reason and the remedy**. **Follow it; do not work around it** (see
§9).

**Q: The reviewer wants to run a shell command with `workdir` set to its disposable
`dsh-review-*` copy — is that allowed?**
A: Yes, since **0.5.4**. While the review is running, the plugin registers that exact disposable
`work` copy as an approval work root for the reviewer child it started, so a shell `workdir`/`cwd`
set to the copy is accepted without the old prompt-only advice to avoid it (changing directory
inside the command is still fine). The registration is live and per-child, removed when the review
ends, and is never a wildcard over the temp directory or `dsh-review-*` names; sibling snapshots,
the snapshot root's marker/canary, `..`/junction escapes and the real project are not covered by
it. The gate configuration still comes from the real project, so editing or deleting the copy's
`.dsh/workflow.yml` cannot weaken the approval gate judging the reviewer. Shell calls can still
need approval, and paths outside the copy keep the normal policy. The real project remains
protected by the unchanged snapshot/fence/restore checks rather than by the approval work root.

**Q: Why does every round run so many tests?**
A: Under the default policy, it does. Enable `verification.policy=enforced` to let **documentation and
UI changes** run less.

**Q: Where do I find what is not finished?**
A: [ROADMAP.md](ROADMAP.md) — unverified items, deliberate non-implementations and known debts. The
README deliberately does not claim those work.

---

## 9. One hard rule (a real incident)

> **Never obfuscate, split or encode a literal to get it past the gate's scanner.**

**Why.** An agent wanted test data (a `.env` path and a URL) past the gate and concatenated the literal
from fragments. **Windows Defender's AMSI saw the same pattern — string concatenation producing `https:`
and a `.env` path is the standard signature of malware evading static scanning — and flagged it
`Trojan:Win32/ClickFix`, raising a severe alert on the user's machine.**

**The correct move:** put it in a **real file** (the gate scans the **command line**, not file contents),
or **report honestly that you were blocked**.

The same reasoning is why the plugin's own self-deployment exemption is built on **structure** rather
than text patterns: text can only be dodged, structure can be checked. See
[DESIGN.md §11.2](DESIGN.md#112-the-self-deployment-exemption).

---

## Developing the plugin itself

- **`file:` dependencies are copies, not symlinks.** After changing code you must sync, then **restart
  DSH and hard-reload the window** (F12 → Network → tick **Disable cache** → F5; `Ctrl+Shift+R` often does
  nothing in Electron).
- **`simulate-client-scan.mjs` scans the current checkout by default.** Set
  `DSH_CLIENT_MODULES_BUNDLE=<extracted>/dsh-client-modules/lib/index.js` first; the shipped bundle is
  not vendored here. Pass a different package directory if needed.
- **The mutation harnesses must never run concurrently** — they rewrite source files (the governance
  harness copies the project instead, but shares the same lock), and a shared lock now makes the second
  one fail fast.
- **The code harnesses run in-session; the UI ones do not.** Constraints, approval, governance,
  verification and work-unit capture their child's output through temp files, so they work in the DSH
  sandbox. `mutation-check-client`, `-panel` and `-project-tab` also launch Chromium for the layout test
  and need a normal terminal.
- **`node --check` does not catch scope errors.** One round nearly broke because a module-level helper
  referenced a dictionary inside a factory: syntactically valid, but a runtime `ReferenceError` that took
  the whole configuration table down.

The full six-layer verification guide is [TESTING.md](TESTING.md); what must run before a change is
"done" is [CONTRIBUTING.md](../CONTRIBUTING.md).

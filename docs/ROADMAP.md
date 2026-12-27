# Roadmap and current status

Current as of **2026-12-27**. Package **`dsh-workflow-manager` 0.5.5**.

This file records what is true now and what is still open. It is not a diary: history lives in
[CHANGELOG.md](../CHANGELOG.md) and git. Where an older result is still useful it is labelled
**historical** rather than presented as the current host claim. Nothing here is called verified
without naming the evidence. Other documents cite `NEXT-STEPS.md:line`; that file is a non-tracked
historical development journal and cannot be opened from a clone.

---

## Current release and host compatibility

| Fact | Current state (2026-12-27) |
|---|---|
| Package | `dsh-workflow-manager`, version **0.5.5** (pre-first-publish rename). Not published to npm; install from the local checkout with `file:` as described in [README](../README.md#install). |
| Runtime identity | Loader rows `dsh-workflow-module`, `dsh-workflow-core`, `dsh-workflow-panel`; tool names `workflow_*`; per-project `.dsh/workflow.yml` and workflow data are unchanged. The settings configuration row id remains `dsh-workflow-core`. |
| Live-tested host | **DSH 0.4.0-rc.1.** 0.5.5 was deployed to the running host and restarted; the settings page, the sidebar entry and the project tab were confirmed. The project tab reads this project's `.dsh/workflow.yml` and displays the effective configuration, with no `location` boundary-validation error. |
| Historical live host | **DSH 0.4.0-alpha.2** (0.5.0–0.5.3). 0.5.1 and 0.5.2 passed a real post-restart `workflow_review` (overall 9.14) parsed from the reviewer's final text; 0.5.3's snapshot cleanup was observed after restart. These are historical evidence for the text-output reviewer path, not the current host claim. |
| Declared engines | `dsh`: `^0.3.0-rc.5 \|\| ^0.4.0-alpha.2`; `node`: `^22.19 \|\| >=24`. |
| Stable line | **DSH 0.3.0-rc.5** is declared and covered by stable-shaped unit tests against the published provider contract (native `outputSchema` / `result.structured`, plus the legacy `workspaceFiles` string read fallback). It is **not installed or live-tested**. DSH 0.3.0-rc.3 is not supported. |
| CI | `.github/workflows/ci.yml` runs on `windows-latest` with Node 22 and Node 24: unit suite, smoke test, config check. Run **52071558945** passed on both for 0.5.5. |

---

## Current verification evidence

Run from the plugin checkout; the failure count is the number that must be zero, and totals are not
restated as standing facts:

```powershell
node run-unit-tests.mjs      # unit suite; environment-gated skips are NOT RUN, not passes
node run-config-check.mjs    # patch values vs code defaults
node run-smoke-test.mjs      # apply/execute/render chain on a fake ctx
```

- **Unit suite (current):** run it in the environment being judged. The Windows-only `SIGTERM` case
  always skips; the DSH sandbox additionally skips cases that need a piped child or launch Chromium.
- **Covering mutation harnesses (current):** each harness states its own mutant count and must
  restore sources byte-for-byte; never run two concurrently. The non-browser harnesses run in the DSH
  sandbox. The three UI harnesses (`mutation-check-client.mjs`, `mutation-check-panel.mjs`,
  `mutation-check-project-tab.mjs`) need a normal terminal with a Chromium-family browser; an
  in-sandbox run prints `NOT RUN` (exit 2), which is not a pass. On **2026-12-27** the user ran all
  three in a normal terminal on 0.5.5 and all three reported **CAUGHT**; the project-tab harness
  caught **71/71 killable mutants** (1 declared behaviourally equivalent, 0 missed; 72 defined).
  Those are dated results, not a standing guarantee.
- **Real-host check (current):** 0.5.5 on DSH 0.4.0-rc.1 as recorded in the table above. A green
  offline suite or CI run does not replace a real-host check of a changed surface.
- **CUA-based UI verification is not a verification layer.** It is a feasibility POC only and is not
  integrated into `workflow_review`; the `ui` class still depends on a human looking at the render
  and the `human_check` attestation.

---

## Open items

1. **Live verification on stable DSH 0.3.0-rc.5.** The stable line is declared in `engines.dsh` and
   pinned by stable-shaped unit tests against the published provider contract, but the plugin has
   never been installed or live-tested on a 0.3.0-rc.5 host. This covers the native
   `outputSchema`/`structured` reviewer path and the legacy `workspaceFiles` string read fallback.
   DSH 0.3.0-rc.3 is not supported.
2. **`verification.policy=enforced` on a real host.** The policy is implemented and covered by unit
   tests and mutation harnesses. Its three values are `off` (default: report only, no gating),
   `advisory` (report; a contradicted declaration is reported, not refused) and `enforced` (refuse a
   contradicted declaration; confirmation defaults to `on-override`, so raising or overriding the
   resolved depth can ask the user). On a real host only the **advisory** path has been exercised
   (2026-11-01, historical 0.4.0 run); the enforced refusal and the user-confirmation prompt have
   not been observed on a host.
3. **Remote execution-host UI read.** Since 0.5.5 the project tab resolves the Session's working
   directory and the selected `workingDirectoryHost` (`{ id, cwd }`) and sends `hostId` when present.
   Unit tests cover the new and legacy host shapes, and the live check above covers the local
   rc.1 host; a live read against a **remote** execution host has no recorded check.
4. **CUA-based UI verification.** Feasibility POC only; it is not integrated into
   `workflow_review` and is not part of the verification gate. `ui` changes still require a human to
   look at the rendered result and a `human_check` attestation.
5. **npm publishing, registry install and package metadata.** The package is not published, so
   installation is from a local checkout with `file:`. `package.json` has no `repository`, `homepage`
   or `bugs` metadata. Its `files` list is `["lib", "tooling", "cordis.patch.yml", "README.md"]`;
   `docs/`, `CHANGELOG.md` and `test/` are not included in the published package.
6. **Item-by-item manual UI checklists.** The fine-grained 0.4-era lists (layout details, settings
   lost-update re-test, project-tab items) were never individually walked and recorded. What is
   recorded is the 2026-11-01 coarse walk-through, the UI mutation harness runs, and the 2026-12-27
   rc.1 confirmation that the surfaces exist and read normally. Do not treat those as an
   item-by-item visual sign-off.

---

## Known debts and deliberate non-implementations

These are current facts, not a backlog of bugs. A refusal here is designed behaviour.

- **`workflow_gc scope=code` and `scope=docs` are not implemented.** Both refuse by name;
  `scope=all` runs the constraint half and reports the other two as not implemented.
- **No retirement scheduler.** `retireCheck.everyDays` is validated and stored, but there is no
  scheduler; reports state `scheduled: false`.
- **The YAML recipe model in [DESIGN.md](DESIGN.md) §9.2 is design intent, not implemented.** What
  exists is a `recipe` name validated against five literals (`hotfix`, `spike`, `refactor`, `docs`,
  `review`) and one phase-machine difference: `docs` adds `BUILD → EVALUATE` and skips `VERIFY`.
  Per-recipe step lists are not enforced.
- **Nested configuration sections** (`context.*`, `acceptance.*`, `guards.*`, `escalation.*`,
  `budget.*`, `signoff.*`, `evaluator.maxRounds`, `subagent.keyRoles*`,
  `approval.denyHighAlways`, `verifier.feedMessageStyle`) remain reachable only through
  `workflow_set`; `verifier.sensors` is deliberately absent.
- **Approval and retirement corners.** `workflow_gc`'s `retire` approval path has not been walked
  on a real host (the refusal side has); the git-commit path has never been verified in a test
  project with VCS; the strict date reader's timezone-offset local forms are untested and escalate
  to a human (safe direction). `llm-only` approval is model-judged and therefore non-deterministic.
- **Deployment scripts are still refused as opaque.** `sync-to-profile.mjs` is not auto-authorised;
  per-file writes from the session project into the plugin's own installed package are covered by
  the structured self-deployment exemption and an audit record. The running 0.5.5 copy contains
  that exemption (it shipped in 0.2.0 and was deployed with 0.3.0). Historical note: a host still
  on a pre-exemption copy needs one out-of-band full copy first.
- **`tooling/mutation-check-lock-probe.mjs`** is a one-shot probe, not an official mutator, and is
  not wired into the mutation lock.
- **C002 names a retired document.** `docs/HANDOFF-STATE.md` has been deleted, but the machine-owned
  `.dsh/CONSTRAINTS.json` still lists C002 as active. Retiring it needs the user's confirmation via
  `workflow_gc`; this docs change deliberately did not edit machine-owned workflow state. The local
  untracked `.dsh/SHARE.md` may still carry the old session-end instruction for the same reason.
- **A link's target is not compared by the review fence.** `lib/review-sandbox.js` records a link's
  `target`, but `verifyReviewSnapshot` never compares it, so re-pointing an in-project link stays
  `clean: true`.
- **Fixes made after a round-2 review have no third independent review.** `evaluator.maxRounds` is 2
  and `exhausted` is terminal, so the post-round-2 fixes recorded in the 0.4.0 history (work-unit
  `oneLine()` flattening, the exemption's text fixes, and three project-tab observations: the future
  `mergeConfigValue`/`DEEP_KEYS` coupling, `projectDefaultsUnknownNote` declared but rendered
  nowhere, and `configLayerBadge`'s fallback without a direct case) have recorded outputs or mutants
  but no third independent review. Details: the three project-tab observations are in
  [PITFALLS.md](PITFALLS.md) §8; the exemption's text/ordering fixes are in PITFALLS.md §5; the
  work-unit `oneLine()` flattening is in [CHANGELOG.md](../CHANGELOG.md) (0.4.0 handoff debt).
  Resolving means raising the evaluator round cap and re-running `workflow_review`, or having a
  human review the diffs.
- **Contaminated-run wording in `lib/review.js`.** `renderReview` prints "independent review did not
  run" for `outcome.status: 'contaminated'` even though the reviewer child did run. A test pins the
  phrase for non-reviewed statuses (`test/review.test.mjs`), so this may be accepted wording rather
  than an unintended defect; it is recorded here because it was a known minor in the retired
  session snapshot.
- **`run-config-check.mjs` only walks the core patch row.** The panel row's two patch values
  (`showInSidebar`, `sidebarLabel`) are not checked by that tool; a `test/status.test.mjs`
  comparison against `DEFAULT_CONFIG` substitutes as the guard.
- **A non-boolean `human_check` value is untested.** Passing `human_check: 'yes'` (a string) should
  be rejected as unasserted — the fail-closed direction — but no test pins that non-boolean edge,
  and the `ui` class requires the boolean attestation.

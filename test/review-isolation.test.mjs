/**
 * Review isolation: a reviewer must not be able to destroy the project.
 *
 * WHY THESE TESTS EXIST: on 2026-10-25 the workspace `D:\DSH_Work\WorkFlow` was emptied by a
 * `workflow_review` reviewer that created a directory junction to the repo under `%TEMP%` and
 * then ran a recursive delete. Git history, workflow state and the uncommitted work were lost.
 * The review result itself labelled it "reviewer-side data loss, not a defect in the author's
 * change" — which is exactly the point: the harness allowed it.
 *
 * WHAT THE HOST CANNOT DO (measured, and recorded because the design depends on it)
 * A child started by the subagents service inherits the PARENT's working directory and file
 * policy. A `cwd` in the spawn request does not move its sandbox root: a probe child told to
 * work in `%TEMP%` still reported `process.cwd()` on the real project and appended to a file
 * there successfully. A plugin cannot impose a read-only policy on a child the host starts.
 *
 * SO THE GUARD IS THE TRANSACTION, NOT A PROMPT
 *   - snapshot the project into an isolated temp root (a real copy, never a link);
 *   - point the reviewer at that copy;
 *   - re-scan the real project when the child finishes: deletions are restored, modifications
 *     and additions are reported, and the review is CONTAMINATED — it cannot pass at any score;
 *   - delete only the copy, through guards a junction cannot satisfy.
 *
 * The incident replay below deletes the project through a junction and requires the fence to
 * put every byte back before the tool returns.
 *
 * Run with `node run-unit-tests.mjs`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { rm as rmAsync } from 'node:fs/promises'

import { DEFAULT_DIMENSIONS, renderIsolation, runReview } from '../lib/review.js'
import { applyCore } from '../lib/index.js'
import { activeReviewScopeCount, findReviewScopeForExec } from '../lib/review-scope.js'
import {
  CLEANUP_ATTEMPT_CAP,
  SNAPSHOT_CANARY_NAME,
  SNAPSHOT_CLEANUP_RELEASE_GRACE_MS,
  SNAPSHOT_CLEANUP_RETRY,
  SNAPSHOT_CLEANUP_STARTUP_DELAY_MS,
  SNAPSHOT_MARKER_NAME,
  SNAPSHOT_PRE_REVIEW_SWEEP_BUDGET_MS,
  SNAPSHOT_REMOVE_RETRY,
  SNAPSHOT_REMOVE_TRANSIENT_CODES,
  SNAPSHOT_ROOT_PREFIX,
  createReviewSnapshot,
  defaultCleanupStatePath,
  discardReviewSnapshot,
  ensureCleanupRetry,
  formatMegabytes,
  pendingSnapshotLeftovers,
  readPendingSnapshots,
  registerPendingSnapshotCleanup,
  removeReviewSnapshot,
  removeReviewSnapshotAsync,
  scheduleStartupSnapshotCleanup,
  stopCleanupRetry,
  sweepPendingSnapshots,
  sweepPendingSnapshotsAsync,
  verifyReviewSnapshot,
} from '../lib/review-sandbox.js'

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/** A temporary project with the files a review would care about — including fake git data. */
function makeProject(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-iso-project-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // The fence may already have restored it; a leftover temp dir is not a test failure.
    }
  })
  writeFileSync(join(dir, 'package.json'), '{"name":"fixture"}\n')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'a.js'), 'export const a = 1\n')
  writeFileSync(join(dir, 'src', 'b.js'), 'export const b = 2\n')
  mkdirSync(join(dir, '.git'))
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(dir, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
  return dir
}

/** Every path below `dir` with its content hash, so "restored byte-for-byte" is measurable. */
function signature(dir) {
  const out = new Map()
  const walk = (absolute, rel) => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const child = join(absolute, entry.name)
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        out.set(childRel, 'dir')
        walk(child, childRel)
      } else if (entry.isFile()) {
        out.set(childRel, `file:${createHash('sha256').update(readFileSync(child)).digest('hex')}`)
      } else if (entry.isSymbolicLink()) {
        out.set(childRel, 'link')
      }
    }
  }
  walk(dir, '')
  return out
}

/** The review payload a perfect reviewer returns. */
function perfectReview() {
  return {
    perDimension: DEFAULT_DIMENSIONS.map(dimension => ({ dimension, score: 10, rationale: 'ok' })),
    issues: [],
  }
}

/**
 * A fake subagents service whose reviewer performs `effect` and then returns a perfect score.
 * The effect is where a hostile or buggy reviewer is simulated.
 */
function reviewerThat(effect) {
  const calls = { started: 0, disposed: 0, lastRequest: null }
  return {
    calls,
    service: {
      async start(_provider, request) {
        calls.started += 1
        calls.lastRequest = request
        if (effect) effect()
        const payload = perfectReview()
        return {
          id: 'child-1',
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: JSON.stringify(payload) }],
          }),
          async dispose() {
            calls.disposed += 1
          },
        }
      },
    },
  }
}

/**
 * Run a review and register removal of whatever snapshot it keeps.
 *
 * THE TESTS THAT PROVE CONTAMINATION KEEP THEIR SNAPSHOT ON PURPOSE, which is correct: it is
 * the only remaining copy. But a test suite that leaves one temp tree per contamination case
 * is a suite that litters — measured: five roots left behind by one run of this file. The
 * kept root is registered for removal here so the production behaviour stays untouched and
 * the test process leaves nothing behind.
 *
 * @param t - the node:test context.
 * @param options - the runReview options.
 * @returns the outcome, unchanged.
 */
async function runReviewWithCleanup(t, options) {
  const outcome = await runReview(options)
  const work = outcome?.isolation?.reviewerWorkspace
  if (typeof work === 'string') {
    t?.after?.(() => {
      try {
        rmSync(dirname(work), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // Best effort: a leftover temp root must not fail a green test.
      }
    })
  }
  return outcome
}

/** Count reparse points below a directory, independently of the module under test. */
function countLinks(dir) {
  let links = 0
  const walk = absolute => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const child = join(absolute, entry.name)
      // THE HELPER MUST SEE WHAT THE GUARD SEES. `lstatSync(child).isSymbolicLink()` reports a
      // Windows junction as FALSE (measured), so an lstat-only counter returned zero for a copy
      // that really did contain one — a test weaker than the guard it was supposed to check.
      // The Dirent of the parent listing IS true for it, and the native realpath settles the
      // rest (an ordinary directory resolves to its own name).
      if (entry.isSymbolicLink() || resolvesElsewhere(absolute, entry.name, child)) {
        links += 1
        continue
      }
      if (statSync(child).isDirectory()) walk(child)
    }
  }
  walk(dir)
  return links
}

/** Whether a path exists under its own name in its parent, i.e. it is not a redirect. */
function resolvesElsewhere(parent, name, child) {
  try {
    return !samePath(realpathSync.native(child), join(realpathSync.native(parent), name))
  } catch {
    // Unresolvable: count it as a link, like the module's own guard does.
    return true
  }
}

/** Case-insensitive equality on Windows, exact elsewhere. */
function samePath(a, b) {
  const left = resolve(a)
  const right = resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** A throwaway directory outside any project, registered for cleanup. */
function makeHolder(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  return dir
}

// ---------------------------------------------------------------------------
// the snapshot itself
// ---------------------------------------------------------------------------

test('a snapshot is a real copy of the project, with no link a delete could follow', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)

  try {
    assert.equal(existsSync(join(snapshot.workDir, 'src', 'a.js')), true, 'the copy has the sources')
    assert.equal(
      readFileSync(join(snapshot.workDir, 'src', 'a.js'), 'utf8'),
      'export const a = 1\n',
      'the copy is byte-identical',
    )
    assert.equal(countLinks(snapshot.workDir), 0, 'the copy contains no reparse points')
    assert.equal(
      existsSync(join(snapshot.rootDir, SNAPSHOT_CANARY_NAME)),
      true,
      'the canary exists outside the copy',
    )
    assert.equal(
      existsSync(join(snapshot.workDir, SNAPSHOT_CANARY_NAME)),
      false,
      'the canary is not inside the copy',
    )
    assert.equal(existsSync(join(snapshot.rootDir, SNAPSHOT_MARKER_NAME)), true, 'the marker exists')
  } finally {
    const removed = removeReviewSnapshot(snapshot)
    assert.equal(removed.ok, true, removed.reason)
  }

  assert.equal(existsSync(snapshot.workDir), false, 'the copy is gone')
  assert.equal(existsSync(snapshot.rootDir), false, 'the snapshot root is gone')
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')
})

test('a clean review leaves the project byte-identical and removes the copy', async t => {
  const project = makeProject(t)
  const before = signature(project)
  const { calls, service } = reviewerThat()

  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })

  assert.equal(outcome.status, 'reviewed', outcome.reason)
  assert.equal(outcome.passed, true)
  assert.deepEqual(signature(project), before, 'the project must not have changed')

  // THE REVIEWER WAS POINTED AT THE COPY, NOT AT THE PROJECT.
  const prompt = calls.lastRequest.prompt[0].text
  assert.equal(calls.started, 1)
  assert.ok(prompt.includes(outcome.isolation.reviewerWorkspace), 'the prompt names the copy')
  assert.equal(prompt.includes(project), false, 'the prompt must not name the real project')

  assert.equal(outcome.isolation.enabled, true)
  assert.equal(outcome.isolation.contentHashed, true)
  assert.equal(outcome.isolation.fence.clean, true)
  assert.equal(outcome.isolation.cleanup.ok, true, outcome.isolation.cleanup.reason)
  assert.equal(existsSync(outcome.isolation.reviewerWorkspace), false, 'the copy was removed')
})

// ---------------------------------------------------------------------------
// the fence: a destructive reviewer cannot pass, and the damage is undone
// ---------------------------------------------------------------------------

test('a reviewer that deletes the project cannot pass, and the fence restores every byte', async t => {
  const project = makeProject(t)
  const before = signature(project)

  const { service } = reviewerThat(() => {
    // The reviewer has the parent's file policy, so this succeeds. That is the threat.
    rmSync(project, { recursive: true, force: true })
  })

  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })

  assert.equal(outcome.passed, false, 'damage must never be a pass')
  assert.equal(outcome.status, 'contaminated')
  assert.match(outcome.reason, /CONTAMINATED/)
  assert.equal(outcome.review, null, 'a contaminated review must not carry a graded review')
  assert.equal(outcome.verdict, null)

  assert.equal(existsSync(project), true, 'the project was restored')
  assert.deepEqual(signature(project), before, 'every path and every byte is back')
  assert.ok(outcome.isolation.fence.deleted.length > 0, 'the fence saw the deletion')
  assert.equal(outcome.isolation.fence.modified.length, 0)
  assert.deepEqual(outcome.isolation.fence.restoreErrors, [])
  assert.equal(
    outcome.isolation.cleanup.kept,
    true,
    'the snapshot is kept when it is the only remaining copy',
  )
  assert.equal(existsSync(outcome.isolation.reviewerWorkspace), true, 'the kept snapshot still exists')
})

test('a contaminated attempt whose reply is also invalid output is never retried', async t => {
  const project = makeProject(t)
  let started = 0
  let disposed = 0
  const service = {
    async start() {
      started += 1
      // A destructive reviewer that also returns an unparseable final reply: on the alpha text
      // path a corrective retry would otherwise be pending, but the fence must make the attempt
      // terminal — the next child must not review a tree the first one changed.
      writeFileSync(join(project, 'src', 'a.js'), 'export const a = "tampered"\n')
      return {
        id: `child-${started}`,
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: 'PASS — trust me' }],
        }),
        async dispose() {
          disposed += 1
        },
      }
    },
  }
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
    retryDelayMs: 0,
  })

  assert.equal(outcome.status, 'contaminated', 'contamination outranks an invalid reply and forbids the retry')
  assert.equal(outcome.passed, false)
  assert.equal(outcome.review, null)
  assert.equal(outcome.attempts, 1)
  assert.equal(outcome.maxAttempts, 2)
  assert.equal(started, 1, 'no corrective retry after a contaminated attempt')
  assert.equal(disposed, 1)
  assert.equal(outcome.priorOutputRejected, false)
})

test('the incident shape: a delete THROUGH a junction to the project is restored, not passed', async t => {
  const project = makeProject(t)
  const before = signature(project)
  const holder = makeHolder(t, 'wf-iso-junction-')

  const { service } = reviewerThat(() => {
    // Exactly the incident, one step removed: a junction into the project, then a recursive
    // delete below it. `rmSync(junction)` alone is harmless on current Node; a path BELOW
    // the junction is not — measured, and that is what this reproduces.
    const junction = join(holder, 'link')
    symlinkSync(project, junction, 'junction')
    try {
      rmSync(join(junction, 'src'), { recursive: true, force: true })
    } finally {
      // A junction is removed with rmdir; `unlink` refuses it with EPERM on Windows.
      try {
        rmdirSync(junction)
      } catch {
        // already gone
      }
    }
  })

  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })

  assert.equal(outcome.status, 'contaminated')
  assert.equal(outcome.passed, false)
  assert.ok(outcome.isolation.fence.deleted.includes('src/a.js'), 'the fence names the deleted file')
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the deleted source is back')
  assert.deepEqual(signature(project), before, 'the tree is byte-identical to before the review')
})

test('a modified file is reported, not silently reverted, and the review fails', async t => {
  const project = makeProject(t)
  const { service } = reviewerThat(() => {
    writeFileSync(join(project, 'package.json'), '{"name":"TAMPERED"}\n')
  })

  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })

  assert.equal(outcome.status, 'contaminated')
  assert.equal(outcome.passed, false)
  assert.ok(outcome.isolation.fence.modified.includes('package.json'))
  // A HUMAN EDIT DURING A LONG REVIEW LOOKS THE SAME, so the tool reports rather than
  // reverting: silently reverting someone's in-progress edit would be a second way to lose work.
  assert.equal(readFileSync(join(project, 'package.json'), 'utf8'), '{"name":"TAMPERED"}\n')
  assert.equal(outcome.isolation.cleanup.kept, true)
})

test('an added path is reported as contamination', async t => {
  const project = makeProject(t)
  const { service } = reviewerThat(() => {
    writeFileSync(join(project, 'REVIEWER-NOTES.md'), 'scratch\n')
  })

  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })

  assert.equal(outcome.status, 'contaminated')
  assert.ok(outcome.isolation.fence.added.includes('REVIEWER-NOTES.md'))
})

// ---------------------------------------------------------------------------
// fail closed
// ---------------------------------------------------------------------------

test('a project containing a link that escapes it is refused, and no reviewer starts', async t => {
  const project = makeProject(t)
  const outside = makeHolder(t, 'wf-iso-outside-')
  writeFileSync(join(outside, 'secret.txt'), 'not part of the project\n')
  symlinkSync(outside, join(project, 'escape'), 'junction')

  const { calls, service } = reviewerThat()

  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })

  assert.equal(outcome.passed, false)
  assert.equal(outcome.status, 'unavailable')
  assert.match(outcome.reason, /could not be isolated/)
  assert.equal(calls.started, 0, 'no reviewer runs without a snapshot that can restore the project')
})

test('without a workspaceDir the review keeps its old behaviour (no isolation)', async t => {
  const { service } = reviewerThat()
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    config: { bar: 8 },
  })
  assert.equal(outcome.status, 'reviewed')
  assert.equal(outcome.passed, true)
  assert.equal(outcome.isolation, undefined)
})

// ---------------------------------------------------------------------------
// the delete guards
// ---------------------------------------------------------------------------

test('the cleanup refuses a copy that contains a link, and the project survives', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  // A reviewer plants a junction INSIDE the copy: deleting the tree that contains it could
  // reach the target, so the delete must not happen at all.
  const planted = join(snapshot.workDir, 'planted-link')
  symlinkSync(project, planted, 'junction')

  const removed = removeReviewSnapshot(snapshot)
  assert.equal(removed.ok, false)
  assert.match(removed.reason, /it is a link that resolves outside the project/, 'refused because of the link itself, not because the path happens to contain "link"')
  assert.equal(removed.janitor, undefined, 'a link refusal is a guard decision, never a janitor leftover')
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')
  assert.equal(existsSync(snapshot.workDir), true, 'the copy is left in place, not deleted')

  rmdirSync(planted)
})

test('a link inside the copy whose target stays inside the copy is still refused', async t => {
  // THE `inside.links > 0` BRANCH IS ONLY REACHABLE FOR A SELF-CONTAINED LINK. A link to the
  // project or to the snapshot root's sibling is already refused earlier by the scan
  // (`!inside.ok`, target outside the scanned copy); this case has a target INSIDE `work`, so the
  // scan succeeds with links counted and only the explicit links check stops the recursive
  // delete. Without this test, deleting that check survived the whole suite (mutation I13).
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  const target = join(snapshot.workDir, 'src')
  const link = join(snapshot.workDir, 'internal-link')
  symlinkSync(target, link, 'junction')
  t.after(() => {
    try {
      rmdirSync(link)
    } catch {
      // already gone
    }
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  let calls = 0
  const removed = removeReviewSnapshot(snapshot, {
    rm() {
      calls += 1
    },
  })
  assert.equal(calls, 0, 'the recursive delete is never attempted for a copy containing a link')
  assert.equal(removed.ok, false)
  assert.match(removed.reason, /contains 1 link/)
  assert.equal(removed.janitor, undefined, 'a contained link is a guard refusal, not a janitor leftover')
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')
  assert.equal(existsSync(link), true, 'the link (and therefore the copy) is left in place')

  const waits = []
  const refusedAsync = await removeReviewSnapshotAsync(snapshot, {
    rm: async () => {
      calls += 1
    },
    retryDelaysMs: [5, 5],
    sleep: async ms => {
      waits.push(ms)
    },
  })
  assert.equal(calls, 0, 'the async form also refuses before any delete and never retries')
  assert.deepEqual(waits, [])
  assert.equal(refusedAsync.ok, false)
  assert.equal(refusedAsync.attempts, 1)
  assert.equal(refusedAsync.janitor, undefined)
  assert.match(refusedAsync.reason, /contains 1 link/)
})

test('the cleanup refuses when the copy has been swapped for a junction to the project', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  rmSync(snapshot.workDir, { recursive: true, force: true })
  symlinkSync(project, snapshot.workDir, 'junction')

  const removed = removeReviewSnapshot(snapshot)
  assert.equal(removed.ok, false)
  assert.match(removed.reason, /link|open|resolve/i)
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')
  assert.equal(existsSync(join(project, 'README.md')), false, 'and nothing followed the junction')

  rmdirSync(snapshot.workDir)
})

test('the cleanup refuses root it cannot prove is its own snapshot', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  rmSync(join(snapshot.rootDir, SNAPSHOT_MARKER_NAME), { force: true })
  const removed = removeReviewSnapshot(snapshot)
  assert.equal(removed.ok, false)
  assert.match(removed.reason, /marker|snapshot/i)
  // A KEPT SNAPSHOT MUST BE FINDABLE. A cleanup refusal that does not name the path is a
  // message nobody can act on.
  assert.equal(removed.kept, true)
  assert.equal(removed.path, snapshot.rootDir)
  assert.equal(
    existsSync(snapshot.workDir),
    true,
    'the copy is not deleted before the canary/marker guards have passed',
  )
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')
})

test('the cleanup refuses a copy that is a link to somewhere inside the snapshot root', t => {
  // THIS CASE EXISTS FOR ONE GUARD ONLY. A junction whose target is INSIDE the snapshot root
  // passes the containment check (it *is* inside), so only the explicit reparse-point test can
  // refuse it. Without this test that guard is decoration: removing it leaves every other case
  // green, because the containment check masks it.
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  const holder = join(snapshot.rootDir, 'holder')
  mkdirSync(holder)
  writeFileSync(join(holder, 'innocent.txt'), 'inside the root\n')
  rmSync(snapshot.workDir, { recursive: true, force: true })
  symlinkSync(holder, snapshot.workDir, 'junction')

  const removed = removeReviewSnapshot(snapshot)
  assert.equal(removed.ok, false)
  assert.match(removed.reason, /link/)
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')

  rmdirSync(snapshot.workDir)
})

test('the canary must survive, or the delete is reported as unsafe', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  rmSync(join(snapshot.rootDir, SNAPSHOT_CANARY_NAME), { force: true })
  const removed = removeReviewSnapshot(snapshot)
  assert.equal(removed.ok, false)
  assert.match(removed.reason, /canary/)
  // A LIVE REVIEW SHOWED THIS GAP: the reviewer's own `npm test` children still held the copy,
  // the delete failed, and the message said "kept at (unknown)". Naming the path is the minimum.
  assert.equal(removed.kept, true)
  assert.equal(removed.path, snapshot.rootDir)
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')
})

test('the guarded delete makes one sync attempt per target and hands the waiting to the outer schedule', t => {
  // THE FAILURE THIS PINS. A reviewer that ran `npm test` left its children holding the copy, and
  // the delete lost the race. The old belief that `rmSync`'s maxRetries/retryDelay waited for this
  // was wrong on Windows: for the cwd-occupancy EPERM the call returned in ~1 ms (8 x 250 ms was
  // not 9 s of waiting). The wait is now an OUTER asynchronous schedule, and the synchronous form
  // performs exactly ONE guarded rm per target, passing no maxRetries/retryDelay at all.
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })

  const { delaysMs } = SNAPSHOT_REMOVE_RETRY
  assert.deepEqual([...delaysMs], [500, 1000, 2000, 4000, 8000], 'the shipped outer schedule')
  const totalMs = delaysMs.reduce((sum, ms) => sum + ms, 0)
  assert.equal(totalMs, 15_500, 'the bounded total wait')
  assert.ok(delaysMs.every(ms => Number.isFinite(ms) && ms > 0), 'no zero-delay tight loop')
  assert.ok(SNAPSHOT_REMOVE_TRANSIENT_CODES.includes('EPERM'))
  assert.ok(SNAPSHOT_REMOVE_TRANSIENT_CODES.includes('EBUSY'))
  assert.ok(!SNAPSHOT_REMOVE_TRANSIENT_CODES.includes('EACCES'), 'a real permission refusal is not retried')

  const calls = []
  const statePath = join(makeHolder(t, 'wf-iso-cleanup-state-'), 'pending.json')
  const removed = removeReviewSnapshot(snapshot, {
    statePath,
    rm(path, options) {
      calls.push({ path, options })
      throw Object.assign(new Error('EPERM: still held by the reviewer test runner'), { code: 'EPERM' })
    },
  })

  // The synchronous form is ONE attempt; it must not ask rmSync to wait (that wait was ineffective).
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, snapshot.workDir)
  assert.equal(calls[0].options.recursive, true)
  assert.equal(calls[0].options.force, true)
  assert.equal(calls[0].options.maxRetries, undefined, 'no reliance on the ineffective rmSync retry')
  assert.equal(calls[0].options.retryDelay, undefined, 'no reliance on the ineffective rmSync retry')
  assert.equal(removed.ok, false)
  assert.equal(removed.kept, true)
  // THE ROOT, NOT THE COPY. The root is the unit this plugin created and the unit a human has to
  // delete; naming `.../work` pointed at a path that is usually already gone.
  assert.equal(removed.path, snapshot.rootDir, 'a kept snapshot must be findable by its root')
  assert.equal(removed.workDir, snapshot.workDir, 'the copy path is still reported separately')
  assert.equal(removed.janitor, true, 'a live-handle failure is the janitor-eligible class')
  assert.match(removed.reason, /could not be removed/)
  assert.match(removed.reason, /EPERM/, 'the code is still reported')
  assert.match(removed.reason, /no path/, 'an error with no path says so instead of inventing one')
  assert.equal(removed.failingPath, null, 'no failing path was reported by the seam')
  assert.equal(removed.transient, true, 'EPERM is the transient busy-directory class')
  assert.ok(
    typeof removed.remedy === 'string' && removed.remedy.includes(snapshot.rootDir),
    'the report must carry a copy-paste command naming the root',
  )
  assert.match(removed.remedy, /Remove-Item -LiteralPath/)
  assert.equal(existsSync(snapshot.workDir), true, 'the copy is still there for the human to delete')

  // THE ROOT IS A SEPARATE CALL. The 2026-11-01 re-review found
  // this unpinned: a throwing seam only ever reaches the copy call, so a change that reverted the
  // root delete into something else would have kept the suite green. Here the copy delete
  // SUCCEEDS and the seam records the second call, which removes the snapshot root.
  const rootCalls = []
  const secondSnapshot = createReviewSnapshot(project)
  assert.equal(secondSnapshot.ok, true, secondSnapshot.reason)
  // THE SEAM DELETES NOTHING, SO THE TEST MUST. A recording-only `rm` leaves the whole snapshot
  // root on disk (measured: one ~200 MB root per suite run, four runs -> four roots). The seam is
  // what makes the second call observable; the cleanup is the test's job, not the module's.
  t.after(() => {
    try {
      rmSync(secondSnapshot.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort: a leftover temp root must not fail a green test
    }
  })
  const rootRemoved = removeReviewSnapshot(secondSnapshot, {
    rm(path, options) {
      rootCalls.push({ path, options })
    },
  })
  assert.equal(rootRemoved.ok, true, rootRemoved.reason)
  assert.equal(rootCalls.length, 2, 'the copy and the root are two separate deletes')
  assert.equal(rootCalls[0].path, secondSnapshot.workDir)
  assert.equal(rootCalls[1].path, secondSnapshot.rootDir, 'the second delete is the snapshot root')
  for (const call of rootCalls) {
    assert.equal(call.options.maxRetries, undefined, 'the root does not rely on the rmSync retry either')
    assert.equal(call.options.retryDelay, undefined, 'the root does not rely on the rmSync retry either')
  }
})

test('the delete guards run BEFORE the recursive delete is attempted at all', t => {
  // A test seam for the delete function must not become a way around the guards: a copy that
  // contains a link is refused before the seam is ever called.
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  const planted = join(snapshot.workDir, 'planted-link')
  symlinkSync(project, planted, 'junction')
  t.after(() => {
    try {
      rmdirSync(planted)
    } catch {
      // already gone
    }
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })

  let called = false
  const removed = removeReviewSnapshot(snapshot, {
    rm() {
      called = true
    },
  })
  assert.equal(called, false, 'a refused copy must never reach the recursive delete')
  assert.equal(removed.ok, false)
  assert.match(removed.reason, /link/)
  assert.equal(existsSync(snapshot.workDir), true)
})

test('the report says the project was verified, and says it the honest way', async t => {
  const project = makeProject(t)
  const { service } = reviewerThat()
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })
  const text = renderIsolation(outcome.isolation).join(' ')
  assert.match(text, /disposable copy/)
  assert.match(text, /verified after the review and is unchanged/)
  assert.match(text, /content hashed/)
})

test('the report shouts CONTAMINATED and names where the snapshot was kept', async t => {
  const project = makeProject(t)
  const { service } = reviewerThat(() => {
    writeFileSync(join(project, 'REVIEWER-NOTES.md'), 'scratch\n')
  })
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })
  const text = renderIsolation(outcome.isolation).join(' ')
  assert.match(text, /CONTAMINATED/)
  assert.match(text, /added 1/)
  assert.match(text, new RegExp(outcome.isolation.cleanup.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
})

// ---------------------------------------------------------------------------
// the fence's own contract
// ---------------------------------------------------------------------------

test('a restore from a tampered snapshot copy is refused, not written back', t => {
  // The reviewer is TOLD the copy path and has write access to the temp root, so it can poison
  // the very source a restore would read from. Writing those bytes back as "the original" would
  // turn a detected incident into silent corruption.
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  writeFileSync(join(snapshot.workDir, 'src', 'a.js'), 'export const a = "tampered"\n')
  rmSync(join(project, 'src', 'a.js'))

  const fence = verifyReviewSnapshot(snapshot)
  assert.equal(fence.clean, false)
  assert.ok(
    fence.restoreErrors.some(entry => entry.includes('src/a.js')),
    'the digest mismatch is reported',
  )
  assert.equal(fence.restored.includes('src/a.js'), false, 'nothing untrusted was written back')
  assert.equal(existsSync(join(project, 'src', 'a.js')), false, 'the project is left as it was')
})

test('a snapshot on an ALIASED temp path still certifies its copy', t => {
  // GitHub's Windows runners report %TEMP% as an 8.3 short path (C:\Users\RUNNER~1\...), and a
  // path differing only in letter case has the same property. Comparing every child's resolved
  // path with its OWN spelling made each directory look like a reparse point: 50 CI failures,
  // every review refusing with "it is a reparse point the directory listing did not flag". The
  // scan canonicalises the root once and judges containment, so an alias is not a link.
  if (process.platform !== 'win32') {
    t.skip('path aliasing is a Windows property')
    return
  }
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project, { tempRoot: tmpdir().toUpperCase() })
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })

  assert.equal(existsSync(join(snapshot.workDir, 'src', 'a.js')), true, 'the copy was made')
  assert.equal(verifyReviewSnapshot(snapshot).clean, true, 'the fence accepts an aliased tree')
  assert.equal(removeReviewSnapshot(snapshot).ok, true, 'the guarded delete accepts it too')
})

test('verifyReviewSnapshot reports a missing project as deletions to restore', t => {
  const project = makeProject(t)
  const before = signature(project)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  rmSync(project, { recursive: true, force: true })
  const fence = verifyReviewSnapshot(snapshot)
  assert.equal(fence.clean, false)
  assert.ok(fence.deleted.includes('src/a.js'))
  assert.deepEqual(fence.restoreErrors, [])
  assert.deepEqual(signature(project), before, 'the whole tree is restored')
})

test('a snapshot directory is only created under the OS temp directory', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  assert.equal(dirname(snapshot.rootDir), tmpdir(), 'the root lives directly under the temp dir')
  assert.ok(snapshot.workDir.startsWith(snapshot.rootDir), 'the copy is inside that root')
  assert.equal(
    snapshot.workDir === project || project.startsWith(`${snapshot.workDir}\\`),
    false,
    'the copy never contains the project',
  )
})

// ---------------------------------------------------------------------------
// the clean predicate cannot be fooled (2026-10-25 security review)
// ---------------------------------------------------------------------------
//
// THE DEFECT THESE PIN: the fence compared files by content hash only while a 64 MiB budget
// lasted and silently fell through to "nothing to report" for the rest. A same-length rewrite
// of an unhashed file therefore left `clean: true` and the tampered bytes in the project —
// reproduced by the review with a 65 MiB fixture. This project had 533 of 999 entries unhashed,
// including `.dsh/FEATURES.json` and `.github/workflows/ci.yml`.

test('the link counter used by these tests can see a junction', t => {
  const dir = makeHolder(t, 'wf-iso-links-')
  const target = makeHolder(t, 'wf-iso-links-target-')
  writeFileSync(join(target, 'x.txt'), 'x\n')
  symlinkSync(target, join(dir, 'link'), 'junction')
  assert.equal(countLinks(dir), 1, 'a junction must be counted; lstat alone reports it as a directory')
  assert.equal(countLinks(target), 0, 'an ordinary directory is not a link')
})

test('a same-length rewrite cannot pass when the fence took no digest', t => {
  const project = makeProject(t)
  // A LOWERED BUDGET IS THE OLD DEFAULT'S BEHAVIOUR, kept reachable on purpose: it is the state
  // in which files have no digest, and the state the review proved could pass while tampered.
  const snapshot = createReviewSnapshot(project, { hashBudget: 0 })
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  assert.equal(snapshot.contentHashed, false, 'the fixture must really have unhashed files')
  // A LOWERED BUDGET CANNOT PRODUCE A CLEAN VERDICT AT ALL, and that is the fail-closed answer:
  // the fence had no digest for these files, so "unchanged" is not something it can certify.
  const untouched = verifyReviewSnapshot(snapshot)
  assert.equal(untouched.clean, false)
  assert.ok(untouched.unverified.length > 0, 'the files without a digest are named as unverifiable')

  const file = join(project, 'package.json')
  const original = readFileSync(file)
  const tampered = Buffer.from(original)
  tampered[tampered.length - 3] = tampered[tampered.length - 3] === 0x39 ? 0x38 : 0x39 // same length
  writeFileSync(file, tampered)
  const stamp = new Date(Date.now() + 5000)
  utimesSync(file, stamp, stamp)

  const fence = verifyReviewSnapshot(snapshot)
  assert.equal(fence.clean, false, 'a file the fence could not hash must not certify the project')
  assert.ok(fence.touched.includes('package.json'), 'the file is reported as possibly changed')
  assert.deepEqual(fence.modified, [], 'there is no digest, so it cannot be called modified')
})

test('a file with no digest whose timestamp moved cannot pass on that basis alone', t => {
  // THE PREDICATE HAS TWO DOUBT BUCKETS AND EACH NEEDS ITS OWN CASE. In the fixture above the
  // unchanged files land in `unverified`, so dropping `touched` from the clean predicate would
  // still be refused by the other bucket. This project has ONE file, and it is the one whose
  // timestamp moved: `unverified` is empty and only `touched` can refuse the pass.
  const dir = mkdtempSync(join(tmpdir(), 'wf-iso-one-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  writeFileSync(join(dir, 'only.txt'), 'abcdef\n')
  const snapshot = createReviewSnapshot(dir, { hashBudget: 0 })
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  writeFileSync(join(dir, 'only.txt'), 'abcdeF\n') // same length, different byte
  const stamp = new Date(Date.now() + 5000)
  utimesSync(join(dir, 'only.txt'), stamp, stamp)

  const fence = verifyReviewSnapshot(snapshot)
  assert.deepEqual(fence.unverified, [], 'no file is in the "nothing was compared" bucket')
  assert.deepEqual(fence.touched, ['only.txt'])
  assert.equal(fence.clean, false, 'a file that may have changed must not certify the project')
})

test('with the default budget a same-length rewrite is a MODIFICATION, not a doubt', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  // THE DEFAULT MUST COVER EVERY SNAPSHOT THE FENCE ACCEPTS: hashing is cheaper than the copy
  // this module already makes, so no accepted project may fall back to size+mtime.
  assert.equal(snapshot.contentHashed, true, 'every accepted snapshot is fully content-hashed')

  const file = join(project, 'package.json')
  const tampered = Buffer.from(readFileSync(file))
  tampered[tampered.length - 3] = tampered[tampered.length - 3] === 0x39 ? 0x38 : 0x39
  writeFileSync(file, tampered)

  const fence = verifyReviewSnapshot(snapshot)
  assert.equal(fence.clean, false)
  assert.ok(fence.modified.includes('package.json'))
})

test("git's own bookkeeping is not evidence a reviewer touched the project", t => {
  const project = makeProject(t)
  writeFileSync(join(project, '.git', 'index'), 'DIRC-v1\n')
  // The reflog file exists BEFORE the snapshot, as it does in any real repository: a push
  // APPENDS to it. A NEW reflog path is still an addition and still fails the fence below.
  mkdirSync(join(project, '.git', 'logs', 'refs', 'remotes', 'origin'), { recursive: true })
  writeFileSync(join(project, '.git', 'logs', 'refs', 'remotes', 'origin', 'main'), 'old\n')
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  // EXACTLY WHAT `git status --porcelain` DOES — the step-4 instruction in the reviewer prompt —
  // and what a human's concurrent `git push` does to the reflog. Both used to read as
  // CONTAMINATED against a review that changed nothing.
  writeFileSync(join(project, '.git', 'index'), 'DIRC-v2 with refreshed stat data\n')
  writeFileSync(join(project, '.git', 'logs', 'refs', 'remotes', 'origin', 'main'), 'old\npush\n')

  const fence = verifyReviewSnapshot(snapshot)
  assert.equal(
    fence.clean,
    true,
    `the index refresh must not contaminate: modified=${fence.modified.join(',')} added=${fence.added.join(',')}`,
  )

  // STRUCTURAL DAMAGE IS STILL DAMAGE. Removing the index is a deletion and is restored.
  rmSync(join(project, '.git', 'index'))
  const deleted = verifyReviewSnapshot(snapshot)
  assert.equal(deleted.clean, false)
  assert.ok(deleted.deleted.includes('.git/index'))
  assert.ok(deleted.restored.includes('.git/index'), 'the index is restored from the snapshot')
})

test('a restore refuses to write through a junction planted in the project', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  // The reviewer deletes `src` and leaves a junction in its place, pointing INSIDE the project
  // so the scan itself has no reason to refuse. A restore through it would write `src/a.js`
  // into `.git/a.js` — a corrupted tree, reported as "restored".
  rmSync(join(project, 'src'), { recursive: true, force: true })
  symlinkSync(join(project, '.git'), join(project, 'src'), 'junction')

  const fence = verifyReviewSnapshot(snapshot)
  assert.equal(fence.clean, false)
  assert.ok(
    fence.restoreErrors.some(entry => entry.includes('src/a.js') && entry.includes('link')),
    `the restore must name the link: ${fence.restoreErrors.join(' | ')}`,
  )
  assert.equal(existsSync(join(project, '.git', 'a.js')), false, 'nothing was written through the junction')
})

test('a project root swapped for a junction is not restored through', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  const holder = makeHolder(t, 'wf-iso-rootswap-')
  const aside = `${project}-aside`
  renameSync(project, aside)
  symlinkSync(holder, project, 'junction')
  t.after(() => {
    try {
      rmdirSync(project)
    } catch {
      // already gone
    }
    try {
      rmSync(aside, { recursive: true, force: true })
    } catch {
      // best effort
    }
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  const fence = verifyReviewSnapshot(snapshot)
  assert.equal(fence.clean, false)
  assert.equal(fence.rootSwapped, true, 'the fence must name the root swap, not report a plain deletion')
  assert.deepEqual(fence.restored, [], 'nothing is restored into a directory that is no longer the project')
  assert.deepEqual(readdirSync(holder), [], 'nothing was written through the swapped root')
})

// ---------------------------------------------------------------------------
// the snapshot cap, its exclusions, and the evidence they owe the reader
// ---------------------------------------------------------------------------
//
// THE DEFECT THESE PIN: the caps were hard-coded, there was no way to exclude a regenerable
// directory, and an over-cap refusal printed ONE NUMBER. A real review refused because of
// `node_modules` and the report left the reader to guess which directory was responsible.
// Excluding a path narrows the fence, so the evidence must say which paths it narrowed over.

test('a snapshot excludes the configured paths and reports every one of them', t => {
  const project = makeProject(t)
  mkdirSync(join(project, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(project, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  assert.equal(existsSync(join(snapshot.workDir, 'node_modules')), false, 'an excluded directory is not copied')
  assert.deepEqual(snapshot.exclude.patterns, ['node_modules'], 'the default exclusion is reported')
  assert.deepEqual(snapshot.exclude.paths, ['node_modules'], 'the excluded PATH is reported, not just the setting')
  assert.equal(snapshot.exclude.total, 1)
  assert.equal(snapshot.files, snapshot.baseline.size, 'the baseline counts only what was copied')

  // `.git` IS NOT EXCLUDED AND IS STILL CONTENT-HASHED: the fence is both the detection and the
  // restore basis for the project's history, so a change there must be a MODIFICATION.
  assert.ok(snapshot.baseline.has('.git/HEAD'), '.git stays in the snapshot')
  assert.equal(typeof snapshot.baseline.get('.git/HEAD').hash, 'string', '.git content is hashed')
  writeFileSync(join(project, '.git', 'HEAD'), 'ref: refs/heads/other\n')
  const fence = verifyReviewSnapshot(snapshot)
  assert.ok(fence.modified.includes('.git/HEAD'), `a .git content change is a modification: ${fence.modified.join(',')}`)

  // THE DOCUMENTED COST: a change under an excluded path is invisible to the fence. This is why
  // the exclusion is reported — the review must never imply it verified the whole tree.
  writeFileSync(join(project, 'node_modules', 'pkg', 'index.js'), 'module.exports = 2\n')
  assert.equal(verifyReviewSnapshot(snapshot).clean, false, 'the .git modification still fails the fence')
})

test('an explicit empty exclusion list means "exclude nothing", not "use the default"', t => {
  const project = makeProject(t)
  mkdirSync(join(project, 'node_modules'), { recursive: true })
  writeFileSync(join(project, 'node_modules', 'x.js'), 'x\n')
  const snapshot = createReviewSnapshot(project, { exclude: [] })
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  assert.deepEqual(snapshot.exclude.patterns, [], 'no exclusion was asked for')
  assert.ok(snapshot.baseline.has('node_modules/x.js'), 'the whole tree is snapshotted')
  assert.equal(verifyReviewSnapshot(snapshot).clean, true)
})

test('the isolation evidence names what was excluded, so the narrowed fence is never silent', async t => {
  const project = makeProject(t)
  mkdirSync(join(project, 'node_modules'), { recursive: true })
  writeFileSync(join(project, 'node_modules', 'x.js'), 'x\n')
  const { service } = reviewerThat()
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8 },
  })
  assert.equal(outcome.isolation.caps.maxMb, 512, 'the default cap travels with the evidence')
  assert.equal(outcome.isolation.caps.maxFiles, 20000)
  assert.deepEqual(outcome.isolation.exclusions.patterns, ['node_modules'])
  assert.deepEqual(outcome.isolation.exclusions.paths, ['node_modules'])

  const text = renderIsolation(outcome.isolation).join('\n')
  assert.match(text, /snapshot scope — capped at 512 MB \/ 20000 entries; exclude \[node_modules\]/)
  assert.match(text, /EXCLUDED from the snapshot and the fence, so NOT verified: node_modules/)
  assert.match(text, /would not be detected/)
})

test('an over-cap refusal lists the top directories and the remedy, not one number', t => {
  const project = makeProject(t)
  mkdirSync(join(project, 'large'))
  writeFileSync(join(project, 'large', 'payload.bin'), Buffer.alloc(3 * 1024 * 1024, 0x41))
  mkdirSync(join(project, 'small'))
  writeFileSync(join(project, 'small', 'tiny.txt'), 'tiny\n')

  const overBytes = createReviewSnapshot(project, { maxBytes: 2 * 1024 * 1024 })
  assert.equal(overBytes.ok, false)
  assert.match(overBytes.reason, /over the 2 MB cap/)
  assert.match(overBytes.detail, /Largest directories:/)
  assert.match(overBytes.detail, /large \(3\.0 MB\)/, `the largest directory is named: ${overBytes.detail}`)
  assert.match(overBytes.detail, /review\.snapshot\.maxMb/)
  assert.match(overBytes.detail, /review\.snapshot\.exclude/)
  assert.match(overBytes.detail, /NOT verified/, 'the visibility cost of an exclusion is stated')

  const overEntries = createReviewSnapshot(project, { maxFiles: 2 })
  assert.equal(overEntries.ok, false)
  assert.match(overEntries.reason, /-entry cap/)
  assert.match(overEntries.detail, /Directories with the most entries:/)
  assert.match(overEntries.detail, /review\.snapshot\.maxFiles/)
})

test('the two cap failures do not leak a snapshot directory', t => {
  const project = makeProject(t)
  mkdirSync(join(project, 'large'))
  writeFileSync(join(project, 'large', 'payload.bin'), Buffer.alloc(2 * 1024 * 1024, 0x41))
  const tempRoot = makeHolder(t, 'wf-iso-overcap-')
  const before = readdirSync(tempRoot)
  const failed = createReviewSnapshot(project, { maxBytes: 1024 * 1024, tempRoot })
  assert.equal(failed.ok, false)
  assert.deepEqual(readdirSync(tempRoot), before, 'a refused snapshot leaves no temp root behind')
})

test('a fractional maxMb is reported as configured, and the byte limit stays exact', t => {
  const project = makeProject(t)
  const capBytes = 0.5 * 1024 * 1024
  const tiny = createReviewSnapshot(project, { maxBytes: capBytes })
  assert.equal(tiny.ok, true, tiny.reason)
  t.after(() => {
    try {
      rmSync(tiny.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })
  // THE EVIDENCE RECORDS THE VALUE THE USER WROTE. Rounding 0.5 to 1 made the over-cap remedy
  // name a cap nobody configured.
  assert.equal(tiny.caps.maxMb, 0.5)

  mkdirSync(join(project, 'large'))
  writeFileSync(join(project, 'large', 'payload.bin'), Buffer.alloc(600 * 1024, 0x41))
  const over = createReviewSnapshot(project, { maxBytes: capBytes })
  assert.equal(over.ok, false)
  assert.match(over.reason, /over the 0\.5 MB cap/, `the configured cap is printed as written: ${over.reason}`)
  assert.match(over.detail, /review\.snapshot\.maxMb \(currently 0\.5\)/)
})

test('the module itself refuses a .git exclusion, so .git stays content-hashed', t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project, { exclude: ['.git'] })
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })
  assert.deepEqual(snapshot.exclude.patterns, [], 'a direct caller cannot exclude git metadata either')
  assert.ok(snapshot.baseline.has('.git/HEAD'), 'the git history is in the snapshot and therefore hashed')
  assert.equal(typeof snapshot.baseline.get('.git/HEAD').hash, 'string')
})

test('a corrupt pending-cleanup list is reported, not read as "nothing to clean"', async t => {
  const project = makeProject(t)
  const statePath = join(makeHolder(t, 'wf-iso-corrupt-state-'), 'pending.json')
  writeFileSync(statePath, '{ this is not json')
  const { service } = reviewerThat()
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    isolation: { statePath },
    config: { bar: 8 },
  })
  assert.equal(outcome.isolation.sweep.checked, 0, 'an unreadable list reads as an empty one...')
  assert.equal(
    outcome.isolation.pendingCleanupProblems.length > 0,
    true,
    '...and that fact is reported instead of hidden',
  )
  assert.match(outcome.isolation.pendingCleanupProblems[0], /not valid JSON/)
  const text = renderIsolation(outcome.isolation).join('\n')
  assert.match(text, /leftover-snapshot list could not be read/)
  assert.match(text, /NOT being tracked/)
})

// ---------------------------------------------------------------------------
// the snapshot-cleanup janitor
// ---------------------------------------------------------------------------

/**
 * Hand-build a snapshot root in the shape the sweep must recognise.
 *
 * THE MARKER AND CANARY ARE WRITTEN BY THE TEST, not by `createReviewSnapshot`, because the
 * fixture needs a DEAD or a LIVE owner pid — exactly the fact the sweep must judge. Every fixture
 * lives under a temp root the test creates and deletes; no real leftover is touched.
 */
function makeSweepableSnapshot(t, tempRoot, options = {}) {
  const root = options.name === undefined
    ? mkdtempSync(join(tempRoot, SNAPSHOT_ROOT_PREFIX))
    : mkdtempSync(join(tempRoot, options.name))
  const work = join(root, 'work')
  mkdirSync(work, { recursive: true })
  writeFileSync(join(work, 'a.js'), 'export const a = 1\n')
  writeFileSync(join(root, SNAPSHOT_CANARY_NAME), 'canary\n')
  const marker = {
    plugin: 'dsh-workflow',
    kind: 'review-snapshot',
    projectDir: null,
    pid: options.pid === undefined ? 0x7fffff0 : options.pid,
    createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    ...options.marker,
  }
  writeFileSync(join(root, SNAPSHOT_MARKER_NAME), `${JSON.stringify(marker, null, 2)}\n`)
  t.after(() => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })
  return root
}

/**
 * Write a pending list the way an OLDER build did: the entry has NO `releasedAt`.
 *
 * The release record is what lets the sweep trust that the owner finished with the snapshot, so a
 * legacy entry must still pass the old pid test. Writing the file directly is the only way to
 * produce that shape: `registerPendingSnapshotCleanup` always records when the release happened.
 */
function writeLegacyPendingList(statePath, entries) {
  writeFileSync(
    statePath,
    `${JSON.stringify({ plugin: 'dsh-workflow', kind: 'review-cleanup', pending: entries }, null, 2)}\n`,
  )
}

/** A sweep clock advanced past the release grace, so a registered entry is eligible. */
function afterReleaseGrace() {
  return Date.now() + SNAPSHOT_CLEANUP_RELEASE_GRACE_MS + 1000
}

test('the sweep removes a registered orphan snapshot and nothing else', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-state-'), 'pending.json')
  const orphan = makeSweepableSnapshot(t, tempRoot)
  const unregistered = makeSweepableSnapshot(t, tempRoot)

  const registered = registerPendingSnapshotCleanup({ rootDir: orphan, projectDir: null }, { statePath })
  assert.equal(registered.ok, true, registered.reason)
  assert.equal(typeof registered.entry.releasedAt, 'string', 'registration records the release time')
  assert.equal(readPendingSnapshots(statePath).entries.length, 1)

  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.equal(swept.ok, true)
  assert.deepEqual(swept.removed, [orphan], 'the registered orphan is deleted')
  assert.equal(existsSync(orphan), false)
  assert.equal(existsSync(unregistered), true, 'an unregistered dsh-review-* directory is never touched')
  assert.equal(readPendingSnapshots(statePath).entries.length, 0, 'the completed entry leaves the list')
})

test('a registered entry is kept inside the release grace and swept after it, even with the LIVE host pid', t => {
  // THE DEFECT THIS PINS (review finding 1, major). The marker records the HOST's pid, so a sweep
  // that only asked "is the owner alive" could never clear the leftover of the very process that
  // registered it: the 30 s retry would burn its whole window refusing its own entry. Registration
  // is a release record, and after the grace it is the proof of ownership.
  const tempRoot = makeHolder(t, 'wf-iso-janitor-release-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-release-state-'), 'pending.json')
  const live = makeSweepableSnapshot(t, tempRoot, { pid: process.pid })
  registerPendingSnapshotCleanup({ rootDir: live }, { statePath })

  const early = sweepPendingSnapshots({ statePath, tempRoot })
  assert.deepEqual(early.removed, [], 'the grace has not elapsed')
  assert.equal(existsSync(live), true, 'the release grace protects the just-failed cleanup')
  assert.match(early.kept[0].reason, /release grace has not elapsed/)

  const later = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(later.removed, [live], 'after the grace the registered leftover is swept')
  assert.equal(existsSync(live), false)
  assert.equal(readPendingSnapshots(statePath).entries.length, 0)
})

test('a legacy entry (no release record) with a LIVE pid is never deleted', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-live-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-live-state-'), 'pending.json')
  const live = makeSweepableSnapshot(t, tempRoot, { pid: process.pid })
  writeLegacyPendingList(statePath, [
    { rootDir: live, projectDir: null, registeredAt: new Date().toISOString(), reason: null },
  ])

  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(swept.removed, [])
  assert.equal(existsSync(live), true, 'an entry this build did not register gets no release trust')
  assert.match(swept.kept[0].reason, new RegExp(`pid ${process.pid} is still running`))
  assert.equal(readPendingSnapshots(statePath).entries.length, 1, 'it stays pending for a later sweep')
})

test('a legacy entry whose owner is provably dead is swept', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-dead-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-dead-state-'), 'pending.json')
  const dead = makeSweepableSnapshot(t, tempRoot)
  writeLegacyPendingList(statePath, [{ rootDir: dead, projectDir: null, registeredAt: null, reason: null }])

  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(swept.removed, [dead], 'an older leftover is swept once its owner is gone')
  assert.equal(existsSync(dead), false)
})

test('the sweep never deletes by age alone: a legacy entry with no usable pid is kept', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-age-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-age-state-'), 'pending.json')
  // A day old (see makeSweepableSnapshot), no release record, no pid — so "old" is the only thing
  // a bad sweep could act on, and it must not be enough.
  const old = makeSweepableSnapshot(t, tempRoot, { marker: { pid: undefined } })
  writeLegacyPendingList(statePath, [{ rootDir: old, projectDir: null, registeredAt: null, reason: null }])

  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(swept.removed, [])
  assert.equal(existsSync(old), true)
  assert.match(swept.kept[0].reason, /no release record/)
  assert.match(swept.kept[0].reason, /no usable owner pid/)
})

test('a registered entry whose root is held stays pending and is retried, not lost', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-held-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-held-state-'), 'pending.json')
  const held = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: held }, { statePath })

  const first = sweepPendingSnapshots({
    statePath,
    tempRoot,
    now: afterReleaseGrace(),
    rm() {
      throw Object.assign(new Error('EPERM: still held by a test runner'), { code: 'EPERM' })
    },
  })
  assert.deepEqual(first.removed, [], 'the held root was not deleted')
  assert.equal(existsSync(held), true)
  assert.equal(first.kept.length, 1)
  assert.equal(readPendingSnapshots(statePath).entries.length, 1, 'the obligation survives a failed sweep')

  const second = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(second.removed, [held], 'the next sweep finishes what the first could not')
  assert.equal(existsSync(held), false)
  assert.equal(readPendingSnapshots(statePath).entries.length, 0)
})

test('the sweep refuses a root it was not told to look under, and one that is not a snapshot name', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-scope-')
  const otherTemp = makeHolder(t, 'wf-iso-janitor-other-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-scope-state-'), 'pending.json')
  const elsewhere = makeSweepableSnapshot(t, otherTemp)
  const wrongName = makeSweepableSnapshot(t, tempRoot, { name: 'not-a-snapshot-' })
  registerPendingSnapshotCleanup({ rootDir: elsewhere }, { statePath })
  registerPendingSnapshotCleanup({ rootDir: wrongName }, { statePath })

  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(swept.removed, [])
  assert.equal(existsSync(elsewhere), true, 'a root outside the temp root is kept')
  assert.equal(existsSync(wrongName), true, 'a directory without the snapshot prefix is kept')
  assert.equal(swept.kept.length, 2)
})

test('the sweep refuses a root whose marker is not this plugin\u2019s snapshot', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-marker-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-marker-state-'), 'pending.json')
  const notOurs = makeSweepableSnapshot(t, tempRoot, { marker: { plugin: 'someone-else' } })
  registerPendingSnapshotCleanup({ rootDir: notOurs }, { statePath })

  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(swept.removed, [])
  assert.equal(existsSync(notOurs), true)
  assert.match(swept.kept[0].reason, /does not name a dsh-workflow review snapshot/)
})

test('a failed removal is handed to the durable janitor, which can finish it later', async t => {
  const project = makeProject(t)
  const tempRoot = makeHolder(t, 'wf-iso-discard-temp-')
  const snapshot = createReviewSnapshot(project, { tempRoot })
  assert.equal(snapshot.ok, true, snapshot.reason)
  const statePath = join(makeHolder(t, 'wf-iso-discard-state-'), 'pending.json')
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })

  // The seam keeps throwing EPERM; the injected schedule keeps this deterministic and fast.
  // The async wrapper's own retry/attempt behaviour is covered by dedicated cases below.
  const kept = await discardReviewSnapshot(snapshot, {
    statePath,
    retryDelaysMs: [1, 1],
    sleep: async () => {},
    rm() {
      throw Object.assign(new Error('EPERM: still held'), { code: 'EPERM' })
    },
  })
  assert.equal(kept.ok, false)
  assert.equal(kept.kept, true)
  assert.equal(kept.path, snapshot.rootDir, 'the report names the ROOT')
  assert.equal(kept.pending.ok, true, 'the ROOT is recorded durably')

  const pending = readPendingSnapshots(statePath)
  assert.equal(pending.entries.length, 1)
  assert.equal(pending.entries[0].rootDir, snapshot.rootDir)
  assert.equal(typeof pending.entries[0].releasedAt, 'string', 'the entry records when it was released')

  // The snapshot itself is still on disk (the seam deleted nothing); NOW the janitor finishes it.
  // No marker rewrite is needed: registration is a release record, so the LIVE host pid the marker
  // carries is no longer an obstacle after the grace.
  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(swept.removed, [snapshot.rootDir])
  assert.equal(existsSync(snapshot.rootDir), false, 'the janitor completed what the review could not')
})

test('a guard REFUSAL is reported with the root and a command, but is never auto-swept', async t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  const statePath = join(makeHolder(t, 'wf-iso-refusal-state-'), 'pending.json')
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // best effort
    }
  })

  // A canary refusal is a security decision, not a held handle: it must not be registered for
  // automatic deletion, because the sweep cannot improve on "this root is not safe to delete".
  rmSync(join(snapshot.rootDir, SNAPSHOT_CANARY_NAME), { force: true })
  const refused = await discardReviewSnapshot(snapshot, { statePath })
  assert.equal(refused.kept, true)
  assert.equal(refused.path, snapshot.rootDir)
  assert.equal(refused.janitor, undefined, 'a guard refusal is not janitor-eligible')
  assert.equal(existsSync(snapshot.rootDir), true)
  assert.equal(readPendingSnapshots(statePath).entries.length, 0, 'the refusal is not queued for deletion')
  assert.match(refused.remedy, /Remove-Item -LiteralPath/)
})

test('a contamination keep is evidence: it is never registered for the sweep', async t => {
  const project = makeProject(t)
  const statePath = join(makeHolder(t, 'wf-iso-contam-state-'), 'pending.json')
  const { service } = reviewerThat(() => {
    writeFileSync(join(project, 'REVIEWER-NOTES.md'), 'scratch\n')
  })
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    isolation: { statePath },
    config: { bar: 8 },
  })
  assert.equal(outcome.status, 'contaminated')
  assert.equal(outcome.isolation.cleanup.kept, true)
  assert.equal(readPendingSnapshots(statePath).entries.length, 0, 'the only remaining copy is never queued')
  assert.equal(existsSync(outcome.isolation.cleanup.path), true)
})

test('the in-process retry is bounded and stops as soon as the list is empty', async t => {
  t.after(() => stopCleanupRetry())
  const tempRoot = makeHolder(t, 'wf-iso-retry-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-retry-state-'), 'pending.json')
  const orphan = makeSweepableSnapshot(t, tempRoot)
  // A REAL clock and no grace: this case is about the retry's control flow, not the grace (which
  // has its own case above). The registration is still what makes the entry eligible.
  registerPendingSnapshotCleanup({ rootDir: orphan }, { statePath })

  const timers = []
  const controller = ensureCleanupRetry({
    statePath,
    tempRoot,
    intervalMs: 30,
    windowMs: 120,
    releaseGraceMs: 0,
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, unref() {} }
      timers.push(handle)
      return handle
    },
    clearTimeout: handle => {
      handle.cleared = true
    },
    now: () => Date.now(),
  })
  assert.equal(controller.started, true)
  assert.equal(SNAPSHOT_CLEANUP_RETRY.intervalMs, 30_000, 'the shipped interval is the one documented')
  assert.equal(SNAPSHOT_CLEANUP_RETRY.windowMs, 10 * 60_000)
  assert.equal(SNAPSHOT_CLEANUP_RELEASE_GRACE_MS, 15_000, 'the shipped release grace is bounded and short')
  assert.equal(timers.length, 1)

  await timers[0].fn()
  assert.equal(controller.attempts, 1)
  assert.equal(existsSync(orphan), false, 'the retry swept the orphan it registered')
  assert.equal(controller.stopped, true, 'an empty list stops the retry')
  assert.equal(timers.length, 1, 'no further timer is scheduled')
})

test('the in-process retry gives up at the window instead of running forever', async t => {
  t.after(() => stopCleanupRetry())
  const tempRoot = makeHolder(t, 'wf-iso-retry-window-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-retry-window-state-'), 'pending.json')
  // A LEGACY entry whose owner is alive: every sweep keeps it, so only the window can stop the
  // retry. (A registered entry would be swept after its grace, which is a different case.)
  const held = makeSweepableSnapshot(t, tempRoot, { pid: process.pid })
  writeLegacyPendingList(statePath, [{ rootDir: held, projectDir: null, registeredAt: null, reason: null }])

  const timers = []
  let now = 0
  const controller = ensureCleanupRetry({
    statePath,
    tempRoot,
    intervalMs: 30,
    windowMs: 120,
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, unref() {} }
      timers.push(handle)
      return handle
    },
    clearTimeout: () => {},
    now: () => now,
  })
  assert.equal(controller.started, true)
  assert.equal(ensureCleanupRetry({ statePath }).started, false, 'a second retry is never stacked')

  await timers[0].fn()
  assert.equal(controller.attempts, 1)
  assert.equal(controller.stopped, false, 'inside the window it keeps trying')
  assert.equal(timers.length, 2)
  now = 121
  await timers[1].fn()
  assert.equal(controller.attempts, 2)
  assert.equal(controller.stopped, true, 'the window is a hard bound')
  assert.equal(existsSync(held), true)
})

test('the durable list path defaults under the OS temp directory and is injectable', () => {
  assert.equal(dirname(defaultCleanupStatePath()), tmpdir())
  const injected = join(tmpdir(), 'a-test-owned-cleanup-state.json')
  assert.equal(readPendingSnapshots(injected).entries.length, 0, 'a missing list reads as empty, not as an error')
})

// ---------------------------------------------------------------------------
// P3 HARDENING: a keep must be diagnosable, the cap display must be exact
// ---------------------------------------------------------------------------

test('a guard-kept sweep records its reason durably, and a later read still shows it', t => {
  // THE ANOMALY THIS PINS. A pending snapshot was kept while the root was deletable by hand, and
  // the keep reason only reached the mount log — which the next session never sees. A sweep that
  // keeps everything now REWRITES the kept entry, so the second occurrence can be diagnosed from
  // the durable list alone.
  const tempRoot = makeHolder(t, 'wf-iso-janitor-reason-')
  const otherTemp = makeHolder(t, 'wf-iso-janitor-reason-other-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-reason-state-'), 'pending.json')
  const elsewhere = makeSweepableSnapshot(t, otherTemp)
  registerPendingSnapshotCleanup({ rootDir: elsewhere }, { statePath })

  const first = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(first.removed, [], 'the out-of-scope root is kept')
  assert.equal(existsSync(elsewhere), true)
  assert.equal(readPendingSnapshots(statePath).entries.length, 1, 'a keep does not drop the entry')

  const afterFirst = readPendingSnapshots(statePath).entries[0]
  assert.equal(afterFirst.attempts, 1, 'the first kept sweep is counted')
  assert.equal(typeof afterFirst.lastAttemptAt, 'string', 'the attempt time is recorded')
  assert.match(afterFirst.lastReason, /not under the OS temp directory/)
  assert.doesNotMatch(afterFirst.lastReason, /[\r\n]/, 'the recorded reason is one line')

  const second = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() + 1000 })
  assert.equal(second.kept.length, 1)
  const afterSecond = readPendingSnapshots(statePath).entries[0]
  assert.equal(afterSecond.attempts, 2, 'every kept sweep increments the durable count')
  assert.match(afterSecond.lastReason, /not under the OS temp directory/)
})

test('a hand-edited keep record is flattened, bounded and not trusted raw', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-flatten-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-flatten-state-'), 'pending.json')
  const root = makeSweepableSnapshot(t, tempRoot)
  writeLegacyPendingList(statePath, [
    {
      rootDir: root,
      projectDir: null,
      registeredAt: null,
      reason: null,
      attempts: -4,
      lastAttemptAt: 'not-a-date',
      lastReason: 'first line\r\nsecond line\u2028third line',
    },
  ])
  const entry = readPendingSnapshots(statePath).entries[0]
  assert.equal(entry.attempts, 0, 'a negative count is not trusted')
  assert.equal(entry.lastAttemptAt, null, 'an unparseable time is not trusted')
  assert.equal(entry.lastReason, 'first line second line third line', 'newlines are flattened')
  assert.ok(entry.lastReason.length <= 300, 'the recorded reason is bounded')
})

test('the recorded attempt count is capped so the durable list cannot grow without bound', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-cap-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-cap-state-'), 'pending.json')
  const held = makeSweepableSnapshot(t, tempRoot, { pid: process.pid })
  writeLegacyPendingList(statePath, [
    {
      rootDir: held,
      projectDir: null,
      registeredAt: null,
      reason: null,
      attempts: CLEANUP_ATTEMPT_CAP,
      lastAttemptAt: null,
      lastReason: null,
    },
  ])
  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.equal(swept.kept.length, 1)
  assert.equal(
    readPendingSnapshots(statePath).entries[0].attempts,
    CLEANUP_ATTEMPT_CAP,
    'the counter saturates instead of growing forever',
  )
})

test('the status view reads the pending list without deleting anything', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-view-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-view-state-'), 'pending.json')
  const root = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: root }, { statePath })
  sweepPendingSnapshots({
    statePath,
    tempRoot: makeHolder(t, 'wf-iso-janitor-view-other-'),
    now: afterReleaseGrace(),
  })

  const view = pendingSnapshotLeftovers({ statePath })
  assert.equal(view.count, 1)
  assert.equal(view.entries[0].rootDir, root)
  assert.match(view.entries[0].lastReason, /not under the OS temp directory/)
  assert.equal(existsSync(root), true, 'the read-only view never deletes the snapshot')
  assert.equal(existsSync(statePath), true, 'the read-only view never rewrites the list')
  assert.equal(
    readPendingSnapshots(statePath).entries[0].attempts,
    1,
    'the read-only view does not record an attempt — it is not a sweep',
  )
})

test('the status view bounds the entries it reports and says it truncated', t => {
  const statePath = join(makeHolder(t, 'wf-iso-janitor-bounded-state-'), 'pending.json')
  const pending = []
  for (let index = 0; index < 5; index += 1) {
    pending.push({
      rootDir: join(tmpdir(), `dsh-review-bounded-fixture-${process.pid}-${index}`),
      projectDir: null,
      registeredAt: null,
      reason: null,
      attempts: index,
      lastAttemptAt: null,
      lastReason: `kept ${index}`,
    })
  }
  writeLegacyPendingList(statePath, pending)
  const view = pendingSnapshotLeftovers({ statePath, limit: 2 })
  assert.equal(view.count, 5)
  assert.equal(view.entries.length, 2)
  assert.equal(view.truncated, true)
})

test('a pending root removed by hand leaves the list on the next sweep', t => {
  const tempRoot = makeHolder(t, 'wf-iso-janitor-hand-')
  const statePath = join(makeHolder(t, 'wf-iso-janitor-hand-state-'), 'pending.json')
  const root = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: root }, { statePath })
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })

  const swept = sweepPendingSnapshots({ statePath, tempRoot, now: afterReleaseGrace() })
  assert.deepEqual(swept.gone, [root], 'a missing root is reported as gone, not kept forever')
  assert.equal(readPendingSnapshots(statePath).entries.length, 0, 'the entry leaves the list')
})

test('a corrupt pending list is reported by the sweep and by the status view', t => {
  const statePath = join(makeHolder(t, 'wf-iso-janitor-corrupt-'), 'pending.json')
  writeFileSync(statePath, '{ not json')
  const swept = sweepPendingSnapshots({
    statePath,
    tempRoot: makeHolder(t, 'wf-iso-janitor-corrupt-temp-'),
    now: Date.now(),
  })
  assert.equal(swept.checked, 0)
  assert.match(swept.problems.join(' '), /not valid JSON/)

  const view = pendingSnapshotLeftovers({ statePath })
  assert.equal(view.count, 0)
  assert.match(view.problems.join(' '), /not valid JSON/)
  assert.equal(existsSync(statePath), true, 'the corrupt file is not rewritten or deleted')
})

test('a sweep with no pending list never grows a state file', t => {
  const dir = makeHolder(t, 'wf-iso-janitor-nostate-')
  const statePath = join(dir, 'pending.json')
  const swept = sweepPendingSnapshots({ statePath, tempRoot: dir, now: Date.now() })
  assert.deepEqual(swept.kept, [])
  assert.equal(existsSync(statePath), false, 'no failed delete means no durable state file')
})

test('the in-process retry has a hard attempt ceiling even when the clock never advances', async t => {
  t.after(() => stopCleanupRetry())
  const tempRoot = makeHolder(t, 'wf-iso-retry-ceiling-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-retry-ceiling-state-'), 'pending.json')
  const held = makeSweepableSnapshot(t, tempRoot, { pid: process.pid })
  writeLegacyPendingList(statePath, [{ rootDir: held, projectDir: null, registeredAt: null, reason: null }])

  const timers = []
  const controller = ensureCleanupRetry({
    statePath,
    tempRoot,
    intervalMs: 10,
    windowMs: 40,
    setTimeout: fn => {
      const handle = { fn, unref() {} }
      timers.push(handle)
      return handle
    },
    clearTimeout: () => {},
    // A FROZEN CLOCK: the wall-clock window alone would never stop this retry.
    now: () => 0,
  })
  assert.equal(controller.started, true)
  assert.equal(controller.maxAttempts, 5)

  let fired = 0
  while (!controller.stopped && fired < 20) {
    assert.ok(timers[fired], 'a timer exists while the retry runs')
    await timers[fired].fn()
    fired += 1
  }
  assert.equal(controller.stopped, true, 'the hard ceiling stops a frozen clock')
  assert.equal(controller.attempts, 5, 'attempts are bounded by the ceiling')
  assert.equal(timers.length, 5, 'no timer is scheduled after the ceiling')
})

test('formatMegabytes keeps three significant digits and trims trailing zeros', () => {
  const mb = value => value * 1024 * 1024
  assert.equal(formatMegabytes(mb(0.5)), '0.5')
  assert.equal(formatMegabytes(mb(0.25)), '0.25')
  assert.equal(formatMegabytes(mb(0.04)), '0.04')
  assert.equal(formatMegabytes(mb(512)), '512')
  // WHOLE CAPS ARE EXACT AT ANY MAGNITUDE: three significant digits alone would print a
  // configured 1024 MB as "1020" — the same lie as 0.25 -> "0.3".
  assert.equal(formatMegabytes(mb(1024)), '1024')
  assert.equal(formatMegabytes(mb(2048)), '2048')
  assert.equal(formatMegabytes(0), '0')
  assert.equal(formatMegabytes(mb(1.234)), '1.23')
  assert.equal(formatMegabytes(Number.NaN), '?')
})

test('a fractional cap keeps its exact byte limit while caps.maxMb is the configured value', t => {
  const project = makeProject(t)
  // Larger than 0.04 MB (41,943 bytes) and smaller than 0.25 MB (262,144 bytes).
  writeFileSync(join(project, 'src', 'fifty.bin'), Buffer.alloc(50 * 1024, 7))
  const roots = []
  t.after(() => {
    for (const root of roots) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // best effort
      }
    }
  })

  const tiny = createReviewSnapshot(project, { maxBytes: 0.04 * 1024 * 1024 })
  assert.equal(tiny.ok, false)
  assert.match(tiny.reason, /over the 0\.04 MB cap/, 'the refusal names the 0.04 MB cap the user wrote')

  const half = createReviewSnapshot(project, { maxBytes: 0.5 * 1024 * 1024 })
  assert.equal(half.ok, true, half.reason)
  if (half.ok) {
    roots.push(half.rootDir)
    assert.equal(half.caps.maxMb, 0.5, 'the evidence records the configured value, not a rounded one')
  }

  const quarter = createReviewSnapshot(project, { maxBytes: 0.25 * 1024 * 1024 })
  assert.equal(quarter.ok, true, quarter.reason)
  if (quarter.ok) {
    roots.push(quarter.rootDir)
    assert.equal(quarter.caps.maxMb, 0.25)
  }
})

// ---------------------------------------------------------------------------
// 0.5.3: the OUTER retry (real waits independent of fs.rmSync maxRetries)
// ---------------------------------------------------------------------------

test('the outer retry waits between attempts and succeeds once the busy copy is released', async t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  const statePath = join(makeHolder(t, 'wf-iso-outer-retry-state-'), 'pending.json')
  const events = []
  let workAttempts = 0
  const result = await removeReviewSnapshotAsync(snapshot, {
    retryDelaysMs: [10, 20, 40],
    sleep: async ms => {
      events.push(`wait:${ms}`)
    },
    rm: async (path, options) => {
      if (path === snapshot.workDir) {
        workAttempts += 1
        events.push(`rm-work:${workAttempts}`)
        if (workAttempts <= 2) {
          throw Object.assign(new Error('EPERM: a child cwd is inside the copy'), {
            code: 'EPERM',
            path: join(snapshot.workDir, 'src'),
          })
        }
      } else {
        events.push('rm-root')
      }
      return rmAsync(path, options)
    },
  })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.removed, true)
  assert.equal(result.attempts, 3, 'initial attempt + one retry per wait spent')
  // EXACT SCHEDULE, AND A WAIT BETWEEN EVERY PAIR OF ATTEMPTS (no tight loop): two failures, two
  // waits [10, 20]; the third attempt succeeds so the 40 ms slot is never spent.
  assert.deepEqual(events, ['rm-work:1', 'wait:10', 'rm-work:2', 'wait:20', 'rm-work:3', 'rm-root'])
  assert.equal(existsSync(snapshot.rootDir), false)
  assert.equal(existsSync(statePath), false, 'a successful retry never registers a pending entry')
})

test('exhausted outer retries register the pending root and its reason carries the first failing path', async t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  const statePath = join(makeHolder(t, 'wf-iso-outer-exhaust-state-'), 'pending.json')
  const lockedPath = join(snapshot.workDir, 'src', 'a.js')
  const waits = []
  let calls = 0
  const kept = await discardReviewSnapshot(snapshot, {
    statePath,
    retryDelaysMs: [10, 20, 30],
    sleep: async ms => {
      waits.push(ms)
    },
    rm: async () => {
      calls += 1
      throw Object.assign(new Error('EPERM: busy directory'), { code: 'EPERM', path: lockedPath })
    },
  })
  assert.equal(kept.ok, false)
  assert.equal(kept.kept, true)
  assert.equal(kept.janitor, true)
  assert.equal(kept.attempts, 4, 'one initial attempt + three waits = four attempts')
  assert.deepEqual(waits, [10, 20, 30], 'each retry waits exactly its schedule slot')
  assert.equal(calls, 4, 'no attempt without a wait in between')
  assert.equal(existsSync(snapshot.rootDir), true, 'the root is kept for the janitor')
  assert.equal(kept.failingPath, lockedPath)
  assert.match(kept.reason, /EPERM/)
  assert.ok(kept.reason.includes(lockedPath), 'the first failing path is in the reason')

  const entries = readPendingSnapshots(statePath).entries
  assert.equal(entries.length, 1)
  assert.equal(entries[0].rootDir, snapshot.rootDir)
  assert.equal(entries[0].attempts, 0, 'registration itself is not a counted sweep attempt')
  assert.ok(entries[0].reason.includes(lockedPath))
  assert.ok(entries[0].reason.length <= 300)
  assert.doesNotMatch(entries[0].reason, /[\r\n]/)
  const view = pendingSnapshotLeftovers({ statePath })
  assert.ok(view.entries[0].lastReason.includes(lockedPath), 'status shows the path before the first sweep')

  // A LATER SWEEP THAT KEEPS IT (its own reason is only the release grace or another EPERM) MUST
  // STILL CARRY WHAT BLOCKED DELETION: the path must not be overwritten by a generic keep reason.
  const swept = await sweepPendingSnapshotsAsync({
    statePath,
    now: afterReleaseGrace(),
    rm: async () => {
      throw Object.assign(new Error('EPERM busy'), { code: 'EPERM', path: lockedPath })
    },
    retryDelaysMs: [1],
    sleep: async () => {},
  })
  assert.equal(swept.removed.length, 0)
  assert.equal(swept.kept.length, 1)
  assert.ok(swept.kept[0].reason.includes(lockedPath))
  const afterSweep = readPendingSnapshots(statePath).entries[0]
  assert.equal(afterSweep.attempts, 1)
  assert.ok(afterSweep.lastReason.includes(lockedPath), 'the durable lastReason keeps the failing path')
  assert.equal(pendingSnapshotLeftovers({ statePath }).entries[0].lastReason, afterSweep.lastReason)
})

test('a failing path is reported one line and bounded, and a missing path is reported honestly', async t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  const noPath = await removeReviewSnapshotAsync(snapshot, {
    rm: async () => {
      throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' })
    },
    retryDelaysMs: [],
  })
  assert.equal(noPath.ok, false)
  assert.equal(noPath.attempts, 1, 'an empty schedule means one attempt and no waits')
  assert.equal(noPath.failingPath, null)
  assert.match(noPath.reason, /EPERM \(the error reported no path\)/)
  assert.doesNotMatch(noPath.reason, /undefined/)

  // A hostile/garbage path: newlines, NUL and 2000 chars must neither forge a line nor grow the
  // durable record. `dest` is used when an error names its destination there instead of `path`.
  const dirty = `C:/tmp/dsh-review-x/work/${'a'.repeat(2000)}\n\u0000forged=line\r\n`
  const dirtyResult = await removeReviewSnapshotAsync(snapshot, {
    rm: async () => {
      throw Object.assign(new Error('EBUSY: busy'), { code: 'EBUSY', dest: dirty })
    },
    retryDelaysMs: [1],
    sleep: async () => {},
  })
  assert.equal(dirtyResult.ok, false)
  assert.equal(dirtyResult.attempts, 2, 'EBUSY is transient and spent the one retry')
  assert.equal(dirtyResult.transient, true)
  assert.ok(dirtyResult.reason.length <= 300, 'the reason is bounded')
  assert.doesNotMatch(dirtyResult.reason, /[\r\n\u0000]/, 'no line separators or control characters survive')
  assert.match(dirtyResult.reason, /EBUSY at C:\/tmp\/dsh-review-x\/work\/a+/)

  const destOnly = await removeReviewSnapshotAsync(snapshot, {
    rm: async () => {
      throw Object.assign(new Error('ENOTEMPTY: busy'), {
        code: 'ENOTEMPTY',
        path: join(snapshot.rootDir, 'work-file'),
        dest: join(snapshot.rootDir, 'dest-file'),
      })
    },
    retryDelaysMs: [],
  })
  assert.equal(destOnly.failingPath, join(snapshot.rootDir, 'work-file'), 'path wins over dest when both exist')
  assert.match(destOnly.reason, /ENOTEMPTY at /)
})

test('an abort during a retry wait stops without another attempt', async t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  const controller = new AbortController()
  const waits = []
  let calls = 0
  // The sleep itself aborts the caller — the abort happens DURING the wait, and the test never
  // waits for a wait that a mutant of the retry logic would not enter (which would hang).
  const pending = removeReviewSnapshotAsync(snapshot, {
    rm: async () => {
      calls += 1
      throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM', path: snapshot.workDir })
    },
    retryDelaysMs: [50, 60, 70],
    sleep: ms => {
      waits.push(ms)
      controller.abort()
      return new Promise(() => {})
    },
    signal: controller.signal,
  })
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.kept, true)
  assert.equal(result.canceled, true)
  assert.equal(result.attempts, 1, 'aborting the wait does not start another attempt')
  assert.equal(calls, 1)
  assert.deepEqual(waits, [50], 'no later wait is scheduled')
})

test('guard refusals and non-transient fs errors are never retried', async t => {
  const project = makeProject(t)
  const withLink = createReviewSnapshot(project)
  const planted = join(withLink.workDir, 'planted-link')
  symlinkSync(project, planted, 'junction')
  t.after(() => {
    try {
      rmdirSync(planted)
    } catch {
      // already gone
    }
    try {
      rmSync(withLink.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  let linkCalls = 0
  const linkWaits = []
  const refusedLink = await removeReviewSnapshotAsync(withLink, {
    rm: async () => {
      linkCalls += 1
    },
    retryDelaysMs: [5, 5, 5],
    sleep: async ms => {
      linkWaits.push(ms)
    },
  })
  assert.equal(refusedLink.ok, false)
  assert.equal(refusedLink.janitor, undefined, 'a guard refusal is never janitor-eligible')
  assert.equal(refusedLink.attempts, 1)
  assert.equal(linkCalls, 0, 'the refusal happens before any delete')
  assert.deepEqual(linkWaits, [], 'a guard refusal spends no wait')
  assert.match(refusedLink.reason, /link/)

  const noCanary = createReviewSnapshot(project)
  rmSync(join(noCanary.rootDir, SNAPSHOT_CANARY_NAME), { force: true })
  t.after(() => {
    try {
      rmSync(noCanary.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  let canaryCalls = 0
  const canaryWaits = []
  const refusedCanary = await removeReviewSnapshotAsync(noCanary, {
    rm: async () => {
      canaryCalls += 1
    },
    retryDelaysMs: [5, 5],
    sleep: async ms => {
      canaryWaits.push(ms)
    },
  })
  assert.equal(refusedCanary.ok, false)
  assert.equal(refusedCanary.janitor, undefined)
  assert.equal(canaryCalls, 0)
  assert.deepEqual(canaryWaits, [])
  assert.match(refusedCanary.reason, /canary/)

  // EACCES is a real permission refusal, not a busy directory: not retried by the outer schedule.
  // It is still kept for the janitor (a later sweep may try again), like any other failed delete.
  const denied = createReviewSnapshot(project)
  t.after(() => {
    try {
      rmSync(denied.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  let deniedCalls = 0
  const deniedWaits = []
  const deniedResult = await removeReviewSnapshotAsync(denied, {
    rm: async () => {
      deniedCalls += 1
      throw Object.assign(new Error('EACCES'), { code: 'EACCES', path: denied.workDir })
    },
    retryDelaysMs: [5, 5],
    sleep: async ms => {
      deniedWaits.push(ms)
    },
  })
  assert.equal(deniedResult.ok, false)
  assert.equal(deniedResult.kept, true)
  assert.equal(deniedResult.janitor, true)
  assert.equal(deniedResult.transient, false)
  assert.equal(deniedCalls, 1)
  assert.deepEqual(deniedWaits, [])
})

test('every retry re-runs the guards: a link planted during the wait blocks the next delete', async t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  const planted = join(snapshot.workDir, 'planted-during-wait')
  t.after(() => {
    try {
      rmdirSync(planted)
    } catch {
      // already gone
    }
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  let calls = 0
  let plantedOnce = false
  const waits = []
  const result = await removeReviewSnapshotAsync(snapshot, {
    retryDelaysMs: [5, 5, 5],
    sleep: async ms => {
      waits.push(ms)
      if (!plantedOnce) {
        plantedOnce = true
        symlinkSync(project, planted, 'junction')
      }
    },
    rm: async () => {
      calls += 1
      throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM', path: snapshot.workDir })
    },
  })
  assert.equal(calls, 1, 'the second attempt refuses before calling rm again')
  assert.deepEqual(waits, [5], 'no further waits after the guard refuses')
  assert.equal(result.ok, false)
  assert.equal(result.janitor, undefined, 'a guard refusal on a retry is not registered')
  assert.equal(result.attempts, 2, 'the refused re-check is still an attempt')
  assert.match(result.reason, /link/)
  assert.equal(existsSync(join(project, 'src', 'a.js')), true, 'the project is untouched')
  assert.equal(existsSync(snapshot.workDir), true, 'the copy is left in place for inspection')
})

test('a root delete held after the copy is gone is retried, and its failing path is reported', async t => {
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  let rootAttempts = 0
  const waits = []
  const result = await removeReviewSnapshotAsync(snapshot, {
    retryDelaysMs: [7, 9],
    sleep: async ms => {
      waits.push(ms)
    },
    rm: async (path, options) => {
      if (path === snapshot.rootDir) {
        rootAttempts += 1
        if (rootAttempts === 1) {
          throw Object.assign(new Error('EBUSY: root held'), { code: 'EBUSY', path: snapshot.rootDir })
        }
      }
      return rmAsync(path, options)
    },
  })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.attempts, 2, 'the root failure was retried after the wait')
  assert.deepEqual(waits, [7])
  assert.equal(existsSync(snapshot.rootDir), false)

  const second = createReviewSnapshot(project)
  t.after(() => {
    try {
      rmSync(second.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  const failed = await removeReviewSnapshotAsync(second, {
    retryDelaysMs: [3],
    sleep: async () => {},
    rm: async (path, options) => {
      if (path === second.rootDir) {
        throw Object.assign(new Error('EPERM: root busy'), { code: 'EPERM', path: second.rootDir })
      }
      return rmAsync(path, options)
    },
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.kept, true)
  assert.equal(failed.janitor, true)
  assert.equal(failed.attempts, 2)
  assert.match(failed.reason, /snapshot root could not be removed/)
  assert.ok(failed.reason.includes(second.rootDir))
})

test('REAL Windows regression: a child whose cwd is inside the copy makes cleanup wait, then succeed', async t => {
  if (process.platform !== 'win32') {
    t.skip('the cwd-occupancy EPERM is a Windows property of the directory remove')
    return
  }
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  // The helper writes a ready marker from INSIDE the disposable copy, then lives 1.5 s with its
  // CURRENT WORKING DIRECTORY still inside it and exits by itself (never killed, no pipe: stdio
  // is 'ignore' so the sandbox allows it). Waiting for the marker removes the startup race: the
  // cleanup is guaranteed to start while the helper is alive with its cwd inside the copy.
  const inside = join(snapshot.workDir, 'src')
  const readyPath = join(inside, 'wf-helper-ready.txt')
  const helper = spawn(
    process.execPath,
    [
      '-e',
      "require('node:fs').writeFileSync('wf-helper-ready.txt', 'ready'); setTimeout(() => process.exit(0), 1500)",
    ],
    {
      cwd: inside,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  )
  helper.unref()
  t.after(() => {
    // Only our own helper, and only if it has not exited on its own yet.
    try {
      if (helper.exitCode === null && helper.signalCode === null) helper.kill()
    } catch {
      // already gone
    }
  })
  const readyDeadline = Date.now() + 5_000
  while (!existsSync(readyPath) && Date.now() < readyDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(readyPath), true, 'the helper is alive with its cwd inside the copy')
  const startedAt = Date.now()
  // Delays 250/500/1000/2000/4000 ms: the 1.5 s helper leaves during the third wait, so no exact
  // attempt count is assumed — only that a bounded retry succeeded, with no user action.
  const result = await removeReviewSnapshotAsync(snapshot, {
    retryDelaysMs: [250, 500, 1000, 2000, 4000],
  })
  assert.equal(result.ok, true, `the retry must reclaim the copy: ${result.reason ?? ''}`)
  assert.equal(result.removed, true)
  assert.ok(result.attempts >= 2, 'the first attempt really failed while the helper held the cwd')
  assert.ok(result.attempts <= 6, 'the shipped bounded attempt ceiling')
  assert.equal(existsSync(snapshot.rootDir), false, 'the snapshot root is gone after the helper exits')
  assert.ok(Date.now() - startedAt >= 1_000, 'the outer retry really waited for the child instead of tight-looping')
})

// ---------------------------------------------------------------------------
// 0.5.3: async sweep, single-flight lock, background controller, deferred mount
// ---------------------------------------------------------------------------

test('async sweeps run one item at a time under the single-flight lock', async t => {
  const tempRoot = makeHolder(t, 'wf-iso-async-sweep-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-async-sweep-state-'), 'pending.json')
  const a = makeSweepableSnapshot(t, tempRoot)
  const b = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: a }, { statePath })
  registerPendingSnapshotCleanup({ rootDir: b }, { statePath })
  let active = 0
  let maxActive = 0
  let rmCalls = 0
  const slowRm = async (path, options) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    rmCalls += 1
    try {
      await new Promise(resolve => setTimeout(resolve, 15))
      return await rmAsync(path, options)
    } finally {
      active -= 1
    }
  }
  const now = afterReleaseGrace()
  const [first, second] = await Promise.all([
    sweepPendingSnapshotsAsync({ statePath, tempRoot, now, rm: slowRm }),
    sweepPendingSnapshotsAsync({ statePath, tempRoot, now, rm: slowRm }),
  ])
  assert.equal(maxActive, 1, 'never two deletions at once, within a sweep or across overlapping sweeps')
  assert.equal(first.removed.length + second.removed.length, 2)
  assert.equal(first.checked + second.checked, 2, 'the second sweep sees the list the first left')
  assert.equal(rmCalls, 4, 'each root is removed through the work delete and the root delete, exactly once')
  assert.equal(existsSync(a), false)
  assert.equal(existsSync(b), false)
  assert.equal(readPendingSnapshots(statePath).entries.length, 0)
})

test('a review registration during a sweep is not lost under the sweep write', async t => {
  const tempRoot = makeHolder(t, 'wf-iso-lost-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-lost-state-'), 'pending.json')
  const old = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: old }, { statePath })
  const project = makeProject(t)
  const fresh = createReviewSnapshot(project, { tempRoot })
  assert.equal(fresh.ok, true, fresh.reason)
  t.after(() => {
    try {
      rmSync(fresh.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })

  let releaseSweep
  let sweepInside
  const sweepEntered = new Promise(resolve => {
    sweepInside = resolve
  })
  const sweep = sweepPendingSnapshotsAsync({
    statePath,
    tempRoot,
    now: afterReleaseGrace(),
    rm: async (path, options) => {
      if (path === old) {
        sweepInside()
        await new Promise(resolve => {
          releaseSweep = resolve
        })
      }
      return rmAsync(path, options)
    },
  })
  await sweepEntered
  // While the sweep holds the lock and awaits its delete, a review's cleanup exhausts its retries
  // and registers the fresh root. Registration waits for the lock, so the sweep cannot write a
  // stale list over it.
  const discarding = discardReviewSnapshot(fresh, {
    statePath,
    tempRoot,
    rm: async () => {
      throw Object.assign(new Error('EPERM busy'), { code: 'EPERM', path: fresh.workDir })
    },
    retryDelaysMs: [1],
    sleep: async () => {},
  })
  // Let the discard finish its removal and queue its registration behind the lock, then release.
  await new Promise(resolve => setTimeout(resolve, 30))
  releaseSweep()
  const [swept, discarded] = await Promise.all([sweep, discarding])
  assert.equal(swept.removed.length, 1)
  assert.equal(discarded.kept, true)
  assert.equal(discarded.pending.ok, true)
  const remaining = readPendingSnapshots(statePath).entries
  assert.equal(remaining.length, 1, 'the new registration survives the older sweep write')
  assert.equal(remaining[0].rootDir, fresh.rootDir)
})

test('an aborted async sweep leaves the pending entry untouched for the next run', async t => {
  const tempRoot = makeHolder(t, 'wf-iso-abort-sweep-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-abort-sweep-state-'), 'pending.json')
  const held = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: held }, { statePath })
  const before = readFileSync(statePath, 'utf8')

  const preAborted = new AbortController()
  preAborted.abort()
  let preCalls = 0
  const skipped = await sweepPendingSnapshotsAsync({
    statePath,
    tempRoot,
    now: afterReleaseGrace(),
    signal: preAborted.signal,
    rm: async () => {
      preCalls += 1
    },
  })
  assert.equal(skipped.aborted, true)
  assert.equal(preCalls, 0, 'an already-aborted sweep touches nothing')
  assert.deepEqual(skipped.removed, [])
  assert.equal(readFileSync(statePath, 'utf8'), before, 'the durable list is not rewritten')

  const controller = new AbortController()
  const waits = []
  let rmCalls = 0
  const sweeping = sweepPendingSnapshotsAsync({
    statePath,
    tempRoot,
    now: afterReleaseGrace(),
    retryDelaysMs: [50, 10, 10],
    sleep: ms => {
      waits.push(ms)
      controller.abort()
      return new Promise(() => {})
    },
    rm: async () => {
      rmCalls += 1
      throw Object.assign(new Error('EPERM busy'), { code: 'EPERM', path: held })
    },
    signal: controller.signal,
  })
  const result = await sweeping
  assert.equal(result.aborted, true)
  assert.deepEqual(result.removed, [])
  assert.equal(rmCalls, 1, 'aborting the wait stops before another attempt')
  assert.deepEqual(waits, [50])
  assert.equal(existsSync(held), true)
  assert.equal(readFileSync(statePath, 'utf8'), before, 'the entry is left exactly as it was')
})

test('an async sweep with nothing pending never creates the state file', async t => {
  const dir = makeHolder(t, 'wf-iso-async-nostate-')
  const statePath = join(dir, 'pending.json')
  const swept = await sweepPendingSnapshotsAsync({ statePath, tempRoot: dir, now: Date.now() })
  assert.deepEqual(swept.kept, [])
  assert.equal(swept.checked, 0)
  assert.equal(existsSync(statePath), false, 'no failed delete means no durable state file')
})

test('the async sweep stops between items when the controller window has expired', async t => {
  const tempRoot = makeHolder(t, 'wf-iso-window-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-window-state-'), 'pending.json')
  const first = makeSweepableSnapshot(t, tempRoot)
  const second = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: first }, { statePath })
  registerPendingSnapshotCleanup({ rootDir: second }, { statePath })
  let rmCalls = 0
  const swept = await sweepPendingSnapshotsAsync({
    statePath,
    tempRoot,
    now: afterReleaseGrace(),
    rm: async (path, options) => {
      rmCalls += 1
      return rmAsync(path, options)
    },
    // The window expires while the FIRST root is being removed (two rm calls: work + root).
    shouldStop: () => rmCalls >= 2,
  })
  assert.equal(swept.aborted, true)
  assert.deepEqual(swept.removed, [first])
  assert.equal(swept.kept.length, 1)
  assert.match(swept.kept[0].reason, /cleanup window ended/)
  assert.equal(existsSync(first), false)
  assert.equal(existsSync(second), true, 'the unattempted root is untouched')
  const remaining = readPendingSnapshots(statePath).entries
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].rootDir, second)
  assert.equal(remaining[0].attempts, 0, 'no attempt is spent on an entry the window skipped')
})

test('the startup scheduler defers the first sweep with an unref timer and cancels it on stop', async t => {
  t.after(() => stopCleanupRetry())
  const tempRoot = makeHolder(t, 'wf-iso-startup-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-startup-state-'), 'pending.json')
  const orphan = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: orphan }, { statePath })
  const timers = []
  const controller = scheduleStartupSnapshotCleanup({
    statePath,
    tempRoot,
    releaseGraceMs: 0,
    setTimeout: (fn, ms) => {
      const handle = {
        fn,
        ms,
        cleared: false,
        unrefCalled: false,
        unref() {
          this.unrefCalled = true
        },
      }
      timers.push(handle)
      return handle
    },
    clearTimeout: handle => {
      handle.cleared = true
    },
    now: () => Date.now(),
  })
  assert.equal(controller.started, true)
  assert.equal(controller.firstDelayMs, SNAPSHOT_CLEANUP_STARTUP_DELAY_MS)
  assert.equal(SNAPSHOT_CLEANUP_STARTUP_DELAY_MS, 5_000, 'the shipped startup delay')
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 5_000, 'the first sweep is deferred, not run at mount')
  assert.equal(timers[0].unrefCalled, true, 'the timer never holds the process open')
  assert.equal(existsSync(orphan), true, 'nothing was deleted synchronously')
  assert.equal(readPendingSnapshots(statePath).entries[0].attempts, 0, 'no sweep ran yet')
  controller.stop()
  assert.equal(controller.stopped, true)
  assert.equal(timers[0].cleared, true, 'the disposer clears the deferred timer')
  // Even a timer that fires after being cleared must do nothing.
  await timers[0].fn()
  assert.equal(existsSync(orphan), true)
  assert.equal(readPendingSnapshots(statePath).entries[0].attempts, 0)
  assert.equal(ensureCleanupRetry({ statePath }).started, true, 'the stopped controller released the global reference')
  stopCleanupRetry()
})

test('the background controller removes pending roots sequentially and stops when the list empties', async t => {
  t.after(() => stopCleanupRetry())
  const tempRoot = makeHolder(t, 'wf-iso-bg-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-bg-state-'), 'pending.json')
  const a = makeSweepableSnapshot(t, tempRoot)
  const b = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: a }, { statePath })
  registerPendingSnapshotCleanup({ rootDir: b }, { statePath })
  let active = 0
  let maxActive = 0
  const timers = []
  const controller = ensureCleanupRetry({
    statePath,
    tempRoot,
    intervalMs: 30,
    windowMs: 120,
    releaseGraceMs: 0,
    rm: async (path, options) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        await new Promise(resolve => setTimeout(resolve, 10))
        return await rmAsync(path, options)
      } finally {
        active -= 1
      }
    },
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, unref() {} }
      timers.push(handle)
      return handle
    },
    clearTimeout: () => {},
    now: () => Date.now(),
  })
  assert.equal(timers.length, 1)
  await timers[0].fn()
  assert.equal(maxActive, 1, 'the controller never deletes two things at once')
  assert.equal(existsSync(a), false)
  assert.equal(existsSync(b), false)
  assert.equal(controller.stopped, true, 'an empty list stops the controller')
  assert.equal(timers.length, 1, 'no further timer is scheduled')
  assert.equal(readPendingSnapshots(statePath).entries.length, 0)
})

test('unload stops the controller and aborts an in-flight retry wait without spending another attempt', async t => {
  t.after(() => stopCleanupRetry())
  const tempRoot = makeHolder(t, 'wf-iso-unload-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-unload-state-'), 'pending.json')
  const held = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: held }, { statePath })
  const timers = []
  let rmCalls = 0
  const waits = []
  const controller = ensureCleanupRetry({
    statePath,
    tempRoot,
    intervalMs: 30,
    windowMs: 120,
    releaseGraceMs: 0,
    retryDelaysMs: [50, 10, 10],
    sleep: ms => {
      waits.push(ms)
      // Unload arrives DURING the retry wait; the test never waits for a wait that a mutant of
      // the retry logic would not enter (which would hang) — it fails its assertions instead.
      controller.stop()
      return new Promise(() => {})
    },
    rm: async () => {
      rmCalls += 1
      throw Object.assign(new Error('EPERM busy'), { code: 'EPERM', path: held })
    },
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, unref() {} }
      timers.push(handle)
      return handle
    },
    clearTimeout: () => {},
    now: () => Date.now(),
  })
  const tick = timers[0].fn()
  await tick
  assert.deepEqual(waits, [50])
  assert.equal(controller.stopped, true)
  assert.equal(rmCalls, 1, 'no attempt after unload')
  assert.equal(timers.length, 1, 'unload schedules no further timer')
  assert.equal(existsSync(held), true)
  const entry = readPendingSnapshots(statePath).entries[0]
  assert.equal(entry.attempts, 0, 'an aborted wait is not counted as an exhausted keep')
  assert.equal(entry.lastReason, null)
})

test('a registration that lands during an empty sweep is picked up instead of stranded', async t => {
  t.after(() => stopCleanupRetry())
  const tempRoot = makeHolder(t, 'wf-iso-recheck-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-recheck-state-'), 'pending.json')
  const orphan = makeSweepableSnapshot(t, tempRoot)
  const timers = []
  let registered = false
  const controller = ensureCleanupRetry({
    statePath,
    tempRoot,
    intervalMs: 30,
    windowMs: 120,
    releaseGraceMs: 0,
    setTimeout: (fn, ms) => {
      const handle = { fn, ms, unref() {} }
      timers.push(handle)
      return handle
    },
    clearTimeout: () => {},
    now: () => Date.now(),
    onSweep: swept => {
      // Simulate the review's registration arriving while the empty sweep was in flight.
      if (!registered && swept.checked === 0) {
        registered = true
        registerPendingSnapshotCleanup({ rootDir: orphan }, { statePath })
      }
    },
  })
  await timers[0].fn()
  assert.equal(controller.stopped, false, 'the new obligation keeps the controller alive')
  assert.equal(timers.length, 2, 'another sweep is scheduled')
  await timers[1].fn()
  assert.equal(existsSync(orphan), false)
  assert.equal(controller.stopped, true)
})

// ---------------------------------------------------------------------------
// 0.5.3: mount is non-blocking, logs when cleanup runs, and unload cancels the timer
// ---------------------------------------------------------------------------

/** Minimal Cordis-shaped context for `applyCore`: records effects, logs, and a prompt service. */
function makeMountCtx() {
  const effects = []
  const logs = []
  const ctx = {
    logger: {
      info: message => logs.push(`info:${message}`),
      warn: message => logs.push(`warn:${message}`),
      error: message => logs.push(`error:${message}`),
    },
    get: () => undefined,
    on: () => () => {},
    effect: (fn, label) => {
      const dispose = fn()
      const record = { label, dispose: typeof dispose === 'function' ? dispose : () => {} }
      effects.push(record)
      return dispose
    },
    inject: (_names, fn) => {
      fn(ctx)
    },
    systemPrompt: { section: () => () => {} },
  }
  return { ctx, effects, logs }
}

test('applyCore mount schedules startup cleanup and never sweeps synchronously', t => {
  t.after(() => stopCleanupRetry())
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  const statePath = join(makeHolder(t, 'wf-iso-mount-state-'), 'pending.json')
  registerPendingSnapshotCleanup({ rootDir: snapshot.rootDir, projectDir: project }, { statePath })
  const timers = []
  const { ctx, effects, logs } = makeMountCtx()
  applyCore(ctx, {}, {
    cleanup: {
      statePath,
      releaseGraceMs: 0,
      setTimeout: (fn, ms) => {
        const handle = {
          fn,
          ms,
          cleared: false,
          unrefCalled: false,
          unref() {
            this.unrefCalled = true
          },
        }
        timers.push(handle)
        return handle
      },
      clearTimeout: handle => {
        handle.cleared = true
      },
      now: () => Date.now(),
    },
  })
  assert.equal(timers.length, 1, 'mount schedules exactly one deferred timer')
  assert.equal(timers[0].ms, SNAPSHOT_CLEANUP_STARTUP_DELAY_MS, 'the first sweep is deferred')
  assert.equal(timers[0].unrefCalled, true, 'the timer never holds the host open')
  assert.equal(existsSync(snapshot.rootDir), true, 'mount did not delete the pending snapshot synchronously')
  assert.equal(readPendingSnapshots(statePath).entries[0].attempts, 0, 'mount did not sweep')
  assert.equal(
    logs.some(line => line.includes('reviewer snapshot cleanup:')),
    false,
    'no cleanup report is logged at mount; it is logged when the sweep runs',
  )
  const effect = effects.find(entry => entry.label === 'dsh-workflow: reviewer snapshot cleanup timer')
  assert.ok(effect, 'the controller is cancelled through ctx.effect on unload')
  effect.dispose()
  assert.equal(timers[0].cleared, true, 'unload clears the deferred timer')
  assert.equal(
    ensureCleanupRetry({ statePath }).started,
    true,
    'the disposer stopped the controller and cleared the global reference',
  )
  stopCleanupRetry()
})

test('the deferred startup sweep removes the pending snapshot and reports through the logger', async t => {
  t.after(() => stopCleanupRetry())
  const project = makeProject(t)
  const snapshot = createReviewSnapshot(project)
  assert.equal(snapshot.ok, true, snapshot.reason)
  t.after(() => {
    try {
      rmSync(snapshot.rootDir, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  const statePath = join(makeHolder(t, 'wf-iso-mount2-state-'), 'pending.json')
  registerPendingSnapshotCleanup({ rootDir: snapshot.rootDir, projectDir: project }, { statePath })
  const timers = []
  const { ctx, logs } = makeMountCtx()
  applyCore(ctx, {}, {
    cleanup: {
      statePath,
      releaseGraceMs: 0,
      retryDelaysMs: [5],
      setTimeout: (fn, ms) => {
        const handle = { fn, ms, unref() {} }
        timers.push(handle)
        return handle
      },
      clearTimeout: () => {},
      now: () => Date.now(),
    },
  })
  assert.equal(existsSync(snapshot.rootDir), true, 'still present right after mount')
  await timers[0].fn()
  assert.equal(existsSync(snapshot.rootDir), false, 'the deferred sweep removed the snapshot')
  assert.equal(readPendingSnapshots(statePath).entries.length, 0)
  assert.ok(
    logs.some(line => line.includes('reviewer snapshot cleanup: 1 removed')),
    `the cleanup result was logged: ${logs.join(' | ')}`,
  )
  stopCleanupRetry()
})

test('the review path awaits async cleanup and still registers a pending root after exhaustion', async t => {
  t.after(() => stopCleanupRetry())
  const project = makeProject(t)
  const statePath = join(makeHolder(t, 'wf-iso-review-exhaust-state-'), 'pending.json')
  const { service } = reviewerThat()
  let lockedPath = null
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    isolation: {
      statePath,
      cleanupRetry: {
        retryDelaysMs: [1, 1],
        sleep: async () => {},
        rm: async path => {
          lockedPath = lockedPath ?? path
          throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM', path })
        },
      },
    },
    config: { bar: 8 },
  })
  assert.equal(outcome.status, 'reviewed', outcome.reason)
  assert.equal(outcome.passed, true)
  assert.equal(outcome.isolation.cleanup.ok, false)
  assert.equal(outcome.isolation.cleanup.kept, true)
  assert.equal(outcome.isolation.cleanup.janitor, true)
  assert.equal(outcome.isolation.cleanup.attempts, 3, 'initial attempt + the two injected retries')
  assert.equal(outcome.isolation.cleanup.pending.ok, true)
  const entries = readPendingSnapshots(statePath).entries
  assert.equal(entries.length, 1)
  assert.equal(entries[0].rootDir, outcome.isolation.cleanup.path)
  assert.ok(entries[0].reason.includes(lockedPath), 'the pending reason names the failing path')
  assert.match(entries[0].reason, /EPERM/)
  assert.equal(existsSync(outcome.isolation.cleanup.path), true, 'the root is kept for the janitor')
  // The review-path failure also started the bounded janitor; it is stopped by t.after.
})

// ---------------------------------------------------------------------------
// round 1 review findings: cancellation, bounded pre-sweep, unload of a review-started janitor
// ---------------------------------------------------------------------------

test('a cancelled sweep does not wait behind a long-running cleanup lock', async t => {
  const tempRoot = makeHolder(t, 'wf-iso-lock-abort-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-lock-abort-state-'), 'pending.json')
  const old = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup({ rootDir: old }, { statePath })
  let releaseHolder
  let holderInside
  const holderEntered = new Promise(resolve => {
    holderInside = resolve
  })
  let firstRm = true
  const holder = sweepPendingSnapshotsAsync({
    statePath,
    tempRoot,
    now: afterReleaseGrace(),
    rm: async (path, options) => {
      if (firstRm) {
        firstRm = false
        holderInside()
        await new Promise(resolve => {
          releaseHolder = resolve
        })
      }
      return rmAsync(path, options)
    },
  })
  await holderEntered
  const controller = new AbortController()
  const queued = sweepPendingSnapshotsAsync({
    statePath,
    tempRoot,
    now: afterReleaseGrace(),
    signal: controller.signal,
  })
  controller.abort()
  const raced = await Promise.race([
    queued.then(value => ({ value })),
    new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 500)),
  ])
  releaseHolder()
  const holderResult = await holder
  assert.equal(raced.timeout, undefined, 'the cancelled sweep returned while the lock was still held')
  assert.equal(raced.value.aborted, true)
  assert.equal(raced.value.skipped, true, 'the queued task never ran')
  assert.equal(raced.value.checked, 0)
  assert.equal(holderResult.removed.length, 1, 'the holder completes its own sweep normally')
  assert.equal(existsSync(old), false)
  assert.equal(readPendingSnapshots(statePath).entries.length, 0)
})

test('a cancellation during the awaited pre-sweep creates no snapshot and starts no reviewer', async t => {
  t.after(() => stopCleanupRetry())
  const project = makeProject(t)
  const tempRoot = makeHolder(t, 'wf-iso-presweep-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-presweep-state-'), 'pending.json')
  const held = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup(
    { rootDir: held },
    { statePath, releasedAt: new Date(Date.now() - 60_000).toISOString() },
  )
  const { calls, service } = reviewerThat()
  const controller = new AbortController()
  // Abort once the sweep has actually STARTED its removal (the first rm call), not when it enters
  // its retry sleep: a mutant that removes the retry would otherwise never reach the sleep and
  // hang the test instead of failing it.
  let enteredRm
  const rmEntered = new Promise(resolve => {
    enteredRm = resolve
  })
  const reviewPromise = runReview({
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    signal: controller.signal,
    isolation: {
      tempRoot,
      statePath,
      preReviewSweep: {
        retryDelaysMs: [50, 50, 50],
        sleep: () => new Promise(() => {}),
        rm: async () => {
          enteredRm()
          throw Object.assign(new Error('EPERM busy'), { code: 'EPERM', path: held })
        },
      },
    },
    config: { bar: 8 },
  })
  await rmEntered
  controller.abort()
  const outcome = await reviewPromise
  assert.equal(outcome.status, 'incomplete')
  assert.match(outcome.reason, /cancelled before a reviewer child started/)
  assert.equal(calls.started, 0, 'no reviewer child was started with an aborted signal')
  assert.equal(outcome.attempts, 0, 'a cancellation is not a counted attempt')
  assert.equal(outcome.isolation, undefined, 'no snapshot was created after the cancellation')
  assert.equal(existsSync(held), true)
  const entry = readPendingSnapshots(statePath).entries[0]
  assert.equal(entry.attempts, 0, 'the aborted pre-sweep left the pending entry untouched')
  assert.equal(entry.lastReason, null)
})

test('the pre-sweep wait is bounded: an expired budget lets the review proceed', async t => {
  t.after(() => stopCleanupRetry())
  assert.equal(SNAPSHOT_PRE_REVIEW_SWEEP_BUDGET_MS, 15_500, 'the shipped pre-sweep budget')
  const project = makeProject(t)
  const tempRoot = makeHolder(t, 'wf-iso-presweep-budget-temp-')
  const statePath = join(makeHolder(t, 'wf-iso-presweep-budget-state-'), 'pending.json')
  const held = makeSweepableSnapshot(t, tempRoot)
  registerPendingSnapshotCleanup(
    { rootDir: held },
    { statePath, releasedAt: new Date(Date.now() - 60_000).toISOString() },
  )
  const { calls, service } = reviewerThat()
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    isolation: {
      tempRoot,
      statePath,
      preReviewSweepBudgetMs: 30,
      preReviewSweep: {
        retryDelaysMs: [5000],
        sleep: () => new Promise(() => {}),
        rm: async () => {
          throw Object.assign(new Error('EPERM busy'), { code: 'EPERM', path: held })
        },
      },
    },
    config: { bar: 8 },
  })
  assert.equal(outcome.status, 'reviewed', outcome.reason)
  assert.equal(calls.started, 1, 'the review proceeded after the bounded pre-sweep')
  assert.equal(existsSync(held), true, 'the pending entry was not deleted')
  const entry = readPendingSnapshots(statePath).entries[0]
  assert.equal(entry.attempts, 0, 'the aborted wait is not recorded as a keep attempt')
  assert.equal(entry.lastReason, null)
})

test('cancelling during the final cleanup wait returns promptly and registers the leftover', async t => {
  t.after(() => stopCleanupRetry())
  const project = makeProject(t)
  const statePath = join(makeHolder(t, 'wf-iso-final-abort-state-'), 'pending.json')
  const { service } = reviewerThat()
  const controller = new AbortController()
  const waits = []
  const outcome = await runReviewWithCleanup(t, {
    feature: 'a change',
    parent: { id: 'parent-1' },
    subagents: service,
    workspaceDir: project,
    signal: controller.signal,
    isolation: {
      statePath,
      cleanupRetry: {
        retryDelaysMs: [500, 500, 500, 500],
        sleep: ms => {
          waits.push(ms)
          controller.abort()
          // Resolves shortly even without an abort, so a regression that forgets to pass the
          // signal fails the assertions quickly instead of hanging the suite.
          return new Promise(resolve => setTimeout(resolve, 50))
        },
        rm: async path => {
          throw Object.assign(new Error('EPERM busy'), { code: 'EPERM', path })
        },
      },
    },
    config: { bar: 8 },
  })
  assert.equal(outcome.status, 'reviewed', outcome.reason)
  assert.equal(outcome.isolation.cleanup.kept, true)
  assert.equal(outcome.isolation.cleanup.canceled, true, 'the cleanup wait saw the review signal')
  assert.equal(outcome.isolation.cleanup.attempts, 1, 'abort ended the waits before another attempt')
  assert.deepEqual(waits, [500], 'only the first wait was entered')
  assert.equal(outcome.isolation.cleanup.pending.ok, true)
  assert.equal(readPendingSnapshots(statePath).entries.length, 1, 'the leftover is still registered')
  assert.equal(outcome.isolation.cleanup.janitor, true)
})

test('unload stops a janitor started after the startup controller has already finished', async t => {
  t.after(() => stopCleanupRetry())
  const statePath = join(makeHolder(t, 'wf-iso-mount3-state-'), 'pending.json')
  const timers = []
  const { ctx, effects } = makeMountCtx()
  applyCore(ctx, {}, {
    cleanup: {
      statePath,
      setTimeout: (fn, ms) => {
        const handle = { fn, ms, cleared: false, unref() {} }
        timers.push(handle)
        return handle
      },
      clearTimeout: handle => {
        handle.cleared = true
      },
      now: () => Date.now(),
    },
  })
  const effect = effects.find(entry => entry.label === 'dsh-workflow: reviewer snapshot cleanup timer')
  assert.ok(effect, 'the mount registered the cleanup disposer')
  // The startup controller's first sweep finds nothing pending and stops itself.
  await timers[0].fn()
  assert.equal(stopCleanupRetry(), false, 'the startup controller has already stopped')
  const later = ensureCleanupRetry({ statePath, intervalMs: 10_000, windowMs: 60_000 })
  assert.equal(later.started, true, 'a later review-started janitor is a NEW controller')
  // Unload happens after the startup controller is gone.
  effect.dispose()
  assert.equal(later.stopped, true, 'the disposer stopped the review-started janitor, not only the startup handle')
  assert.equal(stopCleanupRetry(), false, 'no controller reference survives unload')
  assert.equal(
    ensureCleanupRetry({ statePath }).started,
    true,
    'a remount can start a fresh controller after unload',
  )
  stopCleanupRetry()
})

// ---------------------------------------------------------------------------
// 0.5.4: the approval scope bound to the reviewer child
// ---------------------------------------------------------------------------

/**
 * Run one isolated review whose reviewer child is held open until the test settles it.
 *
 * The receipt shape is the one current hosts return: `startActivation` carries the reserved
 * `childId`; the legacy `start` handle carries its `id`. Both must resolve to the same binding.
 */
function controlledReview(t, api, parentSessionId, settings = {}) {
  const { native = false, continuable = true, isolation } = settings
  const project = makeProject(t)
  const started = { resolve: null }
  const startedPromise = new Promise(resolve => {
    started.resolve = resolve
  })
  const finished = { resolve: null }
  const result = new Promise(resolve => {
    finished.resolve = resolve
  })
  const calls = { start: 0, disposed: 0, spec: null, request: null }
  const service = {
    getProvider: name => ({
      id: name,
      continuable,
      capabilities: native ? { outputSchema: true } : {},
    }),
    ...(api === 'startActivation'
      ? {
          async startActivation(spec) {
            calls.start += 1
            calls.spec = spec
            started.resolve()
            // The alpha.2 host enforces this: a reserved child id needs a local/continuable
            // provider, and throws UNSUPPORTED_CAPABILITY otherwise.
            if (!continuable && 'childId' in spec) {
              throw new Error('UNSUPPORTED_CAPABILITY: reserved child ids require a local backend')
            }
            return {
              childId: continuable ? (spec.childId ?? 'activation-child-without-reservation') : 'external-child-1',
              messageId: 'message-1',
              result,
              async dispose() {
                calls.disposed += 1
              },
            }
          },
        }
      : {
          async start(_provider, request) {
            calls.start += 1
            calls.request = request
            started.resolve()
            return {
              id: 'legacy-child-1',
              result,
              async dispose() {
                calls.disposed += 1
              },
            }
          },
        }),
  }
  const parent = {
    id: 'parent-1',
    session: { header: { id: parentSessionId, cwd: project } },
  }
  const options = {
    feature: 'scope lifecycle',
    parent,
    subagents: service,
    workspaceDir: project,
    config: { bar: 8, independent: true },
    retryDelayMs: 0,
    maxAttempts: 1,
    ...(isolation === undefined ? {} : { isolation }),
  }
  return {
    project,
    calls,
    options,
    started: startedPromise,
    finish(stopReason = 'completed') {
      finished.resolve({
        stopReason,
        output: native
          ? []
          : stopReason === 'completed'
            ? [{ type: 'text', text: JSON.stringify(perfectReview()) }]
            : [],
        ...(native && stopReason === 'completed' ? { structured: perfectReview() } : {}),
        ...(stopReason === 'error' ? { diagnostic: 'boom' } : {}),
      })
    },
    run: () => runReviewWithCleanup(t, options),
  }
}

/** The pending-call shape the approval gate would see for this controlled child. */
function childExecFor(project, parentSessionId, childId) {
  return {
    agent: {
      session: {
        header: {
          id: childId,
          parentSession: parentSessionId,
          origin: 'subagent',
          cwd: project,
        },
      },
    },
  }
}

test('runReview binds the approval scope to the started reviewer child and releases it on completion', async t => {
  for (const api of ['startActivation', 'start']) {
    const parentSessionId = `parent-success-${api}`
    const review = controlledReview(t, api, parentSessionId)
    const scopesBefore = activeReviewScopeCount()
    const promise = review.run()
    await review.started
    let childId
    let childExec
    let live
    let canonicalWork
    try {
      // Let the start call return so the legacy path has a handle to bind.
      await new Promise(resolve => setTimeout(resolve, 0))
      childId = api === 'startActivation' ? review.calls.spec.childId : 'legacy-child-1'
      assert.equal(typeof childId, 'string', `${api}: the reviewer child has an identity`)
      childExec = childExecFor(review.project, parentSessionId, childId)
      live = findReviewScopeForExec(childExec)
      assert.ok(live, `${api}: the review copy is a live scope while the child runs`)
      // The snapshot copy is removed before `runReview` resolves, so the canonical native path of
      // the prompt spelling must be captured while it is live. `displayWorkDir` is the spelling the
      // reviewer prompt gave the child; the assertion below ties it to the outcome's workspace.
      canonicalWork = realpathSync.native(live.displayWorkDir)
      assert.equal(live.parentSessionId, parentSessionId)
      assert.equal(live.childSessionId, childId)

      // A sibling still cannot use this review's scope.
      assert.equal(
        findReviewScopeForExec(childExecFor(review.project, parentSessionId, `${childId}-sibling`)),
        null,
        `${api}: a sibling child is not authorised`,
      )
      if (api === 'startActivation') {
        // Reserve-before-start removed the approval race on the current contract, and the fix does
        // not pass a different host cwd: the session's working directory and sandbox root stay put.
        assert.equal(review.calls.spec.childId, childId)
        assert.equal(review.calls.spec.cwd, undefined)
      } else {
        assert.equal(review.calls.request.cwd, undefined)
        assert.equal('childId' in review.calls.request, false)
      }
    } finally {
      // A failed assertion above must still settle the review, or its 30-minute start/result timer
      // would keep a failing test process alive (and slow a mutation run by half an hour).
      review.finish('completed')
    }
    const outcome = await promise
    // COUNT BEFORE ANY LOOKUP: `findReviewScopeForExec` deactivates a scope whose snapshot is
    // gone, so a leaked entry must be seen here to prove `finally` really released it.
    assert.equal(activeReviewScopeCount(), scopesBefore, `${api}: the scope entry is released`)
    assert.equal(outcome.ok, true, `${api}: the controlled child completes`)
    // The live scope carries two spellings of the same copy: `workDir` is the canonical native
    // realpath used for containment, while `displayWorkDir` is the prompt spelling the reviewer
    // child was given (the host temp root may be an 8.3/long-path alias on Windows). Compare each
    // against its own source rather than assuming the two spellings are byte-identical: the prompt
    // spelling must equal the workspace the review reported, and `workDir` must be the native
    // realpath of that same spelling, captured above while the copy still existed.
    assert.equal(
      live.displayWorkDir,
      outcome.isolation.reviewerWorkspace,
      `${api}: the prompt spelling is kept for the approval environment`,
    )
    assert.equal(
      live.workDir,
      canonicalWork,
      `${api}: containment uses the canonical native copy`,
    )
    assert.equal(findReviewScopeForExec(childExec), null, `${api}: the scope is released`)
    assert.equal(review.calls.disposed, 1)
  }
})

test('runReview keeps the prompt spelling in displayWorkDir while the live scope holds the canonical copy', async t => {
  const project = makeProject(t)
  const realTemp = makeHolder(t, 'wf-iso-alias-real-')
  const holder = mkdtempSync(join(tmpdir(), 'wf-iso-alias-link-'))
  const aliasTemp = join(holder, 'temp')
  let linked = false
  try {
    symlinkSync(realTemp, aliasTemp, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch {
    linked = false
  }
  t.after(() => {
    try {
      if (linked) {
        if (process.platform === 'win32') rmdirSync(aliasTemp)
        else rmSync(aliasTemp, { force: true })
      }
    } catch {
      // best effort; never recurse through the link
    }
    try {
      rmSync(holder, { recursive: true, force: true })
    } catch {
      // best effort
    }
  })
  if (!linked) return // this host refuses directory links; there is no alias to exercise

  const parentSessionId = 'parent-alias-scope'
  const review = controlledReview(t, 'startActivation', parentSessionId, {
    isolation: { tempRoot: aliasTemp },
  })
  const scopesBefore = activeReviewScopeCount()
  const promise = review.run()
  await review.started
  let childExec
  let live
  let canonicalWork
  try {
    await new Promise(resolve => setTimeout(resolve, 0))
    const childId = review.calls.spec.childId
    childExec = childExecFor(review.project, parentSessionId, childId)
    live = findReviewScopeForExec(childExec)
    assert.ok(live, 'the aliased snapshot review binds a live scope')
    // Capture the canonical native path while the snapshot copy still exists; the review removes
    // it before resolving, so a realpath afterwards would ENOENT.
    canonicalWork = realpathSync.native(live.displayWorkDir)
  } finally {
    review.finish('completed')
  }
  const outcome = await promise
  assert.equal(outcome.ok, true, `the review on an aliased temp root completes: ${outcome.reason ?? ''}`)
  const promptSpelling = outcome.isolation.reviewerWorkspace
  assert.notEqual(promptSpelling, canonicalWork, 'the fixture must actually be using an aliased temp root')
  assert.equal(live.displayWorkDir, promptSpelling, 'the prompt spelling is kept for the approval environment')
  assert.equal(live.workDir, canonicalWork, 'containment uses the canonical native copy')
  assert.equal(activeReviewScopeCount(), scopesBefore, 'the aliased scope is released')
  assert.equal(findReviewScopeForExec(childExec), null, 'the aliased scope is released')
})

test('a failed or cancelled reviewer child never leaves its approval scope behind', async t => {
  for (const [api, stopReason] of [
    ['startActivation', 'error'],
    ['start', 'aborted'],
  ]) {
    const parentSessionId = `parent-${stopReason}-${api}`
    const review = controlledReview(t, api, parentSessionId)
    const controller = new AbortController()
    review.options.signal = controller.signal
    const scopesBefore = activeReviewScopeCount()
    const promise = review.run()
    await review.started
    let childExec
    try {
      await new Promise(resolve => setTimeout(resolve, 0))
      const childId = api === 'startActivation' ? review.calls.spec.childId : 'legacy-child-1'
      childExec = childExecFor(review.project, parentSessionId, childId)
      assert.ok(findReviewScopeForExec(childExec), `${api}: scope is live before the outcome`)
      if (stopReason === 'aborted') controller.abort()
    } finally {
      review.finish(stopReason)
    }
    const outcome = await promise
    assert.equal(activeReviewScopeCount(), scopesBefore, `${api}: no scope entry survives ${stopReason}`)
    assert.notEqual(outcome.status, 'reviewed', `${api}: a failed/cancelled child is not a verdict`)
    assert.equal(findReviewScopeForExec(childExec), null, `${api}: no scope survives ${stopReason}`)
    assert.equal(review.calls.disposed, 1)
  }
})

test('runReview without an isolated copy registers no review scope', async t => {
  const parentSessionId = 'parent-no-isolation'
  const review = controlledReview(t, 'startActivation', parentSessionId)
  delete review.options.workspaceDir
  const scopesBefore = activeReviewScopeCount()
  const promise = review.run()
  await review.started
  try {
    const childId = review.calls.spec.childId ?? 'activation-child-without-reservation'
    const childExec = childExecFor(review.project, parentSessionId, childId)
    assert.equal(findReviewScopeForExec(childExec), null, 'a non-isolated review grants no snapshot scope')
  } finally {
    review.finish('completed')
  }
  const outcome = await promise
  assert.equal(activeReviewScopeCount(), scopesBefore, 'a non-isolated review registers no scope entry')
  assert.equal(outcome.ok, true)
  assert.equal(outcome.isolation, undefined)
})

test('a retried activation reviewer gets a fresh reserved childId and the scope ends with it', async t => {
  const project = makeProject(t)
  const parentSessionId = 'parent-retry-scope'
  const specs = []
  const service = {
    getProvider: () => ({ id: 'spawn', continuable: true, capabilities: {} }),
    async startActivation(spec) {
      specs.push(spec)
      const first = specs.length === 1
      return {
        childId: spec.childId,
        messageId: `message-${specs.length}`,
        result: Promise.resolve(
          first
            ? { stopReason: 'error', output: [], diagnostic: 'boom' }
            : {
                stopReason: 'completed',
                output: [{ type: 'text', text: JSON.stringify(perfectReview()) }],
              },
        ),
        async dispose() {},
      }
    },
  }
  const scopesBefore = activeReviewScopeCount()
  const outcome = await runReviewWithCleanup(t, {
    feature: 'scope retry',
    parent: { id: 'parent-1', session: { header: { id: parentSessionId, cwd: project } } },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8, independent: true },
    retryDelayMs: 0,
  })
  assert.equal(specs.length, 2, 'a transient failure spends the bounded retry')
  assert.equal(typeof specs[0].childId, 'string')
  assert.equal(typeof specs[1].childId, 'string')
  assert.notEqual(specs[0].childId, specs[1].childId, 'the retry must not reuse the disposed child id')
  assert.equal(outcome.ok, true)
  assert.equal(activeReviewScopeCount(), scopesBefore, 'the per-attempt scope entry ends with the review')
  for (const spec of specs) {
    assert.equal(
      findReviewScopeForExec(childExecFor(project, parentSessionId, spec.childId)),
      null,
      'no per-attempt scope survives the review',
    )
  }
})

test('the scope lifecycle is the same on the native structured-output path', async t => {
  for (const api of ['startActivation', 'start']) {
    const parentSessionId = `parent-native-${api}`
    const review = controlledReview(t, api, parentSessionId, { native: true })
    const scopesBefore = activeReviewScopeCount()
    const promise = review.run()
    await review.started
    let childExec
    try {
      await new Promise(resolve => setTimeout(resolve, 0))
      const childId = api === 'startActivation' ? review.calls.spec.childId : 'legacy-child-1'
      childExec = childExecFor(review.project, parentSessionId, childId)
      assert.ok(findReviewScopeForExec(childExec), `${api}: the scope is live on the native path`)
    } finally {
      review.finish('completed')
    }
    const outcome = await promise
    assert.equal(activeReviewScopeCount(), scopesBefore, `${api}: the native path releases the scope entry`)
    assert.equal(outcome.ok, true, `${api}: structured verdict is read on the native path`)
    assert.equal(findReviewScopeForExec(childExec), null, `${api}: the native path releases the scope`)
    assert.equal(review.calls.disposed, 1)
  }
})

test('startActivation reserves and binds the reviewer childId before the host resolves the start', async t => {
  const project = makeProject(t)
  const parentSessionId = 'parent-prebind'
  const specs = []
  let releaseReceipt
  const receiptGate = new Promise(resolve => {
    releaseReceipt = resolve
  })
  const service = {
    getProvider: () => ({ id: 'spawn', continuable: true, capabilities: {} }),
    async startActivation(spec) {
      specs.push(spec)
      return receiptGate
    },
  }
  const scopesBefore = activeReviewScopeCount()
  const promise = runReviewWithCleanup(t, {
    feature: 'prebind',
    parent: { id: 'parent-1', session: { header: { id: parentSessionId, cwd: project } } },
    subagents: service,
    workspaceDir: project,
    config: { bar: 8, independent: true },
    retryDelayMs: 0,
  })
  let childId
  let childExec
  try {
    for (let i = 0; i < 1000 && specs.length === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(specs.length, 1, 'the review reached startActivation')
    childId = specs[0].childId
    assert.equal(typeof childId, 'string')
    childExec = childExecFor(project, parentSessionId, childId)
    // THE RECEIPT HAS NOT RESOLVED YET. The only reason this lookup succeeds is the reservation
    // made before startActivation was called; the post-start bind in runReview has not run.
    assert.ok(findReviewScopeForExec(childExec), 'the reserved child is bound before the start resolves')
  } finally {
    // ALWAYS RELEASE THE RECEIPT, even after a failed assertion: leaving startActivation pending
    // would keep the review's 30-minute budget timer alive and stall a failing test process.
    releaseReceipt({
      childId: typeof childId === 'string' && childId !== '' ? childId : 'fallback-child',
      messageId: 'message-1',
      result: Promise.resolve({
        stopReason: 'completed',
        output: [{ type: 'text', text: JSON.stringify(perfectReview()) }],
      }),
      async dispose() {},
    })
  }
  const outcome = await promise
  assert.equal(activeReviewScopeCount(), scopesBefore, 'the pre-bound scope entry is released')
  assert.equal(outcome.ok, true)
  assert.equal(findReviewScopeForExec(childExec), null)
})

test('a non-continuable activation provider is not asked to reserve a childId and still binds from its receipt', async t => {
  const parentSessionId = 'parent-external'
  const review = controlledReview(t, 'startActivation', parentSessionId, { continuable: false })
  const scopesBefore = activeReviewScopeCount()
  const promise = review.run()
  await review.started
  let childExec
  try {
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal('childId' in review.calls.spec, false, 'a non-continuable provider must not receive a reserved childId')
    childExec = childExecFor(review.project, parentSessionId, 'external-child-1')
    assert.ok(findReviewScopeForExec(childExec), 'the scope binds from the returned activation receipt')
  } finally {
    review.finish('completed')
  }
  const outcome = await promise
  assert.equal(activeReviewScopeCount(), scopesBefore, 'the external provider review releases its scope')
  assert.equal(outcome.ok, true, 'the review started and completed without a reserved childId')
  assert.equal(findReviewScopeForExec(childExec), null)
  assert.equal(review.calls.disposed, 1)
})

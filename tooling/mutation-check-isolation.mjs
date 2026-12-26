/**
 * Throwaway mutation harness for the review fence (`lib/review-sandbox.js`).
 *
 * WHY THIS EXISTS: the fence is the plugin's only mechanism for "a review that damaged the
 * project cannot pass", and until 2026-11-01 **no harness covered it at all** — the four
 * existing harnesses exercise other modules, so a regression could survive with every green
 * summary intact. A security-surface guard with no mutant behind it is a claim, not a check.
 *
 * For each mutant: apply a literal source edit, run `test/review-isolation.test.mjs`, record
 * whether it went RED, restore the file byte-for-byte, then verify the restore by comparing
 * Buffers. A survivor, an unmatched anchor, or a non-green post-restore suite exits non-zero.
 *
 * Usage: node tooling/mutation-check-isolation.mjs
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runCaptured } from './child-output.mjs'
import { EXIT_LOCK_HELD, MutationLockHeld, withMutationLock } from './mutation-lock.mjs'

/** Repo-relative, so the harness works from any clone. */
const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Every harness takes this lock, so no two of them can rewrite lib/ at the same time. */
const LABEL = 'tooling/mutation-check-isolation.mjs'

const MUTANTS = [
  {
    id: 'I1',
    what: 'a file with no content digest whose timestamp moved is dropped from the clean predicate (it may have changed, and passes)',
    file: 'lib/review-sandbox.js',
    find: `    touched.length === 0 &&
`,
    replace: '',
    expect: /certify|possibly changed|clean/i,
  },
  {
    id: 'I6',
    what: 'a file with no content digest and an unchanged size/timestamp is dropped from the clean predicate (nothing was compared, and it passes)',
    file: 'lib/review-sandbox.js',
    find: `    unverified.length === 0 &&
`,
    replace: '',
    expect: /unverifiable|certify|clean/i,
  },
  {
    id: 'I2',
    what: 'git bookkeeping is compared by CONTENT again, so `git status` (the reviewer is told to run it) contaminates its own review',
    file: 'lib/review-sandbox.js',
    find: `    if (gitBookkeeping(relKey)) continue`,
    replace: `    if (false) continue`,
    expect: /contaminate|index|bookkeeping/i,
  },
  {
    id: 'I3',
    what: 'the restore stops checking its parent directories, so a junction receives the restored bytes',
    file: 'lib/review-sandbox.js',
    find: `      const problem = parentLinkProblem(projectRoot, projectReal, relKey, verifiedDirs)`,
    replace: `      const problem = null`,
    expect: /link|junction|restore/i,
  },
  {
    id: 'I4',
    what: 'a project root swapped for a junction is no longer detected before the restore',
    file: 'lib/review-sandbox.js',
    find: `    if (projectReal === null || !samePath(projectReal, projectRoot)) {`,
    replace: `    if (false) {`,
    expect: /root swap|rootSwapped|swapped/i,
  },
  {
    id: 'I5',
    what: 'the restore writes the snapshot copy back without re-checking its digest',
    file: 'lib/review-sandbox.js',
    find: `      if (typeof before.hash === 'string' && hashFile(copy) !== before.hash) {`,
    replace: `      if (false) {`,
    expect: /digest|snapshot copy/i,
  },
  {
    id: 'I7',
    what: 'a kept sweep does not increment the durable attempt count, so "kept once" and "kept forever" look the same',
    file: 'lib/review-sandbox.js',
    find: `    attempts: boundedAttempts((Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1),`,
    replace: `    attempts: 0,`,
    expect: /attempt|counted/i,
  },
  {
    id: 'I8',
    what: 'a sweep that keeps everything writes nothing again, so the keep reason survives only in the mount log',
    file: 'lib/review-sandbox.js',
    find: `  if (remaining.length !== current.entries.length || recordedKeep) {`,
    replace: `  if (remaining.length !== current.entries.length) {`,
    expect: /reason/i,
  },
  {
    id: 'I9',
    what: 'a hand-edited keep reason keeps its newlines, so it can forge extra lines into the status report',
    file: 'lib/review-sandbox.js',
    find: `  const flat = value.replace(/[\\r\\n\\u2028\\u2029]+/g, ' ').trim()`,
    replace: `  const flat = String(value).trim()`,
    expect: /flatten/i,
  },
  {
    id: 'I10',
    what: 'the in-process retry loses its hard attempt ceiling, so a clock that never advances schedules forever',
    file: 'lib/review-sandbox.js',
    find: `      if (controller.attempts >= maxAttempts || now() - startedAt >= windowMs) {`,
    replace: `      if (now() - startedAt >= windowMs) {`,
    expect: /ceiling|frozen/i,
  },
  {
    id: 'I11',
    what: 'the read-only status view sweeps the pending list it is inspecting instead of only reading it',
    file: 'lib/review-sandbox.js',
    find: `  const current = readPendingSnapshots(statePath)
  const entries = current.entries.slice(0, limit).map(entry => ({`,
    replace: `  const current = readPendingSnapshots(statePath)
  sweepPendingSnapshots({ statePath, tempRoot: tmpdir() })
  const entries = current.entries.slice(0, limit).map(entry => ({`,
    expect: /status view|never deletes|read-only/i,
  },
  {
    id: 'I12',
    what: 'the outer retry gives up after the first transient failure, so a busy directory is never waited out',
    file: 'lib/review-sandbox.js',
    find: `    if (outcome.transient !== true) break`,
    replace: `    break`,
    expect: /retry|wait|attempt/i,
  },
  {
    id: 'I13',
    what: 'the pre-delete link scan no longer refuses a copy that contains a link',
    file: 'lib/review-sandbox.js',
    find: `    if (inside.links > 0) {`,
    replace: `    if (false) {`,
    expect: /link/i,
  },
  {
    id: 'I14',
    what: 'the canary guard is dropped, so a snapshot whose canary vanished is deleted anyway',
    file: 'lib/review-sandbox.js',
    find: `  if (!existsSync(canaryPath)) {`,
    replace: `  if (false) {`,
    expect: /canary/i,
  },
  {
    id: 'I15',
    what: 'every fs error is treated as transient, so a real permission refusal (EACCES) is retried by the outer schedule',
    file: 'lib/review-sandbox.js',
    find: `function isTransientRemovalError(error) {
  return typeof error?.code === 'string' && SNAPSHOT_REMOVE_TRANSIENT_CODES.includes(error.code)
}`,
    replace: `function isTransientRemovalError(error) {
  return error !== null && error !== undefined
}`,
    expect: /EACCES|transient|not retried/i,
  },
  {
    id: 'I16',
    what: 'the cleanup single-flight lock is removed, so overlapping sweeps delete and write the pending list concurrently',
    file: 'lib/review-sandbox.js',
    find: `  const run = cleanupLockTail.then(
    () => (shouldRun() ? task() : CLEANUP_LOCK_SKIPPED),
    () => (shouldRun() ? task() : CLEANUP_LOCK_SKIPPED),
  )`,
    replace: `  const run = Promise.resolve().then(() => task())`,
    expect: /single-flight|never two deletions|one at a time|overlap|registration/i,
  },
  {
    id: 'I17',
    what: 'the startup cleanup runs immediately instead of being deferred, so mount/UI waits on it',
    file: 'lib/review-sandbox.js',
    find: `  return ensureCleanupRetry({ ...options, initialDelayMs: startupDelayMs })`,
    replace: `  return ensureCleanupRetry({ ...options, initialDelayMs: 0 })`,
    expect: /deferred|first sweep|startup/i,
  },
  {
    id: 'I18',
    what: 'the plugin disposer stops only the already-finished startup handle, leaving a later review-started janitor running after unload',
    file: 'lib/index.js',
    find: `          stopCleanupRetry()
          startupCleanup?.stop?.()`,
    replace: `          startupCleanup?.stop?.()`,
    expect: /review-started janitor|disposer|unload/i,
  },
  {
    id: 'I19',
    what: 'the cancellation re-check after the awaited pre-sweep is dropped, so a review cancelled during the wait still creates a snapshot and starts a reviewer',
    file: 'lib/review.js',
    find: `  if (signal?.aborted) {
    // POST-SWEEP RE-CHECK (the awaited pre-sweep above may have yielded to the caller's abort).
    return finish({`,
    replace: `  if (false) {
    // POST-SWEEP RE-CHECK (the awaited pre-sweep above may have yielded to the caller's abort).
    return finish({`,
    expect: /cancel|pre-sweep|reviewer child/i,
  },
  {
    id: 'I20',
    what: 'the final cleanup is not given the review signal, so a cancelled review still waits out the whole outer retry schedule',
    file: 'lib/review.js',
    find: `              ...(signal !== undefined ? { signal } : {}),
            })`,
    replace: `            })`,
    expect: /cancel|promptly|wait|leftover/i,
  },
  {
    id: 'I21',
    what: 'an activation reviewer child is not bound to its review scope before startActivation is called, reopening the approval race on the activation contract',
    file: 'lib/review.js',
    find: `          plannedReviewChildId = randomUUID()
          reviewScope.bind(plannedReviewChildId)`,
    replace: `          plannedReviewChildId = randomUUID()
          if (false) reviewScope.bind(plannedReviewChildId)`,
    expect: /reserved child|bound before|startActivation/i,
  },
  {
    id: 'I22',
    what: 'the review scope is not released when the review ends, so a finished or cancelled review keeps an allowed work root alive',
    file: 'lib/review.js',
    find: `    if (reviewScope !== null) {
      reviewScope.release()
      reviewScope = null
    }`,
    replace: `    if (reviewScope !== null) {
      reviewScope = null
    }`,
    expect: /released|survives|scope/i,
  },
  {
    id: 'I23',
    what: 'the legacy start contract never binds the started run id to the review scope, so its reviewer checks are still treated as outside the project',
    file: 'lib/review.js',
    find: `        if (reviewScope !== null) reviewScope.bind(run?.childId ?? run?.id)`,
    replace: `        if (false) reviewScope.bind(run?.childId ?? run?.id)`,
    expect: /legacy|scope is live|start/i,
  },
  {
    id: 'I24',
    what: 'activation reserves a childId even when the selected provider does not advertise continuable, so a non-continuable/external backend rejects the review start',
    file: 'lib/review.js',
    find: `    canReserveChildId = descriptor?.continuable === true`,
    replace: `    canReserveChildId = true`,
    expect: /non-continuable|reserved childId|UNSUPPORTED_CAPABILITY/i,
  },
]

function run() {
  // FILE-BACKED CAPTURE: the sandbox denies a piped child (EPERM); see tooling/child-output.mjs.
  const result = runCaptured(
    process.execPath,
    ['--test', '--test-isolation=none', 'test/review-isolation.test.mjs'],
    { cwd: ROOT },
  )
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

/**
 * The text of the mutant currently applied and its path. The signal handlers below read it, so
 * a Ctrl-C in the middle of a mutant restores that file before the process dies — otherwise the
 * mutant stays on disk. Registered BEFORE the lock, so it runs before the lock's backstop
 * handler (Node runs handlers in registration order) and the source is restored before release.
 */
let appliedMutant = null
let currentFile = null
const restoreInterrupted = () => {
  if (appliedMutant !== null && currentFile !== null) writeFileSync(currentFile, appliedMutant, 'utf8')
}
process.once('SIGINT', () => {
  restoreInterrupted()
  process.exit(130)
})
process.once('SIGTERM', () => {
  restoreInterrupted()
  process.exit(143)
})

/**
 * Everything that touches lib/ happens under the lock: the baseline, every mutant, every
 * restore, and the post-restore verification. Nothing is read before the lock is held, so a
 * concurrently running harness cannot have its mutant recorded here as "the original".
 */
async function main() {
  return withMutationLock(
    async () => {
      console.log(`${LABEL}: mutation lock acquired`)
      const baseline = run()
      console.log(`baseline isolation suite: exit ${baseline.status}`)
      if (baseline.status !== 0) {
        console.error('baseline is not green; refusing to mutate')
        return { baselineOk: false }
      }

      let caught = 0
      const missed = []
      for (const mutant of MUTANTS) {
        const path = `${ROOT}/${mutant.file}`
        const originalBuffer = readFileSync(path)
        const original = originalBuffer.toString('utf8')
        // ANCHORS ARE LF IN THE SOURCE AND MAY BE CRLF IN A WINDOWS CHECKOUT: matching raw
        // bytes skipped 29 mutants in a clean CRLF copy once, and the run still exited 0.
        const normalised = original.replace(/\r\n/g, '\n')
        if (!normalised.includes(mutant.find)) {
          console.log(`?? ${mutant.id}: the anchor did not match — mutant not applied (${mutant.what})`)
          missed.push(`${mutant.id} (anchor mismatch)`)
          continue
        }
        const mutated = normalised.replace(mutant.find, mutant.replace)
        if (mutated === normalised) {
          console.log(`?? ${mutant.id}: the replacement changed nothing`)
          missed.push(`${mutant.id} (no-op)`)
          continue
        }
        try {
          writeFileSync(path, mutated, 'utf8')
          appliedMutant = originalBuffer
          currentFile = path
          const result = run()
          const red = result.status !== 0
          const namesFailingTest = mutant.expect.test(result.output)
          if (red && namesFailingTest) {
            caught += 1
            console.log(`OK ${mutant.id} caught (isolation exit ${result.status}): ${mutant.what}`)
          } else if (red) {
            caught += 1
            console.log(`OK ${mutant.id} caught by a different assertion: ${mutant.what}`)
          } else {
            missed.push(mutant.id)
            console.log(`!! ${mutant.id} SURVIVED (isolation exit 0): ${mutant.what}`)
          }
        } finally {
          writeFileSync(path, originalBuffer)
          appliedMutant = null
          currentFile = null
          if (!readFileSync(path).equals(originalBuffer)) {
            throw new Error(`${mutant.file} was not restored byte-for-byte after ${mutant.id}`)
          }
        }
      }

      console.log(`\n${caught}/${MUTANTS.length} mutants caught`)
      if (missed.length) console.log(`survivors: ${missed.join(', ')}`)
      console.log('sources restored byte-for-byte: YES')

      // Restore-and-verify: the suite must be green again after every mutation was reverted.
      const after = run()
      console.log(`post-restore isolation: exit ${after.status}`)
      // A HARNESS THAT CANNOT FAIL IS NOT A CHECK: an unmatched anchor or a surviving mutant
      // makes the run a failure even when the post-restore suite is green.
      return { baselineOk: true, green: after.status === 0 && missed.length === 0 && caught === MUTANTS.length }
    },
    { label: LABEL },
  )
}

try {
  const result = await main()
  process.exit(result.baselineOk === false ? 2 : result.green ? 0 : 1)
} catch (error) {
  if (error instanceof MutationLockHeld) {
    console.error(`${LABEL}: ${error.message}`)
    process.exit(EXIT_LOCK_HELD)
  }
  throw error
}

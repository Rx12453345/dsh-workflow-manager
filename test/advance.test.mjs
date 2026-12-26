/**
 * The workflow phase machine (`lib/advance.js`) and the `workflow_advance` tool.
 *
 * THE PROPERTY THAT MATTERS MOST HERE IS NOT THE PHASE GRAPH.
 * A phase graph is easy and a prompt could describe it. What these tests defend is that
 * the framework, not the agent, decides when a feature is complete:
 *
 *  - `passes: true` cannot be hand-written or claimed — it is written by the framework
 *    from a review THIS SESSION actually ran;
 *  - the reviewed artefact is fingerprinted, so an edit after approval invalidates it;
 *  - a feature definition is frozen after planning, because a changed definition is not
 *    the thing that was reviewed;
 *  - BUILD is refused until the session has checked the foundation.
 *
 * Every one of those is a rule a prompt could only ASK for, which is the whole reason this
 * plugin exists.
 *
 * Run with `node --test test/`.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PHASES,
  TRANSITIONS,
  canTransition,
  transition,
  pickNextFeature,
  featureCounts,
  checkFeatureMutation,
  checkFeatureDiff,
  applyReviewOutcome,
  buildBootstrap,
  fingerprint,
  reviewFreshness,
  reviewFreshnessAll,
  reviewedFileDigest,
  reviewedFileDigests,
  emptyFeatures,
  readState,
  writeState,
  readFeatures,
  writeFeatures,
  WORKFLOW_STATE_RELATIVE_PATH,
  FEATURES_RELATIVE_PATH,
} from '../lib/advance.js'
import { buildAdvanceToolDefinition, buildReviewToolDefinition, buildToolDefinition, renderStatus } from '../lib/tools.js'
import { resolveConfig } from '../lib/config.js'
import { describeStaleJudgement } from '../lib/shared.js'
import { reviewOutcomeKey } from '../lib/work-unit.js'

/** A project directory with an optional `.dsh/workflow.yml` (its presence = opt-in). */
function makeProject({ optIn = true, features, review } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-wf-adv-'))
  mkdirSync(join(dir, '.dsh'), { recursive: true })
  if (optIn) writeFileSync(join(dir, '.dsh', 'workflow.yml'), 'tier: standard\n', 'utf8')
  if (features) writeFileSync(join(dir, FEATURES_RELATIVE_PATH), JSON.stringify(features, null, 2), 'utf8')
  if (review) writeFileSync(join(dir, 'reviewed.txt'), review, 'utf8')
  return dir
}

const execFor = dir => ({ agent: { id: 'agent-1', session: { header: { cwd: dir } } } })

const feature = (id, priority, overrides = {}) => ({
  id,
  category: 'functional',
  description: `feature ${id}`,
  steps: ['do it'],
  passes: false,
  priority,
  acceptance_id: null,
  evidence: [],
  attempts: 0,
  blocked_reason: null,
  ...overrides,
})

// ---------------------------------------------------------------------------
// the phase graph
// ---------------------------------------------------------------------------

test('every phase is reachable through the declared transitions', () => {
  // A phase with no inbound edge would be dead code in a state machine.
  const reachable = new Set(['INIT'])
  for (let pass = 0; pass < PHASES.length; pass += 1) {
    for (const [from, tos] of Object.entries(TRANSITIONS)) {
      if (!reachable.has(from)) continue
      for (const to of tos) reachable.add(to)
    }
  }
  const orphans = PHASES.filter(phase => !reachable.has(phase))
  assert.deepEqual(orphans, [], `unreachable phase(s): ${orphans.join(', ')}`)
})

test('every declared successor is a real phase', () => {
  for (const [from, tos] of Object.entries(TRANSITIONS)) {
    assert.ok(PHASES.includes(from), `unknown source phase ${from}`)
    for (const to of tos) assert.ok(PHASES.includes(to), `${from} -> ${to} names an unknown phase`)
  }
})

test('a transition not in the graph is refused, with the legal moves reported', () => {
  const state = { ...readState('/nonexistent').state, phase: 'PLAN' }
  const result = transition(state, 'COMMIT')
  assert.equal(result.ok, false)
  assert.match(result.error, /cannot go from PLAN to COMMIT/)
  assert.deepEqual(result.allowed, ['PICK'])
})

test('an unknown phase name is refused rather than silently stored', () => {
  const state = readState('/nonexistent').state
  const result = transition(state, 'TELEPORT')
  assert.equal(result.ok, false)
  assert.match(result.error, /unknown phase/)
})

test('a transition to the current phase is refused, not recorded as progress', () => {
  const state = { ...readState('/nonexistent').state, phase: 'BUILD' }
  assert.equal(transition(state, 'BUILD').ok, false)
})

test('the review routes exist: EVALUATE can fail back to BUILD and pass to COMMIT', () => {
  assert.ok(canTransition('EVALUATE', 'BUILD'), 'a failed review must be able to return to BUILD')
  assert.ok(canTransition('EVALUATE', 'COMMIT'), 'a passed review must be able to reach COMMIT')
  assert.ok(canTransition('VERIFY', 'BUILD'), 'a failed sensor must be able to return to BUILD')
})

test('the plan can be amended mid-flight, because PICK leads back to PLAN', () => {
  // `PICK` is an intermediate state, so without this edge the feature list could only ever
  // be written once — and work that reveals a missing feature is normal, not exceptional.
  assert.ok(canTransition('PICK', 'PLAN'), 're-planning must be reachable')
  assert.ok(canTransition('PICK', 'BUILD'))
  // Re-planning is safe: any move except to COMMIT clears the recorded approval.
  const state = { ...readState('/nope').state, phase: 'PICK', review: { passed: true } }
  assert.equal(transition(state, 'PLAN').state.review, null)
})

test('moving away from a review clears the approval it granted', () => {
  // An approval authorizes exactly the COMMIT that follows it. Going back to BUILD means
  // the work changes again, so the old verdict must not linger and authorize the new state.
  const state = {
    ...readState('/nonexistent').state,
    phase: 'EVALUATE',
    review: { passed: true },
    reviewed_fingerprint: 'abc',
  }
  const moved = transition(state, 'BUILD')
  assert.equal(moved.ok, true)
  assert.equal(moved.state.review, null)
  assert.equal(moved.state.reviewed_fingerprint, null)
})

test('COMMIT keeps the approval it is acting on', () => {
  const state = {
    ...readState('/nonexistent').state,
    phase: 'EVALUATE',
    review: { passed: true },
    reviewed_fingerprint: 'abc',
  }
  const moved = transition(state, 'COMMIT')
  assert.equal(moved.ok, true)
  assert.deepEqual(moved.state.review, { passed: true })
})

// ---------------------------------------------------------------------------
// picking work
// ---------------------------------------------------------------------------

test('pickNextFeature returns the highest-priority unfinished feature', () => {
  const features = {
    features: [
      feature('F002', 2),
      feature('F001', 1),
      feature('F003', 3),
      feature('F000', 0, { passes: true }),
    ],
  }
  assert.equal(pickNextFeature(features).id, 'F001', 'priority 1 wins')
})

test('pickNextFeature skips completed work and reports an empty queue as undefined', () => {
  assert.equal(pickNextFeature({ features: [feature('A', 1, { passes: true })] }), undefined)
  assert.equal(pickNextFeature({ features: [] }), undefined)
  assert.equal(pickNextFeature(undefined), undefined)
})

test('a feature without a priority sorts last rather than first', () => {
  const features = { features: [{ ...feature('NOPRI', 1), priority: undefined }, feature('P', 5)] }
  assert.equal(pickNextFeature(features).id, 'P')
})

test('featureCounts reports progress', () => {
  const counts = featureCounts({ features: [feature('A', 1, { passes: true }), feature('B', 2)] })
  assert.deepEqual(counts, { total: 2, done: 1, open: 1 })
})

// ---------------------------------------------------------------------------
// the write-permission rule — the structural half of "verify before you claim done"
// ---------------------------------------------------------------------------

test('only the evaluator may write the passes flag', () => {
  assert.equal(checkFeatureMutation('passes', 'evaluator').ok, true)
  for (const role of ['generator', 'planner', 'verifier', 'initializer']) {
    const verdict = checkFeatureMutation('passes', role)
    assert.equal(verdict.ok, false, `${role} must not write passes`)
    assert.match(verdict.reason, /independent review|framework/i)
  }
})

test('only the verifier may append evidence', () => {
  assert.equal(checkFeatureMutation('evidence', 'verifier').ok, true)
  assert.equal(checkFeatureMutation('evidence', 'generator').ok, false)
})

test('only the planner may change a feature definition', () => {
  for (const field of ['description', 'steps', 'acceptance_id']) {
    assert.equal(checkFeatureMutation(field, 'planner').ok, true, `${field} by planner`)
    assert.equal(checkFeatureMutation(field, 'generator').ok, false, `${field} by generator`)
  }
})

test('an unlisted field is not part of the contract', () => {
  assert.equal(checkFeatureMutation('some_future_field', 'generator').ok, true)
})

test('the planner owns feature definitions; every other role may not change them', () => {
  // Role-based, matching the design ("only the planner writes description/steps"). It is
  // not an absolute freeze, because re-entering PLAN is a legitimate redefinition — and
  // that is safe because any transition other than to COMMIT clears the recorded review,
  // so a redefinition can never ride on an approval granted to the earlier definition.
  const before = { features: [feature('F001', 1)] }
  const after = { features: [feature('F001', 1, { description: 'something else' })] }

  for (const role of ['generator', 'verifier', 'evaluator', 'framework']) {
    const result = checkFeatureDiff(before, after, role)
    assert.equal(result.ok, false, `${role} must not rewrite a frozen description`)
    assert.match(JSON.stringify(result.violations), /changed its description/)
  }

  assert.equal(checkFeatureDiff(before, after, 'planner').ok, true, 'the planner owns definitions')
})

test('an unchanged definition passes the diff for any role', () => {
  const before = { features: [feature('F001', 1)] }
  const after = { features: [feature('F001', 1, { evidence: [{ type: 'review' }], attempts: 1 })] }
  assert.equal(
    checkFeatureDiff(before, after, 'evaluator').ok,
    true,
    'progress fields may change; only the definition is the planner\u2019s',
  )
})

test('a non-planner cannot add or delete features', () => {
  const before = { features: [feature('F001', 1)] }

  const added = checkFeatureDiff(before, { features: [feature('F001', 1), feature('F002', 2)] }, 'generator')
  assert.equal(added.ok, false)
  assert.match(JSON.stringify(added.violations), /added outside planning/)

  const deleted = checkFeatureDiff(before, { features: [] }, 'generator')
  assert.equal(deleted.ok, false)
  assert.match(JSON.stringify(deleted.violations), /never removed/)
})

test('a non-evaluator flipping passes is reported as a violation', () => {
  const before = { features: [feature('F001', 1)] }
  const after = { features: [feature('F001', 1, { passes: true })] }
  const result = checkFeatureDiff(before, after, 'generator')
  assert.equal(result.ok, false)
  assert.match(JSON.stringify(result.violations), /passes flag changed/)
})

// ---------------------------------------------------------------------------
// applying a review outcome
// ---------------------------------------------------------------------------

test('a failing review records an attempt and a reason instead of passing the feature', () => {
  const features = { features: [feature('F001', 1)] }
  const applied = applyReviewOutcome(features, {
    featureId: 'F001',
    passed: false,
    reason: 'correctness scored 2',
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.feature.passes, false)
  assert.equal(applied.feature.attempts, 1, 'a failed attempt must be counted')
  assert.match(applied.feature.blocked_reason, /correctness scored 2/)
})

test('a passing review records evidence, the round, and the fingerprint it covered', () => {
  const features = { features: [feature('F001', 1)] }
  const applied = applyReviewOutcome(features, {
    featureId: 'F001',
    passed: true,
    evidence: [{ type: 'review', at: 'now', round: 2, overall: 9 }],
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.feature.passes, true)
  assert.equal(applied.feature.blocked_reason, null)
  assert.equal(applied.feature.evidence.length, 1)
  assert.equal(applied.feature.evidence[0].overall, 9)
})

test('a PASS does NOT apply when the artefact changed after the review', () => {
  // The gate is bypassable by sequencing: review, then edit three more things, then
  // commit. The fingerprint makes the approval authorize one artefact, not one moment.
  const features = { features: [feature('F001', 1)] }
  const applied = applyReviewOutcome(features, {
    featureId: 'F001',
    passed: true,
    expectedFingerprint: 'the-reviewed-state',
    currentFingerprint: 'something-else-now',
  })
  assert.equal(applied.ok, false)
  assert.match(applied.error, /does not cover the current artefact/)
  assert.equal(features.features[0].passes, false, 'the feature must be left untouched')
})

test('applying an outcome to an unknown feature is refused', () => {
  const applied = applyReviewOutcome({ features: [] }, { featureId: 'NOPE', passed: true })
  assert.equal(applied.ok, false)
  assert.match(applied.error, /no feature "NOPE"/)
})

// ---------------------------------------------------------------------------
// the fingerprint
// ---------------------------------------------------------------------------

test('the fingerprint changes when a reviewed file changes', () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'let x = 1', 'utf8')
    const before = fingerprint(dir, ['a.js'])
    writeFileSync(join(dir, 'a.js'), 'let x = 2', 'utf8')
    assert.notEqual(fingerprint(dir, ['a.js']), before, 'an edit must invalidate the approval')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the fingerprint is stable for unchanged files and order-independent', () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'a', 'utf8')
    writeFileSync(join(dir, 'b.js'), 'b', 'utf8')
    assert.equal(fingerprint(dir, ['a.js', 'b.js']), fingerprint(dir, ['b.js', 'a.js']))
    assert.equal(fingerprint(dir, ['a.js', 'b.js']), fingerprint(dir, ['a.js', 'b.js']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable file still affects the fingerprint', () => {
  // Treating a missing file as empty would make an unreadable file look like a stable one.
  const dir = makeProject()
  try {
    const absent = fingerprint(dir, ['does-not-exist.js'])
    writeFileSync(join(dir, 'does-not-exist.js'), '', 'utf8')
    const empty = fingerprint(dir, ['does-not-exist.js'])
    assert.notEqual(absent, empty)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a diff folded into the fingerprint changes it', () => {
  const dir = makeProject()
  try {
    assert.notEqual(fingerprint(dir, [], 'diff one'), fingerprint(dir, [], 'diff two'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A feature carrying a review evidence row shaped exactly like record-review writes it. */
function reviewedFeature(dir, files, overrides = {}) {
  return feature('F001', 1, {
    passes: true,
    evidence: [
      {
        type: 'review',
        at: '2026-01-01T00:00:00.000Z',
        round: 1,
        overall: 9,
        passed: true,
        // The full digest still binds files + diff; the file-only digest is the recheckable half.
        fingerprint: fingerprint(dir, files, ''),
        files_fingerprint: fingerprint(dir, files, '', ''),
        diff_hash: 'a'.repeat(64),
        files,
        ...overrides,
      },
    ],
  })
}

test('reviewFreshness rechecks the reviewed files and flips to stale after a one-byte edit', () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    const features = { features: [reviewedFeature(dir, ['a.js'])] }

    const fresh = reviewFreshness(dir, undefined, features)
    assert.equal(fresh.state, 'fresh')
    assert.deepEqual(fresh.reviewedFiles, ['a.js'])
    assert.equal(fresh.currentFileFingerprint, fresh.reviewedFileFingerprint)

    writeFileSync(join(dir, 'a.js'), 'let x = 2\n', 'utf8')
    const stale = reviewFreshness(dir, undefined, features)
    assert.equal(stale.state, 'stale')
    assert.notEqual(stale.currentFileFingerprint, stale.reviewedFileFingerprint)
    assert.match(stale.reason, /reviewed files changed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an absolute forward-slash reviewed path is actually re-read, not a constant', () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    const absolute = `${dir.replace(/\\/g, '/')}/a.js`
    const features = {
      features: [
        feature('F001', 1, {
          evidence: [
            {
              type: 'review',
              at: '2026-01-01T00:00:00.000Z',
              passed: true,
              files: [absolute],
              files_fingerprint: fingerprint(dir, [absolute], '', ''),
              fingerprint: fingerprint(dir, [absolute], '', ''),
            },
          ],
        }),
      ],
    }
    assert.equal(reviewFreshness(dir, undefined, features).state, 'fresh')
    writeFileSync(join(dir, 'a.js'), 'let x = 2\n', 'utf8')
    assert.equal(
      reviewFreshness(dir, undefined, features).state,
      'stale',
      'a forward-slash absolute path must resolve to the real file',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a review that recorded an unreadable file is UNKNOWN, never fresh', () => {
  const dir = makeProject()
  try {
    const features = {
      features: [
        feature('F001', 1, {
          evidence: [
            {
              type: 'review',
              at: '2026-01-01T00:00:00.000Z',
              passed: true,
              files: ['does-not-exist.js'],
              files_fingerprint: fingerprint(dir, ['does-not-exist.js'], '', ''),
              unreadable_files: ['does-not-exist.js'],
            },
          ],
        }),
      ],
    }
    assert.equal(reviewFreshness(dir, undefined, features).state, 'unknown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reviewFreshness calls legacy and diff-only evidence unknown, never fresh', () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'a', 'utf8')
    // Legacy: files + full fingerprint only, from before the recheck fields existed.
    const legacy = {
      features: [
        feature('F001', 1, {
          passes: true,
          evidence: [{ type: 'review', at: 't', passed: true, fingerprint: 'abc', files: ['a.js'] }],
        }),
      ],
    }
    assert.equal(reviewFreshness(dir, undefined, legacy).state, 'unknown')

    // A diff-only review has no file list to recompute; an empty list must not look fresh.
    const diffOnly = {
      features: [
        feature('F001', 1, {
          evidence: [{ type: 'review', files: [], files_fingerprint: 'x', fingerprint: 'y' }],
        }),
      ],
    }
    assert.equal(reviewFreshness(dir, undefined, diffOnly).state, 'unknown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hand-edited deletion evidence that is not a list is UNKNOWN, never fresh', () => {
  // A record whose only evidence is an unusable deletion list must not borrow the deletion-only
  // path to a false FRESH, and must not be explained as a diff-only review it is not.
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'a', 'utf8')
    const features = {
      features: [
        feature('F001', 1, {
          passes: true,
          evidence: [
            {
              type: 'review',
              at: '2026-01-01T00:00:00.000Z',
              passed: true,
              files: [],
              files_fingerprint: fingerprint(dir, [], ''),
              fingerprint: 'full',
              git_cross_check: { deleted: 'lib/gone.js', deletedTotal: 1 },
            },
          ],
        }),
      ],
    }
    const result = reviewFreshness(dir, undefined, features)
    assert.equal(result.state, 'unknown')
    assert.equal(result.cause, 'malformed')
    assert.doesNotMatch(result.reason, /no reviewed file list/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reviewFreshness degrades malformed evidence to unknown without throwing', () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'a', 'utf8')
    const malformed = [
      { features: 'not an object' },
      { features: [{ id: 'F001', evidence: 'not an array' }] },
      { features: [{ id: 'F001', evidence: [{ type: 'review', files: 'a.js', files_fingerprint: 7 }] }] },
      { features: [{ id: 'F001', evidence: [{ type: 'review', files: ['a.js'], files_fingerprint: '' }] }] },
      { features: [{ id: 'F001', evidence: [{ type: 'review', files: [7, null], files_fingerprint: 'x' }] }] },
    ]
    for (const features of malformed) {
      let result
      assert.doesNotThrow(() => {
        result = reviewFreshness(dir, undefined, features)
      })
      assert.ok(
        result.state === 'unknown' || result.state === 'none',
        `malformed input must not claim fresh/stale: ${JSON.stringify(result)}`,
      )
    }
    assert.equal(reviewFreshness(dir, undefined, { features: [{ id: 'F001', evidence: 'x' }] }).state, 'unknown')
    assert.equal(reviewFreshness(dir, undefined, { features: [feature('F001', 1)] }).state, 'none')
    assert.equal(reviewFreshness('/definitely/not/here', undefined, { features: [feature('F001', 1)] }).state, 'none')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// the stale judgement: code moved, or only the documents in the set?
// ---------------------------------------------------------------------------
//
// THE PROBLEM THIS PINS was measured on this repository: `workflow_status` advised "re-review 6
// stale feature(s)" when most of those records were stale because a DOCUMENT inside their declared
// set had been edited. Chasing all six cost hours. The judgement must be sound in BOTH directions:
// a wrong "documents only" would advise skipping a re-review of code that really moved, so a mixed
// set with no per-file evidence has to answer `unknown`, never a guess.

/** A temp project containing `{ path: text }`. */
function projectWithFiles(files) {
  const dir = makeProject()
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, ...path.split('/').slice(0, -1)), { recursive: true })
    writeFileSync(join(dir, path), text, 'utf8')
  }
  return dir
}

/** A feature carrying a review row over `files`, shaped like record-review writes it. */
function featuredWith(dir, id, files) {
  return { ...reviewedFeature(dir, files), id }
}

test('a stale record whose declared set is code is judged code-stale', () => {
  const dir = projectWithFiles({ 'lib/x.js': 'let x = 1\n' })
  try {
    const features = { features: [reviewedFeature(dir, ['lib/x.js'])] }
    writeFileSync(join(dir, 'lib/x.js'), 'let x = 2\n', 'utf8')
    const stale = reviewFreshness(dir, undefined, features)
    assert.equal(stale.state, 'stale')
    assert.equal(stale.staleKind, 'code')
    assert.equal(stale.staleKindCause, 'declared-set')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stale record whose declared set is documentation is judged docs-stale', () => {
  const dir = projectWithFiles({ 'docs/notes.md': 'one\n' })
  try {
    const features = { features: [reviewedFeature(dir, ['docs/notes.md'])] }
    writeFileSync(join(dir, 'docs/notes.md'), 'two\n', 'utf8')
    const stale = reviewFreshness(dir, undefined, features)
    assert.equal(stale.state, 'stale')
    assert.equal(stale.staleKind, 'docs')
    assert.equal(stale.staleKindCause, 'declared-set')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a MIXED declared set with no per-file digests is judged unknown, never a guess', () => {
  const dir = projectWithFiles({ 'lib/x.js': 'let x = 1\n', 'docs/notes.md': 'one\n' })
  try {
    const features = { features: [reviewedFeature(dir, ['lib/x.js', 'docs/notes.md'])] }
    writeFileSync(join(dir, 'docs/notes.md'), 'two\n', 'utf8')
    const stale = reviewFreshness(dir, undefined, features)
    assert.equal(stale.state, 'stale')
    assert.equal(stale.staleKind, 'unknown')
    assert.equal(stale.staleKindCause, 'declared-set')
    assert.equal(stale.changedFiles, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('per-file digests name the ONE file that moved, so a mixed set is judged exactly', () => {
  const dir = projectWithFiles({ 'lib/x.js': 'let x = 1\n', 'docs/notes.md': 'one\n' })
  try {
    const files = ['lib/x.js', 'docs/notes.md']
    const features = {
      features: [
        reviewedFeature(dir, files, {
          file_digests: reviewedFileDigests(dir, files).digests,
          file_digests_total: files.length,
        }),
      ],
    }
    writeFileSync(join(dir, 'docs/notes.md'), 'two\n', 'utf8')
    const stale = reviewFreshness(dir, undefined, features)
    assert.equal(stale.state, 'stale')
    assert.equal(stale.staleKind, 'docs')
    assert.equal(stale.staleKindCause, 'digests')
    assert.deepEqual(stale.changedFiles, ['docs/notes.md'])

    // …and the same record with the CODE file edited is code-stale, so the evidence is read
    // rather than the class of the majority.
    const codeEdited = {
      features: [
        reviewedFeature(dir, files, {
          file_digests: reviewedFileDigests(dir, files).digests,
          file_digests_total: files.length,
        }),
      ],
    }
    writeFileSync(join(dir, 'lib/x.js'), 'let x = 2\n', 'utf8')
    const codeStale = reviewFreshness(dir, undefined, codeEdited)
    assert.equal(codeStale.staleKind, 'code')
    assert.deepEqual(codeStale.changedFiles, ['lib/x.js'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a TRUNCATED per-file digest map that names no moved file is unknown, not fresh-looking', () => {
  const dir = projectWithFiles({ 'lib/x.js': 'let x = 1\n', 'docs/notes.md': 'one\n' })
  try {
    const files = ['lib/x.js', 'docs/notes.md']
    const full = reviewedFileDigests(dir, files)
    const features = {
      features: [
        reviewedFeature(dir, files, {
          // Only one digest was persisted, so the changed file may be the one that was not.
          file_digests: { 'lib/x.js': full.digests['lib/x.js'] },
          file_digests_total: 2,
          file_digests_truncated: true,
        }),
      ],
    }
    writeFileSync(join(dir, 'docs/notes.md'), 'two\n', 'utf8')
    const stale = reviewFreshness(dir, undefined, features)
    assert.equal(stale.state, 'stale')
    assert.equal(stale.staleKind, 'unknown')
    assert.equal(stale.staleKindCause, 'declared-set')

    // AND THE DANGEROUS SHAPE: a truncated map whose ONLY persisted file is a document that
    // moved. One of the digests that was not persisted may have moved too, so "documents only"
    // is not provable and the answer must stay unknown. (Independent review round 1 found this
    // arm answering `docs`, which would have advised skipping a re-review of code.)
    const truncatedWithMovedDoc = {
      features: [
        reviewedFeature(dir, files, {
          file_digests: { 'docs/notes.md': full.digests['docs/notes.md'] },
          file_digests_total: 2,
          file_digests_truncated: true,
        }),
      ],
    }
    writeFileSync(join(dir, 'docs/notes.md'), 'three\n', 'utf8')
    const movedDoc = reviewFreshness(dir, undefined, truncatedWithMovedDoc)
    assert.equal(movedDoc.state, 'stale')
    assert.equal(movedDoc.staleKind, 'unknown', 'a truncated map may hide the code change')
    // A moved CODE file is still code, truncated map or not: that half is sound in both directions.
    const truncatedWithMovedCode = {
      features: [
        reviewedFeature(dir, files, {
          file_digests: { 'lib/x.js': full.digests['lib/x.js'] },
          file_digests_total: 2,
          file_digests_truncated: true,
        }),
      ],
    }
    writeFileSync(join(dir, 'lib/x.js'), 'let x = 2\n', 'utf8')
    assert.equal(reviewFreshness(dir, undefined, truncatedWithMovedCode).staleKind, 'code')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a restored deletion is judged by the restored path, not by the empty file set', () => {
  const dir = makeProject()
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true })
    const features = {
      features: [
        feature('F001', 1, {
          passes: true,
          evidence: [
            {
              type: 'review',
              at: '2026-01-01T00:00:00.000Z',
              passed: true,
              files: [],
              files_fingerprint: fingerprint(dir, [], '', ''),
              git_cross_check: { deleted: ['lib/gone.js'], deletedTotal: 1 },
            },
          ],
        }),
      ],
    }
    // The deletion the review approved was restored afterwards.
    writeFileSync(join(dir, 'lib/gone.js'), 'module.exports = 1\n', 'utf8')
    const stale = reviewFreshness(dir, undefined, features)
    assert.equal(stale.state, 'stale')
    assert.equal(stale.cause, 'deletion-restored')
    assert.equal(stale.staleKind, 'code')
    assert.equal(stale.staleKindCause, 'deletions')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the judged next action never claims a code change it could not establish', async () => {
  const dir = projectWithFiles({ 'lib/x.js': 'let x = 1\n', 'docs/notes.md': 'one\n' })
  try {
    const features = { features: [reviewedFeature(dir, ['lib/x.js', 'docs/notes.md'])] }
    writeFileSync(join(dir, FEATURES_RELATIVE_PATH), JSON.stringify(features, null, 2), 'utf8')
    writeFileSync(join(dir, 'docs/notes.md'), 'two\n', 'utf8')
    const status = await buildToolDefinition({ config: resolveConfig({}), ctx: null, services: null }).execute(
      {},
      execFor(dir),
    )
    assert.deepEqual(status.reviewFreshness.staleKinds, { code: [], docs: [], unknown: ['F001'] })
    // THE UNKNOWN BUCKET IS COUNTED AS OWED, BUT NOT DESCRIBED AS A CODE CHANGE: the same report
    // says those changed files could not be told apart, and the next-action sentence must not
    // contradict it (independent review round 1 found it saying "whose code changed").
    const next = status.handoffDoc.nextAction
    assert.match(next, /could not be told apart/)
    assert.doesNotMatch(next, /whose code changed/)
    assert.match(renderStatus(status), /1 unclassified \(changed files could not be told apart: F001/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the per-feature judgement aggregates into the ids the reports print', () => {
  const dir = projectWithFiles({ 'lib/x.js': 'let x = 1\n', 'docs/notes.md': 'one\n' })
  try {
    const codeFeature = featuredWith(dir, 'F001', ['lib/x.js'])
    const docsFeature = featuredWith(dir, 'F002', ['docs/notes.md'])
    writeFileSync(join(dir, 'lib/x.js'), 'let x = 2\n', 'utf8')
    writeFileSync(join(dir, 'docs/notes.md'), 'two\n', 'utf8')
    const summary = reviewFreshnessAll(dir, undefined, { features: [codeFeature, docsFeature] })
    assert.deepEqual(summary.staleKinds, { code: ['F001'], docs: ['F002'], unknown: [] })
    const line = describeStaleJudgement(summary.staleKinds)
    // BOUNDED AND PATH-FREE: a reader is told WHICH FEATURE to re-review, never a file path that
    // could be a fragment of the reviewed set (and that the evidence never promised to name).
    assert.match(line, /1 re-review\(s\) owed \(code changed: F001\)/)
    assert.match(line, /1 cosmetic \(documents only: F002/)
    assert.doesNotMatch(line, /lib\/x\.js|docs\/notes\.md/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('describeStaleJudgement is empty for no stale record, and bounded when the ids are many', () => {
  assert.equal(describeStaleJudgement({ code: [], docs: [], unknown: [] }), '')
  assert.equal(describeStaleJudgement(null), '')
  assert.equal(describeStaleJudgement({ code: 'F001' }), '')
  const many = Array.from({ length: 11 }, (_, index) => `F${String(index + 1).padStart(3, '0')}`)
  const line = describeStaleJudgement({ code: many, docs: [], unknown: [] })
  assert.match(line, /11 re-review\(s\) owed/)
  assert.match(line, /and 3 more/)
})

test('the per-file digest is line-ending independent, like the combined fingerprint', () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'crlf.js'), 'let x = 1\r\nlet y = 2\r\n', 'utf8')
    writeFileSync(join(dir, 'lf.js'), 'let x = 1\nlet y = 2\n', 'utf8')
    assert.equal(reviewedFileDigest(dir, 'crlf.js'), reviewedFileDigest(dir, 'lf.js'))
    assert.equal(reviewedFileDigest(dir, 'missing.js'), reviewedFileDigest(dir, 'missing.js'))
    assert.match(reviewedFileDigest(dir, 'missing.js'), /^unreadable:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the reviewer findings survive the session in the evidence row and in status', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const def = buildAdvanceToolDefinition(options)
    // A reachable MAJOR does not block the verdict (only reachable blockers and reachable
    // veto-dimension defects do), so this review passes AND carries findings — the case that
    // used to leave a completed feature looking spotless.
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir), 9, [
      { where: 'a.js', what: 'A minor thing. The rest is prose.', fix: 'tidy it', severity: 'minor', dimension: 'legibility', reachable: true, reach: 'read the persisted findings row' },
      { where: 'a.js', what: 'An unreachable major.', fix: 'not worth it', severity: 'major', dimension: 'regressions', reachable: false, reach: 'a hand-written payload only' },
    ])

    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'x', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'pick' }, execFor(dir))
    await reviewDef.execute({ feature: 'x', changed_files: ['a.js'] }, reviewExec)
    const applied = await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(applied.passed, true)

    const row = readFeatures(dir).features.features[0].evidence.at(-1)
    assert.equal(row.type, 'review')
    assert.equal(Array.isArray(row.issues), true, 'the findings are persisted with the verdict')
    // Severity first, then reachability: the retained order is the order to read them in.
    assert.deepEqual(
      row.issues.map(issue => issue.severity),
      ['major', 'minor'],
    )
    assert.equal(row.issues[1].reachable, true)
    assert.equal(row.issues[1].title, 'A minor thing.')
    // THE WRITER, NOT ONLY THE READER. The first version of this change persisted no per-file
    // digests at all (the reader and its tests existed; no production call was ever added), so a
    // mixed declared set was always judged `unknown`. Independent review round 1 found it by
    // driving this exact path.
    assert.equal(typeof row.file_digests?.['a.js'], 'string', 'the per-file digest is persisted')
    assert.equal(row.file_digests_total, 1)
    assert.equal(row.file_digests_truncated, undefined, 'a one-file review is not truncated')

    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    const text = renderStatus(status)
    assert.match(text, /findings: F001 — 2 recorded finding\(s\) \(1 major, 1 minor; 1 reachable\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a review row written before findings were persisted renders no findings line', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    writeFileSync(
      join(dir, FEATURES_RELATIVE_PATH),
      JSON.stringify({ features: [reviewedFeature(dir, ['a.js'])] }, null, 2),
      'utf8',
    )
    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    // BACKWARD COMPATIBILITY: an absent `issues` field is "not recorded", not "none found", so
    // the report of an old project is byte-identical to what it was before this feature.
    assert.doesNotMatch(renderStatus(status), /findings:/)

    // AND A CURRENT ROW THAT RECORDED NO FINDINGS RENDERS NOTHING EITHER. The writer always emits
    // `issues: []` now, so a "the reviewer recorded no finding" line per clean review would bury
    // the features that do have findings (independent review round 1 found exactly that line).
    const clean = reviewedFeature(dir, ['a.js'], { issues: [] })
    writeFileSync(join(dir, FEATURES_RELATIVE_PATH), JSON.stringify({ features: [clean] }, null, 2), 'utf8')
    const cleanStatus = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.doesNotMatch(renderStatus(cleanStatus), /findings:/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// the session bootstrap
// ---------------------------------------------------------------------------

test('the bootstrap refuses until the sensors have run', () => {
  const features = { features: [feature('F001', 1)] }
  const state = { ...readState('/nope').state, history: [{ at: 'now' }] }

  const withoutSmoke = buildBootstrap({ features, state, smokePassed: false, projectDir: '/nope' })
  assert.equal(withoutSmoke.satisfied, false)
  assert.ok(withoutSmoke.blockedBy.includes('smoke'))

  const withSmoke = buildBootstrap({ features, state, smokePassed: true, projectDir: '/nope' })
  assert.equal(withSmoke.satisfied, true)
})

test('the bootstrap does not block on an empty queue, because that is a HANDOFF', () => {
  const state = { ...readState('/nope').state, history: [{ at: 'now' }] }
  const bootstrap = buildBootstrap({
    features: { features: [feature('A', 1, { passes: true })] },
    state,
    smokePassed: true,
    projectDir: '/nope',
  })
  assert.equal(bootstrap.satisfied, true)
  assert.equal(bootstrap.counts.open, 0)
})

// ---------------------------------------------------------------------------
// the tool, end to end
// ---------------------------------------------------------------------------

const advanceDef = () => buildAdvanceToolDefinition({ config: resolveConfig({}), ctx: null, services: null })

test('workflow_advance refuses a project that has not opted in', async () => {
  const dir = makeProject({ optIn: false })
  try {
    const result = await advanceDef().execute({}, execFor(dir))
    assert.equal(result.ok, false)
    assert.equal(result.status, 'not-enabled')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('status reports the phase, its legal moves, and any review this session ran', async () => {
  const dir = makeProject()
  try {
    const result = await advanceDef().execute({}, execFor(dir))
    assert.equal(result.ok, true)
    assert.equal(result.phase, 'INIT')
    assert.deepEqual(result.allowed, TRANSITIONS.INIT)
    assert.equal(result.lastReview, null)
    assert.match(result.text, /phase INIT/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('BUILD is refused until the session bootstrap has run', async () => {
  const dir = makeProject()
  try {
    const def = advanceDef()
    // Bootstrap requires a populated feature list, so plan one first.
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'first', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'advance', to: 'PICK' }, execFor(dir))

    const blocked = await def.execute({ action: 'advance', to: 'BUILD' }, execFor(dir))
    assert.equal(blocked.ok, false)
    assert.equal(blocked.status, 'bootstrap-required')
    assert.match(blocked.reason, /smoke_passed|bootstrap/i)

    await def.execute({ action: 'boot', smoke_passed: true }, execFor(dir))
    const allowed = await def.execute({ action: 'advance', to: 'BUILD' }, execFor(dir))
    assert.equal(allowed.ok, true, JSON.stringify(allowed))
    assert.equal(allowed.phase, 'BUILD')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the bootstrap checklist reports what is still outstanding', async () => {
  const dir = makeProject()
  try {
    const def = advanceDef()
    const beforePlanning = await def.execute({ action: 'boot', smoke_passed: true }, execFor(dir))
    assert.equal(beforePlanning.ok, false, 'no features means nothing to build')
    assert.ok(beforePlanning.bootstrap.blockedBy.includes('features'))

    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'first', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    const withoutSmoke = await def.execute({ action: 'boot' }, execFor(dir))
    assert.equal(withoutSmoke.ok, false)
    assert.ok(withoutSmoke.bootstrap.blockedBy.includes('smoke'))

    const complete = await def.execute({ action: 'boot', smoke_passed: true }, execFor(dir))
    assert.equal(complete.ok, true, JSON.stringify(complete.bootstrap))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('planning writes the feature list, and a later edit is still a planner act', async () => {
  const dir = makeProject()
  try {
    const def = advanceDef()
    const planned = await def.execute(
      {
        action: 'advance',
        to: 'PLAN',
        source_request: 'build a thing',
        features: [
          { id: 'F001', description: 'first', steps: ['a'], priority: 1 },
          { id: 'F002', description: 'second', steps: ['b'], priority: 2 },
        ],
      },
      execFor(dir),
    )
    assert.equal(planned.ok, true, JSON.stringify(planned))

    const stored = readFeatures(dir).features
    assert.equal(stored.features.length, 2)
    assert.equal(stored.source_request, 'build a thing')
    assert.equal(stored.features[0].passes, false, 'planning must never mark work complete')

    // Back to PLAN later: the tool performs the diff AS the planner, so refining the list
    // is legal there — the rule exists and is enforced, not assumed.
    await def.execute({ action: 'advance', to: 'PICK' }, execFor(dir))
    const refined = await def.execute(
      {
        action: 'advance',
        to: 'PLAN',
        features: [
          { id: 'F001', description: 'first', steps: ['a'], priority: 1 },
          { id: 'F002', description: 'second', steps: ['b'], priority: 2 },
          { id: 'F003', description: 'added while planning', steps: ['c'], priority: 3 },
        ],
      },
      execFor(dir),
    )
    assert.equal(refined.ok, true, JSON.stringify(refined))
    assert.equal(readFeatures(dir).features.features.length, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('record-review is refused when this session never ran a review', async () => {
  // THE MOST IMPORTANT TEST HERE. A model that writes `passes: true` itself, or claims a
  // review passed without running one, must find nothing to record.
  const dir = makeProject()
  try {
    const def = advanceDef()
    await def.execute(
      {
        action: 'advance',
        to: 'PLAN',
        features: [{ id: 'F001', description: 'first', steps: ['a'], priority: 1 }],
      },
      execFor(dir),
    )
    await def.execute({ action: 'advance', to: 'PICK' }, execFor(dir))
    await def.execute({ action: 'pick' }, execFor(dir))

    const claimed = await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(claimed.ok, false)
    assert.equal(claimed.status, 'no-review-recorded')
    assert.match(claimed.reason, /workflow_review/)

    assert.equal(
      readFeatures(dir).features.features[0].passes,
      false,
      'the feature must remain incomplete',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stored non-verdict cannot be applied as a FAIL', async () => {
  // A5 AT THE CONSUMER. The writer now refuses to store a non-verdict, but record-review must
  // also refuse one that arrived another way (an older store, a hand-edited record, a future
  // writer that forgets). "The review did not run" is not evidence for failure any more than it
  // is evidence for success.
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null, reviewOutcomes: new Map() }
    const def = buildAdvanceToolDefinition(options)
    await def.execute(
      {
        action: 'advance',
        to: 'PLAN',
        features: [{ id: 'F001', description: 'first', steps: ['a'], priority: 1 }],
      },
      execFor(dir),
    )
    await def.execute({ action: 'advance', to: 'PICK' }, execFor(dir))
    await def.execute({ action: 'pick' }, execFor(dir))

    options.reviewOutcomes.set(reviewOutcomeKey(dir, null), {
      at: new Date().toISOString(),
      passed: false,
      status: 'unavailable',
      round: null,
      overall: null,
      reason: 'the subagents service is unavailable, so no independent review can run',
      fingerprint: null,
      files: [],
      diff: '',
      workUnit: null,
    })

    const refused = await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(refused.ok, false)
    assert.equal(refused.status, 'review-not-reviewed')
    const feature = readFeatures(dir).features.features[0]
    assert.equal(feature.passes, false)
    assert.equal(feature.attempts, 0, 'a review that did not run must not count as an attempt')
    assert.equal(feature.blocked_reason, null, 'and it must not invent a blocked reason')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('record-review applies a review that this session DID run, and only via that path', async () => {
  const dir = makeProject()
  try {
    // One shared options object is how the plugin wires the two tools together.
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const reviewDef = buildReviewToolDefinition(options)
    const def = buildAdvanceToolDefinition(options)

    await def.execute(
      {
        action: 'advance',
        to: 'PLAN',
        features: [{ id: 'F001', description: 'first', steps: ['a'], priority: 1 }],
      },
      execFor(dir),
    )
    await def.execute({ action: 'advance', to: 'PICK' }, execFor(dir))
    await def.execute({ action: 'pick' }, execFor(dir))

    // A real review, with a stub reviewer that passes.
    let started = 0
    const reviewExec = {
      ...execFor(dir),
      subagents: {
        start: async () => {
          started += 1
          return {
            result: Promise.resolve({
              stopReason: 'completed',
              output: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    perDimension: [
                      'correctness',
                      'build',
                      'tests',
                      'regressions',
                      'archFit',
                      'legibility',
                      'scope',
                    ].map(dimension => ({ dimension, score: 9, rationale: 'verified' })),
                    issues: [],
                    verified: ['ran the suite'],
                  }),
                },
              ],
            }),
            dispose: async () => {},
          }
        },
      },
    }
    const review = await reviewDef.execute({ feature: 'first' }, reviewExec)
    assert.equal(review.passed, true, JSON.stringify(review).slice(0, 200))
    assert.equal(started, 1)

    const applied = await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(applied.passed, true)
    assert.equal(readFeatures(dir).features.features[0].passes, true)
    assert.equal(applied.counts.done, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a FAIL from the review leaves the feature open and counts the attempt', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const reviewDef = buildReviewToolDefinition(options)
    const def = buildAdvanceToolDefinition(options)

    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'first', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'advance', to: 'PICK' }, execFor(dir))
    await def.execute({ action: 'pick' }, execFor(dir))

    const reviewExec = {
      ...execFor(dir),
      subagents: {
        start: async () => ({
          result: Promise.resolve({
            stopReason: 'completed',
            output: [
              {
                type: 'text',
                text: JSON.stringify({
                  perDimension: [
                    'correctness',
                    'build',
                    'tests',
                    'regressions',
                    'archFit',
                    'legibility',
                    'scope',
                  ].map(dimension => ({
                    dimension,
                    score: dimension === 'correctness' ? 2 : 9,
                    rationale: '',
                  })),
                  issues: [
                    { where: 'a.js:1', what: 'wrong', fix: 'fix it', severity: 'blocker', reachable: true, reach: 'call the helper with the failing input' },
                  ],
                }),
              },
            ],
          }),
          dispose: async () => {},
        }),
      },
    }
    const review = await reviewDef.execute({ feature: 'first' }, reviewExec)
    assert.equal(review.passed, false)

    const applied = await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(applied.ok, true)
    assert.equal(applied.passed, false)

    const stored = readFeatures(dir).features.features[0]
    assert.equal(stored.passes, false, 'a failed review must not complete the feature')
    assert.equal(stored.attempts, 1)
    assert.ok(stored.blocked_reason)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a PASS is refused when the files changed after the review', async () => {
  // End-to-end version of the sequencing bypass: review, edit, then try to record.
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const reviewDef = buildReviewToolDefinition(options)
    const def = buildAdvanceToolDefinition(options)

    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'first', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'advance', to: 'PICK' }, execFor(dir))
    await def.execute({ action: 'pick' }, execFor(dir))

    const reviewExec = {
      ...execFor(dir),
      subagents: {
        start: async () => ({
          result: Promise.resolve({
            stopReason: 'completed',
            output: [
              {
                type: 'text',
                text: JSON.stringify({
                  perDimension: [
                    'correctness',
                    'build',
                    'tests',
                    'regressions',
                    'archFit',
                    'legibility',
                    'scope',
                  ].map(dimension => ({ dimension, score: 9, rationale: '' })),
                  issues: [],
                }),
              },
            ],
          }),
          dispose: async () => {},
        }),
      },
    }
    // The review is told which files it covers, so those are what get fingerprinted.
    await reviewDef.execute({ feature: 'first', changed_files: ['a.js'] }, reviewExec)

    // Now change the reviewed artefact.
    writeFileSync(join(dir, 'a.js'), 'let x = 2\n', 'utf8')

    const applied = await def.execute(
      { action: 'record-review', feature_id: 'F001', changed_files: ['a.js'] },
      execFor(dir),
    )
    assert.equal(applied.ok, false, 'a stale PASS must not complete the feature')
    assert.equal(applied.status, 'refused')
    assert.match(applied.reason, /does not cover the current artefact/)
    assert.equal(readFeatures(dir).features.features[0].passes, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an illegal tool-level transition is refused with the legal moves', async () => {
  const dir = makeProject()
  try {
    const result = await advanceDef().execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))
    assert.equal(result.ok, false)
    assert.equal(result.status, 'illegal-transition')
    assert.ok(Array.isArray(result.allowed))
    assert.match(result.reason, /Legal next steps/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// defects found by an end-to-end run on a real host
// ---------------------------------------------------------------------------
//
// A delegated child drove a complete INIT→HANDOFF loop in a scratch project. The loop
// worked, and the run surfaced four things no offline test had caught. Each one is pinned
// here so it cannot come back.

test('action=pick PERFORMS the PICK phase rather than merely selecting', async () => {
  // The live run had to call `advance to=PICK` afterwards, and `pick`'s reply advertised
  // "allowed next: PICK" while standing in PLAN — a contradiction that cost a round trip.
  const dir = makeProject()
  try {
    const def = advanceDef()
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'x', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )

    const picked = await def.execute({ action: 'pick' }, execFor(dir))
    assert.equal(picked.ok, true, JSON.stringify(picked))
    assert.equal(picked.phase, 'PICK', 'pick must enter the PICK phase')
    assert.equal(picked.from, 'PLAN')
    assert.equal(picked.featureId, 'F001')
    assert.deepEqual(picked.allowed, TRANSITIONS.PICK)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pick reports an illegal-transition rather than lying when it cannot move', async () => {
  const dir = makeProject()
  try {
    const def = advanceDef()
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'x', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'pick' }, execFor(dir))
    // NEGOTIATE has exactly one successor (BUILD), so no feature can be picked from here.
    await def.execute({ action: 'advance', to: 'NEGOTIATE' }, execFor(dir))

    const picked = await def.execute({ action: 'pick' }, execFor(dir))
    assert.equal(picked.ok, false)
    assert.equal(picked.status, 'illegal-transition')
    assert.match(picked.reason, /cannot pick from NEGOTIATE/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A review tool definition plus a stub reviewer that scores everything at `score`. */
function reviewRig(options, exec, score = 9, issues = []) {
  const reviewDef = buildReviewToolDefinition(options)
  const reviewExec = {
    ...exec,
    subagents: {
      start: async () => ({
        result: Promise.resolve({
          stopReason: 'completed',
          output: [
            {
              type: 'text',
              text: JSON.stringify({
                perDimension: [
                  'correctness',
                  'build',
                  'tests',
                  'regressions',
                  'archFit',
                  'legibility',
                  'scope',
                ].map(dimension => ({ dimension, score, rationale: '' })),
                issues,
              }),
            },
          ],
        }),
        dispose: async () => {},
      }),
    },
  }
  return { reviewDef, reviewExec }
}

test('record-review does not require the reviewed diff to be supplied twice', async () => {
  // The live run failed here with "the workspace changed after the review passed" against
  // files that were byte-identical. The cause: `record-review` recomputed the fingerprint
  // from ITS OWN arguments, while the review had folded in a diff it did not persist — so
  // the caller had to repeat a byte-identical diff string with nothing documenting it.
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const advanceDef2 = buildAdvanceToolDefinition(options)
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir))

    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    await advanceDef2.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'x', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await advanceDef2.execute({ action: 'pick' }, execFor(dir))

    // The review is given a diff, which IS folded into the reviewed fingerprint.
    await reviewDef.execute(
      { feature: 'x', changed_files: ['a.js'], diff: 'diff --git a/a.js b/a.js\n+let x = 1\n' },
      reviewExec,
    )

    // record-review is called WITHOUT repeating changed_files or diff.
    const applied = await advanceDef2.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(applied.ok, true, `record-review must reuse the recorded inputs: ${applied.reason ?? ''}`)
    assert.equal(applied.passed, true)
    assert.equal(readFeatures(dir).features.features[0].passes, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a genuine edit after the review is still refused, and the message says so', async () => {
  // The other half: making the recorded inputs reusable must not weaken the guarantee.
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const advanceDef2 = buildAdvanceToolDefinition(options)
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir))

    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    await advanceDef2.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'x', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await advanceDef2.execute({ action: 'pick' }, execFor(dir))

    await reviewDef.execute({ feature: 'x', changed_files: ['a.js'] }, reviewExec)

    writeFileSync(join(dir, 'a.js'), 'let x = 2\n', 'utf8')

    const applied = await advanceDef2.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(applied.ok, false, 'a real edit after approval must invalidate it')
    assert.match(applied.reason, /does not cover the current artefact/)
    assert.equal(readFeatures(dir).features.features[0].passes, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a recorded PASS carries recheck fields and stays fresh for status and COMMIT/HANDOFF', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const def = buildAdvanceToolDefinition(options)
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir))

    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'x', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'pick' }, execFor(dir))
    const review = await reviewDef.execute({ feature: 'x', changed_files: ['a.js'] }, reviewExec)
    assert.equal(review.passed, true)
    const applied = await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(applied.ok, true, JSON.stringify(applied))

    const row = readFeatures(dir).features.features[0].evidence.at(-1)
    assert.deepEqual(row.files, ['a.js'])
    assert.equal(typeof row.fingerprint, 'string', 'the full fingerprint stays in the evidence')
    assert.equal(row.files_fingerprint, fingerprint(dir, ['a.js'], '', ''))
    assert.equal(typeof row.diff_hash, 'string')
    assert.equal(row.diff_hash.length, 64, 'the reviewed diff is carried as a hash, not duplicated')

    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.equal(status.reviewFreshness.state, 'fresh')
    assert.match(renderStatus(status), /review freshness: fresh/)
    // The advance surface reports the same freshness as status; a driver should not have to
    // wait for the transition refusal to learn that the evidence is stale.
    const advanceStatus = await def.execute({ action: 'status' }, execFor(dir))
    assert.equal(advanceStatus.reviewFreshness.state, 'fresh')

    const state = readState(dir).state
    writeState(dir, { ...state, phase: 'EVALUATE', feature_id: 'F001', bootstrapped: true })
    const commit = await def.execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))
    assert.equal(commit.ok, true, JSON.stringify(commit))
    assert.equal(commit.reviewFreshness.state, 'fresh')
    const handoff = await def.execute({ action: 'advance', to: 'HANDOFF' }, execFor(dir))
    assert.equal(handoff.ok, true, JSON.stringify(handoff))
    assert.equal(handoff.reviewFreshness.state, 'fresh')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an edit after the recorded PASS makes status stale and refuses COMMIT and HANDOFF', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const def = buildAdvanceToolDefinition(options)
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir))

    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'x', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'pick' }, execFor(dir))
    await reviewDef.execute({ feature: 'x', changed_files: ['a.js'] }, reviewExec)
    const applied = await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))
    assert.equal(applied.ok, true, JSON.stringify(applied))

    const reviewed = readFeatures(dir).features.features[0].evidence.at(-1).files_fingerprint
    writeFileSync(join(dir, 'a.js'), 'let x = 2\n', 'utf8')
    const current = fingerprint(dir, ['a.js'], '', '')

    const staleStatus = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.equal(staleStatus.reviewFreshness.state, 'stale')
    assert.match(renderStatus(staleStatus), /review freshness: STALE/)

    const state = readState(dir).state
    writeState(dir, { ...state, phase: 'EVALUATE', feature_id: 'F001', bootstrapped: true })
    const commit = await def.execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))
    assert.equal(commit.ok, false, 'a stale PASS must not reach COMMIT')
    assert.equal(commit.status, 'stale-review')
    assert.ok(commit.reason.includes(reviewed), 'the refusal names the reviewed fingerprint')
    assert.ok(commit.reason.includes(current), 'the refusal names the current fingerprint')
    assert.equal(readState(dir).state.phase, 'EVALUATE', 'a refused move must not advance the phase')

    writeState(dir, { ...readState(dir).state, phase: 'COMMIT' })
    const handoff = await def.execute({ action: 'advance', to: 'HANDOFF' }, execFor(dir))
    assert.equal(handoff.ok, false, 'a stale PASS must not reach HANDOFF either')
    assert.equal(handoff.status, 'stale-review')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HANDOFF refuses when an earlier reviewed feature is stale, not only the selected one', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const def = buildAdvanceToolDefinition(options)
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir))

    writeFileSync(join(dir, 'a.js'), 'let a = 1\n', 'utf8')
    writeFileSync(join(dir, 'b.js'), 'let b = 1\n', 'utf8')
    await def.execute(
      {
        action: 'advance',
        to: 'PLAN',
        features: [
          { id: 'F001', description: 'a', steps: ['a'], priority: 2 },
          { id: 'F002', description: 'b', steps: ['b'], priority: 1 },
        ],
      },
      execFor(dir),
    )

    // F001 is reviewed and committed; F002 becomes the selected feature.
    await def.execute({ action: 'pick' }, execFor(dir))
    await reviewDef.execute({ feature: 'a', changed_files: ['a.js'] }, reviewExec)
    assert.equal((await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))).ok, true)
    writeState(dir, { ...readState(dir).state, phase: 'EVALUATE' })
    assert.equal((await def.execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))).ok, true)
    writeState(dir, { ...readState(dir).state, phase: 'PICK', feature_id: null })
    assert.equal((await def.execute({ action: 'pick' }, execFor(dir))).feature.id, 'F002')
    await reviewDef.execute({ feature: 'b', changed_files: ['b.js'] }, reviewExec)
    assert.equal((await def.execute({ action: 'record-review', feature_id: 'F002' }, execFor(dir))).ok, true)
    writeState(dir, { ...readState(dir).state, phase: 'EVALUATE' })
    assert.equal((await def.execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))).ok, true)
    writeState(dir, { ...readState(dir).state, phase: 'COMMIT', feature_id: 'F002' })

    // Editing F001's reviewed file after its COMMIT must surface even though F002 is the
    // selected feature and its own review is fresh.
    writeFileSync(join(dir, 'a.js'), 'let a = 2\n', 'utf8')
    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.equal(status.reviewFreshness.state, 'stale')
    assert.match(renderStatus(status), /STALE for F001/)
    assert.doesNotMatch(renderStatus(status), /STALE for F002/)

    const handoff = await def.execute({ action: 'advance', to: 'HANDOFF' }, execFor(dir))
    assert.equal(handoff.ok, false, 'a stale earlier feature must refuse HANDOFF')
    assert.equal(handoff.status, 'stale-review')
    assert.deepEqual(handoff.staleFeatures, ['F001'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a stale review with no selected feature still refuses COMMIT', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const def = buildAdvanceToolDefinition(options)
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir))

    writeFileSync(join(dir, 'a.js'), 'let a = 1\n', 'utf8')
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'a', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    // record-review accepts an explicit feature id while state.feature_id is still null.
    await reviewDef.execute({ feature: 'a', changed_files: ['a.js'] }, reviewExec)
    assert.equal((await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))).ok, true)
    writeState(dir, { ...readState(dir).state, phase: 'EVALUATE', feature_id: null })
    writeFileSync(join(dir, 'a.js'), 'let a = 2\n', 'utf8')

    const commit = await def.execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))
    assert.equal(commit.ok, false, 'COMMIT must inspect every reviewed feature even with no selection')
    assert.equal(commit.status, 'stale-review')
    assert.deepEqual(commit.staleFeatures, ['F001'])
    assert.equal(readState(dir).state.phase, 'EVALUATE')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt FEATURES.json is UNKNOWN, not silently none', async () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, '.dsh', 'FEATURES.json'), '{ "features": [', 'utf8')
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.equal(status.reviewFreshness.state, 'unknown')
    assert.match(renderStatus(status), /review freshness: UNKNOWN/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('corrupt FEATURES and WORKFLOW evidence is UNKNOWN on advance and refuses COMMIT', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const def = buildAdvanceToolDefinition(options)

    writeFileSync(join(dir, '.dsh', 'FEATURES.json'), '{ "features": [', 'utf8')
    writeState(dir, { ...readState(dir).state, phase: 'EVALUATE', feature_id: 'F001' })

    const status = await def.execute({ action: 'status' }, execFor(dir))
    assert.equal(status.reviewFreshness.state, 'unknown')
    const commit = await def.execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))
    assert.equal(commit.ok, false)
    assert.equal(commit.status, 'unknown-review-evidence')
    assert.equal(commit.reviewFreshness.state, 'unknown')

    // The same must hold for an unreadable state file: a corrupt WORKFLOW.json cannot be
    // read as "no reviews" or as a fresh project.
    writeFileSync(join(dir, '.dsh', 'WORKFLOW.json'), '{"phase":"NOT_A_PHASE","history":[]}', 'utf8')
    const corruptState = await def.execute({ action: 'status' }, execFor(dir))
    assert.equal(corruptState.reviewFreshness.state, 'unknown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a fresh FAILED review says FAIL, not a passing fresh', async () => {
  const dir = makeProject()
  try {
    const options = { config: resolveConfig({}), ctx: null, services: null }
    const def = buildAdvanceToolDefinition(options)
    const { reviewDef, reviewExec } = reviewRig(options, execFor(dir), 5)

    writeFileSync(join(dir, 'a.js'), 'let a = 1\n', 'utf8')
    await def.execute(
      { action: 'advance', to: 'PLAN', features: [{ id: 'F001', description: 'a', steps: ['a'], priority: 1 }] },
      execFor(dir),
    )
    await def.execute({ action: 'pick' }, execFor(dir))
    const review = await reviewDef.execute({ feature: 'a', changed_files: ['a.js'] }, reviewExec)
    assert.equal(review.passed, false)
    await def.execute({ action: 'record-review', feature_id: 'F001' }, execFor(dir))

    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.equal(status.reviewFreshness.state, 'fresh')
    assert.match(renderStatus(status), /last verdict FAIL/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('legacy evidence is reported unknown by status and does not block COMMIT', async () => {
  const dir = makeProject({
    features: {
      features: [
        feature('F001', 1, {
          passes: true,
          evidence: [
            {
              type: 'review',
              at: '2020-01-01T00:00:00.000Z',
              passed: true,
              fingerprint: 'legacy-digest',
              files: ['a.js'],
            },
          ],
        }),
      ],
    },
  })
  try {
    writeFileSync(join(dir, 'a.js'), 'a', 'utf8')
    writeState(dir, {
      ...readState(dir).state,
      phase: 'EVALUATE',
      feature_id: 'F001',
      bootstrapped: true,
    })

    const options = { config: resolveConfig({}), ctx: null, services: null }
    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.equal(status.reviewFreshness.state, 'unknown', 'legacy evidence must never look fresh')
    assert.match(renderStatus(status), /review freshness: UNKNOWN/)

    const commit = await buildAdvanceToolDefinition(options).execute(
      { action: 'advance', to: 'COMMIT' },
      execFor(dir),
    )
    assert.equal(commit.ok, true, JSON.stringify(commit))
    assert.equal(commit.reviewFreshness.state, 'unknown', 'unknown is reported, not silently treated as fresh')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a malformed evidence row cannot crash status, its renderer, or the advance check', async () => {
  const dir = makeProject({
    features: { features: [{ id: 'F001', evidence: 'not an array', passes: true }] },
  })
  try {
    writeFileSync(join(dir, 'a.js'), 'a', 'utf8')
    writeState(dir, { ...readState(dir).state, phase: 'EVALUATE', feature_id: 'F001', bootstrapped: true })
    const options = { config: resolveConfig({}), ctx: null, services: null }

    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    assert.equal(status.reviewFreshness.state, 'unknown')
    assert.doesNotThrow(() => renderStatus(status))

    const commit = await buildAdvanceToolDefinition(options).execute(
      { action: 'advance', to: 'COMMIT' },
      execFor(dir),
    )
    assert.equal(commit.ok, true, JSON.stringify(commit))
    assert.equal(commit.reviewFreshness.state, 'unknown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workflow_status honours workspace_dir instead of silently dropping it', async () => {
  // The live run passed `workspace_dir` to workflow_status and the argument was discarded
  // with no error — the tool reported on the session cwd instead.
  const statusDef = buildToolDefinition({ config: resolveConfig({}), ctx: null, services: null })

  const dir = makeProject()
  const otherDir = makeProject()
  try {
    const viaArgument = await statusDef.execute({ workspace_dir: dir }, execFor(otherDir))
    assert.equal(viaArgument.project.projectDir, dir, 'workspace_dir must win over the session cwd')
    assert.match(viaArgument.diagnostics.workspaceSource, /workspace_dir/)

    // The parameter must be DECLARED, so the host does not drop it silently.
    assert.ok(
      statusDef.parameters.properties.workspace_dir,
      'workflow_status must declare workspace_dir in its schema',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
  }
})

test('state survives a round trip through the file', () => {
  const dir = makeProject()
  try {
    const initial = readState(dir)
    assert.equal(initial.present, false)
    assert.equal(initial.state.phase, 'INIT')

    writeState(dir, { ...initial.state, phase: 'BUILD', feature_id: 'F001', round: 2 })
    const reloaded = readState(dir)
    assert.equal(reloaded.present, true)
    assert.equal(reloaded.state.phase, 'BUILD')
    assert.equal(reloaded.state.feature_id, 'F001')
    assert.equal(reloaded.state.round, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt state file is reported, not silently reset to INIT', () => {
  const dir = makeProject()
  try {
    mkdirSync(join(dir, '.dsh'), { recursive: true })
    writeFileSync(join(dir, WORKFLOW_STATE_RELATIVE_PATH), '{ this is not json', 'utf8')
    const loaded = readState(dir)
    assert.ok(loaded.problems.length > 0, 'a corrupt file must be reported')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unknown phase in the state file is reported rather than coerced', () => {
  const dir = makeProject()
  try {
    mkdirSync(join(dir, '.dsh'), { recursive: true })
    writeFileSync(join(dir, WORKFLOW_STATE_RELATIVE_PATH), JSON.stringify({ phase: 'MADE_UP' }), 'utf8')
    const loaded = readState(dir)
    assert.ok(loaded.problems.some(p => /unknown phase/.test(p)), JSON.stringify(loaded.problems))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a features file with a non-array features field is reported', () => {
  const dir = makeProject()
  try {
    mkdirSync(join(dir, '.dsh'), { recursive: true })
    writeFileSync(join(dir, FEATURES_RELATIVE_PATH), JSON.stringify({ features: 'nope' }), 'utf8')
    const loaded = readFeatures(dir)
    assert.ok(loaded.problems.includes('features is not an array'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('emptyFeatures produces the documented contract shape', () => {
  const empty = emptyFeatures('a request')
  assert.equal(empty.schema_version, 1)
  assert.deepEqual(empty.features, [])
  assert.equal(empty.source_request, 'a request')
  assert.ok(empty.notes)
})

test('the features file is written atomically enough to be re-read', () => {
  const dir = makeProject()
  try {
    writeFeatures(dir, emptyFeatures('r'))
    const text = readFileSync(join(dir, FEATURES_RELATIVE_PATH), 'utf8')
    assert.equal(JSON.parse(text).source_request, 'r')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// the two report-accuracy findings of review round 2
// ---------------------------------------------------------------------------

test('the findings cap counts findings, not clean reviews', async () => {
  const dir = makeProject()
  try {
    writeFileSync(join(dir, 'a.js'), 'let x = 1\n', 'utf8')
    const row = (overrides) => ({ ...reviewedFeature(dir, ['a.js']).evidence[0], ...overrides })
    const features = []
    // Ten CLEAN reviews (`issues: []`, which record-review always writes now) …
    for (let index = 1; index <= 10; index += 1) {
      features.push(feature(`F${String(index).padStart(3, '0')}`, 1, { passes: true, evidence: [row({ issues: [] })] }))
    }
    // … and one real finding, deliberately LAST so counting the clean rows would push it out of
    // the 8-feature window and print a false "hidden findings" line.
    features.push(
      feature('F011', 1, {
        passes: true,
        evidence: [
          row({
            issues: [{ dimension: 'correctness', severity: 'minor', reachable: false, title: 'A real finding.' }],
          }),
        ],
      }),
    )
    writeFileSync(join(dir, FEATURES_RELATIVE_PATH), JSON.stringify({ features }, null, 2), 'utf8')
    const status = await buildToolDefinition({ config: resolveConfig({}), ctx: null, services: null }).execute(
      {},
      execFor(dir),
    )
    assert.equal(status.features.findingsTotal, 1, 'a clean review is not a feature with findings')
    assert.equal(status.features.findingsTruncated, false)
    const text = renderStatus(status)
    assert.match(text, /findings: F011 — 1 recorded finding\(s\)/)
    assert.doesNotMatch(text, /more feature\(s\) with recorded findings/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the advance surface judges staleness with the project classification, like status', async () => {
  const dir = projectWithFiles({ 'notes/data.json': '{"a":1}\n' })
  try {
    // `verification.nonExecutable` is the project saying this tree is data, so a changed file in
    // it is documentation-class. Passing no classification to the advance surface made it answer
    // "code changed" for the same record status called "documents only" (review round 2).
    writeFileSync(
      join(dir, '.dsh', 'workflow.yml'),
      'tier: standard\nverification:\n  policy: advisory\n  nonExecutable:\n    - notes\n',
      'utf8',
    )
    const features = { features: [reviewedFeature(dir, ['notes/data.json'])] }
    writeFileSync(join(dir, FEATURES_RELATIVE_PATH), JSON.stringify(features, null, 2), 'utf8')
    writeFileSync(join(dir, 'notes/data.json'), '{"a":2}\n', 'utf8')

    const options = { config: resolveConfig({}), ctx: null, services: null }
    const status = await buildToolDefinition(options).execute({}, execFor(dir))
    const advance = await buildAdvanceToolDefinition(options).execute({ action: 'status' }, execFor(dir))
    assert.deepEqual(status.reviewFreshness.staleKinds, { code: [], docs: ['F001'], unknown: [] })
    assert.deepEqual(
      advance.reviewFreshness.staleKinds,
      status.reviewFreshness.staleKinds,
      'the two surfaces must not disagree about the same stale record',
    )

    // AND THE SECOND CALL SITE TOO: the COMMIT/HANDOFF gate builds its own freshness view, and a
    // refusal that labels the record "code changed" while status says "documents only" is the same
    // contradiction one move later. Independent review of the follow-up found this line had no
    // covering test: reverting it left the whole suite green.
    const state = readState(dir).state
    writeState(dir, { ...state, phase: 'EVALUATE', feature_id: 'F001', bootstrapped: true })
    const commit = await buildAdvanceToolDefinition(options).execute({ action: 'advance', to: 'COMMIT' }, execFor(dir))
    assert.equal(commit.ok, false, 'a stale record must still refuse the move')
    assert.equal(commit.status, 'stale-review')
    assert.deepEqual(
      commit.reviewFreshness.staleKinds,
      status.reviewFreshness.staleKinds,
      'the COMMIT refusal must judge the record the same way status does',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

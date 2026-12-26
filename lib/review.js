/**
 * Independent review: the plugin's core value.
 *
 * WHY A SEPARATE CHILD AGENT
 * An agent cannot grade its own work. Anthropic's planner/generator/evaluator work
 * records the reason plainly: the generator "has a lens on its own output", misses
 * its own bugs, and declares success early. The only reliable signal comes from a
 * reviewer that did NOT write the artifact, started from a fresh context, and was
 * told to verify claims instead of trusting them.
 *
 * WHY THE SCORE IS NOT TAKEN ON FAITH
 * A child that reports `score: 9` while its own `mustPass` dimension sits at 4 is
 * contradictory. This module therefore recomputes the overall score from the
 * per-dimension values and enforces `mustPass` independently, so the gate cannot be
 * passed by an inflated headline number.
 *
 * DESIGN CONSTRAINTS FROM THE SERVICE
 *  - `subagents.start(name, request)` (older hosts) or
 *    `subagents.startActivation(spec)` (current hosts) resolves to a run whose
 *    `result` is a PROMISE; `run.dispose()` must always run, including on failure.
 *    The activation spec is FLAT: `prompt` and `parent` are top-level fields, not
 *    fields of a nested `request` (see the start-call comment in `runReview`).
 *  - `parent` is mandatory — the run cannot be established without a calling agent.
 *  - THE OUTPUT CONTRACT DIFFERS BETWEEN THE SUPPORTED HOST LINES, and the plugin
 *    selects it per call from the provider's own capabilities (never a version string):
 *    stable-tag DSH 0.3.0-rc.5 still advertises `capabilities.outputSchema === true`,
 *    so the request carries `outputSchema` and the terminal result returns
 *    `result.structured`; current DSH 0.4.0-alpha.2 removed both fields, so the
 *    request omits `outputSchema`, the prompt embeds the JSON contract, and the
 *    verdict is parsed from the final text blocks.
 *  - `stopReason === 'completed'` is the only success; every other reason means the
 *    child failed, was killed, or ran out of room, and must not be scored.
 *
 * @module src-12453345_-dsh-workflow/review
 */

import { readdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  SNAPSHOT_PRE_REVIEW_SWEEP_BUDGET_MS,
  createReviewSnapshot,
  discardReviewSnapshot,
  ensureCleanupRetry,
  sweepPendingSnapshotsAsync,
  verifyReviewSnapshot,
} from './review-sandbox.js'
import { registerReviewScope } from './review-scope.js'
import { oneLine } from './shared.js'
import { checkBar, describeValue, readEvaluatorGate, readStringList } from './gate.js'
import {
  CHANGE_CLASSES,
  DEFAULT_VERIFICATION,
  MAX_VERIFICATION_DEPTH,
  VERIFICATION_DEPTHS,
  MAX_SUBAGENT_DEPTH as DEFAULT_MAX_DEPTH,
  isChangeClass,
  normalisePath,
} from './config.js'

/** The dimensions a reviewer scores when the caller does not narrow them. */
export const DEFAULT_DIMENSIONS = Object.freeze([
  'correctness',
  'build',
  'tests',
  'regressions',
  'archFit',
  'legibility',
  'scope',
])

/** Dimensions that veto a pass when they fall below the bar. */
export const DEFAULT_MUST_PASS = Object.freeze(['correctness', 'build', 'regressions'])

/**
 * The single JSON Schema for a machine-checkable verdict, shared by both paths.
 *
 * A provider that advertises native structured output receives this as `outputSchema`;
 * on a provider that does not, the same schema is embedded in the reviewer prompt and
 * the final text is parsed against it. Keeping one constant is what stops the two
 * contracts from drifting apart.
 */
export const REVIEW_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    perDimension: {
      type: 'array',
      description: 'One entry per dimension you were asked to score.',
      items: {
        type: 'object',
        properties: {
          dimension: { type: 'string' },
          score: { type: 'number', description: '0-10 for this dimension.' },
          rationale: { type: 'string', description: 'One or two sentences of evidence.' },
        },
        required: ['dimension', 'score', 'rationale'],
        additionalProperties: false,
      },
    },
    issues: {
      type: 'array',
      description:
        'Concrete defects. Each must be actionable and located, and each must declare whether a ' +
        'REAL call sequence reaches it.',
      items: {
        type: 'object',
        properties: {
          where: { type: 'string', description: 'File path and line, or the exact failing command.' },
          what: { type: 'string', description: 'What is wrong.' },
          fix: { type: 'string', description: 'The smallest change that would fix it.' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          // WHICH DIMENSION THIS DEFECT DAMAGES. Required for a defect that justifies holding
          // a veto dimension below the bar: the framework checks that a below-bar veto
          // dimension has at least one reachable issue naming it, and a rating without a
          // named cause is treated as an opinion rather than evidence.
          dimension: {
            type: 'string',
            description:
              'The scored dimension this defect damages, e.g. "correctness" or "regressions". ' +
              'Required when the defect is why a veto dimension falls below the bar.',
          },
          // REACHABILITY IS REQUIRED, and it is what keeps the gate terminating.
          //
          // Without it the review could not converge: an issue's severity is judged by the
          // reviewer, any below-bar veto dimension fails the round, and there is always one
          // more shape a hand-written payload could have. A live loop therefore spent three
          // rounds on findings the reviewer itself labelled "not reachable from the
          // plugin's own code paths" — real observations, but not reasons to fail the work.
          reachable: {
            type: 'boolean',
            description:
              'true only if you can name a concrete sequence of user or tool actions that reaches ' +
              'this defect in normal operation. A shape only a hand-written payload could produce ' +
              'is NOT reachable. Unreachable issues are recorded but never lower a score or block delivery.',
          },
          reach: {
            type: 'string',
            description:
              'When reachable: the exact sequence that triggers it (the tool call, the config that ' +
              'must be set, the input that must be supplied). When unreachable: say why it cannot be ' +
              'reached in normal operation.',
          },
        },
        required: ['where', 'what', 'fix', 'severity', 'reachable', 'reach'],
        additionalProperties: false,
      },
    },
    verified: {
      type: 'array',
      description: 'What you actually checked yourself, and how. Do not list what you merely read.',
      items: { type: 'string' },
    },
    observations: {
      type: 'array',
      description:
        'Things worth noting that are NOT defects: unreachable shapes, style preferences, latent ' +
        'follow-ups, ideas for later. These never affect the verdict. Put anything here rather than ' +
        'lowering a score for it.',
      items: { type: 'string' },
    },
    recommendation: { type: 'string' },
  },
  required: ['perDimension', 'issues'],
  additionalProperties: false,
})

// ---------------------------------------------------------------------------
// schema validation of the raw reviewer output
// ---------------------------------------------------------------------------
//
// THE SCHEMA ABOVE IS THE CONTRACT; THIS IS THE PLUGIN-SIDE CHECK OF IT.
//
// The alpha text path has no host that enforces `outputSchema`, so without this the only
// thing between a reviewer's prose-shaped object and `decideVerdict` was `normaliseReview`'s
// coercions: an unknown severity became `major`, a missing string became `''`, and an
// invented top-level field was silently ignored. A payload could therefore look sufficient
// to the score gate while violating the contract the prompt asked for. Validation now runs
// on the RAW parsed object first and fails closed; nothing malformed is coerced into a pass.
//
// The validator deliberately implements only the JSON Schema subset REVIEW_OUTPUT_SCHEMA
// actually uses (type, properties, required, additionalProperties: false, items, enum) and
// adds NO constraint the schema does not state — in particular there is no invented score
// range and no optional field is required.

/** Violations kept per validation; enough to diagnose, bounded so a hostile payload cannot flood a report. */
const MAX_SCHEMA_ERRORS = 20
const SCHEMA_PATH_CAP = 120
const SCHEMA_MESSAGE_CAP = 200
/** Violations quoted back to a retrying reviewer; the prompt stays concise. */
const MAX_CORRECTION_ERRORS = 8

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function describeReceivedValue(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return `number (${String(value)})`
  return typeof value
}

/** One-line, length-capped untrusted text for a violation or a prompt line. */
function boundedSchemaText(value, cap) {
  const text = String(value).replace(/[\r\n\u2028\u2029]+/g, ' ')
  return text.length > cap ? `${text.slice(0, Math.max(0, cap - 1))}…` : text
}

const SCHEMA_TYPE_LABEL = Object.freeze({
  object: 'a plain object',
  array: 'an array',
  string: 'a string',
  number: 'a finite number',
  boolean: 'a boolean',
})

function valueMatchesSchemaType(type, value) {
  switch (type) {
    case 'object':
      return isPlainObject(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'boolean':
      return typeof value === 'boolean'
    default:
      // A type keyword this validator does not understand cannot be checked, so it is not passed.
      return false
  }
}

/**
 * Validate one raw reviewer payload against the semantics `REVIEW_OUTPUT_SCHEMA` uses.
 *
 * Pure and exported so the check can be unit-tested directly and reused without the run loop.
 * It does not parse text and does not normalise: the caller hands it the already-parsed raw
 * value. Every violation is reported with a bounded `path` (`$`, `$.issues[0].severity`, ...)
 * and `message`; at most {@link MAX_SCHEMA_ERRORS} are returned. Non-finite numbers are
 * invalid, an unknown property is invalid at every object level the schema closes, and a
 * missing required field is invalid — but a score outside any invented range is not, because
 * the schema declares none.
 *
 * @param value - the raw parsed reviewer output (object from `result.structured` or final text).
 * @returns `{ valid, errors: [{ path, message }] }`; `valid` is true only with zero violations.
 */
export function validateReviewOutput(value) {
  const errors = []
  const push = (path, message) => {
    if (errors.length >= MAX_SCHEMA_ERRORS) return
    errors.push({
      path: boundedSchemaText(path, SCHEMA_PATH_CAP),
      message: boundedSchemaText(message, SCHEMA_MESSAGE_CAP),
    })
  }
  const visit = (schema, current, path) => {
    if (errors.length >= MAX_SCHEMA_ERRORS) return
    if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
      push(path, 'the schema has no usable definition for this value; refusing to accept what cannot be checked')
      return
    }
    const type = schema.type
    if (typeof type !== 'string' || !Object.hasOwn(SCHEMA_TYPE_LABEL, type)) {
      push(path, `the schema declares an unsupported type ${JSON.stringify(type)}; failing closed`)
      return
    }
    if (!valueMatchesSchemaType(type, current)) {
      push(path, `expected ${SCHEMA_TYPE_LABEL[type]}, received ${describeReceivedValue(current)}`)
      return
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(current)) {
      push(path, `must be one of ${schema.enum.map(item => JSON.stringify(item)).join(', ')}`)
      return
    }
    if (type === 'object') {
      const properties =
        schema.properties !== null && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
          ? schema.properties
          : {}
      const required = Array.isArray(schema.required) ? schema.required : []
      for (const name of required) {
        if (!Object.hasOwn(current, name)) {
          push(`${path}.${name}`, `required property "${name}" is missing`)
        }
      }
      if (schema.additionalProperties === false) {
        for (const name of Object.keys(current)) {
          if (!Object.hasOwn(properties, name)) {
            push(`${path}.${name}`, `unknown property "${name}" is not allowed (additionalProperties is false)`)
          }
        }
      }
      for (const [name, child] of Object.entries(properties)) {
        if (Object.hasOwn(current, name)) visit(child, current[name], `${path}.${name}`)
        if (errors.length >= MAX_SCHEMA_ERRORS) return
      }
      return
    }
    if (type === 'array' && schema.items !== undefined) {
      for (let index = 0; index < current.length; index += 1) {
        visit(schema.items, current[index], `${path}[${index}]`)
        if (errors.length >= MAX_SCHEMA_ERRORS) return
      }
    }
  }
  visit(REVIEW_OUTPUT_SCHEMA, value, '$')
  return { valid: errors.length === 0, errors }
}

/**
 * Whether the selected provider advertises native structured output.
 *
 * VERIFIED HOST FACTS (2026-12-26):
 *  - stable-tag DSH 0.3.0-rc.5: the default `spawn` provider advertises
 *    `capabilities.outputSchema === true`, accepts `outputSchema` on the start request,
 *    and returns `result.structured`;
 *  - DSH 0.4.0-alpha.2: `outputSchema` and `structured` were removed; `spawn` advertises
 *    only `agentOptions`, `agentPreset` and `depthLimit`, and the result is final text.
 *
 * The rule is the provider's own advertisement, not a DSH version string. A missing
 * service, provider, capability map or flag means the newer text-only protocol, and a
 * throwing `getProvider` is treated the same way rather than crashing the review before
 * the start call can report its own clearer error.
 *
 * @param subagents - the host subagents service.
 * @param provider - the provider name selected for the review.
 * @returns true only when the provider explicitly advertises `outputSchema`.
 */
export function providerSupportsStructuredOutput(subagents, provider = 'spawn') {
  try {
    if (typeof subagents?.getProvider !== 'function') return false
    const descriptor = subagents.getProvider(provider)
    return descriptor?.capabilities?.outputSchema === true
  } catch {
    return false
  }
}

/**
 * Summarise the schema's required and optional fields for the prompt-embedded contract.
 * Generated from REVIEW_OUTPUT_SCHEMA so the prose can never drift from the schema.
 */
function describeSchemaFields(schema) {
  const properties =
    schema?.properties !== null && typeof schema?.properties === 'object'
      ? schema.properties
      : {}
  const required = Array.isArray(schema?.required) ? schema.required : []
  const list = names => names.map(name => `\`${name}\``).join(', ') || 'none'
  const lines = [
    `Top-level fields: required — ${list(required)}; optional — ${list(
      Object.keys(properties).filter(name => !required.includes(name)),
    )}.`,
  ]
  for (const [name, definition] of Object.entries(properties)) {
    if (definition?.type !== 'array' || definition?.items?.type !== 'object') continue
    const itemProperties =
      definition.items.properties !== null && typeof definition.items.properties === 'object'
        ? definition.items.properties
        : {}
    const itemRequired = Array.isArray(definition.items.required) ? definition.items.required : []
    lines.push(
      `Each \`${name}\` entry: required — ${list(itemRequired)}; optional — ${list(
        Object.keys(itemProperties).filter(field => !itemRequired.includes(field)),
      )}.`,
    )
  }
  return lines
}

/**
 * Build the reviewer's prompt.
 *
 * The reviewer is told to distrust this text. A summary supplied by the author is
 * evidence of intent, never evidence of behaviour, and a reviewer that simply
 * agrees with it adds cost without adding safety.
 *
 * On a provider without native structured output (`nativeStructuredOutput: false`), the
 * prompt ends with a required final-response section generated from REVIEW_OUTPUT_SCHEMA.
 * On a provider that advertises it (the default, matching the stable contract), that
 * section is deliberately NOT rendered: those hosts expect the model to call the host
 * `structured_output` tool, and telling it to answer in raw JSON instead could make the
 * host reject an uncaptured structured run.
 *
 * @param options - the claim under review.
 * @returns one text block.
 */
export function buildReviewPrompt(options) {
  const {
    feature,
    acceptance = [],
    changedFiles = [],
    diff,
    sensors = [],
    round = 1,
    maxRounds = 3,
    dimensions = DEFAULT_DIMENSIONS,
    mustPass = DEFAULT_MUST_PASS,
    bar = 8,
    workspaceDir,
    sandboxed = false,
    nativeStructuredOutput = true,
    verification,
    gitChanges,
    // Only set on a retry after a completed attempt whose final message was rejected
    // (unparseable or schema-invalid). Absent on the first attempt, so its prompt is unchanged.
    retryFeedback,
  } = options

  const lines = [
    'You are an INDEPENDENT REVIEWER. You did not write this work and you owe its author nothing.',
    '',
    'Your job is to find out whether the work is actually correct — not to confirm that it looks',
    'plausible. Treat everything below as a CLAIM to be tested, not as fact. If a claim cannot be',
    'verified, say so and score the dimension accordingly.',
    '',
  ]

  // THE DEPTH IS PART OF THE CLAIM, so the reviewer is told it and told what it skipped. An
  // independent reviewer that does not know which harnesses were run cannot judge whether the
  // verification was adequate to the risk — and a shallow depth is exactly the thing worth a
  // second opinion, which is why a skipped harness is listed here rather than left implicit.
  if (verification !== null && typeof verification === 'object' && !Array.isArray(verification)) {
    const className = typeof verification.class === 'string' ? verification.class : '(unresolved)'
    const depth = Number.isInteger(verification.depth) ? verification.depth : null
    lines.push('## Verification depth this work was classified under', '')
    lines.push(
      `class "${className}", depth ${depth ?? 'unresolved'}${
        typeof verification.depthLabel === 'string' ? ` (${verification.depthLabel})` : ''
      }.`,
    )
    const skipped = Array.isArray(verification.skipped) ? verification.skipped : []
    lines.push(
      skipped.length > 0
        ? `Deliberately skipped at this depth: ${skipped.join('; ')}.`
        : 'Nothing was deliberately skipped at this depth.',
    )
    if (verification.refused === true) {
      const enforced = verification.policy === 'enforced'
      lines.push(
        (enforced
          ? `THE AUTHOR'S CLASS WAS REFUSED as contradicted by the change itself: `
          : `THE AUTHOR'S CLASS WAS CONTRADICTED (policy ${verification.policy ?? 'off'}: reported, ` +
            `not blocking; enforced would refuse): `) +
          `${typeof verification.refusal === 'string' ? verification.refusal : 'no reason recorded'}. ` +
          'Treat the class above as the one that applies, not the one that was claimed.',
      )
    }
    lines.push(
      'Judge the work at the depth it was actually given. If the class is too shallow for what the',
      'diff does, say so as an issue and cite the dimension it damages — that is a finding about the',
      'process, and it is in scope.',
      '',
    )
  }

  lines.push('## What is claimed', '', feature ? String(feature) : '(no description supplied)', '')

  if (acceptance.length) {
    lines.push('## Acceptance criteria the work claims to meet', '')
    for (const item of acceptance) lines.push(`- ${item}`)
    lines.push('')
  }

  if (changedFiles.length) {
    // The heading follows what the list IS. Once git has contributed paths it is no longer only
    // "what the author says changed", and a reviewer who reads it that way would discount
    // exactly the files the cross-check was added to surface.
    const gitAdded =
      gitChanges?.checked === true &&
      Array.isArray(gitChanges?.missing) &&
      gitChanges.missing.length > 0
    lines.push(gitAdded ? '## Files this change covers (declared plus git-reported)' : '## Files the author says changed', '')
    for (const file of changedFiles) lines.push(`- ${file}`)
    lines.push('')
  }

  // THE DECLARATION IS A CLAIM; THE WORKING TREE IS EVIDENCE. When the project is a git
  // checkout the caller's list was compared with `git status`, and the reviewer is told which
  // of the two happened. A reviewer that is not told the list was incomplete cannot judge
  // whether the review covered the artefact, and a reviewer told "git agrees" when git was
  // never consulted would be the worst of both.
  if (gitChanges !== null && typeof gitChanges === 'object' && !Array.isArray(gitChanges)) {
    const checked = gitChanges.checked === true
    const complete = gitChanges.complete !== false
    const missing = Array.isArray(gitChanges.missing) ? gitChanges.missing : []
    const unused = Array.isArray(gitChanges.unused) ? gitChanges.unused : []
    const excluded = Array.isArray(gitChanges.excluded) ? gitChanges.excluded : []
    const untracked = Array.isArray(gitChanges.untracked) ? gitChanges.untracked : []
    const deleted = Array.isArray(gitChanges.deleted) ? gitChanges.deleted : []
    lines.push('## Git cross-check of the changed-file list', '')
    // ONE FACT, ONE PLACE. Whether a file list was rendered is decided by the SAME array that
    // decides whether this section can say "the list above". Step 4 was fixed to branch on it,
    // but this section still said "the list above" for an explicitly EMPTY `changed_files`
    // (accepted by the schema) with a live git audit — a prompt pointing at a section it had not
    // rendered, found by the 2026-11-01 re-review.
    const hasList = Array.isArray(changedFiles) && changedFiles.length > 0
    if (checked) {
      // A CAPPED SCAN IS NOT A CLEARANCE. If the comparison stopped at the path cap, the list
      // below covers only the compared slice; telling the reviewer "the list above was
      // incomplete" (or worse, nothing) would let it treat an unchecked path as clear.
      if (!complete) {
        lines.push(
          'THE COMPARISON WAS INCOMPLETE — ' +
            String(gitChanges.reason ?? 'only part of the working tree was compared').slice(0, 400) +
            '. The paths listed below are only those inside the compared slice; a changed path ' +
            'beyond the cap was NEVER checked, so do not treat this list as the whole change.',
        )
        lines.push('')
      }
      if (!hasList) {
        lines.push(
          missing.length === 0
            ? complete
              ? 'No file list was supplied, so there was nothing to omit; git reports no changed path.'
              : 'No file list was supplied, so there was nothing to omit inside the compared slice — ' +
                'and that is not a statement about the paths outside it.'
            : 'NO FILE LIST WAS SUPPLIED. git reports these changed paths; they are the scope ' +
              'evidence the verification depth was classified from, and they are part of what this ' +
              'review covers:',
        )
      } else {
        lines.push(
          missing.length === 0
            ? complete
              ? 'git reports no changed path that the list above omits.'
              : 'No path inside the compared slice was omitted from the list above, and that is not ' +
                'a statement about the paths outside it.'
            : 'THE LIST ABOVE WAS INCOMPLETE. git reports these changed paths, which the author ' +
              'did not declare; they were added to the evidence the verification depth was ' +
              'classified from, and they are part of what this review covers:',
        )
      }
      for (const file of missing) lines.push(`- ${String(file).slice(0, 200)}`)
      lines.push('')
      if (untracked.length > 0) {
        // EVIDENCE, NOT FINGERPRINT. The reviewer must read them as part of the change; a later
        // reader must not treat deleting one as tampering with the reviewed artefact.
        lines.push(
          'Untracked additions git also reports (evidence for the class and part of this review, ' +
            'but deliberately NOT part of the durable reviewed fingerprint — a scratch file may be ' +
            'deleted without making this verdict stale):',
        )
        for (const file of untracked) lines.push(`- ${String(file).slice(0, 200)}`)
        lines.push('')
      }
      if (deleted.length > 0) {
        // EVIDENCE, NOT FINGERPRINT, AND THE DELETION IS PART OF THE CHANGE. A reviewer told
        // only about the surviving paths would not know the change removes a file; a reader who
        // found the deletion in the durable fingerprint would have a verdict that can never be
        // rechecked, because the path cannot be read again. Both facts are stated.
        lines.push(
          'Tracked paths git reports as DELETED (they are part of the change this review covers, ' +
            'but deliberately NOT part of the durable reviewed fingerprint — a deleted path cannot ' +
            'be re-read, so binding a digest to it would make every later recheck UNKNOWN; assess ' +
            'the removal itself and any code that still refers to it):',
        )
        for (const file of deleted) lines.push(`- ${String(file).slice(0, 200)}`)
        lines.push('')
      }
      if (unused.length > 0) {
        lines.push(
          'Declared but not reported by git (these may belong to an earlier commit, so their ' +
            'absence here is not an accusation — but do not assume the list is complete):',
        )
        for (const file of unused) lines.push(`- ${String(file).slice(0, 200)}`)
        lines.push('')
      }
    } else {
      lines.push(
        'NOT CHECKED — ' +
          String(gitChanges.reason ?? 'the working tree could not be read').slice(0, 400) +
          (hasList
            ? '. The list above is the caller\u2019s claim and nothing independently verified it, so ' +
              'read the files themselves before trusting it.'
            : '. No file list was supplied either, so nothing independently verified the scope: ' +
              'read the files themselves before trusting that the change is complete.'),
        '',
      )
    }
    if (excluded.length > 0) {
      lines.push(
        `Framework state excluded from the comparison (not code): ${excluded
          .slice(0, 8)
          .map(file => String(file).slice(0, 120))
          .join(', ')}`,
        '',
      )
    }
  }

  if (diff) {
    lines.push('## Diff as reported by the author', '', '```diff', String(diff).slice(0, 60000), '```', '')
  }

  if (sensors.length) {
    lines.push('## Computational checks the author says passed', '')
    for (const sensor of sensors) {
      lines.push(`- ${sensor.type ?? 'check'}: ${sensor.ok === false ? 'FAILED' : 'passed'}${sensor.detail ? ` — ${sensor.detail}` : ''}`)
    }
    lines.push('')
  }

  // THE REVIEWER IS TOLD WHERE ITS WORKSPACE IS — AND WHAT IT IS NOT.
  //
  // This section is NOT the guard. Measured on this host (2026-10-25): a child inherits
  // the parent's working directory and file policy, so a `cwd` in the spawn request does
  // not move its sandbox root and a write into the real project still succeeds. The
  // mechanism is the snapshot fence in `runReview`; this text is defence in depth, and
  // the prompt says so rather than implying a rule that is only a request.
  if (sandboxed) {
    // EXACTLY WHAT THE FENCE COVERS. The old sentence said "any path you delete there is restored
    // from the snapshot", which stopped being true when exclusions were added: a path under an
    // excluded directory is neither snapshotted nor restored. The reviewer is the one agent that
    // can write into the real project, so the prompt must not promise more than the mechanism
    // does — it names the scope and, when there is one, the exclusion.
    const exclusionPatterns = Array.isArray(options.snapshotExclude?.patterns)
      ? options.snapshotExclude.patterns.filter(pattern => typeof pattern === 'string')
      : []
    lines.push(
      '## Your workspace',
      '',
      `A DISPOSABLE COPY of the project under review is at: ${workspaceDir}`,
      'Review that copy. The real project was snapshotted before you started and is verified when you',
      'finish: every path that IS IN THE SNAPSHOT is restored, and a review that changes the real',
      'project is failed no matter what score it reaches.',
      ...(exclusionPatterns.length > 0
        ? [
            '',
            `The snapshot deliberately EXCLUDES these configured paths: ${exclusionPatterns.join(', ')}.`,
            'They are neither snapshotted nor restored, and a change of yours under one of them would not',
            'be detected — do not rely on the fence there.',
          ]
        : []),
      '',
      'Do not create a directory junction, symbolic link, hardlink or any other reparse point to any path.',
      'Do not delete, move, rename or write anything outside that copy. Scratch files belong inside the copy',
      'or not at all.',
      '',
      'When you run a shell command against that copy, you may pass the copy path as the shell tool\u2019s',
      '`workdir`/`cwd` parameter: while this review is running, the plugin registers that disposable copy',
      'as this reviewer child\u2019s project-local workspace for the approval gate. Approval can still',
      'refuse a call that is risky or names paths outside the copy; the approval policy itself is unchanged.',
      '',
    )
  }

  lines.push(
    '## How to work',
    '',
    sandboxed
      ? `The project copy is at: ${workspaceDir}`
      : workspaceDir
        ? `The project is at: ${workspaceDir}`
        : 'The project is the current working directory.',
    '',
    '1. READ THE ACTUAL FILES. The diff above may be incomplete or wrong.',
    '2. RUN THE PROJECT\u2019S OWN CHECKS where they exist (tests, typecheck, build). Quote the real output.',
    '3. TRY TO FALSIFY. Look for the case the author did not consider, the boundary, the error path.',
    // THE INSTRUCTION MUST NOT POINT AT A SECTION THAT IS NOT THERE. The file list is only
    // rendered when `changed_files` is non-empty (see the heading above), so a reviewer given a
    // diff and no list was told to compare git against "the files the author listed above" — with
    // nothing above, the step was unsatisfiable and a careful reviewer had to guess whether the
    // list had been omitted or was simply empty.
    ...(changedFiles.length
      ? [
          '4. RUN `git status --porcelain` IN THE PROJECT and compare it with the files the author listed above.',
          'Any changed path that is missing from that list is an issue: report the path and the dimension the',
          'omission damages (scope, tests, correctness). If the project is not a git checkout, say so instead of',
          'assuming the author\u2019s list is complete.',
        ]
      : [
          '4. RUN `git status --porcelain` IN THE PROJECT and read what it reports: no file list was supplied, so',
          'git is the only scope evidence here. Any changed path it reports is an issue: report the path and the',
          'dimension the omission damages (scope, tests, correctness). If the project is not a git checkout, say',
          'so instead of assuming the change is complete.',
        ]),
    '5. Do not fix anything. Report only.',
    '6. If you cannot verify a claim, say so. Silence is not a pass.',
    '',
    '## Scoring',
    '',
    `Score each dimension 0-10. A dimension is a PASS at ${bar} or above.`,
    '',
  )
  for (const dimension of dimensions) {
    lines.push(`- ${dimension}${mustPass.includes(dimension) ? '  ** veto — below the bar fails the review outright **' : ''}`)
  }
  lines.push(
    '',
    `These dimensions veto a pass: ${mustPass.join(', ')}. A high average cannot compensate for a`,
    'failed veto dimension.',
    '',
    `This is review round ${round} of at most ${maxRounds}. If earlier defects were reported and`,
    'are still present, say so explicitly rather than re-describing them loosely.',
    '',
    'Report every defect with its exact location (file and line, or the failing command) and the',
    'smallest fix. An issue whose location is vague cannot be acted on and will be discounted.',
    '',
    '## Reachability — READ THIS BEFORE SCORING',
    '',
    'Every issue must declare `reachable` and explain `reach`.',
    '',
    '- `reachable: true` means you can name a concrete sequence of user or tool actions that hits the',
    '  defect in NORMAL operation: the tool call, the configuration that must be set, the input that',
    '  must be supplied.',
    '- A shape that only a hand-written payload, a synthetic object, or a hostile caller could produce',
    '  is `reachable: false`. So is anything whose only trigger is a service that never returns.',
    '- **Only a reachable defect may lower a veto dimension below the bar, or block delivery.**',
    '- Unreachable findings still belong in the report: list them under `observations`, or as issues',
    '  with `reachable: false`. They are recorded and shown to the human. They do not fail the work.',
    '',
    'This is not a loophole and it is not leniency. Failing a round over a defect no call sequence',
    'reaches costs the budget that would have found the next real one, and this project has real ones',
    'to find. Judge what the code does when people use it.',
    '',
    'Do not manufacture severity to be taken seriously. A review that reports only unreachable',
    'problems as blockers is a failed review, not a rigorous one.',
  )

  if (nativeStructuredOutput === false) {
    lines.push(
      '',
      '## Required final response',
      '',
      'Your FINAL ASSISTANT MESSAGE must be ONE raw JSON object and nothing else. Do not write any',
      'prose before or after it, do not wrap it in a Markdown code fence, and do not call a',
      'submission or structured-output tool — this host does not provide one. The object must match',
      'this JSON Schema (shown fenced here only for readability):',
      '',
      '```json',
      JSON.stringify(REVIEW_OUTPUT_SCHEMA, null, 2),
      '```',
      '',
      'Field requirements (generated from that schema):',
      ...describeSchemaFields(REVIEW_OUTPUT_SCHEMA).map(line => `- ${line}`),
      '',
      'A final message that is prose, mixes prose with the JSON, or cannot be parsed as JSON is a',
      'FAILED review. A prose message that says "pass" is NOT a pass. Only the JSON verdict is',
      'scored.',
    )
    // CORRECTIVE FEEDBACK, ONLY ON A RETRY. A previous completed attempt whose final message
    // was rejected gets one fresh child with the same request plus the bounded reason — never
    // its unvalidated scores. The first attempt has no `retryFeedback`, so its prompt is
    // byte-identical to the single-attempt prompt.
    const correction = renderRetryFeedback(retryFeedback)
    if (correction !== null) lines.push('', ...correction)
  }

  return lines.join('\n')
}

/**
 * Render the bounded correction section appended to a retrying reviewer's prompt.
 *
 * Only the rejection is repeated back: the parse error, or at most
 * {@link MAX_CORRECTION_ERRORS} schema paths/messages. The rejected reply's text and its
 * unvalidated scores are deliberately NOT quoted, so the fresh reviewer cannot anchor on
 * them or treat any of them as accepted. Anything outside the two known kinds renders
 * nothing, keeping the prompt honest rather than inventing a correction.
 *
 * @param retryFeedback - `{ kind: 'unparseable' }` or `{ kind: 'schema-invalid', errors, omitted }`.
 * @returns prompt lines, or null when there is nothing valid to render.
 */
function renderRetryFeedback(retryFeedback) {
  if (retryFeedback === null || typeof retryFeedback !== 'object' || Array.isArray(retryFeedback)) {
    return null
  }
  const lines = ['## Correction required — the previous final message was REJECTED', '']
  if (retryFeedback.kind === 'unparseable') {
    lines.push(
      'A previous reviewer attempt completed, but its FINAL ASSISTANT MESSAGE was rejected: it was not one',
      'raw JSON object and nothing else (it was empty, prose, mixed with prose, malformed JSON, or not a JSON',
      'object).',
    )
  } else if (retryFeedback.kind === 'schema-invalid') {
    const errors = Array.isArray(retryFeedback.errors)
      ? retryFeedback.errors.slice(0, MAX_CORRECTION_ERRORS)
      : []
    const omitted =
      Number.isInteger(retryFeedback.omitted) && retryFeedback.omitted > 0 ? retryFeedback.omitted : 0
    lines.push(
      'A previous reviewer attempt completed, but its FINAL ASSISTANT MESSAGE was rejected: it parsed as JSON',
      'but violated REVIEW_OUTPUT_SCHEMA at:',
      // Not wrapped in Markdown backticks: a path/message is untrusted text derived from the
      // rejected payload, and a backtick inside it must not be able to reshape the prompt.
      ...errors.map(
        error =>
          `- ${boundedSchemaText(error?.path ?? '$', SCHEMA_PATH_CAP)}: ` +
          boundedSchemaText(error?.message ?? 'invalid', SCHEMA_MESSAGE_CAP),
      ),
    )
    if (omitted > 0) {
      lines.push(`- (+${omitted} more violation(s) not listed; the whole object must satisfy the schema)`)
    }
  } else {
    return null
  }
  lines.push(
    '',
    'Do not reuse, guess or adjust scores from the rejected message. Produce the complete review fresh from',
    'your own checks.',
    'Your FINAL ASSISTANT MESSAGE must be ONE raw JSON object and nothing else: no prose before or after it, no',
    'Markdown code fence, and no submission or structured-output tool call. It must satisfy every requirement of',
    'the schema above, including `required` fields and `additionalProperties: false` at every object level.',
  )
  return lines
}

/**
 * Recompute an overall score from per-dimension values.
 *
 * @param entries - `[{ dimension, score }]`.
 * @returns the mean over scored dimensions, or undefined when nothing was scored.
 */
export function aggregateScore(entries) {
  const scores = entries
    .map(entry => Number(entry?.score))
    .filter(score => Number.isFinite(score))
  if (scores.length === 0) return undefined
  return scores.reduce((sum, score) => sum + score, 0) / scores.length
}

/**
 * Decide whether one review result passes.
 *
 * The verdict is computed here, never read from the child, so an inflated headline
 * score cannot override a failed veto dimension.
 *
 * DUPLICATE DIMENSIONS ARE A BYPASS, AND ARE HANDLED AS SUCH.
 * An earlier version filled `byDimension` with `Map.set`, so the LAST entry won while
 * `aggregateScore` averaged EVERY entry. A payload of
 * `[{correctness: 3}, ...six 10s..., {correctness: 10}]` therefore reported
 * `passed: true, overall: 9.13` while correctness had been scored 3 — exactly the
 * "inflated headline overrides a failed veto" outcome this function exists to
 * prevent. Two independent defences now apply:
 *
 *  1. the map keeps the LOWEST score for each dimension, so a later optimistic
 *     repeat cannot erase an earlier pessimistic one; and
 *  2. a repeated dimension is reported as a defect in its own right, because a
 *     self-contradicting payload is not evidence of anything.
 *
 * The overall score is then recomputed from the deduplicated map, so the same score
 * drives both the mean and the veto.
 *
 * @param result - normalised review result.
 * @param options - the gate.
 * @returns the verdict with the reason it was reached.
 */
export function decideVerdict(result, options) {
  const { bar = 8, mustPass = DEFAULT_MUST_PASS, dimensions = DEFAULT_DIMENSIONS } = options

  // This is an exported entry point, so it must fail closed on its own terms rather
  // than relying on `runReview` to have validated the gate first. The rule itself lives
  // in lib/gate.js so this check cannot drift from the one the writer and the panel use.
  const usableBar = checkBar(bar ?? 8)
  if (!usableBar.ok) {
    return {
      passed: false,
      overall: null,
      bar: null,
      failedVeto: [],
      missing: [],
      duplicates: [],
      blockers: 0,
      reason: `the bar is unusable (${describeValue(bar)}): ${usableBar.detail}; a gate that cannot be evaluated fails closed`,
    }
  }
  const effectiveBar = usableBar.value

  // The list rules come from lib/gate.js too. This function previously re-derived them
  // (`Array.isArray(x) ? x : DEFAULT`), which silently normalised a non-array AND an
  // empty array to the defaults — so `mustPass: 'correctness'`, `{}`, `42`, `true` and
  // `[]` all produced `passed: true` here while `readEvaluatorGate` refuses every one of
  // them. That is the exact "silent normalisation" class this round set out to remove,
  // and it was sitting on one of the four surfaces claimed to route through the shared
  // validator. An undefined/null list still takes the defaults, which is the documented
  // "unset" meaning.
  //
  // `allowEmpty` MUST match `readEvaluatorGate`, and it did not: that function passes
  // `{ allowEmpty: true }` for `mustPass` while this call omitted it, so a project whose
  // `.dsh/workflow.yml` says `mustPass: []` — schema-legal, blessed by `configWarnings`,
  // and reported healthy by `workflow_status` — failed EVERY review with the reason "an
  // empty list, so no dimension would ever be scored" (which is also the wrong
  // explanation for this list: an empty veto set scores everything and vetoes nothing).
  // Two call sites of one function disagreeing about one question is exactly the drift
  // this module exists to prevent, so the option is now explicit on both sides and pinned
  // by a test that goes through `runReview`, not just the warning helper.
  const vetoList = readStringList('evaluator.mustPass', mustPass, DEFAULT_MUST_PASS, {
    allowEmpty: true,
  })
  const allList = readStringList('evaluator.dimensions', dimensions, DEFAULT_DIMENSIONS)

  if (!vetoList.ok || !allList.ok) {
    return {
      passed: false,
      overall: null,
      bar: null,
      failedVeto: [],
      missing: [],
      duplicates: [],
      blockers: 0,
      reason:
        `the dimension lists are unusable (${[vetoList, allList].filter(r => !r.ok).map(r => r.detail).join('; ')}); ` +
        'a gate that cannot be evaluated fails closed',
    }
  }

  const vetoDimensions = vetoList.value
  const allDimensions = allList.value

  // Tolerant by design: this is an exported entry point, so it must not throw
  // "object is not iterable" on a caller that passes a non-array. `runReview` always
  // normalises first, but the guard keeps the function safe on its own terms.
  const entries = Array.isArray(result?.perDimension) ? result.perDimension : []
  const issueList = Array.isArray(result?.issues) ? result.issues : []

  const canonical = []
  const duplicates = new Set()
  const byDimension = new Map()
  for (const entry of entries) {
    if (typeof entry?.dimension !== 'string') continue
    const previous = byDimension.get(entry.dimension)
    if (previous === undefined) {
      byDimension.set(entry.dimension, entry)
      canonical.push(entry)
      continue
    }
    duplicates.add(entry.dimension)
    // Keep the pessimistic reading: a repeat must not raise a dimension's score.
    const previousScore = Number(previous?.score)
    const nextScore = Number(entry?.score)
    const worse =
      !Number.isFinite(nextScore) ? entry : !Number.isFinite(previousScore) ? previous : nextScore < previousScore ? entry : previous
    byDimension.set(entry.dimension, worse)
    const index = canonical.findIndex(candidate => candidate?.dimension === entry.dimension)
    if (index !== -1) canonical[index] = worse
  }

  const missing = allDimensions.filter(dimension => !byDimension.has(dimension))
  const failedVeto = vetoDimensions.filter(dimension => {
    const score = Number(byDimension.get(dimension)?.score)
    return !Number.isFinite(score) || score < effectiveBar
  })

  // THE MEAN IS COMPUTED OVER THE DECLARED DIMENSIONS ONLY.
  //
  // Deduplicating (above) stopped a repeated dimension from padding the mean. It did not
  // stop the reviewer from INVENTING new ones: a live review reported an eighth dimension
  // (`reviewProcess`) that the configuration never asked for, and `aggregateScore` averaged
  // it in. That is the same bypass by another route — measured, a review whose seven
  // DECLARED dimensions all scored 7 (below the bar of 8) becomes `passed: true` with
  // `overall 8.09` once four undeclared dimensions are supplied at 10.
  //
  // So the score is always the mean of what the configuration asked to measure, which also
  // makes two reviews of the same project comparable. Undeclared dimensions are kept and
  // reported, because they may be informative — they simply cannot move the verdict.
  const scored = canonical.filter(entry => allDimensions.includes(entry.dimension))
  const extraDimensions = canonical
    .filter(entry => !allDimensions.includes(entry.dimension))
    .map(entry => entry.dimension)

  const overall = aggregateScore(scored)

  // REACHABILITY GATES THE BLOCKING COUNT, AND THAT IS WHAT MAKES THE LOOP TERMINATE.
  //
  // Before this, `blockers` counted every `severity: 'blocker'` issue and a below-bar veto
  // dimension failed the round — both judged entirely by the reviewer. Since there is always
  // one more shape a hand-written payload can take, a live loop spent three rounds on
  // findings the reviewer itself labelled "not reachable from the plugin's own code paths".
  // Those are worth recording; they are not worth failing the work over.
  //
  // So: only a REACHABLE blocker blocks, and only reachable defects can hold a veto
  // dimension below the bar. Unreachable findings stay in the report, visible to the human,
  // unable to spend another review round.
  const reachable = issueList.filter(issue => issue?.reachable === true)
  const unreachable = issueList.filter(issue => issue?.reachable !== true)
  const reachableBlockers = reachable.filter(issue => issue?.severity === 'blocker')
  const reachableMajors = reachable.filter(issue => issue?.severity === 'major')

  // A veto dimension below the bar must be EXPLAINED, and the explanation must be reachable.
  //
  // Three cases, and only the middle one is allowed not to block:
  //
  //  1. No issue explains the low score at all — the reviewer asserted a bad rating without
  //     citing a cause. That blocks. Otherwise `correctness: 3` with an empty issue list
  //     would PASS, which is a fail-open far worse than the non-convergence this change
  //     removes: a rating is not evidence.
  //  2. Issues cite the dimension but every one is explicitly unreachable. That does NOT
  //     block, and is the whole point of the change: the reviewer has told us the defect
  //     cannot be hit in normal operation, so spending another round on it is waste. The
  //     finding stays visible in the report.
  //  3. At least one REACHABLE issue cites the dimension. That blocks, as it always did.
  const unexplainedVeto = failedVeto.filter(
    dimension => !issueList.some(issue => issue?.dimension === dimension),
  )
  const reachableVeto = failedVeto.filter(dimension =>
    reachable.some(issue => issue?.dimension === dimension),
  )
  const unreachableOnlyVeto = failedVeto.filter(
    dimension =>
      !unexplainedVeto.includes(dimension) && !reachableVeto.includes(dimension),
  )

  const reasons = []
  if (duplicates.size) {
    reasons.push(
      `dimension(s) scored more than once, which is not a valid review: ${[...duplicates].join(', ')}`,
    )
  }
  if (overall === undefined) reasons.push('the reviewer scored no dimensions')
  else if (overall < effectiveBar) {
    reasons.push(`overall ${round2(overall)} is below the bar of ${effectiveBar}`)
  }
  if (reachableVeto.length) {
    reasons.push(
      `veto dimension(s) below ${effectiveBar}, with a reachable defect behind it: ${reachableVeto.join(', ')}`,
    )
  }
  if (unexplainedVeto.length) {
    reasons.push(
      `veto dimension(s) below ${effectiveBar} with no issue explaining the score: ` +
        `${unexplainedVeto.join(', ')} — a rating with no cited cause is not evidence`,
    )
  }
  if (missing.length) reasons.push(`dimension(s) never scored: ${missing.join(', ')}`)
  if (reachableBlockers.length) {
    reasons.push(`${reachableBlockers.length} reachable blocker issue(s) reported`)
  }

  return {
    passed: reasons.length === 0,
    overall: overall === undefined ? null : round2(overall),
    bar: effectiveBar,
    // Only the evidenced ones gate the verdict; the rest are reported below.
    failedVeto: [...reachableVeto, ...unexplainedVeto],
    unjustifiedVeto: unreachableOnlyVeto,
    unexplainedVeto,
    missing,
    duplicates: [...duplicates],
    reachableIssues: reachable.length,
    unreachableIssues: unreachable.length,
    reachableBlockers: reachableBlockers.length,
    reachableMajors: reachableMajors.length,
    // Reported, never averaged: they cannot move the verdict.
    extraDimensions,
    reason:
      reasons.length === 0
        ? unreachableOnlyVeto.length
          ? `every reachable dimension is at or above ${effectiveBar}; ` +
            `${unreachableOnlyVeto.join(', ')} scored below it, but the reviewer marked every cited ` +
            'defect unreachable, so it does not block (see the reported findings)'
          : `every dimension is at or above ${effectiveBar}`
        : reasons.join('; '),
  }
}

/** Round to two decimals for a stable, readable report. */
function round2(value) {
  return Math.round(value * 100) / 100
}

/**
 * Parse the new host's final text into the review JSON.
 *
 * Accepted shapes are deliberately narrow: the entire reply is either ONE raw JSON object,
 * or ONE Markdown JSON code fence (```json or ```) enclosing that object. Anything else —
 * leading or trailing prose, a second fence, a fenced block inside an explanation, an
 * array or scalar — returns undefined and fails closed. The single whole-reply fence is
 * tolerated because models wrap JSON that way routinely; mixed prose is not.
 */
function parseReviewText(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed === '') return undefined

  let candidate = trimmed
  // CommonMark allows whitespace between the fence and the info string ("``` json"),
  // and a model may omit the newline before the closing fence; both still wrap the
  // whole reply in ONE fence, so they are accepted. The anchors keep prose out.
  const fence = /^```[ \t]*(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(trimmed)
  if (fence) {
    candidate = fence[1].trim()
  } else if (trimmed.startsWith('```') || trimmed.endsWith('```')) {
    // A malformed fence, or a fence that does not enclose the entire reply.
    return undefined
  }

  // `JSON.parse` alone would reject prose around the object, but this boundary check also
  // rejects a reply that merely starts or ends with brace characters for another reason.
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return undefined
  try {
    const parsed = JSON.parse(candidate)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** Cap on the raw reviewer reply kept for an unparseable or invalid output (unchanged cap). */
const RAW_REVIEW_CAP = 4000

/**
 * The raw reply for a failed parse/validation, bounded.
 *
 * The final text is preferred when there is any (it is what the reviewer actually said); a
 * native structured value with no text is serialised so a malformed structured result is
 * still visible. Never throws on a non-serialisable value: an empty string is the worst
 * case, not a failed review.
 */
function boundedRawReply(rawText, candidate) {
  if (typeof rawText === 'string' && rawText.trim() !== '') return rawText.slice(0, RAW_REVIEW_CAP)
  if (candidate === undefined) return ''
  try {
    const json = JSON.stringify(candidate)
    return typeof json === 'string' ? json.slice(0, RAW_REVIEW_CAP) : ''
  } catch {
    return ''
  }
}

/** The empty findings shape every rejected/unparsed review reports. */
function emptyReviewFields() {
  return { perDimension: [], issues: [], verified: [], observations: [], recommendation: '' }
}

/**
 * Normalise a child's verdict into the review shape, accepting BOTH host contracts.
 *
 * Stable providers return `result.structured`; newer hosts return only final text blocks,
 * which must be raw JSON or one whole-reply JSON fence. The legacy structured value is
 * still checked first so the stable path behaves exactly as it always has.
 *
 * THE RAW OBJECT IS VALIDATED BEFORE NORMALISATION RELIES ON IT. A parsed object that
 * violates `REVIEW_OUTPUT_SCHEMA` is reported with `parsed: true`, `schemaValid: false`,
 * the bounded `schemaErrors`, and EMPTY findings — it is never coerced into a usable
 * `perDimension`/`issues` list. An unparseable reply reports `parsed: false`,
 * `schemaValid: false` and `parseError`, with the raw reply attached (bounded). Only a
 * schema-valid object is normalised, and it reports `schemaValid: true`.
 *
 * @param result - the run's terminal result.
 * @returns the normalised review, with `parsed`, `schemaValid`, `schemaErrors`, `parseError`.
 */
export function normaliseReview(result) {
  const outputBlocks = Array.isArray(result?.output) ? result.output : []
  const rawText = outputBlocks
    .filter(block => block?.type === 'text')
    .map(block => (typeof block?.text === 'string' ? block.text : ''))
    .join('')
  const structured = result?.structured ?? parseReviewText(rawText)

  if (
    structured === undefined ||
    structured === null ||
    typeof structured !== 'object' ||
    Array.isArray(structured)
  ) {
    return {
      parsed: false,
      schemaValid: false,
      schemaErrors: [],
      parseError:
        'the reviewer reply was not a JSON object (one raw JSON object, or one whole-reply JSON fence around it, was required)',
      ...emptyReviewFields(),
      raw: boundedRawReply(rawText, structured),
    }
  }

  // THE RAW PARSED OBJECT IS CHECKED HERE, BEFORE ANY FIELD IS COERCED OR DEFAULTED.
  const validation = validateReviewOutput(structured)
  if (!validation.valid) {
    return {
      parsed: true,
      schemaValid: false,
      schemaErrors: validation.errors,
      parseError: '',
      ...emptyReviewFields(),
      raw: boundedRawReply(rawText, structured),
    }
  }

  // Schema-valid: every field below already has the right type, so normalisation only copies.
  const perDimension = structured.perDimension.map(entry => ({
    dimension: entry.dimension,
    score: entry.score,
    rationale: entry.rationale,
  }))

  const issues = structured.issues.map(issue => ({
    where: issue.where,
    what: issue.what,
    fix: issue.fix,
    severity: issue.severity,
    dimension: issue.dimension === undefined ? '' : issue.dimension,
    reachable: issue.reachable,
    reach: issue.reach,
  }))

  return {
    parsed: true,
    schemaValid: true,
    schemaErrors: [],
    parseError: '',
    perDimension,
    issues,
    verified: structured.verified === undefined ? [] : structured.verified.map(String),
    observations: structured.observations === undefined ? [] : structured.observations.map(String),
    recommendation: structured.recommendation === undefined ? '' : structured.recommendation,
    raw: '',
  }
}

/** A bounded one-line reason for refusing to score an unparseable or schema-invalid output. */
function describeInvalidOutput(normalised) {
  if (normalised?.parsed !== true) {
    return (
      'the reviewer did not return the required JSON verdict: its final message was not one raw ' +
      'JSON object (or a single whole-reply JSON fence around one), so its findings cannot be ' +
      'trusted as a pass'
    )
  }
  const errors = Array.isArray(normalised?.schemaErrors) ? normalised.schemaErrors : []
  const first = errors
    .slice(0, 4)
    .map(error => `${String(error?.path ?? '$')}: ${String(error?.message ?? 'invalid')}`)
    .join('; ')
  const rest = errors.length > 4 ? `; +${errors.length - 4} more` : ''
  return (
    'the reviewer returned JSON that does not match REVIEW_OUTPUT_SCHEMA, so its verdict is ' +
    `rejected (fail closed)${first === '' ? '' : `: ${first}${rest}`}`
  )
}

/** The bounded schema-violation list carried as `detail` for an invalid output. */
function describeInvalidOutputDetail(normalised) {
  const errors = Array.isArray(normalised?.schemaErrors) ? normalised.schemaErrors : []
  if (errors.length === 0) return ''
  return (
    'schema violations: ' +
    errors
      .map(error => `${String(error?.path ?? '$')}: ${String(error?.message ?? 'invalid')}`)
      .join('; ')
  )
}

/** The most findings one evidence row retains, and the cap on each title. */
export const MAX_PERSISTED_ISSUES = 10
const ISSUE_TITLE_CAP = 200
const ISSUE_DIMENSION_CAP = 60

/**
 * The BOUNDED findings summary an evidence row persists.
 *
 * WHY THIS EXISTS. A review's evidence row stored type/at/round/overall/passed/fingerprint/files
 * — and NOT what the reviewer complained about. A later session could see "PASS 9.29 over these
 * 15 files" and nothing about the unfixed minors; the record of them lived only in a hand-written
 * handoff document, which is exactly the kind of state a context reset loses. `FEATURES.json` is
 * read on every status call, so the summary is bounded: an ordered selection of at most
 * {@link MAX_PERSISTED_ISSUES} findings, each reduced to the four facts a reader can act on.
 *
 * THE ORDER IS BY CONSEQUENCE, NOT BY INPUT POSITION. Truncation that kept the reviewer's first
 * ten sentences could silently drop a blocker that was written eleventh; sorting by severity (and
 * then by reachability) means the retained ten are the ones that would matter most if someone
 * only read ten. The sort is stable, so two writers over the same report agree.
 *
 * `title` is the FIRST SENTENCE of the reviewer's finding, not the whole paragraph: a durable
 * evidence file must not grow with the reviewer's prose. Every string is flattened through
 * `oneLine` and capped, because the reviewer's text is untrusted input that ends up inside a
 * report a model reads.
 *
 * @param issues - the normalised `review.issues` array (anything else is treated as empty).
 * @returns `{ issues }` plus `issuesTotal` when findings were dropped.
 */
export function boundedReviewIssues(issues) {
  const list = Array.isArray(issues)
    ? issues.filter(issue => issue !== null && typeof issue === 'object' && !Array.isArray(issue))
    : []
  const severityRank = issue => (issue.severity === 'blocker' ? 0 : issue.severity === 'major' ? 1 : 2)
  const ordered = list
    .map((issue, position) => ({ issue, position }))
    .sort((a, b) => {
      const bySeverity = severityRank(a.issue) - severityRank(b.issue)
      if (bySeverity !== 0) return bySeverity
      const byReach = Number(b.issue.reachable === true) - Number(a.issue.reachable === true)
      return byReach !== 0 ? byReach : a.position - b.position
    })
    .map(entry => entry.issue)
  const firstSentence = value => {
    const text = oneLine(typeof value === 'string' ? value : '').trim()
    if (text === '') return ''
    const end = text.search(/[.!?](\s|$)/)
    const sentence = end === -1 ? text : text.slice(0, end + 1)
    return sentence.length > ISSUE_TITLE_CAP ? `${sentence.slice(0, ISSUE_TITLE_CAP - 1)}…` : sentence
  }
  const kept = ordered.slice(0, MAX_PERSISTED_ISSUES).map(issue => ({
    dimension: oneLine(typeof issue.dimension === 'string' ? issue.dimension : '').slice(0, ISSUE_DIMENSION_CAP),
    severity: ['blocker', 'major', 'minor'].includes(issue.severity) ? issue.severity : 'major',
    reachable: issue.reachable === true,
    // The finding itself is `what`; `where` is a fallback so a reviewer that only named a location
    // still leaves something a reader can act on, and the row never carries an empty title.
    title: firstSentence(issue.what) || firstSentence(issue.where) || '(the reviewer recorded no text)',
  }))
  if (kept.length === 0) return { issues: [] }
  return kept.length < list.length
    ? { issues: kept, issuesTotal: list.length }
    : { issues: kept }
}

// ---------------------------------------------------------------------------
// bounded retry for a child-side transient failure
// ---------------------------------------------------------------------------
//
// A reviewer child can stop with `aborted` or `error` without the request being wrong:
// the provider killed the run, the transport dropped, or an activation was reaped. Those
// are the two reasons a FRESH child can plausibly succeed, so they get one more attempt
// by default. Everything else is final on purpose:
//
//  - `completed` is the answer, not a failure;
//  - a start failure, a timeout, or a schema/policy refusal is deterministic for the same
//    request, and retrying it would spend a second child on the same wall;
//  - an unknown stop reason is treated as final rather than guessed to be transient,
//    because guessing "transient" is how a bounded retry becomes an unbounded one.
const RETRYABLE_STOP_REASONS = Object.freeze(['error', 'aborted'])

/** Two attempts total by default; the ceiling is the same two so the advertised bound is real. */
const DEFAULT_REVIEW_ATTEMPTS = 2
const MAX_REVIEW_ATTEMPTS = 2

/** A small pause between attempts so a failing child is not restarted in a hot loop. */
const DEFAULT_RETRY_DELAY_MS = 250

/** Read an attempt limit, falling back to the default for a malformed value. */
function readAttemptLimit(value) {
  if (!Number.isInteger(value) || value < 1) return DEFAULT_REVIEW_ATTEMPTS
  return Math.min(value, MAX_REVIEW_ATTEMPTS)
}

/** Read a retry delay; `0` is valid and is what the tests use. */
function readRetryDelay(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_RETRY_DELAY_MS
}

/**
 * The bounded correction handed to a retrying alpha reviewer.
 *
 * Built from the rejection only — the parse error, or the first few schema violations
 * (`path` + `message`). The rejected reply itself and its scores are never copied into a
 * retry prompt: they were not validated and must not be treated as a partial verdict.
 *
 * @param normalised - the `review` record of an `invalid-output` attempt.
 * @returns `{ kind: 'unparseable' }` or `{ kind: 'schema-invalid', errors, omitted }`.
 */
function correctionFromReview(normalised) {
  if (normalised?.parsed !== true) return { kind: 'unparseable' }
  const errors = Array.isArray(normalised?.schemaErrors) ? normalised.schemaErrors : []
  return {
    kind: 'schema-invalid',
    errors: errors.slice(0, MAX_CORRECTION_ERRORS).map(error => ({
      path: boundedSchemaText(error?.path ?? '$', SCHEMA_PATH_CAP),
      message: boundedSchemaText(error?.message ?? 'invalid', SCHEMA_MESSAGE_CAP),
    })),
    omitted: Math.max(0, errors.length - MAX_CORRECTION_ERRORS),
  }
}

/**
 * Verify the project against the snapshot, treating a throw as contamination.
 *
 * "Could not check" must never be read as "nothing changed": the fence exists so that a
 * reviewer cannot damage the project unnoticed, and an exception here is exactly the
 * case where nobody can say it did not.
 */
function safeVerify(snapshot) {
  try {
    return verifyReviewSnapshot(snapshot)
  } catch (error) {
    return {
      ok: false,
      clean: false,
      added: [],
      modified: [],
      deleted: [],
      touched: [],
      unverified: [],
      restored: [],
      restoreErrors: [],
      reason: `the project could not be verified after the review (${error?.message ?? error})`,
    }
  }
}

/** The one-line reason a contaminated review reports. */
function describeContamination(fence) {
  const parts = []
  if (fence.deleted?.length) parts.push(`${fence.deleted.length} deleted`)
  if (fence.modified?.length) parts.push(`${fence.modified.length} modified`)
  if (fence.added?.length) parts.push(`${fence.added.length} added`)
  if (fence.touched?.length) parts.push(`${fence.touched.length} possibly changed`)
  if (fence.unverified?.length) parts.push(`${fence.unverified.length} unverifiable`)
  const what = parts.length > 0 ? parts.join(', ') : (fence.reason ?? 'it could not be verified')
  const restored =
    fence.restored?.length > 0
      ? ` ${fence.restored.length} deleted path(s) were restored from the snapshot.`
      : ''
  return (
    `the review was CONTAMINATED: the reviewer changed the project it was reviewing (${what}).${restored} ` +
    'A review that damages the project cannot pass, whatever it scores.'
  )
}

/** The evidence line: which paths, and what could not be put back. */
function contaminationDetail(fence, isolation) {
  const list = paths =>
    `${paths.slice(0, 12).join(', ')}${paths.length > 12 ? `, +${paths.length - 12} more` : ''}`
  const lines = []
  if (fence.deleted?.length) lines.push(`deleted: ${list(fence.deleted)}`)
  if (fence.modified?.length) lines.push(`modified: ${list(fence.modified)}`)
  if (fence.added?.length) lines.push(`added: ${list(fence.added)}`)
  // "touched" used to print "(size and content unchanged)", which was false in exactly the case
  // that mattered: no digest was taken, so nothing was compared.
  if (fence.touched?.length) {
    lines.push(`possibly changed (size matched, but no content digest was taken): ${list(fence.touched)}`)
  }
  if (fence.unverified?.length) {
    lines.push(`unverifiable (size and timestamp matched, no content digest): ${list(fence.unverified)}`)
  }
  if (fence.restored?.length) lines.push(`restored: ${list(fence.restored)}`)
  if (fence.restoreErrors?.length) {
    lines.push(`could NOT be restored: ${list(fence.restoreErrors)} — recover them from ${isolation.workDir}`)
  }
  if (fence.reason) lines.push(fence.reason)
  return lines.join('; ')
}

/**
 * Run one independent review.
 *
 * @param options - services, the claim under review, and the gate.
 * @returns the verdict, the reviewer's findings, and diagnostics.
 */
export async function runReview(options) {
  const {
    subagents,
    provider = 'spawn',
    parent,
    signal,
    config = {},
    maxDepth = DEFAULT_MAX_DEPTH,
    // A review is a real subagent run, so the default is generous; it exists to stop
    // a hung child from pinning the tool forever. Overridable so the timeout path can
    // actually be tested.
    timeoutMs = 30 * 60 * 1000,
    // Bounded separately: a hung `dispose()` must not re-hang the tool after the
    // verdict was already decided.
    disposeTimeoutMs = 10 * 1000,
    // The retry knobs are destructured (rather than left in `review`) so they cannot leak
    // into the prompt or the reviewer request. A test lowers the delay to 0; production
    // keeps the small backoff above.
    maxAttempts: requestedAttempts = DEFAULT_REVIEW_ATTEMPTS,
    retryDelayMs: requestedRetryDelayMs = DEFAULT_RETRY_DELAY_MS,
    ...review
  } = options

  const maxAttempts = readAttemptLimit(requestedAttempts)
  const retryDelayMs = readRetryDelay(requestedRetryDelayMs)

  // THE ATTEMPT RECORD IS EXPLICIT ON EVERY RETURN PATH. A caller that sees `incomplete`
  // has to be able to tell "the child ran once and aborted" from "two children both
  // aborted", and a PASS after a retry is not the same evidence as a first-try PASS.
  // `stopReason` is the last reason a child actually reported (null when no child produced
  // a terminal, as on a start failure or a timeout); `priorStopReason` remembers the
  // attempt that was retried so the renderer can say why a second child was started, and
  // `priorOutputRejected` records that the retry was spent on an unparseable/schema-invalid
  // completed reply rather than on a transient `error`/`aborted` stop. Both retry causes
  // share the SAME `maxAttempts` budget: there is never a third child.
  let attempts = 0
  let stopReason = null
  let priorStopReason = null
  let priorOutputRejected = false

  const finish = outcome => ({
    ...outcome,
    attempts,
    maxAttempts,
    stopReason: outcome.stopReason === undefined ? stopReason : outcome.stopReason,
    priorStopReason,
    priorOutputRejected,
  })

  // THE WHOLE GATE IS READ THROUGH ONE SHARED VALIDATOR (lib/gate.js).
  //
  // Every fail-open this codebase has been bitten by came from a surface implementing
  // its own version of "is this value usable": `bar: abc` (NaN comparisons are always
  // false), `Number()` coercion accepting `''`/`[]`/`true`, `mustPass` entries filtered
  // instead of refused, and a settings panel coercing a cleared input to `bar: 0`.
  // Four independent review rounds found four spellings of one defect. The durable fix
  // is for the gate, the writer and the panel to ask the same question, so a value the
  // gate rejects can never be written and a value the writer accepts can never fail
  // open. This call site owns no validation rule of its own, deliberately.
  const gate = readEvaluatorGate(
    {
      bar: config.bar ?? review.bar,
      maxRounds: config.maxRounds ?? review.maxRounds,
      dimensions: config.dimensions,
      mustPass: config.mustPass,
    },
    {
      bar: 8,
      maxRounds: 3,
      dimensions: DEFAULT_DIMENSIONS,
      mustPass: DEFAULT_MUST_PASS,
    },
  )

  if (!gate.ok) {
    // No child was started, so `attempts` stays 0: an unusable gate is not a review attempt.
    return finish({
      ok: false,
      passed: false,
      status: 'misconfigured',
      reason:
        `the review gate is unusable, so no review runs: ${gate.problems.join('; ')}. ` +
        'A gate that cannot be evaluated is refused rather than treated as "everything passes".',
      detail: '',
      review: null,
      verdict: null,
    })
  }

  const { bar, maxRounds, dimensions, mustPass } = gate

  const round = Number(review.round ?? 1)

  const refusal = (reason, detail = '') =>
    finish({
      ok: false,
      passed: false,
      status: 'unavailable',
      reason,
      detail,
      review: null,
      verdict: null,
    })

  // THE HOST HAS TWO REVIEW-START APIS. Older DSH releases expose
  // `start(provider, request)`; the current release exposes
  // `startActivation(spec)` and no `start`, where the spec is FLAT:
  // `{ provider, label, prompt, parent, signal, delivery, maxDepth }`
  // (SubagentActivationSpec extends Omit<SubagentStartRequest, 'label' | 'signal'>).
  // `outputSchema` is added ONLY when the selected provider advertises native support
  // (see providerSupportsStructuredOutput); newer hosts removed the field entirely.
  // Both resolve to the same receipt (`{ result, dispose }`), so the rest of this
  // function is shared. Refusing `startActivation` here was the live-host A1 failure:
  // status found the service, and the review still said "unavailable" because the
  // service did not have the older method.
  const startMethod =
    typeof subagents?.start === 'function'
      ? 'start'
      : typeof subagents?.startActivation === 'function'
        ? 'startActivation'
        : null
  if (startMethod === null) {
    return refusal('the subagents service is unavailable, so no independent review can run')
  }
  // RESERVING A CHILD ID IS A LOCAL-BACKEND CAPABILITY, NOT A UNIVERSAL ACTIVATION FIELD.
  // The alpha.2 host rejects a supplied `childId` for any provider that does not declare
  // `continuable: true` ("reserved child ids require a local backend", UNSUPPORTED_CAPABILITY),
  // while `evaluator.provider` is user-configurable. Reserve only when the selected provider
  // advertises the capability; otherwise omit it and bind from the activation receipt's returned
  // `childId` after start — the path that works for both local and external activations.
  let canReserveChildId = false
  try {
    const descriptor =
      typeof subagents?.getProvider === 'function' ? subagents.getProvider(provider) : undefined
    canReserveChildId = descriptor?.continuable === true
  } catch {
    canReserveChildId = false
  }
  if (!parent) {
    return refusal('no calling agent (exec.agent) was available, so a reviewer cannot be started')
  }
  if (round > maxRounds) {
    return finish({
      ok: false,
      passed: false,
      status: 'exhausted',
      reason: `review budget exhausted: round ${round} exceeds evaluator.maxRounds (${maxRounds})`,
      detail: 'The work did not reach the bar within the configured number of reviews.',
      review: null,
      verdict: null,
    })
  }

  // THE PROMPT AND THE REQUEST ARE BUILT AFTER THE REVIEWER WORKSPACE EXISTS (below):
  // the reviewer has to be pointed at the isolated copy, and no copy exists until then.

  // BOTH `start()` AND `result` ARE RACED AGAINST THE SAME BUDGET, PER ATTEMPT.
  //
  // Bounding only `result` left the exact path the acceptance criteria named open: a
  // `start()` that never settles hung `runReview` forever, because the timer used to
  // be armed after `start` resolved. A provider that accepts the request and then
  // stalls is a realistic failure, so the budget has to cover the whole operation.
  //
  // The timer is cleared on every exit so it cannot keep the process alive, and the
  // two races share one handle so exactly one timer exists per attempt. A retry gets its
  // OWN budget because the point of a retry is a fresh child; charging attempt 2 with
  // attempt 1's clock would make it fail on the previous attempt's timeout.
  //
  // This returns an attempt record rather than calling `finish()` itself: `finish()` reads
  // the outer `stopReason`, and an attempt that never produced a terminal must not inherit
  // the retried attempt's reason. Every record therefore states its own `stopReason`.
  // THE LIVE SCOPE FOR THE DISPOSABLE COPY. It is created once the snapshot exists and is
  // released in the finally below; `runReviewAttempt` binds it to the child the host returns.
  let reviewScope = null
  // On the activation contract AND a provider that advertises `continuable: true`, the plugin
  // reserves the child's session id itself (the optional `childId` field of the published spec),
  // so the scope can be bound BEFORE the child starts rather than in the small window after
  // `startActivation` resolves. Non-continuable/external providers never receive a reserved id;
  // the legacy `start` contract has no such field either. Both bind from the returned receipt.
  let plannedReviewChildId = null
  const runReviewAttempt = async correction => {
    // Per-attempt prompt: identical to the first-attempt prompt unless a previous completed
    // attempt's final message was rejected, in which case the corrective section is appended.
    const request = buildAttemptRequest(correction)
    let run
    let terminal
    let timedOut = false
    let timer
    const budget = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error(`the review did not settle within ${timeoutMs}ms`))
      }, timeoutMs)
      // Deliberately NOT unref'd: an unref'd timer only fires while some other handle
      // keeps the loop alive, so in an otherwise idle process the run would be abandoned
      // by process exit instead of by this timeout — a weaker guarantee than the one this
      // function claims. The handle is cleared on every exit path.
    })

    try {
      try {
        // RESERVE A FRESH CHILD ID FOR EVERY ATTEMPT ON THE ACTIVATION CONTRACT. Reusing one id
        // across a retry would collide with the disposed first child (or resume it) and could
        // bind the scope to a child that is not the one about to run. The legacy `start` contract
        // has no childId field; it binds from the returned run handle below.
        if (reviewScope !== null && startMethod === 'startActivation' && canReserveChildId) {
          plannedReviewChildId = randomUUID()
          reviewScope.bind(plannedReviewChildId)
        }
        // `startActivation` TAKES ONE FLAT SPEC. `prompt` and `parent` are top-level
        // fields of that spec, not fields of a nested `request`. Nesting them crashed the
        // live host in the most opaque way available: `spec.parent` was undefined, the
        // host read `.id` on it, and every review came back `unavailable` with a bare
        // TypeError. The unit test's mock accepted the nested shape, so nothing went red
        // until a real host ran it.
        //
        // `delivery: 'caller'` keeps this a one-shot synchronous review: the receipt still
        // exposes `result`/`dispose`, but the parent does not receive a second copy of the
        // reviewer's settlement notice. The signal goes AFTER the spread because `request`
        // carries a signal only when the caller had one, and the caller's must never be
        // overridden; a fresh one keeps the service's `throwIfAborted()` contract valid.
        const startCall =
          startMethod === 'startActivation'
            ? subagents.startActivation({
                provider,
                ...request,
                ...(plannedReviewChildId === null ? {} : { childId: plannedReviewChildId }),
                signal: signal ?? request.signal ?? new AbortController().signal,
                delivery: 'caller',
              })
            : subagents.start(provider, request)
        run = await Promise.race([startCall, budget])
        // BIND ONLY AFTER THE HOST HAS NAMED THE CHILD IT PUBLISHED. Before this the scope is
        // pending and `findReviewScopeForExec` returns null, so no other session can use it.
        // `childId` is the activation receipt's identity; `id` is the legacy run handle's.
        if (reviewScope !== null) reviewScope.bind(run?.childId ?? run?.id)
      } catch (error) {
        if (timedOut) {
          return {
            ok: false,
            passed: false,
            status: 'incomplete',
            reason: `the reviewer did not start within ${timeoutMs}ms`,
            detail: String(error?.message ?? error),
            review: null,
            verdict: null,
            stopReason: null,
          }
        }
        // A start failure is surfaced verbatim: a missing provider, a rejected request
        // field, or any other host refusal is the actionable diagnosis. There is no
        // longer a blanket "the provider cannot honour outputSchema" assumption here —
        // on the newer protocol no outputSchema is sent at all.
        return {
          ok: false,
          passed: false,
          status: 'unavailable',
          reason: `could not start the reviewer on provider "${provider}"`,
          // THE STACK MATTERS ON THIS PATH. Both live diagnoses of this refusal had to be
          // reconstructed from a one-line message; four frames name the host call site
          // without turning the report into a wall of text.
          //
          // FRAMES ONLY, AND FOUR OF THEM. An Error's stack begins with its "Error: message"
          // header, so `split('\n').slice(0, 4)` spent one of the four slots repeating the
          // message and kept only THREE frames — the comment said four, the output said three.
          // The header is filtered out by shape (the `    at ` frame prefix, which V8 uses) and
          // the first four REAL frames are kept; when there are none the message stands alone.
          detail: `${error?.code ? `${error.code}: ` : ''}${error?.message ?? error}${formatStackFrames(error)}`,
          review: null,
          verdict: null,
          stopReason: null,
        }
      }

      // A `start()` that lost the race never produced a run to dispose.
      if (run === undefined || run === null) {
        return {
          ok: false,
          passed: false,
          status: 'unavailable',
          reason: 'the reviewer started but returned no run handle',
          detail: '',
          review: null,
          verdict: null,
          stopReason: null,
        }
      }

      terminal = await Promise.race([run.result, budget])
    } catch (error) {
      if (timedOut) {
        return {
          ok: false,
          passed: false,
          status: 'incomplete',
          reason: `the reviewer did not settle within ${timeoutMs}ms and was abandoned`,
          detail: String(error?.message ?? error),
          review: null,
          verdict: null,
          stopReason: null,
        }
      }
      return {
        ok: false,
        passed: false,
        status: 'unavailable',
        reason: 'the reviewer failed before producing a result',
        detail: String(error?.message ?? error),
        review: null,
        verdict: null,
        stopReason: null,
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      // Disposal is mandatory, but it must be BOUNDED. Awaiting it directly defeated the
      // timeout above: a `dispose()` whose promise never settles hung `runReview`
      // forever, so the mechanism added to stop a hung child was undone by its own
      // cleanup (measured: still pending 800ms after a 50ms timeout fired). The child is
      // released as far as the runtime allows either way; this only stops the tool from
      // waiting on it indefinitely.
      //
      // The timer is CLEARED once the race settles. Leaving it armed kept the event loop
      // alive for `disposeTimeoutMs` on every review — a review that resolved in 1ms held
      // its process open for 10s, and the test suite's own reported duration was 10.1s
      // for under 100ms of assertions.
      //
      // THIS RUNS ON EVERY ATTEMPT. A retry disposes the failed child before starting the
      // next one, so a bounded retry cannot leak the child it replaced.
      let disposeTimer
      try {
        await Promise.race([
          Promise.resolve(run?.dispose?.()),
          new Promise(resolve => {
            disposeTimer = setTimeout(resolve, disposeTimeoutMs)
          }),
        ])
      } catch (error) {
        console.error(`[dsh-workflow] reviewer disposal failed: ${String(error?.message ?? error)}`)
      } finally {
        if (disposeTimer !== undefined) clearTimeout(disposeTimer)
      }
    }

    const terminalReason = terminal?.stopReason ?? null
    if (terminalReason !== 'completed') {
      return {
        ok: false,
        passed: false,
        status: 'incomplete',
        reason: `the reviewer did not complete (stopReason: ${String(terminalReason ?? 'unknown')})`,
        detail: terminal?.diagnostic ? String(terminal.diagnostic) : '',
        review: null,
        verdict: null,
        stopReason: terminalReason,
      }
    }

    const normalised = normaliseReview(terminal)

    // SCHEMA-INVALID OR UNPARSEABLE OUTPUT NEVER REACHES THE SCORE GATE. The verdict is not
    // computed from a malformed payload, so high scores in an invalid object cannot pass it.
    // The bounded raw reply and violations travel on `review`; the caller sees a fail-closed
    // `invalid-output` outcome, and the run loop may spend one remaining attempt on a fresh
    // reviewer with corrective feedback (alpha text path only).
    if (normalised.parsed !== true || normalised.schemaValid !== true) {
      return {
        ok: false,
        passed: false,
        status: 'invalid-output',
        round,
        maxRounds,
        verdict: null,
        review: normalised,
        reason: describeInvalidOutput(normalised),
        detail: describeInvalidOutputDetail(normalised),
        stopReason: terminalReason,
      }
    }

    const verdict = decideVerdict(normalised, { bar, mustPass, dimensions })

    return {
      ok: true,
      status: 'reviewed',
      passed: verdict.passed,
      round,
      maxRounds,
      verdict,
      review: normalised,
      reason: verdict.reason,
      stopReason: terminalReason,
    }
  }

  // A CANCELLATION BEFORE THE FIRST CHILD IS NOT AN ATTEMPT. Do not start one just to
  // discover that the caller already gave up.
  if (signal?.aborted) {
    return finish({
      ok: false,
      passed: false,
      status: 'incomplete',
      reason: 'the review was cancelled before a reviewer child started',
      detail: '',
      review: null,
      verdict: null,
      stopReason: null,
    })
  }

  // THE REVIEW IS TRANSACTIONAL FROM THIS POINT ON.
  //
  // The host gives a review child the PARENT's working directory and file policy, so the
  // plugin cannot make the project read-only to it (measured 2026-10-25: a child asked to
  // work in %TEMP% still had process.cwd() on the real project, and wrote into it). What
  // the plugin CAN do is make a destructive reviewer recoverable and unable to earn a PASS:
  // snapshot the project first, point the reviewer at a disposable copy, verify the real
  // project when the child finishes, restore what it deleted, and fail the review closed on
  // any difference. See lib/review-sandbox.js for the incident this exists for.
  //
  // A SNAPSHOT THAT CANNOT BE BUILT STOPS THE REVIEW. Proceeding without one would run the
  // reviewer with no way back, which is the state that lost the workspace.
  //
  // A SWEEP RUNS BEFORE THE SNAPSHOT: anything a PREVIOUS review's cleanup could not remove gets
  // its next chance now, while no new copy exists to confuse it with. It is best effort — a sweep
  // that cannot run must not stop a review, and it must not hide either: it says so in a line.
  let sweep = null
  if (review.workspaceDir) {
    // THE PRE-SWEEP IS BEST EFFORT AND BOUNDED. It must not make a review wait out a background
    // janitor's whole 10-minute window: acquisition of the cleanup lock and every retry wait share
    // ONE outer-retry budget, delivered as an abort signal that also follows the caller's
    // cancellation. When the budget ends, the sweep stops (between attempts/items) and leaves the
    // unattempted entries untouched in the durable list; the review then proceeds.
    const sweepBudgetMs =
      Number.isFinite(review.isolation?.preReviewSweepBudgetMs) && review.isolation.preReviewSweepBudgetMs >= 0
        ? review.isolation.preReviewSweepBudgetMs
        : SNAPSHOT_PRE_REVIEW_SWEEP_BUDGET_MS
    const sweepAbort = new AbortController()
    const onReviewAbort = () => sweepAbort.abort()
    if (signal?.aborted) sweepAbort.abort()
    else signal?.addEventListener?.('abort', onReviewAbort, { once: true })
    const sweepBudgetTimer = setTimeout(() => sweepAbort.abort(), sweepBudgetMs)
    if (typeof sweepBudgetTimer?.unref === 'function') sweepBudgetTimer.unref()
    try {
      // ASYNC AND AWAITED: each eligible leftover gets the real bounded outer retry (fs.promises.rm
      // + 500/1000/2000/4000/8000 ms waits), one item at a time under the cleanup lock, so a
      // directory whose child has just exited is reclaimed now instead of waiting for the next
      // janitor tick. A cancelled review stops the waits and leaves pending entries untouched.
      sweep = await sweepPendingSnapshotsAsync({
        // TEST/CANCELLATION SEAM ONLY (same trust domain as statePath/tempRoot): lets a test inject
        // rm/sleep/retryDelaysMs for the pre-sweep; the review's signal is applied after it.
        ...(review.isolation?.preReviewSweep && typeof review.isolation.preReviewSweep === 'object'
          ? review.isolation.preReviewSweep
          : {}),
        ...(typeof review.isolation?.statePath === 'string' ? { statePath: review.isolation.statePath } : {}),
        ...(typeof review.isolation?.tempRoot === 'string' ? { tempRoot: review.isolation.tempRoot } : {}),
        signal: sweepAbort.signal,
      })
      if (Array.isArray(sweep.removed) && sweep.removed.length > 0) {
        console.warn(
          `[dsh-workflow] swept ${sweep.removed.length} leftover reviewer snapshot(s) from an earlier ` +
            `cleanup failure: ${sweep.removed.join(', ')}`,
        )
      }
    } catch (error) {
      console.warn(`[dsh-workflow] the leftover-snapshot sweep could not run: ${String(error?.message ?? error)}`)
    } finally {
      clearTimeout(sweepBudgetTimer)
      signal?.removeEventListener?.('abort', onReviewAbort)
    }
  }
  // A CANCELLATION DURING THE AWAITED PRE-SWEEP IS STILL A CANCELLATION. The check at the top of
  // the review ran BEFORE this wait; without this second check a caller who gave up while the
  // sweep waited on the lock or a retry still got a snapshot created and the reviewer started with
  // an already-aborted signal, counted as an attempt (independent review round 1, major). Checked
  // here, before anything is created or any child can start.
  if (signal?.aborted) {
    // POST-SWEEP RE-CHECK (the awaited pre-sweep above may have yielded to the caller's abort).
    return finish({
      ok: false,
      passed: false,
      status: 'incomplete',
      reason: 'the review was cancelled before a reviewer child started',
      detail: '',
      review: null,
      verdict: null,
      stopReason: null,
    })
  }
  const isolation = review.workspaceDir
    ? createReviewSnapshot(review.workspaceDir, review.isolation)
    : null
  if (isolation !== null && !isolation.ok) {
    return refusal(
      `the reviewer workspace could not be isolated, so no review runs: ${isolation.reason}`,
      isolation.detail ?? '',
    )
  }

  const reviewerWorkspace = isolation === null ? review.workspaceDir : isolation.workDir
  // THE CONTRACT IS CHOSEN FROM THE SELECTED PROVIDER'S ADVERTISEMENT, once per review:
  // true -> stable native `outputSchema` request + `result.structured`; false/absent ->
  // newer text protocol with the schema embedded in the prompt and the final text parsed.
  const nativeStructuredOutput = providerSupportsStructuredOutput(subagents, provider)
  // EVERY ATTEMPT USES THE SAME REVIEW REQUEST; only the prompt text differs, and only a
  // corrective retry appends the feedback section. Building the prompt per attempt keeps the
  // first attempt byte-identical to the single-attempt prompt (no feedback is present).
  const promptOptions = {
    ...review,
    dimensions,
    mustPass,
    bar,
    maxRounds,
    round,
    workspaceDir: reviewerWorkspace,
    sandboxed: isolation !== null,
    nativeStructuredOutput,
    // THE PROMPT IS TOLD WHAT THE FENCE DOES NOT COVER, from the record that ran, not from the
    // configuration that was requested — so the reviewer reads the scope that actually applied.
    snapshotExclude: isolation === null ? null : isolation.exclude ?? null,
  }

  const requestBase = {
    label: `independent review: ${String(review.feature ?? 'work item').slice(0, 80)}`,
    parent,
    // OMIT the field entirely on the newer protocol: the alpha host removed it from the
    // spawn request and provider capabilities; sending it there is a stale contract.
    ...(nativeStructuredOutput ? { outputSchema: REVIEW_OUTPUT_SCHEMA } : {}),
    ...maxDepth === undefined ? {} : { maxDepth },
    ...signal === undefined ? {} : { signal },
  }

  const buildAttemptRequest = correction => ({
    ...requestBase,
    prompt: [
      {
        type: 'text',
        text: buildReviewPrompt({
          ...promptOptions,
          ...(correction === null || correction === undefined ? {} : { retryFeedback: correction }),
        }),
      },
    ],
  })

  // RETRY IS BOUNDED BY `maxAttempts` AND HAS EXACTLY TWO CAUSES:
  //   1. a child that stopped with `error` or `aborted` (a transient child-side failure) — the
  //      next child gets the SAME prompt, with no correction feedback;
  //   2. on a host without native structured output, a COMPLETED child whose final message was
  //      unparseable or schema-invalid — the next child gets the same review request plus the
  //      bounded correction (rejection reason, violation paths, raw-JSON-only restatement).
  // They share the one budget (default and ceiling 2, clamped 1..2): one retry, never a third
  // child. Everything else is final — a start failure, a timeout, a policy refusal, or an
  // invalid native `structured` value (the stable host already validated its schema). A retry
  // that also fails leaves the final record `incomplete` or `invalid-output`; nothing here can
  // turn a non-completed child or an invalid payload into a verdict.
  let final
  let fence = null
  let cleanup = null
  // The correction for the NEXT attempt, or null. Set only after a rejected completed output;
  // cleared by any outcome that does not justify a corrective retry.
  let pendingCorrection = null
  // THE APPROVAL SCOPE IS REGISTERED ONLY FOR THIS REVIEW AND ONLY AFTER THE SNAPSHOT EXISTS.
  // Registering is not authorising: the entry grants nothing until the started child is bound,
  // and `findReviewScopeForExec` requires that child's session, parent and live copy to match.
  // The copy is the only allowed root; the snapshot root (marker/canary) and the real project
  // are not covered by it. The real project's gate configuration stays authoritative
  // (`approval-state.js` maps the bound child to `isolation.projectDir`).
  if (isolation !== null) {
    reviewScope = registerReviewScope({
      projectDir: isolation.projectDir,
      rootDir: isolation.rootDir,
      workDir: isolation.workDir,
      parentSessionId: parent?.session?.header?.id,
      label: requestBase.label,
    })
  }
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (attempt > 1) {
        // A CANCELLED REVIEW MUST NOT START ANOTHER CHILD. The service receives the signal
        // and may ignore it; the retry loop must not undo the cancellation by starting one.
        if (signal?.aborted) break
        // A small backoff, not a re-queue: a failing child is not restarted in a hot loop.
        // `0` is allowed so the retry tests do not pay the pause.
        if (retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs))
        // RE-CHECK AFTER THE WAIT. A cancellation during the backoff is still a cancellation;
        // without this second check the retry started anyway. Only a child that actually
        // starts is counted, so `attempts` is assigned after both checks.
        if (signal?.aborted) break
        priorStopReason = stopReason
        // Record why the retry that is ACTUALLY starting was spent. This is only set once the
        // second child is about to start, so a cancellation during the backoff never claims it.
        priorOutputRejected = pendingCorrection !== null
      }
      attempts = attempt
      final = await runReviewAttempt(pendingCorrection)
      stopReason = final.stopReason ?? null

      // THE FENCE RUNS AFTER EVERY ATTEMPT, BEFORE ANY RETRY. A child that moved the
      // project must not be retried: the next child would review a tree the first one
      // changed, and the retry would blur which child did what. A contaminated attempt is
      // terminal, and its verdict is discarded even if every dimension scored 10.
      if (isolation !== null) {
        fence = safeVerify(isolation)
        if (!fence.clean) {
          final = {
            ok: false,
            passed: false,
            status: 'contaminated',
            reason: describeContamination(fence),
            detail: contaminationDetail(fence, isolation),
            review: null,
            verdict: null,
            stopReason: final.stopReason ?? null,
          }
          break
        }
      }

      // Decide whether ANOTHER child is justified, and what (if anything) it should be told.
      // Any previous correction is consumed by the attempt just run; it is never carried into
      // an unrelated failure.
      pendingCorrection = null
      if (final.status === 'incomplete' && RETRYABLE_STOP_REASONS.includes(stopReason)) {
        // Transient stop: retry with the unchanged prompt while budget remains.
      } else if (nativeStructuredOutput === false && final.status === 'invalid-output') {
        // Rejected output on the alpha text path: retry with bounded corrective feedback.
        pendingCorrection = correctionFromReview(final.review)
      } else {
        break
      }
      if (attempt === maxAttempts) break
    }
  } finally {
    // THE AUTHORISATION ENDS WITH THE REVIEW CHILD, BEFORE ANY CLEANUP WAIT. Success, start
    // failure, cancellation and an unwind all pass through here. The snapshot may remain as a
    // pending cleanup root, but it is no longer an allowed work root for the approval gate.
    if (reviewScope !== null) {
      reviewScope.release()
      reviewScope = null
    }
    if (isolation !== null) {
      // THE SNAPSHOT IS KEPT WHEN IT IS THE ONLY REMAINING COPY. If the fence found a
      // difference, the copy holds the pre-review original of a file the reviewer changed
      // (and of every deleted path); deleting it here would destroy the evidence that the
      // delete guards exist to preserve. The path is reported instead.
      //
      // OTHERWISE THE DELETE IS THE REGISTERING WRAPPER: a delete that loses to a live handle is
      // recorded durably and swept later. A CONTAMINATION KEEP NEVER GOES THROUGH IT, so no sweep
      // can ever reach the evidence.
      cleanup =
        fence !== null && fence.clean === false
          ? {
              ok: false,
              kept: true,
              path: isolation.rootDir,
              remedy: `Remove-Item -LiteralPath '${isolation.rootDir}' -Recurse -Force`,
              reason: 'the snapshot was kept because the project changed during the review',
            }
          : // AWAITED: this is the outer bounded retry (async rm + real waits). A copy held for a
            // moment by a child whose working directory is inside it is reclaimed BEFORE the review
            // returns; only an exhausted schedule is registered as a pending leftover below.
            await discardReviewSnapshot(isolation, {
              // TEST/CANCELLATION SEAM ONLY (same trust domain as statePath/tempRoot): lets the
              // review-path exhaustion case inject rm/sleep/retryDelaysMs without real waits.
              ...(review.isolation?.cleanupRetry && typeof review.isolation.cleanupRetry === 'object'
                ? review.isolation.cleanupRetry
                : {}),
              ...(typeof review.isolation?.statePath === 'string'
                ? { statePath: review.isolation.statePath }
                : {}),
              ...(typeof review.isolation?.tempRoot === 'string'
                ? { tempRoot: review.isolation.tempRoot }
                : {}),
              // THE CALLER'S CANCELLATION REACHES THE FINAL CLEANUP TOO. An abort during the outer
              // retry waits returns promptly with `canceled:true`; the still-present root is then
              // registered as pending and the janitor finishes it in the background. Applied LAST
              // so a test seam in cleanupRetry cannot override the review's own signal.
              ...(signal !== undefined ? { signal } : {}),
            })
      if (cleanup?.kept === true && cleanup?.janitor === true) {
        // THE BOUNDED IN-PROCESS RETRY, started where the failure happened. It stops by itself
        // when the list empties or the window expires; the durable list survives either way.
        ensureCleanupRetry({
          ...(typeof review.isolation?.statePath === 'string'
            ? { statePath: review.isolation.statePath }
            : {}),
          ...(typeof review.isolation?.tempRoot === 'string'
            ? { tempRoot: review.isolation.tempRoot }
            : {}),
        })
      }
    }
  }

  if (isolation === null) return finish(final)

  return finish({
    ...final,
    isolation: {
      enabled: true,
      projectDir: isolation.projectDir,
      // Where the reviewer was pointed — a disposable copy, never the project.
      reviewerWorkspace: isolation.workDir,
      files: isolation.files,
      // FALSE means some files could not be content-hashed, so the fence compared them by
      // size and timestamp only — and such a review cannot come back clean. Reported rather
      // than assumed: "verified" must not quietly mean less than it says.
      contentHashed: isolation.contentHashed,
      unhashed: isolation.unhashed,
      // WHAT THE SNAPSHOT WAS ALLOWED TO HOLD, AND WHAT IT DELIBERATELY DID NOT.
      // An exclusion is a hole in the fence's coverage; printing it is the difference between a
      // documented trade and a silent one. `caps` is recorded so an over-cap refusal in a later
      // session can be compared with the setting that produced it.
      caps: isolation.caps ?? null,
      exclusions: isolation.exclude ?? null,
      // AN UNUSABLE CAP OR EXCLUSION IS NOT SILENT. The value that was used is in `caps`; this
      // says the configuration the caller wrote was refused and which fallback replaced it.
      configProblems: Array.isArray(review.isolation?.problems) ? [...review.isolation.problems] : [],
      sweep: sweep === null
        ? null
        : {
            checked: sweep.checked,
            removed: sweep.removed,
            gone: sweep.gone,
            kept: sweep.kept,
            problems: Array.isArray(sweep.problems) ? [...sweep.problems] : [],
          },
      // A CORRUPT PENDING LIST IS NOT "NOTHING TO CLEAN". It reads as an empty list, so without
      // this field a malformed state file would silently stop cleanup from being tracked at all.
      pendingCleanupProblems: Array.isArray(sweep?.problems) ? [...sweep.problems] : [],
      fence:
        fence === null
          ? null
          : {
              clean: fence.clean,
              added: fence.added,
              modified: fence.modified,
              deleted: fence.deleted,
              touched: fence.touched,
              unverified: fence.unverified,
              restored: fence.restored,
              restoreErrors: fence.restoreErrors,
            },
      cleanup,
    },
  })
}

/**
 * Whether a value is an object with at least one own key.
 *
 * An empty object `{}` must NOT pass a shape guard: it is truthy and `typeof` is
 * `'object'`, yet reading anything from it yields `undefined`. A truthiness-only
 * check therefore let `{ status: 'reviewed', verdict: {}, review: {} }` reach code
 * that dereferences `verdict.overall`.
 *
 * @param value - the value to test.
 * @returns true for a non-empty plain-ish object.
 */
function isNonEmptyObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0
}

/**
 * The first four REAL stack frames of an error, or '' when it carries none.
 *
 * THE MESSAGE HEADER IS NOT A FRAME. `error.stack` is `"<Name>: <message>\n    at …"`, and slicing
 * the raw lines kept the header plus three frames while the report claimed four. Filtering by the
 * frame prefix (`    at `) is what makes the count mean what it says; anything that is not a frame
 * (a header, a blank line, a `Caused by:` line) is left out.
 *
 * @param error - the caught value; only a string `stack` is used.
 * @returns a newline-prefixed block of at most four frame lines, or ''.
 */
function formatStackFrames(error) {
  if (typeof error?.stack !== 'string' || error.stack === '') return ''
  const frames = error.stack.split(/\r?\n/).filter(line => /^\s+at /.test(line))
  if (frames.length === 0) return ''
  return `\n${frames.slice(0, 4).join('\n')}`
}

/**
 * The attempt record, rendered only when a retry actually happened.
 *
 * A first-try outcome needs no line: `attempts: 1` is the normal case, and printing it on
 * every review would be noise around the line that matters (PASS/FAIL). When a second child
 * was started, the reader has to be able to tell a retried PASS from a first-try one and to
 * see why the retry was spent, so this names the reason that was retried. The final reason
 * is deliberately not repeated: on the incomplete path the refusal line already ends with
 * `(stopReason: …)`, and on a PASS it is necessarily `completed`. Every field is type-checked
 * and flattened, because `renderReview` is exported and is deliberately called with
 * hand-built shapes: a newline in a payload must not forge a second line of the report.
 */
function renderAttemptRecord(outcome) {
  const attempts = Number.isInteger(outcome?.attempts) ? outcome.attempts : null
  if (attempts === null || attempts <= 1) return null
  const one = value => String(value).replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 80)
  const max =
    Number.isInteger(outcome?.maxAttempts) && outcome.maxAttempts >= attempts
      ? outcome.maxAttempts
      : attempts
  const prior =
    typeof outcome?.priorStopReason === 'string' && outcome.priorStopReason !== ''
      ? one(outcome.priorStopReason)
      : null
  // A completed child whose output was rejected also retries, and its stopReason is
  // `completed` — so the stop reason alone cannot distinguish that retry from a transient
  // one. The suffix says which cause spent the budget.
  const rejected = outcome?.priorOutputRejected === true
  const detail =
    prior === null
      ? rejected
        ? ' (previous output rejected)'
        : ''
      : ` (prior stopReason: ${prior}${rejected ? '; previous output rejected' : ''})`
  return `attempt ${attempts}/${max}${detail}`
}

/**
 * The isolation evidence lines.
 *
 * WHY THIS IS RENDERED AT ALL: a review that snapshotted the project and verified it afterwards
 * is a different article from one that ran with no way back, and the difference was invisible
 * in the report. The incident that motivated isolation also motivated saying so out loud.
 *
 * Shape-guarded like the rest of the renderer: it is exported and called with hand-built
 * objects, so every field is checked before it is dereferenced.
 *
 * @param isolation - the `isolation` record on a runReview outcome.
 * @returns zero or more lines of evidence.
 */
export function renderIsolation(isolation) {
  if (!isNonEmptyObject(isolation) || isolation.enabled !== true) return []
  const fence = isNonEmptyObject(isolation.fence) ? isolation.fence : null
  const count = value => (Array.isArray(value) ? value.length : 0)
  const files = Number.isInteger(isolation.files) ? isolation.files : null

  const lines = []
  if (fence === null) {
    lines.push('reviewer isolation: the reviewer worked on a disposable copy, but the project was not verified.')
  } else if (fence.clean === true) {
    const unhashed = Number.isInteger(isolation.unhashed) ? isolation.unhashed : 0
    lines.push(
      'reviewer isolation: the reviewer worked on a disposable copy; the project was verified after the review',
      `and is unchanged (${files === null ? 'an unknown number of' : files} paths checked, ` +
        `${isolation.contentHashed === true ? 'every file content hashed' : `but ${unhashed} file(s) had no content digest`}).`,
    )
  } else {
    lines.push(
      'reviewer isolation: CONTAMINATED — the review changed the project it was reviewing ' +
        `(deleted ${count(fence.deleted)}, modified ${count(fence.modified)}, added ${count(fence.added)}, ` +
        `possibly changed ${count(fence.touched)}, unverifiable ${count(fence.unverified)}, ` +
        `restored ${count(fence.restored)}).`,
    )
  }

  if (isNonEmptyObject(isolation.cleanup) && isolation.cleanup.ok !== true) {
    const path = typeof isolation.cleanup.path === 'string' ? isolation.cleanup.path : '(unknown)'
    lines.push(
      `reviewer isolation: the snapshot was kept at ${path} — ${String(isolation.cleanup.reason ?? 'cleanup failed')}.`,
    )
    // THE PATH ALONE IS NOT A REMEDY. The root is under %TEMP% with a generated name; a reader
    // told only that it exists has to reconstruct the command, and reconstructing it wrongly
    // (recursive delete of the wrong directory) is the incident this whole module exists for.
    // The command is printed as the plugin computed it, flattened to one line.
    if (typeof isolation.cleanup.remedy === 'string' && isolation.cleanup.remedy !== '') {
      lines.push(`  to remove it: ${oneLine(isolation.cleanup.remedy)}`)
    }
    if (isNonEmptyObject(isolation.cleanup.pending) && isolation.cleanup.pending.ok === true) {
      lines.push(
        '  it is also recorded in the durable cleanup list, so the next plugin start (or the ' +
          'bounded retry) removes it once nothing holds it.',
      )
    }
  }

  // WHAT THE SNAPSHOT DID NOT COVER. Printed only when the record carries the scope, so the
  // older hand-built shapes render exactly as before; a real review always carries it.
  const caps = isNonEmptyObject(isolation.caps) ? isolation.caps : null
  const exclusions = isNonEmptyObject(isolation.exclusions) ? isolation.exclusions : null
  if (caps !== null || exclusions !== null) {
    const patterns = Array.isArray(exclusions?.patterns) ? exclusions.patterns : []
    const scope = []
    if (caps !== null) {
      const mb = Number.isFinite(caps.maxMb) ? caps.maxMb : '?'
      const entries = Number.isFinite(caps.maxFiles) ? caps.maxFiles : '?'
      scope.push(`capped at ${mb} MB / ${entries} entries`)
    }
    scope.push(patterns.length > 0 ? `exclude [${patterns.join(', ')}]` : 'no exclusions')
    lines.push(`reviewer isolation: snapshot scope — ${scope.join('; ')}.`)
    const excludedPaths = Array.isArray(exclusions?.paths) ? exclusions.paths : []
    const total = Number.isInteger(exclusions?.total) ? exclusions.total : excludedPaths.length
    if (total > 0) {
      lines.push(
        'reviewer isolation: EXCLUDED from the snapshot and the fence, so NOT verified: ' +
          `${excludedPaths.slice(0, 6).join(', ')}` +
          (total > Math.min(excludedPaths.length, 6) ? ` (+${total - Math.min(excludedPaths.length, 6)} more)` : '') +
          '. A change under one of those paths would not be detected, and would not be restored.',
      )
    }
  }

  // THE CONFIGURATION ITSELF CAN BE WRONG. A cap or an exclusion entry the reader refused means
  // the snapshot ran under a value the user did not write; that is reported next to the scope it
  // changed rather than left in a warning nobody reads.
  const configProblems = Array.isArray(isolation.configProblems) ? isolation.configProblems : []
  if (configProblems.length > 0) {
    lines.push(
      `reviewer isolation: the snapshot configuration was not usable — ${configProblems
        .slice(0, 3)
        .map(oneLine)
        .join('; ')}`,
    )
  }
  // A LIST THAT COULD NOT BE READ IS NOT AN EMPTY LIST. The sweep treats an unreadable pending
  // file as "nothing pending", which is the fail-open direction for cleanup tracking; this line
  // is the only thing that distinguishes it from a clean state.
  const cleanupProblems = Array.isArray(isolation.pendingCleanupProblems)
    ? isolation.pendingCleanupProblems
    : Array.isArray(isolation.sweep?.problems)
      ? isolation.sweep.problems
      : []
  if (cleanupProblems.length > 0) {
    lines.push(
      `reviewer isolation: the leftover-snapshot list could not be read, so earlier leftovers are ` +
        `NOT being tracked — ${cleanupProblems.slice(0, 3).map(oneLine).join('; ')}`,
    )
  }
  return lines
}

/**
 * Render a review as text for the tool result.
 *
 * THE GUARD IS SHAPE-BASED, NOT A STATUS LIST. An earlier version enumerated the
 * statuses it knew about (`unavailable`/`incomplete`/`exhausted`) and fell through
 * to code that reads `verdict.overall`. Every status added later — `not-enabled`,
 * `disabled`, `misconfigured` — therefore THREW `TypeError: Cannot read properties
 * of undefined (reading 'overall')`. The host converts a throwing `render` into an
 * opaque projection error, so the model saw no refusal text at all on the module's
 * most common refusal path. Enumerating statuses cannot be made safe by being
 * careful; the check has to be "did a graded review actually happen".
 *
 * @param outcome - what {@link runReview} returned.
 * @returns a human-readable report.
 */
export function renderReview(outcome) {
  const out = []

  // A COMPLETED REVIEWER WHOSE OUTPUT WAS REJECTED. This is not "did not run": children ran
  // and completed, but the final reply was unparseable or violated the contract, so there is
  // no verdict to score. It is rendered here, explicitly, with the bounded violations and the
  // (already truncated) rejected reply — a failure the reader can act on, never a PASS.
  if (outcome?.status === 'invalid-output') {
    const roundLabel =
      Number.isInteger(outcome.round) && Number.isInteger(outcome.maxRounds)
        ? ` (round ${outcome.round}/${outcome.maxRounds})`
        : ''
    out.push(`independent review FAILED — the reviewer's output was rejected as invalid${roundLabel}`)
    out.push(outcome.reason ?? 'no reason was recorded')
    const review = isNonEmptyObject(outcome.review) ? outcome.review : {}
    const schemaErrors = Array.isArray(review.schemaErrors) ? review.schemaErrors : []
    if (schemaErrors.length > 0) {
      out.push('', 'schema violations (bounded):')
      for (const error of schemaErrors.slice(0, 8)) {
        const path = typeof error?.path === 'string' ? oneLine(error.path).slice(0, 120) : '$'
        const message =
          typeof error?.message === 'string' ? oneLine(error.message).slice(0, 200) : 'invalid'
        out.push(`  ${path}: ${message}`)
      }
      if (schemaErrors.length > 8) out.push(`  (+${schemaErrors.length - 8} more)`)
    }
    if (typeof review.raw === 'string' && review.raw !== '') {
      out.push('', 'the rejected final reply (truncated) follows:', review.raw)
    }
    const attemptLine = renderAttemptRecord(outcome)
    if (attemptLine !== null) out.push('', attemptLine)
    for (const line of renderVerificationAudit(outcome?.verification)) out.push('', line)
    for (const line of renderIsolation(outcome?.isolation)) out.push('', line)
    return out.join('\n')
  }

  // The guard covers EVERY field the body dereferences, INCLUDING ARRAY ELEMENTS.
  //
  // This comment previously claimed "no outcome shape can throw" while the loops below
  // read `entry.dimension` and `issue.severity`: `perDimension: [null]` threw
  // "Cannot read properties of null (reading 'dimension')". Checking that a value IS an
  // array says nothing about its elements, so element shape is asserted too. A guard
  // whose claim outruns its checks is worse than no guard, because readers stop looking.
  const allObjects = list => Array.isArray(list) && list.every(item => isNonEmptyObject(item))

  const renderable =
    outcome?.status === 'reviewed' &&
    isNonEmptyObject(outcome.verdict) &&
    isNonEmptyObject(outcome.review) &&
    Array.isArray(outcome.verdict.failedVeto) &&
    allObjects(outcome.review.perDimension) &&
    allObjects(outcome.review.issues) &&
    Array.isArray(outcome.review.verified)

  if (!renderable) {
    out.push(`independent review did not run: ${outcome?.reason ?? 'no reason was recorded'}`)
    if (outcome?.detail) out.push(outcome.detail)
    if (outcome?.status && outcome.status !== 'reviewed') out.push(`(status: ${outcome.status})`)
    // The retry record is printed on the refusal path too: "incomplete after 2 attempts"
    // is a different operational fact from "incomplete on the first child".
    const attemptLine = renderAttemptRecord(outcome)
    if (attemptLine !== null) out.push(attemptLine)
    // THE DEPTH DECISION IS PRINTED ON THE REFUSAL PATH TOO — that is where it matters most. A
    // review that did not run because the class was refused, or because no human confirmed the
    // depth, is exactly the outcome a reader has to be able to reconstruct afterwards.
    for (const line of renderVerificationAudit(outcome?.verification)) out.push(line)
    for (const line of renderIsolation(outcome?.isolation)) out.push(line)
    return out.join('\n')
  }

  const { verdict, review } = outcome
  out.push(
    `${outcome.passed ? 'PASS' : 'FAIL'} — independent review round ${outcome.round}/${outcome.maxRounds}`,
  )
  out.push(`overall ${verdict.overall ?? 'n/a'} (bar ${verdict.bar}); ${verdict.reason}`)
  // AFTER the PASS/FAIL headline: the first line is a contract other tooling reads, and the
  // attempt record is supplementary. Only a retried review prints it, so a first-try verdict
  // is unchanged.
  const attemptLine = renderAttemptRecord(outcome)
  if (attemptLine !== null) out.push(attemptLine)

  if (review.perDimension.length) {
    out.push('', 'dimensions:')
    for (const entry of review.perDimension) {
      const veto = verdict.failedVeto.includes(entry.dimension) ? '  <-- VETO FAILED' : ''
      out.push(`  ${entry.dimension}: ${entry.score}${veto}`)
      if (entry.rationale) out.push(`      ${entry.rationale}`)
    }
  }

  if (!review.parsed) {
    out.push('', 'the reviewer did not return the required JSON; its raw reply follows:', review.raw)
  }

  if (review.issues.length) {
    // Reachability is printed for every issue, because it is what decided the verdict. A
    // human reading a PASS needs to see which findings the gate declined to block on, and a
    // human reading a FAIL needs to see that the blocking ones are actually reachable.
    out.push('', `issues (${review.issues.length}):`)
    for (const issue of review.issues) {
      const reach = issue.reachable ? 'reachable' : 'UNREACHABLE — recorded, does not block'
      out.push(`  [${issue.severity}]${issue.dimension ? ` (${issue.dimension})` : ''} ${issue.where} — ${reach}`)
      out.push(`      what: ${issue.what}`)
      out.push(`      fix:  ${issue.fix}`)
      if (issue.reach) out.push(`      reach: ${issue.reach}`)
    }
  }

  if (review.observations?.length) {
    out.push('', `observations (${review.observations.length}, none of which affect the verdict):`)
    for (const observation of review.observations) out.push(`  - ${observation}`)
  }

  if (verdict.unjustifiedVeto?.length) {
    out.push(
      '',
      `note: ${verdict.unjustifiedVeto.join(', ')} scored below the bar, but every cited defect was ` +
        'marked unreachable, so it did not block. Re-score it if a real call sequence does reach one.',
    )
  }
  if (verdict.unexplainedVeto?.length) {
    out.push(
      '',
      `note: ${verdict.unexplainedVeto.join(', ')} scored below the bar with no issue citing it, which ` +
        'blocked the review. A rating without a cited cause cannot be acted on — cite the defect.',
    )
  }

  if (review.verified.length) {
    out.push('', 'the reviewer says it verified:', ...review.verified.map(item => `  - ${item}`))
  }

  if (outcome.passed) {
    out.push('', 'The reviewer could not find a defect that blocks delivery.')
  } else {
    out.push('', 'Address the issues above, then run workflow_review again with round incremented.')
  }

  // WHAT LEVEL OF VERIFICATION THIS VERDICT WAS REACHED UNDER, at the end of the report where a
  // reader who has just seen the verdict will look for it.
  for (const line of renderVerificationAudit(outcome.verification)) out.push('', line)

  // THE ISOLATION EVIDENCE, for the same reason: a reader has to be able to tell a review that
  // snapshotted and verified the project from one that ran with no way back.
  for (const line of renderIsolation(outcome.isolation)) out.push('', line)

  return out.join('\n')
}

// ---------------------------------------------------------------------------
// risk-based verification depth: which harness covers which file
// ---------------------------------------------------------------------------
//
// WHY THE MAPPING IS READ FROM THE HARNESSES THEMSELVES
//
// "ordinary logic = unit + the harnesses covering the touched files" is only a policy if
// something knows what covers what. A hand-written table in this module would be a second
// source of truth about tools that already declare their own targets, and it would rot in the
// silent direction: a harness renamed or re-pointed would keep its old entry, so the policy
// would keep recommending a harness that no longer covers the file — recommending LESS work
// while looking exactly as confident.
//
// So each harness's target file is READ from its own `file:` / `FILE` / `CLIENT` declaration,
// and a harness whose target cannot be read is reported as unmapped rather than guessed at.
// The two consequences are deliberate:
//
//  - a harness added later is picked up with no edit here, and
//  - a harness whose shape this reader does not understand shows up as `unmapped`, which
//    `workflow_status` prints, instead of vanishing from the plan.

/** Harnesses that verify the mutation lock itself, not a file. Never a coverage answer. */
const META_HARNESSES = Object.freeze(['mutation-check-lock-probe.mjs'])

/**
 * A path this reader found inside a harness's source, as it writes it.
 *
 * The forms that actually appear in `tooling/`: `file: 'lib/x.js'` (the original harness),
 * `` const FILE = `${ROOT}/lib/client.js` `` and `` const CLIENT = `${ROOT}lib/client.js` ``.
 * The pattern requires a `lib/…​.js` or `tooling/…​.js` tail, so a fixture path mentioned in a
 * string does not become a target by accident.
 */
const HARNESS_TARGET_PATTERN =
  /(?:file|FILE|CLIENT|PANEL|CFG|REVIEW|TOOLS|C|G|target|TARGET)\s*[:=]\s*[`'"](?:[^`'"]*?)((?:lib|tooling)\/[A-Za-z0-9_./-]+\.(?:m?js|cjs|json|ya?ml))[`'"]/g

/**
 * Where `tooling/` lives for the project being reviewed, or null when no project was named.
 *
 * IT IS NOT DERIVED FROM THIS MODULE'S LOCATION ANY MORE. That was the defect: an installed copy
 * answered "which harnesses cover lib/approval.js" by reading the INSTALLED PLUGIN's own harness
 * table, so every external project was told to run a harness suite that belongs to this plugin and
 * tests this plugin's code. A review of project B must read project B's `tooling/`; when project B
 * has none, the honest answer is "this project has no harness table", never "borrow the
 * installation's".
 *
 * @param projectDir - the reviewed project directory.
 * @returns the absolute `tooling` path, or null when no project was given.
 */
function projectToolingDir(projectDir) {
  if (typeof projectDir !== 'string' || projectDir === '') return null
  return join(projectDir, 'tooling')
}

/**
 * Read each mutation harness's target file from the harness itself.
 *
 * PROJECT-SCOPED: the table is the REVIEWED project's own `<project>/tooling`. `options.tooling`
 * is kept as an explicit seam for tests (and remains a caller's assertion that a table exists
 * there — its absence is reported as unreadable, not as "no table").
 *
 * @param options - `{ projectDir, tooling }`; `projectDir` selects the reviewed project,
 *   `tooling` overrides the directory outright.
 * @returns `{ harnesses, unmapped, unreadable, absent, note }`.
 */
export function discoverMutationHarnesses(options = {}) {
  const seam = typeof options.tooling === 'string' && options.tooling !== '' ? options.tooling : null
  const dir = seam ?? projectToolingDir(options.projectDir)
  const harnesses = []
  const unmapped = []

  // NO PROJECT, NO TABLE. There is deliberately no fallback to this installation's `tooling/`:
  // that fallback is what told an external project to run the wrong suite.
  if (dir === null) {
    return {
      harnesses,
      unmapped,
      unreadable: false,
      absent: true,
      note: 'no project directory was supplied, so this project has no harness table to read; ' +
        "the installed plugin's harnesses are never borrowed",
    }
  }

  let names
  try {
    names = readdirSync(dir).filter(name => /^mutation-check(?:-.*)?\.mjs$/.test(name)).sort()
  } catch (error) {
    // A MISSING TABLE IS A DIFFERENT FACT FROM AN UNREADABLE ONE, and only the derived path may
    // call it missing: a project without `tooling/` simply has no harness table, while an
    // EXPLICITLY named directory that does not exist is a claim that failed and is reported as
    // unreadable. Neither may read as "no harness covers these files", which would be a reason to
    // skip the step.
    if (error?.code === 'ENOENT' && seam === null) {
      return {
        harnesses,
        unmapped,
        unreadable: false,
        absent: true,
        note: `this project has no harness table (no tooling directory at ${dir})`,
      }
    }
    // AN UNREADABLE TOOLING DIRECTORY IS REPORTED, NEVER READ AS "NOTHING COVERS THIS". The
    // difference matters: "no harness covers these files" would be a reason to skip the
    // harness step, and the honest statement is "this check could not run".
    return {
      harnesses,
      unmapped: [`the tooling directory could not be read (${safeErrorText(error)})`],
      unreadable: true,
      absent: false,
      note: null,
    }
  }

  if (names.length === 0) {
    return {
      harnesses,
      unmapped,
      unreadable: false,
      absent: true,
      note: `this project has no harness table (no mutation-check-*.mjs in ${dir})`,
    }
  }

  for (const name of names) {
    if (META_HARNESSES.includes(name)) {
      unmapped.push(`${name} (a lock probe, not a coverage harness)`)
      continue
    }
    let source
    try {
      source = readFileSync(join(dir, name), 'utf8')
    } catch (error) {
      unmapped.push(`${name} (unreadable: ${safeErrorText(error)})`)
      continue
    }
    const targets = []
    HARNESS_TARGET_PATTERN.lastIndex = 0
    let match
    while ((match = HARNESS_TARGET_PATTERN.exec(source)) !== null) {
      const path = normalisePath(match[1])
      if (path !== null && !targets.includes(path)) targets.push(path)
    }
    if (targets.length === 0) {
      unmapped.push(`${name} (no target file is declared in a form this reader understands)`)
      continue
    }
    harnesses.push({ name, path: join(dir, name), targets })
  }

  return { harnesses, unmapped, unreadable: false, absent: false, note: null }
}

/** A safe one-line rendering of an error. */
function safeErrorText(error) {
  try {
    return String(error?.message ?? error)
  } catch {
    return 'unprintable error'
  }
}

/**
 * A changed-file path in the form a harness target is declared: project-relative, forward slashes.
 *
 * AN ABSOLUTE PATH INSIDE THE PROJECT IS RELATIVISED; anything else (another project's absolute
 * path, a path outside the project, an unusable value) returns null and matches nothing.
 *
 * @param file - a `changed_files` entry.
 * @param projectDir - the reviewed project, when known.
 * @returns the project-relative path, or null.
 */
function changedFileKey(file, projectDir) {
  const normalised = normalisePath(file)
  if (normalised === null) return null
  const absolute = isAbsolute(normalised) || /^[A-Za-z]:/.test(normalised)
  if (!absolute) return normalised
  if (typeof projectDir !== 'string' || projectDir === '') return null
  const rel = relative(projectDir, normalised)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  return normalisePath(rel)
}

/**
 * Whether a harness covers any of the files.
 *
 * PATH MATCH, NOT BASENAME MATCH. The old rule compared basenames, so a harness targeting
 * `lib/config.js` also claimed coverage of `other-project/lib/config.js` — a same-named file in a
 * different directory earned the harness name (and a green run) without the harness ever reading
 * it. Both sides are normalised project-relative paths now, and the comparison is exact.
 *
 * @param harness - a discovered harness record.
 * @param files - changed files.
 * @param projectDir - the reviewed project, so an absolute path can be relativised.
 * @returns true when at least one file matches one of the harness's targets.
 */
function harnessCovers(harness, files, projectDir) {
  const targets = Array.isArray(harness?.targets) ? harness.targets : []
  if (targets.length === 0) return false
  const keys = files.map(file => changedFileKey(file, projectDir)).filter(file => file !== null)
  return keys.some(file => targets.includes(file))
}

/**
 * The harnesses that must run, for one resolved depth and one set of files.
 *
 * `atMost` is the class's own rung, so `ui` gets the ONE relevant harness and `logic` gets all
 * of them, with no `if (class === …)` anywhere: the depth IS the rule. The order is the
 * discovery order, which is sorted by name, so the answer is stable across runs.
 *
 * `projectDir` IS REQUIRED FOR A REAL ANSWER: the table read is the reviewed project's own
 * `tooling/`. Without it the plan says "this project has no harness table" rather than borrowing
 * the installed plugin's — that borrowing is the defect this parameter closes.
 *
 * @param options - `{ depth, files, projectDir, tooling }`.
 * @returns `{ required, unmapped, note }`.
 */
export function harnessesForDepth(options = {}) {
  const depth = Number.isInteger(options.depth) ? options.depth : VERIFICATION_DEPTHS.UNIT
  const files = Array.isArray(options.files) ? options.files.filter(file => typeof file === 'string') : []
  const projectDir = typeof options.projectDir === 'string' && options.projectDir !== '' ? options.projectDir : null
  const discovered = discoverMutationHarnesses(options)
  const covering = discovered.harnesses.filter(harness => harnessCovers(harness, files, projectDir))
  const unreadable = discovered.unreadable === true

  if (depth <= VERIFICATION_DEPTHS.UNIT) {
    return {
      required: [],
      covering: covering.map(harness => harness.name),
      unmapped: discovered.unmapped,
      unreadable,
      note:
        'depth 0 runs the unit suite only. A mutation harness is NOT implied by this depth; ' +
        'run one only if you have a specific reason to.',
    }
  }

  if (files.length === 0) {
    return {
      required: [],
      covering: [],
      unmapped: discovered.unmapped,
      unreadable,
      // FAIL CLOSED, AND SAY SO. With no file list there is nothing to match, and "no harness
      // covers the files you did not list" must not read as permission to skip the step.
      note:
        'no changed files were supplied, so no harness could be selected. Pass changed_files (or a ' +
        'diff) to get the harnesses this depth requires.',
    }
  }

  if (covering.length === 0) {
    return {
      required: [],
      covering: [],
      unmapped: discovered.unmapped,
      unreadable,
      note: unreadable
        ? `the harness table could not be read in this project (${discovered.unmapped[0] ?? 'tooling/ is missing'}); ` +
          'this is not "no harness covers the files". Independent review is the substitute.'
        : discovered.absent === true
          ? `${discovered.note ?? 'this project has no harness table'}. No mutation harness can be ` +
            "selected for it, and the installed plugin's harnesses are never borrowed. That is a " +
            'statement about THIS project, not a waiver: independent review is the substitute, so run it.'
          : `no mutation harness in tooling/ covers ${files.slice(0, 3).join(', ')}` +
            `${files.length > 3 ? ' and more' : ''}. That is a statement about the repository, not a ` +
            'waiver: independent review is the substitute, so run it.',
    }
  }

  const required = depth === VERIFICATION_DEPTHS.HARNESS
    ? [mostSpecificHarness(covering)]
    : covering
  return {
    required: required.map(harness => harness.name),
    covering: covering.map(harness => harness.name),
    targets: required.map(harness => ({ name: harness.name, targets: [...harness.targets] })),
    unmapped: discovered.unmapped,
    unreadable,
    note:
      depth === VERIFICATION_DEPTHS.HARNESS
        ? `depth 1 runs the ONE covering harness whose targets are narrowest (${required[0].name}, ` +
          `${required[0].targets.length} target(s)); ${covering.length - 1} further covering ` +
          'harness(es) were NOT required at this depth.'
        : `depth ${depth} runs every covering harness (${covering.length}).`,
  }
}

/**
 * The covering harness whose targets are the narrowest, so "the one relevant harness" is the
 * one that was written for these files rather than the one that happens to sort first.
 *
 * ALPHABETICAL ORDER WAS WRONG HERE, and the wrongness was measurable: for a `lib/client.js`
 * change the covering set is `{mutation-check-approval, mutation-check-client,
 * mutation-check-panel, mutation-check-project-tab}`, and picking by name selected the
 * approval harness — the broadest of the four, the only one that is not about the browser
 * half at all. Ranking by target count selects `mutation-check-client.mjs`, which is the
 * harness that was written for that file.
 *
 * The tie-break is the harness name, so the answer does not depend on directory order.
 */
function mostSpecificHarness(covering) {
  return [...covering].sort((left, right) => {
    const leftCount = Array.isArray(left.targets) ? left.targets.length : Number.MAX_SAFE_INTEGER
    const rightCount = Array.isArray(right.targets) ? right.targets.length : Number.MAX_SAFE_INTEGER
    if (leftCount !== rightCount) return leftCount - rightCount
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  })[0]
}

/**
 * The audit record for one verification decision.
 *
 * WHAT THIS IS FOR, AND WHAT IT IS NOT. The user's requirement was that a decision be RECORDED
 * so a later reader can see what was deliberately skipped and why. This record is that: it
 * states the class named, the class the evidence supported, the depth actually used, who
 * confirmed it, and — when a class was refused — the exact contradiction. It is an AUDIT TRAIL,
 * not an enforcement: `enforced` is what refuses, and this only makes the outcome legible
 * afterwards. A record that is missing is reported as missing rather than as agreement.
 *
 * @param resolution - what `resolveVerificationDepth` returned.
 * @param extra - `{ policy, confirmation, harnesses, humanCheck, independentReview }`.
 * @returns a JSON-serialisable record.
 */
export function buildVerificationAudit(resolution, extra = {}) {
  const declared = resolution?.declared ?? null
  const derived = resolution?.derived ?? null
  const depth = Number.isInteger(resolution?.depth) ? resolution.depth : null
  const deferred = declared === null && derived === null && resolution?.evidence === 'none'

  const skipped = []
  if (depth !== null) {
    if (depth <= VERIFICATION_DEPTHS.UNIT) skipped.push('every mutation harness')
    if (depth === VERIFICATION_DEPTHS.HARNESS) {
      skipped.push('every covering mutation harness except the one required')
    }
    if (depth < MAX_VERIFICATION_DEPTH) skipped.push('independent review')
  } else {
    skipped.push('the whole policy — no class or depth could be resolved')
  }

  return {
    class: resolution?.resolved ?? null,
    classSource: declared === null ? (derived === null ? 'none' : 'evidence') : 'declaration',
    declaredClass: declared,
    declaredRaw: resolution?.declaredRaw ?? null,
    derivedClass: derived,
    evidence: resolution?.evidence ?? 'none',
    depth,
    depthLabel: resolution?.depthLabel ?? null,
    refused: resolution?.refused === true,
    refusal: resolution?.refusal ?? null,
    files: Array.isArray(resolution?.files) ? resolution.files : [],
    rejectedFiles: Array.isArray(resolution?.rejectedFiles) ? resolution.rejectedFiles : [],
    unknownFiles: Array.isArray(resolution?.unknownFiles) ? resolution.unknownFiles : [],
    reasons: Array.isArray(resolution?.reasons) ? resolution.reasons : [],
    uiTouched: resolution?.uiTouched === true,
    uiReasons: Array.isArray(resolution?.uiReasons) ? resolution.uiReasons : [],
    escalated: typeof resolution?.escalated === 'string' ? resolution.escalated : null,
    // WHICH CLASSIFIER SHAPED THIS. The built-in lists describe this plugin's own repository;
    // an external project's declared lists are the difference between "logic" and a security
    // refusal, so the audit records them (and whether they were usable) rather than only the
    // resulting class.
    classification: resolution?.classification ?? null,
    classificationUsable: resolution?.classificationUsable !== false,
    classificationProblems: Array.isArray(resolution?.classificationProblems)
      ? resolution.classificationProblems
      : [],
    selfProject: resolution?.selfProject !== false,
    skipped,
    policy: extra.policy ?? DEFAULT_VERIFICATION.policy,
    // A LABEL, NOT AN OBJECT. This field is rendered as "confirmed by <value>" in two places, so an
    // object here printed `confirmed by [object Object]`, which is a record that says nothing. A
    // confirmation is only ever recorded once it is a real token, so the presence of ANY usable
    // confirmation is what the label reports.
    confirmedBy: isUsableConfirmation(extra.confirmation)
      ? 'user-question'
      : extra.confirmation === undefined || extra.confirmation === null
        ? 'nobody'
        : 'not confirmed',
    requiredHarnesses: Array.isArray(extra.harnesses?.required) ? extra.harnesses.required : [],
    harnessNote: extra.harnesses?.note ?? null,
    harnessUnmapped: Array.isArray(extra.harnesses?.unmapped) ? extra.harnesses.unmapped : [],
    harnessUnreadable: extra.harnesses?.unreadable === true,
    humanCheck: extra.humanCheck ?? { required: false, asserted: false, confirmedBy: 'nobody' },
    independentReview: extra.independentReview ?? { required: false, ran: false },
    // THE DECLARATION WAS CHECKED AGAINST THE WORKING TREE, OR IT WAS NOT. Recorded here so
    // the verdict, the reviewer-facing prompt and the tool result all state which happened.
    // THE WHOLE AUDIT IS NOT PERSISTED: this record lives in the in-process review outcome and
    // is gone with the session. `workflow_advance action=record-review` writes only a bounded
    // summary of it (`git_cross_check`: checked/complete, capped missing list, missingTotal,
    // capped untracked list, capped deleted list and reason) into the FEATURES.json evidence row,
    // so a later reader can answer "was the file list the author gave the actual change" without
    // the session — but the full reconciliation is not durable and the persisted lists are
    // capped. `null` means no declaration was supplied at all, which is a different fact from
    // "git was unavailable".
    gitCrossCheck: extra.gitChanges ?? null,
    // What the decision means when it is read back by someone who was not there: the shallowest
    // class was NOT used, and here is what was. `deferred` is the honest case where nothing at
    // all was declared or supplied, which is also the case that runs today's behaviour.
    deferred,
  }
}

/**
 * Whether a class requires an independent reviewer child, and whether it requires everything.
 *
 * `required` is what `enforced` refuses on. Under the default `off` policy this is REPORTED and
 * nothing is refused, which is why the reviewer's prompt is told the depth either way.
 */
export function classRequirements(className) {
  const entry = isChangeClass(className) ? CHANGE_CLASSES[className] : null
  return {
    class: entry?.id ?? null,
    humanCheck: entry?.humanCheck === true,
    independentReviewRequired: entry?.independentReview === 'required',
    shallowest: entry?.shallowest ?? MAX_VERIFICATION_DEPTH,
  }
}

/**
 * Render the verification plan for a human or a model, from the audit record.
 *
 * A RENDERER MUST NEVER ASSUME THE SHAPE OF HAND-EDITABLE DATA, and the audit record is
 * assembled from several of them (a class string, a resolution, a harness list). Every field
 * is therefore read through a type check and every line is flattened to ONE line before it is
 * printed: a `changed_files` entry containing a newline would otherwise forge extra lines into
 * a report a model reads as instructions, which is the defect this codebase already fixed once
 * in `renderStatus`.
 *
 * @param audit - the record from {@link buildVerificationAudit}, or anything else.
 * @returns lines to print; empty when there is nothing to say.
 */
export function renderVerificationAudit(audit) {
  if (audit === null || typeof audit !== 'object' || Array.isArray(audit)) return []
  const out = []
  const one = value => String(value).replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 400)

  const className = typeof audit.class === 'string' && audit.class !== '' ? audit.class : '(unresolved)'
  const depth = Number.isInteger(audit.depth) ? audit.depth : null
  const label = typeof audit.depthLabel === 'string' && audit.depthLabel !== ''
    ? audit.depthLabel
    : depth === null
      ? 'no depth could be resolved'
      : `depth ${depth}`

  out.push(`verification: class "${one(className)}" at depth ${depth ?? '?'} (${one(label)})`)
  out.push(
    `  how the class was reached: ${one(audit.classSource ?? 'unknown')}` +
      (typeof audit.declaredClass === 'string' ? ` (declared "${one(audit.declaredClass)}")` : '') +
      (typeof audit.derivedClass === 'string' ? ` (evidence implied "${one(audit.derivedClass)}")` : '')
  )
  if (audit.evidence === 'none') {
    out.push(
      typeof audit.escalated === 'string' && audit.escalated !== ''
        ? `  no evidence: ${one(audit.escalated)}`
        : '  no evidence: no changed files and no diff were supplied, so nothing could be derived from ' +
            'the change itself; the declared class stands',
    )
  }
  if (audit.refused === true) {
    // UNDER advisory/off THE DECLARATION IS REPORTED, NOT REFUSED. The old text said
    // "CLASS REFUSED" under every policy, so an advisory project saw a refusal that did not
    // happen and learned to ignore the line — exactly the noise A4 reported. The wording now
    // states which policy is actually enforcing.
    const enforced = audit.policy === 'enforced'
    out.push(
      enforced
        ? `  CLASS REFUSED — ${one(audit.refusal ?? 'no reason was recorded')}`
        : `  DECLARATION CONTRADICTED (policy ${one(audit.policy ?? 'off')}: reported, not blocking; ` +
          `enforced would refuse) — ${one(audit.refusal ?? 'no reason was recorded')}`,
    )
  }
  if (audit.classification !== null && typeof audit.classification === 'object') {
    const sources = Array.isArray(audit.classification.sources) ? audit.classification.sources : []
    const security = Array.isArray(audit.classification.security) ? audit.classification.security : []
    const ui = Array.isArray(audit.classification.ui) ? audit.classification.ui : []
    // THE DECLARATION THAT PRODUCED THE CLASS. A data file graded `docs` is only explicable if the
    // audit shows the `nonExecutable` pattern that declared it, and a reader must be able to see
    // that a security/UI surface was checked first rather than assume the data rule overrode it.
    const nonExecutable = Array.isArray(audit.classification.nonExecutable)
      ? audit.classification.nonExecutable
      : []
    out.push(
      `  project classification: sources=[${sources.slice(0, 6).map(one).join(', ')}] ` +
        `security=[${security.slice(0, 6).map(one).join(', ')}] ui=[${ui.slice(0, 6).map(one).join(', ')}] ` +
        `nonExecutable=[${nonExecutable.slice(0, 6).map(one).join(', ')}] ` +
        `allowUnknownSources=${audit.classification.allowUnknownSources === true} ` +
        `inferUiFromExtensions=${audit.classification.inferUiFromExtensions !== false}` +
        (audit.selfProject === false ? ' (external project: built-in lists not applied)' : ''),
    )
  }
  if (audit.classificationUsable === false) {
    const problems = Array.isArray(audit.classificationProblems) ? audit.classificationProblems : []
    out.push(
      `  project classification UNUSABLE — ${problems.slice(0, 3).map(one).join('; ') || 'no reason recorded'}; ` +
        'the fail-closed default was used instead',
    )
  }
  const files = Array.isArray(audit.files) ? audit.files : []
  if (files.length > 0) out.push(`  files read as evidence: ${files.slice(0, 8).map(one).join(', ')}`)
  // THE FILE LIST WAS A CLAIM UNTIL GIT CONFIRMED IT. Printed whenever a declaration was
  // supplied — including the `NOT CHECKED` case, because an unchecked claim that reads as
  // "nothing to report" is exactly how a subset of the real change gets through.
  const gitAudit = audit.gitCrossCheck
  if (gitAudit !== null && typeof gitAudit === 'object' && !Array.isArray(gitAudit)) {
    const checked = gitAudit.checked === true
    // A CAPPED SCAN IS NOT "CONFIRMED". The old line said a checked comparison was confirmed
    // whether or not it covered the whole change; a security path sorted past the cap was never
    // looked at. The incomplete case is named as such, and the reason says how many paths were
    // compared and how many existed.
    const complete = gitAudit.complete !== false
    // A FAILED GIT CALL IS NOT A TRUNCATED SCAN. `failed` means nothing was compared at all, so
    // it gets its own line and a repair/retry remedy rather than the capped-comparison wording.
    const failed = gitAudit.failed === true
    out.push(
      `  changed-file cross-check: ${
        failed
          ? 'CHECK FAILED — the working tree could not be read'
          : checked
            ? complete
              ? 'git CONFIRMED the working tree was read'
              : 'INCOMPLETE — only part of the working tree was compared'
            : 'NOT CHECKED'
      } — ${one(gitAudit.reason ?? 'no reason recorded')}`,
    )
    if (failed) {
      out.push(
        '  THE CHECK DID NOT RUN — repair git and retry (a stale .git/index.lock, a timeout or a ' +
          'corrupt index); this is not a truncated comparison and narrowing the working tree ' +
          'would not fix it.',
      )
    }
    if (checked && !complete) {
      const compared = Number.isInteger(gitAudit.actualCount) ? gitAudit.actualCount : null
      const total = Number.isInteger(gitAudit.totalPaths) ? gitAudit.totalPaths : null
      const cap = Number.isInteger(gitAudit.pathCap) ? gitAudit.pathCap : null
      out.push(
        '  THE COMPARISON DID NOT COVER THE WHOLE CHANGE — ' +
          `${compared ?? 'the first'} of ${total ?? 'more than ' + (cap ?? '?')} changed path(s) were ` +
          'compared; a path beyond the cap was never evidence, so this is not a clearance.',
      )
    }
    const missing = Array.isArray(gitAudit.missing) ? gitAudit.missing : []
    if (missing.length > 0) {
      const total = Number.isInteger(gitAudit.missingTotal) ? gitAudit.missingTotal : missing.length
      out.push(
        `  DECLARATION INCOMPLETE — git reports ${total} changed path(s) the declaration omitted; ` +
          `they were added to the evidence: ${missing.slice(0, 6).map(one).join(', ')}` +
          (total > missing.length ? ` (+${total - missing.length} more)` : ''),
      )
    }
    // REPORTED, NOT FINGERPRINTED. The reviewer and the classifier saw these; the durable
    // reviewed set did not include them, so deleting one cannot make the verdict stale.
    const untracked = Array.isArray(gitAudit.untracked) ? gitAudit.untracked : []
    if (untracked.length > 0) {
      const total = Number.isInteger(gitAudit.untrackedTotal) ? gitAudit.untrackedTotal : untracked.length
      out.push(
        `  untracked additions (evidence and prompt only; excluded from the durable fingerprint): ` +
          `${untracked.slice(0, 5).map(one).join(', ')}` +
          (total > untracked.length ? ` (+${total - untracked.length} more)` : ''),
      )
    }
    const deletedPaths = Array.isArray(gitAudit.deleted) ? gitAudit.deleted : []
    if (deletedPaths.length > 0) {
      const total = Number.isInteger(gitAudit.deletedTotal) ? gitAudit.deletedTotal : deletedPaths.length
      out.push(
        `  tracked deletions (evidence and prompt only; excluded from the durable fingerprint, ` +
          'because a deleted path cannot be re-read): ' +
          `${deletedPaths.slice(0, 5).map(one).join(', ')}` +
          (total > deletedPaths.length ? ` (+${total - deletedPaths.length} more)` : ''),
      )
    }
    const unused = Array.isArray(gitAudit.unused) ? gitAudit.unused : []
    if (unused.length > 0) {
      const total = Number.isInteger(gitAudit.unusedTotal) ? gitAudit.unusedTotal : unused.length
      out.push(
        `  declared but not reported by git (possibly an earlier commit): ` +
          `${unused.slice(0, 5).map(one).join(', ')}` + (total > unused.length ? ` (+${total - unused.length} more)` : ''),
      )
    }
    const excluded = Array.isArray(gitAudit.excluded) ? gitAudit.excluded : []
    if (excluded.length > 0) {
      out.push(
        `  framework state excluded from the comparison (not code): ${excluded.slice(0, 5).map(one).join(', ')}`,
      )
    }
  }
  const rejected = Array.isArray(audit.rejectedFiles) ? audit.rejectedFiles : []
  if (rejected.length > 0) {
    out.push(
      `  UNUSABLE changed-file entries treated as a security surface: ` +
        `${rejected.slice(0, 4).map(one).join(', ')}`,
    )
  }
  const evidenceReasons = Array.isArray(audit.reasons) ? audit.reasons : []
  if (evidenceReasons.length > 0) {
    out.push(`  evidence notes: ${evidenceReasons.slice(0, 4).map(one).join('; ')}`)
  }
  const unknown = Array.isArray(audit.unknownFiles) ? audit.unknownFiles : []
  if (unknown.length > 0) {
    out.push(
      `  UNCLASSIFIED source file(s) treated as a security surface: ${unknown.slice(0, 4).map(one).join(', ')}`,
    )
  }
  const harnessUnmapped = Array.isArray(audit.harnessUnmapped) ? audit.harnessUnmapped : []
  if (audit.harnessUnreadable === true) {
    out.push(
      `  mutation harness table UNREADABLE — ${harnessUnmapped.slice(0, 2).map(one).join('; ') || 'tooling/ is missing'}; ` +
        'this is not "no harness covers the files"',
    )
  } else if (harnessUnmapped.length > 0) {
    out.push(`  harness discovery notes: ${harnessUnmapped.slice(0, 3).map(one).join('; ')}`)
  }
  const harnesses = Array.isArray(audit.requiredHarnesses) ? audit.requiredHarnesses : []
  if (harnesses.length > 0) {
    out.push(`  mutation harnesses required at this depth: ${harnesses.map(one).join(', ')}`)
  } else if (typeof audit.harnessNote === 'string' && audit.harnessNote !== '') {
    out.push(`  mutation harnesses: none required — ${one(audit.harnessNote)}`)
  }
  const human = audit.humanCheck && typeof audit.humanCheck === 'object' ? audit.humanCheck : {}
  if (human.required === true) {
    out.push(
      `  human check REQUIRED (this class cannot be verified by test alone): ` +
        `attested ${human.asserted === true ? 'yes' : 'NO'}, confirmed by ${one(human.confirmedBy ?? 'nobody')}`,
    )
  }
  const independent = audit.independentReview && typeof audit.independentReview === 'object'
    ? audit.independentReview
    : {}
  if (independent.required === true) {
    out.push(
      '  independent review REQUIRED by this class and NOT degradable: the security class may not be ' +
        'declared down to a shallower depth',
    )
  }
  const skipped = Array.isArray(audit.skipped) ? audit.skipped : []
  out.push(
    skipped.length > 0
      ? `  deliberately skipped at this depth: ${skipped.map(one).join('; ')}`
      : '  deliberately skipped at this depth: nothing',
  )
  out.push(`  decided with: policy=${one(audit.policy ?? 'off')}, confirmed by ${one(audit.confirmedBy ?? 'nobody')}`)
  return out
}

/**
 * Whether a value is a confirmation this framework can report as obtained.
 *
 * Deliberately a SHAPE check and not the branded-token check from `lib/config.js`: this module
 * records what happened, and the branch that decides whether a token authorises a depth is the one
 * that consumes it. Reporting "nobody" for a token the plugin minted would be a false record of an
 * interaction that did take place, which is the direction that wastes a user's answer rather than
 * the direction that claims one.
 */
function isUsableConfirmation(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    value.source === 'user-question' &&
    typeof value.questionId === 'string' &&
    value.questionId !== ''
  )
}

/**
 * The depth-appropriate loop, as prompt text for the reviewer and for the operator.
 *
 * The unreduced `renderWorkflowGuidance` in `lib/index.js` used to instruct the full loop
 * unconditionally, which is the cost the user complained about. This function says what THIS
 * change's depth permits. It is exported for tests/operator reuse but is NOT currently wired
 * into any tool render, so do not describe it as text a model sees.
 *
 * @param audit - the record from {@link buildVerificationAudit}.
 * @returns one paragraph.
 */
export function renderVerificationGuidance(audit) {
  if (audit === null || typeof audit !== 'object' || Array.isArray(audit)) {
    return 'Verification depth was not resolved for this work, so run the full loop.'
  }
  const className = typeof audit.class === 'string' && audit.class !== '' ? audit.class : '(unresolved)'
  const depth = Number.isInteger(audit.depth) ? audit.depth : null
  const parts = []

  if (depth === null) {
    return (
      'Verification depth could NOT be resolved for this work (no class, no evidence), so the full ' +
      'loop applies: unit suite, every covering mutation harness, and an independent reviewer.'
    )
  }

  parts.push(`This work is class "${className}" at depth ${depth}: ${audit.depthLabel ?? 'unknown depth'}.`)
  if (depth <= VERIFICATION_DEPTHS.UNIT) {
    parts.push('Run the unit suite and nothing else — no mutation harness and no reviewer child is implied.')
  } else if (depth === VERIFICATION_DEPTHS.HARNESS) {
    const names = Array.isArray(audit.requiredHarnesses) ? audit.requiredHarnesses : []
    parts.push(
      names.length > 0
        ? `Run the unit suite and ${names.join(', ')}.`
        : 'Run the unit suite; no mutation harness covers these files.',
    )
  } else if (depth === VERIFICATION_DEPTHS.HARNESSES) {
    const names = Array.isArray(audit.requiredHarnesses) ? audit.requiredHarnesses : []
    parts.push(
      names.length > 0
        ? `Run the unit suite and every covering mutation harness (${names.join(', ')}).`
        : 'Run the unit suite; no mutation harness covers these files, so independent review substitutes.',
    )
  } else {
    parts.push(
      'Run the unit suite, every covering mutation harness, and an independent reviewer child. This ' +
        'class is NOT degradable, and its depth may only be raised.',
    )
  }
  // THE HUMAN CHECK IS STATED SEPARATELY FROM THE DEPTH, because it is not a rung: a `ui`
  // change sits at the same depth as a `logic` change and still needs eyes on it.
  if (audit.humanCheck?.required === true) {
    parts.push(
      'A HUMAN MUST LOOK AT THE RESULT: this change builds rendered output, and no test in this ' +
        'project measures what the screen shows.' +
        (audit.humanCheck.asserted === true
          ? ' The caller attests that this happened.'
          : ' That has NOT been attested, so the work is not verified.'),
    )
  }
  if (audit.refused === true) {
    parts.push(
      audit.policy === 'enforced'
        ? `The declared class was REFUSED: ${audit.refusal ?? 'no reason recorded'}`
        : `The declared class was CONTRADICTED (policy ${audit.policy ?? 'off'}: reported, not ` +
          `blocking; enforced would refuse): ${audit.refusal ?? 'no reason recorded'}`,
    )
  }
  if (typeof audit.escalated === 'string' && audit.escalated !== '') {
    parts.push(`The depth was raised rather than declared: ${audit.escalated}.`)
  }
  if (audit.evidence === 'none') {
    parts.push(
      'No changed_files or diff was supplied, so this depth is not an evidence-derived one; supply the ' +
        'file list to get a floor that can be checked.',
    )
  }
  return parts.join(' ')
}

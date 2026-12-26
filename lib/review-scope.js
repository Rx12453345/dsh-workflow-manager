/**
 * The live authorization scope for a reviewer's disposable project copy.
 *
 * WHY THIS EXISTS
 * `workflow_review` snapshots the project into a temp directory and points the reviewer at the copy.
 * The reviewer's own shell checks (for example `pwsh` with `workdir` set to the copy) name a path
 * outside the session project. The approval gate classified that working directory as outside the
 * project, and the llm-only reviewer then refused the call because the copy looked like an
 * unverified temporary directory. The reviewer cannot safely pass the copy as a workdir without the
 * gate knowing that this exact copy is the review's sanctioned workspace.
 *
 * WHAT THIS MODULE IS — AND IS NOT
 * It is a LIVE, per-review allow-list entry, not a pattern. Registering one never whitelists
 * `%TEMP%`, a prefix, a parent directory or "any dsh-review-* directory": the entry is keyed by the
 * exact reviewer child session that the plugin started, and its one allowed root is the real
 * `work` copy created for that review. A normal agent has no entry; a sibling reviewer has a
 * different entry and a different root; a path outside the registered copy (including the snapshot
 * root's marker/canary and the real project) is not made "inside" by this module.
 *
 * THE TWO FAIL-CLOSED BINDINGS
 *  1. The entry only becomes visible to the gate after `bind(childSessionId)` records the child the
 *     host actually started. Until then it is pending and grants nothing. `runReview` binds the
 *     receipt's `childId` (or the legacy run `id`) immediately after start resolves and releases the
 *     entry in a finally block, so success, start failure, cancellation and an unwind all remove it.
 *  2. A lookup requires the pending call's session to be a subagent whose `header.id` is the bound
 *     child, whose `header.parentSession` is the parent that started this review, and whose snapshot
 *     still resolves, without links, to the exact work directory registered here. Any mismatch, a
 *     missing directory, a replaced work directory or a throw answers null (no scope).
 *
 * It gives the gate a root; it does not decide risk, strength or approval. `approval.js` still
 * applies the same classification and reviewer policy, and the real project's configuration remains
 * the gate's configuration (see `approval-state.js`).
 *
 * @module src-12453345_-dsh-workflow/review-scope
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'

import { SNAPSHOT_ROOT_PREFIX, SNAPSHOT_WORK_DIRNAME } from './review-sandbox.js'

/** Bound reviewer session id -> its live entry. Only entries that passed `bind` are here. */
const boundScopes = new Map()

/** Token -> entry, including pending entries that are not yet bound and grant nothing. */
const entries = new Map()

/**
 * Whether two paths name the same location on this platform.
 *
 * Windows is case-insensitive; a case-sensitive comparison would refuse an ordinary path spelled
 * differently by the host. A POSIX filesystem keeps two case-different files distinct.
 */
function samePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Whether `child` is `parent` itself or strictly below it. */
function isInsideOrEqual(child, parent) {
  const rel = relative(parent, child)
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/** The native realpath, or null when the path cannot be resolved. */
function nativeRealpath(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
}

/** A directory that exists and resolves to its own real path (not a link). */
function realDirectory(path) {
  const real = nativeRealpath(path)
  if (real === null) return null
  try {
    return statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

/**
 * Remove an entry from both maps. Idempotent.
 *
 * @param entry - the internal entry.
 */
function deactivate(entry) {
  if (entry.active === false) return
  entry.active = false
  entries.delete(entry.token)
  if (entry.childSessionId !== null && boundScopes.get(entry.childSessionId) === entry) {
    boundScopes.delete(entry.childSessionId)
  }
}

/**
 * The public, immutable view of one live entry. It carries paths for containment checks and do not
 * expose the binding maps. Null means the entry is no longer usable.
 *
 * @param entry - the internal entry.
 * @returns the scope record, or null.
 */
function publicScope(entry) {
  if (entry.active !== true) return null
  return Object.freeze({
    projectDir: entry.projectDir,
    rootDir: entry.rootDir,
    workDir: entry.workDir,
    // The spelling the reviewer prompt gave the child (may be an alias of workDir). The approval
    // reviewer's ENVIRONMENT uses this same spelling, while containment always uses the canonical
    // workDir above.
    displayWorkDir: entry.displayWorkDir,
    parentSessionId: entry.parentSessionId,
    childSessionId: entry.childSessionId,
    label: entry.label,
  })
}

/**
 * Check that an entry still names the exact snapshot copy it was registered with.
 *
 * The check is deliberately made again on every lookup: the gate must never trust a path merely
 * because it was valid when the review started. `nativeRealpath` catches a work directory replaced
 * by a junction or symlink; the containment checks catch a moved root; the basename checks refuse
 * anything that is not this plugin's own snapshot layout.
 *
 * @param entry - the internal entry.
 * @returns true only when the registered work copy is still a real directory inside its snapshot.
 */
function snapshotStillLive(entry) {
  const root = realDirectory(entry.rootDir)
  const work = realDirectory(entry.workDir)
  if (root === null || work === null) return false
  if (!samePath(root, entry.rootDir) || !samePath(work, entry.workDir)) return false
  // The prompt spelling must still name the SAME snapshot. If a junction/alias directory was
  // redirected after registration, the displayed path is no longer evidence about this copy.
  const spelledRoot = realDirectory(entry.displayRootDir)
  const spelledWork = realDirectory(entry.displayWorkDir)
  if (spelledRoot === null || spelledWork === null) return false
  if (!samePath(spelledRoot, entry.rootDir) || !samePath(spelledWork, entry.workDir)) return false
  if (!isInsideOrEqual(work, root)) return false
  if (!basename(root).startsWith(SNAPSHOT_ROOT_PREFIX)) return false
  if (basename(work) !== SNAPSHOT_WORK_DIRNAME) return false
  // The disposable copy must never be the real project, contain it, or sit inside it.
  if (isInsideOrEqual(entry.projectDir, work) || isInsideOrEqual(work, entry.projectDir)) return false
  // The root must not be the real project either (same reason, one level up).
  if (isInsideOrEqual(entry.projectDir, root) || isInsideOrEqual(root, entry.projectDir)) return false
  if (!existsSync(root)) return false
  return true
}

/**
 * Register the disposable copy of one review. The entry grants nothing until `bind` succeeds.
 *
 * @param options - `{ projectDir, rootDir, workDir, parentSessionId, label }`.
 * @returns a handle with `bind(childSessionId)`, `release()` and `current()`, or null when the
 *   inputs cannot describe a safe snapshot copy. A null handle is not an error: the gate keeps
 *   working on the real project alone, exactly as before this module existed.
 */
export function registerReviewScope(options) {
  try {
    if (options === null || typeof options !== 'object') return null
    const { projectDir, rootDir, workDir, parentSessionId, label } = options
    if (typeof projectDir !== 'string' || projectDir === '') return null
    if (typeof rootDir !== 'string' || rootDir === '') return null
    if (typeof workDir !== 'string' || workDir === '') return null
    if (typeof parentSessionId !== 'string' || parentSessionId === '') return null

    // The raw (prompt) spelling is kept for the approval reviewer's ENVIRONMENT. It must name the
    // same snapshot shape lexically before the native realpath below proves it physically.
    const spelledRoot = resolve(rootDir)
    const spelledWork = resolve(workDir)
    if (!isInsideOrEqual(spelledWork, spelledRoot) || samePath(spelledWork, spelledRoot)) return null
    if (basename(spelledRoot) === '' || !basename(spelledRoot).startsWith(SNAPSHOT_ROOT_PREFIX)) return null
    if (basename(spelledWork) !== SNAPSHOT_WORK_DIRNAME) return null

    const realProject = realDirectory(projectDir)
    const realRoot = realDirectory(rootDir)
    const realWork = realDirectory(workDir)
    if (realProject === null || realRoot === null || realWork === null) return null

    // The allow-list root is the copy, never the snapshot root that also holds the marker and
    // canary. A reviewer that needs scratch space creates it inside the copy.
    if (!isInsideOrEqual(realWork, realRoot)) return null
    if (samePath(realWork, realRoot)) return null
    if (basename(realRoot) === '' || !basename(realRoot).startsWith(SNAPSHOT_ROOT_PREFIX)) return null
    if (basename(realWork) !== SNAPSHOT_WORK_DIRNAME) return null
    if (isInsideOrEqual(realProject, realWork) || isInsideOrEqual(realWork, realProject)) return null
    if (isInsideOrEqual(realProject, realRoot) || isInsideOrEqual(realRoot, realProject)) return null

    const entry = {
      token: Symbol('dsh-workflow review scope'),
      projectDir: realProject,
      rootDir: realRoot,
      workDir: realWork,
      displayRootDir: spelledRoot,
      displayWorkDir: spelledWork,
      parentSessionId,
      label: typeof label === 'string' ? label : '',
      childSessionId: null,
      active: true,
    }
    entries.set(entry.token, entry)

    return {
      /**
       * Bind the pending entry to the reviewer child the host actually started.
       *
       * @param childSessionId - the receipt's `childId`, or the legacy run's `id`.
       * @returns true when the entry is bound and active.
       */
      bind(childSessionId) {
        if (entry.active !== true) return false
        if (typeof childSessionId !== 'string' || childSessionId === '') return false
        if (entry.childSessionId !== null && entry.childSessionId !== childSessionId) {
          if (boundScopes.get(entry.childSessionId) === entry) boundScopes.delete(entry.childSessionId)
        }
        entry.childSessionId = childSessionId
        boundScopes.set(childSessionId, entry)
        return true
      },

      /** Remove this review's scope immediately. The snapshot itself is the sandbox module's job. */
      release() {
        deactivate(entry)
      },

      /** The live scope for direct tests/diagnostics, or null. */
      current() {
        return publicScope(entry)
      },
    }
  } catch {
    // An entry that cannot be validated grants nothing. The review continues with the historical
    // outside-the-project behaviour rather than throwing over the approval path.
    return null
  }
}

/**
 * The active review scope for one pending tool call, if this call belongs to a bound reviewer child
 * and that child's snapshot copy is still exactly the registered directory.
 *
 * TOTAL BY CONSTRUCTION: any unusual session shape, unreadable path or throw returns null, which
 * only ever narrows what is authorised.
 *
 * @param exec - the pending execution.
 * @returns the immutable scope record, or null.
 */
export function findReviewScopeForExec(exec) {
  try {
    const header = exec?.agent?.session?.header
    if (header === null || typeof header !== 'object') return null
    if (header.origin !== 'subagent') return null
    if (typeof header.id !== 'string' || header.id === '') return null
    if (typeof header.parentSession !== 'string' || header.parentSession === '') return null
    const entry = boundScopes.get(header.id)
    if (entry === undefined) return null
    if (entry.active !== true) return null
    if (entry.childSessionId !== header.id) return null
    if (entry.parentSessionId !== header.parentSession) return null
    if (!snapshotStillLive(entry)) {
      // The registered copy is gone, replaced or no longer a plain directory. The grant is dead;
      // drop it rather than leaving a binding that could match a later path at the same spelling.
      deactivate(entry)
      return null
    }
    return publicScope(entry)
  } catch {
    return null
  }
}

/**
 * Number of live (including pending) entries. Diagnostics/tests only; no decision reads this.
 *
 * @returns the entry count.
 */
export function activeReviewScopeCount() {
  return entries.size
}

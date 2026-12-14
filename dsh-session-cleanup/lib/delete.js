/**
 * Core permanent-deletion logic for DSH sessions.
 *
 * This module is intentionally context-free: it receives a DSH home directory
 * (the real one is `~/.dsh`, overridable through `DSH_HOME`) and works only
 * against the on-disk artifacts and the records it is given. The cordis
 * wrapper in `./index.js` supplies the live host services (session
 * persistence, workspace registry, projection-cache domain, activity
 * waterfall) and calls into the functions here.
 *
 * What a session owns on disk (DSH 0.2.2-rc.1):
 *
 *   <dshHome>/sessions/<--<projectKey(cwd)>-->/<encodeSegment(sessionId)>/
 *       session.v4.jsonl.zstd            current generation log (this is the
 *                                        header + append-only event log)
 *       session.lock                     POSIX lease file (Windows uses a named
 *                                        kernel semaphore, no file)
 *       ...                              future session-local artifacts
 *
 *   <dshHome>/storages/session_projcache/sessions/<sessionId>.json
 *                                        write-behind projection cache record
 *                                        (storage-json per-record backend)
 *
 *   <dshHome>/storages/workspace.json    workspace registry: each workspace's
 *                                        `sessionIds`, plus the global
 *                                        `archivedSessionIds` and
 *                                        `pinnedSessionIds` sets
 *
 * A session directory is owned by exactly one session, so deleting it is
 * safe for other sessions. Shared content-addressed attachment blobs
 * (`<dshHome>/attachments/v1`, `<dshHome>/cache/attachments`) are NOT
 * session-owned and are never touched. `dsh-spill-*` directories live in the
 * OS temp dir and are swept by their owner, not here.
 *
 * The `dsh-session-persistence-jsonl` package deliberately has no deletion
 * API (README: "Nothing deletes session files — logs accumulate under root
 * until removed externally; the seam has no deletion API."), which is the gap
 * this module fills.
 */

import { open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import zlib from 'node:zlib'

/** Session ids that appear in headers / the GUI (`session-<uuid>`) or as subagent ids (`<uuid>`). */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** How many leading bytes of a session log are needed to read the header line. */
const HEADER_PROBE_BYTES = 32 * 1024

/** Magic number of a Zstandard frame (`28 b5 2f fd`). */
const ZSTD_MAGIC = 0x28b52ffd

/** Maximum nesting of subagent descendants discovered through stored headers. */
const MAX_DESCENDANT_HOPS = 32

/**
 * Error raised for every refused / failed deletion. The HTTP layer serializes
 * `code` and `message` into the plugin's documented error shape.
 */
export class CleanupError extends Error {
  /**
   * @param {string} code - Stable machine-readable code.
   * @param {string} message - Human-readable explanation.
   * @param {Record<string, unknown>} [details] - Optional structured details.
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'CleanupError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/**
 * Validate a session id exactly as it will be used on the filesystem.
 *
 * Only the character set produced by the persistence layer's segment encoding
 * is accepted; separators, `..`, leading dots and empty values are refused so a
 * request can never escape the sessions root.
 *
 * @param {unknown} value - Candidate id from the request body.
 * @returns {{ ok: true } | { ok: false, code: string, message: string }} Result.
 */
export function validateSessionId(value) {
  const fail = (message) => ({ ok: false, code: 'invalid-session-id', message })
  if (typeof value !== 'string') return fail('sessionId must be a string')
  if (value.length === 0) return fail('sessionId must not be empty')
  if (value.length > 200) return fail('sessionId is longer than 200 characters')
  if (value.startsWith('.')) return fail(`sessionId '${value}' must not start with '.'`)
  if (value.includes('..')) return fail(`sessionId '${value}' must not contain '..'`)
  if (value.includes('/') || value.includes('\\') || value.includes(':')) {
    return fail(`sessionId '${value}' must not contain path separators`)
  }
  if (!SESSION_ID_PATTERN.test(value)) {
    return fail(`sessionId '${value}' contains characters outside [A-Za-z0-9._-]`)
  }
  return { ok: true }
}

/**
 * @param {string} dshRoot - DSH home directory.
 * @param {string} sessionId - Validated session id.
 * @returns {string} Path of the session's projection-cache record file.
 */
export function projectionCacheFile(dshRoot, sessionId) {
  return join(dshRoot, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
}

/**
 * @param {string[]} [sessionIds] - Ids the caller intended to remove.
 * @returns {object} Empty `removed` report.
 */
export function emptyRemoved(sessionIds = []) {
  return {
    sessionIds: [],
    requestedSessionIds: [...sessionIds],
    sessionDirs: [],
    projCacheFiles: [],
    workspace: { workspaces: [], archivedSessionIds: [], pinnedSessionIds: [], rewritten: false },
    warnings: [],
  }
}

/**
 * @param {string} path - File to test.
 * @returns {Promise<boolean>} Whether an entry exists at `path`.
 */
async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Assert that `target` is a session directory directly below
 * `<dshHome>/sessions/<projectDir>/`, i.e. exactly two path segments inside the
 * sessions root. This is the last line of defence against a hostile or
 * corrupted stored entry.
 *
 * @param {string} sessionsRoot - `<dshHome>/sessions`.
 * @param {string} target - Directory planned for removal.
 * @returns {void}
 */
function assertSessionDirectory(sessionsRoot, target) {
  const root = resolve(sessionsRoot)
  const resolved = resolve(target)
  const rel = relative(root, resolved)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new CleanupError('unsafe-path', `refusing to delete '${resolved}': it is outside the sessions root '${root}'`)
  }
  const segments = rel.split(sep).filter((segment) => segment !== '')
  if (segments.length !== 2 || segments.some((segment) => segment === '.' || segment === '..')) {
    throw new CleanupError('unsafe-path', `refusing to delete '${resolved}': expected <project>/<session> below '${root}'`)
  }
}

/**
 * Extract the first line of a buffer, if it contains one.
 *
 * @param {Buffer} buffer - Raw bytes.
 * @returns {string | undefined} First line without the newline.
 */
function firstLine(buffer) {
  const text = buffer.toString('utf8')
  const index = text.indexOf('\n')
  return index === -1 ? undefined : text.slice(0, index)
}

/**
 * Decompress the leading bytes of a Zstandard session log far enough to read
 * the header line. The log may continue far beyond the probe window; a
 * truncated stream is therefore expected and handled after the first newline
 * has been produced.
 *
 * @param {Buffer} probe - Leading bytes of the log (starts with the zstd magic).
 * @returns {Promise<string>} Header line.
 */
function firstLineFromZstd(probe) {
  return new Promise((resolvePromise, rejectPromise) => {
    const decompressor = zlib.createZstdDecompress()
    let text = ''
    let settled = false
    const timer = setTimeout(() => {
      if (text.length > 0) finish(text.split('\n')[0])
      else fail(new Error('timed out while decompressing the session header'))
    }, 5000)
    timer.unref?.()

    const cleanup = () => {
      clearTimeout(timer)
      try {
        decompressor.destroy()
      } catch {
        // ignore
      }
    }
    const finish = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise(value)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    }

    decompressor.on('data', (chunk) => {
      text += chunk.toString('utf8')
      const index = text.indexOf('\n')
      if (index !== -1) finish(text.slice(0, index))
    })
    decompressor.on('error', (error) => {
      const index = text.indexOf('\n')
      if (index !== -1) finish(text.slice(0, index))
      else fail(error)
    })
    decompressor.on('end', () => {
      const index = text.indexOf('\n')
      finish(index === -1 ? text : text.slice(0, index))
    })
    decompressor.end(probe)
  })
}

/**
 * Read and parse the header line of one session log.
 *
 * Supports the current compressed v4 generation (`session.v4.jsonl.zstd`) and
 * the legacy plain-JSONL generations, so a stale/corrupted tree still yields a
 * diagnosable result.
 *
 * @param {string} logPath - Path of one generation log.
 * @param {number} [probeBytes] - Leading bytes to read.
 * @returns {Promise<Record<string, any>>} Parsed session header.
 */
export async function readSessionHeaderFile(logPath, probeBytes = HEADER_PROBE_BYTES) {
  const handle = await open(logPath, 'r')
  try {
    const buffer = Buffer.alloc(probeBytes)
    const { bytesRead } = await handle.read(buffer, 0, probeBytes, 0)
    const probe = buffer.subarray(0, bytesRead)
    if (probe.length === 0) throw new Error(`session log '${logPath}' is empty`)
    let line
    if (probe.length >= 4 && probe.readUInt32BE(0) === ZSTD_MAGIC) {
      line = await firstLineFromZstd(probe)
    } else {
      line = firstLine(probe)
    }
    if (line === undefined) throw new Error(`session log '${logPath}' has no complete header line in its first ${probeBytes} bytes`)
    return JSON.parse(line)
  } finally {
    await handle.close()
  }
}

/**
 * Find the newest generation log inside one session directory.
 *
 * @param {string} sessionDir - `<sessions>/<project>/<encoded-id>`.
 * @returns {Promise<string | undefined>} Log path when the directory holds one.
 */
async function findGenerationLog(sessionDir) {
  let entries
  try {
    entries = await readdir(sessionDir, { withFileTypes: true })
  } catch {
    return undefined
  }
  const candidates = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(entry.name)
    if (!match) continue
    candidates.push({ name: entry.name, version: match[1] === undefined ? 0 : Number(match[1]) })
  }
  if (candidates.length === 0) return undefined
  candidates.sort((left, right) => right.version - left.version || right.name.localeCompare(left.name))
  return join(sessionDir, candidates[0].name)
}

/**
 * Scan the sessions root and return one stored entry per session directory.
 *
 * This is the dependency-free fallback used when the host's session-persistence
 * service cannot be queried (and by the test suite). Entries carry the parsed
 * header so callers can see `parentSession` / `origin` without talking to the
 * host.
 *
 * @param {{ sessionsRoot: string, probeBytes?: number }} options - Scan options.
 * @returns {Promise<Array<Record<string, any>>>} Stored session entries.
 */
export async function scanStoredSessions({ sessionsRoot, probeBytes = HEADER_PROBE_BYTES }) {
  let projectEntries
  try {
    projectEntries = await readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const stored = []
  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) continue
    const projectDir = join(sessionsRoot, projectEntry.name)
    let sessionEntries
    try {
      sessionEntries = await readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory()) continue
      const dir = join(projectDir, sessionEntry.name)
      const logPath = await findGenerationLog(dir)
      if (logPath === undefined) continue
      let header
      try {
        header = await readSessionHeaderFile(logPath, probeBytes)
      } catch (error) {
        stored.push({ id: undefined, dir, logPath, unreadableHeader: error?.message ?? String(error) })
        continue
      }
      if (header === null || typeof header !== 'object' || header.type !== 'session' || typeof header.id !== 'string' || header.id === '') {
        stored.push({ id: undefined, dir, logPath, unreadableHeader: 'first line is not a session header' })
        continue
      }
      stored.push({
        id: header.id,
        cwd: header.cwd,
        parentSession: header.parentSession,
        origin: header.origin,
        delegationDepth: header.delegationDepth,
        dir,
        logPath,
        header,
      })
    }
  }
  return stored
}

/**
 * Collect the workspace-registry references to the planned session ids.
 *
 * The durable registry stores each workspace's ordered `sessionIds` plus two
 * global id sets. This reader is only used by the test suite and by the
 * fallback path when the live registry service is unavailable; in the running
 * host the registry service is authoritative and writes through its storage
 * domain.
 *
 * @param {string} workspaceJsonPath - `<dshHome>/storages/workspace.json`.
 * @param {Set<string>} idSet - Planned ids.
 * @returns {Promise<object>} Matching references (empty when the file is absent).
 */
async function readWorkspaceReferences(workspaceJsonPath, idSet) {
  const empty = {
    exists: false,
    workspaces: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
  }
  let text
  try {
    text = await readFile(workspaceJsonPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return empty
    throw new CleanupError('workspace-unreadable', `cannot read the workspace registry '${workspaceJsonPath}': ${error?.message ?? error}`)
  }
  let document
  try {
    document = JSON.parse(text)
  } catch {
    throw new CleanupError('workspace-unreadable', `the workspace registry '${workspaceJsonPath}' is not valid JSON`)
  }
  const matches = { ...empty, exists: true }
  const workspaces = document?.tables?.workspaces
  if (workspaces !== null && typeof workspaces === 'object' && !Array.isArray(workspaces)) {
    for (const [workspaceId, record] of Object.entries(workspaces)) {
      const sessionIds = Array.isArray(record?.sessionIds) ? record.sessionIds : []
      const matched = sessionIds.filter((id) => idSet.has(id))
      if (matched.length > 0) matches.workspaces.push({ workspaceId, sessionIds: matched })
    }
  }
  const globalState = document?.global
  if (Array.isArray(globalState?.archivedSessionIds)) {
    matches.archivedSessionIds = globalState.archivedSessionIds.filter((id) => idSet.has(id))
  }
  if (Array.isArray(globalState?.pinnedSessionIds)) {
    matches.pinnedSessionIds = globalState.pinnedSessionIds.filter((id) => idSet.has(id))
  }
  return matches
}

/**
 * Compute the complete deletion plan for one session (plus its subagent
 * descendants when cascading is enabled). The plan is a pure description; no
 * file or registry mutation happens here.
 *
 * @param {{
 *   dshRoot: string,
 *   sessionId: string,
 *   stored: Array<Record<string, any>>,
 *   allowDescendants?: boolean,
 *   includeWorkspaceJsonRefs?: boolean,
 * }} options - Plan inputs.
 * @returns {Promise<object>} Deletion plan.
 */
export async function planDeletion({ dshRoot, sessionId, stored = [], allowDescendants = true, includeWorkspaceJsonRefs = true }) {
  const validation = validateSessionId(sessionId)
  if (!validation.ok) throw new CleanupError(validation.code, validation.message)
  if (typeof dshRoot !== 'string' || dshRoot.trim() === '') {
    throw new CleanupError('invalid-dsh-root', 'the DSH home directory is not configured')
  }
  const dshRootResolved = resolve(dshRoot)
  const sessionsRoot = join(dshRootResolved, 'sessions')

  const byId = new Map()
  for (const entry of stored) {
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string') continue
    const bucket = byId.get(entry.id)
    if (bucket === undefined) byId.set(entry.id, [entry])
    else bucket.push(entry)
  }

  const descendantIds = []
  {
    const seenDescendants = new Set([sessionId])
    let frontier = [sessionId]
    for (let hop = 0; hop < MAX_DESCENDANT_HOPS && frontier.length > 0; hop += 1) {
      const next = []
      for (const parent of frontier) {
        for (const entry of stored) {
          if (entry === null || typeof entry !== 'object') continue
          if (entry.origin !== 'subagent' || entry.parentSession !== parent) continue
          if (typeof entry.id !== 'string' || entry.id === '' || seenDescendants.has(entry.id)) continue
          seenDescendants.add(entry.id)
          descendantIds.push(entry.id)
          next.push(entry.id)
        }
      }
      frontier = next
    }
  }
  if (!allowDescendants && descendantIds.length > 0) {
    throw new CleanupError(
      'session-has-descendants',
      `session '${sessionId}' has ${descendantIds.length} subagent child session(s); delete them first or allow descendant deletion`,
      { sessionId, descendants: descendantIds },
    )
  }
  const ids = [sessionId, ...descendantIds]

  const sessionDirs = []
  for (const id of ids) {
    for (const entry of byId.get(id) ?? []) {
      const dir = entry.dir ?? (typeof entry.logPath === 'string' ? dirname(entry.logPath) : undefined)
      if (typeof dir === 'string' && dir !== '') sessionDirs.push(dir)
    }
  }
  const uniqueDirs = [...new Set(sessionDirs.map((dir) => resolve(dir)))]
  for (const dir of uniqueDirs) assertSessionDirectory(sessionsRoot, dir)

  const projCacheFiles = []
  for (const id of ids) {
    const file = projectionCacheFile(dshRootResolved, id)
    if (await pathExists(file)) projCacheFiles.push(file)
  }

  const workspaceJsonPath = join(dshRootResolved, 'storages', 'workspace.json')
  const workspaceRefs = includeWorkspaceJsonRefs
    ? await readWorkspaceReferences(workspaceJsonPath, new Set(ids))
    : null

  const descendants = ids.slice(1)
  const actionable =
    uniqueDirs.length > 0 ||
    projCacheFiles.length > 0 ||
    descendants.length > 0 ||
    (workspaceRefs !== null &&
      (workspaceRefs.workspaces.length > 0 || workspaceRefs.archivedSessionIds.length > 0 || workspaceRefs.pinnedSessionIds.length > 0))

  return {
    dshRoot: dshRootResolved,
    sessionsRoot,
    sessionId,
    ids,
    descendants,
    sessionDirs: uniqueDirs,
    projCacheFiles,
    workspaceJsonPath,
    workspaceRefs,
    actionable,
  }
}

/**
 * Atomically replace a text file (write temp file, fsync, rename over target).
 *
 * @param {string} path - Destination file.
 * @param {string} text - New content.
 * @returns {Promise<void>}
 */
async function writeFileAtomic(path, text) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tmp, path)
}

/**
 * Remove the planned ids from `workspace.json` (fallback path only).
 *
 * @param {object} plan - Deletion plan.
 * @returns {Promise<object>} Which references were removed.
 */
async function dropWorkspaceReferences(plan) {
  const removed = { workspaces: [], archivedSessionIds: [], pinnedSessionIds: [], rewritten: false }
  let text
  try {
    text = await readFile(plan.workspaceJsonPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return removed
    throw new CleanupError('workspace-unreadable', `cannot read the workspace registry '${plan.workspaceJsonPath}': ${error?.message ?? error}`)
  }
  let document
  try {
    document = JSON.parse(text)
  } catch {
    throw new CleanupError('workspace-unreadable', `the workspace registry '${plan.workspaceJsonPath}' is not valid JSON`)
  }
  const idSet = new Set(plan.ids)
  let changed = false

  const workspaces = document?.tables?.workspaces
  if (workspaces !== null && typeof workspaces === 'object' && !Array.isArray(workspaces)) {
    for (const [workspaceId, record] of Object.entries(workspaces)) {
      if (record === null || typeof record !== 'object' || !Array.isArray(record.sessionIds)) continue
      const matched = record.sessionIds.filter((id) => idSet.has(id))
      if (matched.length === 0) continue
      record.sessionIds = record.sessionIds.filter((id) => !idSet.has(id))
      removed.workspaces.push({ workspaceId, sessionIds: matched })
      changed = true
    }
  }

  if (document?.global !== null && typeof document?.global === 'object') {
    const globalState = document.global
    if (Array.isArray(globalState.archivedSessionIds)) {
      const matched = globalState.archivedSessionIds.filter((id) => idSet.has(id))
      if (matched.length > 0) {
        globalState.archivedSessionIds = globalState.archivedSessionIds.filter((id) => !idSet.has(id))
        removed.archivedSessionIds = matched
        changed = true
      }
    }
    if (Array.isArray(globalState.pinnedSessionIds)) {
      const matched = globalState.pinnedSessionIds.filter((id) => idSet.has(id))
      if (matched.length > 0) {
        globalState.pinnedSessionIds = globalState.pinnedSessionIds.filter((id) => !idSet.has(id))
        removed.pinnedSessionIds = matched
        changed = true
      }
    }
  }

  if (!changed) return removed
  await writeFileAtomic(plan.workspaceJsonPath, `${JSON.stringify(document, null, 2)}\n`)
  removed.rewritten = true
  return removed
}

/**
 * Remove one directory tree, retrying briefly to tolerate Windows file-handle
 * release races (projection cache flushes, antivirus scanners, Explorer).
 *
 * @param {string} dir - Directory to remove.
 * @returns {Promise<void>}
 */
async function removeSessionDirectory(dir) {
  let lastError
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 })
      return
    } catch (error) {
      lastError = error
      if (error?.code === 'ENOENT') return
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 40 * (attempt + 1)))
    }
  }
  throw new CleanupError('delete-failed', `failed to remove session directory '${dir}': ${lastError?.message ?? lastError}`)
}

/**
 * Remove one file if it still exists.
 *
 * @param {string} file - File to remove.
 * @returns {Promise<void>}
 */
async function removeFileIfPresent(file) {
  try {
    await rm(file, { force: true, maxRetries: 2, retryDelay: 40 })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw new CleanupError('delete-failed', `failed to remove '${file}': ${error?.message ?? error}`)
  }
}

/**
 * Execute a deletion plan: drop registry references first (so a refusal or
 * registry failure never destroys data), then the session directories, then any
 * remaining projection-cache records.
 *
 * @param {object} plan - Plan returned by {@link planDeletion}.
 * @param {{ removeWorkspaceJson?: boolean }} [options] - Execution options.
 * @returns {Promise<object>} Report of what was removed.
 */
export async function applyDeletion(plan, { removeWorkspaceJson = true } = {}) {
  if (plan === null || typeof plan !== 'object' || !Array.isArray(plan.ids)) {
    throw new CleanupError('internal-error', 'applyDeletion requires a plan produced by planDeletion')
  }
  const removed = emptyRemoved(plan.ids)
  const dshRoot = plan.dshRoot
  const removedIds = new Set()

  if (removeWorkspaceJson && plan.workspaceRefs !== null && plan.workspaceRefs !== undefined) {
    removed.workspace = await dropWorkspaceReferences(plan)
  }

  for (const dir of plan.sessionDirs) {
    assertSessionDirectory(plan.sessionsRoot, dir)
    await removeSessionDirectory(dir)
    removed.sessionDirs.push(relative(dshRoot, dir))
    const sessionId = basename(dir)
    if (plan.ids.includes(sessionId)) removedIds.add(sessionId)
  }

  for (const file of plan.projCacheFiles) {
    await removeFileIfPresent(file)
    removed.projCacheFiles.push(relative(dshRoot, file))
    const sessionId = basename(file, '.json')
    if (plan.ids.includes(sessionId)) removedIds.add(sessionId)
  }

  removed.sessionIds = plan.ids.filter((sessionId) => removedIds.has(sessionId))

  return removed
}

/**
 * Context-free deletion entry point (used by the test suite and as the
 * fallback orchestrator).
 *
 * The host wrapper adds the live checks (live sessions, activity waterfall) and
 * the in-memory registry / projection-cache service updates, then reuses
 * {@link planDeletion} and {@link applyDeletion} so both paths stay identical.
 *
 * @param {{
 *   dshRoot: string,
 *   sessionId: string,
 *   stored: Array<Record<string, any>>,
 *   allowDescendants?: boolean,
 *   protect?: Array<{ sessionId: string, code?: string, message?: string, kinds?: string[] }>,
 *   workspaceJson?: boolean,
 * }} options - Deletion inputs.
 * @returns {Promise<{ removed: object, alreadyAbsent: boolean }>} Deletion result.
 */
export async function deleteSession({
  dshRoot,
  sessionId,
  stored = [],
  allowDescendants = true,
  protect = [],
  workspaceJson = true,
}) {
  const plan = await planDeletion({
    dshRoot,
    sessionId,
    stored,
    allowDescendants,
    includeWorkspaceJsonRefs: workspaceJson,
  })

  for (const guard of protect) {
    if (guard === null || typeof guard !== 'object' || !plan.ids.includes(guard.sessionId)) continue
    const code = typeof guard.code === 'string' && guard.code !== '' ? guard.code : guard.kinds?.length ? 'session-active' : 'session-live'
    const message =
      typeof guard.message === 'string' && guard.message !== ''
        ? guard.message
        : code === 'session-active'
          ? `session '${guard.sessionId}' still has ${guard.kinds?.join(', ') || 'active'} work; stop it before deleting`
          : `session '${guard.sessionId}' is currently live in the host process`
    throw new CleanupError(code, message, { sessionId: guard.sessionId, kinds: guard.kinds ?? [] })
  }

  if (!plan.actionable) return { removed: emptyRemoved([sessionId]), alreadyAbsent: true }

  const removed = await applyDeletion(plan, { removeWorkspaceJson: workspaceJson })
  return { removed, alreadyAbsent: false }
}

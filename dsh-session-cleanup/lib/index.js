/**
 * dsh-session-cleanup — host (node) half.
 *
 * Registers one destructive HTTP route on the DSH web host:
 *
 *   POST /dsh-session-cleanup/delete
 *   body:   { "sessionId": "session-<uuid>" }
 *   200:    { ok: true, removed: { ... } }
 *           | { ok: false, error: { code, message, details? } }
 *
 * The route permanently deletes one conversation: its on-disk session
 * directory (every generation log), its projection-cache record and its
 * workspace-registry accounting (`sessionIds`, `archivedSessionIds`,
 * `pinnedSessionIds`). Subagent child sessions of a deleted parent are removed
 * with it by default (`allowDescendants`, cascade), because their sidebar entry
 * only exists through the parent's catalog.
 *
 * Refusals (all keep the data untouched):
 *   - malformed / traversal session ids              → invalid-session-id
 *   - a session that is live in this host process    → session-live
 *       (the host has no per-request session context, so "the session this
 *        window is showing" is necessarily one of the live sessions; the
 *        client must also hide/disable the action for the open conversation)
 *   - any activity reported by the canonical
 *     `workspace/session-activity` waterfall         → session-active
 *       (running turn, owned jobs, running subagent descendants, active
 *        schedule reminders — the same check the host's archive flow uses)
 *   - subagent children when `allowDescendants:false` → session-has-descendants
 *
 * Ordering: all checks run first, then the durable workspace accounting is
 * updated (through the live workspace registry, so the in-memory entity and the
 * storage domain both change), then session directories and cache records are
 * removed. A failure in an earlier step never leaves deleted files behind.
 *
 * In-memory refresh: the registry `detachSession` / `unarchiveSession` /
 * `unpinSession` calls update the live entities, and the projection-cache
 * record is dropped through the `storageDomain` table (which updates memory and
 * disk). A reload is normally not required; the client should still refresh its
 * own list after a successful response (kept in sync with test/run.mjs).
 *
 * No third-party dependencies: profile plugins cannot import `@deepseek-ai/*`.
 */

import { rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import {
  applyDeletion,
  CleanupError,
  emptyRemoved,
  planDeletion,
  projectionCacheFile,
  scanStoredSessions,
  validateSessionId,
} from './delete.js'
import { readJsonBody, refuseUnadmitted, sameOrigin, sendJson, trustedHostsOf } from './http.js'

/** Cordis plugin name; must match the patch entry id/name in cordis.patch.yml. */
export const name = 'dsh-session-cleanup'

/** The host service this plugin registers its route on. */
export const inject = ['webServer']

/** Exact HTTP route mounted on the host web server. */
export const ROUTE_PATH = '/dsh-session-cleanup/delete'

/** Maximum accepted JSON request body. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * Expand a leading `~` in a configured DSH home (mirrors dsh-home-paths).
 *
 * @param {string} value - Configured path.
 * @returns {string} Expanded path.
 */
function expandHomePath(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Resolve the DSH home directory: plugin config, then `DSH_HOME`, then `~/.dsh`.
 *
 * @param {{ dshHome?: unknown }} [config] - Plugin config.
 * @param {NodeJS.ProcessEnv} [env] - Environment (injectable for tests).
 * @returns {string} Absolute DSH home.
 */
export function resolveDshHome(config, env = process.env) {
  const configured = typeof config?.dshHome === 'string' && config.dshHome.trim() !== '' ? expandHomePath(config.dshHome.trim()) : undefined
  const fromEnv = typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '' ? expandHomePath(env.DSH_HOME.trim()) : undefined
  return resolve(configured ?? fromEnv ?? join(homedir(), '.dsh'))
}

/**
 * Look up an optional host service without turning a missing one into a crash.
 *
 * @param {any} ctx - Cordis context.
 * @param {string} serviceName - Service id.
 * @returns {any} Service value or undefined.
 */
function service(ctx, serviceName) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined
  } catch {
    return undefined
  }
}

/**
 * @param {any} ctx - Cordis context.
 * @param {string} message - Warning text.
 * @returns {void}
 */
function warn(ctx, message) {
  try {
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(`dsh-session-cleanup: ${message}`)
    else console.warn(`dsh-session-cleanup: ${message}`)
  } catch {
    // Logging must never break a deletion.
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
 * Convert one `sessionPersistence.list()` snapshot into the stored-entry shape
 * used by the deletion planner.
 *
 * @param {any} snapshot - Snapshot from the persistence seam.
 * @returns {Record<string, any> | undefined} Stored entry.
 */
function snapshotToStoredEntry(snapshot) {
  const header = snapshot?.header
  if (header === null || typeof header !== 'object' || typeof header.id !== 'string' || header.id === '') return undefined
  const location = snapshot?.location
  const logPath =
    location !== null && typeof location === 'object' && location.kind === 'jsonl' && typeof location.path === 'string'
      ? location.path
      : typeof snapshot?.path === 'string'
        ? snapshot.path
        : undefined
  return {
    id: header.id,
    cwd: header.cwd,
    parentSession: header.parentSession,
    origin: header.origin,
    delegationDepth: header.delegationDepth,
    dir: typeof logPath === 'string' ? dirname(logPath) : undefined,
    logPath,
    header,
  }
}

/**
 * List stored sessions through the host persistence seam, falling back to a
 * direct disk scan if the seam is unavailable or fails.
 *
 * @param {any} ctx - Cordis context.
 * @param {string} sessionsRoot - `<dshHome>/sessions`.
 * @returns {Promise<Array<Record<string, any>>>} Stored entries.
 */
async function listStoredSessions(ctx, sessionsRoot) {
  const persistence = service(ctx, 'sessionPersistence')
  if (persistence !== undefined && persistence !== null && typeof persistence.list === 'function') {
    try {
      const snapshots = await persistence.list()
      if (Array.isArray(snapshots)) {
        return snapshots.map(snapshotToStoredEntry).filter((entry) => entry !== undefined)
      }
    } catch (error) {
      warn(ctx, `session persistence listing failed (${error?.message ?? error}); falling back to a direct disk scan`)
    }
  }
  return scanStoredSessions({ sessionsRoot })
}

/**
 * Read the workspace-registry references to the planned ids.
 *
 * @param {any} registry - Live workspace registry service.
 * @param {string[]} ids - Planned session ids (target + descendants).
 * @returns {{ entries: Array<{ workspaceId: string, entity: any, sessionIds: string[] }>, archived: string[], pinned: string[] }} References.
 */
function readMemberships(registry, ids) {
  const idSet = new Set(ids)
  let entities
  try {
    entities = registry.list()
  } catch (error) {
    throw new CleanupError('workspace-update-failed', `cannot list workspaces: ${error?.message ?? error}`)
  }
  const entries = []
  if (Array.isArray(entities)) {
    for (const entity of entities) {
      if (entity === null || typeof entity !== 'object') continue
      const sessionIds = Array.isArray(entity.sessionIds) ? entity.sessionIds.filter((id) => idSet.has(id)) : []
      if (sessionIds.length > 0 && typeof entity.detachSession === 'function') {
        entries.push({ workspaceId: entity.id, entity, sessionIds })
      }
    }
  }
  let archived = []
  let pinned = []
  try {
    if (Array.isArray(registry.archivedSessionIds)) archived = registry.archivedSessionIds.filter((id) => idSet.has(id))
    if (Array.isArray(registry.pinnedSessionIds)) pinned = registry.pinnedSessionIds.filter((id) => idSet.has(id))
  } catch (error) {
    throw new CleanupError('workspace-update-failed', `cannot read workspace session sets: ${error?.message ?? error}`)
  }
  return { entries, archived, pinned }
}

/**
 * Durable removal of the planned ids from the live workspace registry.
 *
 * @param {any} registry - Live workspace registry service.
 * @param {{ entries: Array<{ entity: any, sessionIds: string[] }>, archived: string[], pinned: string[] }} memberships - References.
 * @returns {Promise<void>}
 */
async function detachMemberships(registry, memberships) {
  for (const entry of memberships.entries) {
    for (const id of entry.sessionIds) {
      try {
        await entry.entity.detachSession(id)
      } catch (error) {
        throw new CleanupError('workspace-update-failed', `cannot detach session '${id}' from workspace '${entry.workspaceId}': ${error?.message ?? error}`)
      }
    }
  }
  for (const id of memberships.archived) {
    try {
      await registry.unarchiveSession(id)
    } catch (error) {
      throw new CleanupError('workspace-update-failed', `cannot remove archived session '${id}': ${error?.message ?? error}`)
    }
  }
  for (const id of memberships.pinned) {
    try {
      await registry.unpinSession(id)
    } catch (error) {
      throw new CleanupError('workspace-update-failed', `cannot remove pinned session '${id}': ${error?.message ?? error}`)
    }
  }
}

/**
 * Refuse deletion while the session (or one of its descendants) is live or has
 * work reported by the canonical activity waterfall.
 *
 * @param {any} ctx - Cordis context.
 * @param {string[]} ids - Planned ids.
 * @returns {Promise<void>} Resolves when nothing blocks the deletion.
 */
async function assertNotProtected(ctx, ids) {
  const sessions = service(ctx, 'sessions')
  for (const id of ids) {
    let live
    try {
      live = typeof sessions?.get === 'function' ? sessions.get(id) : undefined
    } catch (error) {
      throw new CleanupError('activity-check-failed', `cannot inspect live sessions: ${error?.message ?? error}`)
    }
    if (live !== undefined && live !== null) {
      throw new CleanupError(
        'session-live',
        `session '${id}' is currently live in this host process; close it before deleting it permanently`,
        { sessionId: id },
      )
    }
  }

  if (typeof ctx?.waterfall !== 'function') return
  for (const id of ids) {
    let activity
    try {
      activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]))
    } catch (error) {
      throw new CleanupError('activity-check-failed', `cannot verify session activity: ${error?.message ?? error}`, { sessionId: id })
    }
    const entries = Array.isArray(activity) ? activity : activity === undefined || activity === null ? [] : [activity]
    if (entries.length === 0) continue
    const kinds = [
      ...new Set(
        entries
          .map((entry) => (entry !== null && typeof entry === 'object' ? entry.kind ?? entry.type : undefined))
          .filter((kind) => typeof kind === 'string' && kind !== ''),
      ),
    ]
    throw new CleanupError(
      'session-active',
      `session '${id}' still has ${kinds.length > 0 ? kinds.join(', ') : 'active'} work; stop it before deleting`,
      { sessionId: id, kinds },
    )
  }
}

/**
 * Drop the projection-cache records through the live storage domain, so the
 * in-memory table and the per-record JSON document both change.
 *
 * @param {any} ctx - Cordis context.
 * @param {string[]} ids - Planned ids.
 * @returns {Promise<string[]>} Non-fatal warnings.
 */
async function dropProjectionCacheRecords(ctx, ids) {
  const warnings = []
  const storageDomain = service(ctx, 'storageDomain')
  if (storageDomain === undefined || storageDomain === null || typeof storageDomain.get !== 'function') {
    warnings.push('projection-cache storage domain is not open; cache records were removed directly from disk')
    return warnings
  }
  const domain = storageDomain.get('session_projcache')
  if (domain === undefined || domain === null || typeof domain.table !== 'function') {
    warnings.push('projection-cache domain is not open; cache records were removed directly from disk')
    return warnings
  }
  let table
  try {
    table = domain.table('sessions')
  } catch (error) {
    warnings.push(`projection-cache table is unavailable (${error?.message ?? error}); cache records were removed directly from disk`)
    return warnings
  }
  for (const id of ids) {
    try {
      await table.delete(id)
    } catch (error) {
      warnings.push(`projection-cache record '${id}' could not be dropped through the storage domain (${error?.message ?? error}); it was removed directly from disk`)
    }
  }
  return warnings
}

/**
 * Build the deletion function bound to one plugin context + config.
 *
 * @param {any} ctx - Cordis context.
 * @param {{ dshHome?: string, allowDescendants?: boolean }} config - Plugin config.
 * @returns {(sessionId: unknown) => Promise<object>} Deletion function.
 */
function createDeleter(ctx, config) {
  const dshRoot = resolveDshHome(config)
  const allowDescendants = config?.allowDescendants !== false

  return async function deleteOne(sessionIdValue) {
    const validation = validateSessionId(sessionIdValue)
    if (!validation.ok) throw new CleanupError(validation.code, validation.message)
    const sessionId = sessionIdValue

    const registry = service(ctx, 'workspaceRegistry')
    const useRegistry = registry !== undefined && registry !== null && typeof registry.list === 'function'

    const sessionsRoot = join(dshRoot, 'sessions')
    const stored = await listStoredSessions(ctx, sessionsRoot)
    const plan = await planDeletion({
      dshRoot,
      sessionId,
      stored,
      allowDescendants,
      // With a live registry the durable accounting is updated through its
      // storage domain, so the raw workspace.json is not rewritten here.
      includeWorkspaceJsonRefs: !useRegistry,
    })

    const memberships = useRegistry ? readMemberships(registry, plan.ids) : null
    const accounted = memberships !== null && (memberships.entries.length > 0 || memberships.archived.length > 0 || memberships.pinned.length > 0)

    await assertNotProtected(ctx, plan.ids)

    if (!plan.actionable && !accounted) {
      return { ok: true, alreadyAbsent: true, removed: emptyRemoved([sessionId]) }
    }

    if (memberships !== null) await detachMemberships(registry, memberships)

    const removed = await applyDeletion(plan, { removeWorkspaceJson: !useRegistry })
    removed.warnings.push(...(await dropProjectionCacheRecords(ctx, plan.ids)))

    // Defensive second sweep: if the cache write-behind recreated a document
    // after the domain dropped it, remove the file again so nothing stale
    // survives on disk.
    const reported = new Set(removed.projCacheFiles)
    for (const id of plan.ids) {
      const file = projectionCacheFile(dshRoot, id)
      if (!(await pathExists(file))) continue
      try {
        await rm(file, { force: true, maxRetries: 2, retryDelay: 40 })
        const rel = `storages/session_projcache/sessions/${id}.json`
        if (!reported.has(rel)) {
          removed.projCacheFiles.push(rel)
          reported.add(rel)
        }
        removed.warnings.push(`projection-cache record '${id}' reappeared after deletion and was removed again`)
      } catch (error) {
        removed.warnings.push(`projection-cache record '${id}' reappeared after deletion and could not be removed (${error?.message ?? error})`)
      }
    }

    removed.workspace = useRegistry
      ? {
          workspaces: memberships.entries.map((entry) => ({ workspaceId: entry.workspaceId, sessionIds: entry.sessionIds })),
          archivedSessionIds: memberships.archived,
          pinnedSessionIds: memberships.pinned,
          rewritten: false,
          source: 'workspaceRegistry',
        }
      : { ...removed.workspace, source: 'workspace.json' }

    return { ok: true, removed, alreadyAbsent: false }
  }
}

/**
 * Cordis entry point: mount the deletion route and dispose it with the plugin.
 *
 * @param {any} ctx - Cordis plugin context with the injected `webServer`.
 * @param {{ dshHome?: string, allowDescendants?: boolean }} [config] - Plugin config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const deleteOne = createDeleter(ctx, config)

  const handler = async (request, response) => {
    try {
      if (refuseUnadmitted(request, response, ctx)) return
      if (!sameOrigin(request, trustedHostsOf(ctx))) {
        sendJson(response, 403, {
          ok: false,
          error: { code: 'untrusted-origin', message: 'this route only accepts same-origin loopback requests' },
        })
        return
      }
      if (request.method !== 'POST') {
        response.setHeader('allow', 'POST')
        sendJson(response, 405, {
          ok: false,
          error: { code: 'method-not-allowed', message: 'use POST to delete a session' },
        })
        return
      }

      let body
      try {
        body = await readJsonBody(request, MAX_BODY_BYTES)
      } catch (error) {
        const code = error?.code === 'request-too-large' ? 'request-too-large' : 'invalid-request'
        sendJson(response, code === 'request-too-large' ? 413 : 400, {
          ok: false,
          error: { code, message: error?.message ?? 'invalid request body' },
        })
        return
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(response, 400, {
          ok: false,
          error: { code: 'invalid-request', message: 'request body must be a JSON object like {"sessionId":"session-..."}' },
        })
        return
      }

      const result = await deleteOne(body.sessionId)
      sendJson(response, 200, result)
    } catch (error) {
      if (error instanceof CleanupError) {
        const payload = { ok: false, error: { code: error.code, message: error.message } }
        if (error.details !== undefined) payload.error.details = error.details
        sendJson(response, 200, payload)
        return
      }
      warn(ctx, `delete request failed: ${error?.stack ?? error}`)
      sendJson(response, 500, {
        ok: false,
        error: { code: 'internal-error', message: error?.message ?? String(error) },
      })
    }
  }

  const register = () => {
    const webServer = service(ctx, 'webServer') ?? ctx?.webServer
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
      throw new Error('dsh-session-cleanup requires the host "webServer" service')
    }
    const dispose = webServer.register({ kind: 'exact', path: ROUTE_PATH, handler })
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        // Disposal is best effort during plugin teardown.
      }
    }
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(register, `dsh-session-cleanup: POST ${ROUTE_PATH}`)
  } else {
    register()
  }
}

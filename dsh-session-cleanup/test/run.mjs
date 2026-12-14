#!/usr/bin/env node
/**
 * Test suite for the dsh-session-cleanup host half.
 *
 * Run with any Node >= 24 (DSH ships a runtime; its `node` also works):
 *
 *   node test/run.mjs
 *
 * The suite builds a throw-away DSH home in the OS temp directory. Session
 * directories are copied read-only from the real `~/.dsh` tree when it exists
 * (so the compressed v4 logs and their headers are the genuine article); when
 * it does not exist an equivalent synthetic tree is generated. The real DSH
 * home is never written to. Nothing outside the temp directory is touched.
 *
 * `DSH_CLEANUP_TEST_SOURCE` overrides the source `~/.dsh` path.
 * `DSH_CLEANUP_KEEP_TMP=1` keeps the temporary directories for inspection.
 */

import assert from 'node:assert/strict'
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'

import { apply as applyPlugin, name as pluginName, ROUTE_PATH } from '../lib/index.js'
import {
  CleanupError,
  deleteSession,
  planDeletion,
  projectionCacheFile,
  scanStoredSessions,
  validateSessionId,
} from '../lib/delete.js'

// ---------------------------------------------------------------------------
// Synthetic session ids used by the fixture tree. Any valid ids would do; the
// tests build the same shape they would see in a real DSH home.
// ---------------------------------------------------------------------------

const PROJECT_KEY_DIR = '--C-work-demo-project--'
const CWD = 'C:\\work\\demo-project'
const REAL_DSH = process.env.DSH_CLEANUP_TEST_SOURCE ?? join(homedir(), '.dsh')

/** Root conversation that owns the three subagent descendants below. */
const PARENT_ID = 'session-0a1b2c3d-1111-4aaa-8bbb-000000000001'
/** Second root conversation, used for single-session deletion tests. */
const SIBLING_ID = 'session-0a1b2c3d-2222-4aaa-8bbb-000000000002'
/** Subagent children of PARENT_ID (plain uuid ids, origin "subagent"). */
const CHILD_IDS = [
  '0a1b2c3d-3333-4aaa-8bbb-000000000003',
  '0a1b2c3d-4444-4aaa-8bbb-000000000004',
  '0a1b2c3d-5555-4aaa-8bbb-000000000005',
]
const ALL_IDS = [PARENT_ID, SIBLING_ID, ...CHILD_IDS]

const tempRoots = []
let baseRoot

// ---------------------------------------------------------------------------
// Small filesystem helpers.
// ---------------------------------------------------------------------------

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

async function makeTempRoot(label) {
  const dir = await mkdtemp(join(tmpdir(), `dsh-cleanup-${label}-`))
  tempRoots.push(dir)
  return dir
}

function sessionsRootOf(root) {
  return join(root, 'sessions')
}

function sessionDirOf(root, sessionId) {
  return join(sessionsRootOf(root), PROJECT_KEY_DIR, sessionId)
}

function workspaceJsonPath(root) {
  return join(root, 'storages', 'workspace.json')
}

function scan(root) {
  return scanStoredSessions({ sessionsRoot: sessionsRootOf(root) })
}

// ---------------------------------------------------------------------------
// Fixture construction.
// ---------------------------------------------------------------------------

function syntheticHeader(sessionId, { parentSession, origin } = {}) {
  return {
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt: Date.now(),
    cwd: CWD,
    isSeeded: false,
    delegationDepth: parentSession === undefined ? 0 : 1,
    agentPreset: 'standard',
    ...(parentSession === undefined ? {} : { parentSession, origin: origin ?? 'subagent' }),
  }
}

async function writeSyntheticSession(projectDir, sessionId, options) {
  const dir = join(projectDir, sessionId)
  await mkdir(dir, { recursive: true })
  const text = `${JSON.stringify(syntheticHeader(sessionId, options))}\n${JSON.stringify({ type: 'session/event', seq: 1, event: { type: 'turn/start' } })}\n`
  const bytes = typeof zlib.zstdCompressSync === 'function' ? zlib.zstdCompressSync(Buffer.from(text, 'utf8')) : Buffer.from(text, 'utf8')
  await writeFile(join(dir, 'session.v4.jsonl.zstd'), bytes)
}

async function writeSyntheticWorkspace(root) {
  const path = workspaceJsonPath(root)
  await mkdir(dirname(path), { recursive: true })
  const document = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: 'ws-1',
      workspaceIds: ['ws-1'],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
    tables: {
      workspaces: {
        'ws-1': {
          path: CWD,
          title: '笔记本工作区',
          sessionIds: [SIBLING_ID, PARENT_ID],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    },
  }
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`)
}

async function writeProjectionCacheDoc(root, sessionId) {
  const file = projectionCacheFile(root, sessionId)
  await mkdir(dirname(file), { recursive: true })
  const document = {
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: Date.now(), cwd: CWD, isSeeded: false, inheritedEventCount: 0 },
      rows: {},
    },
  }
  await writeFile(file, `${JSON.stringify(document, null, 2)}\n`)
}

/**
 * Build the pristine fixture tree once: real session directories when the real
 * DSH home is readable, otherwise a synthetic but equivalent tree. Registry and
 * projection-cache files are synthetic so every scenario is deterministic.
 */
async function buildBase() {
  const base = await makeTempRoot('base')
  const projectDir = join(sessionsRootOf(base), PROJECT_KEY_DIR)
  await mkdir(projectDir, { recursive: true })

  let copiedReal = false
  try {
    await cp(join(REAL_DSH, 'sessions', PROJECT_KEY_DIR), projectDir, { recursive: true })
    const entries = await readdir(projectDir)
    copiedReal = ALL_IDS.every((sessionId) => entries.includes(sessionId))
  } catch {
    copiedReal = false
  }

  if (!copiedReal) {
    console.log(`NOTE  real session tree not usable at '${REAL_DSH}'; using synthetic session logs`)
    for (const child of CHILD_IDS) await writeSyntheticSession(projectDir, child, { parentSession: PARENT_ID })
    await writeSyntheticSession(projectDir, PARENT_ID)
    await writeSyntheticSession(projectDir, SIBLING_ID)
  } else {
    console.log(`NOTE  session logs copied read-only from '${REAL_DSH}'`)
  }

  await writeSyntheticWorkspace(base)
  for (const sessionId of ALL_IDS) await writeProjectionCacheDoc(base, sessionId)
  return base
}

async function freshRoot() {
  if (baseRoot === undefined) baseRoot = await buildBase()
  const root = await makeTempRoot('case')
  for (const entry of await readdir(baseRoot)) {
    await cp(join(baseRoot, entry), join(root, entry), { recursive: true })
  }
  return root
}

// ---------------------------------------------------------------------------
// Assertion helpers.
// ---------------------------------------------------------------------------

async function expectCleanupError(value, code) {
  const promise = typeof value === 'function' ? value() : value
  try {
    await promise
  } catch (error) {
    assert.equal(error instanceof CleanupError, true, `expected a CleanupError, got: ${error}`)
    assert.equal(error.code, code, `expected code '${code}', got '${error.code}' (${error.message})`)
    return error
  }
  assert.fail(`expected a CleanupError with code '${code}', but the call succeeded`)
}

// ---------------------------------------------------------------------------
// Fake HTTP host used to exercise lib/index.js exactly as the real host calls it.
// ---------------------------------------------------------------------------

function createFakeResponse() {
  const chunks = []
  return {
    statusCode: 0,
    headers: {},
    chunks,
    writeHead(status, headers = {}) {
      this.statusCode = status
      Object.assign(this.headers, headers)
      return this
    },
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = String(value)
      return this
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      this.finished = true
      return this
    },
    get body() {
      return Buffer.concat(chunks).toString('utf8')
    },
    json() {
      return JSON.parse(this.body)
    },
  }
}

function createFakeRequest({ method = 'POST', url = ROUTE_PATH, headers = {}, body } = {}) {
  const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const request = Readable.from(payload)
  request.method = method
  request.url = url
  request.headers = { host: '127.0.0.1:51081', origin: 'http://127.0.0.1:51081', ...headers }
  return request
}

async function invokeRoute(handler, options = {}) {
  const request = createFakeRequest(options)
  const response = createFakeResponse()
  await handler(request, response)
  return response
}

function createFakeContext({ services = {}, liveSessions = new Map(), activity } = {}) {
  const routes = []
  const context = {
    routes,
    get(name) {
      return services[name]
    },
    effect(run) {
      return run()
    },
    logger: { warn() {} },
    waterfall: async (waterfallName, args, fallback) => {
      if (typeof activity === 'function') return activity(waterfallName, args, fallback)
      return typeof fallback === 'function' ? fallback() : fallback
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }
  services.webServer = context.webServer
  services.sessions = { get: (sessionId) => liveSessions.get(sessionId) }
  return context
}

function mountPlugin({ root, ...options }) {
  const context = createFakeContext(options)
  applyPlugin(context, { dshHome: root })
  assert.equal(context.routes.length, 1, 'plugin must register exactly one route')
  return { context, route: context.routes[0] }
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

const tests = []
function test(label, run) {
  tests.push({ label, run })
}

test('session id validation refuses traversal, separators and non-strings', async () => {
  const invalid = ['', '.', '..', '../etc', '..\\x', 'a/b', 'a\\b', 'C:x', 'session ..', 'x'.repeat(300), 42, null, undefined, {}]
  for (const value of invalid) {
    assert.equal(validateSessionId(value).ok, false, `expected ${String(value)} to be refused`)
  }
  const valid = [PARENT_ID, CHILD_IDS[0], 'session_1.2-3', 'abc']
  for (const value of valid) assert.equal(validateSessionId(value).ok, true, `expected ${value} to be accepted`)
})

test('stored session scan reads zstd headers and subagent parent links', async () => {
  const root = await freshRoot()
  const stored = await scan(root)
  for (const sessionId of ALL_IDS) {
    const entry = stored.find((candidate) => candidate.id === sessionId)
    assert.ok(entry, `scan must find '${sessionId}'`)
    assert.equal(entry.header.type, 'session')
    assert.equal(entry.header.cwd, CWD)
  }
  for (const child of CHILD_IDS) {
    const entry = stored.find((candidate) => candidate.id === child)
    assert.equal(entry.parentSession, PARENT_ID)
    assert.equal(entry.origin, 'subagent')
    assert.equal(entry.delegationDepth, 1)
  }
  const parent = stored.find((candidate) => candidate.id === PARENT_ID)
  assert.equal(parent.parentSession, undefined)
  assert.equal(parent.delegationDepth, 0)
})

test('happy path: session dir, cache record and workspace membership are removed', async () => {
  const root = await freshRoot()
  const workspaceBefore = await readJson(workspaceJsonPath(root))

  const result = await deleteSession({ dshRoot: root, sessionId: SIBLING_ID, stored: await scan(root) })

  assert.equal(result.alreadyAbsent, false)
  assert.equal(await exists(sessionDirOf(root, SIBLING_ID)), false, 'session directory must be gone')
  assert.equal(await exists(projectionCacheFile(root, SIBLING_ID)), false, 'projection cache record must be gone')
  assert.equal(await exists(sessionDirOf(root, PARENT_ID)), true, 'other sessions must survive')

  const workspaceAfter = await readJson(workspaceJsonPath(root))
  assert.deepEqual(workspaceAfter.tables.workspaces['ws-1'].sessionIds, [PARENT_ID])
  assert.equal(workspaceAfter.tables.workspaces['ws-1'].title, workspaceBefore.tables.workspaces['ws-1'].title)
  assert.equal(workspaceAfter.tables.workspaces['ws-1'].path, workspaceBefore.tables.workspaces['ws-1'].path)

  assert.ok(result.removed.sessionDirs.some((dir) => dir.endsWith(SIBLING_ID)))
  assert.ok(result.removed.projCacheFiles.some((file) => file.endsWith(`${SIBLING_ID}.json`)))
  assert.deepEqual(result.removed.sessionIds, [SIBLING_ID])
  assert.equal(result.removed.workspace.rewritten, true)
})

test('deleting a root conversation cascades to its subagent children', async () => {
  const root = await freshRoot()
  const result = await deleteSession({ dshRoot: root, sessionId: PARENT_ID, stored: await scan(root) })

  assert.equal(result.alreadyAbsent, false)
  for (const sessionId of [PARENT_ID, ...CHILD_IDS]) {
    assert.equal(await exists(sessionDirOf(root, sessionId)), false, `'${sessionId}' must be gone`)
    assert.equal(await exists(projectionCacheFile(root, sessionId)), false, `cache record for '${sessionId}' must be gone`)
  }
  assert.equal(await exists(sessionDirOf(root, SIBLING_ID)), true)
  assert.equal(await exists(projectionCacheFile(root, SIBLING_ID)), true)
  assert.deepEqual([...result.removed.sessionIds].sort(), [PARENT_ID, ...CHILD_IDS].sort())
})

test('cascade can be disabled, and then a parent with children is refused untouched', async () => {
  const root = await freshRoot()
  const error = await expectCleanupError(
    deleteSession({ dshRoot: root, sessionId: PARENT_ID, stored: await scan(root), allowDescendants: false }),
    'session-has-descendants',
  )
  assert.deepEqual([...error.details.descendants].sort(), [...CHILD_IDS].sort())
  for (const sessionId of [PARENT_ID, ...CHILD_IDS]) {
    assert.equal(await exists(sessionDirOf(root, sessionId)), true, `'${sessionId}' must be untouched`)
  }
  assert.equal((await readJson(workspaceJsonPath(root))).tables.workspaces['ws-1'].sessionIds.includes(PARENT_ID), true)
})

test('unknown session id is an idempotent no-op', async () => {
  const root = await freshRoot()
  const absentId = 'session-00000000-0000-4000-8000-000000000000'
  const result = await deleteSession({ dshRoot: root, sessionId: absentId, stored: await scan(root) })
  assert.equal(result.alreadyAbsent, true)
  assert.deepEqual(result.removed.sessionDirs, [])
  assert.equal(await exists(sessionDirOf(root, SIBLING_ID)), true)
})

test('a live session is refused and nothing is removed', async () => {
  const root = await freshRoot()
  const error = await expectCleanupError(
    deleteSession({
      dshRoot: root,
      sessionId: SIBLING_ID,
      stored: await scan(root),
      protect: [{ sessionId: SIBLING_ID, code: 'session-live', message: 'live in test' }],
    }),
    'session-live',
  )
  assert.equal(error.details.sessionId, SIBLING_ID)
  assert.equal(await exists(sessionDirOf(root, SIBLING_ID)), true)
  assert.equal(await exists(projectionCacheFile(root, SIBLING_ID)), true)
})

test('active work (turn / jobs / schedule) is refused with its activity kinds', async () => {
  const root = await freshRoot()
  const error = await expectCleanupError(
    deleteSession({
      dshRoot: root,
      sessionId: PARENT_ID,
      stored: await scan(root),
      protect: [{ sessionId: PARENT_ID, code: 'session-active', kinds: ['turn', 'subagent'] }],
    }),
    'session-active',
  )
  assert.deepEqual(error.details.kinds, ['turn', 'subagent'])
  assert.equal(await exists(sessionDirOf(root, PARENT_ID)), true)
})

test('deleting twice is idempotent', async () => {
  const root = await freshRoot()
  const first = await deleteSession({ dshRoot: root, sessionId: SIBLING_ID, stored: await scan(root) })
  assert.equal(first.alreadyAbsent, false)
  const second = await deleteSession({ dshRoot: root, sessionId: SIBLING_ID, stored: await scan(root) })
  assert.equal(second.alreadyAbsent, true)
  assert.deepEqual(second.removed.sessionDirs, [])
})

test('workspace references across workspaces, archived and pinned sets are all dropped', async () => {
  const root = await freshRoot()
  const path = workspaceJsonPath(root)
  const document = await readJson(path)
  document.global.workspaceIds = ['ws-1', 'ws-2']
  document.global.archivedSessionIds = [SIBLING_ID]
  document.global.pinnedSessionIds = [SIBLING_ID]
  document.tables.workspaces['ws-2'] = {
    path: CWD,
    title: 'second workspace',
    sessionIds: [SIBLING_ID],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`)

  const result = await deleteSession({ dshRoot: root, sessionId: SIBLING_ID, stored: await scan(root) })
  const after = await readJson(path)
  assert.deepEqual(after.tables.workspaces['ws-1'].sessionIds, [PARENT_ID])
  assert.deepEqual(after.tables.workspaces['ws-2'].sessionIds, [])
  assert.deepEqual(after.global.archivedSessionIds, [])
  assert.deepEqual(after.global.pinnedSessionIds, [])
  assert.equal(result.removed.workspace.workspaces.length, 2)
  assert.deepEqual(result.removed.workspace.archivedSessionIds, [SIBLING_ID])
  assert.deepEqual(result.removed.workspace.pinnedSessionIds, [SIBLING_ID])
})

test('stale references are cleaned even when the session files are already gone', async () => {
  const root = await freshRoot()
  await rm(sessionDirOf(root, SIBLING_ID), { recursive: true, force: true })
  await rm(projectionCacheFile(root, SIBLING_ID), { force: true })

  const result = await deleteSession({ dshRoot: root, sessionId: SIBLING_ID, stored: await scan(root) })
  assert.equal(result.alreadyAbsent, false, 'registry references still make the deletion actionable')
  assert.deepEqual(result.removed.sessionDirs, [])
  const after = await readJson(workspaceJsonPath(root))
  assert.deepEqual(after.tables.workspaces['ws-1'].sessionIds, [PARENT_ID])
})

test('stored entries outside the sessions tree are refused as unsafe', async () => {
  const root = await freshRoot()
  await expectCleanupError(
    planDeletion({
      dshRoot: root,
      sessionId: 'session-x',
      stored: [{ id: 'session-x', dir: 'C:\\Windows' }],
      includeWorkspaceJsonRefs: false,
    }),
    'unsafe-path',
  )
  await expectCleanupError(
    planDeletion({
      dshRoot: root,
      sessionId: 'session-x',
      stored: [{ id: 'session-x', dir: join(sessionsRootOf(root), 'project', 'nested', 'deeper') }],
      includeWorkspaceJsonRefs: false,
    }),
    'unsafe-path',
  )
})

test('HTTP: plugin mounts one exact POST route and refuses other methods', async () => {
  const { route } = mountPlugin({ root: await freshRoot() })
  assert.equal(pluginName, 'dsh-session-cleanup')
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, ROUTE_PATH)

  const response = await invokeRoute(route.handler, { method: 'GET', body: { sessionId: SIBLING_ID } })
  assert.equal(response.statusCode, 405)
  assert.equal(response.headers.allow, 'POST')
  const payload = response.json()
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'method-not-allowed')
})

test('HTTP: cross-origin requests are refused', async () => {
  const { route } = mountPlugin({ root: await freshRoot() })
  const response = await invokeRoute(route.handler, { body: { sessionId: SIBLING_ID }, headers: { origin: 'http://evil.example.com' } })
  assert.equal(response.statusCode, 403)
  assert.equal(response.json().error.code, 'untrusted-origin')
})

test('HTTP: deletion uses the live registry and projection-cache services', async () => {
  const root = await freshRoot()
  const detached = []
  const cacheDeletes = []
  const entity = {
    id: 'ws-1',
    sessionIds: [SIBLING_ID, PARENT_ID],
    async detachSession(sessionId) {
      detached.push(sessionId)
      this.sessionIds = this.sessionIds.filter((id) => id !== sessionId)
    },
  }
  const workspaceRegistry = {
    list: () => [entity],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    async unarchiveSession() {
      throw new Error('nothing is archived in this fixture')
    },
    async unpinSession() {
      throw new Error('nothing is pinned in this fixture')
    },
  }
  const storageDomain = {
    get: (domainName) =>
      domainName === 'session_projcache'
        ? {
            table: () => ({
              async delete(sessionId) {
                cacheDeletes.push(sessionId)
                return true
              },
            }),
          }
        : undefined,
  }
  const { route } = mountPlugin({ root, services: { workspaceRegistry, storageDomain } })

  const response = await invokeRoute(route.handler, { body: { sessionId: SIBLING_ID } })
  assert.equal(response.statusCode, 200)
  const payload = response.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.alreadyAbsent, false)
  assert.deepEqual(detached, [SIBLING_ID])
  assert.deepEqual(cacheDeletes, [SIBLING_ID])
  assert.equal(await exists(sessionDirOf(root, SIBLING_ID)), false)
  assert.equal(payload.removed.workspace.source, 'workspaceRegistry')
  assert.deepEqual(payload.removed.workspace.workspaces, [{ workspaceId: 'ws-1', sessionIds: [SIBLING_ID] }])
})

test('HTTP: a live session is refused with the contract error shape', async () => {
  const root = await freshRoot()
  const liveSessions = new Map([[SIBLING_ID, { id: SIBLING_ID }]])
  const { route } = mountPlugin({ root, liveSessions })
  const response = await invokeRoute(route.handler, { body: { sessionId: SIBLING_ID } })
  assert.equal(response.statusCode, 200)
  const payload = response.json()
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'session-live')
  assert.equal(await exists(sessionDirOf(root, SIBLING_ID)), true)
})

test('HTTP: activity from the waterfall blocks deletion', async () => {
  const root = await freshRoot()
  const { route } = mountPlugin({
    root,
    activity: (waterfallName) => (waterfallName === 'workspace/session-activity' ? [{ kind: 'schedule' }] : []),
  })
  const response = await invokeRoute(route.handler, { body: { sessionId: SIBLING_ID } })
  const payload = response.json()
  assert.equal(payload.ok, false)
  assert.equal(payload.error.code, 'session-active')
  assert.deepEqual(payload.error.details.kinds, ['schedule'])
})

test('HTTP: malformed ids and bodies are refused, never deleted', async () => {
  const root = await freshRoot()
  const { route } = mountPlugin({ root })

  const invalidJson = await invokeRoute(route.handler, { body: '{not json' })
  assert.equal(invalidJson.statusCode, 400)
  assert.equal(invalidJson.json().error.code, 'invalid-request')

  const notAnObject = await invokeRoute(route.handler, { body: [SIBLING_ID] })
  assert.equal(notAnObject.statusCode, 400)

  const traversal = await invokeRoute(route.handler, { body: { sessionId: '../../etc/passwd' } })
  assert.equal(traversal.statusCode, 200)
  assert.equal(traversal.json().error.code, 'invalid-session-id')

  const oversize = await invokeRoute(route.handler, { body: { sessionId: SIBLING_ID, padding: 'x'.repeat(70 * 1024) } })
  assert.equal(oversize.statusCode, 413)
  assert.equal(oversize.json().error.code, 'request-too-large')

  assert.equal(await exists(sessionDirOf(root, SIBLING_ID)), true, 'refused requests must not delete anything')
})

test('HTTP: deleting the same session twice returns alreadyAbsent', async () => {
  const root = await freshRoot()
  const { route } = mountPlugin({ root })
  const first = await invokeRoute(route.handler, { body: { sessionId: SIBLING_ID } })
  assert.equal(first.json().ok, true)
  const second = await invokeRoute(route.handler, { body: { sessionId: SIBLING_ID } })
  assert.equal(second.json().ok, true)
  assert.equal(second.json().alreadyAbsent, true)
})

// ---------------------------------------------------------------------------
// Runner.
// ---------------------------------------------------------------------------

let passed = 0
let failed = 0

try {
  for (const { label, run } of tests) {
    try {
      await run()
      passed += 1
      console.log(`PASS  ${label}`)
    } catch (error) {
      failed += 1
      console.log(`FAIL  ${label}`)
      console.log(
        String(error?.stack ?? error)
          .split('\n')
          .map((line) => `      ${line}`)
          .join('\n'),
      )
    }
  }
} finally {
  if (process.env.DSH_CLEANUP_KEEP_TMP !== '1') {
    for (const dir of tempRoots) {
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      } catch {
        // Best-effort cleanup only.
      }
    }
  } else {
    console.log(`NOTE  temporary directories kept: ${tempRoots.join(', ')}`)
  }
}

console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`)
if (failed > 0) process.exitCode = 1

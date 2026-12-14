/**
 * dsh-balance-pill — host half.
 *
 * Exposes `GET /dsh-balance-pill/balance`, a same-origin JSON endpoint that
 * answers the balance for the model source the user currently works with:
 *
 * - account source (`deepseek-account`): the signed-in DeepSeek account wallet,
 *   read through the host `deepseekAccount` service.
 * - API-key source (`deepseek-official`): `api.deepseek.com/user/balance`,
 *   called with the `DEEPSEEK_API_KEY` credential the host already stores.
 *
 * The browser half (client/client.js) renders the result as a pill next to the
 * token usage stats in the composer dock.
 *
 * Everything is resolved through host services at call time (`ctx.get`), so the
 * route still mounts when a service is missing and can answer a structured
 * `{ ok:false, error:{ code } }` instead of failing the request.
 */

import { refuseUnadmitted, sameOrigin, sendJson, trustedHostsOf } from './http.js'

/** Cordis plugin name (must match `cordis.patch.yml`). */
export const name = 'dsh-balance-pill'

/** The only host service the route needs; every other service is optional. */
export const inject = ['webServer']

/** Exact HTTP path served by this plugin. */
export const ROUTE_PATH = '/dsh-balance-pill/balance'

/** Provider id of the signed-in account source. */
const ACCOUNT_PROVIDER = 'deepseek-account'

/** Provider id of the API-key source. */
const API_PROVIDER = 'deepseek-official'

/** Balance endpoint of the DeepSeek platform for an API key. */
const API_BALANCE_URL = 'https://api.deepseek.com/user/balance'

/** Environment-variable name the API-key provider stores its credential under. */
const API_KEY_REF = 'DEEPSEEK_API_KEY'

/** Client build version sent to the platform API (mirrors the host's own clients). */
const CLIENT_VERSION = '0.2.2-rc.1'

/** Conservative BCP-47-ish shape accepted for the `locale` query parameter. */
const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/

/** Accepted provider id shape for the optional `?provider=` override. */
const PROVIDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Accepted session id shape for the optional `?sessionId=` hint. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/** How long a successful answer stays cached, per source. */
const CACHE_TTL_MS = 60 * 1000

/** How long the platform balance request may take. */
const API_TIMEOUT_MS = 15 * 1000

/** source -> { at:number, payload:object } */
const cache = new Map()

/**
 * Read the optional `?locale=` query parameter (defaults to `zh-CN`).
 *
 * @param {URL} url - Parsed request URL.
 * @returns {string} Locale forwarded to the platform API.
 */
function readLocale(url) {
  const value = url.searchParams.get('locale')
  if (typeof value !== 'string') return 'zh-CN'
  const trimmed = value.trim()
  if (trimmed.length > 35 || !LOCALE_PATTERN.test(trimmed)) return 'zh-CN'
  return trimmed
}

/**
 * Resolve the provider id the pill should answer for.
 *
 * Order: explicit `?provider=` override → the session's live model-selection
 * projection (`?sessionId=` hint) → the global default model selection → the
 * account source.
 *
 * @param {any} ctx - Plugin context.
 * @param {URL} url - Parsed request URL.
 * @returns {string} Provider id, or `unknown` when nothing can be resolved.
 */
function resolveProvider(ctx, url) {
  const override = url.searchParams.get('provider')
  if (typeof override === 'string' && PROVIDER_PATTERN.test(override.trim())) return override.trim()

  const sessionHint = url.searchParams.get('sessionId')
  if (typeof sessionHint === 'string' && SESSION_ID_PATTERN.test(sessionHint.trim())) {
    const fromSession = providerOfSession(ctx, sessionHint.trim())
    if (typeof fromSession === 'string' && PROVIDER_PATTERN.test(fromSession)) return fromSession
  }

  try {
    const service = getService(ctx, 'agentDefaultModel')
    const selection = typeof service?.currentSelection === 'function' ? service.currentSelection() : undefined
    const provider = selection?.provider
    if (typeof provider === 'string' && PROVIDER_PATTERN.test(provider)) return provider
  } catch {
    // fall through to the account source below
  }
  return ACCOUNT_PROVIDER
}

/**
 * Read one session's selected provider out of the live projection registry.
 *
 * The `modelSelection` projection carries `{ lastUsed, pending }`; a pending
 * entry is the selection the user just made but has not sent a request with
 * yet, so it wins over `lastUsed` for display purposes.
 *
 * @param {any} ctx - Plugin context.
 * @param {string} sessionId - Session id from the client.
 * @returns {string|undefined} Provider id when resolvable.
 */
function providerOfSession(ctx, sessionId) {
  try {
    const sessions = getService(ctx, 'sessions')
    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    if (session === undefined || session === null) return undefined
    const projections = getService(ctx, 'sessionProjections')
    const raw = typeof projections?.snapshot === 'function'
      ? projections.snapshot(session, ['modelSelection'])
      : undefined
    // `snapshot()` answers `{ asOfSeq, values }`; older shapes expose the value
    // map directly, so unwrap defensively.
    const values = raw !== null && typeof raw === 'object' && 'values' in raw ? raw.values : raw
    const selection = values?.modelSelection
    const candidate = selection?.pending ?? selection?.lastUsed
    const provider = candidate?.provider
    return typeof provider === 'string' ? provider : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve an optional host service without throwing.
 *
 * @param {any} ctx - Plugin context.
 * @param {string} id - Service name.
 * @returns {any} Service instance or `undefined`.
 */
function getService(ctx, id) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(id) : undefined
  } catch {
    return undefined
  }
}

/**
 * Client metadata expected by `deepseekAccount.getBalance()`.
 *
 * @param {string} locale - Active UI locale.
 * @returns {{version:string, locale:string, timezoneOffsetSeconds:number}} Metadata.
 */
function clientMetadata(locale) {
  return {
    version: CLIENT_VERSION,
    locale,
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}

/**
 * Map a platform wallet into the pill's wallet shape.
 *
 * @param {any} wallet - Platform wallet entry.
 * @returns {{currency:string, balance:string}|undefined} Pill wallet.
 */
function walletOf(wallet) {
  const currency = typeof wallet?.currency === 'string' ? wallet.currency : undefined
  const balance = wallet?.total_balance ?? wallet?.balance
  if (currency === undefined || balance === undefined || balance === null) return undefined
  return { currency, balance: String(balance) }
}

/**
 * Query the DeepSeek platform for the API key's balance.
 *
 * @param {any} ctx - Plugin context.
 * @returns {Promise<{ok:true, source:string, wallets:any[], bonusWallets:any[], fetchedAt:string}
 *   | {ok:false, source:string, error:{code:string, message:string}}>} Route payload.
 */
async function apiBalancePayload(ctx) {
  const credentials = getService(ctx, 'credentials')
  if (typeof credentials?.resolve !== 'function') {
    return {
      ok: false,
      source: 'api',
      error: { code: 'credentials-unavailable', message: 'the credential service is not loaded' },
    }
  }
  let resolved
  try {
    resolved = await credentials.resolve(API_KEY_REF)
  } catch (error) {
    return {
      ok: false,
      source: 'api',
      error: { code: 'credentials-failed', message: String(error?.message ?? error ?? 'credential read failed') },
    }
  }
  const key = typeof resolved?.value === 'string' ? resolved.value.trim() : ''
  if (key === '') {
    return {
      ok: false,
      source: 'api',
      error: { code: 'missing-api-key', message: 'no DeepSeek API key is configured' },
    }
  }

  let response
  try {
    response = await fetch(API_BALANCE_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    })
  } catch (error) {
    return {
      ok: false,
      source: 'api',
      error: { code: 'api-unreachable', message: String(error?.message ?? error ?? 'balance request failed') },
    }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      source: 'api',
      error: { code: 'invalid-api-key', message: `the API key was rejected (HTTP ${response.status})` },
    }
  }
  if (!response.ok) {
    return {
      ok: false,
      source: 'api',
      error: { code: 'api-error', message: `the balance endpoint answered HTTP ${response.status}` },
    }
  }

  let body
  try {
    body = await response.json()
  } catch (error) {
    return {
      ok: false,
      source: 'api',
      error: { code: 'api-bad-json', message: String(error?.message ?? error ?? 'invalid JSON') },
    }
  }

  const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : []
  const wallets = infos.map(walletOf).filter((wallet) => wallet !== undefined)
  if (wallets.length === 0) {
    return {
      ok: false,
      source: 'api',
      error: { code: 'api-empty', message: 'the balance endpoint returned no wallet' },
    }
  }
  const granted = infos
    .map((wallet) => {
      const amount = Number(wallet?.granted_balance)
      if (!Number.isFinite(amount) || amount <= 0) return undefined
      return { currency: typeof wallet?.currency === 'string' ? wallet.currency : 'CNY', balance: String(wallet.granted_balance) }
    })
    .filter((wallet) => wallet !== undefined)

  return {
    ok: true,
    source: 'api',
    wallets,
    bonusWallets: granted,
    available: body?.is_available !== false,
    fetchedAt: new Date().toISOString(),
  }
}

/**
 * Query the account wallet through the host's DeepSeek account service.
 *
 * @param {any} ctx - Plugin context.
 * @param {string} locale - Active UI locale.
 * @returns {Promise<any>} Route payload.
 */
async function accountBalancePayload(ctx, locale) {
  const account = getService(ctx, 'deepseekAccount')
  if (typeof account?.getBalance !== 'function') {
    return {
      ok: false,
      source: 'account',
      error: { code: 'account-unavailable', message: 'the DeepSeek account service is not loaded' },
    }
  }
  let result
  try {
    result = await account.getBalance(clientMetadata(locale))
  } catch (error) {
    return {
      ok: false,
      source: 'account',
      error: { code: 'balance-request-failed', message: String(error?.message ?? error ?? 'balance request failed') },
    }
  }
  if (result === null || result === undefined) {
    return {
      ok: false,
      source: 'account',
      error: { code: 'not-signed-in', message: 'no DeepSeek account is signed in' },
    }
  }
  if (result.status !== 'ready') {
    return {
      ok: false,
      source: 'account',
      error: { code: 'balance-unavailable', message: 'the balance could not be read' },
    }
  }
  return {
    ok: true,
    source: 'account',
    wallets: Array.isArray(result.value) ? result.value : [],
    bonusWallets: Array.isArray(result.bonusWallets) ? result.bonusWallets : [],
    fetchedAt: new Date().toISOString(),
  }
}

/**
 * Answer one request, serving a fresh cached payload when possible.
 *
 * @param {any} ctx - Plugin context.
 * @param {string} provider - Resolved provider id.
 * @param {string} locale - Active UI locale.
 * @param {boolean} force - Skip the host-side cache (explicit refresh click).
 * @returns {Promise<any>} Route payload.
 */
async function payloadFor(ctx, provider, locale, force) {
  const source = provider === API_PROVIDER ? 'api' : provider === ACCOUNT_PROVIDER ? 'account' : 'unsupported'
  if (source === 'unsupported') {
    return {
      ok: false,
      source,
      error: { code: 'unsupported-provider', message: `no balance source for provider "${provider}"` },
    }
  }
  const cached = cache.get(source)
  if (force !== true && cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.payload

  const payload =
    source === 'api' ? await apiBalancePayload(ctx) : await accountBalancePayload(ctx, locale)
  payload.provider = provider
  if (payload.ok === true) cache.set(source, { at: Date.now(), payload })
  return payload
}

/**
 * Whether the request explicitly asked to bypass the host cache.
 *
 * @param {URL} url - Parsed request URL.
 * @returns {boolean} `true` when `refresh=1` (or `true`) is present.
 */
function readForceRefresh(url) {
  const value = url.searchParams.get('refresh')
  return value === '1' || value === 'true'
}

/**
 * Register the balance route for the lifetime of the plugin.
 *
 * @param {any} ctx - Host plugin context.
 * @returns {void}
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        handler: async (request, response) => {
          if (refuseUnadmitted(request, response, ctx)) return
          if (!sameOrigin(request, trustedHostsOf(ctx))) {
            sendJson(response, 403, {
              ok: false,
              error: { code: 'forbidden', message: 'cross-origin request refused' },
            })
            return
          }
          if (request.method !== 'GET') {
            response.setHeader('allow', 'GET')
            sendJson(response, 405, {
              ok: false,
              error: { code: 'method-not-allowed', message: 'use GET' },
            })
            return
          }

          let url
          try {
            url = new URL(typeof request.url === 'string' ? request.url : '/', 'http://127.0.0.1')
          } catch {
            url = new URL('/', 'http://127.0.0.1')
          }

          const provider = resolveProvider(ctx, url)
          const payload = await payloadFor(ctx, provider, readLocale(url), readForceRefresh(url))
          sendJson(response, 200, payload)
        },
      }),
    'dsh-balance-pill: balance route',
  )
}

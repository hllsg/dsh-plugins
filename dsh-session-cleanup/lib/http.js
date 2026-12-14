/**
 * Small HTTP helpers for the dsh-session-cleanup host plugin.
 *
 * The plugin mirrors the conventions of the DSH host plugins that ship in the
 * profile (`dshmarket/lib/http.js`, `dsh-host-open-in-app`): JSON bodies with a
 * hard byte cap, `no-store` JSON responses, the host connection gate
 * (`connection.requestRejection`), and a same-origin / loopback check so only
 * the desktop UI (or another loopback caller) can mount a destructive POST.
 *
 * No third-party dependencies: the plugin is loaded from a profile that does
 * not contain the `@deepseek-ai/*` packages, so everything is re-implemented
 * locally against `node:*`.
 */

/** Response headers used for every JSON payload (no caching of deletion results). */
const JSON_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
})

/**
 * Write a JSON payload and end the response.
 *
 * @param {import('node:http').ServerResponse} response - Target response.
 * @param {number} status - HTTP status code.
 * @param {unknown} payload - JSON-serializable payload.
 * @returns {void}
 */
export function sendJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(body, 'utf8') })
  response.end(body)
}

/**
 * Read and parse a JSON request body with a hard size cap.
 *
 * Errors are tagged with a stable `code` so callers can map them into the
 * plugin's `{ ok:false, error:{ code, message } }` contract.
 *
 * @param {import('node:http').IncomingMessage} request - Request to read.
 * @param {number} [maxBytes] - Maximum accepted body size.
 * @returns {Promise<unknown>} Parsed JSON value.
 */
export async function readJsonBody(request, maxBytes = 64 * 1024) {
  const chunks = []
  let length = 0
  for await (const chunk of request) {
    length += chunk.length
    if (length > maxBytes) {
      const error = new Error(`request body exceeds ${maxBytes} bytes`)
      error.code = 'request-too-large'
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') {
    const error = new Error('request body must be a JSON object')
    error.code = 'invalid-request'
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    const error = new Error('request body is not valid JSON')
    error.code = 'invalid-request'
    throw error
  }
}

/**
 * Extract the hostname portion of an `authority` / `Host` header value.
 *
 * @param {string} authority - e.g. `127.0.0.1:51081`, `[::1]:80`, `localhost`.
 * @returns {string} Lowercase hostname without brackets or port.
 */
export function authorityHostname(authority) {
  const value = String(authority).trim().toLowerCase()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? value : value.slice(1, end)
  }
  const colon = value.lastIndexOf(':')
  if (colon === -1) return value
  // Only strip a numeric port; a bare IPv6 host without brackets has no port.
  const tail = value.slice(colon + 1)
  return /^\d+$/.test(tail) ? value.slice(0, colon) : value
}

/**
 * @param {string} authority - Host header value.
 * @returns {boolean} Whether the authority names a loopback interface.
 */
export function loopbackAuthority(authority) {
  const hostname = authorityHostname(authority)
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}

/**
 * @param {string} authority - Host header value.
 * @param {string[]} trustedHosts - Additional admitted authorities.
 * @returns {boolean} Whether the authority is explicitly trusted.
 */
export function trustedAuthority(authority, trustedHosts) {
  const value = String(authority).trim().toLowerCase()
  if (value === '') return false
  const hostname = authorityHostname(value)
  for (const entry of trustedHosts) {
    const trusted = String(entry).trim().toLowerCase()
    if (trusted === '') continue
    if (trusted === value || trusted === hostname) return true
  }
  return false
}

/**
 * Read the connection service's `trustedHosts` list, tolerating older hosts.
 *
 * @param {any} ctx - Plugin context.
 * @returns {string[]} Trusted authorities (possibly empty).
 */
export function trustedHostsOf(ctx) {
  try {
    const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
    const hosts = connection?.trustedHosts
    return Array.isArray(hosts) ? hosts.map((entry) => String(entry)) : []
  } catch {
    return []
  }
}

/**
 * Same-origin check for a destructive loopback route.
 *
 * Rules (mirrors the shipped host plugins):
 * 1. A present `Host` header must be loopback or explicitly trusted.
 * 2. `sec-fetch-site: cross-site` is always refused.
 * 3. No `Origin` header (same-origin navigation, `curl`, native UI fetch) is
 *    allowed once rule 1 and 2 pass.
 * 4. Otherwise the `Origin` authority must equal the `Host` authority, or be a
 *    port-less loopback origin for a loopback Host (Chrome sends that for
 *    `http://127.0.0.1` pages).
 *
 * @param {import('node:http').IncomingMessage} request - Incoming request.
 * @param {string[]} [trustedHosts] - Extra admitted authorities.
 * @returns {boolean} Whether the request may proceed.
 */
export function sameOrigin(request, trustedHosts = []) {
  const rawHost = request?.headers?.host
  const host = typeof rawHost === 'string' ? rawHost.trim().toLowerCase() : ''
  if (host !== '' && !loopbackAuthority(host) && !trustedAuthority(host, trustedHosts)) return false

  const fetchSite = request?.headers?.['sec-fetch-site']
  if (fetchSite === 'cross-site') return false

  const rawOrigin = request?.headers?.origin
  if (typeof rawOrigin !== 'string' || rawOrigin.trim() === '') return true

  let originUrl
  try {
    originUrl = new URL(rawOrigin.trim())
  } catch {
    return false
  }
  const originHost = `${originUrl.hostname}${originUrl.port === '' ? '' : `:${originUrl.port}`}`.toLowerCase()
  if (originHost === host) return true
  if (originUrl.port === '' && loopbackAuthority(host) && authorityHostname(host) === originUrl.hostname.toLowerCase()) return true
  return false
}

/**
 * Consult the host connection gate when it exists.
 *
 * @param {import('node:http').IncomingMessage} request - Incoming request.
 * @param {import('node:http').ServerResponse} response - Response to end on refusal.
 * @param {any} ctx - Plugin context.
 * @returns {boolean} True when the request was refused and the response ended.
 */
export function refuseUnadmitted(request, response, ctx) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  const gate = connection?.requestRejection
  if (typeof gate !== 'function') return false
  let rejection
  try {
    rejection = gate.call(connection, request)
  } catch {
    rejection = 403
  }
  if (rejection === undefined || rejection === null || rejection === false) return false
  const status = typeof rejection === 'number' && Number.isFinite(rejection) ? rejection : 403
  sendJson(response, status, {
    ok: false,
    error: { code: 'forbidden', message: 'request rejected by the host connection gate' },
  })
  return true
}

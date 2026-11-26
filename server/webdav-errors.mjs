const NETWORK_CAUSE_CODES = new Set([
  'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA', 'ENOTFOUND',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED', 'ERR_TLS_DH_PARAM_SIZE',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'UND_ERR_SOCKET',
])

const TIMEOUT_CAUSE_CODES = new Set([
  'ETIMEDOUT', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
])

function isObject(value) {
  return typeof value === 'object' && value !== null
}

function isFetchFailed(error) {
  return error.name === 'TypeError'
    && typeof error.message === 'string'
    && /^fetch failed$/i.test(error.message.trim())
}

function classifyNetworkError(error, visited = new Set()) {
  if (!isObject(error) || visited.has(error)) return undefined
  visited.add(error)

  // Only explicit allowlisted codes may become public diagnostic text.
  if (TIMEOUT_CAUSE_CODES.has(error.code)) return { kind: 'timeout', reason: error.code }
  if (NETWORK_CAUSE_CODES.has(error.code)) return { kind: 'network', reason: error.code }
  if (error.name === 'TimeoutError') return { kind: 'timeout', reason: 'TIMEOUT' }
  if (error.name === 'AbortError') return { kind: 'timeout', reason: 'ABORTED' }

  let fallback = isFetchFailed(error) ? { kind: 'network', reason: 'FETCH_FAILED' } : undefined
  const nested = [error.cause, ...(Array.isArray(error.errors) ? error.errors : [])]
  for (const child of nested) {
    const classification = classifyNetworkError(child, visited)
    if (classification && classification.reason !== 'FETCH_FAILED') return classification
    fallback ??= classification
  }
  return fallback
}

/**
 * Return an Error with safe public message/code/status for known transport
 * failures; return non-network and already HTTP-classified errors by identity.
 * Raw diagnostics remain only in the non-enumerable cause, never the message.
 * @param {Error} error
 * @returns {Error}
 */
export function normalizeWebdavNetworkError(error) {
  if (isObject(error) && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) return error
  const classification = classifyNetworkError(error)
  if (!classification) return error

  const timeout = classification.kind === 'timeout'
  const message = timeout
    ? 'WebDAV 上游请求超时或已中止（' + classification.reason + '）。'
    : 'WebDAV 上游网络请求失败（' + classification.reason + '）。'
  const normalized = new Error(message, { cause: error })
  normalized.code = timeout ? 'WEBDAV_UPSTREAM_TIMEOUT' : 'WEBDAV_UPSTREAM_NETWORK_ERROR'
  normalized.status = timeout ? 504 : 502
  return normalized
}

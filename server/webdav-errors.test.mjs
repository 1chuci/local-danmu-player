import { describe, expect, it } from 'vitest'
import { normalizeWebdavNetworkError } from './webdav-errors.mjs'

const secretUrl = 'https://dav-user:private-password@dav.example/library?token=private-token'
const secretHeader = 'Authorization: Basic secret-header-value'
const secretDetails = [secretUrl, secretHeader, 'private-password', 'private-token', 'secret-header-value']

function fetchFailure(code, details = secretUrl) {
  const cause = new Error(details + ' ' + secretHeader)
  if (code) cause.code = code
  return new TypeError('fetch failed', { cause })
}

function expectSafeNetworkError(original, { code, status, reason }) {
  const normalized = normalizeWebdavNetworkError(original)
  expect(normalized).toBeInstanceOf(Error)
  expect(normalized).not.toBe(original)
  expect(normalized).toMatchObject({ code, status })
  expect(normalized.message).toContain(reason)
  for (const secret of secretDetails) expect(normalized.message).not.toContain(secret)
  expect(normalized.cause).toBe(original)
  return normalized
}

describe('normalizeWebdavNetworkError', () => {
  it.each([
    ['DNS resolution', 'ENOTFOUND'],
    ['TLS certificate validation', 'CERT_HAS_EXPIRED'],
    ['connection reset', 'ECONNRESET'],
  ])('classifies %s using only its allowlisted cause code', (_label, reason) => {
    expectSafeNetworkError(fetchFailure(reason), {
      code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', status: 502, reason,
    })
  })

  it('normalizes TimeoutError as a safe 504 timeout', () => {
    const original = new Error(secretUrl + ' ' + secretHeader)
    original.name = 'TimeoutError'
    expectSafeNetworkError(original, {
      code: 'WEBDAV_UPSTREAM_TIMEOUT', status: 504, reason: 'TIMEOUT',
    })
  })

  it('normalizes AbortError as a safe 504 timeout', () => {
    const original = new Error(secretUrl + ' ' + secretHeader)
    original.name = 'AbortError'
    expectSafeNetworkError(original, {
      code: 'WEBDAV_UPSTREAM_TIMEOUT', status: 504, reason: 'ABORTED',
    })
  })

  it('keeps a timeout nested under fetch failed classified as a timeout', () => {
    const timeout = new Error(secretUrl + ' ' + secretHeader)
    timeout.name = 'TimeoutError'
    const original = new TypeError('fetch failed', {
      cause: new AggregateError([timeout], secretUrl + ' ' + secretHeader),
    })
    expectSafeNetworkError(original, {
      code: 'WEBDAV_UPSTREAM_TIMEOUT', status: 504, reason: 'TIMEOUT',
    })
  })

  it('finds fetch failures nested inside AggregateError and retains the aggregate cause', () => {
    const nested = fetchFailure('ECONNRESET')
    const original = new AggregateError([new Error('unrelated'), nested], secretUrl + ' ' + secretHeader)
    const normalized = expectSafeNetworkError(original, {
      code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', status: 502, reason: 'ECONNRESET',
    })
    expect(normalized.cause.errors[1]).toBe(nested)
  })

  it('uses a generic safe reason for fetch failed without a recognized cause code', () => {
    const original = fetchFailure('PRIVATE_CAUSE_CODE_DO_NOT_EXPOSE', 'diagnostic ' + secretUrl)
    expectSafeNetworkError(original, {
      code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', status: 502, reason: 'FETCH_FAILED',
    })
  })

  it.each(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])('classifies timeout cause %s as 504', reason => {
    expectSafeNetworkError(fetchFailure(reason), {
      code: 'WEBDAV_UPSTREAM_TIMEOUT', status: 504, reason,
    })
  })

  it('finds native connection codes nested in a fetch AggregateError cause', () => {
    const refusal = Object.assign(new Error(secretUrl), { code: 'ECONNREFUSED' })
    const aggregate = new AggregateError([refusal], secretUrl + ' ' + secretHeader)
    const original = new TypeError('fetch failed', { cause: aggregate })
    expectSafeNetworkError(original, {
      code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', status: 502, reason: 'ECONNREFUSED',
    })
    expectSafeNetworkError(aggregate, {
      code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', status: 502, reason: 'ECONNREFUSED',
    })
  })

  it.each(['fetch failed', 'Fetch failed'])('normalizes bare %s without exposing diagnostics', message => {
    expectSafeNetworkError(new TypeError(message), {
      code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', status: 502, reason: 'FETCH_FAILED',
    })
  })

  it('keeps raw diagnostics out of public serialized fields', () => {
    const original = fetchFailure(secretUrl + secretHeader)
    const normalized = normalizeWebdavNetworkError(original)
    const publicError = JSON.stringify({ code: normalized.code, status: normalized.status, message: normalized.message })
    expect(Object.getOwnPropertyDescriptor(normalized, 'cause').enumerable).toBe(false)
    expect(publicError).toContain('FETCH_FAILED')
    for (const secret of secretDetails) expect(publicError).not.toContain(secret)
    expect(normalized.message).not.toContain('PRIVATE_CAUSE_CODE_DO_NOT_EXPOSE')
  })

  it('returns non-network errors and cyclic causes unchanged', () => {
    const original = new TypeError('invalid WebDAV URL')
    original.cause = original
    expect(normalizeWebdavNetworkError(original)).toBe(original)
  })

  it('returns ordinary HTTP errors unchanged', () => {
    const original = new Error('HTTP 401 ' + secretUrl + ' ' + secretHeader)
    original.status = 401
    original.code = 'UPSTREAM_HTTP_ERROR'
    expect(normalizeWebdavNetworkError(original)).toBe(original)
  })
})

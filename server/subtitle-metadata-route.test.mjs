import http from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from './app.mjs'
import { createWebdavSessions } from './webdav-sessions.mjs'
import { listMkvSubtitleTracks, extractMkvSubtitleSrt } from './mkv-subtitles.mjs'
import { probeSubtitles, extractSubtitleSrt } from './ffmpeg.mjs'

// Only the media operations are mocked: routing, HTTP, session validation and
// media URL/Basic-header construction use the production implementations.
vi.mock('./mkv-subtitles.mjs', () => ({
  listMkvSubtitleTracks: vi.fn(),
  extractMkvSubtitleSrt: vi.fn(),
}))
vi.mock('./ffmpeg.mjs', () => ({
  probeSubtitles: vi.fn(),
  extractSubtitleSrt: vi.fn(),
}))

const secret = 'subtitle-metadata-route-test-secret'
const credentials = { url: 'http://127.0.0.1:1/dav/', username: 'fixture-user', password: 'fixture-password' }
const expectedAuth = 'Basic ' + Buffer.from(credentials.username + ':' + credentials.password).toString('base64')
const tracks = [
  { index: 2, trackNumber: 11, revision: 'fixture-revision-1', language: 'jpn', codec: 'ass', name: 'Japanese' },
  { index: 5, trackNumber: 42, revision: 'fixture-revision-1', language: 'eng', codec: 'subrip', name: 'English' },
]
const diagnostics = { durationMs: 12.5, requests: 3, bytes: 4096, cacheHit: false }
const srt = '1\n00:00:01,000 --> 00:00:02,000\nFixture subtitle\n'
let server
let api
let token
let exchanges

beforeAll(async () => {
  const app = createApp({ webdavSessionSecret: secret, requirePersistentWebdavSecret: true })
  server = http.createServer((request, response) => {
    exchanges.push({ request, response })
    app(request, response)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  api = 'http://127.0.0.1:' + server.address().port
  token = createWebdavSessions({ secret }).issue(credentials)
})

beforeEach(() => {
  exchanges = []
  vi.resetAllMocks()
  listMkvSubtitleTracks.mockImplementation(async (_url, _auth, options) => {
    options?.onDiagnostics?.(diagnostics)
    return tracks
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  server?.closeAllConnections()
  if (server) await new Promise(resolve => server.close(resolve))
})

function routeUrl(action = 'subtitle-tracks', path = '/dav/Episode 01.mkv', session = token) {
  const query = new URLSearchParams({ path })
  if (session !== undefined) query.set('token', session)
  return api + '/api/webdav/' + action + '?' + query
}

function expectNoExtraction() {
  expect(extractMkvSubtitleSrt).not.toHaveBeenCalled()
  expect(probeSubtitles).not.toHaveBeenCalled()
  expect(extractSubtitleSrt).not.toHaveBeenCalled()
}

function expectSafeTimings(header, required = false) {
  if (!header) {
    expect(required).toBe(false)
    return
  }
  const names = []
  for (const metric of header.split(/,\s*/)) {
    const duration = /^mkv_metadata;dur=(\d+(?:\.\d+)?)$/.exec(metric)
    const count = /^mkv_(requests|bytes);desc="(\d+(?:\.\d+)?)"$/.exec(metric)
    expect(duration || count, 'only allowlisted numeric Server-Timing metrics: ' + metric).toBeTruthy()
    const value = Number(duration ? duration[1] : count[2])
    expect(Number.isFinite(value)).toBe(true)
    expect(value).toBeGreaterThanOrEqual(0)
    names.push(metric.split(';')[0])
  }
  if (required) expect(names.sort()).toEqual(['mkv_bytes', 'mkv_metadata', 'mkv_requests'])
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

describe('metadata-only subtitle track route', () => {
  it.each(['mkv', 'webm'])('lists %s metadata with original non-contiguous indices and no extraction', async extension => {
    const path = '/dav/Episode 01.' + extension.toUpperCase()
    const response = await fetch(routeUrl('subtitle-tracks', path))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ tracks })
    expect(listMkvSubtitleTracks).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:1/dav/Episode%2001.' + extension.toUpperCase(),
      expectedAuth,
      expect.objectContaining({ signal: expect.any(AbortSignal), onDiagnostics: expect.any(Function) }),
    )
    expectSafeTimings(response.headers.get('server-timing'), true)
    expectNoExtraction()
  })

  it('releases metadata request listeners after a normal response without aborting the subscriber', async () => {
    const response = await fetch(routeUrl())
    expect(response.status).toBe(200)
    await response.json()
    await new Promise(resolve => setImmediate(resolve))
    const { signal } = listMkvSubtitleTracks.mock.calls[0][2]
    expect(signal.aborted).toBe(false)
    expect(exchanges.at(-1).response.listenerCount('close')).toBe(0)
    expect(exchanges.at(-1).request.listenerCount('aborted')).toBe(0)
    expectNoExtraction()
  })

  it('returns an empty metadata track list without probing or extracting', async () => {
    listMkvSubtitleTracks.mockResolvedValueOnce([])
    const response = await fetch(routeUrl())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ tracks: [] })
    expectNoExtraction()
  })

  it.each([undefined, 'invalid-session'])('rejects missing/invalid session %s before any media operation', async session => {
    const url = new URL(routeUrl())
    url.searchParams.delete('token')
    if (session !== undefined) url.searchParams.set('token', session)
    const response = await fetch(url)
    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toHaveProperty('code', 'WEBDAV_SESSION_EXPIRED')
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expectNoExtraction()
  })

  it('rejects a missing path before any media operation', async () => {
    const response = await fetch(routeUrl('subtitle-tracks', ''))
    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expectNoExtraction()
  })

  it('propagates a safe Range-not-supported error without falling back to ffmpeg', async () => {
    const error = Object.assign(new Error('MKV metadata requires HTTP Range support'), {
      code: 'MKV_METADATA_RANGE_UNSUPPORTED', status: 502,
    })
    listMkvSubtitleTracks.mockRejectedValueOnce(error)
    const response = await fetch(routeUrl())
    expect(response.status).toBe(502)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ code: error.code, message: error.message })
    expectNoExtraction()
  })

  it('normalizes a metadata timeout without leaking transport details or probing ffmpeg', async () => {
    const sensitive = 'http://fixture-user:fixture-password@127.0.0.1:1/dav/private.mkv?token=private-token'
    listMkvSubtitleTracks.mockRejectedValueOnce(Object.assign(new Error(sensitive), { name: 'TimeoutError' }))
    const response = await fetch(routeUrl())
    expect(response.status).toBe(504)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(body.code).toBe('WEBDAV_UPSTREAM_TIMEOUT')
    expect(body.message).toContain('TIMEOUT')
    expect(JSON.stringify(body)).not.toMatch(/fixture-user|fixture-password|private-token|private\.mkv/)
    expectNoExtraction()
  })

  it('whitelists diagnostic values instead of serializing URLs, headers or arbitrary keys', async () => {
    listMkvSubtitleTracks.mockImplementationOnce(async (_url, _auth, { onDiagnostics }) => {
      onDiagnostics({ ...diagnostics, cacheHit: true, url: credentials.url, authHeader: expectedAuth, token, password: credentials.password })
      return tracks
    })
    const response = await fetch(routeUrl())
    expect(response.status).toBe(200)
    const header = response.headers.get('server-timing')
    expectSafeTimings(header, true)
    expect(header).toContain('mkv_metadata;dur=12.5')
    expect(header).toContain('mkv_requests;desc="3"')
    expect(header).toContain('mkv_bytes;desc="4096"')
    expect(header).not.toMatch(/fixture-user|fixture-password|Basic|127\.0\.0\.1|cacheHit|password|token/)
    await response.json()
    expectNoExtraction()
  })

  it.each([
    { durationMs: NaN, requests: Infinity, bytes: -1 },
    { durationMs: '12;desc="fixture-password"', requests: {}, bytes: '4096' },
  ])('never emits non-finite, negative or non-number diagnostic content (%j)', async values => {
    listMkvSubtitleTracks.mockImplementationOnce(async (_url, _auth, { onDiagnostics }) => {
      onDiagnostics({ ...values, cacheHit: false })
      return tracks
    })
    const response = await fetch(routeUrl())
    expect(response.status).toBe(200)
    expect(response.headers.get('server-timing')).toBeNull()
    expect(await response.json()).toEqual({ tracks })
    expectNoExtraction()
  })

  it('cancels the metadata subscriber when the HTTP client disconnects, without fallback', async () => {
    const started = deferred()
    const cancelled = deferred()
    let subscriberSignal
    listMkvSubtitleTracks.mockImplementationOnce((_url, _auth, { signal }) => {
      subscriberSignal = signal
      started.resolve()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('Subscriber cancelled'), { name: 'AbortError' }))
          cancelled.resolve()
        }, { once: true })
      })
    })
    const request = http.get(routeUrl())
    request.on('error', () => {}) // Deliberate socket cancellation produces ECONNRESET.
    try {
      await started.promise
      expect(subscriberSignal.aborted).toBe(false)
      request.destroy()
      await cancelled.promise
      await new Promise(resolve => setImmediate(resolve))
      expect(exchanges.at(-1).response.headersSent).toBe(false)
      expect(exchanges.at(-1).response.writableEnded).toBe(false)
      expect(exchanges.at(-1).response.listenerCount('close')).toBe(0)
      expect(subscriberSignal.aborted).toBe(true)
      expect(listMkvSubtitleTracks).toHaveBeenCalledTimes(1)
      expectNoExtraction()
    } finally {
      request.destroy()
    }
  })

  it('keeps the existing non-MKV subtitle probe path', async () => {
    probeSubtitles.mockResolvedValueOnce(tracks)
    const response = await fetch(routeUrl('subtitle-tracks', '/dav/Episode 01.mp4'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ tracks })
    expect(probeSubtitles).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      url: 'http://127.0.0.1:1/dav/Episode%2001.mp4', authHeader: expectedAuth, signal: expect.any(AbortSignal),
    }))
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(extractMkvSubtitleSrt).not.toHaveBeenCalled()
    expect(extractSubtitleSrt).not.toHaveBeenCalled()
  })
})

describe('subtitle body extraction remains separate', () => {
  it('does not start body fallback or send a response after subscriber disconnect', async () => {
    const started = deferred()
    const cancelled = deferred()
    let subscriberSignal
    extractMkvSubtitleSrt.mockImplementationOnce((_url, _auth, _track, { signal }) => {
      subscriberSignal = signal
      started.resolve()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          // No cancellation name/code: the route must also check its signal.
          reject(new Error('Fixture transport stopped'))
          cancelled.resolve()
        }, { once: true })
      })
    })
    const request = http.get(routeUrl('subtitle') + '&track=5')
    request.on('error', () => {})
    try {
      await started.promise
      expect(subscriberSignal.aborted).toBe(false)
      request.destroy()
      await cancelled.promise
      await new Promise(resolve => setImmediate(resolve))
      expect(subscriberSignal.aborted).toBe(true)
      expect(exchanges.at(-1).response.headersSent).toBe(false)
      expect(exchanges.at(-1).response.writableEnded).toBe(false)
      expect(exchanges.at(-1).response.listenerCount('close')).toBe(0)
      expect(extractMkvSubtitleSrt).toHaveBeenCalledTimes(1)
      expect(extractSubtitleSrt).not.toHaveBeenCalled()
      expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
      expect(probeSubtitles).not.toHaveBeenCalled()
    } finally {
      request.destroy()
    }
  })

  it.each(['r'.repeat(128), 'fixture_revision.2:source-1'])('accepts and forwards allowed source revisions (%s)', async revision => {
    extractMkvSubtitleSrt.mockResolvedValueOnce(srt)
    const response = await fetch(routeUrl('subtitle') + '&track=5&revision=' + encodeURIComponent(revision))
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(srt)
    expect(extractMkvSubtitleSrt.mock.calls[0][3]).toEqual(expect.objectContaining({ expectedRevision: revision }))
    expect(extractSubtitleSrt).not.toHaveBeenCalled()
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(probeSubtitles).not.toHaveBeenCalled()
  })

  it('forwards optional stable track mapping without renumbering', async () => {
    extractMkvSubtitleSrt.mockResolvedValueOnce(srt)
    const response = await fetch(routeUrl('subtitle') + '&track=5&trackNumber=42&revision=fixture-revision-1')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(srt)
    expect(extractMkvSubtitleSrt).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:1/dav/Episode%2001.mkv', expectedAuth, 5,
      expect.objectContaining({
        signal: expect.any(AbortSignal), onDiagnostics: expect.any(Function),
        trackNumber: 42, expectedRevision: 'fixture-revision-1',
      }),
    )
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(probeSubtitles).not.toHaveBeenCalled()
    expect(extractSubtitleSrt).not.toHaveBeenCalled()
  })

  it.each([
    'trackNumber=0', 'trackNumber=-1', 'trackNumber=1.5', 'trackNumber=invalid',
    'trackNumber=9007199254740992', 'trackNumber=11&trackNumber=42',
    'revision=' + 'x'.repeat(129), 'revision=', 'revision=fixture%2Frevision',
    'revision=fixture%20revision', 'revision=one&revision=two',
  ])(
    'rejects an invalid optional mapping before extraction (%s)', async query => {
      const response = await fetch(routeUrl('subtitle') + '&track=5&' + query)
      expect(response.status).toBe(400)
      expect(response.headers.get('cache-control')).toBe('no-store')
      await response.json()
      expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
      expectNoExtraction()
    },
  )

  it.each([
    ['MKV_SOURCE_CHANGED', 409], ['MKV_SUBTITLE_UNSUPPORTED', 422],
    ['MKV_METADATA_PARSE_FAILED', 502], ['MKV_METADATA_RANGE_UNSUPPORTED', 502],
    ['MKV_METADATA_FETCH_FAILED', 502], ['MKV_METADATA_REDIRECT_REJECTED', 502],
    ['MKV_METADATA_SOURCE_CHANGED', 502], ['MKV_METADATA_BUDGET_EXCEEDED', 413],
    ['MKV_METADATA_TIMEOUT', 504], ['MKV_METADATA_ABORTED', 499],
  ])('does not retry %s body errors through ffmpeg', async (code, status) => {
    extractMkvSubtitleSrt.mockRejectedValueOnce(Object.assign(new Error('Safe fixture error'), { code, status }))
    const response = await fetch(routeUrl('subtitle') + '&track=5')
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ code, message: 'Safe fixture error' })
    expect(extractSubtitleSrt).not.toHaveBeenCalled()
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(probeSubtitles).not.toHaveBeenCalled()
  })

  it.each(['AbortError', 'TimeoutError'])('does not retry %s body cancellation through ffmpeg', async name => {
    extractMkvSubtitleSrt.mockRejectedValueOnce(Object.assign(new Error('Private transport detail'), { name }))
    const response = await fetch(routeUrl('subtitle') + '&track=5')
    expect(response.status).toBe(504)
    expect(await response.json()).toHaveProperty('code', 'WEBDAV_UPSTREAM_TIMEOUT')
    expect(extractSubtitleSrt).not.toHaveBeenCalled()
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(probeSubtitles).not.toHaveBeenCalled()
  })

  it('extracts the explicitly selected original index, without running metadata enumeration', async () => {
    extractMkvSubtitleSrt.mockImplementationOnce(async (_url, _auth, _track, options) => {
      options.onDiagnostics(diagnostics)
      return srt
    })
    const response = await fetch(routeUrl('subtitle') + '&track=5')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(srt)
    expectSafeTimings(response.headers.get('server-timing'), true)
    expect(extractMkvSubtitleSrt).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:1/dav/Episode%2001.mkv', expectedAuth, 5,
      expect.objectContaining({ signal: expect.any(AbortSignal), onDiagnostics: expect.any(Function) }),
    )
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(probeSubtitles).not.toHaveBeenCalled()
    expect(extractSubtitleSrt).not.toHaveBeenCalled()
  })

  it('retains the body-only ffmpeg fallback for an ordinary extraction failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    extractMkvSubtitleSrt.mockRejectedValueOnce(new Error('Fixture extraction failed'))
    extractSubtitleSrt.mockResolvedValueOnce(srt)
    const response = await fetch(routeUrl('subtitle') + '&track=5')
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe(srt)
    expect(extractSubtitleSrt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      url: 'http://127.0.0.1:1/dav/Episode%2001.mkv', authHeader: expectedAuth, track: 5,
    }))
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(probeSubtitles).not.toHaveBeenCalled()
  })

  it('does not retry a missing body track through ffmpeg', async () => {
    extractMkvSubtitleSrt.mockRejectedValueOnce(Object.assign(new Error('Subtitle track not found'), { code: 'MKV_TRACK_NOT_FOUND', status: 404 }))
    const response = await fetch(routeUrl('subtitle') + '&track=5')
    expect(response.status).toBe(404)
    expect(await response.json()).toHaveProperty('code', 'MKV_TRACK_NOT_FOUND')
    expect(extractSubtitleSrt).not.toHaveBeenCalled()
    expect(listMkvSubtitleTracks).not.toHaveBeenCalled()
    expect(probeSubtitles).not.toHaveBeenCalled()
  })
})

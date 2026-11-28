import { describe, it, expect, vi } from 'vitest'
import { probeMkvSubtitleMetadata } from './mkv-metadata.mjs'

const URL = 'https://media.example.test/movie.mkv'
const AUTH = 'Basic dGVzdDpzZWNyZXQ='
const ID = { EBML: '1a45dfa3', SEGMENT: '18538067', TRACKS: '1654ae6b', HEAD: '114d9b74', CLUSTER: '1f43b675', ATTACHMENTS: '1941a469', CUES: '1c53bb6b' }
const bytes = hex => Buffer.from(hex, 'hex')
const join = (...parts) => Buffer.concat(parts.flat())
function size(value, width) {
  const n = BigInt(value)
  if (!width) { width = 1; while (n >= (1n << BigInt(7 * width)) - 1n) width += 1 }
  let encoded = n | (1n << BigInt(7 * width))
  const result = Buffer.alloc(width)
  for (let i = width - 1; i >= 0; i -= 1) { result[i] = Number(encoded & 255n); encoded >>= 8n }
  return result
}
function integer(value, width = 1) {
  let n = BigInt(value)
  while (n >= 1n << BigInt(8 * width)) width += 1
  const result = Buffer.alloc(width)
  for (let i = width - 1; i >= 0; i -= 1) { result[i] = Number(n & 255n); n >>= 8n }
  return result
}
const el = (id, body = Buffer.alloc(0)) => join(bytes(id), size(body.length), body)
const str = (id, value) => el(id, Buffer.from(value))
const u = (id, value) => el(id, integer(value))
function track(number, type = 17, codec = 'S_TEXT/UTF8', extra = []) {
  return el('ae', join(u('d7', number), u('83', type), str('86', codec), extra))
}
function file(body, { unknown = false, ebml = el(ID.EBML, str('4282', 'matroska')) } = {}) {
  return join(ebml, bytes(ID.SEGMENT), unknown ? bytes('01ffffffffffffff') : size(body.length), body)
}
function seek(id, offset) {
  return el('4dbb', join(el('53ab', bytes(id)), el('53ac', integer(offset, 4))))
}
function farFile({ chained = false, unknown = false, subtitles = [track(9)], middleId = 'ec' } = {}) {
  const tracks = el(ID.TRACKS, join(subtitles))
  const trackOffset = 900000
  const headOffset = 400000
  const first = el(ID.HEAD, seek(chained ? ID.HEAD : ID.TRACKS, chained ? headOffset : trackOffset))
  const parts = [first]
  if (chained) {
    // Place a deliberately malformed metadata filler between indexed SeekHeads.
    parts.push(Buffer.alloc(headOffset - first.length))
    const second = el(ID.HEAD, seek(ID.TRACKS, trackOffset))
    parts.push(second, Buffer.alloc(trackOffset - headOffset - second.length))
  } else {
    const remaining = trackOffset - first.length
    // Top-level payload is deliberately huge; indexes must jump over it.
    const payload = Buffer.alloc(remaining - bytes(middleId).length - 3)
    parts.push(join(bytes(middleId), size(payload.length, 3), payload))
  }
  parts.push(tracks, el(ID.CLUSTER, Buffer.alloc(64)))
  const data = file(join(parts), { unknown })
  const segmentBody = data.length - parts.reduce((total, part) => total + part.length, 0)
  return { data, trackStart: segmentBody + trackOffset, trackEnd: segmentBody + trackOffset + tracks.length }
}
function rangeServer(data, headers = { ETag: '"revision-1"' }) {
  const calls = []
  let bodyBytes = 0
  const fetch = vi.fn(async (url, init = {}) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers?.Range || '')
    if (!match) throw new Error('Expected an explicit bounded range')
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), data.length - 1)
    calls.push({ url, init, start, end })
    const body = data.subarray(start, end + 1)
    bodyBytes += body.length
    return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + data.length, 'Content-Length': String(body.length), ...headers } })
  })
  return { fetch, calls, get bodyBytes() { return bodyBytes } }
}
const probe = (server, options = {}) => probeMkvSubtitleMetadata(URL, AUTH, { fetch: server.fetch, ...options })
const parseError = { code: 'MKV_METADATA_PARSE_FAILED', status: 502 }
const budgetError = { code: 'MKV_METADATA_BUDGET_EXCEEDED', status: 413 }

// Network responses can intentionally violate the Range contract independently of fixtures.
function responseBody(chunks, { end = true, cancel = () => {} } = {}) {
  let at = 0
  return new ReadableStream({
    pull(controller) {
      if (at < chunks.length) controller.enqueue(chunks[at++])
      else if (end) controller.close()
    },
    cancel,
  }, { highWaterMark: 0 })
}
function rangeResponse(body, { total = 16, end = total - 1, headers = {} } = {}) {
  return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-' + end + '/' + total, ...headers } })
}

describe('probeMkvSubtitleMetadata metadata and index semantics', () => {
  it('returns an empty subtitle list for valid audio/video Tracks, using one cached header read', async () => {
    const data = file(el(ID.TRACKS, join(track(1, 1, 'V_MPEG4/ISO/AVC'), track(3, 2, 'A_AAC'))))
    const server = rangeServer(data)
    const result = await probe(server)
    expect(result.tracks).toEqual([])
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/)
    expect(result.revision).not.toContain('revision-1')
    expect(result.revision).not.toContain(AUTH)
    expect(server.calls).toHaveLength(1)
    expect(server.calls[0].init).toMatchObject({ redirect: 'manual', headers: { Authorization: AUTH, Range: 'bytes=0-262143' } })
    expect(result.stats).toMatchObject({ requests: 1, bytes: data.length })
    expect(result.stats.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('preserves subtitle ordinals including unsupported bitmap tracks and noncontinuous TrackNumbers', async () => {
    const data = file(el(ID.TRACKS, join(
      track(1, 1, 'V_AV1'), track(81, 17, 'S_HDMV/PGS'),
      track(7, 17, 'S_TEXT/ASS', [str('22b59c', 'eng'), str('22b59d', 'zh-Hans'), str('536e', '简体中文')]),
      track(99, 2, 'A_OPUS'), track(3), track(512, 17, 'S_TEXT/SSA'), track(44, 17, 'S_TEXT/WEBVTT'),
    )))
    const result = await probe(rangeServer(data))
    expect(result.tracks).toEqual([
      { index: 0, trackNumber: 81, language: 'und', codec: 'S_HDMV/PGS', name: '', supported: false },
      { index: 1, trackNumber: 7, language: 'zh-Hans', codec: 'ass', name: '简体中文', supported: true },
      { index: 2, trackNumber: 3, language: 'und', codec: 'srt', name: '', supported: true },
      { index: 3, trackNumber: 512, language: 'und', codec: 'ssa', name: '', supported: true },
      { index: 4, trackNumber: 44, language: 'und', codec: 'vtt', name: '', supported: true },
    ])
  })

  it.each([false, true])('jumps directly to far Tracks via SeekHead (chained=%s)', async chained => {
    const fixture = farFile({ chained })
    const server = rangeServer(fixture.data)
    const result = await probe(server)
    expect(result.tracks[0]).toMatchObject({ index: 0, trackNumber: 9 })
    expect(server.calls.some(call => call.start === fixture.trackStart)).toBe(true)
    expect(server.calls.every((call, index) => index === 0 || call.start >= 400000)).toBe(true)
    expect(result.stats.requests).toBeLessThanOrEqual(chained ? 5 : 3)
    expect(result.stats.bytes).toBe(server.bodyBytes)
    expect(result.stats.bytes).toBeLessThan(263000)
  })

  it('accepts unknown-sized Segment, but not unknown-sized child metadata', async () => {
    expect((await probe(rangeServer(farFile({ unknown: true }).data))).tracks).toHaveLength(1)
    await expect(probe(rangeServer(file(join(bytes(ID.TRACKS), bytes('ff')))))).rejects.toMatchObject(parseError)
  })

  it.each([ID.CLUSTER, ID.ATTACHMENTS, ID.CUES, 'ec'])('skips sized top-level %s payloads without scanning them when no SeekHead exists', async id => {
    const payload = Buffer.alloc(700000, 0xff)
    const data = file(join(el(id, payload), el(ID.TRACKS, track(12))))
    const server = rangeServer(data)
    expect((await probe(server)).tracks[0].trackNumber).toBe(12)
    expect(server.calls).toHaveLength(3)
    expect(server.calls[1].start).toBeGreaterThan(700000)
    expect(server.bodyBytes).toBeLessThan(263000)
  })

  it('does not inspect Cluster payload after an early Tracks element', async () => {
    const data = file(join(el(ID.TRACKS, track(12)), el(ID.CLUSTER, Buffer.alloc(1000000, 0xff))))
    const server = rangeServer(data)
    const result = await probe(server)
    expect(result.tracks).toHaveLength(1)
    expect(server.calls).toHaveLength(1)
    expect(result.stats.bytes).toBe(256 * 1024)
  })

  it('uses a Last-Modified plus size and fingerprint revision, or null without usable validators', async () => {
    const data = file(el(ID.TRACKS, track(1)))
    const options = { 'Last-Modified': 'Wed, 25 Nov 2026 18:00:00 GMT' }
    const first = await probe(rangeServer(data, options))
    expect(first.revision).toMatch(/^[a-f0-9]{64}$/)
    expect(first.revision).not.toContain(options['Last-Modified'])
    expect((await probe(rangeServer(data, options))).revision).toBe(first.revision)
    expect((await probe(rangeServer(data, { ETag: '"other-revision"' }))).revision).not.toBe(first.revision)
    expect((await probe(rangeServer(data, { ETag: 'W/"weak"' }))).revision).toBeNull()
    expect((await probe(rangeServer(data, {}))).revision).toBeNull()
    expect((await probe(rangeServer(data, { 'Last-Modified': 'invalid' }))).revision).toBeNull()
    const changed = file(el(ID.TRACKS, track(2)))
    expect((await probe(rangeServer(changed, options))).revision).not.toBe(first.revision)
  })
})

describe('probeMkvSubtitleMetadata bounds and malformed input', () => {
  it.each([
    ['zero VINT', bytes('00')],
    ['reserved all-zero ID data', file(el(ID.TRACKS, bytes('8080')))],
    ['reserved all-one ID data', file(el(ID.TRACKS, bytes('ff80')))],
    ['truncated ID', bytes('1a45')],
    ['truncated size VINT', join(bytes(ID.EBML), bytes('01'))],
    ['unsafe size VINT', join(bytes(ID.EBML), bytes('01fffffffffffffe'))],
    ['oversized EBML ID', bytes('080000000080')],
    ['wrong DocType', file(el(ID.TRACKS), { ebml: el(ID.EBML, str('4282', 'not-matroska')) })],
    ['truncated declared Segment', join(el(ID.EBML, str('4282', 'matroska')), bytes(ID.SEGMENT), size(4096), Buffer.alloc(1))],
    ['truncated TrackEntry', file(el(ID.TRACKS, join(bytes('ae'), size(20), Buffer.alloc(1))))],
    ['unknown-sized Cluster', file(join(bytes(ID.CLUSTER), bytes('ff')))],
    ['duplicate TrackNumber across video and subtitle', file(el(ID.TRACKS, join(track(7, 1, 'V_AV1'), track(7))))],
    ['duplicate field', file(el(ID.TRACKS, track(2, 17, 'S_TEXT/ASS', u('d7', 3))))],
    ['missing CodecID', file(el(ID.TRACKS, el('ae', join(u('d7', 1), u('83', 17)))))],
    ['unsafe TrackNumber', file(el(ID.TRACKS, el('ae', join(el('d7', integer(9007199254740992n)), u('83', 17), str('86', 'S_TEXT/UTF8')))))],
    ['malformed UTF8', file(el(ID.TRACKS, track(1, 17, 'S_TEXT/ASS', el('536e', bytes('c328')))))],
    ['control text', file(el(ID.TRACKS, track(1, 17, 'S_TEXT/ASS', str('536e', 'secret\nname'))))],
  ])('rejects %s safely', async (_, data) => {
    const error = await probe(rangeServer(data)).catch(value => value)
    expect(error).toMatchObject(parseError)
    expect(error.message).not.toContain(URL)
    expect(error.message).not.toContain(AUTH)
  })

  it('rejects an indexed target with the wrong element type', async () => {
    const first = el(ID.HEAD, seek(ID.TRACKS, 64))
    const data = file(join(first, Buffer.alloc(64 - first.length), el('ec', Buffer.alloc(16))))
    await expect(probe(rangeServer(data))).rejects.toMatchObject(parseError)
  })

  it('handles cyclic SeekHead references with finite requests and a safe failure', async () => {
    const head = el(ID.HEAD, seek(ID.HEAD, 0))
    await expect(probe(rangeServer(file(head)))).rejects.toMatchObject(parseError)
  })

  it('enforces byte and request budgets before additional remote metadata reads', async () => {
    const fixture = farFile()
    const bytesServer = rangeServer(fixture.data)
    await expect(probe(bytesServer, { maxBytes: 256 * 1024 })).rejects.toMatchObject(budgetError)
    expect(bytesServer.calls).toHaveLength(1)
    const requestServer = rangeServer(fixture.data)
    await expect(probe(requestServer, { maxRequests: 1 })).rejects.toMatchObject(budgetError)
    expect(requestServer.calls).toHaveLength(1)
  })

  it('rejects an oversized Tracks body before requesting or allocating it', async () => {
    const oversized = join(bytes(ID.TRACKS), size(3 * 1024 * 1024), Buffer.alloc(3 * 1024 * 1024))
    const server = rangeServer(file(oversized))
    await expect(probe(server)).rejects.toMatchObject(budgetError)
    expect(server.calls).toHaveLength(1)
  })

  it.each([
    ['wrong range start', { 'Content-Range': 'bytes 1-15/16' }],
    ['wildcard total', { 'Content-Range': 'bytes 0-15/*' }],
    ['unsafe total', { 'Content-Range': 'bytes 0-15/9007199254740992' }],
    ['invalid total', { 'Content-Range': 'bytes 0-16/16' }],
    ['mismatched length', { 'Content-Length': '5' }],
    ['compressed bytes', { 'Content-Encoding': 'gzip' }],
  ])('cancels rejected %s before reading its body', async (_, headers) => {
    const cancel = vi.fn()
    const body = responseBody([], { end: false, cancel })
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { fetch: async () => rangeResponse(body, { headers }) })).rejects.toMatchObject(parseError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('cancels a Range-ignored oversized 200 without pulling its body', async () => {
    const cancel = vi.fn()
    const pull = vi.fn()
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 })
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { fetch: async () => new Response(body, { status: 200, headers: { 'Content-Length': '9999999999' } }) })).rejects.toMatchObject({ code: 'MKV_METADATA_RANGE_UNSUPPORTED', status: 502 })
    expect(cancel).toHaveBeenCalledOnce()
    expect(pull).not.toHaveBeenCalled()
    expect(body.locked).toBe(false)
  })

  it.each([15, 17])('rejects a body with %s bytes when Content-Range promises 16 and releases its reader', async length => {
    const cancel = vi.fn()
    const body = responseBody([Buffer.alloc(length)], { cancel })
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { fetch: async () => rangeResponse(body) })).rejects.toMatchObject(parseError)
    expect(body.locked).toBe(false)
    if (length > 16) expect(cancel).toHaveBeenCalledOnce()
  })

  it('rejects changed validators between ranges before consuming the changed body', async () => {
    const server = rangeServer(farFile().data)
    const fetch = async (...args) => {
      const response = await server.fetch(...args)
      if (server.calls.length > 1) response.headers.set('etag', '"revision-2"')
      return response
    }
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { fetch })).rejects.toMatchObject({ code: 'MKV_METADATA_SOURCE_CHANGED', status: 502 })
    expect(server.calls).toHaveLength(2)
  })
})

describe('probeMkvSubtitleMetadata cancellation and redirect security', () => {
  it('times out a stalled header fetch that ignores AbortSignal', async () => {
    let signal
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { timeoutMs: 20, fetch: async (_, init) => { signal = init.signal; return new Promise(() => {}) } })).rejects.toMatchObject({ code: 'MKV_METADATA_TIMEOUT', status: 504 })
    expect(signal.aborted).toBe(true)
  })

  it('cancels headers arriving after a synchronous deadline overrun before reading the body', async () => {
    const cancel = vi.fn()
    const body = responseBody([], { end: false, cancel })
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { timeoutMs: 1, fetch: () => {
      const began = Date.now()
      while (Date.now() - began < 5) { /* emulate synchronous work delaying timer dispatch */ }
      return rangeResponse(body)
    } })).rejects.toMatchObject({ code: 'MKV_METADATA_TIMEOUT', status: 504 })
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('times out a stalled body, cancels and releases it', async () => {
    const cancel = vi.fn()
    const body = responseBody([Buffer.alloc(4)], { end: false, cancel })
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { timeoutMs: 20, fetch: async () => rangeResponse(body) })).rejects.toMatchObject({ code: 'MKV_METADATA_TIMEOUT', status: 504 })
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('cancels during a stalled body with fixed errors rather than caller-provided reasons', async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    const body = responseBody([], { end: false, cancel })
    const request = probeMkvSubtitleMetadata(URL, AUTH, { signal: controller.signal, fetch: async () => rangeResponse(body) })
    setTimeout(() => controller.abort(new Error(URL + AUTH)), 10)
    const error = await request.catch(value => value)
    expect(error).toMatchObject({ code: 'MKV_METADATA_ABORTED', status: 499 })
    expect(error.message).not.toContain(URL)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('does not fetch for an already-aborted request', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetch = vi.fn()
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { signal: controller.signal, fetch })).rejects.toMatchObject({ code: 'MKV_METADATA_ABORTED' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('cancels a late response from an adapter that ignores timeout cancellation', async () => {
    let finish
    const cancel = vi.fn()
    const body = responseBody([], { end: false, cancel })
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { timeoutMs: 10, fetch: () => new Promise(resolve => { finish = resolve }) })).rejects.toMatchObject({ status: 504 })
    finish(rangeResponse(body))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })

  it('preserves credentials on same-origin redirects with manual mode and counts them', async () => {
    const server = rangeServer(file(el(ID.TRACKS, track(1))))
    const calls = []
    const fetch = async (url, init) => {
      calls.push({ url, init })
      if (url === URL) return new Response(null, { status: 302, headers: { Location: '/redirected.mkv' } })
      return server.fetch(url, init)
    }
    const result = await probeMkvSubtitleMetadata(URL, AUTH, { fetch })
    expect(result.stats.requests).toBe(2)
    expect(calls[1].url).toBe('https://media.example.test/redirected.mkv')
    expect(calls.every(call => call.init.redirect === 'manual' && call.init.headers.Authorization === AUTH)).toBe(true)
  })

  it.each(['ftp://media.example.test/file', 'http://media.example.test/plain', 'https://user:pass@media.example.test/collect'])('rejects unsafe redirect %s without sending credentials there', async location => {
    const cancel = vi.fn()
    const body = responseBody([], { end: false, cancel })
    const fetch = vi.fn(async () => new Response(body, { status: 302, headers: { Location: location } }))
    const error = await probeMkvSubtitleMetadata(URL, AUTH, { fetch }).catch(value => value)
    expect(error).toMatchObject({ code: 'MKV_METADATA_REDIRECT_REJECTED', status: 502 })
    expect(fetch).toHaveBeenCalledOnce()
    expect(error.message).not.toContain(location)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('follows CDN redirects without forwarding or restoring Basic authentication', async () => {
    const server = rangeServer(file(el(ID.TRACKS, track(1))))
    const calls = []
    const fetch = async (url, init) => {
      calls.push({ url, init })
      if (url === URL) return new Response(null, { status: 302, headers: { Location: 'https://cdn.example.test/signed.mkv' } })
      if (url.includes('cdn.example.test')) return new Response(null, { status: 307, headers: { Location: 'https://media.example.test/returned.mkv' } })
      return server.fetch(url, init)
    }
    const result = await probeMkvSubtitleMetadata(URL, AUTH, { fetch })
    expect(result.stats.requests).toBe(3)
    expect(calls[0].init.headers.Authorization).toBe(AUTH)
    expect(calls.slice(1).every(call => !('Authorization' in call.init.headers))).toBe(true)
    expect(calls.every(call => call.init.headers.Range === 'bytes=0-262143')).toBe(true)
  })

  it('bounds same-origin redirect loops', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { Location: '/again' } }))
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { fetch })).rejects.toMatchObject({ code: 'MKV_METADATA_REDIRECT_REJECTED' })
    expect(fetch).toHaveBeenCalledTimes(6)
  })

  it.each([undefined, 'MKV_METADATA_PARSE_FAILED'])('sanitizes transport errors even with spoofed internal code %s', async code => {
    await expect(probeMkvSubtitleMetadata(URL, AUTH, { fetch: async () => { throw Object.assign(new Error(URL + AUTH), { code }) } })).rejects.toMatchObject({ code: 'MKV_METADATA_FETCH_FAILED', message: 'MKV 字幕元数据请求失败', status: 502 })
  })
})

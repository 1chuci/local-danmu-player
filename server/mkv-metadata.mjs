import { createHash } from 'node:crypto'

const IDS = {
  EBML: 0x1a45dfa3, SEGMENT: 0x18538067, SEEK_HEAD: 0x114d9b74,
  SEEK: 0x4dbb, SEEK_ID: 0x53ab, SEEK_POSITION: 0x53ac, TRACKS: 0x1654ae6b,
  TRACK: 0xae, NUMBER: 0xd7, TYPE: 0x83, CODEC: 0x86, NAME: 0x536e,
  LANGUAGE: 0x22b59c, LANGUAGE_IETF: 0x22b59d, DOC_TYPE: 0x4282,
  CLUSTER: 0x1f43b675, ATTACHMENTS: 0x1941a469, CUES: 0x1c53bb6b,
}
const TEXT_CODECS = new Map([
  ['S_TEXT/UTF8', 'srt'], ['S_TEXT/ASS', 'ass'], ['S_TEXT/SSA', 'ssa'], ['S_TEXT/WEBVTT', 'vtt'],
])
const ERRORS = {
  PARSE_FAILED: [502, 'MKV 字幕元数据无效或不可用'],
  RANGE_UNSUPPORTED: [502, '网盘不支持字幕元数据所需的 HTTP Range 请求'],
  FETCH_FAILED: [502, 'MKV 字幕元数据请求失败'],
  REDIRECT_REJECTED: [502, '不允许此字幕元数据请求重定向'],
  SOURCE_CHANGED: [502, '读取字幕元数据时源文件已变更'],
  BUDGET_EXCEEDED: [413, 'MKV 字幕元数据读取超出预算'],
  TIMEOUT: [504, 'MKV 字幕元数据请求超时'],
  ABORTED: [499, 'MKV 字幕元数据请求已取消'],
}
class MetadataError extends Error {
  constructor(kind) {
    const [status, message] = ERRORS[kind]
    super(message)
    this.code = 'MKV_METADATA_' + kind
    this.status = status
  }
}
function failure(kind) { return new MetadataError(kind) }
function invalid() { throw failure('PARSE_FAILED') }
function add(a, b) {
  const sum = a + b
  if (!Number.isSafeInteger(sum) || sum < 0) invalid()
  return sum
}
function vint(data, offset, id = false) {
  if (offset >= data.length || data[offset] === 0) invalid()
  const first = data[offset]
  let width = 1
  while (!(first & (0x80 >> (width - 1)))) width += 1
  if (width > (id ? 4 : 8) || offset + width > data.length) invalid()
  let value = BigInt(id ? first : first & (0xff >> width))
  for (let n = 1; n < width; n += 1) value = (value << 8n) | BigInt(data[offset + n])
  const marker = 1n << BigInt(width * 7)
  // Element IDs reserve VINT_DATA of all zeroes and all ones.
  if (id && (value - marker === 0n || value - marker === marker - 1n)) invalid()
  const unknown = !id && value === marker - 1n
  if (!unknown && value > BigInt(Number.MAX_SAFE_INTEGER)) invalid()
  return { value: unknown ? null : Number(value), width, unknown }
}
function uint(data) {
  if (data.length < 1 || data.length > 8) invalid()
  let value = 0n
  for (const byte of data) value = (value << 8n) | BigInt(byte)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) invalid()
  return Number(value)
}
function text(data, ascii = false) {
  let value
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/\0+$/, '') } catch { invalid() }
  if (/[\x00-\x1f\x7f]/.test(value) || (ascii && /[^\x20-\x7e]/.test(value))) invalid()
  return value
}
function cancelBody(response) {
  try { Promise.resolve(response.body?.cancel()).catch(() => {}) } catch { /* already closed */ }
}

/** Read track metadata only: no subtitle packets, attachments, Cues or full-file fallback. */
export async function probeMkvSubtitleMetadata(url, authHeader, options = {}) {
  const startedAt = Date.now()
  const stats = { requests: 0, bytes: 0, durationMs: 0 }
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024
  const maxRequests = options.maxRequests ?? 32
  const timeoutMs = options.timeoutMs ?? 15000
  if (![maxBytes, maxRequests, timeoutMs].every(value => Number.isSafeInteger(value) && value > 0)) invalid()
  const fetchImpl = options.fetch ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') invalid()
  let initialUrl
  try { initialUrl = new URL(url) } catch { throw failure('FETCH_FAILED') }
  if (!['http:', 'https:'].includes(initialUrl.protocol) || initialUrl.username || initialUrl.password) throw failure('FETCH_FAILED')
  if (authHeader && (typeof authHeader !== 'string' || !/^Basic [A-Za-z0-9+/]+=*$/.test(authHeader))) throw failure('FETCH_FAILED')

  const controller = new AbortController()
  let abortError
  let rejectAbort
  const aborted = new Promise((_, reject) => { rejectAbort = reject })
  // Also handle cancellation before the first network await without an unhandled rejection.
  aborted.catch(() => {})
  const stop = kind => {
    if (abortError) return
    abortError = failure(kind)
    controller.abort()
    rejectAbort(abortError)
  }
  const onAbort = () => stop('ABORTED')
  options.signal?.addEventListener('abort', onAbort, { once: true })
  if (options.signal?.aborted) onAbort()
  const timer = setTimeout(() => stop('TIMEOUT'), timeoutMs)
  const guard = promise => Promise.race([promise, aborted])
  const check = () => {
    if (!abortError && Date.now() - startedAt >= timeoutMs) stop('TIMEOUT')
    if (abortError) throw abortError
  }
  const cache = []
  let totalSize = null
  let validator = null
  let elements = 0
  const tick = () => { check(); if (++elements > 16384) throw failure('BUDGET_EXCEEDED') }

  function getValidator(headers) {
    const etag = headers.get('etag')
    if (etag && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag)) return { kind: 'etag', value: etag }
    const modified = headers.get('last-modified')
    if (modified && Number.isFinite(Date.parse(modified))) return { kind: 'mtime', value: new Date(modified).toUTCString() }
    return null
  }

  async function fetchRange(start, length) {
    check()
    if (stats.bytes + length > maxBytes) throw failure('BUDGET_EXCEEDED')
    let target = initialUrl
    let allowAuth = true
    let response
    for (let redirects = 0; ; redirects += 1) {
      check()
      if (stats.requests >= maxRequests) throw failure('BUDGET_EXCEEDED')
      stats.requests += 1
      const headers = { Range: 'bytes=' + start + '-' + add(start, length - 1), 'Accept-Encoding': 'identity' }
      if (authHeader && allowAuth) headers.Authorization = authHeader
      if (validator) headers['If-Range'] = validator.value
      const pending = Promise.resolve().then(() => fetchImpl(target.href, { method: 'GET', headers, redirect: 'manual', signal: controller.signal }))
      // A fetch adapter may ignore AbortSignal. Dispose a response that arrives after our deadline.
      pending.then(late => { if (abortError) cancelBody(late) }, () => {})
      response = await guard(pending)
      try { check() } catch (error) { cancelBody(response); throw error }
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const location = response.headers.get('location')
      cancelBody(response)
      if (redirects >= 5 || !location) throw failure('REDIRECT_REJECTED')
      let next
      try { next = new URL(location, target) } catch { throw failure('REDIRECT_REJECTED') }
      if (!['http:', 'https:'].includes(next.protocol) || next.username || next.password || (target.protocol === 'https:' && next.protocol !== 'https:')) throw failure('REDIRECT_REJECTED')
      // Match fetch semantics: a cross-origin CDN redirect never inherits Basic auth,
      // even if a later hop comes back to the initial origin.
      if (next.origin !== target.origin) allowAuth = false
      target = next
    }
    if (response.status !== 206) {
      cancelBody(response)
      throw failure(response.status === 200 ? 'RANGE_UNSUPPORTED' : 'FETCH_FAILED')
    }
    let reader
    try {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '')
      if (!match) invalid()
      const [from, end, total] = match.slice(1).map(Number)
      if (![from, end, total].every(Number.isSafeInteger) || total <= 0 || from !== start || end < from || end >= total || end !== Math.min(add(start, length - 1), total - 1)) invalid()
      if (totalSize !== null && totalSize !== total) throw failure('SOURCE_CHANGED')
      const currentValidator = getValidator(response.headers)
      if (totalSize === null) validator = currentValidator
      else if (validator && (!currentValidator || validator.kind !== currentValidator.kind || validator.value !== currentValidator.value)) throw failure('SOURCE_CHANGED')
      totalSize = total
      const expected = end - from + 1
      const declared = response.headers.get('content-length')
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) !== expected)) invalid()
      const encoding = response.headers.get('content-encoding')
      if (encoding && encoding.toLowerCase() !== 'identity') invalid()
      if (!response.body) invalid()
      reader = response.body.getReader()
      const data = new Uint8Array(expected)
      let received = 0
      for (;;) {
        const chunk = await guard(reader.read())
        check()
        if (chunk.done) break
        if (!(chunk.value instanceof Uint8Array)) invalid()
        stats.bytes += chunk.value.byteLength
        if (stats.bytes > maxBytes) throw failure('BUDGET_EXCEEDED')
        if (received + chunk.value.byteLength > expected) invalid()
        data.set(chunk.value, received)
        received += chunk.value.byteLength
      }
      if (received !== expected) invalid()
      cache.push({ start, end: start + received, data })
      return data
    } finally {
      if (reader) {
        try { Promise.resolve(reader.cancel()).catch(() => {}) } catch { /* already closed */ }
        try { reader.releaseLock() } catch { /* a nonstandard reader can reject release */ }
      } else cancelBody(response)
    }
  }

  async function read(start, length) {
    check()
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0 || (totalSize !== null && add(start, length) > totalSize)) invalid()
    if (length > maxBytes) throw failure('BUDGET_EXCEEDED')
    const result = new Uint8Array(length)
    let position = start
    while (position < start + length) {
      const cached = cache.find(entry => entry.start <= position && entry.end > position)
      if (cached) {
        const count = Math.min(cached.end - position, start + length - position)
        result.set(cached.data.subarray(position - cached.start, position - cached.start + count), position - start)
        position += count
      } else {
        const next = cache.reduce((end, entry) => entry.start > position ? Math.min(end, entry.start) : end, start + length)
        await fetchRange(position, next - position)
      }
    }
    return result
  }
  function localHeader(data, offset, limit) {
    tick()
    const id = vint(data, offset, true)
    const size = vint(data, offset + id.width)
    const body = add(offset, id.width + size.width)
    if (size.unknown) invalid()
    const end = add(body, size.value)
    if (body > limit || end > limit) invalid()
    return { id: id.value, body, end, size: size.value }
  }
  async function header(position, limit, allowUnknown = false) {
    tick()
    if (position >= limit) invalid()
    const data = await read(position, Math.min(12, limit - position))
    const id = vint(data, 0, true)
    const size = vint(data, id.width)
    const body = add(position, id.width + size.width)
    if (size.unknown && !allowUnknown) invalid()
    const end = size.unknown ? limit : add(body, size.value)
    if (body > limit || end > limit) invalid()
    return { id: id.value, body, end, size: end - body }
  }
  function children(data, visit) {
    for (let offset = 0; offset < data.length;) {
      const element = localHeader(data, offset, data.length)
      visit(element, data.subarray(element.body, element.end))
      offset = element.end
    }
  }
  function parseTracks(data) {
    const tracks = []
    const numbers = new Set()
    children(data, (entry, bytes) => {
      if (entry.id !== IDS.TRACK) return
      const fields = new Map()
      const known = new Set([IDS.NUMBER, IDS.TYPE, IDS.CODEC, IDS.NAME, IDS.LANGUAGE, IDS.LANGUAGE_IETF])
      children(bytes, (field, payload) => {
        if (!known.has(field.id)) return
        if (fields.has(field.id)) invalid()
        fields.set(field.id, payload)
      })
      if (![IDS.NUMBER, IDS.TYPE, IDS.CODEC].every(id => fields.has(id))) invalid()
      const trackNumber = uint(fields.get(IDS.NUMBER))
      const type = uint(fields.get(IDS.TYPE))
      const originalCodec = text(fields.get(IDS.CODEC), true)
      if (!trackNumber || !type || !originalCodec || numbers.has(trackNumber)) invalid()
      numbers.add(trackNumber)
      const language = fields.has(IDS.LANGUAGE_IETF) ? text(fields.get(IDS.LANGUAGE_IETF), true) : fields.has(IDS.LANGUAGE) ? text(fields.get(IDS.LANGUAGE), true) : 'und'
      if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(language)) invalid()
      const name = fields.has(IDS.NAME) ? text(fields.get(IDS.NAME)) : ''
      if (type === 17) tracks.push({ index: tracks.length, trackNumber, language, codec: TEXT_CODECS.get(originalCodec) ?? originalCodec, name, supported: TEXT_CODECS.has(originalCodec) })
    })
    return tracks
  }

  try {
    await fetchRange(0, Math.min(256 * 1024, maxBytes))
    const ebml = await header(0, totalSize)
    if (ebml.id !== IDS.EBML) invalid()
    let docType
    children(await read(ebml.body, ebml.size), (element, bytes) => {
      if (element.id === IDS.DOC_TYPE) {
        if (docType !== undefined) invalid()
        docType = text(bytes, true)
      }
    })
    if (!['matroska', 'webm'].includes(docType)) invalid()
    let segment = await header(ebml.end, totalSize, true)
    // Padding between the EBML header and Segment is permitted, but not arbitrary roots.
    while (segment.id === 0xec) segment = await header(segment.end, totalSize, true)
    if (segment.id !== IDS.SEGMENT) invalid()
    let tracksHeader
    const visitedHeads = new Set()
    const pendingHeads = []
    async function inspectSeekHead(head, position) {
      if (visitedHeads.has(position)) return
      visitedHeads.add(position)
      const bytes = await read(head.body, head.size)
      children(bytes, (entry, payload) => {
        if (entry.id !== IDS.SEEK) return
        let soughtId
        let relative
        children(payload, (field, value) => {
          if (field.id === IDS.SEEK_ID) {
            if (soughtId !== undefined) invalid()
            const parsed = vint(value, 0, true)
            if (parsed.width !== value.length) invalid()
            soughtId = parsed.value
          } else if (field.id === IDS.SEEK_POSITION) {
            if (relative !== undefined) invalid()
            relative = uint(value)
          }
        })
        if (soughtId === undefined || relative === undefined) invalid()
        const target = add(segment.body, relative)
        if (target < segment.body || target >= segment.end) invalid()
        if (soughtId === IDS.TRACKS || soughtId === IDS.SEEK_HEAD) pendingHeads.push({ id: soughtId, position: target })
      })
    }
    let position = segment.body
    while (!tracksHeader && position < segment.end) {
      const top = await header(position, segment.end)
      if (top.id === IDS.TRACKS) tracksHeader = top
      else if (top.id === IDS.SEEK_HEAD) await inspectSeekHead(top, position)
      // Sized top-level payloads (including Cluster/Attachments/Cues) are skipped
      // by offset only; their contents are never traversed or fetched here.
      while (!tracksHeader && pendingHeads.length) {
        const target = pendingHeads.shift()
        if (target.id === IDS.SEEK_HEAD && visitedHeads.has(target.position)) continue
        const found = await header(target.position, segment.end)
        if (found.id !== target.id) invalid()
        if (found.id === IDS.TRACKS) tracksHeader = found
        else await inspectSeekHead(found, target.position)
      }
      position = top.end
    }
    if (!tracksHeader) invalid()
    const metadata = await read(tracksHeader.body, tracksHeader.size)
    const tracks = parseTracks(metadata)
    const fingerprint = createHash('sha256').update(metadata).digest('hex')
    const revision = validator
      ? createHash('sha256').update(JSON.stringify([validator.kind, validator.value, totalSize, fingerprint])).digest('hex')
      : null
    stats.durationMs = Date.now() - startedAt
    return { tracks, revision, stats }
  } catch (error) {
    if (abortError) throw abortError
    if (error instanceof MetadataError) throw error
    throw failure('FETCH_FAILED')
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    controller.abort()
  }
}

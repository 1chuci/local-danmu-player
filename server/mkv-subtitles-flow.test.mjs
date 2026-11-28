import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  probe: vi.fn(),
  extract: vi.fn(),
  probeLocal: vi.fn(),
  extractLocal: vi.fn(),
  network: vi.fn(),
}))

vi.mock('./mkv-metadata.mjs', () => ({ probeMkvSubtitleMetadata: mocks.probe }))
vi.mock('@cryguy/mkv-subtitle-extractor', async importOriginal => ({
  ...await importOriginal(),
  extractSubtitles: mocks.extract,
}))
vi.mock('./ffmpeg.mjs', async importOriginal => ({
  ...await importOriginal(),
  probeLocalFile: mocks.probeLocal,
  extractLocalFileSrt: mocks.extractLocal,
}))

const URL = 'https://dav.example/library/episode.mkv'
const AUTH = 'Basic regression-account-a'
const OTHER_AUTH = 'Basic regression-account-b'
const FIRST_TEXT = '1\n00:00:01,000 --> 00:00:02,000\nFirst text track\n'
const SECOND_TEXT = '1\n00:00:01,000 --> 00:00:02,000\nSecond text track\n'

function metadata(revision = 'revision-one', label = '') {
  return {
    tracks: [
      { index: 0, trackNumber: 7, language: 'jpn', codec: 'S_HDMV/PGS', name: 'Bitmap' + label, supported: false },
      { index: 1, trackNumber: 21, language: 'zho', codec: 'srt', name: 'First' + label, supported: true },
      { index: 2, trackNumber: 34, language: 'eng', codec: 'srt', name: 'Second' + label, supported: true },
    ],
    revision,
    stats: { requests: 3, bytes: 96, durationMs: 5 },
  }
}

function extracted(first = FIRST_TEXT, second = SECOND_TEXT) {
  // The installed extractor includes every type-17 track in original order,
  // even bitmap codecs, whose fallback output format is misleadingly 'srt'.
  return [
    { type: 'srt', metadata: { trackNumber: 7 }, output: { subtitle: new TextEncoder().encode('not a text subtitle'), fonts: null } },
    { type: 'srt', metadata: { trackNumber: 21 }, output: { subtitle: new TextEncoder().encode(first), fonts: null } },
    { type: 'srt', metadata: { trackNumber: 34 }, output: { subtitle: new TextEncoder().encode(second), fonts: null } },
  ]
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function abortableGate() {
  const result = deferred()
  const started = deferred()
  let signal
  const run = nextSignal => {
    signal = nextSignal
    const abort = () => result.reject(signal.reason || new DOMException('Aborted', 'AbortError'))
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    started.resolve()
    return result.promise.finally(() => signal?.removeEventListener('abort', abort))
  }
  return { run, started: started.promise, resolve: result.resolve, reject: result.reject, get signal() { return signal } }
}

function rangeResponse() {
  return new Response(new Uint8Array(16), {
    status: 206,
    headers: { 'Content-Range': 'bytes 0-15/16', 'Content-Length': '16' },
  })
}

// Observe rejections immediately so abort tests cannot cause unhandled promises.
function outcome(promise) {
  return promise.then(value => ({ value }), error => ({ error }))
}

let flow
beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  mocks.probe.mockImplementation(async () => metadata())
  mocks.extract.mockImplementation(async () => extracted())
  mocks.network.mockRejectedValue(new Error('Unexpected network request in flow test'))
  mocks.probeLocal.mockRejectedValue(new Error('Unexpected ffmpeg probe in flow test'))
  mocks.extractLocal.mockRejectedValue(new Error('Unexpected ffmpeg extraction in flow test'))
  vi.stubGlobal('fetch', mocks.network)
  flow = await import('./mkv-subtitles.mjs')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('metadata-only MKV subtitle listing', () => {
  it('bitmap fallback does not block a supported text selection', async () => {
    mocks.extract.mockRejectedValueOnce(new flow.RangeBudgetExceededError())
    mocks.network.mockResolvedValue(new Response('temporary fixture bytes'))
    mocks.probeLocal.mockResolvedValue(metadata().tracks)
    mocks.extractLocal.mockImplementation(async (_path, index) => {
      if (index === 0) throw new Error('bitmap cannot convert to SRT')
      return index === 1 ? FIRST_TEXT : SECOND_TEXT
    })
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe(FIRST_TEXT)
    expect(mocks.extractLocal.mock.calls.map(call => call[1])).toEqual([1, 2])
  })

  it('rejects already-aborted metadata and body subscribers without starting work', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(flow.listMkvSubtitleTracks(URL, AUTH, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(mocks.probe).not.toHaveBeenCalled()
    expect(mocks.extract).not.toHaveBeenCalled()
    expect(mocks.network).not.toHaveBeenCalled()
  })

  it('returns original indices, bitmap support, TrackNumber and revision without extraction or fallback', async () => {
    const tracks = await flow.listMkvSubtitleTracks(URL, AUTH)
    expect(mocks.probe).toHaveBeenCalledTimes(1)
    expect(mocks.probe.mock.calls[0].slice(0, 2)).toEqual([URL, AUTH])
    expect(tracks).toHaveLength(3)
    expect(tracks[0]).toMatchObject({ index: 0, trackNumber: 7, supported: false })
    expect(tracks[1]).toMatchObject({ index: 1, trackNumber: 21, supported: true, sourceRevision: 'revision-one' })
    expect(tracks[2]).toMatchObject({ index: 2, trackNumber: 34, sourceRevision: 'revision-one' })
    expect(mocks.extract).not.toHaveBeenCalled()
    expect(mocks.network).not.toHaveBeenCalled()
    expect(mocks.probeLocal).not.toHaveBeenCalled()
    expect(mocks.extractLocal).not.toHaveBeenCalled()
  })

  it('never falls back to full extraction or download when metadata probing fails', async () => {
    mocks.probe.mockRejectedValueOnce(new Error('metadata probe failed'))
    await expect(flow.listMkvSubtitleTracks(URL, AUTH)).rejects.toThrow('metadata probe failed')
    expect(mocks.extract).not.toHaveBeenCalled()
    expect(mocks.network).not.toHaveBeenCalled()
    expect(mocks.probeLocal).not.toHaveBeenCalled()
  })

  it('keeps metadata cache freshness bounded to 30 seconds without extending it on reads', async () => {
    let now = 100000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    await flow.listMkvSubtitleTracks(URL, AUTH)
    now += 29999
    await flow.listMkvSubtitleTracks(URL, AUTH)
    expect(mocks.probe).toHaveBeenCalledTimes(1)
    now += 2
    await flow.listMkvSubtitleTracks(URL, AUTH)
    expect(mocks.probe).toHaveBeenCalledTimes(2)
  })

  it('isolates metadata cache and simultaneous work by credentials for the same URL', async () => {
    const gateA = abortableGate()
    const gateB = abortableGate()
    mocks.probe.mockImplementation((_url, auth, options) => (auth === AUTH ? gateA : gateB).run(options.signal))
    const first = flow.listMkvSubtitleTracks(URL, AUTH)
    const second = flow.listMkvSubtitleTracks(URL, OTHER_AUTH)
    await Promise.all([gateA.started, gateB.started])
    expect(mocks.probe).toHaveBeenCalledTimes(2)
    gateA.resolve(metadata('revision-one', '-a'))
    gateB.resolve(metadata('revision-one', '-b'))
    expect((await first)[1].name).toBe('First-a')
    expect((await second)[1].name).toBe('First-b')
    expect((await flow.listMkvSubtitleTracks(URL, AUTH))[1].name).toBe('First-a')
    expect((await flow.listMkvSubtitleTracks(URL, OTHER_AUTH))[1].name).toBe('First-b')
    expect(mocks.probe).toHaveBeenCalledTimes(2)
  })

  it('merges simultaneous metadata requests into one probe', async () => {
    const gate = abortableGate()
    mocks.probe.mockImplementation((_url, _auth, options) => gate.run(options.signal))
    const first = flow.listMkvSubtitleTracks(URL, AUTH)
    const second = flow.listMkvSubtitleTracks(URL, AUTH)
    await gate.started
    expect(mocks.probe).toHaveBeenCalledTimes(1)
    gate.resolve(metadata())
    expect(await first).toEqual(await second)
  })

  it('cancels only the departing metadata subscriber while another remains', async () => {
    const gate = abortableGate()
    const firstController = new AbortController()
    const secondController = new AbortController()
    mocks.probe.mockImplementation((_url, _auth, options) => gate.run(options.signal))
    const first = outcome(flow.listMkvSubtitleTracks(URL, AUTH, { signal: firstController.signal }))
    const second = flow.listMkvSubtitleTracks(URL, AUTH, { signal: secondController.signal })
    await gate.started
    firstController.abort()
    expect((await first).error).toMatchObject({ name: 'AbortError' })
    expect(gate.signal.aborted).toBe(false)
    gate.resolve(metadata())
    expect(await second).toHaveLength(3)
    expect(mocks.probe).toHaveBeenCalledTimes(1)
  })

  it('aborts abandoned shared metadata work and permits an immediate retry', async () => {
    const gate = abortableGate()
    const firstController = new AbortController()
    const secondController = new AbortController()
    mocks.probe.mockImplementationOnce((_url, _auth, options) => gate.run(options.signal))
    const first = outcome(flow.listMkvSubtitleTracks(URL, AUTH, { signal: firstController.signal }))
    const second = outcome(flow.listMkvSubtitleTracks(URL, AUTH, { signal: secondController.signal }))
    await gate.started
    firstController.abort()
    secondController.abort()
    expect((await first).error).toMatchObject({ name: 'AbortError' })
    expect((await second).error).toMatchObject({ name: 'AbortError' })
    expect(gate.signal.aborted).toBe(true)
    expect(await flow.listMkvSubtitleTracks(URL, AUTH)).toHaveLength(3)
    expect(mocks.probe).toHaveBeenCalledTimes(2)
  })

  it('removes failed metadata work instead of caching its rejected promise', async () => {
    mocks.probe.mockRejectedValueOnce(new Error('temporary metadata failure'))
    await expect(flow.listMkvSubtitleTracks(URL, AUTH)).rejects.toThrow('temporary metadata failure')
    expect(await flow.listMkvSubtitleTracks(URL, AUTH)).toHaveLength(3)
    expect(mocks.probe).toHaveBeenCalledTimes(2)
  })
})

describe('revision-aware MKV subtitle body flow', () => {
  it('preserves the text track ordinal after a bitmap subtitle and selects its TrackNumber', async () => {
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1, { trackNumber: 21 })).resolves.toBe(FIRST_TEXT)
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 2, { trackNumber: 34 })).resolves.toBe(SECOND_TEXT)
    expect(mocks.extract).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['bitmap subtitle', 0, { trackNumber: 7 }, 'MKV_SUBTITLE_UNSUPPORTED', 422],
    ['mismatched TrackNumber', 1, { trackNumber: 34 }, 'MKV_SOURCE_CHANGED', 409],
    ['missing ordinal', 99, {}, 'MKV_TRACK_NOT_FOUND', 404],
    ['negative ordinal', -1, {}, 'MKV_TRACK_NOT_FOUND', 404],
    ['fractional ordinal', 1.5, {}, 'MKV_TRACK_NOT_FOUND', 404],
  ])('rejects %s explicitly before extracting body data', async (_label, index, options, code, status) => {
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, index, options)).rejects.toMatchObject({ code, status })
    expect(mocks.extract).not.toHaveBeenCalled()
    expect(mocks.network).not.toHaveBeenCalled()
    expect(mocks.probeLocal).not.toHaveBeenCalled()
  })

  it('rejects a stale expected source revision before extraction', async () => {
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1, { trackNumber: 21, expectedRevision: 'older-revision' }))
      .rejects.toMatchObject({ code: 'MKV_SOURCE_CHANGED', status: 409 })
    expect(mocks.extract).not.toHaveBeenCalled()
  })

  it('validates fresh metadata for bodies even when a recent track-list cache exists', async () => {
    await flow.listMkvSubtitleTracks(URL, AUTH)
    mocks.probe.mockImplementation(async () => metadata('revision-two'))
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1, { trackNumber: 21 })).resolves.toBe(FIRST_TEXT)
    expect(mocks.probe).toHaveBeenCalledTimes(3)
    expect(mocks.extract).toHaveBeenCalledTimes(1)
  })

  it('reuses body results only after fresh validation of the same revision and refreshes changed sources', async () => {
    mocks.probe.mockResolvedValueOnce(metadata('revision-one'))
      .mockResolvedValueOnce(metadata('revision-one'))
      .mockResolvedValueOnce(metadata('revision-one'))
      .mockResolvedValueOnce(metadata('revision-two'))
      .mockResolvedValueOnce(metadata('revision-two'))
    mocks.extract.mockResolvedValueOnce(extracted('old revision'))
      .mockResolvedValueOnce(extracted('new revision'))
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('old revision')
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('old revision')
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('new revision')
    expect(mocks.probe).toHaveBeenCalledTimes(5)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })

  it('rejects an extraction whose source revision changed mid-flight and does not cache it', async () => {
    mocks.probe.mockImplementation(async () => metadata('revision-two'))
      .mockResolvedValueOnce(metadata('revision-one'))
    mocks.extract.mockResolvedValueOnce(extracted('mixed-source body'))
      .mockResolvedValueOnce(extracted('fresh stable body'))
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).rejects.toMatchObject({ code: 'MKV_SOURCE_CHANGED', status: 409 })
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('fresh stable body')
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })

  it('rejects changed track identities after extraction even without a usable revision', async () => {
    const changed = metadata(null)
    changed.tracks[1].trackNumber = 99
    mocks.probe.mockResolvedValueOnce(metadata(null)).mockResolvedValueOnce(changed)
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).rejects.toMatchObject({ code: 'MKV_SOURCE_CHANGED', status: 409 })
  })

  it('rejects mismatched extracted TrackNumber instead of returning another track body', async () => {
    const wrong = extracted()
    wrong[1].metadata.trackNumber = 99
    mocks.extract.mockResolvedValueOnce(wrong)
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).rejects.toMatchObject({ code: 'MKV_SOURCE_CHANGED', status: 409 })
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe(FIRST_TEXT)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })

  it('does not reuse a body cache when the server has no source revision', async () => {
    mocks.probe.mockImplementation(async () => metadata(null))
    mocks.extract.mockResolvedValueOnce(extracted('first unversioned body'))
      .mockResolvedValueOnce(extracted('second unversioned body'))
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('first unversioned body')
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('second unversioned body')
    expect(mocks.probe).toHaveBeenCalledTimes(4)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })

  it('isolates body caches by credentials even for equal source revisions', async () => {
    mocks.extract.mockResolvedValueOnce(extracted('account-a subtitle'))
      .mockResolvedValueOnce(extracted('account-b subtitle'))
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('account-a subtitle')
    await expect(flow.extractMkvSubtitleSrt(URL, OTHER_AUTH, 1)).resolves.toBe('account-b subtitle')
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe('account-a subtitle')
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })

  it('isolates simultaneous body work and upstream authorization for the same URL', async () => {
    const gateA = abortableGate()
    const gateB = abortableGate()
    mocks.network.mockImplementation((_url, init) => {
      const authorization = new Headers(init.headers).get('authorization')
      expect([AUTH, OTHER_AUTH]).toContain(authorization)
      return (authorization === AUTH ? gateA : gateB).run(init.signal)
    })
    mocks.extract.mockImplementation(async (url, options) => {
      const response = await options.fetch(url, { headers: { Range: 'bytes=0-15' } })
      return extracted(await response.text())
    })
    const first = flow.extractMkvSubtitleSrt(URL, AUTH, 1)
    const second = flow.extractMkvSubtitleSrt(URL, OTHER_AUTH, 1)
    await Promise.all([gateA.started, gateB.started])
    expect(mocks.probe).toHaveBeenCalledTimes(2)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
    gateA.resolve(new Response('account-a', { status: 206, headers: { 'Content-Range': 'bytes 0-8/9' } }))
    gateB.resolve(new Response('account-b', { status: 206, headers: { 'Content-Range': 'bytes 0-8/9' } }))
    expect(await first).toBe('account-a')
    expect(await second).toBe('account-b')
  })

  it('coalesces simultaneous body extractions for different selected tracks', async () => {
    const gate = abortableGate()
    mocks.network.mockImplementation((_url, init) => gate.run(init.signal))
    mocks.extract.mockImplementation(async (url, options) => {
      const response = await options.fetch(url, { headers: { Range: 'bytes=0-15' } })
      await response.arrayBuffer()
      return extracted()
    })
    const first = flow.extractMkvSubtitleSrt(URL, AUTH, 1)
    const second = flow.extractMkvSubtitleSrt(URL, AUTH, 2)
    await gate.started
    expect(mocks.extract).toHaveBeenCalledTimes(1)
    gate.resolve(rangeResponse())
    expect(await first).toBe(FIRST_TEXT)
    expect(await second).toBe(SECOND_TEXT)
    expect(mocks.probe).toHaveBeenCalledTimes(2)
  })

  it('keeps shared body fetching alive when one subscriber aborts', async () => {
    const gate = abortableGate()
    const firstController = new AbortController()
    const secondController = new AbortController()
    mocks.network.mockImplementation((_url, init) => gate.run(init.signal))
    mocks.extract.mockImplementation(async (url, options) => {
      const response = await options.fetch(url, { headers: { Range: 'bytes=0-15' } })
      await response.arrayBuffer()
      return extracted()
    })
    const first = outcome(flow.extractMkvSubtitleSrt(URL, AUTH, 1, { signal: firstController.signal }))
    const second = flow.extractMkvSubtitleSrt(URL, AUTH, 1, { signal: secondController.signal })
    await gate.started
    firstController.abort()
    expect((await first).error).toMatchObject({ name: 'AbortError' })
    expect(gate.signal.aborted).toBe(false)
    gate.resolve(rangeResponse())
    expect(await second).toBe(FIRST_TEXT)
    expect(mocks.extract).toHaveBeenCalledTimes(1)
  })

  it('aborts the shared body fetch after its last subscriber leaves and retries cleanly', async () => {
    const gate = abortableGate()
    const firstController = new AbortController()
    const secondController = new AbortController()
    mocks.network.mockImplementationOnce((_url, init) => gate.run(init.signal))
      .mockImplementation(async () => rangeResponse())
    mocks.extract.mockImplementation(async (url, options) => {
      const response = await options.fetch(url, { headers: { Range: 'bytes=0-15' } })
      await response.arrayBuffer()
      return extracted()
    })
    const first = outcome(flow.extractMkvSubtitleSrt(URL, AUTH, 1, { signal: firstController.signal }))
    const second = outcome(flow.extractMkvSubtitleSrt(URL, AUTH, 1, { signal: secondController.signal }))
    await gate.started
    firstController.abort()
    secondController.abort()
    expect((await first).error).toMatchObject({ name: 'AbortError' })
    expect((await second).error).toMatchObject({ name: 'AbortError' })
    expect(gate.signal.aborted).toBe(true)
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe(FIRST_TEXT)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
    expect(mocks.probeLocal).not.toHaveBeenCalled()
  })

  it('does not serve cached subtitle bodies when fresh metadata validation fails', async () => {
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe(FIRST_TEXT)
    mocks.probe.mockRejectedValueOnce(new Error('metadata access denied'))
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).rejects.toThrow('metadata access denied')
    expect(mocks.extract).toHaveBeenCalledTimes(1)
  })

  it('expires body entries after five minutes without refreshing TTL on hits', async () => {
    let now = 100000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    await flow.extractMkvSubtitleSrt(URL, AUTH, 1)
    now += 5 * 60 * 1000 - 1
    await flow.extractMkvSubtitleSrt(URL, AUTH, 1)
    expect(mocks.extract).toHaveBeenCalledTimes(1)
    now += 2
    await flow.extractMkvSubtitleSrt(URL, AUTH, 1)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })

  it('evicts old body entries beyond the twenty-source cache bound', async () => {
    for (let i = 0; i < 21; i += 1) await flow.extractMkvSubtitleSrt(URL + '?source=' + i, AUTH, 1)
    expect(mocks.extract).toHaveBeenCalledTimes(21)
    await flow.extractMkvSubtitleSrt(URL + '?source=0', AUTH, 1)
    expect(mocks.extract).toHaveBeenCalledTimes(22)
  })

  it('evicts bodies when their combined text exceeds the 32 MiB cache budget', async () => {
    const largeBody = 'x'.repeat(17 * 1024 * 1024)
    mocks.extract.mockImplementation(async () => extracted(largeBody))
    expect(await flow.extractMkvSubtitleSrt(URL + '?source=large-a', AUTH, 1)).toHaveLength(largeBody.length)
    expect(await flow.extractMkvSubtitleSrt(URL + '?source=large-b', AUTH, 1)).toHaveLength(largeBody.length)
    expect(await flow.extractMkvSubtitleSrt(URL + '?source=large-a', AUTH, 1)).toHaveLength(largeBody.length)
    expect(mocks.extract).toHaveBeenCalledTimes(3)
  })

  it('does not retain a single body larger than the 32 MiB cache budget', async () => {
    const oversizedBody = 'x'.repeat(33 * 1024 * 1024)
    mocks.extract.mockImplementation(async () => extracted(oversizedBody))
    expect(await flow.extractMkvSubtitleSrt(URL, AUTH, 1)).toHaveLength(oversizedBody.length)
    expect(await flow.extractMkvSubtitleSrt(URL, AUTH, 1)).toHaveLength(oversizedBody.length)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })

  it('does not cache failed body extraction and permits the next request to retry', async () => {
    mocks.extract.mockRejectedValueOnce(new Error('temporary body failure'))
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).rejects.toThrow('temporary body failure')
    await expect(flow.extractMkvSubtitleSrt(URL, AUTH, 1)).resolves.toBe(FIRST_TEXT)
    expect(mocks.extract).toHaveBeenCalledTimes(2)
  })
})

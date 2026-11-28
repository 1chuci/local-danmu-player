import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, diagnoseWebdavStream, webdavSubtitleTracks, webdavSubtitleSrt, webdavSubtitleFileText } from './api'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('WebDAV subtitle metadata requests', () => {
  it('sibling cancellation prevents a superseded response from becoming a success', async () => {
    const controller = new AbortController()
    const reason = new DOMException('replaced selection', 'AbortError')
    let respond!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { respond = resolve })))
    const outcome = webdavSubtitleFileText('t', '/old.srt', controller.signal).then(value => ({ value, error: undefined }), error => ({ error }))
    controller.abort(reason)
    respond(new Response('old subtitle'))
    expect((await outcome).error).toBe(reason)
  })

  it('sends original ordinal plus track identity and opaque source revision', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('subtitle'))
    vi.stubGlobal('fetch', fetchMock)
    await webdavSubtitleSrt('test-token', '/dav/A#?.mkv', 2, { trackNumber: 37, sourceRevision: 'a'.repeat(64) })
    const url = new URL(fetchMock.mock.calls[0][0], 'https://fixture.test')
    expect(url.searchParams.get('track')).toBe('2')
    expect(url.searchParams.get('trackNumber')).toBe('37')
    expect(url.searchParams.get('revision')).toBe('a'.repeat(64))
    expect(url.searchParams.get('path')).toBe('/dav/A#?.mkv')
  })
  it.each(['metadata', 'text'])('preserves caller cancellation for %s', async kind => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })))
    const reason = new DOMException('changed source', 'AbortError')
    const promise = kind === 'metadata' ? webdavSubtitleTracks('t', '/v.mkv', controller.signal) : webdavSubtitleSrt('t', '/v.mkv', 0, { signal: controller.signal })
    const result = expect(promise).rejects.toBe(reason)
    controller.abort(reason)
    await result
  })
  it('does not turn cancellation during metadata decoding into an empty success', async () => {
    const controller = new AbortController()
    const reason = new DOMException('changed source', 'AbortError')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => {
      controller.abort(reason)
      return Promise.reject(reason)
    } }))
    await expect(webdavSubtitleTracks('t', '/v.mkv', controller.signal)).rejects.toBe(reason)
  })
  it('preserves source-change errors for track-list recovery', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'MKV_SOURCE_CHANGED', message: 'Source changed' }), { status: 409 })))
    await expect(webdavSubtitleSrt('t', '/v.mkv', 0)).rejects.toMatchObject({ name: 'ApiError', status: 409, code: 'MKV_SOURCE_CHANGED' })
  })
  it('keeps the existing sixty-second timeout distinct from user cancellation', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })))
    const result = expect(webdavSubtitleTracks('t', '/v.mkv')).rejects.toThrow('请求超时，请重试')
    await vi.advanceTimersByTimeAsync(60000)
    await result
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('diagnoseWebdavStream', () => {
  it('requests only the first byte and cancels the body even if Range is ignored', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: { cancel } })
    vi.stubGlobal('fetch', fetchMock)
    await diagnoseWebdavStream('private-token', '/dav/A#?%20.mkv')
    const [url, init] = fetchMock.mock.calls[0]
    const parsed = new URL(url, 'https://player.test')
    expect(parsed.pathname).toBe('/api/webdav/stream')
    expect(parsed.searchParams.get('path')).toBe('/dav/A#?%20.mkv')
    expect(parsed.searchParams.get('token')).toBe('private-token')
    expect(init.headers).toEqual({ Range: 'bytes=0-0' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('preserves the backend status, safe reason and machine code', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', message: '网盘连接失败（ENOTFOUND）',
    }), { status: 502 })))
    await expect(diagnoseWebdavStream('t', '/v.mkv')).rejects.toMatchObject({
      name: 'ApiError', status: 502, code: 'WEBDAV_UPSTREAM_NETWORK_ERROR', message: '网盘连接失败（ENOTFOUND）',
    })
  })

  it('reports the HTTP status for a non-JSON platform response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('FUNCTION_INVOCATION_TIMEOUT', { status: 504 })))
    await expect(diagnoseWebdavStream('t', '/v.mkv')).rejects.toMatchObject({ status: 504, message: '请求失败 (504)' })
  })

  it('cancels a response body after malformed JSON instead of leaving it open', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 502, json: vi.fn().mockRejectedValue(new SyntaxError()), body: { cancel } }))
    await expect(diagnoseWebdavStream('t', '/v.mkv')).rejects.toBeInstanceOf(ApiError)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('aborts a stalled probe after 15 seconds and clears its timer', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })))
    const result = expect(diagnoseWebdavStream('t', '/v.mkv')).rejects.toThrow('视频流诊断请求超时，请重试')
    await vi.advanceTimersByTimeAsync(15000)
    await result
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves caller cancellation rather than reporting a timeout', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })))
    const reason = new DOMException('changed video', 'AbortError')
    const result = expect(diagnoseWebdavStream('t', '/v.mkv', controller.signal)).rejects.toBe(reason)
    controller.abort(reason)
    await result
  })
})

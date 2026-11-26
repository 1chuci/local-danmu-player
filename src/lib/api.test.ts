import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, diagnoseWebdavStream } from './api'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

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

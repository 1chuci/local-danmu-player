import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeSubtitles, extractSubtitleSrt, probeLocalFile, extractLocalFileSrt } from './ffmpeg.mjs'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })
const operations = [
  ['probe remote', signal => probeSubtitles({ url: 'http://fixture/v.mkv', signal })],
  ['extract remote', signal => extractSubtitleSrt({ url: 'http://fixture/v.mkv', track: 0, signal })],
  ['probe local', signal => probeLocalFile('fixture.mkv', signal)],
  ['extract local', signal => extractLocalFileSrt('fixture.mkv', 0, signal)],
]
describe('subtitle native process cancellation', () => {
  it.each(operations)('%s does not start after cancellation', async (_name, run) => {
    const controller = new AbortController()
    const reason = new DOMException('changed source', 'AbortError')
    controller.abort(reason)
    await expect(run(controller.signal)).rejects.toBe(reason)
    expect(spawn).not.toHaveBeenCalled()
  })
  it.each(operations)('%s passes cancellation to native spawn and releases timeout without fallback', async (_name, run) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const reason = new DOMException('changed source', 'AbortError')
    spawn.mockImplementation((_bin, _args, options) => {
      const child = new EventEmitter()
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = vi.fn()
      expect(options.signal).toBe(controller.signal)
      options.signal.addEventListener('abort', () => child.emit('error', reason), { once: true })
      return child
    })
    const result = expect(run(controller.signal)).rejects.toBe(reason)
    controller.abort(reason)
    await result
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

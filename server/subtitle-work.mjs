// A subscriber may leave without cancelling another caller's work.
export function joinSubtitleWork(pending, key, signal, work) {
  if (signal?.aborted) return Promise.reject(signal.reason || new DOMException('请求已取消', 'AbortError'))
  let entry = pending.get(key)
  if (!entry) {
    if (pending.size >= 8) return Promise.reject(Object.assign(new Error('字幕任务繁忙，请稍后重试'), { code: 'MKV_BUSY', status: 503 }))
    entry = { controller: new AbortController(), subscribers: new Set() }
    pending.set(key, entry)
    const current = entry
    const settle = (error, value) => {
      if (pending.get(key) === current) pending.delete(key)
      for (const subscriber of current.subscribers) {
        subscriber.cleanup()
        if (error) subscriber.reject(error)
        else subscriber.resolve(value)
      }
      current.subscribers.clear()
    }
    Promise.resolve().then(() => {
      current.controller.signal.throwIfAborted()
      return work(current.controller.signal)
    }).then(value => settle(null, value), error => settle(error))
  }
  return new Promise((resolve, reject) => {
    const abort = () => {
      entry.subscribers.delete(subscriber)
      subscriber.cleanup()
      reject(signal.reason || new DOMException('请求已取消', 'AbortError'))
      if (!entry.subscribers.size) {
        if (pending.get(key) === entry) pending.delete(key)
        entry.controller.abort(new DOMException('请求已取消', 'AbortError'))
      }
    }
    const subscriber = { resolve, reject, cleanup: () => signal?.removeEventListener('abort', abort) }
    entry.subscribers.add(subscriber)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

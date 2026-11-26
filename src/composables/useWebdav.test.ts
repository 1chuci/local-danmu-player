import { effectScope } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, authorizeWebdav, listWebdav } from '../lib/api'
import { loadWebdavConfig, saveWebdavConfig, clearWebdavConfig, loadWebdavPath, saveWebdavPath } from '../lib/storage'
import type { WebdavConfig, WebdavListing } from '../types'

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>()
  return { ...actual, authorizeWebdav: vi.fn(), listWebdav: vi.fn() }
})
vi.mock('../lib/storage', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/storage')>(),
  loadWebdavConfig: vi.fn(), saveWebdavConfig: vi.fn(), clearWebdavConfig: vi.fn(),
  loadWebdavPath: vi.fn(() => ''), saveWebdavPath: vi.fn(),
}))

const config = { url: 'https://dav.example/dav/', username: 'user', password: 'secret' }
const listing = { path: '/dav', entries: [{ name: '01.mkv', path: '/dav/01.mkv', size: 10, isDirectory: false }] }
const scopes: ReturnType<typeof effectScope>[] = []
let create: typeof import('./useWebdav')['useWebdav']

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((success, failure) => { resolve = success; reject = failure })
  return { promise, resolve, reject }
}

function pendingListing() {
  const pending = deferred<WebdavListing>()
  vi.mocked(listWebdav).mockReturnValueOnce(pending.promise)
  return pending
}

function directory(path: string, count = 0): WebdavListing {
  return {
    path,
    entries: Array.from({ length: count }, (_, i) => ({
      name: i + '.mkv', path: path + '/' + i + '.mkv', size: 10, isDirectory: false,
    })),
  }
}

async function cacheListing(state: ReturnType<typeof create>, value: WebdavListing) {
  vi.mocked(listWebdav).mockResolvedValueOnce(value)
  await state.load(value.path)
}

function open() {
  const scope = effectScope()
  scopes.push(scope)
  return { scope, state: scope.run(() => create({ t: key => key }))! }
}

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.mocked(loadWebdavConfig).mockReturnValue({ ...config })
  vi.mocked(authorizeWebdav).mockResolvedValue({ token: 'token-1', listing })
  vi.mocked(listWebdav).mockResolvedValue(listing)
  create = (await import('./useWebdav')).useWebdav
})
afterEach(() => { for (const scope of scopes.splice(0)) scope.stop(); vi.restoreAllMocks() })

describe('WebDAV connection request flow', () => {
  it('connects with one request and saves credentials only after success', async () => {
    const { state } = open()
    await state.connect(config)
    expect(authorizeWebdav).toHaveBeenCalledTimes(1)
    expect(listWebdav).not.toHaveBeenCalled()
    expect(state.entries.value).toEqual(listing.entries)
    expect(saveWebdavConfig).toHaveBeenCalledWith(config)
  })

  it('reopens with a synchronous root snapshot and fetches fresh data once in the background', async () => {
    const first = open()
    await first.state.load()
    first.scope.stop()
    const updated = directory('/dav', 2)
    const response = pendingListing()
    const { state } = open()
    const request = state.load()

    expect(state.path.value).toBe('/dav')
    expect(state.entries.value).toEqual(listing.entries)
    expect(state.loading.value).toBe(false)
    expect(state.refreshing.value).toBe(true)
    expect(authorizeWebdav).toHaveBeenCalledTimes(1)
    expect(listWebdav).toHaveBeenCalledExactlyOnceWith('token-1', '')

    response.resolve(updated)
    await request
    expect(state.entries.value).toEqual(updated.entries)
    expect(state.refreshing.value).toBe(false)
  })

  it('renews an expired token and keeps the requested subdirectory', async () => {
    await open().state.load()
    vi.mocked(listWebdav).mockRejectedValueOnce(new ApiError('expired', 401, 'WEBDAV_SESSION_EXPIRED'))
    vi.mocked(authorizeWebdav).mockResolvedValueOnce({ token: 'token-2', listing })
    const { state } = open()
    await state.load('/dav/anime')
    expect(authorizeWebdav).toHaveBeenCalledTimes(2)
    expect(listWebdav).toHaveBeenNthCalledWith(2, 'token-2', '/dav/anime')
    expect(state.error.value).toBe('')
  })

  it('does not retry upstream credential errors as expired sessions', async () => {
    await open().state.load()
    vi.mocked(listWebdav).mockRejectedValueOnce(new ApiError('wrong password', 401))
    const { state } = open()
    await state.load()
    expect(authorizeWebdav).toHaveBeenCalledTimes(1)
    expect(state.error.value).toBe('wrong password')
    expect(state.loading.value).toBe(false)
    await state.load()
    expect(state.entries.value).toEqual(listing.entries)
  })

  it('does not reuse tokens with changed credentials or after disconnect', async () => {
    const first = open()
    await first.state.load()
    vi.mocked(loadWebdavConfig).mockReturnValue({ ...config, password: 'new' })
    const second = open()
    await second.state.load()
    expect(authorizeWebdav).toHaveBeenCalledTimes(2)
    second.state.disconnect()
    expect(clearWebdavConfig).toHaveBeenCalledOnce()
    await open().state.load()
    expect(authorizeWebdav).toHaveBeenCalledTimes(3)
  })

  it('renews a locally aged token before showing even a recently fetched snapshot', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const first = open()
    await first.state.load()
    const expires = 1_000 + 23 * 60 * 60 * 1_000
    clock.mockReturnValue(expires - 1)
    await first.state.refresh()
    expect(listWebdav).toHaveBeenCalledTimes(1)
    first.scope.stop()

    clock.mockReturnValue(expires)
    const auth = deferred<Awaited<ReturnType<typeof authorizeWebdav>>>()
    vi.mocked(authorizeWebdav).mockReturnValueOnce(auth.promise)
    const { state } = open()
    const navigation = state.load()
    expect(authorizeWebdav).toHaveBeenCalledTimes(2)
    expect(listWebdav).toHaveBeenCalledTimes(1)
    expect(state.entries.value).toEqual([])
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    auth.resolve({ token: 'token-2', listing })
    await navigation
    expect(state.token.value).toBe('token-2')
  })

  it('ignores late connection results after disconnect and keeps one active request', async () => {
    let finish!: (value: { token: string; listing: typeof listing }) => void
    vi.mocked(authorizeWebdav).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const { state } = open()
    const pending = state.connect(config)
    await state.load()
    await state.connect(config)
    expect(authorizeWebdav).toHaveBeenCalledTimes(1)
    state.disconnect()
    finish({ token: 'late', listing })
    await pending
    expect(state.token.value).toBe('')
    expect(state.entries.value).toEqual([])
    expect(saveWebdavConfig).not.toHaveBeenCalled()
    expect(state.connecting.value).toBe(false)
  })

  it('keeps the previous listing and breadcrumb after failed navigation, then retries that folder', async () => {
    const { state } = open()
    await state.load()
    const folder = { path: '/dav/Anime #1', name: 'Anime #1', isDirectory: true, size: 0 }
    vi.mocked(listWebdav).mockRejectedValueOnce(new ApiError('offline', 503))
    await state.enter(folder)
    expect(state.path.value).toBe('/dav')
    expect(state.entries.value).toEqual(listing.entries)
    expect(state.canGoUp.value).toBe(false)
    expect(state.error.value).toBe('offline')

    const sub = { path: folder.path, entries: [] }
    vi.mocked(listWebdav).mockResolvedValueOnce(sub)
    await state.retry()
    expect(listWebdav).toHaveBeenLastCalledWith('token-1', folder.path)
    expect(state.breadcrumb.value).toBe('webdavRoot / Anime #1')
    expect(saveWebdavPath).toHaveBeenLastCalledWith(config, folder.path)

    vi.mocked(listWebdav).mockRejectedValueOnce(new Error('offline again'))
    await state.goUp()
    expect(state.path.value).toBe('/dav')
    expect(state.entries.value).toEqual(listing.entries)
    expect(state.error.value).toBe('offline again')
    await state.retry()
    expect(state.path.value).toBe('/dav')
    expect(state.canGoUp.value).toBe(false)
  })

  it('restores a saved nested path after a fresh session and can navigate to its parent', async () => {
    vi.mocked(loadWebdavPath).mockReturnValue('/dav/Anime/Season 1')
    vi.mocked(listWebdav).mockResolvedValueOnce({ path: '/dav/Anime/Season 1', entries: [] })
    const { state } = open()
    await state.load()
    expect(state.breadcrumb.value).toBe('webdavRoot / Anime / Season 1')
    vi.mocked(listWebdav).mockResolvedValueOnce({ path: '/dav/Anime', entries: [] })
    await state.goUp()
    expect(listWebdav).toHaveBeenLastCalledWith('token-1', '/dav/Anime')
    expect(state.breadcrumb.value).toBe('webdavRoot / Anime')
  })

  it('falls back to the root only when a restored directory is unavailable', async () => {
    vi.mocked(loadWebdavPath).mockReturnValue('/dav/gone')
    vi.mocked(listWebdav).mockRejectedValueOnce(new ApiError('offline', 503))
    const { state } = open()
    await state.load()
    expect(state.error.value).toBe('offline')
    expect(saveWebdavPath).not.toHaveBeenCalled()

    vi.mocked(listWebdav).mockRejectedValueOnce(new ApiError('gone', 404))
    await state.retry()
    expect(state.path.value).toBe('/dav')
    expect(state.entries.value).toEqual(listing.entries)
    expect(state.error.value).toBe('')
    expect(saveWebdavPath).toHaveBeenLastCalledWith(config, '')
  })

  it('does not let an old listing clear a replacement connection’s busy state', async () => {
    let finishList!: (value: typeof listing) => void
    let finishConnect!: (value: { token: string; listing: typeof listing }) => void
    const { state } = open()
    await state.load()
    vi.mocked(listWebdav).mockImplementationOnce(() => new Promise(resolve => { finishList = resolve }))
    const old = state.load('/dav/old')
    state.disconnect()
    vi.mocked(authorizeWebdav).mockImplementationOnce(() => new Promise(resolve => { finishConnect = resolve }))
    const replacement = state.connect({ ...config, password: 'new' })
    finishList({ ...listing, path: '/dav/old' })
    await old
    expect(state.connecting.value).toBe(true)
    expect(state.path.value).toBe('')
    finishConnect({ token: 'fresh', listing })
    await replacement
    expect(state.path.value).toBe('/dav')
    expect(state.token.value).toBe('fresh')
  })

  it('does not cache a connection that fails or completes after modal disposal', async () => {
    vi.mocked(authorizeWebdav).mockRejectedValueOnce(new Error('unavailable'))
    const failed = open()
    await failed.state.connect(config)
    expect(saveWebdavConfig).not.toHaveBeenCalled()
    expect(failed.state.error.value).toBe('unavailable')
    let finish!: (value: { token: string; listing: typeof listing }) => void
    vi.mocked(authorizeWebdav).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const next = open()
    const pending = next.state.load()
    next.scope.stop()
    finish({ token: 'late', listing })
    await pending
    await open().state.load()
    expect(authorizeWebdav).toHaveBeenCalledTimes(3)
  })
})

describe('WebDAV same-page directory cache', () => {
  it('keeps a cache hit after a temporary failure and retries that directory in the foreground', async () => {
    const { state } = open()
    const cached = directory('/dav/anime', 1)
    await state.load()
    await cacheListing(state, cached)
    await state.goUp()
    const failed = pendingListing()
    const navigation = state.load(cached.path)
    expect(state.entries.value).toEqual(cached.entries)
    expect(state.refreshing.value).toBe(true)
    failed.reject(new ApiError('offline', 503))
    await navigation
    expect(state.path.value).toBe(cached.path)
    expect(state.entries.value).toEqual(cached.entries)
    expect(state.error.value).toBe('offline')
    expect(state.refreshing.value).toBe(false)

    const retried = pendingListing()
    const retry = state.retry()
    expect(listWebdav).toHaveBeenLastCalledWith('token-1', cached.path)
    expect(state.entries.value).toEqual(cached.entries)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    const updated = directory(cached.path, 2)
    retried.resolve(updated)
    await retry
    expect(state.entries.value).toEqual(updated.entries)
    expect(state.error.value).toBe('')
    expect(state.loading.value).toBe(false)
  })

  it.each(['success', 'failure'] as const)('ignores background %s after entering another directory', async (outcome) => {
    const first = open()
    await first.state.load()
    first.scope.stop()
    const { state } = open()
    const old = pendingListing()
    const background = state.load()
    const target = directory('/dav/anime', 2)
    const fresh = pendingListing()
    const navigation = state.enter({ name: 'anime', path: target.path, isDirectory: true, size: 0 })
    const listCalls = vi.mocked(listWebdav).mock.calls.length
    await state.load('/dav/not-requested')
    expect(listWebdav).toHaveBeenCalledTimes(listCalls)
    expect(listWebdav).toHaveBeenLastCalledWith('token-1', target.path)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)

    if (outcome === 'success') old.resolve(directory('/dav', 3))
    else old.reject(new ApiError('old offline', 503))
    await background
    expect(state.path.value).toBe('/dav')
    expect(state.entries.value).toEqual(listing.entries)
    expect(state.error.value).toBe('')
    expect(state.loading.value).toBe(true)

    fresh.resolve(target)
    await navigation
    expect(state.path.value).toBe(target.path)
    expect(state.entries.value).toEqual(target.entries)
    expect(state.loading.value).toBe(false)
  })

  it('forces a network refresh while preserving the displayed list and ignoring a superseded response', async () => {
    const { state } = open()
    await state.load()
    const cachedRequest = pendingListing()
    const background = state.load()
    const freshRequest = pendingListing()
    const refresh = state.refresh()
    expect(listWebdav).toHaveBeenCalledTimes(2)
    expect(state.entries.value).toEqual(listing.entries)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)

    const updated = directory('/dav', 2)
    freshRequest.resolve(updated)
    await refresh
    cachedRequest.resolve(directory('/dav', 3))
    await background
    expect(state.entries.value).toEqual(updated.entries)
    expect(state.error.value).toBe('')
  })

  it('caches an empty directory by logical path without decoding percent characters', async () => {
    const { state } = open()
    await state.load()
    const empty = directory('/dav/番組 %20')
    await cacheListing(state, empty)
    await state.goUp()
    const response = pendingListing()
    const navigation = state.load('/dav//番組 %20/')
    expect(state.path.value).toBe(empty.path)
    expect(state.entries.value).toEqual([])
    expect(state.loading.value).toBe(false)
    expect(state.refreshing.value).toBe(true)
    response.resolve(empty)
    await navigation

    const distinct = directory('/dav/番組  ', 1)
    const next = pendingListing()
    const miss = state.load(distinct.path)
    expect(state.path.value).toBe(empty.path)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    next.resolve(distinct)
    await miss
  })

  it.each(['url', 'username', 'password'] as const)('does not show a previous account snapshot when %s changes', async (field) => {
    const first = open()
    await first.state.load()
    first.scope.stop()
    const changed: WebdavConfig = { ...config, [field]: field === 'url' ? 'https://other.example/dav/' : 'changed' }
    vi.mocked(loadWebdavConfig).mockReturnValue(changed)
    const response = deferred<Awaited<ReturnType<typeof authorizeWebdav>>>()
    vi.mocked(authorizeWebdav).mockReturnValueOnce(response.promise)
    const { state } = open()
    const navigation = state.load()
    expect(state.entries.value).toEqual([])
    expect(state.token.value).toBe('')
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    expect(authorizeWebdav).toHaveBeenLastCalledWith(changed)
    expect(listWebdav).not.toHaveBeenCalled()
    response.resolve({ token: 'token-1', listing: directory('/dav') })
    await navigation
    expect(state.entries.value).toEqual([])
  })

  it('does not reuse or refill a disconnected session from a pending directory refresh', async () => {
    const first = open()
    await first.state.load()
    const response = pendingListing()
    const background = first.state.load()
    first.state.disconnect()
    first.scope.stop()
    expect(first.state.entries.value).toEqual([])
    expect(first.state.refreshing.value).toBe(false)

    const auth = deferred<Awaited<ReturnType<typeof authorizeWebdav>>>()
    vi.mocked(authorizeWebdav).mockReturnValueOnce(auth.promise)
    const { state } = open()
    const navigation = state.load()
    expect(state.entries.value).toEqual([])
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    expect(authorizeWebdav).toHaveBeenCalledTimes(2)
    response.resolve(directory('/dav', 3))
    await background
    auth.resolve({ token: 'token-1', listing: directory('/dav', 2) })
    await navigation
    expect(state.entries.value).toHaveLength(2)
  })

  it('hides cached entries during server-reported session renewal and does not reuse the old directory', async () => {
    const first = open()
    const sub = directory('/dav/anime', 1)
    await first.state.load()
    await cacheListing(first.state, sub)
    first.scope.stop()
    const { state } = open()
    const expired = pendingListing()
    const authStarted = deferred<void>()
    const auth = deferred<Awaited<ReturnType<typeof authorizeWebdav>>>()
    vi.mocked(authorizeWebdav).mockImplementationOnce(() => {
      authStarted.resolve(undefined)
      return auth.promise
    })
    const navigation = state.load(sub.path)
    expect(state.entries.value).toEqual(sub.entries)
    expired.reject(new ApiError('expired', 401, 'WEBDAV_SESSION_EXPIRED'))
    await authStarted.promise
    expect(state.entries.value).toEqual([])
    expect(state.token.value).toBe('')
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)

    const updated = directory(sub.path, 2)
    vi.mocked(listWebdav).mockResolvedValueOnce(updated)
    auth.resolve({ token: 'token-2', listing })
    await navigation
    expect(listWebdav).toHaveBeenLastCalledWith('token-2', sub.path)
    expect(state.entries.value).toEqual(updated.entries)
  })

  it.each([403, 404, 410])('falls back from a restored cached folder on %s and evicts its stale snapshot', async status => {
    const first = open()
    const sub = directory('/dav/anime', 1)
    await first.state.load()
    await cacheListing(first.state, sub)
    first.scope.stop()
    vi.mocked(loadWebdavPath).mockReturnValue(sub.path)
    const response = pendingListing()
    const { state } = open()
    const restore = state.load()
    expect(state.entries.value).toEqual(sub.entries)
    response.reject(new ApiError('gone', status))
    await restore
    expect(listWebdav).toHaveBeenLastCalledWith('token-1', '')
    expect(state.path.value).toBe('/dav')
    expect(state.error.value).toBe('')
    expect(saveWebdavPath).toHaveBeenLastCalledWith(config, '')

    const next = pendingListing()
    const miss = state.load(sub.path)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    expect(state.path.value).toBe('/dav')
    next.resolve(sub)
    await miss
  })

  it.each([401, 403, 404, 410])('evicts a cached non-restore target on %s rather than showing it on the next visit', async status => {
    const { state } = open()
    const sub = directory('/dav/anime', 1)
    await state.load()
    await cacheListing(state, sub)
    const unavailable = pendingListing()
    const navigation = state.load(sub.path)
    expect(state.refreshing.value).toBe(true)
    unavailable.reject(new ApiError('unavailable', status))
    await navigation
    expect(state.error.value).toBe('unavailable')
    if (status === 401 || status === 403) expect(state.entries.value).toEqual([])

    const next = pendingListing()
    const miss = state.load(sub.path)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    next.resolve(directory(sub.path))
    await miss
  })

  it('uses snapshots only before 60 seconds; a failed background read does not renew the TTL', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const first = open()
    await first.state.load()
    first.scope.stop()

    clock.mockReturnValue(60_999)
    const warm = open()
    const failed = pendingListing()
    const background = warm.state.load()
    expect(warm.state.refreshing.value).toBe(true)
    expect(warm.state.entries.value).toEqual(listing.entries)
    failed.reject(new ApiError('offline', 503))
    await background
    warm.scope.stop()

    clock.mockReturnValue(61_000)
    const cold = open()
    const response = pendingListing()
    const request = cold.state.load()
    expect(cold.state.loading.value).toBe(true)
    expect(cold.state.refreshing.value).toBe(false)
    expect(cold.state.entries.value).toEqual([])
    expect(authorizeWebdav).toHaveBeenCalledTimes(1)
    response.resolve(listing)
    await request
  })

  it('retains the 20 most recently used directories, counting cache hits even if refresh fails', async () => {
    const { state } = open()
    await state.load()
    for (let i = 0; i < 20; i++) await cacheListing(state, directory('/dav/dir' + i))
    const old = pendingListing()
    const hit = state.load('/dav/dir0')
    expect(state.refreshing.value).toBe(true)
    old.reject(new ApiError('offline', 503))
    await hit
    await cacheListing(state, directory('/dav/dir20'))

    const retained = pendingListing()
    const retainedRequest = state.load('/dav/dir0')
    expect(state.refreshing.value).toBe(true)
    retained.resolve(directory('/dav/dir0'))
    await retainedRequest
    const evicted = pendingListing()
    const evictedRequest = state.load('/dav/dir1')
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    evicted.resolve(directory('/dav/dir1'))
    await evictedRequest
  })

  it('allows 5000 total cached entries and evicts the least recently used directory above that limit', async () => {
    vi.mocked(authorizeWebdav).mockResolvedValueOnce({ token: 'token-1', listing: directory('/dav') })
    const { state } = open()
    await state.load()
    const a = directory('/dav/a', 2_500)
    const b = directory('/dav/b', 2_500)
    await cacheListing(state, a)
    await cacheListing(state, b)

    const exactlyFull = pendingListing()
    const hit = state.load(a.path)
    expect(state.refreshing.value).toBe(true)
    expect(state.entries.value).toHaveLength(2_500)
    exactlyFull.resolve(a)
    await hit
    await cacheListing(state, directory('/dav/c', 1))

    const evicted = pendingListing()
    const miss = state.load(b.path)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    evicted.resolve(b)
    await miss
  })

  it('renders a directory larger than 5000 entries without caching that directory', async () => {
    const { state } = open()
    await state.load()
    const huge = directory('/dav/huge', 5_001)
    await cacheListing(state, huge)
    expect(state.entries.value).toHaveLength(5_001)
    await state.goUp()

    const missResponse = pendingListing()
    const miss = state.load(huge.path)
    expect(state.loading.value).toBe(true)
    expect(state.refreshing.value).toBe(false)
    expect(state.path.value).toBe('/dav')
    missResponse.resolve(huge)
    await miss
  })
})

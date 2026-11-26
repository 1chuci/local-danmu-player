import { computed, onScopeDispose, ref } from 'vue'
import { ApiError, authorizeWebdav, listWebdav } from '../lib/api'
import { clearWebdavConfig, loadWebdavConfig, loadWebdavPath, sameWebdavConfig, saveWebdavConfig, saveWebdavPath } from '../lib/storage'
import type { WebdavConfig, WebdavEntry, WebdavListing } from '../types'

interface WebdavDeps {
  t: (key: string, params?: Record<string, string | number>) => string
}

interface DirectoryRequest {
  path: string
  restore?: boolean
  force?: boolean
}

interface DirectorySnapshot {
  listing: WebdavListing
  expiresAt: number
}

interface WebdavSession {
  config: WebdavConfig
  token: string
  root: string
  expiresAt: number
  directories: Map<string, DirectorySnapshot>
}

// Page-memory only: never persist directory contents or share them across logins.
const SESSION_REUSE_MS = 23 * 60 * 60 * 1000
const DIRECTORY_CACHE_MS = 60 * 1000
const MAX_CACHED_DIRECTORIES = 20
const MAX_CACHED_ENTRIES = 5000
let session: WebdavSession | null = null

function forgetSession() {
  session?.directories.clear()
  session = null
}

function reusableSession(config: WebdavConfig | null) {
  if (session && (!config || session.expiresAt <= Date.now() || !sameWebdavConfig(config, session.config))) forgetSession()
  return session
}

// Paths are decoded logical names; do not URI-decode literal percent characters.
function normalizeDirectory(path: string) {
  return ('/' + path).replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
}

function relativeParts(root: string, path: string): string[] | null {
  if (path === root) return []
  const prefix = root === '/' ? '/' : root + '/'
  if (!root || !path.startsWith(prefix)) return null
  const parts = path.slice(prefix.length).split('/')
  return parts.every(part => part && part !== '.' && part !== '..') ? parts : null
}

function directoryKey(activeSession: WebdavSession, request: DirectoryRequest) {
  const target = request.path ? normalizeDirectory(request.path) : activeSession.root
  if (relativeParts(activeSession.root, target) !== null) return target
  return request.restore ? activeSession.root : null
}

function copyListing(listing: WebdavListing): WebdavListing {
  return { path: listing.path, entries: listing.entries.map(entry => ({ ...entry })) }
}

function pruneDirectories(activeSession: WebdavSession) {
  const now = Date.now()
  for (const [key, snapshot] of activeSession.directories) {
    if (snapshot.expiresAt <= now) activeSession.directories.delete(key)
  }
}

function cacheDirectory(activeSession: WebdavSession, listing: WebdavListing) {
  const key = normalizeDirectory(listing.path)
  if (session !== activeSession || relativeParts(activeSession.root, key) === null) return
  pruneDirectories(activeSession)
  activeSession.directories.delete(key)
  if (listing.entries.length > MAX_CACHED_ENTRIES) return
  activeSession.directories.set(key, { listing: copyListing(listing), expiresAt: Date.now() + DIRECTORY_CACHE_MS })
  let entryCount = [...activeSession.directories.values()].reduce((sum, snapshot) => sum + snapshot.listing.entries.length, 0)
  while (activeSession.directories.size > MAX_CACHED_DIRECTORIES || entryCount > MAX_CACHED_ENTRIES) {
    const oldest = activeSession.directories.entries().next().value
    if (!oldest) break
    entryCount -= oldest[1].listing.entries.length
    activeSession.directories.delete(oldest[0])
  }
}

function cachedDirectory(activeSession: WebdavSession, request: DirectoryRequest) {
  if (request.force) return null
  pruneDirectories(activeSession)
  const key = directoryKey(activeSession, request)
  const snapshot = key ? activeSession.directories.get(key) : undefined
  if (!snapshot) return null
  // LRU reads do not extend the snapshot's freshness window.
  activeSession.directories.delete(key!)
  activeSession.directories.set(key!, snapshot)
  return copyListing(snapshot.listing)
}

export function useWebdav(deps: WebdavDeps) {
  const config = ref<WebdavConfig | null>(loadWebdavConfig())
  const configured = computed(() => Boolean(config.value?.url))
  const token = ref(reusableSession(config.value)?.token ?? '')
  const checked = ref(false)
  const connecting = ref(false)
  const loading = ref(false)
  const refreshing = ref(false)
  const error = ref('')
  const path = ref('')
  const root = ref('')
  const entries = ref<WebdavEntry[]>([])
  let retryRequest: DirectoryRequest | null = null
  let requestId = 0
  let disposed = false
  onScopeDispose(() => { disposed = true; requestId += 1 })

  function current(id: number) { return !disposed && id === requestId }

  function check() {
    checked.value = true
  }

  function clearListing() {
    entries.value = []
    path.value = ''
    root.value = ''
  }

  function remember(activeConfig: WebdavConfig, result: Awaited<ReturnType<typeof authorizeWebdav>>) {
    forgetSession()
    token.value = result.token
    const activeSession: WebdavSession = {
      config: activeConfig, token: result.token, root: result.listing.path,
      expiresAt: Date.now() + SESSION_REUSE_MS, directories: new Map(),
    }
    session = activeSession
    cacheDirectory(activeSession, result.listing)
    return activeSession
  }

  function show(listing: WebdavListing, activeSession: WebdavSession, fresh = true) {
    root.value = activeSession.root
    path.value = listing.path
    entries.value = listing.entries
    retryRequest = null
    if (fresh) {
      cacheDirectory(activeSession, listing)
      saveWebdavPath(activeSession.config, listing.path === root.value ? '' : listing.path)
    }
  }

  async function fetchDirectory(activeSession: WebdavSession, request: DirectoryRequest, freshRoot?: WebdavListing) {
    const rootListing = () => freshRoot ?? listWebdav(activeSession.token, '')
    if (!request.path || (request.restore && !relativeParts(activeSession.root, request.path)?.length)) return rootListing()
    if (request.path === activeSession.root && freshRoot) return freshRoot
    try {
      return await listWebdav(activeSession.token, request.path)
    } catch (exception) {
      if (request.restore && exception instanceof ApiError && [403, 404, 410].includes(exception.status)) return rootListing()
      throw exception
    }
  }

  async function navigate(request: DirectoryRequest) {
    if (disposed || loading.value || connecting.value || !config.value) return
    const id = ++requestId
    const activeConfig = { ...config.value }
    loading.value = true
    refreshing.value = false
    error.value = ''
    retryRequest = null
    try {
      const cached = reusableSession(activeConfig)
      if (cached) {
        token.value = cached.token
        const snapshot = cachedDirectory(cached, request)
        if (snapshot) {
          show(snapshot, cached, false)
          loading.value = false
          refreshing.value = true
        }
        try {
          const result = await fetchDirectory(cached, request)
          if (current(id) && session === cached) {
            const key = directoryKey(cached, request)
            if (key && key !== normalizeDirectory(result.path)) cached.directories.delete(key)
            show(result, cached)
          }
          return
        } catch (exception) {
          if (!current(id) || session !== cached) return
          if (!(exception instanceof ApiError) || exception.code !== 'WEBDAV_SESSION_EXPIRED') {
            if (exception instanceof ApiError && [401, 403, 404, 410].includes(exception.status)) {
              const key = directoryKey(cached, request)
              if (key) cached.directories.delete(key)
              if (exception.status === 401) cached.directories.clear()
              if (snapshot || exception.status === 401) clearListing()
            }
            throw exception
          }
          forgetSession()
          token.value = ''
          clearListing()
          refreshing.value = false
          loading.value = true
        }
      } else {
        token.value = ''
        clearListing()
      }
      const authorized = await authorizeWebdav(activeConfig)
      if (!current(id)) return
      const activeSession = remember(activeConfig, authorized)
      const result = await fetchDirectory(activeSession, request, authorized.listing)
      if (current(id) && session === activeSession) show(result, activeSession)
    } catch (exception) {
      if (!current(id)) return
      retryRequest = request
      error.value = exception instanceof Error ? exception.message : deps.t('webdavLoadFailed')
    } finally {
      if (current(id)) {
        loading.value = false
        refreshing.value = false
      }
    }
  }

  function load(targetPath?: string, force = false) {
    if (targetPath !== undefined) return navigate({ path: targetPath, force })
    if (path.value) return navigate({ path: path.value, force })
    return navigate({ path: config.value ? loadWebdavPath(config.value) : '', restore: true, force })
  }

  async function connect(nextConfig: WebdavConfig) {
    if (disposed || connecting.value || loading.value) return
    const id = ++requestId
    const activeConfig = { ...nextConfig }
    forgetSession()
    token.value = ''
    clearListing()
    refreshing.value = false
    connecting.value = true
    error.value = ''
    try {
      const result = await authorizeWebdav(activeConfig)
      if (!current(id)) return
      saveWebdavConfig(activeConfig)
      config.value = activeConfig
      const activeSession = remember(activeConfig, result)
      show(result.listing, activeSession)
    } catch (exception) {
      if (!current(id)) return
      error.value = exception instanceof Error ? exception.message : deps.t('webdavLoadFailed')
    } finally {
      if (current(id)) connecting.value = false
    }
  }

  function disconnect() {
    requestId += 1
    forgetSession()
    clearWebdavConfig()
    config.value = null
    token.value = ''
    clearListing()
    error.value = ''
    retryRequest = null
    loading.value = false
    refreshing.value = false
    connecting.value = false
  }

  function enter(entry: WebdavEntry) {
    if (entry.isDirectory) return load(entry.path)
  }

  function goUp() {
    const parts = directoryParts.value
    if (!parts.length) return
    const parent = parts.slice(0, -1).join('/')
    return load(parent ? (root.value === '/' ? '/' : root.value + '/') + parent : root.value)
  }

  function refresh() { return load(undefined, true) }
  function retry() { if (retryRequest) return navigate({ ...retryRequest, force: true }) }

  const directoryParts = computed(() => relativeParts(root.value, path.value) ?? [])
  const breadcrumb = computed(() => [deps.t('webdavRoot'), ...directoryParts.value].join(' / '))
  const canGoUp = computed(() => directoryParts.value.length > 0)

  return {
    config, configured, token, checked, connecting, loading, refreshing, error, path, entries,
    breadcrumb, canGoUp, check, connect, disconnect, load, enter, goUp, refresh, retry,
  }
}

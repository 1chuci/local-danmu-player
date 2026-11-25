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
}

interface WebdavSession {
  config: WebdavConfig
  token: string
  root: string
  expiresAt: number
}

// Reuse only within this page; listings are always fetched again on opening.
const SESSION_REUSE_MS = 23 * 60 * 60 * 1000
let session: WebdavSession | null = null

function reusableSession(config: WebdavConfig | null) {
  return config && session && session.expiresAt > Date.now() && sameWebdavConfig(config, session.config) ? session : null
}

function relativeParts(root: string, path: string): string[] | null {
  if (path === root) return []
  const prefix = root === '/' ? '/' : root + '/'
  if (!root || !path.startsWith(prefix)) return null
  const parts = path.slice(prefix.length).split('/')
  return parts.every(part => part && part !== '.' && part !== '..') ? parts : null
}

export function useWebdav(deps: WebdavDeps) {
  const config = ref<WebdavConfig | null>(loadWebdavConfig())
  const configured = computed(() => Boolean(config.value?.url))
  const token = ref(reusableSession(config.value)?.token ?? '')
  const checked = ref(false)
  const connecting = ref(false)
  const loading = ref(false)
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

  function remember(activeConfig: WebdavConfig, result: Awaited<ReturnType<typeof authorizeWebdav>>) {
    token.value = result.token
    session = { config: activeConfig, token: result.token, root: result.listing.path, expiresAt: Date.now() + SESSION_REUSE_MS }
    return session
  }

  function commit(listing: WebdavListing, activeSession: WebdavSession) {
    root.value = activeSession.root
    path.value = listing.path
    entries.value = listing.entries
    retryRequest = null
    saveWebdavPath(activeSession.config, listing.path === root.value ? '' : listing.path)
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
    error.value = ''
    retryRequest = null
    try {
      const cached = reusableSession(activeConfig)
      if (cached) {
        token.value = cached.token
        try {
          const result = await fetchDirectory(cached, request)
          if (current(id)) commit(result, cached)
          return
        } catch (exception) {
          if (!current(id)) return
          if (!(exception instanceof ApiError) || exception.code !== 'WEBDAV_SESSION_EXPIRED') throw exception
          if (session === cached) session = null
          token.value = ''
        }
      }
      const authorized = await authorizeWebdav(activeConfig)
      if (!current(id)) return
      const activeSession = remember(activeConfig, authorized)
      const result = await fetchDirectory(activeSession, request, authorized.listing)
      if (current(id)) commit(result, activeSession)
    } catch (exception) {
      if (!current(id)) return
      retryRequest = request
      error.value = exception instanceof Error ? exception.message : deps.t('webdavLoadFailed')
    } finally {
      if (current(id)) loading.value = false
    }
  }

  function load(targetPath?: string) {
    if (targetPath !== undefined) return navigate({ path: targetPath })
    if (path.value) return navigate({ path: path.value })
    return navigate({ path: config.value ? loadWebdavPath(config.value) : '', restore: true })
  }

  async function connect(nextConfig: WebdavConfig) {
    if (disposed || connecting.value || loading.value) return
    const id = ++requestId
    const activeConfig = { ...nextConfig }
    connecting.value = true
    error.value = ''
    try {
      const result = await authorizeWebdav(activeConfig)
      if (!current(id)) return
      saveWebdavConfig(activeConfig)
      config.value = activeConfig
      const activeSession = remember(activeConfig, result)
      commit(result.listing, activeSession)
    } catch (exception) {
      if (!current(id)) return
      error.value = exception instanceof Error ? exception.message : deps.t('webdavLoadFailed')
    } finally {
      if (current(id)) connecting.value = false
    }
  }

  function disconnect() {
    requestId += 1
    session = null
    clearWebdavConfig()
    config.value = null
    token.value = ''
    entries.value = []
    root.value = ''
    path.value = ''
    error.value = ''
    retryRequest = null
    loading.value = false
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

  function refresh() { return load() }
  function retry() { if (retryRequest) return navigate(retryRequest) }

  const directoryParts = computed(() => relativeParts(root.value, path.value) ?? [])
  const breadcrumb = computed(() => [deps.t('webdavRoot'), ...directoryParts.value].join(' / '))
  const canGoUp = computed(() => directoryParts.value.length > 0)

  return {
    config, configured, token, checked, connecting, loading, error, path, entries,
    breadcrumb, canGoUp, check, connect, disconnect, load, enter, goUp, refresh, retry,
  }
}

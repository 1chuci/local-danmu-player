import type { DanmakuComment, PlaybackRecord, PlayerSettings, WebdavConfig } from '../types'

const SETTINGS_KEY = 'local-danmu-player:settings'
const HISTORY_KEY = 'local-danmu-player:history'
const WEBDAV_KEY = 'local-danmu-player:webdav'
const DB_NAME = 'local-danmu-player'
const COMMENTS_STORE = 'comments'
const DANMAKU_SETTINGS_VERSION = 3
type StoredSettings = Partial<PlayerSettings> & { danmakuSettingsVersion?: number }

export const defaultSettings: PlayerSettings = {
  language: 'zh-CN',
  danmakuEnabled: true,
  opacity: 0.9,
  fontSize: 20,
  speed: 12,
  danmakuArea: 25,
  autoNext: false,
  skipSeconds: 80,
}

export function loadSettings(): PlayerSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') as StoredSettings
    const isLegacyDanmakuSettings = stored.danmakuSettingsVersion !== DANMAKU_SETTINGS_VERSION
    const area = [25, 50, 75, 100].includes(Number(stored.danmakuArea))
      ? Number(stored.danmakuArea) as PlayerSettings['danmakuArea']
      : defaultSettings.danmakuArea
    return {
      ...defaultSettings,
      ...stored,
      fontSize: isLegacyDanmakuSettings && Number(stored.fontSize) === 18 ? defaultSettings.fontSize : Number(stored.fontSize) || defaultSettings.fontSize,
      speed: isLegacyDanmakuSettings && Number(stored.speed) === 8 ? defaultSettings.speed : Number(stored.speed) || defaultSettings.speed,
      danmakuArea: isLegacyDanmakuSettings ? defaultSettings.danmakuArea : area,
      autoNext: typeof stored.autoNext === 'boolean' ? stored.autoNext : defaultSettings.autoNext,
      language: stored.language === 'en-US' ? 'en-US' : 'zh-CN',
    }
  } catch {
    return { ...defaultSettings }
  }
}

export function saveSettings(settings: PlayerSettings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, danmakuSettingsVersion: DANMAKU_SETTINGS_VERSION }))
}

type StoredWebdav = WebdavConfig & { lastPath?: string }

function readStoredWebdav(): StoredWebdav | null {
  const parsed = JSON.parse(localStorage.getItem(WEBDAV_KEY) || 'null') as Partial<StoredWebdav> | null
  if (!parsed || typeof parsed.url !== 'string' || !parsed.url.trim()) return null
  return {
    url: parsed.url,
    username: typeof parsed.username === 'string' ? parsed.username : '',
    password: typeof parsed.password === 'string' ? parsed.password : '',
    lastPath: typeof parsed.lastPath === 'string' ? parsed.lastPath : undefined,
  }
}

export function sameWebdavConfig(a: WebdavConfig, b: WebdavConfig) {
  return a.url === b.url && a.username === b.username && a.password === b.password
}

export function loadWebdavConfig(): WebdavConfig | null {
  try {
    const stored = readStoredWebdav()
    return stored && { url: stored.url, username: stored.username, password: stored.password }
  } catch {
    return null
  }
}

export function loadWebdavPath(config: WebdavConfig): string {
  try {
    const stored = readStoredWebdav()
    return stored && sameWebdavConfig(stored, config) ? stored.lastPath ?? '' : ''
  } catch {
    return ''
  }
}

export function saveWebdavPath(config: WebdavConfig, path: string) {
  try {
    const stored = readStoredWebdav()
    // A listing from another tab or an older connection must not overwrite saved credentials.
    if (stored && sameWebdavConfig(stored, config) && (stored.lastPath ?? '') !== path) {
      localStorage.setItem(WEBDAV_KEY, JSON.stringify({ ...stored, lastPath: path || undefined }))
    }
  } catch {
    // Directory restoration is optional; a storage error must not undo successful navigation.
  }
}

export function saveWebdavConfig(config: WebdavConfig) {
  localStorage.setItem(WEBDAV_KEY, JSON.stringify(config))
}

export function clearWebdavConfig() {
  localStorage.removeItem(WEBDAV_KEY)
}

export function getRecord(key: string): PlaybackRecord | undefined {
  try {
    const records = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]') as PlaybackRecord[]
    return records.find((record) => record.key === key)
  } catch {
    return undefined
  }
}

export function saveRecord(record: PlaybackRecord) {
  let records: PlaybackRecord[] = []
  try {
    records = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')
  } catch {
    records = []
  }
  const next = [record, ...records.filter((item) => item.key !== record.key)]
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, 30)
  localStorage.setItem(HISTORY_KEY, JSON.stringify(next))
}

let databasePromise: Promise<IDBDatabase> | undefined

function openDatabase(): Promise<IDBDatabase> {
  if (!databasePromise) {
    databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(COMMENTS_STORE)) {
          request.result.createObjectStore(COMMENTS_STORE)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    databasePromise.catch(() => {
      databasePromise = undefined
    })
  }
  return databasePromise
}

export async function getCachedComments(episodeId: number) {
  const database = await openDatabase()
  return new Promise<{ comments: DanmakuComment[]; cachedAt: number } | undefined>((resolve, reject) => {
    const request = database.transaction(COMMENTS_STORE, 'readonly').objectStore(COMMENTS_STORE).get(episodeId)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function cacheComments(episodeId: number, comments: DanmakuComment[]) {
  const database = await openDatabase()
  const serializableComments = comments.map((comment) => ({
    id: Number(comment.id),
    time: Number(comment.time),
    mode: Number(comment.mode),
    color: String(comment.color),
    text: String(comment.text),
  }))
  return new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(COMMENTS_STORE, 'readwrite')
    transaction.objectStore(COMMENTS_STORE).put({ comments: serializableComments, cachedAt: Date.now() }, episodeId)
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
  })
}

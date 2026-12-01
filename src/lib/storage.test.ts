import { afterEach, describe, expect, it } from 'vitest'
import { clearWebdavConfig, defaultSettings, loadSettings, loadWebdavConfig, loadWebdavPath, saveSettings, saveWebdavConfig, saveWebdavPath } from './storage'

const values = new Map<string, string>()
const localStorageMock = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => values.set(key, value),
  removeItem: (key: string) => values.delete(key),
}

Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorageMock })

afterEach(() => values.clear())

describe('WebDAV directory restoration', () => {
  const config = { url: 'https://dav.example/dav/', username: 'viewer', password: 'secret' }

  it('keeps the directory local and exposes only credentials to authorization', () => {
    saveWebdavConfig(config)
    saveWebdavPath(config, '/dav/新番 #1')
    expect(loadWebdavPath(config)).toBe('/dav/新番 #1')
    expect(loadWebdavConfig()).toEqual(config)
    saveWebdavPath(config, '')
    expect(loadWebdavPath(config)).toBe('')
  })

  it('does not restore or rewrite a different connection’s directory', () => {
    const next = { ...config, password: 'different' }
    saveWebdavConfig(config)
    saveWebdavPath(config, '/dav/old')
    expect(loadWebdavPath(next)).toBe('')
    saveWebdavConfig(next)
    saveWebdavPath(config, '/dav/old')
    expect(loadWebdavConfig()).toEqual(next)
    expect(loadWebdavPath(next)).toBe('')
    saveWebdavPath(next, '/dav/new')
    clearWebdavConfig()
    saveWebdavPath(next, '/dav/new')
    expect(loadWebdavConfig()).toBeNull()
    expect(loadWebdavPath(next)).toBe('')
  })
})

describe('automatic next preference', () => {
  it('defaults to disabled', () => {
    expect(defaultSettings.autoNext).toBe(false)
    expect(loadSettings().autoNext).toBe(false)
  })

  it('persists a boolean value', () => {
    const settings = { ...defaultSettings, autoNext: true }
    saveSettings(settings)
    expect(loadSettings().autoNext).toBe(true)
  })

  it('ignores malformed stored values', () => {
    values.set('local-danmu-player:settings', JSON.stringify({ autoNext: 'yes' }))
    expect(loadSettings().autoNext).toBe(false)
  })
})

describe('Chinese-only interface', () => {
  it('normalizes a previously saved English preference to Chinese', () => {
    values.set('local-danmu-player:settings', JSON.stringify({ language: 'en-US' }))
    expect(loadSettings().language).toBe('zh-CN')
  })
})

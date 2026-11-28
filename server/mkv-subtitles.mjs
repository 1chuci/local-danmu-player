import { extractSubtitles, MkvParseError, RangeNotSupportedError } from '@cryguy/mkv-subtitle-extractor'
import { createWriteStream, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { probeMkvSubtitleMetadata } from './mkv-metadata.mjs'
import { joinSubtitleWork } from './subtitle-work.mjs'
import { Readable } from 'node:stream'
import { probeLocalFile, extractLocalFileSrt } from './ffmpeg.mjs'

// 轨道列表由 mkv-metadata 只读 SeekHead/Tracks；以下预算仅用于选轨后的正文。
// 单个1.5GB样片的正文曾读约29MB/919次Range，不代表其他MKV的开销。
// 没有字幕Cue的文件仍沿用预算超限后下载临时文件的既有正文回退。
const BUDGET_BYTES = 150 * 1024 * 1024
const BUDGET_MS = 120000

export class RangeBudgetExceededError extends Error {
  constructor() {
    super('字幕按需提取超出预算')
    this.code = 'RANGE_BUDGET_EXCEEDED'
  }
}

export function createRangeCachingFetcher(authHeader, options = {}) {
  const headers = authHeader ? { Authorization: authHeader } : {}
  const budgetBytes = options.budgetBytes ?? BUDGET_BYTES
  const budgetMs = options.budgetMs ?? BUDGET_MS
  let totalSize = null
  let downloadedBytes = 0
  const startedAt = Date.now()
  const cache = new Map() // "start-end" -> Uint8Array

  return async (url, init = {}) => {
    options.signal?.throwIfAborted()
    if (Date.now() - startedAt > budgetMs) throw new RangeBudgetExceededError()
    if (downloadedBytes > budgetBytes) throw new RangeBudgetExceededError()

    const rangeHeader = init.headers && (init.headers.Range || init.headers.range)
    const match = /bytes=(\d+)-(\d*)/i.exec(String(rangeHeader || ''))
    if (!match) {
      return fetch(url, { ...init, headers: { ...headers, ...(init.headers || {}) }, signal: options.signal || init.signal })
    }
    const start = Number(match[1])
    const requestedEnd = match[2] ? Number(match[2]) : (totalSize != null ? totalSize - 1 : start + 65536 - 1)
    const end = totalSize != null ? Math.min(requestedEnd, totalSize - 1) : requestedEnd

    const key = start + '-' + end
    let data = cache.get(key)
    if (!data) {
      const response = await fetch(url, {
        method: 'GET',
        headers: { ...headers, ...(init.headers || {}), Range: 'bytes=' + start + '-' + end },
        signal: AbortSignal.any([options.signal, init.signal, AbortSignal.timeout(120000)].filter(Boolean)),
      })
      if (response.status !== 206) return response
      const buffer = await response.arrayBuffer()
      data = new Uint8Array(buffer)
      downloadedBytes += data.length
      const contentRange = response.headers.get('content-range') || response.headers.get('Content-Range')
      const totalMatch = /bytes\s+\d+-\d+\/(\d+)/.exec(contentRange || '')
      if (totalMatch) totalSize = Number(totalMatch[1])
      if (cache.size >= 256) {
        const oldest = cache.keys().next().value
        cache.delete(oldest)
      }
      cache.set(key, data)
    }

    const total = totalSize != null ? totalSize : '*'
    return new Response(data, {
      status: 206,
      headers: {
        'Content-Range': 'bytes ' + start + '-' + (start + data.length - 1) + '/' + total,
        'Content-Length': String(data.length),
        'Accept-Ranges': 'bytes',
        'Content-Type': 'video/x-matroska',
      },
    })
  }
}

const CACHE_TTL = 5 * 60 * 1000
const CACHE_MAX = 20
const subtitleCache = new Map()
const metadataCache = new Map()
const metadataPending = new Map()
const extractionPending = new Map()
const METADATA_TTL = 30000
const CACHE_BYTES = 32 * 1024 * 1024

function sourceKey(url, authHeader) {
  return createHash('sha256').update(JSON.stringify([url, authHeader || ''])).digest('hex')
}

function putCache(cache, key, value, ttl) {
  const now = Date.now()
  for (const [id, item] of cache) if (now - item.fetchedAt >= ttl) cache.delete(id)
  cache.delete(key)
  cache.set(key, { ...value, fetchedAt: now })
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value)
}

async function obtainMetadata(url, authHeader, options = {}, fresh = false) {
  options.signal?.throwIfAborted()
  const key = sourceKey(url, authHeader)
  const cached = metadataCache.get(key)
  if (!fresh && cached && Date.now() - cached.fetchedAt < METADATA_TTL) {
    options.onDiagnostics?.({ durationMs: 0, requests: 0, bytes: 0, cacheHit: true })
    return cached
  }
  const entry = await joinSubtitleWork(metadataPending, key, options.signal, async signal => {
    const result = await probeMkvSubtitleMetadata(url, authHeader, { signal })
    signal.throwIfAborted()
    putCache(metadataCache, key, result, METADATA_TTL)
    return result
  })
  options.onDiagnostics?.({ ...entry.stats, cacheHit: false })
  return entry
}

function sourceChangedError() {
  return Object.assign(new Error('视频文件已变更，请重新检测字幕轨道'), { code: 'MKV_SOURCE_CHANGED', status: 409 })
}

function trackToSrt(track) {
  const raw = Buffer.from(track.output.subtitle).toString('utf8')
  if (track.type === 'srt') return raw
  if (track.type === 'ass' || track.type === 'ssa') return assToSrt(raw)
  if (track.type === 'vtt') return vttToSrt(raw)
  return raw
}

function readCache(key) {
  const entry = subtitleCache.get(key)
  if (!entry) return null
  if (Date.now() - entry.fetchedAt >= CACHE_TTL) {
    subtitleCache.delete(key)
    return null
  }
  return entry
}

function writeCache(key, entry) {
  const bytes = [...entry.srtByTrack.values()].reduce((sum, srt) => sum + Buffer.byteLength(srt), 0)
  if (bytes > CACHE_BYTES) return
  putCache(subtitleCache, key, { ...entry, bytes }, CACHE_TTL)
  let total = [...subtitleCache.values()].reduce((sum, item) => sum + item.bytes, 0)
  while (total > CACHE_BYTES) {
    const oldest = subtitleCache.keys().next().value
    total -= subtitleCache.get(oldest).bytes
    subtitleCache.delete(oldest)
  }
}

function toFriendlyError(error) {
  if (error instanceof RangeNotSupportedError) {
    const friendly = new Error('网盘不支持 HTTP Range 请求，无法按需提取内嵌字幕')
    friendly.code = 'RANGE_NOT_SUPPORTED'
    friendly.status = 502
    return friendly
  }
  if (error instanceof MkvParseError) {
    const friendly = new Error('MKV 字幕解析失败，请确认文件完整性或使用外置字幕')
    friendly.code = 'MKV_PARSE_FAILED'
    friendly.status = 502
    return friendly
  }
  return error
}

async function extractAll(url, authHeader, signal) {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  try {
    return await extractSubtitles(url, { fetch: createRangeCachingFetcher(authHeader, { signal: combined }), concurrency: 8 })
  } finally { controller.abort() }
}

function buildResult(result) {
  const tracks = result.map((track, index) => ({
    index,
    language: track.metadata?.language || 'und',
    codec: track.type,
    name: track.metadata?.trackName || '',
    trackNumber: track.metadata?.trackNumber,
  }))
  const srtByTrack = new Map()
  for (let i = 0; i < result.length; i += 1) srtByTrack.set(i, trackToSrt(result[i]))
  return { tracks, srtByTrack }
}

function trackNotFoundError() {
  const error = new Error('字幕轨道不存在')
  error.code = 'MKV_TRACK_NOT_FOUND'
  error.status = 404
  return error
}

async function downloadToTemp(url, authHeader, signal) {
  const headers = authHeader ? { Authorization: authHeader } : {}
  const response = await fetch(url, {
    method: 'GET',
    headers,
    redirect: 'follow',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3600000)]) : AbortSignal.timeout(3600000),
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    const error = new Error('网盘文件下载失败 (' + response.status + ')')
    error.status = response.status || 502
    throw error
  }
  const contentLength = Number(response.headers.get('content-length') || 0)
  if (contentLength > 20 * 1024 * 1024 * 1024) {
    await response.body.cancel().catch(() => {})
    const error = new Error('文件过大，无法完整下载以提取字幕')
    error.code = 'FILE_TOO_LARGE'
    error.status = 413
    throw error
  }
  const tmpPath = join(tmpdir(), 'danmaku-player-' + randomUUID() + '.mkv')
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tmpPath), { signal })
  } catch (error) {
    // Only our generated partial download is removed, never a user's file.
    try { unlinkSync(tmpPath) } catch { /* preserve original failure */ }
    throw error
  }
  return tmpPath
}

async function extractViaDownload(url, authHeader, signal, metadataTracks) {
  const filePath = await downloadToTemp(url, authHeader, signal)
  try {
    signal?.throwIfAborted()
    const detected = await probeLocalFile(filePath, signal)
    const srtByTrack = new Map()
    const tracks = metadataTracks.filter(track => track.supported !== false)
    for (const track of tracks) {
      signal?.throwIfAborted()
      // Metadata ordinals include bitmap subtitle streams; FFmpeg's 0:s:N
      // selector uses that same subtitle-only ordering. Skip bitmap conversion.
      srtByTrack.set(track.index, await extractLocalFileSrt(filePath, track.index, signal))
    }
    if (detected.length && tracks.some(track => track.index >= detected.length)) throw sourceChangedError()
    return {
      tracks,
      srtByTrack,
    }
  } finally {
    try { unlinkSync(filePath) } catch { /* 清理失败不影响结果 */ }
  }
}

async function obtainExtraction(url, authHeader, signal, metadataTracks) {
  try {
    const result = await extractAll(url, authHeader, signal)
    return buildResult(result)
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof RangeBudgetExceededError || error instanceof RangeNotSupportedError) {
      return extractViaDownload(url, authHeader, signal, metadataTracks)
    }
    throw error
  }
}

export async function listMkvSubtitleTracks(url, authHeader, options = {}) {
  const entry = await obtainMetadata(url, authHeader, options)
  return entry.tracks.map(track => ({ ...track, ...(entry.revision ? { sourceRevision: entry.revision } : {}) }))
}

export async function extractMkvSubtitleSrt(url, authHeader, trackIndex, options = {}) {
  try {
    if (!Number.isSafeInteger(trackIndex) || trackIndex < 0) throw trackNotFoundError()
    // A cached list is only a UI hint; validate current source before serving text.
    const metadata = await obtainMetadata(url, authHeader, options, true)
    const selected = metadata.tracks.find(track => track.index === trackIndex)
    if (!selected) throw trackNotFoundError()
    if ((options.expectedRevision && metadata.revision !== options.expectedRevision) ||
        (options.trackNumber != null && options.trackNumber !== selected.trackNumber)) throw sourceChangedError()
    if (selected.supported === false) {
      throw Object.assign(new Error('该内嵌字幕为不支持的格式，请使用文字或外置字幕'), { code: 'MKV_SUBTITLE_UNSUPPORTED', status: 422 })
    }
    const key = sourceKey(url, authHeader) + ':' + (metadata.revision || sourceKey(JSON.stringify(metadata.tracks), ''))
    let entry = metadata.revision ? readCache(key) : null
    if (!entry) {
      entry = await joinSubtitleWork(extractionPending, key, options.signal, async signal => {
        const result = await obtainExtraction(url, authHeader, signal, metadata.tracks)
        signal.throwIfAborted()
        for (const track of metadata.tracks) {
          if (track.supported === false) continue
          const extracted = result.tracks.find(item => item.index === track.index)
          if (!extracted || (extracted.trackNumber != null && extracted.trackNumber !== track.trackNumber)) throw sourceChangedError()
        }
        // Revalidate after extraction too: never cache mixed versions of a file.
        const current = await obtainMetadata(url, authHeader, { signal }, true)
        if (current.revision !== metadata.revision || JSON.stringify(current.tracks) !== JSON.stringify(metadata.tracks)) throw sourceChangedError()
        if (metadata.revision) writeCache(key, result)
        return result
      })
    }
    const srt = entry.srtByTrack.get(trackIndex)
    if (srt === undefined) throw trackNotFoundError()
    return srt
  } catch (error) {
    throw toFriendlyError(error)
  }
}

export function assTimeToSrt(timestamp) {
  const value = String(timestamp ?? '').trim().replace(',', '.')
  const parts = value.split(':')
  if (parts.length !== 3) return '00:00:00,000'
  const hours = Number(parts[0]) || 0
  const minutes = Number(parts[1]) || 0
  const secParts = parts[2].split('.')
  const seconds = Number(secParts[0]) || 0
  const fraction = secParts[1] || '0'
  let ms = 0
  if (fraction.length === 1) ms = Number(fraction) * 100
  else if (fraction.length === 2) ms = Number(fraction) * 10
  else ms = Number(fraction)
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return pad(hours) + ':' + pad(minutes) + ':' + pad(seconds) + ',' + String(ms).padStart(3, '0')
}

export function assTextToPlain(text) {
  let result = String(text ?? '')
  while (true) {
    const open = result.indexOf('{')
    if (open < 0) break
    const close = result.indexOf('}', open)
    if (close < 0) break
    result = result.slice(0, open) + result.slice(close + 1)
  }
  return result.split('\\N').join('\n').split('\\n').join('\n').split('\\h').join(' ').trim()
}

export function assToSrt(assText) {
  const cues = []
  let index = 1
  for (const raw of String(assText ?? '').split('\n')) {
    const line = raw.replace('\r', '')
    if (!line.startsWith('Dialogue:')) continue
    const content = line.slice('Dialogue:'.length).trim()
    const parts = content.split(',')
    if (parts.length < 10) continue
    const start = assTimeToSrt(parts[1])
    const end = assTimeToSrt(parts[2])
    const text = assTextToPlain(parts.slice(9).join(','))
    if (!text) continue
    cues.push(index + '\n' + start + ' --> ' + end + '\n' + text + '\n')
    index += 1
  }
  return cues.join('\n')
}

export function vttToSrt(vttText) {
  const lines = String(vttText ?? '').split('\n')
  const cues = []
  let index = 1
  let i = 0
  while (i < lines.length && !lines[i].includes('-->')) i += 1
  for (; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line.includes('-->')) continue
    const parts = line.split('-->').map((part) => part.trim())
    const start = parts[0].replace('.', ',')
    const end = parts[1].split(' ')[0].replace('.', ',')
    const textLines = []
    while (i + 1 < lines.length && lines[i + 1].trim() !== '') {
      i += 1
      const text = lines[i].trim()
      if (text && !text.includes('-->')) textLines.push(text)
    }
    if (!textLines.length) continue
    cues.push(index + '\n' + start + ' --> ' + end + '\n' + textLines.join('\n') + '\n')
    index += 1
  }
  return cues.join('\n')
}
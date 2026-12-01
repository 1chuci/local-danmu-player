<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import DanmakuOverlay from './components/DanmakuOverlay.vue'
import DanmakuSources from './components/DanmakuSources.vue'
import SubtitleOverlay from './components/SubtitleOverlay.vue'
import WebdavBrowser from './components/WebdavBrowser.vue'
import AppIcon from './components/AppIcon.vue'
import { ApiError, getConfig, matchVideo, matchWebdavVideo, searchEpisodes, webdavStreamUrl, diagnoseWebdavStream, webdavSubtitleFiles, webdavSubtitleFileText, webdavSubtitleTracks, webdavSubtitleSrt } from './lib/api'
import { demoComments } from './lib/danmaku'
import { translate } from './lib/i18n'
import { formatTime as time } from './lib/format'
import { getRecord, loadSettings, saveRecord, saveSettings } from './lib/storage'
import { useDanmaku } from './composables/useDanmaku'
import { useSubtitles } from './composables/useSubtitles'
import { collectDroppedFiles, groupFolderFiles, isSubtitleName, isVideoName, type FolderGroup } from './lib/localFiles'
import type { DanmakuComment, MatchResult, SearchAnime, SubtitleTrack, WebdavEntry } from './types'

const video = ref<HTMLVideoElement>()
const danmakuSources = ref<InstanceType<typeof DanmakuSources>>()
const frame = ref<HTMLElement>()
const input = ref<HTMLInputElement>()
const file = ref<File>()
const url = ref('')
const fileKey = ref('')
const hash = ref('')
const duration = ref(0)
const currentTime = ref(0)
const playing = ref(false)
const playbackRate = ref(1)
const volume = ref(1)
const muted = ref(false)
const loading = ref(false)
const configured = ref(false)
const notice = ref('')
const error = ref('')
const matches = ref<MatchResult[]>()
const matchItems = computed(() => matches.value || [])
const selected = ref<MatchResult>()
const keyword = ref('')
const searchResults = ref<SearchAnime[]>([])
const showSearch = ref(false)
const showSettings = ref(false)
const settingsDialog = ref<HTMLDialogElement>()
const folderDialog = ref<HTMLDialogElement>()
const showWebdav = ref(false)
const webdavSource = ref<{ name: string; path: string }>()
const webdavToken = ref('')
const webdavPlaylist = ref<WebdavEntry[]>([])
const manualDanmakuSource = ref(false)
const subtitleTracks = ref<SubtitleTrack[]>([])
const siblingSubtitleFiles = ref<WebdavEntry[]>([])
const siblingSubtitleLoading = ref(false)
const siblingSubtitleChecked = ref(false)
const subtitleTracksLoading = ref(false)
const subtitleTracksChecked = ref(false)
const subtitleTracksError = ref('')
const remoteSubtitleLoading = ref(false)
const activeSubtitleKey = ref('')
const isDragging = ref(false)
let dragDepth = 0
let subtitleTracksController: AbortController | undefined
let subtitleTextController: AbortController | undefined
let siblingSubtitleController: AbortController | undefined
let webdavReturnFocus: HTMLElement | null = null
let folderReturnFocus: HTMLElement | null = null
let settingsReturnFocus: HTMLElement | null = null

function cancelRemoteSubtitleText() {
  subtitleTextController?.abort()
  siblingSubtitleController?.abort()
  subtitleTextController = undefined
  siblingSubtitleController = undefined
  remoteSubtitleLoading.value = false
}

function cancelWebdavSubtitleRequests() {
  subtitleTracksController?.abort()
  subtitleTracksController = undefined
  cancelRemoteSubtitleText()
}

const showSubtitleMenu = ref(false)
const subtitleMenuWrap = ref<HTMLElement>()
const subtitleMenuButton = ref<HTMLButtonElement>()
const subtitleMenu = ref<HTMLElement>()
const subtitleMenuStyle = ref<Record<string, string>>({})
const playbackMenuWrap = ref<HTMLElement>()
const webFullscreen = ref(false)
const nativeFullscreen = ref(false)
const seeking = ref(false)
const hoverTime = ref<number | null>(null)
const hoverPercent = ref(0)
const controlsVisible = ref(true)
const showPlaybackRates = ref(false)
const settings = reactive(loadSettings())
const danmakuAreaOptions = [
  { value: 25, label: 'areaQuarter' },
  { value: 50, label: 'areaHalf' },
  { value: 75, label: 'areaThreeQuarters' },
  { value: 100, label: 'areaFull' },
]
const playbackRates = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 3.5, 4]
const playbackRateOptions = [...playbackRates].reverse()
let activePointerId: number | undefined
let timer: number | undefined
let identifyToken = 0
let searchRequest = 0
let lastProgressSave = 0
let metaReady = false
let playbackProbe: AbortController | undefined

function cancelPlaybackProbe() {
  playbackProbe?.abort()
  playbackProbe = undefined
}

function closePlayerMenus() {
  showPlaybackRates.value = false
  showSubtitleMenu.value = false
}

const language = computed(() => 'zh-CN' as const)
const t = (key: string, params: Record<string, string | number> = {}) => translate(language.value, key, params)
const demoMode = computed(() => !configured.value)
const title = computed(() => selected.value
  ? selected.value.animeTitle + ' - ' + (selected.value.episodeTitle || t('episode', { number: '?' }))
  : webdavSource.value?.name || file.value?.name || t('noVideoSelected'))
const progress = computed(() => duration.value ? currentTime.value / duration.value * 100 : 0)
const toast = (message: string) => {
  notice.value = message
  clearTimeout(timer)
  timer = window.setTimeout(() => { notice.value = '' }, 4500)
}
const applyLanguage = () => {
  document.documentElement.lang = language.value
  saveSettings(settings)
}
const rangeProgress = (value: number, minimum: number, maximum: number) =>
  `${Math.round(Math.max(0, Math.min(1, (value - minimum) / (maximum - minimum))) * 100)}%`

const setError = (message: string) => { error.value = message }
const subtitleInput = ref<HTMLInputElement>()
const folderInput = ref<HTMLInputElement>()
const folderVideos = ref<File[]>([])
let folderGroup: FolderGroup = { videos: [], subtitlesByBase: new Map() }
const { comments, commentsLoading, loadComments, resetComments } = useDanmaku({ t, toast, onError: setError })
const { subtitles, subtitleEnabled, subtitleLoading, loadEmbeddedSubtitles, loadExternalSubtitleFile, loadSrtText, reset: resetSubtitles } = useSubtitles({ t, toast, onError: setError })

function syncNativeFullscreen() {
  nativeFullscreen.value = document.fullscreenElement === frame.value
}

async function toggleNativeFullscreen() {
  if (!frame.value) return
  closePlayerMenus()
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else if (frame.value.requestFullscreen) await frame.value.requestFullscreen()
    else toast(t('fullscreenUnavailable'))
  } catch {
    toast(t('fullscreenUnavailable'))
  }
}

function toggleWebFullscreen() {
  if (!url.value) return
  closePlayerMenus()
  webFullscreen.value = !webFullscreen.value
  document.body.style.overflow = webFullscreen.value ? 'hidden' : ''
}

function hashFile(videoFile: File) {
  return new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL('./lib/hashWorker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (event: MessageEvent<string>) => {
      worker.terminate()
      resolve(event.data)
    }
    worker.onerror = (event) => {
      worker.terminate()
      reject(new Error(event.message || '哈希计算失败'))
    }
    videoFile.slice(0, 16 * 1024 * 1024).arrayBuffer()
      .then((buffer) => worker.postMessage(buffer, [buffer]))
      .catch((exception) => {
        worker.terminate()
        reject(exception)
      })
  })
}

async function choose(videoFile?: File) {
  if (!videoFile || (!videoFile.type.startsWith('video/') && !/\.(mkv|mp4|webm|avi|mov|m4v|ts)$/i.test(videoFile.name))) {
    error.value = t('chooseVideoError')
    return
  }
  error.value = ''
  cancelPlaybackProbe()
  cancelWebdavSubtitleRequests()
  persistProgress()
  if (url.value) URL.revokeObjectURL(url.value)
  file.value = videoFile
  webdavSource.value = undefined
  webdavToken.value = ''
  webdavPlaylist.value = []
  subtitleTracks.value = []
  subtitleTracksLoading.value = false
  subtitleTracksChecked.value = false
  subtitleTracksError.value = ''
  activeSubtitleKey.value = ''
  hoverTime.value = null
  closePlayerMenus()
  metaReady = false
  url.value = URL.createObjectURL(videoFile)
  fileKey.value = videoFile.name + ':' + videoFile.size + ':' + videoFile.lastModified
  hash.value = ''
  duration.value = 0
  currentTime.value = 0
  playbackRate.value = 1
  matches.value = []
  selected.value = undefined
  manualDanmakuSource.value = false
  resetComments(demoMode.value ? [...demoComments] : [])
  loading.value = false
  resetSubtitles()
  identifyToken += 1
  await nextTick()
  video.value?.load()
  frame.value?.focus({ preventScroll: true })
}

async function metadata() {
  duration.value = video.value?.duration || 0
  metaReady = true
  if (video.value) {
    video.value.playbackRate = playbackRate.value
    video.value.volume = volume.value
    video.value.muted = muted.value
  }
  const record = fileKey.value ? getRecord(fileKey.value) : undefined
  if (record && record.currentTime > 5 && record.currentTime < duration.value - 5 && video.value) {
    video.value.currentTime = record.currentTime
    currentTime.value = record.currentTime
    toast(t('resumedAt', { time: time(record.currentTime) }))
  }
  if (file.value && !hash.value) {
    const videoFile = file.value
    const token = identifyToken
    loading.value = true
    try {
      const fileHash = await hashFile(videoFile)
      if (token !== identifyToken || file.value !== videoFile) return
      hash.value = fileHash
      if (configured.value) await identify()
      else toast(t('configureForLive'))
    } catch (exception) {
      if (token === identifyToken) error.value = exception instanceof Error ? exception.message : t('identificationFailed')
    } finally {
      if (token === identifyToken) loading.value = false
    }
  }
  if (webdavSource.value && !matchItems.value.length) {
    if (configured.value) void identifyRemote()
    else toast(t('configureForLive'))
  }
  // Embedded extraction is intentionally user-triggered from the CC control.
  // A folder may contain a matching external subtitle; auto-extracting here
  // can race with that load and wastefully block the external file.
  if (webdavSource.value && webdavToken.value && !subtitleTracksChecked.value) {
    void loadSubtitleTracks()
  }
}

async function identify() {
  if (!file.value || !hash.value) return
  const videoFile = file.value
  const fileHash = hash.value
  const token = identifyToken
  const result = await matchVideo({ fileName: videoFile.name, fileHash, fileSize: videoFile.size, videoDuration: duration.value })
  if (token !== identifyToken || file.value !== videoFile) return
  matches.value = result.matches || []
  if (result.isMatched && matchItems.value.length === 1) {
    await select(matchItems.value[0], true)
    toast(t('exactMatchFound'))
  } else {
    toast(matchItems.value.length ? t('possibleMatches', { count: matchItems.value.length }) : t('noMatch'))
  }
}

async function identifyRemote() {
  if (!webdavSource.value) return
  const source = webdavSource.value
  const token = identifyToken
  loading.value = true
  try {
    const result = await matchWebdavVideo({ fileName: source.name })
    if (token !== identifyToken || webdavSource.value !== source) return
    matches.value = result.matches || []
    if (result.isMatched && matchItems.value.length === 1) {
      await select(matchItems.value[0], true)
      toast(t('exactMatchFound'))
    } else {
      toast(matchItems.value.length ? t('possibleMatches', { count: matchItems.value.length }) : t('noMatch'))
    }
  } catch (exception) {
    if (token === identifyToken) error.value = exception instanceof Error ? exception.message : t('identificationFailed')
  } finally {
    if (token === identifyToken) loading.value = false
  }
}

async function select(match?: MatchResult, automatic = false) {
  if (!match || (automatic && manualDanmakuSource.value)) return
  manualDanmakuSource.value = false
  const sourceId = identifyToken
  selected.value = match
  await loadComments(match.episodeId)
  if (sourceId === identifyToken && selected.value === match && fileKey.value) {
    saveRecord({ key: fileKey.value, fileName: webdavSource.value?.name || file.value?.name || '', fileSize: file.value?.size || 0, currentTime: currentTime.value, duration: duration.value, episodeId: match.episodeId, animeTitle: match.animeTitle, episodeTitle: match.episodeTitle, updatedAt: Date.now() })
  }
}

function applyManualDanmaku(loaded: DanmakuComment[], label: string) {
  manualDanmakuSource.value = true
  selected.value = undefined
  resetComments(loaded)
  toast(label)
}

async function openWebdav(event?: Event) {
  webdavReturnFocus = (event?.currentTarget as HTMLElement | null) ?? (document.activeElement as HTMLElement | null)
  closePlayerMenus()
  if (document.fullscreenElement) {
    try { await document.exitFullscreen() } catch { /* ignore */ }
  }
  showWebdav.value = true
}

function closeWebdav(restoreFocus = true) {
  showWebdav.value = false
  const target = webdavReturnFocus
  webdavReturnFocus = null
  if (restoreFocus && target) void nextTick(() => target.focus())
}

function chooseRemote(entry: WebdavEntry, token: string, playlist: WebdavEntry[]) {
  webdavPlaylist.value = playlist.some((item) => item.path === entry.path) ? playlist : []
  webdavReturnFocus = null
  return openRemoteVideo(entry, token)
}

function playWebdavEpisode(entry: WebdavEntry) {
  if (!webdavToken.value || entry.path === webdavSource.value?.path) return
  void openRemoteVideo(entry, webdavToken.value, true)
}

async function openRemoteVideo(entry: WebdavEntry, token: string, autoplay = false) {
  error.value = ''
  cancelPlaybackProbe()
  cancelWebdavSubtitleRequests()
  persistProgress()
  if (url.value) URL.revokeObjectURL(url.value)
  file.value = undefined
  webdavSource.value = { name: entry.name, path: entry.path }
  webdavToken.value = token
  subtitleTracks.value = []
  subtitleTracksLoading.value = false
  siblingSubtitleFiles.value = []
  siblingSubtitleChecked.value = false
  siblingSubtitleLoading.value = false
  subtitleTracksChecked.value = false
  subtitleTracksError.value = ''
  activeSubtitleKey.value = ''
  hoverTime.value = null
  closePlayerMenus()
  metaReady = false
  url.value = webdavStreamUrl(token, entry.path)
  fileKey.value = 'webdav:' + entry.path
  hash.value = ''
  duration.value = 0
  currentTime.value = 0
  playbackRate.value = 1
  matches.value = []
  selected.value = undefined
  manualDanmakuSource.value = false
  resetComments(demoMode.value ? [...demoComments] : [])
  loading.value = false
  resetSubtitles()
  const requestId = ++identifyToken
  showWebdav.value = false
  await nextTick()
  if (requestId !== identifyToken || !video.value) return
  video.value.load()
  frame.value?.focus({ preventScroll: true })
  if (autoplay) void video.value.play().catch(() => { /* The user can retry with the play control. */ })
}

async function search() {
  if (keyword.value.trim().length < 2) {
    error.value = t('searchMin')
    return
  }
  const requestId = ++searchRequest
  loading.value = true
  try {
    const result = await searchEpisodes(keyword.value.trim())
    if (requestId !== searchRequest) return
    searchResults.value = result.animes || []
  } catch (exception) {
    if (requestId !== searchRequest) return
    error.value = exception instanceof Error ? exception.message : t('searchFailed')
  } finally {
    if (requestId === searchRequest) loading.value = false
  }
}

async function chooseEpisode(anime: SearchAnime, episode: SearchAnime['episodes'][number]) {
  await select({ episodeId: episode.episodeId, animeId: anime.animeId, animeTitle: anime.animeTitle, episodeTitle: episode.episodeTitle, shift: 0 })
  showSearch.value = false
}

function toggle() {
  closePlayerMenus()
  if (!video.value || !url.value) return
  video.value.paused ? video.value.play().catch(() => {}) : video.value.pause()
}

function playNextEpisode() {
  paused()
  if (!settings.autoNext || !webdavSource.value) return
  const index = webdavPlaylist.value.findIndex((entry) => entry.path === webdavSource.value?.path)
  if (index < 0) return
  const next = webdavPlaylist.value[index + 1]
  if (next) playWebdavEpisode(next)
}

function setPlaybackRate(rate: number) {
  const next = Number.isFinite(rate) && playbackRates.some((value) => value === rate) ? rate : 1
  playbackRate.value = next
  if (video.value && video.value.playbackRate !== next) video.value.playbackRate = next
}

function selectPlaybackRate(rate: number) {
  setPlaybackRate(rate)
  showPlaybackRates.value = false
}

function togglePlaybackRates() {
  showSubtitleMenu.value = false
  showPlaybackRates.value = !showPlaybackRates.value
}

function revealControls() {
  controlsVisible.value = true
}

function hideControls() {
  if (showPlaybackRates.value || showSubtitleMenu.value) return
  controlsVisible.value = false
}

function syncPlaybackRate() {
  playbackRate.value = video.value?.playbackRate || 1
}

function toggleMute() {
  muted.value = !muted.value
  if (video.value) video.value.muted = muted.value
}

function toggleDanmaku() {
  settings.danmakuEnabled = !settings.danmakuEnabled
  saveSettings(settings)
}

async function chooseSubtitleFile(event: Event) {
  const target = event.target as HTMLInputElement
  const chosen = target.files?.[0]
  target.value = ''
  if (!chosen) return
  cancelRemoteSubtitleText()
  await loadExternalSubtitleFile(chosen)
  if (subtitles.value.length) activeSubtitleKey.value = 'local'
}

async function handleSubtitleClick() {
  if (subtitles.value.length) {
    subtitleEnabled.value = !subtitleEnabled.value
    return
  }
  if (webdavSource.value) {
    toggleSubtitleMenu()
    return
  }
  if (file.value) {
    await loadEmbeddedSubtitles(file.value)
    if (subtitles.value.length) activeSubtitleKey.value = 'embedded-local'
  } else {
    subtitleInput.value?.click()
  }
}

async function loadLocalEmbeddedFromMenu() {
  if (!file.value) return
  showSubtitleMenu.value = false
  await loadEmbeddedSubtitles(file.value)
  if (subtitles.value.length) activeSubtitleKey.value = 'embedded-local'
}

function positionSubtitleMenu() {
  const button = subtitleMenuButton.value
  const menu = subtitleMenu.value
  if (!button || !menu) return
  const anchor = button.getBoundingClientRect()
  const width = menu.offsetWidth
  const height = menu.offsetHeight
  const gap = 10
  const left = Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12))
  const above = anchor.top - height - gap
  const top = Math.max(12, Math.min(above >= 12 ? above : anchor.bottom + gap, window.innerHeight - height - 12))
  subtitleMenuStyle.value = { left: left + 'px', top: top + 'px' }
}

function toggleSubtitleMenu() {
  showPlaybackRates.value = false
  showSubtitleMenu.value = !showSubtitleMenu.value
  if (showSubtitleMenu.value) {
    void nextTick(positionSubtitleMenu)
    if (webdavSource.value && !siblingSubtitleChecked.value) void loadWebdavSiblingSubtitles()
    if (webdavSource.value && !subtitleTracksChecked.value && !subtitleTracksError.value) void loadSubtitleTracks()
  }
}

function trackLabel(track: SubtitleTrack) {
  const name = track.name?.trim()
  const lang = track.language && track.language !== 'und' ? ' · ' + track.language : ''
  const codec = track.codec ? ' · ' + track.codec : ''
  const label = name ? name + lang : t('subtitleTrack') + ' ' + (track.index + 1) + lang + codec
  return track.supported === false ? label + ' · ' + t('unsupportedSubtitleTrack') : label
}

async function loadSubtitleTracks() {
  if (!webdavSource.value || !webdavToken.value || subtitleTracksLoading.value) return
  const source = webdavSource.value
  const token = webdavToken.value
  const requestToken = identifyToken
  const controller = new AbortController()
  subtitleTracksController = controller
  subtitleTracksLoading.value = true
  subtitleTracksChecked.value = false
  subtitleTracksError.value = ''
  try {
    const result = await webdavSubtitleTracks(token, source.path, controller.signal)
    if (controller.signal.aborted || requestToken !== identifyToken || webdavSource.value !== source) return
    subtitleTracks.value = result.tracks || []
    subtitleTracksChecked.value = true
  } catch (exception) {
    if (!controller.signal.aborted && requestToken === identifyToken && webdavSource.value === source) {
      subtitleTracks.value = []
      subtitleTracksError.value = exception instanceof Error ? exception.message : t('subtitleFailed')
    }
  } finally {
    if (subtitleTracksController === controller) subtitleTracksController = undefined
    if (!controller.signal.aborted && requestToken === identifyToken) {
      subtitleTracksLoading.value = false
      if (showSubtitleMenu.value) void nextTick(positionSubtitleMenu)
    }
  }
}

async function loadWebdavSiblingSubtitles() {
  if (!webdavSource.value || !webdavToken.value || siblingSubtitleLoading.value) return
  const source = webdavSource.value
  const token = webdavToken.value
  const requestToken = identifyToken
  siblingSubtitleLoading.value = true
  siblingSubtitleChecked.value = true
  try {
    const result = await webdavSubtitleFiles(token, source.path)
    if (requestToken === identifyToken && webdavSource.value === source) siblingSubtitleFiles.value = result.entries || []
  } catch (exception) {
    if (requestToken === identifyToken) {
      siblingSubtitleChecked.value = false
      error.value = exception instanceof Error ? exception.message : t('subtitleFailed')
    }
  } finally {
    if (requestToken === identifyToken) {
      siblingSubtitleLoading.value = false
      if (showSubtitleMenu.value) void nextTick(positionSubtitleMenu)
    }
  }
}

async function pickWebdavSiblingSubtitle(entry: WebdavEntry) {
  if (!webdavToken.value || !webdavSource.value) return
  const source = webdavSource.value
  const token = webdavToken.value
  cancelRemoteSubtitleText()
  const controller = new AbortController()
  siblingSubtitleController = controller
  showSubtitleMenu.value = false
  try {
    const text = await webdavSubtitleFileText(token, entry.path, controller.signal)
    if (controller.signal.aborted || siblingSubtitleController !== controller || webdavSource.value !== source) return
    siblingSubtitleController = undefined
    await loadExternalSubtitleFile(new File([text], entry.name, { type: 'text/plain' }))
    if (subtitles.value.length) activeSubtitleKey.value = 'sibling:' + entry.path
  } catch (exception) {
    if (!controller.signal.aborted && webdavSource.value === source) error.value = exception instanceof Error ? exception.message : t('subtitleFailed')
  } finally {
    if (siblingSubtitleController === controller) siblingSubtitleController = undefined
  }
}

async function pickSubtitleTrack(track: SubtitleTrack) {
  if (!webdavSource.value || !webdavToken.value || track.supported === false) return
  const source = webdavSource.value
  cancelRemoteSubtitleText()
  const controller = new AbortController()
  subtitleTextController = controller
  remoteSubtitleLoading.value = true
  showSubtitleMenu.value = false
  try {
    const srt = await webdavSubtitleSrt(webdavToken.value, source.path, track.index, {
      signal: controller.signal, trackNumber: track.trackNumber, sourceRevision: track.sourceRevision,
    })
    if (!controller.signal.aborted && webdavSource.value === source) {
      await loadSrtText(srt)
      if (subtitles.value.length) activeSubtitleKey.value = 'track:' + track.index
    }
  } catch (exception) {
    if (!controller.signal.aborted && webdavSource.value === source) {
      error.value = exception instanceof Error ? exception.message : t('subtitleFailed')
      if (exception instanceof ApiError && exception.code === 'MKV_SOURCE_CHANGED') {
        subtitleTracks.value = []
        subtitleTracksChecked.value = false
        void loadSubtitleTracks()
      }
    }
  } finally {
    if (subtitleTextController === controller) {
      subtitleTextController = undefined
      remoteSubtitleLoading.value = false
    }
  }
}

function closeFolderDialog(restoreFocus = true) {
  if (folderDialog.value?.open) folderDialog.value.close()
  folderVideos.value = []
  const target = folderReturnFocus
  folderReturnFocus = null
  if (restoreFocus && target) void nextTick(() => target.focus())
}

async function pickLocalVideo(videoFile: File) {
  closeFolderDialog(false)
  await choose(videoFile)
}

async function openFolderFiles(files: File[]) {
  folderGroup = groupFolderFiles(files)
  if (!folderGroup.videos.length) {
    error.value = t('noVideoInFolder')
    return
  }
  if (folderGroup.videos.length === 1) {
    void pickLocalVideo(folderGroup.videos[0])
    return
  }
  folderReturnFocus = document.activeElement as HTMLElement | null
  folderVideos.value = folderGroup.videos
  await nextTick()
  if (folderDialog.value && typeof folderDialog.value.showModal === 'function' && !folderDialog.value.open) {
    folderDialog.value.showModal()
  }
}

function chooseFolderFromInput(event: Event) {
  const target = event.target as HTMLInputElement
  void openFolderFiles(Array.from(target.files || []))
  target.value = ''
}

function changeVolume(event: Event) {
  const next = Math.max(0, Math.min(1, Number((event.target as HTMLInputElement).value)))
  volume.value = next
  muted.value = next === 0
  if (video.value) {
    video.value.volume = next
    video.value.muted = muted.value
  }
}

function updateHoverPreview(clientX: number, track: HTMLElement) {
  if (!duration.value || !track.clientWidth) return
  const ratio = Math.max(0, Math.min(1, (clientX - track.getBoundingClientRect().left) / track.clientWidth))
  hoverPercent.value = Math.max(3, Math.min(97, ratio * 100))
  hoverTime.value = ratio * duration.value
}

function clearHoverPreview() {
  if (!seeking.value) hoverTime.value = null
}

function seekAt(clientX: number, track: HTMLElement) {
  if (!video.value || !duration.value || !track.clientWidth) return
  const ratio = Math.max(0, Math.min(1, (clientX - track.getBoundingClientRect().left) / track.clientWidth))
  video.value.currentTime = ratio * duration.value
  updateHoverPreview(clientX, track)
}

function seek(event: MouseEvent) {
  seekAt(event.clientX, event.currentTarget as HTMLElement)
}

function startSeek(event: PointerEvent) {
  if (!video.value || !duration.value) return
  const track = event.currentTarget as HTMLElement
  activePointerId = event.pointerId
  seeking.value = true
  track.setPointerCapture(event.pointerId)
  seekAt(event.clientX, track)
  event.preventDefault()
}

function moveSeek(event: PointerEvent) {
  const track = event.currentTarget as HTMLElement
  updateHoverPreview(event.clientX, track)
  if (!seeking.value || event.pointerId !== activePointerId) return
  seekAt(event.clientX, track)
}

function endSeek(event: PointerEvent) {
  if (!seeking.value || event.pointerId !== activePointerId) return
  const track = event.currentTarget as HTMLElement
  seeking.value = false
  activePointerId = undefined
  hoverTime.value = null
  if (track.hasPointerCapture(event.pointerId)) track.releasePointerCapture(event.pointerId)
}

function skip() {
  if (video.value) {
    video.value.currentTime = Math.min(duration.value, video.value.currentTime + settings.skipSeconds)
    toast(t('skipped', { count: settings.skipSeconds }))
  }
}

function seekBy(seconds: number) {
  if (!video.value || !duration.value) return
  video.value.currentTime = Math.max(0, Math.min(duration.value, video.value.currentTime + seconds))
}

function persistProgress() {
  if (!metaReady || !fileKey.value) return
  saveRecord({ key: fileKey.value, fileName: webdavSource.value?.name || file.value?.name || '', fileSize: file.value?.size || 0, currentTime: currentTime.value, duration: duration.value, episodeId: selected.value?.episodeId, animeTitle: selected.value?.animeTitle, episodeTitle: selected.value?.episodeTitle, updatedAt: Date.now() })
}

function update() {
  currentTime.value = video.value?.currentTime || 0
  const now = Date.now()
  if (now - lastProgressSave > 5000) {
    persistProgress()
    lastProgressSave = now
  }
}

function paused() {
  playing.value = false
  persistProgress()
}

function handleDragEnter(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return
  dragDepth += 1
  isDragging.value = true
}

function handleDragLeave(event: DragEvent) {
  if (!event.dataTransfer?.types.includes('Files')) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) isDragging.value = false
}

async function drop(event: DragEvent) {
  event.preventDefault()
  dragDepth = 0
  isDragging.value = false
  const files = await collectDroppedFiles(event.dataTransfer)
  if (files.length) {
    const videos = files.filter((item) => isVideoName(item.name))
    const subs = files.filter((item) => isSubtitleName(item.name))
    if (videos.length) {
      await openFolderFiles(files)
      return
    }
    if (subs.length === 1) {
      cancelRemoteSubtitleText()
      await loadExternalSubtitleFile(subs[0])
      if (subtitles.value.length) activeSubtitleKey.value = 'local'
      return
    }
    const xml = files.find((item) => /\.xml$/i.test(item.name))
    if (xml) {
      await danmakuSources.value?.importXmlFile(xml)
      return
    }
    if (files.length === 1) {
      await choose(files[0])
      return
    }
  }
  await choose(event.dataTransfer?.files?.[0])
}

function handleGlobalPointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (!target) return
  if (showPlaybackRates.value && !playbackMenuWrap.value?.contains(target)) {
    showPlaybackRates.value = false
  }
  if (showSubtitleMenu.value && !subtitleMenuWrap.value?.contains(target)) {
    showSubtitleMenu.value = false
  }
}

function handleKeydown(event: KeyboardEvent) {
  if (showSettings.value || showWebdav.value || folderVideos.value.length > 0) return
  if (event.key === 'Escape') {
    if (showSubtitleMenu.value || showPlaybackRates.value) {
      closePlayerMenus()
      return
    }
    if (webFullscreen.value) toggleWebFullscreen()
    if (document.fullscreenElement) void document.exitFullscreen()
    return
  }
  const target = event.target as HTMLElement | null
  if (target && ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return
  if (!url.value || event.ctrlKey || event.altKey || event.metaKey) return

  switch (event.code) {
    case 'Space':
      event.preventDefault()
      toggle()
      break
    case 'ArrowLeft':
      event.preventDefault()
      seekBy(-5)
      break
    case 'ArrowRight':
      event.preventDefault()
      seekBy(5)
      break
    case 'KeyJ':
      event.preventDefault()
      seekBy(-10)
      break
    case 'KeyL':
      event.preventDefault()
      seekBy(10)
      break
    case 'KeyK':
      event.preventDefault()
      toggle()
      break
    case 'KeyF':
      event.preventDefault()
      void toggleNativeFullscreen()
      break
    case 'KeyW':
      event.preventDefault()
      toggleWebFullscreen()
      break
    case 'KeyM':
      event.preventDefault()
      toggleDanmaku()
      break
    case 'Home':
      event.preventDefault()
      if (video.value) video.value.currentTime = 0
      break
    case 'End':
      event.preventDefault()
      if (video.value) video.value.currentTime = duration.value
      break
  }
}

async function handlePlaybackError() {
  const media = video.value
  // Ignore canceled loads and events still associated with the previous video.
  if (!media?.error || media.error.code === 1) return
  if (media.currentSrc && media.currentSrc !== new URL(url.value, window.location.href).href) return
  const source = webdavSource.value
  const token = webdavToken.value
  if (!source || !token || playbackProbe) return
  const controller = new AbortController()
  playbackProbe = controller
  try {
    await diagnoseWebdavStream(token, source.path, controller.signal)
    if (webdavSource.value === source) error.value = t('webdavPlaybackFailed')
  } catch (exception) {
    if (!controller.signal.aborted && webdavSource.value === source) {
      error.value = exception instanceof Error ? exception.message : t('webdavPlaybackFailed')
    }
  } finally {
    if (playbackProbe === controller) playbackProbe = undefined
  }
}

async function openSettings(event?: Event) {
  if (showSettings.value) return
  settingsReturnFocus = (event?.currentTarget as HTMLElement | null) ?? (document.activeElement as HTMLElement | null)
  closePlayerMenus()
  if (document.fullscreenElement) {
    try { await document.exitFullscreen() } catch { /* ignore */ }
  }
  showSettings.value = true
  await nextTick()
  settingsDialog.value?.showModal()
}

function closeSettings() {
  settingsDialog.value?.close()
  showSettings.value = false
  const target = settingsReturnFocus
  settingsReturnFocus = null
  if (target) void nextTick(() => target.focus())
}

function save() {
  saveSettings(settings)
  closeSettings()
  applyLanguage()
  toast(t('settingsSaved'))
}

onMounted(async () => {
  applyLanguage()
  window.addEventListener('keydown', handleKeydown)
  window.addEventListener('pointerdown', handleGlobalPointerDown)
  window.addEventListener('resize', positionSubtitleMenu)
  window.addEventListener('scroll', positionSubtitleMenu, true)
  window.addEventListener('beforeunload', persistProgress)
  document.addEventListener('fullscreenchange', syncNativeFullscreen)
  try {
    configured.value = (await getConfig()).dandanplayConfigured
  } catch {
    configured.value = false
  }
})

onBeforeUnmount(() => {
  cancelPlaybackProbe()
  cancelWebdavSubtitleRequests()
  if (url.value) URL.revokeObjectURL(url.value)
  window.removeEventListener('keydown', handleKeydown)
  window.removeEventListener('pointerdown', handleGlobalPointerDown)
  window.removeEventListener('resize', positionSubtitleMenu)
  window.removeEventListener('scroll', positionSubtitleMenu, true)
  window.removeEventListener('beforeunload', persistProgress)
  document.removeEventListener('fullscreenchange', syncNativeFullscreen)
  document.body.style.overflow = ''
  clearTimeout(timer)
})
</script>

<template>
  <div class="ambient-canvas" aria-hidden="true">
    <span class="ambient-orb orb-sky" />
    <span class="ambient-orb orb-indigo" />
    <span class="ambient-orb orb-mint" />
  </div>

  <main class="app" :class="{ 'is-dragging': isDragging }" @dragenter="handleDragEnter" @dragleave="handleDragLeave" @dragover.prevent @drop="drop">
    <header class="glass-header">
      <div class="brand">
        <b><AppIcon name="play" /></b>
        <span>{{ t('localDanmuPlayer') }}<small>LIQUID GLASS CINEMA</small></span>
      </div>
      <div class="header-actions">
        <i :class="{ live: !demoMode }"><span class="status-dot" aria-hidden="true" />{{ demoMode ? t('demoMode') : t('apiConnected') }}</i>
        <button class="header-settings" type="button" :aria-label="t('playerSettings')" :title="t('playerSettings')" @click="openSettings">
          <AppIcon name="settings" />
        </button>
      </div>
    </header>

    <section class="layout">
      <div class="player">
        <div v-if="!file && !webdavSource" class="drop glass-surface" :class="{ 'drag-active': isDragging }">
          <span class="eyebrow">{{ t('yourCinema') }}</span>
          <strong class="drop-icon"><AppIcon name="video" /></strong>
          <h1>{{ isDragging ? t('dropReleaseHere') : t('startWatching') }}</h1>
          <p>{{ t('dropVideoHere') }}</p>
          <div class="source-actions">
            <button class="primary" type="button" @click="input?.click()"><AppIcon name="video" />{{ t('chooseVideo') }}</button>
            <button class="outline" type="button" @click="folderInput?.click()"><AppIcon name="folder" />{{ t('openFolder') }}</button>
            <button class="outline" type="button" @click="openWebdav($event)"><AppIcon name="cloud" />{{ t('webdavOpen') }}</button>
          </div>
          <div class="drop-features">
            <span><AppIcon name="subtitles" />ASS / SRT / VTT</span>
            <span><AppIcon name="shield" />{{ t('videoReadLocally') }}</span>
          </div>
        </div>

        <div
          v-else
          ref="frame"
          class="frame"
          tabindex="-1"
          :class="{ 'web-fullscreen': webFullscreen }"
          @mouseenter="revealControls"
          @mousemove="revealControls"
          @mouseleave="hideControls"
        >
          <video
            ref="video"
            :src="url"
            @loadedmetadata="metadata"
            @error="handlePlaybackError"
            @timeupdate="update"
            @play="playing = true"
            @pause="paused"
            @ended="playNextEpisode"
            @ratechange="syncPlaybackRate"
            @click="toggle"
          />
          <SubtitleOverlay :cues="subtitles" :current-time="currentTime" :enabled="subtitleEnabled" />
          <DanmakuOverlay :comments="comments" :media="video" :enabled="settings.danmakuEnabled" :opacity="settings.opacity" :font-size="settings.fontSize" :speed="settings.speed" :area="settings.danmakuArea" />

          <div v-if="remoteSubtitleLoading" class="player-status-pill" role="status">{{ t('extractingSubtitleTrack') }}</div>

          <button v-if="!playing && !currentTime" class="bigplay" type="button" :aria-label="t('play')" @click="toggle">
            <AppIcon name="play" />
          </button>

          <div class="controls" :class="{ 'is-hidden': !controlsVisible }" @click="closePlayerMenus">
            <div
              class="track"
              :class="{ 'is-seeking': seeking }"
              @click.stop="seek"
              @pointerdown.stop="startSeek"
              @pointermove="moveSeek"
              @pointerup="endSeek"
              @pointercancel="endSeek"
              @pointerleave="clearHoverPreview"
            >
              <em v-if="hoverTime !== null && duration > 0" class="track-tooltip" :style="{ left: hoverPercent + '%' }">{{ time(hoverTime) }}</em>
              <span :style="{ width: progress + '%' }" />
            </div>

            <div class="control-row">
              <div class="control-left">
                <button class="control-icon play-control" type="button" :aria-label="playing ? t('pause') : t('play')" :title="playing ? t('pause') : t('play')" @click.stop="toggle">
                  <span v-if="playing" class="pause-icon" aria-hidden="true"><i /><i /></span>
                  <span v-else class="play-icon" aria-hidden="true" />
                </button>
                <em class="time-display">{{ time(currentTime) }} / {{ time(duration) }}</em>
                <button class="skip-control" type="button" :aria-label="t('skipped', { count: settings.skipSeconds })" :title="t('skipped', { count: settings.skipSeconds })" @click.stop="skip">
                  +{{ settings.skipSeconds }}s
                </button>
              </div>

              <div class="control-right">
                <div ref="playbackMenuWrap" class="playback-menu" @click.stop>
                  <button class="playback-toggle" type="button" :aria-expanded="showPlaybackRates" :aria-label="t('playbackRate')" :title="t('playbackRate')" @click="togglePlaybackRates">
                    {{ playbackRate }}x
                  </button>
                  <div v-if="showPlaybackRates" class="playback-options" role="menu">
                    <button v-for="rate in playbackRateOptions" :key="rate" type="button" role="menuitem" :class="{ active: playbackRate === rate }" @click="selectPlaybackRate(rate)">
                      <span>{{ rate }}x</span>
                      <AppIcon v-if="playbackRate === rate" name="check" />
                    </button>
                  </div>
                </div>

                <button class="control-icon volume-button" type="button" :aria-label="muted || volume === 0 ? t('unmute') : t('mute')" :title="muted || volume === 0 ? t('unmute') : t('mute')" @click.stop="toggleMute">
                  <AppIcon :name="muted || volume === 0 ? 'volumeOff' : 'volume'" />
                </button>
                <input id="player-volume" name="volume" class="volume-slider" type="range" min="0" max="1" step=".01" :value="muted ? 0 : volume" :aria-label="t('volume')" @click.stop @input="changeVolume" />

                <input id="subtitle-file-input" ref="subtitleInput" name="subtitleFile" hidden type="file" accept=".srt,.ass,.ssa,.vtt,text/vtt,text/plain" @change="chooseSubtitleFile" />
                <button class="control-icon text-control" type="button" :class="{ active: subtitles.length > 0 && subtitleEnabled }" :disabled="subtitleLoading" :title="subtitles.length ? (subtitleEnabled ? t('subtitleOff') : t('subtitleOn')) : (file ? t('loadSubtitle') : t('loadSubtitleFile'))" @click.stop="handleSubtitleClick">
                  CC
                </button>

                <div ref="subtitleMenuWrap" class="subtitle-menu-wrap" @click.stop>
                  <button ref="subtitleMenuButton" class="control-icon text-control text-pill" type="button" :class="{ active: showSubtitleMenu }" :title="t('subtitleTracks')" :aria-label="t('subtitleTracks')" :aria-expanded="showSubtitleMenu" @click="toggleSubtitleMenu">
                    {{ t('subtitleMenuShort') }}
                  </button>
                  <div v-if="showSubtitleMenu" ref="subtitleMenu" class="subtitle-menu" :style="subtitleMenuStyle" role="menu">
                    <template v-if="webdavSource">
                      <div class="menu-divider">{{ t('siblingSubtitles') }}</div>
                      <button v-if="siblingSubtitleLoading" type="button" role="menuitem" disabled>{{ t('loading') }}</button>
                      <template v-else-if="siblingSubtitleFiles.length">
                        <button v-for="subtitle in siblingSubtitleFiles" :key="subtitle.path" type="button" role="menuitem" :class="{ active: activeSubtitleKey === 'sibling:' + subtitle.path }" @click="pickWebdavSiblingSubtitle(subtitle)">
                          <span class="menu-item-label">{{ subtitle.name }}</span>
                          <AppIcon v-if="activeSubtitleKey === 'sibling:' + subtitle.path" name="check" />
                        </button>
                      </template>
                      <button v-else-if="siblingSubtitleChecked" type="button" role="menuitem" disabled>{{ t('noSiblingSubtitles') }}</button>
                      <button v-else type="button" role="menuitem" @click="loadWebdavSiblingSubtitles()">{{ t('detectSiblingSubtitles') }}</button>
                    </template>

                    <div class="menu-divider">{{ t('embeddedSubtitles') }}</div>
                    <button v-if="file" type="button" role="menuitem" :class="{ active: activeSubtitleKey === 'embedded-local' }" :disabled="subtitleLoading" @click="loadLocalEmbeddedFromMenu">
                      <span class="menu-item-label">{{ subtitleLoading ? t('subtitleLoading') : t('loadSubtitle') }}</span>
                      <AppIcon v-if="activeSubtitleKey === 'embedded-local'" name="check" />
                    </button>
                    <button v-for="track in subtitleTracks" :key="track.index" type="button" role="menuitem" :class="{ active: activeSubtitleKey === 'track:' + track.index }" :disabled="track.supported === false" @click="pickSubtitleTrack(track)">
                      <span class="menu-item-label">{{ trackLabel(track) }}</span>
                      <AppIcon v-if="activeSubtitleKey === 'track:' + track.index" name="check" />
                    </button>
                    <button v-if="subtitleTracksLoading" type="button" role="menuitem" disabled>{{ t('loading') }}</button>
                    <template v-if="webdavSource && !subtitleTracksLoading && !subtitleTracks.length">
                      <p v-if="subtitleTracksError" class="subtitle-track-error" role="status">{{ t('subtitleDetectionFailed', { message: subtitleTracksError }) }}</p>
                      <button type="button" role="menuitem" @click="loadSubtitleTracks()">{{ t(subtitleTracksError ? 'retrySubtitleDetection' : 'detectSubtitles') }}</button>
                      <button v-if="subtitleTracksChecked && !subtitleTracksError" type="button" role="menuitem" disabled>{{ t('noEmbeddedSubtitles') }}</button>
                    </template>

                    <div class="menu-divider">{{ t('externalSubtitleSection') }}</div>
                    <button type="button" role="menuitem" :class="{ active: activeSubtitleKey === 'local' }" @click="subtitleInput?.click(); showSubtitleMenu = false">
                      <span class="menu-item-label">{{ t('loadSubtitleFile') }}</span>
                      <AppIcon v-if="activeSubtitleKey === 'local'" name="check" />
                    </button>
                  </div>
                </div>

                <button class="control-icon text-control text-pill" type="button" :class="{ active: settings.danmakuEnabled }" :title="settings.danmakuEnabled ? t('danmakuShort') : t('danmakuOff')" @click.stop="toggleDanmaku">
                  {{ t('danmakuToggleShort') }}
                </button>
                <button class="control-icon toolbar-button" type="button" :aria-label="t('webdavOpen')" :title="t('webdavOpen')" @click.stop="openWebdav($event)"><AppIcon name="cloud" /></button>
                <button class="control-icon toolbar-button" type="button" :aria-label="t('playerSettings')" :title="t('playerSettings')" @click.stop="openSettings"><AppIcon name="settings" /></button>
                <button class="control-icon toolbar-button" type="button" :title="webFullscreen ? t('exitWebFullscreen') : t('webFullscreen')" :aria-label="webFullscreen ? t('exitWebFullscreen') : t('webFullscreen')" @click.stop="toggleWebFullscreen"><AppIcon name="window" /></button>
                <button class="control-icon toolbar-button" type="button" :title="nativeFullscreen ? t('exitFullscreen') : t('fullscreen')" :aria-label="nativeFullscreen ? t('exitFullscreen') : t('fullscreen')" @click.stop="toggleNativeFullscreen"><AppIcon :name="nativeFullscreen ? 'collapse' : 'expand'" /></button>
              </div>
            </div>
          </div>
        </div>

        <div class="now glass-surface">
          <div class="now-title">
            <div class="now-meta">
              <span class="source-badge">{{ webdavSource ? 'WebDAV' : t('localVideo') }}</span>
              <small>{{ file || webdavSource ? t('nowPlaying') : t('readyToPlay') }}</small>
            </div>
            <h2>{{ title }}</h2>
          </div>
          <div class="now-actions">
            <button class="outline" type="button" @click="input?.click()"><AppIcon name="video" />{{ t('changeVideo') }}</button>
            <button class="outline" type="button" @click="folderInput?.click()"><AppIcon name="folder" />{{ t('openFolder') }}</button>
            <button class="outline" type="button" @click="openWebdav($event)"><AppIcon name="cloud" />{{ t('webdavOpen') }}</button>
          </div>
        </div>

        <input id="video-file-input" ref="input" name="videoFile" hidden type="file" accept="video/*,.mkv,.avi,.mov,.m4v,.ts" @change="choose(($event.target as HTMLInputElement).files?.[0])" />
        <input id="folder-file-input" ref="folderInput" name="folderFiles" hidden type="file" webkitdirectory @change="chooseFolderFromInput" />
      </div>

      <aside>
        <section v-if="webdavSource && webdavPlaylist.length" class="card glass-surface webdav-episodes" aria-labelledby="webdav-episodes-title">
          <h3 id="webdav-episodes-title">{{ t('webdavEpisodes') }} <small>{{ webdavPlaylist.length }}</small></h3>
          <div class="list episode-list">
            <button
              v-for="(episode, index) in webdavPlaylist"
              :key="episode.path"
              type="button"
              :class="{ selected: episode.path === webdavSource.path }"
              :aria-current="episode.path === webdavSource.path ? 'true' : undefined"
              @click="playWebdavEpisode(episode)"
            >
              <span class="episode-number">{{ String(index + 1).padStart(2, '0') }}</span>
              <span class="episode-copy"><b>{{ episode.name }}</b><small v-if="episode.path === webdavSource.path">{{ t('webdavCurrentEpisode') }}</small></span>
              <AppIcon v-if="episode.path === webdavSource.path" name="play" />
            </button>
          </div>
        </section>

        <section class="card glass-surface match-card">
          <h3>
            <span>{{ t('matchResult') }}</span>
            <small v-if="loading">{{ t('working') }}</small>
          </h3>
          <div v-if="matchItems.length" class="list">
            <button v-for="match in matchItems" :key="match.episodeId" type="button" :class="{ selected: selected?.episodeId === match.episodeId }" @click="select(match)">
              <b>{{ match.animeTitle }}</b>
              <small>{{ match.episodeTitle || t('episode', { number: '?' }) }}</small>
            </button>
          </div>
          <p v-else class="muted">{{ t('matchingHint') }}</p>
          <button class="outline full" type="button" :aria-expanded="showSearch" @click="showSearch = !showSearch">
            <AppIcon name="search" />{{ showSearch ? t('collapseSearch') : t('manualSearch') }}
          </button>
          <div v-if="showSearch" class="search-panel">
            <form class="search" @submit.prevent="search">
              <input id="anime-search-input" v-model="keyword" name="animeKeyword" type="search" :placeholder="t('animeTitle')" :aria-label="t('animeTitle')" autocomplete="off" />
              <button class="primary" type="submit">{{ t('search') }}</button>
            </form>
            <div v-if="searchResults.length" class="search-results">
              <div v-for="anime in searchResults" :key="anime.animeId" class="result">
                <b>{{ anime.animeTitle }}</b>
                <div class="result-episodes">
                  <button v-for="episode in anime.episodes" :key="episode.episodeId" type="button" @click="chooseEpisode(anime, episode)">
                    {{ episode.episodeTitle || t('select') }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <div class="card glass-surface">
          <DanmakuSources ref="danmakuSources" :source-key="fileKey + ':' + identifyToken" :language="settings.language" @loaded="applyManualDanmaku" />
        </div>

        <section class="card glass-surface status-info-card">
          <div class="status">
            <h3>{{ t('serviceStatus') }}</h3>
            <b><span :class="{ active: !demoMode }" /> {{ demoMode ? t('credentialsRequired') : t('danmakuServiceReady') }}</b>
            <p>{{ demoMode ? t('demoCommentsShown') : t('secureProxy') }}</p>
          </div>
          <div class="info">
            <p><span>{{ t('danmaku') }}</span><b>{{ commentsLoading ? t('loading') : t('comments', { count: comments.length }) }}</b></p>
            <p><span>{{ t('videoProcessing') }}</span><b>{{ t('local') }}</b></p>
            <p><span>{{ t('playbackHistory') }}</span><b>{{ t('browserStorage') }}</b></p>
          </div>
        </section>
      </aside>
    </section>

    <footer>{{ t('localVideo') }} · {{ t('localProcessing') }} · {{ t('localCache') }}</footer>

    <div v-if="notice" class="toast" role="status" aria-live="polite">{{ notice }}</div>
    <div v-if="error" class="toast err" role="alert">
      <span>{{ error }}</span>
      <button type="button" :aria-label="t('close')" @click="error = ''"><AppIcon name="close" /></button>
    </div>

    <dialog v-if="showSettings" ref="settingsDialog" class="glass-dialog settings-dialog" aria-labelledby="settings-title" @cancel.prevent="closeSettings" @click.self="closeSettings">
      <section class="modal">
        <h2 id="settings-title">
          <span>{{ t('playerSettings') }}</span>
          <button type="button" autofocus :aria-label="t('close')" @click="closeSettings"><AppIcon name="close" /></button>
        </h2>
        <div class="settings-body">
          <fieldset class="settings-group">
            <legend>{{ t('danmaku') }}</legend>
            <label class="settings-field" for="settings-danmaku-enabled">
              <span>{{ t('showDanmaku') }}</span>
              <input id="settings-danmaku-enabled" v-model="settings.danmakuEnabled" name="danmakuEnabled" class="glass-switch" type="checkbox" />
            </label>
            <label class="settings-field settings-range" for="settings-opacity">
              <span>{{ t('opacity') }}</span>
              <span class="settings-value" aria-hidden="true">{{ Math.round(settings.opacity * 100) }}%</span>
              <input id="settings-opacity" v-model.number="settings.opacity" name="danmakuOpacity" type="range" min=".2" max="1" step=".05" :style="{ '--range-progress': rangeProgress(settings.opacity, 0.2, 1) }" :aria-valuetext="Math.round(settings.opacity * 100) + '%'" />
            </label>
            <label class="settings-field settings-range" for="settings-font-size">
              <span>{{ t('fontSize') }}</span>
              <span class="settings-value" aria-hidden="true">{{ settings.fontSize }}px</span>
              <input id="settings-font-size" v-model.number="settings.fontSize" name="danmakuFontSize" type="range" min="16" max="42" :style="{ '--range-progress': rangeProgress(settings.fontSize, 16, 42) }" :aria-valuetext="settings.fontSize + 'px'" />
            </label>
            <div class="settings-field settings-area-field">
              <span id="settings-area-label">{{ t('danmakuArea') }}</span>
              <div class="settings-area-options" role="radiogroup" aria-labelledby="settings-area-label">
                <label
                  v-for="area in danmakuAreaOptions"
                  :key="area.value"
                  class="settings-area-option"
                  :class="{ selected: settings.danmakuArea === area.value }"
                >
                  <input
                    v-model.number="settings.danmakuArea"
                    class="settings-area-radio"
                    type="radio"
                    name="danmakuArea"
                    :value="area.value"
                    :aria-label="t(area.label)"
                  />
                  <span class="settings-area-option-content" aria-hidden="true">
                    <span class="settings-area-preview">
                      <span class="settings-area-screen">
                        <span class="settings-area-zone" :style="{ height: `${area.value}%` }">
                          <i></i>
                          <i></i>
                        </span>
                      </span>
                    </span>
                    <span class="settings-area-option-label">{{ t(area.label) }}</span>
                  </span>
                  <span v-if="settings.danmakuArea === area.value" class="settings-area-check"><AppIcon name="check" /></span>
                </label>
              </div>
            </div>
            <label class="settings-field settings-range" for="settings-speed">
              <span>{{ t('scrollSpeed') }}</span>
              <span class="settings-value" aria-hidden="true">{{ settings.speed }} {{ t('secondsShort') }}</span>
              <input id="settings-speed" v-model.number="settings.speed" name="danmakuSpeed" type="range" min="2" max="16" step="1" :style="{ '--range-progress': rangeProgress(settings.speed, 2, 16) }" :aria-valuetext="settings.speed + ' ' + t('secondsShort')" />
            </label>
          </fieldset>

          <fieldset class="settings-group">
            <legend>{{ t('playbackSettings') }}</legend>
            <label class="settings-field" for="settings-auto-next">
              <span>{{ t('autoNext') }}</span>
              <input id="settings-auto-next" v-model="settings.autoNext" name="autoNext" class="glass-switch" type="checkbox" />
            </label>
            <label class="settings-field" for="settings-skip-seconds">
              <span>{{ t('skipSeconds') }}</span>
              <span class="settings-number">
                <input id="settings-skip-seconds" v-model.number="settings.skipSeconds" name="skipSeconds" type="number" min="0" max="600" step="5" />
                <span aria-hidden="true">{{ t('secondsShort') }}</span>
              </span>
            </label>
          </fieldset>
          <p class="shortcut-help">{{ t('shortcutHelp') }}</p>
        </div>
        <div class="settings-footer">
          <button class="primary" type="button" @click="save">{{ t('saveSettings') }}</button>
        </div>
      </section>
    </dialog>

    <dialog v-if="folderVideos.length" ref="folderDialog" class="glass-dialog folder-dialog" aria-labelledby="folder-dialog-title" @cancel.prevent="closeFolderDialog(true)" @click.self="closeFolderDialog(true)">
      <section class="modal">
        <h2 id="folder-dialog-title">
          <span>{{ t('chooseVideoInFolder') }}</span>
          <button type="button" autofocus :aria-label="t('close')" @click="closeFolderDialog(true)"><AppIcon name="close" /></button>
        </h2>
        <div class="folder-dialog-body">
          <div class="list folder-video-list">
            <button v-for="videoFile in folderVideos" :key="videoFile.name + videoFile.size" type="button" @click="pickLocalVideo(videoFile)">
              <AppIcon name="video" />
              <b>{{ videoFile.name }}</b>
            </button>
          </div>
        </div>
      </section>
    </dialog>

    <WebdavBrowser v-if="showWebdav" :t="t" @close="closeWebdav(true)" @play="chooseRemote" />
  </main>
</template>

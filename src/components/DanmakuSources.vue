<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'
import { getBilibiliComments, getBilibiliVideo } from '../lib/api'
import { createSerialQueue } from '../lib/serialQueue'
import { MAX_DANMAKU_XML_BYTES, parseBilibiliInput, parseBilibiliXml } from '../lib/danmakuXml'
import type { DanmakuComment } from '../types'

const props = defineProps<{ sourceKey: string; language: string }>()
const emit = defineEmits<{ loaded: [comments: DanmakuComment[], label: string] }>()

const chinese = () => props.language.toLowerCase().startsWith('zh')
const labels = {
  title: () => chinese() ? 'Bilibili 弹幕' : 'Bilibili Danmaku',
  placeholder: () => chinese() ? '输入 BV 号或 Bilibili 视频链接' : 'BV ID or Bilibili video URL',
  lookup: () => chinese() ? '获取弹幕' : 'Get danmaku',
  page: () => chinese() ? '分 P' : 'Page',
  local: () => chinese() ? '导入 XML' : 'Import XML',
  loading: () => chinese() ? '正在获取视频并加载弹幕…' : 'Getting video and loading danmaku…',
  empty: () => chinese() ? '没有找到有效弹幕' : 'No valid comments found',
  invalid: () => chinese() ? '请输入有效的 BV 号或 bilibili 视频链接' : 'Enter a valid BV id or Bilibili video URL',
  tooLarge: () => chinese() ? 'XML 文件不能超过 12 MB' : 'XML file must be 12 MB or smaller',
  invalidPage: () => chinese() ? '该视频不存在此分 P' : 'The requested video page does not exist',
  videoError: () => chinese() ? '无法读取视频信息' : 'Could not load video information',
  commentsError: () => chinese() ? '弹幕加载失败' : 'Failed to load danmaku',
  fileError: () => chinese() ? 'XML 文件读取失败' : 'Could not read XML file',
}

const input = ref('')
const video = ref<Awaited<ReturnType<typeof getBilibiliVideo>> | null>(null)
const selectedPage = ref(1)
const loading = ref(false)
const error = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
let requestId = 0
const serializeBilibiliRequest = createSerialQueue()

watch(() => props.sourceKey, () => {
  requestId += 1
  loading.value = false
  error.value = ''
  video.value = null
}, { flush: 'sync' })

async function findVideo() {
  if (loading.value) return
  const parsed = parseBilibiliInput(input.value)
  if (!parsed) { error.value = labels.invalid(); return }
  const id = ++requestId
  loading.value = true
  error.value = ''
  video.value = null
  try {
    const result = await serializeBilibiliRequest(() => getBilibiliVideo(parsed.bvid))
    if (id !== requestId) return
    if (!result.pages.some((page) => page.page === parsed.page)) {
      video.value = result
      error.value = labels.invalidPage()
      return
    }
    video.value = result
    selectedPage.value = parsed.page
    await fetchComments(result, parsed.page, id)
  } catch (exception) {
    if (id === requestId) error.value = exception instanceof Error ? exception.message : labels.videoError()
  } finally {
    if (id === requestId) loading.value = false
  }
}

async function fetchComments(sourceVideo: NonNullable<typeof video.value>, pageNumber: number, id: number) {
  try {
    const result = await serializeBilibiliRequest(() => id === requestId ? getBilibiliComments(sourceVideo.bvid, pageNumber) : Promise.resolve(null))
    if (!result || id !== requestId) return
    const comments = parseBilibiliXml(result.xml)
    if (!comments.length) { error.value = labels.empty(); return }
    const page = sourceVideo.pages.find((entry) => entry.page === pageNumber)
    emit('loaded', comments, [result.title || sourceVideo.title, page?.part].filter(Boolean).join(' - '))
  } catch (exception) {
    if (id === requestId) error.value = exception instanceof Error ? exception.message : labels.commentsError()
  }
}

async function loadComments() {
  const sourceVideo = video.value
  const pageNumber = selectedPage.value
  if (!sourceVideo?.pages.some((page) => page.page === pageNumber)) return
  const id = ++requestId
  loading.value = true
  error.value = ''
  try {
    await fetchComments(sourceVideo, pageNumber, id)
  } finally {
    if (id === requestId) loading.value = false
  }
}

async function loadLocalXml(event: Event) {
  const target = event.target as HTMLInputElement
  const file = target.files?.[0]
  target.value = ''
  if (file) await importXmlFile(file)
}

async function importXmlFile(file: File) {
  if (loading.value) return
  const id = ++requestId
  error.value = ''
  if (file.size > MAX_DANMAKU_XML_BYTES) { error.value = labels.tooLarge(); return }
  loading.value = true
  try {
    const comments = parseBilibiliXml(await file.text())
    if (id !== requestId) return
    if (!comments.length) { error.value = labels.empty(); return }
    emit('loaded', comments, file.name)
  } catch {
    if (id === requestId) error.value = labels.fileError()
  } finally {
    if (id === requestId) loading.value = false
  }
}

onBeforeUnmount(() => { requestId += 1 })
defineExpose({ importXmlFile })
</script>

<template>
  <section class="danmaku-sources" :aria-label="labels.title()">
    <div class="sources-head">
      <h3>{{ labels.title() }}</h3>
      <button class="local-button" type="button" :disabled="loading" @click="fileInput?.click()">
        <AppIcon name="folder" />{{ labels.local() }}
      </button>
    </div>
    <form class="source-form" @submit.prevent="findVideo">
      <label class="sr-only" for="bilibili-input">{{ labels.placeholder() }}</label>
      <input
        id="bilibili-input"
        v-model="input"
        name="bilibiliInput"
        type="text"
        autocomplete="off"
        spellcheck="false"
        :placeholder="labels.placeholder()"
        :disabled="loading"
      />
      <button class="submit-button" type="submit" :disabled="loading || !input.trim()">{{ labels.lookup() }}</button>
    </form>
    <div v-if="video?.pages.length" class="source-form page-form">
      <label for="bilibili-page">{{ labels.page() }}</label>
      <select id="bilibili-page" v-model.number="selectedPage" name="bilibiliPage" @change="loadComments">
        <option v-for="page in video.pages" :key="page.page" :value="page.page">{{ page.page }}. {{ page.part }}</option>
      </select>
    </div>
    <input id="bilibili-xml-file" ref="fileInput" name="bilibiliXmlFile" class="sr-only" type="file" accept=".xml,application/xml,text/xml" @change="loadLocalXml" />
    <p v-if="loading" class="source-status" role="status" aria-live="polite">{{ labels.loading() }}</p>
    <p v-else-if="error" class="source-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.danmaku-sources {
  display: flex;
  flex-direction: column;
  gap: 11px;
  width: 100%;
  min-width: 0;
}
.sources-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
h3 {
  margin: 0;
  color: var(--ink);
  font-size: 13px;
  font-weight: 650;
  letter-spacing: -0.01em;
}
.source-form {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
}
input[type="text"],
select {
  min-width: 0;
  min-height: 38px;
  padding: 0 13px;
  border: 1px solid var(--field-line);
  border-radius: 999px;
  background: var(--glass-field);
  box-shadow: inset 0 1px 2px rgba(15, 28, 52, 0.04), inset 0 1px 0 rgba(255, 255, 255, 0.78);
  color: var(--ink);
  font: inherit;
  font-size: 12px;
  transition: border-color 0.2s ease, box-shadow 0.2s ease, background 0.2s ease;
}
input[type="text"]::placeholder {
  color: var(--muted);
}
input[type="text"]:focus,
select:focus {
  border-color: var(--accent);
  background: var(--glass-bg-elevated);
  outline: none;
  box-shadow: 0 0 0 3px var(--accent-ring);
}
.source-form input[type="text"] {
  flex: 1;
  width: 100%;
}
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  flex: 0 0 auto;
  min-height: 38px;
  padding: 0 14px;
  border-radius: 999px;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1), background 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
}
button:active:not(:disabled) {
  transform: scale(0.97);
}
.submit-button {
  border: 1px solid rgba(255, 255, 255, 0.34);
  background: linear-gradient(180deg, #3c9cff 0%, var(--accent) 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.54), 0 5px 14px rgba(8, 120, 249, 0.24);
  color: #fff;
}
.submit-button:hover:not(:disabled),
.submit-button:focus-visible {
  background: linear-gradient(180deg, #54a8ff 0%, var(--accent-hover) 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.62), 0 7px 18px rgba(8, 120, 249, 0.3);
}
.local-button {
  min-height: 30px;
  padding: 0 11px;
  border: 1px solid var(--glass-border-strong);
  background: var(--glass-pill);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.88), 0 2px 6px rgba(15, 28, 52, 0.05);
  color: var(--ink);
  font-size: 11px;
  font-weight: 560;
}
.local-button .app-icon {
  width: 13px;
  height: 13px;
  color: var(--accent);
}
.local-button:hover:not(:disabled),
.local-button:focus-visible {
  border-color: rgba(0, 113, 227, 0.35);
  background: var(--accent-soft);
  color: var(--accent);
}
button:disabled {
  opacity: 0.48;
  cursor: default;
  box-shadow: none;
}
.page-form label {
  flex: 0 0 auto;
  color: var(--muted);
  font-size: 12px;
  font-weight: 550;
}
.page-form select {
  flex: 1;
}
.danmaku-sources :is(.source-status, .source-error) {
  margin: 0;
  padding: 8px 12px;
  border-radius: 12px;
  font-size: 11.5px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.danmaku-sources .source-status {
  border: 1px solid rgba(0, 113, 227, 0.2);
  background: var(--accent-soft);
  color: var(--accent);
}
.danmaku-sources .source-error {
  border: 1px solid var(--danger-line);
  background: var(--danger-soft);
  color: var(--danger);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
@media (max-width: 420px) {
  .source-form {
    flex-wrap: wrap;
  }
  .source-form input[type="text"] {
    flex-basis: 100%;
  }
  .submit-button {
    width: 100%;
  }
  .page-form select {
    flex-basis: 65%;
  }
}
</style>

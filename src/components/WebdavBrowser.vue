<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useWebdav } from '../composables/useWebdav'
import { isVideoName } from '../lib/localFiles'
import AppIcon from './AppIcon.vue'
import type { WebdavEntry } from '../types'

const props = defineProps<{ t: (key: string, params?: Record<string, string | number>) => string }>()
const emit = defineEmits<{ close: []; play: [entry: WebdavEntry, token: string, playlist: WebdavEntry[]] }>()

const { config, configured, token, checked, connecting, loading, refreshing, error, path, entries, breadcrumb, canGoUp, check, connect, disconnect, load, enter, goUp, refresh, retry } = useWebdav({ t: props.t })

const nameFilter = ref('')
const videosOnly = ref(false)
watch(path, () => { nameFilter.value = '' })

function isVideo(entry: WebdavEntry) { return !entry.isDirectory && isVideoName(entry.path) }

const busy = computed(() => loading.value || connecting.value)
const filteredEntries = computed(() => {
  const query = nameFilter.value.trim().toLowerCase()
  // Keep folders reachable even when none of their files match the filters.
  return entries.value.filter((entry) => entry.isDirectory || (
    (!videosOnly.value || isVideo(entry)) && entry.name.toLowerCase().includes(query)
  ))
})
const noMatches = computed(() => Boolean(nameFilter.value.trim() || videosOnly.value)
  && entries.value.length > 0 && !filteredEntries.value.some((entry) => !entry.isDirectory))

const form = reactive({
  url: config.value?.url ?? '',
  username: config.value?.username ?? '',
  password: '',
})

function formatSize(bytes: number) {
  if (!bytes) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1 }
  return `${value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

async function submit() {
  await connect({ url: form.url.trim(), username: form.username, password: form.password })
}

function play(entry: WebdavEntry) {
  if (busy.value || entry.isDirectory || !isVideo(entry)) return
  // Playback keeps the complete directory playlist, independent of visible filters.
  const playlist = entries.value.filter(isVideo)
  emit('play', entry, token.value, playlist)
}

function disconnectAndReset() {
  disconnect()
  form.password = ''
}

onMounted(async () => {
  await check()
  if (configured.value) await load()
})
</script>

<template>
  <div class="backdrop" @click.self="emit('close')">
    <section class="modal webdav-modal">
      <h2>{{ t('webdavTitle') }} <button :aria-label="t('close')" @click="emit('close')"><AppIcon name="close" /></button></h2>

      <template v-if="!checked || (connecting && !configured)">
        <p class="muted" role="status">{{ t('loading') }}</p>
      </template>

      <form v-else-if="!configured" class="webdav-form" @submit.prevent="submit">
        <label>
          <span>{{ t('webdavUrl') }}</span>
          <input v-model="form.url" type="text" placeholder="https://dav.jianguoyun.com/dav/" autocomplete="off" spellcheck="false" />
        </label>
        <label>
          <span>{{ t('webdavUsername') }}</span>
          <input v-model="form.username" type="text" autocomplete="off" spellcheck="false" />
        </label>
        <label>
          <span>{{ t('webdavPassword') }}</span>
          <input v-model="form.password" type="password" autocomplete="off" />
        </label>
        <p v-if="error" class="webdav-error">{{ error }}</p>
        <button class="primary" type="submit" :disabled="!form.url.trim()">{{ t('webdavConnect') }}</button>
        <p class="shortcut-help">{{ t('webdavPrivacyHint') }}</p>
      </form>

      <template v-else>
        <div class="webdav-nav">
          <button class="outline" :disabled="busy || !canGoUp" :aria-label="t('webdavUp')" @click="goUp"><AppIcon name="up" />{{ t('webdavUp') }}</button>
          <span class="webdav-path" :title="breadcrumb">{{ breadcrumb }}</span>
          <button class="outline" :disabled="busy" :aria-label="t('webdavRefresh')" @click="refresh"><AppIcon name="refresh" />{{ t('webdavRefresh') }}</button>
          <button class="outline" @click="disconnectAndReset">{{ t('webdavDisconnect') }}</button>
        </div>
        <div class="webdav-filters">
          <input
            v-model="nameFilter" type="search" class="webdav-name-filter"
            :placeholder="props.t('webdavFilterPlaceholder')" :aria-label="props.t('webdavFilterPlaceholder')"
            autocomplete="off" spellcheck="false"
          />
          <label class="webdav-videos-only">
            <input v-model="videosOnly" type="checkbox" />
            <span>{{ props.t('webdavVideosOnly') }}</span>
          </label>
        </div>
        <p v-if="busy" class="muted" role="status">{{ t('loading') }}</p>
        <p v-else-if="refreshing" class="muted" role="status">{{ t('webdavRefreshing') }}</p>
        <div v-if="error" class="webdav-load-error">
          <p class="webdav-error" role="alert">{{ error }}</p>
          <button class="outline" :disabled="busy" @click="retry">{{ props.t('webdavRetry') }}</button>
        </div>
        <div v-if="filteredEntries.length" class="list webdav-list" :aria-busy="busy || refreshing">
          <button
            v-for="entry in filteredEntries" :key="entry.path"
            :disabled="busy || (!entry.isDirectory && !isVideo(entry))"
            @click="entry.isDirectory ? enter(entry) : play(entry)"
          >
            <AppIcon :name="entry.isDirectory ? 'folder' : 'video'" />
            <b>{{ entry.name }}</b>
            <small v-if="!entry.isDirectory">{{ formatSize(entry.size) }}</small>
          </button>
        </div>
        <p v-if="!error && !busy && noMatches" class="muted" role="status">{{ props.t('webdavNoMatches') }}</p>
        <p v-else-if="!error && !busy && !entries.length" class="muted">{{ t('webdavEmpty') }}</p>
        <p class="shortcut-help">{{ t('webdavHint') }}</p>
      </template>
    </section>
  </div>
</template>

<style scoped>
.webdav-modal{width:min(560px,100%)}
.webdav-modal h2{gap:12px}
.webdav-modal h2 button{flex:0 0 auto}
.webdav-modal h2 .app-icon{width:17px;height:17px}
.webdav-form{display:flex;flex-direction:column;gap:14px;margin-bottom:4px}
.webdav-form label{display:flex;flex-direction:column;gap:6px;margin:0;color:var(--ink);font-size:12px}
.webdav-form input{width:100%;min-height:42px;padding:0 11px;font-size:13px}
.webdav-form .primary{min-height:42px;margin-top:5px;border-radius:6px}
.webdav-form .shortcut-help{margin:4px 0 0;color:var(--muted);font-size:10px}
.webdav-nav{display:flex;align-items:center;gap:7px;margin-bottom:12px}
.webdav-nav .outline{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;padding:0 10px;border-radius:6px;font-size:10px}
.webdav-nav .app-icon{width:14px;height:14px}
.webdav-nav .outline:disabled{opacity:.45;cursor:default}
.webdav-path{flex:1;min-width:0;overflow:hidden;padding:0 3px;color:var(--muted);font:10px/1.5 ui-monospace,monospace;text-overflow:ellipsis;white-space:nowrap}
.webdav-filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-bottom:12px}
.webdav-name-filter{flex:1 1 180px;min-width:0;min-height:36px;padding:7px 10px;border:1px solid var(--field-line);border-radius:6px;background:var(--surface);color:var(--ink);font-size:11px}
.webdav-name-filter::placeholder{color:var(--muted)}
.webdav-filters .webdav-videos-only{display:flex;align-items:center;gap:7px;min-height:36px;margin:0;font-size:11px;cursor:pointer}
.webdav-videos-only input{flex:0 0 auto;width:16px;height:16px;margin:0;accent-color:var(--accent)}
.webdav-videos-only span{overflow-wrap:anywhere}
.webdav-load-error{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-bottom:10px}
.webdav-load-error .webdav-error{flex:1 1 180px;margin:0;overflow-wrap:anywhere}
.webdav-load-error .outline{min-height:36px;padding:0 10px;border-radius:6px;font-size:11px}
.webdav-list{max-height:min(52vh,520px);gap:4px;margin:0;padding:2px 4px 2px 1px}
.webdav-list button{display:grid;grid-template-columns:17px minmax(0,1fr) auto;align-items:center;gap:9px;min-height:46px;padding:7px 10px;border:1px solid transparent;border-radius:6px;background:transparent}
.webdav-list button:not(:disabled):hover,.webdav-list button:focus-visible{border-color:var(--line);background:var(--accent-soft)}
.webdav-list button:disabled{opacity:.5;cursor:default;border-color:transparent;background:transparent}
.webdav-list button .app-icon{width:16px;height:16px;color:var(--accent)}
.webdav-list button b{min-width:0;overflow-wrap:anywhere;color:var(--ink);font-size:11px;font-weight:520;line-height:1.4}
.webdav-list button small{color:var(--muted);font-size:9px;white-space:nowrap}
.webdav-error{margin:0 0 10px;color:var(--danger);font-size:11px;line-height:1.5}
@media(max-width:560px){.webdav-modal{padding:16px}.webdav-nav{flex-wrap:wrap;gap:5px}.webdav-nav .outline{min-height:38px;padding:0 8px}.webdav-path{order:2;flex-basis:100%;padding:4px 2px}.webdav-list{max-height:48dvh}.webdav-list button{min-height:48px}}
</style>

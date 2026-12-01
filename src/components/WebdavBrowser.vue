<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { useWebdav } from '../composables/useWebdav'
import { isVideoName } from '../lib/localFiles'
import AppIcon from './AppIcon.vue'
import type { WebdavEntry } from '../types'

const props = defineProps<{ t: (key: string, params?: Record<string, string | number>) => string }>()
const emit = defineEmits<{ close: []; play: [entry: WebdavEntry, token: string, playlist: WebdavEntry[]] }>()

const { config, configured, token, checked, connecting, loading, refreshing, error, path, entries, breadcrumb, canGoUp, check, connect, disconnect, load, enter, goUp, refresh, retry } = useWebdav({ t: props.t })

const dialogRef = ref<HTMLDialogElement>()
const closeButtonRef = ref<HTMLButtonElement>()
const urlInputRef = ref<HTMLInputElement>()
const filterInputRef = ref<HTMLInputElement>()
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
  const formatted = value >= 100 || index === 0 ? String(Math.round(value)) : value.toFixed(1)
  return formatted + ' ' + units[index]
}

function requestClose() {
  if (dialogRef.value?.open) dialogRef.value.close()
  emit('close')
}

async function submit() {
  await connect({ url: form.url.trim(), username: form.username, password: form.password })
}

function play(entry: WebdavEntry) {
  if (busy.value || entry.isDirectory || !isVideo(entry)) return
  // Playback keeps the complete directory playlist, independent of visible filters.
  const playlist = entries.value.filter(isVideo)
  if (dialogRef.value?.open) dialogRef.value.close()
  emit('play', entry, token.value, playlist)
}

function disconnectAndReset() {
  disconnect()
  form.password = ''
  void nextTick(() => urlInputRef.value?.focus())
}

onMounted(async () => {
  if (dialogRef.value && typeof dialogRef.value.showModal === 'function' && !dialogRef.value.open) {
    dialogRef.value.showModal()
  }
  await check()
  if (configured.value) await load()
  await nextTick()
  const active = document.activeElement
  const untouchedFocus = !active || active === document.body || active === dialogRef.value || active === closeButtonRef.value
  if (untouchedFocus) {
    if (!configured.value) urlInputRef.value?.focus()
    else if (window.innerWidth > 560) filterInputRef.value?.focus()
    else closeButtonRef.value?.focus()
  }
})
</script>

<template>
  <dialog
    ref="dialogRef"
    class="glass-dialog webdav-dialog"
    aria-labelledby="webdav-dialog-title"
    @cancel.prevent="requestClose"
    @click.self="requestClose"
  >
    <section class="modal webdav-modal">
      <h2 id="webdav-dialog-title">
        <span>{{ t('webdavTitle') }}</span>
        <button ref="closeButtonRef" type="button" autofocus :aria-label="t('close')" @click="requestClose">
          <AppIcon name="close" />
        </button>
      </h2>

      <div class="webdav-body">
        <template v-if="!checked || (connecting && !configured)">
          <p class="webdav-status-banner" role="status">{{ t('loading') }}</p>
        </template>

        <form v-else-if="!configured" class="webdav-form" @submit.prevent="submit">
          <div class="webdav-fields">
            <label for="webdav-url">
              <span>{{ t('webdavUrl') }}</span>
              <input
                id="webdav-url"
                ref="urlInputRef"
                v-model="form.url"
                name="webdavUrl"
                type="text"
                placeholder="https://dav.jianguoyun.com/dav/"
                autocomplete="off"
                spellcheck="false"
              />
            </label>
            <label for="webdav-username">
              <span>{{ t('webdavUsername') }}</span>
              <input
                id="webdav-username"
                v-model="form.username"
                name="webdavUsername"
                type="text"
                autocomplete="off"
                spellcheck="false"
              />
            </label>
            <label for="webdav-password">
              <span>{{ t('webdavPassword') }}</span>
              <input
                id="webdav-password"
                v-model="form.password"
                name="webdavPassword"
                type="password"
                autocomplete="off"
              />
            </label>
          </div>
          <p v-if="error" class="webdav-error" role="alert">{{ error }}</p>
          <button class="primary" type="submit" :disabled="!form.url.trim()">{{ t('webdavConnect') }}</button>
          <p class="shortcut-help">{{ t('webdavPrivacyHint') }}</p>
        </form>

        <template v-else>
          <div class="webdav-nav">
            <button class="outline" type="button" :disabled="busy || !canGoUp" :aria-label="t('webdavUp')" @click="goUp">
              <AppIcon name="up" />{{ t('webdavUp') }}
            </button>
            <span class="webdav-path" :title="breadcrumb">{{ breadcrumb }}</span>
            <button class="outline" type="button" :disabled="busy" :aria-label="t('webdavRefresh')" @click="refresh">
              <AppIcon name="refresh" />{{ t('webdavRefresh') }}
            </button>
            <button class="outline" type="button" @click="disconnectAndReset">{{ t('webdavDisconnect') }}</button>
          </div>

          <div class="webdav-filters">
            <div class="webdav-search-wrap">
              <AppIcon name="search" />
              <input
                id="webdav-filter"
                ref="filterInputRef"
                v-model="nameFilter"
                name="webdavFilter"
                type="search"
                class="webdav-name-filter"
                :placeholder="props.t('webdavFilterPlaceholder')"
                :aria-label="props.t('webdavFilterPlaceholder')"
                autocomplete="off"
                spellcheck="false"
              />
            </div>
            <label class="webdav-videos-only" for="webdav-videos-only">
              <input id="webdav-videos-only" v-model="videosOnly" name="webdavVideosOnly" class="glass-switch" type="checkbox" />
              <span>{{ props.t('webdavVideosOnly') }}</span>
            </label>
          </div>

          <p v-if="busy" class="webdav-status-banner" role="status">{{ t('loading') }}</p>
          <p v-else-if="refreshing" class="webdav-status-banner" role="status">{{ t('webdavRefreshing') }}</p>

          <div v-if="error" class="webdav-load-error">
            <p class="webdav-error" role="alert">{{ error }}</p>
            <button class="outline" type="button" :disabled="busy" @click="retry">{{ props.t('webdavRetry') }}</button>
          </div>

          <div v-if="filteredEntries.length" class="list webdav-list" :aria-busy="busy || refreshing">
            <button
              v-for="entry in filteredEntries"
              :key="entry.path"
              type="button"
              :class="{ 'is-folder': entry.isDirectory }"
              :disabled="busy || (!entry.isDirectory && !isVideo(entry))"
              @click="entry.isDirectory ? enter(entry) : play(entry)"
            >
              <span class="entry-icon" :class="{ folder: entry.isDirectory }">
                <AppIcon :name="entry.isDirectory ? 'folder' : 'video'" />
              </span>
              <b>{{ entry.name }}</b>
              <small v-if="!entry.isDirectory">{{ formatSize(entry.size) }}</small>
              <AppIcon v-else class="entry-chevron" name="arrow" />
            </button>
          </div>

          <p v-if="!error && !busy && noMatches" class="webdav-empty-state" role="status">{{ props.t('webdavNoMatches') }}</p>
          <p v-else-if="!error && !busy && !entries.length" class="webdav-empty-state">{{ t('webdavEmpty') }}</p>
          <p class="shortcut-help">{{ t('webdavHint') }}</p>
        </template>
      </div>
    </section>
  </dialog>
</template>

<style scoped>
.webdav-dialog {
  width: min(620px, calc(100% - 24px));
}
.webdav-modal {
  width: 100%;
}
.webdav-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 22px 20px;
}
.webdav-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.webdav-fields {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--glass-border);
  border-radius: 18px;
  background: var(--glass-inset);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.72);
}
.webdav-form label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 560;
}
.webdav-form input {
  width: 100%;
  min-height: 42px;
  padding: 0 13px;
  border: 1px solid var(--field-line);
  border-radius: 12px;
  background: var(--glass-field);
  box-shadow: inset 0 1px 2px rgba(15, 28, 52, 0.04);
  color: var(--ink);
  font-size: 13px;
  transition: border-color 0.2s ease, box-shadow 0.2s ease, background 0.2s ease;
}
.webdav-form input::placeholder {
  color: var(--muted);
}
.webdav-form input:focus {
  border-color: var(--accent);
  background: var(--glass-bg-elevated);
  outline: none;
  box-shadow: 0 0 0 3px var(--accent-ring);
}
.webdav-form .primary {
  min-height: 44px;
  border-radius: 999px;
  font-size: 13px;
}
.webdav-nav {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px;
  border: 1px solid var(--glass-border);
  border-radius: 16px;
  background: var(--glass-inset);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.75);
}
.webdav-nav .outline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 34px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: 11.5px;
}
.webdav-nav .app-icon {
  width: 14px;
  height: 14px;
}
.webdav-nav .outline:disabled {
  opacity: 0.42;
  cursor: default;
}
.webdav-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  padding: 0 8px;
  color: var(--muted);
  font: 11.5px/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.webdav-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
}
.webdav-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 200px;
  min-width: 0;
}
.webdav-search-wrap .app-icon {
  position: absolute;
  left: 12px;
  width: 14px;
  height: 14px;
  color: var(--muted);
  pointer-events: none;
}
.webdav-name-filter {
  width: 100%;
  min-width: 0;
  min-height: 38px;
  padding: 0 12px 0 34px;
  border: 1px solid var(--field-line);
  border-radius: 999px;
  background: var(--glass-field);
  box-shadow: inset 0 1px 2px rgba(15, 28, 52, 0.04);
  color: var(--ink);
  font-size: 12.5px;
  transition: border-color 0.2s ease, box-shadow 0.2s ease, background 0.2s ease;
}
.webdav-name-filter::placeholder {
  color: var(--muted);
}
.webdav-name-filter:focus {
  border-color: var(--accent);
  background: rgba(255, 255, 255, 0.92);
  outline: none;
  box-shadow: 0 0 0 3px var(--accent-ring);
}
.webdav-videos-only {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 38px;
  margin: 0;
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 540;
  cursor: pointer;
  user-select: none;
}
.webdav-status-banner {
  margin: 0;
  padding: 8px 12px;
  border: 1px solid var(--accent-ring);
  border-radius: 12px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 12px;
}
.webdav-load-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 10px 12px;
  border: 1px solid var(--danger-line);
  border-radius: 14px;
  background: var(--danger-soft);
}
.webdav-load-error .webdav-error {
  flex: 1 1 180px;
  margin: 0;
  overflow-wrap: anywhere;
}
.webdav-load-error .outline {
  min-height: 34px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: 11.5px;
}
.webdav-list {
  max-height: min(50vh, 460px);
  gap: 5px;
  margin: 0;
  padding: 6px;
  border: 1px solid var(--glass-border);
  border-radius: 18px;
  background: var(--glass-inset);
}
.webdav-list button {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: 12px;
  background: var(--glass-inset);
  text-align: left;
  transition: background 0.16s ease, border-color 0.16s ease, transform 0.16s ease;
}
.webdav-list button:not(:disabled):hover,
.webdav-list button:focus-visible {
  border-color: var(--accent-ring);
  background: var(--glass-bg-elevated);
  box-shadow: 0 3px 10px rgba(15, 28, 52, 0.06);
}
.webdav-list button:disabled {
  opacity: 0.45;
  cursor: default;
  background: transparent;
}
.entry-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--accent-soft);
  color: var(--accent);
}
.entry-icon.folder {
  background: rgba(8, 120, 249, 0.12);
  color: var(--accent);
}
.entry-icon .app-icon {
  width: 16px;
  height: 16px;
}
.entry-chevron {
  width: 14px;
  height: 14px;
  color: var(--muted);
}
.webdav-list button b {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 540;
  line-height: 1.4;
}
.webdav-list button small {
  margin: 0;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(15, 28, 52, 0.05);
  color: var(--muted);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.webdav-empty-state {
  margin: 0;
  padding: 20px 12px;
  border: 1px dashed var(--field-line);
  border-radius: 14px;
  color: var(--muted);
  font-size: 12.5px;
  text-align: center;
}
.webdav-error {
  margin: 0;
  color: var(--danger);
  font-size: 12px;
  line-height: 1.5;
}
.webdav-body .shortcut-help {
  margin: 2px 0 0;
}
@media (max-width: 560px) {
  .webdav-body {
    padding: 14px;
  }
  .webdav-nav {
    flex-wrap: wrap;
    gap: 6px;
  }
  .webdav-nav .outline {
    min-height: 36px;
    padding: 0 10px;
  }
  .webdav-path {
    order: 2;
    flex-basis: 100%;
    padding: 4px 6px 2px;
  }
  .webdav-list {
    max-height: 46dvh;
  }
  .webdav-list button {
    min-height: 48px;
  }
}
</style>

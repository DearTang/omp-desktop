<script setup lang="ts">
/** 本会话实际执行过的文件修改；数据来自转录，不依赖 Git。 */
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyResultState } from '@/components/MyUI'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { RemoteFileScope } from '@/services/omp/remote-dev'
import type { ChatMessage } from '@/services/omp/transcript'
import { collectSessionChanges, collectToolChanges, mergeSubagentChanges, type SessionChanges } from '@/services/omp/session-changes'
import { formatClockTime } from './task-hud'
import FileViewPane from './FileViewPane.vue'

const props = defineProps<{
  session: OmpSession | null
  workspace?: string
  remoteScope?: RemoteFileScope
}>()
const emit = defineEmits<{ 'dirty-change': [dirty: boolean] }>()

const { t } = useLocale()
const selected = ref<{ root: string; path: string } | null>(null)
const main = computed<SessionChanges>(() => {
  const state = props.session?.state
  const roots = props.remoteScope
    ? [{ path: props.workspace ?? '' }]
    : [{ path: props.workspace ?? '' }, ...(props.session?.fileChangeRoots ?? [])]
  return collectToolChanges(state?.fileChanges ?? [], roots)
})
const subagents = ref<Array<{ id: string; label: string; data: SessionChanges }>>([])
const subagentError = ref('')
const refreshing = ref(false)
const changes = computed(() => {
  let result = main.value
  for (const item of subagents.value) result = mergeSubagentChanges(result, item.data, `${item.id}:${item.label}`)
  return result
})
const missing = computed(() => changes.value.unmatched > 0)

let loadGeneration = 0

async function loadSubagents(): Promise<void> {
  if (refreshing.value) return
  const session = props.session
  const generation = ++loadGeneration
  const items = session?.state.subagents.filter((item) => item.detached !== false) ?? []
  subagentError.value = ''
  if (!session || !items.length) {
    subagents.value = []
    return
  }
  refreshing.value = true
  const roots = props.remoteScope ? [{ path: props.workspace ?? '' }] : session.fileChangeRoots
  const loaded = await Promise.all(items.map(async (item) => {
    try {
      const messages: ChatMessage[] = []
      let fromByte = 0
      // 子会话转录当前只有字节游标；循环到 EOF，历史清单不受消息保留窗口影响。
      for (let page = 0; page < 64; page += 1) {
        const result = await session.subagentMessages({
          subagentId: item.id,
          sessionFile: item.sessionFile,
          fromByte,
          existingMessages: messages,
        })
        if (result.reset) messages.length = 0
        messages.push(...result.messages)
        if (result.nextByte <= fromByte) break
        fromByte = result.nextByte
        if (page === 63) throw new Error('subagent transcript page limit')
      }
      return {
        id: item.id,
        label: item.description || item.task || item.agent,
        data: collectSessionChanges(messages, roots),
      }
    } catch {
      return null
    }
  }))
  if (props.session !== session || generation !== loadGeneration) return
  const valid = loaded.filter((item): item is { id: string; label: string; data: SessionChanges } => item !== null)
  subagents.value = valid
  if (valid.length !== loaded.length) subagentError.value = t('omp.sessionChangesPartial')
  refreshing.value = false
}

let active = false
let timer: ReturnType<typeof setInterval> | null = null

function sync(): void {
  if (timer !== null) clearInterval(timer)
  timer = null
  if (!active || !props.session) return
  void loadSubagents()
  timer = setInterval(() => {
    if (props.session?.state.subagents.some((item) => item.status === 'running')) void loadSubagents()
  }, 5000)
}

function start(): void {
  active = true
  sync()
}

function stop(): void {
  active = false
  loadGeneration += 1
  refreshing.value = false
  if (timer !== null) clearInterval(timer)
  timer = null
}

onMounted(start)
onActivated(start)
onDeactivated(stop)
onBeforeUnmount(stop)
watch(() => [props.session, props.workspace], () => {
  loadGeneration += 1
  refreshing.value = false
  subagents.value = []
  subagentError.value = ''
  selected.value = null
  emit('dirty-change', false)
  sync()
}, { immediate: true })
watch(() => props.session?.state.fileChanges.length, () => {
  if (active && !subagents.value.length) void loadSubagents()
})

function openFile(root: string, path: string): void {
  selected.value = { root, path }
}

function onFileDirty(dirty: boolean): void {
  emit('dirty-change', dirty)
}

function closePreview(): void {
  selected.value = null
  emit('dirty-change', false)
}
</script>

<template>
  <section class="session-changes" :aria-label="t('omp.sessionChangesTitle')">
    <header class="changes-head">
      <div>
        <h3>{{ t('omp.sessionChangesTitle') }}</h3>
        <p>{{ t('omp.sessionChangesHint') }}</p>
      </div>
      <MyButton size="small" variant="ghost" :loading="refreshing" @click="loadSubagents">
        <MyIcon name="RefreshRight" />{{ t('omp.sessionChangesRefresh') }}
      </MyButton>
    </header>

    <FileViewPane
      v-if="selected && workspace"
      :cwd="remoteScope ? workspace : selected.root"
      :path="selected.path"
      :remote-scope="remoteScope"
      @dirty-change="onFileDirty"
      @close="closePreview"
    />
    <template v-else>
      <p v-if="!session" class="changes-empty">{{ t('omp.sessionChangesNeedSession') }}</p>
      <p v-else-if="!workspace" class="changes-empty">{{ t('omp.fileTreeNeedWorkspace') }}</p>
      <MyResultState
        v-else-if="!changes.changes.length"
        type="empty"
        :title="t('omp.sessionChangesEmpty')"
        :description="t('omp.sessionChangesEmptyHint')"
        compact
      />
      <ul v-else class="changes-list">
        <li v-for="item in changes.changes" :key="`${item.root}:${item.path}`">
          <button type="button" class="change-file" @click="openFile(item.root, item.path)">
            <MyIcon name="Document" class="change-icon" :class="`is-${item.status}`" />
            <span class="change-path">{{ item.path }}</span>
            <span class="change-meta">{{ item.count }}×</span>
            <span class="change-meta">{{ formatClockTime(item.lastAt) }}</span>
          </button>
          <span class="change-source">{{ item.source === 'main' ? t('omp.sessionChangesMain') : item.source.replace(/^subagent:[^:]+:/, '') }}</span>
        </li>
      </ul>
      <p v-if="missing" class="changes-note">{{ t('omp.sessionChangesUnmatched', { n: changes.unmatched }) }}</p>
      <p v-if="subagentError" class="changes-note is-error">{{ subagentError }}</p>
    </template>
  </section>
</template>

<style scoped lang="scss">
.session-changes {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.changes-head {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  padding: $space-2;
  border-bottom: 1px solid var(--border-subtle);

  h3 {
    margin: 0;
    font-size: $fs-sm;
    color: var(--text-primary);
  }

  p {
    margin: $space-1 0 0;
    font-size: $fs-xs;
    line-height: 1.5;
    color: var(--text-tertiary);
  }
}

.changes-list {
  flex: 1 1 auto;
  margin: 0;
  padding: $space-1;
  overflow-y: auto;
  list-style: none;
}

.change-file {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  min-height: 32px;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;

  &:hover,
  &:focus-visible {
    background: var(--accent-subtle);
    outline: none;
  }
}

.change-icon {
  flex: none;
  color: var(--text-tertiary);

  &.is-success { color: var(--success); }
  &.is-error { color: var(--danger); }
}

.change-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-family: $font-mono;
  font-size: $fs-xs;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.change-meta,
.change-source {
  flex: none;
  color: var(--text-tertiary);
  font-size: $font-size-metadata;
}

.change-source {
  display: block;
  padding: 0 $space-2 $space-1 $space-8;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.changes-empty,
.changes-note {
  margin: 0;
  padding: $space-3;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.changes-note.is-error {
  color: var(--danger);
}
</style>

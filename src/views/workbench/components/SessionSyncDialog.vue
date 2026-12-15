<script setup lang="ts">
/**
 * 会话同步面板：把本机会话推到远端，或把远端会话落地到本机项目。
 *
 * ## 为什么是一个居中对话框
 *
 * 这个操作需要用户决策（拉哪个会话、落到本机哪个目录），属于
 * `docs/12-design-review.md` 判例里的「需要用户决策 → 居中对话框」。
 * 进度与结果走 toast（操作即时反馈），不在这里堆日志。
 *
 * ## 路径冲突在这里解决
 *
 * 远端会话带的是推送方的绝对路径（`F:\x` / `/home/x`），本机一定不同。
 * 落地目录由 `omp session unpack --cwd` 决定，所以「远端项目 → 本机目录」
 * 必须先有映射。首次拉取询问用户，之后从台账复用。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyDialog, MyIcon, toast } from '@/components/MyUI'
import { useI18n } from 'vue-i18n'
import { listSessions, pickFolder, remoteSessionList } from '@/api/omp/commands'
import type { SessionMeta, SessionPackMeta } from '@/api/omp/types'
import { useOmpSessionSyncStore } from '@/stores/modules/omp-session-sync'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { pullOne, pushProject, resolveProjectIdentity } from '@/services/omp/session-sync'
import { logError } from '@/services/logger'

defineOptions({ name: 'SessionSyncDialog' })

const props = defineProps<{
  modelValue: boolean
  /** 打开时预选的项目目录（从侧栏右键进来时带上） */
  workspace?: string
}>()
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void }>()

const { t } = useI18n()
const store = useOmpSessionSyncStore()
const projects = useOmpProjectsStore()
const tasksStore = useOmpTasksStore()

type Tab = 'push' | 'pull'
const tab = ref<Tab>('push')
const busy = ref(false)
const statusText = ref('')

/** 本机项目列表（按侧栏可见性过滤掉归档项目） */
const localProjects = computed(() =>
  Object.keys(projects.projects).filter((path) => !projects.isProjectArchived(path)),
)

const selectedProject = ref('')
const remoteItems = ref<SessionPackMeta[]>([])
const remoteLoading = ref(false)
const remoteError = ref('')

/** 本机会话数：推送页显示「本项目有多少条会被推送」 */
const localSessions = ref<SessionMeta[]>([])

const remoteGroups = computed(() => {
  const groups = new Map<string, { name: string; items: SessionPackMeta[] }>()
  for (const item of remoteItems.value) {
    const key = item.projectKey || `dir:${item.projectName}`
    const group = groups.get(key) ?? { name: item.projectName || key, items: [] }
    group.items.push(item)
    groups.set(key, group)
  }
  return [...groups.entries()].map(([key, group]) => ({ key, ...group }))
})

const pushableCount = computed(() => {
  const cwd = selectedProject.value
  if (!cwd) return 0
  return localSessions.value.filter((session) => session.cwd === cwd && !projects.isSessionArchived(session.id)).length
})

const mappedPath = computed(() => {
  const key = pullTarget.value?.projectKey ?? ''
  return key ? store.localPathOf(key) : ''
})

/** 当前选中项目的自动同步开关状态 */
const autoForSelected = computed(() => {
  const cwd = selectedProject.value
  return cwd ? store.projectState(cwd).auto : false
})

function toggleProjectAuto(next: boolean): void {
  const cwd = selectedProject.value
  if (!cwd) return
  store.setProjectAuto(cwd, next)
}

const pullTarget = ref<SessionPackMeta | null>(null)

async function refreshLocal(): Promise<void> {
  try {
    localSessions.value = await listSessions(1000, true)
  } catch (error) {
    logError('sync', '读取本机会话失败', { operation: 'local_session_read', message: String(error) })
  }
}

async function refreshRemote(): Promise<void> {
  remoteLoading.value = true
  remoteError.value = ''
  try {
    remoteItems.value = await remoteSessionList()
  } catch (error) {
    // 远端不可用是正常状态（没开远程 / 没配密钥）：显示原因，不弹错误
    remoteError.value = error instanceof Error ? error.message : String(error)
    remoteItems.value = []
  } finally {
    remoteLoading.value = false
  }
}

watch(
  () => props.modelValue,
  (visible) => {
    if (!visible) return
    selectedProject.value = props.workspace || localProjects.value[0] || ''
    pullTarget.value = null
    void refreshLocal()
    void refreshRemote()
  },
  { immediate: true },
)

/** 推送当前项目。串行执行，逐条报进度。 */
async function runPush(): Promise<void> {
  const cwd = selectedProject.value
  if (!cwd) {
    toast(t('omp.sessionSyncNoProject'), { type: 'warning' })
    return
  }
  busy.value = true
  statusText.value = ''
  try {
    const identity = await resolveProjectIdentity(cwd)
    store.setProjectKey(cwd, identity.key)
    const result = await pushProject(cwd, {
      onProgress: (done, total, label) => {
        statusText.value = `${done}/${total} · ${label}`
      },
    })
    statusText.value = ''
    if (result.failed > 0) {
      // 失败原因跟在冒号后，符合「动作失败：原因」的话术
      toast(`${t('omp.sessionSyncPushFailed')}：${result.messages.slice(0, 3).join('；')}`, {
        type: 'error',
      })
    } else {
      toast(t('omp.sessionSyncPushDone', { pushed: result.pushed, skipped: result.skipped }), {
        type: 'success',
      })
    }
    await refreshRemote()
  } catch (error) {
    toast(`${t('omp.sessionSyncPushFailed')}：${error instanceof Error ? error.message : String(error)}`, {
      type: 'error',
    })
  } finally {
    busy.value = false
    statusText.value = ''
  }
}

/** 选一条远端会话，准备落地。 */
function selectPull(item: SessionPackMeta): void {
  pullTarget.value = item
}

/** 需用户在目标机上指定本地目录：远端路径不可移植，必须由人确认。 */
async function chooseTargetDir(): Promise<void> {
  const target = pullTarget.value
  if (!target) return
  const picked = await pickFolder(t('omp.sessionSyncPickDir'))
  if (!picked) return
  store.bindRemoteProject(target.projectKey, picked)
}

/** 落地选中的远端会话。 */
async function runPull(): Promise<void> {
  const target = pullTarget.value
  if (!target) return
  const localPath = store.localPathOf(target.projectKey)
  if (!localPath) {
    toast(t('omp.sessionSyncNeedDir'), { type: 'warning' })
    return
  }
  busy.value = true
  try {
    const result = await pullOne(target, localPath)
    toast(t('omp.sessionSyncPullDone', { file: result.sessionFile.split(/[\\/]/).pop() ?? '' }), {
      type: 'success',
    })
    // 落地的是新会话文件，侧栏要重新扫盘才看得见——不刷的话用户以为没成功
    await tasksStore.loadTasks(true).catch(() => undefined)
    await refreshLocal()
  } catch (error) {
    toast(`${t('omp.sessionSyncPullFailed')}：${error instanceof Error ? error.message : String(error)}`, {
      type: 'error',
    })
  } finally {
    busy.value = false
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatTime(at: number): string {
  if (!at) return t('omp.sessionSyncNever')
  const date = new Date(at)
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.sessionSyncTitle')"
    size="md"
    body-scroll
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="ss-body">
      <div class="ss-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          :class="{ active: tab === 'push' }"
          :aria-selected="tab === 'push'"
          @click="tab = 'push'"
        >
          {{ t('omp.sessionSyncTabPush') }}
        </button>
        <button
          type="button"
          role="tab"
          :class="{ active: tab === 'pull' }"
          :aria-selected="tab === 'pull'"
          @click="tab = 'pull'"
        >
          {{ t('omp.sessionSyncTabPull') }}
        </button>
      </div>

      <!-- 推送：选本机项目 → 把不在运行的会话打包上传 -->
      <section v-if="tab === 'push'" class="ss-section">
        <label class="ss-field">
          <span class="ss-label">{{ t('omp.sessionSyncLocalProject') }}</span>
          <select v-model="selectedProject" class="ss-select">
            <option v-for="path in localProjects" :key="path" :value="path">
              {{ projects.projects[path]?.name || path }}
            </option>
          </select>
        </label>
        <p class="ss-hint">
          {{ t('omp.sessionSyncPushHint', { count: pushableCount }) }}
        </p>
        <label class="ss-field ss-inline">
          <input
            type="checkbox"
            :checked="autoForSelected"
            :disabled="busy || !selectedProject"
            @change="toggleProjectAuto(($event.target as HTMLInputElement).checked)"
          />
          <span class="ss-label">{{ t('omp.sessionSyncProjectAuto') }}</span>
        </label>
        <p class="ss-hint">{{ t('omp.sessionSyncProjectAutoHint') }}</p>
        <div class="ss-actions">
          <MyButton variant="primary" :disabled="busy || !selectedProject" @click="runPush">
            <MyIcon name="Upload" />
            {{ busy ? t('omp.sessionSyncWorking') : t('omp.sessionSyncPushNow') }}
          </MyButton>
          <span v-if="statusText" class="ss-status">{{ statusText }}</span>
        </div>
      </section>

      <!-- 拉取：列远端项目 → 选本地目录 → 落地 -->
      <section v-else class="ss-section">
        <p v-if="remoteLoading" class="ss-hint">{{ t('omp.sessionSyncLoading') }}</p>
        <p v-else-if="remoteError" class="ss-hint ss-error">{{ remoteError }}</p>
        <p v-else-if="remoteGroups.length === 0" class="ss-hint">{{ t('omp.sessionSyncEmpty') }}</p>
        <template v-else>
          <div v-for="group in remoteGroups" :key="group.key" class="ss-group">
            <h4 class="ss-group-title">{{ group.name }}</h4>
            <p class="ss-group-path">{{ t('omp.sessionSyncRemotePath') }}：{{ group.items[0]?.cwd }}</p>
            <button
              v-for="item in group.items"
              :key="item.sessionId"
              type="button"
              class="ss-item"
              :class="{ active: pullTarget?.sessionId === item.sessionId }"
              @click="selectPull(item)"
            >
              <span class="ss-item-title">{{ item.title || item.sessionId }}</span>
              <span class="ss-item-meta">
                {{ formatBytes(item.bytes) }} · {{ formatTime(item.updatedAt) }} · v{{ item.revision }}
              </span>
            </button>
          </div>
        </template>

        <div v-if="pullTarget" class="ss-target">
          <span class="ss-label">{{ t('omp.sessionSyncTargetDir') }}</span>
          <div class="ss-target-row">
            <code class="ss-path">{{ mappedPath || t('omp.sessionSyncNoDir') }}</code>
            <MyButton size="small" :disabled="busy" @click="chooseTargetDir">
              {{ t('omp.sessionSyncPickDir') }}
            </MyButton>
          </div>
          <p class="ss-hint">{{ t('omp.sessionSyncPathHint') }}</p>
          <div class="ss-actions">
            <MyButton variant="primary" :disabled="busy || !mappedPath" @click="runPull">
              <MyIcon name="Download" />
              {{ busy ? t('omp.sessionSyncWorking') : t('omp.sessionSyncPullNow') }}
            </MyButton>
          </div>
        </div>
      </section>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.ss-body {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.ss-tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  width: fit-content;

  button {
    border: 0;
    background: transparent;
    color: var(--text-secondary);
    padding: 6px 14px;
    border-radius: calc($radius-md - 2px);
    cursor: pointer;

    &.active {
      background: var(--bg-elevated);
      color: var(--text-primary);
    }
  }
}

.ss-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ss-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

/* 一行内的复选框 + 说明：不占整行高度 */
.ss-inline {
  flex-direction: row;
  align-items: center;
  gap: 8px;
  cursor: pointer;
}

.ss-label {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.ss-select {
  width: 100%;
  padding: 8px 10px;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: var(--bg-base);
  color: var(--text-primary);
  font-size: $fs-sm;
}

.ss-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  line-height: 1.5;
}

.ss-error {
  color: var(--danger);
}

.ss-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ss-status {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.ss-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
}

.ss-group-title {
  margin: 0;
  font-size: $fs-sm;
  font-weight: 600;
}

.ss-group-path {
  margin: 0 0 4px;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  word-break: break-all;
}

.ss-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  cursor: pointer;
  text-align: left;

  &:hover {
    background: var(--bg-hover);
  }

  &.active {
    border-color: var(--accent);
    background: var(--bg-elevated);
  }
}

.ss-item-title {
  font-size: $fs-sm;
  color: var(--text-primary);
}

.ss-item-meta {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.ss-target {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-base);
}

.ss-target-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ss-path {
  flex: 1;
  font-size: $fs-xs;
  color: var(--text-secondary);
  word-break: break-all;
}
</style>

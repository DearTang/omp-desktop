<script setup lang="ts">
/**
 * 上下文文件管理（AGENTS.md / RULES.md / SYSTEM.md / APPEND_SYSTEM.md）：
 * omp 启动（新会话）时读取这些文件作为常驻指令——
 * - AGENTS.md：常规项目/全局指令（项目 .omp/ 版本遮蔽根目录版本）；
 * - RULES.md：强制规则（项目与用户级同时生效）；
 * - SYSTEM.md：替换内置系统提示词（换 Agent 人格）；
 * - APPEND_SYSTEM.md：向系统提示词追加文本（比替换安全）。
 * 每类分项目级（当前工作区 .omp/）与用户级（~/.omp/agent/）两个编辑位。
 */
import { computed, onActivated, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter, onBeforeRouteLeave } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MySelect, MyTextArea, confirmDialog, toast } from '@/components/MyUI'
import { listContextFiles, pickFolder, saveContextFile } from '@/api/omp/commands'
import {
  consumePendingContextFocus,
  emitContextChanged,
  onContextChanged,
  onContextFocus,
  type ContextFocusPayload,
} from '@/services/omp/context-events'
import ContextOptimizeDialog from './ContextOptimizeDialog.vue'
import { isTauriRuntime , canInvokeCommands } from '@/api/omp/bridge'
import { allSessions } from '@/services/omp/session-registry'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpContextFile } from '@/api/omp/types'

defineOptions({ name: 'ContextFilesPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()
const projectsStore = useOmpProjectsStore()
const tasksStore = useOmpTasksStore()
const router = useRouter()

/** 项目级作用域的目标项目：默认取全局工作区，可在本面板改选（不改全局默认值） */
const pickedProject = ref('')

const effectiveWorkspace = computed(() => pickedProject.value || settings.activeWorkspace || '')

// el-select 把空串当作「未选择」渲染成 placeholder，所以这里必须始终给出具体路径：
// 全局工作区一变就同步过来（用户在侧栏切项目，本面板跟着走）。
watch(
  () => settings.activeWorkspace,
  (workspace) => {
    pickedProject.value = workspace || ''
  },
  { immediate: true },
)

/**
 * 项目下拉候选：侧栏已知项目 + 项目元数据 + 本次手选的目录。
 * 已归档项目不列（它们的 .omp 目录通常已随项目移走）。
 */
const projectOptions = computed(() => {
  const paths = new Set<string>()
  for (const group of tasksStore.groupedTasks) {
    if (group.cwd && !group.cwd.startsWith('remote:') && !projectsStore.isProjectArchived(group.cwd)) paths.add(group.cwd)
  }
  for (const meta of Object.values(projectsStore.projects)) {
    if (meta.path && !meta.archivedAt) paths.add(meta.path)
  }
  if (pickedProject.value) paths.add(pickedProject.value)
  return [...paths]
    .sort()
    .map((path) => ({ label: projectsStore.projectNameOf(path), value: path }))
})

async function pickProject(): Promise<void> {
  const picked = await pickFolder(t('omp.contextProjectPick'))
  if (!picked) return
  pickedProject.value = picked
}

/** MySelect 的回调签名是 unknown：这里只接受字符串路径，其余值一律忽略 */
function onPickProject(value: unknown): void {
  if (typeof value === 'string') pickedProject.value = value
}

const KIND_LABEL_KEYS: Record<OmpContextFile['kind'], string> = {
  agents: 'omp.contextKindAgents',
  evolved: 'omp.contextKindEvolved',
  rules: 'omp.contextKindRules',
  system: 'omp.contextKindSystem',
  appendSystem: 'omp.contextKindAppendSystem',
}

const KIND_DESC_KEYS: Record<OmpContextFile['kind'], string> = {
  agents: 'omp.contextKindAgentsDesc',
  evolved: 'omp.contextKindEvolvedDesc',
  rules: 'omp.contextKindRulesDesc',
  system: 'omp.contextKindSystemDesc',
  appendSystem: 'omp.contextKindAppendSystemDesc',
}

const KINDS: OmpContextFile['kind'][] = ['agents', 'evolved', 'rules', 'system', 'appendSystem']
const SCOPES: OmpContextFile['scope'][] = ['project', 'user']

/** 当前编辑的文件（kind + scope 唯一） */
const selected = ref<{ kind: OmpContextFile['kind']; scope: OmpContextFile['scope'] }>({
  kind: 'agents',
  scope: 'project',
})

const entries = ref<OmpContextFile[]>([])
const loading = ref(false)
const loadError = ref('')
/** 编辑草稿与各自磁盘基线（按 `workspace|kind|scope` 记账，切换工作区互不串稿） */
const drafts = ref<Record<string, string>>({})
const baselines = ref<Record<string, string>>({})
/** 每个槽位打开编辑器时的磁盘指纹：保存时回传做乐观并发校验。
 *  未编辑的槽位随加载刷新；有未保存草稿时**保持旧值**——否则磁盘被别人改过也会被
 *  当成「我看到的版本」，冲突检测形同虚设。 */
const revisions = ref<Record<string, string>>({})
/** 保存中的草稿键 */
const savingKey = ref('')
/** 每个工作区独立的 load/save 代数：只有最后发起的请求可以回写 UI */
const requestGenerations = new Map<string, number>()

const workspaceKey = (workspace: string | null | undefined): string =>
  workspace?.trim() ? `workspace:${workspace}` : 'workspace:global'

const keyOf = (
  workspace: string | null | undefined,
  kind: OmpContextFile['kind'],
  scope: OmpContextFile['scope'],
): string => `${workspaceKey(workspace)}|${kind}|${scope}`

function beginRequest(key: string): number {
  const generation = (requestGenerations.get(key) ?? 0) + 1
  requestGenerations.set(key, generation)
  return generation
}

function isLatestRequest(key: string, generation: number): boolean {
  return requestGenerations.get(key) === generation
}

const currentEntry = computed(
  () => entries.value.find((entry) => entry.kind === selected.value.kind && entry.scope === selected.value.scope) ?? null,
)

const currentKey = computed(() =>
  keyOf(effectiveWorkspace.value || null, selected.value.kind, selected.value.scope),
)

const currentDraft = computed({
  get: () => drafts.value[currentKey.value] ?? currentEntry.value?.content ?? '',
  set: (value: string) => {
    drafts.value[currentKey.value] = value
  },
})

/** 草稿与磁盘基线不一致时提示保存 */
const dirty = computed(
  () =>
    currentEntry.value !== null &&
    currentDraft.value !== (baselines.value[currentKey.value] ?? currentEntry.value.content),
)

const hasWorkspace = computed(() => !!effectiveWorkspace.value)

/** 当前条目是否可编辑：占位（无工作区）与不可读（权限/占用）都要禁改 */
const editable = computed(() => !!currentEntry.value && currentEntry.value.path !== '' && currentEntry.value.readable !== false)

/** 任一工作区留有未保存修改时都应触发离开守卫 */
const anyDirty = computed(() =>
  Object.keys(drafts.value).some((key) => drafts.value[key] !== baselines.value[key]),
)

function mergeLoadedDrafts(
  next: OmpContextFile[],
  workspace: string | null,
  syncRevisions = false,
): void {
  for (const entry of next) {
    const key = keyOf(workspace, entry.kind, entry.scope)
    const hasDraft = Object.prototype.hasOwnProperty.call(drafts.value, key)
    // 未编辑的条目跟随最新磁盘内容；已编辑（含清空）的草稿必须保留
    if (!hasDraft || drafts.value[key] === baselines.value[key]) {
      drafts.value[key] = entry.content
      baselines.value[key] = entry.content
      revisions.value[key] = entry.revision
    } else if (syncRevisions) {
      // 冲突后重新加载：草稿保留（用户还没丢东西），但基线与指纹必须换成磁盘现状。
      // 只刷新 entries 而不刷 revisions 的话，下一次保存仍拿旧指纹比对，
      // 会永久冲突下去——「重新加载后再保存」这条提示就成了死路。
      baselines.value[key] = entry.content
      revisions.value[key] = entry.revision
    }
  }
}

async function load(syncRevisions = false): Promise<void> {
  if (!canInvokeCommands()) return
  const workspace = effectiveWorkspace.value || null
  const requestKey = workspaceKey(workspace)
  const generation = beginRequest(requestKey)
  loading.value = true
  loadError.value = ''
  try {
    const next = await listContextFiles(workspace || undefined)
    if (
      !isLatestRequest(requestKey, generation) ||
      workspaceKey(effectiveWorkspace.value || null) !== requestKey
    ) {
      return
    }
    entries.value = next
    mergeLoadedDrafts(next, workspace, syncRevisions)
    // 无工作区时项目级槽位全部禁用，选中项留在项目级会让右侧停在一个点不动的提示上
    if (!workspace && selected.value.scope === 'project') {
      selected.value = { kind: selected.value.kind, scope: 'user' }
    }
    if (pendingOpenOptimize.value) {
      pendingOpenOptimize.value = false
      if (currentEntry.value?.exists && editable.value) {
        optimizeOpen.value = true
      }
    }
  } catch (error) {
    if (
      isLatestRequest(requestKey, generation) &&
      workspaceKey(effectiveWorkspace.value || null) === requestKey
    ) {
      loadError.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (
      isLatestRequest(requestKey, generation) &&
      workspaceKey(effectiveWorkspace.value || null) === requestKey
    ) {
      loading.value = false
    }
  }
}

/** 跨面板跳来要求拉起优化弹窗：挂在状态上等最后胜出的 load() 兑现，防 onMounted+onActivated 竞态吞掉 */
const pendingOpenOptimize = ref(false)
/** 优化对话框开关：只在当前槽位存在文件时可用（没有文件就没有备份可回滚） */
const optimizeOpen = ref(false)

async function applyFocusRequest(payload: ContextFocusPayload): Promise<void> {
  const scope = payload.scope === 'project' && !effectiveWorkspace.value ? 'user' : payload.scope
  selected.value = { kind: payload.kind, scope }
  pendingOpenOptimize.value = Boolean(payload.openOptimize)
  await load()
}

onMounted(() => {
  const pending = consumePendingContextFocus()
  if (pending) void applyFocusRequest(pending)
  else void load()
})
// 设置页用 KeepAlive 缓存本面板：切回来时磁盘可能已被自学习规则写入或另一个窗口改过，
// 只挂 onMounted 的话列表会一直停在打开那一刻
onActivated(() => {
  const pending = consumePendingContextFocus()
  if (pending) void applyFocusRequest(pending)
  else void load()
})
// 同屏的自学习规则面板写入后立即刷新（反过来同理）
const offContextChanged = onContextChanged(() => void load())
const offContextFocus = onContextFocus((payload) => void applyFocusRequest(payload))

// 工作区切换后重拉：面板先于工作区选择打开时项目级条目是占位，选完工作区必须补齐。
// 面板内改选项目同样走这里——项目级路径必须跟着下拉走。
watch(
  effectiveWorkspace,
  () => void load(),
)

/** 优化或回滚写入后：推进基线与指纹，避免下一次保存被判成并发冲突 */
function onOptimized(entry: OmpContextFile): void {
  const key = keyOf(effectiveWorkspace.value || null, entry.kind, entry.scope)
  const index = entries.value.findIndex(
    (item) => item.kind === entry.kind && item.scope === entry.scope,
  )
  if (index >= 0) entries.value[index] = entry
  baselines.value[key] = entry.content
  drafts.value[key] = entry.content
  revisions.value[key] = entry.revision
  emitContextChanged({ kind: entry.kind, scope: entry.scope, path: entry.path })
}

async function save(): Promise<void> {
  if (!dirty.value || !editable.value || savingKey.value) return
  // await 前固定工作区、条目与请求代数：保存期间切工作区/卡片也不会回填到别处
  const workspace = effectiveWorkspace.value || null
  const kind = selected.value.kind
  const scope = selected.value.scope
  const key = keyOf(workspace, kind, scope)
  const requestKey = workspaceKey(workspace)
  const generation = beginRequest(requestKey)
  const content = currentDraft.value
  savingKey.value = key
  try {
    const entry = await saveContextFile(kind, scope, content, workspace || undefined, revisions.value[key])
    if (isLatestRequest(requestKey, generation)) {
      // 保存期间继续输入时只推进磁盘基线，不能用响应覆盖新草稿
      baselines.value[key] = entry.content
      revisions.value[key] = entry.revision
      if (drafts.value[key] === content) drafts.value[key] = entry.content
      if (workspaceKey(effectiveWorkspace.value || null) === requestKey) {
        const index = entries.value.findIndex(
          (item) => item.kind === entry.kind && item.scope === entry.scope,
        )
        if (index >= 0) entries.value[index] = entry
        loadError.value = ''
      }
    }
    // 同屏的自进化面板要立刻看到这份新内容（它自己写入时也会广播回来）
    emitContextChanged({ kind: entry.kind, scope: entry.scope, path: entry.path })
    // 保存成功 ≠ 已生效：引擎只在新会话启动时读这些文件，有旧会话在跑时必须说清楚
    toast(
      t('omp.contextFileSaved'),
      runningSessionCount.value > 0
        ? {
            type: 'success',
            action: {
              label: t('omp.newSession'),
              onClick: () => void startFreshSession(),
            },
          }
        : { type: 'success' },
    )
  } catch (error) {
    // Rust 侧以 `conflict:` 前缀标记乐观并发失败：磁盘被演化建议或另一个窗口改过
    const message = error instanceof Error ? error.message : ''
    toast(
      message.startsWith('conflict:')
        ? t('omp.contextFileConflict')
        : `${t('omp.contextFileSaveFailed')}${message}`,
      { type: 'error' },
    )
    if (message.startsWith('conflict:')) void load(true)
  } finally {
    savingKey.value = ''
  }
}

function entryOf(kind: OmpContextFile['kind'], scope: OmpContextFile['scope']): OmpContextFile | undefined {
  return entries.value.find((entry) => entry.kind === kind && entry.scope === scope)
}

/* ---------- 索引栏（左）：8 个文件槽位一次全露，状态与未保存标记就地显示 ---------- */

type SlotState = 'active' | 'missing' | 'unreadable' | 'blocked'

interface RailSlot {
  kind: OmpContextFile['kind']
  scope: OmpContextFile['scope']
  state: SlotState
  dirty: boolean
  disabled: boolean
}

function slotState(entry: OmpContextFile | undefined): SlotState {
  if (!entry || entry.path === '') return 'blocked'
  if (entry.readable === false) return 'unreadable'
  return entry.exists ? 'active' : 'missing'
}

/** 分组副标题用真实目录：用户级 ~/.omp/agent，项目级 <工作区>/.omp。
 *  左栏只有 216px，完整路径必然截断且丢掉最有辨识度的末段——只留末尾两段，title 给全文。 */
function scopeDir(scope: OmpContextFile['scope']): { short: string; full: string } {
  const entry = entries.value.find((item) => item.scope === scope && item.path !== '')
  if (!entry) return { short: '', full: '' }
  const full = entry.path.replace(/[\\/][^\\/]+$/, '')
  const segments = full.split(/[\\/]/).filter(Boolean)
  return {
    short: segments.length <= 2 ? full : `…/${segments.slice(-2).join('/')}`,
    full,
  }
}

const scopeGroups = computed(() =>
  SCOPES.map((scope) => {
    const dir = scopeDir(scope)
    return {
      scope,
      dir: dir.short,
      fullDir: dir.full,
      slots: KINDS.map<RailSlot>((kind) => {
        const key = keyOf(effectiveWorkspace.value || null, kind, scope)
        return {
          kind,
          scope,
          state: slotState(entryOf(kind, scope)),
          dirty: drafts.value[key] !== baselines.value[key],
          // ref 在 script 内不会自动解包：`!hasWorkspace` 恒为 false，槽位将永不禁用
          disabled: scope === 'project' && !hasWorkspace.value,
        }
      }),
    }
  }),
)

function selectSlot(slot: RailSlot): void {
  if (slot.disabled) return
  selected.value = { kind: slot.kind, scope: slot.scope }
}

const currentSlotState = computed(() => slotState(currentEntry.value ?? undefined))

/** 徽标文案：三态与索引栏圆点同源，避免两处各判一次 */
const currentStateLabel = computed(() => {
  switch (currentSlotState.value) {
    case 'active':
      return t('omp.contextFileExists')
    case 'unreadable':
      return t('omp.contextFileUnreadable')
    default:
      return t('omp.contextFileMissing')
  }
})

/** 编辑器的行/字符数：指令文件每条都会进上下文，规模是真实成本 */
const draftStats = computed(() => {
  const text = currentDraft.value
  return {
    lines: text === '' ? 0 : text.split(/\r?\n/).length,
    chars: text.length,
  }
})

async function copyPath(): Promise<void> {
  if (!currentEntry.value?.path) return
  try {
    await navigator.clipboard.writeText(currentEntry.value.path)
    toast(t('message.copyOk'), { type: 'success' })
  } catch {
    toast(t('message.copyFail'), { type: 'warning' })
  }
}

/* ---------- 生效时机 ----------
 * 上下文文件由 omp 进程在启动时读取（--cwd 下解析），因此：
 * - 不需要重启应用：ompDesktop 只是宿主，提示词由每个会话的 omp 子进程负责；
 * - 已打开的会话不会重读：它们的系统提示词在 spawn 那刻就固定了。
 * 有运行中会话时才提示「新建会话」——没有旧会话在跑就没有可误导的对象。
 */
const runningSessionCount = computed(
  () => allSessions().filter((session) => !session.isDisposed && session.state.status.exitCode === null).length,
)

async function startFreshSession(): Promise<void> {
  // 先确认未保存草稿，避免离开守卫在跳转中途弹窗、和新会话启动抢焦点
  if (!(await confirmLeave())) return
  const cwd = effectiveWorkspace.value || undefined
  await router.push({ path: '/workbench', query: { task: 'new', ...(cwd ? { cwd } : {}), t: String(Date.now()) } })
}

/* ---------- 离开守卫：未保存草稿不静默丢（对齐 ModelsPanel 的保存确认） ---------- */

/** 离开前确认（路由切换 / 关窗）；选择「继续编辑」则中断离开 */
async function confirmLeave(): Promise<boolean> {
  if (!anyDirty.value) return true
  return confirmDialog({
    title: t('omp.contextLeaveTitle'),
    message: t('omp.contextLeaveHint'),
    type: 'warning',
    confirmButtonText: t('omp.contextLeaveConfirm'),
    cancelButtonText: t('common.cancel'),
  })
}

onBeforeRouteLeave(async () => await confirmLeave())

function onBeforeUnload(event: BeforeUnloadEvent): void {
  if (!anyDirty.value) return
  event.preventDefault()
  // 兼容仍要求 legacy returnValue 的 WebView；现代浏览器会显示通用提示。
  event.returnValue = t('omp.contextLeaveHint')
}

window.addEventListener('beforeunload', onBeforeUnload)
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', onBeforeUnload)
  offContextChanged()
  offContextFocus()
})
</script>

<template>
  <div class="context-panel">
    <!-- 生效时机：一行说完（原先是「段落说明 + 提示框」两块，占掉半屏）。
         有会话在跑时才补一句实况与「新建会话」入口。 -->
    <p class="context-note">
      <MyIcon name="InfoFilled" class="note-icon" />
      <span class="note-text">{{ t('omp.contextFilesHint') }}</span>
      <template v-if="runningSessionCount > 0">
        <span class="note-dot" aria-hidden="true">·</span>
        <span class="note-running">{{ t('omp.contextEffectRunning', { n: runningSessionCount }) }}</span>
        <button type="button" class="note-action" @click="startFreshSession">
          {{ t('omp.newSession') }}
        </button>
      </template>
    </p>

    <!-- 浏览器预览：Tauri 命令不可用，给出与其它面板一致的提示而不是空编辑器 -->
    <div v-if="!canInvokeCommands()" class="context-state">{{ t('omp.previewBanner') }}</div>

    <div v-else-if="loading" class="context-state">{{ t('common.loading') }}</div>
    <div v-else-if="loadError" class="context-state context-error">
      {{ t('omp.contextLoadFailed') }}{{ loadError }}
    </div>
    <template v-else>
      <div class="context-layout">
        <!-- 左：8 个文件槽位（4 类 × 2 作用域）一屏全露，状态就地显示 -->
        <nav class="context-rail" :aria-label="t('omp.settingsContextFiles')">
          <section v-for="group in scopeGroups" :key="group.scope" class="rail-group">
            <header class="rail-head">
              <span class="rail-scope">{{ group.scope === 'project' ? t('omp.contextScopeProject') : t('omp.contextScopeUser') }}</span>
              <span v-if="group.dir" class="rail-dir" :title="group.fullDir">{{ group.dir }}</span>
            </header>
            <button
              v-for="slot in group.slots"
              :key="`${slot.scope}-${slot.kind}`"
              type="button"
              class="rail-slot"
              :class="{
                active: selected.kind === slot.kind && selected.scope === slot.scope,
                muted: slot.state === 'blocked' || slot.state === 'unreadable',
              }"
              :disabled="slot.disabled"
              :aria-current="selected.kind === slot.kind && selected.scope === slot.scope ? 'true' : undefined"
              @click="selectSlot(slot)"
            >
              <span class="rail-dot" :class="`is-${slot.state}`" aria-hidden="true" />
              <span class="rail-name">{{ t(KIND_LABEL_KEYS[slot.kind]) }}</span>
              <span v-if="slot.dirty" class="rail-dirty" :title="t('omp.contextFileDirty')" aria-hidden="true" />
            </button>
            <p v-if="group.scope === 'project' && !hasWorkspace" class="rail-note">
              {{ t('omp.contextNeedWorkspace') }}
            </p>
          </section>
        </nav>

        <!-- 右：当前文件 -->
        <div class="context-main">
          <div v-if="selected.scope === 'project' && !hasWorkspace" class="context-state">
            {{ t('omp.contextNeedWorkspace') }}
          </div>
          <template v-else>
            <header class="main-head">
              <div class="main-title-row">
                <span class="main-name">{{ t(KIND_LABEL_KEYS[selected.kind]) }}</span>
                <span class="main-badge" :class="`is-${currentSlotState}`">{{ currentStateLabel }}</span>
                <span class="main-flex" />
                <!-- 项目选择：项目级槽位读哪个目录，全局控件（用户级槽位也照样显示，
                     否则切到用户级就改不了项目） -->
                <MySelect
                  :model-value="pickedProject"
                  :options="projectOptions"
                  size="small"
                  filterable
                  class="main-project-select"
                  :aria-label="t('omp.contextProjectLabel')"
                  @update:model-value="onPickProject"
                />
                <button type="button" class="main-pick" :title="t('omp.contextProjectPick')" @click="pickProject">
                  <MyIcon name="FolderOpened" />
                </button>
              </div>
              <div class="main-meta-row">
                <span class="kind-desc">{{ t(KIND_DESC_KEYS[selected.kind]) }}</span>
                <button
                  v-if="currentEntry?.path"
                  type="button"
                  class="main-path"
                  :title="`${currentEntry.path}\n${t('omp.contextCopyPath')}`"
                  @click="copyPath"
                >
                  <span class="main-path-text">{{ currentEntry.path }}</span>
                  <MyIcon name="CopyDocument" class="main-path-icon" />
                </button>
              </div>
            </header>

            <MyTextArea v-model="currentDraft" :rows="14" class="context-editor" :disabled="!editable" />

            <footer class="entry-actions">
              <span class="entry-stats">{{ t('omp.contextFileStats', draftStats) }}</span>
              <span v-if="dirty && editable" class="dirty-hint">{{ t('omp.contextFileDirty') }}</span>
              <span class="entry-flex" />
              <MyButton
                size="small"
                :disabled="!editable || !currentEntry?.exists"
                @click="optimizeOpen = true"
              >
                {{ t('omp.contextOptimizeOpen') }}
              </MyButton>
              <MyButton
                size="small"
                variant="primary"
                :disabled="!dirty || !editable || !!savingKey"
                :loading="!!savingKey"
                @click="save"
              >
                {{ t('common.save') }}
              </MyButton>
            </footer>
            <!-- 优化与回滚：整份重生成 + 逐条意见 + 秒级备份回滚 -->
            <ContextOptimizeDialog
              v-model="optimizeOpen"
              :kind="selected.kind"
              :scope="selected.scope"
              :content="currentDraft"
              :revision="revisions[currentKey] ?? ''"
              :cwd="effectiveWorkspace || undefined"
              @applied="onOptimized"
            />
          </template>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
.context-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.context-state {
  padding: $space-4 0;
  text-align: center;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.context-error {
  color: var(--danger);
  overflow-wrap: anywhere;
}

/* 生效时机：一行带过，图标 + 正文 + 可选的实况与动作同行 */
.context-note {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: $space-1;
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.note-icon {
  align-self: center;
  flex-shrink: 0;
  color: var(--accent);
}

.note-text {
  color: var(--text-secondary);
}

.note-dot {
  color: var(--text-disabled);
}

.note-running {
  color: var(--text-tertiary);
}

.note-action {
  padding: 0;
  border: none;
  background: transparent;
  font-size: $fs-xs;
  color: var(--accent);
  cursor: pointer;

  &:hover {
    color: var(--accent-hover);
    text-decoration: underline;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: $radius-sm;
  }
}

/* ---------- 左索引 + 右编辑器 ---------- */
.context-layout {
  display: grid;
  grid-template-columns: 200px minmax(0, 1fr);
  gap: $space-4;
  align-items: start;
}

.context-rail {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--surface-translucent);
}

.rail-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.rail-head {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: $space-1 $space-2 $space-1;
}

.rail-scope {
  font-size: $fs-xs;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-secondary);
}

.rail-dir {
  display: block;
  max-width: 100%;
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.3;
  color: var(--text-disabled);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rail-slot {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  font-size: $fs-sm;
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;
  transition: background $duration-fast $ease-out, color $duration-fast $ease-out;

  &:hover:not(:disabled) {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  &.active {
    background: var(--accent-subtle);
    color: var(--text-primary);
    font-weight: 600;
  }

  &.muted {
    color: var(--text-tertiary);
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }
}

/* 状态点：存在=实心语义色，缺失=空心，不可读=警示色，无工作区=极淡 */
.rail-dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: $radius-full;
  border: 1px solid currentColor;

  &.is-active {
    border-color: var(--success);
    background: var(--success);
  }

  &.is-missing {
    border-color: var(--border-strong);
    background: transparent;
  }

  &.is-unreadable {
    border-color: var(--danger);
    background: var(--danger);
  }

  &.is-blocked {
    border-color: var(--text-disabled);
    background: transparent;
    opacity: 0.5;
  }
}

.rail-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rail-dirty {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: $radius-full;
  background: var(--warning);
}

.rail-note {
  margin: $space-1 $space-2 0;
  font-size: $fs-xs;
  line-height: 1.4;
  color: var(--text-tertiary);
}

/* ---------- 右：当前文件 ---------- */
.context-main {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-width: 0;
}

.main-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.main-title-row {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.main-name {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.main-badge {
  padding: 1px $space-2;
  border-radius: $radius-full;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  background: var(--bg-elevated);

  &.is-active {
    color: var(--success);
    background: var(--success-subtle);
  }

  &.is-unreadable {
    color: var(--danger);
    background: var(--danger-subtle);
  }
}

.main-flex {
  flex: 1;
}

/* 项目选择：占满剩余宽度前先让路径有地方显示，上限 320px */
/* v1.47.7 起 class 落 MyFieldShell 根（.my-field），内层控件是 .my-select。
   EP 时代的 .el-select 已不存在，那条 :deep 从未生效过。 */
.main-project-select {
  width: 220px;

  :deep(.my-select) {
    width: 100%;
  }
}

.main-pick {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--accent);
    border-color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 第二行：类型说明 + 文件路径（都可截断，路径整行可点复制） */
.main-meta-row {
  display: flex;
  align-items: center;
  gap: $space-3;
  min-width: 0;
}

.kind-desc {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  line-height: 1.5;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.main-path {
  display: flex;
  align-items: center;
  gap: $space-1;
  max-width: 45%;
  padding: 0;
  border: none;
  background: transparent;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
  cursor: pointer;
  text-align: left;

  &:hover {
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: $radius-sm;
  }
}

.main-path-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.main-path-icon {
  flex-shrink: 0;
  opacity: 0;
  transition: opacity $duration-fast $ease-out;
}

.main-path:hover .main-path-icon,
.main-path:focus-visible .main-path-icon {
  opacity: 1;
}

.context-editor {
  :deep(textarea) {
    font-family: inherit;
    line-height: 1.65;
  }
}

.entry-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.entry-stats {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

.entry-flex {
  flex: 1;
}

.dirty-hint {
  font-size: $fs-xs;
  color: var(--warning);
}

/* 窄窗口：索引栏转为横向铺开，编辑器占满整行 */
@media (max-width: 760px) {
  .context-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .context-rail {
    flex-direction: row;
    flex-wrap: wrap;
    gap: $space-2 $space-4;
  }

  .rail-group {
    min-width: 180px;
  }

  .main-project-select {
    width: 160px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .rail-slot,
  .main-path-icon {
    transition: none;
  }
}
</style>

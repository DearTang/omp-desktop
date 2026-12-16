<script setup lang="ts">
/**
 * 定时任务管理弹窗：任务列表（启停 / 立即执行 / 编辑 / 删除 / 执行记录）+ 新建编辑表单。
 *
 * 表单字段对齐「发起任务」全量形态：归属项目（仅未归档）、任务标题、cron（预设辅助 +
 * 自定义表达式 + 未来 5 次触发预览）、执行内容、模型（对话窗口同款 ModelPicker，
 * 供应商+模型级联）、思考强度、模式、附件、提示词优化（复用 omp 服务）。
 * 编辑已有任务时 cron 反推不可靠（预设 ↔ 表达式多对一），一律落「自定义」档展示原表达式。
 */
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import {
  MyButton,
  MyDialog,
  MyEmpty,
  MyIcon,
  MyIconButton,
  confirmDialog,
  toast,
} from '@/components/MyUI'
import { listOmpModels, pickFiles, pickFolder } from '@/api/omp/commands'
import type { OmpModelInfo } from '@/api/omp/types'
import { THINKING_LEVELS, useOmpSettingsStore, type ThinkingLevel } from '@/stores/modules/omp-settings'
import { thinkingLevelsFor } from '@/services/omp/thinking-levels'
import { parseThinkingSpec } from '@/services/omp/transcript'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpSchedulesStore, type ScheduleRunRecord, type ScheduleTask } from '@/stores/modules/omp-schedules'
import { runScheduleNow } from '@/services/omp/schedule-runner'
import { optimizePrompt } from '@/services/omp/prompt-optimizer'
import { cronDescribeKey, nextCronRun, parseCron } from '@/services/omp/cron'
import { CHAT_MODES, CHAT_MODE_META } from '@/config/ompPrompts'
import { formatCost, formatDateTime } from '@/utils/format'
import { filterDisabledModels } from '@/config/ompProviders'
import ModelPicker from './ModelPicker.vue'
import ProjectTypeBadge from './ProjectTypeBadge.vue'

defineOptions({ name: 'ScheduleManagerDialog' })

const visible = defineModel<boolean>({ default: false })

const { t } = useLocale()
const router = useRouter()
const store = useOmpSchedulesStore()
const settings = useOmpSettingsStore()
const projectsStore = useOmpProjectsStore()
const tasksStore = useOmpTasksStore()

/** 编辑中的草稿（null = 非编辑态）；历史态单独记任务对象 */
const editing = ref<ScheduleTask | null>(null)
const historyFor = ref<ScheduleTask | null>(null)

/* ---------- cron 编写辅助 ---------- */

type CronPreset = 'daily' | 'weekdays' | 'hourly' | 'everyN' | 'weekly' | 'monthly' | 'custom'

const cronPreset = ref<CronPreset>('daily')
/** 选择器清空时会写入 null，类型如实声明，避免调用点误以为恒为 string */
const cronTime = ref<string | null>('09:00')
const cronWeekday = ref(1)
const cronMonthDay = ref(1)
const cronEveryN = ref(30)
const cronCustom = ref('30 9 * * *')

const presetOptions: Array<{ value: CronPreset; label: string }> = [
  { value: 'daily', label: t('omp.cronPresetDaily') },
  { value: 'weekdays', label: t('omp.cronPresetWeekdays') },
  { value: 'weekly', label: t('omp.cronPresetWeekly') },
  { value: 'monthly', label: t('omp.cronPresetMonthly') },
  { value: 'hourly', label: t('omp.cronPresetHourly') },
  { value: 'everyN', label: t('omp.cronPresetEveryN') },
  { value: 'custom', label: t('omp.cronPresetCustom') },
]

/** 周几标签：复用 auto-switch 的星期词条（其值域 1-7，7=周日） */
const weekdayOptions = Array.from({ length: 7 }, (_, index) => {
  const day = index + 1
  return { value: day, label: t(`omp.autoSwitchDay${day}`) }
})

/**
 * 时间选择器可被清空（Element Plus 默认 clearable，清空后 v-model 变 null）。
 * `cronTime` 的声明就是 `string | null`；这里再按默认时间兜一层，避免
 * `cronExpr` 在渲染中因空值抛错、把整个表单弄成不可用。
 */
function splitTime(): [string, string] {
  const raw = typeof cronTime.value === 'string' ? cronTime.value : ''
  const [hh = '9', mm = '0'] = raw.split(':')
  return [hh || '9', mm || '0']
}

/** 当前辅助状态对应的 cron 表达式 */
const cronExpr = computed<string>(() => {
  const [hh, mm] = splitTime()
  switch (cronPreset.value) {
    case 'daily':
      return `${mm} ${hh} * * *`
    case 'weekdays':
      return `${mm} ${hh} * * 1-5`
    case 'weekly':
      return `${mm} ${hh} * * ${cronWeekday.value}`
    case 'monthly':
      return `${mm} ${hh} ${Math.min(31, Math.max(1, Math.round(cronMonthDay.value || 1)))} * *`
    case 'hourly':
      return `${mm} * * * *`
    case 'everyN':
      return `*/${Math.min(59, Math.max(1, Math.round(cronEveryN.value || 1)))} * * *`
    default:
      return cronCustom.value.trim()
  }
})

const cronFields = computed(() => parseCron(cronExpr.value))

/** 未来 5 次触发预览（非法表达式为空数组，表单里另给校验提示） */
const upcoming = computed<string[]>(() => {
  const fields = cronFields.value
  if (!fields) return []
  const times: string[] = []
  let cursor = new Date()
  for (let index = 0; index < 5; index += 1) {
    const next = nextCronRun(fields, cursor)
    if (!next) break
    times.push(formatDateTime(next))
    cursor = next
  }
  return times
})

/** 把 0-6（周日=0）映射到 autoSwitchDay 的 1-7 并翻译 */
function weekdayLabel(day: number): string {
  return t(`omp.autoSwitchDay${day === 0 ? 7 : day}`)
}

/** 任务的 cron 描述（解析失败回落原表达式） */
function describeCron(expr: string): string {
  const fields = parseCron(expr)
  if (!fields) return expr
  const described = cronDescribeKey(fields, expr)
  const params = { ...described.params }
  if (typeof params.day === 'number') params.day = weekdayLabel(params.day)
  if (typeof params.days === 'string') params.days = params.days.split(',').map((value) => weekdayLabel(Number(value))).join('/')
  return t(described.key, params)
}

/** 下次触发文案（列表行用；禁用 / 非法 / 无触发点都落到「无下次触发」） */
function nextRunLabel(task: ScheduleTask): string {
  const fields = task.enabled ? parseCron(task.cron) : null
  const next = fields ? nextCronRun(fields, new Date()) : null
  return next ? t('omp.schedNextRun', { time: formatDateTime(next) }) : t('omp.schedNoNext')
}

/** 归属项目：下拉之外的「选择文件夹」入口（浏览器预览回落输入对话框） */
async function chooseProjectFolder(): Promise<void> {
  const folder = await pickFolder(t('omp.schedPickFolder'))
  if (folder && editing.value) editing.value.cwd = folder
}

/* ---------- 项目 / 模型 / 模式 / 思考强度选项 ---------- */

/**
 * 归属项目候选：与工作台项目下拉同口径（当前工作区 → 会话分组 → 最近工作区 → 全部项目），
 * 已归档项目不可选（定时任务应挂在在用项目上）。唯一例外是正在编辑的任务自身 cwd——
 * 存量任务可能指向后来归档的项目，剔除后下拉会显示不出已选值。
 */
const projectOptions = computed(() => {
  const seen = new Set<string>()
  const push = (cwd: string) => {
    const trimmed = (cwd ?? '').trim()
    if (trimmed) seen.add(trimmed)
  }
  push(settings.activeWorkspace)
  for (const group of tasksStore.groupedTasks) {
    if (!group.cwd.startsWith('remote:')) push(group.cwd)
  }
  for (const path of settings.recentWorkspaces) push(path)
  for (const path of Object.keys(projectsStore.projects)) push(path)
  if (editing.value?.cwd) push(editing.value.cwd)
  return [...seen]
    .filter((cwd) => cwd === editing.value?.cwd || !projectsStore.isProjectArchived(cwd))
    .map((cwd) => ({ value: cwd, label: projectsStore.projectNameOf(cwd) }))
})

/* ---------- 模型目录（对话窗口同款 ModelPicker） ---------- */

const catalog = ref<OmpModelInfo[]>([])
const catalogLoading = ref(false)

/** 选择器候选：剔除被禁用的供应商（模型管理里的启用开关） */
const catalogModels = computed(() => filterDisabledModels(catalog.value, settings.disabledProviders))

watch(
  () => [visible.value, editing.value, editing.value?.cwd],
  ([open]) => {
    if (!open || !editing.value) return
    catalogLoading.value = true
    void listOmpModels(editing.value.cwd || settings.activeWorkspace || undefined)
        .then((models) => {
          catalog.value = models.map((model) => ({
            id: model.id,
            provider: model.provider,
            name: model.name,
            input: model.input,
            reasoning: model.reasoning,
            // 目录通道的 thinking 是裸数组或对象（见 OmpCatalogModel），归一后再交给档位过滤
            thinking: parseThinkingSpec(model.thinking),
          }))
        })
      .catch(() => undefined)
      .finally(() => {
        catalogLoading.value = false
      })
  },
)

/** 供应商 id → 展示名：与 ComposerBar 同款，级联一级 / 触发按钮用同一个名字 */
const providerAliases = computed<Record<string, string>>(() => settings.providerAliasMap)

/** 供应商展示顺序：模型管理页拖拽排好的清单原样传给选择器，分组序保持一致 */
const providerOrderList = computed(() => settings.providerOrder)

/** 触发按钮友好名：目录里当前选择器的 name（找不到回落空 = 显示选择器原文） */
const modelLabel = computed(() => {
  const draft = editing.value
  if (!draft?.model) return ''
  const found = catalog.value.find((model) =>
    model.provider ? `${model.provider}/${model.id}` === draft.model : model.id === draft.model,
  )
  return found?.name?.trim() || ''
})

/** 「管理模型」：去设置页模型管理（与工作台同目标），先关本弹窗避免叠层 */
function manageModels(): void {
  visible.value = false
  void router.push({ path: '/settings', query: { section: 'model' } })
}

/**
 * 档位选项跟随所选模型的 efforts（omp 上报的原始 effort 名，不翻译，与会话输入栏同口径）；
 * 模型信息未就绪时回落全量表。已保存任务带着清单外的档位时保留该值，否则下拉只剩裸值。
 */
const thinkingOptions = computed(() => {
  const selected = editing.value?.model
  const info = selected
    ? catalogModels.value.find((model) => (model.provider ? `${model.provider}/${model.id}` : model.id) === selected)
    : undefined
  const levels = [...(info ? thinkingLevelsFor(info) : THINKING_LEVELS)]
  const current = editing.value?.thinking
  if (current && !levels.includes(current as ThinkingLevel)) levels.unshift(current as ThinkingLevel)
  return [
    { value: '', label: t('omp.schedModelDefault') },
    ...levels.map((level) => ({ value: level, label: level })),
  ]
})

const modeOptions = CHAT_MODES.map((mode) => ({ value: mode, label: t(CHAT_MODE_META[mode].labelKey) }))

/* ---------- 编辑 / 保存 ---------- */

function makeDraft(): ScheduleTask {
  return {
    id: `sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: '',
    cwd: settings.activeWorkspace || '',
    cron: '0 9 * * *',
    prompt: '',
    // 预填当前全局默认模型：定时任务固定模型更稳（存量任务的空值语义保留）
    model: settings.resolvedModel,
    thinking: '',
    mode: 'edit',
    attachments: [],
    enabled: true,
    createdAt: Date.now(),
    lastFiredAt: 0,
  }
}

function startCreate(): void {
  historyFor.value = null
  cronPreset.value = 'daily'
  cronTime.value = '09:00'
  editing.value = makeDraft()
}

function startEdit(task: ScheduleTask): void {
  historyFor.value = null
  cronPreset.value = 'custom'
  cronCustom.value = task.cron
  editing.value = { ...task, attachments: [...task.attachments] }
}

function cancelEdit(): void {
  editing.value = null
}

function saveEditing(): void {
  const draft = editing.value
  if (!draft) return
  if (!draft.name.trim() || !draft.cwd || !draft.prompt.trim()) {
    toast(t('omp.schedRequired'), { type: 'warning' })
    return
  }
  if (!cronFields.value) {
    toast(t('omp.schedCronInvalid'), { type: 'warning' })
    return
  }
  store.upsertTask({
    ...draft,
    name: draft.name.trim(),
    prompt: draft.prompt.trim(),
    cron: cronExpr.value,
    attachments: draft.attachments.filter((path) => path.trim()),
  })
  editing.value = null
  toast(t('omp.schedSaved'), { type: 'success' })
}

async function removeTask(task: ScheduleTask): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.schedRemoveTitle'),
    message: t('omp.schedRemoveConfirm', { name: task.name }),
    type: 'warning',
  })
  if (!confirmed) return
  store.removeTask(task.id)
  if (historyFor.value?.id === task.id) historyFor.value = null
  toast(t('omp.schedRemoved'), { type: 'info' })
}

/* ---------- 附件与提示词优化 ---------- */

async function addAttachments(): Promise<void> {
  if (!editing.value) return
  const paths = await pickFiles(t('omp.schedAddAttachment'))
  for (const path of paths) {
    if (path && !editing.value.attachments.includes(path)) editing.value.attachments.push(path)
  }
}

const optimizing = ref(false)

/** 提示词优化：一次性 omp 会话改写（斜杠命令等防护在服务内） */
async function optimizeDraft(): Promise<void> {
  const draft = editing.value
  if (!draft || optimizing.value) return
  if (!draft.prompt.trim()) {
    toast(t('omp.optimizeEmpty'), { type: 'warning' })
    return
  }
  optimizing.value = true
  try {
    draft.prompt = await optimizePrompt(draft.prompt, {
      cwd: draft.cwd || settings.activeWorkspace,
      model: draft.model || settings.resolvedModel,
      projectType: projectsStore.projectTypeOf(draft.cwd),
    })
  } catch {
    toast(t('omp.optimizeFailed'), { type: 'warning' })
  } finally {
    optimizing.value = false
  }
}

/* ---------- 执行与历史 ---------- */

function runNow(task: ScheduleTask): void {
  runScheduleNow(task)
  historyFor.value = task
}

function openHistory(task: ScheduleTask): void {
  editing.value = null
  historyFor.value = task
}

/** 跳工作台打开那次执行产生的会话（运行中则走复用分支挂载，完成后走 resume） */
function openSession(task: ScheduleTask, run: ScheduleRunRecord): void {
  if (!run.sessionId) return
  void router.push({ path: '/workbench', query: { task: run.sessionId, cwd: task.cwd } })
  visible.value = false
}

const runStatusTag: Record<ScheduleRunRecord['status'], { key: string; type: 'success' | 'danger' | 'info' | 'warning' }> = {
  succeeded: { key: 'omp.schedStatusSucceeded', type: 'success' },
  failed: { key: 'omp.schedStatusFailed', type: 'danger' },
  skipped: { key: 'omp.schedStatusSkipped', type: 'info' },
  running: { key: 'omp.schedStatusRunning', type: 'warning' },
}

/** 某任务当前是否有执行中的记录（列表行的运行标记） */
function latestRunOf(task: ScheduleTask): ScheduleRunRecord | undefined {
  return store.runsOf(task.id)[0]
}

watch(visible, (open) => {
  if (!open) {
    editing.value = null
    historyFor.value = null
  }
})
</script>

<template>
  <MyDialog
    v-model="visible"
    body-max-height="calc(100vh - 240px)"
    :title="t('omp.schedTitle')"
    width="min(860px, calc(100vw - 48px))"
    body-scroll
    :hide-footer="!editing"
    :dismissable="!editing"
  >
    <div class="sched">
      <p class="sched-hint">{{ t('omp.schedHint') }}</p>

      <!-- 列表态 -->
      <template v-if="!editing && !historyFor">
        <div class="sched-toolbar">
          <MyButton variant="primary" size="small" @click="startCreate">
            <template #prefix><MyIcon name="Plus" /></template>
            {{ t('omp.schedNew') }}
          </MyButton>
        </div>

        <div v-if="store.tasks.length" class="sched-list">
          <article
            v-for="task in store.tasks"
            :key="task.id"
            class="sched-card"
            :class="{ 'is-off': !task.enabled }"
          >
            <div class="sched-card-head">
              <span class="sched-name" :title="task.name">{{ task.name }}</span>
              <span v-if="latestRunOf(task)?.status === 'running'" class="sched-running">
                <MyIcon name="Loading" spin class="sched-running-icon" />
                {{ t('omp.schedStatusRunning') }}
              </span>
            </div>
            <p class="sched-desc" :title="task.prompt">{{ task.prompt }}</p>
            <div class="sched-meta">
              <span>{{ describeCron(task.cron) }}</span>
              <span>{{ projectsStore.projectNameOf(task.cwd) }}</span>
              <span>{{ nextRunLabel(task) }}</span>
            </div>
            <div class="sched-card-foot" @click.stop>
              <el-switch
                :model-value="task.enabled"
                size="small"
                :aria-label="task.name"
                @change="(value: string | number | boolean) => store.upsertTask({ ...task, enabled: Boolean(value) })"
              />
              <span class="sched-actions">
                <MyIconButton
                  name="VideoPlay"
                  :label="t('omp.schedRunNow')"
                  :box-size="28"
                  :size="15"
                  :disabled="latestRunOf(task)?.status === 'running'"
                  @click="runNow(task)"
                />
                <MyIconButton name="Clock" :label="t('omp.schedHistory')" :box-size="28" :size="15" @click="openHistory(task)" />
                <MyIconButton name="EditPen" :label="t('omp.capEdit')" :box-size="28" :size="15" @click="startEdit(task)" />
                <MyIconButton name="Delete" :label="t('omp.remove')" :box-size="28" :size="15" @click="removeTask(task)" />
              </span>
            </div>
          </article>
        </div>
        <MyEmpty v-else :description="t('omp.schedEmpty')" :image-size="48" />
      </template>

      <!-- 编辑态 -->
      <div v-else-if="editing" class="sched-editor">
        <label class="field">
          <span class="field-label">{{ t('omp.schedName') }}</span>
          <el-input v-model="editing.name" size="small" :placeholder="t('omp.schedNamePlaceholder')" />
        </label>

        <label class="field">
          <span class="field-label">{{ t('omp.schedProject') }}</span>
          <div class="field-inline">
            <el-select v-model="editing.cwd" size="small" filterable :placeholder="t('omp.schedProject')" class="field-grow">
              <el-option v-for="option in projectOptions" :key="option.value" :label="option.label" :value="option.value" />
            </el-select>
            <MyButton variant="secondary" size="small" @click="chooseProjectFolder">
              {{ t('omp.schedPickFolder') }}
            </MyButton>
          </div>
        </label>

        <div class="field">
          <span class="field-label">{{ t('omp.schedCron') }}</span>
          <div class="editor-grid">
            <label class="field">
              <span class="field-label">{{ t('omp.schedPreset') }}</span>
              <el-select v-model="cronPreset" size="small">
                <el-option v-for="option in presetOptions" :key="option.value" :label="option.label" :value="option.value" />
              </el-select>
            </label>
            <label v-if="cronPreset === 'daily' || cronPreset === 'weekdays' || cronPreset === 'weekly' || cronPreset === 'monthly'" class="field">
              <span class="field-label">{{ t('omp.cronTime') }}</span>
              <el-time-picker v-model="cronTime" size="small" format="HH:mm" value-format="HH:mm" placeholder="HH:mm" />
            </label>
            <label v-if="cronPreset === 'weekly'" class="field">
              <span class="field-label">{{ t('omp.schedWeekday') }}</span>
              <el-select v-model="cronWeekday" size="small">
                <el-option v-for="option in weekdayOptions" :key="option.value" :label="option.label" :value="option.value" />
              </el-select>
            </label>
            <label v-if="cronPreset === 'monthly'" class="field">
              <span class="field-label">{{ t('omp.schedMonthDay') }}</span>
              <el-input-number v-model="cronMonthDay" size="small" :min="1" :max="31" />
            </label>
            <label v-if="cronPreset === 'everyN'" class="field">
              <span class="field-label">{{ t('omp.schedEveryN') }}</span>
              <el-input-number v-model="cronEveryN" size="small" :min="1" :max="59" />
            </label>
            <label v-if="cronPreset === 'custom'" class="field field-wide">
              <span class="field-label">{{ t('omp.schedCustomCron') }}</span>
              <el-input v-model="cronCustom" size="small" placeholder="*/30 * * * *" />
            </label>
          </div>
          <p v-if="cronFields" class="cron-preview">
            {{ describeCron(cronExpr) }}
            <template v-if="upcoming.length">
              <br />
              {{ t('omp.schedUpcoming') }}：{{ upcoming.join('　') }}
            </template>
          </p>
          <p v-else class="cron-invalid">{{ t('omp.schedCronInvalid') }}</p>
        </div>

        <label class="field">
          <span class="field-label">{{ t('omp.schedPrompt') }}</span>
          <el-input
            v-model="editing.prompt"
            type="textarea"
            :rows="3"
            size="small"
            :placeholder="t('omp.schedPromptPlaceholder')"
          />
        </label>

        <div class="editor-grid">
          <div class="field">
            <span class="field-label">{{ t('omp.schedModel') }}</span>
            <ModelPicker
              v-model="editing.model"
              :models="catalogModels"
              :label="modelLabel"
              :provider-aliases="providerAliases"
              :provider-order="providerOrderList"
              :model-order="settings.declaredModelOrder"
              :loading="catalogLoading"
              @manage="manageModels"
            />
          </div>
          <label class="field">
            <span class="field-label">{{ t('omp.schedThinking') }}</span>
            <el-select v-model="editing.thinking" size="small">
              <el-option v-for="option in thinkingOptions" :key="option.value" :label="option.label" :value="option.value" />
            </el-select>
          </label>
        </div>

        <div class="editor-grid">
          <label class="field">
            <span class="field-label">{{ t('omp.schedMode') }}</span>
            <el-select v-model="editing.mode" size="small">
              <el-option v-for="option in modeOptions" :key="option.value" :label="option.label" :value="option.value" />
            </el-select>
          </label>
          <div class="field">
            <span class="field-label">{{ t('omp.schedAttachments') }}</span>
            <MyButton variant="secondary" size="small" @click="addAttachments">
              <template #prefix><MyIcon name="Paperclip" /></template>
              {{ t('omp.schedAddAttachment') }}
            </MyButton>
          </div>
        </div>

        <ul v-if="editing.attachments.length" class="attach-list">
          <li v-for="(path, index) in editing.attachments" :key="path" class="attach-row">
            <span class="attach-path" :title="path">{{ path }}</span>
            <MyButton variant="ghost-danger" size="small" @click="editing.attachments.splice(index, 1)">
              {{ t('omp.remove') }}
            </MyButton>
          </li>
        </ul>
      </div>

      <!-- 历史态 -->
      <div v-else-if="historyFor" class="sched-history">
        <div class="history-head">
          <span class="history-title">{{ historyFor.name }}</span>
          <ProjectTypeBadge :type="projectsStore.projectTypeOf(historyFor.cwd)" />
          <span class="history-cron" :title="historyFor.cron">{{ describeCron(historyFor.cron) }}</span>
          <MyButton variant="secondary" size="small" @click="runNow(historyFor)">{{ t('omp.schedRunNow') }}</MyButton>
          <span class="history-flex" />
          <MyButton variant="secondary" size="small" @click="historyFor = null">{{ t('nav.back') }}</MyButton>
        </div>
        <div v-if="store.runsOf(historyFor.id).length" class="run-list">
          <div v-for="run in store.runsOf(historyFor.id)" :key="run.id" class="run-row">
            <el-tag size="small" effect="plain" :type="runStatusTag[run.status].type">
              {{ t(runStatusTag[run.status].key) }}
            </el-tag>
            <el-tag size="small" effect="plain" :type="run.trigger === 'manual' ? 'warning' : 'info'">
              {{ run.trigger === 'manual' ? t('omp.schedTriggerManual') : t('omp.schedTriggerCron') }}
            </el-tag>
            <span class="run-time">{{ formatDateTime(run.startedAt) }}</span>
            <span class="run-duration">
              {{ t('omp.schedDuration') }}：{{ run.endedAt ? formatCost((run.endedAt - run.startedAt) / 1000) : '—' }}
            </span>
            <MyButton v-if="run.sessionId" variant="ghost-primary" size="small" @click="openSession(historyFor, run)">
              {{ t('omp.schedOpenSession') }}
            </MyButton>
            <p v-if="run.error" class="run-error" :title="run.error">{{ run.error }}</p>
          </div>
        </div>
        <MyEmpty v-else :description="t('omp.schedNoRuns')" :image-size="48" />
      </div>
    </div>

    <!-- 编辑态 footer：全部带框同尺寸（保存 = primary，其余 secondary），与既有弹窗约定一致 -->
    <template v-if="editing" #footer>
      <MyButton variant="secondary" :loading="optimizing" @click="optimizeDraft">{{ t('omp.optimizePrompt') }}</MyButton>
      <MyButton variant="secondary" :disabled="optimizing" @click="cancelEdit">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :disabled="optimizing" @click="saveEditing">{{ t('common.save') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.sched {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.sched-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  line-height: 1.6;
}

.sched-toolbar {
  display: flex;
  justify-content: flex-end;
}

/* 卡片网格：与流程库一致的小卡片形态；窄屏自动降为单列。 */
.sched-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: $space-2;
}

.sched-card {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  transition: border-color 0.15s ease;

  &:hover,
  &:focus-visible {
    border-color: var(--border-strong);
  }

  &:focus-visible {
    outline: 1px solid var(--accent);
    outline-offset: 1px;
  }
}

.sched-card-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

.sched-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sched-desc {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.sched-running {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: $fs-xs;
  color: var(--warning, var(--text-tertiary));
  flex-shrink: 0;
}

.sched-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: $font-size-metadata;
  color: var(--text-tertiary);
}

.sched-card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  margin-top: auto;
  padding-top: $space-1;
}

.sched-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.sched-card.is-off {
  .sched-name,
  .sched-desc {
    opacity: 0.6;
  }
}

/* ---------- 编辑器 ---------- */

.sched-editor,
.sched-history {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-width: 0;
}

.field-label {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.field-inline {
  display: flex;
  gap: $space-2;
  align-items: center;

  .field-grow {
    flex: 1;
    min-width: 0;
  }
}

.field-wide {
  grid-column: 1 / -1;
}

.editor-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: $space-2 $space-3;
}

.cron-preview {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  line-height: 1.6;
}

.cron-invalid {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger, #f56c6c);
}

.attach-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-1;

  .attach-row {
    display: flex;
    align-items: center;
    gap: $space-2;

    .attach-path {
      flex: 1;
      min-width: 0;
      font-size: $fs-xs;
      font-family: 'SF Mono', 'Consolas', monospace;
      color: var(--text-secondary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      direction: rtl;
      text-align: left;
    }
  }
}

/* ---------- 历史 ---------- */

.history-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;

  .history-title {
    font-size: $fs-sm;
    font-weight: 600;
    color: var(--text-primary);
  }

  .history-cron {
    font-size: $fs-xs;
    color: var(--text-tertiary);
  }

  .history-flex {
    flex: 1;
  }
}

.run-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.run-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;

  .run-time {
    font-size: $fs-xs;
    color: var(--text-secondary);
  }

  .run-duration {
    font-size: $fs-xs;
    color: var(--text-tertiary);
  }

  .run-error {
    flex-basis: 100%;
    margin: 0;
    font-size: $fs-xs;
    color: var(--danger, #f56c6c);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
</style>

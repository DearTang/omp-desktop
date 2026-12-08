<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MyInput, MyResultState, MyTextArea, confirmDialog, toast } from '@/components/MyUI'
import { listenChannel } from '@/api/omp/bridge'
import {
  deleteWorkflow,
  getWorkflowRun,
  listSavedWorkflows,
  listWorkflowRuns,
  listWorkflowScriptRuns,
  exportWorkflowScriptArtifacts,
  openInApp,
  resumeWorkflow,
  saveWorkflow,
  sendAgentInput,
  stopWorkflow,
  workflowCapabilities,
  writeWorkflowPendingScript,
} from '@/api/omp/commands'
import type {
  WorkflowCapabilities,
  WorkflowDefinition,
  WorkflowParameterDefinition,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowSavedEntry,
  WorkflowScriptRunSummary,
  WorkflowStepDefinition,
} from '@/api/omp/types'
import WorkflowGraphEditor from './WorkflowGraphEditor.vue'
import { analyzeWorkflowDefinition } from '@/services/omp/workflow-definition'
import { compileWorkflowToScript } from '@/services/omp/workflow-compile'
import { workflowCenterFocus } from '@/services/omp/workflow-center'
import { takeWorkflowCompose, workflowComposeRequest } from '@/services/omp/workflow-compose'
import { useOmpFlowLibraryStore } from '@/stores/modules/omp-flow-library'
import { outputLanguageAppendPrompt } from '@/config/ompSettings'
import { composePersonaPrompt } from '@/stores/modules/omp-personas'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { formatDateTime, formatTokenCount } from '@/utils/format'

const props = defineProps<{ modelValue: boolean; workspace: string; sessionTabId?: string }>()
const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>()
const { t } = useLocale()
const settings = useOmpSettingsStore()

const open = computed(() => props.modelValue)
const flowStore = useOmpFlowLibraryStore()
const tab = ref<'saved' | 'runs'>('saved')
const loading = ref(false)
const error = ref('')
const saved = ref<WorkflowSavedEntry[]>([])
const runs = ref<WorkflowRunSummary[]>([])
const capabilities = ref<WorkflowCapabilities | null>(null)
const selectedSavedId = ref('')
const selectedRunId = ref('')
const selectedRun = ref<WorkflowRunDetail | null>(null)
/** 合并后新建的运行都走脚本引擎，这里只读插件持久化摘要 */
const scriptRuns = ref<WorkflowScriptRunSummary[]>([])
const selectedScriptRunId = ref('')
/** 已成功导出产物的运行：失败会移除，下次刷新重试 */
const exportedScriptRuns = new Set<string>()
const selectedScriptRun = computed(
  () => scriptRuns.value.find((run) => run.runId === selectedScriptRunId.value) ?? null,
)
const editorOpen = ref(false)
const paramsOpen = ref(false)
const saving = ref(false)
const editorError = ref('')
const editorDraft = ref({ name: '', description: '' })
const editorMode = ref<'graph' | 'json'>('graph')
const editorSteps = ref<WorkflowStepDefinition[]>([])
const editorJson = ref('')
/** openCreate/openEdit 时递增：画布组件以 editorSteps 为初始值，key 变化强制重建 */
const editorSession = ref(0)
const parameterValues = ref<Record<string, string>>({})
let generation = 0
let listenerGeneration = 0
/** 正在审核的待审核草稿 id：保存成功后从流程库移除 */
const composeDraftId = ref('')
let unlisten: (() => void) | null = null
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let scriptPollTimer: ReturnType<typeof setTimeout> | null = null

const selectedSaved = computed(() => saved.value.find((item) => item.id === selectedSavedId.value) ?? null)
const selectedAnalysis = computed(() => {
  const definition = selectedSaved.value?.definition
  return definition ? analyzeWorkflowDefinition(definition) : null
})
const launchAgentNames = computed(() => [
  ...new Set(
    (selectedSaved.value?.definition.steps ?? [])
      .filter((step) => step.kind === 'agent' && step.agent)
      .map((step) => step.agent!),
  ),
])
const selectedActors = computed(() => {
  const run = selectedRun.value
  if (!run) return []
  return run.steps
    .filter((step) => step.actorId)
    .map((step) => {
      const definition = run.definition.steps.find((item) => item.id === step.id)
      return {
        id: step.actorId!,
        stepId: step.id,
        name: definition?.name || step.id,
        status: step.status,
        model: definition?.model,
        thinking: definition?.thinking,
        output: step.text,
        structured: step.output,
        error: step.error,
        repairCount: step.attempts,
      }
    })
})

const STATUS_KEY: Record<string, string> = {
  pending: 'omp.workflowStatusPending',
  running: 'omp.workflowStatusRunning',
  starting: 'omp.workflowStatusRunning',
  repairing: 'omp.workflowStatusRunning',
  completed: 'omp.workflowStatusCompleted',
  failed: 'omp.workflowStatusFailed',
  cancelled: 'omp.workflowStatusCancelled',
  interrupted: 'omp.workflowStatusInterrupted',
  lost: 'omp.workflowStatusInterrupted',
  skipped: 'omp.workflowStatusSkipped',
}

function statusLabel(status: string): string {
  return t(STATUS_KEY[status] ?? 'omp.workflowStatusUnknown')
}

function statusClass(status: string): string {
  if (status === 'completed') return 'is-success'
  if (status === 'failed' || status === 'lost') return 'is-error'
  if (status === 'cancelled' || status === 'interrupted' || status === 'skipped') return 'is-muted'
  return 'is-running'
}

function formatOutput(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return ''
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function sourceLabel(source: string): string {
  return source === 'project' ? t('omp.workflowSourceProject') : t('omp.workflowSourceUser')
}

function canLaunch(entry: WorkflowSavedEntry): boolean {
  return entry.readable && !!entry.definition && !!props.workspace
}

async function refresh(): Promise<void> {
  if (!props.workspace) {
    saved.value = []
    runs.value = []
    scriptRuns.value = []
    return
  }
  const current = ++generation
  loading.value = true
  error.value = ''
  try {
    const [nextCapabilities, nextSaved, nextRuns, nextScriptRuns] = await Promise.all([
      workflowCapabilities(),
      listSavedWorkflows(props.workspace),
      listWorkflowRuns(props.workspace),
      // 插件未装/旧桌面端时命令不存在：脚本运行列表为空不应拖垮整个面板
      listWorkflowScriptRuns().catch(() => []),
    ])
    if (current !== generation) return
    if (!nextCapabilities.maxConcurrency || !nextCapabilities.formats.includes('json')) {
      throw new Error(t('omp.workflowUnsupported'))
    }
    capabilities.value = nextCapabilities
    saved.value = nextSaved
    runs.value = nextRuns
    scriptRuns.value = nextScriptRuns
    scheduleScriptPoll()
    for (const run of nextScriptRuns) {
      if (run.status === 'completed') void exportScriptArtifacts(run)
    }
    if (!selectedSavedId.value && nextSaved.length) selectedSavedId.value = nextSaved[0].id
    if (!selectedRunId.value && nextRuns.length) selectedRunId.value = nextRuns[0].runId
    if (selectedRunId.value) {
      const detail = await getWorkflowRun(props.workspace, selectedRunId.value)
      if (current !== generation) return
      selectedRun.value = detail
      const summary = runs.value.find((item) => item.runId === detail.runId)
      if (summary) Object.assign(summary, detail)
    }
  } catch (cause) {
    if (current !== generation) return
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    if (current === generation) loading.value = false
  }
}

function scheduleRefresh(): void {
  if (refreshTimer !== null) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => void refresh(), 120)
}

/**
 * 脚本运行没有事件推送（旧引擎才走 workflow-event 通道），存在进行中的运行时
 * 每 2 秒补拉一次摘要；全部结束后自然停止。
 *
 * `force` 用于刚发起运行的场景：插件在 slash 命令执行时才写运行记录，首次
 * refresh 往往还看不到它，无从判断「有没有进行中的运行」。
 */
function scheduleScriptPoll(force = false): void {
  if (scriptPollTimer !== null) return
  if (!force && !scriptRuns.value.some((run) => run.status === 'running' || run.status === 'pending')) return
  scriptPollTimer = setTimeout(() => {
    scriptPollTimer = null
    void refresh()
  }, 2000)
}

/**
 * 运行完成即把 artifact 落盘（DAG 的产物语义）。脚本沙箱没有文件系统，
 * 产物内容在返回值里，由宿主写文件；失败不提示，下次刷新重试。
 */
async function exportScriptArtifacts(run: WorkflowScriptRunSummary): Promise<void> {
  if (exportedScriptRuns.has(run.runId)) return
  exportedScriptRuns.add(run.runId)
  try {
    const paths = await exportWorkflowScriptArtifacts(run.runId)
    if (paths.length > 0) {
      // 产物落在运行自己的归档目录（不写当前工作区）：路径要让用户找得到
      const dir = paths[0].replace(/[\\/][^\\/]+$/, '')
      toast(t('omp.workflowArtifactsExported', { n: paths.length, dir }), { type: 'success' })
    }
  } catch {
    exportedScriptRuns.delete(run.runId)
  }
}

/** 选中一条脚本运行：清掉旧引擎的选中，避免详情区同时渲染两套数据 */
function selectScriptRun(runId: string): void {
  selectedScriptRunId.value = runId
  selectedRunId.value = ''
  selectedRun.value = null
  tab.value = 'runs'
}

async function selectRun(runId: string): Promise<void> {
  const workspace = props.workspace
  const currentGeneration = generation
  selectedRunId.value = runId
  selectedScriptRunId.value = ''
  tab.value = 'runs'
  try {
    const detail = await getWorkflowRun(workspace, runId)
    if (currentGeneration !== generation || props.workspace !== workspace) return
    selectedRun.value = detail
    const summary = runs.value.find((item) => item.runId === runId)
    if (summary) Object.assign(summary, detail)
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'error' })
  }
}

const DEFAULT_STEPS: WorkflowStepDefinition[] = [
  {
    id: 'research',
    name: 'Research',
    kind: 'agent',
    prompt: 'Research the requested topic and return a concise evidence-backed result.',
    outputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
  },
]

function cloneSteps(steps: WorkflowStepDefinition[]): WorkflowStepDefinition[] {
  // entry.definition 来自 ref 数组，嵌套对象是 reactive Proxy——structuredClone 会抛 DataCloneError，
  // 编辑器静默打不开。步骤是纯 JSON 数据，走 JSON 通道先脱壳。
  return JSON.parse(JSON.stringify(steps)) as WorkflowStepDefinition[]
}

function openCreate(): void {
  composeDraftId.value = ''
  editorError.value = ''
  editorMode.value = 'graph'
  editorDraft.value = { name: '', description: '' }
  editorSteps.value = cloneSteps(DEFAULT_STEPS)
  editorJson.value = ''
  editorSession.value += 1
  editorOpen.value = true
}

function openEdit(entry: WorkflowSavedEntry): void {
  if (!entry.definition) return
  composeDraftId.value = ''
  editorError.value = ''
  editorMode.value = 'graph'
  editorDraft.value = { name: entry.definition.name, description: entry.definition.description ?? '' }
  editorSteps.value = cloneSteps(entry.definition.steps)
  editorJson.value = ''
  editorSession.value += 1
  editorOpen.value = true
}

function switchEditorMode(mode: 'graph' | 'json'): void {
  if (mode === editorMode.value) return
  if (mode === 'json') {
    editorJson.value = JSON.stringify(editorSteps.value, null, 2)
  } else {
    // JSON 回图形必须可解析，失败停在 JSON 模式并提示
    try {
      const parsed: unknown = JSON.parse(editorJson.value)
      if (!Array.isArray(parsed)) throw new Error(t('omp.workflowStepsRequired'))
      editorSteps.value = parsed as WorkflowStepDefinition[]
      editorSession.value += 1
    } catch (cause) {
      editorError.value = cause instanceof Error ? cause.message : String(cause)
      return
    }
  }
  editorError.value = ''
  editorMode.value = mode
}

async function submitEditor(): Promise<void> {
  const name = editorDraft.value.name.trim()
  if (!name) {
    editorError.value = t('omp.workflowNameRequired')
    return
  }
  let steps: WorkflowStepDefinition[]
  if (editorMode.value === 'graph') {
    steps = editorSteps.value
    if (!steps.length) {
      editorError.value = t('omp.workflowStepsRequired')
      return
    }
  } else {
    try {
      const parsed: unknown = JSON.parse(editorJson.value)
      if (!Array.isArray(parsed) || !parsed.length) throw new Error(t('omp.workflowStepsRequired'))
      steps = parsed as WorkflowStepDefinition[]
    } catch (cause) {
      editorError.value = cause instanceof Error ? cause.message : String(cause)
      return
    }
  }
  saving.value = true
  try {
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      name,
      description: editorDraft.value.description.trim(),
      steps,
    }
    const analysis = analyzeWorkflowDefinition(definition)
    if (!analysis.valid) {
      editorError.value = analysis.diagnostics.map((item) => item.message).join('\n')
      return
    }
    const entry = await saveWorkflow(props.workspace, definition)
    editorOpen.value = false
    if (composeDraftId.value) {
      flowStore.removeDraft(composeDraftId.value)
      composeDraftId.value = ''
    }
    selectedSavedId.value = entry.id
    toast(t('omp.workflowSavedToast'), { type: 'success' })
    await refresh()
  } catch (cause) {
    editorError.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    saving.value = false
  }
}

async function removeSaved(entry: WorkflowSavedEntry): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.workflowDeleteTitle'),
    message: t('omp.workflowDeleteConfirm', { name: entry.name }),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await deleteWorkflow(props.workspace, entry.id, entry.scope === 'user' || entry.scope === 'project' ? entry.scope : undefined)
    if (selectedSavedId.value === entry.id) selectedSavedId.value = ''
    toast(t('omp.workflowDeleted'), { type: 'success' })
    await refresh()
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'error' })
  }
}

function parameterDefault(definition: WorkflowParameterDefinition): string {
  if (definition.default !== undefined) return typeof definition.default === 'string' ? definition.default : JSON.stringify(definition.default)
  if (definition.type === 'boolean') return 'false'
  return ''
}

function openLaunch(entry: WorkflowSavedEntry): void {
  if (!entry.definition) return
  const values: Record<string, string> = {}
  for (const [key, parameter] of Object.entries(entry.definition.parameters ?? {})) values[key] = parameterDefault(parameter)
  parameterValues.value = values
  selectedSavedId.value = entry.id
  paramsOpen.value = true
}

function parseParameter(name: string, parameter: WorkflowParameterDefinition, raw: string): unknown {
  if (raw.trim() === '') {
    if (parameter.default !== undefined) return parameter.default
    if (!parameter.required) return undefined
  }
  switch (parameter.type) {
    case 'number': {
      const value = Number(raw)
      if (!Number.isFinite(value)) throw new Error(t('omp.workflowInvalidParameter', { name }))
      return value
    }
    case 'integer': {
      const value = Number(raw)
      if (!Number.isInteger(value)) throw new Error(t('omp.workflowInvalidParameter', { name }))
      return value
    }
    case 'boolean': {
      if (raw === 'true') return true
      if (raw === 'false') return false
      throw new Error(t('omp.workflowInvalidParameter', { name }))
    }
    case 'object':
    case 'array':
    case 'json': {
      try {
        return JSON.parse(raw)
      } catch {
        throw new Error(t('omp.workflowInvalidParameter', { name }))
      }
    }
    default:
      return raw
  }
}

function workflowRuntimeOptions() {
  // 人格（角色覆盖）：与工作台新会话同一通道、同一措辞。
  // Rust 侧 resolve_workflow_agent_policy 会把这段拼在 actor 的 append_system_prompt 里，
  // 顺序在子智能体自己的 systemPrompt 之后——人格是「这场运行以什么身份干活」的
  // 运行级设定，不区分步骤（步骤级人格要改 Rust 的 step 结构，暂不做）。
  const persona = composePersonaPrompt(settings.outputLanguage)
  return {
    // 不传 proxy：Rust 侧按自己的网络代理配置解析（HTTP/HTTPS 透射、SOCKS5 经本地桥），
    // 全局设置对 workflow 里的子会话同样生效
    excludedTools: [...settings.disabledTools],
    appendSystemPrompt: [outputLanguageAppendPrompt(settings.outputLanguage), persona].filter(Boolean).join(' '),
  }
}

async function launch(): Promise<void> {
  const entry = selectedSaved.value
  if (!entry?.definition) return
  const args: Record<string, unknown> = {}
  try {
    for (const [name, parameter] of Object.entries(entry.definition.parameters ?? {})) {
      const raw = parameterValues.value[name] ?? ''
      if (parameter.required && raw.trim() === '') throw new Error(t('omp.workflowRequiredParameter', { name }))
      const value = parseParameter(name, parameter, raw)
      if (value !== undefined) args[name] = value
    }
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'warning' })
    return
  }
  const tabId = props.sessionTabId
  if (!tabId) {
    toast(t('omp.workflowNoActiveSession'), { type: 'warning' })
    return
  }
  saving.value = true
  try {
    // 合并后的唯一执行引擎：DAG 在这里编译成动态工作流脚本，交给当前会话的
    // 插件执行（slash 命令不触发模型回合，结果由运行列表轮询）。
    const compiled = compileWorkflowToScript(entry.definition)
    if (compiled.warnings.length > 0) toast(compiled.warnings.join('\n'), { type: 'warning' })
    const name = `wf-${entry.id}-${Date.now().toString(36)}`
    const scriptPath = await writeWorkflowPendingScript(props.workspace, name, compiled.script)
    const argsJson = Object.keys(args).length > 0 ? ` ${JSON.stringify(args)}` : ''
    await sendAgentInput(tabId, `/workflows exec ${scriptPath}${argsJson}`)
    paramsOpen.value = false
    tab.value = 'runs'
    await refresh()
    // 运行记录由插件异步落盘；这里不依赖 refresh 的结果，强制补拉一次
    scheduleScriptPoll(true)
    toast(t('omp.workflowStarted'), { type: 'success' })
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'error' })
  } finally {
    saving.value = false
  }
}

async function stopRun(): Promise<void> {
  if (!selectedRun.value) return
  const runId = selectedRun.value.runId
  if (!(await confirmDialog({ title: t('omp.workflowStopTitle'), message: t('omp.workflowStopConfirm'), type: 'warning' }))) return
  try {
    await stopWorkflow(props.workspace, runId)
    await refresh()
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'error' })
  }
}

async function resumeRun(): Promise<void> {
  if (!selectedRun.value) return
  try {
    const runId = await resumeWorkflow(
      props.workspace,
      selectedRun.value.runId,
      workflowRuntimeOptions(),
    )
    selectedRun.value = await getWorkflowRun(props.workspace, runId)
    await refresh()
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'error' })
  }
}

async function showArtifact(path: string): Promise<void> {
  try {
    await openInApp('explorer', path)
  } catch (cause) {
    toast(cause instanceof Error ? cause.message : String(cause), { type: 'error' })
  }
}

/**
 * 待审核工作流：流程库点「审核」时把定义送进来，直接开编辑器并预填。
 * 消费一次即清空；保存成功后由 submitEditor 移除对应草稿。
 */
watch(
  workflowComposeRequest,
  (payload) => {
    if (!payload) return
    const request = takeWorkflowCompose()
    if (!request) return
    composeDraftId.value = request.draftId
    const definition = request.definition
    editorError.value = ''
    editorMode.value = 'graph'
    editorDraft.value = { name: definition.name, description: definition.description ?? '' }
    editorSteps.value = cloneSteps(definition.steps)
    editorJson.value = ''
    editorSession.value += 1
    editorOpen.value = true
  },
  { immediate: true },
)

watch(
  open,
  (visible) => {
    if (visible) {
      const currentListener = ++listenerGeneration
      // 流程库跳转时带着工作流名：落到运行记录页并选中其最近一次脚本运行；
      // 不带名字（侧栏入口）照常进「工作流」页
      const focusName = workflowCenterFocus.value
      workflowCenterFocus.value = ''
      tab.value = focusName ? 'runs' : 'saved'
      void refresh().then(() => {
        if (!focusName) return
        const latest = scriptRuns.value
          .filter((run) => run.workflowName === focusName)
          .sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0))[0]
        if (latest) selectScriptRun(latest.runId)
      })
      void listenChannel('workflow-event', scheduleRefresh).then((off) => {
        if (open.value && currentListener === listenerGeneration) unlisten = off
        else off()
      })
    } else {
      generation += 1
      listenerGeneration += 1
      unlisten?.()
      unlisten = null
    }
  },
  { immediate: true },
)

watch(
  () => props.workspace,
  () => {
    generation += 1
    selectedSavedId.value = ''
    selectedRunId.value = ''
    selectedRun.value = null
    saved.value = []
    runs.value = []
    error.value = ''
    if (open.value) void refresh()
  },
)

/** 收尾：摘频道监听 + 清防抖定时器 + 作废两代在途请求。
 *
 * 同 GitPanel：工作台被 <keep-alive> 缓存，失活不触发卸载，
 * 只挂 onBeforeUnmount 会让 workflow-event 监听与 120ms 防抖定时器
 * 在面板开着切走时一直空跑到缓存被淘汰。
 */
function teardown(): void {
  generation += 1
  listenerGeneration += 1
  unlisten?.()
  unlisten = null
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer)
    refreshTimer = null
  }
  if (scriptPollTimer !== null) {
    clearTimeout(scriptPollTimer)
    scriptPollTimer = null
  }
}

onBeforeUnmount(teardown)
onDeactivated(teardown)
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.workflowCenterTitle')"
    width="min(1040px, calc(100vw - 48px))"
    class="workflow-dialog"
    body-class="workflow-body"
    hide-footer
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="workflow-center">
      <header class="workflow-toolbar">
        <div class="workflow-tabs">
          <button type="button" :class="{ active: tab === 'saved' }" @click="tab = 'saved'">{{ t('omp.workflowSaved') }}</button>
          <button type="button" :class="{ active: tab === 'runs' }" @click="tab = 'runs'">{{ t('omp.workflowRuns') }}</button>
        </div>
        <span class="workflow-flex" />
        <MyButton size="small" variant="secondary" :disabled="!workspace" @click="openCreate">
          <MyIcon name="Plus" />{{ t('omp.workflowCreate') }}
        </MyButton>
        <MyButton size="small" variant="ghost" :loading="loading" @click="refresh">
          <MyIcon name="RefreshRight" />{{ t('omp.workflowRefresh') }}
        </MyButton>
      </header>

      <div v-if="!workspace" class="workflow-state">{{ t('omp.workflowNeedWorkspace') }}</div>
      <div v-else-if="error" class="workflow-state is-error">{{ error }}</div>
      <div v-else-if="!loading && tab === 'saved' && saved.length === 0 && runs.length === 0 && scriptRuns.length === 0" class="workflow-state">
        {{ t('omp.workflowEmpty') }}
      </div>

      <div v-else class="workflow-grid">
        <aside class="workflow-sidebar">
          <template v-if="tab === 'saved'">
            <button
              v-for="entry in saved"
              :key="entry.id"
              type="button"
              class="workflow-list-item"
              :class="{ active: entry.id === selectedSavedId }"
              @click="selectedSavedId = entry.id"
            >
              <span class="workflow-list-title">{{ entry.name }}</span>
              <span class="workflow-list-meta">{{ sourceLabel(entry.source) }} · {{ entry.definition?.steps.length ?? 0 }}</span>
              <span v-if="entry.error" class="workflow-list-error">{{ entry.error }}</span>
            </button>
          </template>
          <template v-else>
            <button
              v-for="run in scriptRuns"
              :key="`script:${run.runId}`"
              type="button"
              class="workflow-list-item"
              :class="{ active: run.runId === selectedScriptRunId }"
              @click="selectScriptRun(run.runId)"
            >
              <span class="workflow-list-title">{{ run.workflowName }}</span>
              <span class="workflow-list-meta">
                <span class="workflow-status" :class="statusClass(run.status)">{{ statusLabel(run.status) }}</span>
                <template v-if="run.currentPhase"> · {{ run.currentPhase }}</template>
                <template v-if="run.tokenTotal"> · {{ formatTokenCount(run.tokenTotal) }}</template>
                · {{ formatDateTime(run.updatedAt) }}
              </span>
            </button>
            <div v-if="scriptRuns.length && runs.length" class="workflow-script-divider">
              {{ t('omp.workflowLegacyRuns') }}
            </div>
            <button
              v-for="run in runs"
              :key="run.runId"
              type="button"
              class="workflow-list-item"
              :class="{ active: run.runId === selectedRunId }"
              @click="void selectRun(run.runId)"
            >
              <span class="workflow-list-title">{{ run.definition.name }}</span>
              <span class="workflow-list-meta">
                <span class="workflow-status" :class="statusClass(run.status)">{{ statusLabel(run.status) }}</span>
                · {{ run.steps.filter((step) => step.status === 'completed').length }}/{{ run.steps.length }} · {{ formatDateTime(run.updatedAt) }}
              </span>
            </button>
          </template>
        </aside>

        <main class="workflow-detail">
          <template v-if="tab === 'saved'">
            <MyResultState v-if="!selectedSaved" type="empty" :title="t('omp.workflowSelectSaved')" compact />
            <template v-else>
              <div class="workflow-detail-head">
                <div>
                  <h3>{{ selectedSaved.name }}</h3>
                  <p>{{ selectedSaved.description || t('omp.workflowNoDescription') }}</p>
                </div>
                <span class="workflow-flex" />
                <MyButton size="small" variant="secondary" :disabled="!selectedSaved.definition" @click="openEdit(selectedSaved)">
                  {{ t('omp.workflowEdit') }}
                </MyButton>
                <MyButton size="small" variant="primary" :disabled="!canLaunch(selectedSaved)" @click="openLaunch(selectedSaved)">
                  {{ t('omp.workflowRun') }}
                </MyButton>
                <MyButton size="small" variant="ghost-danger" @click="void removeSaved(selectedSaved)">
                  {{ t('omp.workflowDelete') }}
                </MyButton>
              </div>
              <div class="workflow-path">{{ selectedSaved.path }}</div>
              <div v-if="selectedAnalysis" class="workflow-analysis">
                <span class="is-success">{{ t('omp.workflowStaticValid') }}</span>
                <span>{{ t('omp.workflowMaxParallel') }}: {{ Math.min(selectedAnalysis.maxParallelism, capabilities?.maxConcurrency ?? selectedAnalysis.maxParallelism) }}</span>
                <span>{{ t('omp.workflowTopology') }}: {{ selectedAnalysis.topologicalOrder.join(' → ') }}</span>
              </div>
              <div class="workflow-steps">
                <div v-for="(step, index) in selectedSaved.definition?.steps ?? []" :key="step.id" class="workflow-step-card">
                  <span class="workflow-step-index">{{ index + 1 }}</span>
                  <div>
                    <strong>{{ step.name || step.id }}</strong>
                    <span class="workflow-step-kind">{{ step.kind }}</span>
                    <p :title="step.description || step.prompt || step.content || ''">{{ step.description || step.prompt || step.content || '' }}</p>
                    <small v-if="step.dependsOn?.length">{{ t('omp.workflowDependsOn') }}: {{ step.dependsOn.join(', ') }}</small>
                  </div>
                </div>
              </div>
              <details class="workflow-json">
                <summary>{{ t('omp.workflowDefinitionJson') }}</summary>
                <pre>{{ formatOutput(selectedSaved.definition) }}</pre>
              </details>
            </template>
          </template>

          <template v-else>
            <template v-if="selectedScriptRun">
              <div class="workflow-detail-head">
                <div>
                  <h3>{{ selectedScriptRun.workflowName }}</h3>
                  <p>
                    {{ selectedScriptRun.runId }}
                    <template v-if="selectedScriptRun.currentPhase"> · {{ selectedScriptRun.currentPhase }}</template>
                  </p>
                </div>
                <span class="workflow-flex" />
                <span class="workflow-status" :class="statusClass(selectedScriptRun.status)">{{ statusLabel(selectedScriptRun.status) }}</span>
              </div>
              <div class="workflow-run-grid">
                <section>
                  <h4>{{ t('omp.workflowScriptSummary') }}</h4>
                  <p v-if="selectedScriptRun.updatedAt">{{ t('omp.workflowLastUpdated') }}: {{ formatDateTime(selectedScriptRun.updatedAt) }}</p>
                  <p v-if="selectedScriptRun.durationMs">{{ (selectedScriptRun.durationMs / 1000).toFixed(1) }}s</p>
                  <p v-if="selectedScriptRun.tokenTotal">{{ formatTokenCount(selectedScriptRun.tokenTotal) }} tokens</p>
                  <p v-if="selectedScriptRun.cost">${{ selectedScriptRun.cost.toFixed(4) }}</p>
                  <p v-if="selectedScriptRun.sessionFile" class="workflow-path">{{ selectedScriptRun.sessionFile }}</p>
                </section>
              </div>
            </template>
            <MyResultState v-else-if="!selectedRun" type="empty" :title="t('omp.workflowSelectRun')" compact />
            <template v-else>
              <div class="workflow-detail-head">
                <div>
                  <h3>{{ selectedRun.definition.name }}</h3>
                  <p>{{ selectedRun.runId }} · {{ formatDateTime(selectedRun.createdAt) }}</p>
                </div>
                <span class="workflow-flex" />
                <MyButton v-if="selectedRun.status === 'running' || selectedRun.status === 'pending'" size="small" variant="ghost-danger" @click="void stopRun()">
                  {{ t('omp.workflowStop') }}
                </MyButton>
                <MyButton v-if="selectedRun.status === 'failed' || selectedRun.status === 'cancelled' || selectedRun.status === 'interrupted'" size="small" variant="secondary" @click="void resumeRun()">
                  {{ t('omp.workflowResume') }}
                </MyButton>
              </div>

              <div class="workflow-run-grid">
                <section>
                  <h4>{{ t('omp.workflowSteps') }}</h4>
                  <div v-for="step in selectedRun.steps" :key="step.id" class="workflow-run-step" :class="statusClass(step.status)">
                    <span class="workflow-status-dot" />
                    <div>
                      <strong>{{ selectedRun.definition.steps.find((item) => item.id === step.id)?.name || step.id }}</strong>
                      <span>{{ statusLabel(step.status) }}<template v-if="step.error"> · {{ step.error }}</template></span>
                      <pre v-if="step.output !== undefined">{{ formatOutput(step.output) }}</pre>
                    </div>
                  </div>
                </section>
                <section>
                  <h4>{{ t('omp.workflowActors') }}</h4>
                  <div v-for="actor in selectedActors" :key="actor.id" class="workflow-run-actor">
                    <div><strong>{{ actor.name }}</strong><span class="workflow-status" :class="statusClass(actor.status)">{{ statusLabel(actor.status) }}</span></div>
                    <small>{{ actor.model || 'omp' }}<template v-if="actor.repairCount"> · repair {{ actor.repairCount }}</template></small>
                    <pre v-if="actor.structured !== undefined">{{ formatOutput(actor.structured) }}</pre>
                    <p v-else-if="actor.output">{{ actor.output }}</p>
                    <p v-if="actor.error" class="workflow-error">{{ actor.error }}</p>
                  </div>
                </section>
                <section v-if="selectedRun.reports.length">
                  <h4>{{ t('omp.workflowReports') }}</h4>
                  <article v-for="(report, index) in selectedRun.reports" :key="index" class="workflow-report">
                    <pre>{{ formatOutput(report) }}</pre>
                  </article>
                </section>
                <section v-if="selectedRun.artifacts.length">
                  <h4>{{ t('omp.workflowArtifacts') }}</h4>
                  <button v-for="artifact in selectedRun.artifacts" :key="`${artifact.stepId}:${artifact.contentHash}`" type="button" class="workflow-artifact" @click="void showArtifact(artifact.path)">
                    <MyIcon name="Document" />
                    <span><strong>{{ artifact.name }}</strong><small>{{ artifact.bytes }} B · {{ artifact.contentHash }}</small></span>
                    <MyIcon name="FolderOpened" />
                  </button>
                </section>
              </div>
            </template>
          </template>
        </main>
      </div>
    </div>

    <MyDialog
      :model-value="editorOpen"
      :title="t('omp.workflowEditorTitle')"
      :width="editorMode === 'graph' ? 'min(1280px, calc(100vw - 48px))' : 'min(760px, calc(100vw - 48px))'"
      class="workflow-editor-dialog"
      body-class="workflow-editor-body"
      :confirm-text="t('omp.workflowSave')"
      :cancel-text="t('omp.workflowCancel')"
      :confirm-loading="saving"
      @update:model-value="editorOpen = $event"
      @confirm="void submitEditor()"
    >
      <div class="workflow-editor" :class="{ 'is-graph': editorMode === 'graph' }">
        <label><span>{{ t('omp.workflowName') }}</span><MyInput v-model="editorDraft.name" /></label>
        <label><span>{{ t('omp.workflowDescription') }}</span><MyInput v-model="editorDraft.description" /></label>
        <div class="workflow-mode-row">
          <div class="workflow-tabs" role="tablist">
            <button type="button" :class="{ active: editorMode === 'graph' }" @click="switchEditorMode('graph')">{{ t('omp.workflowModeGraph') }}</button>
            <button type="button" :class="{ active: editorMode === 'json' }" @click="switchEditorMode('json')">{{ t('omp.workflowModeJson') }}</button>
          </div>
        </div>
        <WorkflowGraphEditor
          v-show="editorMode === 'graph'"
          :key="editorSession"
          v-model:steps="editorSteps"
        />
        <label v-show="editorMode === 'json'" class="steps-field"><span>{{ t('omp.workflowStepsJson') }}</span><MyTextArea v-model="editorJson" :rows="18" resize="vertical" /></label>
        <p v-if="editorError" class="workflow-error">{{ editorError }}</p>
        <p v-if="editorMode === 'json'" class="workflow-hint">{{ t('omp.workflowEditorHint') }}</p>
      </div>
    </MyDialog>

    <MyDialog
      :model-value="paramsOpen"
      :title="t('omp.workflowParametersTitle')"
      width="520px"
      :confirm-text="t('omp.workflowRun')"
      :cancel-text="t('omp.workflowCancel')"
      :confirm-loading="saving"
      @update:model-value="paramsOpen = $event"
      @confirm="void launch()"
    >
      <div class="workflow-editor">
        <p class="workflow-launch-summary">
          {{ t('omp.workflowLaunchSummary', {
            steps: selectedSaved?.definition.steps.length ?? 0,
            agents: launchAgentNames.join(', ') || t('omp.workflowDefaultActor'),
          }) }}
        </p>
        <label v-for="(parameter, name) in selectedSaved?.definition?.parameters ?? {}" :key="name">
          <span>{{ name }}<template v-if="parameter.required"> *</template></span>
          <MyInput v-model="parameterValues[name]" :placeholder="parameter.description || parameter.type" />
          <small v-if="parameter.description">{{ parameter.description }}</small>
        </label>
        <p v-if="Object.keys(selectedSaved?.definition?.parameters ?? {}).length === 0" class="workflow-hint">{{ t('omp.workflowNoParameters') }}</p>
      </div>
    </MyDialog>
  </MyDialog>
</template>

<style scoped lang="scss">
/* 弹窗高度固定、内容自己管滚动：外层 .my-dialog__body 不再滚（那会和右栏详情叠成两层滚动条），
   左列表与右详情各自一层。高度按视口收口，120px 留给遮罩上下的呼吸空间。 */
.workflow-center { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.workflow-toolbar { flex: none; display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.workflow-tabs { display: flex; gap: 4px; padding: 3px; border: 1px solid var(--border-base); border-radius: $radius-md; }
.workflow-tabs button { border: 0; background: transparent; color: var(--text-secondary); padding: 6px 12px; border-radius: calc($radius-md - 2px); cursor: pointer; }
.workflow-tabs button.active { color: var(--text-primary); background: var(--bg-elevated); box-shadow: var(--shadow-sm); }
.workflow-flex { flex: 1; }
.workflow-grid { min-height: 0; flex: 1; display: grid; grid-template-columns: minmax(196px, 240px) minmax(0, 1fr); border: 1px solid var(--border-base); border-radius: $radius-lg; overflow: hidden; }
.workflow-sidebar { min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 8px; border-right: 1px solid var(--border-base); background: var(--bg-surface); }
.workflow-script-divider { margin: $space-1 $space-2; font-size: $fs-xs; color: var(--text-tertiary); }
.workflow-list-item { width: 100%; display: flex; flex-direction: column; gap: 3px; text-align: left; border: 1px solid transparent; border-radius: $radius-md; padding: 8px 10px; background: transparent; color: var(--text-primary); cursor: pointer; }
.workflow-list-item:hover { background: var(--surface-translucent-hover); }
.workflow-list-item.active { background: var(--bg-elevated); border-color: var(--accent); }
.workflow-list-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.workflow-list-meta, .workflow-list-error { color: var(--text-tertiary); font-size: $fs-xs; }
.workflow-list-error, .workflow-error { color: var(--danger); }
.workflow-detail { min-width: 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 14px 16px; }
.workflow-detail-head { display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap; }
.workflow-detail-head h3, .workflow-detail-head p { margin: 0; }
.workflow-detail-head p { color: var(--text-secondary); margin-top: 4px; }
.workflow-path { margin: 10px 0; color: var(--text-tertiary); font: $fs-xs var(--font-mono); overflow-wrap: anywhere; }
.workflow-analysis { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-bottom: 10px; color: var(--text-tertiary); font-size: $fs-xs; }
.workflow-analysis .is-success { color: var(--success); }
.workflow-state { flex: 1; display: grid; place-items: center; color: var(--text-secondary); }
.workflow-state.is-error { color: var(--danger); }
.workflow-steps { display: grid; gap: 6px; }
.workflow-step-card { display: grid; grid-template-columns: 22px 1fr; gap: 8px; padding: 9px 10px; border: 1px solid var(--border-base); border-radius: $radius-md; background: var(--bg-surface); }
.workflow-step-index { width: 20px; height: 20px; display: grid; place-items: center; border-radius: 50%; color: var(--accent-fg); background: var(--accent); font-size: $fs-xs; }
.workflow-step-card strong { margin-right: 8px; }
.workflow-step-kind, .workflow-step-card small { color: var(--text-tertiary); font-size: $fs-xs; }
.workflow-step-card p { margin: 4px 0 0; color: var(--text-secondary); display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; }
.workflow-json { margin-top: 14px; }
.workflow-json pre, .workflow-report pre, .workflow-run-step pre, .workflow-run-actor pre { white-space: pre-wrap; overflow-wrap: anywhere; font: $fs-xs var(--font-mono); }
.workflow-run-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); align-items: start; gap: 12px; margin-top: 14px; }
.workflow-run-grid section { min-width: 0; border: 1px solid var(--border-base); border-radius: $radius-md; padding: 12px; }
.workflow-run-grid h4 { margin: 0 0 10px; }
.workflow-run-step { display: grid; grid-template-columns: 10px 1fr; gap: 8px; padding: 8px 0; border-bottom: 1px solid var(--border-base); }
.workflow-run-step:last-child { border-bottom: 0; }
.workflow-run-step strong, .workflow-run-step span { display: block; }
.workflow-run-step span, .workflow-run-actor small { color: var(--text-tertiary); font-size: $fs-xs; }
.workflow-status-dot { width: 8px; height: 8px; margin-top: 5px; border-radius: 50%; background: var(--text-tertiary); }
.workflow-run-step.is-running .workflow-status-dot { background: var(--accent); }
.workflow-run-step.is-success .workflow-status-dot { background: var(--success); }
.workflow-run-step.is-error .workflow-status-dot { background: var(--danger); }
.workflow-run-actor { padding: 9px 0; border-bottom: 1px solid var(--border-base); }
.workflow-run-actor:last-child { border-bottom: 0; }
.workflow-run-actor > div { display: flex; justify-content: space-between; gap: 8px; }
.workflow-run-actor p { white-space: pre-wrap; }
.workflow-status { font-size: $fs-xs; color: var(--text-secondary); }
.workflow-status.is-running { color: var(--accent); }
.workflow-status.is-success { color: var(--success); }
.workflow-status.is-error { color: var(--danger); }
.workflow-status.is-muted { color: var(--text-tertiary); }
.workflow-artifact { width: 100%; display: grid; grid-template-columns: auto 1fr auto; gap: 8px; align-items: center; padding: 8px 0; border: 0; border-bottom: 1px solid var(--border-base); background: transparent; color: var(--text-primary); text-align: left; cursor: pointer; }
.workflow-artifact span { min-width: 0; display: flex; flex-direction: column; }
.workflow-artifact small { color: var(--text-tertiary); overflow: hidden; text-overflow: ellipsis; }
.workflow-editor { display: grid; gap: 12px; }
/* 图形模式：名称/说明/页签按内容高，画布吃弹窗剩下的（min-height:0 防止 grid 行被内容撑破） */
.workflow-editor.is-graph { flex: 1; min-height: 0; grid-template-rows: auto auto auto minmax(0, 1fr); }
/* v1.47.5 起 MyDialog 为 Reka 自绘（不再封装 el-dialog），容器类名是 .my-dialog、
   内容区是 .my-dialog__body（经 bodyClass prop 追加钩子类）。
   原 .el-dialog / .el-dialog__body 选择器整条落空，规则静默失效。 */
/* 弹窗本体定高并垂直居中，滚动交给内部两栏；body 默认的 auto 滚动在这里必须关掉，
   否则详情区一滚，外层也跟着滚，右侧叠出两条滚动条。 */
:global(.my-dialog.workflow-dialog) {
  --workflow-dialog-height: min(640px, calc(100dvh - 200px));
  top: max(24px, calc((100dvh - var(--workflow-dialog-height)) / 2));
  height: var(--workflow-dialog-height);
  max-height: none;
  /* 与应用内其他弹层同档：弹窗族用 popup 透明度，默认的 strong 档太透，小窗时背后文字会透进来 */
  background: var(--glass-bg-popup);
  margin: 0 auto;
}
:global(.my-dialog.workflow-dialog .my-dialog__body.workflow-body) {
  flex: 1;
  min-height: 0;
  max-height: none;
  overflow: hidden;
  display: flex;
}
/* 打开时 Reka 把焦点交给关闭按钮，48px 命中区上的方框看着像凭空多了个空框：
   圆环收进图标附近，键盘焦点仍可见。 */
:global(.my-dialog.workflow-dialog .my-dialog__close:focus-visible) {
  outline-offset: -14px;
  border-radius: 50%;
}
/* 编辑器沿用同样收口：原先 top:15dvh + height:100vh-48px 底部必然溢出视口。
   底色跟 .workflow-dialog 走 popup 档：库默认 strong 档太透，下层工作流中心的内容会透进来。 */
:global(.my-dialog.workflow-editor-dialog) {
  background: var(--glass-bg-popup);
  top: 24px;
  height: calc(100dvh - 48px);
  max-height: none;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
}
:global(.my-dialog.workflow-editor-dialog .my-dialog__body.workflow-editor-body) {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.workflow-launch-summary { padding: 10px; border: 1px solid var(--border-base); border-radius: $radius-md; background: var(--bg-surface); color: var(--text-secondary); font-size: $fs-sm; }
.workflow-editor label { display: grid; gap: 6px; }
.workflow-editor label > span { color: var(--text-secondary); font-size: $fs-sm; }
.workflow-editor label small, .workflow-hint { color: var(--text-tertiary); font-size: $fs-xs; }
.steps-field :deep(textarea) { font: $fs-sm var(--font-mono); }
.workflow-mode-row { display: flex; align-items: center; }
@media (max-width: 760px) {
  .workflow-grid { grid-template-columns: 1fr; }
  .workflow-sidebar { max-height: 180px; border-right: 0; border-bottom: 1px solid var(--border-base); }
  .workflow-run-grid { grid-template-columns: 1fr; }
  .workflow-detail-head { flex-wrap: wrap; }
}
</style>

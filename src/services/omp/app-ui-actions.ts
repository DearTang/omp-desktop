/**
 * 应用控制动作的主窗执行器：处理必须在 WebView / 运行中会话里完成的操作。
 *
 * Rust 桥在授权与确认通过后，经 `app-control-ui-request`（kind=uiAction）把
 * 请求交给主窗；这里只暴露显式白名单动作，结果经 `app_control_ui_resolve` 回传。
 * 审批 / 问答 UI 的回应不在此列——不允许模型替用户批准工具调用。
 */
import { CHAT_MODE_APPROVAL_TIER, type OmpChatMode } from '@/config/ompPrompts'
import { SHORTCUT_IDS, type ShortcutId } from '@/config/shortcuts'
import { useGlobalStore } from '@/stores/modules/global'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { useOmpSessionSyncStore } from '@/stores/modules/omp-session-sync'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpFlowLibraryStore } from '@/stores/modules/omp-flow-library'
import { i18n } from '@/languages'
import router from '@/routers'
import { remoteSessionList } from '@/api/omp/commands'
import { pullOne, pushProject, resolveProjectIdentity } from '@/services/omp/session-sync'
import { getSession, isSessionBusy, allSessions } from '@/services/omp/session-registry'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpAutoswitchStore, type AutoSwitchRule } from '@/stores/modules/omp-autoswitch'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpSessionFlagsStore } from '@/stores/modules/omp-session-flags'
import { carryThinkingLevelAfterSwitch, leanThinkingSwitchOf } from '@/services/omp/thinking-levels'
import {
  PENDING_SESSION_ID,
  createGuardrail,
  createMemory,
  deleteGuardrail,
  deleteMemory,
  listGuardrailsOf,
  listMemoriesOf,
  setSessionGuardrails,
  setSessionMemories,
  updateGuardrail,
  updateMemory,
} from '@/services/omp/session-memories'
import {
  activePersona,
  createPersona,
  listPersonas,
  removePersona,
  selectPersona,
  setPersonaEnabled,
  updatePersona,
} from '@/stores/modules/omp-personas'

type Args = Record<string, unknown>

const CHAT_MODES: readonly OmpChatMode[] = ['plan', 'confirm', 'edit', 'full']

type SettingKind = 'string' | 'boolean' | 'number' | 'string[]' | 'number[]' | 'fallbackChain' | 'compactTiers'

function isFallbackChain(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.every((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const entry = raw as Record<string, unknown>
    if (typeof entry.selector !== 'string' || !Array.isArray(entry.windows)) return false
    return entry.windows.every((rawWindow) => {
      if (!rawWindow || typeof rawWindow !== 'object' || Array.isArray(rawWindow)) return false
      const win = rawWindow as Record<string, unknown>
      if (typeof win.start !== 'string' || typeof win.end !== 'string') return false
      return (
        win.days === undefined ||
        (Array.isArray(win.days) && win.days.every((day) => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6))
      )
    })
  })
}

function isCompactTiers(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.every((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    const tier = raw as Record<string, unknown>
    return (
      typeof tier.minWindow === 'number' &&
      Number.isFinite(tier.minWindow) &&
      typeof tier.percent === 'number' &&
      Number.isFinite(tier.percent)
    )
  })
}

/** 主窗设置动作只开放这些简单字段；复杂对象（降级链、分档）继续走界面。 */
const SETTINGS_FIELDS: Record<string, SettingKind> = {
  chatMode: 'string',
  defaultModel: 'string',
  defaultThinking: 'string',
  outputLanguage: 'string',
  smartPlanEnabled: 'boolean',
  sessionInfoBarExpanded: 'boolean',
  fastModeFeatureEnabled: 'boolean',
  startupSessionPickerEnabled: 'boolean',
  fastMode: 'boolean',
  expertLibraryEnabled: 'boolean',
  subagentModelPolicy: 'string',
  subagentFixedModel: 'string',
  subagentFollowMainNames: 'string[]',
  memoryToolsDisabled: 'boolean',
  mcpExcludedFromDefault: 'string[]',
  sessionIdleExitEnabled: 'boolean',
  sessionIdleExitMinutes: 'number',
  askTimeoutEnabled: 'boolean',
  askTimeoutMinutes: 'number',
  crossSessionEnabled: 'boolean',
  crossSessionDefaultMode: 'string',
  maxLiveSessions: 'number',
  liveSessionMemoryThresholdGb: 'number',
  promptHistoryLimit: 'number',
  autoRetryEnabled: 'boolean',
  emptyTurnResumeEnabled: 'boolean',
  autoRetryModelFallback: 'boolean',
  modelFallbackMode: 'string',
  autoRetryRecoverOriginal: 'boolean',
  retryErrorCodes: 'number[]',
  retryMaxAttempts: 'number',
  retryIntervalSeconds: 'number',
  retryBlockRules: 'string[]',
  terminalShell: 'string',
  terminalFontFamily: 'string',
  customFallbackChain: 'fallbackChain',
  compactTiers: 'compactTiers',
}

const SETTINGS_ENUMS: Record<string, readonly string[]> = {
  chatMode: CHAT_MODES,
  modelFallbackMode: ['preference', 'custom'],
  crossSessionDefaultMode: ['inherit', 'plan', 'confirm', 'edit', 'full'],
}

function settingsSnapshot(store: ReturnType<typeof useOmpSettingsStore>): Record<string, unknown> {
  const source = store as unknown as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(SETTINGS_FIELDS)) out[key] = source[key]
  return out
}

function settingMatchesKind(value: unknown, kind: SettingKind): boolean {
  if (kind === 'string') return typeof value === 'string'
  if (kind === 'boolean') return typeof value === 'boolean'
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (kind === 'string[]') return Array.isArray(value) && value.every((item) => typeof item === 'string')
  if (kind === 'number[]') return Array.isArray(value) && value.every((item) => typeof item === 'number' && Number.isFinite(item))
  if (kind === 'fallbackChain') return isFallbackChain(value)
  return isCompactTiers(value)
}

type AppearanceKind = 'boolean' | 'string' | 'opacity' | 'hue' | 'scale'

const APPEARANCE_FIELDS: Record<string, AppearanceKind> = {
  isDark: 'boolean',
  followSystemTheme: 'boolean',
  backgroundMode: 'string',
  backgroundImage: 'string',
  backgroundOpacity: 'opacity',
  accentHue: 'hue',
  uiSolidity: 'opacity',
  popupSolidity: 'opacity',
  windowMaterial: 'string',
  windowFrost: 'opacity',
  uiFontScale: 'scale',
  motionEnabled: 'boolean',
  proseThemeDark: 'string',
  proseThemeLight: 'string',
}

function appearanceValueValid(kind: AppearanceKind, value: unknown): boolean {
  if (kind === 'boolean' || kind === 'string') return typeof value === kind
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if (kind === 'opacity') return value >= 0 && value <= 1
  if (kind === 'hue') return value >= 0 && value <= 360
  return value >= 0.5 && value <= 2
}

function appearanceSnapshot(): Record<string, unknown> {
  const source = useGlobalStore() as unknown as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(APPEARANCE_FIELDS)) out[key] = source[key]
  return out
}

/** 在指定 scope 上临时操作队列，结束后恢复原 scope，避免打断用户当前视图。 */
function withQueueScope<T>(scope: string, fn: (store: ReturnType<typeof useOmpQueueStore>) => T): T {
  const store = useOmpQueueStore()
  const previous = store.scope
  if (previous === scope) return fn(store)
  store.ensureScope(scope)
  try {
    return fn(store)
  } finally {
    store.ensureScope(previous)
  }
}

function resolveQueueScope(args: Args): string {
  const store = useOmpQueueStore()
  const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : store.scope
  if (!scope) throw new Error('当前没有可操作的队列作用域，请显式传 scope')
  return scope
}

function requiredString(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少必填参数 ${key}`)
  return value
}

function sessionSummary(session: ReturnType<typeof getSession>): Record<string, unknown> {
  if (!session) return {}
  const st = session.state.status
  return {
    tabId: session.tabId,
    sessionId: st.sessionId || '',
    title: st.sessionName || '',
    file: st.sessionFile || '',
    cwd: session.cwd || '',
    model: st.model || '',
    thinking: st.thinkingLevel || '',
    chatMode: session.chatMode ?? null,
    streaming: Boolean(st.streaming),
    busy: isSessionBusy(session),
    exited: Boolean(st.exited),
    disposed: Boolean(session.isDisposed),
  }
}

function requireSession(args: Args) {
  const tabId = requiredString(args, 'tabId')
  const session = getSession(tabId)
  if (!session || session.isDisposed || session.state.status.exited) {
    throw new Error(`未找到活跃会话：${tabId}（先查询 sessions.active.list）`)
  }
  return { tabId, session }
}

function promptListOf(store: ReturnType<typeof useOmpPromptsStore>, scope: string) {
  if (scope === 'global') return store.global
  if (scope.startsWith('project:')) return store.byProject[scope] ?? []
  return store.byType[scope] ?? []
}

async function dispatch(action: string, args: Args): Promise<unknown> {
  switch (action) {
    case 'sessions.active.list': {
      return allSessions()
        .slice(0, 50)
        .map((session) => sessionSummary(session))
    }
    case 'sessions.active.send': {
      const { tabId, session } = requireSession(args)
      const message = requiredString(args, 'message')
      await session.prompt(message, 'followUp')
      return { sent: true, tabId }
    }
    case 'sessions.active.stop': {
      const { tabId, session } = requireSession(args)
      await session.abort()
      return { aborted: true, tabId }
    }
    case 'sessions.active.set_model': {
      const { tabId, session } = requireSession(args)
      const selector = requiredString(args, 'selector')
      // 快照必须在 setModel 之前取：切换后补拉的状态已是新模型的档位
      const leanSwitch = leanThinkingSwitchOf(session, session.state.models ?? [])
      await session.setModel(selector)
      if (leanSwitch.lean) {
        const settings = useOmpSettingsStore()
        await carryThinkingLevelAfterSwitch(session, selector, leanSwitch, {
          available: session.state.models ?? [],
          touched: true,
          defaultThinking: settings.defaultThinking,
          profiles: settings.modelProfiles,
        })
      }
      return { tabId, model: session.state.status.model, requested: selector }
    }
    case 'sessions.active.set_thinking': {
      const { tabId, session } = requireSession(args)
      const level = requiredString(args, 'level')
      await session.setThinkingLevel(level)
      return { tabId, thinking: level }
    }
    case 'sessions.active.set_mode': {
      const { tabId, session } = requireSession(args)
      const raw = requiredString(args, 'mode')
      if (!CHAT_MODES.includes(raw as OmpChatMode)) {
        throw new Error(`模式非法：${raw}（允许 ${CHAT_MODES.join(' / ')}）`)
      }
      const mode = raw as OmpChatMode
      session.chatMode = mode
      const switched = await session.switchApprovalTier(CHAT_MODE_APPROVAL_TIER[mode])
      return { tabId, mode, switched }
    }
    case 'sessions.active.rename': {
      const { tabId, session } = requireSession(args)
      const name = requiredString(args, 'name')
      await session.renameSession(name)
      const sessionId = session.state.status.sessionId
      if (sessionId) useOmpProjectsStore().setSessionName(sessionId, name)
      return { tabId, name }
    }
    case 'prompts.list': {
      const store = useOmpPromptsStore()
      return {
        global: store.global,
        byType: store.byType,
        byProject: store.byProject,
        disabledBuiltin: store.disabledBuiltin,
        builtinOrder: store.builtinOrder,
        builtinEdits: store.builtinEdits,
        businessTypes: store.businessTypes,
        businessTypeNames: store.businessTypeNames,
        sessionOrder: store.sessionOrder,
      }
    }
    case 'prompts.save': {
      const store = useOmpPromptsStore()
      const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : 'global'
      const label = requiredString(args, 'label')
      const prompt = requiredString(args, 'prompt')
      const iconArg = typeof args.icon === 'string' && args.icon.trim() ? args.icon.trim() : ''
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : ''
      if (id) {
        // 更新时未传 icon 保留原图标，不拿默认值覆写已有条目
        store.updateEntry(scope, id, { label, prompt, ...(iconArg ? { icon: iconArg } : {}) })
        if (typeof args.enabled === 'boolean') store.updateEntry(scope, id, { enabled: args.enabled })
        return { id, scope, updated: true }
      }
      store.addEntry(scope, { label, prompt, icon: iconArg || 'ChatLineSquare' })
      const added = promptListOf(store, scope).at(-1)
      return { id: added?.id ?? '', scope, created: true }
    }
    case 'prompts.delete': {
      const store = useOmpPromptsStore()
      const scope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : 'global'
      const id = requiredString(args, 'id')
      store.removeEntry(scope, id)
      return { id, scope, removed: true }
    }
    case 'personas.list': {
      return {
        personas: listPersonas(),
        activePersonaId: activePersona()?.id ?? '',
      }
    }
    case 'personas.save': {
      const name = requiredString(args, 'name')
      const body = requiredString(args, 'body')
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : ''
      const summary = typeof args.summary === 'string' ? args.summary : undefined
      if (id) {
        const ok = updatePersona(id, { name, body, summary })
        if (!ok) throw new Error(`人格不存在或内容无效：${id}`)
        return { id, updated: true }
      }
      const created = createPersona(name, body, undefined, summary)
      if (!created) throw new Error('创建人格失败：名称与正文不能为空')
      return { id: created.id, created: true }
    }
    case 'personas.delete': {
      const id = requiredString(args, 'id')
      removePersona(id)
      return { id, removed: true }
    }
    case 'personas.set_enabled': {
      const id = requiredString(args, 'id')
      setPersonaEnabled(id, args.enabled === true)
      return { id, enabled: args.enabled === true }
    }
    case 'personas.set_active': {
      const id = requiredString(args, 'id')
      selectPersona(id)
      return { activePersonaId: activePersona()?.id ?? '' }
    }
    case 'memories.list': {
      const projectPath = requiredString(args, 'projectPath')
      return {
        memories: listMemoriesOf(projectPath),
        guardrails: listGuardrailsOf(projectPath),
      }
    }
    case 'memories.save': {
      const projectPath = requiredString(args, 'projectPath')
      const name = requiredString(args, 'name')
      const body = requiredString(args, 'body')
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : ''
      if (id) {
        if (!updateMemory(projectPath, id, { name, body })) throw new Error(`会话记忆不存在：${id}`)
        return { id, projectPath, updated: true }
      }
      const created = createMemory(projectPath, name, body)
      if (!created) throw new Error('创建会话记忆失败：projectPath、name、body 均不能为空')
      return { id: created.id, projectPath, created: true }
    }
    case 'memories.delete': {
      const projectPath = requiredString(args, 'projectPath')
      const id = requiredString(args, 'id')
      if (!deleteMemory(projectPath, id)) throw new Error(`会话记忆不存在：${id}`)
      return { id, projectPath, deleted: true }
    }
    case 'guardrails.save': {
      const projectPath = requiredString(args, 'projectPath')
      const name = requiredString(args, 'name')
      const allow = args.allow
      if (!Array.isArray(allow) || !allow.every((item) => typeof item === 'string')) {
        throw new Error('allow 必须是路径字符串数组')
      }
      const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : ''
      if (id) {
        if (!updateGuardrail(projectPath, id, { name, allow: allow as string[] })) {
          throw new Error(`路径护栏不存在：${id}`)
        }
        return { id, projectPath, updated: true }
      }
      const created = createGuardrail(projectPath, name, allow as string[])
      if (!created) throw new Error('创建路径护栏失败：projectPath、name、allow 均不能为空')
      return { id: created.id, projectPath, created: true }
    }
    case 'guardrails.delete': {
      const projectPath = requiredString(args, 'projectPath')
      const id = requiredString(args, 'id')
      if (!deleteGuardrail(projectPath, id)) throw new Error(`路径护栏不存在：${id}`)
      return { id, projectPath, deleted: true }
    }
    case 'sessions.memories.bind': {
      const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : PENDING_SESSION_ID
      if (Array.isArray(args.memoryIds)) {
        setSessionMemories(sessionId, args.memoryIds.filter((item): item is string => typeof item === 'string'))
      }
      if (Array.isArray(args.guardrailIds)) {
        setSessionGuardrails(sessionId, args.guardrailIds.filter((item): item is string => typeof item === 'string'))
      }
      return { sessionId, bound: true }
    }
    case 'autoswitch.list': {
      const store = useOmpAutoswitchStore()
      return { rules: store.rules, logs: store.logs }
    }
    case 'autoswitch.save': {
      const store = useOmpAutoswitchStore()
      const kind = requiredString(args, 'kind')
      if (!['quotaDrain', 'schedule', 'appStart'].includes(kind)) {
        throw new Error('kind 只能是 quotaDrain / schedule / appStart')
      }
      const id = typeof args.id === 'string' && args.id.trim()
        ? args.id.trim()
        : `rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      const existing = store.rules.find((rule) => rule.id === id)
      const weekdays = Array.isArray(args.weekdays)
        ? args.weekdays.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 7)
        : existing?.weekdays ?? []
      const rule: AutoSwitchRule = {
        id,
        name: requiredString(args, 'name'),
        kind: kind as AutoSwitchRule['kind'],
        enabled: typeof args.enabled === 'boolean' ? args.enabled : existing?.enabled ?? true,
        time: typeof args.time === 'string' ? args.time : existing?.time ?? '',
        weekdays,
        fromSelector: typeof args.fromSelector === 'string' ? args.fromSelector : existing?.fromSelector ?? '',
        toSelector: typeof args.toSelector === 'string' ? args.toSelector : existing?.toSelector ?? '',
        switchPrimary: typeof args.switchPrimary === 'boolean' ? args.switchPrimary : existing?.switchPrimary ?? false,
      }
      store.upsertRule(rule)
      return { rule }
    }
    case 'autoswitch.delete': {
      const store = useOmpAutoswitchStore()
      const id = requiredString(args, 'id')
      store.removeRule(id)
      return { id, deleted: true }
    }
    case 'autoswitch.set_enabled': {
      const store = useOmpAutoswitchStore()
      const id = requiredString(args, 'id')
      store.setRuleEnabled(id, args.enabled === true)
      return { id, enabled: args.enabled === true }
    }
    case 'autoswitch.clear_logs': {
      useOmpAutoswitchStore().clearLogs()
      return { cleared: true }
    }
    case 'settings.get': {
      return settingsSnapshot(useOmpSettingsStore())
    }
    case 'sessions.active.branch': {
      const { tabId, session } = requireSession(args)
      const entryId = requiredString(args, 'entryId')
      const previousId = session.state.status.sessionId
      const result = await session.branchAt(entryId)
      await session.refreshState().catch(() => undefined)
      const nextId = session.state.status.sessionId
      if (!result.cancelled && session.lean === true && nextId && nextId !== previousId) {
        // 换文件即旧 id 作废：迁移而不是新增，否则标记表随每次 fork 增长
        await useOmpSessionFlagsStore().move(previousId, nextId)
      }
      return { tabId, sessionId: nextId, ...result }
    }
    case 'sessions.active.fork': {
      const { tabId, session } = requireSession(args)
      const entryId = typeof args.entryId === 'string' && args.entryId.trim() ? args.entryId.trim() : undefined
      const previousId = session.state.status.sessionId
      const result = await session.forkAt(entryId)
      await session.refreshState().catch(() => undefined)
      const nextId = session.state.status.sessionId
      if (!result.cancelled && session.lean === true && nextId && nextId !== previousId) {
        // 换文件即旧 id 作废：迁移而不是新增，否则标记表随每次 fork 增长
        await useOmpSessionFlagsStore().move(previousId, nextId)
      }
      return { tabId, sessionId: nextId, ...result }
    }
    case 'sessions.active.export_html': {
      const { tabId, session } = requireSession(args)
      const outputPath = requiredString(args, 'outputPath')
      const path = await session.exportHtml(outputPath)
      return { tabId, path }
    }
    case 'sessions.active.continue': {
      const { tabId, session } = requireSession(args)
      await session.prompt(i18n.global.t('omp.abnormalContinuePrompt'), 'followUp')
      return { tabId, continued: true }
    }
    case 'sessions.queue.list': {
      const scope = resolveQueueScope(args)
      const items = withQueueScope(scope, (store) =>
        store.items.map((item) => ({
          id: item.id,
          text: item.text,
          preview: item.preview,
          summary: item.summary,
          attachments: item.attachments,
          imageCount: item.images.length,
          behavior: item.behavior,
          createdAt: item.createdAt,
        })),
      )
      return { scope, items }
    }
    case 'sessions.queue.enqueue': {
      const scope = resolveQueueScope(args)
      const text = requiredString(args, 'text')
      const preview = typeof args.preview === 'string' && args.preview.trim() ? args.preview.trim() : text
      const item = withQueueScope(scope, (store) =>
        store.enqueue({
          text,
          preview,
          behavior: 'followUp',
          images: [],
          attachments: Array.isArray(args.attachments)
            ? args.attachments.filter((value): value is string => typeof value === 'string')
            : [],
          summary: '',
        }),
      )
      return { scope, id: item.id }
    }
    case 'sessions.queue.update': {
      const scope = resolveQueueScope(args)
      const id = requiredString(args, 'id')
      const text = requiredString(args, 'text')
      const preview = typeof args.preview === 'string' && args.preview.trim() ? args.preview.trim() : text
      const found = withQueueScope(scope, (store) => {
        if (!store.items.some((item) => item.id === id)) return false
        store.updateText(id, { text, preview })
        return true
      })
      if (!found) throw new Error(`队列项不存在：${id}`)
      return { scope, id, updated: true }
    }
    case 'sessions.queue.remove': {
      const scope = resolveQueueScope(args)
      const id = requiredString(args, 'id')
      const found = withQueueScope(scope, (store) => {
        if (!store.items.some((item) => item.id === id)) return false
        store.remove(id)
        return true
      })
      if (!found) throw new Error(`队列项不存在：${id}`)
      return { scope, id, removed: true }
    }
    case 'sessions.queue.clear': {
      const scope = resolveQueueScope(args)
      withQueueScope(scope, (store) => store.clear())
      return { scope, cleared: true }
    }
    case 'sessions.sync.state': {
      const store = useOmpSessionSyncStore()
      return {
        projects: store.projects,
        remoteProjects: store.remoteProjects,
        autoEnabled: store.autoEnabled,
        autoIntervalMinutes: store.autoIntervalMinutes,
        pushedCount: Object.keys(store.pushed).length,
      }
    }
    case 'sessions.sync.configure': {
      const store = useOmpSessionSyncStore()
      if (typeof args.autoEnabled === 'boolean') store.autoEnabled = args.autoEnabled
      if (typeof args.autoIntervalMinutes === 'number' && Number.isFinite(args.autoIntervalMinutes)) {
        store.autoIntervalMinutes = Math.max(1, Math.round(args.autoIntervalMinutes))
      }
      if (typeof args.cwd === 'string' && args.cwd.trim()) {
        const cwd = args.cwd.trim()
        if (typeof args.projectKey === 'string') store.setProjectKey(cwd, args.projectKey)
        if (typeof args.auto === 'boolean') store.setProjectAuto(cwd, args.auto)
      }
      return { autoEnabled: store.autoEnabled, autoIntervalMinutes: store.autoIntervalMinutes }
    }
    case 'sessions.sync.remote_list': {
      return { sessions: await remoteSessionList() }
    }
    case 'sessions.sync.push_project': {
      const cwd = requiredString(args, 'cwd')
      const store = useOmpSessionSyncStore()
      const identity = await resolveProjectIdentity(cwd)
      store.setProjectKey(cwd, identity.key)
      return pushProject(cwd)
    }
    case 'sessions.sync.pull': {
      const sessionId = requiredString(args, 'sessionId')
      const localPath = requiredString(args, 'localPath')
      const list = await remoteSessionList()
      const meta = list.find((item) => item.sessionId === sessionId)
      if (!meta) throw new Error(`远端会话不存在：${sessionId}`)
      const result = await pullOne(meta, localPath)
      await useOmpTasksStore()
        .loadTasks(true)
        .catch(() => undefined)
      return result
    }
    case 'memories.clear_project': {
      const projectPath = requiredString(args, 'projectPath')
      const memories = listMemoriesOf(projectPath)
      const guardrails = listGuardrailsOf(projectPath)
      for (const memory of memories) deleteMemory(projectPath, memory.id)
      for (const guardrail of guardrails) deleteGuardrail(projectPath, guardrail.id)
      return { projectPath, memories: memories.length, guardrails: guardrails.length }
    }
    case 'flows.run_entry': {
      const entryId = requiredString(args, 'entryId')
      const store = useOmpFlowLibraryStore()
      const entry = store.entries.find((item) => item.id === entryId)
      if (!entry) throw new Error(`流程库条目不存在：${entryId}`)
      if (entry.missing) throw new Error('流程条目对应的技能/命令已不存在')
      if (entry.kind !== 'skill' && entry.kind !== 'command') {
        throw new Error(`该流程类型请使用对应动作：${entry.kind}（workflows.* / schedules.*）`)
      }
      const mode = args.mode === 'prefill' ? 'prefill' : 'send'
      const extraArgs = typeof args.args === 'string' ? args.args.trim() : ''
      const prefix = entry.kind === 'skill' ? `/skill:${entry.name}` : `/${entry.name}`
      const text = [prefix, extraArgs].filter(Boolean).join(' ')
      const settings = useOmpSettingsStore()
      const cwd =
        typeof args.cwd === 'string' && args.cwd.trim()
          ? args.cwd.trim()
          : entry.cwd || settings.activeWorkspace
      if (!cwd) throw new Error('缺少工作区 cwd')
      store.requestRun({ entryId: entry.id, text, cwd, mode })
      if (mode === 'send') store.touch(entry.id)
      void router.push({
        path: '/workbench',
        query: { task: 'new', cwd, flow: entry.id, t: String(Date.now()) },
      })
      return { entryId: entry.id, text, cwd, mode }
    }
    case 'appearance.get': {
      return appearanceSnapshot()
    }
    case 'appearance.patch': {
      const patch = args.values
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('values 必须是非空设置对象')
      }
      const patchObject = patch as Record<string, unknown>
      const entries = Object.entries(patchObject)
      if (!entries.length) throw new Error('values 必须是非空设置对象')
      for (const [key, value] of entries) {
        const kind = APPEARANCE_FIELDS[key]
        if (!kind) throw new Error(`外观设置 ${key} 不开放`)
        if (!appearanceValueValid(kind, value)) throw new Error(`外观设置 ${key} 取值非法`)
      }
      const store = useGlobalStore()
      const hasFollow = Object.prototype.hasOwnProperty.call(patchObject, 'followSystemTheme')
      if (typeof patchObject.isDark === 'boolean' && !hasFollow) {
        store.setThemeMode(patchObject.isDark ? 'dark' : 'light')
      }
      const target = store as unknown as Record<string, unknown>
      for (const [key, value] of entries) {
        if (key === 'isDark' && !hasFollow) continue
        target[key] = value
      }
      return appearanceSnapshot()
    }
    case 'shortcuts.get': {
      return { bindings: { ...useGlobalStore().shortcutBindings } }
    }
    case 'shortcuts.set': {
      const store = useGlobalStore()
      const id = requiredString(args, 'id')
      if (!(SHORTCUT_IDS as readonly string[]).includes(id)) {
        throw new Error(`快捷键 id 非法：${id}（允许 ${SHORTCUT_IDS.join(' / ')}）`)
      }
      const next = { ...store.shortcutBindings }
      const keys = typeof args.keys === 'string' ? args.keys.trim() : ''
      if (keys) next[id as ShortcutId] = keys
      else delete next[id as ShortcutId]
      store.shortcutBindings = next
      return { bindings: { ...store.shortcutBindings } }
    }
    case 'settings.patch': {
      const store = useOmpSettingsStore()
      const patch = args.values
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('values 必须是设置对象')
      }
      const entries = Object.entries(patch as Record<string, unknown>)
      if (!entries.length) throw new Error('values 不能为空')
      const validated: Array<[string, unknown]> = []
      for (const [key, value] of entries) {
        const kind = SETTINGS_FIELDS[key]
        if (!kind) throw new Error(`设置项 ${key} 不开放给主窗动作`)
        if (!settingMatchesKind(value, kind)) throw new Error(`设置项 ${key} 类型应为 ${kind}`)
        const allowed = SETTINGS_ENUMS[key]
        if (allowed && typeof value === 'string' && !allowed.includes(value)) {
          throw new Error(`设置项 ${key} 只能是 ${allowed.join(' / ')}`)
        }
        validated.push([key, value])
      }
      const target = store as unknown as Record<string, unknown>
      for (const [key, value] of validated) target[key] = value
      return settingsSnapshot(store)
    }
    default:
      throw new Error(`未知的主窗动作：${action}`)
  }
}

export async function dispatchAppUiAction(
  action: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  return dispatch(action, args)
}

/** 白名单动作名（诊断与测试用）。 */
export const APP_UI_ACTIONS: readonly string[] = [
  'sessions.active.list',
  'sessions.active.send',
  'sessions.active.stop',
  'sessions.active.set_model',
  'sessions.active.set_thinking',
  'sessions.active.set_mode',
  'sessions.active.rename',
  'prompts.list',
  'prompts.save',
  'prompts.delete',
  'personas.list',
  'personas.save',
  'personas.delete',
  'personas.set_enabled',
  'personas.set_active',
  'memories.list',
  'memories.save',
  'memories.delete',
  'guardrails.save',
  'guardrails.delete',
  'sessions.memories.bind',
  'autoswitch.list',
  'autoswitch.save',
  'autoswitch.delete',
  'autoswitch.set_enabled',
  'autoswitch.clear_logs',
  'settings.get',
  'settings.patch',
  'sessions.active.branch',
  'sessions.active.fork',
  'sessions.active.export_html',
  'sessions.active.continue',
  'sessions.queue.list',
  'sessions.queue.enqueue',
  'sessions.queue.update',
  'sessions.queue.remove',
  'sessions.queue.clear',
  'sessions.sync.state',
  'sessions.sync.configure',
  'sessions.sync.remote_list',
  'sessions.sync.push_project',
  'sessions.sync.pull',
  'memories.clear_project',
  'appearance.get',
  'appearance.patch',
  'shortcuts.get',
  'shortcuts.set',
  'flows.run_entry',
]

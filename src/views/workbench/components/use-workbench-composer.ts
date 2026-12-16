import { computed, nextTick, ref, shallowRef, watch, type Ref } from 'vue'
import { promptDialog } from '@/components/MyUI'
import type { useRoute, useRouter } from 'vue-router'
import type { MyDropdownItem, SelectOption } from '@/components/MyUI'
import type { OmpCatalogModel, OmpModelInfo } from '@/api/omp/types'
import type { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { filterDeclaredModels, filterDisabledModels, mergeDeclaredMissing } from '@/config/ompProviders'
import { catalogToModelInfos, MODEL_CATALOG_TTL_MS } from '@/services/omp/model-catalog'
import { CHAT_MODE_DOT_COLORS, CHAT_MODE_META, CHAT_MODES, normalizeChatMode, type OmpChatMode } from '@/config/ompPrompts'
import { configuredLevelOf, effortsOf, leanDefaultThinkingOf, thinkingLevelsFor } from '@/services/omp/thinking-levels'
import { requestUsageRefresh } from '@/services/omp/usage-refresh'
import { fallbackSlashCommands } from '@/services/omp/skill-commands'
import { getSession } from '@/services/omp/session-registry'
import type { RemoteFileScope } from '@/services/omp/remote-dev'
import ComposerTextarea from './ComposerTextarea.vue'
import type { ComposerMoreItem } from './composer-more'
import { useCollapsibleRow } from './use-collapsible-row'
import { useComposerExtras } from './composer-extras'
import { loadWelcomeDraft, loadWelcomeGoal, saveWelcomeDraft, saveWelcomeGoal, type WelcomeGoalDraft } from './welcome-draft'
import { fileMentionListboxId, fileMentionOptionId, useFileMentions } from './use-file-mentions'
import { slashCommandListboxId, slashCommandOptionId, useSlashCommands } from './use-slash-commands'
import type { SessionUiState } from './session-ui-state'
import type { OpenTask } from './workbench-types'

export type ModeMenuOption = Omit<MyDropdownItem, 'icon'> & { command: OmpChatMode; tip: string; selected?: boolean }

interface ComposerOptions {
  route: ReturnType<typeof useRoute>
  router: ReturnType<typeof useRouter>
  settings: ReturnType<typeof useOmpSettingsStore>
  extras: ReturnType<typeof useComposerExtras>
  activeTask: Ref<OpenTask | null>
  openTasks: Ref<OpenTask[]>
  welcomeRemote: Ref<boolean>
  welcomeDraftScope: Ref<{ hostId?: string; backend?: 'omp' | 'hermes' }>
  currentProjectPath: Ref<string>
  welcomeRemoteScope: Ref<RemoteFileScope | undefined>
  pendingRuleCount: Ref<number>
  newSessionLean: Ref<boolean>
  sessionUi: Ref<SessionUiState>
  toggleTerminal: () => void
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/** 欢迎态草稿、补全、模型/模式/思考选择与底栏收纳；不拥有会话创建。 */
export function useWorkbenchComposer(options: ComposerOptions) {
  const {
    route,
    router,
    settings,
    extras,
    activeTask,
    openTasks,
    welcomeRemote,
    welcomeDraftScope,
    currentProjectPath,
    welcomeRemoteScope,
    pendingRuleCount,
    newSessionLean,
    sessionUi,
    toggleTerminal,
    t,
  } = options

  /** 仅本次工作台停留期间有效，不写全局设置。 */
  const welcomeMaxCost = ref<number | undefined>(undefined)
  async function changeWelcomeMaxCost(): Promise<void> {
    if (welcomeRemote.value) return
    const input = await promptDialog({
      title: t('omp.maxCostTitle'),
      message: t('omp.maxCostHint'),
      inputValue: welcomeMaxCost.value === undefined ? '' : String(welcomeMaxCost.value),
      inputPlaceholder: t('omp.maxCostUnlimited'),
      inputValidator: (value) => {
        if (!value.trim()) return true
        const amount = Number(value)
        return Number.isFinite(amount) && amount > 0 ? true : t('omp.maxCostInvalid')
      },
    })
    if (input === null) return
    const text = input.trim()
    welcomeMaxCost.value = text ? Number(text) : undefined
  }

  const welcomeDraft = ref('')
  const welcomeDraftCwd = computed(() => welcomeRemote.value ? currentProjectPath.value : settings.activeWorkspace)
  /** 欢迎态预选目标：新会话创建后登记（见 use-workbench-welcome） */
  const welcomeGoal = ref<WelcomeGoalDraft | null>(null)
  const welcomeGoalOpen = ref(false)
  const welcomeGoalScope = () => ({
    hostId: welcomeDraftScope.value.hostId || undefined,
    backend: welcomeDraftScope.value.backend,
  })
  const creating = ref(false)
  const pendingSequence = ref<string[]>([])
  const welcomePreviewOpen = ref(false)
  const welcomePreviewIndex = ref(0)
  const welcomePreviewTrigger = shallowRef<HTMLElement | null>(null)
  const welcomePreviewUrls = computed(() => extras.images.value.map((image) => image.preview))
  const welcomePreviewCaption = computed(() => extras.images.value[welcomePreviewIndex.value]?.name ?? '')
  function openWelcomeImagePreview(index: number, trigger: EventTarget | null): void {
    if (!(trigger instanceof HTMLElement)) return
    welcomePreviewIndex.value = index
    welcomePreviewTrigger.value = trigger
    welcomePreviewOpen.value = true
  }

  watch(welcomeRemote, (remote) => {
    if (!remote) return
    extras.attachments.value = []
    extras.images.value = []
    extras.originalPrompt.value = ''
  })

  const welcomeCommands = computed(() => {
    if (welcomeRemote.value) return []
    for (const task of openTasks.value) {
      const session = getSession(task.tabId)
      if (session && session.state.commands.length) return session.state.commands
    }
    return fallbackSlashCommands()
  })

  const welcomeCursor = ref<number | null>(null)
  const welcomeInputRef = ref<InstanceType<typeof ComposerTextarea> | null>(null)
  const {
    matches: slashMatches,
    matchCount: slashMatchCount,
    index: slashIndex,
    visible: slashVisible,
    sub: slashSub,
    accept: acceptSlash,
    handleKeydown: handleSlashKeydown,
    caretAfterAccept: welcomeCaretAfterAccept,
  } = useSlashCommands(welcomeDraft, welcomeCommands, welcomeCursor)

  watch(welcomeCaretAfterAccept, (position) => {
    if (position === null) return
    welcomeCaretAfterAccept.value = null
    void nextTick(() => welcomeInputRef.value?.setCaret(position))
  })

  function syncWelcomeCursor(event: Event): void {
    const target = event.target as HTMLTextAreaElement | null
    if (!target || typeof target.selectionStart !== 'number') return
    welcomeCursor.value = target.selectionStart
  }
  const welcomeSlashListboxId = slashCommandListboxId('welcome-slash-commands')
  const welcomeSlashActiveOptionId = computed(() =>
    slashVisible.value ? slashCommandOptionId(welcomeSlashListboxId, slashIndex.value) : undefined,
  )

  const {
    matches: welcomeFileMatches,
    index: welcomeFileIndex,
    visible: welcomeFileVisible,
    accept: acceptWelcomeFile,
    handleKeydown: handleWelcomeFileKeydown,
    caretAfterAccept: welcomeFileCaret,
  } = useFileMentions(welcomeDraft, currentProjectPath, welcomeCursor, welcomeRemoteScope)
  const welcomeFileMentionActive = computed(() => welcomeFileVisible.value && !slashVisible.value)
  watch(welcomeFileCaret, (position) => {
    if (position === null) return
    welcomeFileCaret.value = null
    void nextTick(() => welcomeInputRef.value?.setCaret(position))
  })
  const welcomeFileListboxId = fileMentionListboxId('welcome-file-mentions')
  const welcomeFileActiveOptionId = computed(() =>
    welcomeFileMentionActive.value ? fileMentionOptionId(welcomeFileListboxId, welcomeFileIndex.value) : undefined,
  )

  watch(
    () => [
      welcomeDraft.value,
      welcomeDraftCwd.value,
      welcomeDraftScope.value.hostId,
      welcomeDraftScope.value.backend,
    ] as const,
    ([text, cwd, , backend], oldValue) => {
      if (activeTask.value || text === loadWelcomeDraft(cwd, { hostId: welcomeDraftScope.value.hostId, backend })) return
      const [prevText, prevCwd, prevHostId, prevBackend] = oldValue ?? []
      const prevScope = { hostId: prevHostId || undefined, backend: prevBackend ?? 'omp' as const }
      if (text === prevText && text === loadWelcomeDraft(prevCwd ?? '', prevScope)) return
      // 切换文件域前先把旧域的未存草稿落回旧键，不能带到另一台主机。
      const scopeChanged = prevHostId !== welcomeDraftScope.value.hostId || prevBackend !== backend
      saveWelcomeDraft(scopeChanged ? prevCwd ?? '' : cwd, text, scopeChanged ? prevScope : { hostId: welcomeDraftScope.value.hostId, backend })
    },
  )
  watch(
    () => [
      activeTask.value,
      welcomeDraftCwd.value,
      welcomeDraftScope.value.hostId,
      welcomeDraftScope.value.backend,
    ] as const,
    ([task, cwd, hostId, backend], oldValue) => {
      if (task) return
      const prevCwd = oldValue?.[1]
      const prevHostId = oldValue?.[2]
      const prevBackend = oldValue?.[3] ?? 'omp'
      const sameDomain = prevHostId === hostId && prevBackend === backend
      const unsaved =
        sameDomain && oldValue && welcomeDraft.value.trim() && welcomeDraft.value !== loadWelcomeDraft(prevCwd ?? '', { hostId: prevHostId || undefined, backend: prevBackend })
          ? welcomeDraft.value
          : ''
      welcomeDraft.value = loadWelcomeDraft(cwd, { hostId: hostId || undefined, backend }) || unsaved
    },
    { immediate: true },
  )

  // 预选目标与草稿同一个作用域分桶：切项目先读新项目的，目标不串项目
  watch(
    () => [welcomeDraftCwd.value, welcomeDraftScope.value.hostId, welcomeDraftScope.value.backend] as const,
    ([cwd]) => {
      welcomeGoal.value = loadWelcomeGoal(cwd, welcomeGoalScope())
    },
    { immediate: true },
  )
  watch(
    welcomeGoal,
    (goal) => {
      if (activeTask.value) return
      saveWelcomeGoal(welcomeDraftCwd.value, goal, welcomeGoalScope())
    },
    { deep: true },
  )

  const greeting = computed(() => {
    const hour = new Date().getHours()
    if (hour < 6) return t('omp.greetingNight')
    if (hour < 12) return t('omp.greetingMorning')
    if (hour < 18) return t('omp.greetingAfternoon')
    return t('omp.greetingEvening')
  })
  const workspaceOptions = computed(() => {
    const items = [...settings.recentWorkspaces]
    if (settings.activeWorkspace && !items.includes(settings.activeWorkspace)) items.unshift(settings.activeWorkspace)
    return items
  })

  const welcomeModels = computed<OmpCatalogModel[]>(() => settings.modelCatalog)
  async function refreshWelcomeModels(): Promise<void> {
    const { ensureModelCatalogFresh } = await import('@/services/omp/model-catalog')
    await ensureModelCatalogFresh().catch(() => undefined)
  }
  function ensureWelcomeModelsFresh(): void {
    const stale = Date.now() - settings.modelCatalogAt > MODEL_CATALOG_TTL_MS
    const workspaceChanged = settings.modelCatalogWorkspace !== settings.activeWorkspace
    if (settings.modelCatalog.length > 0 && !stale && !workspaceChanged) return
    void refreshWelcomeModels()
  }
  const welcomeModelChoices = computed<OmpModelInfo[]>(() => {
    if (welcomeRemote.value) return []
    return filterDisabledModels(
      mergeDeclaredMissing(
        filterDeclaredModels(catalogToModelInfos(welcomeModels.value), settings.providers),
        settings.providers,
        (seed) => ({ id: seed.id, provider: seed.provider, name: seed.name, input: ['text'] }),
      ),
      settings.disabledProviders,
    )
  })
  const welcomeModelValue = computed({
    get: () => settings.resolvedModel || '',
    set: (value: string) => {
      settings.defaultModel = value
      settings.setActiveSelector('')
    },
  })
  const welcomeModelLabel = computed(() => {
    const selector = welcomeModelValue.value
    if (!selector) return ''
    const model = welcomeModels.value.find((item) => item.selector === selector)
    if (!model) return selector
    const name = model.name?.trim()
    return name && name !== model.id ? name : model.id
  })
  const welcomeModeValue = computed({
    get: () => normalizeChatMode(settings.chatMode),
    set: (value: OmpChatMode) => {
      settings.chatMode = value
    },
  })
  const welcomeModeMeta = computed(() => CHAT_MODE_META[welcomeModeValue.value])
  const welcomeModeDotColor = computed(() => CHAT_MODE_DOT_COLORS[welcomeModeValue.value] ?? 'var(--text-tertiary)')
  const welcomeModeMenuItems = computed<ModeMenuOption[]>(() =>
    CHAT_MODES.map((mode) => ({
      command: mode,
      label: t(CHAT_MODE_META[mode].labelKey),
      tip: t(CHAT_MODE_META[mode].tipKey),
      selected: mode === welcomeModeValue.value,
    })),
  )
  function onWelcomeModeCommand(item: MyDropdownItem): void {
    welcomeModeValue.value = item.command as OmpChatMode
  }
  const welcomeSelectedModel = computed(
    () => welcomeModelChoices.value.find((model) => selectorOf(model) === welcomeModelValue.value) ?? null,
  )
  function selectorOf(model: OmpModelInfo): string {
    return model.provider ? `${model.provider}/${model.id}` : model.id
  }
  /** 精简会话的新建初值：按当前模型归一化的 medium（明确不支持思考的模型为空）。 */
  const welcomeLeanThinking = computed(() => leanDefaultThinkingOf(welcomeSelectedModel.value) ?? undefined)
  const welcomeThinkingOptions = computed<SelectOption[]>(() => {
    if (welcomeRemote.value) return []
    const levels = [...thinkingLevelsFor(welcomeSelectedModel.value)]
    const target = newSessionLean.value ? welcomeLeanThinking.value : settings.defaultThinking
    if (newSessionLean.value && !target) return []
    if (target && !levels.includes(target)) levels.unshift(target)
    return levels.map((level) => ({ value: level, label: `${t('omp.thinking')}: ${level}` }))
  })
  let welcomeThinkingTouched = false
  const welcomeThinkingValue = computed({
    get: () =>
      newSessionLean.value ? (welcomeLeanThinking.value ?? settings.defaultThinking) : settings.defaultThinking,
    set: (value: string) => {
      // 精简会话的新建思考档固定为归一化 medium，不写回全局默认；会话内可再手调。
      if (newSessionLean.value) return
      welcomeThinkingTouched = true
      settings.defaultThinking = value as typeof settings.defaultThinking
    },
  })

  const welcomeFooterRef = ref<HTMLElement | null>(null)
  const welcomeSecondaryRef = ref<HTMLElement | null>(null)
  const { collapsed: welcomeCollapsed } = useCollapsibleRow({
    rowRef: () => welcomeFooterRef.value,
    groups: () => [welcomeSecondaryRef.value],
    signature: () =>
      [
        welcomeModelValue.value,
        welcomeThinkingValue.value,
        String(!!extras.originalPrompt.value),
        String(!!welcomeDraft.value.trim()),
        String(creating.value),
      ].join('|'),
  })
  async function optimizeWelcomeDraft(): Promise<void> {
    if (welcomeRemote.value || !welcomeDraft.value.trim() || extras.optimizing.value || creating.value) return
    const optimized = await extras.optimizeDraft(welcomeDraft.value)
    if (optimized !== null) welcomeDraft.value = optimized
  }

  function restoreWelcomeDraft(): void {
    if (!extras.originalPrompt.value) return
    welcomeDraft.value = extras.restoreOriginal()
  }

  const welcomeMoreItems = computed<ComposerMoreItem[]>(() => {
    if (welcomeRemote.value) return []
    return [
      {
        key: 'optimize',
        label: extras.originalPrompt.value ? t('omp.restoreOriginal') : t('omp.optimizePrompt'),
        icon: extras.originalPrompt.value ? 'RefreshLeft' : 'MagicStick',
        disabled:
          !welcomeDraft.value.trim() || creating.value || extras.optimizing.value || welcomeDraft.value.trimStart().startsWith('/'),
      },
      {
        key: 'max-cost',
        label: t('omp.maxCostTitle'),
        icon: 'Histogram',
        badge: welcomeMaxCost.value === undefined ? t('omp.maxCostUnlimitedShort') : `$${welcomeMaxCost.value}`,
      },
      { key: 'memories', label: t('omp.sessionRulePanelTitle'), icon: 'Collection', badge: pendingRuleCount.value || undefined },
      { key: 'goal', label: t('omp.goalTitle'), icon: 'Aim', badge: welcomeGoal.value ? 1 : undefined },
    ]
  })
  function onWelcomeMoreAction(key: string): void {
    if (key === 'optimize') {
      if (extras.originalPrompt.value) restoreWelcomeDraft()
      else void optimizeWelcomeDraft()
    } else if (key === 'max-cost') {
      void changeWelcomeMaxCost()
    } else if (key === 'memories') {
      sessionUi.value.memoriesOpen = true
    } else if (key === 'goal') {
      welcomeGoalOpen.value = true
    }
  }

  watch(welcomeSelectedModel, (model, previous) => {
    if (!model) return
    // 精简模式下新建思考档固定走归一化 medium，不把模型档案/最高档写回全局默认或被全局默认覆盖。
    if (newSessionLean.value) return
    const selector = selectorOf(model)
    if (previous && selector === selectorOf(previous)) return
    const configured = configuredLevelOf(settings.modelProfiles[selector])
    if (configured) {
      settings.defaultThinking = configured
      return
    }
    if (welcomeThinkingTouched) return
    const efforts = effortsOf(model)
    const top = efforts?.length ? efforts[efforts.length - 1] : null
    if (top) settings.defaultThinking = top as typeof settings.defaultThinking
  })
  watch(
    () => [settings.activeWorkspace, settings.modelCatalogAt] as const,
    () => ensureWelcomeModelsFresh(),
    { immediate: true },
  )

  const quickActions = computed(() => {
    const actions = [
      { key: 'agents', icon: 'Ai', label: t('omp.agentAdmin'), run: () => router.push({ path: '/settings', query: { section: 'subagents' } }) },
      { key: 'usage', icon: 'DataLine', label: t('omp.usageTitle'), run: openUsage },
      { key: 'search', icon: 'Search', label: t('omp.historyTask'), run: () => router.push({ query: { ...route.query, palette: '1' } }) },
    ]
    return welcomeRemote.value ? [] : [{ key: 'terminal', icon: 'Terminal', label: t('omp.terminal'), run: toggleTerminal }, ...actions]
  })
  function openUsage(): void {
    requestUsageRefresh()
    void router.push({ path: '/settings', query: { section: 'usage' } })
  }
  function openModelSettings(): void {
    void router.push({ path: '/settings', query: { section: 'model' } })
  }
  function openPersonaSettings(): void {
    void router.push({ path: '/settings', query: { section: 'prompts' } })
  }

  return {
    welcomeDraft,
    creating,
    pendingSequence,
    welcomePreviewOpen,
    welcomePreviewIndex,
    welcomePreviewTrigger,
    welcomePreviewUrls,
    welcomePreviewCaption,
    openWelcomeImagePreview,
    welcomeCommands,
    welcomeCursor,
    welcomeInputRef,
    slashMatches,
    slashMatchCount,
    slashIndex,
    slashVisible,
    slashSub,
    acceptSlash,
    handleSlashKeydown,
    syncWelcomeCursor,
    welcomeSlashListboxId,
    welcomeSlashActiveOptionId,
    welcomeFileMatches,
    welcomeFileIndex,
    welcomeFileVisible,
    acceptWelcomeFile,
    handleWelcomeFileKeydown,
    welcomeFileMentionActive,
    welcomeFileListboxId,
    welcomeFileActiveOptionId,
    greeting,
    workspaceOptions,
    welcomeModels,
    refreshWelcomeModels,
    ensureWelcomeModelsFresh,
    welcomeModelChoices,
    welcomeModelValue,
    welcomeModelLabel,
    welcomeModeValue,
    welcomeModeMeta,
    welcomeModeDotColor,
    welcomeModeMenuItems,
    onWelcomeModeCommand,
    welcomeSelectedModel,
    welcomeThinkingOptions,
    welcomeThinkingValue,
    welcomeFooterRef,
    welcomeSecondaryRef,
    welcomeCollapsed,
    optimizeWelcomeDraft,
    restoreWelcomeDraft,
    welcomeGoal,
    welcomeGoalOpen,
    welcomeMaxCost,
    changeWelcomeMaxCost,
    welcomeMoreItems,
    onWelcomeMoreAction,
    quickActions,
    openUsage,
    openModelSettings,
    openPersonaSettings,
  }
}

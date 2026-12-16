import { computed, watch, type Ref } from 'vue'
import { toast } from '@/components/MyUI'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { setPlanPending } from '@/api/omp/commands'
import { findPendingPlanId } from '@/services/omp/turn-stats'
import { persistPlan } from '@/services/omp/plan-store'
import { logWarn } from '@/services/logger'
import {
  CHAT_MODE_APPROVAL_TIER,
  CHAT_MODE_META,
  isPlanApprovalText,
  normalizeChatMode,
  type OmpChatMode,
} from '@/config/ompPrompts'
import { buildPlanFeedback, writePlanNotes, type PlanAnnotationDraft } from '@/services/omp/plan-annotations'
import type { useComposerExtras } from './composer-extras'
import type { SessionUiState } from './session-ui-state'

export interface WorkbenchPlanState {
  planLinkPrevMode: Map<string, OmpChatMode>
  planLinkSwitching: Map<string, OmpChatMode>
  planGateOpen: Map<string, boolean>
  planSaved: Map<string, { text: string }>
}

/** 计划联动记账与 composable 分开创建，供会话关闭/重启回调先注册清理。 */
export function createWorkbenchPlanState(): WorkbenchPlanState {
  return {
    planLinkPrevMode: new Map(),
    planLinkSwitching: new Map(),
    planGateOpen: new Map(),
    planSaved: new Map(),
  }
}

export function clearWorkbenchPlanState(state: WorkbenchPlanState, tabId: string): void {
  state.planLinkPrevMode.delete(tabId)
  state.planLinkSwitching.delete(tabId)
  state.planGateOpen.delete(tabId)
  state.planSaved.delete(tabId)
}

interface PlanOptions {
  state: WorkbenchPlanState
  activeSession: Ref<OmpSession | null>
  sessionUi: Ref<SessionUiState>
  settings: ReturnType<typeof useOmpSettingsStore>
  extras: ReturnType<typeof useComposerExtras>
  sessionCommandPending: Ref<boolean>
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/** 智能计划与对话模式联动、计划确认与批注发送。 */
export function useWorkbenchPlan(options: PlanOptions) {
  const { state, activeSession, sessionUi, settings, extras, sessionCommandPending, t } = options
  const { planLinkPrevMode, planLinkSwitching, planGateOpen, planSaved } = state

  const pendingPlanAwaiting = computed(() => {
    const session = activeSession.value
    if (!session || session.isDisposed || session.remoteHostId) return null
    const status = session.state.status
    if (status.streaming || status.awaitingResponse || status.retrying || status.retryStartedAt > 0 || status.exited) return null
    if (status.exitCode !== null) return null
    return findPendingPlanId(session.state.messages)
  })

  function planSavedFor(tabId: string): { text: string } {
    let entry = planSaved.get(tabId)
    if (!entry) {
      entry = { text: '' }
      planSaved.set(tabId, entry)
    }
    return entry
  }

  watch(pendingPlanAwaiting, (planId) => {
    const session = activeSession.value
    if (!session) return
    if (planId && planGateOpen.get(session.tabId) !== true) {
      planGateOpen.set(session.tabId, true)
      void setPlanPending(session.tabId, true).catch((error) => {
        logWarn('plan', '关闭 todo 续跑提醒失败', { tab: session.tabId, error: String(error) })
      })
      void persistPlan(session.state.status.sessionId, session.state.messages, planSavedFor(session.tabId))
      return
    }
    if (!planId && planGateOpen.get(session.tabId) === true) {
      planGateOpen.set(session.tabId, false)
      void setPlanPending(session.tabId, false).catch((error) => {
        logWarn('plan', '恢复 todo 续跑提醒失败', { tab: session.tabId, error: String(error) })
      })
    }
  })

  watch(pendingPlanAwaiting, (planId, previous) => {
    const session = activeSession.value
    if (!session || planId === previous) return
    if (!planId) {
      if (previous && !findPendingPlanId(session.state.messages)) {
        planLinkPrevMode.delete(session.tabId)
      }
      return
    }
    if (planLinkPrevMode.has(session.tabId)) return
    const current = normalizeChatMode(session.chatMode ?? settings.chatMode)
    const prev: OmpChatMode = current === 'plan' ? 'edit' : current
    planLinkPrevMode.set(session.tabId, prev)
    if (session.chatMode !== 'plan') {
      planLinkSwitching.set(session.tabId, 'plan')
      session.chatMode = 'plan'
      void session.switchApprovalTier(CHAT_MODE_APPROVAL_TIER.plan)
      toast(t('omp.planAutoEnter'), { type: 'info' })
    }
  })

  watch(
    [() => activeSession.value?.tabId ?? '', () => activeSession.value?.chatMode ?? ''],
    ([tabId, chatMode], [prevTabId]) => {
      if (tabId !== prevTabId) return
      const session = activeSession.value
      if (!session) return
      if (planLinkSwitching.get(session.tabId) === chatMode) {
        planLinkSwitching.delete(session.tabId)
        return
      }
      planLinkPrevMode.delete(session.tabId)
    },
  )

  async function restorePlanMode(session: OmpSession, silent = false): Promise<void> {
    const restore = planLinkPrevMode.get(session.tabId)
    if (!restore || session.chatMode === restore) return
    planLinkSwitching.set(session.tabId, restore)
    session.chatMode = restore
    const applied = await session.switchApprovalTier(CHAT_MODE_APPROVAL_TIER[restore])
    if (applied && !silent) {
      toast(t('omp.planAutoExit', { mode: t(CHAT_MODE_META[restore].labelKey) }), { type: 'success' })
    }
  }

  async function runPlanConfirm(): Promise<void> {
    const session = activeSession.value
    if (!session || session.remoteHostId) return
    const status = session.state.status
    if (!status || status.streaming || status.awaitingResponse || status.retrying || status.retryStartedAt > 0 || status.exited || sessionCommandPending.value) return
    if (status.exitCode !== null) return
    if (findPendingPlanId(session.state.messages) === null) return
    sessionCommandPending.value = true
    try {
      await restorePlanMode(session)
      planLinkPrevMode.delete(session.tabId)
      planLinkSwitching.delete(session.tabId)
      const confirmText = extras.buildMessage(t('omp.planRun'), session, {
        attachments: [],
        forceModeDirective: true,
      })
      const modeCommit = extras.takeModeDirectiveCommit()
      await session.prompt(confirmText, 'followUp')
      modeCommit?.()
    } catch (error) {
      toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
    } finally {
      sessionCommandPending.value = false
    }
  }

  function onPlanNotesChange(planId: string, draft: PlanAnnotationDraft | null): void {
    writePlanNotes(sessionUi.value.planNotes, planId, draft)
  }

  async function runPlanAnnotate(planId: string): Promise<void> {
    const session = activeSession.value
    if (!session || session.remoteHostId) return
    const status = session.state.status
    if (!status || status.streaming || status.awaitingResponse || status.retrying || status.retryStartedAt > 0 || status.exited || sessionCommandPending.value) return
    if (status.exitCode !== null) return
    const draft = sessionUi.value.planNotes[planId]
    if (!draft) return
    const feedback = buildPlanFeedback({
      notes: Object.values(draft.blocks),
      global: draft.global,
      t,
    })
    if (!feedback) return
    sessionCommandPending.value = true
    try {
      await session.prompt(feedback, 'followUp')
      writePlanNotes(sessionUi.value.planNotes, planId, null)
      toast(t('omp.planAnnotateSent'), { type: 'success' })
    } catch (error) {
      toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
    } finally {
      sessionCommandPending.value = false
    }
  }

  async function approvePlanByTyping(text: string): Promise<boolean> {
    const session = activeSession.value
    if (!session || session.isDisposed || session.remoteHostId) return false
    const status = session.state.status
    if (status.exitCode !== null) return false
    if (status.streaming || status.awaitingResponse || status.retrying || status.retryStartedAt > 0) return false
    if (findPendingPlanId(session.state.messages) === null) return false
    if (!isPlanApprovalText(text)) return false
    if (sessionCommandPending.value) return false
    sessionCommandPending.value = true
    try {
      await restorePlanMode(session, true)
      planLinkPrevMode.delete(session.tabId)
      planLinkSwitching.delete(session.tabId)
    } finally {
      sessionCommandPending.value = false
    }
    return true
  }

  return {
    runPlanConfirm,
    onPlanNotesChange,
    runPlanAnnotate,
    approvePlanByTyping,
  }
}

import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'

/**
 * 自动切换规则与执行日志（参考 zcode-assistant 自动切换思路，适配 omp）。
 *
 * 注意两组类型不要混用：
 * - `AutoSwitchTrigger` 是**触发方式**（含 `manual` 手动执行，仅出现在日志里）；
 * - `AutoSwitchRuleKind` 是**规则种类**（用户在编辑器里选的三种自动触发），
 *   `manual` 不是规则种类——它只是「同一个规则被手动点了执行」。
 */
export type AutoSwitchTrigger = 'quotaDrain' | 'schedule' | 'appStart' | 'manual'

export type AutoSwitchRuleKind = Exclude<AutoSwitchTrigger, 'manual'>

export interface AutoSwitchRule {
  id: string
  name: string
  kind: AutoSwitchRuleKind
  enabled: boolean
  /** schedule 专用：HH:mm（本地时间） */
  time: string
  /** schedule 专用：1-7（周一至周日，7=周日） */
  weekdays: number[]
  /** 源模型选择器（provider/id）；空 = 任意模型 */
  fromSelector: string
  /** 目标模型选择器（provider/id） */
  toSelector: string
  /** 同时设为默认模型（新会话生效） */
  switchPrimary: boolean
}

export interface AutoSwitchLogEntry {
  at: number
  rule: string
  trigger: AutoSwitchTrigger
  from: string
  to: string
  /** 实际切换的会话数（运行中即时切 + 未运行的登记待切换） */
  sessions: number
}

const LOG_LIMIT = 50
const PERSISTED_KEYS = ['rules', 'logs', 'lastFired', 'pendingModels'] as const

export const useOmpAutoswitchStore = defineStore('omp-autoswitch', {
  state: () => ({
    rules: [] as AutoSwitchRule[],
    logs: [] as AutoSwitchLogEntry[],
    /** schedule 规则去重：ruleId → 最近触发日期（本地 YYYY-MM-DD） */
    lastFired: {} as Record<string, string>,
    /**
     * 未运行会话的待切换模型：sessionId → `provider/id`。
     *
     * 没有 omp 进程时 `set_model` 发不出去（RPC 需要活着的对端），所以这类会话
     * 只能先登记，等用户真正打开该会话时由 `sessionSpawnModelArgs` 注入
     * `--model` 生效。key 是会话 id（与 resume 用的 id 同源）。
     */
    pendingModels: {} as Record<string, string>,
  }),
  actions: {
    upsertRule(rule: AutoSwitchRule) {
      const index = this.rules.findIndex((item) => item.id === rule.id)
      if (index >= 0) this.rules.splice(index, 1, rule)
      else this.rules.push(rule)
    },
    removeRule(id: string) {
      this.rules = this.rules.filter((rule) => rule.id !== id)
      delete this.lastFired[id]
    },
    setRuleEnabled(id: string, enabled: boolean) {
      const rule = this.rules.find((item) => item.id === id)
      if (rule) rule.enabled = enabled
    },
    pushLog(entry: AutoSwitchLogEntry) {
      this.logs.unshift(entry)
      if (this.logs.length > LOG_LIMIT) this.logs.length = LOG_LIMIT
    },
    clearLogs() {
      this.logs = []
    },
    /** 登记一个未运行会话的待切换模型（take 即删：读取即代表要消费掉） */
    takePendingModel(sessionId: string): string {
      const selector = this.pendingModels[sessionId] || ''
      if (selector) delete this.pendingModels[sessionId]
      return selector
    },
    /** 只读查询（不消费）：会话已在运行时不该再被注入模型 */
    peekPendingModel(sessionId: string): string {
      return this.pendingModels[sessionId] || ''
    },
    setPendingModels(next: Record<string, string>) {
      this.pendingModels = { ...next }
    },
  },
  persist: {
    ...piniaPersistConfig('omp-autoswitch'),
    pick: [...PERSISTED_KEYS],
  },
})

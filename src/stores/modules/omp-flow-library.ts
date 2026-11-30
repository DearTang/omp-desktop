/**
 * 流程库：可复用任务的编目层。
 *
 * 原生文件是真相：技能（~/.omp/agent/skills/<名>/SKILL.md）、命令
 * （<scope>/commands/<名>.md）、工作流、定时任务都由各自机制持有；
 * 这里只存「用户视角」的元数据（标签、使用次数、忽略的候选）。
 * 目录被删/改名时条目标 missing，不自动消失，保留用户整理过的标签。
 *
 * 运行不在这里实现：面板构造请求，工作台消费后走现有新会话链路。
 */
import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'
import { listCapabilities, listSavedWorkflows, listSessionPrompts, listWorkflowScriptRuns } from '@/api/omp/commands'
import { buildPromptSuggestions, buildWorkflowSuggestions } from '@/services/omp/flow-suggestions'
import { useOmpSchedulesStore } from './omp-schedules'

export type FlowKind = 'skill' | 'command' | 'workflow' | 'schedule'

/** 一条流程库条目（技能/命令来自文件扫描，工作流/定时来自各自 store） */
export interface FlowEntry {
  /** 稳定键：kind + 作用域 + 名称；原生改名后会变成新条目，旧条目转 missing */
  id: string
  kind: FlowKind
  /** 原生引用名：技能名 / 命令名 / 工作流 id / 定时任务 id */
  name: string
  /** 展示名（默认取原生名称） */
  title: string
  description: string
  scope: 'user' | 'project'
  /** project 作用域的项目路径；user 为空串 */
  cwd: string
  tags: string[]
  /** 技能：仅手动调用（frontmatter hide） */
  hidden: boolean
  uses: number
  lastUsedAt: number
  createdAt: number
  updatedAt: number
  source: 'manual' | 'adopted' | 'suggested'
  /** 原生文件/定义路径（详情展示） */
  path: string
  /** 原生资源已不存在 */
  missing: boolean
  /** 原生资源被 omp 禁用 */
  disabled: boolean
}

/** 待确认候选 */
export interface FlowSuggestionItem {
  id: string
  kind: 'prompt' | 'workflow'
  title: string
  detail: string
  count: number
  fingerprint: string
  sample: string
  /** 工作流候选的定义名 */
  name?: string
  lastAt: number
}

/** 运行请求：面板写入，工作台消费。不持久化，避免重启后误发。 */
export interface FlowRunRequest {
  entryId: string
  /** 首条消息文本（/skill:<名> 或 /<命令名>） */
  text: string
  cwd: string
  /** send = 建会话立即发送；prefill = 只回填输入框 */
  mode: 'send' | 'prefill'
}

function entryId(kind: FlowKind, scope: 'user' | 'project', cwd: string, name: string): string {
  return `${kind}:${scope === 'project' ? cwd : 'user'}:${name}`
}

interface FlowLibraryState {
  entries: FlowEntry[]
  /** 用户从库中移出的原生条目（避免下次扫描又自动加回来） */
  dismissed: string[]
  /** 已忽略的沉淀候选指纹 */
  ignoredSuggestions: string[]
  suggestions: FlowSuggestionItem[]
  lastScanAt: number
  runRequest: FlowRunRequest | null
}

export const useOmpFlowLibraryStore = defineStore('ompdesktop-flow-library', {
  state: (): FlowLibraryState => ({
    entries: [],
    dismissed: [],
    ignoredSuggestions: [],
    suggestions: [],
    lastScanAt: 0,
    runRequest: null,
  }),

  getters: {
    /** 待确认候选数（侧栏入口的提醒徽标） */
    pendingCount(state): number {
      return state.suggestions.length
    },
  },

  actions: {
    /** 用原生清单刷新条目：保留用户元数据，更新描述/状态/时间 */
    async refreshCatalog(cwd: string): Promise<void> {
      const normalizedCwd = cwd.trim()
      const incoming = new Map<string, FlowEntry>()
      const now = Date.now()

      const add = (entry: Omit<FlowEntry, 'uses' | 'lastUsedAt' | 'createdAt' | 'tags' | 'title'> & {
        title?: string
      }): void => {
        if (this.dismissed.includes(entry.id)) return
        const existing = this.entries.find((item) => item.id === entry.id)
        incoming.set(entry.id, {
          ...entry,
          title: existing?.title || entry.title || entry.name,
          tags: existing?.tags ?? [],
          uses: existing?.uses ?? 0,
          lastUsedAt: existing?.lastUsedAt ?? 0,
          createdAt: existing?.createdAt ?? now,
          updatedAt: entry.updatedAt || existing?.updatedAt || now,
        })
      }

      const snapshot = await listCapabilities(normalizedCwd || undefined)
      for (const skill of snapshot.skills) {
        if (skill.source !== 'user' && skill.source !== 'project') continue
        const scope = skill.source === 'project' ? 'project' : 'user'
        add({
          id: entryId('skill', scope, normalizedCwd, skill.name),
          kind: 'skill',
          name: skill.name,
          description: skill.description,
          scope,
          cwd: scope === 'project' ? normalizedCwd : '',
          hidden: !!skill.hidden,
          source: 'adopted',
          path: skill.dir,
          missing: false,
          disabled: skill.disabled,
          updatedAt: skill.mtimeMs || 0,
        })
      }
      for (const command of snapshot.commands) {
        if (command.source !== 'user' && command.source !== 'project') continue
        const scope = command.source === 'project' ? 'project' : 'user'
        add({
          id: entryId('command', scope, normalizedCwd, command.name),
          kind: 'command',
          name: command.name,
          description: command.description,
          scope,
          cwd: scope === 'project' ? normalizedCwd : '',
          hidden: false,
          source: 'adopted',
          path: command.path,
          missing: false,
          disabled: command.disabled,
          updatedAt: command.mtimeMs || 0,
        })
      }

      // 工作流：按当前工作区列出（定义文件在 .pi/workflows 下）
      if (normalizedCwd) {
        try {
          const workflows = await listSavedWorkflows(normalizedCwd)
          for (const workflow of workflows) {
            add({
              id: entryId('workflow', 'project', normalizedCwd, workflow.id),
              kind: 'workflow',
              name: workflow.id,
              title: workflow.name,
              description: workflow.description || '',
              scope: 'project',
              cwd: normalizedCwd,
              hidden: false,
              source: 'adopted',
              path: workflow.path,
              missing: false,
              disabled: false,
              updatedAt: 0,
            })
          }
        } catch {
          // 插件未装：工作流条目整段缺席，不影响技能与命令
        }
      }

      // 定时任务：全局 store，按任务自身 cwd 归属
      const schedules = useOmpSchedulesStore()
      for (const task of schedules.tasks) {
        add({
          id: entryId('schedule', 'user', '', task.id),
          kind: 'schedule',
          name: task.id,
          title: task.name,
          description: task.prompt.slice(0, 120),
          scope: 'user',
          cwd: task.cwd,
          hidden: false,
          source: 'adopted',
          path: '',
          missing: false,
          disabled: !task.enabled,
          updatedAt: task.createdAt,
        })
      }

      // 已有但本次没扫到的条目：只标记本次扫描范围内的（全局条目 + 当前项目），
      // 其他项目的项目级条目保持原状——切项目不该把别处的能力标成「已删除」。
      for (const entry of this.entries) {
        if (incoming.has(entry.id)) continue
        const inScanScope = entry.scope === 'user' || entry.cwd === normalizedCwd
        if (!inScanScope) continue
        entry.missing = true
      }
      // 本次扫到的条目：覆盖原生字段，保留本地元数据
      for (const [id, entry] of incoming) {
        const index = this.entries.findIndex((item) => item.id === id)
        if (index >= 0) this.entries.splice(index, 1, entry)
        else this.entries.push(entry)
      }
    },

    /** 标记使用一次（点击运行） */
    touch(id: string): void {
      const entry = this.entries.find((item) => item.id === id)
      if (!entry) return
      entry.uses += 1
      entry.lastUsedAt = Date.now()
    },

    /** 从流程库移出：记入 dismissed，下一次扫描不再自动加回 */
    dismiss(id: string): void {
      if (!this.dismissed.includes(id)) this.dismissed.push(id)
      this.entries = this.entries.filter((entry) => entry.id !== id)
    },

    /** 新建/编辑后写回本地元数据（技能正文已由 saveSkill 落盘） */
    rememberMeta(entry: FlowEntry): void {
      const index = this.entries.findIndex((item) => item.id === entry.id)
      if (index >= 0) this.entries.splice(index, 1, { ...this.entries[index], ...entry })
      else if (!this.dismissed.includes(entry.id)) this.entries.push(entry)
    },

    /** 计算沉淀候选（只读，不写盘） */
    async refreshSuggestions(): Promise<void> {
      const [prompts, runs] = await Promise.all([
        listSessionPrompts().catch(() => []),
        listWorkflowScriptRuns().catch(() => []),
      ])
      const ignored = new Set(this.ignoredSuggestions)
      const promptItems: FlowSuggestionItem[] = buildPromptSuggestions(prompts)
        .filter((item) => !ignored.has(item.fingerprint))
        .map((item) => ({
          id: item.fingerprint,
          kind: 'prompt',
          title: item.sample.slice(0, 40) || item.fingerprint,
          detail: `重复 ${item.count} 次 · ${item.days} 天 · ${item.sessions} 个会话`,
          count: item.count,
          fingerprint: item.fingerprint,
          sample: item.sample,
          lastAt: item.lastAt,
        }))
      const workflowItems: FlowSuggestionItem[] = buildWorkflowSuggestions(
        runs.map((run) => ({ workflowName: run.workflowName, updatedAt: run.updatedAt })),
      )
        .filter((item) => !ignored.has(item.fingerprint))
        .map((item) => ({
          id: item.fingerprint,
          kind: 'workflow',
          title: item.name,
          detail: `已手动运行 ${item.count} 次`,
          count: item.count,
          fingerprint: item.fingerprint,
          sample: '',
          name: item.name,
          lastAt: item.lastAt,
        }))
      this.suggestions = [...promptItems, ...workflowItems]
      this.lastScanAt = Date.now()
    },

    ignoreSuggestion(fingerprint: string): void {
      if (!this.ignoredSuggestions.includes(fingerprint)) this.ignoredSuggestions.push(fingerprint)
      this.suggestions = this.suggestions.filter((item) => item.fingerprint !== fingerprint)
    },

    requestRun(request: FlowRunRequest): void {
      this.runRequest = request
    },

    /** 工作台消费一次即清空：路由刷新不会重复发送 */
    consumeRun(): FlowRunRequest | null {
      const request = this.runRequest
      this.runRequest = null
      return request
    },
  },

  persist: {
    ...piniaPersistConfig('ompdesktop-flow-library'),
    pick: ['entries', 'dismissed', 'ignoredSuggestions', 'lastScanAt'],
  },
})

/**
 * 提示词管理（localStorage 持久化）。
 *
 * - 提示词分三个作用域：global（全局，任何项目都显示）、按业务类型（内置
 *   dev/design/daily 或用户自建）、按项目（`project:` + cwd，只在该项目的
 *   会话 / 欢迎态输入区展示）；
 * - 业务类型可管理（增删 + 改显示名），默认内置 dev/design/daily 三类：
 *   **编码（businessTypes 里的字符串）是稳定标识**，项目引用、排序登记都按它来，
 *   界面只展示名称（businessTypeNames 覆盖 → 内置 i18n 词条 → 编码兜底），编码不可改；
 * - **内置提示词同样可编辑**（builtinEdits 覆盖默认文案）+ 可启停；自定义可增删改；
 * - 会话内展示顺序由 sessionOrder 统一决定（跨内置/自定义的 id 序列，
 *   在设置页「修改排序」里拖拽维护）；新建任务界面与会话输入区同一套解析
 *   （项目级 + 全局 + 当前业务类型——欢迎页属于某个项目，那套词条同样该能点到）。
 * 解析出口 resolvedPrompts(type, cwd)：项目自定义 → 内置（启停/覆盖/排序）→ 全局自定义 → 类型自定义。
 */
import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'
import { COMMON_QUICK_PROMPT, MANUAL_QA_QUICK_PROMPT, QUICK_PROMPTS } from '@/config/ompPrompts'

export type PromptScope = 'global' | string

/**
 * 项目级作用域的键前缀。项目级提示词按 cwd 存（byProject），只在该项目的输入区展示。
 * 带前缀而不是裸路径：作用域字符串与业务类型编码共用一个空间（设置页下拉同列、
 * 排序登记同一个 sessionOrder），裸路径会与类型编码混淆（两者都是任意字符串）。
 */
export const PROJECT_SCOPE_PREFIX = 'project:'

/** 项目路径 → 项目级作用域键 */
export function projectScopeOf(path: string): string {
  return `${PROJECT_SCOPE_PREFIX}${path}`
}

/** 作用域键 → 项目路径；非项目级作用域返回 null */
export function projectPathOfScope(scope: string): string | null {
  return scope.startsWith(PROJECT_SCOPE_PREFIX) ? scope.slice(PROJECT_SCOPE_PREFIX.length) : null
}

export interface PromptEntry {
  id: string
  icon: string
  label: string
  prompt: string
  enabled: boolean
}

/** 内置提示词的编辑覆盖 */
export interface BuiltinEdit {
  label: string
  prompt: string
}

/** 解析后的提示词条目（内置与自定义统一形态，key 兼容旧字段） */
export interface ResolvedPrompt {
  /** 统一 id：内置 = 其 key，自定义 = 条目 id */
  id: string
  key?: string
  icon: string
  label: string
  prompt: string
  enabled: boolean
  /** 来源：builtin（内置，类型见 scope）/ global（自定义全局）/ type（自定义按类型）/ project（自定义按项目） */
  source: 'builtin' | 'global' | 'type' | 'project'
  /** 所属作用域（内置 common 为 global；自定义项目级为 project:<cwd>） */
  scope: PromptScope
}

/** 默认业务类型（内置三类；可在设置页增删改） */
export const DEFAULT_BUSINESS_TYPES = ['dev', 'design', 'daily']

/** 解析与排序面板共用的 store 只读视图 */
export interface PromptStateLike {
  global: PromptEntry[]
  byType: Record<string, PromptEntry[]>
  byProject: Record<string, PromptEntry[]>
  disabledBuiltin: string[]
  builtinOrder: string[]
  builtinEdits: Record<string, BuiltinEdit>
  sessionOrder: string[]
}

interface PromptsState {
  /** 全局自定义提示词 */
  global: PromptEntry[]
  /** 按业务类型的自定义提示词 */
  byType: Record<string, PromptEntry[]>
  /** 按项目的自定义提示词（键 = project:<cwd>，只在该项目输入区展示） */
  byProject: Record<string, PromptEntry[]>
  /** 停用的内置提示词 key */
  disabledBuiltin: string[]
  /** 内置提示词显示顺序（未列出的按默认顺序排在其后） */
  builtinOrder: string[]
  /** 内置提示词编辑覆盖（key → 文案） */
  builtinEdits: Record<string, BuiltinEdit>
  /** 业务类型（可管理；数组元素是稳定**编码**，界面展示的是名称） */
  businessTypes: string[]
  /** 业务类型编码 → 自定义显示名（留空则回退到内置 i18n 词条 / 编码本身） */
  businessTypeNames: Record<string, string>
  /** 会话内展示顺序（内置 key + 自定义 id 的统一序列） */
  sessionOrder: string[]
}

function newId(): string {
  return `p-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

/** 自建业务类型的编码：自动生成且此后不可改（名称改了、编码不变，项目引用才不会失效） */
function nextTypeCode(existing: string[]): string {
  let index = 1
  while (existing.includes(`type-${index}`)) index += 1
  return `type-${index}`
}

type BuiltinItem = { key: string; icon: string; label: string; prompt: string; requiresProjectFiles?: string[] }

const toBuiltinItem = (def: { key: string; icon: string; label: { zh: string }; prompt: { zh: string }; requiresProjectFiles?: string[] }): BuiltinItem => ({
  key: def.key,
  icon: def.icon,
  label: def.label.zh,
  prompt: def.prompt.zh,
  requiresProjectFiles: def.requiresProjectFiles,
})

/** 某作用域的内置提示词（global = 通用助手；内置三类 = 各自清单；用户自建类型无内置） */
function builtinsOf(scope: PromptScope): BuiltinItem[] {
  if (scope === 'global') return [COMMON_QUICK_PROMPT, MANUAL_QA_QUICK_PROMPT].map(toBuiltinItem)
  if (scope === 'dev' || scope === 'design' || scope === 'daily') return (QUICK_PROMPTS[scope] ?? []).map(toBuiltinItem)
  return []
}

/** 应用内置文案覆盖 */
function applyBuiltinEdit(
  store: { builtinEdits: Record<string, BuiltinEdit> },
  item: { key: string; icon: string; label: string; prompt: string },
): { key: string; icon: string; label: string; prompt: string } {
  const edit = store.builtinEdits[item.key]
  if (!edit) return item
  return {
    ...item,
    label: edit.label.trim() || item.label,
    prompt: edit.prompt.trim() || item.prompt,
  }
}

/**
 * 作用域下的自定义条目列表：业务类型走 byType，项目级走 byProject。
 * `create` 为 true 时顺带把空键建成空数组——就地编辑要的是「键已存在」的
 * 响应式数组，`?? []` 拿到的临时数组写进去随即便丢弃（这个坑曾让
 * 「给尚未初始化的业务类型改提示词」被静默吞掉）。
 */
function customListOf(
  store: { byType: Record<string, PromptEntry[]>; byProject: Record<string, PromptEntry[]> },
  scope: PromptScope,
  create = false,
): PromptEntry[] {
  const map = projectPathOfScope(scope) === null ? store.byType : store.byProject
  return create ? (map[scope] ??= []) : (map[scope] ?? [])
}

export const useOmpPromptsStore = defineStore('ompdesktop-prompts', {
  state: (): PromptsState => ({
    global: [],
    byType: {},
    byProject: {},
    disabledBuiltin: [],
    builtinOrder: [],
    builtinEdits: {},
    businessTypes: [...DEFAULT_BUSINESS_TYPES],
    businessTypeNames: {},
    sessionOrder: [],
  }),
  actions: {
    addEntry(scope: PromptScope, entry: Omit<PromptEntry, 'id' | 'enabled'>): void {
      const item: PromptEntry = { ...entry, id: newId(), enabled: true }
      if (scope === 'global') this.global.push(item)
      else customListOf(this, scope, true).push(item)
    },
    updateEntry(scope: PromptScope, id: string, patch: Partial<Omit<PromptEntry, 'id'>>): void {
      // 必须 `??=` 建键：原来的 `?? []` 拿到的是临时数组，写进去随即便丢弃，
      // 而 addEntry/removeEntry 都会建键，于是「给尚未初始化的业务类型改提示词」被静默吞掉
      const list = scope === 'global' ? this.global : customListOf(this, scope, true)
      const index = list.findIndex((item) => item.id === id)
      if (index >= 0) list[index] = { ...list[index], ...patch }
    },
    removeEntry(scope: PromptScope, id: string): void {
      if (scope === 'global') this.global = this.global.filter((entry) => entry.id !== id)
      else {
        const map = projectPathOfScope(scope) === null ? this.byType : this.byProject
        map[scope] = customListOf(this, scope).filter((entry) => entry.id !== id)
      }
      this.sessionOrder = this.sessionOrder.filter((entry) => entry !== id)
    },
    /** 内置提示词停用/恢复 */
    toggleBuiltin(key: string, enabled: boolean): void {
      this.disabledBuiltin = enabled
        ? this.disabledBuiltin.filter((item) => item !== key)
        : [...this.disabledBuiltin, key]
    },
    /** 内置提示词编辑（覆盖默认文案） */
    updateBuiltin(key: string, patch: Partial<BuiltinEdit>): void {
      const current = this.builtinEdits[key] ?? { label: '', prompt: '' }
      this.builtinEdits[key] = { ...current, ...patch }
    },
    /* ---------- 业务类型管理 ---------- */

    /** 新增业务类型：用户给的是**名称**，编码自动生成（重名校验在界面层做，那里才知道内置类型的展示名） */
    addBusinessType(name: string): string | null {
      const label = name.trim()
      if (!label) return 'empty'
      const code = nextTypeCode(this.businessTypes)
      this.businessTypes.push(code)
      this.businessTypeNames = { ...this.businessTypeNames, [code]: label }
      return null
    },
    /** 修改业务类型的显示名（只动名称，编码保持不变；清空则回退到默认名称） */
    setBusinessTypeName(code: string, name: string): void {
      if (!this.businessTypes.includes(code)) return
      const label = name.trim()
      const names = { ...this.businessTypeNames }
      if (label) names[code] = label
      else delete names[code]
      this.businessTypeNames = names
    },
    /** 删除业务类型：类型下的自定义提示词一并删除（项目引用保留旧值，待启动时重选） */
    removeBusinessType(type: string): void {
      this.businessTypes = this.businessTypes.filter((item) => item !== type)
      // 该类型自定义条目的排序登记也要清掉（自定义 id 不带类型前缀，需按条目取）
      const removedIds = new Set((this.byType[type] ?? []).map((entry) => entry.id))
      delete this.byType[type]
      // 显示名覆盖一并清掉（内置三类回落到 i18n 词条，自建类型回落到编码）
      const names = { ...this.businessTypeNames }
      delete names[type]
      this.businessTypeNames = names
      // 清掉该类型内置提示词的启停 / 排序登记（key 前缀即类型名）
      this.disabledBuiltin = this.disabledBuiltin.filter((key) => !key.startsWith(`${type}-`))
      this.builtinOrder = this.builtinOrder.filter((key) => !key.startsWith(`${type}-`))
      this.sessionOrder = this.sessionOrder.filter(
        (id) => !removedIds.has(id) && !id.startsWith(`${type}-`),
      )
    },
    /** 会话内展示顺序（拖拽排序结果；未列出的条目按默认顺序跟在后面） */
    setSessionOrder(ids: string[]): void {
      this.sessionOrder = [...ids]
    },
  },
  persist: piniaPersistConfig('ompdesktop-prompts'),
})

/** 作用域内的自定义提示词（管理界面用） */
export function customEntriesOf(
  store: { global: PromptEntry[]; byType: Record<string, PromptEntry[]>; byProject: Record<string, PromptEntry[]> },
  scope: PromptScope,
): PromptEntry[] {
  if (scope === 'global') return store.global
  return projectPathOfScope(scope) !== null ? (store.byProject[scope] ?? []) : (store.byType[scope] ?? [])
}

/** 作用域内置提示词的显示顺序（已按排序规则展开 + 应用文案覆盖） */
export function orderedBuiltinsOf(
  store: { disabledBuiltin: string[]; builtinOrder: string[]; builtinEdits: Record<string, BuiltinEdit> },
  scope: PromptScope,
  /**
   * 当前工作区里「文件门槛已满足」的内置 key。给了就过滤掉 requiresProjectFiles
   * 未满足的项；不给（设置页、排序面板）保留全部，否则那些条目无处可编辑。
   */
  satisfied?: ReadonlySet<string>,
): Array<{ key: string; icon: string; label: string; prompt: string; enabled: boolean }> {
  const builtins = satisfied
    ? builtinsOf(scope).filter((item) => !item.requiresProjectFiles?.length || satisfied.has(item.key))
    : builtinsOf(scope)
  const order = store.builtinOrder
  const sorted = [
    ...builtins.filter((item) => order.includes(item.key)).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)),
    ...builtins.filter((item) => !order.includes(item.key)),
  ]
  return sorted.map((item) => {
    const edited = applyBuiltinEdit(store, item)
    return { ...edited, enabled: !store.disabledBuiltin.includes(item.key) }
  })
}

/** 按 sessionOrder 稳定排序（未登记的条目保持原相对顺序排在已登记之后） */
function sortBySessionOrder<T extends { id: string }>(items: T[], sessionOrder: string[]): T[] {
  if (sessionOrder.length === 0) return items
  const orderIndex = new Map(sessionOrder.map((id, index) => [id, index] as const))
  const tagged = items.map((item, index) => ({ item, index, order: orderIndex.get(item.id) ?? Number.MAX_SAFE_INTEGER }))
  tagged.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.index - b.index))
  return tagged.map((entry) => entry.item)
}

/**
 * 可展示的提示词条目：必须填了正文且处于启用状态。
 * 「新增提示词」会先落一条空白条目（名称与正文都空），若直接渲染到输入区，
 * 就是一个只有图标、点了什么都不发生的死 chip（用户会以为是按钮坏了）；
 * 这里按正文过滤，等用户在设置页填好内容再出现。
 */
function isShowable(item: { prompt: string }): boolean {
  return item.prompt.trim().length > 0
}

/**
 * 某作用域下参与会话提示词的全部条目（不按启停/空正文过滤）。
 *
 * **默认顺序**（用户没有手动拖过 sessionOrder 时）：项目自定义 → 全局内置 →
 * 类型内置 → 全局自定义 → 类型自定义。项目级排最前是刻意的：它是用户为
 * **这一个项目**专门写的话术，比通用助手和类型默认更贴近当前工作；
 * 输入区 chip 一排下来第一个就是它，不用在十几个通用项里翻。
 * 解析结果与排序面板都基于它，避免两处各写一遍导致「列表少一批条目」。
 */
function entriesOf(store: PromptStateLike, type: string, cwd?: string, satisfied?: ReadonlySet<string>): ResolvedPrompt[] {
  const toBuiltin = (scope: PromptScope): ResolvedPrompt[] =>
    orderedBuiltinsOf(store, scope, satisfied).map((item) => ({
      id: item.key,
      key: item.key,
      icon: item.icon,
      label: item.label,
      prompt: item.prompt,
      enabled: item.enabled,
      source: 'builtin' as const,
      scope,
    }))
  const toCustom = (list: PromptEntry[], scope: PromptScope, source: 'global' | 'type' | 'project'): ResolvedPrompt[] =>
    list.map((item) => ({ ...item, source, scope }))
  const globalBuiltins = toBuiltin('global')
  const globalCustom = toCustom(store.global, 'global', 'global')
  const projectCustom = cwd ? toCustom(store.byProject[projectScopeOf(cwd)] ?? [], projectScopeOf(cwd), 'project') : []
  if (type === 'global') return [...projectCustom, ...globalBuiltins, ...globalCustom]
  return [
    ...projectCustom,
    ...globalBuiltins,
    ...toBuiltin(type),
    ...globalCustom,
    ...toCustom(store.byType[type] ?? [], type, 'type'),
  ]
}

/**
 * 输入条解析（会话态与新建任务态共用）：全局可用部分（全局内置 + 全局自定义）
 * + 当前项目自定义 + 当前业务类型部分（类型内置 + 类型自定义），做成一组后按
 * sessionOrder 排序（启停在此过滤）。cwd 给定时追加该项目的项目级提示词——
 * 欢迎页也属于某个项目，新建任务态同样走这条（两端条目一致，用户不必背两套清单）。
 */
export function resolvedPrompts(
  store: PromptStateLike,
  type: string,
  cwd?: string,
  satisfied?: ReadonlySet<string>,
): ResolvedPrompt[] {
  return sortBySessionOrder(entriesOf(store, type, cwd, satisfied), store.sessionOrder).filter(
    (item) => item.enabled && isShowable(item),
  )
}

/**
 * 排序面板的候选集合：该作用域在输入区的完整集合，按当前展示顺序排好。
 * 与 resolvedPrompts 的区别是**不过滤**停用与空白条目——排序是一次性维护整条序列，
 * 停用的条目也要能在列表里被拖到想要的位置（未出现的条目保存时保留原有相对顺序）。
 */
export function sortCandidatesOf(
  store: PromptStateLike,
  type: string,
  cwd?: string,
  satisfied?: ReadonlySet<string>,
): ResolvedPrompt[] {
  return sortBySessionOrder(entriesOf(store, type, cwd, satisfied), store.sessionOrder)
}

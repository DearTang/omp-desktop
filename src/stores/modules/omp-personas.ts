/**
 * 人格库（localStorage 持久化）：一套可复用的「角色定义」，在**会话启动时**
 * 经 `--append-system-prompt` 静默注入系统提示词。
 *
 * 与提示词管理（`omp-prompts.ts`）的分工：那条路是「快捷指令」——点击后回填输入框，
 * 产生一条普通用户消息，每点一次发一次；人格是「角色覆盖」——整个会话期间持续生效，
 * 不进消息流、不进会话树与历史问题面板。对齐 WorkBuddy 专家模式的机制差异
 * （人设 + 方法论进 system prompt 的 Role Override 位），但走追加而非替换：
 * omp 内置系统提示词里的工具说明与安全约束必须保留（SYSTEM.md 替换式会丢掉它们）。
 *
 * **归属分两条线**（此前只有一条全局线，导致「在 A 会话选的人格到处显示」）：
 * - **按会话**（`personaBySession`）：每个会话各记各的人格。选在会话 A，
 *   B 不受影响；A 的人格也不会串到新建任务页。恢复历史会话时沿用当初那一条。
 * - **新建任务页预选**（`draftId`）：chip 选的那一条，只对下一次启动的会话生效，
 *   消费后清空——每次新建会话都回到「无人格」重新选。
 * - **全局默认**（`activeId`）：人格库面板的「设为当前」写它，定时任务与工作流
 *   也用它（无人值守场景没有会话上下文可挂），不参与手动新建会话。
 *
 * 生效范围与上下文文件一致：**只对新会话生效**。omp 的 system prompt 进程内不可变，
 * RPC 也没有改它的方法，会话内改人格要重开该会话才生效（`session-memories.ts`
 * 文件头第 1 条同款约束）。
 *
 * 存储：应用本地 localStorage，不写进项目目录——人格是这台机器上的使用习惯。
 */
import { ref } from 'vue'
import { getActivePinia } from 'pinia'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { personaAppendPrompt } from '@/config/ompSettings'

const STORAGE_KEY = 'ompdesktop-personas'

/** 一条人格：名称用于识别，正文才是注入内容 */
export interface Persona {
  id: string
  name: string
  body: string
  /** 来源：manual = 手写；market = 从专家市场导入（origin 记原专家，便于溯源） */
  source: 'manual' | 'market'
  /**
   * 导入来源。`expertId` 是**渠道限定键**（`<渠道 id>:<专家 id>`，如
   * `workbuddy:ContentCreator`）：两个渠道有同 id 的专家（同源 manifest），
   * 不带渠道前缀会互相顶掉已导入的条目。手写条目没有这个字段。
   *
   * `team` 只在团队型专家导入时出现：记成员名清单，供人格库的「团队 · N 位成员」
   * 徽标悬停展示（不存正文——成员正文在子智能体里，人格这边只留名）。
   */
  origin?: { expertId: string; profession: string; team?: string[] }
  /**
   * 一句话简介（可选）：人格库卡片上回答「这个角色能做什么」。
   * 市场导入写清单里的本地化 description；手写条目可留空，卡片回落到正文首行。
   * **不参与注入**：注入文本仍只由 name + body 合成。
   */
  summary?: string
  enabled: boolean
  updatedAt: number
}

interface PersistedShape {
  personas: Persona[]
  /** 全局默认人格 id（新建任务页 / 人格库面板 / 定时任务 / 工作流用它） */
  activeId: string
  /** 会话 id → 人格 id（每个会话各记各的） */
  personaBySession: Record<string, string>
}

/** 人格列表（响应式，面板列表与切换条直接读） */
const personas = ref<Persona[]>([])

/** 全局默认人格 id（'' = 无人格）：定时任务与工作流（无人值守）用 */
const activeId = ref('')

/**
 * 新建任务页的预选人格 id（'' = 无人格）：不落盘，被下一次会话启动消费后清空。
 * 每次新建会话都要重新选——不接受「上一次选的人格自动带过来」。
 */
const draftId = ref('')

/** 会话 id → 人格 id（响应式：会话内改人格立即反映到 chip） */
const personaBySession = ref<Record<string, string>>({})

function newId(): string {
  return `p-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

function readPersona(value: unknown): Persona | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Partial<Persona>
  if (typeof item.id !== 'string' || !item.id) return null
  if (typeof item.name !== 'string' || typeof item.body !== 'string') return null
  return {
    id: item.id,
    name: item.name,
    body: item.body,
    source: item.source === 'market' ? 'market' : 'manual',
    origin:
      item.origin && typeof item.origin === 'object' && typeof item.origin.expertId === 'string'
        ? {
            expertId: item.origin.expertId,
            profession: String(item.origin.profession ?? ''),
            // 旧数据没有 team 字段：缺省不当成空团队（那会让徽标显示「0 位成员」）
            team: Array.isArray(item.origin.team) ? item.origin.team.filter((name): name is string => typeof name === 'string') : undefined,
          }
        : undefined,
    ...(typeof item.summary === 'string' && item.summary.trim() ? { summary: item.summary.trim() } : {}),
    enabled: item.enabled !== false,
    updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
  }
}

function loadFromStorage(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const source = parsed as Partial<PersistedShape>
    const list = (Array.isArray(source.personas) ? source.personas : []).map(readPersona).filter((item): item is Persona => item !== null)
    personas.value = list
    // 悬空 id 在这里被清掉：选中项不存在 / 已停用 → 视为未选中。
    // 此前只在模块初始化时校验一次，之后每次 persist 原样写回，悬空值会一直活着
    // （activePersona 恒为 null → 注入文本为空 → 新会话静默不注入人格）。
    activeId.value = typeof source.activeId === 'string' && list.some((item) => item.id === source.activeId && item.enabled) ? source.activeId : ''
    // 会话人格引用同样只保留指向存活条目的 id
    const bySession: Record<string, string> = {}
    for (const [sessionId, personaId] of Object.entries(source.personaBySession ?? {})) {
      if (typeof personaId !== 'string') continue
      if (!list.some((item) => item.id === personaId && item.enabled)) continue
      bySession[sessionId] = personaId
    }
    personaBySession.value = bySession
  } catch {
    // 隐私模式 / 存储被禁：退回内存态
  }
}

function persist(): void {
  try {
    // 落盘前自愈：选中项必须指向一条**存在且启用**的人格。
    // 不自愈的话，内存里一旦出现悬空 id（条目被别处改掉、模块被热替换、
    // 或另一个 webview 用旧快照覆写了整块存储），这份悬空 id 会被原样写回，
    // 而 activePersona() 对它恒为 null → 注入文本为空 → 新会话静默不注入人格，
    // 界面上却看不出任何异常（实测用户新加的人格就是这样失效的）。
    if (activeId.value && !personaById(activeId.value)) activeId.value = ''
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        personas: personas.value,
        activeId: activeId.value,
        personaBySession: personaBySession.value,
      } satisfies PersistedShape),
    )
  } catch {
    // 写入失败（配额 / 隐私模式）不影响会话本身
  }
}

loadFromStorage()

/* ---------- 条目读写 ---------- */

export function listPersonas(): Persona[] {
  return personas.value
}

/** 当前选中的人格（未选中 / 选中项已不存在 / 已停用 → null） */
export function activePersona(): Persona | null {
  return personaById(activeId.value)
}

/** 按 id 取人格（不存在 / 已停用 → null） */
export function personaById(id: string): Persona | null {
  if (!id) return null
  const item = personas.value.find((entry) => entry.id === id)
  if (!item || !item.enabled) return null
  return item
}

/**
 * 该会话的人格（未记录 / 条目已删 / 已停用 → null）。
 *
 * 每个会话各记各的：在 A 会话选的人格不会出现在 B 会话或新建任务页。
 *
 * **不回落全局默认**：会话记录缺失就显示「无人格」——这个会话实际在跑什么，
 * 只有它自己的记录说了算。（全局默认只在会话创建那一刻被取用一次，随后冻结进记录。）
 *
 * 存量会话（本次改造之前建的）在 projects store 里有**名称**快照，没有 id 记录：
 * 按名称回查一次（只读，不在此处写回——渲染期写 store 会引起 computed 重算）。
 */
export function sessionPersona(sessionId: string): Persona | null {
  if (!sessionId) return null
  const bound = personaById(personaBySession.value[sessionId] ?? '')
  if (bound) return bound
  const legacyName = legacySessionPersonaName(sessionId)
  if (!legacyName) return null
  return personas.value.find((item) => item.name === legacyName && item.enabled) ?? null
}

/**
 * 存量会话的人格名快照（projects store 的 sessionPersonas）。
 *
 * pinia 未激活时（纯单测环境）返回空串——那条路径没有存量数据可迁移。
 */
function legacySessionPersonaName(sessionId: string): string {
  try {
    if (!getActivePinia()) return ''
    return useOmpProjectsStore().sessionPersonaOf(sessionId)
  } catch {
    return ''
  }
}

/**
 * 记下某会话的人格（id 为空 = 取消该会话的人格）。
 *
 * 会话 id 是 omp 的会话文件 id；新建会话在 id 就位前先用临时 taskId，
 * id 就位后由调用方迁过来（与 `rekeySessionMemories` 同套路）。
 *
 * 只接受指向存活条目的 id：人格被删/停用后不留悬空引用。
 *
 * 名称快照（projects store 的 sessionPersonas）同点更新：侧栏徽标与会话详情读它。
 * 两处必须同源——chip 显示 Y 而侧栏徽标还是 X，就是「同一件事两处写法」的老毛病。
 */
export function setSessionPersona(sessionId: string, personaId: string): void {
  if (!sessionId) return
  const next = { ...personaBySession.value }
  const persona = personaId ? personaById(personaId) : null
  if (persona) next[sessionId] = persona.id
  else delete next[sessionId]
  personaBySession.value = next
  persist()
  setLegacySessionPersonaName(sessionId, persona?.name ?? '')
}

/** 写名称快照（pinia 未激活时跳过——纯单测环境没有存量数据可迁移） */
function setLegacySessionPersonaName(sessionId: string, name: string): void {
  try {
    if (!getActivePinia()) return
    useOmpProjectsStore().setSessionPersona(sessionId, name)
  } catch {
    // store 不可用时静默：名称快照只是溯源展示，缺了不影响人格注入
  }
}

/**
 * 建会话时解析该会话的人格：**本会话的记录优先**（启动失败的重试靠它）。
 *
 * 只有新会话（`isNewSession`）才取新建任务页的预选，取到即**冻结进记录并清空预选**——
 * 下次新建会话回到「无人格」，要用人格得重新选。恢复历史会话绝不碰预选：
 * 打开一条旧会话不该顺走用户还没发出去的选择。
 *
 * 不回落全局默认：全局默认只服务定时任务与工作流（无人值守），
 * 手动新建的会话继承上一次的选择正是要修的「上一单的人格跟着下一单走」。
 */
export function resolveSessionPersona(sessionId: string, isNewSession: boolean): Persona | null {
  if (!sessionId) return null
  const bound = sessionPersona(sessionId)
  if (bound) return bound
  if (!isNewSession) return null
  const picked = draftPersona()
  draftId.value = ''
  if (picked) setSessionPersona(sessionId, picked.id)
  return picked
}

/**
 * 人格 id 从旧键迁到新键（会话文件 id 就位时调用）。
 *
 * 旧键保留：迁移失败重试要靠它，删除会让「id 迁移失败」路径丢掉人格。
 */
export function rekeySessionPersona(oldId: string, nextId: string): void {
  if (!oldId || !nextId || oldId === nextId) return
  const personaId = personaBySession.value[oldId]
  if (personaId === undefined) return
  const next = { ...personaBySession.value }
  if (next[nextId] === undefined) next[nextId] = personaId
  personaBySession.value = next
  persist()
}

/**
 * 人格被删除或停用时，会话对它已经没有意义（人格没了，「使用中」徽标比空着更误导），
 * 引用一并清掉：id 记录与名称快照同时清，两处不留半个。
 */
function detachPersonaFromSessions(personaId: string): void {
  if (!personaId) return
  const next: Record<string, string> = {}
  const detached: string[] = []
  for (const [sessionId, id] of Object.entries(personaBySession.value)) {
    if (id === personaId) {
      detached.push(sessionId)
      continue
    }
    next[sessionId] = id
  }
  if (!detached.length) return
  personaBySession.value = next
  for (const sessionId of detached) setLegacySessionPersonaName(sessionId, '')
}

export function createPersona(name: string, body: string, origin?: Persona['origin'], summary?: string): Persona | null {
  const trimmedName = name.trim()
  const trimmedBody = body.trim()
  // 名称用于识别、正文用于注入，缺一不可：空正文注入进去等于没人格
  if (!trimmedName || !trimmedBody) return null
  const trimmedSummary = summary?.trim() ?? ''
  const item: Persona = {
    id: newId(),
    name: trimmedName,
    body: trimmedBody,
    // 简介空着就不落字段：卡片回填由 persona-display 决定，存储里不留空串
    ...(trimmedSummary ? { summary: trimmedSummary } : {}),
    source: origin ? 'market' : 'manual',
    origin,
    enabled: true,
    updatedAt: Date.now(),
  }
  personas.value = [...personas.value, item]
  persist()
  return item
}

export function updatePersona(id: string, patch: { name?: string; body?: string; summary?: string }): boolean {
  const index = personas.value.findIndex((item) => item.id === id)
  if (index < 0) return false
  const name = (patch.name ?? personas.value[index].name).trim()
  const body = (patch.body ?? personas.value[index].body).trim()
  if (!name || !body) return false
  const summary = patch.summary === undefined ? personas.value[index].summary : patch.summary.trim()
  const next = [...personas.value]
  next[index] = { ...next[index], name, body, updatedAt: Date.now() }
  // 简介允许清空：清空即删字段，而不是留一个空串（读回时会当没填）
  if (summary) next[index].summary = summary
  else delete next[index].summary
  personas.value = next
  persist()
  return true
}

export function setPersonaEnabled(id: string, enabled: boolean): void {
  const index = personas.value.findIndex((item) => item.id === id)
  if (index < 0) return
  const next = [...personas.value]
  next[index] = { ...next[index], enabled }
  personas.value = next
  // 停用 = 该人格不再可用：全局选中与各会话引用一并清掉，
  // 否则会留下「指向已停用条目」的悬空 id（activePersona 恒为 null，新会话静默不注入）。
  if (!enabled) {
    if (activeId.value === id) activeId.value = ''
    if (draftId.value === id) draftId.value = ''
    detachPersonaFromSessions(id)
  }
  persist()
}

export function removePersona(id: string): void {
  personas.value = personas.value.filter((item) => item.id !== id)
  if (activeId.value === id) activeId.value = ''
  if (draftId.value === id) draftId.value = ''
  // 被删人格的会话引用一并清掉（引用已不存在的人格没有意义）
  detachPersonaFromSessions(id)
  persist()
}

/** 选中某条人格（id 为空 = 取消选中）；停用或不存在的 id 一律视为取消选中 */
export function selectPersona(id: string): void {
  activeId.value = personas.value.some((item) => item.id === id && item.enabled) ? id : ''
  persist()
}

/** 新建任务页当前显示的人格（只看预选，不回落全局默认——每次新建会话都要重新选） */
export function draftPersona(): Persona | null {
  return personaById(draftId.value)
}

/** 选新建任务页的预选人格（id 为空 = 无人格）；停用或不存在的 id 一律视为取消选中 */
export function selectDraftPersona(id: string): void {
  draftId.value = personaById(id) ? id : ''
}

/** 仅供测试：复位模块级单例 */
export function resetPersonasForTest(): void {
  personas.value = []
  activeId.value = ''
  draftId.value = ''
  personaBySession.value = {}
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 无存储环境（纯 node）时忽略
  }
}

/* ---------- 注入文本合成 ---------- */

/**
 * 某条人格的注入文本：覆盖头 + 正文压成单行。无人格返回空串
 * （`rpc-client.start` 的 `?.trim() || undefined` 会自动省掉该 flag）。
 *
 * 单行是硬约束：注入文本经 Windows `cmd /C` 转发，`validate_arg` 拒绝含
 * `\r` / `\n` 的参数（同 session-memories 的 flatten 理由）。
 */
export function composePersonaPromptFor(persona: Persona | null, language: unknown): string {
  if (!persona) return ''
  return `${personaAppendPrompt(language)} ${persona.body.replace(/\s+/g, ' ').trim()}`
}

/**
 * 全局默认人格的注入文本：定时任务与工作流用它（无人值守场景没有会话上下文）。
 * 工作台新会话走 `composePersonaPromptFor(persona, …)`。
 */
export function composePersonaPrompt(language: unknown): string {
  return composePersonaPromptFor(activePersona(), language)
}

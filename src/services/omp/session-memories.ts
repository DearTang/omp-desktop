/**
 * 会话记忆与路径护栏：按项目维护条目，按会话决定挂载哪几条。
 *
 * 背景：同一项目里并行开发多个功能时，多个会话对「能改哪些目录」的要求各不相同
 * （3 个会话做功能 a、2 个做功能 b）。而 omp 的上下文文件只有 user / project 两级
 * 作用域、按 cwd 解析——同一工作区开几个会话，它们读到的是同一份 AGENTS.md，
 * 「只许改 a 目录」和「只许改 b 目录」写在同一处必然互相打架。
 *
 * 这里换一条通道：条目正文在**会话启动时**经 `--append-system-prompt` 静默注入。
 * 每个会话一个独立进程，参数只作用于该进程，所以隔离天然成立；注入内容不是
 * 一条用户消息，因此不会出现在消息流、会话树与历史问题面板里。
 *
 * 两类条目：
 * - **会话记忆** `{ name, body }`：自由文本，纯指引，模型听不听得进看它自己。
 * - **路径护栏** `{ name, allow[] }`：结构化的可写路径，同时进提示词（让模型事先
 *   知道边界）与 omp 进程（真的拦）。拦不住 bash —— 见 `ompdesktop_path_guard.js`。
 *
 * 已知边界（三条硬约束，实现时不要绕开）：
 * 1. **注入与护栏都是 spawn-only**。omp 的 system prompt 进程内不可变，RPC 也没有
 *    改它的方法，所以条目/护栏变更只能「重开会话」生效。
 * 2. **新会话启动时还没有稳定 id**。会话 id 由 omp 在 spawn 过程中铸造，`createSession`
 *    那一刻新会话只有 `new-<ts>` 临时 id。恢复历史会话时 `taskId === sessionId`，
 *    天然正确；新会话则要靠 `rekeySessionMemories` 在 id 就位后迁移。
 * 3. **注入文本必须单行**。Windows 侧 `validate_arg` 拒绝含 `\r` / `\n` 的参数，
 *    且文本经 `cmd /C` 转发（`session_process.rs` / `omp_bin.rs`）。合成时统一压平。
 *
 * 存储形状是 v2（记忆 + 护栏分开两段）。本功能尚未发布、无真实用户数据，因此不保留
 * v1 兼容分支：读到 v1 形状直接丢弃。
 *
 * 存储：应用本地 localStorage，**不写入项目目录**——条目是这台机器上的使用习惯，
 * 不随仓库分发。
 */
import { ref } from 'vue'

const STORAGE_KEY = 'ompdesktop-session-memories'

/** 一条会话记忆：名称用于识别与勾选，正文才是注入内容 */
export interface SessionMemory {
  id: string
  name: string
  body: string
  updatedAt: number
}

/** 一条路径护栏：可写的路径模式（相对工作区根，支持 `**` 与裸目录名） */
export interface PathGuardrail {
  id: string
  name: string
  allow: string[]
  updatedAt: number
}

interface ProjectItems {
  memories: SessionMemory[]
  guardrails: PathGuardrail[]
}

interface SessionBinding {
  memories: string[]
  guardrails: string[]
}

interface PersistedShape {
  byProject: Record<string, ProjectItems>
  bySession: Record<string, SessionBinding>
}

/** 项目路径 → 该项目的全部条目（响应式，面板列表直接读） */
const byProject = ref<Record<string, ProjectItems>>({})

/** 挂载关系：会话 id → 两段 id 列表（顺序即注入顺序） */
const bySession = ref<Record<string, SessionBinding>>({})

function newId(): string {
  return `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

/* ---------- 持久化 ---------- */

function readMemory(value: unknown): SessionMemory | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Partial<SessionMemory>
  if (typeof item.id !== 'string' || !item.id) return null
  if (typeof item.name !== 'string' || typeof item.body !== 'string') return null
  return {
    id: item.id,
    name: item.name,
    body: item.body,
    updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
  }
}

function readGuardrail(value: unknown): PathGuardrail | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Partial<PathGuardrail>
  if (typeof item.id !== 'string' || !item.id) return null
  if (typeof item.name !== 'string' || !Array.isArray(item.allow)) return null
  const allow = item.allow.filter((p): p is string => typeof p === 'string' && !!p.trim())
  if (allow.length === 0) return null
  return {
    id: item.id,
    name: item.name,
    allow,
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

    const projects: Record<string, ProjectItems> = {}
    for (const [path, value] of Object.entries(source.byProject ?? {})) {
      if (!value || typeof value !== 'object') continue
      const memories = (Array.isArray((value as ProjectItems).memories) ? (value as ProjectItems).memories : [])
        .map(readMemory)
        .filter((item): item is SessionMemory => item !== null)
      const guardrails = (Array.isArray((value as ProjectItems).guardrails) ? (value as ProjectItems).guardrails : [])
        .map(readGuardrail)
        .filter((item): item is PathGuardrail => item !== null)
      if (memories.length || guardrails.length) projects[path] = { memories, guardrails }
    }

    const sessions: Record<string, SessionBinding> = {}
    for (const [sessionId, value] of Object.entries(source.bySession ?? {})) {
      if (!value || typeof value !== 'object') continue
      const binding = value as SessionBinding
      const memories = Array.isArray(binding.memories)
        ? binding.memories.filter((id): id is string => typeof id === 'string' && !!id)
        : []
      const guardrails = Array.isArray(binding.guardrails)
        ? binding.guardrails.filter((id): id is string => typeof id === 'string' && !!id)
        : []
      if (memories.length || guardrails.length) sessions[sessionId] = { memories, guardrails }
    }

    byProject.value = projects
    bySession.value = sessions
  } catch {
    // 隐私模式 / 存储被禁：退回内存态
  }
}

function persist(): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ byProject: byProject.value, bySession: bySession.value } satisfies PersistedShape),
    )
  } catch {
    // 写入失败（配额 / 隐私模式）不影响会话本身
  }
}

loadFromStorage()

/* ---------- 条目读写（按项目） ---------- */

function projectKey(projectPath: string | undefined | null): string {
  return projectPath?.trim() ?? ''
}

function itemsOf(projectPath: string): ProjectItems {
  return byProject.value[projectKey(projectPath)] ?? { memories: [], guardrails: [] }
}

function writeItems(projectPath: string, next: ProjectItems): void {
  const path = projectKey(projectPath)
  byProject.value = { ...byProject.value, [path]: next }
  persist()
}

export function listMemoriesOf(projectPath: string): SessionMemory[] {
  return itemsOf(projectPath).memories
}

export function listGuardrailsOf(projectPath: string): PathGuardrail[] {
  return itemsOf(projectPath).guardrails
}

export function createMemory(projectPath: string, name: string, body: string): SessionMemory | null {
  const path = projectKey(projectPath)
  const trimmedName = name.trim()
  const trimmedBody = body.trim()
  // 名称用于识别、正文用于注入，缺一不可：空正文注入进去等于没挂
  if (!path || !trimmedName || !trimmedBody) return null
  const item: SessionMemory = { id: newId(), name: trimmedName, body: trimmedBody, updatedAt: Date.now() }
  const items = itemsOf(path)
  writeItems(path, { ...items, memories: [...items.memories, item] })
  return item
}

export function updateMemory(
  projectPath: string,
  id: string,
  patch: { name: string; body: string },
): boolean {
  const path = projectKey(projectPath)
  const items = itemsOf(path)
  const index = items.memories.findIndex((item) => item.id === id)
  if (index < 0) return false
  const trimmedName = patch.name.trim()
  const trimmedBody = patch.body.trim()
  if (!trimmedName || !trimmedBody) return false
  const next = [...items.memories]
  next[index] = { ...next[index], name: trimmedName, body: trimmedBody, updatedAt: Date.now() }
  writeItems(path, { ...items, memories: next })
  return true
}

/** 路径去空白、去空行、去重（保留书写顺序） */
function cleanAllow(input: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of input) {
    const value = raw.trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

export function createGuardrail(projectPath: string, name: string, allow: string[]): PathGuardrail | null {
  const path = projectKey(projectPath)
  const trimmedName = name.trim()
  const cleaned = cleanAllow(allow)
  if (!path || !trimmedName || cleaned.length === 0) return null
  const item: PathGuardrail = { id: newId(), name: trimmedName, allow: cleaned, updatedAt: Date.now() }
  const items = itemsOf(path)
  writeItems(path, { ...items, guardrails: [...items.guardrails, item] })
  return item
}

export function updateGuardrail(projectPath: string, id: string, patch: { name: string; allow: string[] }): boolean {
  const path = projectKey(projectPath)
  const items = itemsOf(path)
  const index = items.guardrails.findIndex((item) => item.id === id)
  if (index < 0) return false
  const trimmedName = patch.name.trim()
  const cleaned = cleanAllow(patch.allow)
  if (!trimmedName || cleaned.length === 0) return false
  const next = [...items.guardrails]
  next[index] = { ...next[index], name: trimmedName, allow: cleaned, updatedAt: Date.now() }
  writeItems(path, { ...items, guardrails: next })
  return true
}

/** 删除条目，并把它的 id 从所有会话的挂载关系里摘掉（否则面板会勾着一个不存在的条目） */
export function deleteMemory(projectPath: string, id: string): boolean {
  const path = projectKey(projectPath)
  const items = itemsOf(path)
  if (!items.memories.some((item) => item.id === id)) return false
  writeItems(path, { ...items, memories: items.memories.filter((item) => item.id !== id) })
  detachFromAllSessions('memories', id)
  persist()
  return true
}

export function deleteGuardrail(projectPath: string, id: string): boolean {
  const path = projectKey(projectPath)
  const items = itemsOf(path)
  if (!items.guardrails.some((item) => item.id === id)) return false
  writeItems(path, { ...items, guardrails: items.guardrails.filter((item) => item.id !== id) })
  detachFromAllSessions('guardrails', id)
  persist()
  return true
}

/* ---------- 挂载关系（按会话） ---------- */

/**
 * 欢迎页预选用的保留键。
 *
 * 欢迎页还没有会话（更没有 omp 铸出的会话 id），没法按真实 id 挂载；先落在这个键上，
 * 新会话建起来时由 `claimPendingSessionMemories` 在拼注入文本**之前**转移到该会话的
 * 临时键（`new-<ts>`），这样首个 omp 进程就带着它起来，不必「建完再重开」。
 * 转移后本键清空，语义回到「下一次新建会话的草稿」。
 */
export const PENDING_SESSION_ID = '@pending'

/** 已挂载的记忆 id（原样返回；条目的存在性由调用方按项目解析，残留 id 自然匹配不到任何行） */
export function memoryIdsOf(sessionId: string): string[] {
  return bySession.value[sessionId]?.memories ?? []
}

export function guardrailIdsOf(sessionId: string): string[] {
  return bySession.value[sessionId]?.guardrails ?? []
}

function writeBinding(sessionId: string, next: SessionBinding | null): void {
  if (!sessionId) return
  const sessions = { ...bySession.value }
  if (next) sessions[sessionId] = next
  else delete sessions[sessionId]
  bySession.value = sessions
  persist()
}

function setIds(sessionId: string, segment: keyof SessionBinding, ids: string[]): void {
  if (!sessionId) return
  const current = bySession.value[sessionId] ?? { memories: [], guardrails: [] }
  const unique = [...new Set(ids.filter(Boolean))]
  const next: SessionBinding = { ...current, [segment]: unique }
  const empty = next.memories.length === 0 && next.guardrails.length === 0
  writeBinding(sessionId, empty ? null : next)
}

export function setSessionMemories(sessionId: string, ids: string[]): void {
  setIds(sessionId, 'memories', ids)
}

export function setSessionGuardrails(sessionId: string, ids: string[]): void {
  setIds(sessionId, 'guardrails', ids)
}

/** 从所有会话的挂载关系里摘掉某个 id（条目被删时用） */
function detachFromAllSessions(segment: keyof SessionBinding, id: string): void {
  const sessions = { ...bySession.value }
  let changed = false
  for (const [sessionId, binding] of Object.entries(sessions)) {
    if (!binding[segment].includes(id)) continue
    const next: SessionBinding = { ...binding, [segment]: binding[segment].filter((item) => item !== id) }
    if (next.memories.length === 0 && next.guardrails.length === 0) delete sessions[sessionId]
    else sessions[sessionId] = next
    changed = true
  }
  if (changed) bySession.value = sessions
}

/**
 * 会话文件 id 就位后把 `new-<ts>` 临时键迁到正式 id（与 workbench 的 rekeyRunLog 同批调用）。
 * 幂等：新 id 已有挂载关系时不动它——那是另一份真实数据，不能被临时键覆盖。
 */
export function rekeySessionMemories(oldId: string, nextId: string): void {
  if (!oldId || !nextId || oldId === nextId) return
  const binding = bySession.value[oldId]
  if (binding === undefined) return
  const sessions = { ...bySession.value }
  delete sessions[oldId]
  if (sessions[nextId] === undefined) sessions[nextId] = binding
  bySession.value = sessions
  persist()
}

/**
 * 把欢迎页预选的记忆与护栏转成新会话的挂载。
 *
 * 调用时机很关键：必须在拼 `appendSystemPrompt` **之前**。那一刻会话还没有正式 id
 * （omp 在 spawn 过程中才铸），所以先挂到 `new-<ts>` 临时键上，注入文本就读得到，
 * 首个进程直接带着它们起来——不必「建完再重开一次」。随后 `rekeySessionMemories`
 * 把键迁到正式 id，预选位随之清空，语义回到「下一次新建会话的草稿」。
 */
export function claimPendingSessionMemories(taskId: string): { memories: string[]; guardrails: string[] } {
  const pending = bySession.value[PENDING_SESSION_ID]
  if (!pending || !taskId) return { memories: [], guardrails: [] }
  bySession.value = { ...bySession.value, [taskId]: pending }
  delete bySession.value[PENDING_SESSION_ID]
  persist()
  return pending
}

/* ---------- 注入文本合成 ---------- */

/** 正文压成单行：换行与连续空白折叠成空格。约束出处见文件头第 3 条 */
function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 合成注入文本：按挂载顺序取正文，逐条压成单行并编号，空集合返回空串
 * （`rpc-client.start` 的 `?.trim() || undefined` 会自动省掉该 flag）。
 *
 * `label` 是「记忆」这个词的展示形态，由调用方按界面语言给出——存储层不引 i18n，
 * 也不把某种语言写进持久化数据（与 outputLanguageAppendPrompt 同一原则）。
 */
export function composeSessionMemoryPrompt(memories: SessionMemory[], label = 'Memory'): string {
  const parts: string[] = []
  for (const memory of memories) {
    const body = flatten(memory.body)
    // 空正文跳过，编号只数真正注入的：否则会留下没有 [记忆 1] 的 [记忆 2] 这种空洞
    if (!body) continue
    parts.push(`[${label} ${parts.length + 1}] ${body}`)
  }
  return parts.join(' ')
}

/** 本会话挂载且仍存在的记忆条目 */
export function memoriesOf(sessionId: string, projectPath: string): SessionMemory[] {
  const byId = new Map(listMemoriesOf(projectPath).map((item) => [item.id, item] as const))
  return memoryIdsOf(sessionId)
    .map((id) => byId.get(id))
    .filter((item): item is SessionMemory => !!item)
}

/**
 * 取本会话挂载的记忆并合成注入文本。
 * 挂载关系记的是 id，注入要的是正文——id 所属项目由调用方给出（会话的工作区）。
 */
export function sessionMemoryPromptFor(
  sessionId: string,
  projectPath: string,
  label?: string,
): string {
  return composeSessionMemoryPrompt(memoriesOf(sessionId, projectPath), label)
}

/**
 * 本会话挂载的护栏合并出的可写路径（多条护栏取并集，去重保序）。
 * 同一份既进系统提示词（让模型事先知道边界），也进 omp 进程的
 * `OMP_DESKTOP_GUARD_PATHS`（真拦）。空数组 = 本会话没有护栏 = 不装扩展、不设 env。
 */
export function guardAllowListFor(sessionId: string, projectPath: string): string[] {
  const byId = new Map(listGuardrailsOf(projectPath).map((item) => [item.id, item] as const))
  const merged: string[] = []
  const seen = new Set<string>()
  for (const id of guardrailIdsOf(sessionId)) {
    for (const pattern of byId.get(id)?.allow ?? []) {
      if (seen.has(pattern)) continue
      seen.add(pattern)
      merged.push(pattern)
    }
  }
  return merged
}

/* ---------- 清理 ---------- */

/**
 * 项目路径过户（右键「修改项目」→ 修改地址）：byProject 的键从旧路径改挂新路径。
 * 条目本体与挂到会话的关系不动（会话 id 与路径无关）。
 */
export function rekeyProjectMemories(oldPath: string, newPath: string): void {
  const from = projectKey(oldPath)
  const to = projectKey(newPath)
  if (!from || !to || from === to) return
  const items = byProject.value[from]
  if (!items) return
  const projects = { ...byProject.value }
  delete projects[from]
  projects[to] = items
  byProject.value = projects
  persist()
}

/** 项目被彻底删除 / 过期回收：条目与挂在它们上面的会话关系一并清掉 */
export function pruneSessionMemoriesForProject(projectPath: string): void {
  const path = projectKey(projectPath)
  const items = byProject.value[path]
  if (!items) return
  for (const item of items.memories) detachFromAllSessions('memories', item.id)
  for (const item of items.guardrails) detachFromAllSessions('guardrails', item.id)
  const projects = { ...byProject.value }
  delete projects[path]
  byProject.value = projects
  persist()
}

/** 会话被彻底删除：清掉它的挂载关系（条目属于项目，保留给别的会话复用） */
export function pruneSessionMemories(sessionId: string): void {
  if (bySession.value[sessionId] === undefined) return
  writeBinding(sessionId, null)
}

/** 仅供测试：复位模块级单例 */
export function resetSessionMemoriesForTest(): void {
  byProject.value = {}
  bySession.value = {}
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 无存储环境（纯 node）时忽略
  }
}

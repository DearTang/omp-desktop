/**
 * 人格库（localStorage 持久化）：一套可复用的「角色定义」，选中后在**新会话启动时**
 * 经 `--append-system-prompt` 静默注入系统提示词。
 *
 * 与提示词管理（`omp-prompts.ts`）的分工：那条路是「快捷指令」——点击后回填输入框，
 * 产生一条普通用户消息，每点一次发一次；人格是「角色覆盖」——整个会话期间持续生效，
 * 不进消息流、不进会话树与历史问题面板。对齐 WorkBuddy 专家模式的机制差异
 * （人设 + 方法论进 system prompt 的 Role Override 位），但走追加而非替换：
 * omp 内置系统提示词里的工具说明与安全约束必须保留（SYSTEM.md 替换式会丢掉它们）。
 *
 * 生效范围与上下文文件一致：**只对新会话生效**。omp 的 system prompt 进程内不可变，
 * RPC 也没有改它的方法，切换人格后必须新开/恢复一个会话（`session-memories.ts`
 * 文件头第 1 条同款约束）。
 *
 * 存储形状是 v1，尚未发布、无真实用户数据，不保留兼容分支：读到坏形状直接丢弃。
 * 存储：应用本地 localStorage，不写进项目目录——人格是这台机器上的使用习惯。
 */
import { ref } from 'vue'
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
  enabled: boolean
  updatedAt: number
}

interface PersistedShape {
  personas: Persona[]
  activeId: string
}

/** 人格列表（响应式，面板列表与切换条直接读） */
const personas = ref<Persona[]>([])

/** 当前选中的人格 id（'' = 无人格） */
const activeId = ref('')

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
    activeId.value = typeof source.activeId === 'string' && list.some((item) => item.id === source.activeId) ? source.activeId : ''
  } catch {
    // 隐私模式 / 存储被禁：退回内存态
  }
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ personas: personas.value, activeId: activeId.value } satisfies PersistedShape))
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
  const item = personas.value.find((entry) => entry.id === activeId.value)
  if (!item || !item.enabled) return null
  return item
}

export function createPersona(name: string, body: string, origin?: Persona['origin']): Persona | null {
  const trimmedName = name.trim()
  const trimmedBody = body.trim()
  // 名称用于识别、正文用于注入，缺一不可：空正文注入进去等于没人格
  if (!trimmedName || !trimmedBody) return null
  const item: Persona = {
    id: newId(),
    name: trimmedName,
    body: trimmedBody,
    source: origin ? 'market' : 'manual',
    origin,
    enabled: true,
    updatedAt: Date.now(),
  }
  personas.value = [...personas.value, item]
  persist()
  return item
}

export function updatePersona(id: string, patch: { name?: string; body?: string }): boolean {
  const index = personas.value.findIndex((item) => item.id === id)
  if (index < 0) return false
  const name = (patch.name ?? personas.value[index].name).trim()
  const body = (patch.body ?? personas.value[index].body).trim()
  if (!name || !body) return false
  const next = [...personas.value]
  next[index] = { ...next[index], name, body, updatedAt: Date.now() }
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
  persist()
}

export function removePersona(id: string): void {
  personas.value = personas.value.filter((item) => item.id !== id)
  if (activeId.value === id) activeId.value = ''
  persist()
}

/** 选中某条人格（id 为空 = 取消选中）；停用或不存在的 id 一律视为取消选中 */
export function selectPersona(id: string): void {
  activeId.value = personas.value.some((item) => item.id === id && item.enabled) ? id : ''
  persist()
}

/** 仅供测试：复位模块级单例 */
export function resetPersonasForTest(): void {
  personas.value = []
  activeId.value = ''
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 无存储环境（纯 node）时忽略
  }
}

/* ---------- 注入文本合成 ---------- */

/**
 * 当前选中人格的注入文本：覆盖头 + 正文压成单行。无选中返回空串
 * （`rpc-client.start` 的 `?.trim() || undefined` 会自动省掉该 flag）。
 *
 * 单行是硬约束：注入文本经 Windows `cmd /C` 转发，`validate_arg` 拒绝含
 * `\r` / `\n` 的参数（同 session-memories 的 flatten 理由）。
 * 工作台新会话与定时任务共用这一份，两处措辞不会漂移。
 */
export function composePersonaPrompt(language: unknown): string {
  const persona = activePersona()
  if (!persona) return ''
  return `${personaAppendPrompt(language)} ${persona.body.replace(/\s+/g, ' ').trim()}`
}

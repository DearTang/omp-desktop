/**
 * 临时提示词：只在当前会话内有效的一次性快捷指令。
 *
 * 与提示词管理（`omp-prompts.ts`，localStorage 持久化）刻意分开两条路：
 * 那条是「长期资产」，用户为这个项目反复写好的话术，要在设置页维护、排序、启停；
 * 这条是「当下这一句」——跑某个验证时临时拼的命令，会话一关就没意义，
 * 因此不进设置页、不进排序面板、不落 localStorage。
 *
 * - **按 tabId 键控**（与 composer-extras 的草稿快照、session-ui-state 同一套路）：
 *   taskId 会中途迁移（新建会话的 new-<ts> 在 omp 文件 id 就位后改键，
 *   adoptSessionFileId），键里带 taskId 会在迁移瞬间换键、把刚建的临时词弄丢；
 * - **sessionStorage 落一份**：刷新页面（Vite HMR / 误触 F5）不丢，
 *   关窗口、重启应用即清——这正是「仅本次有效」要的边界；
 * - 上限 20 条：这一排放不下就会整排折进「更多」，再多也没有意义。
 */
import { computed, reactive, type ComputedRef } from 'vue'

/** 临时提示词条目（无启停、无排序登记：进了这一排就是要点的） */
export interface TempPrompt {
  id: string
  label: string
  prompt: string
}

/** 单会话上限：超出时淘汰最早的一条（这一排本就是短生命周期数据） */
export const MAX_TEMP_PROMPTS = 20

/** sessionStorage 键前缀；键尾是 tabId */
const STORAGE_PREFIX = 'omp-temp-prompts:'

function storageKeyOf(tabId: string): string {
  return `${STORAGE_PREFIX}${tabId}`
}

function newId(): string {
  return `tp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
}

function parse(raw: string | null): TempPrompt[] {
  if (!raw) return []
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    // 只收形态完整的条目：旧的/被手改坏的存储内容不能让整排 chip 崩掉
    return value.filter(
      (item): item is TempPrompt =>
        !!item && typeof item === 'object' && typeof (item as TempPrompt).id === 'string' && typeof (item as TempPrompt).label === 'string' && typeof (item as TempPrompt).prompt === 'string',
    )
  } catch {
    return []
  }
}

function persist(tabId: string, items: TempPrompt[]): void {
  try {
    sessionStorage.setItem(storageKeyOf(tabId), JSON.stringify(items))
  } catch {
    // 隐私模式 / 存储被禁用：本次会话内照常可用，只是刷新后不恢复
  }
}

const store = new Map<string, TempPrompt[]>()

/** 无会话（欢迎态）与单组件挂载（测试）的占位：共享一份，不进取缔表、不落盘 */
const ORPHAN: TempPrompt[] = reactive([])

function entryFor(tabId: string): TempPrompt[] {
  let entry = store.get(tabId)
  if (!entry) {
    entry = reactive(parse(sessionStorage.getItem(storageKeyOf(tabId)))) as TempPrompt[]
    store.set(tabId, entry)
    if (store.size > MAX_TEMP_PROMPTS) {
      const oldest = store.keys().next().value
      if (oldest !== undefined && oldest !== tabId) store.delete(oldest)
    }
  }
  return entry
}

/**
 * 当前会话的临时提示词。传 tabId 的 getter（保持响应式，切会话时 computed 重算）；
 * 空 tabId 落到共享占位数组。
 */
export function useTempPrompts(tabId: () => string | undefined): ComputedRef<TempPrompt[]> {
  return computed(() => {
    const key = tabId()
    return key ? entryFor(key) : ORPHAN
  })
}

/** 新增一条（名称与正文由调用方校验非空后传入）；超上限时淘汰最早的一条 */
export function addTempPrompt(tabId: string | undefined, item: { label: string; prompt: string }): void {
  if (!tabId) return
  const list = entryFor(tabId)
  const entry: TempPrompt = { id: newId(), label: item.label.trim(), prompt: item.prompt.trim() }
  list.push(entry)
  while (list.length > MAX_TEMP_PROMPTS) list.shift()
  persist(tabId, [...list])
}

/** 删除一条；返回被删条目供撤销回填（找不到返回 null） */
export function removeTempPrompt(tabId: string | undefined, id: string): TempPrompt | null {
  if (!tabId) return null
  const list = entryFor(tabId)
  const index = list.findIndex((item) => item.id === id)
  if (index < 0) return null
  const [removed] = list.splice(index, 1)
  persist(tabId, [...list])
  return removed
}

/** 撤销删除：按原 id 插回末尾（位置会变，但内容不丢——这一排没有顺序语义） */
export function restoreTempPrompt(tabId: string | undefined, item: TempPrompt): void {
  if (!tabId) return
  const list = entryFor(tabId)
  if (list.some((entry) => entry.id === item.id)) return
  list.push(item)
  while (list.length > MAX_TEMP_PROMPTS) list.shift()
  persist(tabId, [...list])
}

/** 会话关闭 / 重开时清理（与 discardSessionUi 同点调用），防已关会话的条目滞留 */
export function discardTempPrompts(tabId: string | undefined): void {
  if (!tabId) return
  store.delete(tabId)
  try {
    sessionStorage.removeItem(storageKeyOf(tabId))
  } catch {
    // 存不了就存不了：内存里已经清了，下次打开也不会再读到
  }
}

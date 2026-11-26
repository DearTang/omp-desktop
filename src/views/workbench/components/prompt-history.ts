/**
 * prompt 历史：↑ / ↓ 逐条召回，Ctrl+↑ 打开可搜索的选择器。
 *
 * 按 tab 隔离（与 composer-extras 的草稿快照同一套路：模块级 Map + 上限淘汰 +
 * discard），因为「上一个会话问过什么」对当前会话没有参考价值，串台只会误召回。
 *
 * 只记**成功发送**的正文：手动编辑过的草稿不进栈，否则用户改到一半的半成品
 * 会被自己 ↑ 回来，看着像没编辑成功。倒序存（新→旧），召回时指针从头走。
 */
import { computed, ref, type Ref } from 'vue'

/**
 * 硬顶：设置里的上限被改坏时的兜底，正常走设置值（默认 50）。
 *
 * 导出给设置页的滑杆绑 max：两边各写一个 200 必然漂移，滑杆一旦超过实际截断值，
 * 用户就会发现「设了 300 却只剩 200 条」。
 */
export const HARD_MAX = 200

/** 键 = tabId；值 = 倒序的历史（新→旧） */
const histories = new Map<string, string[]>()

/** 每个 tab 的游标：-1 = 不在历史里（显示草稿），≥0 = 正在看第 n 条 */
const cursors = new Map<string, number>()

/** 首次进入历史时暂存的草稿：↓ 走回 -1 时原样恢复 */
const stash = new Map<string, string>()

/**
 * 历史内容的修订号：`histories` 是普通 Map（不需要响应式代理），
 * 但 Ctrl+↑ 选择器是 computed —— 入栈 / 回填 / 清空都要能让它重算。
 */
const revision = ref(0)

/** 记录一条已发送的 prompt。
 *
 * 连续问同一个问题时只保留最新那条：历史的作用是召回不同的问题，
 * 重复项会把有用的条目挤出上限。比较前先 trim —— 末尾空行不算内容差异。
 */
export function pushPromptHistory(tabId: string | undefined, prompt: string): void {
  const key = tabId ?? ''
  const text = prompt.trim()
  if (!key || !text) return
  const previous = histories.get(key) ?? []
  // 全量去重而非只比相邻两条：↑ 连按两次看到同一句话等于白按，而且重复项
  // 会把真正有用的条目挤出上限。先滤掉再 unshift，保持「最新在最前」。
  const list = [text, ...previous.filter((item) => item !== text)].slice(0, HARD_MAX)
  histories.set(key, list)
  revision.value += 1
  // 入栈即退出历史态：用户发完新问题后 ↑ 应该从最新那条开始，而不是接着刚才的位置
  cursors.set(key, -1)
  stash.delete(key)
}

/**
 * 把一段会话历史（按时间旧→新）回填进某 tab 的 prompt 历史。
 *
 * 打开历史会话时 tabId 是新建的，内存里的 `histories` 一条都没有——这正是
 * 「恢复历史会话后按 ↑ 召不回任何提问」的原因。回填按「最新在前」合并、
 * 全量去重，已有条目优先（本次运行里刚发的话比磁盘历史更新）。
 */
export function seedPromptHistory(tabId: string | undefined, prompts: readonly string[]): void {
  const key = tabId ?? ''
  if (!key || prompts.length === 0) return
  const existing = histories.get(key) ?? []
  const seen = new Set(existing)
  const merged: string[] = []
  // prompts 是旧→新：从尾部往回走，合并结果自然变成新→旧
  for (let index = prompts.length - 1; index >= 0; index -= 1) {
    const text = prompts[index]?.trim() ?? ''
    if (!text || seen.has(text)) continue
    seen.add(text)
    merged.push(text)
  }
  if (!merged.length) return
  histories.set(key, [...existing, ...merged].slice(0, HARD_MAX))
  revision.value += 1
}

/**
 * 从会话消息里剥掉 GUI 自己拼进去的段落，只留用户当初打的正文。
 *
 * 下发的正文形如：模式指令（可能多条）+ 用户正文 + 附件清单（`buildMessage`）。
 * 回填历史时若整段塞回输入框，↑ 召回的就是一大段注入提示词而不是用户的问题。
 * - 指令段：按当前语言下各档位/智能附录取文本做前缀匹配，循环剥到没有为止；
 * - 附件段：正文之后以「\n\n + 附件标签」开头的一段。
 * 历史会话若由别的语言/版本保存，指令匹配不到就原样保留（宁可带前缀，不丢内容）。
 */
export function stripInjectedPrompt(
  body: string,
  directives: readonly string[],
  attachLabel: string,
): string {
  let rest = body.trim()
  if (!rest) return ''
  // 指令最多连续 2~3 段（档位指令 + 智能附录），给 4 次兜底防止构造异常消息死循环
  for (let guard = 0; guard < 4; guard += 1) {
    const hit = directives.find((directive) => Boolean(directive) && rest.startsWith(directive))
    if (!hit) break
    rest = rest.slice(hit.length).replace(/^\n\n/, '')
  }
  if (attachLabel) {
    const attachAt = rest.indexOf(`\n\n${attachLabel}`)
    if (attachAt >= 0) rest = rest.slice(0, attachAt)
  }
  return rest.trim()
}

/**
 * 往上/往下走一步，返回**要写进输入框的文本**；null = 这一步不改输入框
 * （已经在最旧一条 / 已经回到草稿 / 上限为 0），调用方据此决定是否 preventDefault。
 *
 * draft 只在**离开草稿那一刻**读一次（存进 stash），之后无论指针走到哪都不再读——
 * 否则召回途中用户打的字会被中途吞掉。
 */
export function stepPromptHistory(
  tabId: string | undefined,
  direction: -1 | 1,
  draft: string,
  limit: number,
): string | null {
  const key = tabId ?? ''
  const list = histories.get(key) ?? []
  const visible = list.slice(0, Math.min(list.length, Math.max(0, limit)))
  if (!key || visible.length === 0) return null

  const current = cursors.get(key) ?? -1
  // direction 用的是「按键方向」而不是「下标增减」：↑(-1) 往列表深处走 = 下标 +1，
  // ↓(+1) 往草稿回退 = 下标 -1。直接 next = current + direction 会在起点就把
  // ↑ 算成 -2，撞上下界返回 null，于是 ↑ 第一次按就没反应。
  const next = current - direction
  // 超出历史两端就不动：↑ 在最旧一条、↓ 已回到草稿，都不该吞掉按键
  if (next < -1 || next >= visible.length) return null

  if (current === -1) stash.set(key, draft)
  cursors.set(key, next)
  if (next === -1) {
    const restored = stash.get(key) ?? ''
    stash.delete(key)
    return restored
  }
  return visible[next] ?? null
}

/** 会话关闭时清掉它的历史与游标，防已关会话的条目留在内存里 */
export function discardPromptHistory(tabId: string | undefined): void {
  const key = tabId ?? ''
  histories.delete(key)
  cursors.delete(key)
  stash.delete(key)
  revision.value += 1
}

/** 输入框内容被手动改动时调用：退出历史态，否则 ↑ 会把用户刚打的字当成草稿存走 */
export function exitPromptHistory(tabId: string | undefined): void {
  const key = tabId ?? ''
  if ((cursors.get(key) ?? -1) >= 0) {
    cursors.set(key, -1)
    stash.delete(key)
  }
}

/** 某会话在上限内的倒序历史（上限为 0 → 空数组） */
export function promptHistoryOptions(tabId: string | undefined, limit: number): string[] {
  const list = histories.get(tabId ?? '') ?? []
  return list.slice(0, Math.min(list.length, Math.max(0, limit)))
}

/**
 * Ctrl+↑ 选择器用的响应式列表。
 *
 * 返回 ref 而不是裸数组，ComposerBar 才能把它挂进 computed；上限取自设置，
 * 上限为 0 时列表为空、选择器不触发。
 */
export function usePromptHistoryList(tabId: () => string | undefined, limit: () => number): Ref<string[]> {
  return computed(() => {
    // 读修订号建立依赖：回填（打开历史会话）与入栈都要让选择器列表重算
    revision.value
    return promptHistoryOptions(tabId(), limit())
  })
}

/** 选择器选中后退出历史态：下一次 ↑ 从最新那条重新开始 */
export function resetPromptHistoryCursor(tabId: string | undefined): void {
  const key = tabId ?? ''
  cursors.set(key, -1)
  stash.delete(key)
}
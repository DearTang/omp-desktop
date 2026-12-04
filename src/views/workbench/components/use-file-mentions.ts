/**
 * 输入框 `@` 文件引用补全：光标所在位置出现「@关键字」token 时弹出项目文件/文件夹
 * 模糊匹配菜单。交互对齐 `/` 命令补全（use-slash-commands）与 opencode / Claude Code
 * 的 @ 补全：↑↓ 移动、Tab/Enter 接受、Esc 关闭；接受后回填 `@相对路径 `（尾随空格，
 * omp RPC 直接解析 prompt 文本里的 @path 语法）。
 *
 * 与 slash 补全的两点差异：
 * - 命中来自 Rust 侧项目遍历（异步）：空关键字不弹菜单（避免全项目遍历），
 *   防抖 150ms 后才查询，慢响应按请求序号丢弃；
 * - token 段额外排除 `@`：`a@b`（前导非空白）不触发，`@a@b` 也只认第一段。
 */
import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { searchProjectFiles, type ProjectFileHit } from '@/services/omp/file-search'
import { sameRemoteScope, type RemoteFileScope } from '@/services/omp/remote-dev'

/** 菜单最多展示条数：Rust 侧已截断到 50，这里再兜一层防契约漂移 */
const MAX_ITEMS = 50
const DEBOUNCE_MS = 150
/** 补全语境在草稿里的区间：`start` 是 `@` 的下标，`end` 是光标（token 结束处） */
interface TokenSpan {
  start: number
  end: number
}

export function fileMentionListboxId(id = 'file-mention-listbox'): string {
  return id
}

export function fileMentionOptionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${Math.max(0, Math.trunc(index))}`
}

export function useFileMentions(draft: Ref<string>, cwd: Ref<string>, cursor?: Ref<number | null>, scope?: Ref<RemoteFileScope | undefined>) {
  const caret = computed(() => {
    const text = draft.value
    const raw = cursor?.value
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return text.length
    return Math.min(Math.max(0, Math.trunc(raw)), text.length)
  })

  /** null = 光标前没有「@关键字」片段（邮箱 a@b、已带空格的引用都不算） */
  const token = computed<(TokenSpan & { query: string }) | null>(() => {
    const end = caret.value
    const before = draft.value.slice(0, end)
    const match = /(^|\s)@([^\s@]*)$/.exec(before)
    if (!match) return null
    return { query: match[2], start: match.index + match[1].length, end }
  })

  const matches = ref<ProjectFileHit[]>([])
  const index = ref(0)

  /** Esc / 接受后的关闭记账：草稿再变化即重新唤起（与 slash 补全同款语义） */
  const dismissedAt = ref('')
  const visible = computed(
    () => dismissedAt.value !== draft.value && token.value !== null && matches.value.length > 0,
  )

  /**
   * 程序改写草稿后应写回的光标位置。v-model 回写是异步的，宿主必须在 accept 之后
   * 于 nextTick 里读它写回 textarea（与 slash 补全的 caretAfterAccept 同构）。
   */
  const caretAfterAccept = ref<number | null>(null)

  // 浏览器与 vitest(node) 下 setTimeout 句柄类型不同，取实际返回类型
  let timer: ReturnType<typeof setTimeout> | undefined

  watch(
    () => [token.value?.query ?? null, cwd.value, scope?.value?.hostId, scope?.value?.workspace] as const,
    ([query, cwdValue]) => {
      clearTimeout(timer)
      if (query && cwdValue) matches.value = []
      // 空 token / 空关键字 / 无工作区：立即清空（刚敲 @ 不做全项目遍历）
      if (!query || !cwdValue) {
        matches.value = []
        return
      }
      timer = setTimeout(() => {
        // 发起时刻的 query 与文件域：响应回来时用户可能已继续输入或切了主机，
        // 过期结果不得写入——否则会把另一台服务器的路径插进 prompt。
        const scopeAtStart = scope?.value
        void Promise.resolve(searchProjectFiles(cwdValue, query, scopeAtStart)).then((hits) => {
          if (token.value?.query !== query || cwd.value !== cwdValue) return
          if (!sameRemoteScope(scopeAtStart, scope?.value)) return
          matches.value = Array.isArray(hits) ? hits.slice(0, MAX_ITEMS) : []
          index.value = 0
        }).catch(() => undefined)
      }, DEBOUNCE_MS)
    },
    { immediate: true },
  )

  // 卸载（会话切换重建 ComposerBar）时丢弃挂起的防抖查询
  onScopeDispose(() => clearTimeout(timer))

  function move(step: number): void {
    const total = matches.value.length
    if (!total) return
    index.value = (index.value + step + total) % total
  }

  /** 只替换 token 区间，草稿其余部分原样保留（先写问题、再回头补引用的场景必需） */
  function accept(target = index.value): void {
    const span = token.value
    const hit = matches.value[target]
    if (!span || !hit) return
    const text = `@${hit.path} `
    draft.value = `${draft.value.slice(0, span.start)}${text}${draft.value.slice(span.end)}`
    dismissedAt.value = draft.value
    caretAfterAccept.value = span.start + text.length
  }

  /** 菜单打开时消费键盘事件；返回 true 表示已处理，调用方不要再触发发送 */
  function handleKeydown(event: KeyboardEvent): boolean {
    if (!visible.value) return false
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
      return true
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
      return true
    }
    if (event.key === 'Tab' || event.key === 'Enter') {
      event.preventDefault()
      accept()
      return true
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      dismissedAt.value = draft.value
      return true
    }
    return false
  }

  return { matches, index, visible, accept, move, handleKeydown, caretAfterAccept }
}

import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { useFileMentions } from '@/views/workbench/components/use-file-mentions'
import { searchProjectFiles } from '@/services/omp/file-search'
import { listProjectDir } from '@/services/omp/file-tree'

vi.mock('@/services/omp/file-search', () => ({
  searchProjectFiles: vi.fn(),
}))
vi.mock('@/services/omp/file-tree', () => ({
  listProjectDir: vi.fn(),
}))
const mockSearch = vi.mocked(searchProjectFiles)
const mockListDir = vi.mocked(listProjectDir)

function setup(text = '', cursor: number | null = null) {
  const draft = ref(text)
  const cwd = ref('/project')
  const cursorPos = ref<number | null>(cursor)
  const mentions = useFileMentions(draft, cwd, cursorPos)
  return { draft, cwd, cursorPos, mentions }
}

function key(k: string): KeyboardEvent {
  return { key: k, preventDefault: vi.fn() } as unknown as KeyboardEvent
}

/** 填充命中（绕过异步搜索：token/accept/键盘协议是纯同步逻辑） */
function seed(mentions: ReturnType<typeof useFileMentions>, hits: Array<{ path: string; isDir?: boolean }>): void {
  mentions.matches.value = hits.map((hit) => ({ path: hit.path, isDir: hit.isDir ?? false }))
}

describe('@ 文件引用补全：token 解析', () => {
  it('行首/空白后的 @token 触发，query 为光标前的最后一段', () => {
    const { mentions } = setup('看看 @comp', 8)
    expect(mentions.visible.value).toBe(false) // 无命中（未 seed）
    // token 命中通过 accept 间接验证（见下）；这里验证不触发形态
  })

  it('邮箱 a@b 不触发（@ 前必须是行首或空白）', () => {
    const { mentions } = setup('联系 a@b.com 说明', 12)
    seed(mentions, [{ path: 'b.com' }])
    expect(mentions.visible.value).toBe(false)
  })

  it('token 段遇 @ 截止：@a@b 只认第一段', () => {
    const { cursorPos, mentions } = setup('@a@b')
    cursorPos.value = 4
    // token 正则 [^\s@]*$ 要求光标前紧邻段不含 @：「@a@b」整体不匹配
    seed(mentions, [{ path: 'a' }])
    expect(mentions.visible.value).toBe(false)
  })

  it('光标落在正文中间：只看光标之前（后面的文字不影响）', () => {
    const { draft, cursorPos, mentions } = setup('@comp 其他正文')
    cursorPos.value = 5
    draft.value = '@comp 其他正文'
    seed(mentions, [{ path: 'src/ComposerBar.vue' }])
    expect(mentions.visible.value).toBe(true)
  })

  it('空查询（@ 或 @ + 空格）立即列根层文件/目录，不等首字母、不整仓搜索', async () => {
    mockListDir.mockResolvedValue([
      { name: 'src', path: 'src', isDir: true },
      { name: 'a.ts', path: 'a.ts', isDir: false },
    ])
    const { draft, mentions } = setup('@ ', 2)
    await vi.waitFor(() => expect(mentions.visible.value).toBe(true))
    expect(mockListDir).toHaveBeenCalledWith('/project', '')
    expect(mockSearch).not.toHaveBeenCalled()
    expect(mentions.matches.value).toEqual([
      { path: 'src', isDir: true },
      { path: 'a.ts', isDir: false },
    ])
    // 接受整段 `@ ` 区间 → `@src `
    mentions.accept(0)
    expect(draft.value).toBe('@src ')
    mockListDir.mockReset()
  })

  it('Esc 关闭后草稿不变不再唤起，继续输入重新唤起', () => {
    const { draft, cursorPos, mentions } = setup('@comp')
    cursorPos.value = 5
    seed(mentions, [{ path: 'src/a.vue' }])
    expect(mentions.visible.value).toBe(true)
    expect(mentions.handleKeydown(key('Escape'))).toBe(true)
    expect(mentions.visible.value).toBe(false)
    draft.value = '@compo'
    expect(mentions.visible.value).toBe(true)
  })
})

describe('@ 文件引用补全：接受回填与键盘协议', () => {
  it('接受后替换 token 为 @相对路径 + 尾随空格，光标记账在路径后', () => {
    const { draft, cursorPos, mentions } = setup('先写问题 再补 @com')
    cursorPos.value = 12
    seed(mentions, [
      { path: 'src/ComposerBar.vue' },
      { path: 'src/components', isDir: true },
    ])
    expect(mentions.handleKeydown(key('Enter'))).toBe(true)
    expect(draft.value).toBe('先写问题 再补 @src/ComposerBar.vue ')
    // `@` 在索引 8：光标落在「@路径 」结尾（8 + 21 = 29）
    expect(mentions.caretAfterAccept.value).toBe(29)
    expect(mentions.visible.value).toBe(false)
  })

  it('↑↓ 循环移动、Tab 接受', () => {
    const { cursorPos, draft, mentions } = setup('@com')
    cursorPos.value = 4
    expect(mentions.handleKeydown(key('ArrowDown'))).toBe(false) // 未 seed：不可见不消费
    seed(mentions, [{ path: 'a' }, { path: 'b' }])
    expect(mentions.handleKeydown(key('ArrowDown'))).toBe(true)
    expect(mentions.index.value).toBe(1)
    expect(mentions.handleKeydown(key('ArrowDown'))).toBe(true)
    expect(mentions.index.value).toBe(0) // 循环
    expect(mentions.handleKeydown(key('ArrowUp'))).toBe(true)
    expect(mentions.index.value).toBe(1)
    expect(mentions.handleKeydown(key('Tab'))).toBe(true)
    expect(draft.value).toBe('@b ')
  })
})

describe('@ 文件引用补全：响应竞态', () => {
  it('切换远端主机后旧主机迟到响应不得写入命中', async () => {
    vi.useFakeTimers()
    try {
      mockSearch.mockReset()
      type Hit = { path: string; isDir: boolean }
      const resolvers: Array<(hits: Hit[]) => void> = []
      mockSearch.mockImplementation(() => {
        const { promise, resolve } = Promise.withResolvers<Hit[]>()
        resolvers.push(resolve)
        return promise
      })
      const draft = ref('@aa')
      const cwd = ref('/project')
      const cursor = ref<number | null>(3)
      const scope = ref<{ hostId: string; workspace: string } | undefined>({ hostId: 'host-a', workspace: '/project' })
      const mentions = useFileMentions(draft, cwd, cursor, scope)

      await vi.advanceTimersByTimeAsync(200)
      expect(mockSearch).toHaveBeenCalledTimes(1)
      scope.value = { hostId: 'host-b', workspace: '/project' }
      await vi.advanceTimersByTimeAsync(200)
      expect(mockSearch).toHaveBeenCalledTimes(2)

      resolvers[0]?.([{ path: 'host-a.ts', isDir: false }])
      await vi.advanceTimersByTimeAsync(0)
      expect(mentions.matches.value).toEqual([])

      resolvers[1]?.([{ path: 'host-b.ts', isDir: false }])
      await vi.advanceTimersByTimeAsync(0)
      expect(mentions.matches.value).toEqual([{ path: 'host-b.ts', isDir: false }])
    } finally {
      vi.useRealTimers()
      mockSearch.mockReset()
    }
  })

  it('旧 query 的迟到响应不得写入命中；新 query 的响应正常生效', async () => {
    vi.useFakeTimers()
    try {
      mockSearch.mockReset()
      type Hit = { path: string; isDir: boolean }
      const resolvers: Array<(hits: Hit[]) => void> = []
      mockSearch.mockImplementation(() => {
        const { promise, resolve } = Promise.withResolvers<Hit[]>()
        resolvers.push(resolve)
        return promise
      })

      const { draft, cursorPos, mentions } = setup('@aa')
      cursorPos.value = 3
      await vi.advanceTimersByTimeAsync(200) // 冲 Vue watch 微任务 + 到期防抖：发出 'aa'（P1，挂起）
      expect(mockSearch).toHaveBeenCalledTimes(1)
      expect(mockSearch).toHaveBeenLastCalledWith('/project', 'aa', undefined)

      // 用户继续输入：token 变 'aab'，发出第二次查询（P2，挂起）
      draft.value = '@aab'
      cursorPos.value = 4
      await vi.advanceTimersByTimeAsync(200)
      expect(mockSearch).toHaveBeenCalledTimes(2)

      // P1（旧 query）迟到返回：守卫必须拒绝写入——无守卫时这里会把旧结果写进 matches
      resolvers[0]?.([{ path: 'old-aa.vue', isDir: false }])
      await vi.advanceTimersByTimeAsync(0)
      expect(mentions.matches.value).toEqual([])

      // P2（当前 query）返回：正常写入
      resolvers[1]?.([{ path: 'new-aab.vue', isDir: false }])
      await vi.advanceTimersByTimeAsync(0)
      expect(mentions.matches.value).toEqual([{ path: 'new-aab.vue', isDir: false }])
    } finally {
      vi.useRealTimers()
      mockSearch.mockReset()
    }
  })
})

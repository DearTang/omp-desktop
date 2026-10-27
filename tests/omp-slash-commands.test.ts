import { nextTick, ref } from 'vue'
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import type { OmpSlashCommand } from '@/api/omp/types'
import { sortBySource, useSlashCommands } from '@/views/workbench/components/use-slash-commands'
import SlashCommandMenu from '@/views/workbench/components/SlashCommandMenu.vue'
import { commandSourceRank } from '@/config/ompCommands'

function command(name: string, source: string, aliases: string[] = []): OmpSlashCommand {
  return { name, aliases, description: `${name} description`, hint: '', subcommands: [], source }
}

describe('斜杠命令排序与过滤', () => {
  it('按来源排序：内置 → 技能 → MCP 提示词 → 扩展 → 自定义 → 项目文件', () => {
    const list = [
      command('skill:alpha', 'skill'),
      command('file-cmd', 'file'),
      command('compact', 'builtin'),
      command('mcp-prompt', 'mcp_prompt'),
      command('ext-cmd', 'extension'),
      command('my-cmd', 'custom'),
    ]
    expect(sortBySource(list).map((item) => item.source)).toEqual([
      'builtin',
      'skill',
      'mcp_prompt',
      'extension',
      'custom',
      'file',
    ])
  })

  it('同来源保持 omp 上报顺序（菜单分组与键盘索引一致）', () => {
    const list = [command('b1', 'builtin'), command('s1', 'skill'), command('b2', 'builtin'), command('s2', 'skill')]
    expect(sortBySource(list).map((item) => item.name)).toEqual(['b1', 'b2', 's1', 's2'])
  })

  it('未知来源排在最后', () => {
    expect(commandSourceRank('builtin')).toBeLessThan(commandSourceRank('unknown-source'))
  })

  it('输入 / 按名称或别名过滤，并给出未截断的命中总数', () => {
    const list = [
      ...Array.from({ length: 130 }, (_, index) => command(`skill:${index}`, 'skill')),
      command('compact', 'builtin'),
      command('models', 'builtin', ['model']),
    ]
    const draft = ref('/skill')
    const { matches, matchCount } = useSlashCommands(draft, ref(list))

    expect(matchCount.value).toBe(130)
    // 展示上限 120 条（内置 41 + 技能 80+ 的兜底清单），其余靠滚动/继续输入收敛
    expect(matches.value).toHaveLength(120)

    draft.value = '/mod'
    expect(matches.value.map((item) => item.name)).toEqual(['models'])
    expect(matchCount.value).toBe(1)
  })

  it('刚输入 / 展示全部并按来源排序，接受补全回填「/命令 + 空格」', () => {
    const list = [command('skill:alpha', 'skill'), command('compact', 'builtin')]
    const draft = ref('/')
    const { matches, accept, visible, move, handleKeydown } = useSlashCommands(draft, ref(list))

    expect(visible.value).toBe(true)
    expect(matches.value.map((item) => item.name)).toEqual(['compact', 'skill:alpha'])

    accept(1)
    expect(draft.value).toBe('/skill:alpha ')
    // 接受后菜单关闭，等待参数输入
    expect(visible.value).toBe(false)

    // 键盘事件在菜单收起时不再拦截
    expect(handleKeydown({ key: 'ArrowDown', preventDefault: () => undefined } as unknown as KeyboardEvent)).toBe(false)
    move(1)
  })
})

/** jsdom/happy-dom 不做布局：手工给元素一个矩形 */
function stubRect(el: Element, rect: { top?: number; bottom?: number }): void {
  el.getBoundingClientRect = () =>
    ({
      top: rect.top ?? 0,
      bottom: rect.bottom ?? 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
}

describe('斜杠命令面板高度收敛（不被顶部横栏压住）', () => {
  const commands = [command('compact', 'builtin'), command('models', 'builtin')]

  /** 挂载菜单并返回面板元素与其定位容器（面板的直接父元素） */
  function mountMenu(ceiling: HTMLElement | null, anchorTop: number) {
    const wrapper = mount(SlashCommandMenu, {
      props: { commands, activeIndex: 0, total: commands.length, id: 'composer-slash', ceiling },
      global: { plugins: [i18n] },
      attachTo: document.body,
    })
    const panel = wrapper.get('.slash-menu').element as HTMLElement
    stubRect(panel.parentElement as Element, { top: anchorTop })
    if (ceiling) stubRect(ceiling, { bottom: 80 })
    return { wrapper, panel }
  }

  it('天花板取顶部横栏底边：面板高度 = 输入区上沿 - 贴边间距 - 天花板', async () => {
    const ceiling = document.createElement('div')
    const { wrapper, panel } = mountMenu(ceiling, 300)
    window.dispatchEvent(new Event('resize'))
    await nextTick()

    expect(panel.style.maxHeight).toBe('216px') // 300 - 4 - 80
    wrapper.unmount()
  })

  it('未指定天花板时退回窗口顶，且不超过 320px 上限', async () => {
    const roomy = mountMenu(null, 600)
    window.dispatchEvent(new Event('resize'))
    await nextTick()
    expect(roomy.panel.style.maxHeight).toBe('320px')
    roomy.wrapper.unmount()

    const tight = mountMenu(null, 200)
    window.dispatchEvent(new Event('resize'))
    await nextTick()
    expect(tight.panel.style.maxHeight).toBe('196px') // 200 - 4 - 0
    tight.wrapper.unmount()
  })
})

/**
 * 光标锚定：token 取**光标前**的最后一段 `/命令名`，不再要求整段草稿就是一个命令。
 * 回归原因：旧实现用 `^\/(\S*)$` 锚整个草稿，先写好问题再回到开头补 `/` 时
 * 草稿里有空格/换行，菜单永远不出现。
 */
describe('斜杠补全以光标为锚点', () => {
  const list = [command('compact', 'builtin'), command('skill:alpha', 'skill')]
  const commands = ref(list)

  /** 草稿 + 光标位置；光标缺省 = 末尾（老行为） */
  function at(draftText: string, caret?: number) {
    const draft = ref(draftText)
    const cursor = ref<number | null>(caret ?? null)
    const state = useSlashCommands(draft, commands, cursor)
    return { draft, cursor, state }
  }

  it('光标停在草稿中间的行首 / 时出菜单', () => {
    const { state } = at('/\n这个问题帮我看看', 1)
    expect(state.visible.value).toBe(true)
    expect(state.matches.value.map((item) => item.name)).toEqual(['compact', 'skill:alpha'])
  })

  it('多行草稿里在第二行起 / 也能命中', () => {
    // 光标停在 /com| 之后：查询是 "com"，只有 compact 命中
    const { state } = at('先看这个问题\n/com', 11)
    expect(state.visible.value).toBe(true)
    expect(state.matches.value.map((item) => item.name)).toEqual(['compact'])
  })

  it('光标在命令之后（命令已完整、光标移到行尾正文）时不出菜单', () => {
    const { state } = at('/compact 这段说明', 17)
    expect(state.visible.value).toBe(false)
  })

  it('接受补全只替换命令片段，草稿其余部分保留，并给出新光标位置', () => {
    const { draft, state } = at('/com\n后面这段话要留着', 4)
    state.accept(0)
    expect(draft.value).toBe('/compact \n后面这段话要留着')
    expect(state.caretAfterAccept.value).toBe('/compact '.length)
    // 接受后菜单保持关闭
    expect(state.visible.value).toBe(false)
  })

  it('路径里的斜杠不当作命令（前导必须是行首或空白）', () => {
    const { state } = at('see api/govern/retry', 20)
    expect(state.visible.value).toBe(false)
  })

  it('未传光标时退化为草稿末尾（老调用方行为不变）', () => {
    const draft = ref('/com')
    const state = useSlashCommands(draft, ref(list))
    expect(state.visible.value).toBe(true)
    state.accept(0)
    expect(draft.value).toBe('/compact ')
  })

  /**
   * 回归：中文输入法在行首把「/」打成「、」，纠正是**程序改写整段草稿**，
   * 换掉 textarea 原生值时光标必然落到末尾。此前不记账光标位置，于是
   * 「先写内容、再回开头补 /」变成光标跳末尾 + token 变成「/内容」查无命中、菜单收起。
   */
  it('顿号误触纠正后把光标留在命令之后，补全语境不丢', () => {
    const draft = ref('内容')
    const cursor = ref<number | null>(0)
    const state = useSlashCommands(draft, commands, cursor)

    // 模拟行首插入一个字符：草稿从「内容」变成「、内容」
    draft.value = '、内容'
    expect(draft.value).toBe('/内容')
    expect(state.caretAfterAccept.value).toBe(1)

    // 宿主写回光标后，token 就是「/」，菜单照常列出全部命令
    cursor.value = 1
    expect(state.visible.value).toBe(true)
    expect(state.matches.value.map((item) => item.name)).toEqual(['compact', 'skill:alpha'])
  })

  it('程序写稿（粘贴整段以顿号开头）只纠正字符，不抢光标', () => {
    const draft = ref('')
    const state = useSlashCommands(draft, commands, ref<number | null>(0))
    draft.value = '、整段粘贴的内容'
    expect(draft.value).toBe('/整段粘贴的内容')
    expect(state.caretAfterAccept.value).toBeNull()
  })
})

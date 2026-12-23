/**
 * 斜杠命令二级提示：静态清单完整性（i18n 键中英齐备、子命令不重名）
 * 与 use-slash-commands 的二级语境判定 / 过滤 / 回填 / 关闭再唤起。
 */
import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { i18n } from '@/languages'
import { BUILTIN_SLASH_COMMANDS } from '@/config/ompCommands'
import { OMP_SUBCOMMAND_CATALOG_VERSION, OMP_SUBCOMMAND_GROUPS } from '@/config/ompSubcommands'
import { useSlashCommands } from '@/views/workbench/components/use-slash-commands'

describe('二级子命令清单完整性', () => {
  it('清单非空且登记了版本号', () => {
    expect(OMP_SUBCOMMAND_CATALOG_VERSION).toMatch(/^\d+\.\d+/)
    expect(Object.keys(OMP_SUBCOMMAND_GROUPS)).toContain('mcp')
  })

  it('每个父命令与子命令都有中英用法文案，且子命令不重名', () => {
    for (const group of Object.values(OMP_SUBCOMMAND_GROUPS)) {
      expect(BUILTIN_SLASH_COMMANDS.some((cmd) => cmd.name === group.command)).toBe(true)
      expect(i18n.global.t(group.aboutKey, {}, { locale: 'zh-CN' })).not.toBe(group.aboutKey)
      expect(i18n.global.t(group.aboutKey, {}, { locale: 'en' })).not.toBe(group.aboutKey)

      const names = new Set<string>()
      for (const item of group.subcommands) {
        expect(names.has(item.name)).toBe(false)
        names.add(item.name)
        expect(item.args).not.toMatch(/\n/)
        expect(i18n.global.t(item.usageKey, {}, { locale: 'zh-CN' })).not.toBe(item.usageKey)
        expect(i18n.global.t(item.usageKey, {}, { locale: 'en' })).not.toBe(item.usageKey)
      }
    }
  })

  it('mcp 覆盖 help 输出的核心子命令', () => {
    const names = OMP_SUBCOMMAND_GROUPS.mcp.subcommands.map((item) => item.name)
    for (const expected of ['add', 'list', 'remove', 'test', 'enable', 'disable', 'reconnect', 'reload', 'help']) {
      expect(names).toContain(expected)
    }
  })

  it('memory / session / fast 等带子命令的内置命令均有二级清单', () => {
    for (const parent of ['memory', 'session', 'fast']) {
      const group = OMP_SUBCOMMAND_GROUPS[parent]
      expect(group.subcommands.length).toBeGreaterThan(0)
      expect(group.subcommands.every((item) => item.usageKey.startsWith('omp.'))).toBe(true)
    }
  })

  it('goal / loop / plan 二级清单覆盖 omp 19.8 的子命令与门禁参数', () => {
    const goal = OMP_SUBCOMMAND_GROUPS.goal.subcommands.map((item) => item.name)
    for (const expected of ['set', 'show', 'pause', 'resume', 'drop', 'budget']) expect(goal).toContain(expected)
    const loop = OMP_SUBCOMMAND_GROUPS.loop.subcommands.map((item) => item.name)
    for (const expected of ['off', '--until', '--while']) expect(loop).toContain(expected)
    const plan = OMP_SUBCOMMAND_GROUPS.plan.subcommands.map((item) => item.name)
    for (const expected of ['on', 'off']) expect(plan).toContain(expected)
  })
})

describe('use-slash-commands 二级语境', () => {
  const commands = ref(BUILTIN_SLASH_COMMANDS)

  function contextOf(draft: string) {
    const state = useSlashCommands(ref(draft), commands)
    return state
  }

  it('「/loop --」按前缀过滤门禁参数，「/loop 20」自由参数收起二级', () => {
    const state = contextOf('/loop --')
    expect(state.sub.value?.command).toBe('loop')
    expect(state.sub.value?.items.map((item) => item.name)).toEqual(['--until', '--while'])
    expect(contextOf('/loop 20').sub.value).toBeNull()
    expect(contextOf('/goal p').sub.value?.items.map((item) => item.name)).toEqual(['pause'])
  })

  it('「/plan o」过滤出 on/off，「/plan off」只剩 off，自由需求文本收起二级', () => {
    expect(contextOf('/plan ').sub.value?.items.map((item) => item.name)).toEqual(['on', 'off'])
    expect(contextOf('/plan o').sub.value?.items.map((item) => item.name)).toEqual(['on', 'off'])
    expect(contextOf('/plan off').sub.value?.items.map((item) => item.name)).toEqual(['off'])
    expect(contextOf('/plan 重构登录').sub.value).toBeNull()
  })

  it('「/mcp + 空格」进入二级提示，展示全部子命令', () => {
    const state = contextOf('/mcp ')
    expect(state.sub.value).not.toBeNull()
    expect(state.sub.value?.command).toBe('mcp')
    expect(state.sub.value?.items.length).toBe(OMP_SUBCOMMAND_GROUPS.mcp.subcommands.length)
    expect(state.visible.value).toBe(true)
  })

  it('继续输入按子命令名前缀过滤', () => {
    const state = contextOf('/mcp ad')
    expect(state.sub.value?.items.map((item) => item.name)).toEqual(['add'])
  })

  it('未知子命令前缀 / 无清单父命令 / 多行草稿不进入二级', () => {
    expect(contextOf('/mcp xyz').sub.value).toBeNull()
    expect(contextOf('/model ').sub.value).toBeNull()
    expect(contextOf('/mcp \nadd').sub.value).toBeNull()
    // 无清单父命令保持一级行为：空格后退出补全
    expect(contextOf('/model ').visible.value).toBe(false)
  })

  it('自由参数与双空格收起二级菜单', () => {
    // 双空格：已越过子命令位置
    expect(contextOf('/mcp  ').sub.value).toBeNull()
    expect(contextOf('/mcp  ').visible.value).toBe(false)
    // 已选完子命令继续写参数（含尾部空格）
    expect(contextOf('/mcp add ').sub.value).toBeNull()
    expect(contextOf('/mcp add x').sub.value).toBeNull()
    // 未加空格前仍正常过滤
    expect(contextOf('/mcp add').sub.value?.items.map((item) => item.name)).toEqual(['add'])
  })

  it('中文输入法首字符「、」自动纠正为「/」', () => {
    const draft = ref('、mcp ')
    const state = useSlashCommands(draft, commands)
    expect(draft.value).toBe('/mcp ')
    expect(state.sub.value?.command).toBe('mcp')

    // 正文中间的顿号不受影响
    const text = ref('今天、明天')
    useSlashCommands(text, commands)
    expect(text.value).toBe('今天、明天')
  })

  it('接受子命令回填「/mcp add 」，接受一级命令回填「/mcp 」', () => {
    const draft = ref('/mcp ')
    const state = useSlashCommands(draft, commands)
    state.accept(0)
    expect(draft.value).toBe('/mcp add ')

    const firstDraft = ref('/mc')
    const first = useSlashCommands(firstDraft, commands)
    const target = first.matches.value.findIndex((cmd) => cmd.name === 'mcp')
    first.accept(target)
    expect(firstDraft.value).toBe('/mcp ')
  })

  it('Esc 关闭后保持，草稿再编辑即重新唤起', () => {
    const draft = ref('/mcp ')
    const state = useSlashCommands(draft, commands)
    expect(state.visible.value).toBe(true)

    state.handleKeydown(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(state.visible.value).toBe(false)

    draft.value = '/mcp a'
    expect(state.visible.value).toBe(true)
  })

  it('键盘上下移动在二级列表内循环', () => {
    const state = useSlashCommands(ref('/mcp '), commands)
    const total = state.sub.value?.items.length ?? 0
    state.move(-1)
    expect(state.index.value).toBe(total - 1)
    state.move(1)
    expect(state.index.value).toBe(0)
  })
})

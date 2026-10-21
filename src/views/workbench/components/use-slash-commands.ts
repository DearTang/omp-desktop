/**
 * 输入框斜杠命令补全：草稿整体是「/命令名」时进入一级补全；
 * 「/父命令 + 空格」且该命令在二级清单（ompSubcommands.ts）中时进入二级提示，
 * 直接展示子命令与中文用法，继续输入可按子命令名模糊过滤。
 * 交互约定对齐 omp 终端：输入 / 打开、↑↓ 移动、Tab/Enter 接受、Esc 关闭。
 *
 * 过滤用模糊匹配（utils/slash-fuzzy.ts）而非前缀匹配：技能名是长 kebab 串，
 * 前缀匹配等于逼用户背名字开头。空 token（刚输入 /）时仍按来源分组的上报顺序，
 * 避免一打开菜单就被分数重排。
 *
 * 一级清单：会话建立后以 omp 上报的真实清单为准（内置 + 技能 + 扩展 + MCP 提示词）；
 * 二级清单：静态目录维护（随 omp 升级更新），避免让 omp 把整段 help 打进会话。
 */
import { computed, ref, watch, type Ref } from 'vue'
import type { OmpSlashCommand } from '@/api/omp/types'
import { commandSourceRank } from '@/config/ompCommands'
import { OMP_SUBCOMMAND_GROUPS, type OmpSubcommandGroup } from '@/config/ompSubcommands'
import { rankSlashCommands, type SlashCommandHit } from '@/utils/slash-fuzzy'

/** 菜单最多展示条数（超出滚动查看）：内置 41 + 技能 80+ 条，放宽到 120 并用滚动兜住剩余 */
const MAX_ITEMS = 120

/** SlashCommandMenu 与未来 combobox 宿主共享的稳定 DOM id 生成规则。 */
export function slashCommandListboxId(id = 'slash-command-listbox'): string {
  return id
}

export function slashCommandOptionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${Math.max(0, Math.trunc(index))}`
}

/** 二级提示语境：父命令 + 当前已命中的子命令列表 */
export interface SlashSubContext {
  command: string
  aboutKey: string
  items: OmpSubcommandGroup['subcommands']
}

/** 按来源排序（同来源保持 omp 上报顺序，保证菜单分组顺序与键盘索引一致） */
export function sortBySource(commands: OmpSlashCommand[]): OmpSlashCommand[] {
  return commands
    .map((command, index) => ({ command, index }))
    .sort((left, right) => {
      const diff = commandSourceRank(left.command.source) - commandSourceRank(right.command.source)
      return diff !== 0 ? diff : left.index - right.index
    })
    .map((entry) => entry.command)
}

export function useSlashCommands(draft: Ref<string>, commands: Ref<OmpSlashCommand[]>) {
  /** null = 不在一级补全语境（含空草稿、已带参数、多行文本） */
  const token = computed(() => {
    const match = /^\/(\S*)$/.exec(draft.value)
    return match ? match[1].toLowerCase() : null
  })

  /**
   * 二级提示语境：「/mcp 」「/mcp ad」这类「/父命令 空格 子前缀」单行草稿。
   * 收起规则：父命令不在清单、子命令过滤无命中（用户在敲自由参数）、
   * 参数段含任何空白（「/mcp  」双空格、「/mcp add 」已选完子命令在写参数）。
   *
   * 这里刻意仍用前缀过滤、不跟一级共用模糊匹配：二级是十几条短名字，前缀无歧义；
   * 模糊会让 `/mcp ad` 把 reload（段内含 "ad"）也捞进来，反而挡在 add 前面。
   */
  const sub = computed<SlashSubContext | null>(() => {
    const text = draft.value
    if (text.includes('\n') || text.includes('\t')) return null
    const spaceAt = text.indexOf(' ')
    if (spaceAt <= 1) return null
    const group = OMP_SUBCOMMAND_GROUPS[text.slice(1, spaceAt).toLowerCase()]
    if (!group) return null
    const argText = text.slice(spaceAt + 1)
    if (/[\s]/.test(argText)) return null
    const token = argText.toLowerCase()
    const items = group.subcommands.filter((item) => !token || item.name.toLowerCase().startsWith(token))
    if (items.length === 0) return null
    return { command: group.command, aboutKey: group.aboutKey, items }
  })

  /**
   * 未截断的完整命中（已排序）：命中总数与展示列表同源，
   * 免得两处各跑一次匹配。空 token 走来源分组顺序，不参与打分。
   */
  const ranked = computed<SlashCommandHit[]>(() => {
    const current = token.value
    if (current === null) return []
    if (!current) return sortBySource(commands.value)
    return rankSlashCommands(commands.value, current)
  })

  /** 命中总数（未截断）：菜单底部提示用 */
  const matchCount = computed(() => ranked.value.length)

  const matches = computed(() => ranked.value.slice(0, MAX_ITEMS))

  /**
   * 关闭状态记录「关闭时的草稿」：Esc / 接受后保持关闭，
   * 草稿一旦再变化（继续输入、删改）即重新唤起——比布尔量更适合「关了又想再开」的输入流。
   */
  const dismissedAt = ref('')
  const index = ref(0)
  const visible = computed(
    () => dismissedAt.value !== draft.value && (matches.value.length > 0 || sub.value !== null),
  )

  /** 当前生效的条目数：二级面板优先（两个语境不会同时展示） */
  function activeCount(): number {
    return sub.value ? sub.value.items.length : matches.value.length
  }

  watch(
    () => draft.value,
    () => {
      index.value = 0
    },
  )

  /** 中文输入法下首字符「、」是「/」的高频误触：立即纠正，让补全照常唤起（仅首字符，不影响正文里的顿号） */
  watch(
    draft,
    (text) => {
      if (text.startsWith('、')) draft.value = `/${text.slice(1)}`
    },
    { flush: 'sync', immediate: true },
  )

  function move(step: number): void {
    const total = activeCount()
    if (!total) return
    index.value = (index.value + step + total) % total
  }

  /** 接受补全：一级回填「/命令 」，二级回填「/mcp 子命令 」（参数位置留空格，与 omp 一致） */
  function accept(target = index.value): void {
    const context = sub.value
    if (context) {
      const item = context.items[target]
      if (!item) return
      draft.value = `/${context.command} ${item.name} `
      dismissedAt.value = draft.value
      return
    }
    const command = matches.value[target]
    if (!command) return
    draft.value = `/${command.name} `
    dismissedAt.value = draft.value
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

  return { matches, matchCount, index, visible, sub, accept, move, handleKeydown }
}

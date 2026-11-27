/**
 * 输入框斜杠命令补全：**光标所在位置**的「/命令名」进入一级补全；
 * 「/父命令 + 空格」且该命令在二级清单（ompSubcommands.ts）中时进入二级提示，
 * 直接展示子命令与中文用法，继续输入可按子命令名模糊过滤。
 * 交互约定对齐 omp 终端：输入 / 打开、↑↓ 移动、Tab/Enter 接受、Esc 关闭。
 *
 * token 以**光标**为锚点（与 omp 的 `lL()` 同构：`(?:^|\s)\/([^\s/]*)$`），
 * 不再要求整段草稿就是一个 `/命令`：先写问题、再回到开头补 `/`，或在第二行
 * 起 `/`，都必须出菜单。未传光标时退化为「草稿末尾」，老调用方行为不变。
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

/** 补全语境在草稿里的区间：`start` 是 `/` 的下标，`end` 是光标（token 结束处） */
interface TokenSpan {
  start: number
  end: number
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

/**
 * @param cursor 光标位置（textarea.selectionStart）。缺省或非有限值 = 草稿末尾。
 *   只在**光标之前**找 token：光标落在正文中间时，后面的文字不该影响命中。
 */
export function useSlashCommands(
  draft: Ref<string>,
  commands: Ref<OmpSlashCommand[]>,
  cursor?: Ref<number | null>,
  composing?: Ref<boolean>,
) {
  /**
   * 光标位置（已钳制到草稿长度）：所有语境判定都以它为右边界。
   * 缺省或非有限值 = 草稿末尾（兼容未接线光标的调用方）。
   */
  const caret = computed(() => {
    const text = draft.value
    const raw = cursor?.value
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return text.length
    return Math.min(Math.max(0, Math.trunc(raw)), text.length)
  })

  /** null = 光标前没有「/命令名」片段（含已带参数、正文里没有斜杠） */
  const token = computed<(TokenSpan & { query: string }) | null>(() => {
    const end = caret.value
    const before = draft.value.slice(0, end)
    // 与 omp 的 lL() 同构：前导必须是行首或空白（`a/b` 这种路径/分数不算命令），
    // 命令名段不含 `/`——路径里的 `/api/govern/x` 只把最后一段当命令名。
    const match = /(^|\s)\/([^\s/]*)$/.exec(before)
    if (!match) return null
    return {
      query: match[2].toLowerCase(),
      start: match.index + match[1].length,
      end,
    }
  })

  /**
   * 二级提示语境：「/mcp 」「/mcp ad」这类「/父命令 空格 子前缀」。
   * 收起规则：父命令不在清单、子命令过滤无命中（用户在敲自由参数）、
   * 参数段含任何空白（「/mcp  」双空格、「/mcp add 」已选完子命令在写参数）。
   *
   * 这里刻意仍用前缀过滤、不跟一级共用模糊匹配：二级是十几条短名字，前缀无歧义；
   * 模糊会让 `/mcp ad` 把 reload（段内含 "ad"）也捞进来，反而挡在 add 前面。
   */
  const subToken = computed<(TokenSpan & SlashSubContext) | null>(() => {
    const end = caret.value
    const before = draft.value.slice(0, end)
    // 父命令段用 +\S：多一个空格（「/mcp  」「/mcp add x」）就整体不匹配——
    // 与旧实现「参数段含任何空白即收起二级」同义，但不再假设草稿从第 0 位开始。
    const match = /(^|\s)\/(\S+)\s(\S*)$/.exec(before)
    if (!match) return null
    const group = OMP_SUBCOMMAND_GROUPS[match[2].toLowerCase()]
    if (!group) return null
    const argText = match[3]
    const token = argText.toLowerCase()
    const items = group.subcommands.filter((item) => !token || item.name.toLowerCase().startsWith(token))
    if (items.length === 0) return null
    return {
      command: group.command,
      aboutKey: group.aboutKey,
      items,
      start: match.index + match[1].length,
      end,
    }
  })

  const sub = computed<SlashSubContext | null>(() => {
    const current = subToken.value
    if (!current) return null
    return { command: current.command, aboutKey: current.aboutKey, items: current.items }
  })

  /**
   * 未截断的完整命中（已排序）：命中总数与展示列表同源，
   * 免得两处各跑一次匹配。空 token 走来源分组顺序，不参与打分。
   */
  const ranked = computed<SlashCommandHit[]>(() => {
    const current = token.value
    if (current === null) return []
    if (!current.query) return sortBySource(commands.value)
    return rankSlashCommands(commands.value, current.query)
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

  /**
   * 程序改写草稿后应写回的光标位置（接受补全、顿号自动纠正都会重写整段草稿）。
   * 宿主在 accept / handleKeydown 之后读它并写回 textarea（v-model 回写是异步的，
   * 必须等 nextTick，所以位置由本 composable 记账，而不是让宿主从 DOM 反推）。
   * null = 没有待处理的位置。
   */
  const caretAfterAccept = ref<number | null>(null)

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

  /** 行首顿号纠正成斜杠（中文输入法把 `/` 打成「、」的高频误触）。 */
  function fixLeadingDunhao(text: string): boolean {
    if (!text.startsWith('、')) return false
    draft.value = `/${text.slice(1)}`
    return true
  }

  /**
   * 中文输入法下首字符「、」是「/」的高频误触：立即纠正，让补全照常唤起（仅首字符，不影响正文里的顿号）。
   *
   * 纠正是**程序改写**整段草稿：ElInput 换掉 textarea 的原生值时光标必然落到末尾
   * （它的 useCursor 只绑 input 元素，textarea 走不到恢复分支）。不记账光标位置的话，
   * 「先写内容、再回到开头补 /」会变成光标跳到末尾 + token 变成「/内容」查无命中、
   * 菜单当场收起——先写好正文再补命令，这条路径必须留住光标。
   *
   * 只认「行首刚敲下一个字符」（previous 就是插入前的草稿，长度只差 1）：粘贴、
   * 快照恢复、优化回填都是程序写稿，它们的首字符可能本来就是顿号，光标不能挪。
   *
   * **输入法组合期间必须跳过**：textarea 的 v-model 在组合中会持续更新，此时程序
   * 改值会被输入法随后的组合提交覆盖，草稿里留下「/、」两条（用户可见的鬼影）。
   * 组合结束后由下面的 composing 监听补一次纠正。
   */
  watch(
    draft,
    (text, previous) => {
      if (composing?.value) return
      if (!fixLeadingDunhao(text)) return
      if (text.slice(1) === previous) caretAfterAccept.value = 1
    },
    { flush: 'sync', immediate: true },
  )

  if (composing) {
    watch(composing, (active) => {
      if (active) return
      // 组合结束：浏览器会把组合文本写回 textarea，并可能补一次 input（由上面的
      // watch 处理）。排到微任务里再纠正一次，覆盖「不补 input」的实现差异。
      void Promise.resolve().then(() => {
        if (fixLeadingDunhao(draft.value)) caretAfterAccept.value = 1
      })
    })
  }

  function move(step: number): void {
    const total = activeCount()
    if (!total) return
    index.value = (index.value + step + total) % total
  }

  /** 只替换 token 区间，草稿其余部分原样保留（在先写问题、后补命令的场景里这是必需的） */
  function replaceSpan(span: TokenSpan, text: string): void {
    const next = `${draft.value.slice(0, span.start)}${text}${draft.value.slice(span.end)}`
    draft.value = next
    dismissedAt.value = next
    caretAfterAccept.value = span.start + text.length
  }

  /** 接受补全：一级回填「/命令 」，二级回填「/mcp 子命令 」（参数位置留空格，与 omp 一致） */
  function accept(target = index.value): void {
    const context = subToken.value
    if (context) {
      const item = context.items[target]
      if (!item) return
      replaceSpan(context, `/${context.command} ${item.name} `)
      return
    }
    const command = matches.value[target]
    const span = token.value
    if (!command || !span) return
    replaceSpan(span, `/${command.name} `)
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

  return { matches, matchCount, index, visible, sub, accept, move, handleKeydown, caretAfterAccept }
}

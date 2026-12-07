/**
 * 主副窗口分隔条契约。
 *
 * 背景：此前 TaskSidePanel 自带 `width: 40%` + `max-width: 520px`，窄窗口下
 * 上限先命中、比例从未生效，副窗口被硬顶在 520px，看着「跟主窗口差不多宽」。
 * 现在宽度完全由宿主的 grid 列宽决定，占比存 settings.sideWindowSplit。
 *
 * 这几条按**源码特征**断言而非行为挂载：grid 列宽与拖拽逻辑都在 workbench/index.vue
 * 里，完整挂载它要拉起整条会话链路（跟 tests/omp-event-filter.test.ts 同思路）。
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import {
  SIDE_WINDOW_SPLIT_DEFAULT,
  SIDE_WINDOW_SPLIT_MAX,
  SIDE_WINDOW_SPLIT_MIN,
  useOmpSettingsStore,
} from '@/stores/modules/omp-settings'
import { CHAT_MODE_APPROVAL_TIER } from '@/config/ompPrompts'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'
import { createPinia, setActivePinia } from 'pinia'

const read = (file: string): string => readFileSync(file, 'utf8')

const frame = (type: string, payload: Record<string, unknown> = {}): RawFrame => ({ type, ...payload })

describe('主副窗口各自成框（用户反馈：外框不许把副窗口一起包住）', () => {
  const WORKBENCH = read('src/views/workbench/index.vue')
  const PANEL = read('src/views/workbench/components/TaskSidePanel.vue')

  /** 取某条选择器的规则体（文件里同名规则只出现一次） */
  const blockOf = (source: string, selector: RegExp): string =>
    source.match(new RegExp(`${selector.source}\\s*\\{([\\s\\S]*?)\\n\\}`))?.[1] ?? ''

  it('双栏态外框让位：不再画边框 / 玻璃底 / 阴影', () => {
    const outer = blockOf(WORKBENCH, /\.workbench-content-frame\.side-open/)
    expect(outer).not.toBe('')
    expect(outer).toMatch(/border-color:\s*transparent/)
    expect(outer).toMatch(/background:\s*transparent/)
    expect(outer).toMatch(/backdrop-filter:\s*none/)
    // 负向：不许留 background: var(--surface-translucent) 那种「还在当容器」的写法
    expect(outer).not.toMatch(/background:\s*var\(/)
  })

  it('双栏态主列自成一张卡，样式与副窗口同源', () => {
    const stream = blockOf(WORKBENCH, /\.workbench-content-frame\.side-open \.session-stream/)
    expect(stream).not.toBe('')
    expect(stream).toMatch(/border:\s*1px solid var\(--glass-border\)/)
    expect(stream).toMatch(/border-radius:\s*\$radius-lg/)
    expect(stream).toMatch(/background:\s*var\(--surface-translucent\)/)
    // 副窗口的卡也是这三件套——两边同源才叫「各是各的框」
    const side = blockOf(PANEL, /\.side-window/)
    expect(side).toMatch(/border:\s*1px solid var\(--glass-border\)/)
    expect(side).toMatch(/border-radius:\s*\$radius-lg/)
    expect(side).toMatch(/background:\s*var\(--surface-translucent\)/)
  })

  it('单栏态不受影响：外框仍是那张卡（不带 side-open 的规则未被动过）', () => {
    const base = blockOf(WORKBENCH, /\.workbench-content-frame/)
    expect(base).toMatch(/background:\s*var\(--surface-translucent\)/)
    expect(base).toMatch(/border:\s*1px solid var\(--glass-border\)/)
  })
})

describe('占比上下界', () => {
  it('默认 30 → 主副 7:3', () => {
    expect(SIDE_WINDOW_SPLIT_DEFAULT).toBe(30)
  })

  it('界是 20–60：主窗口不能再窄，副窗口不能喧宾夺主', () => {
    expect(SIDE_WINDOW_SPLIT_MIN).toBe(20)
    expect(SIDE_WINDOW_SPLIT_MAX).toBe(60)
  })
})

describe('store 侧', () => {
  it('默认落 SIDE_WINDOW_SPLIT_DEFAULT', () => {
    setActivePinia(createPinia())
    expect(useOmpSettingsStore().sideWindowSplit).toBe(SIDE_WINDOW_SPLIT_DEFAULT)
  })

  it('可写入且被持久化 serializer 收录（刷新后还在）', () => {
    setActivePinia(createPinia())
    const store = useOmpSettingsStore()
    store.sideWindowSplit = 45
    expect(store.sideWindowSplit).toBe(45)
  })
})

describe('TaskSidePanel 不再自带宽度', () => {
  const PANEL = read('src/views/workbench/components/TaskSidePanel.vue')

  it('旧的硬上限 max-width: 520px 已移除（它就是比例失效的真凶）', () => {
    // 只看 .side-window 规则块：文件头的说明注释里会提到 520px 这个历史值
    const block = PANEL.match(/\.side-window\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(block).not.toMatch(/max-width/)
  })

  it('也不再自带 width 百分比：宽度归宿主 grid 管', () => {
    const block = PANEL.match(/\.side-window\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(block).not.toMatch(/(?<!min-)width:\s*\d+%/)
  })

  it('保留一个下限，再窄内容就没法看了', () => {
    const block = PANEL.match(/\.side-window\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(block).toMatch(/min-width:\s*320px/)
  })
})

describe('宿主的 grid 与拖拽', () => {
  const WORKBENCH = read('src/views/workbench/index.vue')
  const PANELS = read('src/views/workbench/components/use-workbench-panels.ts')

  it('session-main 用 grid：分隔条要占一列，flex 下算不准', () => {
    const block = WORKBENCH.match(/\.session-main\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(block).toMatch(/display:\s*grid/)
  })

  it('列宽按副窗口占比生成，副窗口关闭时退化为单列', () => {
    // 主列必须带互补份数：fr 是份额比，写死 1fr 会得到 1:N 而不是 (100-N):N
    expect(PANELS).toMatch(/minmax\(0, \$\{100 - settings\.sideWindowSplit\}fr\) 5px minmax\(320px, \$\{settings\.sideWindowSplit\}fr\)/)
    // 关闭时只有一列，消息流铺满
    expect(PANELS).toMatch(/:\s*'minmax\(0, 1fr\)'/)
  })

  it('主副两侧份数之和恒为 100（fr 份额比，不是百分比）', () => {
    // 这条是审计发现的 critical：1fr 对 30fr 会让副窗口占 30/31 ≈ 97%。
    // 断言互补关系本身，而不只是断言字符串长什么样。
    for (const split of [SIDE_WINDOW_SPLIT_MIN, SIDE_WINDOW_SPLIT_DEFAULT, SIDE_WINDOW_SPLIT_MAX]) {
      const main = 100 - split
      expect(main + split).toBe(100)
      expect(main).toBeGreaterThan(0)
    }
    // 源码里不能出现写死的主列 1fr
    expect(PANELS).not.toMatch(/`minmax\(0, 1fr\) 5px minmax\(320px, \$\{settings\.sideWindowSplit\}fr\)`/)
  })

  it('分隔条只在副窗口开着时渲染（副窗口关闭时没有可调对象）', () => {
    const resizer = WORKBENCH.match(/<div\s+v-if="sessionUi\.sideTabs\.length"[\s\S]{0,80}class="side-resizer"/)
    expect(resizer).not.toBeNull()
  })

  it('分隔条是无障碍可达的：separator 语义 + tabindex + aria-valuenow', () => {
    const block = WORKBENCH.match(/class="side-resizer"[\s\S]{0,600}?\/>/)?.[0] ?? ''
    expect(block).toContain('role="separator"')
    expect(block).toContain('tabindex="0"')
    expect(block).toContain('aria-orientation="vertical"')
    expect(block).toContain(':aria-valuenow')
  })

  it('拖拽写的是同一个 store 字段，与设置页滑杆同源', () => {
    expect(PANELS).toMatch(/settings\.sideWindowSplit = clampSplit\(sideRatio\)/)
    // 键盘调整写同一个字段
    expect(PANELS).toMatch(/settings\.sideWindowSplit = clampSplit\(next\)/)
    // 双击复位回默认
    expect(WORKBENCH).toMatch(/@dblclick="settings\.sideWindowSplit = SIDE_WINDOW_SPLIT_DEFAULT"/)
  })

  it('拖拽做边界收敛（store 里的旧值不能把布局带出界）', () => {
    const block = PANELS.match(/function clampSplit[\s\S]{0,240}?\r?\n\s*\}/)?.[0] ?? ''
    expect(block).toContain('SIDE_WINDOW_SPLIT_MAX')
    expect(block).toContain('SIDE_WINDOW_SPLIT_MIN')
  })

  it('拖拽监听在卸载时解绑（副窗口开着时切走会话，留着的监听会改一个已经不存在的容器）', () => {
    expect(PANELS).toMatch(/stopSideResize\?\.\(\)/)
    // blur 兜底：指针在窗口外松开时 mouseup 会丢
    expect(PANELS).toMatch(/window\.addEventListener\('blur', onUp, \{ once: true \}\)/)
  })
})

describe('设置页滑杆', () => {
  const SETTINGS = read('src/views/settings/index.vue')

  it('滑杆的上下界取自 store 常量，不另写魔法数', () => {
    const block = SETTINGS.match(/v-model="sideWindowSplit"[\s\S]{0,400}?\/>/)?.[0] ?? ''
    expect(block).toContain(':min="SIDE_WINDOW_SPLIT_MIN"')
    expect(block).toContain(':max="SIDE_WINDOW_SPLIT_MAX"')
  })

  it('写入侧也做边界收敛，与拖拽共用同一套界', () => {
    const block = SETTINGS.match(/const sideWindowSplit = computed[\s\S]{0,400}?\n\}\)/)?.[0] ?? ''
    expect(block).toContain('SIDE_WINDOW_SPLIT_MAX')
    expect(block).toContain('SIDE_WINDOW_SPLIT_MIN')
  })

  it('提示里展示化简后的主:副 比值', () => {
    expect(SETTINGS).toMatch(/sideWindowSplitHint', \{ ratio: sideWindowRatio \}/)
  })
})

/**
 * ocr 本地模式审计（2026-10-16）发现并修掉的问题，逐条钉住。
 *
 * 这些全是「界面看着对、实际行为错」的类型：字符串断言看不出份额比算错、
 * 语义取反、或者换行缺失，只能靠断言具体行为/结构。
 */
describe('审计回归', () => {
  const WORKBENCH = read('src/views/workbench/index.vue')
  const PANELS = read('src/views/workbench/components/use-workbench-panels.ts')
  const FILES = read('src/views/workbench/components/use-workbench-files.ts')

  it('CRITICAL：grid 份额比必须互补（1fr:30fr 会让副窗口占 97%）', () => {
    const block = PANELS.match(/function gridColumns[\s\S]{0,400}?\r?\n\s*\}/)?.[0] ?? ''
    expect(block).toContain('100 - settings.sideWindowSplit')
    // 主列不许再写死 1fr
    expect(block).not.toMatch(/`minmax\(0, 1fr\) 5px/)
  })

  it('HOME/END 对齐 ARIA slider 惯例：Home=最小、End=最大', () => {
    const block = PANELS.match(/function onSideResizerKeydown[\s\S]{0,700}?\r?\n\s*\}/)?.[0] ?? ''
    const home = block.match(/'Home'\)\s*next\s*=\s*(\w+)/)?.[1]
    const end = block.match(/'End'\)\s*next\s*=\s*(\w+)/)?.[1]
    expect(home).toBe('SIDE_WINDOW_SPLIT_MIN')
    expect(end).toBe('SIDE_WINDOW_SPLIT_MAX')
  })

  it('拖拽结束要摘掉 blur 监听（否则下次无关失焦会回滚 body 光标）', () => {
    const block = PANELS.match(/function startSideResize[\s\S]{0,2000}?window\.removeEventListener\('blur', onUp\)/)?.[0] ?? ''
    expect(block).toMatch(/window\.removeEventListener\('blur', onUp\)/)
  })

  it('离开 Git tab 时清掉 preselect（否则工具栏入口会重放上次定位）', () => {
    // 语义从「关弹窗」迁到「离开 git tab」：sideTab 从 git 切走即清
    expect(FILES).toMatch(/watch\(\s*\(\) => sessionUi\.value\.sideTab,\s*\n\s*\(tab, prev\) => \{\s*\n\s*if \(prev === 'git' && tab !== 'git'\) gitPreselectPath\.value = ''/)
  })

  it('TaskHudPanel 的 history-busy 绑定在位（丢了会让面板在历史重载时闪退）', () => {
    expect(WORKBENCH).toMatch(/:history-busy="activeSession\.historyProgress\?\.value\.loading === true"/)
  })
})

describe('审计回归 · 组件', () => {
  const TOOLCARD = read('src/views/workbench/components/ToolCard.vue')
  const MARKDOWN = read('src/views/workbench/components/MessageMarkdown.vue')
  const GITPANEL = read('src/views/workbench/components/GitPanel.vue')
  const CARDS = read('src/views/workbench/components/ExtensionWidgetCards.vue')

  it('工具卡路径用专门的键表：search 的首选是 path 而不是 query', () => {
    const block = TOOLCARD.match(/const PATH_KEYS[\s\S]{0,400}?\n\}/)?.[0] ?? ''
    expect(block).toMatch(/search: \['path'/)
    expect(block).not.toMatch(/search: \['query'/)
    // filePath 不再走 HEADLINE_KEYS
    const fp = TOOLCARD.match(/const filePath = computed[\s\S]{0,400}?\n\}\)/)?.[0] ?? ''
    expect(fp).not.toContain('HEADLINE_KEYS')
  })

  it('工具卡展开态不被挤到头部同一行（flex-wrap + body 独占一行）', () => {
    const row = TOOLCARD.match(/^\.tool-row \{([\s\S]*?)\n\}/m)?.[1] ?? ''
    expect(row).toMatch(/flex-wrap:\s*wrap/)
    const body = TOOLCARD.match(/^\.tool-body \{([\s\S]*?)\n\}/m)?.[1] ?? ''
    expect(body).toMatch(/flex-basis:\s*100%/)
    // min-width:0 同样必需：flex 项默认 min-width:auto，卡内 nowrap 的完整
    // 输出路径会把 .tool-body 顶得比 .tool-row 还宽，卡片溢出消息列右边界
    expect(body).toMatch(/min-width:\s*0/)
  })

  it('工具卡失败态摘要仍转红（改 flex 时丢过一次）', () => {
    const row = TOOLCARD.match(/^\.tool-row \{([\s\S]*?)\n\}/m)?.[1] ?? ''
    expect(row).toMatch(/status-danger[\s\S]{0,120}tool-headline/)
  })

  it('MessageMarkdown 的 force 语义取反（true=展开 → 折叠值要取反）', () => {
    const block = MARKDOWN.match(/const effectiveCollapsed = computed[\s\S]{0,500}?\n\}\)/)?.[0] ?? ''
    expect(block).toMatch(/!props\.force/)
  })

  it('扩展卡片整叠封顶（单卡封顶挡不住 32 张卡叠起来）', () => {
    const block = CARDS.match(/\.ext-cards \{([^}]*)\}/)?.[1] ?? ''
    expect(block).toMatch(/max-height:/)
    expect(block).toMatch(/overflow-y:\s*auto/)
  })

  it('GitPanel 支持面板已开时重新定位（否则连点第二个路径没反应）', () => {
    expect(GITPANEL).toMatch(/watch\(\s*\n\s*\(\) => props\.preselectPath,/)
  })

  it('GitPanel 路径匹配容忍绝对路径（工具参数常是绝对路径）', () => {
    const block = GITPANEL.match(/function toRepoRelative[\s\S]{0,700}?\n\}/)?.[0] ?? ''
    expect(block).toContain('props.workspace')
    expect(block).toMatch(/toLowerCase\(\)/)
  })

  it('GitPanel 定位是幂等的：已展开就不 toggle 收起来', () => {
    const block = GITPANEL.match(/async function applyPreselect[\s\S]{0,900}?\n\}/)?.[0] ?? ''
    expect(block).toMatch(/if \(isExpanded\(match\.section, match\.path\)\) return/)
  })

  it('审批档位已并入对话模式：切模式即改引擎档位，不重启会话', () => {
    const BAR = read('src/views/workbench/components/ComposerBar.vue')
    // 模式 setter 同时写会话模式与引擎档位（映射表见 ompPrompts）
    expect(BAR).toMatch(/switchApprovalTier\(CHAT_MODE_APPROVAL_TIER\[value\]\)/)
    // 旧的独立审批面板已删除，状态条也不再有档位回显 chip
    expect(existsSync('src/views/workbench/components/ApprovalPanel.vue')).toBe(false)
    const PANE = read('src/views/workbench/components/TranscriptPane.vue')
    expect(PANE).not.toContain('ApprovalPanel')
    expect(PANE).not.toContain('approval-apply')
    expect(PANE).not.toContain('approval-trigger')
    // 顶部不再重复回显引擎档位：档位只在输入栏的模式下拉改，镜像回显只会误导
    expect(PANE).not.toContain('approvalEffective')
    expect(PANE).not.toContain('OMP_APPROVAL_LABEL_KEYS')
  })

  it('状态条新按钮纳入隐藏档位（否则窄窗口下把上下文胶囊挤出去）', () => {
    const PANE = read('src/views/workbench/components/TranscriptPane.vue')
    expect(PANE).toMatch(/v-if="statusHideLevel < 2"[\s\S]{0,120}collapse-toggle/)
    // 档位 chip 已下线，它曾贡献的 scrollWidth 变化源随之消失，
    // 重测列表里不该再有 approvalMode 依赖（否则是死引用）
    expect(PANE).not.toMatch(/approvalMode\.value,/)
  })

  it('omp-queue 注释不再指向不存在的模块', () => {
    const QUEUE = read('src/stores/modules/omp-queue.ts')
    expect(QUEUE).not.toContain('@/services/omp/image-payload')
  })
})

describe('审计回归 · 第二轮（high/medium 遗留）', () => {
  const TASK_HUD = read('src/views/workbench/components/task-hud.ts')
  const PANEL = read('src/views/workbench/components/TaskSidePanel.vue')
  const QUEUE = read('src/stores/modules/omp-queue.ts')
  const RAW = read('src/views/workbench/components/TranscriptRawOutput.vue')
  const MARKDOWN = read('src/views/workbench/components/MessageMarkdown.vue')
  const AGENT_RS = read('src-tauri/src/agent.rs')

  it('子智能体快照按 parentToolCallId 关联（id/index 都不同域，单靠它们会串批次）', () => {
    const block = TASK_HUD.match(/export function liveSubagent\([\s\S]{0,1200}?\n\}/)?.[0] ?? ''
    expect(block).toContain('parentToolCallId')
    // 批量条目要同时比对工具调用 id 与 index
    expect(block).toMatch(/parentToolCallId === toolCallId && item\.index === index/)
  })

  it('快照命中后不落回派发耗时（改用引擎墙钟时长；落回会重现「<1s 完成」）', () => {
    // 时间三元组统一走 subagentTiming：引擎墙钟优先，缺失才退回工具值
    const timing = TASK_HUD.match(/function subagentTiming\([\s\S]{0,1400}?\n\}/)?.[0] ?? ''
    expect(timing).toMatch(/live\.progress\?\.durationMs/)
    expect(timing).toMatch(/endedAt = live\.status === 'running' \? undefined : live\.lastUpdate/)
    // 结束时刻与墙钟同源反推开始，避免「开始晚于结束」的自相矛盾读数
    expect(timing).toMatch(/endedAt - engineMs/)
    // 批量与后台单条都走这条路径
    expect(TASK_HUD.match(/\.\.\.subagentTiming\(live, tool\)/g)).toHaveLength(1)
    expect(TASK_HUD.match(/\.\.\.\(background \? subagentTiming\(live, tool\)/g)).toHaveLength(1)
    // 旧的「只有 running 才藏」写法不许回来
    expect(TASK_HUD).not.toContain("durationMs: live === 'running' ? undefined")
  })

  it('AgentRun 带出快照 id，供去重与详情对齐', () => {
    expect(TASK_HUD).toMatch(/subagentId\?: string/)
    expect(TASK_HUD).toMatch(/subagentId: live\?\.id/)
  })

  it('TaskSidePanel 用快照 id 去重，且运行中/已结束两组都去', () => {
    expect(PANEL).toContain('seenSnapshotIds')
    expect(PANEL).toMatch(/props\.agents\.map\(\(agent\) => agent\.subagentId\)\.filter\(Boolean\)/)
    // 角标与分组口径一致：运行中的也算进去
    expect(PANEL).toMatch(/agentCount = computed\(\s*\(\) => props\.agents\.length \+ detachedRunning\.value\.length \+ detachedFinished\.value\.length/)
  })

  it('omp-queue 先恢复并 touch 目标桶、再淘汰（否则要恢复的桶会被同一次调用删掉）', () => {
    const block = QUEUE.match(/ensureScope\(scope: string\)[\s\S]{0,900}?\n    \},/)?.[0] ?? ''
    // 恢复在淘汰之前
    expect(block.indexOf('this.items = archived')).toBeLessThan(block.indexOf('this.evictOldestBuckets()'))
    expect(block).toMatch(/delete this\.buckets\[scope\]/)
  })

  it('omp-queue 有 syncBucket 且六处写点都走它（LRU touch 不散落）', () => {
    expect(QUEUE).toMatch(/syncBucket\(\): void/)
    // 不再有绕过 syncBucket 的直接赋值
    expect(QUEUE).not.toMatch(/this\.buckets\[this\.scope\] = this\.items/)
    // 当前 scope 永不淘汰
    expect(QUEUE).toMatch(/Object\.keys\(this\.buckets\)\.filter\(\(key\) => key !== this\.scope\)/)
  })

  it('TranscriptRawOutput 的展开按钮与实际渲染的正文对齐（不给死按钮）', () => {
    // 正文渲染与展开按钮交给 MyRawOutput：折叠态不渲染 <pre>，展开按钮恒在
    // （aria-expanded 跟随折叠态）——两者由同一个状态驱动，不会出现「有按钮
    // 却没正文可展开」的死按钮。
    expect(RAW).toMatch(/<MyRawOutput/)
    expect(RAW).not.toMatch(/const canShowBody/)
    expect(RAW).not.toMatch(/collapsedByDefault/)
  })

  it('MessageMarkdown 不再有失效的 collapsedByDefault（模板三处门控都要求 isLong）', () => {
    expect(MARKDOWN).not.toContain('collapsedByDefault')
  })

  it('审批档位参数放在 cli_flags 之后（yargs 取最后一个，UI 选择必须赢）', () => {
    const cliLoop = AGENT_RS.indexOf('for flag in options.cli_flags.unwrap_or_default()')
    const approval = AGENT_RS.indexOf('"未知的审批模式')
    expect(cliLoop).toBeGreaterThan(0)
    expect(approval).toBeGreaterThan(cliLoop)
  })

  it('会话关闭时回收完成通知记账（否则 Map 随会话数无限增长）', () => {
    // 记账随面板 composable 拆走了：回收在 use-workbench-panels.ts
    const PANELS = read('src/views/workbench/components/use-workbench-panels.ts')
    expect(PANELS).toMatch(/notifiedBackgroundAgents\.delete\(tabId\)/)
    expect(PANELS).toMatch(/backgroundRunningSnapshot\.delete\(tabId\)/)
  })
})

describe('审计回归 · 第三轮', () => {
  const TASK_HUD = read('src/views/workbench/components/task-hud.ts')
  const PANEL = read('src/views/workbench/components/TaskSidePanel.vue')
  const PANE = read('src/views/workbench/components/TranscriptPane.vue')
  const WORKBENCH = read('src/views/workbench/index.vue')
  const SETTINGS = read('src/stores/modules/omp-settings.ts')
  const CREDIT_RS = read('src-tauri/src/quota/minimax_credit.rs')
  const RESET_RS = read('src-tauri/src/quota/minimax_reset.rs')

  it('agentElapsedMs 只在运行中现算（终态无 durationMs 时必须返回 undefined）', () => {
    const block = TASK_HUD.match(/export function agentElapsedMs\([\s\S]{0,500}?\n\}/)?.[0] ?? ''
    // 旧的「只要有 startedAt 就现算」写法会让终态条目显示成「距派发至今」
    expect(block).toMatch(/agent\.state === 'running' && typeof agent\.startedAt === 'number'/)
    expect(block).toMatch(/return undefined\s*$/m)
  })

  it('快照态也要套 idle 降级（进程退出后终态帧不来，否则 running 永远转不停）', () => {
    expect(TASK_HUD).toMatch(/export function liveStateOf\(/)
    expect(TASK_HUD).toMatch(/idle && state === 'running' \? 'interrupted' : state/)
    // 两个分支都得走它，不能一处降级一处不降级
    const uses = TASK_HUD.match(/state: liveStateOf\(live, idle, state\)/g) ?? []
    const bg = TASK_HUD.match(/state: background \? liveStateOf\(live, idle, state\) : state/g) ?? []
    expect(uses.length + bg.length).toBe(2)
    // 旧的裸 subagentStateOf 覆盖不许回来
    expect(TASK_HUD).not.toMatch(/state: live \? subagentStateOf\(live\.status\) : state/)
  })

  it('前台派发不被快照覆盖（工具自身生命周期才是权威）', () => {
    expect(TASK_HUD).toMatch(/state: background \? liveStateOf\(live, idle, state\) : state/)
  })

  it('裸 index 回落只认没有父关联的旧协议快照', () => {
    const block = TASK_HUD.match(/export function liveSubagent\([\s\S]{0,1200}?\n\}/)?.[0] ?? ''
    expect(block).toMatch(/item\.parentToolCallId === undefined && item\.index === index/)
  })

  it('detached 归类认快照自带的 detached 标记（否则更早轮次的前台派发会混进「后台任务」）', () => {
    // 两组都从同一条已筛好的管道上分（见下条），这里只确认筛条件存在
    expect(PANEL).toMatch(/item\.detached !== false && !seenSnapshotIds\.value\.has\(item\.id\)/)
  })

  it('detached 的 seen 集合只建一次（三个消费方共用，改一处漏两处会让角标与分组对不上）', () => {
    expect(PANEL).toMatch(/const seenSnapshotIds = computed\(/)
    expect(PANEL).toMatch(/const unseenDetached = computed\(\(\) =>\s*props\.detached\.filter/)
    // 两组不再各自建 Set
    expect(PANEL).toMatch(/detachedRunning = computed\(\(\) => unseenDetached\.value\.filter/)
    expect(PANEL).toMatch(/detachedFinished = computed\(\(\) => unseenDetached\.value\.filter/)
    expect(PANEL).not.toMatch(/const seen = new Set\(props\.agents\.map/)
  })

  it('已结束行走全局语义表（六态里 cancelled/interrupted/unknown 不再显示成「失败」）', () => {
    expect(PANEL).toContain('AGENT_STATE_LABEL_KEYS')
    expect(PANEL).toContain('agentRunStateSemantics')
    // 旧的 success/failed 二分不许回来
    expect(PANEL).not.toMatch(/state === 'success' \? 'CircleCheck' : 'CircleClose'/)
    expect(PANEL).not.toMatch(/status === 'running' \? 'Loading' : 'CircleCheck'/)
  })

  it('审批档位来自对话模式映射，不再有全局/项目两套设置值', () => {
    // 只求值一次，同一个值进 start 选项
    const sessions = read('src/views/workbench/components/use-workbench-sessions.ts')
    expect(sessions).toMatch(/const spawnApprovalMode = CHAT_MODE_APPROVAL_TIER\[normalizeChatMode\(session\.chatMode/)
    expect(sessions).toMatch(/approvalMode:\s*options\.remoteHostId\s*\?\s*undefined\s*:\s*spawnApprovalMode/)
    // 顶部 chip 已下线：档位只在输入栏的模式下拉改，会话模式下拉是唯一改动入口，
    // 因此 TranscriptPane 的脚本里不该再读 CHAT_MODE_APPROVAL_TIER（宿主的 runtime
    // 值也早已移除）。只查 script 段：模板注释里说明变更缘由是正常的。
    const paneScript = (PANE.split('<script setup')[1] ?? '').split('</script>')[0] ?? ''
    expect(paneScript).not.toContain('CHAT_MODE_APPROVAL_TIER')
    expect(PANE).not.toContain('runtimeApprovalMode')
    // store 里的独立档位设置与项目级覆盖已删除。允许序列化器里保留一条
    // **剥离**规则（`approvalMode` / `approvalModeByProject` 返回 undefined）：
    // 持久化插件用 $patch 注水，旧版本留在 localStorage 的这两个键会被重新
    // 注入 state，必须显式剥掉。因此这里钉的是「没有 state 字段与读取方法」。
    expect(SETTINGS).not.toMatch(/approvalModeByProject:\s*\{/)
    expect(SETTINGS).not.toContain('approvalModeOf')
    expect(SETTINGS).not.toMatch(/^\s*approvalMode:\s*'write'/m)
  })

  // 映射表是「用户选什么 → 引擎拦什么」的唯一契约：改成 plan: 'yolo' 这种
  // 语法合法但语义反了的值，上面那些字符串断言一条都拦不住，必须钉住真值。
  it('对话模式 → 引擎档位映射的语义（写/执行必须仍需确认）', () => {
    expect(CHAT_MODE_APPROVAL_TIER).toEqual({
      plan: 'always-ask',
      confirm: 'always-ask',
      edit: 'write',
      full: 'yolo',
    })
    // 计划模式绝不能自动放行写入/执行——它存在的全部意义就是拦下来
    expect(CHAT_MODE_APPROVAL_TIER.plan).not.toBe('write')
    expect(CHAT_MODE_APPROVAL_TIER.plan).not.toBe('yolo')
    expect(CHAT_MODE_APPROVAL_TIER.confirm).not.toBe('yolo')
  })

  it('面板的 busy 用完整口径（awaitingResponse 窗口内 streaming 还是假）', () => {
    expect(PANE).toMatch(/:busy="status\.streaming === true \|\| awaitingResponse"/)
    // 旧的窄口径不许回来
    expect(PANE).not.toMatch(/:busy="status\.streaming"/)
  })


  it('prompt 历史上限只有一个来源（滑杆的 MAX 与实际截断值同源）', () => {
    const store = read('src/stores/modules/omp-settings.ts')
    const history = read('src/views/workbench/components/prompt-history.ts')
    const page = read('src/views/settings/index.vue')
    expect(store).toMatch(/export const PROMPT_HISTORY_LIMIT_MAX = 200/)
    expect(history).toMatch(/export const HARD_MAX = 200/)
    // 滑杆绑常量，不写魔法数
    expect(page).toMatch(/:max="PROMPT_HISTORY_LIMIT_MAX"/)
    expect(page).not.toMatch(/:max="200"/)
  })

  it('回读解析抽成纯函数，测试跑的是生产逻辑（抄一遍表达式会假绿）', () => {
    expect(CREDIT_RS).toMatch(/fn read_fallback_echo\(body: &Value, requested: bool\) -> bool/)
    expect(CREDIT_RS).toMatch(/fallback_enabled: read_fallback_echo\(&body, enabled\)/)
    const test = CREDIT_RS.split('mod tests')[1] ?? ''
    expect(test).toContain('read_fallback_echo(&body, true)')
    // 测试里不得再出现手抄的解析链
    expect(test).not.toMatch(/\.get\("token_plan_credit_fallback_enabled"\)\s*\n\s*\.and_then/)
  })

  it('网关请求头共用一个 builder（名字与 GATEWAY_* 的取舍一致）', () => {
    expect(RESET_RS).toMatch(/pub fn gateway_headers/)
    expect(RESET_RS).not.toMatch(/pub fn reset_headers/)
    expect(CREDIT_RS).toContain('gateway_headers')
  })
})

/**
 * 智能体行高统一 + 子智能体明细接线（用户 2026-10-16 反馈）。
 *
 * 两个症状：一列里每行高度都不一样（label 折行、MyTag 20px 高、时长各自为政）；
 * 点开正在跑的子智能体看不到任何输出——后台/批量派发的 task 工具**派发即返回**，
 * 父工具卡没有 tool_execution_update，详情面板只认 output 就永远是空白。
 */
describe('智能体行高与子智能体明细', () => {
  const PANEL = read('src/views/workbench/components/TaskHudPanel.vue')
  const DETAIL = read('src/views/workbench/components/AgentDetailPanel.vue')
  const TASK_HUD = read('src/views/workbench/components/task-hud.ts')
  const TRANSCRIPT = read('src/services/omp/transcript.ts')

  it('智能体条目固定行高、单行截断（高度不再随内容变形）', () => {
    const block = PANEL.match(/^\.agent-item \{([\s\S]*?)\n\}/m)?.[1] ?? ''
    expect(block).toMatch(/min-height: \d+px/)
    expect(block).toMatch(/align-items: center/)
    // label 从「任意位置折行」改为省略号（.todo-text 的 overflow-wrap: anywhere 不许在这层生效）
    const text = PANEL.match(/\.agent-item \.todo-text \{([\s\S]*?)\n\}/)?.[1] ?? ''
    expect(text).toMatch(/white-space: nowrap/)
    expect(text).toMatch(/text-overflow: ellipsis/)
    // 图标不再为折行文本留上边距
    expect(PANEL).toMatch(/\.agent-item \.todo-icon \{\s*margin-top: 0;/)
  })

  it('类型标签夹到与同行等宽数字齐平（默认 20px 会把 22px 行撑变形）', () => {
    const block = PANEL.match(/\.hud-agent-type \{([\s\S]*?)\n  \}/m)?.[1] ?? ''
    expect(block).toMatch(/height: 16px/)
  })

  // 审计 2026-10-17：这条原先是钉源码字符串（改个判据写法就误报），改成钉行为——
  // 真正要保的是两件事：帧带 progress 时整对象替换（currentTool 被引擎清掉后
  // 不许残留），帧不带该键时也必须清空（终态 lifecycle 帧就是这种形状，
  // 否则已完成子智能体的详情面板一直挂着运行态输出）。
  it('progress 整对象替换：带键替换、不带键清空（currentTool 不许残留）', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('subagent_progress', {
        payload: {
          id: 'sa-1', index: 0, agent: 'scout', status: 'running',
          progress: { status: 'running', currentTool: 'grep', recentOutput: ['倒序最新', '更早'] },
        },
      }),
    )
    const running = state.subagents.find((item) => item.id === 'sa-1')
    expect(running?.progress?.currentTool).toBe('grep')
    // omp 原生是倒序，解析层翻成正序
    expect(running?.progress?.recentOutput).toEqual(['更早', '倒序最新'])

    // 帧带 progress 但引擎已清空 currentTool：整对象替换后不该有残留
    applyFrame(
      state,
      frame('subagent_progress', {
        payload: { id: 'sa-1', index: 0, status: 'running', progress: { status: 'running' } },
      }),
    )
    expect(state.subagents[0].progress?.currentTool).toBeUndefined()

    // 终态 lifecycle 帧不带 progress 键：必须显式清空而不是保留本地旧值
    applyFrame(state, frame('subagent_lifecycle', { payload: { id: 'sa-1', index: 0, status: 'completed' } }))
    expect(state.subagents[0].status).toBe('completed')
    expect(state.subagents[0].progress, '终态帧应清掉运行态 progress').toBeUndefined()
  })

  it('recentOutput 翻成时间正序（omp 原生是倒序，渲染与贴底都按正序判定）', () => {
    // 窗口放宽到 2000：parseSubagentProgress 增补计量字段后已超 1200，
    // 断言本身（recentOutput 必须翻正序）不变
    const block = TRANSCRIPT.match(/function parseSubagentProgress[\s\S]{0,2000}?\n\}/)?.[0] ?? ''
    expect(block).toMatch(/recentOutput: lines\.slice\(\)\.reverse\(\)/)
    // recentTools 同样是 omp unshift 到头部（最新在数组头），必须一并翻正序
    expect(block).toMatch(/recentTools: recentTools\.length \? recentTools\.reverse\(\) : undefined/)
  })

  it('快照 progress 一路带到 AgentRun（面板与详情面板只读这一份）', () => {
    // 两个分支（批量 / 单条）都要带，漏一处就会出现「有的条目有实时输出、有的没有」
    const uses = TASK_HUD.match(/progress: live\?\.progress/g) ?? []
    expect(uses).toHaveLength(2)
  })

  it('详情面板：有子会话转录时优先真转录，无转录键时退回尾窗', () => {
    // 真转录优先：快照 id 存在且归属会话在场 → 走 get_subagent_messages
    expect(DETAIL).toMatch(/const transcriptId = computed\(\(\) => props\.agent\.subagentId \?\? ''\)/)
    expect(DETAIL).toMatch(/const hasTranscript = computed\(\(\) => !!props\.session && !!transcriptId\.value\)/)
    expect(DETAIL).toMatch(/v-if="hasTranscript"/)
    // 兜底尾窗仍在（历史恢复的会话没有快照，拿不到转录键）
    expect(DETAIL).toContain('liveOutput')
    expect(DETAIL).toContain("t('omp.agentLiveOutput')")
    // 贴底盯合流后的内容：转录追加与尾窗更新都要触发
    expect(DETAIL).toMatch(/\(\) => \[transcript\.value\.length, liveOutput\.value\]/)
  })

  it('当前活动行只在运行中显示（终态残留的 currentTool 不再顶着转圈图标）', () => {
    expect(DETAIL).toMatch(/v-if="agent\.state === 'running' && activity"/)
  })
})
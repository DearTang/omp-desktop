import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { execSync } from 'node:child_process'
import { mount } from '@vue/test-utils'
import { ref } from 'vue'
import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'
import type { OmpSlashCommand } from '@/api/omp/types'
import SlashCommandMenu from '@/views/workbench/components/SlashCommandMenu.vue'
import {
  slashCommandListboxId,
  slashCommandOptionId,
  useSlashCommands,
} from '@/views/workbench/components/use-slash-commands'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

/**
 * 全仓按行扫描源码。
 *
 * 用 `git ls-files` 拿列表时它返回的是**索引**内容：文件在工作区被删掉后
 * 仍留在列表里，直接 readFileSync 会 ENOENT 让用例崩在一个与被测行为无关的地方。
 * 这里按磁盘实际存在的文件过滤（未提交的新文件同样能扫到）。
 */
function scanSourceLines(visit: (file: string, line: string, lineNo: number) => void): void {
  const files = execSync('git ls-files src', { encoding: 'utf8' })
    .trim()
    .split('\n')
    .filter((file) => file && existsSync(resolve(ROOT, file)))
  for (const file of files) {
    readFileSync(resolve(ROOT, file), 'utf8')
      .split(/\r?\n/)
      .forEach((line, index) => visit(file, line, index + 1))
  }
}

function templateOf(source: string): string {
  const start = source.indexOf('<template>')
  const styleAt = source.indexOf('<style', start)
  const end = source.lastIndexOf('</template>', styleAt)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

function styleOf(source: string): string {
  const start = source.indexOf('<style')
  expect(start, '未找到 <style> 段').toBeGreaterThanOrEqual(0)
  const end = source.indexOf('</style>', start)
  expect(end).toBeGreaterThan(start)
  return source.slice(start, end)
}

/** 只在 <style> 段里找选择器：模板里的 class="..." 会抢在真规则前面命中 */
function cssBlock(source: string, selector: string): string {
  const style = styleOf(source)
  const selectorAt = style.indexOf(selector)
  expect(selectorAt, `未找到样式 ${selector}`).toBeGreaterThanOrEqual(0)
  const openAt = style.indexOf('{', selectorAt)
  let depth = 0
  for (let index = openAt; index < style.length; index += 1) {
    if (style[index] === '{') depth += 1
    if (style[index] === '}') {
      depth -= 1
      if (depth === 0) return style.slice(openAt + 1, index)
    }
  }
  throw new Error(`样式 ${selector} 缺少结束括号`)
}

function command(name: string, source = 'builtin', aliases: string[] = []): OmpSlashCommand {
  return { name, aliases, description: `${name} description`, hint: '', subcommands: [], source }
}

describe('核心 UI 可访问性源码契约', () => {
  it('子智能体计数在输入栏运行时长右边（图标+数字）；两处优化提示词都用 MagicStick', () => {
    // 计数已从每问小结行搬进输入栏：小结行一回合结束就定格，数字会变成
    // 上一轮的历史读数；输入栏才是「这一轮还在跑」的现场。
    const row = read('src/views/workbench/components/MessageRow.vue')
    const rowTemplate = templateOf(row)
    expect(rowTemplate).not.toContain('agent-chip')
    expect(rowTemplate).not.toContain('runningAgents')

    const composer = read('src/views/workbench/components/ComposerBar.vue')
    const composerTemplate = templateOf(composer)
    // 两枚芯片只展示「图标 + 数字」，挂在 liveTurn 上随回合隐现
    expect(composerTemplate).toContain('<MyIcon name="Robot" class="live-count-icon is-busy is-pulse" />')
    expect(composerTemplate).toContain('<MyIcon name="Terminal" class="live-count-icon is-busy is-pulse" />')
    expect(composerTemplate).toContain('{{ liveRunCounts.agents }}')
    expect(composerTemplate).toContain('{{ liveRunCounts.terminal }}')

    expect(composer).not.toContain('agent-badge')
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    expect(pane).not.toContain('status-tool-btn')
    expect(pane).not.toContain('open-agent')

    const source = read('src/views/workbench/components/ComposerBar.vue')
    const template = templateOf(source)

    const optimizeBtn = template.match(/<button\b[^>]*class="tool-btn optimize-btn"[\s\S]*?<\/button>/)?.[0]
    expect(optimizeBtn).toBeDefined()
    expect(optimizeBtn).toContain('<MyIcon name="MagicStick"')

    // 优化提示词有**两处**：会话输入框与欢迎页页脚，图标必须一致。
    // 上一版只改了会话那处，欢迎页仍是 Sparkle，肉眼几乎看不出差别——
    // 两者都是四角星芒，只有放大才看得出一个是断开的十字、一个是实心星。
    // 这里全仓扫，改一处漏一处就会红。
    const users: string[] = []
    scanSourceLines((file, line, lineNo) => {
      if (line.includes('<MyIcon name="Sparkle"')) users.push(`${file}:${lineNo}`)
    })
    expect(users, `仍有优化按钮用着 Sparkle：${users.join(', ')}`).toEqual([])
  })

  it('窄屏会隐藏文字的控件仍有可访问名称', () => {
    const composer = read('src/views/workbench/components/ComposerBar.vue')
    const workbench = read('src/views/workbench/index.vue')
    const picker = read('src/views/workbench/components/ModelPicker.vue')

    expect(composer).toMatch(/class="tool-btn mode-btn"[\s\S]{0,120}:aria-label=/)
    expect(workbench).toMatch(/class="footer-tool-btn mode-btn"[\s\S]{0,120}:aria-label=/)
    expect(workbench).toMatch(/class="project-picker"[^>]*:aria-label="currentProjectName"/)
    expect(picker).toMatch(/class="picker-trigger"[\s\S]{0,120}:aria-label=/)
    expect(composer).toMatch(/class="tool-btn"[^>]*:aria-label="t\('omp\.attachFiles'\)"/)
    expect(composer).toMatch(/class="tool-btn rule-btn"[\s\S]{0,140}:aria-label="t\('omp\.sessionRulePanelTitle'\)"/)
    expect(composer).toMatch(/:placeholder="t\('omp\.thinking'\)"\s+:aria-label="t\('omp\.thinking'\)"/)
    expect(composer).toMatch(/class="send-btn"[\s\S]{0,180}:aria-label="t\('omp\.send'\)"/)
  })

  it('会话规则入口在输入框控制条上，紧挨优化提示词', () => {
    const composer = read('src/views/workbench/components/ComposerBar.vue')
    const composerTemplate = templateOf(composer)
    const transcript = read('src/views/workbench/components/TranscriptPane.vue')
    const workbench = read('src/views/workbench/index.vue')

    // 位置：优化提示词之后（两者同属「这轮怎么发出去」这一组）
    const optimizeAt = composerTemplate.indexOf('class="tool-btn optimize-btn"')
    const ruleAt = composerTemplate.indexOf('class="tool-btn rule-btn"', optimizeAt)
    expect(optimizeAt).toBeGreaterThan(-1)
    expect(ruleAt).toBeGreaterThan(optimizeAt)

    // 图标 + 角标：挂载条数为 0 时不显示角标
    expect(composerTemplate).toMatch(
      /<button[\s\S]*?class="tool-btn rule-btn"[\s\S]*?<MyIcon name="Collection" \/>[\s\S]*?v-if="attachedRuleCount > 0"/,
    )
    expect(composerTemplate).toContain("t('omp.sessionRulePanelTitle')")

    // 消息流状态条那份已经搬走：按钮、prop、emit 三样都不许留在 TranscriptPane
    expect(transcript).not.toContain('omp.sessionRulePanelTitle')
    expect(transcript).not.toContain("'open-memories'")
    expect(transcript).not.toContain('ruleCount')

    // 宿主把规则条数与开面板动作接到输入框上
    expect(workbench).toContain(':rule-count="attachedRuleCount"')
    // 显示状态收进 session-ui-state 后，开面板动作走 sessionUi.memoriesOpen；
    // 这里守的是「宿主仍然把入口接到输入框上」，不是具体绑定写法。
    expect(workbench).toMatch(/@open-memories="[^"]*memoriesOpen = true"/)
  })

  it('智能体入口不使用 User / Ai / Cpu，详情与计数统一 Robot', () => {
    // 当前智能体入口是输入栏计数、右侧详情 tab 与详情面板头；侧栏已不再保留
    // 独立「Agent 管理」行。全仓扫描只拦实际存在且与智能体相关的旧图标。
    //
    // Cpu 也在黑名单里（它和 User/Ai 一样容易被当成人形图标用），但有两处
    // 合法占用：模型选择器触发按钮、设置页「内置 omp 供应商」来源标记。
    // 这两处与智能体无关，按「文件 + 行内容特征」精确放行——特征串只覆盖
    // 这一种写法，该文件里将来新出现的 name="Cpu" 照旧报红。
    // （原先按 文件:行号 放行，并发会话在文件里插几行就把白名单整片打飞：
    //  行号会漂，语义不会。）
    const cpuAllowlist: Array<{ file: string; match: RegExp }> = [
      { file: 'src/views/workbench/components/ModelPicker.vue', match: /name="Cpu"\s+class="picker-trigger-icon"/ },
      { file: 'src/views/settings/components/ModelsPanel.vue', match: /entry\.kind === 'omp'[\s\S]*name="Cpu"/ },
    ]
    const stale: string[] = []
    scanSourceLines((file, line, lineNo) => {
      if (!/name="(User|UserFilled|Ai|Cpu)"/.test(line)) return
      if (cpuAllowlist.some((entry) => entry.file === file && entry.match.test(line))) return
      stale.push(`${file}:${lineNo}: ${line.trim()}`)
    })
    expect(stale, `智能体入口仍在用 User / Ai / Cpu：\n${stale.join('\n')}`).toEqual([])

    // 输入栏计数、右侧详情 tab 与详情面板头保持一致；消息流本身不再放智能体入口。
    expect(read('src/views/workbench/components/ComposerBar.vue')).toContain(
      '<MyIcon name="Robot" class="live-count-icon is-busy is-pulse" />',
    )
    expect(read('src/views/workbench/components/TaskSidePanel.vue')).toContain("icon: 'Robot'")
    expect(read('src/views/workbench/components/MessageRow.vue')).not.toContain('name="Robot"')
    expect(read('src/views/workbench/components/TranscriptPane.vue')).not.toContain('name="Robot"')
    expect(read('src/views/workbench/components/AgentDetailPanel.vue')).toContain('<MyIcon name="Robot" class="agent-head-icon"')
  })

  it('快捷键入口在侧栏顶排主题切换右侧，项目栏与会话底栏都不再放一份', () => {
    const workbench = read('src/views/workbench/index.vue')
    const workbenchTemplate = templateOf(workbench)
    const sidebar = read('src/layouts/WorkbenchSidebar.vue')
    const sidebarTemplate = templateOf(sidebar)
    const composer = read('src/views/workbench/components/ComposerBar.vue')

    // 位置：侧栏顶排工具组里紧跟主题切换，其后才是用量统计 / 回收站 / 设置
    const themeAt = sidebarTemplate.indexOf('globalStore.toggleTheme()')
    const popoverAt = sidebarTemplate.indexOf('<MyPopover', themeAt)
    const usageAt = sidebarTemplate.indexOf("t('omp.usageTitle')", popoverAt)
    expect(themeAt).toBeGreaterThan(-1)
    expect(popoverAt).toBeGreaterThan(themeAt)
    expect(usageAt).toBeGreaterThan(popoverAt)

    // 纯图标按钮必须有可访问名（MyIcon 也带 label，tooltip 之外多一道保险）
    expect(sidebarTemplate).toContain(':aria-label="t(\'omp.shortcuts\')"')
    expect(sidebarTemplate).toContain('<MyIcon name="Unknown" :label="t(\'omp.shortcuts\')" />')
    expect(sidebar).toContain('const shortcutRows = computed(')
    expect(sidebar).toContain('.shortcut-list {')

    // 项目栏与会话底栏都不许再留一份
    for (const [name, source, template] of [
      ['workbench', workbench, workbenchTemplate],
      ['ComposerBar', composer, templateOf(composer)],
    ] as const) {
      expect(source, name).not.toContain('shortcutRows')
      expect(source, name).not.toContain('omp.shortcutsHint')
      expect(source, name).not.toContain('.shortcut-list {')
      expect(template, name).not.toContain('<MyPopover')
    }
  })

  it('终端运行态：顶栏按钮叠运行点，dock 头部挂状态胶囊，三处回调都记账', () => {
    const workbench = read('src/views/workbench/index.vue')
    const workbenchTemplate = templateOf(workbench)
    const view = read('src/views/workbench/components/TerminalView.vue')
    const dock = read('src/views/workbench/components/TerminalDock.vue')

    // 按钮常驻（它的职责是开关面板），运行态叠在上面
    expect(workbenchTemplate).toContain("'is-running': terminalStore.runningCount > 0")
    expect(workbenchTemplate).toMatch(/class="project-tool-dot"[\s\S]{0,120}?data-motion="decorative"/)
    expect(cssBlock(workbench, '.project-tool-btn')).toContain('position: relative') // 运行点要钉在角上
    // 呼吸点走全仓共用的装饰动效开关（utilities.scss 的 [data-motion='decorative']），
    // 而不是自己再写一段 @media：两处记同一条规则，局部的还得靠层叠顺序赢全局的 !important
    expect(workbench).not.toContain('@media (prefers-reduced-motion: reduce)')

    // dock 头部：点开面板后唯一能确认「还在跑」的地方
    expect(dock).toContain('class="dock-running"')
    expect(dock).toContain('terminalStore.runningCount > 0')

    // PTY id 必须带实例序号：props.tabId 在多终端下是稳定的 `${ownerKey}#${seq}`，
    // 但「刷新页面」不递增 seq —— 重挂载的新实例会拿到同一个 tabId，旧实例晚到的
    // pty-exit 会打上来
    expect(view).toContain("const ptyId: string = `${props.tabId}#${(ptySeq += 1)}`")
    expect(view).not.toMatch(/\b(startPty|stopPty|resizePty|sendPtyInput)\(\s*props\.tabId/)
    // pty-output 与 pty-exit 两个监听器都得先按 ptyId 过滤。pty-output 那条
    // 还多判一个 `|| !terminal`（终端没建好时丢弃输出），所以不能按整行字面匹配，
    // 否则守卫一收紧测试就假红。断言「守卫出现两次」而不是「两次长得一模一样」。
    expect(view.match(/if \(payload\.tabId !== ptyId[^)]*\) return/g) ?? []).toHaveLength(2)

    // 起来 / pty-exit / 卸载三处都要记账：少一处就留下永久亮着的假运行点。
    // 账本键是 props.tabId（稳定），不是带实例序号的 ptyId——重挂载的新实例
    // 与旧实例 tabId 相同，账本必须认 tabId 才不会把两者混为一谈。
    // 断言「位置」而不是「出现次数」——合法的第四处（如 onDeactivated）不该把测试打红
    expect(view).toContain('terminalStore.markRunning(props.tabId, props.cwd, props.ownerKey)')
    const teardownAt = view.indexOf('function teardown()')
    const exitListenerAt = view.indexOf("listenChannel('pty-exit'")
    expect(teardownAt).toBeGreaterThan(-1)
    expect(exitListenerAt).toBeGreaterThan(teardownAt)
    // teardown 与退出监听各清一次账
    expect(view.slice(teardownAt, exitListenerAt)).toContain('terminalStore.markExited(props.tabId)')
    expect(view.slice(exitListenerAt)).toContain('terminalStore.markExited(props.tabId)')
    // 退出监听先于 startPty 注册，shell 秒退时退出事件会排在 startPty 响应之前：
    // 没有这道闩锁，随后的 markRunning 会把一个已经死掉的 PTY 登记成「运行中」，
    // 顶栏绿点此后再也灭不掉
    expect(view).toContain('let exitSeen = false')
    expect(view).toContain('exitSeen = true')
    // 闩锁必须真的挡在 markRunning 前面（中间允许有注释行）
    expect(view).toMatch(/if \(exitSeen\) return[\s\S]{0,80}?running = true[\s\S]{0,80}?terminalStore\.markRunning/)
  })

  it('待确认除指针图标外还带文字胶囊，不只靠颜色表意', () => {
    const source = read('src/layouts/components/SidebarSessionRow.vue')
    const template = templateOf(source)

    const awaiting = template.match(/<span class="wb-task-await">[\s\S]*?<\/span>\s*<\/span>/)?.[0]
    expect(awaiting).toBeDefined()
    // 指针图标带 is-pulse 呼吸（v1.28.0）：待确认是唯一要用户动手的状态，
    // 值得在余光里被看见。断言图标名与动效类并存，但**不**锁死属性顺序。
    expect(awaiting).toMatch(/<MyIcon name="Pointer"[^>]*class="[^"]*\bis-pulse\b/)
    expect(awaiting).toContain('class="wb-task-await-label"')
    expect(awaiting).toContain("t('omp.awaitingInputBadge')")

    // 胶囊不能只靠颜色：要有独立边框，圆角收成药丸
    const labelStyle = cssBlock(source, '.wb-task-await-label')
    expect(labelStyle).toMatch(/border:\s*1px solid/)
    expect(labelStyle).toMatch(/border-radius:\s*\$radius-full;/)
  })

  it('人格只在新建任务页选择，会话列表标签用主题底色且位于标题前', () => {
    // 会话内不再提供人格切换：omp 的 system prompt 启动后不可变，
    // 摆一个切了也不生效的控件只会骗用户「已经换人」
    const composer = read('src/views/workbench/components/ComposerBar.vue')
    expect(templateOf(composer)).not.toContain('PersonaChip')

    const source = read('src/layouts/components/SidebarSessionRow.vue')
    const template = templateOf(source)
    const personaAt = template.indexOf('class="wb-task-persona"')
    const titleAt = template.indexOf('class="wb-task-title"')
    expect(personaAt).toBeGreaterThan(-1)
    // 标签在标题前，作为第一层识别线索
    expect(personaAt).toBeLessThan(titleAt)

    // 底色走主题 token：外观（明暗 / 实心度 / 主题）变化时自动跟随，
    // 不写死色值；窄侧栏下靠限宽 + 省略保证标题不被挤没
    const personaStyle = cssBlock(source, '.wb-task-persona')
    expect(personaStyle).toContain('background: var(--bg-elevated);')
    expect(personaStyle).toMatch(/max-width:\s*68px;/)
    expect(personaStyle).toMatch(/text-overflow:\s*ellipsis;/)
  })

  it('会话主入口使用原生按钮并公开当前项、对象化结束会话标签与键盘焦点', () => {
    const source = read('src/layouts/components/SidebarSessionRow.vue')
    const template = templateOf(source)
    const mainButton = template.match(/<button\b[^>]*class="wb-task"[\s\S]*?>/)?.[0]
    const killButton = template.match(/<button\b[^>]*class="wb-task-kill"[\s\S]*?>/)?.[0]

    expect(mainButton).toBeDefined()
    expect(mainButton).toContain(':aria-current="!selectable && active ? \'page\' : undefined"')
    expect(mainButton).toContain(':aria-pressed="selectable ? selected : undefined"')
    expect(killButton).toBeDefined()
    expect(killButton).toContain(':aria-label="`${t(\'omp.killSession\')}: ${task.title}`"')

    const killStyle = cssBlock(source, '.wb-task-kill')
    expect(killStyle).toMatch(/width:\s*24px/)
    expect(killStyle).toMatch(/height:\s*24px/)
    expect(killStyle).toContain('focus-visible')
  })

  it('项目折叠头使用按钮并关联稳定面板，重复图标操作都有对象化名称', () => {
    const source = read('src/layouts/WorkbenchSidebar.vue')
    const template = templateOf(source)
    const groupButton = template.match(/<button\b[^>]*class="wb-group-title"[\s\S]*?>/)?.[0]
    const addButton = template.match(/<button\b[^>]*class="wb-group-add"[\s\S]*?>/)?.[0]

    expect(source).toContain('function projectPanelId(')
    expect(groupButton).toBeDefined()
    expect(groupButton).toContain(':aria-expanded="!projectsStore.isGroupCollapsed(group.cwd)"')
    expect(groupButton).toContain(':aria-controls="projectPanelId(group.cwd)"')
    expect(template).toContain('<div :id="projectPanelId(group.cwd)" class="wb-group-panel">')
    expect(addButton).toContain(':aria-label="`${t(\'omp.newSessionInProject\')}: ${group.project}`"')

    for (const label of ['omp.usageTitle', 'omp.recycleBin', 'menu.settings', 'omp.sidebarCollapse']) {
      expect(template).toContain(`:aria-label="t('${label}')"`)
    }
    expect(cssBlock(source, '.wb-group-title')).toContain('focus-visible')
    expect(cssBlock(source, '.wb-group-add')).toMatch(/width:\s*24px/)
    expect(cssBlock(source, '.wb-group-add')).toMatch(/height:\s*24px/)
  })

  it('项目头的会话数独立成框钉在 + 前，不再挤在项目名尾巴上', () => {
    const source = read('src/layouts/WorkbenchSidebar.vue')
    const template = templateOf(source)

    // 折叠按钮内部只留 类型徽标 + 项目名；计数移出，避免与名字糊成一片
    const titleButton = template.match(/<button\b[^>]*class="wb-group-title"[\s\S]*?<\/button>/)?.[0]
    expect(titleButton).toBeDefined()
    expect(titleButton).not.toContain('wb-group-count')

    // 顺序固定为 项目名 → 计数框 → +
    const nameAt = template.indexOf('class="wb-group-name"', template.indexOf('class="wb-group-title"'))
    const countAt = template.indexOf('class="wb-group-count"', nameAt)
    const addAt = template.indexOf('class="wb-group-add"', countAt)
    expect(nameAt).toBeGreaterThan(-1)
    expect(countAt).toBeGreaterThan(nameAt)
    expect(addAt).toBeGreaterThan(countAt)

    // 数字要「有一个框」：描边 + 圆角 + 固定最小宽高，且不被标题按钮的弹性宽度吞掉
    const countStyle = cssBlock(source, '.wb-group-count')
    expect(countStyle).toMatch(/border:\s*1px solid/)
    expect(countStyle).toMatch(/border-radius:\s*\$radius-full;/)
    expect(countStyle).toMatch(/min-width:\s*20px/)
    expect(countStyle).toMatch(/height:\s*16px/)
    expect(countStyle).toMatch(/flex-shrink:\s*0;/)

    // 计数框靠 margin-left:auto 顶到行尾，前提是组头真的铺满整行：
    // element-plus 把 el-dropdown 渲染成 inline-flex 的行向 flex 容器，
    // 子项只占内容宽时 auto 外边距无处可用，数字和 + 会被项目名带在左边。
    expect(cssBlock(source, '> :deep(.el-dropdown)')).toMatch(/display:\s*block;/)
    expect(cssBlock(source, '.wb-group-head')).toMatch(/width:\s*100%/)
  })

  it('项目标签是带描边的药丸，底色跟随外观主题色与界面实心度', () => {
    const source = read('src/layouts/WorkbenchSidebar.vue')
    // 选择器带 '{' 精确匹配到 chip 规则本身：'.wb-group-tag' 会先命中上一行的
    // '.wb-group-tags'（标签行的容器），断言会打到错的块上。
    const tagStyle = cssBlock(source, '.wb-group-tag {')

    // 独立描边：标签贴在玻璃侧栏上，没描边就只剩一块糊掉的底色
    expect(tagStyle).toMatch(/border:\s*1px solid var\(--glass-border\);/)
    // 底色随外观走：主题色相（--accent-hue）与界面实心度（--ui-solidity）都由
    // --surface-translucent 承载，换主题 / 拉不透明度时标签跟着变
    expect(tagStyle).toContain('background: var(--surface-translucent)')
    // 不再是固定实色：那样在壁纸模式下与玻璃侧栏叠成一块死灰，且不随设置变化
    expect(tagStyle).not.toContain('background: var(--bg-elevated)')
  })

  it('按标签视图的标签组标题同样带描边且跟随外观底色', () => {
    const source = read('src/layouts/WorkbenchSidebar.vue')
    // 同样是 '{' 精确匹配：'.wb-tag-title' 不会与别的规则撞名，但模板里的
    // class="wb-tag-title" 会抢在样式规则前命中，靠 cssBlock 只在 <style> 段里找避开。
    const tagTitleStyle = cssBlock(source, '.wb-tag-title {')

    // 此前 border: none + 透明底：标签名直接贴在玻璃侧栏上，分组头扫一眼看不出来
    expect(tagTitleStyle).toMatch(/border:\s*1px solid var\(--glass-border\);/)
    expect(tagTitleStyle).toContain('background: var(--surface-translucent)')
    // hover 走同族半透明令牌，不回落固定实色
    expect(tagTitleStyle).not.toContain('background: var(--bg-elevated)')
    // 折叠语义仍是按钮：描边不能把可聚焦性弄丢
    expect(tagTitleStyle).toContain('focus-visible')
  })

  it('待提交队列行只保留 编辑 / 立即执行 / 删除，排序改走拖动手柄与行级键盘', () => {
    const source = read('src/views/workbench/components/ComposerBar.vue')
    const template = templateOf(source)
    const queuePanel = template.slice(template.indexOf('class="composer-queue"'), template.indexOf('class="composer-images"'))

    // 追问/插话切换与上移下移按钮已下线：行内只剩三个图标操作
    expect(queuePanel).not.toContain('queue-behavior')
    expect(queuePanel).not.toContain('omp.queueUp')
    expect(queuePanel).not.toContain('omp.queueDown')
    expect(queuePanel).not.toContain('name="ArrowUp"')
    expect(queuePanel).not.toContain('name="ArrowDown"')
    expect(queuePanel).toContain('name="EditPen"')
    expect(queuePanel).toContain('name="VideoPlay"')
    expect(source).not.toContain('.queue-behavior {')

    // 编辑入口是图标按钮：名称必须对象化到具体那条待提交内容
    const editButton = queuePanel.match(/<button\b[^>]*class="queue-btn"[^>]*@click="startQueueEdit\(item\)"/)
    expect(editButton).not.toBeNull()
    expect(editButton?.[0]).toContain(':aria-label="`${t(\'omp.queueEdit\')}: ${queuePreview(item)}`"')

    // 顺序固定为 正文 → 编辑 → 立即执行 → 删除
    const textAt = queuePanel.indexOf('class="queue-text"')
    const editAt = queuePanel.indexOf('startQueueEdit(item)')
    const runAt = queuePanel.indexOf('runQueuedNow(item.id)')
    const removeAt = queuePanel.indexOf('queue.remove(item.id)')
    expect(textAt).toBeGreaterThan(-1)
    expect(editAt).toBeGreaterThan(textAt)
    expect(runAt).toBeGreaterThan(editAt)
    expect(removeAt).toBeGreaterThan(runAt)

    // 去掉上下移按钮后，键盘改序不能一起消失：MyDraggableList 的 keyboard 让整行可聚焦
    expect(queuePanel).toMatch(/<MyDraggableList[\s\S]*?handle-only[\s\S]*?keyboard[\s\S]*?>/)

    // 编辑态：独立对话框（行内编辑已下线——只有两行高、图片与附件只能看不能删）。
    // 对话框自带可命名的多行输入框与逐项删除能力，行内那套
    // （queue-edit / Enter-Save / Esc / blur-认-relatedTarget）随之全部移除。
    expect(queuePanel).not.toContain('class="queue-edit"')
    expect(queuePanel).toContain('<QueueEditDialog')
    expect(queuePanel).toContain('v-model:open="queueEditOpen"')

    const dialog = read('src/views/workbench/components/QueueEditDialog.vue')
    expect(dialog).toMatch(/<textarea\b/)
    expect(dialog).toContain(":aria-label=\"t('omp.queueEditTitle')\"")
    // 图片与附件都要能逐个删除
    expect(dialog).toContain('removeImage')
    expect(dialog).toContain('removeAttachment')
    // 也要能添加：原先只能删不能加，用户想补一个文件只能重发整条消息
    expect(dialog).toContain('addAttachments')
    expect(dialog).toContain('pickFiles(')
    // 添加与删除共用同一条判定口径（isImagePath）：对话框选的图片也要走多模态，
    // 而不是变成一行路径文本让模型自己再读一次文件
    expect(dialog).toContain('isImagePath(')
    // 保存要连带重建载荷：正文里的附件清单从 attachments 生成，两者不同步会发错文件
    const bar = read('src/views/workbench/components/ComposerBar.vue')
    expect(bar).toContain('queue.replaceAttachments(')
    expect(bar).toContain('const text = extras.buildMessage(body, session, { attachments: payload.attachments })')
    // 闸门放下后要主动补一次出队，否则消息卡在队列里发不出去
    expect(bar).toContain('watch(editingItem, (item, previous) => {')
  })

  it('产品名从侧栏页脚撤下，图形标识钉在侧栏顶排最左端', () => {
    const sidebar = read('src/layouts/WorkbenchSidebar.vue')
    const sidebarTemplate = templateOf(sidebar)
    const workbench = read('src/views/workbench/index.vue')

    // 页脚不再渲染产品名（图形标识搬走后，文字品牌整体退场）
    expect(sidebarTemplate).not.toContain("t('app.title')")
    expect(sidebarTemplate).toContain('class="wb-version"')
    expect(sidebar).not.toContain('.wb-brand {')

    // 标识是纯装饰：空 alt + aria-hidden，不占一个可聚焦的按钮位
    const mark = sidebarTemplate.match(/<img\b[^>]*class="wb-app-mark"[^>]*>/)?.[0]
    expect(mark).toBeDefined()
    expect(mark).toContain('alt=""')
    expect(mark).toContain('aria-hidden="true"')
    // 必须保持动态绑定：静态 src="/favicon.svg" 会被 Vite 资源插件接管，
    // 在 vitest（不提供 public 目录服务）下解析抛错，整个侧栏测试文件起不来
    expect(mark).toContain(':src="appMarkUrl"')
    expect(mark).not.toMatch(/\ssrc="\/favicon\.svg"/)
    expect(sidebar).toContain("const appMarkUrl = '/favicon.svg'")

    // 位置：在弹性占位与右侧工具组之前。
    // toolAt 必须从占位之后开始找：快捷键按钮也是 wb-tool-btn，且排在标识之前
    const barAt = sidebarTemplate.indexOf('class="wb-logo"')
    const markAt = sidebarTemplate.indexOf('class="wb-app-mark"')
    const flexAt = sidebarTemplate.indexOf('class="wb-logo-flex"')
    const toolAt = sidebarTemplate.indexOf('class="wb-tool-btn"', flexAt)
    expect(barAt).toBeGreaterThan(-1)
    expect(markAt).toBeGreaterThan(barAt)
    expect(flexAt).toBeGreaterThan(markAt)
    expect(toolAt).toBeGreaterThan(flexAt)

    // 尺寸不超过 26px 的工具键，顶排不会被标识撑高
    const markStyle = cssBlock(sidebar, '.wb-app-mark')
    expect(markStyle).toMatch(/width:\s*20px/)
    expect(markStyle).toMatch(/height:\s*20px/)
    expect(markStyle).toMatch(/flex-shrink:\s*0;/)

    // 顶排最小内容宽约 260px，而侧栏可拖到 220px（omp-settings 的默认值/下限）：
    // 不做收缩就会溢出并被外层 overflow:hidden 裁掉，窄侧栏下最右的按钮点不到。
    // 收缩块必须排在这条真规则之后——cssBlock 按首次文本匹配取块。
    //
    // 阈值 258px：容器查询比的是**内容盒**宽度，`.wb-sidebar` 宽 260px（默认值）
    // 时内容盒只有 259px（差 1px 是纵向滚动条占位）。写 259px 会让默认宽度下
    // 就命中收缩规则，品牌标识与页脚读数在正常宽度下全都不显示（实测过）。
    expect(cssBlock(sidebar, '.wb-sidebar')).toContain('container-type: inline-size')
    const narrow = sidebar.slice(sidebar.indexOf('@container sidebar (max-width: 258px)'))
    expect(narrow).toContain('display: none')
    expect(sidebar.indexOf('@container sidebar (max-width: 258px)')).toBeGreaterThan(
      sidebar.indexOf('.wb-app-mark {'),
    )

    // 标识只在侧栏顶排出现一处，别又落进主区项目栏
    expect(templateOf(workbench)).not.toContain('favicon.svg')
  })

  it('全部收起/展开是视图切换行里的自切换按钮，图标与名称跟着状态走', () => {
    const source = read('src/layouts/WorkbenchSidebar.vue')
    const template = templateOf(source)

    // 位置：.wb-view 内、分段控件之后（顶部工具行的按钮不在这个容器里）
    const viewAt = template.indexOf('class="wb-view"')
    const segAt = template.indexOf('class="wb-view-seg"')
    const buttonAt = template.indexOf('class="wb-tool-btn"', segAt)
    expect(viewAt).toBeGreaterThan(-1)
    expect(segAt).toBeGreaterThan(viewAt)
    expect(buttonAt).toBeGreaterThan(segAt)

    // 按项目与按标签两种视图都出现（各自折自己那一层），时间视图与空列表下不出现：
    // 空列表的 every() 恒真，会让按钮谎称「已全部收起」。
    expect(template).toContain('v-if="foldAllVisible"')
    expect(source).toContain('const foldAllVisible = computed')
    expect(source).toContain('const foldAllCollapsed = computed')
    expect(source).toContain('function toggleFoldAll()')
    expect(source).toContain('visibleGroups.value.length > 0')
    expect(source).toContain('tagGroups.value.length > 0')
    expect(source).toContain("projectsStore.sidebarView === 'project'")
    expect(source).toContain("projectsStore.sidebarView === 'tag'")
    // 标签视图折的是标签组，落库动作必须是批量版（逐键 toggle 会发 N 轮响应式通知）
    expect(source).toContain('projectsStore.setTagsCollapsed(')
    expect(read('src/stores/modules/omp-projects.ts')).toContain(
      'setTagsCollapsed(tags: string[], collapsed: boolean)',
    )

    // 图标按钮的名称按状态自切换（不是固定 t() 直写，所以单独断言）
    expect(template).toContain(
      ':aria-label="foldAllCollapsed ? t(\'omp.expandAllProjects\') : t(\'omp.collapseAllProjects\')"',
    )
    expect(template).toContain(':aria-expanded="!foldAllCollapsed"')
    expect(template).toContain('<MyIcon :name="foldAllCollapsed ? \'ChevronRight\' : \'ChevronDown\'" />')
    // 与项目行折叠箭头同一套图标语义：Fold/Expand 在本仓专指整面板开关
    const viewRow = template.slice(viewAt, template.indexOf('class="wb-list"'))
    expect(viewRow).toContain('class="wb-tool-btn"') // 防止切片为空导致下面两条空断言
    expect(viewRow).not.toContain('name="Fold"')
    expect(viewRow).not.toContain('name="Expand"')

    // 复用工具按钮样式：26px 命中区 + 焦点可见
    const toolStyle = cssBlock(source, '.wb-tool-btn')
    expect(toolStyle).toMatch(/width:\s*26px/)
    expect(toolStyle).toMatch(/height:\s*26px/)
    expect(toolStyle).toContain('focus-visible')

    // 分段控件让出宽度，否则 block 的 width:100% 会把按钮挤出行外
    expect(cssBlock(source, '.wb-view')).toMatch(/display:\s*flex/)
    expect(cssBlock(source, '.wb-view-seg')).toMatch(/flex:\s*1 1 0/)
  })

  it('任务列表加载失败显示页面内告警与重试，并和真实空态互斥', () => {
    const source = read('src/layouts/WorkbenchSidebar.vue')
    const template = templateOf(source)

    expect(template).toMatch(/<div class="wb-list" :aria-busy="tasksStore\.loading \|\| tasksStore\.refreshing"/)
    expect(template).toMatch(/<div v-if="tasksStore\.error" class="wb-list-error" role="alert"[^>]*>/)
    expect(template).toContain('v-if="tasksStore.retryable"')
    expect(template).toContain('@click="tasksStore.loadTasks(true)"')
    expect(template).toMatch(/<MyResultState\s+v-if="!tasksStore\.error && visibleGroups\.length === 0"/)
  })

  it('设置导航标记当前页，字段标签通过 aria-label 程序化命名', () => {
    const source = read('src/views/settings/index.vue')
    const template = templateOf(source)
    const navButton = template.match(/<button\b[^>]*class="settings-nav-item"[\s\S]*?>/)?.[0]

    expect(navButton).toContain(':aria-current="section.key === activeKey ? \'page\' : undefined"')
    for (const key of [
      'nav.language',
      'omp.chatModeLabel',
      'omp.smartPlanToggle',
      'omp.outputLangLabel',
      'omp.autostartLabel',
      'omp.floatBallLabel',
      'omp.desktopPetLabel',
      'omp.proxyToggle',
      'omp.proxySchemeLabel',
      'omp.proxyHostLabel',
      'omp.proxyPortLabel',
      'omp.proxyUsernameLabel',
      'omp.proxyPasswordLabel',
      'omp.memoryToggle',
      'omp.recycleBinEnabledLabel',
      'omp.recycleRetentionLabel',
      'omp.autoArchiveToggle',
      'omp.startupPickerToggle',
      'omp.autoArchiveIdleLabel',
      'omp.sessionIdleExitToggle',
      'omp.sessionIdleExitLabel',
      'settings.labelThemeMode',
      'settings.labelUiOpacity',
      'settings.labelPopupOpacity',
      'settings.labelMotion',
      'nav.language',
      'settings.labelBackgroundMode',
      'settings.labelBackgroundUrl',
      'settings.labelBackgroundIntensity',
    ]) {
      expect(template, `缺少 ${key} 的控件可访问名称`).toContain(`:aria-label="t('${key}')"`)
    }
  })

  it('压缩阈值弹窗的滑块与开关都有程序化可访问名称', () => {
    const source = read('src/views/settings/components/CompactThresholdDialog.vue')
    const template = templateOf(source)

    // 每个模型一行滑块：名称必须是模型 id（同名供应商下多个模型靠它区分）
    expect(template).toContain(':aria-label="row.modelId"')
    // 空闲压缩开关与两个数字输入同样要有名称
    expect(template).toContain(':aria-label="t(\'omp.compactIdle\')"')
    expect(template).toContain(':aria-label="t(\'omp.compactTierPercent\')"')
  })

  it('模型供应商主入口是按钮，删除操作始终可聚焦且达到 24px', () => {
    const source = read('src/views/settings/components/ModelsPanel.vue')
    const template = templateOf(source)
    const providerButton = template.match(/<button\b[^>]*class="provider-card-main"[\s\S]*?>/)?.[0]
    const deleteButton = template.match(/<button\b[^>]*class="pc-action danger"[\s\S]*?>/)?.[0]

    expect(providerButton).toBeDefined()
    expect(providerButton).toContain(':aria-current="providerActive(entry) ? \'true\' : undefined"')
    // 名称是展示名（entry.alias 已在 allEntries 里按统一口径算好）
    expect(providerButton).toContain(':aria-label="entry.alias"')
    expect(source).toContain('function providerActionLabel(')
    expect(deleteButton).toContain(':aria-label="providerActionLabel(entry)"')

    const actionStyle = cssBlock(source, '.pc-action {')
    expect(source).not.toContain('visibility: hidden')
    expect(actionStyle).toMatch(/width:\s*24px/)
    expect(actionStyle).toMatch(/height:\s*24px/)
    expect(actionStyle).toContain('focus-visible')
  })

  it('模型面板错误、忙碌和空态互斥，表格字段有对象化名称', () => {
    const source = read('src/views/settings/components/ModelsPanel.vue')
    const template = templateOf(source)

    expect(template).toMatch(/<p v-if="errorText" class="panel-error" role="alert">/)
    expect(template).toMatch(/<aside class="provider-list" :aria-busy="loading"/)
    expect(template).toContain('<MyEmpty v-if="!loading && !errorText && visibleEntries.length === 0"')

    const rowStart = template.indexOf('<template #default="{ item: row')
    const rowEnd = template.indexOf('</MyDraggableList>', rowStart)
    const modelRows = template.slice(rowStart, rowEnd)
    for (const key of ['omp.modelIdLabel', 'omp.modelName', 'omp.modelContextWindow', 'omp.modelMaxOutput']) {
      expect(modelRows).toContain(`:aria-label="t('${key}')"`)
    }
  })

  it('模型列表共享滚动容器，连接字段保持紧凑且模型单元格有边界', () => {
    const source = read('src/views/settings/components/ModelsPanel.vue')

    expect(source).toContain("'is-custom-scroll': selection.kind === 'custom'")
    expect(source).toMatch(/\.model-table-wrap\.is-custom-scroll\s*\{[\s\S]*?overflow:\s*auto;/)
    expect(source).toMatch(/\.model-table-wrap\.is-custom-scroll \.model-table-head\s*\{[\s\S]*?position:\s*sticky;/)
    // 容器不设最小宽（否则被行宽撑破），但**必须有最小高**：它是 flex 项，
    // 同节还有提示行与「目录附加模型」块，窗口偏矮时会被压到 0 —— 表头还在、行全没了。
    expect(source).toMatch(/\.model-table-wrap\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?min-height:\s*168px;[\s\S]*?max-width:\s*100%;/)
    expect(source).toMatch(/\.section-heading\s*\{[\s\S]*?flex-direction:\s*row;[\s\S]*?align-items:\s*baseline;/)
    expect(source).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))')
    expect(source).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(source).toMatch(/\.field\s*\{[\s\S]*?grid-template-columns:\s*96px\s+minmax\(0,\s*1fr\);[\s\S]*?align-items:\s*center;/)
    expect(source).toMatch(/\.field-inline\s*\{[\s\S]*?grid-column:\s*2;[\s\S]*?align-items:\s*center;/)
    expect(source).toContain('grid-template-columns: 18px 132px 108px minmax(130px, 1fr) 96px 96px 120px 104px;')
    // 表头与行声明的 min-width 必须放得下「轨道合计 + 7 个 4px 间距 + 2 个 8px 内边距」，
    // 且两处取值一致；少一像素窄窗口下操作列就会被挤出/裁掉（这里自己算，别写死）。
    const trackWidth = [18, 132, 108, 130, 96, 96, 120, 104].reduce((sum, px) => sum + px, 0) + 7 * 4 + 2 * 8
    expect(trackWidth).toBe(848)
    expect(source.match(new RegExp(`min-width: ${trackWidth}px`, 'g'))).toHaveLength(2)
    // 两节都不许压缩：压缩会把模型表压到只剩表头，装不下时由 .provider-detail 滚动
    expect(source).toMatch(/\.models-section\s*\{[\s\S]*?flex:\s*1 0 auto;/)
    expect(source).toMatch(/\.connection-section\s*\{[\s\S]*?flex:\s*0 0 auto;/)
    const actionStyle = cssBlock(source, '.mr-actions,')
    expect(actionStyle).toContain('justify-content: flex-start')
    expect(actionStyle).toContain('background: transparent')
    expect(actionStyle).not.toContain('position: sticky')
    expect(source).not.toContain('background: var(--table-fixed-header-bg);')
    // sticky 表头必须实底：半透明时下方滚过去的行会透上来，与列标题叠成一片
    // （用换行锚定顶层那条规则，别命中 .is-custom-scroll 里的 sticky 子规则）
    expect(cssBlock(source, '\n.model-table-head {')).toContain('background: var(--bg-surface);')
    expect(source).toContain('border-right: 1px solid var(--border-subtle)')
  })

  it('技能面板错误、忙碌和空态互斥，搜索/开关/删除都有名称', () => {
    const source = read('src/views/settings/components/SkillsPanel.vue')
    const template = templateOf(source)

    expect(template).toMatch(/<div class="cap-panel" :aria-busy="loading \|\| saving">/)
    expect(template).toMatch(/<p v-if="loadError" class="cap-error" role="alert">/)
    expect(template).toContain("v-if=\"!loadError && filtered.length === 0 && !loading\"")
    expect(template).toContain(":aria-label=\"t('omp.capSearchPlaceholder')\"")
    expect(template).toContain(':aria-label="entry.name"')
    expect(template).toContain(':aria-label="`${t(\'omp.remove\')}: ${entry.name}`"')
    expect(source).toContain("const saving = ref(false)")
  })

  it('订阅登录面板公开忙碌、状态和错误，登录按钮名称包含供应商', () => {
    const source = read('src/views/settings/components/ProviderLoginPanel.vue')
    const template = templateOf(source)

    expect(template).toMatch(/<div class="login-panel" :aria-busy="loading \|\| starting">/)
    expect(template).toMatch(/<div v-if="starting" class="login-state" role="status">/)
    expect(template).toMatch(/<div v-if="loading" class="login-state" role="status">/)
    expect(template).toContain('role="alert"')
    expect(template).toContain('v-else-if="sortedProviders.length === 0"')
    expect(template).toContain(':aria-label="`${t(\'omp.loginAction\')}: ${provider.name}`"')
  })

  it('历史问题面板（并入会话树）公开忙碌、降级提示与对象化跳转/分支操作', () => {
    const source = read('src/views/workbench/components/QuestionHistoryPanel.vue')
    const template = templateOf(source)
    const branchButton = template.match(/<button\b[^>]*class="qh-branch-btn"[\s\S]*?>/)?.[0]
    const jumpButton = template.match(/<button\b[^>]*class="qh-jump-btn"[\s\S]*?>/)?.[0]

    expect(template).toMatch(/<div class="qh-body" :aria-busy="loading">/)
    expect(template).toMatch(/<div v-if="loading && rows\.length === 0" class="qh-state" role="status">/)
    // 树加载失败只降级（失去分支、保留跳转），所以是提示行而不是遮住清单的报错块
    expect(template).toMatch(/<p v-if="errorText" class="qh-warn" role="status">/)
    expect(template).not.toContain('role="alert"')
    expect(branchButton).toContain(':aria-label="`${t(\'omp.sessionTreeBranchAction\')}: ${row.text}`"')
    // 跳转按钮名称按行态取文案（已加载直跳 / 未加载先全量加载），并始终带上行文本
    expect(jumpButton).toContain(
      ':aria-label="`${row.messageId ? t(\'omp.jumpToQuestion\') : t(\'omp.historyJumpLoadTooltip\')}: ${row.text}`"',
    )
    expect(cssBlock(source, '.qh-branch-btn')).toContain('focus-visible')
    expect(cssBlock(source, '.qh-jump-btn')).toContain('focus-visible')
  })

  it('悬浮球主操作可聚焦、有名称和键盘入口', () => {
    const source = read('src/views/float-ball/index.vue')
    const template = templateOf(source)
    const ball = template.match(/<div\b[^>]*class="fb-ball"[\s\S]*?>/)?.[0]

    expect(ball).toContain('role="button"')
    expect(ball).toContain('tabindex="0"')
    expect(ball).toContain(':aria-pressed="pinned"')
    expect(ball).toContain('@keydown="onKeydown"')
    expect(source).toContain('function onKeydown(')
    expect(source).toContain('focus-visible')
  })

  it('桌宠主操作具备菜单语义与键盘入口，右键走系统原生菜单', () => {
    const source = read('src/views/desktop-pet/index.vue')
    const template = templateOf(source)

    expect(template).toMatch(/<div\b[^>]*class="pet-stage"[\s\S]*?role="button"[\s\S]*?>/)
    // 桌宠窗口已收紧到精灵尺寸（96×104），HTML 菜单放不下 → 改用系统原生菜单：
    // 菜单语义、方向键导航、Escape 关闭与焦点恢复都由系统提供，
    // 这里只守住「右键被拦下（不弹浏览器菜单）+ 交给后端弹原生菜单 + 键盘入口还在」
    expect(template).toContain('@keydown.self="onPetStageKeydown"')
    expect(source).toContain('function onPetStageKeydown(')
    expect(source).toContain("event.key !== 'Enter' && event.key !== ' '")
    expect(source).toContain('function onContextMenu(')
    expect(source).toContain('event.preventDefault()')
    expect(source).toContain('petOpenMenu(')
    // 原生菜单三项的选择结果必须回到前端处理
    expect(source).toContain("listenChannel('pet://menu'")
    expect(source).toContain('onMenuAction(')
    expect(source).toContain('focus-visible')
  })

  it('桌宠逐帧 setInterval 在 reduced motion 下停止且能随偏好变化恢复', () => {
    const source = read('src/views/desktop-pet/index.vue')

    expect(source).toContain("window.matchMedia('(prefers-reduced-motion: reduce)')")
    // 闸门有两道并列：系统级 prefers-reduced-motion 与应用内「界面动效」开关。
    // 只接前者会让设置页的开关对 JS 步进完全无效（CSS 掐不住 setInterval）。
    expect(source).toContain('if (prefersReducedMotion.value || !motionEnabled.value) return')
    expect(source).toContain('watch([state, framePlan, windowVisible, prefersReducedMotion, motionEnabled')
    expect(source).toContain("motionQuery.addEventListener('change', onReducedMotionChange)")
  })
})

describe('斜杠命令 listbox 契约与宿主接线数据', () => {
  const commands = [command('compact'), command('model', 'builtin', ['models'])]

  it('导出稳定 listbox/option id helper，供后续 ComposerBar 生成 combobox 关系', () => {
    expect(slashCommandListboxId('composer-slash')).toBe('composer-slash')
    expect(slashCommandListboxId()).toBe('slash-command-listbox')
    expect(slashCommandOptionId('composer-slash', 1)).toBe('composer-slash-option-1')
    expect(slashCommandOptionId('composer-slash', 1)).toBe(slashCommandOptionId('composer-slash', 1))
  })

  it('渲染 listbox/option/selected，并用 active descendant 暴露键盘选中项', () => {
    const wrapper = mount(SlashCommandMenu, {
      props: {
        commands,
        activeIndex: 1,
        total: commands.length,
        id: 'composer-slash',
        ariaLabel: 'Slash commands',
      },
      global: { plugins: [i18n] },
    })

    const listbox = wrapper.get('[role="listbox"]')
    const options = wrapper.findAll('[role="option"]')
    expect(listbox.attributes('id')).toBe('composer-slash')
    expect(listbox.attributes('aria-label')).toBe('Slash commands')
    expect(options).toHaveLength(2)
    expect(options[0]!.attributes('aria-selected')).toBe('false')
    expect(options[1]!.attributes('aria-selected')).toBe('true')
    expect(options[1]!.attributes('id')).toBe(slashCommandOptionId('composer-slash', 1))
    expect(listbox.attributes('aria-activedescendant')).toBe(slashCommandOptionId('composer-slash', 1))
    wrapper.unmount()
  })

  it('方向键直接更新选中索引，不依赖先触发 hover', () => {
    const draft = ref('/')
    const state = useSlashCommands(draft, ref(commands))
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true })

    expect(state.handleKeydown(event)).toBe(true)
    expect(event.defaultPrevented).toBe(true)
    expect(state.index.value).toBe(1)
  })
})

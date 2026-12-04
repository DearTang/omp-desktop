/**
 * 输入栏底栏「一行 + 收纳」契约。
 *
 * 用户反馈的是「选项被换行」：会话态与新建任务态的底栏都是 flex-wrap:wrap，
 * 窄窗口下发送/停止按钮被甩到第二行行首（实测 960px 窗口时行高 35px、
 * 按钮单独占一行），输入卡高度还随内容跳。
 *
 * 这里锁四件事：
 * 1. 两个底栏都不许再换行（flex-wrap: nowrap）；
 * 2. 底栏子项默认不收缩（收缩会把「完全访问」挤成竖排四行，实测 65px）；
 * 3. 行放不下时有「更多」入口，且次要控件整组收进去（不是零散隐藏）；
 * 4. 提示词条的溢出折叠不会把「更多」按钮裁掉（那会让人点不到剩余提示词）。
 *
 * 静态扫描而非运行时断言：布局是 CSS 的运行时行为，happy-dom 没有布局引擎，
 * 量不出真实宽度；这里锁的是「不许退回旧写法」这条形状契约。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const composer = read('src/views/workbench/components/ComposerBar.vue')
const workbench = read('src/views/workbench/index.vue')
const quickBar = read('src/views/workbench/components/QuickPromptBar.vue')

describe('输入栏底栏：一行放不下时收进「更多」', () => {
  it('会话态底栏恒为一行', () => {
    expect(composer).toMatch(/\.composer-controls\s*\{[^}]*flex-wrap:\s*nowrap/)
    // 旧写法必须消失：wrap 正是「发送按钮掉到第二行」的成因
    expect(composer).not.toMatch(/\.composer-controls\s*\{[^}]*flex-wrap:\s*wrap/)
  })

  it('新建任务态底栏恒为一行', () => {
    expect(workbench).toMatch(/\.welcome-composer-footer\s*\{[^}]*flex-wrap:\s*nowrap/)
    expect(workbench).not.toMatch(/\.welcome-composer-footer\s*\{[^}]*flex-wrap:\s*wrap/)
  })

  it('底栏子项默认不收缩，截断只发生在收起次要项之后', () => {
    // 收缩会让「完全访问」逐字竖排（实测挤到 65px 时排成四行）
    expect(composer).toMatch(/\.composer-controls\s*\{[^}]*>\s*\*\s*\{[^}]*flex-shrink:\s*0/)
    expect(workbench).toMatch(/\.welcome-composer-footer\s*\{[^}]*>\s*\*\s*\{[^}]*flex-shrink:\s*0/)
    // 模型名截断是「最后一档」：先收次要按钮，才轮到文字
    expect(composer).toMatch(/&\.is-collapsed\s*>\s*\.composer-params\s*\{[^}]*flex-shrink:\s*1/)
    expect(workbench).toMatch(/&\.is-collapsed\s*>\s*\.welcome-params\s*\{[^}]*flex-shrink:\s*1/)
  })

  it('会话态与新建任务态都提供「更多」入口，次要控件整组收进去', () => {
    expect(composer).toContain('<ComposerMore')
    expect(workbench).toContain('<ComposerMore')
    // 次要项是「整组」被 v-if 掉的，不是逐个隐藏
    expect(composer).toMatch(/v-if="!controlsCollapsed[\s\S]{0,200}?ref="secondaryRef"/)
    expect(composer).toMatch(/v-if="!controlsCollapsed[\s\S]{0,200}?ref="tailRef"/)
    expect(workbench).toMatch(/v-if="!welcomeCollapsed[^"]*"[\s\S]{0,200}?ref="welcomeSecondaryRef"/)
  })

  it('收纳判定按实测自然宽度算，且只用行内实测值', () => {
    // 判定文件必须存在且按自然宽度求和（用 offsetWidth 会量到收缩后的值，
    // 于是「明明放不下却没收起」）
    const composable = read('src/views/workbench/components/use-collapsible-row.ts')
    expect(composable).toContain('naturalWidth')
    expect(composable).toContain('scrollWidth')
    // 判定不写死断点：模型名长短、运行指示出现与否都会改行宽
    expect(composable).not.toMatch(/breakpoint|matchMedia/)
  })

  it('欢迎态提示词条宽度跟随输入卡，「更多」不再被裁掉', () => {
    // 宽度不给死的话，欢迎页是 column flex + align-items:center，
    // 条子按内容收缩，而「放不下几个 chip」又按这条自己的宽度算 ——
    // 自我收缩成一个 chip 的宽度，行尾「更多」被 overflow:hidden 裁掉，点不到。
    expect(workbench).toMatch(/\.welcome-quick-prompts\s*\{[^}]*width:\s*min\(680px,\s*100%\)/)
    // 测量行是绝对定位的，不能参与布局收缩
    expect(quickBar).toMatch(/\.qp-measure\s*\{[^}]*position:\s*absolute/)
  })

  it('极窄列下降级保发送：容器查询排在基础规则之后', () => {
    // 收纳判定只把「可收起的次要组」算进需求，收纳之后行内仍留着一串不可再收的项。
    // 实测 375px 下列宽 319px、这些项自然宽合计 515px —— 发送按钮被推到
    // x=452（视口外），手机用户根本点不到「发送」，而它是这个页面唯一的核心动作。
    // 降级顺序：运行读数 → 模型名 → 人格名 → 模式名 → 发送按钮内边距。
    for (const [file, container] of [
      [composer, 'composer'],
      [workbench, 'welcome-footer'],
    ] as const) {
      expect(file, file).toContain(`@container ${container} (max-width: 420px)`)
      expect(file, file).toMatch(new RegExp(`@container ${container}[\\s\\S]*display:\\s*none`))
      // 容器查询的规则与基础规则特异度相同（同 scope），靠源码序决胜：
      // 写在前面时基础的 display:inline-flex 会反过来压过容器里的 none
      // （实测规则明明在样式表里却不生效）。
      const containerAt = file.indexOf(`@container ${container}`)
      expect(containerAt, `${container} 查询必须排在基础规则之后`).toBeGreaterThan(
        file.lastIndexOf('</template>'),
      )
    }
    // 发送按钮自身也要收紧：图标-only 形态下默认 15px 横内边距全是白占
    expect(workbench).toMatch(/\.welcome-send-btn\s*\{[\s\S]*?padding:\s*0 \$space-2/)
  })

  it('运行读数在窄列退场，但会话态收纳判定不因此改变', () => {
    // .turn-running / .live-count 由容器查询隐藏，不经过 useCollapsible-row 的
    // 收纳：它们是读数而非控件，收起它们没有「更多」入口可找回，所以只能是
    // 「窄到放不下就整组消失，消息流里的每问小结行仍然承担同一份信息」。
    expect(composer).toMatch(/@container composer[\s\S]*?\.turn-running,\s*\.live-count\s*\{[\s\S]*?display:\s*none/)
    // 判定文件自身仍不写死断点（容器查询是 CSS 层的事，与收纳判定无关）
    const composable = read('src/views/workbench/components/use-collapsible-row.ts')
    expect(composable).not.toMatch(/breakpoint|matchMedia/)
  })
})

describe('窄视口（手机 / 远程端）顶排与安全区', () => {
  const layouts = read('src/layouts/index.vue')
  const settings = read('src/views/settings/index.vue')

  /** 取某选择器的规则块（首次出现） */
  const block = (source: string, selector: string) => {
    const at = source.indexOf(`${selector} {`)
    expect(at, `${selector} 必须存在`).toBeGreaterThan(-1)
    return source.slice(at, source.indexOf('}', at))
  }

  it('连接横幅压过 reset 的直接子元素规则，并为刘海屏保留安全区', () => {
    const mobile = read('src/mobile/App.vue')
    const global = block(mobile, ':global(#app > .banner)')
    expect(global).toMatch(/position:\s*fixed/)
    expect(global).toMatch(/z-index:\s*3000/)
    const banner = block(mobile, '.banner')
    expect(banner).toMatch(/pointer-events:\s*auto/)
    expect(banner).toMatch(/padding-top:\s*max\(\$space-2, env\(safe-area-inset-top, 0px\)\)/)
  })

  it('更新横幅压过 reset 的直接子元素规则，并为刘海屏保留安全区', () => {
    const mobile = read('src/mobile/App.vue')
    const global = block(mobile, ':global(#app > .update-banner)')
    expect(global).toMatch(/position:\s*fixed/)
    expect(global).toMatch(/z-index:\s*2999/)
    const updateBanner = block(mobile, '.update-banner')
    expect(updateBanner).toMatch(/pointer-events:\s*auto/)
    expect(updateBanner).toMatch(
      /padding-top:\s*max\(\$space-2, env\(safe-area-inset-top, 0px\)\)/,
    )
  })

  it('顶排按钮全部是纯图标，窄视口不再有文字标签要隐藏', () => {
    // 统计按钮的文字标签已删（改纯图标），顶排不再有需要整组退场的文字，
    // 因此也不该留下针对 span 的 display:none 规则——它只会误伤将来的图标。
    expect(workbench).not.toContain('.project-tool-btn > span:not(.my-icon)')
    // 窄视口规则必须排在基础规则之后（同特异度靠源码序决胜）
    expect(workbench.indexOf('@media (max-width: 820px)')).toBeGreaterThan(
      workbench.indexOf('.project-tool-btn {'),
    )
  })

  it('顶排按钮在窄视口抬到 44px，桌面保持 24px', () => {
    // 24px 在手机上点不准；桌面窗口最小 960px，永远命中不到窄视口规则。
    const base = block(workbench, '.project-tool-btn')
    expect(base).toMatch(/height:\s*24px/)
    const media = workbench.slice(workbench.indexOf('@media (max-width: 820px)'))
    expect(media).toMatch(/\.project-tool-btn\s*\{[^}]*height:\s*44px/)
    expect(media).toMatch(/\.project-action\s*\{[^}]*width:\s*44px/)
    expect(media).toMatch(/\.project-picker\s*\{[^}]*min-height:\s*44px/)
  })

  it('顶排让位给侧栏展开钮，且控件不许被压小', () => {
    // 实测 390px 远程端：展开钮占 4..36，项目选择器占 12..30 —— 整块压在项目名上，
    // 项目名点不到。壳层的 .sidebar-collapsed 让位只认持久化的 sidebarCollapsed，
    // 不认「窄视口 + 抽屉关闭」这条路径，所以顶排自己也得让。
    const media = workbench.slice(workbench.indexOf('@media (max-width: 820px)'))
    expect(media).toMatch(/padding-left:\s*calc\(var\(--chrome-top-height\) \+ #\{\$space-2\}\)/)

    // 顶排控件合计已接近可用宽度：没有 flex-shrink: 0 时触控目标会被压小。
    expect(media).toMatch(/\.project-action\s*\{[^}]*flex-shrink:\s*0/)
  })

  it('顶排、设置顶栏、输入卡、欢迎页都给安全区让位', () => {
    // 刘海屏与手势条机型：不给让位时按钮落在系统手势区里点不到。
    // 一律 max(<设计基线>, env(...))：桌面 env() 为 0，取值回落到基线不变。
    const barMedia = workbench.slice(workbench.indexOf('@media (max-width: 820px)'))
    expect(barMedia).toContain('padding-top: env(safe-area-inset-top, 0px)')
    const settingsMedia = settings.slice(settings.indexOf('@media (max-width: 820px)'))
    expect(settingsMedia).toContain('padding-top: env(safe-area-inset-top, 0px)')
    expect(block(composer, '.composer-bar')).toMatch(
      /padding-bottom:\s*max\(\$space-2, env\(safe-area-inset-bottom, 0px\)\)/,
    )
    expect(block(workbench, '.welcome')).toMatch(
      /padding-bottom:\s*max\(\$space-6, env\(safe-area-inset-bottom, 0px\)\)/,
    )
  })

  it('侧栏顶排也给安全区让位（抽屉贴左缘）', () => {
    // 窄视口下侧栏变成贴左缘的抽屉，顶排首当其冲被刘海压住。
    // 让位必须在 padding 简写之后，否则 padding-top 被重置回 0（实测踩到）。
    const sidebar = read('src/layouts/WorkbenchSidebar.vue')
    const logoAt = sidebar.indexOf('.wb-logo {')
    const logo = sidebar.slice(logoAt, sidebar.indexOf('\n}', logoAt))
    const padShorthand = logo.indexOf('padding: 0 $space-3 0 $space-4;')
    const mediaAt = logo.indexOf('@media (max-width: 820px)')
    expect(padShorthand).toBeGreaterThan(-1)
    expect(mediaAt, '让位规则必须排在 padding 简写之后').toBeGreaterThan(padShorthand)
    expect(logo).toContain('padding-top: env(safe-area-inset-top, 0px)')
  })

  it('侧栏展开钮在窄视口抬到 44px', () => {
    expect(block(layouts, '.sidebar-toggle')).toMatch(/width:\s*var\(--control-height-sm\)/)
    const media = layouts.slice(layouts.indexOf('@media (max-width: 820px)'))
    expect(media).toMatch(/\.sidebar-toggle\s*\{[^}]*width:\s*44px/)
    expect(media).toMatch(/\.sidebar-toggle\s*\{[^}]*height:\s*44px/)
  })

  it('输入栏工具、模式、人格与模型触发器在窄视口达到 44px', () => {
    const media = composer.slice(composer.indexOf('@media (max-width: 820px)'))
    expect(media).toMatch(/\.tool-btn,\s*\.composer-more-btn\s*\{[^}]*min-width:\s*44px/)
    expect(media).toMatch(/\.mode-btn\s*\{[^}]*min-height:\s*44px/)
    expect(media).toMatch(/\.composer-params\s+:deep\(\.picker-trigger\)[^}]*min-height:\s*44px/)

    const workbenchMedia = workbench.slice(workbench.indexOf('@media (max-width: 820px)'))
    expect(workbenchMedia).toMatch(/:deep\(\.persona-chip\)\s*\{[^}]*min-height:\s*44px/)
    expect(workbenchMedia).toMatch(/\.welcome-params\s+:deep\(\.picker-trigger\)[^}]*min-height:\s*44px/)
  })

  it('欢迎态高频 chip、分支、运行中会话与发送键在窄视口达到 44px', () => {
    const workbenchMedia = workbench.slice(workbench.indexOf('@media (max-width: 820px)'))
    expect(workbenchMedia).toMatch(/\.workspace-chip,\s*\.quick-chip,\s*\.worktree-switch\s*\{[^}]*min-height:\s*44px/)
    expect(workbenchMedia).toMatch(/\.welcome-params\s+:deep\(\.picker-trigger\),\s*\.welcome-composer-footer\s+\.welcome-send-btn\s*\{[^}]*min-width:\s*44px/)

    const quickBarMedia = quickBar.slice(quickBar.indexOf('@media (max-width: 820px)'))
    expect(quickBarMedia).toMatch(/\.qp-action\s*\{[^}]*width:\s*44px/)
    expect(quickBarMedia).toMatch(/\.qp-chip,\s*\.qp-more,\s*\.qp-more-item\s*\{[^}]*min-height:\s*44px/)

    const liveSessions = read('src/views/workbench/components/LiveSessionsPanel.vue')
    const liveMedia = liveSessions.slice(liveSessions.indexOf('@media (max-width: 820px)'))
    expect(liveMedia).toMatch(/\.live-sessions-trigger\s*\{[^}]*min-width:\s*44px/)
    expect(liveMedia).toMatch(/\.live-sessions-trigger\s*\{[^}]*height:\s*44px/)

    const branchPicker = read('src/views/workbench/components/GitBranchPicker.vue')
    const branchMedia = branchPicker.slice(branchPicker.indexOf('@media (max-width: 820px)'))
    expect(branchMedia).toMatch(/\.branch-chip,\s*\.branch-item,\s*\.branch-action\s*\{[^}]*min-height:\s*44px/)
  })

  it('会话态状态条、任务面板与发送键在窄视口达到 44px', () => {
    const nameBar = read('src/views/workbench/components/SessionNameBar.vue')
    const nameMedia = nameBar.slice(nameBar.indexOf('@media (max-width: 820px)'))
    expect(nameMedia).toMatch(/\.session-name-box\s*\{[^}]*min-width:\s*44px/)
    expect(nameMedia).toMatch(/\.session-name-box\s*\{[^}]*min-height:\s*44px/)

    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    const paneMedia = pane.slice(pane.indexOf('@media (max-width: 820px)'))
    expect(paneMedia).toMatch(/\.collapse-toggle,\s*\.context-trigger,\s*\.capability-trigger[^}]*min-height:\s*44px/)
    expect(paneMedia).toMatch(/\.capability-trigger\s*\{[^}]*min-width:\s*44px/)
    expect(paneMedia).toMatch(/\.float-btn\s*\{[^}]*width:\s*44px/)
    expect(paneMedia).toMatch(/\.float-btn\s*\{[^}]*height:\s*44px/)

    const hud = read('src/views/workbench/components/TaskHudPanel.vue')
    const hudMedia = hud.slice(hud.indexOf('@media (max-width: 820px)'))
    expect(hudMedia).toMatch(/\.hud-count,\s*\.todo-toggle,\s*\.hud-stop\s*\{[^}]*min-width:\s*44px/)
    expect(hudMedia).toMatch(/\.hud-section-head,\s*\.agent-item,\s*\.hud-run\s*\{[^}]*min-height:\s*44px/)

    const composerMedia = composer.slice(composer.indexOf('@media (max-width: 820px)'))
    expect(composerMedia).toMatch(/\.send-btn\s*\{[^}]*min-width:\s*44px/)
  })
})

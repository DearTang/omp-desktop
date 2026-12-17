import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 界面动效开关：全局单点开关 + 三档动效词汇表。
 *
 * 背景（2026-10）：v1.8.0 因空闲 CPU 把全部无限动画归零（29% → 7.5% 单核），
 * 界面退化成静止色块，长任务期间侧栏看着像死了。现在把取舍交还用户——但因为
 * WebView2 的帧泵是「有或没有」的阶跃（页面上存在任意一个无限动画就持续出帧），
 * 开关必须是全局一次掐断，不存在「少放几个动画省一点」的中间档。
 *
 * 这里守护四件事：
 *  1. 开关默认开、且真的持久化（漏注册 pick = 重启后回默认值 = 用户的设置丢失）；
 *  2. App.vue 把开关写到 html.motion-off，否则开关只是个不生效的 UI 控件；
 *  3. 关掉时用 0.01ms + iteration-count:1 而不是 animation:none —— 后者会让
 *     Vue <Transition> 等不到 animationend，浮层挂起不消失；
 *  4. 已有的三道独立防线（reduced-motion / window-hidden / 词汇表）都还在。
 */
const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

describe('动效开关的存储与接线', () => {
  it('global store 声明 motionEnabled 且默认打开', () => {
    const store = read('src/stores/modules/global.ts')
    expect(store).toContain('motionEnabled: true')
  })

  it('motionEnabled 在持久化白名单里（漏了等于重启后丢设置）', () => {
    const store = read('src/stores/modules/global.ts')
    const pick = store.slice(store.indexOf('PERSISTED_GLOBAL_KEYS'), store.indexOf('] as const'))
    expect(pick).toContain("'motionEnabled'")
  })

  it('状态接口声明了该字段', () => {
    expect(read('src/stores/interface/index.ts')).toContain('motionEnabled: boolean')
  })

  it('App.vue 依开关切换 html.motion-off，并在挂载时立即应用', () => {
    const app = read('src/App.vue')
    expect(app).toContain("classList.toggle('motion-off', !enabled)")
    // 只在 watch 里应用是不够的：首帧必须已经是最终态，否则会闪一下动效
    expect(app).toContain('applyMotionPreference(motionEnabled.value)')
    expect(app).toContain('watch(motionEnabled, applyMotionPreference)')
  })

  it('设置页外观区提供开关，且中英文词条齐备', () => {
    expect(read('src/views/settings/index.vue')).toContain('globalStore.motionEnabled')
    expect(read('src/languages/modules/zh.ts')).toContain('labelMotion')
    expect(read('src/languages/modules/en.ts')).toContain('labelMotion')
  })
})

describe('动效词汇表', () => {
  const utils = read('src/styles/utilities.scss')

  it('动效词汇表：两档工具类，优化提示词与侧栏存活灯共用呼吸档', () => {
    for (const name of ['motion-pulse', 'motion-spin', 'motion-blink']) {
      expect(utils).toContain(`@keyframes ${name}`)
    }
    expect(utils).toContain('.is-pulse')
    expect(utils).toContain('.is-spin')
    // 优化提示词与侧栏会话存活灯必须同一档：周期、曲线、幅度完全一致，
    // 否则同一屏里两种呼吸各跳各的节奏。语义靠颜色与形状区分，不靠动效分档。
    expect(utils).toMatch(/\.is-pulse \{[^}]*animation: motion-pulse 1\.6s ease-in-out infinite;/)
    expect(utils).not.toContain('.is-blink')
    // motion-blink 仍留给正文流式光标（文字光标，闪是它的本义），但只此一处消费者
    // 两个消费点（输入栏 / 欢迎页）都挂 .is-pulse，且不再有 is-blink
    expect(read('src/views/workbench/components/ComposerBar.vue')).toContain("'is-pulse': optimizing")
    expect(read('src/views/workbench/index.vue')).toContain("'is-pulse': extras.optimizing.value")
    for (const file of [
      'src/views/workbench/components/ComposerBar.vue',
      'src/views/workbench/index.vue'
    ]) {
      expect(read(file)).not.toContain('is-blink')
    }
  })

  it('html.motion-off 掐断动画与过渡，但不用 animation: none', () => {
    // 必须带 `{` 定位：动效词汇表的说明注释里也提到了 html.motion-off，
    // 按裸类名切会命中注释，拿到的是第一个 `}`（关键帧里的），断言永远失败。
    const start = utils.indexOf('html.motion-off {')
    expect(start).toBeGreaterThan(-1)
    const block = utils.slice(start)
    const body = block.slice(0, block.indexOf('}'))
    expect(body).toContain('animation-duration: 0.01ms !important')
    expect(body).toContain('animation-iteration-count: 1 !important')
    expect(body).toContain('transition-duration: 0.01ms !important')
    // animation:none 会让 <Transition> 永远等不到 animationend，浮层挂起不消失
    expect(body).not.toContain('animation: none')
  })

  it('原有三道防线未被回归', () => {
    // 系统级无障碍降级
    expect(utils).toContain('prefers-reduced-motion')
    // 窗口隐藏时停掉一切（挂托盘）
    expect(utils).toContain('html.window-hidden')
    // 兜底静态值：JS 步进的悬浮球脉冲停表后不应冻结在半透明相位
    expect(utils).toContain('--fb-dot-opacity')
  })

  it('窗口隐藏只暂停无限循环动画，不冻结一次性入场动画（弹层会停在 opacity:0）', () => {
    const start = utils.indexOf('html.window-hidden {')
    expect(start).toBeGreaterThan(-1)
    const block = utils.slice(start, utils.indexOf('\n}', start))
    // 通配符块里只能清过渡，不能暂停 animation（否则 .my-popper 的 my-pop-in 冻在首帧）
    expect(block).not.toMatch(/\*\s*\{[^}]*animation-play-state/)
    expect(block).toContain('animation-play-state: paused')
    for (const selector of ['.is-pulse', '.is-spin', '.my-spinner', '.my-status-dot__dot.is-pulse']) {
      expect(block).toContain(selector)
    }
  })

  it('窗口可见性事件只监听当前窗口（全局 listen 会串到悬浮球 / 桌宠的 visible:false）', () => {
    const visible = read('src/composables/useWindowVisible.ts')
    expect(visible).toContain('getCurrentWebviewWindow()')
    expect(visible).toContain("listen('window://visibility'")
    expect(visible).not.toContain("listenChannel('window://visibility'")
  })
})

describe('动效只挂在「真的在跑」的状态上', () => {
  it('侧栏：只有运行中 / 待确认才动', () => {
    const row = read('src/layouts/components/SidebarSessionRow.vue')
    // 状态点只 running 呼吸——完成(黄)与失败(红)是终态，转起来等于说还在跑；
    // 进程存活本身不动（存活而空闲时呼吸只是噪声，行里也只有这一颗点）
    expect(row).toContain("'is-pulse': runState === 'running'")
    expect(row).not.toContain("'is-pulse': alive")
    // 待确认是唯一需要用户动手的状态，给它脉冲
    expect(row).toContain('class="is-pulse"')
  })

  it('任务面板：空闲残留的 in_progress 不转（它语义是「已中断」）', () => {
    const hud = read('src/views/workbench/components/TaskHudPanel.vue')
    expect(hud).toContain('function isTodoBusy(task: TodoItemView): boolean')
    expect(hud).toContain("task.status === 'in_progress' && !isPaused(task)")
    expect(hud).toContain("'is-spin': isTodoBusy(task)")
    // 终端与子智能体：仅 running
    expect(hud).toContain("'is-spin': run.state === 'running'")
    expect(hud).toContain("'is-spin': agent.state === 'running'")
  })

  it('工具卡执行点呼吸，文字标签继续承担状态语义', () => {
    const card = read('src/views/workbench/components/ToolCard.vue')
    expect(card).toContain('class="status-dot is-pulse"')
  })

  it('流式光标只落在最后一个正文段，且不挂到代码块上', () => {
    const md = read('src/views/workbench/components/MessageMarkdown.vue')
    expect(md).toContain("'is-caret': props.streaming && index === segments.length - 1")
    // 挂在最后一个块级子元素**内部**：挂容器 ::after 会被匿名块盒另起一行；
    // :deep 是必须的——v-html 子节点不带作用域属性，裸 :last-child 会被加上 data-v 永远匹配不到
    expect(md).toContain('.message-prose.is-caret > :deep(*:last-child)::after')
  })

  it('子智能体计数合并 detached 后台来源，后台作业不随回合结束消失', () => {
    // 计数已从消息流角标搬到输入栏，且不再拼 label 列表（只留数量）：
    // 两个来源合并的口径必须在新的计算里保住——工具调用型 + detached 快照，按快照 id 去重。
    const bar = read('src/views/workbench/components/ComposerBar.vue')
    expect(bar).toContain('const liveRunCounts = computed(')
    expect(bar).toContain('(session.state.subagents ?? []).filter((item) => item.status === \'running\')')
    // 去重必须按**快照 id**（agent.subagentId ↔ item.id）。两侧不同域：工具侧是
    // `call_xxx` / `call_xxx#0`，快照侧是子智能体自己的 id（如 `SplitPane`/`bg_14`）。
    // 拿工具调用 id 去比永远不中 → 每只已被工具条目覆盖的后台子智能体被再数一次，
    // 实测 1 只在跑显示 2。这里既钉住正确口径，也钉住旧错误写法不得复活。
    expect(bar).toContain('new Set(summary.agents.map((agent) => agent.subagentId).filter(Boolean))')
    expect(bar).not.toContain('new Set(summary.agents.map((agent) => agent.id))')
    // detached 刻意无界：不套「空闲即清零」的整体守卫，否则只剩后台作业时数字消失、
    // 后台控制台就没有入口了；工具调用型仍按 idle 降级（回合结束数字自然归零）
    // ——idle 直接取 turnRunning 的反面，两处判据必须同源：各写一遍必然走偏
    // （上一轮就多了一个 hasPendingAsyncWork 条件，出现「指示器亮着、子智能体数却是 0」）。
    expect(bar).toContain('idle: !turnRunning.value')
    // 计数必须带子智能体快照：批量/后台派发的 task 工具派发即返回 success，
    // 不接快照的话这里数出来恒为 0（子智能体明明在跑）
    expect(bar).toContain('subagents: session.state.subagents ?? []')
    expect(bar).toContain('detachedExtra')

    // 消息流那套（含挂点）已整体移除
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    expect(pane).not.toContain('const fromTools = idle')
    expect(pane).not.toContain('const agentAnchorId = computed(')

    // 右侧详情窗口承接 detached 清单：同一只不重复计数
    const side = read('src/views/workbench/components/TaskSidePanel.vue')
    expect(side).toContain('const detachedRunning = computed(')
    expect(side).toContain('const detachedFinished = computed(')
  })

  it('会话区三处右边界对齐：消息流的滚动条槽位恒定占位并被右内边距抵消', () => {
    // 消息流是会话区唯一带纵向滚动条的容器，状态条 / 输入卡没有：滚动条只在对话
    // 够长时出现，占掉的正是右内边距，于是正文右边界比同屏另两处往里缩 6px
    // （实测 1247 / 1225 / 1230）。修法是「恒定占位 + 右内边距抵消」两行配对：
    // 只加 scrollbar-gutter 会让槽位压在内容右边、正文反而更窄（实测 765 vs 771）。
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    expect(pane).toContain('scrollbar-gutter: stable')
    // 只锁右侧那一档（滚动条槽抵消）的写法：顶部/底部内边距会随悬浮卡抵消
    // 变化（状态条高度、输入卡实测高度），首末值不写死，故这里匹配
    // `padding: <任意> calc(#{$space-4} - var(--scrollbar-gutter-w, ...))` 的后半段。
    expect(pane).toMatch(/padding:\s*[^;]*calc\(#\{\$space-4\}\s*-\s*var\(--scrollbar-gutter-w/)

    // 槽宽是常量：与 reset.scss 的 ::-webkit-scrollbar 必须是同一个值，
    // 否则抵消量与实际槽宽对不上，边界又会错开。
    const tokens = read('src/styles/tokens.scss')
    const gutter = /--scrollbar-gutter-w:\s*(\d+)px/.exec(tokens)?.[1]
    expect(gutter, 'tokens.scss 应定义滚动条槽宽').toBeTruthy()
    expect(read('src/styles/reset.scss')).toMatch(new RegExp(`::-webkit-scrollbar \\{[^}]*width:\\s*${gutter}px`))
  })

  it('状态条与输入卡右边界与正文 / 任务面板同线（且不压滚动条）', () => {
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    const bar = pane.slice(pane.indexOf('.status-bar {'), pane.indexOf('.status-item {'))
    // 包含块是 transcript-pane：正文右边界 = 右内边距 10 + 滚动条槽 6，恒为 $space-4
    expect(bar).toMatch(/right:\s*\$space-4;/)

    const composer = read('src/views/workbench/components/ComposerBar.vue')
    const card = composer.slice(composer.indexOf('.composer-bar {'), composer.indexOf('/* ---------- 输入面'))
    // 输入卡定位基准是 .session-stream 的 padding box：自身留白 + $space-4
    expect(card).toMatch(
      /right:\s*calc\(var\(--stream-pad-right, 0px\) \+ \$space-4\);/,
    )
  })

  it('思考档位与模型选择是同一种选框，且不带清除钮', () => {
    // 模型选择触发器：26px 高 / 8px 圆角 / 1px border-base / --bg-elevated 底
    for (const [file, blockStart] of [
      ['src/views/workbench/components/ComposerBar.vue', '.level-select {'],
      ['src/views/workbench/index.vue', '.welcome-level-select {'],
    ] as const) {
      const source = read(file)
      const block = source.slice(source.indexOf(blockStart), source.indexOf(blockStart) + 1600)
      expect(block, `${file} 思考选框应与模型触发器同形`).toContain('height: 26px;')
      expect(block).toContain('border-radius: $radius-md;')
      expect(block).toContain('background: var(--bg-elevated);')
      expect(block).toMatch(/box-shadow:\s*0 0 0 1px var\(--border-base\) inset;/)
      // 清除钮（MySelect clearable 默认 true）与模型选择不一致，两处都关掉
      expect(source).toContain(':clearable="false"')
    }
  })

  it('输入窗口改版：欢迎页三段式、底部选项与模型选择同形、图标钮无框', () => {
    const workbench = read('src/views/workbench/index.vue')
    // 不再套内层输入槽（按参考图），由项目行下 / 控件行上两条横线分段
    expect(workbench).not.toContain('welcome-input-box')
    const projectRow = workbench.slice(
      workbench.indexOf('.welcome-project-row {'),
      workbench.indexOf('.welcome-input {'),
    )
    expect(projectRow).toContain('border-bottom: 1px solid var(--border-subtle);')
    expect(projectRow).toContain('padding-bottom: $space-2;')
    expect(workbench).toMatch(
      /\.welcome-composer-footer \{[\s\S]*?border-top: 1px solid var\(--border-subtle\)/,
    )

    // 模式按钮与模型选择触发器同一规格（26px / 8px 圆角 / border-base / elevated 底）
    const modeBtn = workbench.slice(
      workbench.indexOf('.welcome-composer-footer .mode-btn {'),
      workbench.indexOf('.mode-btn-label {'),
    )
    expect(modeBtn).toContain('border: 1px solid var(--border-base);')
    expect(modeBtn).toContain('border-radius: $radius-md;')
    expect(modeBtn).toContain('background: var(--bg-elevated);')

    // 人格 chip 同形
    const persona = read('src/views/workbench/components/PersonaChip.vue')
    const personaBlock = persona.slice(persona.indexOf('.persona-chip {'), persona.indexOf('.persona-chip-icon'))
    expect(personaBlock).toContain('border: 1px solid var(--border-base);')
    expect(personaBlock).toContain('border-radius: $radius-md;')
    expect(personaBlock).toContain('background: var(--bg-elevated);')

    // 会话输入栏：内槽下线；行首 + 不再有圆形玻璃底特例；快捷条 + 无框
    const composer = read('src/views/workbench/components/ComposerBar.vue')
    expect(composer).not.toContain('.composer-input {')
    expect(composer).not.toContain('.composer-controls > .tool-btn:first-child')
    // 提示词条行（prompts 插槽）下方也要有一道横线，与控件行上方那条同款
    expect(composer).toContain('<div v-if="$slots.prompts" class="composer-prompts">')
    const promptsBlock = composer.slice(
      composer.indexOf('.composer-prompts {'),
      composer.indexOf('/* ---------- 目标模式'),
    )
    expect(promptsBlock).toContain('border-bottom: 1px solid var(--border-subtle);')
    expect(promptsBlock).toContain('padding-bottom: $space-2;')
    const quick = read('src/views/workbench/components/QuickPromptBar.vue')
    const action = quick.slice(quick.indexOf('.qp-action {'), quick.indexOf('/* 高度锁 26px'))
    expect(action).toContain('border: 1px solid transparent;')
    expect(action).toContain('background: transparent;')

    // 发送键周围的 accent 光晕已按用户要求取消（两侧各一处）
    const welcomeSendStart = workbench.indexOf('.welcome-send-btn {')
    const welcomeSend = workbench.slice(welcomeSendStart, workbench.indexOf('}', welcomeSendStart) + 1)
    expect(welcomeSend).not.toContain('box-shadow')
    const sendStart = composer.indexOf('.send-btn {')
    const sendBlock = composer.slice(sendStart, composer.indexOf('}', sendStart) + 1)
    expect(sendBlock).not.toContain('box-shadow')

    // 发送键与底部选项胶囊同高（26px），不再比菜单大一圈
    expect(workbench).toMatch(/\.welcome-composer-footer \.welcome-send-btn \{[\s\S]*?height: 26px;/)
    expect(composer).toMatch(/\.composer-controls \.send-btn \{[\s\S]*?height: 26px;/)
  })

  it('单栏会话框窄窗口不溢出容器（min-width 必须带 100% 封顶）', () => {
    // 旧写法 `min-width: 960px` 在主区不足 960px 时让居中元素溢出容器：
    // 实测主区 820px 时外框仍 960px，左越到侧栏底下、右超出主区 70px，
    // 被 body{overflow-x:hidden} 裁掉，表现为「右边界没在框内 + 输出被切」。
    const workbench = read('src/views/workbench/index.vue')
    expect(workbench).toContain('min-width: min(960px, 100%)')
    expect(workbench).not.toMatch(/\.workbench-content-frame\.is-session \{[^}]*min-width:\s*960px/)
  })

  it('极速模式：连点不回滚新状态，可见性按能力判定', () => {
    const bar = read('src/views/workbench/components/ComposerBar.vue')
    // 请求序号守卫：晚到的失败不许覆盖更新的、已被服务端确认的状态
    expect(bar).toContain('const requestId = ++fastRequestId')
    expect(bar).toContain('if (requestId !== fastRequestId) return')
    // 能否切换由服务层级能力决定（未知一律隐藏，与慢速模式同一条原则）；
    // 真正拒绝仍由 omp 回答，走失败回滚 + toast，所以 tooltip 不自己下断言
    expect(bar).toContain('const fastSupported = computed(')
    expect(bar).toMatch(/supportsFastMode\(currentModel\.value/)
    expect(bar).toMatch(/v-if="[^"]*fastSupported"/)
    // 设置里的功能门默认关闭：不提供极速开关（能力判定是并集的第二道门）
    expect(bar).toContain('if (!session || !settings.fastModeFeatureEnabled) return false')
    expect(read('src/stores/modules/omp-settings.ts')).toContain('fastModeFeatureEnabled: false')
    expect(bar).toContain(':content="t(\'omp.fastMode\')"')
  })

  it('运行指示的秒数直接扫末条用户消息（轮次小结会丢弃无回复轮，表会冻在上一轮）', () => {
    const bar = read('src/views/workbench/components/ComposerBar.vue')
    expect(bar).toContain("message.role === 'user'")
    expect(bar).toContain('now.value - (message.timestamp ?? 0)')
    // 不再在输入栏整段重算轮次（流式期间那是一份每帧 O(N)，且与 TranscriptPane 重复）
    expect(bar).not.toMatch(/computeTurnSummaries\(/)
  })

  it('流式光标挂最后一个块级子元素内部，且经 :deep 穿透 v-html 作用域', () => {
    const md = read('src/views/workbench/components/MessageMarkdown.vue')
    // 挂容器 ::after 会被匿名块盒另起一行（子节点是 <p> 等块级元素）
    expect(md).toContain('.message-prose.is-caret > :deep(*:last-child)::after')
    expect(md).not.toContain('.message-prose.is-caret::after {')
  })

  it('悬浮球与桌宠的 JS 步进动效读同一个开关（CSS 掐不住定时器）', () => {
    const ball = read('src/views/float-ball/index.vue')
    expect(ball).toContain('globalStore.motionEnabled')
    expect(ball).toContain('watch([hasQuota, motionEnabled, prefersReducedMotion, windowVisible]')
    // 球窗是独立 webview，Pinia 只在创建时水合一次——不监听 storage 事件，
    // 主窗口切开关对已开着的球永远不生效
    expect(ball).toContain("window.addEventListener('storage', onStorage)")
    expect(ball).toContain('prefersReducedMotion.value || disposed || !windowVisible.value')
    // 球被收起时 33ms 定时器必须整个停：html.window-hidden 只暂停 CSS 渲染，
    // 掐不住 setInterval 在隐藏 webview 里继续醒（桌宠同款闸门）

    // 桌宠的逐帧定时器与 prefersReducedMotion 并列进同一个闸门
    const pet = read('src/views/desktop-pet/index.vue')
    expect(pet).toContain('globalStore.motionEnabled')
    expect(pet).toContain('prefersReducedMotion.value || !motionEnabled.value')
    expect(pet).toContain('prefersReducedMotion, motionEnabled,')
    expect(pet).toContain("window.addEventListener('storage', onStorageChange)")
  })

  it('任务面板的折叠开关都公开 aria-expanded（概览条计数 + 面板体内区块头）', () => {
    const hud = read('src/views/workbench/components/TaskHudPanel.vue')
    // 概览条的三枚计数经 v-for 描述驱动；面板体内三个区块头是展开/收起的第二入口
    expect(hud).toContain(':aria-expanded="chip.open.value"')
    expect(hud).toContain(':aria-expanded="procOpen"')
    expect(hud).toContain(':aria-expanded="terminalOpen"')
    expect(hud).toContain(':aria-expanded="agentsOpen"')
  })
})

/**
 * v1.28.0 的运行态可读性修复。四条都是「界面上有状态，但用户看不出来」的坑，
 * 共同点是都不靠动效解决——动效只是补充，判据与文案必须在动效关掉后依然成立。
 */
describe('运行态可读性', () => {
  it('极速模式开关按支持判定展示，且乐观更新写到读值真正看的地方', () => {
    const bar = read('src/views/workbench/components/ComposerBar.vue')
    // 目录没命中时回落到会话模型选择器字符串，冷启动那十几秒不至于把开关先藏掉
    expect(bar).toContain("supportsFastMode(currentModel.value ?? { id: session.state.status.model ?? '' })")
    expect(bar).toContain('<MyToggle v-model="fastValue"')
    // 曾经写 `status.fastMode ?? settings.fastMode`：status 里硬初始化为 false（非 undefined），
    // ?? 永远短路，乐观写入 settings 被读值忽略 —— 表现为「点了没反应」
    expect(bar).toContain('sessionFast === undefined ? settings.fastMode : sessionFast')
    expect(bar).toContain('session.state.status.fastMode = value')
  })

  it('发送按钮用纸飞机（库内 Promotion 自 v1.48.10 起映射到 lucide send）', () => {
    // myui v1.48.10 修正了 Promotion 的映射（此前误映射成 lucide megaphone），
    // 发送键直接用库内图标，不再绕道引用 EP 原形状
    for (const file of [
      'src/views/workbench/components/ComposerBar.vue',
      'src/views/workbench/index.vue',
    ]) {
      expect(read(file)).toContain('<MyIcon name="Promotion" class="send-btn-icon" />')
    }
  })

  it('上下文触发器箭头跟随展开状态，并公开 aria-expanded', () => {
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    expect(pane).toContain(":name=\"panelVisible ? 'ChevronDown' : 'ChevronUp'\"")
    expect(pane).toContain(':aria-expanded="panelVisible"')
  })

  it('平均速度只用输出 token（total 含 input/cache，拿它算会虚高一个量级）', () => {
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    expect(pane).toContain('usage.value?.output ?? 0')
    expect(pane).toContain('status.value.sessionTokens.output')
    // 分子必须是 sessionOutputTokens，不能是含 input 的 sessionTokensTotal
    expect(pane).toContain(
      'averageTokensPerSecond(sessionOutputTokens.value, sessionElapsedMs.value)',
    )
    expect(pane).not.toContain(
      'averageTokensPerSecond(sessionTokensTotal.value, sessionElapsedMs.value)',
    )
  })

  it('状态条单行不换行：读数不参与收缩；会话名迁去名称框、可压缩到省略号', () => {
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    const bar = pane.slice(pane.indexOf('.status-bar {'), pane.indexOf('.status-item {'))
    expect(bar).toContain('flex-wrap: nowrap')
    expect(bar).toContain('overflow: hidden')
    // 读数保持完整可读：被压到两行的「平均 42 tok/s」比直接省略更糟
    const item = pane.slice(pane.indexOf('.status-item {'), pane.indexOf('.status-flex {'))
    expect(item).toMatch(/\.status-item \{[^}]*flex-shrink: 0/)
    // 名称已不在信息栏里（最占宽度的一项搬去顶部名称框，读数才有地方站）：
    // 信息栏模板里不允许再出现 status-title，样式块同样清掉
    expect(pane).not.toContain('status-title')
    // 名称框里的长名要 min-width:0，否则 flex 的 min-width:auto 让省略号永远不出现
    const nameBar = read('src/views/workbench/components/SessionNameBar.vue')
    const text = nameBar.slice(nameBar.indexOf('.session-name-text {'), nameBar.indexOf('.session-name-caret {'))
    expect(text).toContain('min-width: 0')
    expect(text).toContain('text-overflow: ellipsis')
  })

  it('两个速度都带 tok/s 单位（裸数字看不出是速度还是计数）', () => {
    for (const file of ['src/languages/modules/zh.ts', 'src/languages/modules/en.ts']) {
      expect(read(file)).toMatch(/tokensPerSecondAvgShort: '[^']*tok\/s'/)
      expect(read(file)).toMatch(/tokensPerSecondNowShort: '[^']*tok\/s'/)
    }
  })

  it('顶部状态条与底部输入卡是同构的两张卡（圆角/描边/底色/投影/内边距一致）', () => {
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    const bar = pane.slice(pane.indexOf('.status-bar {'), pane.indexOf('.status-item {'))

    // 此前状态条是「窗口顶边的一条通栏」：无圆角、只有下边框、内边距比输入卡薄一档，
    // 读起来像系统状态栏而不是本应用的一部分 —— 而它承载的是同一批会话读数。
    expect(bar).toMatch(/border-radius:\s*\$radius-lg;/)
    expect(bar).toMatch(/border:\s*1px solid var\(--border-subtle\);/)
    expect(bar).not.toContain('border-bottom')
    // 两张卡都是浮卡族玻璃底：跟随「界面不透明度」滑杆。
    // 2026-11-04 起从 strong 档换成 --glass-bg-float：两张卡都改成 sticky 悬浮，
    // 压在滚动的消息流之上，alpha 需要更低才能透出背后正文、让模糊有意义
    // （strong 档 0.7 透不出内容，blur 等于糊在窗口底色上）。
    expect(bar).toMatch(/background:\s*var\(--glass-bg-float\);/)
    expect(bar).toContain('backdrop-filter')
    expect(bar).toContain('box-shadow:')

    // 内边距必须与输入卡一致（2026-10-05 一起从 $space-3 收薄到 $space-2：
    // 用户反馈顶栏文字上下留白太大、输入卡也偏高，同构约束保持两张卡等距）
    const composer = read('src/views/workbench/components/ComposerBar.vue')
    const cardAt = composer.indexOf('.composer-bar {')
    // 切片终点要取**样式块内**的下一个注释：'待提交队列' 在文件头部的注释里也出现过，
    // 用 indexOf 会命中那处，切出空串让下面所有断言静默通过。
    const card = composer.slice(cardAt, composer.indexOf('}', cardAt))
    expect(bar).toMatch(/padding:\s*\$space-2 \$space-4;/)
    expect(card).toMatch(/padding:\s*\$space-2 \$space-4;/)
    for (const decl of ['border-radius: $radius-lg;', 'border: 1px solid var(--border-subtle);']) {
      expect(bar).toContain(decl)
      expect(card).toContain(decl)
    }
    // 同构含底色：输入卡与状态条同一块玻璃 token
    expect(card).toMatch(/background:\s*var\(--glass-bg-float\);/)
    expect(card).toContain('backdrop-filter')
  })

  it('右侧栏偏移跟着状态条高度走，不再写死像素', () => {
    const workbench = read('src/views/workbench/index.vue')
    // 变量必须定义在两者的共同祖先 .session-pane 上：
    // 状态条在 .transcript-pane 内、右侧栏是它的兄弟，挂在状态条上两边都取不到。
    // （[\s\S] 而非 [^}]：SCSS 插值 #{...} 自带右花括号，会截断字符类）
    expect(workbench).toMatch(/\.session-pane \{[\s\S]{0,900}?--status-bar-h:/)
    expect(workbench).toMatch(/\.session-hud-rail \{[\s\S]{0,300}?top: calc\(var\(--status-bar-h/)
    expect(workbench).not.toMatch(/\.session-hud-rail \{[\s\S]{0,300}?top: 48px;/)
    // 信息栏经顶栏名称框收起时右侧栏上移到消息区最顶上（类绑在 .session-pane 上）
    expect(workbench).toMatch(/\.session-pane\.info-collapsed \.session-hud-rail \{[\s\S]{0,120}?top: 0;/)

    // 36px 常量只是首帧默认：状态条实际高度随内容变高，必须实测回写
    // （否则任务面板/正文仍按常量避让，压住顶栏右端读数——用户 2026-11-30 报）
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    expect(pane).toContain("'status-bar-height': [height: number]")
    expect(pane).toContain('statusBarObserver = new ResizeObserver(() => {\n    emitStatusBarHeight()')
    expect(workbench).toMatch(/--status-bar-h':\s*`\$\{statusBarHeightPx\}px`/)
    expect(workbench).toContain('@status-bar-height="statusBarHeightPx = $event"')
  })

  it('任务面板右边框与消息流正文右边界同一条线，不压滚动条', () => {
    const workbench = read('src/views/workbench/index.vue')
    // 状态条右边框只是内容框边；正文还要再缩一档 —— 消息流内边距 $space-4
    // （.message-list 的 padding-right 扣掉滚动条槽、槽位又恒定占位，两者相加恒为 $space-4）。
    // 任务面板若贴在状态条那条线上，就会盖住消息流的滚动条（用户 2026-10-28 报）。
    expect(workbench).toMatch(/\.session-stream \{[\s\S]{0,700}?--stream-pad-right: /)
    expect(workbench).toMatch(/\.session-stream \{[\s\S]{0,700}?padding-right: var\(--stream-pad-right\);/)
    expect(workbench).toMatch(
      /\.session-hud-rail \{[\s\S]{0,900}?right: calc\(var\(--stream-pad-right[^)]*?\) \+ #\{\$space-4\}\);/,
    )
    expect(workbench).not.toMatch(/\.session-hud-rail \{[\s\S]{0,900}?right: \$space-3;/)
    // 双栏态切 padding 时必须同时切这个变量，否则卡片边框与面板右边框差 4px
    expect(workbench).toMatch(/\.workbench-content-frame\.side-open \.session-stream \{[\s\S]{0,400}?--stream-pad-right: /)
  })

  it('输入卡内两排控件同高 26px（高度靠内边距凑会差出一道）', () => {
    // 提示词 chip 曾是 padding 浮动高度（≈28px），工具条按钮锁 26px，
    // 同一张卡里差 2px，肉眼读作「间隔不一致」。两处都必须显式锁 height。
    const bar = read('src/views/workbench/components/QuickPromptBar.vue')
    const chip = bar.slice(bar.indexOf('.qp-chip {'), bar.indexOf('/* 行尾'))
    expect(chip).toMatch(/height:\s*26px;/)
    expect(chip).not.toMatch(/padding:\s*\$space-1 \$space-3/)

    const composer = read('src/views/workbench/components/ComposerBar.vue')
    const tool = composer.slice(composer.indexOf('.tool-btn {'), composer.indexOf('.tool-btn:focus-visible'))
    expect(tool).toMatch(/height:\s*26px;/)
  })

  it('模型 / 思考 / 极速各自独立成框，不再合并成一只参数胶囊', () => {
    for (const file of [
      'src/views/workbench/components/ComposerBar.vue',
      'src/views/workbench/index.vue',
    ]) {
      const src = read(file)
      // 胶囊的痕迹：分隔竖线 + 给容器加描边 + 抹掉子控件的框
      expect(src).not.toContain('class="params-sep"')
      expect(src).not.toMatch(/\.(composer-params|welcome-params) \{[^}]*border: 1px solid/)
      expect(src).not.toMatch(/params :deep\(\.picker-trigger\) \{[^}]*border-color: transparent/)
    }
  })

  it('运行指示挂在粘性标记上，扛过工具调用间隙不闪断', () => {
    const bar = read('src/views/workbench/components/ComposerBar.vue')
    expect(bar).toContain('const liveTurn = useSticky(() => turnRunning.value, TURN_HOLD_MS)')
    // useNow 的 holdMs 传 0：宽限窗口已由 liveTurn 提供，两者串联会叠成两倍
    expect(bar).toContain('useNow(1000, () => viewActive.value && liveTurn.value, 0)')
    // 发问到首个字之间 streaming 还是 false，只认它会把指示器藏在那段最需要安抚的窗口；
    // detached 子智能体在跑、而父回合早已 agent_end 的那段静默同样不能藏（实测可达十几分钟）。
    // 判据收敛到 hasLiveWork：同一份逻辑写三处必然走偏——上一轮就因为
    // 「hasPendingAsyncWork 当主信号、子智能体当旁证」而漏判了只有子智能体在跑的情况。
    expect(bar).toContain('const turnRunning = computed(() => hasLiveWork(props.session))')
    expect(bar).toMatch(/v-if="[^"]*liveTurn"/)
    // 位置随参考图放在左侧工具簇（restore-btn 之后），不是工具条正中
    const at = bar.indexOf('class="turn-running"')
    expect(at).toBeGreaterThan(bar.indexOf('class="tool-btn restore-btn"'))
    expect(at).toBeLessThan(bar.indexOf('class="composer-flex"'))
  })
})
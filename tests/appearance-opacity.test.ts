import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  FONT_SIZE_BASE_PX,
  FONT_SIZE_DEFAULT_PX,
  FONT_SIZE_MAX_PX,
  FONT_SIZE_MIN_PX,
  FONT_SIZE_STEP_PX,
  OPACITY_MAX_PERCENT,
  OPACITY_MIN_PERCENT,
  clampFontScale,
  clampSolidity,
  fontScaleToPx,
  percentToSolidity,
  pxToFontScale,
  solidityToPercent,
} from '@/utils/appearance'

/**
 * 外观不透明度：换算边界 + 玻璃 token 契约。
 *
 * 背景（2026-09）：滑杆原先是「基数 × 乘子」实现，透出模式下玻璃基数只有 0.3，
 * 拉满 100% 依然很透；且弹层与常驻界面共用同一 token，下拉菜单背后的标题文字
 * 会直接透上来与菜单文字糊在一起。这里守护三件事：
 *  1. 换算函数在 40/100 两端严格对应「设计基线 / 完全不透明」；
 *  2. 玻璃 token 用实心度插值，且 solidity=1 时 alpha 必须到 1（不再被基数封顶）；
 *  3. 弹窗族有独立 token，EP 浮层引用它而不是界面族。
 */
const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

describe('外观不透明度换算', () => {
  it('百分数与实心度双向对应滑杆两端', () => {
    expect(percentToSolidity(OPACITY_MIN_PERCENT)).toBe(0)
    expect(percentToSolidity(OPACITY_MAX_PERCENT)).toBe(1)
    expect(solidityToPercent(0)).toBe(OPACITY_MIN_PERCENT)
    expect(solidityToPercent(1)).toBe(OPACITY_MAX_PERCENT)
    expect(percentToSolidity(70)).toBeCloseTo(0.5, 6)
    expect(solidityToPercent(0.5)).toBe(70)
  })

  it('超出滑杆区间与非法值都被夹取', () => {
    expect(percentToSolidity(0)).toBe(0)
    expect(percentToSolidity(999)).toBe(1)
    expect(percentToSolidity(Number.NaN)).toBe(0)
    expect(clampSolidity(-1)).toBe(0)
    expect(clampSolidity(2)).toBe(1)
    expect(clampSolidity(Number.NaN)).toBe(0)
  })
})

describe('界面字号换算', () => {
  it('px 与缩放倍数双向对应滑杆两端（锚定正文 14px）', () => {
    expect(FONT_SIZE_BASE_PX).toBe(14)
    expect(pxToFontScale(FONT_SIZE_MIN_PX)).toBeCloseTo(12 / 14, 6)
    expect(pxToFontScale(FONT_SIZE_MAX_PX)).toBeCloseTo(18 / 14, 6)
    expect(fontScaleToPx(1)).toBe(FONT_SIZE_DEFAULT_PX)
    expect(pxToFontScale(FONT_SIZE_DEFAULT_PX)).toBe(1)
    expect(fontScaleToPx(12 / 14)).toBe(FONT_SIZE_MIN_PX)
    expect(fontScaleToPx(18 / 14)).toBe(FONT_SIZE_MAX_PX)
  })

  it('滑杆每一档都能往返（滚轮步进 1px 不跳档、不停滞）', () => {
    // 步进 1px，7 档全在区间内：往返换算必须收敛到同一格，否则滚一格跳两格
    for (let px = FONT_SIZE_MIN_PX; px <= FONT_SIZE_MAX_PX; px += FONT_SIZE_STEP_PX) {
      expect(fontScaleToPx(pxToFontScale(px))).toBe(px)
    }
    // 非整 px（外部改写的持久化值）对齐到最近一档
    expect(fontScaleToPx(pxToFontScale(13.4))).toBe(13)
    expect(fontScaleToPx(pxToFontScale(15.6))).toBe(16)
    expect(FONT_SIZE_STEP_PX).toBe(1)
  })

  it('越界与非法值夹取到合法区间（非有限值回落基线）', () => {
    expect(pxToFontScale(0)).toBeCloseTo(12 / 14, 6)
    expect(pxToFontScale(999)).toBeCloseTo(18 / 14, 6)
    expect(pxToFontScale(Number.NaN)).toBe(1)
    expect(clampFontScale(-1)).toBeCloseTo(12 / 14, 6)
    expect(clampFontScale(5)).toBeCloseTo(18 / 14, 6)
    expect(clampFontScale(Number.NaN)).toBe(1)
  })

  it('旧百分比持久化值落在新区间内（升级不弹回、不越界）', () => {
    // 旧滑杆两端 85% / 130%：夹取后正好是新区间两端，视觉差 < 1px
    expect(clampFontScale(0.85)).toBeCloseTo(12 / 14, 6)
    expect(clampFontScale(1.3)).toBeCloseTo(18 / 14, 6)
    expect(fontScaleToPx(0.85)).toBe(FONT_SIZE_MIN_PX)
    expect(fontScaleToPx(1.3)).toBe(FONT_SIZE_MAX_PX)
  })

  it('App.vue 把字号缩放写到根元素，store 持久化该字段', () => {
    const app = read('src/App.vue')
    // 旋钮是 myui 的 --fs-scale（v1.2.0 起），不是应用侧自造变量：
    // 应用侧同名声明会被 myui 的 `:root, html.dark` 在深色模式压过（滑杆失效），
    // 所以只能写内联样式（优先级高于任何选择器）。
    expect(app).toContain("setProperty('--fs-scale'")
    expect(app).not.toContain("setProperty('--ui-font-scale'")
    expect(app).toContain('clampFontScale')
    const store = read('src/stores/modules/global.ts')
    expect(store).toContain("'uiFontScale'")
  })
})

describe('玻璃 token 契约', () => {
  const tokens = read('src/styles/tokens.scss')

  it('界面族与弹窗族各有独立实心度变量', () => {
    expect(tokens).toContain('--ui-solidity')
    expect(tokens).toContain('--ui-popup-solidity')
    // 旧乘子写法必须彻底移除（否则同一变量被两套语义消费）
    expect(tokens).not.toContain('--ui-transparency')
  })

  it('实心度为 1 时玻璃底完全不透明', () => {
    // 形如 calc(<base> + <span> * var(--ui-...))：base + span 必须等于 1
    const lerps = [...tokens.matchAll(/calc\(([\d.]+)\s*\+\s*([\d.]+)\s*\*\s*var\(--ui-(?:solidity|popup-solidity)/g)]
    expect(lerps.length).toBeGreaterThanOrEqual(8)
    for (const [, base, span] of lerps) {
      expect(Number(base) + Number(span)).toBeCloseTo(1, 6)
    }
  })

  it('弹窗族 token 由弹窗实心度驱动', () => {
    expect(tokens).toMatch(/--glass-bg-popup:[^;]*var\(--ui-popup-solidity/)
  })

  it('外壳表面同时跟随主题色相与界面实心度', () => {
    for (const name of ['--surface-translucent', '--surface-translucent-hover', '--glass-bg', '--glass-bg-strong']) {
      expect(tokens).toMatch(new RegExp(`${name}:[^;]*var\\(--accent-hue\\)[^;]*var\\(--ui-solidity`))
    }
    expect(tokens).toMatch(/--glass-bg-popup:[^;]*var\(--accent-hue\)[^;]*var\(--ui-popup-solidity/)

    const models = read('src/views/settings/components/ModelsPanel.vue')
    for (const token of ['--glass-bg', '--surface-translucent', '--surface-translucent-hover']) {
      expect(models).toContain(`var(${token})`)
    }
  })
})

describe('Element Plus 浮层引用弹窗 token', () => {
  const theme = read('src/styles/element-theme.scss')

  it('下拉/对话框/通知/抽屉/消息框走 --glass-bg-popup', () => {
    for (const selector of [
      '.el-dialog',
      '.el-drawer',
      '.el-message',
      '.el-notification',
      '.el-message-box',
    ]) {
      const block = theme.slice(theme.indexOf(selector))
      const body = block.slice(0, block.indexOf('}'))
      expect(body).toContain('--glass-bg-popup')
    }
    // popper 族的 !important 背景也必须是弹窗 token
    expect(theme).toContain('background: var(--glass-bg-popup) !important')
  })

  it('弹窗族面板不再直接消费界面族 token', () => {
    const popupPanels = [
      'src/views/workbench/components/AgentDetailPanel.vue',
      'src/views/workbench/components/TranscriptPane.vue',
    ]
    for (const file of popupPanels) {
      expect(read(file)).toContain('--glass-bg-popup')
    }
  })

  it('任务面板与顶部信息栏共用悬浮卡背景', () => {
    const hud = read('src/views/workbench/components/TaskHudPanel.vue')
    const panel = hud.slice(hud.indexOf('.todo-panel {'), hud.indexOf('&.collapsed'))
    expect(panel).toMatch(/background:\s*var\(--glass-bg-float\);/)
  })
})

describe('外观设置接线', () => {
  it('App.vue 把两个实心度写到根元素', () => {
    const app = read('src/App.vue')
    expect(app).toContain("setProperty('--ui-solidity'")
    expect(app).toContain("setProperty('--ui-popup-solidity'")
  })

  it('global store 持久化两个字段', () => {
    const store = read('src/stores/modules/global.ts')
    expect(store).toContain("'uiSolidity'")
    expect(store).toContain("'popupSolidity'")
  })
})

describe('工作台内容框与底层壁纸', () => {
  it('会话框单栏 70%、并排态铺开并按 token 封顶', () => {
    const workbench = read('src/views/workbench/index.vue')

    expect(workbench).toContain('container-type: inline-size')
    expect(workbench).toContain('workbench-content-frame')
    expect(workbench).toContain('width: 70%')
    // 窄窗口下外框跟着容器收缩（min-width 直接写 960px 会溢出主区、
    // 被 body 的 overflow-x:hidden 裁掉右侧）
    expect(workbench).toContain('min-width: min(960px, 100%)')
    // 并排态「先铺开、再封顶」，且下限不低于单栏 70%：超宽屏下单栏 70%
    // 可能超过封顶值（2560 屏单栏 1792 > 1680），不带 max 时打开副窗
    // 外框反而变窄（v1.78.2 实测）。这条替代了旧的 @container 1371px 兜底
    expect(workbench).toContain('width: min(100%, max(70%, var(--session-shell-max)))')
    // 旧兜底必须消失：95% 会让并排态在窄窗口反而缩回去，与铺开的目的相反
    expect(workbench).not.toMatch(/@container workbench \(max-width: 1371px\)/)
    expect(workbench).toContain('background: var(--surface-translucent)')

    const settings = read('src/views/settings/index.vue')
    expect(settings).toContain('.settings-content:not(.is-model)')
    expect(settings).toContain('background: var(--surface-translucent)')
  })

  it('壁纸固定在底层，透明度交给内容框实心度控制', () => {
    const app = read('src/App.vue')
    const reset = read('src/styles/reset.scss')

    expect(app).toContain('const wallpaperOpacity = computed(() => 1)')
    expect(reset).toMatch(/\.app-wallpaper\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?z-index:\s*-1;/)
  })

  // 回归现场（用户日志 2026-11-03）：图库放在 D:\相册与图片 这类 scope 外目录，
  // convertFileSrc 拼出的 asset URL 每次启动都被 Rust 侧 403——前端看着「设置成功」，
  // 壁纸一次都没渲染，用户描述为「重启后失效」。修复把图片收进应用自管目录，
  // 所以 scope 必须覆盖它；少了这条就会静默退回原 bug。
  it('本地壁纸收进应用自管目录，asset 协议 scope 覆盖它', () => {
    const conf = JSON.parse(read('src-tauri/tauri.conf.json')) as {
      app: { security: { assetProtocol: { enable: boolean; scope: string[] } } }
    }
    const { enable, scope } = conf.app.security.assetProtocol
    expect(enable).toBe(true)
    expect(scope).toContain('$APPLOCALDATA/wallpapers/**')

    // 选图链路必须经过导入命令：直接用 convertFileSrc(用户路径) 会绕过自管目录
    const settings = read('src/views/settings/index.vue')
    expect(settings).toMatch(/const stored = await importWallpaper\(picked\)[\s\S]*?convertFileSrc\(stored\)/)
    // 且不能再把用户原图直接转成 asset URL
    expect(settings).not.toMatch(/convertFileSrc\(picked\)/)
  })

  // 回归现场（用户反馈 2026-11-04）：「无法修改背景图片了」——选新图后壁纸不变。
  // 壁纸副本当时固定命名 wallpaper.<ext>，换同格式图片时路径不变 → asset URL 不变；
  // 浏览器对同一 background-image URL 不重新取图（实测 Chromium：重复设置同一 URL
  // 请求计数不增加），前端 watch 也不触发，界面继续显示旧图。
  // 契约：导入目标文件名必须带唯一后缀，保证每次换图都得到新 URL。
  it('壁纸副本文件名逐次唯一（换图才会产生新 asset URL）', () => {
    const rs = read('src-tauri/src/wallpaper.rs')
    // 目标路径由名字生成函数给出，而不是固定 stem + ext
    expect(rs).toContain('wallpaper_file_name')
    expect(rs).toMatch(/let target = wallpaper_file_name\(dir, &ext\);/)
    // 名字含时间戳后缀 → 同格式换图也换路径
    expect(rs).toMatch(/format!\("\{WALLPAPER_STEM\}-\{millis\}\.\{ext\}"\)/)
    // 旧的固定命名写法不得回归
    expect(rs).not.toMatch(/dir\.join\(format!\("\{WALLPAPER_STEM\}\.\{ext\}"\)\)/)
  })
})

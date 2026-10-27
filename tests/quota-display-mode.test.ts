import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 配额展示口径（已用 / 剩余）跨窗口生效的契约。
 *
 * 曾经「切换不生效」有两个独立根因，都不是样式问题：
 *
 * 1. 悬浮球与悬浮面板是**各自独立的 webview**，Pinia 只在创建时从 localStorage
 *    水合一次。它们原来读本窗口 store 里的 `quotaDisplayMode`，主窗口改完永远不会
 *    推到这边——隐藏再打开也不行。广播载荷本来就带 displayMode（托盘文案靠它），
 *    消费端却不用，于是口径被「读一次就冻住」。
 * 2. 悬浮面板的刷新按钮走 Rust `quota_refresh_all`，那条载荷**漏了 displayMode**，
 *    托盘按缺字段兜底成「已用」，表现为「切了又弹回去」。
 *
 * 这两处都钉在源码形态上：它们是跨 webview 的时序问题，运行时单测覆盖不到，
 * 而一旦回退正是用户可见的 bug。
 */
const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

const ball = read('src/views/float-ball/index.vue')
const panel = read('src/views/float-panel/index.vue')
const quotaStore = read('src/stores/modules/quota.ts')
const quotaRust = read('src-tauri/src/quota/mod.rs')
const settingsIndex = read('src/views/settings/index.vue')
const queryDialog = read('src/views/settings/components/QuotaQueryDialog.vue')

describe('配额展示口径 · 跨窗生效', () => {
  it('球与面板优先取广播载荷的口径，而不是本窗口 store', () => {
    // 这是本次修复的核心：载荷到达后口径随之更新，而不是停在 webview 创建时的快照
    expect(ball).toContain('broadcast.value?.displayMode ?? settings.quotaDisplayMode')
    expect(panel).toContain('broadcast.value?.displayMode ?? settings.quotaDisplayMode')
    // 不允许再出现直接拿 store 当唯一真源的写法
    expect(ball).not.toMatch(/const displayMode = computed\(\(\) => settings\.quotaDisplayMode\)/)
    expect(panel).not.toMatch(/const displayMode = computed\(\(\) => settings\.quotaDisplayMode\)/)
  })

  it('Rust 主动刷新路径的载荷补齐 displayMode（否则托盘按已用兜底）', () => {
    // 前端广播口径靠这个字段渲染托盘文案
    expect(quotaStore).toMatch(/const payload: QuotaBroadcast = \{[\s\S]*?displayMode: quotaDisplayMode\(\)/)
    // Rust 这条路径必须同样带上，否则手动刷新会把托盘口径悄悄翻回「已用」
    expect(quotaRust).toMatch(/"displayMode": display_mode/)
    // 且是沿用上次广播值，而不是写死 used
    expect(quotaRust).toContain('payload.get("displayMode").cloned()')
  })

  it('环的填充随口径翻转，但颜色阈值恒按已用占比', () => {
    // 球：remaining 时取 100 - 已用（经 ringOf 换算，两个环共用）
    expect(ball).toMatch(/return displayMode\.value === 'remaining' \? 100 - used : used/)
    expect(ball).toContain('const ring5 = computed(() => ringOf(used5.value))')
    // 面板此前恒用 metricPercent（已用），与球打架；现在也走翻转后的 ringPercent
    expect(panel).toContain('function ringPercent(metric: QuotaMetric)')
    expect(panel).toMatch(/displayMode\.value === 'remaining' \? 100 - used : used/)
    // 模板里的环确实改用 ringPercent，且 stroke 颜色仍走 toneOf（内部用已用占比）。
    // 锚点用 stroke-dasharray：面板里还有别的 <svg>，按位置切片会取错元素
    const ringAt = panel.indexOf('stroke-dasharray')
    expect(ringAt, '未找到配额环').toBeGreaterThanOrEqual(0)
    const circle = panel.slice(panel.lastIndexOf('<circle', ringAt), panel.indexOf('/>', ringAt))
    expect(circle).toContain('ring(ringPercent(metric))')
    expect(circle).toContain('ringPercent(metric) == null')
    expect(circle).toContain('toneOf(metric)')
    expect(circle).not.toContain('ring(metricPercent(metric))')
  })

it('设置页「试查询」预览跟随当前口径', () => {
    // 经 quotaDisplayMode() 取值而不是直接引 settings store：后者会把对话框
    // 绑死在 Pinia 上（该组件的草稿用例挂载时不激活 pinia）
    expect(queryDialog).toContain('metricValueText(metric, quotaDisplayMode())')
    expect(queryDialog).toContain("from '@/stores/modules/quota'")
    expect(settingsIndex).toContain('settings.setQuotaDisplayMode')
  })
})
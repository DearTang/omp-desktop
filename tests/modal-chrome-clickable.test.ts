/**
 * 模态遮罩期间仍需可点的壳层 chrome。
 *
 * MyUI 弹窗基于 reka Dialog：打开时把 body 锁成 pointer-events:none（只放行
 * 弹窗内容）。窗口三键、更新/安装卡片、退出最大化、远程端状态横幅都不属于
 * 弹窗内容，Teleport 到 body 或挂在 #app 下时会继承 none——表现是「看得见
 * 点不到」，浏览器不报错。happy-dom 不做样式继承，只能靠源码断言兜住
 * （2026-11-30 ask 插图查看器同类缺陷修复时补的守门）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '..')

/** 取某个选择器的第一个规则块（到第一个 `}` 为止，够断言块首声明） */
function ruleBlock(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}\\s*\\{[^}]*\\}`).exec(source)?.[0] ?? ''
}

describe('模态期间壳层 chrome 仍可点', () => {
  it('窗口键：恢复指针事件，层级高于弹窗（2000）且低于图片查看器（2500）', () => {
    const source = readFileSync(resolve(ROOT, 'src/components/WindowControls/index.vue'), 'utf8')
    const rule = ruleBlock(source, '.win-controls')
    expect(rule).toContain('pointer-events: auto')
    const zIndex = Number(/z-index:\s*(\d+)/.exec(rule)?.[1] ?? 0)
    expect(zIndex).toBeGreaterThan(2000)
    expect(zIndex).toBeLessThan(2500)
  })

  it('更新卡片、安装引导、退出最大化、远程端横幅都恢复指针事件', () => {
    expect(
      ruleBlock(readFileSync(resolve(ROOT, 'src/components/AppUpdateNotice/index.vue'), 'utf8'), '.update-stack'),
      '更新卡片',
    ).toContain('pointer-events: auto')
    expect(
      ruleBlock(readFileSync(resolve(ROOT, 'src/components/OmpInstallNotice/index.vue'), 'utf8'), '.oin'),
      '安装引导',
    ).toContain('pointer-events: auto')
    expect(
      ruleBlock(readFileSync(resolve(ROOT, 'src/layouts/AppShell.vue'), 'utf8'), '.exit-maximize'),
      '退出最大化',
    ).toContain('pointer-events: auto')
    const mobile = readFileSync(resolve(ROOT, 'src/mobile/App.vue'), 'utf8')
    expect(ruleBlock(mobile, '.banner'), '断线横幅').toContain('pointer-events: auto')
    expect(ruleBlock(mobile, '.update-banner'), '网页更新横幅').toContain('pointer-events: auto')
  })
})

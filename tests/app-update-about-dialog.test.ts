/**
 * 「关于」的更新入口契约（应用版本行 + omp CLI 行）。
 *
 * 回归现场一（对话框侧）：应用启动时静默检查一次（app-update store 的 checkOnce），
 * 此后 `release` 就一直留在内存里。AboutDialog 打开时用 `if (!update.release)` 兜底，
 * 于是只要启动那次拿到过 release（哪怕是几小时前的旧版本），打开对话框就
 * **完全不再发请求**，界面永远显示启动那一刻的结论；用户必须再手点一次
 * 「检查更新」才看得到新版本。修复是打开即无条件 check(false)，由 store 内
 * 的在飞合并保证不会重复发。
 *
 * 回归现场二（设置页侧）：设置页「关于」原先只有三行只读版本号（应用版本 / OMP /
 * 界面框架），既没有更新提示也没有更新按钮 —— 用户在这个页面里根本看不到有新版本，
 * 必须退出设置、去左下角点版本号才可能发现。修复是抽出 AboutUpdateSection，
 * 让对话框与设置页**共用同一实现**，而不是各画一套（各画一套必然再次跑偏）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (file: string): string => readFileSync(resolve(process.cwd(), file), 'utf8')
/** 去掉块注释与行注释：注释里复述旧写法（说明为什么改）是合理的，不该被断言当成代码 */
const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const SECTION_PATH = 'src/views/workbench/components/AboutUpdateSection.vue'
const DIALOG_PATH = 'src/views/workbench/components/AboutDialog.vue'
const SETTINGS_PATH = 'src/views/settings/index.vue'

const section = read(SECTION_PATH)
const sectionCode = stripComments(section)
const dialogCode = stripComments(read(DIALOG_PATH))
const settingsCode = stripComments(read(SETTINGS_PATH))

describe('更新入口只有一个实现，两处共用', () => {
  it('对话框与设置页「关于」都渲染同一个 AboutUpdateSection', () => {
    expect(dialogCode).toContain("import AboutUpdateSection from './AboutUpdateSection.vue'")
    // 对话框传 hide-check（检查按钮挪进底部操作栏）+ ref（expose 的 checkAll 复用），仍是同一实现
    expect(dialogCode).toMatch(/<AboutUpdateSection\s+ref="updateSection"\s+hide-check\s*\/>/)

    expect(settingsCode).toContain("import AboutUpdateSection from '@/views/workbench/components/AboutUpdateSection.vue'")
    expect(settingsCode).toContain('<AboutUpdateSection />')
  })

  it('对话框的「检查更新」进 footer，但检查逻辑复用共用组件（不另起一套）', () => {
    // 状态机与检查动作只在共用组件里；对话框只摆按钮、经 expose 调 checkAll
    expect(dialogCode).toContain('updateSection?.checkAll()')
    expect(dialogCode).not.toContain('function checkAll')
    expect(dialogCode).toContain('health.checking.value')
  })

  it('更新状态机只存在于共用组件，两个调用方都不自己画一套', () => {
    // 下载/安装/重试这些状态机动作必须只在共用组件里出现
    for (const action of ['update.accept()', 'update.install()', 'update.retry()']) {
      expect(sectionCode).toContain(action)
      expect(dialogCode).not.toContain(action)
      expect(settingsCode).not.toContain(action)
    }
    // 设置页此前那三行只读版本号（没有更新入口）已下线
    expect(settingsCode).not.toContain("t('omp.appVersion')")
  })
})

describe('关于对话框打开即检查更新', () => {
  it('打开时无条件触发检查，不再被「已有 release」短路', () => {
    expect(dialogCode).toContain('void update.check(false)')
    // 曾经的短路条件：只要启动时拿到过 release，之后打开关于就不再检查
    expect(dialogCode).not.toMatch(/if\s*\(\s*!update\.release\s*\)/)
  })

  it('手动「检查更新」走同一条路径（不另起一套状态机）', () => {
    expect(sectionCode).toContain('function checkAll()')
    expect(sectionCode).toMatch(/function checkAll\(\)[\s\S]{0,200}update\.check\(false\)/)
  })
})

describe('设置页「关于」进入即检查更新', () => {
  it('切到 about 页触发检查，且 immediate 兜住 ?section=about 直达', () => {
    // 路由 watch 在 setup 期就把 activeKey 设成 about，晚注册的 watch 收不到那次变化；
    // 不加 immediate 会重现「直达关于页永远停在启动时旧结论」的老毛病
    expect(settingsCode).toMatch(/watch\(\s*activeKey,[\s\S]{0,400}?\{ immediate: true \}/)
    expect(settingsCode).toMatch(/if \(key !== 'about'\) return/)
    expect(settingsCode).toMatch(/updateStore\.check\(false\)/)
    expect(settingsCode).toMatch(/health\.check\(false\)/)
  })
})

describe('应用更新检查的超时预算', () => {
  // 抓页面这一步已移到 Rust（列表页无 CORS 头，webview 直接 fetch 会被挡），
  // 超时常量也随之落到 app_update.rs；前端不再有自己的预算。
  const rust = read('src-tauri/src/app_update.rs')

  it('页面抓取超时按冷连接留足余量（实测冷 5.05s / 热 0.35s）', () => {
    const match = rust.match(/const PAGE_TIMEOUT: Duration = Duration::from_secs\((\d+)\)/)
    expect(match).not.toBeNull()
    const timeout = Number((match as RegExpMatchArray)[1])
    // 8s 只比冷连接多 3s，弱网必然踩线；20s 才是有意义的余量
    expect(timeout).toBeGreaterThanOrEqual(15)
  })
})

/**
 * omp CLI 的更新入口必须能在「关于」里就地点击。
 *
 * 回归现场：CLI 行只有一个只读 MyTag，唯一的更新按钮在左下角卡片上，而卡片
 * z-index 低于对话框 —— 打开「关于」时正好被盖住，于是用户只能关掉对话框、
 * 挪到左下角才能更新。应用更新那行一直有完整状态机按钮，CLI 行没有，两边不对称。
 */
describe('关于里的 omp CLI 更新入口', () => {
  it('CLI 行有可点的更新按钮，且走 health 单例（不另起一套更新逻辑）', () => {
    expect(sectionCode).toMatch(/function updateOmpCli\(\)[\s\S]{0,120}health\.update\(\)/)
    // 按钮挂在 outdated 态上；更新中换成 loading 的「更新中…」
    expect(sectionCode).toMatch(/v-if="health\.status\.value === 'outdated' && health\.updating\.value"/)
    expect(sectionCode).toMatch(/v-else-if="health\.status\.value === 'outdated'"/)
    expect(sectionCode).toMatch(/@click="updateOmpCli"/)
    // 更新失败原因就地展示，不吞进 toast
    expect(sectionCode).toContain('health.updateError.value')
  })
})

describe('更新按钮文案统一', () => {
  const zh = read('src/languages/modules/zh.ts')
  const en = read('src/languages/modules/en.ts')
  const card = read('src/components/AppUpdateNotice/index.vue')

  const valueOf = (src: string, key: string): string => {
    const match = src.match(new RegExp(`^\\s*${key}:\\s*'([^']*)'`, 'm'))
    expect(match, `缺少词条 ${key}`).not.toBeNull()
    return (match as RegExpMatchArray)[1]
  }

  it('应用更新与 CLI 更新的「开始更新」按钮用同一个词条', () => {
    // 同一个动作只有一种说法：卡片、关于（共用组件）、应用更新行都读 omp.updateNow
    expect(card).toContain("t('omp.updateNow')")
    expect(sectionCode).toContain("t('omp.updateNow')")
    // 两个旧词条都已下线，避免同一动作留着两套说法
    expect(sectionCode).not.toContain("t('omp.appUpdateStart')")
    expect(card).not.toContain("t('omp.appUpdateStart')")
    expect(zh).not.toContain('appUpdateStart')
    expect(en).not.toContain('appUpdateStart')
  })

  it('中英文案取值一致（两处不再一个叫「更新」一个叫「立即更新」）', () => {
    expect(valueOf(zh, 'updateNow')).toBe('更新')
    expect(valueOf(en, 'updateNow')).toBe('Update')
  })

  it('「已是最新版本，无需更新」这条结论已下线', () => {
    // 退出码 0 说明不了安装被换掉，旧实现拿它冒充成功；结论已拆成
    // 「版本变了 / 版本没变 / 版本读不到」三种，任何一处都不该再冒出旧词条
    expect(zh).not.toContain('updateAlreadyLatest')
    expect(en).not.toContain('updateAlreadyLatest')
    const health = read('src/composables/useOmpHealth.ts')
    expect(health).not.toContain('updateAlreadyLatest')
    expect(health).toContain('omp.updateNoVersionChange')
    expect(health).toContain('omp.updateVersionUnknown')
  })
})

describe('插件更新卡片：点「更新」直接升级', () => {
  const card = stripComments(read('src/components/AppUpdateNotice/index.vue'))
  const composable = stripComments(read('src/composables/usePluginUpdates.ts'))
  const panel = stripComments(read('src/views/settings/components/PluginsPanel.vue'))

  it('卡片不再跳设置页，直接调共享 upgradeAll', () => {
    expect(card).not.toContain('router.push')
    expect(card).not.toContain('goPluginSettings')
    expect(card).toContain('pluginUpdates.upgradeAll(')
    expect(card).toContain("t('omp.updateNow')")
  })

  it('卡片与面板「升级全部」共用同一条执行路径', () => {
    expect(composable).toContain('async function upgradeAll(')
    expect(panel).toContain('updates.upgradeAll(')
    // 面板不再自己拼市场 / npm 两套升级命令
    expect(panel).not.toContain('const npmItems = updates.outdated.value.filter')
  })

  it('升级中有 loading 态并防连点', () => {
    expect(card).toContain(':loading="pluginUpdates.upgrading.value"')
    expect(composable).toContain('if (upgrading.value')
  })

  /**
   * 远程只读房间：命令桥会在桌面渲染层拒绝并抛回原因，远程端不该预先知道
   * viewOnly 档位（见 remote-cmd-policy.ts），所以不能预先禁用按钮；
   * 只能保证失败时把真实原因带进 toast，而不是只报一串插件名。
   */
  it('升级失败原因透传到提示，不被吞掉', () => {
    expect(composable).toContain('reason: string')
    expect(card).toContain('reason }')
    expect(card).toContain('pluginUpgradeFailedSome')
  })
})

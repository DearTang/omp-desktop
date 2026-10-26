/**
 * 远程控制端入口（手机 + 电脑浏览器同一份产物）。
 *
 * 自本次改造起，本产物**复用桌面工作台的渲染组件**（MessageRow / ToolCard /
 * TaskHudPanel / ContextPanel / UiRequestDialog …），因此样式栈与桌面同源：
 * reset → EP 深色变量 → myui 组件样式 → myui 的 EP 覆盖层 → tokens →
 * 应用侧 EP 微调。顺序不能调（`myui-compat.scss` 必须在 `myui/styles` 之后，
 * `element-theme.scss` 必须在 `myui/element-theme` 之后），漏引 `myui/styles`
 * 会让 `.my-icon` 失去尺寸约束，SVG 图标被拉伸成整块色板（桌面端踩过）。
 *
 * i18n 同样换成桌面那一份（`@/languages`）：要复用的组件内部用的是全局 `t`，
 * 手机端原有一套独立语言包已并入其中的 `mobile.*` 命名空间。语言取浏览器语言。
 *
 * 仍不引的东西：路由、Pinia、Tauri 桥。Tauri 才有的三个动作（开外链 /
 * 用本地程序打开路径 / 超长输出落盘）由 `installWebBridge` 换成浏览器替身，
 * 否则它们在 Web 里是**静默哑火**——不报错、不提示，只是点了没反应。
 */
import { createApp } from 'vue'
import 'element-plus/theme-chalk/dark/css-vars.css'
import 'myui/styles'
import 'myui/element-theme'
import '@/styles/reset.scss'
import '@/styles/myui-compat.scss'
import '@/styles/tokens.scss'
import '@/styles/element-theme.scss'

import App from './App.vue'
import { remote } from './store'
import { installWebBridge } from '@/api/omp/web-bridge'
import i18n, { getExplicitLocale, setLocale, type LocaleCode } from '@/languages/index'
import { setupMyUII18n, setOverlayLabels } from '@/components/MyUI'

// Web 端没有桌面的语言设置面板：用户显式选过就用记录，否则跟随浏览器语言。
// 桌面端保持「无记录 = 默认中文」不变。
const initialLocale: LocaleCode =
  getExplicitLocale() ?? (navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en')
setLocale(initialLocale)
// setupMyUII18n 的入参类型是 myui 自己收窄的 i18n 形状，与 vue-i18n 的
// ComposerIntl 泛型无法由推断统一（同桌面 main.ts 的写法），只做一次断言。
const myuiI18n = i18n as unknown as Parameters<typeof setupMyUII18n>[0]
setupMyUII18n(myuiI18n)
setOverlayLabels(() => ({
  confirm: i18n.global.t('common.confirm'),
  cancel: i18n.global.t('common.cancel'),
}))

/**
 * 主题类：tokens.scss 的变量定义在 `:root, html.dark` 与 `html.light` 上，
 * 桌面端由 App.vue 按用户设置切换。Web 端没有外观设置面板，跟随系统的
 * `prefers-color-scheme`——不装类的话浅色系统下会拿到暗色变量（可用但反直觉）。
 */
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)')
function applyTheme(): void {
  document.documentElement.classList.toggle('dark', darkQuery.matches)
  document.documentElement.classList.toggle('light', !darkQuery.matches)
}
applyTheme()
darkQuery.addEventListener('change', applyTheme)

/**
 * Tauri 动作的浏览器替身。
 *
 * - `open_url`：桌面走 Rust（有 http/https 白名单）。Web 端 Rust 不在，白名单
 *   只能在这里自己判——直接 `window.open` 任意串会把 `javascript:` 这类
 *   协议送进新标签；Rust 拦的这里必须同样拦。
 * - `open_in_app`：桌面用资源管理器/VS Code 打开电脑上的路径。浏览器没有
 *   本机文件系统权限，这条路在 Web 端**不存在**：明确拒绝（而不是静默成功），
 *   调用方会把原因 toast 出来。
 * - `save_transcript_output`：桌面把超长工具输出落盘到应用缓存目录。Web 端
 *   改成本地下载（Blob + a[download]），路径与体积照常回报，卡片文案不变；
 *   但「打开所在文件夹」对它没有意义，故 open_in_app 的拒绝也覆盖这个场景。
 */
installWebBridge((cmd, args) => {
  if (cmd === 'open_url') {
    const url = String(args.url ?? '')
    if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error(i18n.global.t('omp.openFailed')))
    window.open(url, '_blank', 'noopener,noreferrer')
    return Promise.resolve(undefined)
  }
  if (cmd === 'open_in_app') {
    return Promise.reject(new Error(i18n.global.t('mobile.bridge.noLocalOpen')))
  }
  if (cmd === 'save_transcript_output') {
    const text = String(args.text ?? '')
    const name = `${String(args.toolName ?? 'output').replace(/[^\w.-]+/g, '-').slice(0, 60) || 'output'}.txt`
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const href = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = href
    anchor.download = name
    anchor.click()
    // 浏览器不保证即时释放成功，晚点回收即可（下载已在新标签发起）
    window.setTimeout(() => URL.revokeObjectURL(href), 60_000)
    return Promise.resolve({
      path: name,
      folder: i18n.global.t('mobile.bridge.downloadedFolder'),
      bytes: blob.size,
    })
  }
  return undefined
})

const app = createApp(App)
app.use(i18n)
// EP 自身文案（分页 / 空态 / 日期选择）由 App.vue 的 <el-config-provider> 跟随
// 同一个 locale —— 与桌面端 App.vue 同一做法，不在这里另起一套注入路径。
app.mount('#app')

// 现场排障用：Web 端没有 devtools 快捷方式，出问题时在浏览器控制台里
// `__ompRemote.fatal.value` / `__ompRemote.link.state` 直接读，比猜快。
;(window as unknown as { __ompRemote?: unknown }).__ompRemote = remote
remote.start()

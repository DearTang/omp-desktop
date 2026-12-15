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
// 必须第一个导入:桌面 hash 路由在模块求值时会把链接 fragment(#<key>)当成
// 路由路径归一化成 #/<key>,房间密钥必须在它接管前截下来。
// 详见 ./link-fragment.ts 顶部说明。
import './link-fragment'
import { createApp } from 'vue'
import { registerBrandIcons } from '@/icons/brand'
// 样式加载链与桌面 main.ts 同序（缺一层就是一层视觉差异），pet/float 除外：
// 那两块是桌宠与悬浮球的窗口样式，Web 产物不渲染。
import '@/styles/reset.scss'
import '@/styles/prose-baseline.scss'
import 'element-plus/theme-chalk/dark/css-vars.css'
import 'myui/styles'
import 'myui/element-theme'
import '@/styles/myui-compat.scss'
import '@/styles/tokens.scss'
import '@/styles/element-theme.scss'
import '@/styles/utilities.scss'
import '@/styles/settings-layout.scss'
import '@/styles/layout/grid.scss'
import '@/styles/layout/dashboard.scss'
// 仅触屏 WebKit 生效：允许页面缩放后，把输入控件的字号下限抬到 iOS 不再自动放大的档位
import './ios-input-zoom.scss'
import App from './App.vue'
import { remote } from './store'
import { installRemoteCmdBridge } from './cmd-bridge'
import type { WebCommandDispatch } from '@/api/omp/web-bridge'
import i18n, { getExplicitLocale, setLocale, type LocaleCode } from '@/languages/index'
import { setupMyUII18n, setOverlayLabels } from '@/components/MyUI'
import { installLogger, logError, logWarn } from '@/services/logger'

/**
 * 浏览器运行时在 <html> 上打标，**必须在 createApp 之前**。
 *
 * 顶排为三枚自绘窗口键预留的 `--window-controls-width`（158px）是桌面专属：
 * 浏览器里 `WindowControls` 因 `isTauriRuntime()` 为假整组不渲染，那份让位
 * 变成纯空白挤在顶排最右——实测 375px 视口下项目栏可用宽度只剩 205px，
 * 项目名被压成一个图标。`html.web-runtime` 让顶排收回这份让位（tokens.scss）。
 *
 * 为什么在入口而不是 App.vue：本产物**先渲染鉴权门**（链接解析 / 验证码 /
 * 版本不符），桌面 App.vue 要等门通过才挂载。类写在 App.vue 里，门还没开时
 * 整棵壳层都不带它——而顶排让位恰恰在门内外的每个界面都成立。
 *
 * 打在 html 上而不是壳层组件：让位发生在多个互不相干的顶排（工作台项目栏 /
 * 设置顶栏 / 兜底标题栏条），只有根元素是三者共同够得着的祖先。
 */
document.documentElement.classList.add('web-runtime')

// Web 端没有桌面的语言设置面板：用户显式选过就用记录，否则跟随浏览器语言。
// 桌面端保持「无记录 = 默认中文」不变。
const initialLocale: LocaleCode =
  getExplicitLocale() ?? (navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en')
setLocale(initialLocale)
// setupMyUII18n 的入参类型是 myui 自己收窄的 i18n 形状，与 vue-i18n 的
// ComposerIntl 泛型无法由推断统一（同桌面 main.ts 的写法），只做一次断言。
const myuiI18n = i18n as unknown as Parameters<typeof setupMyUII18n>[0]
setupMyUII18n(myuiI18n)
registerBrandIcons()
setOverlayLabels(() => ({
  confirm: i18n.global.t('common.confirm'),
  cancel: i18n.global.t('common.cancel'),
}))

/**
 * 主题不再本入口处理：全功能形态复用桌面 App.vue，由 globalStore 的
 * isDark watch 统一切 html.dark / html.light。远程端读浏览器本地存储，
 * 没有记录时用 store 默认值（深色，与桌面默认一致）。
 */

/**
 * Tauri 动作的浏览器替身（命令桥的本地优先层）。
 *
 * - `open_url`：桌面走 Rust（有 http/https 白名单）。Web 端 Rust 不在，白名单
 *   只能在这里自己判——直接 `window.open` 任意串会把 `javascript:` 这类
 *   协议送进新标签；Rust 拦的这里必须同样拦。
 * - `save_transcript_output`：桌面把超长工具输出落盘到应用缓存目录。Web 端
 *   改成本地下载（Blob + a[download]），路径与体积照常回报，卡片文案不变。
 * - `open_in_app` 等其余命令：不做替身，经命令桥代理到桌面端执行。
 */
const browserFallback: WebCommandDispatch = (cmd, args) => {
  if (cmd === 'open_url') {
    const url = String(args.url ?? '')
    if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error(i18n.global.t('omp.openFailed')))
    window.open(url, '_blank', 'noopener,noreferrer')
    return Promise.resolve(undefined)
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
}

/**
 * 命令桥：浏览器能自己做的（替身）优先，其余全部代理到桌面端执行
 * （白名单在桌面渲染层校验）。open_in_app 不再本地拒绝——全功能形态下
 * 「在资源管理器中显示」由桌面端代为打开。
 */
installRemoteCmdBridge(browserFallback)
// 命令桥就绪后再装 logger，远程 Web 端的警告/异常可回传桌面落盘。
installLogger()

const app = createApp(App)
// 桌面同款挂载：鉴权门通过后 App.vue 渲染桌面的 router-view，
// pinia / router / 指令缺一不可。顺序与桌面 main.ts 一致（pinia 先于
// router——路由守卫首次导航要读 store）。
import directives from '@/directives/index'
import router from '@/routers'
import pinia from '@/stores'
app.use(pinia).use(directives).use(i18n).use(router)
app.config.errorHandler = (err, instance, info) => {
  const type = (instance as { type?: { name?: string; __name?: string } } | null)?.type
  const component = type?.name ?? type?.__name
  logError(
    'vue',
    `组件异常：${info}${component ? `（${component}）` : ''}`,
    err instanceof Error
      ? { operation: component ?? 'component_error', component, name: err.name, message: err.message, stack: err.stack }
      : { operation: component ?? 'component_error', component, detail: String(err) },
  )
}
app.config.warnHandler = (msg, instance, trace) => {
  const type = (instance as { type?: { name?: string; __name?: string } } | null)?.type
  const component = type?.name ?? type?.__name
  logWarn('vue', `组件警告：${msg}${component ? `（${component}）` : ''}`, { trace })
}
app.mount('#app')

// 现场排障用：Web 端没有 devtools 快捷方式，出问题时在浏览器控制台里
// `__ompRemote.fatal.value` / `__ompRemote.link.state` 直接读，比猜快。
;(window as unknown as { __ompRemote?: unknown }).__ompRemote = remote
remote.start()

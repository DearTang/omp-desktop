import { createApp } from 'vue'
import App from './App.vue'
import { useOmpSettingsStore } from './stores/modules/omp-settings'

// Element Plus 组件/样式由 Vite resolver 按需注入；MyUI 覆盖层保持在其后。
// myui/styles：组件库自身样式（.my-icon / .my-result-state 等）——npm 化后必须显式引入，
// 缺失时 SVG 图标无宽高约束会撑爆容器（空态 Box 图标渲染成巨幅图形）。
// Element Plus 组件/样式按需注入：模板层 el-* 由 Vite resolver（importStyle: 'css'）
// 按需引入；MyUI 包内组件自 v0.19.0 起每模块自带 EP 按需样式副作用 import（摇树修复），
// 不再需要这里全量引入 theme-chalk/index.css（保留会造成双重打包、撑爆入口预算）。
// 脚本层直接使用的 EP 组件（v1.48.10 后只剩 utils/version.ts 的 ElNotification，
// 更新提示需要动作按钮，库的 notify 暂不支持）在各自文件里显式引入对应样式。
import '@/styles/reset.scss'
// 正文字体风格的配色基线：全局 + :where()，让选中的主题压得住它（见文件头注释）
import '@/styles/prose-baseline.scss'
import 'element-plus/theme-chalk/dark/css-vars.css'
import { registerBrandIcons } from '@/icons/brand'
import 'myui/styles'
// myui 的 EP 覆盖层（主按钮深青绿实底 + 同色系 disabled，按钮与 --accent 刻意分档；
// 必须在应用侧 @/styles/element-theme.scss 之前，后者仍负责其余 EP 微调）
import 'myui/element-theme'
// MyUI 包内组件的布局回归修复（滑杆宽度塌缩等），置于 myui/styles 之后生效
import '@/styles/myui-compat.scss'
import '@/styles/tokens.scss'
import '@/styles/element-theme.scss'
import '@/styles/utilities.scss'
import '@/styles/settings-layout.scss'
import '@/styles/layout/grid.scss'
import '@/styles/layout/dashboard.scss'
import '@/styles/pet.css'

// 自定义指令
import directives from '@/directives/index'

// 路由 / 状态 / 国际化
import router from '@/routers'
import pinia from '@/stores'
import I18n, { getStoredLocale, setLocale } from '@/languages/index'
import { setupMyUII18n } from 'myui'
import { installLogger, logError, logInfo, logWarn } from '@/services/logger'
import { getTauriWindowLabel } from '@/api/omp/bridge'

// 清除 URL 中的缓存破坏参数（版本更新强制刷新后遗留）
const cleanUrl = new URL(window.location.href)
if (cleanUrl.searchParams.has('_v')) {
  cleanUrl.searchParams.delete('_v')
  window.history.replaceState({}, '', cleanUrl.toString())
}

// 悬浮球窗口路由引导：独立 webview 与主窗口共用同一 SPA，按窗口标签落到专属路由。
// 必须在 router 挂载前同步设置，避免初始导航先落到工作台/登录页。
import '@/styles/float.css'

// 桌宠窗口（desktop-pet）与悬浮球同机制：按窗口标签落到专属路由 + 透明窗口 class
const windowLabel = getTauriWindowLabel()
if (windowLabel === 'float-ball' || windowLabel === 'float-panel' || windowLabel === 'desktop-pet' || windowLabel === 'desktop-activity' || windowLabel === 'desktop-notice') {
  window.location.hash = `#/${windowLabel}`
  // 窗口级 class：float.css 用它锁死透明窗口尺寸与背景
  document.documentElement.classList.add(`omp-${windowLabel}`)
}

setupMyUII18n(I18n as unknown as Parameters<typeof setupMyUII18n>[0])
setLocale(getStoredLocale())
registerBrandIcons()

// 日志尽早接管：此后任何 console.error / 脚本异常 / Promise 拒绝都会落盘
installLogger()

const app = createApp(App)

// Vue 组件树内的异常与警告统一落日志；组件名用于多窗口定位。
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

// Pinia 必须先于 Router 安装：路由守卫首次导航时会读取 auth/keepAlive store。
app.use(pinia).use(directives).use(I18n).use(router).mount('#app')

// 旧 `mcpDefaultEnabled` 键一次性清理（字段已改名且语义反转，见 store 里的说明）。
// 放在 mount 之后：此刻 store 已注水，旧键即使被读进 state 也已无害（新代码只读新键），
// 删盘只是避免它永久留在 localStorage 里。
useOmpSettingsStore().dropLegacyMcpDefaultEnabled()

logInfo('app', '前端已挂载', { href: window.location.href })

// 辅助窗口（悬浮球 / 面板 / 桌宠 / 详情副窗口）跳过更新检测：
// 更新提示是左下角常驻卡片，在这些小窗里既看不见也不该看见
const isAuxiliaryWindow = windowLabel !== '' && windowLabel !== 'main'

// 应用状态文件同步（定时任务 / 项目 / 流程库）：主窗启动时迁移旧 localStorage 并订阅文件变更
if (!isAuxiliaryWindow) {
  void import('@/services/omp/app-state')
    .then(({ bootstrapAppState }) => bootstrapAppState())
    .catch((error: unknown) => logWarn('appState', '应用状态同步启动失败', { message: String(error) }))
}

// 更新检测只进入生产包，并延迟到应用挂载后异步加载通知相关代码
if (import.meta.env.PROD && !isAuxiliaryWindow) {
  void import('@/utils/version').then(({ startVersionCheck }) => startVersionCheck())
}

// 远程控制的会话列表发布：只跑在主窗口。辅助窗口不需要知道会话表，
// 各自跑一份 2 秒轮询纯属浪费。
if (!isAuxiliaryWindow) {
  void import('@/services/omp/remote-index')
    .then(({ startRemoteIndexPublisher }) => startRemoteIndexPublisher())
    .catch((error: unknown) => logWarn('remote', '远程索引发布启动失败', { message: String(error) }))
  // 页脚手机图标的着色：走事件而不是等 remote-index 的 2 秒轮询，
  // 开关一拨动图标就变
  void import('@/services/omp/remote-flag')
    .then(({ startRemoteEnabledSync }) => startRemoteEnabledSync())
    .catch((error: unknown) => logWarn('remote', '远程开关订阅启动失败', { message: String(error) }))
  // 手机端「打开会话 / 在项目里新建」的请求：Rust 侧只转发，落地在渲染层
  void import('@/services/omp/remote-session')
    .then(({ startRemoteSessionRequests }) => startRemoteSessionRequests())
    .catch((error: unknown) => logWarn('remote', '远程会话请求订阅启动失败', { message: String(error) }))
  // 全功能 Web 端的命令代理：手机端 __cmd__ 帧的执行在渲染层（同 remote-session 模式）
  void import('@/services/omp/remote-host')
    .then(({ startRemoteCmdHost }) => startRemoteCmdHost())
    .catch((error: unknown) => logWarn('remote', '远程命令代理启动失败', { message: String(error) }))
  // 非当前会话的待提交队列补出队：切到别的会话后，旧会话的队列不能被冻结，
  // 回合结束时要在后台自己继续执行（见 services/omp/queue-auto-drain）
  void import('@/services/omp/queue-auto-drain')
    .then(({ startQueueAutoDrain }) => startQueueAutoDrain())
    .catch((error: unknown) => logWarn('queue', '后台队列补出队启动失败', { message: String(error) }))
  // 会话同步的自动循环：默认关，用户开开关后由设置面板重启它
  void import('@/services/omp/session-sync')
    .then(({ startSessionSyncLoop }) => startSessionSyncLoop())
    .catch((error: unknown) => logWarn('sync', '会话自动同步启动失败', { message: String(error) }))
}

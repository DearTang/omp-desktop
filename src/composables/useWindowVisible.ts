/**
 * 窗口可见性：WebView2 在窗口被 hide 后不会翻转 document.hidden（实测仍是 visible、
 * rAF 照常 60fps），所以只能靠 Rust 侧 `window://visibility` 事件判定。
 *
 * 为什么需要它：页面上只要有**任意一个**无限动画在跑，浏览器就会持续出帧——
 * 实测侧栏两个 6px 呼吸点 + 桌宠精灵，就足以让 GPU 进程常驻 ~15% 单核、
 * 渲染进程再吃 ~4%。挂到托盘后这些开销毫无意义。
 *
 * 隐藏时给 <html> 挂 `window-hidden`：全局样式把动画与过渡停掉（见 utilities.scss）。
 */
import { readonly, ref, type Ref } from 'vue'
import { isTauriRuntime } from '@/api/omp/bridge'

const visible = ref(true)
let installed = false

/** 当前窗口是否可见（浏览器预览恒为 true）：供 JS 驱动的循环（如桌宠步进）判断是否停走 */
export function useWindowVisible(): Readonly<Ref<boolean>> {
  ensureInstalled()
  return readonly(visible)
}

/**
 * 安装可见性监听 + 全局 class 同步（幂等，任意窗口调用一次即可）。
 * 在 App.vue 挂载时调用；辅助小窗（悬浮球/桌宠）同样受益。
 */
export function installWindowVisibility(): void {
  ensureInstalled()
}

/**
 * 主窗口此刻是否「用户能看到」：桌面端要求窗口可见且获得焦点
 * （WebView2 的 hide 不翻 document.hidden，只能靠 Rust 的可见性事件），
 * 远程端按浏览器标签页可见性判断。
 *
 * 分屏可见但失焦会判为不可见——提醒落到桌面右上角，仍在视野内，
 * 不做 Win32 遮挡检测。
 */
export function isMainWindowForeground(): boolean {
  if (typeof document === 'undefined') return true
  if (isTauriRuntime()) return visible.value && document.hasFocus()
  return document.visibilityState !== 'hidden'
}

function apply(visibleNow: boolean): void {
  visible.value = visibleNow
  document.documentElement.classList.toggle('window-hidden', !visibleNow)
}

function ensureInstalled(): void {
  if (installed) return
  installed = true
  if (!isTauriRuntime()) return
  // 初始可见：窗口是显示着挂载的（隐藏启动的场景由 Rust 侧首帧事件纠正）
  apply(true)
  // 只监听当前窗口：Tauri 的全局 listen() 默认 target 是 { kind: 'Any' }，
  // 走 listenChannel 会收到悬浮球 / 桌宠 / 桌面活动窗的 visible:false，
  // 主窗口被挂上 window-hidden 后弹层入场动画冻在 opacity:0 → 点击无反应。
  void import('@tauri-apps/api/webviewWindow')
    .then(({ getCurrentWebviewWindow }) =>
      getCurrentWebviewWindow().listen('window://visibility', (event) => {
        const next = (event.payload as { visible?: unknown } | null | undefined)?.visible
        if (typeof next === 'boolean') apply(next)
      }),
    )
    .catch(() => undefined)
}


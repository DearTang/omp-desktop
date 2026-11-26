/**
 * Overlay 函数式 API：confirmDialog / promptDialog / toast / notify。
 * 薄封装 Element Plus 对应能力，统一 MyUI 观感 class（样式来自 myui/element-theme），
 * 不复制状态语义；按钮默认文案由消费方经 setOverlayLabels 注入（缺省回落 Element Plus locale），
 * 单次调用可用 options.confirmButtonText / cancelButtonText 覆盖。
 * 命令式 API 只走 Promise：EP 的 callback 模式与 Promise 互斥（传 callback 后 EP 不再
 * 结算 Promise），因此统一强制剥离 callback，避免调用方 await 永远 pending。
 */
import { h } from 'vue'
import { ElMessage, ElMessageBox, ElNotification } from 'element-plus'
import type { MessageHandler } from 'element-plus'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/notification/style/css'
import { resolveOverlayLabels } from 'myui'

export interface ConfirmDialogOptions {
  /** 正文内容 */
  message: string
  /** 标题；缺省由消费方 Element Plus locale 决定 */
  title?: string
  type?: 'warning' | 'info' | 'success' | 'error'
  confirmButtonText?: string
  cancelButtonText?: string
  /** 其余字段原样透传 ElMessageBox.confirm（如 dangerouslyUseHTMLString、autofocus、customStyle 等） */
  [key: string]: unknown
}

/** EP MessageBox 原生选项子集（message/title/type/boxType/showInput/customClass/callback 为库保留字段） */
export type PromptDialogOptions = Omit<
  Parameters<typeof ElMessageBox.prompt>[2],
  'message' | 'title' | 'type' | 'boxType' | 'showInput' | 'customClass' | 'callback'
> & {
  /** 正文内容 */
  message: string
  /** 标题；缺省由消费方 Element Plus locale 决定 */
  title?: string
  type?: ConfirmDialogOptions['type']
  /** 输入框初始值（透传 ElMessageBox.prompt） */
  inputValue?: string
  /** 输入框占位文案 */
  inputPlaceholder?: string
  /** 输入校验：返回 true 或错误提示文案 */
  inputValidator?: (value: string) => boolean | string
  /** 确认按钮文案（实现里经 `...rest` 覆盖默认值）；缺省走 setOverlayLabels 注入值 */
  confirmButtonText?: string
  /** 取消按钮文案；同上 */
  cancelButtonText?: string
}

export interface ToastAction {
  /** 动作按钮可见文案，同时作为其可访问名称 */
  label: string
  /** 动作回调；业务逻辑完全由调用方负责 */
  onClick: () => void | Promise<void>
  /** 点击动作后是否关闭 toast（默认 true） */
  closeOnClick?: boolean
}

export interface ToastOptions {
  type?: 'info' | 'success' | 'warning' | 'error'
  /** 显示时长 ms；0 表示不自动关闭。带 action 时未显式传默认 0，避免动作来不及操作 */
  duration?: number
  showClose?: boolean
  /** 相同内容合并提示（VNode message 不支持，action 模式强制关闭） */
  grouping?: boolean
  /** 单个文本动作按钮（撤销/查看等轻量操作）；关键确认请用 MyDialog，富文本+动作请用 notify */
  action?: ToastAction
  /** 其余字段原样透传 ElMessage */
  [key: string]: unknown
}

export interface NotifyOptions {
  title: string
  message?: string
  type?: 'info' | 'success' | 'warning' | 'error'
  /** 显示时长 ms；0 表示不自动关闭 */
  duration?: number
  /** 其余字段原样透传 ElNotification */
  [key: string]: unknown
}

/**
 * 确认对话框：确认返回 true，取消/关闭返回 false（不抛异常，调用方免 try/catch）。
 * 高级选项（dangerouslyUseHTMLString 等）经 options 透传；customClass 为库保留字段。
 */
export async function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  const {
    message,
    title,
    type = 'warning',
    confirmButtonText,
    cancelButtonText,
    customClass: _customClass,
    callback: _callback,
    ...rest
  } = options
  const labels = resolveOverlayLabels()
  try {
    await ElMessageBox.confirm(message, title ?? '', {
      type,
      confirmButtonText: confirmButtonText ?? labels.confirm,
      cancelButtonText: cancelButtonText ?? labels.cancel,
      ...rest,
      customClass: 'myui-messagebox',
    } as Parameters<typeof ElMessageBox.confirm>[2])
    return true
  } catch {
    return false
  }
}

/**
 * 三态确认对话框：返回用户动作——'confirm' 确认 / 'cancel' 点了取消按钮 / 'close' ESC·关闭·点遮罩。
 * distinguishCancelAndClose 默认开启（这正是引入本变体的意义）：把「明确的破坏性取消」
 * 与「手滑关闭」区分开，让调用方能给 ESC 一个安全的非破坏默认（如留在原地）。
 * 两态语义请继续用 confirmDialog。
 */
export async function confirmDialogAction(
  options: ConfirmDialogOptions,
): Promise<'confirm' | 'cancel' | 'close'> {
  const {
    message,
    title,
    type = 'warning',
    confirmButtonText,
    cancelButtonText,
    customClass: _customClass,
    callback: _callback,
    distinguishCancelAndClose = true,
    ...rest
  } = options
  const labels = resolveOverlayLabels()
  try {
    await ElMessageBox.confirm(message, title ?? '', {
      type,
      distinguishCancelAndClose,
      confirmButtonText: confirmButtonText ?? labels.confirm,
      cancelButtonText: cancelButtonText ?? labels.cancel,
      ...rest,
      customClass: 'myui-messagebox',
    } as Parameters<typeof ElMessageBox.confirm>[2])
    return 'confirm'
  } catch (action) {
    return action === 'cancel' ? 'cancel' : 'close'
  }
}

/**
 * 输入对话框：确认返回输入值（未填写为空字符串），取消/关闭/Escape 返回 null（不抛异常）。
 * 输入校验经 inputPattern / inputValidator 透传 EP；单输入轻量场景用，
 * 多字段/异步校验/异步确认请用 MyDialog + 表单。
 */
export function promptDialog(options: PromptDialogOptions): Promise<string | null> {
  // PromptDialogOptions 在类型层已排除这些库保留字段，因此这里不再重复解构它们。
  const { message, title, type, ...rest } = options
  if (typeof document === 'undefined') return Promise.resolve(null)

  // MessageBox 的 Promise 与 callback 是互斥实现。这里由库注入 callback 并自行归一化为
  // Promise<string|null>：EP 无论 confirm/cancel/close 都走同一回调，不会留下未捕获 rejection，
  // 同时不让消费方把 callback 与 await 混用而进入永久 pending 状态。
  return new Promise((resolve) => {
    const labels = resolveOverlayLabels()
    void ElMessageBox.prompt(message, title ?? '', {
      confirmButtonText: labels.confirm,
      cancelButtonText: labels.cancel,
      ...rest,
      ...(type ? { type } : {}),
      customClass: 'myui-messagebox',
      showInput: true,
      callback: (result: unknown) => {
        // EP runtime 传的是 { value, action }；保留兼容性：若未来退化为 action string，仍不误判确认值。
        const payload = result as { value?: unknown; action?: string } | string
        if (typeof payload === 'string') {
          resolve(payload === 'confirm' ? '' : null)
          return
        }
        resolve(payload.action === 'confirm' ? String(payload.value ?? '') : null)
      },
    } as Parameters<typeof ElMessageBox.prompt>[2]).catch(() => undefined)
  })
}

/**
 * 单动作 toast 的 VNode 工厂。未由包入口导出，仅供 overlay 内部与单元契约测试复用。
 * 业务回调始终先启动，避免同步 close 卸载 VNode 时吞掉本次点击。
 */
export function createToastActionContent(message: string, action: ToastAction, close: () => void) {
  return h('span', { class: 'myui-toast__content' }, [
    h('span', { class: 'myui-toast__message' }, message),
    h(
      'button',
      {
        class: 'myui-toast__action',
        type: 'button',
        onClick: () => {
          const result = action.onClick()
          if (action.closeOnClick !== false) close()
          // 业务回调是异步时会返回 Promise：原来 `.catch(() => undefined)` 把失败
          // 整个吞掉，既不提示也不记录——用户点了没反应，日志里也查不到
          void Promise.resolve(result).catch((error) => {
            console.error('[myui] toast action failed', error)
          })
        },
      },
      action.label,
    ),
  ])
}

/** 轻提示（toast）：透传 ElMessage，统一 myui-message 观感 class。 */
export function toast(message: string, options: ToastOptions = {}) {
  const { customClass: _customClass, action, showClose, ...rest } = options
  if (!action) {
    return ElMessage({
      message,
      ...rest,
      // 错误类 toast 默认带关闭按钮：EP 默认不显示关闭钮，且悬停会暂停自动关闭计时——
      // 失败提示（如限流报文）一旦变长，用户既等不到它走也点不掉它
      showClose: showClose ?? rest.type === 'error',
      customClass: 'myui-message',
    } as Parameters<typeof ElMessage>[0])
  }

  // 动作 toast：基于 EP VNode message 的单动作薄封装。
  // message 始终按文本渲染（天然排除 HTML 注入，dangerouslyUseHTMLString 无效）；
  // VNode 不支持 grouping，强制关闭；未显式给 duration 默认 0、showClose 默认 true。
  let handler!: MessageHandler
  handler = ElMessage({
    ...rest,
    duration: rest.duration ?? 0,
    showClose: showClose ?? true,
    grouping: false,
    dangerouslyUseHTMLString: false,
    message: createToastActionContent(message, action, () => handler.close()),
    customClass: 'myui-message myui-message--action',
  } as Parameters<typeof ElMessage>[0])
  return handler
}

/** 通知（notification）：透传 ElNotification，统一 myui-notification 观感 class。 */
export function notify(options: NotifyOptions) {
  return ElNotification({
    // 右上角通知默认 5s 自动关闭：库默认 4.5s，且显式 duration:0 的调用会
    // 永久留在屏幕上（用户反馈「部分提醒不会自己消失」）。需要常驻的更新类
    // 通知走 version.ts 的左下角卡片，不经过这里。
    duration: options.duration ?? 5000,
    ...options,
    customClass: 'myui-notification',
  } as Parameters<typeof ElNotification>[0])
}

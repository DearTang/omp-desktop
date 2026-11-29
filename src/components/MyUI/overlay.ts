/**
 * MyUI overlay 出口。
 *
 * 库 v1.39.0 起 toast / notify / confirmDialog / promptDialog 全部自绘，
 * v1.48.10 补上三态确认 confirmDialogAction；这里只剩一处本地逻辑：
 * 给 toast / notify 补默认 5s 自动关闭时长（库默认 toast 3s、notify 4.5s）。
 *
 * 此前这里包了 251 行 ElMessage / ElMessageBox / ElNotification，理由有两个：
 * 三态确认（区分取消按钮与 ESC/遮罩关闭）与 myui-* 观感 class。两者现在都在库里，
 * 那层包装没有存在价值——留着只会让 EP 的 message 三件套继续进构建产物。
 *
 * 行为差异（迁移时已知，均为库侧既定契约）：
 * - toast 的 error 类型默认带关闭钮（库 v1.48.10 起，与旧包装一致）；
 * - customClass / dangerouslyUseHTMLString 等 EP 长尾选项不再接受。
 */
import { notify as notifyLib, toast as toastLib } from 'myui'
import type { NotifyOptions, ToastOptions } from 'myui'

export {
  confirmDialog,
  confirmDialogAction,
  promptDialog,
  setOverlayLabels,
  resolveOverlayLabels,
} from 'myui'

/** 提示统一 5s 自动消失；显式 duration（含 0 = 常驻）优先，带 action 的 toast 仍常驻 */
const NOTICE_DURATION_MS = 5000

export function toast(message: string, options?: ToastOptions) {
  return toastLib(message, {
    ...options,
    duration: options?.duration ?? (options?.action ? 0 : NOTICE_DURATION_MS),
  })
}

export function notify(options: NotifyOptions) {
  return notifyLib({ ...options, duration: options?.duration ?? NOTICE_DURATION_MS })
}
export type {
  ConfirmDialogOptions,
  PromptDialogOptions,
  ToastAction,
  ToastOptions,
  NotifyOptions,
  OverlayLabelResolver,
} from 'myui'

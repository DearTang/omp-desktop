/**
 * MyUI overlay 出口。
 *
 * 库 v1.39.0 起 toast / notify / confirmDialog / promptDialog 全部自绘，
 * v1.48.10 补上三态确认 confirmDialogAction；v1.49.3 起库支持覆盖默认时长，
 * 本文件只剩一处全局偏好：提示统一 5s 自动关闭（库默认 toast 3s、notify 4.5s）。
 *
 * 此前这里包了 251 行 ElMessage / ElMessageBox / ElNotification，理由有两个：
 * 三态确认（区分取消按钮与 ESC/遮罩关闭）与 myui-* 观感 class。两者现在都在库里，
 * 那层包装没有存在价值——留着只会让 EP 的 message 三件套继续进构建产物。
 * v1.49.3 之后连「补默认时长」也不再需要逐次改写 options：库的 setOverlayDefaults
 * 只影响未显式传 duration 的调用，带 action 的 toast 仍由库保持常驻。
 */
import { setOverlayDefaults } from 'myui'

export {
  confirmDialog,
  confirmDialogAction,
  promptDialog,
  setOverlayLabels,
  resolveOverlayLabels,
  toast,
  notify,
} from 'myui'

export type {
  ConfirmDialogOptions,
  PromptDialogOptions,
  ToastAction,
  ToastOptions,
  NotifyOptions,
  OverlayLabelResolver,
} from 'myui'

/** 提示统一 5s 自动消失；单次显式 duration（含 0 = 常驻）与带 action 的 toast 不受影响 */
export function applyOverlayDefaults(): void {
  setOverlayDefaults({ toastDuration: 5000, notifyDuration: 5000 })
}

// 导入即生效：本模块被 @/components/MyUI 的入口再出口，桌面与远程端共用
applyOverlayDefaults()

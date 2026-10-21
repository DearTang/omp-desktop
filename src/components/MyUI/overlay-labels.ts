/**
 * 函数式弹层（confirmDialog / promptDialog）按钮文案的缺省值。
 *
 * 单独成模块、不依赖 Element Plus：消费方在应用入口注入一次即可，
 * 避免仅为注册文案而把整个 overlay（含 EP MessageBox/Message/Notification）拉进入口 chunk。
 */
export type OverlayLabelResolver = () => { confirm?: string; cancel?: string }

let overlayLabels: OverlayLabelResolver | null = null

/**
 * 注册确认 / 输入对话框的默认按钮文案（每次弹窗时求值，可跟随语言切换）；
 * 传 null 清除注入，回落到 Element Plus locale 默认文案。
 *
 * 例：`setOverlayLabels(() => ({ confirm: t('common.confirm'), cancel: t('common.exit') }))`
 */
export function setOverlayLabels(resolver: OverlayLabelResolver | null): void {
  overlayLabels = resolver
}

/** 当前生效的默认按钮文案（未注入时为空对象） */
export function resolveOverlayLabels(): { confirm?: string; cancel?: string } {
  return overlayLabels?.() ?? {}
}

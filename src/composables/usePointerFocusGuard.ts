/**
 * 鼠标点击交互控件后不保留焦点。
 *
 * 浏览器默认把点过的按钮留在 activeElement 上；此后任意一次键盘输入都会让
 * `:focus-visible` 命中它——图标按钮凭空亮起青绿外圈，而用户并没有用键盘走到
 * 那里（实测：点击后 `matches(':focus-visible')` 为 false，按一下任意字母键
 * 立刻变 true，同时 outline 生效）。点过「+」新建会话、之后敲键盘发消息，
 * 那一圈就是这么亮起来的；点过哪个图标，哪个图标就会在下次敲键盘时亮。
 *
 * 修法只锁鼠标路径：捕获阶段吃掉 pointerdown 的默认聚焦动作（click 照常派发）。
 * 文本输入控件豁免——点输入框必须能聚焦；键盘 Tab 导航不经过 pointerdown，
 * 焦点环在真正的键盘路径上仍然出现。
 */
const INTERACTIVE =
  'button, a[href], summary, [role="button"], [role="tab"], [role="checkbox"], [role="switch"], [tabindex]:not([tabindex="-1"])'
const TEXT_INPUT = 'input, textarea, select, option, [contenteditable]:not([contenteditable="false"])'

/** 安装全局守卫，返回卸载函数（App.vue 挂载一次即可）。 */
export function installPointerFocusGuard(): () => void {
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    const target = event.target instanceof Element ? event.target : null
    if (!target || target.closest(TEXT_INPUT)) return
    if (target.closest(INTERACTIVE)) event.preventDefault()
  }
  document.addEventListener('pointerdown', onPointerDown, true)
  return () => document.removeEventListener('pointerdown', onPointerDown, true)
}

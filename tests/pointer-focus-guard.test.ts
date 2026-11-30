/**
 * 鼠标路径的焦点守卫：点过的图标按钮不能留住焦点，否则下一次按键会让
 * `:focus-visible` 命中它、凭空亮起外圈（见 composable 头注释的实测记录）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installPointerFocusGuard } from '@/composables/usePointerFocusGuard'

let uninstall: () => void = () => undefined

beforeEach(() => {
  uninstall = installPointerFocusGuard()
})

afterEach(() => {
  uninstall()
  document.body.innerHTML = ''
})

/** 派发 pointerdown 并返回是否被 preventDefault（happy-dom 的 PointerEvent 不保证带 pointerType） */
function pointerDown(target: Element, pointerType = 'mouse'): boolean {
  const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

describe('pointer focus guard', () => {
  it('鼠标点击按钮时阻止默认聚焦', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    expect(pointerDown(button)).toBe(true)
  })

  it('按钮内嵌图标（事件目标是子元素）同样命中', () => {
    const button = document.createElement('button')
    const icon = document.createElement('span')
    button.appendChild(icon)
    document.body.appendChild(button)
    expect(pointerDown(icon)).toBe(true)
  })

  it('文本输入控件保留原生聚焦', () => {
    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    expect(pointerDown(textarea)).toBe(false)
  })

  it('触摸指针不改变原生行为', () => {
    const button = document.createElement('button')
    document.body.appendChild(button)
    expect(pointerDown(button, 'touch')).toBe(false)
  })

  it('自带 tabindex 的自定义控件同样不保留焦点，tabindex="-1" 不动', () => {
    const row = document.createElement('div')
    row.tabIndex = 0
    const programmatic = document.createElement('div')
    programmatic.tabIndex = -1
    document.body.append(row, programmatic)
    expect(pointerDown(row)).toBe(true)
    expect(pointerDown(programmatic)).toBe(false)
  })

  it('拖拽手柄（role="separator" + tabindex）不拦默认动作', () => {
    // 取消 pointerdown 会连带压制兼容 mousedown，手柄靠 mousedown 启动拖拽，
    // 拦了就变成拖不动的分隔条（侧栏/副窗/侧问宽度都中招）。
    const handle = document.createElement('div')
    handle.setAttribute('role', 'separator')
    handle.tabIndex = 0
    document.body.appendChild(handle)
    expect(pointerDown(handle)).toBe(false)
  })
})

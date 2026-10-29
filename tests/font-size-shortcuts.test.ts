/**
 * 字号快捷键的执行体：按焦点分流 + toast 报当前值。
 *
 * 抽成独立 composable（src/composables/useFontSizeShortcuts.ts）就是为了能在这里
 * 挂载——App.vue 根上挂着 Tauri 桥与异步壳层，直接挂载成本极高，而「按一下到底改的
 * 是哪边、提示报的是哪个值」恰恰是最需要被测的分支。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { createPinia } from 'pinia'
import { i18n } from '@/languages'
import { useFontSizeShortcuts } from '@/composables/useFontSizeShortcuts'
import { useGlobalStore } from '@/stores/modules/global'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

// 只桩 toast：composable 从 MyUI 只用这一个导出，整模块 mock 不会牵连别的
vi.mock('@/components/MyUI', () => ({ toast: vi.fn() }))

import { toast } from '@/components/MyUI'
const toastMock = vi.mocked(toast)

type FontSizeApi = ReturnType<typeof useFontSizeShortcuts>
let api: FontSizeApi

const Harness = defineComponent({
  setup() {
    api = useFontSizeShortcuts()
    return () => null
  },
})

function terminalTextarea(): HTMLTextAreaElement {
  const terminal = document.createElement('div')
  terminal.className = 'terminal-view'
  const textarea = document.createElement('textarea')
  terminal.appendChild(textarea)
  document.body.appendChild(terminal)
  return textarea
}

function mountApi() {
  const wrapper = mount(Harness, { global: { plugins: [createPinia(), i18n] } })
  return wrapper
}

/** 最近一条 toast 的文案 */
function lastHint(): string {
  const calls = toastMock.mock.calls
  return String(calls[calls.length - 1]?.[0] ?? '')
}

describe('字号快捷键执行体', () => {
  afterEach(() => {
    toastMock.mockClear()
  })

  it('主界面步进：改全局字号倍率，提示报正文字号', () => {
    mountApi()
    api.step(1, document.createElement('div'))
    // 默认正文 14px，加一档到 15px
    expect(useGlobalStore().uiFontScale).toBeCloseTo(15 / 14, 5)
    expect(lastHint()).toBe('主界面字号 15px')
    expect(toastMock).toHaveBeenLastCalledWith('主界面字号 15px', expect.objectContaining({ type: 'info', grouping: true }))
  })

  it('终端步进：只改终端字号，不动界面字号', () => {
    mountApi()
    const before = useGlobalStore().uiFontScale
    api.step(1, terminalTextarea())
    expect(useOmpSettingsStore().terminalFontSize).toBe(14)
    expect(useGlobalStore().uiFontScale).toBe(before)
    expect(lastHint()).toBe('终端字号 14px')
  })

  it('缩小方向同样报数', () => {
    mountApi()
    api.step(-1, document.createElement('div'))
    expect(lastHint()).toBe('主界面字号 13px')
  })

  it('顶到上限不再变化，但提示照报（否则用户不知道该不该继续按）', () => {
    mountApi()
    for (let i = 0; i < 10; i += 1) api.step(1, document.createElement('div'))
    expect(lastHint()).toBe('主界面字号 18px')
    api.step(1, document.createElement('div'))
    expect(lastHint()).toBe('主界面字号 18px')
  })

  it('复位：界面回 14px、终端回 13px，按焦点分流且用 success 档', () => {
    mountApi()
    api.step(1, document.createElement('div'))
    api.reset(document.createElement('div'))
    expect(useGlobalStore().uiFontScale).toBe(1)
    expect(lastHint()).toBe('主界面字号 14px')
    expect(toastMock).toHaveBeenLastCalledWith('主界面字号 14px', expect.objectContaining({ type: 'success' }))

    api.step(1, terminalTextarea())
    api.reset(terminalTextarea())
    expect(useOmpSettingsStore().terminalFontSize).toBe(13)
    expect(lastHint()).toBe('终端字号 13px')
    expect(toastMock).toHaveBeenLastCalledWith('终端字号 13px', expect.objectContaining({ type: 'success' }))
  })

  it('提示不自动常驻：时长压到 1.2s，连按不会堆成一排', () => {
    mountApi()
    api.step(1, document.createElement('div'))
    expect(toastMock).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ duration: 1200 }))
  })
})

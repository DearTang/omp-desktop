/**
 * 主题三态（浅色 / 深色 / 跟随系统）的契约：
 * - 显式档位退出跟随；
 * - 「跟随系统」立即按系统偏好落成 isDark；
 * - 明暗按钮翻转当前实际明暗并退出跟随（否则下次系统切换会把手动选择盖回去）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { normalizeThemeMode } from '@/utils/appearance'
import { useGlobalStore } from '@/stores/modules/global'

function stubSystemDark(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches,
      media: '(prefers-color-scheme: dark)',
      addEventListener() {},
      removeEventListener() {},
    })),
  )
}

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('主题模式归一', () => {
  it('只认三个合法档位，其余回落深色', () => {
    expect(normalizeThemeMode('light')).toBe('light')
    expect(normalizeThemeMode('dark')).toBe('dark')
    expect(normalizeThemeMode('system')).toBe('system')
    expect(normalizeThemeMode('nope')).toBe('dark')
    expect(normalizeThemeMode(undefined)).toBe('dark')
    expect(normalizeThemeMode(true)).toBe('dark')
  })
})

describe('setThemeMode', () => {
  it('显式浅色 / 深色写入 isDark 并退出跟随', () => {
    const store = useGlobalStore()
    store.setThemeMode('system')
    expect(store.followSystemTheme).toBe(true)

    store.setThemeMode('light')
    expect(store.followSystemTheme).toBe(false)
    expect(store.isDark).toBe(false)

    store.setThemeMode('dark')
    expect(store.followSystemTheme).toBe(false)
    expect(store.isDark).toBe(true)
  })

  it('跟随系统立即采用系统偏好（暗）', () => {
    stubSystemDark(true)
    const store = useGlobalStore()
    store.setThemeMode('system')
    expect(store.followSystemTheme).toBe(true)
    expect(store.isDark).toBe(true)
  })

  it('跟随系统立即采用系统偏好（亮）', () => {
    stubSystemDark(false)
    const store = useGlobalStore()
    store.setThemeMode('system')
    expect(store.followSystemTheme).toBe(true)
    expect(store.isDark).toBe(false)
  })

  it('没有 matchMedia 的环境按浅色兜底', () => {
    vi.stubGlobal('matchMedia', undefined)
    const store = useGlobalStore()
    store.setThemeMode('system')
    expect(store.isDark).toBe(false)
  })
})

describe('toggleTheme', () => {
  it('翻转当前观感并退出跟随', () => {
    stubSystemDark(true)
    const store = useGlobalStore()
    store.setThemeMode('system')
    store.toggleTheme()
    expect(store.followSystemTheme).toBe(false)
    expect(store.isDark).toBe(false)
  })
})

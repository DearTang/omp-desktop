import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

describe('主窗口运行时边界', () => {
  it('App 只负责全局外观并按窗口角色挂载主运行时', () => {
    const app = read('src/App.vue')

    expect(app).toContain("defineAsyncComponent(() => import('@/components/runtime/MainWindowRuntime.vue'))")
    expect(app).toContain('<MainWindowRuntime v-if="!auxWindow" />')
    expect(app).not.toContain("import MainWindowRuntime from '@/components/runtime/MainWindowRuntime.vue'")
    expect(app).not.toContain('startAutoSwitchEngine')
    expect(app).not.toContain('useOmpHealth')
    expect(app).not.toContain('UiRequestDialog')
  })

  it('主窗口独占副作用集中在可清理的独立组件', () => {
    const runtimePath = resolve(ROOT, 'src/components/runtime/MainWindowRuntime.vue')
    expect(existsSync(runtimePath)).toBe(true)
    const runtime = readFileSync(runtimePath, 'utf8')

    expect(runtime).toContain('onBeforeUnmount')
    expect(runtime).toContain('stopAutoSwitchEngine')
    expect(runtime).toContain('stopPolling')
    expect(runtime).toContain('stopPetStateBridge')
    expect(runtime).toContain('runtimeDisposers')
    expect(runtime).toContain('<UiRequestDialog :session="uiCarrierSession" />')
  })
})

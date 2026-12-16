/**
 * 应用状态启动：只读锁（另一版本正在使用）时必须退回旧 localStorage 来源，
 * 否则前端保存会调用被 Rust 拒绝的 app_state_save，用户改动静默丢失。
 */
import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }))

vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
  invokeCommand: (command: string, args?: unknown) => bridge.invoke(command, args),
  listenChannel: vi.fn(async () => () => undefined),
}))

import { appStateRuntime, bootstrapAppState } from '@/services/omp/app-state'

describe('应用状态启动与只读回退', () => {
  it('只读模式下即使读到状态文件也标记 legacy 来源', async () => {
    setActivePinia(createPinia())
    bridge.invoke.mockImplementation(async (command: string, args?: { domain?: string }) => {
      if (command === 'app_state_migrate_legacy') {
        return { migrated: [], skipped: [], readOnly: true, errors: [] }
      }
      if (command === 'app_state_load') {
        return args?.domain === 'schedules' ? { tasks: [], runs: [] } : null
      }
      return null
    })

    await bootstrapAppState()

    expect(appStateRuntime.readOnly).toBe(true)
    expect(appStateRuntime.source).toBe('legacy')
  })
})

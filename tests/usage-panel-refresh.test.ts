/**
 * 使用统计的「再点一次就刷新」：
 * 设置页被 keep-alive 缓存，UsagePanel 在分区切走后仍驻留、切回也不重新挂载，
 * 所以入口（侧栏 / 命令面板 / 工作台快捷操作 / 设置左栏）点击时发一次刷新信号，
 * 面板 watch 到信号就重拉。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import UsagePanel from '@/views/settings/components/UsagePanel.vue'
import * as commands from '@/api/omp/commands'
import { requestUsageRefresh } from '@/services/omp/usage-refresh'

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, getUsageStats: vi.fn() }
})

setupMyUII18n(i18n)

const EMPTY = { buckets: [], sessions: [], firstDate: '', lastDate: '' }

describe('使用统计 · 入口点击刷新', () => {
  it('收到刷新信号后重拉数据（不依赖重新挂载）', async () => {
    vi.mocked(commands.getUsageStats).mockResolvedValue(EMPTY as never)
    mount(UsagePanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()
    expect(commands.getUsageStats).toHaveBeenCalledTimes(1)

    requestUsageRefresh()
    await flushPromises()
    expect(commands.getUsageStats).toHaveBeenCalledTimes(2)
  })
})

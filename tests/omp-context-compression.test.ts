/**
 * 上下文容量面板的 billion-context 压缩账本小节：
 * 快照可用时展示压缩块数 / 净省 / 上下文占比，并可经既有斜杠命令通道运行 /acp；
 * 快照不可用（未安装 / 停用 / 本会话未加载 / 读取失败）时整段隐藏。
 * 门控在 loadBiliStatus 中完成：tabId/sessionId 非空、会话工具表含 bili 特有工具、Rust 返回有效快照。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { reactive } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { createTranscriptState } from '@/services/omp/transcript'
import ContextPanel from '@/views/workbench/components/ContextPanel.vue'
import type { BiliSessionStatus } from '@/api/omp/types'
import type * as CommandsModule from '@/api/omp/commands'

const { readBiliStatusMock } = vi.hoisted(() => ({ readBiliStatusMock: vi.fn() }))
vi.mock('@/api/omp/commands', async (importOriginal) => ({
  ...(await importOriginal<typeof CommandsModule>()),
  readBiliStatus: readBiliStatusMock,
}))

import { hasBiliTools, loadBiliStatus } from '@/services/omp/bili-status'

setupMyUII18n(i18n)
vi.mock('@/composables/useViewActive', () => ({ useViewActive: () => ({ value: true }) }))
vi.mock('@/composables/useNow', () => ({ useNow: () => ({ value: Date.now() }) }))

function biliStatusOf(overrides: Partial<BiliSessionStatus> = {}): BiliSessionStatus {
  return {
    installed: true,
    enabled: true,
    version: '0.1.219',
    blocks: 7,
    netSaved: 228217,
    foldCount: 7,
    cacheHitPct: 89,
    contextTokens: 60350,
    contextLimit: 1000000,
    webUrl: null,
    ...overrides,
  }
}

function mountPanel(biliStatus: BiliSessionStatus | null) {
  const status = reactive(createTranscriptState().status)
  return mount(ContextPanel, {
    props: { status: status as never, biliStatus },
    global: { plugins: [ElementPlus, i18n] },
  })
}

describe('上下文容量面板：billion-context 压缩账本小节', () => {
  it('快照可用时展示压缩块数、净省与上下文占比', () => {
    const text = mountPanel(biliStatusOf()).text()
    expect(text).toContain('上下文压缩')
    expect(text).toContain('7 块')
    expect(text).toContain('228K')
    expect(text).toContain('6.0%')
  })

  it('没有快照时整段隐藏（未安装 / 停用 / 本会话未加载 / 读取失败均走这条）', () => {
    const wrapper = mountPanel(null)
    const titles = wrapper.findAll('.panel-title').map((node) => node.text())
    expect(titles).not.toContain('上下文压缩')
    expect(wrapper.text()).not.toContain('运行 /acp')
  })

  it('指标缺失时在对应行显示占位符而不是 NaN', () => {
    const wrapper = mountPanel(biliStatusOf({ netSaved: null, contextLimit: 0 }))
    const valueOf = (label: string) =>
      wrapper
        .findAll('.panel-row')
        .find((row) => row.find('.panel-label').exists() && row.find('.panel-label').text() === label)
        ?.find('.panel-value')
        .text()
    expect(valueOf('净省')).toBe('—')
    expect(valueOf('上下文占比')).toBe('—')
    expect(wrapper.text()).not.toContain('NaN')
  })

  it('「运行 /acp」按钮走既有斜杠命令事件，不在这里直接调 RPC', async () => {
    const wrapper = mountPanel(biliStatusOf())
    const button = wrapper.findAll('button').find((item) => item.text().includes('运行 /acp'))
    expect(button, wrapper.html()).toBeTruthy()
    await button!.trigger('click')
    expect(wrapper.emitted('run-slash')).toEqual([['/acp']])
  })
})

describe('loadBiliStatus：会话加载与插件启用门控', () => {
  const tools = [{ name: 'acp_status' }, { name: 'read' }]

  beforeEach(() => {
    readBiliStatusMock.mockReset()
  })

  it('会话已加载 bili 工具且返回有效快照才交给面板', async () => {
    readBiliStatusMock.mockResolvedValue(biliStatusOf())
    await expect(loadBiliStatus('tab-1', 'sess-1', tools)).resolves.toEqual(biliStatusOf())
    expect(readBiliStatusMock).toHaveBeenCalledWith('tab-1', 'sess-1')
  })

  it('会话没有加载 bili 工具时直接隐藏，不请求命令', async () => {
    await expect(loadBiliStatus('tab-1', 'sess-1', [{ name: 'read' }])).resolves.toBeNull()
    expect(readBiliStatusMock).not.toHaveBeenCalled()
  })

  it('缺少 sessionId 或 tabId 时不请求命令', async () => {
    await expect(loadBiliStatus('tab-1', '', tools)).resolves.toBeNull()
    await expect(loadBiliStatus('', 'sess-1', tools)).resolves.toBeNull()
    expect(readBiliStatusMock).not.toHaveBeenCalled()
  })

  it('插件未安装 / 未启用或读取失败时返回 null', async () => {
    readBiliStatusMock.mockResolvedValueOnce(null)
    await expect(loadBiliStatus('tab-1', 'sess-1', tools)).resolves.toBeNull()
    readBiliStatusMock.mockResolvedValueOnce(biliStatusOf({ enabled: false }))
    await expect(loadBiliStatus('tab-1', 'sess-1', tools)).resolves.toBeNull()
    readBiliStatusMock.mockRejectedValueOnce(new Error('boom'))
    await expect(loadBiliStatus('tab-1', 'sess-1', tools)).resolves.toBeNull()
  })

  it('识别 bili 特有工具，不把通用 compress 当 bili', () => {
    expect(hasBiliTools([{ name: 'acp_cache' }])).toBe(true)
    expect(hasBiliTools([{ name: 'compress' }])).toBe(false)
  })
})

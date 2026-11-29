/**
 * 顶栏「运行中会话」面板（LiveSessionsPanel）的契约。
 *
 * 锁四件事：
 * 1. 只列**进程存活**的会话（isTaskAlive），已关进程的不出现；
 * 2. 三档计数与 visibleRunState 同源，stopped 不进任何一档；
 * 3. 点 × 调 killTaskSession，行随之消失、计数减一；
 * 4. 点行 emit open，带 id + cwd（宿主用它走侧栏同一条路由意图）。
 *
 * 挂载方式与 omp-sidebar-tags.test.ts 同一套（pinia / MyUI i18n / 假会话注册表）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { reactive } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import LiveSessionsPanel from '@/views/workbench/components/LiveSessionsPanel.vue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import {
  bindTaskSession,
  disposeAllSessions,
  registerSession,
  resetKeepAliveForTest,
  setSessionKeepAlive,
} from '@/services/omp/session-registry'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const { killTaskSessionMock } = vi.hoisted(() => ({ killTaskSessionMock: vi.fn() }))

// 只替换 killTaskSession：注册表其余查询仍走真实实现，计数与存活判定才有意义
vi.mock('@/services/omp/session-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/omp/session-registry')>()
  return {
    ...actual,
    killTaskSession: (taskId: string) => {
      killTaskSessionMock(taskId)
      actual.killTaskSession(taskId)
    },
  }
})

let pinia: Pinia

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  killTaskSessionMock.mockReset()
  disposeAllSessions()
})

afterEach(() => {
  disposeAllSessions()
  resetKeepAliveForTest()
})

/** 造一个存活会话：streaming 置位 → 运行中；不置位且无历史 → stopped */
function fakeSession(tabId: string, opts: { streaming?: boolean; done?: boolean; failed?: boolean } = {}): OmpSession {
  const state = reactive(createTranscriptState())
  state.status.streaming = Boolean(opts.streaming)
  if (opts.failed) state.status.lastRunFailed = true
  if (opts.done) state.messages.push({ id: 'm1', role: 'user', text: 'hi' } as never)
  let disposed = false
  return {
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    dispose: () => {
      disposed = true
    },
  } as unknown as OmpSession
}

function seedTasks(tasks: Array<{ id: string; title: string; cwd: string; modified: number }>) {
  useOmpTasksStore().setTasks(
    tasks.map((task) => ({
      id: task.id,
      title: task.title,
      cwd: task.cwd,
      file: `${task.cwd}\\${task.id}.jsonl`,
      timestamp: '2026-09-21T10:00:00Z',
      modified: task.modified,
      size: 1024,
    })),
  )
}

function mountPanel() {
  return mount(LiveSessionsPanel, { global: { plugins: [i18n, ElementPlus, pinia] }, attachTo: document.body })
}

/** 面板内容是 MyPopover 的 content 插槽：点触发器后才会挂载（且 teleport 到 body） */
async function openPanel(wrapper: VueWrapper) {
  await wrapper.find('.live-sessions-trigger').trigger('click')
  await flushPromises()
  return [...document.querySelectorAll<HTMLElement>('.live-session')]
}

describe('LiveSessionsPanel：只列进程存活的会话', () => {
  it('已关进程的会话不进列表，计数只统计存活会话', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\projA', modified: 200 },
      { id: 'c', title: '会话 C', cwd: 'F:\\projB', modified: 100 },
    ])
    registerSession(fakeSession('tab-a', { streaming: true }))
    bindTaskSession('a', 'tab-a')
    registerSession(fakeSession('tab-c', { done: true }))
    bindTaskSession('c', 'tab-c')
    // b 没有注册任何会话 → 进程不存活

    const wrapper = mountPanel()
    await flushPromises()
    const rows = await openPanel(wrapper)
    expect(rows).toHaveLength(2)
    const text = document.body.textContent ?? ''
    expect(text).toContain('会话 A')
    expect(text).toContain('会话 C')
    expect(text).not.toContain('会话 B')
    wrapper.unmount()
  })

  it('三档计数：运行中 / 已跑完 / 失败各计一档，stopped 不进任何一档', async () => {
    seedTasks([
      { id: 'run', title: '运行中', cwd: 'F:\\p', modified: 400 },
      { id: 'ok', title: '已跑完', cwd: 'F:\\p', modified: 300 },
      { id: 'bad', title: '失败', cwd: 'F:\\p', modified: 200 },
      { id: 'idle', title: '刚启动', cwd: 'F:\\p', modified: 100 },
    ])
    for (const [taskId, opts] of [
      ['run', { streaming: true }],
      ['ok', { done: true }],
      ['bad', { failed: true }],
      ['idle', {}],
    ] as const) {
      registerSession(fakeSession(`tab-${taskId}`, opts))
      bindTaskSession(taskId, `tab-${taskId}`)
    }

    const wrapper = mountPanel()
    await flushPromises()
    const counts = wrapper.findAll('.live-count').map((node) => node.text().trim())
    // 三档各 1；stopped 不进档，所以只有三枚胶囊
    expect(counts).toEqual(['1', '1', '1'])
    expect(wrapper.findAll('.live-count.is-running')).toHaveLength(1)
    expect(wrapper.findAll('.live-count.is-done')).toHaveLength(1)
    expect(wrapper.findAll('.live-count.is-failed')).toHaveLength(1)
    // 列表里四条都在（stopped 只是不计数，不是不显示）
    expect(await openPanel(wrapper)).toHaveLength(4)
    wrapper.unmount()
  })

  it('没有存活会话时只留图标，不给计数胶囊', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\p', modified: 100 }])
    const wrapper = mountPanel()
    await flushPromises()
    expect(wrapper.findAll('.live-count')).toHaveLength(0)
    expect(wrapper.find('.live-sessions-trigger').attributes('title')).toContain('运行中会话')
    const rows = await openPanel(wrapper)
    expect(rows).toHaveLength(0)
    expect(document.body.textContent).toContain('当前没有进程存活的会话')
    wrapper.unmount()
  })
})

describe('LiveSessionsPanel：关闭与进入', () => {
  it('打开面板不把焦点搬进列表（第一行不长键盘焦点框）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\p', modified: 300 }])
    registerSession(fakeSession('tab-a', { streaming: true }))
    bindTaskSession('a', 'tab-a')

    const wrapper = mountPanel()
    await flushPromises()
    await openPanel(wrapper)

    // reka-ui 默认 auto focus 到第一个可聚焦项：第一行按钮会带上 focus-visible
    // 外描边，被滚动列表裁成「一段弧 + 一条竖线」（2026-11-28 用户报）
    expect(document.activeElement?.classList.contains('live-session-main')).toBe(false)
    wrapper.unmount()
  })
  it('点 × 结束该会话进程，行消失且计数减一', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\p', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\p', modified: 200 },
    ])
    registerSession(fakeSession('tab-a', { streaming: true }))
    bindTaskSession('a', 'tab-a')
    registerSession(fakeSession('tab-b', { streaming: true }))
    bindTaskSession('b', 'tab-b')

    const wrapper = mountPanel()
    await flushPromises()
    expect(await openPanel(wrapper)).toHaveLength(2)
    expect(wrapper.find('.live-count.is-running').text().trim()).toBe('2')

    const closeBtn = document.querySelectorAll('.live-session-close')[0] as HTMLElement
    closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    expect(killTaskSessionMock).toHaveBeenCalledWith('a')
    expect(document.querySelectorAll('.live-session')).toHaveLength(1)
    expect(wrapper.find('.live-count.is-running').text().trim()).toBe('1')
    wrapper.unmount()
  })

  it('点行 emit open 带 id/cwd，并收起面板（进会话后不该留着浮层挡视线）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 }])
    registerSession(fakeSession('tab-a', { streaming: true }))
    bindTaskSession('a', 'tab-a')

    const wrapper = mountPanel()
    await flushPromises()
    await openPanel(wrapper)
    const main = document.querySelector('.live-session-main') as HTMLElement
    main.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(wrapper.emitted('open')).toEqual([[{ id: 'a', cwd: 'F:\\projA' }]])
    expect(document.querySelector('.live-session')).toBeNull()
    wrapper.unmount()
  })

  it('已归档的会话 / 项目不进列表', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\projB', modified: 200 },
    ])
    registerSession(fakeSession('tab-a', { streaming: true }))
    bindTaskSession('a', 'tab-a')
    registerSession(fakeSession('tab-b', { streaming: true }))
    bindTaskSession('b', 'tab-b')
    useOmpProjectsStore().setArchivedProjects(['F:\\projB'])

    const wrapper = mountPanel()
    await flushPromises()
    const rows = await openPanel(wrapper)
    expect(rows).toHaveLength(1)
    expect(document.body.textContent).toContain('会话 A')
    wrapper.unmount()
  })
})

describe('LiveSessionsPanel：一行只留一颗状态点', () => {
  it('状态点在行首：running 实心且呼吸、保活变空心环、stopped 只留占位', async () => {
    seedTasks([
      { id: 'run', title: '运行中', cwd: 'F:\\p', modified: 400 },
      { id: 'kept', title: '保活中', cwd: 'F:\\p', modified: 300 },
      { id: 'idle', title: '刚启动', cwd: 'F:\\p', modified: 100 },
    ])
    for (const taskId of ['run', 'kept', 'idle']) {
      registerSession(fakeSession(`tab-${taskId}`, taskId === 'idle' ? {} : { streaming: true }))
      bindTaskSession(taskId, `tab-${taskId}`)
    }
    setSessionKeepAlive('kept', true)

    const wrapper = mountPanel()
    await flushPromises()
    const rows = await openPanel(wrapper)

    // 每行最多一颗点；stopped（刚启动）那行只剩占位容器
    expect(rows.map((row) => row.querySelectorAll('.live-session-status-dot').length)).toEqual([1, 1, 0])
    expect(rows.every((row) => row.querySelector('.live-session-status') !== null)).toBe(true)
    const [run, kept] = rows
    const runDot = run!.querySelector('.live-session-status-dot')!
    const keptDot = kept!.querySelector('.live-session-status-dot')!
    expect(runDot.classList.contains('is-pulse')).toBe(true)
    expect(runDot.classList.contains('is-keep-alive')).toBe(false)
    expect(keptDot.classList.contains('is-keep-alive')).toBe(true)
    // 悬停：运行状态说明在前，保活说明跟在后面
    expect(kept!.querySelector('.live-session-status')!.getAttribute('title')).toContain(
      '对话进行中 · 保活中：不受空闲超时与存活会话数上限回收',
    )
    wrapper.unmount()
  })
})

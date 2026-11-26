/**
 * 会话保活：用户显式标记的会话不受两条自动回收影响。
 *
 * 保活只豁免**自动**回收：空闲超时退出（见 tests/omp-auto-compact.test.ts）
 * 与存活会话数上限（enforceLiveLimit），外加「一键释放内存」的批量候选
 * （idleLiveSessions）。显式停止 / 关标签照常生效——保活挡的是自动策略。
 *
 * 标记绑会话 id（侧栏行 id），内存态；id 迁移由 rekeySessionKeepAlive 随迁。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from '@/components/MyUI'
import { createTranscriptState } from '@/services/omp/transcript'
import SidebarSessionRow from '@/layouts/components/SidebarSessionRow.vue'
import type { OmpSession } from '@/services/omp/rpc-client'
import {
  bindTaskSession,
  disposeAllSessions,
  enforceLiveLimit,
  idleLiveSessions,
  isSessionKeepAlive,
  isTabKeepAlive,
  registerSession,
  rekeySessionKeepAlive,
  resetKeepAliveForTest,
  setSessionKeepAlive,
} from '@/services/omp/session-registry'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

setupMyUII18n(i18n)

/** 注册假会话：注册表判定只用到 state / isDisposed / dispose */
function fakeSession(tabId: string): OmpSession {
  const state = reactive(createTranscriptState())
  let disposed = false
  return {
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    dispose() {
      disposed = true
    },
  } as unknown as OmpSession
}

/** 注册假会话并绑定 taskId（保活按 taskId 存，运行时按 tabId 查，靠这张绑定表对齐） */
function registerBound(tabId: string, taskId: string): OmpSession {
  const session = fakeSession(tabId)
  registerSession(session)
  bindTaskSession(taskId, tabId)
  return session
}

beforeEach(() => {
  setActivePinia(createPinia())
  disposeAllSessions()
  resetKeepAliveForTest()
})

describe('保活标记的存取', () => {
  it('标记与取消都是幂等的，且只认非空 id', () => {
    expect(isSessionKeepAlive('s1')).toBe(false)
    setSessionKeepAlive('s1', true)
    expect(isSessionKeepAlive('s1')).toBe(true)
    setSessionKeepAlive('s1', true)
    expect(isSessionKeepAlive('s1')).toBe(true)
    setSessionKeepAlive('s1', false)
    expect(isSessionKeepAlive('s1')).toBe(false)
    setSessionKeepAlive('s1', false)
    expect(isSessionKeepAlive('s1')).toBe(false)
    // 空 id 无从标记（还没铸出文件 id 的会话）
    setSessionKeepAlive('', true)
    expect(isSessionKeepAlive('')).toBe(false)
  })

  it('id 迁移时标记随迁（resume fork 出新 id 后仍受保护）', () => {
    setSessionKeepAlive('old-id', true)
    rekeySessionKeepAlive('old-id', 'new-id')
    expect(isSessionKeepAlive('old-id')).toBe(false)
    expect(isSessionKeepAlive('new-id')).toBe(true)
  })

  it('迁移目标已有标记时以目标为准，旧键照样清掉（不留孤儿键）', () => {
    setSessionKeepAlive('old-id', true)
    setSessionKeepAlive('new-id', true)
    rekeySessionKeepAlive('old-id', 'new-id')
    expect(isSessionKeepAlive('old-id')).toBe(false)
    expect(isSessionKeepAlive('new-id')).toBe(true)
  })

  it('未标记的会话迁移不产生新标记', () => {
    rekeySessionKeepAlive('a', 'b')
    expect(isSessionKeepAlive('b')).toBe(false)
  })

  it('tabId 视角按绑定表反查（侧栏标记与运行时靠 taskId↔tabId 对齐）', () => {
    registerBound('tab-1', 'task-1')
    expect(isTabKeepAlive('tab-1')).toBe(false)
    setSessionKeepAlive('task-1', true)
    expect(isTabKeepAlive('tab-1')).toBe(true)
    // 别的会话不受牵连
    registerBound('tab-2', 'task-2')
    expect(isTabKeepAlive('tab-2')).toBe(false)
  })
})

describe('存活会话数上限：保活会话不占名额、也不会被回收', () => {
  it('超上限时回收没保活的最旧会话，保活的那条留着', () => {
    const settings = useOmpSettingsStore()
    settings.maxLiveSessions = 2
    registerBound('tab-a', 'task-a')
    setSessionKeepAlive('task-a', true)
    registerBound('tab-b', 'task-b')
    registerBound('tab-c', 'task-c')
    // live = a(保活) + b + c：计入上限的是 b、c（2 条），正好不超限 → 都不动
    expect(idleLiveSessions().map((item) => item.tabId).sort()).toEqual(['tab-b', 'tab-c'])
    // 再来一条：计入的是 b、c、d（3 条）> 上限 2 → 收最旧的 b（保活的 a 不动）
    registerBound('tab-d', 'task-d')
    expect(isTabKeepAlive('tab-a')).toBe(true)
    expect(idleLiveSessions().map((item) => item.tabId).sort()).toEqual(['tab-c', 'tab-d'])
  })

  it('保活会话不计入上限计数：3 条 live（上限 2）也不回收', () => {
    const settings = useOmpSettingsStore()
    settings.maxLiveSessions = 2
    registerBound('tab-a', 'task-a')
    setSessionKeepAlive('task-a', true)
    registerBound('tab-b', 'task-b')
    registerBound('tab-c', 'task-c')
    // tab-a 不计数 → 计入的是 b、c（2 条），正好不超限
    expect(idleLiveSessions().map((item) => item.tabId).sort()).toEqual(['tab-b', 'tab-c'])
    enforceLiveLimit()
    expect(isTabKeepAlive('tab-a')).toBe(true)
  })

  it('没有保活会话时上限照旧生效（回归：口径没被改坏）', () => {
    const settings = useOmpSettingsStore()
    settings.maxLiveSessions = 2
    registerBound('tab-a', 'task-a')
    registerBound('tab-b', 'task-b')
    registerBound('tab-c', 'task-c')
    expect(idleLiveSessions().map((item) => item.tabId)).not.toContain('tab-a')
  })
})

describe('「一键释放内存」的批量候选不含保活会话', () => {
  it('保活会话不进候选，没保活的照旧进', () => {
    registerBound('tab-idle', 'task-idle')
    registerBound('tab-kept', 'task-kept')
    setSessionKeepAlive('task-kept', true)
    expect(idleLiveSessions().map((item) => item.tabId)).toEqual(['tab-idle'])
  })
})

describe('SidebarSessionRow 的保活呈现', () => {
  function mountRow(props: Record<string, unknown>) {
    return mount(SidebarSessionRow, {
      props: {
        task: { id: 't1', title: '会话', cwd: 'F:\\demo', modified: Date.now() },
        active: false,
        pinned: false,
        alive: true,
        runState: 'running',
        runTitle: '对话进行中',
        timeText: '刚刚',
        menuItems: [],
        registerMenu: () => {},
        onMenuVisible: () => {},
        ...props,
      },
      global: { plugins: [i18n] },
    })
  }

  it('存活 + 保活：状态点变空心环，颜色仍是运行状态色（不抢运行绿）', () => {
    const wrapper = mountRow({ alive: true, keepAlive: true })
    const dot = wrapper.find('.wb-status')
    expect(dot.classes()).toContain('is-keep-alive')
    expect(dot.attributes('style')).toContain('var(--success)')
    // 悬停：运行状态说明在前，保活说明跟在后面
    expect(wrapper.html()).toContain('对话进行中 · 保活中：不受空闲超时与存活会话数上限回收')
  })

  it('存活但没保活：实心状态点，悬停不提保活', () => {
    const wrapper = mountRow({ alive: true, keepAlive: false })
    expect(wrapper.find('.wb-status').classes()).not.toContain('is-keep-alive')
    expect(wrapper.html()).not.toContain('保活中')
  })

  it('保活会话失败：仍是红点（保活不盖掉失败色）', () => {
    const wrapper = mountRow({ alive: true, keepAlive: true, runState: 'failed', runTitle: '运行失败：boom' })
    const dot = wrapper.find('.wb-status')
    expect(dot.classes()).toContain('is-keep-alive')
    expect(dot.classes()).toContain('status-danger')
    expect(dot.attributes('style')).toContain('var(--danger)')
  })

  it('进程已停：保活标记不生效（没进程可保护，不变环、不提保活）', () => {
    const wrapper = mountRow({ alive: false, keepAlive: true })
    expect(wrapper.find('.wb-status').classes()).not.toContain('is-keep-alive')
    expect(wrapper.html()).not.toContain('保活中')
  })

  it('没有运行结果（stopped）：不渲染状态点，只留占位', () => {
    const wrapper = mountRow({ runState: 'stopped', runTitle: '' })
    expect(wrapper.find('.wb-status').exists()).toBe(false)
    expect(wrapper.find('.wb-status-hit').exists()).toBe(true)
  })
})

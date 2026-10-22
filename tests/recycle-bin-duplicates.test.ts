/**
 * 回收站「重复副本」分区（最小挂载）：
 * 1. 折叠掉的副本必须在回收站可见，并标注「与哪条重复」——否则折叠是隐性行为，
 *    用户既看不到副本存在，也无从清理；
 * 2. 批量删除走 Rust 的 delete_sessions，一次确认删全部，成功后本地列表同步收敛；
 * 3. 扫描失败不阻塞回收站主流程（分区空态 + toast 说明）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { i18n } from '@/languages'
import RecycleBinDrawer from '@/views/workbench/components/RecycleBinDrawer.vue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import type { SessionDuplicate } from '@/api/omp/commands'

const { listDuplicatesMock, deleteSessionsMock } = vi.hoisted(() => ({
  listDuplicatesMock: vi.fn(),
  deleteSessionsMock: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    listSessionDuplicates: listDuplicatesMock,
    deleteSessions: deleteSessionsMock,
    listSessions: vi.fn().mockResolvedValue([]),
  }
})

// 抽屉只在 Tauri 运行时扫副本；预览模式跳过（mock 数据不该被当成真副本）
vi.mock('@/api/omp/bridge', () => ({ isTauriRuntime: () => true }))

const { confirmDialogMock, toastMock } = vi.hoisted(() => ({
  confirmDialogMock: vi.fn<(options: unknown) => Promise<boolean>>(),
  toastMock: vi.fn(),
}))

/**
 * 整块 MyUI 用最小桩：真实现里 MyDrawer 走 teleport，happy-dom 下 worker 直接
 * abort（exit 134）；而本测试断言的是抽屉内容与交互，桩只要能渲染默认插槽、
 * 把按钮渲染成 <button> 就够了。
 */
vi.mock('@/components/MyUI', () => ({
  MyDrawer: defineComponent({
    props: ['modelValue', 'title', 'size'],
    emits: ['update:modelValue'],
    setup(_props, { slots }) {
      return () => slots.default?.() ?? null
    },
  }),
  MyButton: defineComponent({
    props: ['size', 'variant', 'disabled'],
    emits: ['click'],
    setup(_props, { slots, emit }) {
      return () => h('button', { onClick: () => emit('click') }, slots.default?.() ?? [])
    },
  }),
  MyIcon: defineComponent({ props: ['name', 'class'], setup: () => () => h('i') }),
  confirmDialog: (options: unknown) => confirmDialogMock(options),
  toast: (...args: unknown[]) => toastMock(...args),
}))

function makeDuplicate(over: Partial<SessionDuplicate['session']> & { keptId?: string } = {}): SessionDuplicate {
  const { keptId, ...sessionOver } = over
  return {
    session: {
      id: 'kid-1',
      title: '',
      cwd: 'F:\\work\\demo',
      file: 'F:\\sessions\\kid-1.jsonl',
      timestamp: '2026-10-22T16:11:20.336Z',
      modified: 1792685000,
      size: 4_700_000,
      ...sessionOver,
    },
    keptFile: 'F:\\sessions\\root.jsonl',
    keptId: keptId ?? 'root-1',
  }
}

async function mountDrawer() {
  // i18n 必须注册：组件 setup 里 useLocale() 直接 useI18n()，缺插件会抛编译错误。
  // 必须先挂载成关闭态再打开：watch(visible) 没有 immediate，挂载即 true 时不会触发扫描
  const wrapper = mount(RecycleBinDrawer, {
    props: { modelValue: false },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  await flushPromises()
  await wrapper.setProps({ modelValue: true })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  listDuplicatesMock.mockReset()
  deleteSessionsMock.mockReset()
  deleteSessionsMock.mockResolvedValue(0)
  confirmDialogMock.mockReset()
  confirmDialogMock.mockResolvedValue(true)
  toastMock.mockReset()
})

describe('回收站重复副本分区', () => {
  it('折叠掉的副本列出并标注与哪条重复，标题为空时用未命名兜底', async () => {
    const projects = useOmpProjectsStore()
    projects.setSessionName('root-1', '每日Token趋势及日总量线')
    listDuplicatesMock.mockResolvedValue([makeDuplicate()])

    const wrapper = await mountDrawer()

    expect(wrapper.text()).toContain('未命名会话 2026-10-22')
    expect(wrapper.text()).toContain('每日Token趋势及日总量线')
    wrapper.unmount()
  })

  it('没有副本时显示空态文案，不显示删除按钮', async () => {
    listDuplicatesMock.mockResolvedValue([])
    const wrapper = await mountDrawer()

    expect(wrapper.text()).toContain('没有重复副本')
    expect(wrapper.findAll('button').some((node) => node.text() === '彻底删除')).toBe(false)
    wrapper.unmount()
  })

  it('批量删除一次确认删全部，成功后清空本地列表', async () => {
    listDuplicatesMock.mockResolvedValue([
      makeDuplicate(),
      makeDuplicate({ id: 'kid-2', file: 'F:\\sessions\\kid-2.jsonl' }),
    ])
    deleteSessionsMock.mockResolvedValue(2)

    const wrapper = await mountDrawer()
    const deleteBtn = wrapper.findAll('button').find((node) => node.text() === '彻底删除')
    expect(deleteBtn, '有副本时必须给删除入口').toBeTruthy()
    await deleteBtn!.trigger('click')
    await flushPromises()

    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(deleteSessionsMock).toHaveBeenCalledWith(['F:\\sessions\\kid-1.jsonl', 'F:\\sessions\\kid-2.jsonl'])
    expect(toastMock).toHaveBeenCalledWith('已删除 2 个重复副本', { type: 'info' })
    expect(wrapper.text()).toContain('没有重复副本')
    wrapper.unmount()
  })

  it('用户取消确认时不删任何文件', async () => {
    confirmDialogMock.mockResolvedValue(false)
    listDuplicatesMock.mockResolvedValue([makeDuplicate()])

    const wrapper = await mountDrawer()
    await wrapper.findAll('button').find((node) => node.text() === '彻底删除')!.trigger('click')
    await flushPromises()

    expect(deleteSessionsMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('未命名会话 2026-10-22')
    wrapper.unmount()
  })

  it('扫描失败不阻塞回收站：分区空态 + toast 说明原因', async () => {
    listDuplicatesMock.mockRejectedValue(new Error('读取会话目录失败：权限不足'))

    const wrapper = await mountDrawer()

    expect(wrapper.text()).toContain('没有重复副本')
    expect(toastMock).toHaveBeenCalledWith('读取会话目录失败：权限不足', { type: 'warning' })
    expect(wrapper.text()).toContain('归档的项目与会话保留')
    wrapper.unmount()
  })

  it('每次打开重新扫描：副本可能在上次打开后新产生', async () => {
    listDuplicatesMock.mockResolvedValue([])
    const wrapper = await mountDrawer()
    expect(listDuplicatesMock).toHaveBeenCalledTimes(1)

    // 关掉再打开：watch 的 open 分支应重新扫（副本可能在关闭期间新产生）
    await wrapper.setProps({ modelValue: false })
    await wrapper.setProps({ modelValue: true })
    await flushPromises()
    expect(listDuplicatesMock).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('回归：快速开关抽屉时晚到的旧扫描结果不得覆盖新结果', async () => {
    // 第一轮慢（挂起），第二轮快：旧结果后到时必须被丢弃
    const first = Promise.withResolvers<SessionDuplicate[]>()
    listDuplicatesMock.mockImplementationOnce(() => first.promise)
    listDuplicatesMock.mockResolvedValue([])

    const wrapper = mount(RecycleBinDrawer, { props: { modelValue: false }, global: { plugins: [i18n] } })
    await flushPromises()
    // 第一次打开：发出慢扫描
    await wrapper.setProps({ modelValue: true })
    await flushPromises()
    // 还没回来就关掉再打开：发出快扫描并先完成
    await wrapper.setProps({ modelValue: false })
    await wrapper.setProps({ modelValue: true })
    await flushPromises()
    expect(listDuplicatesMock).toHaveBeenCalledTimes(2)

    // 旧的慢结果此刻才回来：不得写进列表
    first.resolve([makeDuplicate()])
    await flushPromises()

    expect(wrapper.text()).toContain('没有重复副本')
    expect(wrapper.text()).not.toContain('F:\\sessions\\kid-1.jsonl')
    wrapper.unmount()
  })
})

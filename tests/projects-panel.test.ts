/**
 * 项目管理面板的行为契约（设置 → 项目）。
 *
 * 只测用户能看见的结果，不测实现细节：
 * 1. 已登记项目（含归档）都列出来，归档行给「恢复 / 彻底删除」；
 * 2. 新增项目走选目录 + 登记，不产生会话；
 * 3. 归档必须经过确认，取消时不动任何状态；
 * 4. 彻底删除只对已归档项目开放。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import ProjectsPanel from '@/views/settings/components/ProjectsPanel.vue'
import { i18n } from '@/languages'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'

const mocks = vi.hoisted(() => ({
  pickFolder: vi.fn(),
  openInApp: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    pickFolder: mocks.pickFolder,
    openInApp: mocks.openInApp,
    // 归档 / 彻底删除会先扫盘；测试环境没有 Tauri 命令，给空会话列表
    listSessions: vi.fn().mockResolvedValue([]),
  }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: mocks.confirmDialog, toast: mocks.toast }
})

// 运行态由会话注册表提供；面板只关心「是否在跑」，这里固定为不在跑
vi.mock('@/services/omp/session-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/omp/session-registry')>()
  return { ...actual, isTaskBusy: () => false }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

let pinia: Pinia

function mountPanel() {
  return mount(ProjectsPanel, { global: { plugins: [pinia, i18n] } })
}

beforeEach(() => {
  vi.clearAllMocks()
  pinia = createPinia()
  setActivePinia(pinia)
  mocks.confirmDialog.mockResolvedValue(true)
  mocks.openInApp.mockResolvedValue(undefined)
})

describe('项目管理面板', () => {
  it('列出已登记项目：归档行给恢复/彻底删除，未归档行给编辑/归档', () => {
    const projects = useOmpProjectsStore()
    projects.ensureMeta('F:/work/alpha')
    const archived = projects.ensureMeta('F:/work/beta')
    archived.archivedAt = Date.now()

    const panel = mountPanel()
    const rows = panel.findAll('.pp-row')
    expect(rows).toHaveLength(2)
    const text = panel.text()
    expect(text).toContain('alpha')
    expect(text).toContain('beta')
    expect(text).toContain('恢复项目')
    expect(text).toContain('彻底删除')
    expect(text).toContain('编辑项目')
  })

  it('新增项目：选目录后登记元数据，不创建会话', async () => {
    mocks.pickFolder.mockResolvedValue('F:/work/new')
    const projects = useOmpProjectsStore()
    const tasks = useOmpTasksStore()

    const panel = mountPanel()
    await panel.findAll('button').find((button) => button.text().includes('新增项目'))!.trigger('click')
    await flushPromises()

    expect(mocks.pickFolder).toHaveBeenCalledTimes(1)
    expect(projects.projects['F:/work/new']).toBeTruthy()
    expect(tasks.tasks).toHaveLength(0)
  })

  it('归档需确认，取消时不动项目状态', async () => {
    const projects = useOmpProjectsStore()
    projects.ensureMeta('F:/work/alpha')
    mocks.confirmDialog.mockResolvedValue(false)

    const panel = mountPanel()
    await panel.findAll('button').find((button) => button.text().includes('归档项目'))!.trigger('click')
    await flushPromises()

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(projects.isProjectArchived('F:/work/alpha')).toBe(false)
  })

  it('确认归档后项目进入归档态（回收站开启时保留）', async () => {
    const projects = useOmpProjectsStore()
    projects.recycleBinEnabled = true
    projects.ensureMeta('F:/work/alpha')

    const panel = mountPanel()
    await panel.findAll('button').find((button) => button.text().includes('归档项目'))!.trigger('click')
    await flushPromises()

    expect(projects.isProjectArchived('F:/work/alpha')).toBe(true)
  })

  it('已归档项目经确认后彻底删除元数据', async () => {
    const projects = useOmpProjectsStore()
    const meta = projects.ensureMeta('F:/work/alpha')
    meta.archivedAt = Date.now()

    const panel = mountPanel()
    await panel.findAll('button').find((button) => button.text().includes('彻底删除'))!.trigger('click')
    await flushPromises()

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(projects.projects['F:/work/alpha']).toBeUndefined()
  })
})

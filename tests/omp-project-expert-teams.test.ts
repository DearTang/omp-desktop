/**
 * 项目绑定的专家团（子智能体名白名单）：
 * - 写入去重 / trim / 空数组删键；
 * - 未设置 = undefined（不收窄，存量项目行为不变）；
 * - 路径过户后绑定跟随。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, listSessions: vi.fn(), deleteSessions: vi.fn() }
})

vi.mock('@/services/omp/session-registry', () => ({ isTaskBusy: vi.fn() }))

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
})

describe('项目绑定专家团', () => {
  it('默认不绑定：undefined 表示不收窄', () => {
    const store = useOmpProjectsStore()
    store.ensureMeta('F:/work/a')
    expect(store.projectExpertAgentsOf('F:/work/a')).toBeUndefined()
    expect(store.projects['F:/work/a'].expertAgentNames).toBeUndefined()
  })

  it('写入去重保序、trim；清空删键', () => {
    const store = useOmpProjectsStore()
    store.setProjectExpertAgents('F:/work/a', ['team-x-lead', ' team-x-m1 ', 'team-x-lead', ''])
    expect(store.projectExpertAgentsOf('F:/work/a')).toEqual(['team-x-lead', 'team-x-m1'])

    store.setProjectExpertAgents('F:/work/a', [])
    expect(store.projects['F:/work/a'].expertAgentNames).toBeUndefined()
    expect(store.projectExpertAgentsOf('F:/work/a')).toBeUndefined()
  })

  it('只影响写入的项目', () => {
    const store = useOmpProjectsStore()
    store.setProjectExpertAgents('F:/work/a', ['team-a-lead'])
    store.ensureMeta('F:/work/b')
    expect(store.projectExpertAgentsOf('F:/work/a')).toEqual(['team-a-lead'])
    expect(store.projectExpertAgentsOf('F:/work/b')).toBeUndefined()
  })

  it('路径过户后绑定跟随（rekeyProject）', () => {
    const store = useOmpProjectsStore()
    store.setProjectExpertAgents('F:/work/old', ['team-a-lead'])
    store.rekeyProject('F:/work/old', 'F:/work/new')
    expect(store.projectExpertAgentsOf('F:/work/new')).toEqual(['team-a-lead'])
    expect(store.projectExpertAgentsOf('F:/work/old')).toBeUndefined()
  })
})

import { describe, expect, it } from 'vitest'
import {
  LEGACY_STATE_KEYS,
  parseLegacyValue,
  pickStateForDomain,
  readLegacyLocalState,
} from '@/services/omp/app-state'

describe('应用状态迁移与持久化形状', () => {
  it('旧 localStorage 值只接受合法 JSON 对象', () => {
    expect(parseLegacyValue(null)).toBeNull()
    expect(parseLegacyValue('')).toBeNull()
    expect(parseLegacyValue('not-json')).toBeNull()
    expect(parseLegacyValue('[]')).toBeNull()
    expect(parseLegacyValue('{"tasks":[],"runs":[]}')).toEqual({ tasks: [], runs: [] })
  })

  it('各域写回文件时只带该域持久化字段', () => {
    expect(pickStateForDomain('schedules', { tasks: [1], runs: [2], extra: 'drop' })).toEqual({
      tasks: [1],
      runs: [2],
    })
    expect(
      pickStateForDomain('flow-library', { entries: [1], dismissed: [2], pendingDrafts: [3], runRequest: { x: 1 } }),
    ).toEqual({ entries: [1], dismissed: [2], pendingDrafts: [3] })
    const projects = pickStateForDomain('projects', { projects: {}, archivedSessions: [], runRequest: 'drop' })
    expect(projects.projects).toEqual({})
    expect(projects.runRequest).toBeUndefined()
  })

  it('三个旧键名固定，避免迁移读错键', () => {
    expect(LEGACY_STATE_KEYS).toEqual({
      schedules: 'ompdesktop-schedules',
      projects: 'ompdesktop-projects',
      'flow-library': 'ompdesktop-flow-library',
    })
  })

  it('读取旧 localStorage 三个域即使缺失也返回确定结构', () => {
    const state = readLegacyLocalState()
    expect(Object.keys(state).sort()).toEqual(['flow-library', 'projects', 'schedules'])
  })
})

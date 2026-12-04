import { afterEach, describe, expect, it } from 'vitest'
import { loadWelcomeDraft, loadWelcomeGoal, saveWelcomeDraft, saveWelcomeGoal } from '@/views/workbench/components/welcome-draft'

afterEach(() => localStorage.clear())

describe('欢迎稿文件域隔离', () => {
  it('同一路径在本机、不同远程主机与 Hermes 后端各自保存', () => {
    saveWelcomeDraft('/srv/app', '本机草稿')
    saveWelcomeDraft('/srv/app', '服务器 A 草稿', { hostId: 'host-a' })
    saveWelcomeDraft('/srv/app', '服务器 B 草稿', { hostId: 'host-b' })
    saveWelcomeDraft('/srv/app', 'Hermes 草稿', { hostId: 'host-a', backend: 'hermes' })

    expect(loadWelcomeDraft('/srv/app')).toBe('本机草稿')
    expect(loadWelcomeDraft('/srv/app', { hostId: 'host-a' })).toBe('服务器 A 草稿')
    expect(loadWelcomeDraft('/srv/app', { hostId: 'host-b' })).toBe('服务器 B 草稿')
    expect(loadWelcomeDraft('/srv/app', { hostId: 'host-a', backend: 'hermes' })).toBe('Hermes 草稿')
  })

  it('远程主机变化不会把旧域草稿当作当前项目草稿', () => {
    saveWelcomeDraft('/srv/app', '旧远程草稿', { hostId: 'host-a' })
    expect(loadWelcomeDraft('/srv/app', { hostId: 'host-b' })).toBe('')
    saveWelcomeDraft('/srv/app', '', { hostId: 'host-b' })
    expect(loadWelcomeDraft('/srv/app', { hostId: 'host-a' })).toBe('旧远程草稿')
  })
})

describe('欢迎态预选目标', () => {
  it('按文件域分开存，切项目 / 主机不串目标', () => {
    saveWelcomeGoal('/srv/app', { objective: '本机目标', tokenBudget: 1000 })
    saveWelcomeGoal('/srv/app', { objective: '服务器 A 目标' }, { hostId: 'host-a' })
    saveWelcomeGoal('/srv/other', { objective: '另一个项目目标' })

    expect(loadWelcomeGoal('/srv/app')).toEqual({ objective: '本机目标', tokenBudget: 1000 })
    expect(loadWelcomeGoal('/srv/app', { hostId: 'host-a' })).toEqual({ objective: '服务器 A 目标' })
    expect(loadWelcomeGoal('/srv/other')).toEqual({ objective: '另一个项目目标' })
    expect(loadWelcomeGoal('/srv/app', { hostId: 'host-b' })).toBe(null)
  })

  it('清空目标移除键，脏数据按无目标处理', () => {
    saveWelcomeGoal('/srv/app', { objective: '目标' })
    saveWelcomeGoal('/srv/app', null)
    expect(loadWelcomeGoal('/srv/app')).toBe(null)

    localStorage.setItem('omp.welcome-goal:/srv/app', '{"objective":"   "}')
    expect(loadWelcomeGoal('/srv/app')).toBe(null)
    localStorage.setItem('omp.welcome-goal:/srv/app', 'not-json')
    expect(loadWelcomeGoal('/srv/app')).toBe(null)
  })
})

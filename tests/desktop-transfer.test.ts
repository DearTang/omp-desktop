import { afterEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import {
  applyDesktopTransferImport,
  collectDesktopTransferSnapshot,
} from '@/services/omp/desktop-transfer'

afterEach(() => {
  localStorage.clear()
  setActivePinia(undefined)
})

describe('桌面共享数据桥', () => {
  it('导出真实 Pinia 提示词、本地欢迎草稿和目标，排除远程草稿', () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    useOmpPromptsStore(pinia).global.push({ id: 'p1', label: '问候', prompt: '你好', icon: '', enabled: true })
    localStorage.setItem('ompdesktop-personas', JSON.stringify({ personas: [{ id: 'persona' }], activeId: 'persona' }))
    localStorage.setItem('ompdesktop-session-memories', JSON.stringify({ byProject: {}, bySession: {} }))
    localStorage.setItem('omp-worktree-owners', JSON.stringify({ 'C:/.omp/wt/a': 'F:/repo' }))
    localStorage.setItem('omp.welcome-draft:F:/project', '本地草稿')
    localStorage.setItem('omp.welcome-goal:F:/project', JSON.stringify({ objective: '修复问题', tokenBudget: 1000 }))
    localStorage.setItem('omp.welcome-draft:remote:host-a:omp:F:/project', '远程草稿')

    const snapshot = collectDesktopTransferSnapshot()

    expect(snapshot.prompts.global).toEqual([{ id: 'p1', label: '问候', prompt: '你好', icon: '', enabled: true }])
    expect(snapshot.personas.activeId).toBe('persona')
    expect(snapshot.memories).toEqual({ byProject: {}, bySession: {} })
    expect(snapshot.worktreeOwners).toEqual({ 'C:/.omp/wt/a': 'F:/repo' })
    expect(snapshot.welcomeDrafts).toEqual({
      projects: { 'F:/project': { text: '本地草稿', objective: '修复问题', maxCost: 1000 } },
    })
  })

  it('仅回写报告确认导入的存储，保留未知字段和已有欢迎草稿', () => {
    localStorage.setItem('ompdesktop-personas', JSON.stringify({ future: 1 }))
    localStorage.setItem('omp.welcome-draft:F:/existing', '旧稿')
    const payload = {
      personas: { personas: [{ id: 'p' }], activeId: 'p' },
      memories: { byProject: { 'F:/project': { memories: [] } }, bySession: {} },
      welcomeDrafts: {
        projects: {
          'F:/existing': { text: '新稿' },
          'F:/new': { text: '另一个项目', objective: '目标', maxCost: 20 },
        },
      },
    }

    applyDesktopTransferImport(payload, { imported: ['personas', 'welcomeDrafts'], skipped: ['memories'] })

    expect(JSON.parse(localStorage.getItem('ompdesktop-personas')!)).toEqual({
      future: 1,
      personas: [{ id: 'p' }],
      activeId: 'p',
    })
    expect(localStorage.getItem('ompdesktop-session-memories')).toBeNull()
    expect(localStorage.getItem('omp.welcome-draft:F:/existing')).toBe('旧稿')
    expect(localStorage.getItem('omp.welcome-draft:F:/new')).toBe('另一个项目')
    expect(JSON.parse(localStorage.getItem('omp.welcome-goal:F:/new')!)).toEqual({ objective: '目标', tokenBudget: 20 })
  })
})

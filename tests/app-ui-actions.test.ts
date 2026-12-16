import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { APP_UI_ACTIONS, dispatchAppUiAction } from '@/services/omp/app-ui-actions'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'

describe('应用控制主窗动作白名单', () => {
  it('白名单无重复且包含会话实时与提示词/人格动作', () => {
    expect(new Set(APP_UI_ACTIONS).size).toBe(APP_UI_ACTIONS.length)
    expect(APP_UI_ACTIONS).toContain('sessions.active.send')
    expect(APP_UI_ACTIONS).toContain('prompts.save')
    expect(APP_UI_ACTIONS).toContain('personas.set_active')
    expect(APP_UI_ACTIONS).not.toContain('sessions.active.respond_ui')
  })

  it('未知主窗动作被拒绝，不静默成功', async () => {
    await expect(dispatchAppUiAction('sessions.active.respond_ui', {})).rejects.toThrow('未知的主窗动作')
  })

  it('目标会话不存在时明确报错而不是自起进程', async () => {
    await expect(
      dispatchAppUiAction('sessions.active.send', { tabId: 'missing-tab', message: 'hi' }),
    ).rejects.toThrow('未找到活跃会话')
  })

  it('更新提示词未传 icon 时保留原图标，新建才用默认图标', async () => {
    setActivePinia(createPinia())
    const store = useOmpPromptsStore()
    const created = (await dispatchAppUiAction('prompts.save', {
      scope: 'global',
      label: '初版',
      prompt: '第一版',
      icon: 'Star',
    })) as { id: string }
    const id = created.id
    await dispatchAppUiAction('prompts.save', { scope: 'global', id, label: '改版', prompt: '第二版' })
    const existing = store.global.find((entry) => entry.id === id)
    expect(existing?.label).toBe('改版')
    expect(existing?.icon).toBe('Star')
  })
})

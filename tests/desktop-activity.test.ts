import { describe, expect, it } from 'vitest'
import {
  parseDesktopActivity,
  shouldThrottle,
} from '@/services/omp/desktop-activity'

const PC = 'bash "$HOME/.omp/agent/skills/omp_dt_agent_s_desktop/scripts/pc"'

describe('desktop activity', () => {
  it('解析有副作用的动作', () => {
    expect(parseDesktopActivity(`${PC} focus 记事本`)).toEqual({
      verb: 'focus',
      action: '聚焦窗口',
      target: '记事本',
    })
    expect(parseDesktopActivity(`${PC} open notepad.exe`)).toEqual({
      verb: 'open',
      action: '打开',
      target: 'notepad.exe',
    })
    expect(parseDesktopActivity(`${PC} click 42`)).toEqual({
      verb: 'click',
      action: '点击',
      target: '42',
    })
    expect(parseDesktopActivity(`${PC} type 2 "typed by omp"`)).toEqual({
      verb: 'type',
      action: '输入',
      target: 'typed by omp',
    })
    expect(parseDesktopActivity(`${PC} key ctrl+w`)).toEqual({
      verb: 'key',
      action: '按键',
      target: 'ctrl+w',
    })
  })

  it('忽略只读命令与无关命令', () => {
    expect(parseDesktopActivity(`${PC} tree`)).toBeNull()
    expect(parseDesktopActivity(`${PC} apps`)).toBeNull()
    expect(parseDesktopActivity(`${PC} screenshot`)).toBeNull()
    expect(parseDesktopActivity('ls -la')).toBeNull()
  })

  it('节流窗口内合并、窗口外放行', () => {
    expect(shouldThrottle(1000, 400)).toBe(true)
    expect(shouldThrottle(2000, 400)).toBe(false)
    expect(shouldThrottle(1000, undefined)).toBe(false)
  })
})

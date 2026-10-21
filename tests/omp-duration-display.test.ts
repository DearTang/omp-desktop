/**
 * 输入栏「运行中」耗时展示：必须到天 / 时。长任务（尤其是 detached 子智能体在跑、
 * 父回合早已 agent_end 的那段静默，实测可达十几分钟，也能跨小时）如果只有分秒，
 * 60 分钟会显示成「60分0秒」、3 小时显示成「180分0秒」，读数失真。
 *
 * 同时守护：任务面板 / 子智能体详情 / 终端详情三处耗时也走同一个长格式，
 * 不再各留一份只有分秒的实现。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { formatDurationLong } from '@/services/omp/turn-stats'

const t = (key: string, params?: Record<string, unknown>): string => {
  if (key === 'omp.hudLess1s') return '<1秒'
  if (key === 'omp.hudSec') return `${params?.n}秒`
  if (key === 'omp.hudMin') return `${params?.m}分${params?.s}秒`
  if (key === 'omp.durHour') return `${params?.n}时`
  if (key === 'omp.durDay') return `${params?.n}天`
  return key
}

describe('运行中耗时展示', () => {
  it('跨小时 / 跨天仍给全单位，不堆成三位数分钟', () => {
    expect(formatDurationLong(59_000, t)).toBe('59秒')
    expect(formatDurationLong(95_000, t)).toBe('1分35秒')
    expect(formatDurationLong(3_723_000, t)).toBe('1时2分3秒')
    expect(formatDurationLong(86_400_000 + 3_661_000, t)).toBe('1天1时1分1秒')
    // 纯整天不补「0分0秒」
    expect(formatDurationLong(2 * 86_400_000, t)).toBe('2天')
  })

  it('输入栏运行胶囊与三处详情面板都用长格式', () => {
    const bar = readFileSync(resolve(process.cwd(), 'src/views/workbench/components/ComposerBar.vue'), 'utf8')
    expect(bar).toContain('formatDurationLong(liveElapsedMs.value, t)')
    expect(bar).not.toContain('formatDurationLabel')

    for (const file of [
      'src/views/workbench/components/TaskHudPanel.vue',
      'src/views/workbench/components/AgentDetailPanel.vue',
      'src/views/workbench/components/TerminalRunPanel.vue',
    ]) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8')
      expect(source).toContain('formatDurationLong')
      expect(source).not.toContain('formatDurationLabel')
    }

    // 旧的短格式实现已删除（不再有两套耗时口径）
    const hud = readFileSync(resolve(process.cwd(), 'src/views/workbench/components/task-hud.ts'), 'utf8')
    expect(hud).not.toContain('export function formatDurationLabel')
  })
})

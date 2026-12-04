import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const source = readFileSync('src/views/workbench/components/ScheduleManagerDialog.vue', 'utf8')
const card = source.match(/<article[\s\S]*?class="sched-card"[\s\S]*?>/)?.[0] ?? ''

describe('定时任务卡片可访问性', () => {
  it('卡片本体不伪装成按钮，避免嵌套开关与操作按钮', () => {
    expect(card).not.toContain('role="button"')
    expect(card).not.toContain('tabindex="0"')
  })
})

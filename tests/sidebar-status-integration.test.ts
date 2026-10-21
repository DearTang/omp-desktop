import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(resolve(process.cwd(), 'src/layouts/components/SidebarSessionRow.vue'), 'utf8')

describe('侧栏状态点接入统一语义表', () => {
  it('运行结果使用 canonical helper 而不是页面私有状态色', () => {
    expect(source).toContain('taskRunStateSemantics')
    expect(source).toContain('statusCssStyle')
    // 语义类名仍由 canonical helper 给，动效类（v1.28.0）只是并列的第二项：
    // 断言整个数组绑定，别锁死成只有语义类名——那会让「给 running 加呼吸」也报红。
    expect(source).toContain('runSemantics.className')
    expect(source).toContain("'is-pulse': runState === 'running'")
    expect(source).toContain(':style="statusCssStyle(runSemantics)"')
    expect(source).toContain('background: var(--status-color)')
  })

  it('存活点和结果点不再消费 disabled 色或 10px 元数据字号', () => {
    expect(source).not.toContain('background: var(--text-disabled)')
    expect(source).not.toContain('font-size: 10px')
  })
})

/**
 * 命令 / 钩子 / 工具列表筛选：
 * 三者共用一份筛选语义（来源 + 关键字），这里覆盖分组与边界。
 */
import { describe, expect, it } from 'vitest'
import { filterResources } from '@/utils/resource-filter'
import type { ResourceEntry } from '@/api/omp/types'

function entry(partial: Partial<ResourceEntry>): ResourceEntry {
  return {
    name: 'demo',
    description: '',
    argumentHint: '',
    path: '/tmp/demo',
    kind: '',
    tool: '',
    source: 'user',
    extensionId: 'tool:demo',
    disabled: false,
    ...partial,
  }
}

const ENTRIES: ResourceEntry[] = [
  entry({
    name: 'review',
    description: '审查当前分支的改动',
    argumentHint: '<path>',
    source: 'user',
    extensionId: 'slash-command:review',
  }),
  entry({
    name: 'release-notes',
    description: 'Generate changelog entries',
    source: 'project',
    extensionId: 'slash-command:release-notes',
  }),
  entry({
    name: 'bash.sh',
    description: '',
    kind: 'pre',
    tool: 'bash',
    source: 'user',
    extensionId: 'hook:pre:bash:bash.sh',
  }),
  entry({
    name: 'screenshot',
    description: 'screenshot custom tool',
    kind: 'dir',
    source: 'project',
    extensionId: 'tool:screenshot',
  }),
]

describe('命令 / 钩子 / 工具筛选', () => {
  it('无关键字无来源时原样返回', () => {
    expect(filterResources(ENTRIES)).toHaveLength(ENTRIES.length)
    expect(filterResources(ENTRIES, { keyword: '   ', source: '' })).toHaveLength(ENTRIES.length)
  })

  it('按来源过滤', () => {
    expect(filterResources(ENTRIES, { source: 'project' }).map((item) => item.name)).toEqual([
      'release-notes',
      'screenshot',
    ])
    expect(filterResources(ENTRIES, { source: 'user' }).map((item) => item.name)).toEqual(['review', 'bash.sh'])
  })

  it('关键字匹配名称 / 描述 / 目标工具，大小写不敏感且忽略首尾空格', () => {
    expect(filterResources(ENTRIES, { keyword: 'REVIEW' }).map((item) => item.name)).toEqual(['review'])
    expect(filterResources(ENTRIES, { keyword: 'changelog' }).map((item) => item.name)).toEqual(['release-notes'])
    // 命中 hook 的目标工具字段
    expect(filterResources(ENTRIES, { keyword: ' bash ' }).map((item) => item.name)).toEqual(['bash.sh'])
    expect(filterResources(ENTRIES, { keyword: '审查' }).map((item) => item.name)).toEqual(['review'])
  })

  it('来源与关键字可叠加', () => {
    expect(filterResources(ENTRIES, { source: 'user', keyword: 'bash' }).map((item) => item.name)).toEqual(['bash.sh'])
    expect(filterResources(ENTRIES, { source: 'project', keyword: 'bash' })).toEqual([])
  })

  it('空清单与无命中返回空数组', () => {
    expect(filterResources([])).toEqual([])
    expect(filterResources(ENTRIES, { keyword: 'no-such-resource' })).toEqual([])
  })
})

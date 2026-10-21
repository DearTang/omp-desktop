import { describe, expect, it } from 'vitest'
import { mergeVisibleOrder, orderProviders, providerKey } from '@/views/settings/components/models-order'

const entries = (keys: string[]) => keys.map((key) => ({ key }))

describe('模型管理：供应商列表顺序', () => {
  it('providerKey 用来源前缀区分自定义与内置（同 id 不互撞）', () => {
    expect(providerKey('custom', 'openai')).toBe('custom:openai')
    expect(providerKey('omp', 'openai')).toBe('omp:openai')
  })

  it('按持久化顺序重排，未记录的条目追加到末尾且保持相对顺序', () => {
    const list = entries(['custom:a', 'omp:b', 'omp:c'])
    expect(orderProviders(list, ['omp:c', 'custom:a']).map((entry) => entry.key)).toEqual([
      'omp:c',
      'custom:a',
      'omp:b',
    ])
  })

  it('顺序表里已失效的键（供应商被删）直接跳过', () => {
    expect(orderProviders(entries(['omp:b']), ['custom:gone', 'omp:b']).map((entry) => entry.key)).toEqual(['omp:b'])
  })
})

describe('拖动重排：可见顺序合并回含隐藏项的全量顺序', () => {
  const visible = (entry: { key: string; hidden?: boolean }) => !entry.hidden

  it('隐藏项留在原位，可见项按新顺序填入', () => {
    const all = [
      { key: 'a' },
      { key: 'x', hidden: true },
      { key: 'b' },
      { key: 'y', hidden: true },
      { key: 'c' },
    ]
    // 可见项原顺序 a,b,c → 拖成 c,a,b
    expect(mergeVisibleOrder(all, ['c', 'a', 'b'], visible)).toEqual(['c', 'x', 'a', 'y', 'b'])
  })

  it('全部可见时等价于直接替换', () => {
    const all = entries(['a', 'b', 'c'])
    expect(mergeVisibleOrder(all, ['b', 'c', 'a'], visible)).toEqual(['b', 'c', 'a'])
  })

  it('可见顺序缺项时保留原键（防御：不以 undefined 覆盖）', () => {
    const all = entries(['a', 'b'])
    expect(mergeVisibleOrder(all, ['b'], visible)).toEqual(['b', 'b'])
  })
})

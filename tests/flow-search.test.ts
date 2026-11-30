import { describe, expect, it } from 'vitest'
import { flowMatchScore, normalizeFlowText } from '@/services/omp/flow-search'

describe('flow-search', () => {
  it('空查询不过滤', () => {
    expect(flowMatchScore('', ['批量部署'])).toBe(1)
    expect(flowMatchScore('   ', ['批量部署'])).toBe(1)
  })

  it('名称或描述里的词直接命中', () => {
    const score = flowMatchScore('部署', ['批量部署脚本', '把脚本分发到多台服务器'])
    expect(score).toBeGreaterThan(0)
  })

  it('记不住具体名字时，中文二元组仍能捞到候选', () => {
    // 用户记得「服务器自动化分发执行」，条目叫「批量部署」
    const score = flowMatchScore('服务器自动化分发执行', ['批量部署', '把脚本分发到多台服务器并执行'])
    expect(score).toBeGreaterThan(0)
  })

  it('完全无关的查询不返回结果', () => {
    expect(flowMatchScore('前端样式重构', ['批量部署', '把脚本分发到多台服务器并执行'])).toBe(0)
  })

  it('归一化折叠标点与大小写', () => {
    expect(normalizeFlowText('Deploy_Servers, 批量！')).toBe('deploy servers 批量')
  })
})

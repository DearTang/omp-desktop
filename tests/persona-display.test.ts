/**
 * 人格库卡片的展示派生（`services/omp/persona-display`）。
 *
 * 锁两类容易回归的规则：
 * - 一句话简介的三级回填（自带 → 市场缓存 → 手写正文首行），市场条目**不**拿英文正文凑数；
 * - 职称与名称相同时不重复展示（团队型专家的 profession 常等于团队名）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { createPinia } from 'pinia'
import PersonasPanel from '@/views/settings/components/PersonasPanel.vue'
import { createPersona, resetPersonasForTest } from '@/stores/modules/omp-personas'
import {
  firstMeaningfulLine,
  formatPersonaSize,
  personaAvatarLabel,
  personaAvatarTone,
  personaProfessionOf,
  personaSummaryOf,
} from '@/services/omp/persona-display'
import type { Persona } from '@/stores/modules/omp-personas'

setupMyUII18n(i18n)

function persona(overrides: Partial<Persona>): Persona {
  return {
    id: 'p-1',
    name: '文博凯',
    body: '你是内容创作专家。',
    source: 'manual',
    enabled: true,
    updatedAt: 0,
    ...overrides,
  }
}

describe('正文字数', () => {
  it('千位以下给原值，千位以上给一位小数的 k，十 k 以上取整', () => {
    expect(formatPersonaSize(0)).toBe('0')
    expect(formatPersonaSize(860)).toBe('860')
    expect(formatPersonaSize(999)).toBe('999')
    expect(formatPersonaSize(1000)).toBe('1k')
    expect(formatPersonaSize(4200)).toBe('4.2k')
    expect(formatPersonaSize(12400)).toBe('12k')
  })
})

describe('正文首行兜底', () => {
  it('剥掉标题 / 引用 / 列表 / 加粗标记，跳过空行', () => {
    expect(firstMeaningfulLine('\n\n## 角色定位\n你是资深数据工程师。')).toBe('角色定位')
    expect(firstMeaningfulLine('> 只写 SQL 与数据建模')).toBe('只写 SQL 与数据建模')
    expect(firstMeaningfulLine('1. **先看表结构**，再写 SQL')).toBe('先看表结构，再写 SQL')
    expect(firstMeaningfulLine('- 输出可复现的校验步骤')).toBe('输出可复现的校验步骤')
  })

  it('超长首行截断到 80 字并加省略号', () => {
    const line = firstMeaningfulLine('你'.repeat(120))
    expect(line).toHaveLength(81)
    expect(line.endsWith('…')).toBe(true)
  })

  it('全空正文返回空串', () => {
    expect(firstMeaningfulLine('\n\n   \n')).toBe('')
  })
})

describe('一句话简介回填', () => {
  it('条目自带简介优先于其它来源', () => {
    const item = persona({ summary: '手写简介', origin: { expertId: 'workbuddy:X', profession: '' } })
    const market = new Map([['workbuddy:X', '市场简介']])
    expect(personaSummaryOf(item, { market })).toBe('手写简介')
  })

  it('存量市场条目用缓存里的本地化简介回填', () => {
    const item = persona({ source: 'market', origin: { expertId: 'workbuddy:X', profession: '内容创作专家' } })
    const market = new Map([['workbuddy:X', '擅长创作引人入胜的多平台内容']])
    expect(personaSummaryOf(item, { market })).toBe('擅长创作引人入胜的多平台内容')
  })

  it('市场条目查不到缓存时留空，不拿英文正文首行凑数', () => {
    const item = persona({
      source: 'market',
      body: '# Marketing Content Creator Agent\n\n> You are Content Creator.',
      origin: { expertId: 'workbuddy:X', profession: '' },
    })
    expect(personaSummaryOf(item, { market: new Map() })).toBe('')
  })

  it('手写条目没有简介时回落正文首行', () => {
    const item = persona({ body: '只写 SQL 与数据建模，输出可复现的查询与校验步骤。' })
    expect(personaSummaryOf(item, { market: new Map() })).toBe('只写 SQL 与数据建模，输出可复现的查询与校验步骤。')
  })
})

describe('职称行', () => {
  it('职称与名称相同就不重复展示', () => {
    const item = persona({ name: '腾讯云技术支持', origin: { expertId: 'workbuddy:T', profession: '腾讯云技术支持', team: ['A'] } })
    expect(personaProfessionOf(item)).toBe('')
  })

  it('正常职称原样展示，手写条目没有职称', () => {
    expect(personaProfessionOf(persona({ origin: { expertId: 'workbuddy:X', profession: '内容创作专家' } }))).toBe('内容创作专家')
    expect(personaProfessionOf(persona({}))).toBe('')
  })
})

describe('头像', () => {
  it('同一条人格永远同一色，且落在八色调色板内', () => {
    const tone = personaAvatarTone('p-1730000000000-abcd')
    expect(personaAvatarTone('p-1730000000000-abcd')).toBe(tone)
    expect(['red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink']).toContain(tone)
  })

  it('中文取首字、英文取首字母大写、空名回落问号', () => {
    expect(personaAvatarLabel('文博凯')).toBe('文')
    expect(personaAvatarLabel('pixel')).toBe('P')
    expect(personaAvatarLabel('   ')).toBe('?')
  })
})

describe('卡片完整文案', () => {
  beforeEach(() => {
    resetPersonasForTest()
  })

  it('名称、职称与简介同时进入 title 和 aria-description，补上省略展示丢失的信息', async () => {
    createPersona('很长的人格名称'.repeat(8), '正文', { expertId: 'workbuddy:long', profession: '很长的专家职称'.repeat(8) }, '很长的卡片简介'.repeat(12))
    const wrapper = mount(PersonasPanel, {
      global: { plugins: [i18n, ElementPlus, createPinia()] },
    })
    await flushPromises()

    const button = wrapper.get('.card-open')
    expect(button.attributes('title')).toContain('很长的专家职称')
    expect(button.attributes('aria-description')).toContain('很长的卡片简介')
    expect(button.attributes('aria-label')).toContain('很长的人格名称')
    expect(button.attributes('aria-description')).toContain('很长的人格名称')
    wrapper.unmount()
  })
})

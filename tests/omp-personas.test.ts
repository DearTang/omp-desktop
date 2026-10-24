/**
 * 人格库：
 * - 条目 CRUD、启停、选中态的边界（停用/不存在/删除 → 取消选中）；
 * - 注入文本合成：无选中不注入、选中带头注入、正文压成单行（Windows 参数禁换行）；
 * - 市场宽解析：坏字段跳过、缺 promptFile 跳过、双语名回落。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  activePersona,
  composePersonaPrompt,
  createPersona,
  listPersonas,
  removePersona,
  resetPersonasForTest,
  selectPersona,
  setPersonaEnabled,
  updatePersona,
} from '@/stores/modules/omp-personas'
import { parsePersonaMarket, stripFrontmatter } from '@/services/omp/persona-market'

beforeEach(() => {
  resetPersonasForTest()
})

describe('人格条目', () => {
  it('名称与正文缺一不可', () => {
    expect(createPersona('', '正文')).toBeNull()
    expect(createPersona('名称', '   ')).toBeNull()
    expect(createPersona('名称', '正文')).not.toBeNull()
  })

  it('更新会 trim 并刷新 updatedAt，非法值拒绝', () => {
    const item = createPersona('旧名', '旧正文')!
    expect(updatePersona(item.id, { name: '新名' })).toBe(true)
    const updated = listPersonas()[0]
    expect(updated.name).toBe('新名')
    expect(updated.updatedAt).toBeGreaterThanOrEqual(item.updatedAt)
    // 清空名称/正文 = 拒绝（空人格注入进去等于没人格）
    expect(updatePersona(item.id, { name: '  ' })).toBe(false)
    expect(updatePersona(item.id, { body: '' })).toBe(false)
    // 不存在的 id
    expect(updatePersona('nope', { name: 'x' })).toBe(false)
  })

  it('删除条目会连带取消选中', () => {
    const item = createPersona('甲', '正文')!
    selectPersona(item.id)
    expect(activePersona()?.id).toBe(item.id)
    removePersona(item.id)
    expect(activePersona()).toBeNull()
  })
})

describe('选中态', () => {
  it('停用的条目不能成为当前人格，已选中的被停用后立即失效', () => {
    const item = createPersona('甲', '正文')!
    setPersonaEnabled(item.id, false)
    selectPersona(item.id)
    expect(activePersona()).toBeNull()

    selectPersona('')
    setPersonaEnabled(item.id, true)
    selectPersona(item.id)
    expect(activePersona()?.id).toBe(item.id)
    setPersonaEnabled(item.id, false)
    expect(activePersona()).toBeNull()
  })

  it('空串与不存在的 id 都是取消选中', () => {
    const item = createPersona('甲', '正文')!
    selectPersona(item.id)
    selectPersona('')
    expect(activePersona()).toBeNull()
    selectPersona('not-exist')
    expect(activePersona()).toBeNull()
  })
})

describe('注入文本合成', () => {
  it('无选中人格 → 空串（start 会省掉 --append-system-prompt）', () => {
    expect(composePersonaPrompt('zh')).toBe('')
  })

  it('选中后带头注入，且正文压成单行', () => {
    createPersona('数据工程师', '你是资深数据工程师。\n\n先看表结构，再写 SQL。\t\t注意不要写错库名。')
    selectPersona(listPersonas()[0].id)
    const text = composePersonaPrompt('zh')
    // 单行是硬约束：注入文本经 Windows cmd /C 转发，validate_arg 拒绝含换行的参数
    expect(text).not.toMatch(/[\r\n]/)
    expect(text.startsWith('以下是你在这个会话中的角色定义')).toBe(true)
    expect(text).toContain('你是资深数据工程师。 先看表结构，再写 SQL。 注意不要写错库名。')
  })

  it('覆盖头跟随会话输出语言', () => {
    createPersona('Analyst', 'Body')
    selectPersona(listPersonas()[0].id)
    expect(composePersonaPrompt('en').startsWith('The following is your role definition')).toBe(true)
    // 异常语言值回落中文
    expect(composePersonaPrompt(undefined).startsWith('以下是你在这个会话中的角色定义')).toBe(true)
  })
})

describe('市场清单宽解析', () => {
  const manifest = {
    categories: [
      { id: '02-Engineering', name: { zh: '技术工程', en: 'Engineering' } },
      { id: 'broken' },
      'not-an-object',
    ],
    experts: [
      {
        id: 'DataAnalyticsReporter',
        categoryId: '04-DataAI',
        displayName: { zh: '舒明析', en: 'Shu' },
        profession: { zh: '数据分析报告师', en: 'Data Analytics Reporter' },
        description: { zh: '把数据变成洞察', en: 'Insights' },
        tags: [{ zh: '数据分析' }, { en: 'KPI' }],
        promptFile: '/plugins/data-analytics-reporter/agents/data-analytics-reporter.md',
      },
      // 缺 promptFile：导入不了，必须被跳过
      { id: 'NoFile', displayName: { zh: '无正文' } },
      // 字段类型不对：整条跳过，不能抛错
      { id: 42 },
      null,
    ],
  }

  it('按语言取名，坏条目跳过', () => {
    const zh = parsePersonaMarket(manifest, 'zh')
    expect(zh.experts.map((item) => item.id)).toEqual(['DataAnalyticsReporter'])
    expect(zh.experts[0]).toMatchObject({
      name: '舒明析',
      profession: '数据分析报告师',
      categoryId: '04-DataAI',
      promptFile: '/plugins/data-analytics-reporter/agents/data-analytics-reporter.md',
    })
    expect(zh.experts[0].tags).toEqual(['数据分析', 'KPI'])
    // 缺 name 的分类保留（展示名回落 id），缺 id 的才丢
    expect(zh.categories.map((item) => item.id)).toEqual(['02-Engineering', 'broken'])

    const en = parsePersonaMarket(manifest, 'en')
    expect(en.experts[0].name).toBe('Shu')
    expect(en.categories[0].name).toBe('Engineering')
  })

  it('双语都缺时回落到 id / categoryId', () => {
    const parsed = parsePersonaMarket({ categories: [{ id: 'x' }], experts: [{ id: 'Solo', promptFile: '/a.md' }] }, 'zh')
    expect(parsed.experts[0].name).toBe('Solo')
    expect(parsed.categories[0].name).toBe('x')
  })

  it('整体形状坏了返回空集合而不是抛错', () => {
    expect(parsePersonaMarket(null, 'zh')).toEqual({ categories: [], experts: [] })
    expect(parsePersonaMarket('nope', 'zh')).toEqual({ categories: [], experts: [] })
    expect(parsePersonaMarket({ experts: 'x', categories: 3 }, 'zh')).toEqual({ categories: [], experts: [] })
  })
})

describe('专家正文 frontmatter 剥离', () => {
  it('剥掉开头的 frontmatter，正文原样保留', () => {
    const raw = '---\nname: data-analytics-reporter\ndescription: Expert data analyst\ncolor: teal\n---\n\n# Analytics Reporter\n\nYou are **Analytics Reporter**.'
    const body = stripFrontmatter(raw)
    expect(body.startsWith('# Analytics Reporter')).toBe(true)
    expect(body).not.toContain('color:')
    expect(body).toContain('You are **Analytics Reporter**.')
  })

  it('没有 frontmatter 的文件原样返回（含开头的分隔线不动）', () => {
    const raw = '# Title\n\n---\n\nmid text'
    expect(stripFrontmatter(raw)).toBe(raw)
  })

  it('未闭合的 frontmatter 不剥（宁可比剥不掉多留几行）', () => {
    const raw = '---\nname: x\nno closing fence'
    expect(stripFrontmatter(raw)).toBe(raw)
  })

  it('CRLF 与 BOM 都能处理', () => {
    const raw = '\uFEFF---\r\nname: x\r\n---\r\n\r\n# Body'
    expect(stripFrontmatter(raw)).toBe('# Body')
  })
})

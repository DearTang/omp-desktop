/**
 * 提示词管理 store：
 * - 内置提示词可编辑（文案覆盖）与启停；
 * - 业务类型可增删，**名称与编码分离**（改名只动名称，编码保持稳定）；
 * - 会话内展示顺序按 sessionOrder 排序；
 * - 排序面板候选 = 该作用域在输入区的完整集合（含全局部分，不过滤停用/空白）；
 * - 新建任务界面与会话输入区同一套解析（项目级 + 全局 + 当前业务类型）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { parsePromptSequence } from '@/utils/prompt-sequence'
import {
  DEFAULT_BUSINESS_TYPES,
  orderedBuiltinsOf,
  projectScopeOf,
  resolvedPrompts,
  sortCandidatesOf,
  useOmpPromptsStore,
} from '@/stores/modules/omp-prompts'

describe('提示词管理 store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
  })

  it('内置提示词默认存在且可按作用域取用（全局含通用助手与真机测试）', () => {
    const store = useOmpPromptsStore()
    expect(store.businessTypes).toEqual(DEFAULT_BUSINESS_TYPES)
    expect(orderedBuiltinsOf(store.$state, 'global').map((item) => item.key)).toEqual(['common-assist', 'manual-qa-test'])
    expect(orderedBuiltinsOf(store.$state, 'dev').length).toBeGreaterThan(0)
    // 自建类型没有内置条目
    expect(orderedBuiltinsOf(store.$state, 'custom-type')).toEqual([])
  })

  it('真机测试提示词默认自动发送且可编辑与停用', () => {
    const store = useOmpPromptsStore()
    const item = orderedBuiltinsOf(store.$state, 'global').find((entry) => entry.key === 'manual-qa-test')
    expect(item?.label).toBe('真机测试')
    expect(parsePromptSequence(item?.prompt ?? '').autoSend).toBe(true)
    expect(resolvedPrompts(store.$state, 'dev').some((entry) => entry.id === 'manual-qa-test')).toBe(true)
    store.updateBuiltin('manual-qa-test', { label: '设备验收' })
    store.toggleBuiltin('manual-qa-test', false)
    expect(orderedBuiltinsOf(store.$state, 'global').find((entry) => entry.key === 'manual-qa-test')?.label).toBe('设备验收')
    expect(resolvedPrompts(store.$state, 'dev').some((entry) => entry.id === 'manual-qa-test')).toBe(false)
  })

  it('带文件门槛的内置项：门槛未满足时不出现在输入区，设置页仍可维护', () => {
    const store = useOmpPromptsStore()
    const satisfied = new Set(['manual-qa-test'])
    const empty = new Set<string>()

    expect(resolvedPrompts(store.$state, 'dev', '/repo/a', satisfied).some((item) => item.id === 'manual-qa-test')).toBe(true)
    expect(resolvedPrompts(store.$state, 'dev', '/repo/a', empty).some((item) => item.id === 'manual-qa-test')).toBe(false)
    // 没有门槛的条目不受影响
    expect(resolvedPrompts(store.$state, 'dev', '/repo/a', empty).some((item) => item.id === 'common-assist')).toBe(true)
    // 不传集合 = 不过滤（设置页 / 排序面板要能看到并编辑它）
    expect(orderedBuiltinsOf(store.$state, 'global').map((item) => item.key)).toEqual(['common-assist', 'manual-qa-test'])
    expect(sortCandidatesOf(store.$state, 'global', undefined, empty).map((item) => item.id)).toEqual(['common-assist'])
  })

  it('内置提示词可编辑与启停：覆盖文案生效、停用后不再出现在解析结果里', () => {
    const store = useOmpPromptsStore()
    store.updateBuiltin('common-assist', { label: '我的助手', prompt: '请先读项目说明' })
    const edited = orderedBuiltinsOf(store.$state, 'global')[0]
    expect(edited.label).toBe('我的助手')
    expect(edited.prompt).toBe('请先读项目说明')

    // 清空文案 = 回到内置默认（不会留下空白名称）
    store.updateBuiltin('common-assist', { label: '   ' })
    expect(orderedBuiltinsOf(store.$state, 'global')[0].label).toBe('通用助手')
    // 已改的其它字段不受影响
    expect(orderedBuiltinsOf(store.$state, 'global')[0].prompt).toBe('请先读项目说明')

    expect(resolvedPrompts(store.$state, 'dev').some((item) => item.id === 'common-assist')).toBe(true)
    store.toggleBuiltin('common-assist', false)
    expect(resolvedPrompts(store.$state, 'dev').some((item) => item.id === 'common-assist')).toBe(false)
  })

  it('业务类型增删：编码自动生成且不可改，改的是显示名；删除连带清理', () => {
    const store = useOmpPromptsStore()
    expect(store.addBusinessType('')).toBe('empty')
    expect(store.addBusinessType('运维巡检')).toBeNull()
    const code = store.businessTypes[store.businessTypes.length - 1]
    expect(code).toBe('type-1')
    expect(store.businessTypeNames[code]).toBe('运维巡检')

    store.addEntry(code, { icon: 'ChatLineRound', label: '巡检', prompt: '巡检清单' })
    const entryId = store.byType[code][0].id
    store.setSessionOrder([entryId, 'common-assist'])

    // 改名称：只写显示名覆盖，编码与自定义条目归属都不动
    store.setBusinessTypeName(code, 'SRE')
    expect(store.businessTypes).toContain(code)
    expect(store.businessTypes).not.toContain('SRE')
    expect(store.businessTypeNames[code]).toBe('SRE')
    expect(store.byType[code]?.[0]?.label).toBe('巡检')
    // 清空名称 = 回退默认（此时回退到编码本身）
    store.setBusinessTypeName(code, '  ')
    expect(store.businessTypeNames[code]).toBeUndefined()

    store.removeBusinessType(code)
    expect(store.businessTypes).not.toContain(code)
    expect(store.byType[code]).toBeUndefined()
    expect(store.businessTypeNames[code]).toBeUndefined()
    expect(store.sessionOrder).toEqual(['common-assist'])
  })

  it('排序面板候选：该作用域在输入区的完整集合（含全局自定义，且不过滤停用/空白）', () => {
    const store = useOmpPromptsStore()
    store.addEntry('global', { icon: 'ChatLineRound', label: '继续', prompt: '接着说' })
    store.addEntry('dev', { icon: 'ChatLineRound', label: '开发话术', prompt: 'd' })
    const globalId = store.global[0].id
    // 全局条目停用 + 一个还没填正文的空条目：解析结果里看不到，但排序面板要能排
    store.updateEntry('global', globalId, { enabled: false })
    store.addEntry('global', { icon: 'ChatLineRound', label: '', prompt: '' })
    const emptyId = store.global[1].id

    const shown = resolvedPrompts(store.$state, 'dev').map((item) => item.id)
    expect(shown).not.toContain(globalId)
    expect(shown).not.toContain(emptyId)

    const candidates = sortCandidatesOf(store.$state, 'dev').map((item) => item.id)
    expect(candidates).toContain(globalId)
    expect(candidates).toContain(emptyId)
    // 类型自定义 + 全局内置也在其中，且默认顺序里全局部分排在类型内置之前
    expect(candidates).toContain('common-assist')
    expect(candidates.indexOf('common-assist')).toBeLessThan(candidates.indexOf(emptyId))

    // 全局作用域只排全局那部分（默认顺序：全局内置 → 全局自定义）
    const globalCandidates = sortCandidatesOf(store.$state, 'global').map((item) => item.id)
    expect(globalCandidates).toEqual(['common-assist', 'manual-qa-test', globalId, emptyId])
  })

  it('会话内展示顺序按 sessionOrder：未登记条目保持原相对顺序排在后面', () => {
    const store = useOmpPromptsStore()
    store.addEntry('global', { icon: 'ChatLineRound', label: 'G1', prompt: 'g1' })
    store.addEntry('dev', { icon: 'ChatLineRound', label: 'D1', prompt: 'd1' })
    const globalId = store.global[0].id
    store.setSessionOrder([globalId])

    const list = resolvedPrompts(store.$state, 'dev')
    // 全局自定义被提到最前（已登记），其余保持默认顺序
    expect(list[0].id).toBe(globalId)
    expect(list[0].label).toBe('G1')
    expect(list[list.length - 1].label).toBe('D1')
  })

  it('新建任务界面按当前项目业务类型解析（与会话输入区同一套条目）', () => {
    const store = useOmpPromptsStore()
    store.addEntry('global', { icon: 'ChatLineRound', label: '全局话术', prompt: 'g' })
    store.addEntry('dev', { icon: 'ChatLineRound', label: '开发话术', prompt: 'd' })

    // 欢迎页走 resolvedPrompts(项目业务类型, cwd)——开发项目能看到开发类型的内置与自定义
    const list = resolvedPrompts(store.$state, 'dev')
    expect(list.map((item) => item.label)).toContain('通用助手')
    expect(list.map((item) => item.label)).toContain('全局话术')
    expect(list.map((item) => item.label)).toContain('开发话术')
    expect(list.map((item) => item.label)).toContain('代码审查')
    // 全局部分仍占多数档位（scope 语义未变）
    expect(list.some((item) => item.scope === 'global')).toBe(true)
    expect(list.some((item) => item.scope === 'dev')).toBe(true)
  })

  it('自定义提示词启停生效（停用后不进入解析结果）', () => {
    const store = useOmpPromptsStore()
    store.addEntry('global', { icon: 'ChatLineRound', label: 'X', prompt: 'x' })
    const id = store.global[0].id
    expect(resolvedPrompts(store.$state, 'dev').some((item) => item.id === id)).toBe(true)
    store.updateEntry('global', id, { enabled: false })
    expect(resolvedPrompts(store.$state, 'dev').some((item) => item.id === id)).toBe(false)
  })
})

describe('项目级提示词', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
  })

  it('项目级提示词只在该项目的解析结果里出现', () => {
    const store = useOmpPromptsStore()
    const scope = projectScopeOf('/repo/a')
    store.addEntry(scope, { icon: 'ChatLineRound', label: 'A 的话术', prompt: 'a' })
    const id = store.byProject[scope][0].id

    // 该项目（会话态 + 新建任务态同一套解析）看得到
    expect(resolvedPrompts(store.$state, 'dev', '/repo/a').some((item) => item.id === id)).toBe(true)
    // 别的项目与不传 cwd 时看不到
    expect(resolvedPrompts(store.$state, 'dev', '/repo/b').some((item) => item.id === id)).toBe(false)
    expect(resolvedPrompts(store.$state, 'dev').some((item) => item.id === id)).toBe(false)
  })

  it('项目级提示词默认排在该项目输入区的最前', () => {
    const store = useOmpPromptsStore()
    store.addEntry('global', { icon: 'ChatLineRound', label: '继续', prompt: '接着说' })
    const scope = projectScopeOf('/repo/a')
    store.addEntry(scope, { icon: 'ChatLineRound', label: 'A 的话术', prompt: 'a' })
    const projectId = store.byProject[scope][0].id

    // 默认顺序（未拖过 sessionOrder）：项目自定义在最前，其后才是全局内置 / 自定义
    const list = resolvedPrompts(store.$state, 'dev', '/repo/a')
    expect(list[0].id).toBe(projectId)
    // 别的项目看不到它，顺序回到全局内置打头
    expect(resolvedPrompts(store.$state, 'dev', '/repo/b')[0].id).toBe('common-assist')
  })

  it('项目作用域的排序候选 = 该项目项目级条目 + 全局部分', () => {
    const store = useOmpPromptsStore()
    store.addEntry('global', { icon: 'ChatLineRound', label: '继续', prompt: '接着说' })
    const scope = projectScopeOf('/repo/a')
    store.addEntry(scope, { icon: 'ChatLineRound', label: 'A 的话术', prompt: 'a' })
    const globalId = store.global[0].id
    const projectId = store.byProject[scope][0].id

    // 候选集顺序与输入区默认顺序一致：项目级 → 全局内置 → 全局自定义
    const candidates = sortCandidatesOf(store.$state, scope, '/repo/a').map((item) => item.id)
    expect(candidates).toEqual([projectId, 'common-assist', 'manual-qa-test', globalId])
    // 换项目的候选集不含对方的项目级条目
    expect(sortCandidatesOf(store.$state, projectScopeOf('/repo/b'), '/repo/b').map((item) => item.id)).not.toContain(projectId)
  })

  it('删除项目级条目：entry 与排序登记一并清理', () => {
    const store = useOmpPromptsStore()
    const scope = projectScopeOf('/repo/a')
    store.addEntry(scope, { icon: 'ChatLineRound', label: 'A 的话术', prompt: 'a' })
    const id = store.byProject[scope][0].id
    store.setSessionOrder([id, 'common-assist'])

    store.removeEntry(scope, id)
    expect(store.byProject[scope]).toEqual([])
    expect(store.sessionOrder).toEqual(['common-assist'])
    expect(resolvedPrompts(store.$state, 'dev', '/repo/a').some((item) => item.id === id)).toBe(false)
  })

  it('项目级条目与业务类型条目互不串台（同 id 空间、不同归属）', () => {
    const store = useOmpPromptsStore()
    store.addEntry('dev', { icon: 'ChatLineRound', label: '类型话术', prompt: 't' })
    store.addEntry(projectScopeOf('/repo/a'), { icon: 'ChatLineRound', label: '项目话术', prompt: 'p' })
    const typeId = store.byType.dev[0].id
    const projectId = store.byProject[projectScopeOf('/repo/a')][0].id
    expect(typeId).not.toBe(projectId)

    // 项目条目不会漏进别的项目，类型条目对所有项目可见
    const list = resolvedPrompts(store.$state, 'dev', '/repo/b').map((item) => item.id)
    expect(list).toContain(typeId)
    expect(list).not.toContain(projectId)
  })
})

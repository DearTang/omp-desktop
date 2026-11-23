/**
 * ask 请求的 kind 归一化回归。
 *
 * 现场线索（2026-11-19）：用户在 v1.88.1 仍看到 Other 选项按钮 + 无自定义回答卡
 * + footer 仅取消按钮——这是 select 分支的形态（圆点选项、无编号），不是 ask
 * 分支（编号 + 自定义回答卡 + 取消/继续双按钮）。源码过滤与模板均正确、
 * dist 产物含过滤逻辑，唯一解释是帧以 method:'select'（或 kind:'select'）
 * 携带 questions 到达，走了 select 分支用顶层 options 渲染。
 *
 * 修复：parseUiRequest 对带 questions 的帧强制 kind='ask'——questions 数组
 * 是 ask 语义的唯一载体（协议注释："hosts always offer free text besides
 * options"），select 请求（审批 allow/deny 等）从不带 questions。
 */
import { describe, expect, it } from 'vitest'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'

describe('ui_request 的 kind 归一化', () => {
  it('method:select + questions 的帧按 ask 处理（防御 harness 层形态转换）', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      id: 'ui-hybrid-1',
      method: 'select',
      title: 'OMP',
      options: [{ label: '选项A' }, { label: 'Other (type your own)' }],
      questions: [
        {
          id: 'q1',
          question: '选哪个？',
          multi: false,
          recommended: 0,
          options: [{ label: '选项A' }, { label: 'Other (type your own)' }],
        },
      ],
    } as never)

    const request = state.uiRequests[0]
    expect(request?.kind, '带 questions 的帧必须归一为 ask').toBe('ask')
    expect(request?.questions?.[0]?.options.map((option) => option.label)).toEqual(['选项A', 'Other (type your own)'])
  })

  it('kind:select + questions 同样归一（kind 键优先于 method）', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      id: 'ui-hybrid-2',
      kind: 'select',
      method: 'select',
      questions: [{ id: 'q1', question: '？', multi: false, options: [{ label: 'x' }] }],
    } as never)

    expect(state.uiRequests[0]?.kind).toBe('ask')
  })

  it('纯 select（无 questions）不受影响：审批请求仍走 select 分支', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      id: 'ui-pure-select',
      method: 'select',
      title: '工具审批',
      options: [{ label: 'allow' }, { label: 'deny' }],
    } as never)

    expect(state.uiRequests[0]?.kind, '无 questions 的 select 保持原样').toBe('select')
  })

  it('method:ask 原生形态不受影响（既有关系的防回退）', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      id: 'ui-native-ask',
      method: 'ask',
      questions: [{ id: 'q1', question: '？', multi: false, options: [{ label: 'a' }] }],
    } as never)

    expect(state.uiRequests[0]?.kind).toBe('ask')
  })

  it('method:form 归一为 form（omp 19.1.0 起 ask 工具只发 HTML 表单）', () => {
    const state = createTranscriptState()
    // 19.1.0 的 Breaking Change：ask 工具不再发 questions[]，改发单个
    // { method:'form', html }。不认 form 的宿主会把提问降级成「仅关闭」
    // 弹窗并回 cancelled——ask 工具直接以 isError 收场。
    applyFrame(state, {
      type: 'extension_ui_request',
      id: 'ui-form-1',
      method: 'form',
      html: '<form><fieldset><legend>选哪个</legend>'
        + '<label><input type="radio" name="db" value="pg" checked> PG</label></fieldset></form>',
    } as never)

    expect(state.uiRequests[0]?.kind).toBe('form')
    expect(state.uiRequests[0]?.form?.sections).toHaveLength(1)
    // form 不携带 options/questions：那些字段必须留空，避免别的分支误判
    expect(state.uiRequests[0]?.options).toEqual([])
    expect(state.uiRequests[0]?.questions).toBeUndefined()
  })
})

/**
 * 对话模式指令：只随「签名（档位+智能开关）变化后的首条消息」整组下发一次 + 展示层剥离前缀。
 * 覆盖纯函数判定（pendingModeDirectiveKeys / stripModeDirective）与
 * buildMessage 经会话记账的一次性行为（智能附录带档位名、切档整组重发、切空补恢复指令）。
 */
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { directiveMarkerOf, MODE_DIRECTIVE_MARKERS as markers, pendingModeDirectiveKeys, stripModeDirective, type OmpChatMode } from '@/config/ompPrompts'
import { useComposerExtras } from '@/views/workbench/components/composer-extras'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import zh from '@/languages/modules/zh'
import en from '@/languages/modules/en'

setupMyUII18n(i18n)

/** 挂载一个调用 useComposerExtras 的替身组件（composable 需要组件 setup 上下文） */
const Harness = defineComponent({
  setup(_, { expose }) {
    expose({ extras: useComposerExtras(), settings: useOmpSettingsStore() })
    return () => h('div')
  },
})

function mountExtras() {
  const wrapper = mount(Harness, { global: { plugins: [i18n, ElementPlus, createPinia()] } })
  return wrapper.vm as unknown as {
    extras: ReturnType<typeof useComposerExtras>
    settings: ReturnType<typeof useOmpSettingsStore>
  }
}

/** 与 OmpSession 的指令记账字段同构的最小会话替身 */
function makeSession(chatMode: OmpChatMode | null) {
  return { chatMode, modeSignature: null as string | null, modeDirectiveSent: false }
}

describe('pendingModeDirectiveKeys（指令下发判定）', () => {
  it('特殊档位 + 智能开启：档位指令与智能附录各一条，签名不变不重发', () => {
    const first = pendingModeDirectiveKeys('confirm', true, null)
    expect(first.keys).toEqual(['omp.modeConfirmDirective', 'omp.smartPlanDirective'])
    expect(first.sent).toBe(true)

    const again = pendingModeDirectiveKeys('confirm', true, { signature: first.signature, sent: true })
    expect(again.keys).toEqual([])
  })

  it('计划模式不叠加智能附录（本来就强制先出计划）', () => {
    expect(pendingModeDirectiveKeys('plan', true, null).keys).toEqual(['omp.modePlanDirective'])
  })

  it('自动编辑 + 智能开启：只发智能附录；智能关闭：无指令', () => {
    expect(pendingModeDirectiveKeys('edit', true, null).keys).toEqual(['omp.smartPlanDirective'])
    const off = pendingModeDirectiveKeys('edit', false, null)
    expect(off.keys).toEqual([])
    expect(off.sent).toBe(false)
  })

  it('切回无指令状态（edit + 智能关）且上下文留有旧指令：补恢复指令', () => {
    const restored = pendingModeDirectiveKeys('edit', false, { signature: 'plan|false', sent: true })
    expect(restored.keys).toEqual(['omp.modeEditDirective'])
    // 上下文本就没有指令时（例如一直是 edit + 关）：什么都不发
    const clean = pendingModeDirectiveKeys('edit', false, { signature: 'edit|false', sent: false })
    expect(clean.keys).toEqual([])
  })

  it('智能开关或档位切换：签名变化整组重发（附录引用新档位名）', () => {
    const toggleOff = pendingModeDirectiveKeys('edit', false, { signature: 'edit|true', sent: true })
    expect(toggleOff.keys).toEqual(['omp.modeEditDirective'])

    const switchMode = pendingModeDirectiveKeys('full', true, { signature: 'edit|true', sent: true })
    expect(switchMode.keys).toEqual(['omp.modeFullDirective', 'omp.smartPlanDirective'])
  })
})

describe('stripModeDirective（气泡展示剥离）', () => {
  const zhDirective =
    '【计划模式】以下为对话模式设定，静默生效：无需回应或确认此设定本身，直接按它处理我后续的所有消息——请先分析任务并给出详细的实施计划。'
  const smartAddendum =
    '【智能计划】以下对话设定静默生效，无需回应此设定本身：先判断我这次任务的复杂度——简单任务直接执行；复杂任务先输出实施计划。'

  it('剥离中/英指令前缀，只留正文', () => {
    expect(stripModeDirective(`${zhDirective}\n\n你好`)).toBe('你好')
    expect(stripModeDirective('[Full access] Complete it.\n\nhello world')).toBe('hello world')
  })

  it('档位指令与智能附录同时存在：连环剥离两段', () => {
    expect(stripModeDirective(`${zhDirective}\n\n${smartAddendum}\n\n你好`)).toBe('你好')
    expect(stripModeDirective('[Smart plan] Judge complexity first.\n\n[Plan mode] Always plan.\n\nhi')).toBe('hi')
  })

  it('无指令标记或正文为空：原样返回', () => {
    expect(stripModeDirective('你好')).toBe('你好')
    expect(stripModeDirective('【自定义】开头但不是指令前缀')).toBe('【自定义】开头但不是指令前缀')
    // 只有指令没有正文：不渲染空气泡，回退原文
    expect(stripModeDirective(zhDirective)).toBe(zhDirective)
  })

  it('多段指令但尾部无正文：整体放弃，绝不半剥', () => {
    // 半剥会返回「【智能计划】d2」——把没剥掉的指令段当正文渲染给用户。
    // 修复语义是整条回退原文，所以断言「等于原文」且「不等于半剥结果」。
    const input = '【计划模式】d1\n\n【智能计划】d2'
    expect(stripModeDirective(input)).toBe(input)
    expect(stripModeDirective(input)).not.toBe('【智能计划】d2')
  })
})

describe('MODE_DIRECTIVE_MARKERS 从 i18n 词条派生', () => {
  const directiveKeys = ['modePlanDirective', 'modeConfirmDirective', 'modeFullDirective', 'modeEditDirective', 'smartPlanDirective'] as const

  it('每条指令词条都能被自己的派生标记剥离（改词条不会让剥离失效）', () => {
    for (const locale of ['zh', 'en'] as const) {
      const module = locale === 'zh' ? zh : en
      for (const key of directiveKeys) {
        const value = String(module.omp[key])
        // 词条自身不能含空行：剥离靠「指令 + 空行 + 正文」定位，含空行会提前截断
        expect(value, `${locale}.omp.${key} 不应含空行`).not.toContain('\n\n')
        // 用真实拼接形态验证：词条 + 空行 + 正文 → 应剥成纯正文
        expect(
          stripModeDirective(`${value}\n\n正文`),
          `${locale}.omp.${key} 未能被派生标记剥离`,
        ).toBe('正文')
      }
    }
  })

  it('标记集合就是词条里的形态，且无重复', () => {
    expect(markers).toContain('【计划模式】')
    expect(markers).toContain('[Plan mode]')
    // 派生去重：5 个档位 × 2 语言 = 10 条词条，标记应恰为 10 个（中英各 5，互不重合）
    expect(new Set(markers).size).toBe(markers.length)
    expect(markers.length).toBe(directiveKeys.length * 2)
  })

  it('非标记形态的词条回退为整条词条（剥离语义仍成立）', () => {
    // 万一某语言忘了写【】/[]，派生会退化成整条词条——此时剥离仍能切掉指令本体，
    // 只是「识别」依赖词条完全一致，这条用例把该退化行为固定下来
    expect(directiveMarkerOf('普通文本没有标记')).toBe('普通文本没有标记')
    expect(directiveMarkerOf('【标记】后续正文')).toBe('【标记】')
    expect(directiveMarkerOf('[Marker] rest')).toBe('[Marker]')
  })
})

// 2026-10-22 事故回归：模型出完「## 实施计划」后收到 omp 的 system-reminder
// （todo 未完成），把它读成「系统要求继续」，引用「完全访问 = 自主完成」替用户拍板
// 按方案 A 执行了。修复在词条里把闸门写成显式优先：任何模式下都不覆盖，且系统
// 注入不算确认。
describe('智能计划闸门：优先级与确认来源写死在词条里', () => {
  for (const locale of ['zh', 'en'] as const) {
    const module = locale === 'zh' ? zh : en
    const smart = String(module.omp.smartPlanDirective)
    const full = String(module.omp.modeFullDirective)

    it(`${locale}：智能附录声明自己压过其他模式设定（含完全访问）`, () => {
      expect(smart).toContain(locale === 'zh' ? '优先级高于' : 'outranks')
      expect(smart.toLowerCase()).toContain(locale === 'zh' ? '完全访问' : 'full access')
    })

    it(`${locale}：智能附录声明系统提醒 / todo 提示不算确认`, () => {
      expect(smart).toContain(locale === 'zh' ? '系统提醒' : 'system reminders')
      expect(smart).toContain(locale === 'zh' ? 'todo' : 'incomplete-todo')
    })

    it(`${locale}：完全访问词条自认不覆盖确认闸门`, () => {
      expect(full).toContain(locale === 'zh' ? '不覆盖' : 'does not override')
    })

    it(`${locale}：两条词条仍为单行（剥离依赖无空行）`, () => {
      expect(smart).not.toContain('\n\n')
      expect(full).not.toContain('\n\n')
    })
  }
})

describe('buildMessage（会话记账的一次性行为）', () => {
  it('档位 + 智能：仅首条消息整组携带指令，记账发送成功后提交，后续消息是纯正文（会话模式与全局默认解耦）', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'edit'
    vm.settings.smartPlanEnabled = true
    const session = makeSession('plan')

    const first = vm.extras.buildMessage('你好', session)
    expect(first).toContain('【计划模式】')
    expect(first).toContain('静默生效')
    // 计划模式不叠加智能附录
    expect(first).not.toContain('【智能计划】')
    expect(first.endsWith('你好')).toBe(true)
    // 记账在拼装阶段不落会话：由调用方在发送成功后执行 commit
    expect(session.modeDirectiveSent).toBe(false)
    const commit = vm.extras.takeModeDirectiveCommit()
    expect(commit).toBeTypeOf('function')
    commit!()

    expect(session.modeDirectiveSent).toBe(true)
    expect(vm.extras.buildMessage('第二条', session)).toBe('第二条')
    expect(vm.extras.buildMessage('第三条', session)).toBe('第三条')
  })

  it('自动编辑 + 智能开启：附录带当前档位名，且只发一次', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'edit'
    vm.settings.smartPlanEnabled = true
    const session = makeSession('edit')

    const first = vm.extras.buildMessage('帮我加个功能', session)
    expect(first).toContain('【智能计划】')
    expect(first).toContain('「自动编辑」')
    expect(first.endsWith('帮我加个功能')).toBe(true)
    vm.extras.takeModeDirectiveCommit()?.()
    expect(vm.extras.buildMessage('继续', session)).toBe('继续')
  })

  it('发送失败不提交记账：重发时按旧签名重拼指令（失败路径不丢模式）', () => {
    const vm = mountExtras()
    vm.settings.smartPlanEnabled = false
    const session = makeSession('plan')

    // 第一次拼装后「发送失败」：commit 被丢弃、未执行
    vm.extras.buildMessage('你好', session)
    expect(vm.extras.takeModeDirectiveCommit()).toBeTypeOf('function') // 拿到但故意不执行

    expect(session.modeSignature).toBeNull()
    const retry = vm.extras.buildMessage('你好（重发）', session)
    // 记账未提交 → 签名仍视为未下发，重发消息重新携带指令
    expect(retry).toContain('【计划模式】')
    expect(retry.endsWith('你好（重发）')).toBe(true)
  })

  it('默认自动编辑 + 智能关闭：新会话首条消息就是纯正文', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'edit'
    vm.settings.smartPlanEnabled = false
    expect(vm.extras.buildMessage('你好', makeSession('edit'))).toBe('你好')
  })

  it('会话未初始化模式（chatMode=null）时回落全局默认', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'full'
    vm.settings.smartPlanEnabled = false
    const first = vm.extras.buildMessage('你好', makeSession(null))
    expect(first).toContain('【完全访问】')
    expect(first.endsWith('你好')).toBe(true)
  })

  it('斜杠命令原样下发（不拼指令、不动记账），下一条正文仍补指令', () => {
    const vm = mountExtras()
    vm.settings.smartPlanEnabled = false
    const session = makeSession('plan')

    expect(vm.extras.buildMessage('/model', session)).toBe('/model')
    expect(session.modeSignature).toBeNull()

    const first = vm.extras.buildMessage('你好', session)
    expect(first).toContain('【计划模式】')
    expect(first.endsWith('你好')).toBe(true)
  })
})

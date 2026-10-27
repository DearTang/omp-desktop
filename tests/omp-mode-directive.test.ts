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
import { autoAskAnswers, directiveMarkerOf, isPlanApprovalText, MODE_DIRECTIVE_MARKERS as markers, pendingModeDirectiveKeys, shouldAutoAnswerAsk, stripModeDirective, type OmpChatMode } from '@/config/ompPrompts'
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

    // 设计疑点节：计划必须单列一节，模型才有固定的落点写「哪里和既有原则冲突」，
    // 否则质疑只存在于模型脑内，用户看不到、也无法逐条驳回
    it(`${locale}：智能计划要求计划里单列设计疑点一节`, () => {
      expect(smart).toContain(locale === 'zh' ? '设计疑点与待确认项' : 'Design doubts and open questions')
      expect(smart).toContain(locale === 'zh' ? '没有疑点则写「无」' : 'write "none"')
    })

    // 2026-10-23 用户反馈：完全访问下仍弹窗问设计问题。根因是「必须调用 ask」
    // 写成了无条件硬约束，没有阶段概念。修复把「设计阶段可问 / 执行阶段禁止」
    // 写进词条——两个阶段词条都要有，否则自动编辑档（不下发档位指令、
    // 只吃智能附录）会缺边界。
    it(`${locale}：智能计划词条把提问限在设计阶段，执行阶段禁止调用 ask`, () => {
      expect(smart).toContain(locale === 'zh' ? '设计阶段' : 'design phase')
      expect(smart).toContain(locale === 'zh' ? '执行阶段' : 'execution phase')
      expect(smart).toContain(locale === 'zh' ? '禁止调用 ask' : 'do not call the ask tool')
    })

    it(`${locale}：完全访问词条全档禁止调用 ask，设计疑点自行拍板`, () => {
      expect(full).toContain(locale === 'zh' ? '全程禁止调用 ask' : 'Do not call the ask tool at any point')
      expect(full).toContain(locale === 'zh' ? '自行拍板' : 'settle design-phase doubts yourself')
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

  // 2026-10-23：计划批准后恢复原档位时，模型上下文里留着的仍是 plan 档指令，
  // 「执行阶段不再提问」的边界不会生效。forceModeDirective 让新档位指令当场重发。
  it('forceModeDirective：签名未变也强制重发当前档位指令（计划批准后恢复原档位用）', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'full'
    vm.settings.smartPlanEnabled = true
    const session = makeSession('full')

    // 首条下发一次，提交记账
    expect(vm.extras.buildMessage('做这个功能', session)).toContain('【完全访问】')
    vm.extras.takeModeDirectiveCommit()?.()

    // 签名一致时常规路径不再带指令
    expect(vm.extras.buildMessage('继续', session)).toBe('继续')

    // 强制路径无视签名，把当前档位指令重发
    const forced = vm.extras.buildMessage('按计划执行', session, { forceModeDirective: true })
    expect(forced).toContain('【完全访问】')
    expect(forced.endsWith('按计划执行')).toBe(true)
  })

  it('forceModeDirective 不受会话签名记账影响：强制发一次后常规路径仍按签名判定', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'full'
    vm.settings.smartPlanEnabled = false
    const session = makeSession('full')

    const forced = vm.extras.buildMessage('按计划执行', session, { forceModeDirective: true })
    expect(forced).toContain('【完全访问】')
    // 强制路径不写签名：常规路径仍会因「签名未提交」重发，说明两者互不干扰
    expect(session.modeSignature).toBeNull()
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

  // 2026-10-23：打字批准计划时 session.chatMode 已被宿主恢复成执行档，
  // 但消息仍要走 buildMessage——planApproval 保证不把 plan 档指令
  // （「在此之前不要创建、修改或删除任何文件」）拼进执行意图里。
  it('planApproval：不拼 plan 档指令，改拼当前（已恢复）档位的指令', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'full'
    vm.settings.smartPlanEnabled = true
    const session = makeSession('full')

    const text = vm.extras.buildMessage('按计划执行', session, { planApproval: true })
    expect(text).toContain('【完全访问】')
    expect(text).not.toContain('【计划模式】')
    expect(text.endsWith('按计划执行')).toBe(true)
  })

  it('planApproval：自动编辑档（恢复目标）下只带智能附录，不带 plan 指令', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'edit'
    vm.settings.smartPlanEnabled = true
    const session = makeSession('edit')

    const text = vm.extras.buildMessage('按计划执行', session, { planApproval: true })
    expect(text).toContain('【智能计划】')
    expect(text).not.toContain('【计划模式】')
  })

  // 宿主恢复失败（planLinkPrevMode 没有记账）时 session.chatMode 仍是 plan：
  // 这条消息必须仍然不拼 plan 指令——那一条写着「在此之前不要创建、修改或删除
  // 任何文件」，与用户刚批准的「按计划执行」直接矛盾，会让模型拒绝动手。
  it('planApproval：宿主没能恢复档位（chatMode 仍是 plan）也不拼 plan 指令', () => {
    const vm = mountExtras()
    vm.settings.chatMode = 'plan'
    vm.settings.smartPlanEnabled = false
    const session = makeSession('plan')

    const text = vm.extras.buildMessage('按计划执行', session, { planApproval: true })
    expect(text).not.toContain('【计划模式】')
    expect(text.endsWith('按计划执行')).toBe(true)
  })
})

describe('isPlanApprovalText（打字批准计划的识别）', () => {
  it('指名批准的措辞命中', () => {
    expect(isPlanApprovalText('按计划执行')).toBe(true)
    expect(isPlanApprovalText(' 按计划来吧 ')).toBe(true)
    expect(isPlanApprovalText('方案 A')).toBe(true)
    expect(isPlanApprovalText('继续实施')).toBe(true)
    expect(isPlanApprovalText('执行计划')).toBe(true)
    expect(isPlanApprovalText('批准')).toBe(true)
    expect(isPlanApprovalText('就按这个方案')).toBe(true)
    expect(isPlanApprovalText('同意该方案')).toBe(true)
  })

  it('调整计划 / 追问 / 空文本不算批准（留在 plan 档让模型重新出计划）', () => {
    expect(isPlanApprovalText('这里改成 X')).toBe(false)
    expect(isPlanApprovalText('第三步的路径不对')).toBe(false)
    expect(isPlanApprovalText('先看看第二个文件')).toBe(false)
    expect(isPlanApprovalText('')).toBe(false)
    expect(isPlanApprovalText('   ')).toBe(false)
  })

  it('否定式优先：一句里同时出现批准词与取消词时按不批准处理', () => {
    expect(isPlanApprovalText('先别按计划执行')).toBe(false)
    expect(isPlanApprovalText('暂时不执行计划')).toBe(false)
    expect(isPlanApprovalText('等等，先取消')).toBe(false)
    expect(isPlanApprovalText('暂缓批准')).toBe(false)
  })
})

// 2026-10-27 用户反馈：完全访问档仍被 ask 提问打断，与自动编辑档没有区别。
// ask 工具的 approval="read"，不走审批档位（read 级任何档位都放行），
// 只把工具审批映射成 yolo 消不掉提问卡片。修复分两层：宿主直接作答（本节
// 判定 + rpc-client 的 autoAnswerAsk），档位指令同时禁止调用 ask。
describe('shouldAutoAnswerAsk（完全访问档由宿主自动应答 ask）', () => {
  it('只有 full 档自动应答，其余三档保留人工选择', () => {
    expect(shouldAutoAnswerAsk('full')).toBe(true)
    expect(shouldAutoAnswerAsk('plan')).toBe(false)
    expect(shouldAutoAnswerAsk('confirm')).toBe(false)
    expect(shouldAutoAnswerAsk('edit')).toBe(false)
  })

  it('档位未知（历史会话未初始化）时不自动应答', () => {
    expect(shouldAutoAnswerAsk(null)).toBe(false)
    expect(shouldAutoAnswerAsk(undefined)).toBe(false)
  })
})

describe('autoAskAnswers（完全访问档的自动答案）', () => {
  const note = '（系统自动应答：请按最佳判断继续）'

  it('有推荐项按推荐项作答，不带 customInput（单选契约禁止双答案）', () => {
    const answers = autoAskAnswers(
      [
        {
          id: 'q1',
          question: '用哪个数据库？',
          options: [{ label: 'SQLite' }, { label: 'Postgres' }],
          multi: false,
          recommended: 1,
        },
      ],
      note,
    )
    expect(answers).toEqual([{ id: 'q1', selectedOptions: ['Postgres'] }])
    expect(answers[0].customInput).toBeUndefined()
  })

  it('无推荐项时回空选项 + 说明，避免引擎渲染成「用户取消」', () => {
    const answers = autoAskAnswers(
      [{ id: 'q2', question: '命名？', options: [{ label: 'A' }], multi: false }],
      note,
    )
    expect(answers).toEqual([{ id: 'q2', selectedOptions: [], customInput: note }])
  })

  it('推荐下标越界按无推荐处理（不猜一个不存在的选项）', () => {
    const answers = autoAskAnswers(
      [{ id: 'q3', question: '选？', options: [{ label: 'A' }], multi: false, recommended: 5 }],
      note,
    )
    expect(answers).toEqual([{ id: 'q3', selectedOptions: [], customInput: note }])
  })

  it('多题混合：逐题独立判定，id 与顺序和问题清单严格对齐', () => {
    const answers = autoAskAnswers(
      [
        { id: 'a', question: '有推荐', options: [{ label: 'X' }, { label: 'Y' }], multi: false, recommended: 0 },
        { id: 'b', question: '无推荐', options: [{ label: 'Z' }], multi: false },
      ],
      note,
    )
    expect(answers.map((answer) => answer.id)).toEqual(['a', 'b'])
    expect(answers[0]).toEqual({ id: 'a', selectedOptions: ['X'] })
    expect(answers[1]).toEqual({ id: 'b', selectedOptions: [], customInput: note })
  })

  it('问题清单缺失时返回空数组（不造答案）', () => {
    expect(autoAskAnswers(undefined, note)).toEqual([])
    expect(autoAskAnswers([], note)).toEqual([])
  })
})

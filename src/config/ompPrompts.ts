/**
 * 对话模式（对齐 ZCode 的四档权限模式）：
 * - plan 计划模式：先出计划，确认后再动手；
 * - confirm 变更前确认：每次改动前先说明并等确认；
 * - edit 自动编辑：直接编辑（默认）；
 * - full 完全访问：全自主执行，尽量减少确认。
 * 模式没有独立的 RPC 通道，发送时以指令前缀拼进消息正文。
 * 另有全局「智能计划」开关（settings.smartPlanEnabled）：开启时按任务复杂度
 * 自动决定要不要先出实施计划（详见 pendingModeDirectiveKeys），执行档位不变。
 */
// 指令词条直接从语言模块取：本文件因此必须保持不引入 i18n 运行时（只用静态数据），
// 否则会在语言模块与本文件之间形成循环依赖。语言模块自身零 import，方向是单向的。
import zh from '@/languages/modules/zh'
import en from '@/languages/modules/en'
import type { OmpAskAnswer, OmpAskQuestion, OmpFormField, OmpFormMedia, OmpFormSection } from '@/api/omp/types'
import type { OmpApprovalMode } from '@/config/ompSettings'

export type OmpChatMode = 'plan' | 'confirm' | 'edit' | 'full'
export type OmpProjectType = 'dev' | 'design' | 'daily'

/** 下拉展示顺序（对齐 ZCode：计划 → 确认 → 自动编辑 → 完全访问） */
export const CHAT_MODES: OmpChatMode[] = ['plan', 'confirm', 'edit', 'full']

/**
 * 对话模式 → 引擎级工具审批档位（omp `tools.approvalMode`）。
 *
 * 这是两个维度被**合并**成同一个选择器的地方：原先「对话模式」（提示词注入）
 * 与「工具审批档位」（引擎在工具执行层硬拦）是两个独立控件，要各选各的，
 * 结果「完全访问 + 写入自动」这种自相矛盾的组合很常见——用户说别问了，引擎
 * 还是每个 bash 问一次。四档到三档的语义几乎一一对应：
 *
 * | 对话模式        | 引擎档位       | 含义                                     |
 * |-----------------|----------------|------------------------------------------|
 * | plan 计划        | always-ask     | 只读自动；它想写/执行就真的会被拦下       |
 * | confirm 变更确认 | always-ask     | 改前确认：引擎在写工具上真的弹确认        |
 * | edit 自动编辑    | write          | 写自动、exec（bash/eval/task）仍要问      |
 * | full 完全访问    | yolo           | 全自动：引擎不再弹任何审批                |
 *
 * 切换即改该会话的 `--config` overlay 文件，omp 的配置 watcher 会在 200ms 内
 * 重载，工具执行时每次重新解析档位——**不需要重启会话**（实测见
 * `approval_overlay.rs` 模块头）。
 *
 * 代价：失去自由组合（如「先出计划、批准后完全自动」）。要那个效果就用计划模式
 * 跑完、再切完全访问，两次点击代替一个组合。
 */
export const CHAT_MODE_APPROVAL_TIER: Record<OmpChatMode, OmpApprovalMode> = {
  plan: 'always-ask',
  confirm: 'always-ask',
  edit: 'write',
  full: 'yolo',
}

/**
 * 该对话模式是否要把 ask 提问改成宿主自动应答。
 *
 * 为什么需要：ask 工具的 `approval="read"`，走的**不是**审批档位那条链路
 * （read 级在任何档位都直接放行），而是宿主的 extension_ui_request(method:'ask')。
 * 于是「完全访问 = yolo」只消灭了工具审批弹窗，提问卡片照样弹——用户看到的
 * 就是「完全访问跟自动编辑没区别」。语义上完全访问承诺的是不打扰，因此这一档
 * 由宿主直接作答，其余三档保留人工选择。
 */
export function shouldAutoAnswerAsk(mode: OmpChatMode | null | undefined): boolean {
  return mode === 'full'
}

/**
 * 完全访问档的自动答案：有推荐项按推荐项，没有则回「未作答、按最佳判断继续」。
 *
 * 契约细节（omp `w5d` 校验，逐条都是硬要求）：
 * - answers 必须与 questions 等长且 id 逐项对齐，缺一项整份被拒；
 * - 单选不得同时带选项与 customInput（`is single-select but carries more than one answer`）；
 * - selectedOptions 必须是选项 label 原文。
 *
 * 无推荐项时不能只回空数组：引擎把它渲染成 `(cancelled)`，模型会误读成用户拒绝，
 * 与「没打扰你，自己判断」正好相反。改用 customInput 承载说明，模型拿到的是明确指令。
 */
export function autoAskAnswers(
  questions: OmpAskQuestion[] | undefined,
  fallbackNote: string,
): OmpAskAnswer[] {
  return (questions ?? []).map((question) => {
    const recommended = question.recommended
    const option = recommended === undefined ? undefined : question.options[recommended]
    if (option) return { id: question.id, selectedOptions: [option.label] }
    return { id: question.id, selectedOptions: [], customInput: fallbackNote }
  })
}

/**
 * 完全访问档对 form 请求（omp 19.1.0+ 的 ask 工具）的自动答案。
 *
 * 按字段初值提交：choice 用 HTML 里的 checked/selected（模型预选的推荐答案），
 * text 用 value 属性。与 omp 超时提交的 defaults（OJ/PE）同源，模型拿到的
 * 就是自己预填的表单原样——不会引入模型没见过的值。
 *
 * 返回 null 表示**不可自动作答**（有必填字段没有初值）：模型没给推荐答案，
 * 说明这项需要用户自己填；自动提交空值只会让模型收到一份没信息的表单。
 * 这是完全访问档的产品语义，与 omp 的校验无关——19.2 起空必填不再被整份拒绝。
 */
export function autoFormData(sections: OmpFormSection[]): Record<string, string | number | string[]> | null {
  // 空 sections 不是「没字段的表单」而是解析失败的降级形态：自动交空 data 等于
  // 替用户把整份表单静默跳过（booldeck 同理），留给弹窗让用户处理
  if (!sections.length) return null
  const data: Record<string, string | number | string[]> = {}
  for (const section of sections) {
    for (const field of section.fields) {
      if (field.kind === 'choice') {
        const chosen = field.options
          .filter((option) => option.checked && !option.disabled)
          .map((option) => option.value)
        if (field.required && chosen.length === 0) return null
        const value = formChoiceValue(field, chosen)
        if (value !== undefined) data[field.name] = value
      } else {
        if (field.required && !field.value.trim()) return null
        data[field.name] = field.value
      }
    }
  }
  return data
}

/**
 * choice 字段的提交值，判据与 omp 的校验一致（19.1.0 的 form 响应处理）：
 * 只有「多选且选项数 > 1」才接受字符串数组；单选、单个 checkbox、只有一个
 * 选项的 multiple select 都必须是一个字符串——omp 见到数组会报
 * "must carry one string, not an array"，整份应答被拒。
 *
 * 没有选中值时返回 undefined：调用方不带这个键（缺键 = 走 omp 默认值）。
 * 不能发空串——omp 把它当成未知选项，同样整份拒绝。
 */
export function formChoiceValue(
  field: Pick<OmpFormField, 'multi' | 'options'>,
  chosen: string[],
): string | string[] | undefined {
  return field.multi && field.options.length > 1 ? chosen : chosen[0]
}

/** 表单分页后的单个渲染单元（保留原始 sectionIndex，供插图键复用） */
export interface FormPageUnit {
  sectionIndex: number
  title: string
  fields: OmpFormField[]
  media: OmpFormMedia[]
}

const FORM_SINGLE_PAGE_MAX_UNITS = 3
/** 短问卷（≤3 题）保持单页不翻页的行数阈值（兼容 3 题轻量组）；进入分页后每页限制 6 行尽量零滚屏 */
const FORM_SINGLE_PAGE_MAX_ROWS = 9
const FORM_PAGE_MAX_LIGHT_UNITS = 2
const FORM_PAGE_MAX_ROWS = 6
const FORM_HEAVY_ROW_THRESHOLD = 4

function unitVisualRows(unit: FormPageUnit): number {
  return unit.fields.reduce((sum, field) => {
    if (field.kind === 'choice') return sum + field.options.length + (field.other ? 1 : 0)
    return sum + (field.multiline ? 3 : 1)
  }, 0)
}

function isHeavyFormUnit(unit: FormPageUnit): boolean {
  if (unit.media.length > 0) return true
  if (unit.fields.length >= 2) return true
  if (unit.fields.some((field) => field.multiline)) return true
  return unitVisualRows(unit) > FORM_HEAVY_ROW_THRESHOLD
}

/**
 * 将 `ask` 表单（omp 19.1.0+）的分区自适应拆页：
 * - 单页免翻页：总题数 ≤ 3、无重题且总选项数 ≤ 10 时保持一页看完；
 * - 多题分页：轻量题每页最多 2 题（且同页选项数不超过 8），重题（选项超过 5 个、
 *   含多行文本框、含插图/SVG 或含多控件组合）独占 1 页，避免在 70dvh 弹窗里反复滚动。
 * - 若模型未写 `<fieldset>` 直接铺了 4 个以上顶层无标题字段，按单个字段拆成单元再分页。
 */
export function paginateFormSections(sections: readonly OmpFormSection[]): FormPageUnit[][] {
  if (!sections.length) return []
  const units: FormPageUnit[] = []
  if (sections.length === 1 && !sections[0].title && sections[0].fields.length >= 4) {
    const only = sections[0]
    only.fields.forEach((field, idx) => {
      units.push({
        sectionIndex: 0,
        title: '',
        fields: [field],
        media: idx === only.fields.length - 1 ? only.media : [],
      })
    })
  } else {
    sections.forEach((section, sectionIndex) => {
      units.push({
        sectionIndex,
        title: section.title,
        fields: section.fields,
        media: section.media,
      })
    })
  }

  if (units.length <= 1) return [units]
  const totalRows = units.reduce((sum, unit) => sum + unitVisualRows(unit), 0)
  if (
    units.length <= FORM_SINGLE_PAGE_MAX_UNITS &&
    !units.some(isHeavyFormUnit) &&
    totalRows <= FORM_SINGLE_PAGE_MAX_ROWS
  ) {
    return [units]
  }

  const pages: FormPageUnit[][] = []
  let current: FormPageUnit[] = []
  let currentRows = 0
  const flush = (): void => {
    if (!current.length) return
    pages.push(current)
    current = []
    currentRows = 0
  }
  for (const unit of units) {
    const rows = unitVisualRows(unit)
    if (isHeavyFormUnit(unit)) {
      flush()
      pages.push([unit])
      continue
    }
    if (
      current.length >= FORM_PAGE_MAX_LIGHT_UNITS ||
      (current.length > 0 && currentRows + rows > FORM_PAGE_MAX_ROWS)
    ) {
      flush()
    }
    current.push(unit)
    currentRows += rows
  }
  flush()
  return pages
}

/** 模式 → i18n 键（标签/说明/正文指令前缀） */
export const CHAT_MODE_META: Record<OmpChatMode, { labelKey: string; tipKey: string }> = {
  plan: { labelKey: 'omp.modePlan', tipKey: 'omp.modePlanTip' },
  confirm: { labelKey: 'omp.modeConfirm', tipKey: 'omp.modeConfirmTip' },
  edit: { labelKey: 'omp.modeEdit', tipKey: 'omp.modeEditTip' },
  full: { labelKey: 'omp.modeFull', tipKey: 'omp.modeFullTip' },
}

/**
 * 模式 → 状态点配色：输入栏用一颗点表示「放手的程度」，比图标更快认。
 * 这是 ompDesktop 自己的语义映射（不来自 omp）：计划=信息蓝、确认=警示黄、
 * 自动编辑=成功绿、完全访问=危险红。取不到档位时调用方退到中性色，不猜。
 */
export const CHAT_MODE_DOT_COLORS: Record<OmpChatMode, string> = {
  plan: 'var(--info)',
  confirm: 'var(--warning)',
  edit: 'var(--success)',
  full: 'var(--danger)',
}

/**
 * 兼容旧持久化值：`agent` 是历史上真实出现过的档位名（v1.7.0 前叫 agent，
 * 语义等于「自动应用改动」），映射到 edit。其余无法识别的值一律退到默认档
 * edit——这是有意的默认，不是漏配分支（模式名从未有过 ask 之类的取值）。
 */
export function normalizeChatMode(value: unknown): OmpChatMode {
  if (value === 'plan' || value === 'confirm' || value === 'edit' || value === 'full') return value
  if (value === 'agent') return 'edit'
  return 'edit'
}

/** 特殊模式（非默认 edit）→ 正文指令前缀的 i18n 键 */
export const CHAT_MODE_DIRECTIVE_KEYS: Record<Exclude<OmpChatMode, 'edit'>, string> = {
  plan: 'omp.modePlanDirective',
  confirm: 'omp.modeConfirmDirective',
  full: 'omp.modeFullDirective',
}

/**
 * 本次发送是否需要携带模式指令、携带哪些（纯函数，可单测）。
 *
 * 指令由「档位指令 + 智能计划附录」组成，只随「签名变化后的首条消息」整组下发一次
 * ——此前每条消息都拼前缀，omp 回显后用户气泡被一大段指令淹没，模型每轮也先答一段
 * 模式确认。签名 = 档位 + 智能开关，任一变化（含智能附录引用的档位名）都整组重发。
 * - 特殊档位：附带各自指令；计划模式恒为先出计划，不叠加智能附录；
 * - 智能计划开启：追加复杂度判断附录（简单直接做 / 复杂先出计划等确认）；
 * - 切回自动编辑且智能关闭（无任何新指令）而上下文里还有旧指令：补一条恢复指令，
 *   否则模型仍按旧模式行事。
 */
export interface ModeDirectiveState {
  /** 上次下发的签名（`${mode}|${smart}`） */
  signature: string | null
  /** 上下文里是否留有生效指令（决定切空时是否补恢复指令） */
  sent: boolean
}

export function pendingModeDirectiveKeys(
  mode: OmpChatMode,
  smart: boolean,
  state: ModeDirectiveState | null,
): { keys: string[]; signature: string; sent: boolean } {
  const signature = `${mode}|${smart}`
  const keys = modeDirectiveKeysFor(mode, smart)
  // 新会话（无状态）按当前档位直接下发；已有状态且签名一致：不再下发
  if (state && state.signature === signature) return { keys: [], signature, sent: state.sent }
  // 签名变化但新状态没有任何指令（如切回 edit 且智能关闭），而上下文留有旧指令：补恢复指令
  if (!keys.length && state?.sent) keys.push('omp.modeEditDirective')
  return { keys, signature, sent: keys.length > 0 }
}

/**
 * 某档位（+ 智能开关）应当下发的指令键（不查记账）。
 *
 * 与 pendingModeDirectiveKeys 的「本次要不要发」判定分开：后者看签名是否变过，
 * 这里只回答「这个档位对应哪些指令」。强制重发场景（计划批准后恢复原档位）
 * 需要后者——签名没变，但模型上下文里留着的仍是旧档位的指令。
 */
export function modeDirectiveKeysFor(mode: OmpChatMode, smart: boolean): string[] {
  const keys: string[] = []
  if (mode !== 'edit') keys.push(CHAT_MODE_DIRECTIVE_KEYS[mode])
  if (smart && mode !== 'plan') keys.push('omp.smartPlanDirective')
  return keys
}

/**
 * 用户消息是否构成「批准计划」（打字路径，非点「按计划执行」按钮）。
 *
 * 为什么需要：点按钮走 `runPlanConfirm` 会恢复进入前的对话模式；而用户直接
 * 打字回复计划时没有任何路径改回它——`session.chatMode` 停在 plan（引擎
 * always-ask 只读档），此后每个写工具都会被引擎拦下弹审批。用户以为
 * 「批准了计划」，实际得到的是「只读模式 + 每步审批」。
 *
 * 判定是**指名式**的：必须出现「按计划执行 / 方案 A / 继续实施」这类指向计划的
 * 词。说「这里改成 X」是调整计划，不是批准——那种情况留在 plan 档是对的。
 * 命中不了就退回按钮路径（用户点一下即可），错误方向是「没执行」而非
 * 「乱弹审批」，可自愈。
 *
 * 不匹配否定式：用户说「先别做 / 等等」也不该被当成批准。
 */
const PLAN_APPROVAL_PATTERNS: readonly RegExp[] = [
  /按计划(执行|来|做|走|推进)/,
  /^方案\s*[A-Za-z0-9一二三四五六]/,
  /继续(实施|执行|开发|实现)/,
  /^(执行|实施)(计划|吧|下去)/,
  /批准/,
  /同意(该|此|这个)?方案/,
  /就按(这个|该|此)?(方案|计划)/,
]

export function isPlanApprovalText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  // 否定式先行：一句里同时出现「按计划」和「先别」时，按不批准处理
  if (/(先别|暂时不|先不要|等等|暂缓|取消)/.test(trimmed)) return false
  return PLAN_APPROVAL_PATTERNS.some((pattern) => pattern.test(trimmed))
}

/**
 * 各指令词条的起头标记（如「【计划模式】」「[Plan mode]」）——从 i18n 词条**派生**，
 * 不手抄。手抄镜像会在词条改字时静默失效（剥离在该语言下悄悄不生效、且无任何报错），
 * 派生则在编译期就跟着词条走，改词条不会漏掉这里。
 *
 * 形态约定：标记是「【】」或「[]」包裹的一段，位于词条最前。取不到就把整条词条
 * 当作标记（剥离语义仍正确：从词条开头切掉词条本身的长度）。
 */
const DIRECTIVE_TEXTS: string[] = [
  zh.omp.modePlanDirective,
  zh.omp.modeConfirmDirective,
  zh.omp.modeFullDirective,
  zh.omp.modeEditDirective,
  zh.omp.smartPlanDirective,
  en.omp.modePlanDirective,
  en.omp.modeConfirmDirective,
  en.omp.modeFullDirective,
  en.omp.modeEditDirective,
  en.omp.smartPlanDirective,
]

/** 从词条开头截出「【…】」/「[…]」形态的标记；没有该形态时用整条词条兜底 */
export function directiveMarkerOf(text: string): string {
  const matched = /^(?:【[^】]*】|\[[^\]]*\])/.exec(text)
  return matched ? matched[0] : text
}

export const MODE_DIRECTIVE_MARKERS: readonly string[] = [
  ...new Set(DIRECTIVE_TEXTS.map(directiveMarkerOf)),
]

/**
 * 剥离消息开头的一段或多段模式指令（仅用于展示；各段之间以空行分隔）。
 * 档位指令与智能附录可能同时存在，故循环剥离直到不再命中标记。
 *
 * 只有「整条都剥干净」才返回剥离结果：中途遇到没有空行分隔的段落就整体放弃。
 * 半剥会把没剥掉的指令段当正文显示（`d1\n\nd2` 这类「只有指令、无正文」的输入
 * 会渲染出一条指令气泡）；而剥离后为空（消息只有指令）时也原样返回，避免空气泡。
 */
export function stripModeDirective(text: string): string {
  let current = text.trimStart()
  for (;;) {
    const marker = MODE_DIRECTIVE_MARKERS.find((item) => current.startsWith(item))
    if (!marker) break
    const rest = current.slice(marker.length)
    // 指令本体是单行：吃掉指令剩余部分与后面的空行，从下一段起保留
    const blankLine = rest.indexOf('\n\n')
    // 最后一段指令后面必须跟正文：没有空行说明这条消息只有指令，原样返回交给调用方
    if (blankLine < 0) return text
    current = rest.slice(blankLine + 2)
  }
  return current.trim() ? current : text
}

/**
 * 剥掉误粘进用户消息的**技能展开正文**。
 *
 * 背景：旧版桌面端把 omp 的技能展开（`custom` + `customType:"skill-prompt"`）
 * 渲染成一行「引擎提示：<整段技能正文>」。用户复制那一行再粘回输入框，这段正文
 * 就以**用户消息**的身份永久落进会话文件（`role:user`），之后每次读这个会话
 * （历史问题、提问历史、别的工具读文件）都会看到它。
 *
 * 只在形态可判定时才动手，三个特征同时成立才剥：
 *   1. omp 的展开头，且**模板特征串齐全**：`[IMPORTANT: User invoked the "X" skill`
 *      且以 `Full skill below.]` 收尾（这是 omp 的模板原文，见其 skill 展开模板）；
 *      只凭前半截会误伤「用户正文里引用了这半句话」的情形；
 *   2. 后面跟着模板的结束标记 `User: `——其后是**用户的真实提问**（技能参数）；
 *   3. 中间不越过另一个展开头（`(?!\[IMPORTANT:)`）。
 *
 * 剥的范围：展开头 → `User: ` 之前（含旧版的「引擎提示：」标签）。`User: ` 之后的
 * 提问原样保留。剥完没剩东西就回退原文本。
 */
const SKILL_EXPANSION =
  /\[IMPORTANT: User invoked the "[^"]*" skill[^\]]*Full skill below\.\](?:(?!\[IMPORTANT:).)*?User: /s

/** 旧版渲染给技能展开加的标签，剥展开时顺带去掉 */
const SKILL_EXPANSION_LABEL = /(?:引擎提示|Engine note)[：:]\s*/

/**
 * 去掉误粘的技能展开段，保留其余正文（含 `User:` 后的真实提问）。
 */
export function stripSkillExpansion(text: string): string {
  const match = SKILL_EXPANSION.exec(text)
  if (!match) return text
  const before = text.slice(0, match.index).replace(SKILL_EXPANSION_LABEL, '')
  const rest = text.slice(match.index + match[0].length)
  const joined = `${before}${rest}`
  // 剥完没剩什么（这条消息只有技能展开）：保留原样，避免空气泡
  if (!joined.trim()) return text
  return joined.trimStart()
}

export const PROJECT_TYPES: OmpProjectType[] = ['dev', 'design', 'daily']

/** 项目类型 → i18n 标签键（徽标、菜单、设置共用） */
export const PROJECT_TYPE_LABEL_KEYS: Record<OmpProjectType, 'omp.projectTypeDev' | 'omp.projectTypeDesign' | 'omp.projectTypeDaily'> = {
  dev: 'omp.projectTypeDev',
  design: 'omp.projectTypeDesign',
  daily: 'omp.projectTypeDaily',
}

export interface BilingualText {
  zh: string
  en: string
}

export interface QuickPromptDef {
  key: string
  icon: string
  label: BilingualText
  prompt: BilingualText
  /**
   * 该提示词只在**含这些项目相对文件**的工作区里出现。
   *
   * 用于「只能在这个仓库里跑」的入口：真机测试要读 `docs/manual-qa.json`、
   * 跑 `pnpm test:manual`，在别的项目里点它必然 ENOENT。判定依据是数据是否
   * 存在，不是仓库路径（换机器、fork、远程端都成立）。
   */
  requiresProjectFiles?: string[]
}

export function bilingual(text: BilingualText, locale: string): string {
  return locale.toLowerCase().startsWith('zh') ? text.zh : text.en
}

/** 通用快捷提示词：任何项目类型下都排在首位 */
export const COMMON_QUICK_PROMPT: QuickPromptDef = {
  key: 'common-assist',
  icon: 'Ai',
  label: { zh: '通用助手', en: 'General' },
  prompt: {
    zh: '请基于当前项目上下文协助我：先梳理现状与关键问题，再给出可直接执行的建议与下一步行动。',
    en: 'Help me with the current project context: summarize the current state and key issues first, then give actionable suggestions and next steps.',
  },
}

/** 真机测试入口：点击即发送，仍走提示词管理的编辑、启停与排序；只在带清单的仓库里出现。 */
export const MANUAL_QA_QUICK_PROMPT: QuickPromptDef = {
  key: 'manual-qa-test',
  icon: 'CircleCheck',
  label: { zh: '真机测试', en: 'Device QA' },
  requiresProjectFiles: ['docs/manual-qa.json'],
  prompt: {
    zh: '请执行 ompDesktop 真机测试。先读取 docs/15-manual-qa.md，再运行 pnpm test:manual -- --json；核对 src-tauri/Cargo.toml 与实际运行版本，版本不一致时停止。只测试登记版本严格小于当前运行版本的条目；仅 X.Y.Z-test 包可测同核心版本 X.Y.Z 登记项，更高版本仍不可测，登记版本本身带 -test 不享受同版本放行。逐项按前置条件、步骤和预期结果实测，保存证据，再用 pnpm test:manual -- record 记录实际测试版本、结果、omp 版本、环境和证据；记录版本必须与运行版本完整一致，不能省略 -test 后缀。通过项归档，失败或阻塞项保留；核心回归项在后续版本复测。重复功能与测试点归并，不重复提问。最后列出通过、失败、阻塞及版本限制未测的数量。\nenter',
    en: 'Run ompDesktop device QA. Read docs/15-manual-qa.md, then run pnpm test:manual -- --json. Compare src-tauri/Cargo.toml with the running app version and stop on mismatch. Test only items whose recorded version is strictly older than the running version. Only an X.Y.Z-test build may test items recorded for X.Y.Z; newer items remain ineligible, and recorded versions carrying -test do not get same-version access. Follow each preconditions, steps and expected result, save evidence, then record the actual tested version, result, omp version, environment and evidence with pnpm test:manual -- record. The recorded tested version must exactly match the running version, including -test. Archive passed items; keep failed or blocked items; rerun core regression items in later versions. Merge duplicate features and test points instead of asking again. Finish with counts for passed, failed, blocked and version-skipped items.\nenter',
  },
}

export const QUICK_PROMPTS: Record<OmpProjectType, QuickPromptDef[]> = {
  dev: [
    {
      key: 'dev-review',
      icon: 'View',
      label: { zh: '代码审查', en: 'Code review' },
      prompt: {
        zh: '请审查当前工作区的最近改动（git diff），从正确性、安全性、性能与可维护性四个维度给出问题清单与修复建议。',
        en: 'Review the recent changes in this workspace (git diff) and list issues with fix suggestions across correctness, security, performance and maintainability.',
      },
    },
    {
      key: 'dev-bug',
      icon: 'Warning',
      label: { zh: '修复缺陷', en: 'Fix a bug' },
      prompt: {
        zh: '我要修复一个缺陷。请先定位相关代码并分析根因，说明结论后给出最小改动的修复方案，并实施与验证。',
        en: 'I need to fix a bug. Locate the related code, analyze the root cause, then apply and verify a minimal fix.',
      },
    },
    {
      key: 'dev-tests',
      icon: 'CircleCheck',
      label: { zh: '补充测试', en: 'Add tests' },
      prompt: {
        zh: '请为核心模块补充单元测试，覆盖主要路径与边界情况，并运行测试确保全部通过。',
        en: 'Add unit tests for the core modules, covering main paths and edge cases, and run them to make sure everything passes.',
      },
    },
    {
      key: 'dev-arch',
      icon: 'Compass',
      label: { zh: '解读项目', en: 'Explain project' },
      prompt: {
        zh: '请梳理当前项目的整体架构：目录结构、技术栈、核心模块与数据流，输出一份简明的项目导读。',
        en: 'Map the overall architecture of this project: directory layout, tech stack, core modules and data flow, as a concise project guide.',
      },
    },
  ],
  design: [
    {
      key: 'design-ui',
      icon: 'Brush',
      label: { zh: '界面方案', en: 'UI design' },
      prompt: {
        zh: '请根据当前项目需求设计一套界面方案：信息架构、布局示意、配色与字体建议，并给出可落地的组件清单。',
        en: 'Design an interface proposal for the current project: information architecture, layout sketches, color and typography suggestions, plus an actionable component list.',
      },
    },
    {
      key: 'design-review',
      icon: 'View',
      label: { zh: '设计走查', en: 'Design audit' },
      prompt: {
        zh: '请对当前界面做一次设计走查：视觉一致性、信息层级、间距与可访问性问题，按优先级输出改进建议。',
        en: 'Run a design audit on the current UI: visual consistency, hierarchy, spacing and accessibility issues, with prioritized improvements.',
      },
    },
    {
      key: 'design-spec',
      icon: 'DocumentChecked',
      label: { zh: '设计规范', en: 'Design spec' },
      prompt: {
        zh: '请为当前项目整理一份设计规范：色彩、字体、间距、圆角、阴影与组件状态定义，并标注使用场景。',
        en: 'Compile a design spec for this project: color, typography, spacing, radius, shadows and component states, with usage guidance.',
      },
    },
    {
      key: 'design-palette',
      icon: 'Picture',
      label: { zh: '配色方案', en: 'Palette' },
      prompt: {
        zh: '请为该项目生成一套配色方案（主色、辅色、中性色、语义色），说明使用场景并给出对比度检查结果。',
        en: 'Generate a color palette for this project (primary, secondary, neutrals, semantic colors) with usage scenarios and contrast check results.',
      },
    },
  ],
  daily: [
    {
      key: 'daily-report',
      icon: 'Calendar',
      label: { zh: '工作周报', en: 'Weekly report' },
      prompt: {
        zh: '请把我补充的本周要点整理成一份结构清晰的工作周报：进展、数据、问题与下周计划。',
        en: 'Turn the bullet points I provide into a well-structured weekly report: progress, metrics, issues and next-week plan.',
      },
    },
    {
      key: 'daily-meeting',
      icon: 'ChatDotRound',
      label: { zh: '会议纪要', en: 'Meeting notes' },
      prompt: {
        zh: '请把以下会议内容整理成纪要：结论、待办（负责人/截止时间）、风险与后续安排。',
        en: 'Organize the following meeting transcript into minutes: decisions, action items (owner/deadline), risks and follow-ups.',
      },
    },
    {
      key: 'daily-polish',
      icon: 'EditPen',
      label: { zh: '文案润色', en: 'Polish writing' },
      prompt: {
        zh: '请润色以下文字，使其更清晰、专业、简洁，保持原意并简要说明修改点。',
        en: 'Polish the text below to be clearer, more professional and concise while keeping the original meaning; briefly note the changes.',
      },
    },
    {
      key: 'daily-summary',
      icon: 'Document',
      label: { zh: '文档总结', en: 'Summarize doc' },
      prompt: {
        zh: '请阅读我提供的文档或文件，输出：一句话摘要、核心要点、值得注意的细节与建议行动。',
        en: 'Read the document or files I provide and output: a one-line summary, key points, notable details and suggested actions.',
      },
    },
  ],
}

/** 当前项目类型下的快捷提示词（通用置顶） */
export function quickPromptsFor(type: OmpProjectType): QuickPromptDef[] {
  return [COMMON_QUICK_PROMPT, ...(QUICK_PROMPTS[type] ?? [])]
}

/**
 * 提示词优化时附带的场景提示（内置三类各有措辞；自建业务类型无场景提示）。
 * 只提示「该怎么表述」，不列「要补哪些字段」——列字段会诱导模型凭空补齐
 * 它并不知道的技术栈 / 评审标准（实测写出 React、具体目录等原文没有的事实）。
 *
 * 键类型是 string 而非 OmpProjectType：调用方传的是业务类型编码，除内置三类外
 * 还可能是用户自建类型（无措辞即无场景提示），收窄成 OmpProjectType 会把它们拒掉。
 */
export const OPTIMIZE_SCENE_HINT: Readonly<Record<string, BilingualText | undefined>> = {
  dev: {
    zh: '（场景：软件开发项目。措辞向可执行的工程表述靠拢：说清改哪里、期望行为、怎么算通过。）',
    en: '(Context: software development. Phrase it as an executable engineering request: where to change, expected behavior, how it counts as done.)',
  },
  design: {
    zh: '（场景：设计类项目。措辞向设计交付靠拢：说清交付物形式与判断好坏的标准。）',
    en: '(Context: design work. Phrase it around the design deliverable: the form of the output and what makes it good.)',
  },
  daily: {
    zh: '（场景：日常办公任务。措辞向可分工的表述靠拢：说清背景、要用的材料和期望格式。）',
    en: '(Context: daily office work. Phrase it so someone else could pick it up: background, materials to use, expected format.)',
  },
}

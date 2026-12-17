<script setup lang="ts">
/**
 * OMP extension_ui_request 宿主应答：select/confirm/input/editor 用对话框，
 * notify 弹通知、open_url 打开浏览器后自动确认，ask 一次渲染多问题并批量作答。
 *
 * 工具审批（引擎的 `Allow tool: X` select）走专门布局：标题「操作需要授权：X」，
 * 正文拆成工具 chip + 逐条字段（命令/路径等独立代码块），选项做成纵向卡片并
 * 补一句作用范围说明（一次 / 本会话 / 不执行）。所有配色走 tokens.scss 的
 * CSS 变量，深浅色、强调色、字号滑杆自动跟随，没有独立外观。 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MyInput, MyTextArea, notify } from '@/components/MyUI'
import { openExternalUrl, readImageFile } from '@/api/omp/commands'
import AppImageViewer from '@/components/AppImageViewer.vue'
import {
  ASK_TIMEOUT_MINUTES_MAX,
  ASK_TIMEOUT_MINUTES_MIN,
  useOmpSettingsStore,
} from '@/stores/modules/omp-settings'
import { formChoiceValue, paginateFormSections, type FormPageUnit } from '@/config/ompPrompts'
import type { OmpAskAnswer, OmpFormField, OmpFormMedia, OmpFormSection, OmpUiRequest } from '@/api/omp/types'
import type { TranscriptHost } from '@/services/omp/session-contract'

// 只依赖宿主契约（state + respondUi）而不是 OmpSession 类：远程控制 Web 端的会话
// 替身结构上同样满足它，同一个审批弹窗两端复用，不必再写第二套。
const props = defineProps<{ session: TranscriptHost | null }>()
const { t } = useLocale()

/**
 * 设置项惰性读取。
 *
 * 不写 `const settings = useOmpSettingsStore()`：该 store 在 setup 同步执行时就要
 * 拿到 active pinia，而这个组件被多个不装 pinia 的测试直接 mount（审批 i18n 用例
 * 只装 ElementPlus + i18n）。超时功能只属于 ask 分支，select/confirm 分支根本
 * 不碰它——没必要为了一个可选功能把全部门槛抬高。
 */
function askTimeoutSettings(): { enabled: boolean; minutes: number } {
  try {
    const store = useOmpSettingsStore()
    return { enabled: store.askTimeoutEnabled, minutes: store.askTimeoutMinutes }
  } catch {
    // 没有 pinia（测试 / 预览环境）：按「功能关闭」处理，倒计时不显示
    return { enabled: false, minutes: ASK_TIMEOUT_MINUTES_MIN }
  }
}

const queuedRequest = computed(() => props.session?.state.uiRequests[0] ?? null)

/*
 * ---------- checkbox 轮询协议的防闪回（linger） ----------
 * 多选（selectionMarker:"checkbox"）是轮询式：每应答一项，omp 重发一帧新
 * checkedIndices 的 select。respondUi 会先出队（rpc-client），新帧要等一个
 * RPC 往返——间隙里队列头为空，弹窗先关再开，正是用户报的「页面闪一次、
 * 选项又从第一个开始」。应答可勾选项/Other 前把当前帧挂到 linger 上，
 * 渲染层在间隙继续显示旧帧（request 见下），新帧到达无缝替换；600ms 内
 * 没等到下一帧就真关（omp 结束对话的路径）。
 */
const lingerRequest = ref<OmpUiRequest | null>(null)
let lingerTimer: number | null = null

function armLinger(frame: OmpUiRequest): void {
  lingerRequest.value = frame
  if (lingerTimer !== null) window.clearTimeout(lingerTimer)
  lingerTimer = window.setTimeout(() => {
    lingerRequest.value = null
    lingerTimer = null
  }, 600)
}

function stopLingerTimer(): void {
  if (lingerTimer === null) return
  window.clearTimeout(lingerTimer)
  lingerTimer = null
}

function resumeLingerTimer(): void {
  if (!lingerRequest.value || lingerTimer !== null) return
  armLinger(lingerRequest.value)
}

/*
 * 渲染用请求：真实队首优先，轮询间隙回落到 linger 帧。
 * 应答一律取 queuedRequest（各 confirm 函数）——linger 帧的 id 已应答过，
 * 再应答等于把刚勾的项又取消一次。
 * Other 文本的回填帧（input/editor）不进渲染——watch 会立刻自动应答它，
 * 让它上屏会闪一下「输入框」形态再弹回选项列表。
 */
const request = computed(() => {
  const queued = queuedRequest.value
  if (
    queued &&
    lingerRequest.value &&
    pendingCustomAnswer.value &&
    (queued.kind === 'input' || queued.kind === 'editor')
  ) {
    return lingerRequest.value
  }
  return queued ?? lingerRequest.value
})

/* ---------- 引擎审批文案汉化（显示层，value 原样回发） ----------
 * omp RPC 模式的工具审批走 ui.select(全文, ["Approve","Deny"])（pi-coding-agent
 * tools/approval.ts:429），正文是英文模板 `Allow tool: X / Reason: … / Command: …`。
 * 引擎侧不本地化，桌面端在显示层翻：只认这些已知行首前缀，逐行替换；命不中原样
 * 保留（工具自定义 details 多为路径/命令本身，本就无语言）。选项按钮同理——
 * label 显示中文，confirmSelect 回发的仍是引擎给的 value，应答契约不受影响。 */
const APPROVAL_OPTION_LABELS: Record<string, string> = {
  Allow: 'approvalOptionApprove',
  Approve: 'approvalOptionApprove',
  Deny: 'approvalOptionDeny',
  Reject: 'approvalOptionDeny',
}

/**
 * 行首前缀 → 词条。用正则而非严格字符串：引擎模板的空格/冒号宽度会漂
 * （`Allow tool: bash` / `Allow tool:bash`），startsWith 精确匹配会整行漏翻。
 * 只换行首的标签，冒号后的内容（命令、路径、正文）原样保留。
 */
const APPROVAL_LINE_PREFIXES: Array<[pattern: RegExp, key: string]> = [
  [/^\s*Origin:\s*MCP server tool/i, 'approvalLineOrigin'],
  [/^\s*(Allow|Approve)\s+tool\s*[:：]\s*/i, 'approvalLineTool'],
  [/^\s*Reason\s*[:：]\s*/i, 'approvalLineReason'],
  [/^\s*Command\s*[:：]\s*/i, 'approvalLineCommand'],
  [/^\s*Path\s*[:：]\s*/i, 'approvalLinePath'],
  [/^\s*File\s*[:：]\s*/i, 'approvalLineFile'],
  [/^\s*URL\s*[:：]\s*/i, 'approvalLineUrl'],
  [/^\s*Content\s*[:：]\s*/i, 'approvalLineContent'],
  [/^\s*Code\s*[:：]\s*/i, 'approvalLineCode'],
  [/^\s*Pattern\s*[:：]\s*/i, 'approvalLinePattern'],
]

/** 「Approve bash for this session」这类带工具名的会话级放行；工具名本身不译 */
const APPROVAL_SESSION_OPTION = /^(?:Approve|Allow)\s+(\S+)\s+for\s+this\s+session$/i

/**
 * 选项显示文案：已知审批词走词条，其余原样（value 回发仍是引擎原文）。
 *
 * 精确匹配先试（绝大多数帧是 `Approve` / `Deny` 原词），落空再按**行首前缀**
 * 容错（`Allow all` / `Deny all…` 这类变体）——与下方 APPROVAL_LINE_PREFIXES
 * 的行前缀策略同一口径：只译行首的动作词，后面的工具名/修饰语原样保留。
 */
const APPROVAL_OPTION_PREFIXES: Array<[pattern: RegExp, key: string]> = [
  [/^\s*(allow|approve)\b/i, 'approvalOptionApprove'],
  [/^\s*(deny|reject)\b/i, 'approvalOptionDeny'],
]

/** ANSI 转义序列（omp 的 theme 前缀等）剥离后再比对/显示 */
const ANSI_PATTERN = /(?:\x1b\[[0-9;]*[A-Za-z])+/g
function cleanOptionLabel(label: string): string {
  return label.replace(ANSI_PATTERN, '').trim()
}

/** 收卷行（omp 18 "Next →" / 19 "✓ Done selecting"）：勾完提交的动作行 */
function isDoneRow(label: string): boolean {
  const clean = cleanOptionLabel(label)
  return clean === 'Next →' || clean.endsWith('Done selecting')
}

/** 选项显示文案：已知审批词走词条，其余原样（value 回发仍是引擎原文） */
function optionLabel(label: string): string {
  // 收卷行文案跟随界面语言（正常路径已滤掉不显示，这里覆盖兜底渲染的场合）
  if (isDoneRow(label)) {
    return t(cleanOptionLabel(label) === 'Next →' ? 'omp.selectNextLabel' : 'omp.selectDoneLabel')
  }
  const session = APPROVAL_SESSION_OPTION.exec(label)
  if (session) return t('omp.approvalOptionSessionAllow', { tool: session[1] })
  const key = APPROVAL_OPTION_LABELS[label]
  if (key) return t(`omp.${key}`)
  for (const [pattern, prefixKey] of APPROVAL_OPTION_PREFIXES) {
    const matched = pattern.exec(label)
    if (!matched) continue
    // 尾巴原样保留（与 APPROVAL_LINE_PREFIXES 同口径）：前缀兜底若整段替换，
    // 「Allow」与「Allow all」（会话级放行）会渲染成同一个「允许」，按钮不可区分
    const tail = label.slice(matched[0].length).trim()
    return tail ? `${t(`omp.${prefixKey}`)} ${tail}` : t(`omp.${prefixKey}`)
  }
  return label
}

/** 正文一行：命中的前缀词条 + 冒号后的原文；未命中时 label 为空、text 原样 */
interface MessageLine {
  key: string
  label: string
  text: string
}

const messageLines = computed<MessageLine[]>(() => {
  const message = request.value?.message ?? ''
  return message.split('\n').map((line) => {
    for (const [pattern, key] of APPROVAL_LINE_PREFIXES) {
      const matched = pattern.exec(line)
      if (matched) return { key, label: t(`omp.${key}`), text: line.slice(matched[0].length) }
    }
    return { key: '', label: '', text: line }
  })
})

/** 审批正文逐行汉化：命中已知前缀才替换行首，尾巴原文保留 */
const localizedMessage = computed(() =>
  messageLines.value.map((line) => `${line.label}${line.text}`).join('\n'),
)

/**
 * 审批抬头：把引擎正文一次性拆成「工具名 / MCP 标记 / 结构化字段 / 未识别的行」。
 * 收成一个派生值而不是四个小计算属性——字段语义靠对象键表达，模板只读一处。
 */
const approval = computed(() => {
  const tool = messageLines.value.find((line) => line.key === 'approvalLineTool')?.text.trim() ?? ''
  return {
    tool,
    mcp: messageLines.value.some((line) => line.key === 'approvalLineOrigin'),
    details: messageLines.value.filter(
      (line) =>
        line.key &&
        line.key !== 'approvalLineTool' &&
        line.key !== 'approvalLineOrigin' &&
        line.text.trim(),
    ),
    // 没有已知前缀的行（引擎自定义 details）：原文展示，不吞掉
    extra: messageLines.value.filter((line) => !line.key && line.text.trim()),
  }
})

/** 权限审批态：优先认 omp 19.5.1+ 的显式 `approval: true`，老版本回落 `Allow tool:` 正文解析 */
const isApproval = computed(() => request.value?.approval === true || Boolean(approval.value.tool))

/** 头部标题：审批 →「操作需要授权：工具名」（或通用权限标题），其余沿用引擎标题 */
const dialogTitle = computed(() => {
  if (approval.value.tool) return t('omp.approvalTitle', { tool: approval.value.tool })
  if (request.value?.approval) {
    return request.value.title && request.value.title !== 'OMP'
      ? request.value.title
      : t('omp.approvalTitleGeneric')
  }
  // 提问卡片的标题统一为「待用户确认问题」：引擎标题恒为 OMP，用户要的是
  // 「这个框在等我回答」，不是宿主进程名
  if (request.value?.kind === 'ask' || request.value?.kind === 'form') return t('omp.askDialogTitle')
  return request.value?.title || t('omp.uiRequestTitle')
})

/**
 * harness ask 的多选形态（omp 逐题转 select 携带 `selectionMarker:"checkbox"`）。
 *
 * 协议是轮询式：用户每勾一项，宿主应答该项 value，omp 更新勾集后**重发一帧
 * 新 checkedIndices 的 select**；应答收卷行（selectDoneOption）结束本题。
 * 不渲染勾选态与收卷按钮的宿主会把多选变成「点一项即交卷」——答案全丢。
 */
const isMultiSelect = computed(
  () => request.value?.kind === 'select' && request.value.selectionMarker === 'checkbox',
)

/**
 * 收卷行动态识别：omp 18 是 "Next →"，19.0 起是 `${theme.status.success} Done
 * selecting`（带 ANSI 主题前缀，pi ask.ts 的 doneLabel）。文案随版本漂移，
 * 硬编码旧值会让「确认」应答 omp 不认识的 value——omp 静默重发同一帧，
 * 表现即「点确认弹窗闪一下、又从第一个开始」（2026-11-19 用户报）。
 * 按「去 ANSI 后等于 Next → 或以 Done selecting 结尾」识别，应答回发帧内原始 value。
 */
const selectDoneOption = computed(() => {
  if (!isMultiSelect.value) return null
  return request.value?.options.find((option) => isDoneRow(option.label)) ?? null
})

/**
 * 选项视图模型：审批选项的差别全在**作用范围**上（一次 / 本会话 / 不执行），
 * 引擎只给英文 label，范围信息得在这里补齐——不写出来用户只能靠猜。
 * 非审批的 select（引擎别处发来的通用选项）保持原样：没有 label 就不编造说明。
 *
 * harness 的 ask 工具在 rpc-ui 模式下逐题转成 select 请求发出，options 末尾
 * 自动追加 `Other (type your own)`（cli.js `#R` 的 `options:[...c,NQ,p$t]`；
 * 2026-11-19 测试包日志实证 `method:select + options:5`，questions 恒为 0）。
 * 用户选它后 omp 会再发一个 editor 请求收自由文本——「二级弹窗」的根源。
 * 这里把它从选项里剔除，改由 `selectHasOther` 驱动常驻输入框一步作答。
 */
const optionViews = computed(() =>
  (request.value?.kind === 'select' ? request.value.options : [])
    .filter((option) => option.label !== ASK_OTHER_LABEL)
    // 多选形态下收卷行是收卷动作不是选项：滤掉，由 footer 的确认按钮承担
    .filter((option) => !(isMultiSelect.value && isDoneRow(option.label)))
    .map((option) => {
      const deny = /^\s*(deny|reject)\b/i.test(option.label)
      // 危险选项约定：label 以 ⚠ 开头的项（如护栏的「本会话允许所有项目外文件」）
      // 常驻标红——用户点它之前就该看到风险，不依赖键盘高亮碰巧停在哪一项。
      const warning = cleanOptionLabel(option.label).startsWith('⚠')
      const sessionMatch = APPROVAL_SESSION_OPTION.exec(option.label)
      const allow = /^\s*(allow|approve)\b/i.test(option.label)
      let desc = option.description ?? ''
      if (!desc && isApproval.value) {
        const toolName = approval.value.tool || sessionMatch?.[1] || ''
        if (deny) desc = t('omp.approvalHintDeny')
        else if (sessionMatch && toolName) desc = t('omp.approvalHintSession', { tool: toolName })
        else if (allow) desc = t('omp.approvalHintOnce')
      }
      // rawLabel 保留原文：勾选匹配（checkedIndices→label）必须用 omp 的
      // 原文比对，optionLabel 的本地化只影响显示。
      return { value: option.value, label: optionLabel(option.label), rawLabel: option.label, desc, deny, warning }
    }),
)

/** 当前 select 请求是否携带 Other 项（= harness ask 的单题形态） */
const selectHasOther = computed(() =>
  request.value?.kind === 'select' && request.value.options.some((option) => option.label === ASK_OTHER_LABEL),
)

/**
 * 两帧是否同一道题的 select：题干（message）与可选项 label 序列都一致。
 *
 * 多选问卷是逐题发帧的：第 N 题勾完、收卷，omp 发第 N+1 题的新帧。同题续帧
 * （勾选后重发）要保留键盘高亮、焦点与自定义文本，换题则必须清空——
 * 否则第 1 题打的字会残留到第 2 题的输入框里，用户以为自己的答案已经填好，
 * 实际发出去的是错题的答案（2026-11-21 用户报）。
 *
 * 为什么两条都要比：
 * - **只看选项序列会误判**：两题的选项可以一字不差（都问「要哪些能力」、给同一组
 *   标签），此时只有题干不同。只比序列就把换题当续帧，上一题的文字留在下一题。
 * - **不能按帧 id 比**：实测同题续帧的 id 会变（omp 重发即新请求，
 *   omp-select-multi-checkbox.test.ts 的 ui-multi-1 → ui-multi-2），按 id 判会把
 *   同题误判成换题，勾选态与自定义文本在第一次勾选后就丢了。
 * - **不能用 title 比**：title 是引擎侧字段，对 select 可能是固定值（实测恒为
 *   'OMP'），两题会撞车；渲染出来的题干在 message（.ui-request-message）。
 * 题干与选项都相同才视为同一题——两题同时同题干又同选项，等于同一道题问两遍。
 *
 * 续帧的选项数可能因 omp 的 Other 追加而多一项，所以只比**可勾选项**的 label
 * 序列（剔除 Other 哨兵项与收卷行）。
 */
// previous 收 undefined：watch 首帧（immediate 之外）的旧值理论上可为
// undefined，签名写 | null 会在 vue-tsc 报 TS2345。
function isSameSelectQuestion(
  previous: OmpUiRequest | null | undefined,
  current: OmpUiRequest,
): boolean {
  if (previous?.kind !== 'select' || current.kind !== 'select') return false
  if (previous.selectionMarker !== current.selectionMarker) return false
  // 题干是题目身份：同题续帧只重发勾选态，题干不变；换题必然换题干
  if (previous.message !== current.message) return false
  const markable = (frame: OmpUiRequest) =>
    frame.options
      .filter((option) => option.label !== ASK_OTHER_LABEL && !isDoneRow(option.label))
      .map((option) => option.label)
  const before = markable(previous)
  const after = markable(current)
  return (
    before.length > 0 &&
    before.length === after.length &&
    before.every((label, index) => label === after[index])
  )
}

/** 多选链式收卷进行中：Other 文本已自动回填，等 omp 重发的 select 到达后自动收卷 */
const pendingMultiFinish = ref(false)
let pendingMultiFinishTimer: number | null = null

/**
 * 多选收卷：应答收卷行（selectDoneOption）的**原始 value**——omp 收到后按
 * 勾集计算答案并结束本题。
 *
 * 自定义文本非空且 omp 侧 Other 未勾时先走 Other 链：应答 Other → omp 发
 * input/editor 收文本（pendingCustomAnswer 由 watch 自动回填）→ omp 重发带
 * Other 勾的 select → watch 自动应答收卷值，用户点一次「确认」完成全部。
 * Other 已勾但本地文本又改过的场景不重发（omp 二次应答 Other = 取消勾选，
 * 重发有丢答案风险），按 omp 侧已存文本交卷。
 */
function confirmMultiSelectDone(): void {
  const current = queuedRequest.value
  if (current?.kind !== 'select') return
  const custom = selectCustomText.value.trim()
  if (custom && !isOptionChecked(ASK_OTHER_LABEL)) {
    pendingCustomAnswer.value = custom
    armLinger(current)
    pendingMultiFinish.value = true
    if (pendingMultiFinishTimer !== null) window.clearTimeout(pendingMultiFinishTimer)
    // 兜底：omp 意外没重发 select 时清掉，避免误收卷之后别的多选问卷
    pendingMultiFinishTimer = window.setTimeout(() => {
      pendingMultiFinish.value = false
      pendingMultiFinishTimer = null
    }, 3000)
    void props.session?.respondUi(current.id, { value: ASK_OTHER_LABEL })
    return
  }
  const done = selectDoneOption.value
  if (done) void props.session?.respondUi(current.id, { value: done.value })
}

function stopPendingMultiFinishTimer(): void {
  if (pendingMultiFinishTimer === null) return
  window.clearTimeout(pendingMultiFinishTimer)
  pendingMultiFinishTimer = null
}

function resumePendingMultiFinishTimer(): void {
  if (!pendingMultiFinish.value || pendingMultiFinishTimer !== null) return
  pendingMultiFinishTimer = window.setTimeout(() => {
    pendingMultiFinish.value = false
    pendingMultiFinishTimer = null
  }, 3000)
}

/** 该选项在 omp 侧是否已勾选（checkedIndices 对原始 options 的下标，按 label 映射回） */
function isOptionChecked(label: string): boolean {
  const current = request.value
  if (!current?.checkedIndices?.length) return false
  return current.checkedIndices.some((index) => current.options[index]?.label === label)
}

/** select 的自定义回答输入（选中 Other 后本应经二级 editor 弹窗输入的文本） */
const selectCustomText = ref('')

/**
 * 待自动应答的自定义文本：select 确认走 Other 分支时记下，紧接着到达的
 * editor 请求（omp 侧 `title:"Custom answer: …"`）由 watch 自动回填应答，
 * 二级弹窗不再出现。
 */
const pendingCustomAnswer = ref('')

const dialogSelector = '[role="dialog"], .my-dialog, .el-dialog'

/** document 级键盘只归当前弹层；ask 另允许焦点丢回 body 时接管。 */
function ownsDialogKeydown(
  event: KeyboardEvent,
  card: HTMLElement | null,
  allowBodyFallback = false,
): boolean {
  if (!card?.isConnected) return false
  const dialogRoot = card.closest(dialogSelector)
  if (!dialogRoot) return false
  const targetRoot =
    event.target instanceof Element ? event.target.closest(dialogSelector) : null
  if (dialogRoot === targetRoot) return true
  return (
    allowBodyFallback &&
    event.target === document.body &&
    ![...document.querySelectorAll(dialogSelector)].some((root) => root !== dialogRoot)
  )
}

/* ---------- select：纵向选项卡片 + 方向键/回车导航 ---------- */

/** 当前键盘高亮的选项下标（鼠标点击仍直接提交，不经这里） */
const selectIndex = ref(0)

/** 弹窗打开后把焦点落到选项组，方向键/回车才收得到 */
const selectGroup = ref<HTMLElement | null>(null)

/**
 * 焦点跟到新高亮项。焦点若留在容器上，Tab 序列与高亮会脱钩；但**不能**在
 * keydown 里直接 focus 后依赖浏览器补发 click（那是另一条提交路径），这里只
 * 同步焦点，提交仍由 Enter 分支或按钮原生激活完成。
 */
function focusActiveOption(): void {
  void nextTick(() => {
    selectGroup.value?.querySelectorAll<HTMLButtonElement>('.ui-request-card')[selectIndex.value]?.focus()
  })
}

/**
 * 方向键沿纵向排布走：↑/← 上一项，↓/→ 下一项。审批按钮是纵向卡片，只认 ↑/↓
 * 会让习惯左右键的用户以为键盘导航坏了；两种键都收，代价为零。
 *
 * 焦点在自定义输入框里一律放行：输入控件里 ←/→ 是移动光标、↑/↓ 是滚动，
 * 卡片若抢走这些键，用户就没法在文本里改字（2026-11-21 用户报：在自定义
 * 回答里按左右键跳到别的选项）。
 *
 * 监听挂在 document：EP 的 focus trap 在打开后把焦点放在对话框容器（`.el-dialog`）
 * 而不是我们的选项组，焦点位置不可控。实测（真实浏览器）焦点在容器时组件上的
 * keydown 根本收不到，箭头键完全没反应——这是「键盘不工作」的根因。
 */
function onSelectKeydown(event: KeyboardEvent): void {
  if (request.value?.kind !== 'select') return
  if (!ownsDialogKeydown(event, selectGroup.value)) return
  // 输入控件（自定义回答输入框 / secret 掩码框）：方向键归光标，不劫持。
  // Esc 仍放行到下面的分支——输入框没有 Esc 语义，Esc 永远是「放弃作答」
  if ((event.target as HTMLElement | null)?.closest('input, textarea') && event.key !== 'Escape') return
  const total = optionViews.value.length
  if (!total) return

  if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
    event.preventDefault()
    selectIndex.value = (selectIndex.value + 1) % total
    focusActiveOption()
  } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
    event.preventDefault()
    selectIndex.value = (selectIndex.value - 1 + total) % total
    focusActiveOption()
  } else if (event.key === 'Enter') {
    // 焦点在卡片上时放行原生激活（提交焦点项）；只有在别处按 Enter 才提交高亮项。
    // 一律提交高亮项就会「焦点在 Deny 上按 Enter，提交的是第 0 项 Approve」
    // （回归：ocr 第三轮审计 P1）
    if ((event.target as HTMLElement | null)?.closest('.ui-request-card')) return
    event.preventDefault()
    const option = optionViews.value[selectIndex.value]
    if (option) void confirmSelect(option.value)
  } else if (event.key === 'Escape') {
    // 对话框没有关闭按钮（dismissable=false），Esc 是唯一的放弃路径
    event.preventDefault()
    cancel()
  }
}

/** 选项集变化（换请求）后旧下标可能越界，收敛回第一项 */
watch(optionViews, (options) => {
  if (selectIndex.value >= options.length) selectIndex.value = 0
})

const inputValue = ref('')
const editorValue = ref('')

/* ---------- ask：多问题批量作答 ---------- */

/**
 * 每题一份草稿：选中项（按 option label 存）+ 自由文本。
 * 用 label 而非下标当键——omp 的应答契约就是 label 原文（AskAnswer.selectedOptions）。
 */
interface AskDraft {
  selected: string[]
  custom: string
  /** 已进入「自定义回答」态（输入框获得过焦点）。只用于高亮与超时判定 */
  customMode: boolean
}

const askDrafts = ref<Record<string, AskDraft>>({})

/** 当前呈现第几题（一次 ask 打包多题，界面上一次只呈现一题） */
const askPage = ref(0)

/** 为 ask 请求初始化草稿：单选预选 recommended，多选留空；翻页回到第一题 */
function resetAskDrafts(): void {
  const current = request.value
  const drafts: Record<string, AskDraft> = {}
  for (const question of current?.questions ?? []) {
    const recommended = question.recommended
    // 单选预选 recommended：推荐项就是「默认答案」，用户要改就点别的项或在第 4 项里输入。
    // 多选不预选：多选没有默认答案，预选等于替用户先答了一半。
    const preselected =
      !question.multi && recommended !== undefined && question.options[recommended]
        ? [question.options[recommended].label]
        : []
    drafts[question.id] = { selected: preselected, custom: '', customMode: false }
  }
  // 起表（幂等：表已在跑就不重启，见 startAskTimer）。resetAskDrafts 之后
  // [askDrafts, askPage] 的 watch 还会补触发一次，被那条幂等挡掉。
  askDrafts.value = drafts
  askPage.value = 0
  askHighlight.value = askInitialHighlight(0)
  // 打开即把焦点落到已选项：reka 默认聚焦第一个可聚焦元素（第一项），
  // 光标停在第一项时上下键看起来仍「从第一个开始」（2026-11-28 用户报）
  focusAskOption(askHighlight.value)
  // 新 ask = 新的一轮：上一张提问的「我自己选」意图不延续
  askTimerStopped.value = false
  startAskTimer()
}

/**
 * 某题的高亮起点：草稿里第一个已选项的下标（单选预选推荐项 / 多选已勾项）。
 * 没有已选项才回到第一项——否则上下键从第一项起步，推荐项在第 2 位时光标
 * 先跳到别处（2026-11-28 用户报）。
 */
function askInitialHighlight(page: number): number {
  const question = request.value?.questions?.[page]
  if (!question) return 0
  const chosen = askDrafts.value[question.id]?.selected[0]
  if (!chosen) return 0
  // Other 哨兵在 omp 的 options 末尾且不会进 draft.selected，直接用原始下标即可
  const index = question.options.findIndex((option) => option.label === chosen)
  return index < 0 ? 0 : index
}

/**
 * 取某题的草稿；缺少时**写回一份**再返回。
 *
 * 必须写回：模板里有 `v-model="askDraft(id).custom"`，若每次返回临时对象，输入内容会
 * 写进一个立刻被丢弃的对象里（表现为「打字没反应」）。正常路径由 resetAskDrafts 预建
 * 键，这里是防御——比如 omp 在响应途中补发问题清单时。
 */
function askDraft(id: string): AskDraft {
  const existing = askDrafts.value[id]
  if (existing) return existing
  const created: AskDraft = { selected: [], custom: '', customMode: false }
  askDrafts.value = { ...askDrafts.value, [id]: created }
  return created
}

/**
 * 点选：单选语义——点已选中项取消（用户想要空答案），点别的项替换。
 *
 * 多选问题也走这里：桌面端不提供勾选多个（要答多项请在自由输入框里用文字说明）。
 *
 * **点选项即清空自由文本**：互斥的两个答案只能留一个（ask 的答案契约里
 * custom 非空会整份替换选项答案——2026-11-12 用户报「无法修改选项」的根因）。
 * 不再就「清空文本」弹确认：点选项本身就是明确的切换意图，挡一道确认等于
 * 「选了自定义就换不动选项」（2026-11-21 用户报）。
 * 反向由 `focusAskCustom` 保证：输入框获得焦点即放弃已选项。
 */
function toggleAskOption(questionId: string, label: string): void {
  const draft = askDraft(questionId)
  draft.selected = draft.selected.includes(label) && draft.selected.length === 1 ? [] : [label]
  draft.custom = ''
  draft.customMode = false
  // 触发响应式（draft 是嵌套对象，替换整体引用最稳）
  askDrafts.value = { ...askDrafts.value, [questionId]: draft }
}

function isAskChosen(questionId: string, label: string): boolean {
  return askDraft(questionId).selected.includes(label)
}

/**
 * 自由输入框获得焦点 = 选中「自定义回答」这一项：已选选项让位。
 *
 * omp 侧校验 `!multi && (selected.length>1 || selected.length>0 && custom)` 直接抛
 * `is single-select but carries more than one answer`（实测 omp 18.8.4），两个都发
 * 会让整份响应被拒、用户答案全丢。
 *
 * 早先的做法是「选了选项就禁用输入框」，用户点不动输入框、要先取消选项，
 * 表现为「没法直接填自定义回答」（2026-11-16 用户报）。现在输入框始终可编辑，
 * 点进来（或 Tab 进来）就视为改选「自定义回答」，草稿里只留文本一条。
 */
function focusAskCustom(questionId: string): void {
  const draft = askDraft(questionId)
  if (draft.customMode && !draft.selected.length) return
  draft.selected = []
  draft.customMode = true
  // 触发响应式（draft 是嵌套对象，替换整体引用最稳）
  askDrafts.value = { ...askDrafts.value, [questionId]: draft }
}

/**
 * 键盘选中（空格 / 方向键落点）：设为该项。
 *
 * 与点击的 `toggleAskOption` 的差别只在「重复落同项」：点击已选中项是「取消选择」
 * （用户想要空答案），而键盘按空格重复落在同一项上应当保持选中——否则键盘用户
 * 连按两次空格就把答案清空了，没有任何提示。
 *
 * 同样清空自由文本（与 toggleAskOption 同一条互斥规则，见那边的说明）——
 * 键盘路径漏掉的话，鼠标与键盘会给出不同结果。
 */
function selectAskOption(questionId: string, label: string): void {
  const draft = askDraft(questionId)
  draft.selected = [label]
  draft.custom = ''
  draft.customMode = false
  askDrafts.value = { ...askDrafts.value, [questionId]: draft }
}

/**
 * 自由输入框里按 Enter = 确认本答案。
 *
 * 与点「继续 / 确认」同一条出口：非末题先翻页（本框的答案已写进草稿），
 * 末题走 confirmAsk。复用 askAdvance 而不是直接 confirmAsk——否则在第 2 题
 * 填内容按 Enter 会跳过剩余题目，omp 收齐 N 份答案的契约就被破坏了。
 */
function confirmAskCustom(): void {
  askAdvance()
}

/**
 * 组装一条答案。
 *
 * **单选必须二选一**：omp 服务端校验会抛 `is single-select but carries more than one
 * answer`（实测 omp 18.8.4：`if(!multi && (selected.length>1 || selected.length>0 && custom))`，
 * 两个都发会导致整份响应被拒、用户答案全丢。互斥由 `focusAskCustom`（聚焦输入框
 * 即放弃选项）与 `toggleAskOption`（点选项即清文本）在 UI 层保证，这里仍按
 * 「custom 非空则只发文本」防御一次。
 *
 * **多选一律按单选发**：桌面端不支持勾选多个选项（复选框形态会让「到底选了几个」
 * 在窄卡片上看不出来，且模型问多选时通常给的是短标签，组合选择很少见）。界面只让
 * 用户在选项里挑一个；要答多项，去自由输入框（第 4 项）里用文字说明。
 * omp 侧 multi 问题允许多个 selectedOptions，这里只发一个同样合法。
 */
function buildAnswer(question: { id: string }): OmpAskAnswer {
  const draft = askDraft(question.id)
  const custom = draft.custom.trim()
  // 有选项则只发选项，否则只发文本（两者互斥，同单选契约）
  return custom
    ? { id: question.id, selectedOptions: [], customInput: custom }
    : { id: question.id, selectedOptions: draft.selected.slice(0, 1) }
}

/**
 * 每题至少要有一个**可提交的**答案，否则提交按钮禁用。
 *
 * 只看 customMode 不够：聚焦输入框即改选「自定义回答」（见 focusAskCustom），
 * 但空文本发出去 omp 会拒（`Ask dialog response must carry N answers`），所以
 * 仍以「有选项 或 有文本」为准。聚焦空文本时行内高亮表达「选中的是自定义回答
 * 这一项」，按钮保持禁用，两者不矛盾——高亮说的是选中项，禁用说的是答案未成形。
 */
const askComplete = computed(() => {
  const questions = request.value?.questions ?? []
  if (!questions.length) return false
  return questions.every((question) => {
    const draft = askDraft(question.id)
    return draft.selected.length > 0 || draft.custom.trim().length > 0
  })
})

/**
 * omp 在 ask 工具侧追加的「自由回答」哨兵选项。
 *
 * 实测 cli.js 里 `Fci()` 用 `bM(display, [iJs, ...S$d])` 把 `Other (type your own)`
 * 追加进 options 展示列表，而 UI 模型里它是独立条目（`{kind:"other", optionIndex: void 0}`）
 * —— 即 omp 自己就不把它当普通选项。桌面端此前按 options 原样渲染，用户会看到一个
 * 英文选项按钮，点它只是「选中」，仍要去下方点自定义输入卡才能填内容，表现为
 * 「点一下还要二次操作」（2026-11-18 用户报）。
 *
 * 现在自定义回答就是一张常驻输入卡（见模板），这个哨兵项必须从选项序列里剔除，
 * 否则它既占一个编号、又提供不了任何选项语义。
 */
const ASK_OTHER_LABEL = 'Other (type your own)'

/** 当前页的那道题（界面上一次只呈现一题）；options 已剔除 omp 追加的 Other 哨兵项 */
const askCurrent = computed(() => {
  const question = (request.value?.questions ?? [])[askPage.value]
  if (!question) return null
  const options = question.options.filter((option) => option.label !== ASK_OTHER_LABEL)
  return options.length === question.options.length ? question : { ...question, options }
})

/** 还有下一题吗 */
const askHasNext = computed(() => askPage.value < (request.value?.questions?.length ?? 0) - 1)

/**
 * 倒计时剩余毫秒数。null = 本次 ask 不走超时（功能关闭 / 无推荐项可发）。
 *
 * 用「剩余毫秒 + 一个 1 秒 interval」而不是「到期时刻 + 计算差值」：
 * 页面失焦时浏览器会节流 interval，但剩余量是本地单调递减的，不会因为
 * 节流跳过一整段——顶多少走几拍，不会提前或延后一个量级。
 */
const askRemainingMs = ref<number | null>(null)
let askTimer: number | null = null

let askResumeMs: number | null = null
let askResumeKey = ''

/**
 * 用户已主动终止本次倒计时（点了倒计时行里的「我自己选」）。
 *
 * 必须挡住 startAskTimer 的每一条入口：停表后用户若改选回推荐项，
 * `[askDrafts, askPage]` 的 watch 会补一次起表，倒计时又回来了——那等于把
 * 用户「不用推荐项替我提交」的明确意图撤销掉。新 ask 请求进来时由
 * resetAskDrafts 清零（新提问是新的一轮）。
 */
const askTimerStopped = ref(false)

/**
 * 本次 ask 是否已经因为超时提交过。
 *
 * 用来把「从没起过表」和「起过又停了」区分开：归零后 askRemainingMs 回到 null，
 * 若只看它就会把「已自动作答」误显示成「本题没有推荐项」——答案都发出去了，
 * 再说一句等用户选择是错的。提交后对话框本身也会被 omp 收走，这只是兜底。
 * 用 ref 而非裸变量：askTimeoutBlocked 要依赖它的变化重算。
 */
const askAutoAnswered = ref(false)

/**
 * 倒计时文案（mm:ss）。null = 本次 ask 不显示倒计时。
 *
 * 与设置项的解耦点：这里只读 `askRemainingMs`，功能是否开启、时长多少都由
 * startAskTimer 决定——界面不重复实现一遍「该不该显示」的判定，两边不会打架。
 */
const askCountdownText = computed(() => {
  const left = askRemainingMs.value
  if (left === null) return null
  const total = Math.max(0, Math.ceil(left / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
})

/** 剩余 30 秒内切换成紧迫文案（颜色也变，见样式） */
const askCountdownUrgent = computed(() => (askRemainingMs.value ?? 0) <= 30_000)

/**
 * 超时开着、但当前 ask 无法自动作答 → 提示用户「不会自动提交」。
 *
 * 只在**从来没起过表**时为真：起过又停（用户改过答案、或已自动提交）说明题本身
 * 是有推荐项的，那句话会是错的提示。用户改过答案时正确表现就是什么都不显示——
 * 所以这里只判「缺 recommended」这一种原因，不判「用户改过答案」。
 */
const askTimeoutBlocked = computed(() => {
  if (askAutoAnswered.value) return false
  // 用户主动点了「我自己选」：换成另一句说明，不能复用「没有推荐项」那句——
  // 本题明明有推荐项，那句话会给出错误原因。
  if (askTimerStopped.value) return false
  if (request.value?.kind !== 'ask' || askRemainingMs.value !== null) return false
  if (!askTimeoutSettings().enabled) return false
  const questions = request.value?.questions ?? []
  return questions.some(
    (question) => question.recommended === undefined || question.options[question.recommended] === undefined,
  )
})

/**
 * 用户主动停表后的说明行（「已停，等你选」）。与上面的「没有推荐项」互斥，
 * 一次只显示一种「为什么没有倒计时」。
 */
const askTimeoutStoppedText = computed(() => {
  if (!askTimerStopped.value) return false
  if (request.value?.kind !== 'ask') return false
  // 已自动提交过就不再显示：答案都发出去了，还叫用户选是错的
  return !askAutoAnswered.value
})

/** 键盘高亮的选项下标（与「已选中」是两件事，见 onAskKeydown） */
const askHighlight = ref(0)

/** 选项组 DOM（↑↓ 移动后把焦点落到高亮项，屏幕阅读器才跟得上） */
const askOptionGroup = ref<HTMLElement | null>(null)

/** ask 卡片根节点：document 级键盘监听用它把按键限定在本对话框内 */
const askCard = ref<HTMLElement | null>(null)

/* ---------- ask 超时自动作答 ---------- */

/**
 * 整份答案能否全部按推荐项发出。
 *
 * 逐题判定而不是只看第一题：一次 ask 打包多题，任一题没有 recommended
 * 就不能自动提交——omp 会拒绝空 answers（`must carry N answers`），
 * 而替用户猜一个选项比不猜更糟。
 *
 * 多选题也算：桌面端本来就把 multi 当单选呈现、只发一个 selectedOptions
 * （见 buildAnswer 的注释），推荐项对它同样成立。
 *
 * 单选预选 recommended 时草稿已带着那一项（见 resetAskDrafts），所以判定条件是
 * 「没有自行输入过」而不是「没有选中过」：预选的那一项本来就是推荐项，照它提交
 * 与用户手动确认同结果。真正的排除项是**用户改过答案**——选了别的选项、或敲了
 * 自由文本——那说明推荐项不是他要的，超时再按推荐发就是覆盖用户的明确选择。
 */
function canAutoAnswerAll(): boolean {
  const questions = request.value?.questions ?? []
  if (!questions.length) return false
  return questions.every((question) => {
    const recommended = question.recommended
    if (recommended === undefined || question.options[recommended] === undefined) return false
    const draft = askDraft(question.id)
    // 已改选「自定义回答」→ 推荐项不再是他的答案，哪怕还没敲字
    if (draft.customMode) return false
    // 用户自己敲了文本 → 不用推荐项
    if (draft.custom.trim().length > 0) return false
    // 选了别的选项（或取消了预选）→ 不用推荐项
    return draft.selected.length === 0 || draft.selected[0] === question.options[recommended]?.label
  })
}

/** 停表并清空倒计时（请求切换 / 用户已作答 / 组件卸载） */
function stopAskTimer(): void {
  if (askTimer !== null) {
    window.clearInterval(askTimer)
    askTimer = null
  }
  askResumeMs = null
  askResumeKey = ''
  askRemainingMs.value = null
}

/**
 * 用户点了倒计时行里的「我自己选」：本次 ask 停表，之后不再自动提交。
 *
 * 与 stopAskTimer 的区别只有一个 `askTimerStopped` 标记：它让「改选回推荐项」
 * （watch 会补起表）与「设置页改了开关/时长」（watch 会重起表）都不再把倒计时
 * 召回来，同时让倒计时行就地换成一句「已停，等你选」。新 ask 请求进来时
 * resetAskDrafts 会清掉它。
 */
function stopAskTimerByUser(): void {
  stopAskTimer()
  askTimerStopped.value = true
}

/**
 * 起表。功能关闭、当前不是 ask、或存在无推荐项的题时都不起——
 * 后两者让倒计时根本不显示，用户不会看到一个「到点了却不执行」的计时器。
 *
 * 幂等：表已在跑时直接返回。`[askDrafts, askPage]` 的 watch 会在
 * resetAskDrafts 之后补触发一次（Vue 的 flush pre 是微任务），靠这条挡住，
 * 不会把用户已经看过的剩余时间冲回整段。
 */
function startAskTimer(): void {
  if (!active.value) return
  if (askTimer !== null) return
  // 用户已主动停表（「我自己选」）：本次 ask 不再起表，否则改选回推荐项或
  // 去设置页改开关都会把倒计时召回来，等于撤销用户的明确意图。
  if (askTimerStopped.value) return
  const current = queuedRequest.value
  if (current?.kind !== 'ask') return
  const { enabled, minutes: rawMinutes } = askTimeoutSettings()
  if (!enabled || !canAutoAnswerAll()) return
  const currentKey = current.id
  if (askResumeKey !== currentKey) askResumeMs = null
  const minutes = Math.min(
    Math.max(rawMinutes, ASK_TIMEOUT_MINUTES_MIN),
    ASK_TIMEOUT_MINUTES_MAX,
  )
  askResumeKey = currentKey
  askRemainingMs.value = askResumeMs ?? minutes * 60_000
  askResumeMs = null
  // 新起一张表 = 本次 ask 还没自动作答过（新请求进来时 resetAskDrafts 也会走到这）
  askAutoAnswered.value = false
  askTimer = window.setInterval(() => {
    if (!active.value) return
    const left = (askRemainingMs.value ?? 0) - 1000
    if (left > 0) {
      askRemainingMs.value = left
      return
    }
    stopAskTimer()
    askAutoAnswered.value = true
    submitAskByRecommended()
  }, 1000)
}

/**
 * 超时动作：按各题推荐项组装整份答案并提交。
 *
 * 只发 selectedOptions，不带 customInput——omp 的单选校验会拒绝双答案
 * （`is single-select but carries more than one answer`），见 buildAnswer 的注释。
 */
function submitAskByRecommended(): void {
  const current = queuedRequest.value
  if (current?.kind !== 'ask' || !current.questions?.length) return
  const answers: OmpAskAnswer[] = current.questions.map((question) => {
    const recommended = question.recommended ?? 0
    const option = question.options[recommended]
    return { id: question.id, selectedOptions: option ? [option.label] : [] }
  })
  void props.session?.respondUi(current.id, { answers })
}

/**
 * 用户每动一次（点选项 / 打字 / 翻页）就重新起表：超时从「最后一次操作」算。
 * startAskTimer 幂等，resetAskDrafts 之后补触发的那次不会冲掉已显示的时间。
 */
watch([askDrafts, askPage], () => {
  if (request.value?.kind !== 'ask') return
  startAskTimer()
})

/**
 * 用户改了答案（选了别的项 / 敲了文本）就停表。
 *
 * 不能只靠起表侧的判定：表一旦跑起来，用户后续的选择不会自动收回它——
 * 归零时仍会按推荐项提交，把用户明确的答案覆盖掉。这里盯住「还能不能自动答」，
 * 一旦不能就停表并把剩余量清成 null，倒计时行随之切换成说明文案。
 */
watch(
  () => canAutoAnswerAll(),
  (canAuto) => {
    if (canAuto || request.value?.kind !== 'ask') return
    stopAskTimer()
  },
)

/**
 * 设置页改了开关或时长 → 重起表。
 *
 * 用户可能在弹窗开着的时候去设置页改时长（双屏、或先开了设置再回来），
 * 不起表的话新时长对当前这个弹窗不生效，表现为「改了没用」。
 *
 * 同样惰性取 store：没有 pinia 时监听一组常量，永不触发，也不会挂。
 */
watch(
  () => {
    const { enabled, minutes } = askTimeoutSettings()
    return [enabled, minutes]
  },
  () => {
    if (request.value?.kind !== 'ask') return
    stopAskTimer()
    startAskTimer()
  },
)

const active = ref(true)
onDeactivated(() => {
  active.value = false
  pauseAskTimer()
  stopLingerTimer()
  stopPendingMultiFinishTimer()
})
onActivated(() => {
  active.value = true
  resumeLingerTimer()
  resumePendingMultiFinishTimer()
  if (queuedRequest.value?.kind === 'ask') startAskTimer()
})
onBeforeUnmount(() => {
  active.value = false
  stopAskTimer()
  stopLingerTimer()
  stopPendingMultiFinishTimer()
})

function pauseAskTimer(): void {
  if (askTimer === null) return
  window.clearInterval(askTimer)
  askTimer = null
  askResumeKey = queuedRequest.value?.kind === 'ask' ? queuedRequest.value.id : askResumeKey
}

/**
 * 把焦点落到第 index 个选项上。
 *
 * 选项本身是 button（直接 focus 它）。自由输入框不是高亮序列成员（见
 * onAskKeydown 的说明），这里只搬选项焦点——选择器因此要排除 `.ask-option--custom`
 * （它同样带 `.ask-option` 类，但排在最后且不参与 ↑↓ 序列）。
 */
function focusAskOption(index: number): void {
  void nextTick(() => {
    const nodes = askOptionGroup.value?.querySelectorAll<HTMLElement>('.ask-option:not(.ask-option--custom)')
    const node = nodes?.[index]
    if (!node) return
    const focusable = node.tagName === 'BUTTON' ? node : node.querySelector<HTMLElement>('input')
    focusable?.focus()
  })
}

/**
 * 「继续」在非末题上是「下一题」，在末题上是「提交」。
 *
 * 末题提交前必须过 `askComplete`：每题都得有答案，少一个 omp 就拒掉整份
 * （`Ask dialog response must carry N answers`）。这条检查不能只挂在按钮的
 * disabled 上——Enter 键走的是同一个函数，绕过了按钮禁用态。
 *
 * 翻页后必须把焦点搬回选项序列（首项）：翻页前的焦点持有者（选项按钮 / 翻页
 * 按钮 / 页脚按钮）会随 v-if 重渲染被销毁或留在原页脚，焦点掉到 body 或停在
 * 一个不属于新题目的按钮上。此时后续按键的目标既不在选项序列、也不在输入框，
 * onAskKeydown 的按钮豁免与「同一个 .el-dialog」归属判定都会放行——表现就是
 * 「第 1 题按 Enter 确认后，第 2 题上下键失灵」。搬焦点同时让屏幕阅读器
 * 跟着高亮项走（↑↓ 原本就依赖焦点搬运，见 focusAskOption）。
 */
function askAdvance(): void {
  if (askHasNext.value) {
    askPage.value += 1
    askHighlight.value = askInitialHighlight(askPage.value)
    focusAskOption(askHighlight.value)
    return
  }
  if (!askComplete.value) return
  confirmAsk()
}

/** 翻页按钮（上一题 / 下一题）：翻完同样要把焦点搬回新题的选项序列 */
function askGoPage(delta: number): void {
  const next = askPage.value + delta
  if (next < 0 || next >= (request.value?.questions?.length ?? 0)) return
  askPage.value = next
  askHighlight.value = askInitialHighlight(askPage.value)
  focusAskOption(askHighlight.value)
}

/**
 * 键盘：↑↓ 移动高亮，空格选中高亮项，Enter 推进（下一题 / 提交），Esc 忽略。
 *
 * 三条约定，各自对应一种输入设备，互不打架：
 * - **↑↓ 移动即选中**（改 `askHighlight` 并写草稿）。用户要的是「光标走到哪，
 *   哪个就是我的答案」——高亮与选中分成两套视觉时，界面会出现「光标在 3、
 *   绿色还在 1」的割裂。单选问题下两者本就该一致，方向键一并写草稿最直白。
 * - **空格 = 选中高亮项**（与方向键同语义，保留给「停在原地想再确认一次」的场景）。
 * - **Enter = 推进**，与页脚「继续」按钮同一语义。若 Enter 也用来选中，
 *   焦点停在某个选项上时按两下就会把刚选的那项又切掉（双击陷阱）。
 *
 * **高亮序列只含选项**：自由输入框不是序列成员（v1.62.0 曾把它算成第 4 项，
 * 方向键要循环到它、Enter/空格要替它聚焦，键盘路径随之多出两条分支）。它现在
 * 始终可编辑、Tab 可达，直接打字即切到「自定义回答」——但方向键仍只在选项间走，
 * 想写字就 Tab 进输入框，不靠方向键把焦点搬进文本框。
 *
 * **焦点在输入框里时一律放行**：自由回答框是输入控件，↑↓ 是移动光标、
 * Enter 是确认输入。卡片若抢走这些键，用户就没法正常打字。
 *
 * 监听挂在 document（见挂载处注释）：EP focus trap 打开后把焦点放在
 * `.el-dialog` 容器上，卡片自身收不到 keydown。
 */
function onAskKeydown(event: KeyboardEvent): void {
  const question = askCurrent.value
  if (!question) return
  // 焦点多数时候落在弹窗容器上，那是卡片的祖先而非后代，只能比对弹窗根。
  // 翻页销毁焦点持有者后焦点可能丢回 body；仅在没有其他弹层时接管，
  // 保留这条 body 兜底，但绝不串到叠在 ask 之上的弹窗。
  if (!ownsDialogKeydown(event, askCard.value, true)) return
  const options = question.options
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  // 输入控件：方向键归光标、Enter 归输入，不劫持
  if (target.closest('input, textarea')) return
  // 翻页与页脚按钮：方向键与空格交给原生激活（否则空格会被我们改成「选中选项」）。
  // **Esc 例外**：这些按钮没有 Esc 语义，焦点停在它们上面时 Esc 仍是「放弃作答」，
  // 早先把按钮整类豁免掉，Esc 跟着一起失灵（翻页后焦点落在页脚按钮上时尤其明显）。
  if (target.closest('button') && !(target.closest('.ask-option') || event.key === 'Escape')) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!options.length) return
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const next = (askHighlight.value + delta + options.length) % options.length
    askHighlight.value = next
    focusAskOption(next)
    // 移动即选中：绿色跟着光标走，不留在默认项上（用户报「光标在 3、绿底还在 1」）。
    const label = options[next]?.label
    if (label) selectAskOption(question.id, label)
    return
  }
  if (event.key === ' ') {
    if (!options.length) return
    event.preventDefault()
    const label = options[askHighlight.value]?.label
    if (label) selectAskOption(question.id, label)
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    askAdvance()
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    cancel()
  }
}

/** form 表单容器：焦点不在选项卡片上时，方向键从第一个 choice 组开始接管 */
const formCard = ref<HTMLElement | null>(null)

/**
 * form 分支的方向键（omp 19.1+ 把提问改成 HTML 表单，选项是 role=radio /
 * checkbox 的 button，浏览器不给这类按钮方向键语义，用户报「上下键切不动选项」）。
 *
 * ↑↓ 在同一个 choice 组内移动焦点；单选组移动即选中（与 ask 分支「↑↓ 移动即
 * 选中」一致），多选组只搬焦点——移动即勾选会顺手改掉用户已勾的项。
 * 焦点不在任何选项上时（reka-ui 打开弹窗后把焦点放在内容容器）从第一组开始，
 * 输入框与页脚按钮里的方向键放行：那边 ↑↓ 有原生语义。
 */
function onFormKeydown(event: KeyboardEvent): void {
  if (request.value?.kind !== 'form') return
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  if (!ownsDialogKeydown(event, formCard.value)) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    cancel()
    return
  }
  if (event.key === 'Enter') {
    // 输入控件：Enter 是输入/换行，不劫持
    if (target.closest('input, textarea, select')) return
    const card = target.closest<HTMLElement>('.ui-request-card')
    // booldeck 卡片按钮：Enter 只做原生选择（选中 yes/no），不推进/提交整份
    if (card?.closest('.form-deck-card')) return
    // 多选卡片：Enter 保留原生切换勾选（多选要能连续勾多项），
    // 交卷走页脚按钮或焦点在空白处按 Enter
    if (card?.getAttribute('role') === 'checkbox') return
    // 单选卡片：若同页下方还有独立题目分区，先移焦到本页下一题；处于本页末题时再推进下一页或提交
    if (card) {
      event.preventDefault()
      cancelFocusFormChecked()
      card.click()
      const currentSection = card.closest<HTMLElement>('.form-section')
      const nextSection = currentSection?.nextElementSibling
      if (nextSection instanceof HTMLElement && nextSection.classList.contains('form-section')) {
        const focusTarget =
          nextSection.querySelector<HTMLElement>('.ui-request-card[aria-checked="true"]') ??
          nextSection.querySelector<HTMLElement>('.ui-request-card, input, textarea')
        if (focusTarget) {
          focusTarget.focus()
          return
        }
      }
      formAdvance()
      return
    }
    // 页脚按钮（取消 / 上一页 / 下一页 / 确认）保留原生激活
    if (target.closest('button')) return
    event.preventDefault()
    formAdvance()
    return
  }
  if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    if (formPages.value.length <= 1 || target.closest('input, textarea, select')) return
    event.preventDefault()
    formGoPage(event.key === 'ArrowRight' ? 1 : -1)
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  if (target.closest('input, textarea, select')) return
  const card = target.closest<HTMLElement>('.ui-request-card')
  if (!card && target.closest('button')) return
  const group =
    card?.closest<HTMLElement>('.ui-request-options--cards') ??
    formCard.value?.querySelector<HTMLElement>('.ui-request-options--cards')
  if (!group) return
  const nodes = [...group.querySelectorAll<HTMLButtonElement>('.ui-request-card')].filter(
    (node) => !node.disabled,
  )
  if (!nodes.length) return
  event.preventDefault()
  const step = event.key === 'ArrowDown' ? 1 : -1
  const index = card ? nodes.indexOf(card as HTMLButtonElement) : -1
  let next: HTMLButtonElement | undefined
  if (index >= 0) {
    next = nodes[(index + step + nodes.length) % nodes.length]
  } else {
    // 焦点不在选项上：从已选中项起步（单选取选中项，多选取第一个已勾项），
    // 组内没有选中项才 ↓ 第一项 / ↑ 末项——从第一项起步会让推荐项在第 2 位时
    // 光标先跳到别处（2026-11-28 用户报）
    next = nodes.find((node) => node.getAttribute('aria-checked') === 'true')
    if (!next) next = step > 0 ? nodes[0] : nodes[nodes.length - 1]
  }
  if (!next) return
  next.focus()
  // 单选组移动即选中；无当前项（焦点在容器上）时也按落点选中，否则从推荐项
  // 切走要按两次 ↓（第一次只搬焦点、不换答案）
  if ((card ?? next).getAttribute('role') === 'radio') next.click()
}

function confirmAsk(): void {
  const current = queuedRequest.value
  if (!current?.questions?.length) return
  const answers: OmpAskAnswer[] = current.questions.map(buildAnswer)
  void props.session?.respondUi(current.id, { answers })
}

/* ---------- form：omp 19.1.0+ 的 ask 工具（单个 HTML 表单） ---------- */

/**
 * 每字段一份草稿：choice 存选中值（单选一个 / 多选多个），text 存输入值。
 * 初值 = HTML 里的 checked/selected/value（模型的推荐答案），与 omp 超时
 * 提交的 defaults 同源（YSp 校验对「缺字段」用默认值兜，这里显式带上等价）。
 *
 * **必须在下面那个 `watch(request, …, { immediate: true })` 之前声明**：
 * 那个 watch 首帧就会调 resetFormDrafts，而 const 在 setup 同步顺序里是
 * TDZ——放后面首帧直接 `Cannot access 'formDrafts' before initialization`。
 */
interface FormDraft {
  choice: string[]
  text: string
  /** choice 组的「自定义回答」文本（omp 侧为 Other 自由条目，仅 field.other 时有值） */
  custom: string
}

const formDrafts = ref<Record<string, FormDraft>>({})
/** booldeck 选择：card name → true/false；缺键 = 跳过（不提交） */
const deckChoices = ref<Record<string, boolean>>({})
const formPage = ref(0)

const formSections = computed<OmpFormSection[]>(() => request.value?.form?.sections ?? [])
const formDeckCards = computed(() => request.value?.form?.deck?.cards ?? [])
const formHasSections = computed(() => formSections.value.length > 0)
const formHasContent = computed(() => formHasSections.value || formDeckCards.value.length > 0)
const formPages = computed<FormPageUnit[][]>(() => paginateFormSections(formSections.value))
const formTotalUnits = computed(() => formPages.value.reduce((sum, page) => sum + page.length, 0))
const formCurrentPageUnits = computed<FormPageUnit[]>(() => formPages.value[formPage.value] ?? [])
const formHasNext = computed(() => formPage.value < formPages.value.length - 1)

function formGoPage(delta: number): void {
  const next = formPage.value + delta
  if (next < 0 || next >= formPages.value.length) return
  formJumpPage(next)
}

function formJumpPage(pageIndex: number): void {
  if (pageIndex < 0 || pageIndex >= formPages.value.length) return
  formPage.value = pageIndex
  void nextTick(() => {
    const scroller = formCard.value?.closest<HTMLElement>('.my-dialog__body')
    if (scroller) scroller.scrollTop = 0
    focusFormChecked()
  })
}

function formAdvance(): void {
  if (formHasNext.value) {
    formGoPage(1)
    return
  }
  confirmForm()
}

function resetFormDrafts(): void {
  formPage.value = 0
  deckChoices.value = {}
  const drafts: Record<string, FormDraft> = {}
  for (const section of formSections.value) {
    for (const field of section.fields) {
      if (field.kind === 'choice') {
        const preselected = field.options.filter((option) => option.checked && !option.disabled)
        // checkbox 语义允许默认勾多项；radio 的 HTML 也可能误标多个 checked，
        // 单选只留第一个（浏览器同款行为）
        drafts[field.name] = {
          choice: field.multi
            ? preselected.map((option) => option.value)
            : preselected.slice(0, 1).map((option) => option.value),
          text: '',
          custom: '',
        }
      } else {
        drafts[field.name] = { choice: [], text: field.value, custom: '' }
      }
    }
  }
  formDrafts.value = drafts
}

/* ---------- form 插图：http/data 直渲，本地读图，内联 SVG 转图片文档 ---------- */

/** `sectionIndex:mediaIndex` → 可渲染的图片 URL */
const formMediaUrls = ref<Record<string, string>>({})
const mediaPreviewOpen = ref(false)
const mediaPreviewUrls = ref<string[]>([])
const mediaPreviewIndex = ref(0)
const mediaPreviewTrigger = shallowRef<HTMLElement | null>(null)
/** 解析批次号：快速切换表单时丢弃上一批的异步结果 */
let mediaRun = 0

function mediaKey(sectionIndex: number, mediaIndex: number): string {
  return `${sectionIndex}:${mediaIndex}`
}

function deckMediaKey(cardIndex: number, mediaIndex: number): string {
  return `deck:${cardIndex}:${mediaIndex}`
}

/**
 * `<img src>` 的本地路径：file: URL 与相对路径都归一到文件系统路径。
 * 相对路径按会话 cwd 展开；没有 cwd（远程端替身）返回空串，由调用方降级。
 */
function localMediaPath(src: string): string {
  let raw = src
  if (/^file:\/\//i.test(raw)) {
    raw = raw.replace(/^file:\/\//i, '')
    if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1)
  }
  try {
    raw = decodeURIComponent(raw)
  } catch {
    // 非法百分号编码：保留原样，让 Rust 侧报「文件不存在」
  }
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('/') || raw.startsWith('\\\\')) return raw
  const cwd = props.session?.cwd?.trim()
  if (!cwd) return ''
  return `${cwd.replace(/[\\/]+$/, '')}/${raw}`
}

/**
 * 内联 SVG → data URL。用 `<img>` 渲染而不是 v-html：浏览器把 SVG 图片文档
 * 按静态图片处理，脚本不执行、外部资源不加载；下面的正则只做纵深防御
 * （移除 script / foreignObject / 事件属性），不作为安全边界。
 */
function svgDataUrl(markup: string): string {
  const cleaned = markup
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(cleaned)}`
}

/** 单张表单插图 → 可渲染 URL（http/data 直用、svg 转 data URL、本地文件经命令代理读） */
async function resolveMediaUrl(item: OmpFormMedia): Promise<string | undefined> {
  if (item.kind === 'svg') return svgDataUrl(item.markup)
  if (/^(data:|https?:)/i.test(item.src)) return item.src
  // 其他协议（ftp: 等）不加载；file: 与相对路径走本地读取。
  // 不按 isTauriRuntime 拦截：远程端没有 cwd 时相对路径已被 localMediaPath 拒绝，
  // 绝对路径仍可经命令代理（read_image_file 在远程策略里是 read）读到。
  if (/^[a-z][a-z0-9+.-]*:/i.test(item.src) && !/^file:/i.test(item.src)) return undefined
  const path = localMediaPath(item.src)
  if (!path) return undefined
  try {
    const file = await readImageFile(path)
    return `data:${file.mimeType};base64,${file.data}`
  } catch {
    // 文件不存在/过大/不是图片：模板按「未加载」占位
    return undefined
  }
}

async function resolveFormMedia(): Promise<void> {
  const run = ++mediaRun
  const urls: Record<string, string> = {}
  const sections = formSections.value
  for (let sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
    const media = sections[sectionIndex].media
    for (let mediaIndex = 0; mediaIndex < media.length; mediaIndex++) {
      const url = await resolveMediaUrl(media[mediaIndex])
      if (url) urls[mediaKey(sectionIndex, mediaIndex)] = url
    }
  }
  for (let cardIndex = 0; cardIndex < formDeckCards.value.length; cardIndex++) {
    const media = formDeckCards.value[cardIndex].media
    for (let mediaIndex = 0; mediaIndex < media.length; mediaIndex++) {
      const url = await resolveMediaUrl(media[mediaIndex])
      if (url) urls[deckMediaKey(cardIndex, mediaIndex)] = url
    }
  }
  if (run !== mediaRun) return
  formMediaUrls.value = urls
}

function clearFormMedia(): void {
  mediaRun += 1
  formMediaUrls.value = {}
  mediaPreviewOpen.value = false
}

/**
 * 弹窗打开后把焦点落到第一个已选中项（单选 = 预选推荐项，多选 = 第一个已勾项）。
 *
 * reka 的 Dialog 打开时会把焦点放在第一个可聚焦元素（即第一个选项卡片），
 * 光标停在第一项而不是推荐/已勾的那项，上下键看起来「从第一个开始」
 * （2026-11-28 用户报）。rAF 晚于 reka 的聚焦，避免被它覆盖。
 */
let focusFormRaf: number | null = null
let focusFormGen = 0

function cancelFocusFormChecked(): void {
  focusFormGen += 1
  if (focusFormRaf !== null) {
    window.cancelAnimationFrame(focusFormRaf)
    focusFormRaf = null
  }
}

function focusFormChecked(): void {
  cancelFocusFormChecked()
  const gen = focusFormGen
  void nextTick(() => {
    if (gen !== focusFormGen) return
    focusFormRaf = window.requestAnimationFrame(() => {
      focusFormRaf = null
      if (gen !== focusFormGen) return
      const node = formCard.value?.querySelector<HTMLElement>('.ui-request-card[aria-checked="true"]')
      node?.focus()
    })
  })
}

function openMediaPreviewUrls(urls: string[], target: number, trigger: EventTarget | null): void {
  if (!urls.length || !(trigger instanceof HTMLElement)) return
  mediaPreviewUrls.value = urls
  mediaPreviewIndex.value = target
  mediaPreviewTrigger.value = trigger
  mediaPreviewOpen.value = true
}

function openMediaPreview(sectionIndex: number, mediaIndex: number, trigger: EventTarget | null): void {
  const media = request.value?.form?.sections[sectionIndex]?.media ?? []
  const urls: string[] = []
  let target = 0
  for (let index = 0; index < media.length; index++) {
    const url = formMediaUrls.value[mediaKey(sectionIndex, index)]
    if (!url) continue
    if (index === mediaIndex) target = urls.length
    urls.push(url)
  }
  openMediaPreviewUrls(urls, target, trigger)
}

function openDeckMediaPreview(cardIndex: number, mediaIndex: number, trigger: EventTarget | null): void {
  const media = formDeckCards.value[cardIndex]?.media ?? []
  const urls: string[] = []
  let target = 0
  for (let index = 0; index < media.length; index++) {
    const url = formMediaUrls.value[deckMediaKey(cardIndex, index)]
    if (!url) continue
    if (index === mediaIndex) target = urls.length
    urls.push(url)
  }
  openMediaPreviewUrls(urls, target, trigger)
}

// immediate：组件挂载时队列头可能已是 notify/open_url（用户离开工作台期间 omp 发来请求、
// 或切换任务重挂组件），不立即处理会永不应答并卡死整个 UI 请求队列
watch(request, (current, previous) => {
  if (!current) {
    clearFormMedia()
    return
  }
  if (current.kind === 'input') inputValue.value = ''
  if (current.kind === 'editor') editorValue.value = ''
  if (current.kind === 'ask') resetAskDrafts()
  if (current.kind === 'form') {
    resetFormDrafts()
    focusFormChecked()
    void resolveFormMedia()
  } else {
    clearFormMedia()
  }
  // ask/form 之外不接超时：停掉上一个 ask 的表，否则倒计时会在别的弹窗上
  // 继续跑并替用户提交一份早已失效的答案。
  if (current.kind !== 'ask') stopAskTimer()
  // select 换题（多选问卷逐题发帧）才清空自定义文本：同题续帧（勾选后重发）
  // 保留——那是 omp 的轮询协议帧，不是新的一题
  if (current.kind === 'select' && !isSameSelectQuestion(previous, current)) {
    selectCustomText.value = ''
  }
  if (current.kind === 'notify') {
    notify({ title: current.title, message: current.message, type: 'info' })
    void props.session?.respondUi(current.id, { confirmed: true })
  }
  if (current.kind === 'open_url') {
    const session = props.session
    const requestId = current.id
    // 缺 url 也必须应答：既不弹窗也不应答会让这个请求永远占着队列头，
    // 之后 omp 发来的所有 UI 请求全部堵在后面
    if (!current.url) {
      void session?.respondUi(requestId, { cancelled: true })
      return
    }
    const url = current.url
    // URL 协议由 Rust open_url 校验；辅助 WebView 不直接获得浏览器导航能力。
    void openExternalUrl(url).then(
      () => {
        void session?.respondUi(requestId, { confirmed: true })
      },
      () => {
        void session?.respondUi(requestId, { cancelled: true })
      },
    )
  }
}, { immediate: true })

/**
 * 弹窗打开后把焦点落到选项组，方向键/回车才收得到。
 *
 * `immediate`：会话带着一条 select 起步时（恢复的历史会话、定时任务起的会话），
 * `request` 在挂载前就已有值——没有 immediate 这个 watch 永不触发，initialIndex
 * 也就永远不生效（此前这里写死 `= 0`，与 selectIndex 的默认值相同，bug 被掩盖）。
 */
watch(
  request,
  (current, previous) => {
    if (current?.kind !== 'select') return
    // 同题续帧（omp 勾选后重发的多选帧）：键盘高亮与焦点原地保留，
    // 不清零、不抢焦点——「又从第一个开始」正是这里的重置造成的
    if (isSameSelectQuestion(previous, current)) return
    // initialIndex：调用方建议的初始焦点（如审批框默认落在允许项）。越界或缺失
    // 都按 0——夹到末项会把「引擎指向一个已不存在的选项」伪装成正常焦点。
    const suggested = current.initialIndex
    selectIndex.value = suggested !== undefined && suggested < optionViews.value.length ? suggested : 0
    void nextTick(() => selectGroup.value?.focus())
  },
  { immediate: true },
)

/**
 * 键盘与 Esc 都挂 document：对话框内焦点由 EP focus trap 决定，落在容器/卡片/
 * 底部按钮都有可能，组件级监听收不全。只在 select 请求在队首时生效。
 */
onMounted(() => document.addEventListener('keydown', onSelectKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onSelectKeydown))

/**
 * ask 的键盘同样挂 document。
 *
 * 根因：EP 的 focus trap 用 `focus-start-el: "container"`，弹窗打开后焦点落在
 * `.el-dialog`（tabindex=-1 的容器）而不是卡片上——卡片上的 `@keydown` 只在
 * 卡片自身或其子元素持有焦点时才触发，于是「窗口打开后按 ↑↓/Enter 毫无反应」。
 * select 分支早因同一根因改挂 document（见 onSelectKeydown 的注释），ask 漏改。
 * onAskKeydown 内部按「同一个 .el-dialog」收敛，不会串到叠在 ask 之上的别的弹窗。
 */
onMounted(() => document.addEventListener('keydown', onAskKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onAskKeydown))

onMounted(() => document.addEventListener('keydown', onFormKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onFormKeydown))

function cancel() {
  const current = queuedRequest.value
  if (current) void props.session?.respondUi(current.id, { cancelled: true })
}

/**
 * 点选项/回车提交：只认参数里的 value。输入框里的文本不参与——
 * 用户明确点了一个选项，就算输入框有残留也按点的算（确认后清空）。
 *
 * 多选（checkbox）应答后 omp 必然重发新帧，先挂 linger 防闪回（见 armLinger）。
 *
 * 单选带 Other 时**不再就「清空自定义文本」弹确认**：点选项本身就是明确的
 * 切换意图，挡一道确认等于「选了自定义就换不动选项」（2026-11-21 用户报）。
 * 代价是误点会丢掉已打文本——单选语义下这是用户自己点的，与常规单选一致。
 */
function confirmSelect(value: string): void {
  const current = queuedRequest.value
  if (!current) return
  if (current.selectionMarker === 'checkbox') {
    armLinger(current)
  } else {
    selectCustomText.value = ''
  }
  void props.session?.respondUi(current.id, { value })
}

/**
 * 自定义回答的一步作答：应答 Other 的 value 触发 omp 发 input/editor 收文本，
 * 再由下面的 watch 自动回填——用户视角一步完成，二级弹窗不再出现。
 * linger 挂上当前 select 帧：文本帧与重发帧到达前弹窗保持原样，不闪。
 */
function confirmSelectCustom(): void {
  const current = queuedRequest.value
  const custom = selectCustomText.value.trim()
  if (!current || !custom) return
  pendingCustomAnswer.value = custom
  armLinger(current)
  void props.session?.respondUi(current.id, { value: ASK_OTHER_LABEL })
}

/**
 * Other 文本的自动回填：应答 Other 后 omp 紧随一个收文本请求——omp 18 是
 * `editor` + "Custom answer: …" 标题，19 起是 `input`/`editor` + 题面标题
 * （只认旧版会重新弹二级输入框）。pendingCustomAnswer 非空即视为本链的
 * 文本帧：omp 的对话框面独占，应答 Other 之后到达的 input/editor 必是这条链。
 * 到达的是别的类型说明链已断，清掉防止误吞后续无关请求。
 */
watch(
  () => queuedRequest.value,
  (current) => {
    if (!pendingCustomAnswer.value) return
    if (!current) return // 应答刚出队的间隙，不是断链
    if (current.kind !== 'input' && current.kind !== 'editor') {
      pendingCustomAnswer.value = ''
      return
    }
    const answer = pendingCustomAnswer.value
    pendingCustomAnswer.value = ''
    void props.session?.respondUi(current.id, { value: answer })
  },
  { immediate: true },
)

/**
 * 多选链式收卷的最后一跳：Other 文本回填后 omp 重发的 checkbox select 到达
 * 即自动应答收卷行——用户点一次「确认」完成「Other 勾选 + 文本 + 收卷」。
 */
watch(request, (current) => {
  if (!pendingMultiFinish.value) return
  if (current?.kind !== 'select' || current.selectionMarker !== 'checkbox') return
  pendingMultiFinish.value = false
  if (pendingMultiFinishTimer !== null) {
    window.clearTimeout(pendingMultiFinishTimer)
    pendingMultiFinishTimer = null
  }
  const done = selectDoneOption.value
  if (done) void props.session?.respondUi(current.id, { value: done.value })
})

function confirmBoolean(confirmed: boolean) {
  const current = queuedRequest.value
  if (current) void props.session?.respondUi(current.id, { confirmed })
}

function confirmInput() {
  const current = queuedRequest.value
  if (current) void props.session?.respondUi(current.id, { value: inputValue.value })
}

function confirmEditor() {
  const current = queuedRequest.value
  if (current) void props.session?.respondUi(current.id, { value: editorValue.value })
}

function formDraft(name: string): FormDraft {
  const existing = formDrafts.value[name]
  if (existing) return existing
  const created: FormDraft = { choice: [], text: '', custom: '' }
  formDrafts.value = { ...formDrafts.value, [name]: created }
  return created
}

/** booldeck 点击选 true/false（再点另一按钮可改；没选 = 跳过，不提交该键） */
function chooseDeckOption(name: string, value: boolean): void {
  if (!name) return
  deckChoices.value = { ...deckChoices.value, [name]: value }
}

function toggleFormChoice(field: OmpFormField, value: string, event: MouseEvent): void {
  const draft = formDraft(field.name)
  if (field.multi) {
    draft.choice = draft.choice.includes(value)
      ? draft.choice.filter((item) => item !== value)
      : [...draft.choice, value]
  } else {
    // 单选点已选项 = 保持（HTML radio 同款；空答案交给 omp 默认值，不产生歧义）
    draft.choice = [value]
  }
  // 单选：选项与自定义回答互斥，点选项即放弃自定义文本。多选：两者是并列的
  // 额外项（buildFormData 会一起提交），保留用户已输入的文本。
  if (field.other && !field.multi) draft.custom = ''
  // 单选让焦点跟到被点项：全局 pointer 焦点守卫（usePointerFocusGuard）吃掉了点击的
  // 默认聚焦，焦点会留在打开时落的预选项上——它保持 :focus 高亮像「还选着」，
  // 紧接着的 Enter 还会把答案改回预选项再提交（2026-11-30 用户报）。
  if (!field.multi) (event.currentTarget as HTMLElement | null)?.focus()
  formDrafts.value = { ...formDrafts.value, [field.name]: draft }
}

/**
 * 聚焦「自定义回答」= 选中这一项。单选里它是排他的：不清掉已选选项，卡片上会
 * 同时亮着两个答案，用户不知道发出去的是哪个。多选保留已勾项——omp 的自定义
 * 文本就是额外一项。
 */
function focusFormCustom(field: OmpFormField): void {
  if (!field.other || field.multi) return
  const draft = formDraft(field.name)
  if (draft.choice.length === 0) return
  draft.choice = []
  formDrafts.value = { ...formDrafts.value, [field.name]: draft }
}

function updateFormCustom(field: OmpFormField, value: string): void {
  const draft = formDraft(field.name)
  draft.custom = value
  formDrafts.value = { ...formDrafts.value, [field.name]: draft }
}

/**
 * 同 name 的 radio/checkbox 组没有独立组名：解析层取到的是「包住首个控件的
 * label」文案，与首项重复（模型通常把组名写成 fieldset legend，那里已是分区
 * 标题）。重复时不渲染字段头，多选语义由方形选框承载。
 */
function fieldHasOwnLabel(field: OmpFormField): boolean {
  return field.label !== field.options[0]?.label
}

/**
 * 必填项是否还有空的：只用于提示，**不再阻止提交**。
 * omp 19.2 起表单校验只标记缺失项、照样收下应答；禁用提交会让用户无法
 * 用一句空答案回话（19.2 的明确行为）。
 */
function isFieldMissingRequired(field: OmpFormField): boolean {
  if (!field.required) return false
  const draft = formDraft(field.name)
  if (field.kind === 'choice') {
    return draft.choice.length === 0 && !(field.other && draft.custom.trim())
  }
  return !draft.text.trim()
}

/** 含有未填必填项的页码（0 基索引），用于分页指示器高亮与一键跳转 */
const formIncompletePages = computed<number[]>(() => {
  const missing: number[] = []
  formPages.value.forEach((units, pageIndex) => {
    if (units.some((unit) => unit.fields.some(isFieldMissingRequired))) {
      missing.push(pageIndex)
    }
  })
  return missing
})

const formIncomplete = computed(() => formIncompletePages.value.length > 0)

/**
 * 组装 data：number/range 发数字（omp lpl 的 II 强转），choice 单选发字符串、
 * 多选发字符串数组，其余发字符串。键 = 控件 name（YSp 按名字白名单校验）。
 */
function buildFormData(sections: OmpFormSection[]): Record<string, string | number | string[]> {
  const data: Record<string, string | number | string[]> = {}
  for (const section of sections) {
    for (const field of section.fields) {
      const draft = formDrafts.value[field.name]
      if (!draft) continue
      if (field.kind === 'choice') {
        const custom = field.other ? draft.custom.trim() : ''
        // 自定义文本在 omp 侧是「不匹配任何选项的自由条目」：单选取代选项值，
        // 多选作为额外一项。与已选值同文时不重复发（重复条目会被判 unexpected）。
        const chosen = !custom
          ? draft.choice
          : field.multi
            ? draft.choice.includes(custom)
              ? draft.choice
              : [...draft.choice, custom]
            : [custom]
        const value = formChoiceValue(field, chosen)
        if (value !== undefined) data[field.name] = value
      } else if (field.numeric && draft.text.trim() !== '' && Number.isFinite(Number(draft.text))) {
        data[field.name] = Number(draft.text)
      } else {
        data[field.name] = draft.text
      }
    }
  }
  return data
}

/**
 * 提交表单。respondUi 是尽力而为（omp 对部分方法不回帧），YSp 的拒绝发生在
 * omp 侧且不会以帧回来——失败路径是请求继续挂着。所以提交后短暂保留弹窗：
 * omp 收下应答会把请求结掉（队列出清、弹窗关闭）；对同一 id 的二连发只会被
 * omp 拒（已结），无副作用。
 */
function confirmForm(): void {
  const current = queuedRequest.value
  if (current?.kind !== 'form') return
  const sections = current.form?.sections ?? []
  if (!sections.length && formDeckCards.value.length) {
    // booldeck：选过的卡片发 true/false，跳过的（没选）不带键（omp 缺键即跳过）
    const data: Record<string, boolean> = {}
    for (const card of formDeckCards.value) {
      if (!card.name) continue
      const choice = deckChoices.value[card.name]
      if (typeof choice === 'boolean') data[card.name] = choice
    }
    void props.session?.respondUi(current.id, { data })
    return
  }
  void props.session?.respondUi(current.id, { data: buildFormData(sections) })
}
</script>

<template>
  <MyDialog
    :model-value="!!request && request.kind !== 'notify' && request.kind !== 'open_url'"
    :title="dialogTitle"
    class="ui-request-dialog"
    body-class="ui-request-body"
    width="min(760px, calc(100vw - 48px))"
  >
    <template v-if="request">
      <div class="ui-request-content" :class="{ 'is-form': request.kind === 'form' }">
        <div v-if="approval.tool" class="approval-body">
          <div class="approval-chips">
            <span class="approval-chip">
              <MyIcon name="Tools" class="approval-chip-icon" />
              <b>{{ approval.tool }}</b>
            </span>
            <span v-if="approval.mcp" class="approval-chip approval-chip--muted">
              {{ t('omp.approvalMcpTool') }}
            </span>
          </div>

          <div class="approval-context" tabindex="0">
            <div v-for="detail in approval.details" :key="detail.key" class="approval-field">
              <span class="approval-field-label">{{ detail.label }}</span>
              <pre class="approval-field-value">{{ detail.text }}</pre>
            </div>

            <p v-for="(line, index) in approval.extra" :key="`extra-${index}`" class="approval-extra">
              {{ line.text }}
            </p>
          </div>
        </div>

        <div
          v-if="request.message && !approval.tool"
          class="ui-request-message ui-request-message--context"
          tabindex="0"
        >{{ localizedMessage }}</div>

      <!-- 选项卡片：焦点在容器时回车提交高亮项；焦点在按钮上回车走原生 click 提交
           焦点项（@focus 同步高亮）；鼠标点击沿用「点哪答哪」。↑/↓ 与 ←/→ 都认 —
           卡片纵向排布，只收上下键会让习惯左右键的用户以为导航失效。 -->
      <div
        v-if="request.kind === 'select'"
        ref="selectGroup"
        class="ui-request-options ui-request-options--cards"
        role="listbox"
        tabindex="0"
      >
        <button
          v-for="(option, index) in optionViews"
          :key="option.value"
          type="button"
          role="option"
          class="ui-request-option ui-request-card"
          :class="{
            'is-active': index === selectIndex,
            'is-danger': index === selectIndex && option.deny,
            // 危险选项（⚠ 前缀）：常驻标红，不只是键盘高亮时
            'is-warning': option.warning,
            // 多选：勾选态由 omp 的 checkedIndices 表达（轮询协议——每次
            // 勾选后 omp 重发新帧），高亮（键盘焦点）与已勾是两回事
            'is-checked': isMultiSelect && isOptionChecked(option.rawLabel),
          }"
          :aria-selected="index === selectIndex"
          :aria-checked="isMultiSelect ? isOptionChecked(option.rawLabel) : undefined"
          @focus="selectIndex = index"
          @click="confirmSelect(option.value)"
        >
          <span
            class="option-radio"
            :class="{ 'is-on': isMultiSelect ? isOptionChecked(option.rawLabel) : index === selectIndex }"
            :data-marker="isMultiSelect ? 'checkbox' : 'radio'"
            aria-hidden="true"
          >
            <!-- 多选框用 MyUI MyCheckbox 同款对勾（10×10 SVG） -->
            <svg
              v-if="isMultiSelect"
              class="option-check"
              viewBox="0 0 12 12"
              width="10"
              height="10"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M2 6.5 4.5 9 10 3.5" />
            </svg>
          </span>
          <span class="option-copy">
            <span class="option-label">{{ option.label }}</span>
            <span v-if="option.desc" class="option-desc" :title="option.desc">{{ option.desc }}</span>
          </span>
          <span v-if="index === selectIndex" class="option-enter" aria-hidden="true">
            <span class="key-cap">↵</span>
          </span>
        </button>
        <!-- harness ask 的自定义回答：Other 项已从选项剔除，这里直接给常驻
             输入框一步作答（填文本回车 = 应答 Other + 自动回填文本请求）。
             有内容即视为选中 Other：行首勾选框与选项同款；✕ 清空后即未选中。 -->
        <div
          v-if="selectHasOther"
          class="option-custom"
          :class="{ 'is-chosen': selectCustomText.trim().length > 0 }"
        >
          <span
            class="option-radio"
            :class="{ 'is-on': selectCustomText.trim().length > 0 }"
            data-marker="checkbox"
            aria-hidden="true"
          >
            <svg
              class="option-check"
              viewBox="0 0 12 12"
              width="10"
              height="10"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M2 6.5 4.5 9 10 3.5" />
            </svg>
          </span>
          <MyInput
            v-model="selectCustomText"
            clearable
            :placeholder="t('omp.askCustomPlaceholder')"
            @keydown.enter.prevent="confirmSelectCustom"
          />
        </div>
      </div>

      <template v-else-if="request.kind === 'input'">
        <!-- secret：扩展要求掩码（ctx.ui.input({ secret: true })），按密码框渲染。
             MyInput 用 inheritAttrs:false + v-bind="$attrs" 把 type 透传给 ElInput，
             这里直接给 type="password" 即可（不走 show-password，避免一键回显）。 -->
        <MyInput
          v-model="inputValue"
          :type="request.secret ? 'password' : 'text'"
          :autocomplete="request.secret ? 'off' : undefined"
          autofocus
          @keydown.enter="confirmInput"
        />
      </template>

      <template v-else-if="request.kind === 'editor'">
        <MyTextArea v-model="editorValue" :rows="8" />
      </template>

      <!-- ask：一次 ask 工具调用的全部问题（omp 侧 set_ask_dialog 开启后才会来）。
           一次只呈现一题：题多时全铺开会把题干挤成一小块，看不清在问什么。
           注意这是**呈现层**分页——应答仍是整份一次提交（omp 校验 answers 长度
           与 questions 一致，少一个就整份被拒）。 -->
      <div
        v-else-if="request.kind === 'ask' && askCurrent"
        ref="askCard"
        class="ui-request-ask"
        tabindex="0"
      >
        <div class="ask-head">
          <div class="ask-head-main">
            <span v-if="askCurrent.header" class="ask-header">{{ askCurrent.header }}</span>
            <span class="ask-text" :title="askCurrent.question">{{ askCurrent.question }}</span>
            <span v-if="askCurrent.multi" class="ask-multi-hint">{{ t('omp.askMultiHint') }}</span>
          </div>
          <!-- 逐题翻页：多题时才出现 -->
          <div v-if="(request.questions?.length ?? 0) > 1" class="ask-pager">
            <MyButton
              variant="ghost"
              size="small"
              :disabled="askPage === 0"
              :aria-label="t('omp.askPreviousQuestion')"
              @click="askGoPage(-1)"
            >
              <MyIcon name="ArrowLeft" />
            </MyButton>
            <span class="ask-pager-count">{{ askPage + 1 }} / {{ request.questions?.length }}</span>
            <MyButton
              variant="ghost"
              size="small"
              :disabled="!askHasNext"
              :aria-label="t('omp.askNextQuestion')"
              @click="askGoPage(1)"
            >
              <MyIcon name="ArrowRight" />
            </MyButton>
          </div>
        </div>

        <!-- 超时倒计时：功能开启且本题可自动作答时才显示。
             「某题没有推荐项」时改成一句说明——用户该知道为什么没有计时器。 -->
        <div
          v-if="askCountdownText"
          class="ask-countdown"
          :class="{ 'ask-countdown--urgent': askCountdownUrgent }"
        >
          <p class="ask-countdown-line" role="timer" aria-live="off">
            <MyIcon name="Clock" class="ask-countdown-icon" />
            <span>{{ t('omp.askTimeoutCountdown', { time: askCountdownText }) }}</span>
          </p>
          <!-- 「我自己选」：倒计时不是只能等它走完。点了立刻停表并换成一句说明，
               本次提问不再自动提交——用户要的是能明确退出倒计时，而不是把开关
               关掉重启（那对本张提问无效，且整段时长是设置项、不该随手改）。 -->
          <MyButton variant="ghost-primary" size="small" class="ask-countdown-stop" @click="stopAskTimerByUser">
            {{ t('omp.askTimeoutStopCountdown') }}
          </MyButton>
        </div>
        <p v-else-if="askTimeoutStoppedText" class="ask-countdown ask-countdown--stopped">
          {{ t('omp.askTimeoutStopped') }}
        </p>
        <p v-else-if="askTimeoutBlocked" class="ask-countdown ask-countdown--blocked">
          {{ t('omp.askTimeoutNoRecommended') }}
        </p>

        <!-- 选项与「自定义回答」在同一个容器里：方向键的循环、焦点搬运都按这个
             容器的子元素顺序走，编号自然续在选项数之后。
              选项序列已剔除 omp 追加的 Other 哨兵项（见 ASK_OTHER_LABEL），所以
              这里的编号就是「真实选项数 + 1」，不会再出现空占位。 -->
        <div ref="askOptionGroup" class="ui-request-options">
          <button
            v-for="(option, index) in askCurrent.options"
            :key="option.label"
            type="button"
            class="ask-option"
            :class="{
              'is-chosen': isAskChosen(askCurrent.id, option.label),
              'is-highlight': index === askHighlight,
            }"
            :aria-pressed="isAskChosen(askCurrent.id, option.label)"
            @focus="askHighlight = index"
            @click="toggleAskOption(askCurrent.id, option.label)"
          >
            <span class="ask-index" aria-hidden="true">{{ index + 1 }}.</span>
            <span class="option-copy">
              <span class="option-label">
                {{ option.label }}
                <span v-if="askCurrent.recommended === index" class="ask-recommended">
                  {{ t('omp.askRecommended') }}
                </span>
              </span>
              <span v-if="option.description" class="option-desc" :title="option.description">{{ option.description }}</span>
            </span>
          </button>

          <!-- 「自定义回答」：与选项行同构的一行（编号 + 输入框），编号起点、
               行高与上方选项一致；不做「点开再弹一层」的二级窗口，光标落进
               去即可打字。选中态与其他选项同一种淡青底：聚焦即视为选中本项
               （见 focusAskCustom），不再等打字——否则「聚焦了却看不出选了
               什么」，与旁边选项的反馈不一致（2026-11-21 用户报）。
               点选项即清空文本（见 toggleAskOption）。标签由 aria-label 承担，
               不占视觉行。 -->
          <div
            class="ask-option ask-option--custom"
            :class="{ 'is-chosen': askDraft(askCurrent.id).customMode }"
          >
            <span class="ask-index" aria-hidden="true">{{ (askCurrent.options?.length ?? 0) + 1 }}.</span>
            <MyInput
              v-model="askDraft(askCurrent.id).custom"
              clearable
              :aria-label="t('omp.askCustomLabel')"
              :placeholder="t('omp.askCustomPlaceholder')"
              @focus="focusAskCustom(askCurrent.id)"
              @keydown.enter="confirmAskCustom"
            />
          </div>
        </div>
      </div>

      <!-- form：omp 19.1.0+ 的 ask 工具（单个 HTML 表单）。题多时按自适应页分组呈现，
           草稿跨页保留，提交时仍一次性汇总整份 data。 -->
      <div v-else-if="request.kind === 'form'" ref="formCard" class="ui-request-form">
        <!-- booldeck（omp 19.7+）：整份表单只有快速确认卡片，没有控件。
             每张卡片选「是/否」，未选的卡片不提交（= omp 的跳过） -->
        <template v-if="formDeckCards.length && !formHasSections">
          <p class="ui-request-message ui-request-message--hint">{{ t('omp.formDeckHint') }}</p>
          <div
            v-for="(card, cardIndex) in formDeckCards"
            :key="`deck-${cardIndex}-${card.name}`"
            class="form-section form-deck-card"
          >
            <p v-if="card.text" class="form-deck-text">{{ card.text }}</p>
            <div v-if="card.media.length" class="form-media">
              <template v-for="(item, mediaIndex) in card.media" :key="`deck-${cardIndex}-${mediaIndex}`">
                <button
                  v-if="formMediaUrls[deckMediaKey(cardIndex, mediaIndex)]"
                  type="button"
                  class="form-media-thumb"
                  :title="t('omp.messageImageZoom')"
                  @click="openDeckMediaPreview(cardIndex, mediaIndex, $event.currentTarget)"
                >
                  <img
                    :src="formMediaUrls[deckMediaKey(cardIndex, mediaIndex)]"
                    :alt="item.kind === 'img' ? (item.alt || t('omp.messageImageAlt')) : 'SVG'"
                    loading="lazy"
                    referrerpolicy="no-referrer"
                  />
                </button>
                <p v-else class="form-media-missing">
                  {{ t('omp.formImageUnavailable', { name: item.kind === 'img' ? (item.alt || item.src) : 'SVG' }) }}
                </p>
              </template>
            </div>
            <div class="ui-request-options ui-request-options--cards">
              <button
                v-for="side in [
                  { value: true, label: card.yes },
                  { value: false, label: card.no },
                ]"
                :key="`${card.name}-${side.value}`"
                type="button"
                class="ui-request-card"
                :class="{ 'is-active': deckChoices[card.name] === side.value }"
                :aria-checked="deckChoices[card.name] === side.value"
                role="radio"
                @click="chooseDeckOption(card.name, side.value)"
              >
                <span
                  class="option-radio"
                  :class="{ 'is-on': deckChoices[card.name] === side.value }"
                  data-marker="radio"
                  aria-hidden="true"
                />
                <span class="option-copy">
                  <span class="option-label">{{ side.label }}</span>
                </span>
              </button>
            </div>
            <p v-if="!deckChoices[card.name]" class="form-deck-skip">{{ t('omp.formDeckSkipHint') }}</p>
          </div>
        </template>
        <template v-else-if="formHasSections">
          <div v-if="formPages.length > 1" class="form-pager-bar">
            <div class="form-pager-summary">
              <span>{{ t('omp.formPageProgress', { current: formPage + 1, total: formPages.length, count: formTotalUnits }) }}</span>
              <button
                v-if="formIncompletePages.length && !formIncompletePages.includes(formPage)"
                type="button"
                class="form-pager-jump-missing"
                @click="formJumpPage(formIncompletePages[0])"
              >
                {{ t('omp.formMissingPageHint', { page: formIncompletePages[0] + 1 }) }}
              </button>
            </div>
            <div class="ask-pager">
              <MyButton
                variant="ghost"
                size="small"
                :disabled="formPage === 0"
                :aria-label="t('omp.formPrevPage')"
                @click="formGoPage(-1)"
              >
                <MyIcon name="ArrowLeft" />
              </MyButton>
              <div v-if="formPages.length <= 8" class="form-pager-dots">
                <button
                  v-for="(_, idx) in formPages"
                  :key="idx"
                  type="button"
                  class="form-pager-dot"
                  :class="{
                    'is-active': idx === formPage,
                    'is-missing': formIncompletePages.includes(idx),
                  }"
                  :aria-current="idx === formPage ? 'page' : undefined"
                  @click="formJumpPage(idx)"
                >
                  {{ idx + 1 }}
                </button>
              </div>
              <span v-else class="ask-pager-count">{{ formPage + 1 }} / {{ formPages.length }}</span>
              <MyButton
                variant="ghost"
                size="small"
                :disabled="!formHasNext"
                :aria-label="t('omp.formNextPage')"
                @click="formGoPage(1)"
              >
                <MyIcon name="ArrowRight" />
              </MyButton>
            </div>
          </div>
          <div
            v-for="(section, unitIndex) in formCurrentPageUnits"
            :key="`${formPage}-${section.sectionIndex}-${section.fields[0]?.name || unitIndex}`"
            class="form-section"
          >
            <p v-if="section.title" class="form-section-title">{{ section.title }}</p>
            <div v-for="field in section.fields" :key="field.name" class="form-field">
              <div v-if="fieldHasOwnLabel(field) || field.required" class="form-field-head">
                <span v-if="fieldHasOwnLabel(field)" class="form-field-label">{{ field.label }}</span>
                <span v-if="field.multi && fieldHasOwnLabel(field)" class="form-field-badge">{{ t('omp.formMultiHint') }}</span>
                <span v-if="field.required" class="form-field-badge form-field-badge--required">
                  {{ t('omp.formRequiredHint') }}
                </span>
              </div>
              <!-- choice：选项卡片（单选点击即选中，多选点击切换勾选） -->
              <div v-if="field.kind === 'choice'" class="ui-request-options ui-request-options--cards">
                <button
                  v-for="option in field.options"
                  :key="option.value"
                  type="button"
                  class="ui-request-card"
                  :class="{ 'is-active': formDraft(field.name).choice.includes(option.value) }"
                  :disabled="option.disabled"
                  :aria-checked="formDraft(field.name).choice.includes(option.value)"
                  :role="field.multi ? 'checkbox' : 'radio'"
                  @click="toggleFormChoice(field, option.value, $event)"
                >
                  <span
                    class="option-radio"
                    :class="{ 'is-on': formDraft(field.name).choice.includes(option.value) }"
                    :data-marker="field.multi ? 'checkbox' : 'radio'"
                    aria-hidden="true"
                  >
                    <svg
                      v-if="field.multi"
                      class="option-check"
                      viewBox="0 0 12 12"
                      width="10"
                      height="10"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.8"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    >
                      <path d="M2 6.5 4.5 9 10 3.5" />
                    </svg>
                  </span>
                  <span class="option-copy">
                    <span class="option-label">
                      {{ option.label }}
                      <span v-if="option.checked" class="ask-recommended">{{ t('omp.askRecommended') }}</span>
                    </span>
                  </span>
                </button>
                <!-- 「自定义回答」：与选项卡片同构的一行（同样的标记、内距与选中态）。
                     聚焦即选中——omp 把不匹配任何选项的提交值当成 Other 文本；
                     单选互斥（聚焦清空已选项），多选作为额外一项（见 buildFormData）。 -->
                <div
                  v-if="field.other"
                  class="option-custom"
                  :class="{ 'is-chosen': formDraft(field.name).custom.trim().length > 0 }"
                >
                  <span
                    class="option-radio"
                    :class="{ 'is-on': formDraft(field.name).custom.trim().length > 0 }"
                    :data-marker="field.multi ? 'checkbox' : 'radio'"
                    aria-hidden="true"
                  >
                    <svg
                      v-if="field.multi"
                      class="option-check"
                      viewBox="0 0 12 12"
                      width="10"
                      height="10"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.8"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    >
                      <path d="M2 6.5 4.5 9 10 3.5" />
                    </svg>
                  </span>
                  <MyInput
                    :model-value="formDraft(field.name).custom"
                    clearable
                    :aria-label="t('omp.askCustomLabel')"
                    :placeholder="t('omp.formCustomPlaceholder')"
                    @focus="focusFormCustom(field)"
                    @update:model-value="(value: string) => updateFormCustom(field, value)"
                  />
                </div>
              </div>
              <!-- text：单行输入 / 多行 textarea -->
              <MyTextArea
                v-else-if="field.multiline"
                :model-value="formDraft(field.name).text"
                :rows="4"
                :placeholder="field.placeholder"
                @update:model-value="(value: string) => { formDraft(field.name).text = value }"
              />
              <MyInput
                v-else
                :model-value="formDraft(field.name).text"
                clearable
                :placeholder="field.placeholder"
                @update:model-value="(value: string) => { formDraft(field.name).text = value }"
              />
            </div>
            <!-- 插图：http/data 直接显示；本地图经 read_image_file 读成 data URL；
                 内联 SVG 转成图片文档；加载不了的显示文件名占位 -->
            <div v-if="section.media.length" class="form-media">
              <template v-for="(item, mediaIndex) in section.media" :key="`${section.sectionIndex}-${mediaIndex}`">
                <button
                  v-if="formMediaUrls[mediaKey(section.sectionIndex, mediaIndex)]"
                  type="button"
                  class="form-media-thumb"
                  :title="t('omp.messageImageZoom')"
                  @click="openMediaPreview(section.sectionIndex, mediaIndex, $event.currentTarget)"
                >
                  <img
                    :src="formMediaUrls[mediaKey(section.sectionIndex, mediaIndex)]"
                    :alt="item.kind === 'img' ? (item.alt || t('omp.messageImageAlt')) : 'SVG'"
                    loading="lazy"
                    referrerpolicy="no-referrer"
                  />
                </button>
                <p v-else class="form-media-missing">
                  {{ t('omp.formImageUnavailable', { name: item.kind === 'img' ? (item.alt || item.src) : 'SVG' }) }}
                </p>
              </template>
            </div>
          </div>
        </template>
        <p v-if="request.form?.sections?.length && formIncomplete" class="ui-request-message ui-request-message--hint">
          {{ t('omp.formIncompleteHint') }}
        </p>
        <!-- 解析失败（DOMParser 缺席 / html 超限 / 无控件且无卡片）：明确告知只能关闭，
             比「交互请求（仅支持关闭）」的泛化文案多点定位信息 -->
        <p v-if="!formHasContent" class="ui-request-message">{{ t('omp.formParseFailed') }}</p>
      </div>
    </div>
    </template>

    <template #footer>
      <template v-if="request && request.kind === 'select'">
        <!-- 单条 flex 行：EP 的 footer 是 text-align:right，靠插槽内元素自排版 -->
        <div class="ui-request-footer">
          <div class="ui-request-keys">
            <span><kbd>↑</kbd><kbd>↓</kbd> {{ t('omp.approvalKeysSwitch') }}</span>
            <span v-if="isMultiSelect"><kbd>Space</kbd> {{ t('omp.approvalKeysConfirm') }}</span>
            <span v-else><kbd>↵</kbd> {{ t('omp.approvalKeysConfirm') }}</span>
            <span><kbd>Esc</kbd> {{ t('omp.approvalKeysCancel') }}</span>
          </div>
          <!-- 多选（轮询协议）：点选项是勾选（omp 重发新帧），必须显式点确认
               应答收卷行的原始 value；omp 未下发收卷行（必答题零勾选）时按钮
               禁用，与 omp 自身「勾了才出现收卷行」的语义一致。 -->
          <div class="ui-request-actions">
            <MyButton variant="secondary" @click="cancel">{{ t('common.cancel') }}</MyButton>
            <MyButton
              v-if="isMultiSelect"
              variant="primary"
              :disabled="!selectDoneOption"
              @click="confirmMultiSelectDone"
            >
              {{ t('common.confirm') }}
            </MyButton>
          </div>
        </div>
      </template>
      <template v-else-if="request && request.kind === 'confirm'">
        <MyButton variant="secondary" @click="confirmBoolean(false)">{{ t('common.no') }}</MyButton>
        <MyButton variant="primary" @click="confirmBoolean(true)">{{ t('common.yes') }}</MyButton>
      </template>
      <template v-else-if="request && request.kind === 'ask'">
        <!-- 键盘提示 + 按钮：非末题按「继续」是翻到下一题，末题才是提交整份。
             两个按钮紧挨在一起（gap 6px）：EP 的 .el-button + .el-button 会加
             margin-left:12px，取消与继续之间因此被拉开一截——看着像两组操作。 -->
        <div class="ui-request-footer">
          <div class="ui-request-keys">
            <span>{{ t('omp.askKeyboardHint') }}</span>
          </div>
          <div class="ui-request-actions">
            <MyButton variant="secondary" @click="cancel">{{ t('common.cancel') }}</MyButton>
            <MyButton
              variant="primary"
              :disabled="!askHasNext && !askComplete"
              @click="askAdvance"
            >
              {{ askHasNext ? t('omp.askNext') : t('common.confirm') }}
            </MyButton>
          </div>
        </div>
      </template>
      <template v-else-if="request && (request.kind === 'input' || request.kind === 'editor')">
        <MyButton variant="secondary" @click="cancel">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="request.kind === 'input' ? confirmInput() : confirmEditor()">
          {{ t('common.confirm') }}
        </MyButton>
      </template>
      <template v-else-if="request && request.kind === 'form' && formHasContent">
        <div class="ui-request-footer">
          <div class="ui-request-keys">
            <span><kbd>Esc</kbd> {{ t('omp.approvalKeysCancel') }}</span>
            <span v-if="formPages.length > 1">{{ t('omp.formPageShortcutHint') }}</span>
          </div>
          <div class="ui-request-actions">
            <MyButton variant="secondary" @click="cancel">{{ t('common.cancel') }}</MyButton>
            <MyButton v-if="formPages.length > 1 && formPage > 0" variant="secondary" @click="formGoPage(-1)">
              {{ t('omp.formPrevPage') }}
            </MyButton>
            <!-- 非末页显示「下一页」，末页（或单页）显示「确认」提交整份答案 -->
            <MyButton variant="primary" @click="formAdvance">
              {{ formHasNext ? t('omp.formNextPage') : t('common.confirm') }}
            </MyButton>
          </div>
        </div>
      </template>
      <template v-else>
        <MyButton variant="secondary" @click="cancel">{{ t('common.close') }}</MyButton>
      </template>
    </template>

    <AppImageViewer
      v-if="mediaPreviewOpen && mediaPreviewUrls.length"
      :urls="mediaPreviewUrls"
      :initial-index="mediaPreviewIndex"
      :opener="mediaPreviewTrigger"
      @close="mediaPreviewOpen = false"
    />
  </MyDialog>
</template>

<style scoped lang="scss">
/* 弹窗整体高度上限 = 应用窗口的 70%：MyDialog 自带 `top: 15dvh` 与
   `max-height: calc(100dvh - 64px)`，内容一多，footer 会被推到视口外。收紧整窗
   高度，header 与 footer 常驻；长说明在 approval-context / message--context
   内滚动，不再挤走选项。长表单则整窗滚动，不能把后续字段裁掉。 */
:global(.my-dialog.ui-request-dialog) {
  max-height: 70dvh;
}

:global(.my-dialog.ui-request-dialog .my-dialog__body.ui-request-body) {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  max-height: none;
  overflow: hidden;
  overscroll-behavior: contain;
}

:global(.my-dialog.ui-request-dialog:has(.ui-request-form) .my-dialog__body.ui-request-body) {
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}

.ui-request-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow-y: auto;

  /* 有选项区时：说明与选项各管各的滚动，整块不再统一滚动，长说明挤不掉选项；
     无选项的分支（confirm/input/editor）保持整块可滚。 */
  &:has(> .ui-request-ask, > .ui-request-options--cards) {
    overflow: hidden;
  }

  > * {
    flex-shrink: 0;
  }

  /* 选项区按内容撑开弹窗、超限时收缩并自己在区内滚动；说明区不参与收缩
     （自身 max-height 封顶并在区内滚动），长说明挤不掉选项 */
  > :is(.ui-request-ask, .ui-request-options--cards) {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  &.is-form {
    display: block;
    flex: 0 0 auto;
    overflow: visible;

    /* 长表单整窗滚：说明区不再嵌套滚动，与字段共用同一根滚动条 */
    > .ui-request-message--context {
      max-height: none;
      overflow: visible;
    }
  }
}

.ui-request-message {
  margin: 0 0 $space-3;
  font-size: $fs-sm;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;

  &--context {
    flex: 0 0 auto;
    min-height: 0;
    /* 上限压到 18% 视口且不超过 160px：长说明在区内滚动，把高度留给选项 */
    max-height: min(18dvh, 160px);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding-right: $space-2;

    &:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }
  }

  /* 未填完的提示：说明可以照提交，不改变提交能力 */
  &--hint {
    color: var(--warning);
  }
}

/* ---------- form：omp 19.1.0+ 的 ask 工具表单 ---------- */

.ui-request-form {
  display: flex;
  flex-direction: column;
  gap: $space-4;
  padding-right: $space-1;
}

.form-pager-bar {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  flex-wrap: wrap;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.form-pager-summary {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.form-pager-jump-missing {
  padding: 1px $space-2;
  border: 1px solid color-mix(in oklab, var(--warning) 45%, transparent);
  border-radius: $radius-full;
  background: transparent;
  font-size: $fs-xs;
  color: var(--warning);
  cursor: pointer;

  &:hover {
    background: color-mix(in oklab, var(--warning) 12%, transparent);
  }
}

.form-pager-dots {
  display: flex;
  align-items: center;
  gap: 4px;
}

.form-pager-dot {
  position: relative;
  min-width: 24px;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-base);
  font-size: $fs-xs;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  &.is-active {
    border-color: var(--accent);
    background: color-mix(in oklab, var(--accent) 14%, transparent);
    color: var(--accent);
    font-weight: 600;
  }

  &.is-missing::after {
    content: '';
    position: absolute;
    top: 2px;
    right: 2px;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--warning);
  }
}

.form-section {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.form-section-title {
  margin: 0;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.form-field-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.form-field-label {
  font-size: $fs-sm;
  color: var(--text-primary);
}

.form-field-badge {
  padding: 1px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  font-size: $fs-xs;
  color: var(--text-tertiary);

  &--required {
    color: var(--warning);
    border-color: color-mix(in oklab, var(--warning) 40%, transparent);
  }
}

/* form 插图：缩略图与消息图片同尺寸口径，点击进 AppImageViewer */
.form-media {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.form-media-thumb {
  display: block;
  padding: 2px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  cursor: zoom-in;

  img {
    display: block;
    max-width: 240px;
    max-height: 150px;
    object-fit: contain;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.form-media-missing {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
}

/* booldeck 卡片（omp 19.7+）：一张卡片 = 一段正文 + 是/否两行选项 */
.form-deck-card {
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.form-deck-text {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.form-deck-skip {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* ---------- select：审核选项卡片 ---------- */

.ui-request-options {
  display: flex;
  flex-direction: column;
  /* 子按钮等宽拉伸：选项文案长短不一时左右边都要齐（此前的参差就是「没对齐」的主体） */
  align-items: stretch;
}

.ui-request-options--cards {
  gap: $space-2;
  outline: none;
}

/* 常驻自定义回答：与选项卡片同构（边框/内距/圆点栅格一致），
 * 有内容即勾（选中态同 is-active：强调边框 + 淡青底）。
 * select（harness ask 单题）与 form（radio/checkbox 组的 Other）共用。 */
.option-custom {
  display: flex;
  align-items: flex-start;
  gap: $space-3;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  &.is-chosen {
    border-color: var(--accent);
    background: color-mix(in oklab, var(--accent) 12%, transparent);
  }

  > .my-field {
    flex: 1;
    min-width: 0;
  }

  /* 对齐输入框垂直中线：输入框行高（约 34px）比选项文案行更高 */
  .option-radio {
    margin-top: 10px;
  }
}

/* 卡片本体：浏览器原生 button 的默认外观全部抹掉后重画，不依赖 MyButton 的
   横向排布与固定高度（描述文字要占两行）。类名独立于 .ui-request-option：
   后者同时被 ask 分支的 MyButton 复用，套上卡片外观会连带改坏多问题列表。 */
.ui-request-card {
  display: flex;
  align-items: flex-start;
  gap: $space-3;
  width: 100%;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
  transition:
    border-color $duration-fast ease,
    background $duration-fast ease;

  &:hover {
    border-color: var(--border-strong);
  }

  /* 键盘焦点与「已选中 / 已勾选」同款底色：多选时两者唯一的区别是勾选框有没有
     对勾（2026-11-28 用户报「分不清光标滑到哪」）。用 :focus 而非 :focus-visible：
     方向键导航是程序化 focus，各 WebView 版本对 focus-visible 的判定不一致；
     鼠标点完该项本就被选中，底色一致不会误导。 */
  &:focus {
    outline: none;
    border-color: var(--accent);
    background: color-mix(in oklab, var(--accent) 12%, transparent);
  }
}

/* 键盘高亮 / 指针悬停同一种强调：边框 + 底色（另有 aria-selected，不单靠颜色） */
.ui-request-card.is-active {
  border-color: var(--accent);
  background: color-mix(in oklab, var(--accent) 12%, transparent);
}

/* 单选卡片「有焦点但未选中」只给焦点环，不画选中底色：Tab 等路径仍会让焦点与
   选中分家，同款底色会被当成「上一个选项还选着」（2026-11-30 用户报）。
   多选保留同款底色：焦点与勾选本就两回事，靠对勾区分。 */
.ui-request-card[role='radio']:focus:not(.is-active) {
  border-color: var(--border-subtle);
  background: var(--bg-surface);
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* 拒绝项：高亮时换成危险色，避免「高亮=许可」的误读 */
.ui-request-card.is-active.is-danger {
  border-color: var(--danger);
  background: color-mix(in oklab, var(--danger) 12%, transparent);
}

/* 危险选项（label 以 ⚠ 开头）：不论焦点都标红，避免「本会话全部放行」
   这类宽范围许可被当成普通选项点掉。⚠ 符号本身也保留在 label 里。 */
.ui-request-card.is-warning .option-label,
.ui-request-card.is-warning .option-desc {
  color: var(--danger);
}

/* 单选圆点：实心环表示当前项 */
.option-radio {
  position: relative;
  flex: none;
  width: 14px;
  height: 14px;
  margin-top: 3px;
  border: 1.5px solid var(--border-strong);
  border-radius: $radius-full;

  &.is-on {
    border-color: var(--accent);
    background: radial-gradient(circle, var(--accent) 0 38%, transparent 42%);
  }

  .is-danger & {
    border-color: var(--danger);
  }

  .is-danger &.is-on {
    background: radial-gradient(circle, var(--danger) 0 38%, transparent 42%);
  }
}

/* 多选勾选框：与 MyUI MyCheckbox 的 __box 同规格（14px、2px 圆角、1px 边框、
 * 勾选时 --accent 底 + --solid-fg 色的 10×10 对勾）。手绘伪元素勾在 14px 下
 * 又粗又偏，用户认不出这是 MyUI 的多选（2026-11-28 用户报）。 */
.option-radio[data-marker='checkbox'] {
  display: inline-grid;
  place-items: center;
  border-width: 1px;
  border-radius: 2px;
  background: var(--bg-elevated);
  color: transparent;
  transition:
    background $duration-fast ease,
    border-color $duration-fast ease,
    color $duration-fast ease;

  .option-check {
    opacity: 0;
    transition: opacity $duration-fast ease;
  }

  &.is-on {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--solid-fg);

    .option-check {
      opacity: 1;
    }
  }

  /* 拒绝项（审批 Deny）也换成实心危险色，不继承单选圆点的径向渐变 */
  .is-danger &.is-on {
    border-color: var(--danger);
    background: var(--danger);
  }
}

/* 多选：已勾选项与键盘焦点 / 单选选中同款底色——多选时两者唯一的区别是
 * 勾选框有没有对勾（2026-11-28 用户报「分不清光标在哪」） */
.ui-request-card.is-checked {
  border-color: var(--accent);
  background: color-mix(in oklab, var(--accent) 12%, transparent);
}

.option-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.option-label {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
  font-size: $fs-sm;
  font-weight: 500;
  color: var(--text-primary);
}

.option-desc {
  /* 最多 3 行，超出用省略号；全文由 title 悬停给出 */
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 高亮项右侧的 Enter 提示：告诉用户「现在按回车就是这个」 */
.option-enter {
  flex: none;
  align-self: center;
}

.key-cap {
  display: inline-grid;
  place-items: center;
  min-width: 18px;
  height: 18px;
  padding: 0 $space-1;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $font-size-metadata;
}

/* 底部键盘提示：与正文同色阶，不抢按钮注意力 */
.ui-request-footer {
  display: flex;
  align-items: center;
  gap: $space-3;
  justify-content: space-between;
}

/* 页脚右侧的动作组：cancel + primary 贴在一起，覆写 EP 的
   .el-button + .el-button { margin-left: 12px }（那 12px 会把取消和继续
   拆成两组）。放在 scoped 里即可，EP 的选择器特异性低于 .ui-request-actions .el-button。 */
.ui-request-actions {
  display: flex;
  align-items: center;
  gap: $space-2;

  .el-button + .el-button {
    margin-left: 0;
  }
}

.ui-request-keys {
  display: flex;
  align-items: center;
  gap: $space-4;
  font-size: $font-size-metadata;
  color: var(--text-tertiary);

  kbd {
    display: inline-grid;
    place-items: center;
    min-width: 18px;
    height: 18px;
    margin-inline-end: 2px;
    padding: 0 $space-1;
    border: 1px solid var(--border-base);
    border-radius: $radius-sm;
    background: var(--bg-elevated);
    color: var(--text-secondary);
    font-family: $font-mono;
    font-size: $font-size-metadata;
  }
}

/* ---------- 审批抬头 ---------- */

.approval-body {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  max-height: min(18dvh, 160px);
  margin-bottom: $space-3;
}

.approval-chips {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.approval-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  height: 22px;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-size: $fs-xs;
  color: var(--text-secondary);

  b {
    font-family: $font-mono;
    font-weight: 600;
    color: var(--text-primary);
  }

  &--muted {
    color: var(--text-tertiary);
  }
}

.approval-context {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  gap: $space-3;
  /* 高度由 .approval-body 统一封顶，这里只负责在剩余空间里滚动 */
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-right: $space-2;

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
}

.approval-chip-icon {
  width: $icon-size;
  height: $icon-size;
  color: var(--accent);
}

.approval-field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.approval-field-label {
  font-size: $font-size-metadata;
  font-weight: 600;
  color: var(--text-tertiary);
}

.approval-field-value {
  margin: 0;
  max-height: 88px;
  overflow: auto;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-base);
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.approval-extra {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.ui-request-fallback {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* ask 分支的选项仍是 MyButton（不带卡片类）：保留可换行的多行按钮外观，
   否则带 description 的选项会被 EP 的固定高度切掉 */
.ui-request-option:not(.ui-request-card) {
  justify-content: flex-start;
  height: auto;
  padding: $space-2 $space-3;
  white-space: normal;
}

/* ---------- ask：逐题呈现的提问卡片 ---------- */

.ui-request-ask {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  /* 卡片可收缩但不能压扁题头与选项：空间不足时在卡片内滚动。 */
  overflow-y: auto;
  overscroll-behavior: contain;

  > * {
    flex-shrink: 0;
  }

  /* 键盘操作（↑↓/Enter/Esc）需要焦点落在卡片上，但卡片本身只是内容容器：
     不画框——键盘位置由选项的高亮 / 选中底色表达。 */
  outline: none;
}

/* 题干行：左边 chip + 问题，右边翻页控件 */
.ask-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $space-3;
}

.ask-head-main {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  flex-wrap: wrap;
  min-width: 0;
}

.ask-header {
  flex: none;
  padding: 1px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-tertiary);
}

.ask-text {
  /* 最长 3 行，超出省略号；全文由 title 悬停给出 */
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  font-size: $fs-sm;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.ask-multi-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 超时倒计时：独立一行，紧跟题干。图标 + 文字，颜色用警告色而不是强调色——
   它是「时间在流失」的提示，不是主操作。role="timer" 已标，不再 aria-live
   每秒播报（屏幕阅读器会被 60 次播报刷屏）。 */
.ask-countdown {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);

  /* 剩余 30 秒内：切到警告色，让「快没时间了」不只靠数字变化表达 */
  &--urgent {
    color: var(--warning);
    font-weight: 600;
  }

  /* 用户点了「我自己选」：计时已停，不再催。中性色，无紧迫感 */
  &--stopped {
    color: var(--text-tertiary);
  }

  /* 有题没有推荐项：说明为什么不自动提交。中性色，不是错误 */
  &--blocked {
    color: var(--text-tertiary);
  }
}

/* 倒计时文字行：容器换成 div 后，原来 p 的行盒与字号由这里保留 */
.ask-countdown-line {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin: 0;
}

/* 「我自己选」：紧跟在倒计时右侧的文字按钮。字号对齐倒计时行，
   不撑高这一行（MyButton 的 link 变体自带 hover 下划线即可）。 */
.ask-countdown-stop {
  flex: none;
  padding: 0;
  font-size: $fs-xs;
  line-height: 1;
}

.ask-countdown-icon {
  flex: none;
  width: $icon-size;
  height: $icon-size;
}

/* 逐题翻页：‹ n/N › */
.ask-pager {
  display: flex;
  flex: none;
  align-items: center;
  gap: $space-1;
}

.ask-pager-count {
  min-width: 48px;
  text-align: center;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}

/* 选项：编号（单选）/ 方框（多选）+ 主标 + 副描述 */
.ask-option {
  display: flex;
  width: 100%;
  align-items: flex-start;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-base);
  color: inherit;
  font: inherit;
  text-align: start;
  cursor: pointer;
  transition:
    background $duration-fast ease,
    border-color $duration-fast ease;

  &:hover {
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: none;
    /* 同 .ui-request-card：外描边与选中/高亮的 accent 信号打架，内描边中性色 */
    box-shadow: inset 0 0 0 1px var(--border-strong);
  }

  /* 选中态：淡青底。刻意不加粗边框——深色主题下 1px 亮青边在整行上过于抢眼，
     用户反馈「选区顶上加粗的绿线不需要」。边框留给键盘高亮（is-highlight）
     表达焦点位置。 */
  &.is-chosen {
    background: color-mix(in oklab, var(--accent) 12%, transparent);
  }

  /* 键盘高亮：焦点在哪一行（与「已选中」是两件事），只改边框色。
     高亮落在已选项上时也上色——那时边框就是「焦点 + 答案」的合并提示。 */
  &.is-highlight {
    border-color: var(--border-strong);
  }

  /* 「自定义回答」：与选项行同构的一行（编号 + 输入框），不是可点击的
     提交目标——没有 hover 变色与 pointer。 */
  &--custom {
    align-items: center;
    cursor: default;

    &:hover {
      background: var(--bg-base);
    }

    /* 选中态与普通选项完全同款（淡青底）：此前这里改成「只上边框」，
       理由是「行里已有输入框边框、再铺底色会打架」。实测那套视觉与旁边的
       选项不是一回事，用户看不出自定义行也处于选中态（2026-11-21 用户报）。
       输入框自身的边框由 ElInput 自己画，行的底色只做一层，不再叠加。 */
    &.is-chosen {
      background: color-mix(in oklab, var(--accent) 12%, transparent);
    }

    /* 输入框占满编号之后的余宽（横排下行内铺满用 flex 而不是 width:100%） */
    > .my-field {
      flex: 1;
      min-width: 0;
    }
  }
}

.ask-index {
  flex: none;
  width: 20px;
  margin-top: 1px;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}


/* 只在 .option-label（flex 行）内使用：推到行末，紧贴文案会读成标签的一部分。
 * 底/字用主题强调色（--accent / --accent-fg）：外观设置换主题色时跟着变，
 * 与「推荐项默认选中」的淡色底同一色系，一眼能对上。 */
.ask-recommended {
  margin-left: auto;
  padding: 1px $space-2;
  border-radius: $radius-full;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: $fs-xs;
  font-weight: 600;
}
</style>

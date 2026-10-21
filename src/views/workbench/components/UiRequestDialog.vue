<script setup lang="ts">
/**
 * OMP extension_ui_request 宿主应答：select/confirm/input/editor 用对话框，
 * notify 弹通知、open_url 打开浏览器后自动确认，ask 一次渲染多问题并批量作答。
 *
 * 工具审批（引擎的 `Allow tool: X` select）走专门布局：标题「操作需要授权：X」，
 * 正文拆成工具 chip + 逐条字段（命令/路径等独立代码块），选项做成纵向卡片并
 * 补一句作用范围说明（一次 / 本会话 / 不执行）。所有配色走 tokens.scss 的
 * CSS 变量，深浅色、强调色、字号滑杆自动跟随，没有独立外观。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MyInput, MyTextArea, notify } from '@/components/MyUI'
import { openExternalUrl } from '@/api/omp/commands'
import type { OmpAskAnswer } from '@/api/omp/types'
import type { OmpSession } from '@/services/omp/rpc-client'

const props = defineProps<{ session: OmpSession | null }>()
const { t } = useLocale()

const request = computed(() => props.session?.state.uiRequests[0] ?? null)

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

/** 选项显示文案：已知审批词走词条，其余原样（value 回发仍是引擎原文） */
function optionLabel(label: string): string {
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

/** 头部标题：审批 →「操作需要授权：工具名」，其余沿用引擎标题 */
const dialogTitle = computed(() => {
  if (approval.value.tool) return t('omp.approvalTitle', { tool: approval.value.tool })
  return request.value?.title || t('omp.uiRequestTitle')
})

/**
 * 选项视图模型：审批选项的差别全在**作用范围**上（一次 / 本会话 / 不执行），
 * 引擎只给英文 label，范围信息得在这里补齐——不写出来用户只能靠猜。
 * 非审批的 select（引擎别处发来的通用选项）保持原样：没有 label 就不编造说明。
 */
const optionViews = computed(() =>
  (request.value?.kind === 'select' ? request.value.options : []).map((option) => {
    const deny = /^\s*(deny|reject)\b/i.test(option.label)
    const session = APPROVAL_SESSION_OPTION.test(option.label)
    const allow = /^\s*(allow|approve)\b/i.test(option.label)
    let desc = option.description ?? ''
    if (!desc && approval.value.tool) {
      if (deny) desc = t('omp.approvalHintDeny')
      else if (session) desc = t('omp.approvalHintSession', { tool: approval.value.tool })
      else if (allow) desc = t('omp.approvalHintOnce')
    }
    return { value: option.value, label: optionLabel(option.label), desc, deny }
  }),
)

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
 * 监听挂在 document：EP 的 focus trap 在打开后把焦点放在对话框容器（`.el-dialog`）
 * 而不是我们的选项组，焦点位置不可控。实测（真实浏览器）焦点在容器时组件上的
 * keydown 根本收不到，箭头键完全没反应——这是「键盘不工作」的根因。
 */
function onSelectKeydown(event: KeyboardEvent): void {
  if (request.value?.kind !== 'select') return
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
    if (option) confirmSelect(option.value)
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
    const preselected =
      !question.multi && recommended !== undefined && question.options[recommended]
        ? [question.options[recommended].label]
        : []
    drafts[question.id] = { selected: preselected, custom: '' }
  }
  askDrafts.value = drafts
  askPage.value = 0
  askHighlight.value = 0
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
  const created: AskDraft = { selected: [], custom: '' }
  askDrafts.value = { ...askDrafts.value, [id]: created }
  return created
}

/** 单选：点选即替换；多选：切换该 label */
function toggleAskOption(questionId: string, label: string, multi: boolean): void {
  const draft = askDraft(questionId)
  if (multi) {
    const index = draft.selected.indexOf(label)
    if (index >= 0) draft.selected.splice(index, 1)
    else draft.selected.push(label)
  } else {
    draft.selected = draft.selected.includes(label) && draft.selected.length === 1 ? [] : [label]
  }
  // 触发响应式（draft 是嵌套对象，替换整体引用最稳）
  askDrafts.value = { ...askDrafts.value, [questionId]: draft }
}

function isAskChosen(questionId: string, label: string): boolean {
  return askDraft(questionId).selected.includes(label)
}

/**
 * 键盘选中（空格）：单选**设为该项**，多选切换。
 *
 * 与点击的 `toggleAskOption` 的差别只在单选：点击已选中项是「取消选择」（用户
 * 想要空答案），而键盘按空格重复落在同一项上应当保持选中——否则键盘用户
 * 连按两次空格就把答案清空了，没有任何提示。
 */
function selectAskOption(questionId: string, label: string, multi: boolean): void {
  const draft = askDraft(questionId)
  if (multi) {
    const index = draft.selected.indexOf(label)
    if (index >= 0) draft.selected.splice(index, 1)
    else draft.selected.push(label)
  } else {
    draft.selected = [label]
  }
  askDrafts.value = { ...askDrafts.value, [questionId]: draft }
}

/** 单选问题已选中选项时，不再接受自由文本（omp 侧会拒绝两者并存的答案） */
function customDisabled(questionId: string, multi: boolean): boolean {
  return !multi && askDraft(questionId).selected.length > 0
}

/**
 * 组装一条答案。
 *
 * **单选必须二选一**：omp 服务端校验会抛 `is single-select but carries more than one
 * answer`（实测 omp 18.8.4：`if(!multi && (selected.length>1 || selected.length>0 && custom))`），
 * 两个都发会导致整份响应被拒、用户答案全丢。所以单选选了选项就丢掉自由文本，
 * 只填了文本就不带 selectedOptions。
 */
function buildAnswer(question: { id: string; multi: boolean }): OmpAskAnswer {
  const draft = askDraft(question.id)
  const custom = draft.custom.trim()
  if (!question.multi) {
    // 单选：有选项则只发选项，否则只发文本（两者互斥）
    return custom
      ? { id: question.id, selectedOptions: [], customInput: custom }
      : { id: question.id, selectedOptions: draft.selected }
  }
  return {
    id: question.id,
    selectedOptions: draft.selected,
    ...(custom ? { customInput: custom } : {}),
  }
}

/** 每题至少要有一个答案（选项或自由文本），否则提交按钮禁用 */
const askComplete = computed(() => {
  const questions = request.value?.questions ?? []
  if (!questions.length) return false
  return questions.every((question) => {
    const draft = askDraft(question.id)
    return draft.selected.length > 0 || draft.custom.trim().length > 0
  })
})

/** 当前页的那道题（界面上一次只呈现一题） */
const askCurrent = computed(() => (request.value?.questions ?? [])[askPage.value] ?? null)

/** 还有下一题吗 */
const askHasNext = computed(() => askPage.value < (request.value?.questions?.length ?? 0) - 1)

/** 键盘高亮的选项下标（与「已选中」是两件事，见 onAskKeydown） */
const askHighlight = ref(0)

/** 选项组 DOM（↑↓ 移动后把焦点落到高亮项，屏幕阅读器才跟得上） */
const askOptionGroup = ref<HTMLElement | null>(null)

function focusAskOption(index: number): void {
  void nextTick(() => {
    askOptionGroup.value?.querySelectorAll<HTMLButtonElement>('.ask-option')[index]?.focus()
  })
}

/**
 * 「继续」在非末题上是「下一题」，在末题上是「提交」。
 *
 * 末题提交前必须过 `askComplete`：每题都得有答案，少一个 omp 就拒掉整份
 * （`Ask dialog response must carry N answers`）。这条检查不能只挂在按钮的
 * disabled 上——Enter 键走的是同一个函数，绕过了按钮禁用态。
 */
function askAdvance(): void {
  if (askHasNext.value) {
    askPage.value += 1
    askHighlight.value = 0
    return
  }
  if (!askComplete.value) return
  confirmAsk()
}

/**
 * 键盘：↑↓ 移动高亮，空格选中高亮项，Enter 推进（下一题 / 提交），Esc 忽略。
 *
 * 三条约定，各自对应一种输入设备，互不打架：
 * - **↑↓ 只移动高亮**（改 `askHighlight`），不动草稿。若方向键直接改选中态，
 *   多选题上用户想加一项、按两下方向键就把上一项取消了。
 * - **空格 = 选中高亮项**（单选设为该项、多选切换）。与点击同语义，但单选
 *   不会因重复按而清空——键盘用户没有「取消选择」的需求（取消走 Esc）。
 * - **Enter = 推进**，与页脚「继续」按钮同一语义。若 Enter 也用来选中，
 *   焦点停在某个选项上时按两下就会把刚选的那项又切掉（双击陷阱）。
 *
 * **焦点在输入框里时一律放行**：自由回答框是输入控件，↑↓ 是移动光标、
 * Enter 是确认输入。卡片若抢走这些键，用户就没法正常打字。
 */
function onAskKeydown(event: KeyboardEvent): void {
  const question = askCurrent.value
  if (!question) return
  const options = question.options
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  // 输入控件：方向键归光标、Enter 归输入，不劫持
  if (target.closest('input, textarea')) return
  // 翻页与页脚按钮：交给原生激活（否则空格会被我们改成「选中选项」）
  if (!target.closest('.ask-option') && target.closest('button')) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!options.length) return
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const next = (askHighlight.value + delta + options.length) % options.length
    askHighlight.value = next
    focusAskOption(next)
    return
  }
  if (event.key === ' ') {
    if (!options.length) return
    event.preventDefault()
    const label = options[askHighlight.value]?.label
    if (label) selectAskOption(question.id, label, question.multi)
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

function confirmAsk(): void {
  const current = request.value
  if (!current?.questions?.length) return
  const answers: OmpAskAnswer[] = current.questions.map(buildAnswer)
  void props.session?.respondUi(current.id, { answers })
}

// immediate：组件挂载时队列头可能已是 notify/open_url（用户离开工作台期间 omp 发来请求、
// 或切换任务重挂组件），不立即处理会永不应答并卡死整个 UI 请求队列
watch(request, (current) => {
  if (!current) return
  if (current.kind === 'input') inputValue.value = ''
  if (current.kind === 'editor') editorValue.value = ''
  if (current.kind === 'ask') resetAskDrafts()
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

/** 弹窗打开后把焦点落到选项组，方向键/回车才收得到 */
watch(request, (current) => {
  if (current?.kind === 'select') {
    selectIndex.value = 0
    void nextTick(() => selectGroup.value?.focus())
  }
})

/**
 * 键盘与 Esc 都挂 document：对话框内焦点由 EP focus trap 决定，落在容器/卡片/
 * 底部按钮都有可能，组件级监听收不全。只在 select 请求在队首时生效。
 */
onMounted(() => document.addEventListener('keydown', onSelectKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onSelectKeydown))

function cancel() {
  const current = request.value
  if (current) void props.session?.respondUi(current.id, { cancelled: true })
}

function confirmSelect(value: string) {
  const current = request.value
  if (current) void props.session?.respondUi(current.id, { value })
}

function confirmBoolean(confirmed: boolean) {
  const current = request.value
  if (current) void props.session?.respondUi(current.id, { confirmed })
}

function confirmInput() {
  const current = request.value
  if (current) void props.session?.respondUi(current.id, { value: inputValue.value })
}

function confirmEditor() {
  const current = request.value
  if (current) void props.session?.respondUi(current.id, { value: editorValue.value })
}
</script>

<template>
  <MyDialog
    :model-value="!!request && request.kind !== 'notify' && request.kind !== 'open_url'"
    :title="dialogTitle"
    width="560px"
  >
    <template v-if="request">
      <!-- 审批：结构化抬头（工具 chip + 逐条字段），替代原来的英文流水正文 -->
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

        <div v-for="detail in approval.details" :key="detail.key" class="approval-field">
          <span class="approval-field-label">{{ detail.label }}</span>
          <pre class="approval-field-value">{{ detail.text }}</pre>
        </div>

        <p v-for="(line, index) in approval.extra" :key="`extra-${index}`" class="approval-extra">
          {{ line.text }}
        </p>
      </div>

      <p v-else class="ui-request-message">{{ localizedMessage }}</p>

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
          }"
          :aria-selected="index === selectIndex"
          @focus="selectIndex = index"
          @click="confirmSelect(option.value)"
        >
          <span class="option-radio" :class="{ 'is-on': index === selectIndex }" aria-hidden="true" />
          <span class="option-copy">
            <span class="option-label">{{ option.label }}</span>
            <span v-if="option.desc" class="option-desc">{{ option.desc }}</span>
          </span>
          <span v-if="index === selectIndex" class="option-enter" aria-hidden="true">
            <span class="key-cap">↵</span>
          </span>
        </button>
      </div>

      <template v-else-if="request.kind === 'input'">
        <MyInput v-model="inputValue" autofocus @keydown.enter="confirmInput" />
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
        class="ui-request-ask"
        tabindex="0"
        @keydown="onAskKeydown"
      >
        <div class="ask-head">
          <div class="ask-head-main">
            <span v-if="askCurrent.header" class="ask-header">{{ askCurrent.header }}</span>
            <span class="ask-text">{{ askCurrent.question }}</span>
            <span v-if="askCurrent.multi" class="ask-multi-hint">{{ t('omp.askMultiHint') }}</span>
          </div>
          <!-- 逐题翻页：多题时才出现 -->
          <div v-if="(request.questions?.length ?? 0) > 1" class="ask-pager">
            <MyButton
              variant="ghost"
              size="small"
              :disabled="askPage === 0"
              :aria-label="t('omp.askPreviousQuestion')"
              @click="askPage -= 1; askHighlight = 0"
            >
              <MyIcon name="ArrowLeft" />
            </MyButton>
            <span class="ask-pager-count">{{ askPage + 1 }} / {{ request.questions?.length }}</span>
            <MyButton
              variant="ghost"
              size="small"
              :disabled="!askHasNext"
              :aria-label="t('omp.askNextQuestion')"
              @click="askPage += 1; askHighlight = 0"
            >
              <MyIcon name="ArrowRight" />
            </MyButton>
          </div>
        </div>

        <!-- 选项：编号 + 主标 + 副描述（多选多一个方框标记） -->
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
            @click="toggleAskOption(askCurrent.id, option.label, askCurrent.multi)"
          >
            <span v-if="askCurrent.multi" class="ask-box" :class="{ 'is-on': isAskChosen(askCurrent.id, option.label) }" aria-hidden="true" />
            <span v-else class="ask-index" aria-hidden="true">{{ index + 1 }}.</span>
            <span class="option-copy">
              <span class="option-label">
                {{ option.label }}
                <span v-if="askCurrent.recommended === index" class="ask-recommended">
                  {{ t('omp.askRecommended') }}
                </span>
              </span>
              <span v-if="option.description" class="option-desc">{{ option.description }}</span>
            </span>
          </button>
        </div>

        <MyInput
          v-model="askDraft(askCurrent.id).custom"
          size="small"
          :disabled="customDisabled(askCurrent.id, askCurrent.multi)"
          :placeholder="
            customDisabled(askCurrent.id, askCurrent.multi)
              ? t('omp.askCustomDisabled')
              : t('omp.askCustomPlaceholder')
          "
        />
      </div>

      <div v-else class="ui-request-fallback">{{ t('omp.uiRequestFallback') }}</div>
    </template>

    <template #footer>
      <template v-if="request && request.kind === 'select'">
        <!-- 单条 flex 行：EP 的 footer 是 text-align:right，靠插槽内元素自排版 -->
        <div class="ui-request-footer">
          <div class="ui-request-keys">
            <span><kbd>↑</kbd><kbd>↓</kbd> {{ t('omp.approvalKeysSwitch') }}</span>
            <span><kbd>↵</kbd> {{ t('omp.approvalKeysConfirm') }}</span>
            <span><kbd>Esc</kbd> {{ t('omp.approvalKeysCancel') }}</span>
          </div>
          <MyButton @click="cancel">{{ t('common.cancel') }}</MyButton>
        </div>
      </template>
      <template v-else-if="request && request.kind === 'confirm'">
        <MyButton @click="confirmBoolean(false)">{{ t('common.no') }}</MyButton>
        <MyButton variant="primary" @click="confirmBoolean(true)">{{ t('common.yes') }}</MyButton>
      </template>
      <template v-else-if="request && request.kind === 'ask'">
        <!-- 键盘提示 + 按钮：非末题按「继续」是翻到下一题，末题才是提交整份 -->
        <div class="ui-request-footer">
          <div class="ui-request-keys">
            <span>{{ t('omp.askKeyboardHint') }}</span>
          </div>
          <MyButton @click="cancel">{{ t('common.cancel') }}</MyButton>
          <MyButton
            variant="primary"
            :disabled="!askHasNext && !askComplete"
            @click="askAdvance"
          >
            {{ askHasNext ? t('omp.askNext') : t('common.confirm') }}
          </MyButton>
        </div>
      </template>
      <template v-else-if="request && (request.kind === 'input' || request.kind === 'editor')">
        <MyButton @click="cancel">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="request.kind === 'input' ? confirmInput() : confirmEditor()">
          {{ t('common.confirm') }}
        </MyButton>
      </template>
      <template v-else>
        <MyButton @click="cancel">{{ t('common.close') }}</MyButton>
      </template>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.ui-request-message {
  margin: 0 0 $space-3;
  font-size: $fs-sm;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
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

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 键盘高亮 / 指针悬停同一种强调：边框 + 底色（另有 aria-selected，不单靠颜色） */
.ui-request-card.is-active {
  border-color: var(--accent);
  background: color-mix(in oklab, var(--accent) 12%, transparent);
}

/* 拒绝项：高亮时换成危险色，避免「高亮=许可」的误读 */
.ui-request-card.is-active.is-danger {
  border-color: var(--danger);
  background: color-mix(in oklab, var(--danger) 12%, transparent);
}

/* 单选圆点：实心环表示当前项 */
.option-radio {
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
  display: block;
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
  max-height: 52vh;
  overflow-y: auto;
  /* 键盘操作（↑↓/Enter/Esc）需要焦点落在卡片上 */
  outline: none;

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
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
  font-size: $fs-sm;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.ask-multi-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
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
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  /* 选中态：底色 + 边框，不单靠颜色区分（同时有 aria-pressed） */
  &.is-chosen {
    border-color: var(--accent);
    background: color-mix(in oklab, var(--accent) 12%, transparent);
  }

  /* 键盘高亮：与「已选中」是两件事，只改边框色 */
  &.is-highlight {
    border-color: var(--border-strong);
  }
}

.ask-box {
  flex: none;
  width: 14px;
  height: 14px;
  margin-top: 3px;
  border: 1px solid var(--border-strong);
  border-radius: 3px;

  &.is-on {
    border-color: var(--accent);
    background: var(--accent);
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

.ask-recommended {
  margin-left: $space-2;
  font-size: $fs-xs;
  color: var(--success);
}
</style>

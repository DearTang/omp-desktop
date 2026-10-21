<script setup lang="ts">
/**
 * 手机端 UI 请求应答：confirm / select / input / ask。
 *
 * 与桌面端 `UiRequestDialog` 同一份数据源（`state.uiRequests`，由共用的
 * transcript 解析），但只保留手机上能真正完成的四类：
 *
 * - `confirm` / `select` / `input` / `ask`：在这里作答，回发 `extension_ui_response`。
 * - `notify` / `open_url`：**自动应答为已确认**，并在界面上说明「该操作需在电脑上完成」。
 *   这两类不能假装成用户点过：open_url 是 OAuth 授权，答案页在电脑上的浏览器里，
 *   手机上「确认」只会让流程卡在一个回不来的回调地址上。
 *
 * 为什么值得做：工具审批在 RPC 模式里是 `ui.select(全文, ['Approve','Deny'])`，
 * 不应答就一直挂着——远端会变成一块只能看的玻璃。
 */
import { computed, ref, watch } from 'vue'
import { remote } from '../store'

const props = defineProps<{ tab: string }>()

/** 队列头：与桌面端同一口径（先应答最老的那一个）。 */
const request = computed(() => remote.sessions.get(props.tab)?.uiRequests[0] ?? null)

const canWrite = computed(() => remote.canWrite())

const inputValue = ref('')
const editorValue = ref('')

/** ask 草稿：questionId → { selected: label[], custom: string } */
const askDrafts = ref<Record<string, { selected: string[]; custom: string }>>({})

watch(request, (current) => {
  if (!current) return
  if (current.kind === 'input') inputValue.value = ''
  if (current.kind === 'editor') editorValue.value = ''
  if (current.kind === 'ask') {
    // 推荐项预选：多选按 recommended 展开，单选推荐项就是默认值
    const drafts: Record<string, { selected: string[]; custom: string }> = {}
    for (const question of current.questions ?? []) {
      const recommended = question.recommended
      const preselected =
        recommended !== undefined && question.options[recommended] ? [question.options[recommended]!.label] : []
      drafts[question.id] = { selected: preselected, custom: '' }
    }
    askDrafts.value = drafts
  }
})

/* ---------- 应答 ---------- */

function answer(fields: Record<string, unknown>): void {
  const current = request.value
  if (!current || !canWrite.value) return
  void remote.respondUi(props.tab, current.id, fields)
}

/**
 * notify / open_url 自动放行。
 *
 * 桌面端的 UiRequestDialog 也走同一路径（见它的 immediate watch）：两端都处理
 * 同一条请求是幂等的——第二次应答 omp 会因请求已结而忽略。
 */
watch(request, (current) => {
  if (!current) return
  if (current.kind !== 'notify' && current.kind !== 'open_url') return
  answer({ confirmed: true })
})

/**
 * 引擎审批正文的行首汉化（与桌面端 `zh.ts` 的 approvalLine* 同一套词，含全角冒号）。
 * 冒号必须补回来：替换掉的是「Allow tool: 」整段（含它后面的冒号），不加回来
 * 标签与内容就粘成「允许工具bash」。这是显示层的事，回发仍是引擎给的原值。
 */
const APPROVAL_LINE_PREFIXES: Array<[pattern: RegExp, label: string]> = [
  [/^\s*Origin:\s*MCP server tool/i, '来源：MCP 服务器工具'],
  [/^\s*(Allow|Approve)\s+tool\s*[:：]\s*/i, '允许工具：'],
  [/^\s*Reason\s*[:：]\s*/i, '原因：'],
  [/^\s*Command\s*[:：]\s*/i, '命令：'],
  [/^\s*Path\s*[:：]\s*/i, '路径：'],
  [/^\s*File\s*[:：]\s*/i, '文件：'],
  [/^\s*URL\s*[:：]\s*/i, '地址：'],
  [/^\s*Content\s*[:：]\s*/i, '内容：'],
  [/^\s*Code\s*[:：]\s*/i, '代码：'],
  [/^\s*Pattern\s*[:：]\s*/i, '匹配模式：'],
]

/** 选项显示文案：命中的行首动作词译成中文，后面的尾巴（工具名、`all` 等）原样保留。
 *  精确匹配先试：`Approve` 与 `Allow` 是绝大多数帧的原词。 */
const APPROVAL_OPTION_LABELS: Record<string, string> = {
  Allow: '允许',
  Approve: '允许',
  Deny: '拒绝',
  Reject: '拒绝',
}

const APPROVAL_OPTION_PREFIXES: Array<[pattern: RegExp, word: string]> = [
  [/^\s*(allow|approve)\b/i, '允许'],
  [/^\s*(deny|reject)\b/i, '拒绝'],
]

function optionLabel(label: string): string {
  const exact = APPROVAL_OPTION_LABELS[label]
  if (exact) return exact
  for (const [pattern, word] of APPROVAL_OPTION_PREFIXES) {
    const matched = pattern.exec(label)
    if (!matched) continue
    const tail = label.slice(matched[0].length).trim()
    return tail ? `${word} ${tail}` : word
  }
  return label
}

/** 审批抬头的工具名：正文里 `Allow tool: bash` 的 bash */
const approvalTool = computed(
  () => messageLines.value.find((line) => line.key === '允许工具：')?.text.trim() ?? '',
)


interface MessageLine {
  key: string
  label: string
  text: string
}

const messageLines = computed<MessageLine[]>(() =>
  (request.value?.message ?? '')
    .split('\n')
    .map((line) => {
      for (const [pattern, label] of APPROVAL_LINE_PREFIXES) {
        const matched = pattern.exec(line)
        if (matched) return { key: label, label, text: line.slice(matched[0].length) }
      }
      return { key: '', label: '', text: line }
    }),
)

const localizedMessage = computed(() =>
  messageLines.value.map((line) => `${line.label}${line.text}`).join('\n'),
)

const isApproval = computed(() =>
  (request.value?.message ?? '').match(/^\s*(Allow|Approve)\s+tool/im) !== null,
)

/* ---------- ask ---------- */

function askDraft(id: string): { selected: string[]; custom: string } {
  const existing = askDrafts.value[id]
  if (existing) return existing
  const created = { selected: [] as string[], custom: '' }
  askDrafts.value = { ...askDrafts.value, [id]: created }
  return created
}

function toggleAskOption(questionId: string, label: string, multi: boolean): void {
  const draft = askDraft(questionId)
  if (multi) {
    const index = draft.selected.indexOf(label)
    if (index >= 0) draft.selected.splice(index, 1)
    else draft.selected.push(label)
  } else {
    draft.selected = draft.selected.includes(label) && draft.selected.length === 1 ? [] : [label]
  }
  askDrafts.value = { ...askDrafts.value, [questionId]: draft }
}

/** 单选已选中选项时不再接受自由文本（omp 会拒绝两者并存的答案） */
function customDisabled(questionId: string, multi: boolean): boolean {
  return !multi && askDraft(questionId).selected.length > 0
}

/** 单选必须二选一：选项与自由文本互斥，否则整份 answers 被服务端拒 */
function buildAnswer(question: { id: string; multi: boolean }): Record<string, unknown> {
  const draft = askDraft(question.id)
  const custom = draft.custom.trim()
  if (!question.multi) {
    return custom ? { id: question.id, selectedOptions: [], customInput: custom } : { id: question.id, selectedOptions: draft.selected }
  }
  return { id: question.id, selectedOptions: draft.selected, ...(custom ? { customInput: custom } : {}) }
}

const askComplete = computed(() => {
  const questions = request.value?.questions ?? []
  if (!questions.length) return false
  return questions.every((question) => {
    const draft = askDraft(question.id)
    return draft.selected.length > 0 || draft.custom.trim().length > 0
  })
})

function confirmAsk(): void {
  const current = request.value
  if (!current?.questions?.length) return
  answer({ answers: current.questions.map(buildAnswer) })
}

function isAskChosen(questionId: string, label: string): boolean {
  return askDraft(questionId).selected.includes(label)
}

/* ---------- editor ---------- */

function confirmEditor(): void {
  answer({ value: editorValue.value })
}
</script>

<template>
  <div v-if="request" class="approve" role="dialog" aria-label="待确认操作">
    <header class="approve-head">
      <span class="approve-title">
        {{ isApproval ? `操作需要授权：${approvalTool}` : request.title || '需要确认' }}
      </span>
      <span class="approve-tab">{{ remote.tabs.value.find((item) => item.id === props.tab)?.title ?? '' }}</span>
    </header>

    <div class="approve-body">
      <!-- 审批正文：工具名 + 逐条字段（命令/路径单独代码块），与桌面端同一拆分 -->
      <template v-if="isApproval">
        <pre v-for="line in messageLines.filter((item) => item.text.trim())" :key="line.key + line.text" class="detail">{{
          `${line.label}${line.text}`
        }}</pre>
      </template>
      <p v-else class="message">{{ localizedMessage }}</p>

      <!-- ask：逐题选择 + 自由文本 -->
      <section v-if="request.kind === 'ask'" class="ask">
        <section v-for="question in request.questions ?? []" :key="question.id" class="question">
          <p v-if="question.header" class="q-head">{{ question.header }}</p>
          <p class="q-text">{{ question.question }}</p>
          <button
            v-for="option in question.options"
            :key="option.label"
            type="button"
            class="option"
            :class="{ on: isAskChosen(question.id, option.label) }"
            :disabled="!canWrite"
            @click="toggleAskOption(question.id, option.label, question.multi)"
          >
            <span class="option-mark">{{ question.multi ? '☐' : '○' }}</span>
            <span class="option-body">
              <span class="option-label">{{ option.label }}</span>
              <span v-if="option.description" class="option-desc">{{ option.description }}</span>
            </span>
          </button>
          <textarea
            v-model="askDraft(question.id).custom"
            class="input multi"
            rows="1"
            :disabled="!canWrite || customDisabled(question.id, question.multi)"
            placeholder="其他回答…"
          />
        </section>
        <button type="button" class="send" :disabled="!canWrite || !askComplete" @click="confirmAsk">提交回答</button>
      </section>

      <!-- select / confirm：纵向选项卡片 -->
      <template v-else-if="request.kind === 'select' || request.kind === 'confirm'">
        <button
          v-for="option in request.options"
          :key="option.value || option.label"
          type="button"
          class="option"
          :class="{ danger: /^(deny|reject)/i.test(option.label) }"
          :disabled="!canWrite"
          @click="answer({ value: option.value || option.label })"
        >
          <span class="option-body">
            <span class="option-label">{{ optionLabel(option.label) }}</span>
            <span v-if="option.description" class="option-desc">{{ option.description }}</span>
          </span>
        </button>
        <!-- 没有选项的 confirm：两个显式按钮，比一个空选项列表可用 -->
        <div v-if="!request.options.length" class="row">
          <button type="button" class="send" :disabled="!canWrite" @click="answer({ confirmed: true })">确认</button>
          <button type="button" class="send ghost" :disabled="!canWrite" @click="answer({ confirmed: false })">
            拒绝
          </button>
        </div>
      </template>

      <!-- input：单行 -->
      <template v-else-if="request.kind === 'input'">
        <input
          v-model="inputValue"
          class="input"
          :disabled="!canWrite"
          placeholder="请输入…"
          @keydown.enter.prevent="answer({ value: inputValue })"
        />
        <div class="row">
          <button type="button" class="send" :disabled="!canWrite" @click="answer({ value: inputValue })">提交</button>
          <button type="button" class="send ghost" :disabled="!canWrite" @click="answer({ cancelled: true })">
            取消
          </button>
        </div>
      </template>

      <!-- editor：多行 -->
      <template v-else-if="request.kind === 'editor'">
        <textarea v-model="editorValue" class="input multi" rows="5" :disabled="!canWrite" />
        <div class="row">
          <button type="button" class="send" :disabled="!canWrite" @click="confirmEditor">提交</button>
          <button type="button" class="send ghost" :disabled="!canWrite" @click="answer({ cancelled: true })">
            取消
          </button>
        </div>
      </template>
    </div>

    <footer v-if="!canWrite" class="approve-foot">当前链接是只读的，无法应答；请在电脑上确认。</footer>
    <footer v-else class="approve-foot">电脑上也可以确认——两边任意一处应答都会让这次操作继续。</footer>
  </div>
</template>

<style scoped lang="scss">
.approve {
  flex: none;
  display: flex;
  flex-direction: column;
  max-height: 62vh;
  margin: $space-2;
  border: 1px solid var(--accent);
  border-radius: $radius-lg;
  background: var(--bg-surface);
  box-shadow: 0 8px 24px rgb(0 0 0 / 45%);
  overflow: hidden;
}

.approve-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--accent-subtle);
}

.approve-title {
  flex: 1;
  min-width: 0;
  font-size: $fs-sm;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.approve-tab {
  flex: none;
  max-width: 40%;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.approve-body {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  overflow-y: auto;
}

.message {
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-sm;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
}

.detail {
  margin: 0;
  padding: $space-2 $space-3;
  border-radius: $radius-md;
  background: var(--bg-base);
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: $fs-xs;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-all;
}

.option {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  width: 100%;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-base);
  color: inherit;
  font: inherit;
  font-size: $fs-sm;
  text-align: left;
  cursor: pointer;

  &:active {
    background: var(--bg-elevated);
  }

  &.on {
    border-color: var(--accent);
    background: var(--accent-subtle);
  }

  &.danger {
    color: var(--danger);
  }

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
}

.option-mark {
  flex: none;
  color: var(--text-tertiary);
}

.option-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.option-label {
  font-family: $font-mono;
  word-break: break-all;
}

.option-desc {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.ask {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.question {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.q-head {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.q-text {
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-sm;
  line-height: 1.6;
}

.input {
  width: 100%;
  /* iOS 上 <16px 会触发聚焦时自动放大整页 */
  font-size: 16px;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-base);
  color: var(--text-primary);
  font-family: inherit;

  &:focus {
    outline: none;
    border-color: var(--accent);
  }

  &:disabled {
    color: var(--text-disabled);
  }
}

.multi {
  resize: vertical;
  line-height: 1.6;
}

.row {
  display: flex;
  gap: $space-2;
}

.send {
  flex: 1;
  min-height: 40px;
  border: 0;
  border-radius: $radius-md;
  background: var(--accent);
  color: var(--accent-fg);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }

  &.ghost {
    border: 1px solid var(--border-base);
    background: transparent;
    color: var(--text-secondary);
  }
}

.approve-foot {
  padding: $space-2 $space-3;
  border-top: 1px solid var(--border-subtle);
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.6;
}
</style>
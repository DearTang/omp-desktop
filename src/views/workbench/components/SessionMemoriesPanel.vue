<script setup lang="ts">
/**
 * 会话规则面板（会话记忆 + 路径护栏）：条目属于项目，挂载属于会话。
 *
 * 两类条目，一套交互：
 * - **会话记忆** `{名称, 正文}`：自由文本，只做指引，注入系统提示词。
 * - **路径护栏** `{名称, 允许路径[]}`：结构化，除注入提示词外还会挂一个 omp 扩展
 *   真拦越界写入。护栏拦不住 bash（输入只有一条命令串），面板里写明。
 *
 * 记忆属于项目、挂载属于会话——所以列表只列一份（就是本项目的全部条目），
 * 勾选框直接表达「这个会话用不用它」。同一项目的多个会话各持一份勾选，
 * 「3 个会话做功能 a、2 个做功能 b」就是 3 份和 2 份不同的勾选。
 *
 * 注入发生在会话启动时（--append-system-prompt），omp 的 system prompt 进程内
 * 不可变，所以改动只能重开会话生效——底部常驻说明 + 「重开会话」按钮。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyCheckbox, MyDialog, MyIcon, MyInput, MyResultState, MyTag, MyTextArea, confirmDialog, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import {
  createGuardrail,
  createMemory,
  deleteGuardrail,
  deleteMemory,
  guardrailIdsOf,
  listGuardrailsOf,
  listMemoriesOf,
  memoryIdsOf,
  setSessionGuardrails,
  setSessionMemories,
  updateGuardrail,
  updateMemory,
} from '@/services/omp/session-memories'

const props = withDefaults(
  defineProps<{
    modelValue: boolean
    sessionId: string
    projectPath: string
    /**
     * false = 草稿态（欢迎页）：还没有会话，重开无意义，提示语与标记一并改口径。
     * 必须用 withDefaults 显式给 true——类型式可选 Boolean prop 会被编译器补出运行时
     * `type: Boolean` 声明，缺省时 Vue 填 **false** 而非 undefined。
     */
    restartable?: boolean
  }>(),
  { restartable: true },
)
const emit = defineEmits<{ (event: 'update:modelValue', value: boolean): void; (event: 'restart'): void }>()

defineOptions({ name: 'SessionMemoriesPanel' })

const { t } = useLocale()

/** 新增态用这个哨兵 id，与既有条目的 id 区分开 */
const NEW = '__new__'
type Tab = 'memory' | 'guard'
const activeTab = ref<Tab>('memory')

const editingId = ref<string | null>(null)
const draftName = ref('')
const draftBody = ref('')
const draftAllow = ref('')

const rows = computed(() => listMemoriesOf(props.projectPath))
const guardrails = computed(() => listGuardrailsOf(props.projectPath))
const attachedMemoryIds = computed(() => memoryIdsOf(props.sessionId))
const attachedGuardrailIds = computed(() => guardrailIdsOf(props.sessionId))
const hasProject = computed(() => !!props.projectPath.trim())
// 刻意不叫 restartable：同名 setup 变量会与 defineProps 声明的 prop 在模板里撞名
const canRestart = computed(() => props.restartable)
const dialogTitle = computed(() =>
  activeTab.value === 'guard' ? t('omp.sessionGuardPanelTitle') : t('omp.sessionMemoryPanelTitle'),
)

/** 护栏路径一行一个；去空行交给服务层，这里只做拆分 */
const allowLines = computed(() =>
  draftAllow.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean),
)

const memoryCanSave = computed(() => !!draftName.value.trim() && !!draftBody.value.trim())
const guardCanSave = computed(() => !!draftName.value.trim() && allowLines.value.length > 0)

const inUseLabel = computed(() =>
  canRestart.value ? t('omp.sessionMemoryInUse') : t('omp.sessionMemoryWillUse'),
)
const countLabel = computed(() =>
  canRestart.value
    ? t('omp.sessionMemoryAttachedCount', { n: attachedMemoryIds.value.length })
    : t('omp.sessionMemoryPendingCount', { n: attachedMemoryIds.value.length }),
)
const guardCountLabel = computed(() =>
  canRestart.value
    ? t('omp.sessionGuardAttachedCount', { n: attachedGuardrailIds.value.length })
    : t('omp.sessionGuardPendingCount', { n: attachedGuardrailIds.value.length }),
)

function resetEditor(): void {
  editingId.value = null
  draftName.value = ''
  draftBody.value = ''
  draftAllow.value = ''
}

/** 切页签时收起编辑态：别把记忆的半截草稿带到护栏页去 */
watch(activeTab, () => resetEditor())

function startCreate(): void {
  editingId.value = NEW
  draftName.value = ''
  draftBody.value = ''
  draftAllow.value = ''
}

function startEdit(id: string, name: string, body: string, allow?: string[]): void {
  editingId.value = id
  draftName.value = name
  draftBody.value = body ?? ''
  draftAllow.value = (allow ?? []).join('\n')
}

/** 勾选变更：保持既有顺序，取消的摘掉、新勾的追加到末尾——顺序即注入顺序 */
function toggleMemory(id: string, on: boolean): void {
  const current = attachedMemoryIds.value
  setSessionMemories(
    props.sessionId,
    on ? [...current.filter((item) => item !== id), id] : current.filter((item) => item !== id),
  )
}

function toggleGuardrail(id: string, on: boolean): void {
  const current = attachedGuardrailIds.value
  setSessionGuardrails(
    props.sessionId,
    on ? [...current.filter((item) => item !== id), id] : current.filter((item) => item !== id),
  )
}

function saveMemory(): void {
  if (!memoryCanSave.value) return
  const name = draftName.value
  const body = draftBody.value
  if (editingId.value === NEW) {
    if (!createMemory(props.projectPath, name, body)) return
    toast(t('omp.sessionMemoryCreated'), { type: 'success' })
  } else if (editingId.value) {
    if (!updateMemory(props.projectPath, editingId.value, { name, body })) return
    toast(t('omp.sessionMemorySaved'), { type: 'success' })
  }
  resetEditor()
}

function saveGuardrail(): void {
  if (!guardCanSave.value) return
  const name = draftName.value
  const allow = allowLines.value
  if (editingId.value === NEW) {
    if (!createGuardrail(props.projectPath, name, allow)) return
    toast(t('omp.sessionGuardCreated'), { type: 'success' })
  } else if (editingId.value) {
    if (!updateGuardrail(props.projectPath, editingId.value, { name, allow })) return
    toast(t('omp.sessionGuardSaved'), { type: 'success' })
  }
  resetEditor()
}

async function removeMemory(id: string, name: string): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.sessionMemoryDeleteTitle'),
    message: t('omp.sessionMemoryDeleteConfirm', { name }),
    type: 'warning',
  })
  if (!confirmed) return
  if (!deleteMemory(props.projectPath, id)) return
  // 删掉的正是正在编辑的那条时把表单收起来，否则会留一条指向空气的草稿
  if (editingId.value === id) resetEditor()
  toast(t('omp.sessionMemoryDeleted'), { type: 'success' })
}

async function removeGuardrail(id: string, name: string): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.sessionGuardDeleteTitle'),
    message: t('omp.sessionGuardDeleteConfirm', { name }),
    type: 'warning',
  })
  if (!confirmed) return
  if (!deleteGuardrail(props.projectPath, id)) return
  if (editingId.value === id) resetEditor()
  toast(t('omp.sessionGuardDeleted'), { type: 'success' })
}

function close(): void {
  emit('update:modelValue', false)
}

function restart(): void {
  emit('restart')
  close()
}

// 关闭时收起编辑态：下次打开是干净的列表，而不是上次没存完的半截草稿
watch(
  () => props.modelValue,
  (open) => {
    if (!open) resetEditor()
  },
)
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="dialogTitle"
    width="min(640px, calc(100vw - 48px))"
    body-scroll
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <!-- 页签：两类条目一套交互，靠页签分开 -->
    <div class="tab-strip">
      <button type="button" class="tab-btn" :class="{ active: activeTab === 'memory' }" @click="activeTab = 'memory'">
        {{ t('omp.sessionMemoryPanelTitle') }}
      </button>
      <button type="button" class="tab-btn" :class="{ active: activeTab === 'guard' }" @click="activeTab = 'guard'">
        {{ t('omp.sessionGuardPanelTitle') }}
      </button>
    </div>

    <template v-if="activeTab === 'memory'">
      <p class="panel-hint">{{ t('omp.sessionMemoryPanelHint') }}</p>
      <div class="panel-toolbar">
        <span class="panel-count">{{ countLabel }}</span>
        <span class="panel-flex" />
        <MyButton variant="secondary" size="small" :disabled="!hasProject" @click="startCreate">
          <template #prefix><MyIcon name="Plus" /></template>
          {{ t('omp.sessionMemoryAdd') }}
        </MyButton>
      </div>

      <MyResultState v-if="!hasProject" type="empty" :title="t('omp.sessionMemoryNoProject')" compact />
      <MyResultState
        v-else-if="rows.length === 0"
        type="empty"
        :title="t('omp.sessionMemoryEmpty')"
        :description="t('omp.sessionMemoryScopeHint')"
        compact
      />

      <ul v-else class="rule-list">
        <li v-for="row in rows" :key="row.id" class="rule-row">
          <div class="rule-main">
            <MyCheckbox
              :model-value="attachedMemoryIds.includes(row.id)"
              bare
              :aria-label="row.name"
              @update:model-value="(value) => toggleMemory(row.id, Boolean(value))"
            />
            <span class="rule-name" :title="row.body">{{ row.name }}</span>
            <MyTag v-if="attachedMemoryIds.includes(row.id)" size="small" type="success">{{ inUseLabel }}</MyTag>
            <span class="panel-flex" />
            <button type="button" class="row-btn" :title="t('omp.sessionMemoryEdit')" @click="startEdit(row.id, row.name, row.body)">
              <MyIcon name="EditPen" />
            </button>
            <button type="button" class="row-btn row-btn--danger" :title="t('omp.sessionMemoryDelete')" @click="removeMemory(row.id, row.name)">
              <MyIcon name="Delete" />
            </button>
          </div>
        </li>
      </ul>

      <div v-if="editingId && activeTab === 'memory'" class="rule-editor">
        <MyInput v-model="draftName" size="small" :placeholder="t('omp.sessionMemoryNamePlaceholder')" />
        <MyTextArea
          v-model="draftBody"
          :autosize="{ minRows: 3, maxRows: 10 }"
          :placeholder="t('omp.sessionMemoryBodyPlaceholder')"
        />
        <div class="editor-actions">
          <span class="panel-flex" />
          <MyButton variant="secondary" size="small" @click="resetEditor">{{ t('common.cancel') }}</MyButton>
          <MyButton variant="primary" size="small" :disabled="!memoryCanSave" @click="saveMemory">{{ t('common.save') }}</MyButton>
        </div>
      </div>
    </template>

    <template v-else>
      <p class="panel-hint">{{ t('omp.sessionGuardPanelHint') }}</p>
      <p class="panel-limit">{{ t('omp.sessionGuardLimit') }}</p>
      <p class="panel-limit">{{ t('omp.sessionGuardDefault') }}</p>
      <div class="panel-toolbar">
        <span class="panel-count">{{ guardCountLabel }}</span>
        <span class="panel-flex" />
        <MyButton variant="secondary" size="small" :disabled="!hasProject" @click="startCreate">
          <template #prefix><MyIcon name="Plus" /></template>
          {{ t('omp.sessionGuardAdd') }}
        </MyButton>
      </div>

      <MyResultState v-if="!hasProject" type="empty" :title="t('omp.sessionMemoryNoProject')" compact />
      <MyResultState
        v-else-if="guardrails.length === 0"
        type="empty"
        :title="t('omp.sessionGuardEmpty')"
        :description="t('omp.sessionGuardScopeHint')"
        compact
      />

      <ul v-else class="rule-list">
        <li v-for="row in guardrails" :key="row.id" class="rule-row">
          <div class="rule-main">
            <MyCheckbox
              :model-value="attachedGuardrailIds.includes(row.id)"
              bare
              :aria-label="row.name"
              @update:model-value="(value) => toggleGuardrail(row.id, Boolean(value))"
            />
            <span class="rule-name" :title="row.allow.join('\n')">{{ row.name }}</span>
            <span class="rule-allow">{{ row.allow.join('、') }}</span>
            <MyTag v-if="attachedGuardrailIds.includes(row.id)" size="small" type="success">{{ inUseLabel }}</MyTag>
            <span class="panel-flex" />
            <button type="button" class="row-btn" :title="t('omp.sessionGuardEdit')" @click="startEdit(row.id, row.name, '', row.allow)">
              <MyIcon name="EditPen" />
            </button>
            <button type="button" class="row-btn row-btn--danger" :title="t('omp.sessionGuardDelete')" @click="removeGuardrail(row.id, row.name)">
              <MyIcon name="Delete" />
            </button>
          </div>
        </li>
      </ul>

      <div v-if="editingId && activeTab === 'guard'" class="rule-editor">
        <MyInput v-model="draftName" size="small" :placeholder="t('omp.sessionGuardNamePlaceholder')" />
        <MyTextArea
          v-model="draftAllow"
          :autosize="{ minRows: 3, maxRows: 10 }"
          :placeholder="t('omp.sessionGuardAllowPlaceholder')"
        />
        <div class="editor-actions">
          <span class="panel-flex" />
          <MyButton variant="secondary" size="small" @click="resetEditor">{{ t('common.cancel') }}</MyButton>
          <MyButton variant="primary" size="small" :disabled="!guardCanSave" @click="saveGuardrail">{{ t('common.save') }}</MyButton>
        </div>
      </div>
    </template>

    <template #footer>
      <div class="panel-footer">
        <span class="footer-note">
          {{ canRestart ? t('omp.sessionMemoryRestartHint') : t('omp.sessionMemoryDraftHint') }}
        </span>
        <MyButton v-if="canRestart" variant="secondary" :disabled="!sessionId" @click="restart">
          {{ t('omp.sessionMemoryRestart') }}
        </MyButton>
        <MyButton variant="primary" @click="close">{{ t('common.close') }}</MyButton>
      </div>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.tab-strip {
  display: flex;
  gap: $space-1;
  margin-bottom: $space-3;
  border-bottom: 1px solid var(--border-subtle);
}

.tab-btn {
  padding: $space-2 $space-3;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }

  &.active {
    border-bottom-color: var(--accent);
    color: var(--accent);
    font-weight: 600;
  }
}

.panel-hint {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-secondary);
}

/* 护栏的能力边界要说透：它拦得住文件类工具，拦不住 bash */
.panel-limit {
  margin: 0 0 $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.panel-toolbar {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-2;
}

.panel-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.panel-flex {
  flex: 1;
}

.rule-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

/* 行高交给 hover 背景撑开，不要固定 height——名称可能换行 */
.rule-row + .rule-row {
  border-top: 1px solid var(--border-subtle);
}

.rule-main {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 0;
  min-width: 0;
}

.rule-name {
  flex-shrink: 0;
  max-width: 45%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.rule-allow {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.row-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &--danger:hover {
    color: var(--danger);
  }
}

.rule-editor {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  margin-top: $space-3;
  padding-top: $space-3;
  border-top: 1px solid var(--border-subtle);
}

/* MyInput/MyTextArea 的 class 会透传到 el-input/el-input__wrapper，不带作用域 id，宽度要靠外层约束 */
.rule-editor > * {
  min-width: 0;
}

.editor-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.panel-footer {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
}

.footer-note {
  flex: 1;
  min-width: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}
</style>

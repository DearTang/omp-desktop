<script setup lang="ts">
/**
 * 目标模式（omp RPC goal / goal_updated 帧）。
 *
 * 与「智能计划」是两回事，刻意不复用：智能计划是「先出计划、等确认」的一次性闸门，
 * 而 goal 是**持久目标**——omp 侧记账（token 预算 / 用时 / 生命周期），agent 每轮都能
 * 看到它，且目标未达成会继续推进。所以这里做成常驻芯片 + 管理对话框，而不是转录里的卡片。
 *
 * 关键实测结论（决定了文案与交互）：
 * - `create` **不会自动起跑 agent**，目标登记后等用户下一条消息 —— 所以新建不需要额外告诫；
 * - 暂停时 `state.enabled=false` 但 `mode` 仍是 `'active'`，判断暂停只能看 enabled；
 * - `timeUsedSeconds` 是墙钟时长（空闲也累加），文案写「已用时长」而非「工作时长」。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MyInput, MyProgress, MyTag, MyTextArea, confirmDialog, toast } from '@/components/MyUI'
import type { OmpGoalState, OmpGoalStatus } from '@/api/omp/types'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { WelcomeGoalDraft } from './welcome-draft'

const props = defineProps<{ session?: OmpSession | null }>()
const { t } = useLocale()

const open = defineModel<boolean>({ default: false })
/** 欢迎态（无会话）的预选目标：提交只写草稿，等新会话起来由 welcome 链路登记 */
const draftGoal = defineModel<WelcomeGoalDraft | null>('draftGoal', { default: null })
const draftMode = computed(() => !props.session)

const goalState = computed<OmpGoalState | null>(() => props.session?.state.goal ?? null)
const goal = computed(() => goalState.value?.goal ?? null)
/** 暂停判据只能是 enabled（mode 在暂停时仍是 'active'） */
const paused = computed(() => goalState.value !== null && !goalState.value.enabled)

const STATUS_KEY: Record<OmpGoalStatus, string> = {
  active: 'omp.goalStatusActive',
  paused: 'omp.goalStatusPaused',
  'budget-limited': 'omp.goalStatusBudgetLimited',
  complete: 'omp.goalStatusComplete',
  dropped: 'omp.goalStatusDropped',
  unknown: 'omp.goalStatusUnknown',
}

const STATUS_TAG: Record<OmpGoalStatus, 'success' | 'warning' | 'danger' | 'info' | undefined> = {
  active: 'success',
  paused: 'warning',
  'budget-limited': 'danger',
  complete: 'success',
  dropped: 'info',
  unknown: undefined,
}

function statusLabel(status: OmpGoalStatus): string {
  return t(STATUS_KEY[status])
}

/** 预算使用百分比；无预算返回 null（不渲染进度条） */
const budgetPercent = computed(() => {
  const current = goal.value
  if (!current?.tokenBudget) return null
  return Math.min(100, Math.round((current.tokensUsed / current.tokenBudget) * 100))
})

/** 已用时长：墙钟累计（含空闲），按「时:分」呈现，不足 1 分钟显示秒 */
function elapsedLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  if (total < 60) return t('omp.goalElapsedSeconds', { n: total })
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  return hours > 0 ? t('omp.goalElapsedHours', { hours, minutes }) : t('omp.goalElapsedMinutes', { n: minutes })
}

/** 芯片上的一行摘要：目标太长时截断，完整内容在 title 与对话框里 */
function chipSummary(objective: string): string {
  const trimmed = objective.trim()
  return trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed
}

/** 芯片与对话框共用：草稿模式没有 RPC 目标，用预选目标顶上 */
const displayObjective = computed(() => goal.value?.objective ?? draftGoal.value?.objective ?? '')
function prefillBudget(): string {
  const budget = goal.value?.tokenBudget ?? draftGoal.value?.tokenBudget
  return budget ? String(budget) : ''
}

/* ---------- 新建目标 ---------- */

const draftObjective = ref('')
const draftBudget = ref('')
const busy = ref(false)
/** 预算格式错误文案（非空即禁止提交） */
const budgetError = ref('')

// 每次打开对话框重置草稿：避免上次输入残留被误提交成新目标
watch(open, (visible) => {
  if (!visible) return
  draftObjective.value = displayObjective.value
  draftBudget.value = prefillBudget()
})

// 会话切换：对话框可能还开着（ComposerBar 不按会话重建），草稿属于上一会话的目标，
// 提交会把旧目标写到新会话上——与兄弟面板一样清掉重来。
watch(
  () => props.session,
  () => {
    draftObjective.value = displayObjective.value
    draftBudget.value = prefillBudget()
  },
)

// 输入即校验：非法预算必须当场说清楚，否则「已设为目标」会让人以为预算生效了。
// 声明顺序要紧：watch 在 setup 期立即注册，引用后声明的 ref 会踩 TDZ。
watch(draftBudget, (raw) => {
  const trimmed = raw.trim()
  if (!trimmed) {
    budgetError.value = ''
    return
  }
  const value = Number(trimmed)
  budgetError.value = Number.isSafeInteger(value) && value > 0 ? '' : t('omp.goalBudgetInvalid')
})

/** 预算输入解析：留空 = 不设预算；非法值已被 budgetError 拦住，这里只做最后兜底 */
function parsedBudget(): number | undefined {
  const raw = draftBudget.value.trim()
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

const canCreate = computed(() => draftObjective.value.trim().length > 0 && !budgetError.value)

async function run(action: () => Promise<unknown>, successKey: string, failKey: string): Promise<void> {
  const session = props.session
  if (!session || busy.value) return
  busy.value = true
  try {
    await action()
    toast(t(successKey), { type: 'success' })
  } catch (error) {
    toast(`${t(failKey)}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  } finally {
    busy.value = false
  }
}

async function createGoal(): Promise<void> {
  const objective = draftObjective.value.trim()
  if (!objective) return
  const session = props.session
  // 欢迎态没有会话：先记进草稿，新会话起来后由 welcome 链路登记
  if (!session) {
    draftGoal.value = { objective, tokenBudget: parsedBudget() }
    toast(t('omp.goalDraftSaved'), { type: 'success' })
    open.value = false
    return
  }
  await run(
    () => session.goal('create', { objective, tokenBudget: parsedBudget() }),
    'omp.goalCreated',
    'omp.goalCreateFailed',
  )
  open.value = false
}

/** 草稿模式的「清除目标」：只清预选，不碰任何会话（此时也没有会话） */
function clearDraftGoal(): void {
  draftGoal.value = null
  open.value = false
  toast(t('omp.goalDraftCleared'), { type: 'success' })
}

async function togglePause(): Promise<void> {
  const session = props.session
  if (!session) return
  const target = paused.value ? 'resume' : 'pause'
  await run(
    () => session.goal(target),
    target === 'pause' ? 'omp.goalPaused' : 'omp.goalResumed',
    'omp.goalUpdateFailed',
  )
}

async function dropGoal(): Promise<void> {
  const session = props.session
  if (!session) return
  const confirmed = await confirmDialog({
    title: t('omp.goalDrop'),
    message: t('omp.goalDropConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  await run(() => session.goal('drop'), 'omp.goalDropped', 'omp.goalUpdateFailed')
  open.value = false
}
</script>

<template>
  <!-- 芯片：仅在有目标（或欢迎态已有预选目标）时出现，点开管理对话框 -->
  <button
    v-if="goal || draftGoal"
    type="button"
    class="goal-chip"
    :class="{ 'is-paused': paused }"
    :title="displayObjective"
    :aria-label="`${t('omp.goalTitle')}: ${displayObjective}`"
    @click="open = true"
  >
    <MyIcon name="Aim" class="goal-chip-icon" />
    <span class="goal-chip-text">{{ chipSummary(displayObjective) }}</span>
    <span v-if="budgetPercent !== null" class="goal-chip-budget">{{ budgetPercent }}%</span>
    <span class="goal-chip-status">{{ goal ? statusLabel(goal.status) : t('omp.goalDraftPending') }}</span>
  </button>

  <!-- 不能带 hide-footer：MyDialog 在 hideFooter 时整个 footer 插槽对象都不注册，
       自定义 #footer 会跟着一起消失（对话框只剩右上角 X，功能完全不可用）。 -->
  <MyDialog v-model="open" :title="t('omp.goalTitle')" size="md" dismissable>
    <div class="goal-body" :aria-busy="busy">
      <template v-if="goal">
        <div class="goal-head">
          <MyTag :type="STATUS_TAG[goal.status]" size="small">{{ statusLabel(goal.status) }}</MyTag>
          <span v-if="goalState?.mode === 'exiting'" class="goal-exiting">{{ t('omp.goalExiting') }}</span>
        </div>
        <p class="goal-objective">{{ goal.objective }}</p>

        <dl class="goal-stats">
          <div class="goal-stat">
            <dt>{{ t('omp.goalTokensUsed') }}</dt>
            <dd>
              {{ goal.tokensUsed }}
              <span v-if="goal.tokenBudget" class="goal-stat-sub">/ {{ goal.tokenBudget }}</span>
            </dd>
          </div>
          <div class="goal-stat">
            <dt>{{ t('omp.goalElapsed') }}</dt>
            <dd>{{ elapsedLabel(goal.timeUsedSeconds) }}</dd>
          </div>
        </dl>
        <!-- 预算条只在设了预算时渲染；接近/达到上限自动转 warning/danger 色。
             colorValue 必须显式传：MyProgress 的分档阈值只在 colorValue 存在时生效
             （缺省时它直接返回原 status，warnAt/dangerAt 形同虚设）。 -->
        <div v-if="budgetPercent !== null" class="goal-budget">
          <MyProgress
            :percentage="budgetPercent"
            :color-value="budgetPercent"
            :stroke-width="6"
            :warn-at="75"
            :danger-at="100"
          />
        </div>
        <p class="goal-hint">{{ t('omp.goalElapsedHint') }}</p>

        <label class="goal-field">
          <span class="goal-field-label">{{ t('omp.goalObjective') }}</span>
          <MyTextArea v-model="draftObjective" :rows="3" />
        </label>
        <label class="goal-field">
          <span class="goal-field-label">{{ t('omp.goalBudgetLabel') }}</span>
          <MyInput
            v-model="draftBudget"
            size="small"
            :error="budgetError"
            :placeholder="t('omp.goalBudgetPlaceholder')"
          />
        </label>
        <p class="goal-hint">{{ t('omp.goalEditHint') }}</p>
      </template>

      <template v-else>
        <p class="goal-hint">{{ draftMode ? t('omp.goalDraftNone') : t('omp.goalNone') }}</p>
        <label class="goal-field">
          <span class="goal-field-label">{{ t('omp.goalObjective') }}</span>
          <MyTextArea v-model="draftObjective" :rows="3" :placeholder="t('omp.goalObjectivePlaceholder')" />
        </label>
        <label class="goal-field">
          <span class="goal-field-label">{{ t('omp.goalBudgetLabel') }}</span>
          <MyInput
            v-model="draftBudget"
            size="small"
            :error="budgetError"
            :placeholder="t('omp.goalBudgetPlaceholder')"
          />
        </label>
        <p class="goal-hint">{{ draftMode ? t('omp.goalDraftHint') : t('omp.goalCreateHint') }}</p>
      </template>
    </div>

    <template #footer>
      <template v-if="goal">
        <MyButton variant="danger" outline :disabled="busy" @click="dropGoal">{{ t('omp.goalDrop') }}</MyButton>
        <MyButton variant="secondary" :disabled="busy" @click="togglePause">
          {{ paused ? t('omp.goalResume') : t('omp.goalPause') }}
        </MyButton>
        <!-- 目标已存在时，同一表单即「改目标」（omp 以 create 覆盖当前目标） -->
        <MyButton variant="primary" :disabled="busy || !canCreate" :loading="busy" @click="createGoal">
          {{ t('omp.goalSave') }}
        </MyButton>
      </template>
      <template v-else>
        <MyButton v-if="draftGoal" variant="danger" outline @click="clearDraftGoal">
          {{ t('omp.goalDraftClear') }}
        </MyButton>
        <MyButton variant="secondary" @click="open = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" :disabled="busy || !canCreate" :loading="busy" @click="createGoal">
          {{ t('omp.goalCreate') }}
        </MyButton>
      </template>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
/* 芯片：与输入栏同宽流内元素，不抢视线（目标存在才渲染） */
.goal-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  max-width: 100%;
  padding: 2px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;
  width: fit-content;

  &:hover {
    border-color: var(--accent);
    color: var(--text-primary);
  }

  &.is-paused {
    border-style: dashed;
    color: var(--text-tertiary);
  }
}

.goal-chip-icon {
  flex-shrink: 0;
  color: var(--accent);
}

.is-paused .goal-chip-icon {
  color: var(--text-tertiary);
}

.goal-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.goal-chip-budget,
.goal-chip-status {
  flex-shrink: 0;
  color: var(--text-tertiary);
}

.goal-body {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.goal-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.goal-exiting {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.goal-objective {
  margin: 0;
  font-size: $fs-sm;
  line-height: 1.6;
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.goal-stats {
  display: flex;
  gap: $space-5;
  margin: 0;
}

.goal-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.goal-stat dt {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.goal-stat dd {
  margin: 0;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.goal-stat-sub {
  font-weight: 400;
  color: var(--text-tertiary);
}

.goal-budget {
  margin-top: $space-1;
}

.goal-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.goal-field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.goal-field-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>

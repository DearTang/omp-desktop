<script setup lang="ts">
/**
 * 顶栏「运行中会话」入口：图标 + 三档计数（绿=运行中 / 黄=跑完待看 / 红=失败），
 * 点开列出当前**进程存活**的全部会话（跨项目），可点进、可关闭。
 *
 * 数据口径与侧栏项目徽标完全同源（WorkbenchSidebar 的 stateCountByProject）：
 * `isTaskAlive` + `visibleRunState`，stopped（存活但还没跑过回合）不进任何一档。
 * 关闭 = `killTaskSession`：解绑进程后 isTaskAlive 立刻转 false，列表与计数
 * 自动剔除该行，不需要额外的「已关闭」状态。
 */
import { computed, ref } from 'vue'
import { MyIcon, MyPopover, MyTooltip, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { relativeTimeKey, useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import {
  isSessionKeepAlive,
  isTaskAlive,
  killTaskSession,
  visibleRunState,
  type TaskRunState,
} from '@/services/omp/session-registry'
import { statusCssStyle, taskRunStateSemantics } from '@/services/omp/status-semantics'

const props = defineProps<{
  /** 当前打开的会话 id（行高亮） */
  activeId?: string
}>()

const emit = defineEmits<{ (e: 'open', payload: { id: string; cwd: string }): void }>()

const { t } = useLocale()
const tasksStore = useOmpTasksStore()
const projectsStore = useOmpProjectsStore()

type CountKey = Exclude<TaskRunState, 'stopped'>

const COUNT_ORDER: CountKey[] = ['running', 'done', 'failed']
const COUNT_LABEL_KEY: Record<CountKey, string> = {
  running: 'omp.projectRunningCount',
  done: 'omp.projectDoneCount',
  failed: 'omp.projectFailedCount',
}
const RUN_STATE_LABEL_KEY: Record<CountKey, string> = {
  running: 'omp.sessionRunRunning',
  done: 'omp.sessionRunDone',
  failed: 'omp.sessionRunFailed',
}

interface LiveRow {
  id: string
  cwd: string
  title: string
  projectName: string
  timeText: string
  modified: number
  state: TaskRunState
  keepAlive: boolean
}

/**
 * 存活会话（新→旧）。归档的会话 / 项目排除在外：它们在侧栏里也不可见，
 * 在这里出现等于给了条「看不见却占着内存」的幽灵行。
 */
const liveRows = computed<LiveRow[]>(() => {
  const rows: LiveRow[] = []
  for (const task of tasksStore.tasks) {
    if (!isTaskAlive(task.id)) continue
    if (projectsStore.isSessionArchived(task.id) || projectsStore.isProjectArchived(task.cwd)) continue
    const { key, n } = relativeTimeKey(task.modified)
    rows.push({
      id: task.id,
      cwd: task.cwd,
      title: projectsStore.sessionTitleOf(task.id, task.title),
      projectName: projectsStore.projectNameOf(task.cwd),
      timeText: t(key, { n }),
      modified: task.modified,
      state: visibleRunState(task.id),
      keepAlive: isSessionKeepAlive(task.id),
    })
  }
  return rows.sort((a, b) => b.modified - a.modified)
})

const counts = computed<Record<CountKey, number>>(() => {
  const next: Record<CountKey, number> = { running: 0, done: 0, failed: 0 }
  for (const row of liveRows.value) {
    if (row.state === 'running' || row.state === 'done' || row.state === 'failed') next[row.state] += 1
  }
  return next
})

const hasCounts = computed(() => COUNT_ORDER.some((state) => counts.value[state] > 0))

/** 受控开合：点行进会话后要主动收起（点击弹层内部不会触发 MyPopover 的外部关闭） */
const panelOpen = ref(false)

/**
 * 打开时不把焦点搬进列表。
 *
 * reka-ui 的 Popover 会在打开时自动聚焦第一个可聚焦项（第一行的「打开会话」
 * 按钮），程序化聚焦给第一行画上键盘焦点框；而列表是 overflow 滚动容器，
 * 外描边被裁成「左上一段弧 + 右侧竖线」的残线（2026-11-28 用户报）。
 * 非模态弹层不需要抢焦点：按键用 Tab 进入列表，Esc 由 DismissableLayer 兜。
 */
function keepFocusOnTrigger(event: Event): void {
  event.preventDefault()
}

/** 触发器可访问名：把三档数字读出来，纯图标按钮对读屏也有内容 */
const triggerLabel = computed(() => {
  const parts = COUNT_ORDER.filter((state) => counts.value[state] > 0).map((state) =>
    t(COUNT_LABEL_KEY[state], { n: counts.value[state] }),
  )
  return [t('omp.liveSessionsTitle'), ...parts].join(' · ')
})

/** 状态点悬停：运行状态说明在前，保活说明跟在后面（stopped 行不渲染点，空串不会展示） */
function runTitle(row: LiveRow): string {
  if (row.state === 'stopped') return ''
  const base = t(RUN_STATE_LABEL_KEY[row.state])
  return row.keepAlive ? `${base} · ${t('omp.sessionKeepAliveTip')}` : base
}

function openRow(row: LiveRow): void {
  emit('open', { id: row.id, cwd: row.cwd })
  panelOpen.value = false
}

function closeRow(row: LiveRow): void {
  killTaskSession(row.id)
  toast(t('omp.sessionKilled'), { type: 'info' })
}
</script>

<template>
  <MyPopover
    v-model="panelOpen"
    placement="bottom-end"
    trigger="click"
    :width="360"
    :popper-style="{ maxWidth: 'calc(100vw - 24px)' }"
    @open-auto-focus="keepFocusOnTrigger"
  >
    <button
      type="button"
      class="live-sessions-trigger"
      :class="{ 'has-counts': hasCounts }"
      :title="triggerLabel"
      :aria-label="triggerLabel"
    >
      <MyIcon name="CollectionTag" />
      <span v-if="hasCounts" class="live-sessions-counts">
        <span
          v-for="state in COUNT_ORDER"
          :key="state"
          v-show="counts[state] > 0"
          class="live-count"
          :class="`is-${state}`"
        >
          <span class="live-count-dot" aria-hidden="true" />
          {{ counts[state] }}
        </span>
      </span>
    </button>
    <template #content>
      <div class="live-sessions">
        <p class="live-sessions-head">{{ t('omp.liveSessionsTitle') }}</p>
        <p v-if="!liveRows.length" class="live-sessions-empty">{{ t('omp.liveSessionsEmpty') }}</p>
        <div v-else class="live-sessions-list">
          <div
            v-for="row in liveRows"
            :key="row.id"
            class="live-session"
            :class="{ active: row.id === props.activeId }"
          >
            <button type="button" class="live-session-main" :title="row.title" @click="openRow(row)">
              <!-- 行首状态点（与侧栏会话行同一形态）：绿=在跑且呼吸 / 黄=跑完待看 / 红=失败，
                   保活为空心环；stopped（没有运行结果）只留占位，标题与有点的行对齐 -->
              <span v-if="row.state !== 'stopped'" class="live-session-status" :title="runTitle(row)">
                <span
                  class="live-session-status-dot"
                  :class="[
                    taskRunStateSemantics(row.state).className,
                    { 'is-pulse': row.state === 'running', 'is-keep-alive': row.keepAlive },
                  ]"
                  :style="statusCssStyle(taskRunStateSemantics(row.state))"
                  aria-hidden="true"
                />
              </span>
              <span v-else class="live-session-status" />
              <span class="live-session-body">
                <span class="live-session-title">{{ row.title }}</span>
                <span class="live-session-project">{{ row.projectName }}</span>
              </span>
              <span class="live-session-time">{{ row.timeText }}</span>
            </button>
            <MyTooltip :content="t('omp.killSession')" placement="left">
              <button
                type="button"
                class="live-session-close"
                :aria-label="`${t('omp.killSession')}: ${row.title}`"
                @click="closeRow(row)"
              >
                <MyIcon name="Close" />
              </button>
            </MyTooltip>
          </div>
        </div>
      </div>
    </template>
  </MyPopover>
</template>

<style scoped lang="scss">
/* 触发器：与顶栏工具按钮同尺同色（.project-tool-btn 在 index.vue 里是 scoped，
   子组件里的按钮拿不到那条规则，所以这套尺寸/配色必须在本地重写一份）。
   图标 + 三枚计数胶囊；计数为 0 的档不渲染，全 0 时只剩图标。 */
.live-sessions-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 24px;
  padding: 0 $space-1;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;

  &:hover {
    border-color: var(--border-base);
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 窄视口（手机 / 远程端）：与顶栏其它按钮一样抬到 36px 触控目标。
   有计数时按内容撑宽（min-width 会把三枚胶囊压成一串数字），并收掉圆点——
   390px 顶排已接近满载，圆点是纯装饰，数字才是信息。 */
@media (max-width: 820px) {
  .live-sessions-trigger {
    justify-content: center;
    min-width: 36px;
    height: 36px;
  }

  .live-sessions-trigger.has-counts {
    min-width: 0;
    padding: 0 5px;
  }

  .live-sessions-counts {
    gap: 2px;
    margin-left: 0;
  }

  .live-count-dot {
    display: none;
  }

  .live-count {
    padding: 0 4px;
  }
}

/* 窄视口：有计数时前导图标退场，只留三枚胶囊——顶排已经接近可用宽度，
   图标 + 三枚胶囊会把整排挤爆；计数才是这个入口的核心信息。
   无计数时仍保留图标，避免按钮变成一片空白。 */
@media (max-width: 820px) {
  .live-sessions-trigger.has-counts > .my-icon {
    display: none;
  }
}

.live-sessions-counts {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: 2px;
}

/* 与侧栏 .wb-group-state 同一套色语义（status-semantics.ts 的 TASK_RUN_STATE_SEMANTICS） */
.live-count {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 16px;
  padding: 0 5px;
  border-radius: $radius-full;
  font-family: $font-mono;
  font-size: $fs-xs;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  user-select: none;

  &.is-running {
    background: color-mix(in srgb, var(--success) 14%, transparent);
    color: var(--success);
  }

  &.is-done {
    background: color-mix(in srgb, var(--warning) 14%, transparent);
    color: var(--warning);
  }

  &.is-failed {
    background: color-mix(in srgb, var(--danger) 14%, transparent);
    color: var(--danger);
  }
}

.live-count-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.9;
}

.live-sessions-head {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.live-sessions-empty {
  margin: 0;
  padding: $space-2 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.live-sessions-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(50vh, 420px);
  overflow-y: auto;
  overscroll-behavior: contain;
}

/* 一行：主入口（点进会话）+ 关闭按钮并排，避免 button 内再嵌 button */
.live-session {
  display: flex;
  align-items: center;
  gap: $space-1;
  border-radius: $radius-md;

  &:hover {
    background: var(--bg-elevated);
  }

  &.active {
    background: var(--accent-subtle);
  }
}

.live-session-main {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex: 1;
  min-width: 0;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  font-size: $fs-sm;
  text-align: left;
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }

  /* 焦点描边画在内侧：外层 outline 会被 .live-sessions-list 的滚动容器裁掉
     左右两侧与顶边，只剩「一段弧 + 一条竖线」（2026-11-28 用户报）。
     内描边完整、不超出卡片，也不会被下一行盖住。 */
  &:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 1px var(--border-strong);
  }
}

/* 行首状态点（与侧栏会话行同一形态）：颜色由 status-semantics 按 runState 投影，
   running 才呼吸；stopped 时容器单独渲染，只做占位 */
.live-session-status {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 8px;
}

.live-session-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-color);
}

/* 保活：空心环。形状只说明「不会被自动回收」，颜色仍归运行状态 */
.live-session-status-dot.is-keep-alive {
  background: transparent;
  border: 1.5px solid var(--status-color);
  opacity: 0.9;
}

.live-session-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1;
  min-width: 0;
}

.live-session-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.live-session-project {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

.live-session-time {
  flex-shrink: 0;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

.live-session-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  margin-right: 2px;
  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--danger);
    background: color-mix(in srgb, var(--danger) 12%, transparent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}
</style>

<script setup lang="ts">
/**
 * 页脚「资源占用」明细面板（悬停气泡的内容部分）。
 *
 * 单独成组件而不是内联在侧栏：面板内容在 tooltip 的 content 插槽里，
 * 悬停才渲染，内联在侧栏模板里没法做 DOM 级验证（jsdom 挂不到 tooltip 插槽）。
 *
 * 口径（与 useAppPerf 一致）：
 * - 总量与提交量是**整棵进程树**的数；
 * - 「各会话占用」按会话根进程的子树聚合（引擎、MCP、浏览器、用户项目的语言服务
 *   都算这条会话的账），按工作集降序——与任务管理器「内存」列同源。
 *
 * 工作集不是「释放成功率」判据：它能被 EmptyWorkingSet 压低而不释放任何真实内存。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { formatFileSize } from '@/utils/format'
import type { AppPerfCategory, AppPerfDaemonUnit, AppPerfProcess, AppPerfSession } from '@/api/omp/types'

const props = defineProps<{
  /** 进程树进程数 */
  processCount: number
  /** 整棵进程树的工作集合计（字节） */
  workingSetBytes: number
  /** 整棵进程树的提交量合计（字节） */
  commitBytes: number
  /** 按性质分解 */
  categories: Array<{ category: AppPerfCategory; processCount: number; workingSetBytes: number }>
  /** 占用最大的若干进程 */
  top: AppPerfProcess[]
  /** 各会话占用（后端已按工作集降序） */
  sessions: AppPerfSession[]
  /** daemon 共享单元（只读，不计入进程树主读数） */
  daemonUnits?: AppPerfDaemonUnit[]
  /** daemon 单元采集是否可用；失败时不展示旧数据 */
  daemonAvailable?: boolean
  /**
   * 会话标题（tabId → 标题）。取不到时留空，由本组件回落到 tabId——
   * 引擎上报的会话名在别处（会话状态）才有，这里不跨层取。
   */
  sessionTitles?: Record<string, string>
}>()

const { t } = useLocale()

/** 会话行最多显示几条：会话多时面板会撑出屏幕，其余不显示 */
const MAX_SESSION_ROWS = 10
const MAX_DAEMON_UNIT_ROWS = 8
const DAEMON_UNIT_LABEL_KEY: Record<string, string> = {
  lsp: 'omp.perfDaemonKind.lsp',
  mcp: 'omp.perfDaemonKind.mcp',
  proc: 'omp.perfDaemonKind.proc',
  external: 'omp.perfDaemonKind.external',
}

/**
 * 进程性质 → i18n 键。显式表而非拼 key：拼 key 时改一个类别名会静默变成
 * "找不到词条"的字面量，locale parity 测试查不出来（key 是算出来的，
 * 不在词条文件里）。
 */
const PERF_CATEGORY_LABEL_KEY: Record<AppPerfCategory, string> = {
  ui: 'omp.perfCategory.ui',
  engine: 'omp.perfCategory.engine',
  mcp: 'omp.perfCategory.mcp',
  userTool: 'omp.perfCategory.userTool',
}

/**
 * 用量一律 formatFileSize（B / KB / MB / GB 自动进位），只把整数的 ".0" 去掉：
 * 「529.0 MB」读起来像精度噪声，「1.5 GB」的小数却是有效信息。
 */
function formatUsage(bytes: number): string {
  return formatFileSize(bytes, 1).replace(/\.0(?= )/, '')
}

const headText = computed(() => t('omp.perfDetailHead', { n: props.processCount }))
const commitText = computed(() =>
  t('omp.perfDetailCommit', { commit: formatUsage(props.commitBytes) }),
)
const memoryText = computed(() => formatUsage(props.workingSetBytes))

const categoryRows = computed(() =>
  props.categories.map((item) => ({
    key: item.category,
    name: `${t(PERF_CATEGORY_LABEL_KEY[item.category])}${t('omp.perfCategoryCount', { n: item.processCount })}`,
    size: formatUsage(item.workingSetBytes),
  })),
)

/** 同名进程会重复出现（多个 msedgewebview2），key 用「下标 + 名字」保唯一 */
const processRows = computed(() =>
  props.top.map((proc, index) => ({
    key: `${index}-${proc.name}`,
    name: proc.name,
    size: formatUsage(proc.workingSetBytes),
  })),
)

/** daemon 单元来自独立后台，不能累加进桌面进程树主读数。 */
const daemonUnitRows = computed(() =>
  (props.daemonAvailable === false ? [] : props.daemonUnits ?? [])
    .slice(0, MAX_DAEMON_UNIT_ROWS)
    .map((unit) => {
      const lease = unit.leases > 0
        ? t('omp.perfDaemonLeases', { n: unit.leases })
        : unit.idleMs === null
          ? t('omp.perfDaemonPersistent')
          : unit.idleOverdue
            ? t('omp.perfDaemonOverdue')
            : t('omp.perfDaemonIdle', { ms: unit.idleMs })
      // 单元进程不在桌面进程树里（daemon 已 breakaway），内存只能按 pids 单独汇总。
      const sizeText = unit.workingSetBytes > 0 ? formatUsage(unit.workingSetBytes) : ''
      return {
        key: `${unit.id}:${unit.kind}`,
        name: `${t(DAEMON_UNIT_LABEL_KEY[unit.kind] ?? 'omp.perfDaemonKind.other')} · ${unit.label || unit.kind}`,
        scope: unit.scopeName || unit.scopeKind,
        detail: sizeText ? `${lease} · ${sizeText}` : lease,
        state: unit.state,
        overdue: unit.idleOverdue,
      }
    }),
)

const sessionRows = computed(() =>
  [...props.sessions]
    .sort((a, b) => b.workingSetBytes - a.workingSetBytes)
    .slice(0, MAX_SESSION_ROWS)
    .map((session) => ({
      key: session.tabId,
      name: props.sessionTitles?.[session.tabId]?.trim() || session.tabId,
      size: formatUsage(session.workingSetBytes),
    })),
)
</script>

<template>
  <div class="perf-panel">
    <div class="perf-panel-head">
      <span class="perf-panel-title">{{ headText }}</span>
      <span class="perf-panel-total">{{ memoryText }}</span>
    </div>
    <div class="perf-panel-sub">{{ commitText }}</div>
    <div v-if="sessionRows.length" class="perf-panel-label">{{ t('omp.perfDetailSessions') }}</div>
    <div v-if="sessionRows.length" class="perf-panel-rows">
      <div v-for="row in sessionRows" :key="row.key" class="perf-panel-row">
        <span class="perf-panel-name">{{ row.name }}</span>
        <span class="perf-panel-size">{{ row.size }}</span>
      </div>
    </div>
    <div v-if="daemonUnitRows.length" class="perf-panel-label">{{ t('omp.perfDetailDaemon') }}</div>
    <div v-if="daemonUnitRows.length" class="perf-panel-rows">
      <div v-for="row in daemonUnitRows" :key="row.key" class="perf-panel-row perf-panel-row--daemon">
        <span class="perf-panel-name" :title="`${row.scope} · ${row.state}`">
          {{ row.name }}<span :class="{ 'is-overdue': row.overdue }"> · {{ row.detail }}</span>
        </span>
        <span class="perf-panel-size">{{ row.state }}</span>
      </div>
    </div>
    <div class="perf-panel-label">{{ t('omp.perfDetailCategory') }}</div>
    <div class="perf-panel-rows">
      <div v-for="row in categoryRows" :key="row.key" class="perf-panel-row">
        <span class="perf-panel-name">{{ row.name }}</span>
        <span class="perf-panel-size">{{ row.size }}</span>
      </div>
    </div>
    <div class="perf-panel-label">{{ t('omp.perfDetailTop') }}</div>
    <div class="perf-panel-rows">
      <div v-for="row in processRows" :key="row.key" class="perf-panel-row">
        <span class="perf-panel-name perf-panel-name--proc">{{ row.name }}</span>
        <span class="perf-panel-size">{{ row.size }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
/*
 * 写在组件内而非全局：面板内容只有这一处用，scoped 属性选择器够用。
 * 颜色一律用语义 token（text / border 系列），跟随暗/亮主题。
 */
.perf-panel {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  /* 兜底：popper 自身 color 不保证跟随主题，子元素已逐个用语义 token 上色，
     这里再兜一层，避免将来新增行忘记写 color 变隐形。 */
  color: var(--text-primary);
}

.perf-panel-head {
  display: flex;
  align-items: baseline;
  gap: $space-3;
}

.perf-panel-title {
  flex: 1;
  min-width: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

/* 主读数：与页脚同一个数（工作集），放大一号加粗，气泡里第一眼看到的是它 */
.perf-panel-total {
  font-family: $font-mono;
  font-size: $fs-sm;
  font-weight: 600;
  white-space: nowrap;
  color: var(--text-primary);
}

.perf-panel-sub {
  color: var(--text-tertiary);
  font-family: $font-mono;
  font-size: $fs-xs;
}

.perf-panel-label {
  padding-top: $space-1;
  border-top: 1px solid var(--border-subtle);
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.perf-panel-rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* 名称与用量之间是「弹性间距」而非固定像素：名字长的会话与名字短的会话
   用量都能对齐到同一列，读起来是一张表而不是两段文字。 */
.perf-panel-row {
  display: flex;
  align-items: baseline;
  gap: $space-3;
  line-height: 1.5;
}

.perf-panel-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}

.perf-panel-name--proc {
  font-family: $font-mono;
  font-size: $fs-xs;
}

.perf-panel-row--daemon .perf-panel-name {
  white-space: normal;
  line-height: 1.4;
}

.perf-panel-row--daemon .is-overdue {
  color: var(--danger);
}

.perf-panel-row--daemon .perf-panel-size {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.perf-panel-size {
  flex-shrink: 0;
  font-family: $font-mono;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
  white-space: nowrap;
}
</style>

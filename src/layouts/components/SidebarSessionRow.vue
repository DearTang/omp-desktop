<script setup lang="ts">
/**
 * 侧栏会话行（项目视图与时间视图共用）。
 *
 * 单独成组件是因为两种视图都要渲染同一行：项目视图按分组列，时间视图打平后列。
 * 右键菜单的实例登记与展开互斥仍由父级统一处理（MyDropdown 暴露 close()，
 * 同一时刻只允许一个菜单展开），这里只把实例与可见性变化回传上去。
 *
 * 批量归档选择态：selectable 时行首是选框（顶替状态点位置），点行 = 勾选/取消，
 * 不再打开会话；选框自带点击会冒泡，包一层 span 拦住，避免点一次翻两头。
 */
import { computed } from 'vue'
import { MyCheckbox, MyDropdown, MyIcon, MyTooltip } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { labelColorVar, type LabelColor } from '@/services/omp/sidebar-labels'
import type { TaskRunState } from '@/services/omp/session-registry'
import { statusCssStyle, taskRunStateSemantics } from '@/services/omp/status-semantics'

const { t } = useLocale()

const props = defineProps<{
  task: { id: string; title: string; cwd: string; modified: number }
  /** 当前打开的任务 */
  active: boolean
  pinned: boolean
  /** 颜色标注（调色板 id；无标注 = 不渲染底色与左侧描边） */
  label?: LabelColor
  /** 后台进程存活（左侧小点绿/灰） */
  alive: boolean
  /**
   * 保活中（用户显式标记「别自动回收我」）。存活 + 保活时左侧小点转黄——
   * 语义是「进程在，而且不会被空闲超时 / 存活上限收走」。
   */
  keepAlive?: boolean
  /**
   * 会话卡在等用户应答（路径护栏授权、OAuth 登录等 UI 请求）。
   * 与 alive / runState 都不同：那两个描述「进程 / 上次执行」，这一个描述
   * 「**现在轮到你**」——行会加底色与指针图标把它顶出来。
   */
  awaitingInput?: boolean
  /** 最近一次运行结果（右侧小点；stopped = 不展示） */
  runState: TaskRunState
  /** 右侧小点的悬停说明（失败时含原因与错误码） */
  runTitle: string
  /** 相对时间文案 */
  timeText: string
  /**
   * 该会话启动时用的人格名（空 = 未使用人格，不渲染徽标）。
   * 人格注入后无从反推，由 projects store 的 sessionPersonas 提供。
   */
  persona?: string
  /** 时间视图下展示的所属项目名（项目视图留空，归属由分组头表达） */
  projectName?: string
  /** 批量归档选择态：行首展示选框，点行改为勾选 */
  selectable?: boolean
  /** 批量归档选择态下是否已勾选 */
  selected?: boolean
  menuItems: MyDropdownItem[]
  /** 菜单实例登记（父级用它在右键另一行时关掉本行菜单） */
  registerMenu: (instance: unknown) => void
  /** 菜单展开/收起通知（父级据此关掉其它行的菜单） */
  onMenuVisible: (visible: boolean) => void
}>()

const emit = defineEmits<{
  (e: 'open'): void
  (e: 'select'): void
  (e: 'kill'): void
  (e: 'command', item: MyDropdownItem): void
}>()

/** 时间视图里项目名放在标题下方，避免与标题挤在一行被截断 */
const showProject = computed(() => Boolean(props.projectName))
const runSemantics = computed(() => taskRunStateSemantics(props.runState))
/** 标注色 → 组件局部 CSS 变量（样式只读 --label-color，不直接写色值） */
const labelStyle = computed(() => (props.label ? { '--label-color': labelColorVar(props.label) } : undefined))
const aliveStatusStyle = computed(() => ({
  // 保活只在进程存活时有意义（未运行时仍走灰点：标了保活也没进程可保护）
  '--status-color': !props.alive
    ? 'var(--text-tertiary)'
    : props.keepAlive
      ? 'var(--warning)'
      : 'var(--success)',
}))
</script>

<template>
  <MyDropdown
    :ref="(el: unknown) => registerMenu(el)"
    :items="menuItems"
    trigger="contextmenu"
    @visible-change="onMenuVisible"
    @command="(item: MyDropdownItem) => emit('command', item)"
  >
    <!-- 「颜色标注」一级项的内容由父级给（二级色板组件），其余菜单行仍走
         MyDropdown 的默认渲染（默认插槽只放行本体）。 -->
    <template #item="{ item }">
      <slot name="menu-item" :item="item" />
    </template>
    <div class="wb-task-shell">
      <!-- 批量归档选择态：选框独立于主按钮，避免按钮内再嵌按钮的无效 HTML。 -->
      <span v-if="selectable" class="wb-task-check" @click.stop>
        <MyCheckbox :model-value="selected" :aria-label="task.title" bare @update:model-value="emit('select')" />
      </span>
      <button
        :id="`wb-task-${task.id}`"
        type="button"
        class="wb-task"
        :class="{ active, pinned, selectable, selected, 'is-selectable': selectable, 'is-awaiting': awaitingInput, 'has-label': Boolean(label) }"
        :style="labelStyle"
        :aria-current="!selectable && active ? 'page' : undefined"
        :aria-pressed="selectable ? selected : undefined"
        @click="selectable ? emit('select') : emit('open')"
      >
        <!-- 左侧：进程是否在后台存活（绿点=运行中，黄点=运行中且保活，灰点=未运行），悬停确认 -->
        <MyTooltip
          v-if="!selectable"
          :content="keepAlive && alive ? t('omp.sessionKeepAliveTip') : alive ? t('omp.sessionRunning') : t('omp.sessionStopped')"
          placement="right"
        >
          <span class="wb-status-hit">
            <span class="wb-status" :class="{ 'is-pulse': alive }" :style="aliveStatusStyle" />
          </span>
        </MyTooltip>
        <MyIcon v-if="pinned" name="Top" class="wb-task-top" :title="t('omp.taskPin')" />
        <!-- 待确认：指针图标 + 文字胶囊 + 整行底色。底色负责「扫一眼就看见」，
             图标负责「色弱/暗色下也能分辨」，文字负责「不点开也知道要做什么」——
             三层各自补一个短板，单靠颜色不构成可访问的线索。 -->
        <MyTooltip v-if="awaitingInput" :content="t('omp.sessionAwaitingInput')" placement="right">
          <span class="wb-task-await">
            <MyIcon name="Pointer" class="is-pulse" />
            <span class="wb-task-await-label">{{ t('omp.awaitingInputBadge') }}</span>
          </span>
        </MyTooltip>
        <span class="wb-task-body">
          <span class="wb-task-title">{{ task.title }}</span>
          <!-- 人格徽标：这个会话启动时用的是哪条人格。注入之后无从反推，
               带上它日后才分得清「哪个会话是 DBA 人格」。 -->
          <span v-if="persona" class="wb-task-persona" :title="t('omp.sessionPersonaBadge', { name: persona })">
            <MyIcon name="Robot" class="wb-task-persona-icon" />
            <span class="wb-task-persona-name">{{ persona }}</span>
          </span>
          <span v-if="showProject" class="wb-task-project">{{ projectName }}</span>
        </span>
        <span class="wb-task-time">{{ timeText }}</span>
        <!-- 右侧：最近一次运行结果（绿=在跑 / 黄=跑完待看 / 红=失败）；无结果时不展示 -->
        <MyTooltip v-if="runState !== 'stopped'" :content="runTitle" placement="top">
          <span
            class="wb-run-dot"
            :class="[runSemantics.className, { 'is-pulse': runState === 'running' }]"
            :style="statusCssStyle(runSemantics)"
          />
        </MyTooltip>
      </button>
      <MyTooltip v-if="alive" :content="t('omp.killSession')" placement="top">
        <button
          type="button"
          class="wb-task-kill"
          :aria-label="`${t('omp.killSession')}: ${task.title}`"
          @click.stop="emit('kill')"
        >
          <MyIcon name="Close" />
        </button>
      </MyTooltip>
    </div>
  </MyDropdown>
</template>

<style scoped lang="scss">
/* 会话行：主入口与结束按钮同级，避免 button 内再嵌交互控件。 */
.wb-task-shell {
  display: flex;
  align-items: center;
  width: 100%;
  min-width: 0;
  min-height: 30px;
  border-radius: $radius-md;
}

.wb-task {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex: 1;
  min-width: 0;
  width: 100%;
  padding: 0 $space-2 0 $space-5;
  min-height: 30px;
  border: none;
  border-radius: $radius-md;
  background: transparent;
  /* 对齐 ZCode：标题一档用主文本色 + 13px——此前 12px + secondary，
     时间列反而是行内最暗的，扫一眼分不清主次 */
  color: var(--text-primary);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;
  text-align: left;
  transition: background $duration-fast $ease-out, color $duration-fast $ease-out;

  /* 颜色标注：整行铺底 + 左侧 2px 描边。文字色刻意不跟着变（保持 text-primary）——
     8 个标注色里没有哪个能保证 4.5:1 文本对比，让颜色只做「底色 / 描边」的
     非文本线索，语义由中文色名在菜单里承载。
     放在 hover / active / selected / is-awaiting 之前（同权重按源码顺序覆盖）：
     那几种是「用户当下操作」或「等你确认」，比视觉标记更强，冲突时它们赢，
     标注退为只剩左侧描边——两种语义色不会在同一行糊成一团。 */
  &.has-label {
    background: color-mix(in srgb, var(--label-color) 18%, transparent);
    box-shadow: inset 2px 0 0 var(--label-color);
  }

  &.is-selectable {
    padding-left: $space-2;
  }

  /* 悬停换底色 + 文字转强调色：标题与时间都在行内，整行变色的信号
     比只换一层浅底强得多（与项目栏按钮同一口径） */
  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &.active {
    background: var(--accent-subtle);
    color: var(--accent);
  }

  /* 批量归档选择态：勾选行给一层浅底，扫一眼能数清选了哪些 */
  &.selected {
    background: var(--accent-subtle);
  }

  /* 待确认：整行琥珀底 + 左侧竖条。选中态优先级更高（那是用户当下的操作），
     所以放在 .active / .selected 之后，靠同权重覆盖。
     「等后台任务」刻意不单独成态——它不要求用户做任何动作，和「在干活」对用户
     是同一件事，单独一态只会把正常等待渲染成需要留意的东西。它的信号折进了
     runState 的 running 判定（见 session-registry.ts）。 */
  &.is-awaiting:not(.active):not(.selected) {
    background: color-mix(in srgb, var(--warning) 12%, transparent);
    box-shadow: inset 2px 0 0 var(--warning);
    /* 锁住文字色：这一行的底色是琥珀（等你确认），不能被上面 hover 的
       强调色染成绿字琥珀底——两个语义色混用会读不出这一行在提示什么 */
    color: var(--text-primary);

    /* 悬停改为加深琥珀底，反馈仍然有，且不与警告语义打架 */
    &:hover {
      background: color-mix(in srgb, var(--warning) 20%, transparent);
    }
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  /* 「定位当前会话」落点：滚到之后闪一圈强调色。
     长列表里 smooth 滚动结束时没有任何视觉记号，用户看到的仍是「一堆差不多的行」，
     会以为按钮没生效；一次性脉冲把落点点名。
     只动 outline 光圈、不动底色——这一行可能同时是 active / awaiting，改底色会把
     那两个语义一起盖掉，动画结束后又会跳回去。 */
  &.is-located {
    animation: wb-task-located 1.4s $ease-out;
  }
}

@keyframes wb-task-located {
  0% {
    box-shadow: 0 0 0 2px var(--accent);
  }

  70% {
    box-shadow: 0 0 0 2px color-mix(in oklab, var(--accent) 45%, transparent);
  }

  100% {
    box-shadow: 0 0 0 2px transparent;
  }
}

/* 待确认指针图标：与置顶图钉同级的行内标记，形状本身就说明「轮到你」。
   可收缩（0 1 auto）而不是钉死：侧栏窄到 220px 时，一枚不可收缩的胶囊会把标题
   压到只剩两三个字——标题才是这一行认出是哪个会话的唯一依据，让它先让位。 */
.wb-task-await {
  display: inline-flex;
  flex: 0 1 auto;
  min-width: 0;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  color: var(--warning);
}

/* 文字胶囊：不用 --warning 半透明叠色（行底色已经占了 12%，再叠一层会糊），
   直接用实心底 + 描边，边框在暗色下也给得出边界 */
.wb-task-await-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 0 5px;
  border: 1px solid color-mix(in srgb, var(--warning) 45%, transparent);
  border-radius: $radius-full;
  background: color-mix(in srgb, var(--warning) 16%, var(--bg-base));
  font-size: var(--font-size-metadata);
  line-height: 1.5;
  white-space: nowrap;
}

/* 标题 +（时间视图下的）项目名：两行纵向排布 */
.wb-task-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px 0;
}

.wb-task-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 时间视图的归属提示：这条会话来自哪个项目 */
.wb-task-project {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

/* 人格徽标：与项目名同一行级（metadata 字号），用强调色把它从「归属信息」
   里区分出来——它是「这个会话以什么身份在干活」，比项目名更该被看见 */
.wb-task-persona {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
  max-width: 100%;
  font-size: var(--font-size-metadata);
  color: var(--accent);
}

.wb-task-persona-icon {
  flex-shrink: 0;
}

.wb-task-persona-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 状态点的悬停热区：小点本身只有 6px，撑到 12px 才好悬停确认文字 */
.wb-status-hit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 12px;
  align-self: stretch;
}

/* 批量归档选框：占据状态点的位置（外层 span 拦点击冒泡 + 复用热区宽度） */
.wb-task-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 14px;
  margin-left: -4px;
  align-self: stretch;
}

/* 左侧状态点：success = 后台进程存活，warning = 存活且保活，neutral = 未运行。
   空心环而非实心：右侧结果点也是 6px 实心圆，而运行态改用 --success(绿) 后
   两侧会同为绿色。靠「空心 / 实心」区分进程在不在，比颜色更不易误读。
   保活用 --warning 黄：与右侧「跑完待看」的实心黄点靠空心/实心 + 左右位置区分，
   悬停文案同时改成保活说明（颜色之外的第二条线索）。
   存活时挂 .is-pulse 呼吸（v1.8.0 曾移除，见 styles/utilities.scss 的动效词汇表）：
   6px 的点缩放幅度只能到 0.82，再小环就糊成一团；主信号其实是那 0.35 的不透明度。 */
.wb-status {
  display: inline-block;
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: transparent;
  border: 1.5px solid var(--status-color);
  opacity: 0.9;
}

/* 右侧结果点：颜色与图标语义由 status-semantics.ts 统一投影。
   只有 running 挂 .is-pulse——完成(黄)与失败(红)是终态，呼吸会让它们看着还在跑。 */
.wb-run-dot {
  display: inline-block;
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-color);
}

/* 置顶标记：行内小图钉（与项目组头置顶同款 Top 图标） */
.wb-task-top {
  flex-shrink: 0;
  font-size: var(--font-size-metadata);
  color: var(--accent);
}

/* 置顶标记：行内小图钉。标题颜色已随全行升为 primary（原先置顶行靠 primary 色区分），
   改用字重补一条置顶线索。系统字体栈（Segoe UI / 微软雅黑）没有 Medium(500) 档，
   500 会被回退成 400 等于没加——必须用 600 */
.wb-task.pinned .wb-task-title {
  font-weight: 600;
}

/* 行尾「结束进程」：仅运行中的会话展示 */
.wb-task-kill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  margin-right: 2px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: var(--font-size-metadata);
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--danger);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.wb-task-time {
  flex-shrink: 0;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}
</style>

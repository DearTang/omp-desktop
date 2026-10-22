<script setup lang="ts">
/**
 * 对话输入区上方的快捷提示词条：全局提示词 + 项目业务类型提示词（内置 + 自定义，
 * 支持启停与排序，管理入口见 设置 → 提示词管理），点击回填输入框（不直接发送）。
 * - 会话态（session）：全局 + 当前业务类型，按「修改排序」维护的顺序展示；
 * - 新建任务态（welcome）：只展示全局可用部分；
 * - **溢出折叠**：提示词超过窗口宽度时，放不下的收进行尾「更多」弹层
 *   （测量行渲染全部 chip 实测宽度，ResizeObserver 跟随窗口变化重算）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { MyPopover } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpPromptsStore, globalResolvedPrompts, resolvedPrompts } from '@/stores/modules/omp-prompts'
import { parsePromptSequence } from '@/utils/prompt-sequence'

const props = withDefaults(
  defineProps<{ cwd?: string; mode?: 'session' | 'welcome'; embedded?: boolean }>(),
  { cwd: '', mode: 'session', embedded: false },
)

const emit = defineEmits<{ (event: 'select', prompt: string): void }>()

const settings = useOmpSettingsStore()
const projects = useOmpProjectsStore()
const promptsStore = useOmpPromptsStore()
const { t } = useLocale()

const projectType = computed(() => projects.projectTypeOf(props.cwd || settings.activeWorkspace))

const prompts = computed(() =>
  props.mode === 'welcome'
    ? globalResolvedPrompts(promptsStore.$state, props.cwd || settings.activeWorkspace)
    : resolvedPrompts(promptsStore.$state, projectType.value, props.cwd || settings.activeWorkspace),
)

/** chip 悬停说明：含「单独一行 enter」的多段提示词额外提示它是自动发送 + 后续排队 */
function chipTitle(item: (typeof prompts.value)[number]): string {
  const { segments, autoSend } = parsePromptSequence(item.prompt)
  if (!autoSend) return item.prompt
  return `${item.prompt}\n\n${t('omp.promptAutoQueued', { n: segments.length })}`
}

/* ---------- 溢出折叠：测量 → 计算可见数量 ---------- */

/** chip 间距（$space-2 = 8px，与样式保持一致） */
const CHIP_GAP = 8

const barRef = ref<HTMLElement | null>(null)
const moreMeasureRef = ref<HTMLElement | null>(null)
const chipEls = new Map<string, HTMLElement>()
/** 可见数量；-1 = 尚未测量（先全量渲染，避免首帧闪烁） */
const visibleCount = ref(-1)
const moreOpen = ref(false)

const visiblePrompts = computed(() => (visibleCount.value >= 0 ? prompts.value.slice(0, visibleCount.value) : prompts.value))
const hiddenPrompts = computed(() => (visibleCount.value >= 0 ? prompts.value.slice(visibleCount.value) : []))

function setChipRef(id: string, el: unknown): void {
  if (el) chipEls.set(id, el as HTMLElement)
  else chipEls.delete(id)
}

/** 按实测宽度算能放下几个 chip；放不下全部时为「更多」按钮预留宽度 */
function recompute(): void {
  const bar = barRef.value
  if (!bar) return
  // clientWidth 含左右 padding：可用宽度要扣掉，否则末尾 chip 会被裁掉一截
  const style = window.getComputedStyle(bar)
  const available = bar.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0')
  if (available <= 0) return
  const widths = prompts.value.map((item) => chipEls.get(item.id)?.offsetWidth ?? 0)
  if (widths.length === 0) {
    visibleCount.value = 0
    return
  }
  if (widths.some((value) => value === 0)) return // 测量行尚未挂载完成
  const total = widths.reduce((sum, value) => sum + value, 0) + CHIP_GAP * (widths.length - 1)
  if (total <= available) {
    visibleCount.value = prompts.value.length
    return
  }
  const moreWidth = (moreMeasureRef.value?.offsetWidth ?? 56) + CHIP_GAP
  let acc = 0
  let count = 0
  for (let index = 0; index < widths.length; index += 1) {
    const needed = widths[index] + (index > 0 ? CHIP_GAP : 0)
    if (acc + needed > available - moreWidth) break
    acc += needed
    count += 1
  }
  visibleCount.value = count
}

function onSelectHidden(id: string, prompt: string): void {
  moreOpen.value = false
  emit('select', prompt)
}

let observer: ResizeObserver | null = null

onMounted(async () => {
  // ResizeObserver 不可用的环境（个别测试/旧运行时）退化为仅在挂载与集合变化时重算
  if (typeof ResizeObserver === 'function' && barRef.value) {
    observer = new ResizeObserver(() => recompute())
    observer.observe(barRef.value)
  }
  await nextTick()
  recompute()
})

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
})

// 提示词集合变化（切业务类型 / 编辑提示词 / 语言切换）后重新测量
watch(prompts, () => {
  visibleCount.value = -1
  void nextTick(async () => {
    await nextTick()
    recompute()
  })
})
</script>

<template>
  <div ref="barRef" class="quick-prompt-bar" :class="{ 'is-embedded': embedded }">
    <button
      v-for="item in visiblePrompts"
      :key="item.id"
      type="button"
      class="qp-chip"
      :title="chipTitle(item)"
      @click="emit('select', item.prompt)"
    >
      <span>{{ item.label }}</span>
    </button>

    <!-- 溢出部分：行尾「更多」弹层（纯文字 + 强调色，与提示词 chip 区分） -->
    <MyPopover
      v-if="hiddenPrompts.length > 0"
      v-model="moreOpen"
      trigger="click"
      placement="top-start"
      :width="280"
      :show-after="80"
      :popper-style="{ padding: '6px' }"
    >
      <button type="button" class="qp-more">
        <span>{{ t('omp.promptMore', { n: hiddenPrompts.length }) }}</span>
      </button>
      <template #content>
        <div class="qp-more-list">
          <button
            v-for="item in hiddenPrompts"
            :key="item.id"
            type="button"
            class="qp-more-item"
            :title="chipTitle(item)"
            @click="onSelectHidden(item.id, item.prompt)"
          >
            <span>{{ item.label }}</span>
          </button>
        </div>
      </template>
    </MyPopover>

    <!-- 测量行：渲染全部 chip（不可见、不参与交互），只用于实测宽度 -->
    <div class="qp-measure" aria-hidden="true">
      <button
        v-for="item in prompts"
        :key="item.id"
        :ref="(el) => setChipRef(item.id, el)"
        type="button"
        class="qp-chip"
        tabindex="-1"
      >
        <span>{{ item.label }}</span>
      </button>
      <button ref="moreMeasureRef" type="button" class="qp-more" tabindex="-1">
        <span>{{ t('omp.promptMore', { n: 9 }) }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped lang="scss">
.quick-prompt-bar {
  position: relative;
  display: flex;
  gap: $space-2;
  /* 单行排布：放不下的收进「更多」，不再换行撑高输入区 */
  flex-wrap: nowrap;
  flex-shrink: 0;
  overflow: hidden;
  padding: $space-2 $space-4;
  background: var(--bg-surface);

  /* 嵌入输入卡（embedded）：卡片自带 padding 与背景，条自身去内边距透明化，
     与下方内容的间距交给卡片列的 gap（$space-2） */
  &.is-embedded {
    padding: 0;
    background: transparent;
  }
}

/* 高度锁 26px，与输入框工具条上的 .tool-btn 同一档。
 * 此前靠 `padding: $space-1 $space-3` 让高度随字号浮动，算出来约 28px，
 * 比工具条那排高 2px —— 同一张输入卡里两排控件差一道，肉眼读作「间隔不一致」。
 * 高度必须由 token 锁死，不能由内边距凑出来。 */
.qp-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  flex-shrink: 0;
  height: 26px;
  padding: 0 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-xs;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
}

/* 行尾「更多」：纯文字按钮（无边框、无图标），用强调色与提示词 chip 区分，
   让人一眼看出这是「展开其余提示词」的动作入口，而不是又一条提示词。
   高度同样锁 26px，否则它比邻居矮一截、底边不齐。 */
.qp-more {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  height: 26px;
  padding: 0 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--accent);
  font-size: $fs-xs;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    text-decoration: underline;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 「更多」弹层里的清单 */
.qp-more-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 320px;
  overflow-y: auto;
}

.qp-more-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  text-align: left;
  cursor: pointer;

  span:last-child {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }
}

/* 测量行：与真实行同布局但完全不可见，不拦截交互 */
.qp-measure {
  position: absolute;
  top: 0;
  left: 0;
  display: flex;
  gap: $space-2;
  visibility: hidden;
  pointer-events: none;
  white-space: nowrap;
}
</style>

<script setup lang="ts">
/**
 * `@` 文件引用补全菜单（纯展示）：项目内文件/文件夹按相对路径列出。
 * 与 SlashCommandMenu 同族交互（↑↓/Tab/Enter/Esc、贴输入区上沿向上弹出、
 * 高度按可用空间收敛）；目录条目以路径尾 `/` 标记（ls -F 语义，MyUI 无
 * folder/file 图标）并着次要色区分文件。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { fileMentionListboxId, fileMentionOptionId } from './use-file-mentions'
import type { ProjectFileHit } from '@/services/omp/file-search'

const props = defineProps<{
  hits: ProjectFileHit[]
  activeIndex: number
  /** 宿主传入的稳定 listbox id（同一输入区已有 slash 菜单，必须区分） */
  id?: string
  /** 高度天花板：面板上沿不会高过该元素的底边（会话态传顶部项目行，同 SlashCommandMenu） */
  ceiling?: HTMLElement | null
}>()
const emit = defineEmits<{ accept: [index: number]; hover: [index: number] }>()

const { t } = useLocale()
const itemRefs = ref<HTMLElement[]>([])
const listboxId = computed(() => fileMentionListboxId(props.id))
const optionId = (index: number): string => fileMentionOptionId(listboxId.value, index)

watch(
  () => props.activeIndex,
  (index) => {
    void nextTick(() => itemRefs.value[index]?.scrollIntoView({ block: 'nearest' }))
  },
)

function setItemRef(element: unknown, index: number): void {
  if (element) itemRefs.value[index] = element as HTMLElement
}

/* ---------- 高度收敛：与 SlashCommandMenu 同款（面板向上弹出，长到天花板为止） ---------- */

const MENU_GAP = 4
const MENU_MAX_HEIGHT = 320
const MENU_MIN_HEIGHT = 120

const panelRef = ref<HTMLElement | null>(null)
const maxHeight = ref<number | null>(null)
let anchorObserver: ResizeObserver | null = null

function anchorOf(): HTMLElement | null {
  return panelRef.value?.parentElement ?? null
}

function ceilingBottom(): number {
  const clips = (value: string): boolean => value !== '' && value !== 'visible'
  let ceiling = props.ceiling ? props.ceiling.getBoundingClientRect().bottom : 0
  let node = anchorOf()
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node)
    if (clips(style.overflowY) || clips(style.overflowX)) {
      ceiling = Math.max(ceiling, node.getBoundingClientRect().top + node.clientTop)
      break
    }
    node = node.parentElement
  }
  return ceiling
}

function place(): void {
  const anchor = anchorOf()
  if (!anchor) return
  const room = Math.round(anchor.getBoundingClientRect().top) - MENU_GAP - Math.round(ceilingBottom())
  maxHeight.value = Math.min(MENU_MAX_HEIGHT, Math.max(MENU_MIN_HEIGHT, room))
}

onMounted(() => {
  place()
  window.addEventListener('resize', place)
  const anchor = anchorOf()
  if (anchor && typeof ResizeObserver !== 'undefined') {
    anchorObserver = new ResizeObserver(place)
    anchorObserver.observe(anchor)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', place)
  anchorObserver?.disconnect()
  anchorObserver = null
})

const panelStyle = computed(() => (maxHeight.value === null ? undefined : { maxHeight: `${maxHeight.value}px` }))
</script>

<template>
  <div
    :id="listboxId"
    ref="panelRef"
    class="file-mention-menu"
    :style="panelStyle"
    role="listbox"
    aria-orientation="vertical"
    :aria-label="t('omp.fileMentionTitle')"
    :aria-activedescendant="optionId(activeIndex)"
  >
    <div class="file-mention-group" role="presentation">{{ t('omp.fileMentionTitle') }}</div>
    <button
      v-for="(hit, index) in hits"
      :id="optionId(index)"
      :key="hit.path"
      :ref="(element) => setItemRef(element, index)"
      type="button"
      class="file-mention-item"
      :class="{ 'is-active': index === activeIndex, 'is-dir': hit.isDir }"
      role="option"
      tabindex="-1"
      :aria-selected="index === activeIndex"
      @mouseenter="emit('hover', index)"
      @mousedown.prevent="emit('accept', index)"
    >
      {{ hit.path }}{{ hit.isDir ? '/' : '' }}
    </button>
    <div class="file-mention-footer" role="presentation">
      {{ t('omp.fileMentionFooter', { n: hits.length }) }}
    </div>
  </div>
</template>

<style scoped lang="scss">
/* 与 .slash-menu 同族的容器形态：贴输入区上沿、向上弹出、内部滚动 */
.file-mention-menu {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 100%;
  margin-bottom: $space-1;
  /* 兜底上限；脚本按实际可用空间内联覆盖（见 place） */
  max-height: 320px;
  overflow-y: auto;
  padding: $space-1;
  border: 1px solid var(--glass-border);
  border-radius: $radius-md;
  /* 浮层（对话底部弹出）：跟随「弹窗不透明度」滑杆，与其余弹层同族 */
  background: var(--glass-bg-popup);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), var(--shadow-lg);
  z-index: 20;
}

.file-mention-group {
  position: sticky;
  top: -$space-1;
  padding: $space-1 $space-2;
  background: var(--glass-bg-popup);
  /* 走 metadata 令牌而不是 10px：跟随「界面字号」滑杆缩放，
     且不新增设计红线守卫登记的硬编码 */
  font-size: var(--font-size-metadata);
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-tertiary);
}

.file-mention-item {
  display: block;
  width: 100%;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-family: $font-mono;
  font-size: $fs-sm;
  line-height: 1.5;
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;

  &.is-dir {
    color: var(--text-primary);
  }

  /* 与 .slash-item.is-active 同款选中渲染：同色同字形，两个菜单不给人「两套皮肤」的观感 */
  &.is-active {
    background: var(--accent-subtle);
    color: var(--text-primary);
  }
}

.file-mention-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  padding: $space-1 $space-2;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
  border-top: 1px solid var(--border-subtle);
  position: sticky;
  bottom: 0;
  background: var(--glass-bg-popup);
}
</style>

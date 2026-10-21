<script setup lang="ts">
/**
 * 斜杠命令补全菜单（纯展示）：命令名 + 参数提示 + 描述 + 别名。
 * 两种形态：
 * - 一级：全部命令按来源分组展示（内置 / 技能 / MCP 提示词 / 扩展 / 自定义 / 项目文件）；
 * - 二级（传入 sub）：某父命令（如 /mcp）的子命令清单 + 中文用法说明，
 *   数据来自 ompSubcommands.ts 静态清单，用法文案在语言包维护。
 * 定位依赖使用方容器的 position: relative（会话输入栏 / 欢迎态输入框），
 * 面板向上弹出（bottom: 100%），高度按实际可用空间收敛（见 place），
 * 免得伸进顶部项目行底下被压住、或被祖先 overflow 裁掉。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { COMMAND_SOURCE_LABEL_KEYS, isKnownCommandSource } from '@/config/ompCommands'
import { hasSubcommands } from '@/config/ompSubcommands'
import { slashCommandListboxId, slashCommandOptionId, type SlashSubContext } from './use-slash-commands'
import { splitByRanges, type SlashCommandHit } from '@/utils/slash-fuzzy'

const props = defineProps<{
  /** 命中项（OmpSlashCommand + 可选的名称命中区间；裸命令数组也能传，缺席高亮） */
  commands: SlashCommandHit[]
  activeIndex: number
  total: number
  /** 二级子命令提示（/mcp 空格等语境），存在时整体切换为子命令面板 */
  sub?: SlashSubContext | null
  /** 宿主传入的稳定 listbox id；同一个输入区可同时存在欢迎态与 composer 菜单时必须区分。 */
  id?: string
  /** 宿主可覆盖的可访问名称；缺省复用本地化命中数文案。 */
  ariaLabel?: string
  /**
   * 高度天花板：面板上沿不会高过该元素的底边。
   * 会话态传顶部项目行——输入区紧贴窗口底部，面板默认按 320px 往上够，
   * 窗口不高时顶部一截正好落进项目行底下被压住。缺省则用最近裁剪祖先的顶边。
   */
  ceiling?: HTMLElement | null
}>()
const emit = defineEmits<{ accept: [index: number]; hover: [index: number] }>()

const { t } = useLocale()
const itemRefs = ref<HTMLElement[]>([])
const listboxId = computed(() => slashCommandListboxId(props.id))
const optionId = (index: number): string => slashCommandOptionId(listboxId.value, index)

/** 键盘移动时把选中项滚进可视区 */
watch(
  () => props.activeIndex,
  (index) => {
    void nextTick(() => itemRefs.value[index]?.scrollIntoView({ block: 'nearest' }))
  },
)

function setItemRef(element: unknown, index: number): void {
  if (element) itemRefs.value[index] = element as HTMLElement
}

/** 相邻项来源不同时，在该项前渲染分组表头（要求调用方已按来源排序） */
function groupLabel(index: number): string {
  const current = props.commands[index]
  if (!current) return ''
  if (index > 0 && props.commands[index - 1]?.source === current.source) return ''
  return isKnownCommandSource(current.source) ? t(COMMAND_SOURCE_LABEL_KEYS[current.source]) : current.source
}

/** 命令名按命中区间切片：模糊命中时高亮命中字符，让「为什么这条会出现在结果里」可见 */
function nameSegments(item: SlashCommandHit): Array<{ text: string; hit: boolean }> {
  return splitByRanges(item.name, item.nameRanges)
}

/** 底部计数：一级为命令命中数，二级为子命令数 */
const footerCount = (): number => (props.sub ? props.sub.items.length : props.total)

/* ---------- 高度收敛：面板贴输入区上沿向上弹出，最多只能长到天花板 ---------- */

/** 与 .slash-menu 的 margin-bottom 保持一致 */
const MENU_GAP = 4
/** 高度上限：再高就压到顶部横栏的区域了 */
const MENU_MAX_HEIGHT = 320
/** 空间再紧也保留的高度（约 4 行 + 内部滚动），避免退化成一条缝 */
const MENU_MIN_HEIGHT = 120

const panelRef = ref<HTMLElement | null>(null)
const maxHeight = ref<number | null>(null)
let anchorObserver: ResizeObserver | null = null

/** 定位参照 = 使用方容器（面板的直接父元素，两处宿主都是 position: relative 的输入区） */
function anchorOf(): HTMLElement | null {
  return panelRef.value?.parentElement ?? null
}

/** 天花板：宿主指定元素的底边与最近裁剪祖先的顶边，取更低的那个 */
function ceilingBottom(): number {
  // 空串按「未设置」处理（部分测试 DOM 的 computed style 不给默认值）
  const clips = (value: string): boolean => value !== '' && value !== 'visible'
  let ceiling = props.ceiling ? props.ceiling.getBoundingClientRect().bottom : 0
  let node = anchorOf()
  while (node && node !== document.body && node !== document.documentElement) {
    const style = getComputedStyle(node)
    if (clips(style.overflowY) || clips(style.overflowX)) {
      // overflow 裁在 padding box 上：rect.top + 上边框宽
      ceiling = Math.max(ceiling, node.getBoundingClientRect().top + node.clientTop)
      break
    }
    node = node.parentElement
  }
  return ceiling
}

/** 可用高度 = 输入区上沿 - 天花板 - 贴边间距 */
function place(): void {
  const anchor = anchorOf()
  if (!anchor) return
  const room = Math.round(anchor.getBoundingClientRect().top) - MENU_GAP - Math.round(ceilingBottom())
  maxHeight.value = Math.min(MENU_MAX_HEIGHT, Math.max(MENU_MIN_HEIGHT, room))
}

onMounted(() => {
  place()
  window.addEventListener('resize', place)
  // 队列 / 附件 / 图片出现会让输入区长高、上沿下移，重新收敛一次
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
  <!-- 二级面板：父命令简介 + 子命令（名称/参数签名 + 中文用法） -->
  <div
    v-if="sub"
    :id="listboxId"
    ref="panelRef"
    class="slash-menu"
    :style="panelStyle"
    role="listbox"
    aria-orientation="vertical"
    :aria-label="ariaLabel || t('omp.slashMatched', { n: footerCount() })"
    :aria-activedescendant="optionId(activeIndex)"
  >
    <div class="slash-group" role="presentation">{{ t('omp.slashSubTitle', { command: `/${sub.command}` }) }}</div>
    <p class="slash-about" role="presentation">{{ t(sub.aboutKey) }}</p>
    <button
      v-for="(item, index) in sub.items"
      :id="optionId(index)"
      :key="item.name"
      :ref="(element) => setItemRef(element, index)"
      type="button"
      class="slash-item slash-sub-item"
      :class="{ 'is-active': index === activeIndex }"
      role="option"
      tabindex="-1"
      :aria-selected="index === activeIndex"
      @mouseenter="emit('hover', index)"
      @mousedown.prevent="emit('accept', index)"
    >
      <span class="slash-sub-head">
        <span class="slash-name">/{{ sub.command }} {{ item.name }}<span v-if="item.args" class="slash-args"> {{ item.args }}</span></span>
      </span>
      <span class="slash-sub-usage">{{ t(item.usageKey) }}</span>
    </button>

    <div class="slash-footer" role="presentation">
      <span>{{ t('omp.slashMatched', { n: footerCount() }) }}</span>
      <span class="slash-keys">{{ t('omp.slashKeys') }}</span>
    </div>
  </div>

  <!-- 一级面板：全部命令按来源分组 -->
  <div
    v-else
    :id="listboxId"
    ref="panelRef"
    class="slash-menu"
    :style="panelStyle"
    role="listbox"
    aria-orientation="vertical"
    :aria-label="ariaLabel || t('omp.slashMatched', { n: footerCount() })"
    :aria-activedescendant="optionId(activeIndex)"
  >
    <template v-for="(item, index) in commands" :key="item.name">
      <div v-if="groupLabel(index)" class="slash-group" role="presentation">{{ groupLabel(index) }}</div>
      <button
        :id="optionId(index)"
        :ref="(element) => setItemRef(element, index)"
        type="button"
        class="slash-item"
        :class="{ 'is-active': index === activeIndex }"
        role="option"
        tabindex="-1"
        :aria-selected="index === activeIndex"
        @mouseenter="emit('hover', index)"
        @mousedown.prevent="emit('accept', index)"
      >
        <span class="slash-name">/<span
          v-for="(segment, segmentIndex) in nameSegments(item)"
          :key="segmentIndex"
          :class="{ 'slash-hit': segment.hit }"
        >{{ segment.text }}</span><span v-if="item.hint" class="slash-args"> {{ item.hint }}</span></span>
        <span class="slash-desc">{{ item.description }}</span>
        <span v-if="hasSubcommands(item.name)" class="slash-sub-badge">{{ t('omp.slashHasSub') }}</span>
        <span v-if="item.aliases.length" class="slash-alias">/{{ item.aliases.join('  /') }}</span>
      </button>
    </template>

    <div class="slash-footer" role="presentation">
      <span>{{ t('omp.slashMatched', { n: footerCount() }) }}</span>
      <span class="slash-keys">{{ t('omp.slashKeys') }}</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
/* 贴在输入框上沿弹出 */
.slash-menu {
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
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), var(--shadow-lg);
  z-index: 20;
}

.slash-group {
  position: sticky;
  top: -$space-1;
  padding: $space-1 $space-2;
  background: var(--glass-bg-popup);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-tertiary);
}

.slash-about {
  margin: 0;
  padding: 0 $space-2 $space-1;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  border-bottom: 1px solid var(--border-subtle);
}

.slash-item {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  width: 100%;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  cursor: pointer;

  &.is-active {
    background: var(--accent-subtle);
    color: var(--text-primary);
  }
}

/* 二级子命令条目：名称/签名一行 + 中文用法一行 */
.slash-sub-item {
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
}

.slash-sub-head {
  display: flex;
  align-items: baseline;
  min-width: 0;
}

.slash-sub-usage {
  font-size: $fs-xs;
  line-height: 1.4;
  color: var(--text-tertiary);
}

.slash-name {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: $fs-sm;
  color: var(--text-primary);
}

/* 模糊命中字符：子序列匹配的结果和命令名长得不像，没有高亮会像渲染错乱 */
.slash-hit {
  color: var(--accent);
  font-weight: 600;
}

.slash-args {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.slash-desc {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 一级菜单里「含子命令」标记：提示按空格进入二级 */
.slash-sub-badge {
  flex-shrink: 0;
  padding: 0 $space-1;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  font-size: 10px;
  line-height: 16px;
  color: var(--text-disabled);
}

.slash-alias {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

.slash-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  padding: $space-1 $space-2;
  border-top: 1px solid var(--border-subtle);
  font-size: 10px;
  color: var(--text-disabled);
}

.slash-keys {
  font-family: $font-mono;
}
</style>

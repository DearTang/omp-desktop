<script setup lang="ts">
/**
 * 相邻读类工具（读取/搜索）的紧凑组行（对齐 omp ReadToolGroup 与 opencode exploration 组）。
 *
 * 一轮调查常连发十几个 read/grep——逐卡排列会把转录撑成几十屏，而用户回看时
 * 只想知道「读了哪些文件、搜了几次」。相邻 ≥2 个收成一行统计摘要，展开后
 * 原样渲染组内各 ToolCard（素材输出仍按各自口径默认收起）。
 *
 * 展开态与 ToolCard 同一套三态协议（force 单向下压 + 手动点过即脱离全局控制），
 * 「全部展开/折叠」与净屏开关对组行同样生效。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon } from '@/components/MyUI'
import { toolCategoryOf } from '@/services/omp/tool-category'
import type { BrowserDetailsView, ToolCallView } from '@/services/omp/transcript'
import type { ToolCollapseState } from '@/services/omp/transcript-collapse'
import ToolCard from './ToolCard.vue'

const props = withDefaults(
  defineProps<{
    tools: ToolCallView[]
    /** 会话是否在流式输出（透传给组内卡片，驱动运行中时钟） */
    live?: boolean
    remoteSession?: boolean
    /** 「全部展开 / 全部折叠」下压值；null = 本组自己的状态（与 ToolCard 同义） */
    force?: boolean | null
    /**
     * 组内卡片的初始展开态（透传消息流的「老轮次默认折叠」）。
     *
     * 此前硬编码 false：最新一轮本该默认展开的读卡一旦成组，就变成
     * 「组点一次、每张卡再点一次」——两次点击才看得到输出。
     */
    defaultExpanded?: boolean
    controlledExpanded?: boolean
    toolStates?: Record<string, ToolCollapseState>
  }>(),
  {
    live: false,
    remoteSession: false,
    // 显式 undefined：布尔 prop 在 withDefaults 里不写会被推断成 false，全局下压就永远生效了
    force: undefined,
    defaultExpanded: false,
    controlledExpanded: undefined,
    toolStates: undefined,
  },
)
const emit = defineEmits<{
  'open-file': [path: string]
  'expanded-change': [expanded: boolean]
  'tool-expanded-change': [toolId: string, expanded: boolean]
  'open-preview': [details: BrowserDetailsView]
}>()
const { t } = useLocale()

// 组成员不含失败工具：MessageRow 的分组条件把 error 卡逐出组（落单红框展示），
// 因此这里没有失败计数——加了也恒为 0（ocr 第三轮审计删除的死代码）。
const stats = computed(() => {
  let reads = 0
  let searches = 0
  let running = 0
  for (const tool of props.tools) {
    const category = toolCategoryOf(tool.name)
    if (category === 'read') reads += 1
    else if (category === 'search') searches += 1
    if (tool.status === 'running') running += 1
  }
  return { reads, searches, running }
})

/**
 * 组头预览：取前两个工具的定位参数。
 *
 * 只有**路径类**参数取 basename（`read` 的 path、`glob` 的 glob）；`pattern` /
 * `query` 是搜索词，取 basename 会把 `src/foo` 显示成 `foo`、`**\/*.ts` 显示成
 * `*.ts`——把搜索词伪装成文件名，与「读了哪些文件、搜了什么」的语义相反。
 *
 * 键按**显式优先级**顺序取，不依赖 `Object.entries` 的键序：一个工具同时带
 * `path` 与 `pattern`（grep 常态）时，JSON 键序不稳定会让预览在「文件名」与
 * 「搜索词」之间跳变。
 */
const PREVIEW_KEYS = ['path', 'file', 'glob', 'pattern', 'query'] as const
const PREVIEW_BASENAME_KEYS = new Set(['path', 'file', 'glob'])
const previewNames = computed(() => {
  const names: string[] = []
  for (const tool of props.tools) {
    try {
      const args = JSON.parse(tool.argsText) as Record<string, unknown>
      for (const key of PREVIEW_KEYS) {
        const value = args[key]
        if (typeof value !== 'string' || !value.trim()) continue
        names.push(PREVIEW_BASENAME_KEYS.has(key) ? (value.split(/[\\/]/).filter(Boolean).pop() ?? value) : value)
        break
      }
    } catch {
      // 非 JSON 参数（老帧形态）：不进预览
    }
    if (names.length >= 2) break
  }
  return names
})

const ownForce = ref<boolean | null | undefined>(undefined)
/** 组默认收起——分组的意义就是降噪；组头的统计与预览已足够定位。 */
const ownExpanded = ref(false)
const expanded = computed(() => {
  if (props.controlledExpanded !== undefined) return props.controlledExpanded
  const forced = ownForce.value !== undefined ? ownForce.value : props.force
  return forced ?? ownExpanded.value
})

function toggleExpanded(): void {
  const wasExpanded = expanded.value
  ownForce.value = null
  ownExpanded.value = !wasExpanded
  emit('expanded-change', !wasExpanded)
}
</script>

<template>
  <div class="tool-group">
    <button type="button" class="tool-group-head" :aria-expanded="expanded" @click="toggleExpanded">
      <span class="tool-caret" :class="{ 'is-open': expanded }">
        <MyIcon :name="expanded ? 'ChevronDown' : 'ChevronRight'" />
      </span>
      <MyIcon name="FolderOpened" class="tool-group-icon" />
      <span class="tool-group-label">
        <span v-if="stats.reads">{{ t('omp.toolGroupRead', { n: stats.reads }) }}</span>
        <span v-if="stats.reads && stats.searches" class="tool-group-sep">·</span>
        <span v-if="stats.searches">{{ t('omp.toolGroupSearch', { n: stats.searches }) }}</span>
        <span v-if="stats.running" class="tool-group-running">{{ t('omp.toolGroupRunning', { n: stats.running }) }}</span>
      </span>
      <span v-if="previewNames.length" class="tool-group-preview" :title="previewNames.join('、')">
        {{ previewNames.join('、') }}
      </span>
    </button>
    <template v-if="expanded">
      <ToolCard
        v-for="tool in props.tools"
        :key="tool.id"
        :tool="tool"
        :live="props.live"
        :remote-session="props.remoteSession"
        :force="props.force"
        :default-expanded="props.defaultExpanded"
        :controlled-expanded="props.toolStates?.[tool.id]?.expanded"
        @open-file="(path: string) => emit('open-file', path)"
        @expanded-change="(expanded: boolean) => emit('tool-expanded-change', tool.id, expanded)"
        @open-preview="(details: BrowserDetailsView) => emit('open-preview', details)"
      />
    </template>
  </div>
</template>

<style scoped lang="scss">
.tool-group {
  display: flex;
  flex-direction: column;
  gap: 1px;
  border-radius: $radius-md;
}

.tool-group-head {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  align-self: flex-start;
  max-width: 100%;
  padding: 3px $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;
  text-align: left;
  font-size: $fs-xs;

  &:hover {
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.tool-caret {
  display: inline-flex;
  flex-shrink: 0;
  color: var(--text-disabled);
  font-size: 12px;
  transition: transform 0.15s ease;

  &.is-open {
    color: var(--text-tertiary);
  }
}

.tool-group-icon {
  flex-shrink: 0;
  font-size: 14px;
  color: var(--text-tertiary);
}

.tool-group-label {
  flex-shrink: 0;
  color: var(--text-secondary);
}

.tool-group-sep {
  margin: 0 $space-1;
  color: var(--text-disabled);
}

.tool-group-running {
  margin-left: $space-2;
  color: var(--warning);
}

.tool-group-preview {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}
</style>

<script setup lang="ts">
/**
 * omp 扩展状态卡：setStatus 的单行卡 + setWidget 的多行卡。
 *
 * 数据来自 session.state.extStatuses / extWidgets（transcript.ts 归并，
 * 已做 ANSI 清洗与上界裁剪）。渲染时一律当纯文本——这些内容由第三方扩展产出，
 * 与工具输出一律走文本转义，绝不解析 HTML。
 *
 * 放在状态条下方而不是独立的右侧栏：本项目没有统一 rail 容器（内容散在
 * TaskHudPanel / ContextPanel / SubagentPanel），为此单开一个架构级改动不划算；
 * 这里贴着「这一轮正在跑」的上下文，位置也说得通。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon } from '@/components/MyUI'
import type { ExtensionWidgetLinesView, ExtensionWidgetView } from '@/services/omp/transcript'

const props = defineProps<{
  statuses: ExtensionWidgetView[]
  widgets: ExtensionWidgetLinesView[]
}>()

const { t } = useLocale()

/** 没有扩展在说话就不占位：状态条下方空一块比不渲染更难解释 */
const visible = computed(() => props.statuses.length > 0 || props.widgets.length > 0)
</script>

<template>
  <div v-if="visible" class="ext-cards">
    <div v-for="item in statuses" :key="`s:${item.key}`" class="ext-card ext-card--status">
      <span class="ext-key">{{ item.key }}</span>
      <span class="ext-text">{{ item.text }}</span>
    </div>

    <div v-for="item in widgets" :key="`w:${item.key}`" class="ext-card ext-card--widget">
      <span class="ext-key">
        <MyIcon name="Box" />
        {{ item.key }}
      </span>
      <ul class="ext-lines">
        <li v-for="(line, index) in item.lines" :key="index" class="ext-line">{{ line }}</li>
        <li v-if="item.more > 0" class="ext-line ext-line--more">
          {{ t('omp.extWidgetMore', { n: item.more }) }}
        </li>
      </ul>
    </div>
  </div>
</template>

<style scoped lang="scss">
.ext-cards {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-1 $space-2 0;
  /* 单卡封顶不够：transcript 允许每类 32 个 key，整叠最坏约 9k px，仍能把会话区顶穿。
     扩展是第三方产出，整叠也必须封顶并内部滚动。 */
  max-height: 40vh;
  overflow-y: auto;
}

.ext-card {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-left: 2px solid var(--accent);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
}

/* key 是扩展自己的标识，技术标识符不翻译 */
.ext-key {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.ext-text,
.ext-line {
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-primary);
  /* 扩展可能上报长 URL / 长命令：宁可换行也别撑破状态条 */
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

/* 单行状态同样封顶：扩展可以上报几百字的进度描述，不至于顶掉半屏 */
.ext-text {
  max-height: 66px;
  overflow-y: auto;
}

.ext-lines {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
  /* 多行 widget 必须封顶并内部滚动：一张 50 行的卡片会把整个会话区顶出
     视野（实测 760px），而扩展上报的行本就是「摘要级」信息，不是正文。 */
  max-height: 220px;
  overflow-y: auto;
}

.ext-line--more {
  color: var(--text-secondary);
}
</style>
<script setup lang="ts">
/**
 * 项目类型徽标：项目名称左侧的类型小框。
 * 类型色由 status-semantics 的白名单类名 + 组件局部 --project-* 变量统一承载，
 * 因此明暗主题都跟随全局 token，不把主题色写进模板或全局 token 文件。
 */
import { computed } from 'vue'
import { useBusinessTypeLabel } from '@/composables/useBusinessTypeLabel'
import { projectTypeClass } from '@/services/omp/status-semantics'

const props = withDefaults(defineProps<{ type?: string }>(), { type: 'dev' })
const { typeLabel } = useBusinessTypeLabel()

const label = computed(() => typeLabel(props.type))
const typeClass = computed(() => projectTypeClass(props.type))
</script>

<template>
  <span class="type-badge" :class="typeClass" :title="label">{{ label }}</span>
</template>

<style scoped lang="scss">
.type-badge {
  --project-color: var(--text-secondary);
  --project-bg: var(--bg-elevated);

  flex-shrink: 0;
  padding: 0 6px;
  border-radius: $radius-sm;
  font-size: 10px;
  line-height: 16px;
  font-weight: 600;
  white-space: nowrap;
  color: var(--project-color);
  background: var(--project-bg);

  &.project-type-dev {
    --project-color: var(--info);
    --project-bg: color-mix(in srgb, var(--info) 14%, transparent);
  }

  &.project-type-design {
    --project-color: var(--accent);
    --project-bg: color-mix(in srgb, var(--accent) 14%, transparent);
  }

  &.project-type-daily {
    --project-color: var(--warning);
    --project-bg: color-mix(in srgb, var(--warning) 16%, transparent);
  }
}
</style>

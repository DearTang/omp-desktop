<script setup lang="ts">
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog } from '@/components/MyUI'
import type { McpProbeResult, McpToolInfo } from '@/api/omp/types'

const props = defineProps<{
  modelValue: boolean
  serverName: string
  result: McpProbeResult | null
  loading: boolean
}>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  refresh: []
}>()

const { t } = useLocale()
const tools = computed(() => props.result?.tools ?? [])
const warnings = computed(() => props.result?.warnings ?? [])

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? ''
}

function annotationLabels(tool: McpToolInfo): string[] {
  if (!tool.annotations || typeof tool.annotations !== 'object') return []
  const annotations = tool.annotations as Record<string, unknown>
  const labels: string[] = []
  if (annotations.readOnlyHint === true) labels.push(t('omp.mcpAnnotationReadOnly'))
  if (annotations.destructiveHint === true) labels.push(t('omp.mcpAnnotationDestructive'))
  if (annotations.idempotentHint === true) labels.push(t('omp.mcpAnnotationIdempotent'))
  if (annotations.openWorldHint === true) labels.push(t('omp.mcpAnnotationOpenWorld'))
  return labels
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.mcpToolsTitle', { name: serverName })"
    width="760px"
    append-to-body
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-loading="loading" class="mcp-tools-body">
      <div v-if="result" class="mcp-probe-summary">
        <div class="mcp-probe-meta">
          <span class="mcp-probe-name">{{ result.serverName || serverName }}</span>
          <span v-if="result.serverVersion" class="mcp-probe-version">v{{ result.serverVersion }}</span>
          <span v-if="result.protocolVersion" class="mcp-probe-protocol">{{ result.protocolVersion }}</span>
          <span class="mcp-probe-count">{{ t('omp.mcpToolCount', { n: tools.length }) }}</span>
        </div>
        <p v-if="result.detail" class="mcp-probe-detail">{{ result.detail }}</p>
      </div>

      <div v-if="warnings.length" class="mcp-warning-list">
        <p class="mcp-warning-title">{{ t('omp.mcpWarnings') }}</p>
        <p v-for="warning in warnings" :key="warning" class="mcp-warning-item">{{ warning }}</p>
      </div>

      <p v-if="result && !result.ok" class="mcp-tool-error">{{ result.detail }}</p>
      <p v-else-if="!loading && tools.length === 0" class="mcp-tools-empty">{{ t('omp.mcpNoTools') }}</p>

      <div v-else class="mcp-tool-list">
        <article v-for="tool in tools" :key="tool.name" class="mcp-tool-card">
          <div class="mcp-tool-head">
            <code class="mcp-tool-name">{{ tool.name }}</code>
            <span v-if="annotationLabels(tool).length" class="mcp-tool-tags">
              <span v-for="label in annotationLabels(tool)" :key="label" class="mcp-tool-tag">{{ label }}</span>
            </span>
            <span v-else class="mcp-tool-unannotated">{{ t('omp.mcpNoAnnotations') }}</span>
          </div>
          <p class="mcp-tool-description">{{ tool.description || t('omp.mcpNoDescription') }}</p>
          <details class="mcp-schema">
            <summary>{{ t('omp.mcpInputSchema') }}</summary>
            <pre>{{ pretty(tool.inputSchema) }}</pre>
          </details>
          <details v-if="tool.outputSchema" class="mcp-schema">
            <summary>{{ t('omp.mcpOutputSchema') }}</summary>
            <pre>{{ pretty(tool.outputSchema) }}</pre>
          </details>
          <details v-if="tool.annotations" class="mcp-schema">
            <summary>{{ t('omp.mcpAnnotations') }}</summary>
            <pre>{{ pretty(tool.annotations) }}</pre>
          </details>
        </article>
      </div>
    </div>
    <template #footer>
      <MyButton variant="secondary" :loading="loading" @click="emit('refresh')">{{ t('omp.capRefresh') }}</MyButton>
      <MyButton @click="emit('update:modelValue', false)">{{ t('common.close') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.mcp-tools-body {
  min-height: 120px;
}

.mcp-probe-summary {
  padding-bottom: $space-3;
  border-bottom: 1px solid var(--border-subtle);
}

.mcp-probe-meta {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: $space-2;
}

.mcp-probe-name {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.mcp-probe-version,
.mcp-probe-protocol,
.mcp-probe-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.mcp-probe-detail {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.mcp-warning-list {
  margin-top: $space-3;
  padding: $space-2 $space-3;
  border: 1px solid var(--warning);
  border-radius: $radius-sm;
  background: color-mix(in srgb, var(--warning) 12%, transparent);
}

.mcp-warning-title {
  margin: 0 0 $space-1;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--warning);
}

.mcp-warning-item {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre-wrap;
}

.mcp-tool-error,
.mcp-tools-empty {
  margin: $space-4 0 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.mcp-tool-error {
  color: var(--danger);
}

.mcp-tool-list {
  display: grid;
  gap: $space-2;
  margin-top: $space-3;
}

.mcp-tool-card {
  min-width: 0;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.mcp-tool-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-2;
}

.mcp-tool-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.mcp-tool-tags {
  display: inline-flex;
  flex-wrap: wrap;
  gap: $space-1;
}

.mcp-tool-tag,
.mcp-tool-unannotated {
  padding: 1px $space-2;
  border-radius: $radius-full;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
  background: var(--bg-elevated);
}

.mcp-tool-description {
  margin: $space-2 0;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-secondary);
  white-space: pre-wrap;
}

.mcp-schema {
  margin-top: $space-2;
  font-size: $fs-xs;
  color: var(--text-secondary);

  summary {
    cursor: pointer;
    color: var(--text-tertiary);
  }

  pre {
    max-height: 220px;
    margin: $space-2 0 0;
    padding: $space-2;
    overflow: auto;
    border-radius: $radius-sm;
    background: var(--bg-elevated);
    font-size: var(--font-size-metadata);
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
  }
}
</style>

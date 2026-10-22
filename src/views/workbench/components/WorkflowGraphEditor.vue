<script setup lang="ts">
/**
 * 工作流 DAG 图形编辑器（Vue Flow）。
 *
 * 数据流：props.steps 仅作初始值（父组件用 :key 在 openCreate/openEdit 时重建本组件），
 * 之后节点/边是唯一事实源，任何变更 deep-watch 后经 graphToSteps emit 回父组件。
 * 依赖关系完全由连线表达：onConnect 建边、双击删边、删节点时悬空边在转换层被丢弃。
 */
import { computed, ref, watch } from 'vue'
import { Handle, Position, VueFlow } from '@vue-flow/core'
import type { Connection } from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import type { WorkflowStepDefinition, WorkflowStepKind } from '@/api/omp/types'
import { useLocale } from '@/composables/useLocale'
import { analyzeWorkflowDefinition } from '@/services/omp/workflow-definition'
import { graphToSteps, nextNodePosition, nextStepId, stepsToGraph } from '@/services/omp/workflow-graph'
import type { WorkflowGraphEdge, WorkflowGraphNode } from '@/services/omp/workflow-graph'
import { MyButton, MyInput, MySelect, MyTextArea, toast } from '@/components/MyUI'
import type { SelectOption } from '@/components/MyUI'

const props = defineProps<{ steps: WorkflowStepDefinition[] }>()
const emit = defineEmits<{ 'update:steps': [steps: WorkflowStepDefinition[]] }>()
const { t } = useLocale()

const initial = stepsToGraph(props.steps)
const nodes = ref<WorkflowGraphNode[]>(initial.nodes)
const edges = ref<WorkflowGraphEdge[]>([])
edges.value = initial.edges
const selectedId = ref('')

const STEP_KINDS: WorkflowStepKind[] = ['agent', 'report', 'artifact', 'join']
const kindOptions: SelectOption[] = STEP_KINDS.map((kind) => ({ value: kind, label: kind }))
const artifactTypeOptions: SelectOption[] = ['file', 'markdown', 'json', 'text'].map((value) => ({ value, label: value }))

const selectedNode = computed<WorkflowGraphNode | null>(() => {
  const id = selectedId.value
  return (nodes.value as WorkflowGraphNode[]).find((node) => node.id === id) ?? null
})
const selectedStep = computed<WorkflowStepDefinition | null>(() => selectedNode.value?.data ?? null)

const currentSteps = computed(() => graphToSteps(nodes.value, edges.value))
const analysis = computed(() => analyzeWorkflowDefinition({ schemaVersion: 1, name: 'draft', steps: currentSteps.value }))
const errorStepIds = computed(() => {
  const invalid = new Set<string>()
  for (const item of analysis.value.diagnostics) if (item.stepId) invalid.add(item.stepId)
  return invalid
})
const diagnosticsText = computed(() => {
  const list = analysis.value.diagnostics
  if (!nodes.value.length) return t('omp.workflowGraphEmpty')
  return list.length ? list.map((item) => item.message).join('；') : t('omp.workflowGraphValid')
})

watch(
  [nodes, edges],
  () => {
    emit('update:steps', graphToSteps(nodes.value, edges.value))
  },
  { deep: true },
)

function addStep(kind: WorkflowStepKind): void {
  const id = nextStepId(currentSteps.value)
  nodes.value = [
    ...nodes.value,
    { id, type: 'workflow', position: nextNodePosition(nodes.value), data: { id, kind } },
  ]
  selectedId.value = id
}

function removeSelected(): void {
  if (!selectedNode.value) return
  const removed = selectedNode.value.id
  nodes.value = nodes.value.filter((node) => node.id !== removed)
  edges.value = edges.value.filter((edge) => edge.source !== removed && edge.target !== removed)
  selectedId.value = ''
}

function onConnect(connection: Connection): void {
  const { source, target } = connection
  if (!source || !target || source === target) return
  const exists = edges.value.some((edge) => edge.source === source && edge.target === target)
  if (exists) return
  edges.value = [...edges.value, { id: `${source}=>${target}`, source, target }]
}

function onEdgeDoubleClick({ edge }: { edge: WorkflowGraphEdge }): void {
  edges.value = edges.value.filter((item) => item.id !== edge.id)
}

function renameStep(raw: string): void {
  const node = selectedNode.value
  if (!node) return
  const next = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+/, '').slice(0, 64)
  if (!next || next === node.id) return
  if (nodes.value.some((item) => item.id === next)) {
    toast(t('omp.workflowStepIdTaken', { id: next }), { type: 'warning' })
    return
  }
  edges.value = edges.value.map((edge) => ({
    ...edge,
    ...(edge.source === node.id ? { source: next } : {}),
    ...(edge.target === node.id ? { target: next } : {}),
    id: edge.id === `${node.id}=>${edge.target}` ? `${next}=>${edge.target}` : edge.id === `${edge.source}=>${node.id}` ? `${edge.source}=>${next}` : edge.id,
  }))
  if (selectedStep.value) selectedStep.value.id = next
  const index = nodes.value.findIndex((item) => item.id === node.id)
  nodes.value = [...nodes.value.slice(0, index), { ...node, id: next }, ...nodes.value.slice(index + 1)]
  selectedId.value = next
}

/** maxRepairs 输入收敛：空 = 不设置，其余转整数，非法值丢弃（诊断层兜底 0~2 约束） */
function applyMaxRepairs(raw: string): void {
  if (!selectedStep.value) return
  const trimmed = raw.trim()
  if (trimmed === '') {
    delete selectedStep.value.maxRepairs
    return
  }
  const value = Number(trimmed)
  if (Number.isInteger(value)) selectedStep.value.maxRepairs = value
}

/** outputSchema 是 JSON 文本编辑：合法即写入，非法只标红不写入（避免半成品对象进定义） */
const schemaText = ref('')
const schemaError = ref('')
watch(selectedId, () => {
  const schema = selectedStep.value?.outputSchema
  schemaText.value = schema ? JSON.stringify(schema, null, 2) : ''
  schemaError.value = ''
})
watch(schemaText, (text) => {
  if (!selectedStep.value) return
  const trimmed = text.trim()
  if (trimmed === '') {
    delete selectedStep.value.outputSchema
    schemaError.value = ''
    return
  }
  try {
    selectedStep.value.outputSchema = JSON.parse(trimmed) as WorkflowStepDefinition['outputSchema']
    schemaError.value = ''
  } catch {
    schemaError.value = t('omp.workflowSchemaInvalid')
  }
})

function onNodeClick({ node }: { node: WorkflowGraphNode }): void {
  selectedId.value = node.id
}
</script>

<template>
  <div class="wf-graph-editor">
    <div class="wf-toolbar">
      <MyButton v-for="kind in STEP_KINDS" :key="kind" size="small" @click="addStep(kind)">+ {{ kind }}</MyButton>
      <span class="wf-toolbar-hint">{{ t('omp.workflowGraphHint') }}</span>
    </div>
    <div class="wf-canvas-wrap">
      <div class="wf-canvas">
        <VueFlow
          v-model:nodes="nodes"
          v-model:edges="edges"
          fit-view-on-init
          :min-zoom="0.2"
          :max-zoom="2"
          :nodes-draggable="true"
          :edges-updatable="true"
          @connect="onConnect"
          @node-click="onNodeClick"
          @pane-click="selectedId = ''"
          @edge-double-click="onEdgeDoubleClick"
        >
          <template #node-workflow="{ id, data, selected }">
            <div
              class="wf-node"
              :class="{ 'is-selected': selectedId === id || selected, 'is-error': errorStepIds.has(id) }"
              :data-kind="(data as WorkflowStepDefinition | undefined)?.kind"
            >
              <span class="wf-node-kind">{{ (data as WorkflowStepDefinition | undefined)?.kind }}</span>
              <strong class="wf-node-name">{{ (data as WorkflowStepDefinition | undefined)?.name || id }}</strong>
              <small class="wf-node-id">{{ id }}</small>
              <Handle type="target" :position="Position.Left" />
              <Handle type="source" :position="Position.Right" />
            </div>
          </template>
        </VueFlow>
      </div>
      <aside v-if="selectedStep" class="wf-inspector">
        <header class="wf-inspector-head">
          <strong>{{ t('omp.workflowStepProps') }}</strong>
          <MyButton size="small" variant="danger" @click="removeSelected">{{ t('omp.workflowStepDelete') }}</MyButton>
        </header>
        <label class="wf-field">
          <span>ID</span>
          <MyInput :model-value="selectedId" @update:model-value="renameStep" />
        </label>
        <label class="wf-field">
          <span>{{ t('omp.workflowStepName') }}</span>
          <MyInput v-model="selectedStep.name" />
        </label>
        <label class="wf-field">
          <span>{{ t('omp.workflowStepKind') }}</span>
          <MySelect v-model="selectedStep.kind" :options="kindOptions" />
        </label>
        <label v-if="selectedStep.kind === 'agent'" class="wf-field">
          <span>{{ t('omp.workflowStepPrompt') }} *</span>
          <MyTextArea
            :model-value="selectedStep.prompt ?? ''"
            :rows="5"
            resize="vertical"
            @update:model-value="selectedStep.prompt = $event"
          />
        </label>
        <label v-if="selectedStep.kind === 'agent'" class="wf-field">
          <span>{{ t('omp.workflowStepAgent') }}</span>
          <MyInput v-model="selectedStep.agent" placeholder="coder / reviewer / …" />
        </label>
        <label v-if="selectedStep.kind === 'agent'" class="wf-field">
          <span>{{ t('omp.workflowStepModel') }}</span>
          <MyInput v-model="selectedStep.model" />
        </label>
        <label v-if="selectedStep.kind === 'agent'" class="wf-field">
          <span>{{ t('omp.workflowStepThinking') }}</span>
          <MyInput v-model="selectedStep.thinking" />
        </label>
        <label v-if="selectedStep.kind === 'agent'" class="wf-field">
          <span>{{ t('omp.workflowStepMaxRepairs') }}</span>
          <MyInput :model-value="selectedStep.maxRepairs ?? ''" @update:model-value="applyMaxRepairs" />
        </label>
        <label v-if="selectedStep.kind === 'agent'" class="wf-field wf-field-wide">
          <span>outputSchema (JSON)</span>
          <MyTextArea v-model="schemaText" :rows="6" resize="vertical" class="wf-mono" />
          <small v-if="schemaError" class="wf-error">{{ schemaError }}</small>
        </label>
        <label v-if="selectedStep.kind === 'report' || selectedStep.kind === 'artifact'" class="wf-field wf-field-wide">
          <span>{{ t('omp.workflowStepContent') }}</span>
          <MyTextArea
            :model-value="selectedStep.content ?? ''"
            :rows="5"
            resize="vertical"
            @update:model-value="selectedStep.content = $event"
          />
        </label>
        <template v-if="selectedStep.kind === 'artifact'">
          <label class="wf-field">
            <span>{{ t('omp.workflowStepArtifactName') }} *</span>
            <MyInput v-model="selectedStep.artifactName" />
          </label>
          <label class="wf-field">
            <span>{{ t('omp.workflowStepArtifactType') }}</span>
            <MySelect v-model="selectedStep.artifactType" :options="artifactTypeOptions" />
          </label>
        </template>
        <p class="wf-inspector-hint">{{ t('omp.workflowGraphInspectorHint') }}</p>
      </aside>
      <aside v-else class="wf-inspector wf-inspector-empty">
        <p>{{ t('omp.workflowGraphInspectorEmpty') }}</p>
      </aside>
    </div>
    <p class="wf-diagnostic" :class="{ 'is-error': analysis.diagnostics.length > 0 }">{{ diagnosticsText }}</p>
  </div>
</template>

<style scoped lang="scss">
.wf-graph-editor { display: flex; flex-direction: column; gap: 10px; min-height: 0; }
.wf-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wf-toolbar-hint { color: var(--text-tertiary); font-size: $fs-xs; }

/* 画布吃父级剩余高度（flex:1 + min-height:0），不再写死 clamp(380px, 56vh, 560px)——弹窗矮时画布被顶出可视区。
   独立使用时（无定高父级）靠 --wf-canvas-h 兜底给一个下限高度。 */
.wf-canvas-wrap { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 12px; align-items: stretch; flex: 1; min-height: 0; }
.wf-canvas {
  position: relative;
  height: auto;
  min-height: var(--wf-canvas-h, 260px);
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  overflow: hidden;
  background-color: var(--bg-base);
  background-image: radial-gradient(circle, var(--border-base) 1px, transparent 1px);
  background-size: 22px 22px;
}
.wf-canvas :deep(.vue-flow) { width: 100%; height: 100%; }
.wf-canvas :deep(.vue-flow__handle) {
  width: 10px;
  height: 10px;
  border: 2px solid var(--bg-surface);
  background: var(--accent);
}
.wf-canvas :deep(.vue-flow__edge-path) { stroke: var(--text-tertiary); stroke-width: 1.5; }
.wf-canvas :deep(.vue-flow__edge.selected .vue-flow__edge-path) { stroke: var(--accent); }

.wf-node {
  position: relative;
  min-width: 168px;
  max-width: 220px;
  display: grid;
  gap: 4px;
  padding: 10px 14px;
  border: 1.5px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-surface);
  color: var(--text-primary);
  cursor: grab;
}
.wf-node.is-selected { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent); }
.wf-node.is-error { border-color: var(--danger, #e5484d); }
.wf-node-kind {
  justify-self: start;
  padding: 1px 8px;
  border-radius: $radius-sm;
  font-size: $fs-xs;
  color: var(--accent-fg);
  background: var(--accent);
}
.wf-node[data-kind='report'] .wf-node-kind { background: var(--success); }
.wf-node[data-kind='artifact'] .wf-node-kind { background: var(--warning, #e6a23c); }
.wf-node[data-kind='join'] .wf-node-kind { background: var(--text-tertiary); }
.wf-node-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-node-id { color: var(--text-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.wf-inspector {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-surface);
  overflow: auto;
  min-height: 0;
}
.wf-inspector-empty { display: grid; place-items: center; color: var(--text-tertiary); font-size: $fs-sm; }
.wf-inspector-head { display: flex; align-items: center; justify-content: space-between; }
.wf-field { display: grid; gap: 4px; font-size: $fs-xs; color: var(--text-secondary); }
.wf-field-wide { grid-column: 1 / -1; }
.wf-mono :deep(textarea) { font: $fs-xs var(--font-mono); }
.wf-error { color: var(--danger, #e5484d); }
.wf-inspector-hint { margin-top: auto; color: var(--text-tertiary); font-size: $fs-xs; }

.wf-diagnostic {
  margin: 0;
  padding: 8px 10px;
  border-radius: $radius-md;
  font-size: $fs-xs;
  color: var(--text-secondary);
  background: var(--surface-translucent-hover, var(--bg-surface));
}
.wf-diagnostic.is-error { color: var(--danger, #e5484d); }

@media (max-width: 900px) {
  .wf-canvas-wrap { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) auto; }
  .wf-inspector { max-height: 240px; }
}
</style>

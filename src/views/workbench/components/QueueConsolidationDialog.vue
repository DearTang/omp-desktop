<script setup lang="ts">
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIconButton } from '@/components/MyUI'
import { mergedQueueText, type ConsolidationGroup } from '@/utils/queue-consolidation'
import type { QueuedMessage } from '@/stores/modules/omp-queue'

const props = defineProps<{
  open: boolean
  groups: ConsolidationGroup[]
  items: readonly QueuedMessage[]
  stale?: boolean
}>()
const emit = defineEmits<{
  'update:open': [value: boolean]
  'update:groups': [groups: ConsolidationGroup[]]
  confirm: [groups: ConsolidationGroup[]]
}>()
const { t } = useLocale()

/** 确认页仍按原始任务生成正文；这里只预览，不接收模型改写文本。 */
const groups = computed(() => props.groups.map((group, index) => {
  const members = group.itemIds
    .map((id) => props.items.find((item) => item.id === id))
    .filter((item): item is QueuedMessage => !!item)
  return {
    ...group,
    merged: members.length === 1
      ? members[0].preview
      : `${index + 1}. ${group.title}\n${mergedQueueText(members)}`,
  }
}))

function dependent(group: ConsolidationGroup): boolean {
  return group.after.length > 0 || props.groups.some((entry) => entry.after.includes(group.id))
}

function move(index: number, offset: number): void {
  const next = [...props.groups]
  const target = index + offset
  if (target < 0 || target >= next.length) return
  const [group] = next.splice(index, 1)
  next.splice(target, 0, group)
  // 只调整展示顺序；依赖边沿用原方案，写回时仍按 after 校验。
  emit('update:groups', next)
}

function unmerge(index: number): void {
  const group = props.groups[index]
  if (!group) return
  const rest = props.groups.filter((_, position) => position !== index)
  const singles = group.itemIds.map((id, position) => ({
    ...group,
    id: `${group.id}-${position}`,
    itemIds: [id],
    after: [],
  }))
  emit('update:groups', [...rest, ...singles])
}

function confirm(): void {
  if (props.stale) return
  emit('confirm', props.groups)
}
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.queueMergeTitle')"
    size="lg"
    body-scroll
    dismissable
    @update:model-value="emit('update:open', $event)"
  >
    <p class="dialog-hint">{{ t('omp.queueMergeHint') }}</p>
    <p v-if="stale" class="qe-stale" role="alert">{{ t('omp.queueMergeStale') }}</p>
    <section v-for="(group, index) in groups" :key="group.id" class="qe-group">
      <header class="qe-group-head">
        <span class="qe-group-index">{{ index + 1 }}</span>
        <div class="qe-group-heading">
          <h3 class="qe-group-title">{{ group.title }}</h3>
          <p v-if="group.reason" class="qe-group-reason">{{ group.reason }}</p>
          <p v-if="dependent(group)" class="qe-group-reason">{{ t('omp.queueMergeDependency') }}</p>
        </div>
        <div class="qe-group-actions">
          <MyIconButton name="ArrowUp" :label="t('omp.queueMergeUp')" :title="t('omp.queueMergeUp')" :disabled="index === 0 || dependent(group)" @click="move(index, -1)" />
          <MyIconButton name="ArrowDown" :label="t('omp.queueMergeDown')" :title="t('omp.queueMergeDown')" :disabled="index === groups.length - 1 || dependent(group)" @click="move(index, 1)" />
          <MyButton v-if="group.itemIds.length > 1" variant="secondary" :disabled="dependent(group)" @click="unmerge(index)">
            {{ t('omp.queueMergeSplit') }}
          </MyButton>
        </div>
      </header>
      <ul class="qe-sources">
        <li v-for="id in group.itemIds" :key="id">
          {{ items.find((item) => item.id === id)?.preview }}
        </li>
      </ul>
      <pre class="qe-merged">{{ group.merged }}</pre>
    </section>
    <template #footer>
      <MyButton variant="secondary" @click="emit('update:open', false)">{{ t('common.cancel') }}</MyButton>
      <MyButton variant="primary" :disabled="stale" @click="confirm">{{ t('omp.queueMergeApply') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.qe-group {
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
}

.qe-group + .qe-group {
  margin-top: $space-3;
}

.qe-group-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: $space-2;
}

.qe-group-index {
  flex-shrink: 0;
  width: 20px;
  color: var(--accent);
  font-weight: 600;
}

.qe-group-heading {
  flex: 1 1 180px;
  min-width: 0;
}

.qe-group-title {
  margin: 0;
  font-size: $fs-sm;
}

.qe-group-reason,
.qe-stale {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.qe-stale {
  color: var(--warning);
}

.qe-group-actions {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin-left: auto;
}

.qe-sources {
  margin: $space-2 0;
  padding-left: 20px;
  font-size: $fs-xs;
  color: var(--text-secondary);

  li + li {
    margin-top: $space-1;
  }
}

.qe-merged {
  max-height: 180px;
  overflow: auto;
  margin: 0;
  padding: $space-2;
  border-radius: $radius-sm;
  background: var(--bg-surface);
  font-family: inherit;
  font-size: $fs-xs;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>

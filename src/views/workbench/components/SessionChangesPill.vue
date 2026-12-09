<script setup lang="ts">
/** 输入卡上方的会话变更胶囊；与输入卡共用玻璃底，点击展开最近修改 tips。 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyIcon, MyPopover } from '@/components/MyUI'
import { gitChangeFor, type SessionChangesView } from '../composables/use-session-changes'

const props = defineProps<{
  changes: SessionChangesView
  workspace?: string
}>()
const emit = defineEmits<{
  'open-all': []
  'open-file': [root: string, path: string]
}>()

const { t } = useLocale()
const open = ref(false)
const files = computed(() => props.changes.changes.changes)
const count = computed(() => files.value.length)
const recent = computed(() => files.value.slice(0, 7))
const hasStats = computed(() => props.changes.statsAvailable)
/**
 * 胶囊总数只累计本会话变更过的文件。旧口径把整个工作区的未提交改动求和，
 * 用户自己的改动会让胶囊显示 +15000，点开却只有本会话改过的几个文件。
 */
const totalStats = computed(() => {
  if (!hasStats.value) return { added: 0, removed: 0, available: false }
  let added = 0
  let removed = 0
  let matched = 0
  for (const item of files.value) {
    const change = gitChangeFor(props.changes.gitChanges, props.workspace, item.root, item.path)
    if (!change) continue
    added += change.added
    removed += change.removed
    matched += 1
  }
  return { added, removed, available: matched > 0 }
})
const label = computed(() => {
  const total = t('omp.sessionChangesPillCount', { n: count.value })
  return totalStats.value.available
    ? `${total} +${totalStats.value.added} -${totalStats.value.removed}`
    : total
})

function gitChangeOf(root: string, path: string) {
  return gitChangeFor(props.changes.gitChanges, props.workspace, root, path)
}

function openAll(): void {
  open.value = false
  emit('open-all')
}

function openFile(root: string, path: string): void {
  open.value = false
  emit('open-file', root, path)
}
</script>

<template>
  <MyPopover v-model="open" trigger="click" placement="top-start" popper-class="session-changes-tips">
    <button
      type="button"
      class="session-changes-pill"
      :aria-label="t('omp.sessionChangesPillAria', { label })"
      :aria-expanded="open"
    >
      <MyIcon name="Document" class="pill-icon" />
      <span class="pill-label">{{ t('omp.sessionChangesPillCount', { n: count }) }}</span>
      <template v-if="totalStats.available">
        <span class="pill-stat is-added">+{{ totalStats.added }}</span>
        <span class="pill-stat is-removed">-{{ totalStats.removed }}</span>
      </template>
    </button>
    <template #content>
      <section class="changes-tips" :aria-label="t('omp.sessionChangesTitle')">
        <header class="tips-head">
          <strong>{{ t('omp.sessionChangesRecent') }}</strong>
          <button type="button" class="tips-all" @click="openAll">
            {{ t('omp.sessionChangesAll') }}<MyIcon name="ArrowRight" />
          </button>
        </header>
        <ul class="tips-list">
          <li v-for="item in recent" :key="`${item.root}:${item.path}`">
            <button type="button" class="tips-file" @click="openFile(item.root, item.path)">
              <MyIcon name="Document" class="tips-file-icon" :class="`is-${item.status}`" />
              <span class="tips-path">{{ item.path }}</span>
              <template v-if="changes.statsAvailable && gitChangeOf(item.root, item.path)">
                <span class="tips-stat is-added">+{{ gitChangeOf(item.root, item.path)!.added }}</span>
                <span class="tips-stat is-removed">-{{ gitChangeOf(item.root, item.path)!.removed }}</span>
              </template>
            </button>
          </li>
        </ul>
        <p v-if="changes.loading" class="tips-note">{{ t('omp.sessionChangesLoading') }}</p>
        <p v-else-if="changes.partial" class="tips-note">{{ t('omp.sessionChangesPartial') }}</p>
        <p v-if="!hasStats" class="tips-note">{{ t('omp.sessionChangesStatsUnavailable') }}</p>
      </section>
    </template>
  </MyPopover>
</template>

<style scoped lang="scss">
.session-changes-pill {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  gap: $space-2;
  min-height: 30px;
  padding: $space-1 $space-3;
  border: 1px solid var(--glass-border);
  border-radius: $radius-full;
  /* 与 .composer-bar 同族玻璃底；不另造实心 chip 色。 */
  background: var(--glass-bg-float);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), var(--shadow-sm);
  color: var(--text-primary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover,
  &:focus-visible,
  &[aria-expanded='true'] {
    border-color: var(--glass-border-strong);
    outline: none;
    box-shadow: var(--glass-highlight), 0 0 0 2px var(--accent-subtle);
  }
}

.pill-icon {
  color: var(--accent);
}

.pill-label {
  font-weight: 600;
}

.pill-stat {
  font-family: $font-mono;
  font-size: $font-size-metadata;

  &.is-added { color: var(--success); }
  &.is-removed { color: var(--danger); }
}
</style>

<style lang="scss">
/* MyPopover 浮层 teleport 到 body，规则必须落在真实内容体类名上。 */
.session-changes-tips {
  max-width: min(440px, calc(100vw - 24px));
}

.changes-tips {
  padding: $space-2;
}

.tips-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  padding: $space-1 $space-2 $space-2;
  color: var(--text-primary);
  font-size: $fs-xs;
}

.tips-all {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  min-height: 28px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: $fs-xs;
  cursor: pointer;
}

.tips-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.tips-file {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  min-height: 34px;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;

  &:hover,
  &:focus-visible {
    background: var(--accent-subtle);
    outline: none;
  }
}

.tips-file-icon {
  flex: none;
  color: var(--text-tertiary);

  &.is-success { color: var(--success); }
  &.is-error { color: var(--danger); }
}

.tips-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-family: $font-mono;
  font-size: $fs-xs;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tips-stat {
  flex: none;
  font-family: $font-mono;
  font-size: $font-size-metadata;

  &.is-added { color: var(--success); }
  &.is-removed { color: var(--danger); }
}

.tips-note {
  margin: $space-1 0 0;
  padding: $space-1 $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}
</style>

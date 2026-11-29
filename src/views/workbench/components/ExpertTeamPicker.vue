<script setup lang="ts">
/**
 * 项目绑定的专家团选择器：列出已导入的团，按团多选，落盘存成员名单快照。
 *
 * 存储口径是**成员子智能体名的白名单**（不是团 id）：运行时只按这份名单反算
 * `task.disabledAgents`，团改名或工作流被删都不影响已绑定的成员；反过来团后来
 * 新增成员也不会自动并入，要回来重新勾一次（白名单自动变大等于限制静默放宽）。
 *
 * 团候选来自导入时落盘的 `team-<slug>` 工作流：子智能体名里的 slug 边界无法
 * 唯一切分，不能靠名字前缀反推团。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyCheckbox } from '@/components/MyUI'
import { listSavedWorkflows } from '@/api/omp/commands'
import { teamsFromWorkflows, type ExpertTeamOption } from '@/services/omp/expert-team'
import { useLocale } from '@/composables/useLocale'

const props = defineProps<{
  modelValue?: string[]
  /** 项目路径：带上它才能看到项目级保存的团工作流 */
  projectPath?: string
  /** 宿主弹窗是否打开：打开时重载一次，避免团列表是上次打开时的旧快照 */
  active?: boolean
}>()
const emit = defineEmits<{ 'update:modelValue': [value: string[] | undefined] }>()

const { t } = useLocale()
const teams = ref<ExpertTeamOption[]>([])
const loading = ref(false)
const error = ref('')

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    teams.value = teamsFromWorkflows(await listSavedWorkflows(props.projectPath))
  } catch (cause) {
    // 项目目录可能已不可访问（workspace 校验会拒），退一步只列用户级团：
    // 团本身装在本机，读不到项目级工作流不该让整个选择器变成错误态
    try {
      teams.value = teamsFromWorkflows(await listSavedWorkflows())
    } catch {
      error.value = cause instanceof Error ? cause.message : String(cause)
    }
  } finally {
    loading.value = false
  }
}

watch(
  () => [props.projectPath, props.active] as const,
  ([, active]) => {
    if (active === false) return
    void load()
  },
  { immediate: true },
)

const bound = computed(() => props.modelValue ?? [])
/** 已选中：主理人在名单里即视为该团已绑定（成员后来增删不影响反推） */
const selectedIds = computed(() => {
  const names = new Set(bound.value)
  return new Set(teams.value.filter((team) => names.has(team.lead)).map((team) => team.id))
})

function toggle(team: ExpertTeamOption, checked: boolean): void {
  const next = new Set(bound.value)
  for (const member of team.members) {
    if (checked) next.add(member)
    else next.delete(member)
  }
  emit('update:modelValue', next.size ? [...next] : undefined)
}

function clear(): void {
  emit('update:modelValue', undefined)
}

/** 名单里不在任何已知团中的角色数（团工作流被删后的孤儿绑定） */
const orphanCount = computed(() => {
  const known = new Set(teams.value.flatMap((team) => team.members))
  return bound.value.filter((name) => !known.has(name)).length
})
</script>

<template>
  <div class="etp">
    <p class="etp-hint">{{ t('omp.expertTeamPickerHint') }}</p>
    <p v-if="loading" class="etp-status">{{ t('common.loading') }}</p>
    <p v-else-if="error" class="etp-status is-error">{{ t('omp.expertTeamPickerFailed', { reason: error }) }}</p>
    <p v-else-if="!teams.length" class="etp-status">{{ t('omp.expertTeamPickerEmpty') }}</p>
    <ul v-else class="etp-list">
      <li v-for="team in teams" :key="team.id" class="etp-row">
        <MyCheckbox
          :model-value="selectedIds.has(team.id)"
          :aria-label="team.name"
          @update:model-value="(value: boolean | Array<string | number | boolean>) => toggle(team, value === true)"
        />
        <span class="etp-name" :title="team.id">{{ team.name }}</span>
        <span class="etp-count">{{ t('omp.expertTeamPickerCount', { n: team.members.length }) }}</span>
      </li>
    </ul>
    <div v-if="bound.length" class="etp-bound">
      <span>{{ t('omp.expertTeamPickerBound', { n: bound.length }) }}</span>
      <span v-if="orphanCount" class="etp-orphan">
        {{ t('omp.expertTeamPickerOrphan', { n: orphanCount }) }}
      </span>
      <MyButton size="small" variant="ghost" @click="clear">{{ t('omp.expertTeamPickerClear') }}</MyButton>
    </div>
  </div>
</template>

<style scoped lang="scss">
.etp {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.etp-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-3);
  line-height: 1.5;
}

.etp-status {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-3);

  &.is-error {
    color: var(--danger);
  }
}

.etp-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 220px;
  overflow-y: auto;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
}

.etp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;

  & + & {
    border-top: 1px solid var(--border-base);
  }

  /* MyCheckbox 的 .my-field 外壳自带 width:100%，在 flex 行里会把团名挤成 0 宽 */
  :deep(.my-field) {
    flex: none;
    width: auto;
  }
}

.etp-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-sm;
  color: var(--text-1);
}

.etp-count {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-3);
}

.etp-bound {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: $fs-xs;
  color: var(--text-2);
}

.etp-orphan {
  color: var(--warning);
}
</style>

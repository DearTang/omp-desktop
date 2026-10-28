<script setup lang="ts">
/**
 * 项目标签编辑弹窗（右键「添加标签」与分组头标签行的铅笔共用）。
 *
 * draft 模式：打开时从 store 拷一份，确认时一次性写入，取消不落库。
 * 候选 = 全部项目已用标签的并集（无全局注册表，见 omp-projects store）；
 * 搜索无匹配时提供「新建」，新标签随确认写入项目后自然进入候选池。
 */
import { computed, ref, watch } from 'vue'
import { MyButton, MyDialog, MyInput, MyTag, toast } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

const props = defineProps<{
  modelValue: boolean
  /** 目标项目路径（cwd） */
  projectPath: string
}>()

const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const { t } = useLocale()
const projectsStore = useOmpProjectsStore()

const draft = ref<string[]>([])
const query = ref('')

/**
 * 打开即载入该项目现有标签。
 * 必须 immediate：侧栏用 v-if 挂载弹窗，组件创建时 modelValue 已经是 true，
 * 非立即执行的 watcher 收不到「false → true」那一次变化，已选区会一直是空的，
 * 保存时把项目原有标签整体覆盖掉。
 */
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return
    draft.value = [...projectsStore.projectTagsOf(props.projectPath)]
    query.value = ''
  },
  { immediate: true },
)

const trimmedQuery = computed(() => query.value.trim())

/** 候选标签：全部标签里去掉已选，再按搜索词过滤（大小写不敏感） */
const candidates = computed(() => {
  const keyword = trimmedQuery.value.toLowerCase()
  return projectsStore.allTags.filter(
    (tag) => !draft.value.includes(tag) && (!keyword || tag.toLowerCase().includes(keyword)),
  )
})

/** 搜索词是全新名称时才给「新建」；已存在（无论在不在已选里）走添加即可 */
const canCreate = computed(
  () =>
    trimmedQuery.value !== '' &&
    !projectsStore.allTags.includes(trimmedQuery.value) &&
    !draft.value.includes(trimmedQuery.value),
)

function addTag(tag: string): void {
  if (!tag || draft.value.includes(tag)) return
  draft.value = [...draft.value, tag]
}

function removeTag(tag: string): void {
  draft.value = draft.value.filter((item) => item !== tag)
}

function createFromQuery(): void {
  addTag(trimmedQuery.value)
  query.value = ''
}

function save(): void {
  projectsStore.setProjectTags(props.projectPath, draft.value)
  emit('update:modelValue', false)
  toast(t('omp.projectTagsSaved'), { type: 'success' })
}
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.projectTagsTitle')"
    size="sm"
    :confirm-text="t('common.save')"
    :cancel-text="t('common.cancel')"
    @update:model-value="emit('update:modelValue', $event)"
    @confirm="save"
  >
    <p class="pt-project" :title="projectPath">{{ projectsStore.projectNameOf(projectPath) }}</p>
    <MyInput
      v-model="query"
      :placeholder="t('omp.projectTagsSearchPlaceholder')"
      maxlength="20"
    />
    <div class="pt-section">
      <span class="pt-label">{{ t('omp.projectTagsSelected') }}</span>
      <div v-if="draft.length" class="pt-tags">
        <MyTag v-for="tag in draft" :key="tag" size="small" closable @close="removeTag(tag)">
          {{ tag }}
        </MyTag>
      </div>
      <span v-else class="pt-empty">{{ t('omp.untaggedLabel') }}</span>
    </div>
    <div class="pt-section">
      <span class="pt-label">{{ t('omp.projectTagsAvailable') }}</span>
      <div v-if="candidates.length" class="pt-tags">
        <button
          v-for="tag in candidates"
          :key="tag"
          type="button"
          class="pt-candidate"
          @click="addTag(tag)"
        >
          + {{ tag }}
        </button>
      </div>
      <span v-else-if="!canCreate" class="pt-empty">{{ t('omp.projectTagsEmpty') }}</span>
    </div>
    <div v-if="canCreate" class="pt-section">
      <MyButton size="small" variant="secondary" outline @click="createFromQuery">
        {{ t('omp.projectTagsCreate', { name: trimmedQuery }) }}
      </MyButton>
    </div>
  </MyDialog>
</template>

<style scoped lang="scss">
.pt-project {
  margin: 0 0 $space-2;
  font-size: $fs-sm;
  color: var(--text-secondary);
  /* 路径可能很长：一行截断，完整值挂 title */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pt-section {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin-top: $space-3;
}

.pt-label {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.pt-tags {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1;
}

.pt-candidate {
  padding: 2px $space-2;
  font-size: $fs-sm;
  color: var(--text-primary);
  background: transparent;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  cursor: pointer;

  &:hover {
    color: var(--accent);
    border-color: var(--accent);
  }
}

.pt-empty {
  font-size: $fs-sm;
  color: var(--text-tertiary);
}
</style>

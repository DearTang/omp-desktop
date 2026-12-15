<script setup lang="ts">
/**
 * 项目下拉：顶部搜索与两个动作「新建项目」「新建远程项目」，
 * 其后按「本机项目」「远程项目」分组列出已有项目（当前项 selected 高亮）。
 * 触发元素由调用方通过默认插槽给出（会话窗口顶部行 / 新建任务卡共用）。
 *
 * 分支选择不在这里：新建任务卡的分支 chip（GitBranchPicker）是唯一入口。
 * 远程项不显示业务类型徽标，用应用类型图标区分 omp 与 Hermes。
 */
import { computed, nextTick, ref, useTemplateRef } from 'vue'
import { MyIcon, MyPopover } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { brandIconOf, brandNameOf } from '@/icons/brand'
import type { ProjectOption } from './workbench-types'
import ProjectTypeBadge from './ProjectTypeBadge.vue'

const props = defineProps<{
  options: ProjectOption[]
  currentPath: string
  /** 是否提供「新建远程项目」：只有桌面端与浏览器预览能管理远程主机 */
  canCreateRemote?: boolean
  placement?: 'bottom' | 'bottom-start' | 'bottom-end' | 'top' | 'top-start' | 'top-end'
}>()

const emit = defineEmits<{ select: [path: string]; create: []; createRemote: [] }>()

const { t } = useLocale()
const open = ref(false)
const keyword = ref('')
const searchInput = useTemplateRef<HTMLInputElement>('searchInput')

const normalizedKeyword = computed(() => keyword.value.trim().toLocaleLowerCase())

/** 搜索项目名、完整路径与远程主机信息；空关键词保留原顺序。 */
const matchingProjects = computed(() => {
  const query = normalizedKeyword.value
  if (!query) return props.options
  return props.options.filter((project) =>
    [project.name, project.path, project.remote?.hostName ?? '', project.remote?.detail ?? '']
      .some((value) => value.toLocaleLowerCase().includes(query)),
  )
})

function onOpenChange(value: boolean): void {
  open.value = value
  if (value) {
    keyword.value = ''
    void nextTick(() => searchInput.value?.focus())
  }
}

function choose(project: ProjectOption): void {
  emit('select', project.path)
  onOpenChange(false)
}
</script>

<template>
  <MyPopover
    :model-value="open"
    trigger="click"
    :placement="props.placement ?? 'bottom-start'"
    popper-class="project-menu-popper"
    @update:model-value="onOpenChange"
  >
    <slot />
    <template #content>
      <div class="project-menu" @keydown.esc="onOpenChange(false)">
        <div class="project-menu-search">
          <MyIcon name="Search" decorative />
          <input
            ref="searchInput"
            v-model="keyword"
            type="search"
            :placeholder="t('omp.remoteDev.projectSearchPlaceholder')"
            :aria-label="t('omp.remoteDev.projectSearchPlaceholder')"
            autocomplete="off"
          >
        </div>

        <!-- 动作与分组标题用原生按钮，键盘、焦点与读屏语义不另造角色。 -->
        <div class="project-menu-list">
          <button type="button" class="project-menu-action" @click="emit('create'); onOpenChange(false)">
            <MyIcon name="FolderAdd" decorative />
            <span>{{ t('omp.newProject') }}</span>
          </button>
          <button
            v-if="props.canCreateRemote"
            type="button"
            class="project-menu-action"
            @click="emit('createRemote'); onOpenChange(false)"
          >
            <MyIcon name="Monitor" decorative />
            <span>{{ t('omp.remoteDev.newProject') }}</span>
          </button>

          <p v-if="!normalizedKeyword && matchingProjects.some((project) => !project.remote)" class="project-menu-group">
            {{ t('omp.remoteDev.groupLocal') }}
          </p>
          <button
            v-for="project in matchingProjects.filter((item) => !item.remote)"
            :key="project.path"
            type="button"
            class="project-menu-option"
            :class="{ 'is-selected': project.path === props.currentPath }"
            :title="project.path"
            :aria-pressed="project.path === props.currentPath"
            @click="choose(project)"
          >
            <ProjectTypeBadge :type="project.type" />
            <span class="project-option-name">{{ project.name }}</span>
            <MyIcon v-if="project.path === props.currentPath" name="Check" decorative />
          </button>

          <template v-if="matchingProjects.some((project) => project.remote)">
            <p v-if="!normalizedKeyword" class="project-menu-group">{{ t('omp.remoteDev.groupRemote') }}</p>
            <button
              v-for="project in matchingProjects.filter((item) => item.remote)"
              :key="project.path"
              type="button"
              class="project-menu-option is-remote"
              :class="{ 'is-selected': project.path === props.currentPath }"
              :title="`${project.path} · ${project.remote!.hostName} · ${project.remote!.detail}`"
              :aria-pressed="project.path === props.currentPath"
              @click="choose(project)"
            >
              <MyIcon
                :name="brandIconOf(project.remote!.backend)"
                class="project-option-brand"
                :label="t('omp.remoteDev.iconLabel', { backend: brandNameOf(project.remote!.backend) })"
              />
              <span class="project-option-name">{{ project.name }}</span>
              <span class="project-option-detail">{{ project.remote!.hostName }} · {{ project.remote!.detail }}</span>
              <MyIcon v-if="project.path === props.currentPath" name="Check" class="project-option-check" decorative />
            </button>
          </template>

          <p v-if="normalizedKeyword && !matchingProjects.length" class="project-menu-empty">
            {{ t('omp.remoteDev.projectSearchEmpty') }}
          </p>
        </div>
      </div>
    </template>
  </MyPopover>
</template>

<style scoped lang="scss">
.project-menu {
  // 弹层限高后由列表滚动，头部（搜索）保持可见
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.project-menu-search {
  flex: none;
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-tertiary);

  input {
    min-width: 0;
    width: 100%;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--text-primary);
    font: inherit;
    font-size: $fs-sm;

    &::placeholder {
      color: var(--text-tertiary);
    }

    &:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
      border-radius: $radius-sm;
    }
  }
}

.project-menu-list {
  flex: 1 1 auto;
  min-height: 0;
  max-height: min(60vh, 480px);
  padding: $space-1;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.project-menu-action,
.project-menu-option,
.project-menu-group,
.project-menu-empty {
  width: 100%;
  font-size: $fs-sm;
  line-height: 1.4;
  text-align: left;
}

.project-menu-action,
.project-menu-option {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-height: 32px;
  padding: $space-1 $space-2;
  border: 0;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-primary);
  cursor: pointer;

  &:hover,
  &:focus-visible {
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }

  &.is-selected {
    color: var(--accent);
  }
}

.project-menu-group {
  margin: $space-2 0 2px;
  padding: 0 $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.project-menu-empty {
  margin: 0;
  padding: $space-4 $space-2;
  color: var(--text-tertiary);
  text-align: center;
}

.project-option-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-option-brand,
.project-option-check {
  flex: none;
}

.project-option-detail {
  min-width: 0;
  max-width: 220px;
  margin-left: auto;
  padding-left: $space-2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: var(--font-size-metadata);
}
</style>

<style lang="scss">
.my-popper.project-menu-popper {
  width: min(420px, calc(100vw - 96px));
  max-width: calc(100vw - 96px);
  // 窗口被压小或上方放不下翻到下方时，按 reka 给的可用高度收缩，
  // 否则 60vh 的列表高度照旧把整个弹层顶出视口
  max-height: var(--reka-popper-available-height, calc(100vh - 24px));
  display: flex;
  flex-direction: column;

  .my-popover__body {
    flex: 1 1 auto;
    min-height: 0;
    padding: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  .project-menu-search input {
    box-sizing: border-box;
  }
}
</style>

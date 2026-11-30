<script setup lang="ts">
/**
 * 人格选择器：新建任务页的角色选择（只影响之后启动的会话）。
 *
 * 形态选「一颗 chip + popover」而不是又一个富下拉：模式档位是四选一、人人每天动，
 * 人格是「选一次然后忘掉」——新建任务页才需要它，一个收起的 chip 比常驻下拉安静。
 * popover 里给搜索 + 全量列表 + 管理入口，够用即止。
 *
 * **只管本次新建任务的预选**：写 `draftPersona`（不落盘），会话一启动就被消费清空，
 * 下次新建任务回到「无人格」——上一次选的人格不会自动带过来。
 * 全局默认（人格库的「设为当前」）只服务定时任务与工作流，不是这里的初始化值。
 * 已开始的会话不提供切换入口——omp 的 system prompt 进程内不可变，启动后再选
 * 也不生效；会话实际用的人格由侧栏徽标与会话信息栏展示（两处读启动时的记录）。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyInput, MyPopover } from '@/components/MyUI'
import { draftPersona, listPersonas, selectDraftPersona, type Persona } from '@/stores/modules/omp-personas'

const { t } = useLocale()

const props = defineProps<{
  /** 管理模式入口：跳设置页人格库（由宿主给，组件不认路由） */
  onManage?: () => void
}>()

const open = ref(false)
const keyword = ref('')

const personas = computed(() => listPersonas().filter((item) => item.enabled))
const active = computed(() => draftPersona())

const filtered = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  if (!query) return personas.value
  return personas.value.filter(
    (item) => item.name.toLowerCase().includes(query) || item.body.toLowerCase().includes(query),
  )
})

/** chip 文案：选中人格名；未选中给「无人格」（不是空——空 chip 看不出是没配还是坏了） */
const chipLabel = computed(() => active.value?.name ?? t('omp.personaNone'))

function pick(item: Persona): void {
  selectDraftPersona(item.id)
  open.value = false
}

function clear(): void {
  selectDraftPersona('')
  open.value = false
}

function manage(): void {
  open.value = false
  props.onManage?.()
}
</script>

<template>
  <MyPopover v-model="open" trigger="click" placement="top-start" :width="300" :popper-style="{ padding: '8px' }">
    <button
      type="button"
      class="persona-chip"
      :class="{ 'is-active': !!active }"
      :aria-label="`${t('omp.personaSwitch')}：${chipLabel}`"
    >
      <MyIcon name="Robot" class="persona-chip-icon" />
      <span class="persona-chip-label">{{ chipLabel }}</span>
      <MyIcon name="ChevronDown" class="persona-chip-arrow" />
    </button>
    <template #content>
      <div class="persona-panel">
        <MyInput
          v-model="keyword"
          size="small"
          clearable
          class="persona-search"
          :placeholder="t('omp.personaSearch')"
          :aria-label="t('omp.personaSearch')"
        />
        <div class="persona-list">
          <button
            v-for="item in filtered"
            :key="item.id"
            type="button"
            class="persona-item"
            :class="{ 'is-active': item.id === active?.id }"
            :title="item.body"
            @click="pick(item)"
          >
            <span class="persona-item-name">{{ item.name }}</span>
            <span v-if="item.source === 'market'" class="persona-item-badge">{{ t('omp.personaSourceMarket') }}</span>
          </button>
          <p v-if="filtered.length === 0" class="persona-empty">
            {{ personas.length === 0 ? t('omp.personaEmptyHint') : t('omp.personaNoMatch') }}
          </p>
        </div>
        <div class="persona-footer">
          <button v-if="active" type="button" class="persona-clear" @click="clear">{{ t('omp.personaClear') }}</button>
          <MyButton variant="secondary" size="small" class="persona-manage" @click="manage">
            {{ t('omp.personaManage') }}
          </MyButton>
        </div>
      </div>
    </template>
  </MyPopover>
</template>

<style scoped lang="scss">
.persona-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  height: 26px;
  padding: 0 $space-2;
  /* 与模型选择触发器同一规格（border-base / 8px 圆角 / 13px 字）：
     底栏「模式 / 人格 / 模型 / 思考」四个选项同形，不再一个描边一个浅底。 */
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;
  max-width: 180px;

  &:hover {
    color: var(--accent);
    border-color: var(--accent);
  }

  &.is-active {
    color: var(--accent);
    border-color: var(--accent);
  }
}

.persona-chip-icon {
  flex-shrink: 0;
}

.persona-chip-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.persona-chip-arrow {
  flex-shrink: 0;
  opacity: 0.6;
}

.persona-panel {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.persona-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 260px;
  overflow-y: auto;
}

.persona-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &.is-active {
    color: var(--accent);
    background: var(--accent-subtle);
  }
}

.persona-item-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.persona-item-badge {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 2px;
  background: var(--bg-surface);
  color: var(--text-tertiary);
  font-size: 10px;
}

.persona-empty {
  margin: 0;
  padding: $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  text-align: center;
}

.persona-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  padding-top: $space-1;
  border-top: 1px solid var(--border-subtle);
}

.persona-clear {
  border: none;
  background: none;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }
}
</style>

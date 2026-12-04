/**
 * 输入栏底栏的「更多」弹层：底栏恒为一行，窄窗口放不下的次要控件整组收进来。
 *
 * 行分两类：action（整行可点，如优化提示词 / 会话规则 / 目标）与
 * switch（行尾一枚开关，如极速 / 低优先级）。控件本身仍由宿主持有状态，
 * 这里只负责呈现与回抛 key，避免把会话状态搬进弹层组件。
 */
<script setup lang="ts">
import { ref } from 'vue'
import { MyIcon, MyPopover, MyToggle } from '@/components/MyUI'
import type { ComposerMoreItem } from './composer-more'

defineProps<{ items: ComposerMoreItem[]; label: string }>()
const emit = defineEmits<{
  action: [key: string]
  toggle: [key: string, value: boolean]
  choose: [key: string, value: string]
}>()


const open = ref(false)

/** 点完就收：这些动作要么开对话框、要么改状态，留着弹层只会挡住输入区 */
function act(key: string): void {
  open.value = false
  emit('action', key)
}
</script>

<template>
  <MyPopover v-model="open" trigger="click" placement="top-end" :width="240" :popper-style="{ padding: '6px' }">
    <button type="button" class="composer-more-btn" :aria-label="label" :title="label" :aria-expanded="open">
      <MyIcon name="More" />
    </button>
    <template #content>
      <div class="composer-more-panel">
        <template v-for="item in items" :key="item.key">
          <button
            v-if="!item.kind || item.kind === 'action'"
            type="button"
            class="composer-more-row"
            :disabled="item.disabled"
            @click="act(item.key)"
          >
            <MyIcon v-if="item.icon" :name="item.icon" class="composer-more-icon" />
            <span class="composer-more-label">{{ item.label }}</span>
            <span v-if="item.badge" class="composer-more-badge">{{ item.badge }}</span>
          </button>
          <label v-else-if="item.kind === 'switch'" class="composer-more-row is-switch">
            <MyIcon v-if="item.icon" :name="item.icon" class="composer-more-icon" />
            <span class="composer-more-label">{{ item.label }}</span>
            <MyToggle
              :model-value="item.checked === true"
              size="small"
              :aria-label="item.label"
              @update:model-value="emit('toggle', item.key, $event as boolean)"
            />
          </label>
          <!-- 思考档位：弹层里不用下拉（下拉自己的浮层会被弹层的「点击外部」判定
               关掉），改成一排分段单选，当前档高亮 -->
          <div v-else class="composer-more-row is-segment">
            <MyIcon v-if="item.icon" :name="item.icon" class="composer-more-icon" />
            <span class="composer-more-label">{{ item.label }}</span>
            <span class="composer-more-segment" role="group" :aria-label="item.label">
              <button
                v-for="option in item.options"
                :key="option.value"
                type="button"
                class="composer-more-chip"
                :class="{ 'is-active': option.value === item.value }"
                @click="emit('choose', item.key, option.value)"
              >
                {{ option.label }}
              </button>
            </span>
          </div>
        </template>
      </div>
    </template>
  </MyPopover>
</template>

<style scoped lang="scss">
/* 触发器与同行图标按钮同档（26px 无框、悬停浮底），不另立一套观感 */
.composer-more-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 28px;
  height: 26px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &[aria-expanded='true'] {
    color: var(--accent);
    border-color: var(--accent);
  }
}

.composer-more-panel {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.composer-more-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  text-align: left;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }

  &.is-switch,
  &.is-segment {
    cursor: default;
  }

  &.is-segment {
    flex-wrap: wrap;
  }
}

.composer-more-icon {
  display: inline-flex;
  flex-shrink: 0;
}

.composer-more-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composer-more-badge {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--accent);
}

/* 分段单选：与提示词 chip 同一形态与字号（描边胶囊 + 选中强调色） */
.composer-more-segment {
  display: inline-flex;
  flex-shrink: 0;
  gap: $space-1;
}

.composer-more-chip {
  height: 22px;
  padding: 0 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  &.is-active {
    border-color: var(--accent);
    background: var(--accent-subtle);
    color: var(--accent);
  }
}
@media (max-width: 820px) {
  .composer-more-btn {
    width: 44px;
    height: 44px;
  }

  .composer-more-row,
  .composer-more-chip {
    min-height: 44px;
  }
}
</style>

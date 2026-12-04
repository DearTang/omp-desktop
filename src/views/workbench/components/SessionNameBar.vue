<script setup lang="ts">
/**
 * 会话名称框：挂在工作台顶栏（项目栏）居中的小药丸，展示当前会话名。
 *
 * 名称不放在会话卡片的信息栏里——信息栏位置有限，窄窗口下它的次级读数会被
 * 逐级收纳（见 TranscriptPane 的 statusHideLevel），名称是最占宽度的一项。
 * 放进顶栏后它与项目名各占一席（左项目 / 中会话），信息栏只放读数。
 *
 * 交互：单击展开/收起信息栏（箭头方向联动），双击打开会话详情面板
 * （改名 / 导出 / 分享 / 关闭，信息栏收起时也够得着）。
 */
import { MyIcon } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'

defineOptions({ name: 'SessionNameBar' })

defineProps<{
  /** 会话名称（未命名时由调用方兜底为「未命名」占位） */
  title: string
  /** 信息栏当前是否展开：决定箭头方向与 aria-expanded */
  expanded: boolean
}>()

const emit = defineEmits<{
  /** 单击：展开 / 收起信息栏 */
  (e: 'toggle'): void
  /** 双击：打开会话详情面板 */
  (e: 'open-details'): void
}>()

const { t } = useLocale()
</script>

<template>
  <button
    type="button"
    class="session-name-box"
    :class="{ 'is-collapsed': !expanded }"
    :aria-expanded="expanded"
    :aria-label="title"
    :title="t('omp.sessionNameBarTip')"
    @click="emit('toggle')"
    @dblclick="emit('open-details')"
  >
    <span class="session-name-text">{{ title }}</span>
    <MyIcon :name="expanded ? 'ChevronDown' : 'ChevronUp'" class="session-name-caret" />
  </button>
</template>

<style scoped lang="scss">
/*
 * 顶栏里的一枚药丸：与项目选择器同排（左项目 / 中会话），形态向它靠拢——
 * 常驻细边框 + 浮起底色，hover 出强调色。不用信息栏那族玻璃卡样式：
 * 顶栏自身就是玻璃底，再叠一张同族大卡会糊成一片。
 */
.session-name-box {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
  max-width: min(420px, 100%);
  min-height: 24px;
  padding: 2px $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: var(--bg-elevated);
  font-size: $fs-xs;
  color: var(--text-primary);
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 长名截断：flex 项默认 min-width:auto 不肯缩到内容宽以下，省略号不出现，
   必须显式 min-width:0（与信息栏原 .status-title 同一处理）。 */
.session-name-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}

.session-name-caret {
  flex-shrink: 0;
  display: inline-flex;
  color: var(--text-tertiary);
}

.session-name-box:hover .session-name-caret {
  color: inherit;
}

@media (max-width: 820px) {
  .session-name-box {
    min-width: 44px;
    min-height: 44px;
  }
}
</style>

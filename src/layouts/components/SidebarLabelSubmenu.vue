<script setup lang="ts">
/**
 * 侧栏右键菜单「颜色标注」的二级色板。
 *
 * 主菜单里只留一个一级项（鼠标停留即展开本面板）：8 个色名平铺进主菜单时，
 * 会话菜单会长到 19 项，矮窗口下整体溢出视口、底部几项根本点不到
 * （用户 2026-11-20 反馈「菜单过长超出应用界面」）。每行是「色点 + 色名」：
 * 色点负责扫视归类，色名负责确认（只凭颜色分不出相邻的琥珀/橙、青碧/绿）。
 *
 * 嵌套的 MyDropdown 必须 `teleported`：它挂在主菜单的 li 里，而主菜单是 EP
 * popper，内部裹了一层 `overflow:auto` 的 el-scrollbar__wrap。不 teleport 时
 * 二级面板被这层裁掉右侧（实测 143×313 只露出 0px，要横向滚动才看见），
 * 用户 2026-11-20 反馈「二级在右侧需要滚动才能看到」。myui 的
 * useContainedTeleport 默认会把 popper 内的组件判为「不 teleport」，
 * 但显式传入的 `teleported` 优先（见 popper-container.d.ts），这里传 true。
 *
 * 代价：teleport 到 body 后二级面板不再被主菜单的 click-outside 当成内部点击，
 * 点色会连带关掉主菜单。这是预期——选完颜色本来就不该留着菜单。
 */
import { computed } from 'vue'
import { MyDropdown, MyIcon } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { LABEL_COLORS, isLabelColor, labelColorVar, type LabelColor } from '@/services/omp/sidebar-labels'

const { t } = useLocale()

const props = defineProps<{
  /** 当前标注色（二级菜单里勾选它，并据此显示「取消颜色标注」） */
  current: LabelColor | undefined
  /** 一级项文案（主菜单透传，避免这里再取一次 i18n 键） */
  label: string
  /**
   * 这份色板归属哪一行：'session' 或 'project'。
   * 纯标识用（不影响行为），只为让同一页面里的多份实例可被区分——
   * 侧栏三种视图各有一份项目色板与会话色板，测试与调试都要能点名其中一份。
   */
  scope: 'session' | 'project'
}>()

const emit = defineEmits<{ command: [MyDropdownItem] }>()

/**
 * 菜单行 command 载荷 → 色点样式（唯一定色入口是 labelColorVar，不拼字符串）。
 * 二级色板只渲染色点，色名走 aria-label/title（见模板）。
 */
function swatchStyle(command: MyDropdownItem['command']): Record<string, string> | undefined {
  if (typeof command !== 'object' || command === null) return undefined
  const color = (command as { color?: unknown }).color
  return isLabelColor(color) ? { '--label-color': labelColorVar(color) } : undefined
}

/**
 * 8 个色项；有当前标注时末尾追加「取消颜色标注」，清除入口与选色在同一处。
 * 每行带 aria-label 与 title：色点是唯一视觉线索，不靠颜色单独传达信息。
 */
const colorItems = computed<MyDropdownItem[]>(() => {
  const items: MyDropdownItem[] = LABEL_COLORS.map((color) => ({
    command: { kind: 'label', color } as const,
    label: t(`omp.labelColor${color[0].toUpperCase()}${color.slice(1)}`),
    selected: color === props.current,
  }))
  if (props.current) {
    items.push({ command: 'clearLabel', label: t('omp.labelClear'), divided: true })
  }
  return items
})
</script>

<template>
  <!-- trigger 用 hover：鼠标移到一级项上就展开，不用再点一次。
       二级色板贴右侧展开（placement="right-start"），一级项在菜单中部时
       左右都放得下；紧贴左沿时 EP 会翻到左侧。 -->
  <MyDropdown
    :items="colorItems"
    trigger="hover"
    placement="right-start"
    class="wb-label-submenu"
    :teleported="true"
    @command="(item: MyDropdownItem) => emit('command', item)"
  >
    <!-- 一级项只留文案与箭头：颜色信息由侧栏行本身的底色/描边承担，
         再在这里放色点和图标等于同一处信息显示三遍。
         padding 归零（交给 li）：菜单项 li 已有 5px 16px，button 再带一层
         会让这一行比别人高 10px。 -->
    <button type="button" class="wb-label-submenu-trigger">
      <span class="wb-label-submenu-label">{{ label }}</span>
      <MyIcon name="ChevronRight" class="wb-label-submenu-caret" />
    </button>
    <!-- 二级行：色点 + 色名；清除行没有色载荷，隐藏色点只留文字。
         色点负责扫视归类，色名负责确认（只凭颜色区分不了相邻的琥珀/橙、青碧/绿），
         勾选由 MyDropdown 按 selected 追加。
         label-swatch 挂在 my-dropdown__item-body 上：popper 的类名由 myui
         写死（popper-class: "my-dropdown"），应用侧加不了类，而
         element-theme.scss 的窄化规则需要一个钩子——这个 span 是
         应用渲染进 popper 的真实节点，选择器够得到。 -->
    <template #item="{ item }">
      <span class="my-dropdown__item-body label-swatch">
        <span v-if="swatchStyle(item.command)" class="label-swatch-dot" :style="swatchStyle(item.command)" aria-hidden="true" />
        <span class="label-swatch-name">{{ item.label }}</span>
      </span>
    </template>
  </MyDropdown>
</template>

<style scoped lang="scss">
/* 触发器长成一级菜单项的样子（与 MyDropdown 的菜单行同高同缩进）：
   用户看它是菜单里的一行，不是又一个按钮。
   hover 事件落在这个 button 所在的触发器上，所以它必须铺满整行、并自己带上
   菜单行原本的 5px 16px padding——否则鼠标要精确指到文字才展开二级色板
   （用户 2026-11-21 反馈「应该鼠标放到对应选项行上就展开」）。
   把 padding 从菜单行移走、并让 button 上头两层包装铺满的三条配套规则在
   element-theme.scss：其中内层触发器是 MyDropdown 渲染的，这里的 scoped 够不到。 */
.wb-label-submenu-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  /* 原样接手菜单项 li 的 padding：li 侧已归零，行高与其它项仍是 32px。 */
  padding: 5px 16px;
  width: 100%;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: var(--fs-sm);
  line-height: 22px;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }
}

.wb-label-submenu-caret {
  margin-left: auto;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 触发器是主菜单弹层里的节点，scoped 够得到；色点在 teleport 出去的二级
   面板里，样式与窄化规则一起放在 element-theme.scss 的 .label-swatch 段。 */
</style>

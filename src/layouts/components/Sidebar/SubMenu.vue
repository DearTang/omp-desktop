<script setup lang="ts">
import { useRouter } from 'vue-router'
import { openExternalUrl } from '@/utils/external-url'
import { MyIcon, MyTooltip } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { getMenuI18nKey } from '@/languages/menu'

defineOptions({ name: 'SubMenu' })

const props = withDefaults(defineProps<{
  menuList: Menu.MenuOptions[]
  collapsed?: boolean
}>(), { collapsed: false })

const router = useRouter()
const { t } = useLocale()

function menuTitle(item: Menu.MenuOptions) {
  const key = getMenuI18nKey(item.path)
  return key ? t(key) : item.meta.title
}

function handleClick(item: Menu.MenuOptions) {
  if (item.meta.isLink) {
    openExternalUrl(item.meta.isLink)
    return
  }
  router.push(item.path)
}
</script>

<template>
  <template v-for="item in props.menuList" :key="item.path">
    <!-- 含子菜单 -->
    <el-sub-menu v-if="item.children?.length" :index="item.path">
      <template #title>
        <MyTooltip :content="menuTitle(item)" placement="right" :disabled="!collapsed">
          <span class="menu-icon-wrap"><MyIcon v-if="item.meta.icon" :name="item.meta.icon" decorative /></span>
        </MyTooltip>
        <span>{{ menuTitle(item) }}</span>
      </template>
      <SubMenu :menu-list="item.children" :collapsed="collapsed" />
    </el-sub-menu>

    <!-- 叶子节点 -->
    <el-menu-item v-else :index="item.path" @click="handleClick(item)">
      <MyTooltip :content="menuTitle(item)" placement="right" :disabled="!collapsed">
        <span class="menu-icon-wrap"><MyIcon v-if="item.meta.icon" :name="item.meta.icon" decorative /></span>
      </MyTooltip>
      <template #title>{{ menuTitle(item) }}</template>
    </el-menu-item>
  </template>
</template>

<style scoped lang="scss">
.menu-icon-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: 0 0 24px;
}

// 菜单项选中态：强调色左边条 + 半透明底色 + 微光
:deep(.el-menu-item.is-active) {
  background: var(--accent-subtle);
  color: var(--accent);
  position: relative;
  box-shadow: inset 0 0 20px color-mix(in srgb, var(--accent) 6%, transparent);

  &::before {
    content: '';
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 3px;
    background: var(--accent);
    border-radius: 0 $radius-sm $radius-sm 0;
    box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 50%, transparent);
  }
}

// 菜单项高度统一
:deep(.el-menu-item),
:deep(.el-sub-menu__title) {
  height: 44px;
  line-height: 44px;
  border-radius: $radius-sm;
  margin: 2px $space-2;
  padding-right: $space-3 !important;
}

:deep(.el-menu-item:hover),
:deep(.el-sub-menu__title:hover) {
  background: var(--bg-elevated);
}
</style>

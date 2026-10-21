<script setup lang="ts">
import { MyIcon, type IconName } from '@/components/MyUI'

defineOptions({ name: 'DemoBase' })

const icons: IconName[] = ['Search', 'Star', 'Bell', 'User', 'Setting', 'Delete', 'Edit', 'Refresh', 'View', 'Download', 'Plus', 'Warning']

const tagTypes = ['primary', 'success', 'info', 'warning', 'danger'] as const
</script>

<template>
  <div id="demo-base" class="panel demo-section">
    <h2 class="demo-section-title">基础组件</h2>
    <p class="demo-section-desc">
      Element Plus 组件已通过 element-theme.scss 全量映射到设计令牌（含主色 light-3~9 色阶），直接使用即可与主题一致。
    </p>

    <div class="demo-block">
      <p class="demo-block-title">按钮（主操作唯一：一屏一个 primary；行内操作用 link 型）</p>
      <div class="demo-row">
        <el-button>默认</el-button>
        <el-button type="primary">主要</el-button>
        <el-button type="success">成功</el-button>
        <el-button type="warning">警告</el-button>
        <el-button type="danger">危险</el-button>
        <el-button type="info">信息</el-button>
      </div>
      <div class="demo-row">
        <el-button type="primary" size="large">大号</el-button>
        <el-button type="primary">默认尺寸</el-button>
        <el-button type="primary" size="small">小号（表格内常用）</el-button>
        <el-button type="primary" disabled>禁用</el-button>
        <el-button type="primary" loading>加载中</el-button>
      </div>
      <div class="demo-row">
        <el-button link type="primary">link 编辑</el-button>
        <el-button link type="warning">link 权限</el-button>
        <el-button link type="danger">link 删除</el-button>
        <el-button text type="primary">text 按钮</el-button>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">标签 / 徽标 / 头像</p>
      <div class="demo-row">
        <el-tag v-for="t in tagTypes" :key="t" :type="t" effect="plain" size="small">{{ t }}</el-tag>
        <el-tag effect="dark" size="small">dark</el-tag>
      </div>
      <div class="demo-row">
        <el-badge :value="3" class="demo-item"><el-button size="small">消息</el-button></el-badge>
        <el-badge is-dot class="demo-item"><el-button size="small" circle aria-label="未读消息"><MyIcon name="Bell" decorative /></el-button></el-badge>
        <el-avatar>慕</el-avatar>
        <el-avatar :size="32" style="background: var(--accent); color: var(--accent-fg)">A</el-avatar>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">图标（MyIcon 显式白名单，支持 tree-shaking）</p>
      <div class="demo-row">
        <MyIcon v-for="name in icons" :key="name" :name="name" :size="20" class="demo-icon-item" :label="name" />
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">文字排版（涨跌色 + 等宽数字工具类）</p>
      <div class="demo-row">
        <span class="up">+9.98% 红涨</span>
        <span class="down">-3.21% 绿跌</span>
        <span class="num">600519 / 123.45</span>
        <span class="text-secondary">次要说明文字</span>
        <span class="text-tertiary">辅助/占位文字</span>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.demo-item {
  margin-right: $space-4;
}
.demo-icon-item {
  color: var(--text-secondary);
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  padding: $space-2;
  &:hover {
    color: var(--accent);
    border-color: var(--accent);
  }
}
</style>

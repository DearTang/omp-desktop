<script setup lang="ts">
/**
 * Showcase 页面骨架：标题 + 描述 + 内容区。
 */
defineOptions({ name: 'ShowcasePage' })

interface Props {
  title: string
  desc?: string
}

defineProps<Props>()
</script>

<template>
  <div class="page-container showcase-page">
    <header class="showcase-page__header">
      <h1 class="showcase-page__title">{{ title }}</h1>
      <p v-if="desc" class="showcase-page__desc">{{ desc }}</p>
    </header>
    <slot />
  </div>
</template>

<style scoped lang="scss">
/*
 * 自管滚动：壳层的 .workbench-main 是 overflow:hidden 的 flex 列，
 * 页面自己不做 height:100% + overflow-y:auto 的话内容超出视口就整块不可达
 * （鼠标滚轮没有可滚容器，键盘也翻不下去）。与 settings 的
 * .settings-content-body 同套路，见那里的注释。
 */
.showcase-page {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.showcase-page__header {
  margin-bottom: $space-5;
}
.showcase-page__title {
  font-size: $fs-2xl;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0 0 $space-2;
}
.showcase-page__desc {
  font-size: $fs-sm;
  color: var(--text-secondary);
  margin: 0;
  line-height: 1.6;
}
</style>

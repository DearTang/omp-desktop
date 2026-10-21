<script setup lang="ts">
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import TokensSection from '@/views/demo/sections/TokensSection.vue'
import BaseSection from '@/views/demo/sections/BaseSection.vue'

defineOptions({ name: 'ScFoundations' })
</script>

<template>
  <ShowcasePage
    title="设计令牌与基础"
    desc="双层令牌体系（SCSS $ 常量 + OKLCH 双主题 CSS 变量）与基础组件。切换右上角主题实时对照。"
  >
    <TokensSection />
    <BaseSection />
  </ShowcasePage>
</template>

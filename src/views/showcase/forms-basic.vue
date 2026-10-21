<script setup lang="ts">
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import FormSection from '@/views/demo/sections/FormSection.vue'

defineOptions({ name: 'ScFormsBasic' })
</script>

<template>
  <ShowcasePage title="基础表单" desc="输入/选择/日期/开关等基础表单控件与校验模式。">
    <FormSection />
  </ShowcasePage>
</template>

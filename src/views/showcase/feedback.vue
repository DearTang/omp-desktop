<script setup lang="ts">
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import FeedbackSection from '@/views/demo/sections/FeedbackSection.vue'

defineOptions({ name: 'ScFeedback' })
</script>

<template>
  <ShowcasePage title="反馈与弹层" desc="toast / notify / confirmDialog / MyDialog / MyDrawer，以及警告条、骨架屏与空状态。">
    <FeedbackSection />
  </ShowcasePage>
</template>

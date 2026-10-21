<script setup lang="ts">
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import FeedbackSection from '@/views/demo/sections/FeedbackSection.vue'

defineOptions({ name: 'ScFeedback' })
</script>

<template>
  <ShowcasePage title="反馈与弹层" desc="轻提示/确认框/通知/警告条/弹窗/抽屉/骨架屏/空状态。">
    <FeedbackSection />
  </ShowcasePage>
</template>

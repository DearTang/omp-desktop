<script setup lang="ts">
import { useRouter } from 'vue-router'
import { MyButton, MyResultState } from '@/components/MyUI'
import { HOME_URL } from '@/config'
const router = useRouter()
</script>

<template>
  <div class="error-page">
    <MyResultState type="500" description="抱歉，服务器出现错误">
      <template #actions>
        <MyButton variant="primary" @click="router.push(HOME_URL)">返回首页</MyButton>
      </template>
    </MyResultState>
  </div>
</template>

<style scoped lang="scss">
.error-page {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
}
</style>

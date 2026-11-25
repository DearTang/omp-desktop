<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { ElMessage } from 'element-plus'
import 'element-plus/es/components/message/style/css'
// v1.47.5 起 MyUpload 自绘，UploadFile/UploadFiles 从库导入（EP 的同名类型
// status 必填，库的允许 undefined——混用会让 validate-error 回调逆变失败）
import type { UploadFile, UploadFiles } from '@/components/MyUI'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyButton, MyUpload } from '@/components/MyUI'
import { UploadFilled, UserFilled } from '@element-plus/icons-vue'

defineOptions({ name: 'ScUpload' })

// 手动上传队列（仅前端演示，不上传服务器）
const fileList = ref<UploadFiles>([])
const dragFileList = ref<UploadFiles>([])
const pasteFileList = ref<UploadFiles>([])
const avatarFileList = ref<UploadFiles>([])
const uploading = ref(false)
let uploadTimer: ReturnType<typeof setTimeout> | undefined

const MAX_FILE_SIZE = 5 * 1024 * 1024
const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'application/pdf', 'application/zip', 'application/x-zip-compressed']
const ACCEPT = '.png,.jpg,.jpeg,.pdf,.zip'

const dragUpload = ref<InstanceType<typeof MyUpload>>()
const totalSelected = computed(() => fileList.value.length + dragFileList.value.length + pasteFileList.value.length)

function submitUpload() {
  if (!totalSelected.value) {
    ElMessage.warning('请先选择文件')
    return
  }
  uploading.value = true
  // 模拟上传进度（真实项目换成 api 模块的 FormData 上传）
  if (uploadTimer) clearTimeout(uploadTimer)
  uploadTimer = setTimeout(() => {
    uploading.value = false
    ElMessage.success(`已上传 ${totalSelected.value} 个文件（演示）`)
    fileList.value = []
    dragFileList.value = []
    pasteFileList.value = []
    dragUpload.value?.clear()
  }, 1200)
}

function onValidateError({ file, reason }: { file: UploadFile; reason: 'type' | 'size' }) {
  // 组件已给出 message 提示并从队列移除；这里演示监听口径（埋点/自定义提示可用 silent 模式）
  console.info('[upload] rejected:', file.name, reason)
}

onBeforeUnmount(() => {
  if (uploadTimer) clearTimeout(uploadTimer)
  uploadTimer = undefined
})
</script>

<template>
  <ShowcasePage
    title="上传"
    desc="MyUpload 前端队列：选择/拖拽/粘贴 + 内置类型/大小/数量校验；上传协议（action/鉴权/进度）留在应用层。"
  >
    <div class="panel showcase-section">
      <h2 class="section-title">基础用法</h2>

      <DemoBlock title="点击上传 + 手动提交" desc="类型/大小/数量校验内置，校验失败自动提示并移出队列">
        <MyUpload
          v-model="fileList"
          multiple
          :limit="5"
          :max-size="MAX_FILE_SIZE"
          :allowed-types="ALLOWED_TYPES"
          :accept="ACCEPT"
          @validate-error="onValidateError"
        >
          <MyButton variant="primary">选择文件</MyButton>
          <template #tip>
            <div class="upload-tip">支持 png/jpg/pdf/zip，单文件不超过 5MB，最多 5 个</div>
          </template>
        </MyUpload>
        <div style="margin-top: 16px">
          <MyButton :loading="uploading" @click="submitUpload">开始上传（演示）</MyButton>
        </div>
      </DemoBlock>

      <DemoBlock title="拖拽上传" desc="drag 区域 + 主题令牌化样式">
        <MyUpload
          ref="dragUpload"
          v-model="dragFileList"
          drag
          multiple
          :limit="5"
          :max-size="MAX_FILE_SIZE"
          :allowed-types="ALLOWED_TYPES"
          :accept="ACCEPT"
        >
          <el-icon class="el-icon--upload"><UploadFilled /></el-icon>
          <div class="el-upload__text">将文件拖到此处，或<em>点击上传</em></div>
          <template #tip>
            <div class="upload-tip">拖拽区域样式已由 element-theme.scss 令牌化</div>
          </template>
        </MyUpload>
      </DemoBlock>

      <DemoBlock title="粘贴上传" desc="点击/Tab 聚焦卡片后 Ctrl+V，截图与复制文件直接进入队列（同样走校验）">
        <div class="paste-card">
          <MyUpload
            v-model="pasteFileList"
            paste
            multiple
            :limit="10"
            :max-size="MAX_FILE_SIZE"
            :allowed-types="['image/']"
            accept="image/*"
            @validate-error="onValidateError"
          >
            <MyButton>点击选择或在此粘贴</MyButton>
            <template #tip>
              <div class="upload-tip">粘贴模式给容器加了焦点态，聚焦后 Ctrl+V 即可</div>
            </template>
          </MyUpload>
        </div>
      </DemoBlock>

      <DemoBlock title="头像上传（单文件）" desc="图片裁切与预览交给业务层">
        <MyUpload
          v-model="avatarFileList"
          :limit="1"
          :show-file-list="false"
          accept="image/png,image/jpeg"
          :allowed-types="['image/png', 'image/jpeg']"
        >
          <el-button circle size="large" aria-label="选择头像图片"><el-icon><UserFilled /></el-icon></el-button>
          <template #tip>
            <div class="upload-tip" style="display: inline; margin-left: 12px">点击选择头像图片（超出 limit 自动提示替换）</div>
          </template>
        </MyUpload>
      </DemoBlock>
    </div>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.showcase-section {
  margin-bottom: $space-5;
}
.section-title {
  font-size: $fs-lg;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0 0 $space-4;
}
.upload-tip {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  margin-top: $space-2;
}
.paste-card {
  display: inline-block;
  padding: $space-4;
  border: 1px dashed var(--border-base);
  border-radius: $radius-md;
}
</style>

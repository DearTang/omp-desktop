<script setup lang="ts">
import { ref } from 'vue'
import { ElMessage, ElMessageBox, ElNotification } from 'element-plus'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/es/components/notification/style/css'

defineOptions({ name: 'DemoFeedback' })

const dialogVisible = ref(false)
const drawerVisible = ref(false)

function notify(type: 'success' | 'warning' | 'error' | 'info') {
  ElNotification({ title: '通知', message: `这是一条 ${type} 通知`, type, duration: 3000 })
}

async function confirmBox() {
  try {
    await ElMessageBox.confirm('确定执行该操作吗？', '提示', { type: 'warning' })
    ElMessage.success('已确认')
  } catch {
    // 用户取消
  }
}
</script>

<template>
  <div id="demo-feedback" class="panel demo-section">
    <h2 class="demo-section-title">反馈与弹层</h2>
    <p class="demo-section-desc">
      弹窗/下拉浮层已统一毛玻璃化（element-theme.scss），页面不要自己写 backdrop-filter；错误提示统一取 e.response?.data?.detail。
    </p>

    <div class="demo-block">
      <p class="demo-block-title">轻提示 / 确认框 / 通知</p>
      <div class="demo-row">
        <el-button @click="ElMessage.success('操作成功')">成功 Message</el-button>
        <el-button @click="ElMessage.warning('请注意')">警告 Message</el-button>
        <el-button @click="ElMessage.error('操作失败')">错误 Message</el-button>
        <el-button @click="confirmBox">确认 MessageBox</el-button>
        <el-button @click="notify('success')">成功通知</el-button>
        <el-button @click="notify('warning')">警告通知</el-button>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">警告条 / 进度</p>
      <div class="demo-row" style="flex-direction: column; align-items: stretch; gap: 10px">
        <el-alert title="成功提示的文案" type="success" show-icon :closable="false" />
        <el-alert title="警告提示的文案" type="warning" show-icon :closable="false" />
        <el-alert title="错误提示的文案" type="error" show-icon :closable="false" />
        <el-alert title="信息提示的文案" type="info" show-icon :closable="false" />
      </div>
      <div class="demo-row" style="margin-top: 12px">
        <el-progress :percentage="72" style="width: 260px" />
        <el-progress :percentage="100" status="success" style="width: 160px" />
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">弹窗 / 抽屉 / 骨架屏 / 空状态</p>
      <div class="demo-row">
        <el-button type="primary" @click="dialogVisible = true">打开弹窗</el-button>
        <el-button @click="drawerVisible = true">打开抽屉</el-button>
      </div>
      <div class="demo-row">
        <el-skeleton style="width: 320px" :rows="2" animated />
        <el-empty description="暂无数据" style="padding: 12px; width: 260px" :image-size="60" />
      </div>
    </div>

    <el-dialog v-model="dialogVisible" title="毛玻璃弹窗" width="min(420px, calc(100vw - 24px))">
      <p class="text-secondary">弹窗边框、背景、阴影均来自玻璃 token，暗/亮主题自动适配。</p>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" @click="dialogVisible = false">确定</el-button>
      </template>
    </el-dialog>

    <el-drawer v-model="drawerVisible" title="抽屉" size="min(360px, calc(100vw - 24px))">
      <p class="text-secondary">抽屉同样走统一的浮层毛玻璃视觉。</p>
    </el-drawer>
  </div>
</template>

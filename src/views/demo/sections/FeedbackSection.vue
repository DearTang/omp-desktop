<script setup lang="ts">
import { ref } from 'vue'
import { confirmDialog, MyButton, MyDialog, MyDrawer, notify, toast } from 'myui'

defineOptions({ name: 'DemoFeedback' })

const dialogVisible = ref(false)
const drawerVisible = ref(false)

function showToast(type: 'success' | 'warning' | 'error' | 'info') {
  toast(type === 'success' ? '操作成功' : type === 'warning' ? '请注意' : type === 'error' ? '操作失败' : '提示信息', { type })
}

function showNotify(type: 'success' | 'warning' | 'error' | 'info') {
  notify({ title: '通知', message: `这是一条 ${type} 通知`, type, duration: 3000 })
}

async function confirmAction() {
  const confirmed = await confirmDialog({ message: '确定执行该操作吗？', type: 'warning' })
  if (confirmed) toast('已确认')
}
</script>

<template>
  <div id="demo-feedback" class="panel demo-section">
    <h2 class="demo-section-title">反馈与弹层</h2>
    <p class="demo-section-desc">
      统一使用 MyUI 自绘 toast / notify / confirmDialog / MyDialog / MyDrawer；浮层视觉由 MyUI 令牌提供，页面不要自行添加 backdrop-filter。
    </p>

    <div class="demo-block">
      <p class="demo-block-title">轻提示 / 确认框 / 通知</p>
      <div class="demo-row">
        <el-button @click="showToast('success')">成功 toast</el-button>
        <el-button @click="showToast('warning')">警告 toast</el-button>
        <el-button @click="showToast('error')">错误 toast</el-button>
        <el-button @click="confirmAction">确认 confirmDialog</el-button>
        <el-button @click="showNotify('success')">成功通知</el-button>
        <el-button @click="showNotify('warning')">警告通知</el-button>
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
        <el-button type="primary" @click="dialogVisible = true">打开 MyDialog</el-button>
        <el-button @click="drawerVisible = true">打开 MyDrawer</el-button>
      </div>
      <div class="demo-row">
        <el-skeleton style="width: 320px" :rows="2" animated />
        <el-empty description="暂无数据" style="padding: 12px; width: 260px" :image-size="60" />
      </div>
    </div>

    <MyDialog v-model="dialogVisible" title="MyDialog 弹窗" width="min(420px, calc(100vw - 24px))">
      <p class="text-secondary">弹窗边框、背景与阴影来自 MyUI 令牌，暗/亮主题自动适配。</p>
      <template #footer>
        <MyButton @click="dialogVisible = false">取消</MyButton>
        <MyButton variant="primary" @click="dialogVisible = false">确定</MyButton>
      </template>
    </MyDialog>

    <MyDrawer v-model="drawerVisible" title="MyDrawer 抽屉" size="min(360px, calc(100vw - 24px))">
      <p class="text-secondary">抽屉同样使用 MyUI 自绘浮层与统一视觉。</p>
    </MyDrawer>
  </div>
</template>

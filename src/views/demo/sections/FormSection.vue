<script setup lang="ts">
import { ref, reactive } from 'vue'
import type { FormInstance, FormRules } from 'element-plus'
import { ElMessage } from 'element-plus'
import { Search } from '@element-plus/icons-vue'
import { useDateShortcuts } from '@/composables/useDateShortcuts'
import { lastNDaysRange } from '@/utils/format'

defineOptions({ name: 'DemoForm' })

const dateShortcuts = useDateShortcuts()

const input = ref('')
const textarea = ref('')
const select = ref('')
const dateRange = ref<[string, string]>(lastNDaysRange(7))
const switchVal = ref(true)
const checked = ref(['A'])
const radio = ref('1')
const slider = ref(30)
const rate = ref(4)
const numberVal = ref(10)

const options = [
  { label: '均线放量', value: 'ma_volume' },
  { label: '海龟突破', value: 'turtle' },
  { label: 'CCI 超卖', value: 'cci' },
]

// 表单校验样例
const formRef = ref<FormInstance>()
const form = reactive({ name: '', strategy: '' })
const rules: FormRules = {
  name: [{ required: true, message: '请输入名称', trigger: 'blur' }],
  strategy: [{ required: true, message: '请选择策略', trigger: 'change' }],
}

async function handleValidate() {
  if (!formRef.value) return
  await formRef.value.validate((valid) => {
    if (valid) ElMessage.success('校验通过')
  })
}
</script>

<template>
  <div id="demo-form" class="panel demo-section">
    <h2 class="demo-section-title">表单</h2>
    <p class="demo-section-desc">
      输入类组件默认聚焦态为强调色描边；日期选择器统一配 useDateShortcuts 快捷项；默认日期范围用 lastNDaysRange（本地时区，禁止 toISOString）。
    </p>

    <div class="demo-grid-2">
      <div class="demo-block">
        <p class="demo-block-title">输入 / 选择</p>
        <div class="demo-row">
          <el-input v-model="input" placeholder="请输入内容" clearable style="width: 220px">
            <template #prefix><el-icon><Search /></el-icon></template>
          </el-input>
          <el-input-number v-model="numberVal" :min="1" :max="100" />
        </div>
        <div class="demo-row">
          <el-select v-model="select" placeholder="策略" clearable style="width: 220px">
            <el-option v-for="o in options" :key="o.value" :label="o.label" :value="o.value" />
          </el-select>
        </div>
        <div class="demo-row">
          <el-date-picker
            v-model="dateRange"
            type="daterange"
            value-format="YYYY-MM-DD"
            start-placeholder="开始"
            end-placeholder="结束"
            :shortcuts="dateShortcuts"
            style="width: 260px"
          />
        </div>
        <div class="demo-row">
          <el-input v-model="textarea" type="textarea" :rows="2" placeholder="多行文本" style="width: 100%" />
        </div>
      </div>

      <div class="demo-block">
        <p class="demo-block-title">开关 / 勾选 / 滑块 / 评分</p>
        <div class="demo-row">
          <el-switch v-model="switchVal" />
          <span class="text-tertiary">记住我</span>
        </div>
        <div class="demo-row">
          <el-checkbox-group v-model="checked">
            <el-checkbox value="A">选项 A</el-checkbox>
            <el-checkbox value="B">选项 B</el-checkbox>
            <el-checkbox value="C">选项 C</el-checkbox>
          </el-checkbox-group>
        </div>
        <div class="demo-row">
          <el-radio-group v-model="radio">
            <el-radio value="1">单选一</el-radio>
            <el-radio value="2">单选二</el-radio>
          </el-radio-group>
        </div>
        <div class="demo-row">
          <span class="text-tertiary">滑块</span>
          <el-slider v-model="slider" style="width: 200px" />
        </div>
        <div class="demo-row">
          <span class="text-tertiary">评分</span>
          <el-rate v-model="rate" />
        </div>
      </div>
    </div>

    <div class="demo-block">
      <p class="demo-block-title">带校验的表单（label-width 统一，提交按钮 primary）</p>
      <el-form ref="formRef" :model="form" :rules="rules" label-width="70px" style="max-width: 480px">
        <el-form-item label="名称" prop="name">
          <el-input v-model="form.name" placeholder="必填" />
        </el-form-item>
        <el-form-item label="策略" prop="strategy">
          <el-select v-model="form.strategy" placeholder="必选" style="width: 100%">
            <el-option v-for="o in options" :key="o.value" :label="o.label" :value="o.value" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" @click="handleValidate">提交校验</el-button>
          <el-button @click="formRef?.resetFields()">重置</el-button>
        </el-form-item>
      </el-form>
    </div>
  </div>
</template>

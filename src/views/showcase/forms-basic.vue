<script setup lang="ts">
import { reactive, ref } from 'vue'
import { toast } from 'myui'
import { MyButton, MyCheckbox, MyDateRangeField, MyInput, MyNumberField, MyRadioGroup, MySelect, MySlider, MyTextArea, MyToggle } from 'myui'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'

defineOptions({ name: 'ScFormsBasic' })

const input = ref('')
const textarea = ref('')
const select = ref('')
const dateRange = ref<[string, string] | null>(null)
const numberVal = ref(10)
const switchVal = ref(true)
const checked = ref(['A'])
const radio = ref('1')
const slider = ref(30)
const form = reactive({ name: '', strategy: '' })
const options = [
  { label: '均线放量', value: 'ma_volume' },
  { label: '海龟突破', value: 'turtle' },
  { label: 'CCI 超卖', value: 'cci' },
]

async function handleValidate() {
  if (!form.name.trim()) {
    toast('请输入名称', { type: 'warning' })
    return
  }
  if (!form.strategy) {
    toast('请选择策略', { type: 'warning' })
    return
  }
  toast('校验通过')
}
</script>

<template>
  <ShowcasePage title="基础表单" desc="MyUI 标准字段组合：输入、选择、数字、日期范围、开关、勾选、单选与滑块。">
    <div class="panel demo-section">
      <div class="demo-grid-2">
        <div class="demo-block">
          <p class="demo-block-title">输入 / 选择</p>
          <div class="demo-row">
            <MyInput v-model="input" label="内容" placeholder="请输入内容" style="width: 220px" />
            <MyNumberField v-model="numberVal" label="数量" :min="1" :max="100" />
          </div>
          <div class="demo-row">
            <MySelect v-model="select" label="策略" :options="options" placeholder="请选择策略" style="width: 220px" />
          </div>
          <div class="demo-row">
            <MyDateRangeField v-model="dateRange" label="日期范围" date-format="YYYY-MM-DD" start-placeholder="开始" end-placeholder="结束" style="width: 260px" />
          </div>
          <div class="demo-row">
            <MyTextArea v-model="textarea" label="备注" :rows="2" placeholder="多行文本" style="width: 100%" />
          </div>
        </div>

        <div class="demo-block">
          <p class="demo-block-title">开关 / 勾选 / 单选 / 滑块</p>
          <div class="demo-row">
            <MyToggle v-model="switchVal" active-text="记住我" aria-label="记住我" />
          </div>
          <div class="demo-row">
            <MyCheckbox v-model="checked" :options="[{ label: '选项 A', value: 'A' }, { label: '选项 B', value: 'B' }, { label: '选项 C', value: 'C' }]" />
          </div>
          <div class="demo-row">
            <MyRadioGroup v-model="radio" :options="[{ label: '单选一', value: '1' }, { label: '单选二', value: '2' }]" />
          </div>
          <div class="demo-row">
            <MySlider v-model="slider" aria-label="滑块" style="width: 200px" />
          </div>
        </div>
      </div>

      <div class="demo-block">
        <p class="demo-block-title">必填校验</p>
        <div style="max-width: 480px; display: grid; gap: 16px">
          <MyInput v-model="form.name" label="名称" required placeholder="必填" />
          <MySelect v-model="form.strategy" label="策略" required :options="options" placeholder="必选" />
          <div class="demo-row">
            <MyButton variant="primary" @click="handleValidate">提交校验</MyButton>
            <MyButton @click="form.name = ''; form.strategy = ''">重置</MyButton>
          </div>
        </div>
      </div>
    </div>
  </ShowcasePage>
</template>

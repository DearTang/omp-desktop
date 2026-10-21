<script setup lang="ts">
/**
 * 示例块组件：Preview / Code 双视图 + 复制代码（对应 layui 文档的示例卡片）。
 */
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import 'element-plus/es/components/message/style/css'
import { CopyDocument } from '@element-plus/icons-vue'

defineOptions({ name: 'DemoBlock' })

interface Props {
  /** 示例标题 */
  title?: string
  /** 说明 */
  desc?: string
  /** 源码（模板字符串；缺省时不显示 Code 视图） */
  code?: string
  /** 默认展开源码 */
  showCode?: boolean
}

const props = withDefaults(defineProps<Props>(), { showCode: false })

const view = ref<'preview' | 'code'>(props.showCode ? 'code' : 'preview')
const copied = ref(false)

const hasCode = computed(() => !!props.code?.trim())

async function copyCode() {
  if (!props.code) return
  try {
    await navigator.clipboard.writeText(props.code)
    copied.value = true
    ElMessage.success('代码已复制')
    setTimeout(() => (copied.value = false), 1500)
  } catch {
    ElMessage.error('复制失败，请手动选择复制')
  }
}
</script>

<template>
  <div class="demo-block-card">
    <div class="demo-block-card__head">
      <div class="demo-block-card__meta">
        <h3 v-if="title" class="demo-block-card__title">{{ title }}</h3>
        <p v-if="desc" class="demo-block-card__desc">{{ desc }}</p>
      </div>
      <div v-if="hasCode" class="demo-block-card__tools">
        <el-radio-group v-model="view" size="small">
          <el-radio-button value="preview">Preview</el-radio-button>
          <el-radio-button value="code">&lt;/&gt;</el-radio-button>
        </el-radio-group>
        <el-tooltip :content="copied ? '已复制' : '复制代码'" placement="top">
          <el-button size="small" link @click="copyCode">
            <el-icon><CopyDocument /></el-icon>
          </el-button>
        </el-tooltip>
      </div>
    </div>

    <div v-show="view === 'preview'" class="demo-block-card__preview">
      <slot />
    </div>

    <pre v-if="hasCode && view === 'code'" class="demo-block-card__code num"><code>{{ code }}</code></pre>
  </div>
</template>

<style scoped lang="scss">
.demo-block-card {
  border: 1px solid var(--border-base);
  border-radius: $radius-lg;
  background: var(--bg-surface);
  margin-bottom: $space-4;
  overflow: hidden;

  &__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: $space-3;
    padding: $space-3 $space-4;
    border-bottom: 1px solid var(--border-subtle);
    flex-wrap: wrap;
  }

  &__title {
    font-size: $fs-md;
    font-weight: 600;
    color: var(--text-primary);
    margin: 0 0 2px;
  }

  &__desc {
    font-size: $fs-xs;
    color: var(--text-tertiary);
    margin: 0;
    line-height: 1.6;
  }

  &__tools {
    display: flex;
    align-items: center;
    gap: $space-2;
    flex-shrink: 0;
  }

  &__preview {
    padding: $space-4;
  }

  &__code {
    margin: 0;
    padding: $space-4;
    background: var(--bg-elevated);
    border-top: 1px solid var(--border-subtle);
    font-size: $fs-xs;
    line-height: 1.7;
    color: var(--text-secondary);
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 420px;
    overflow: auto;
  }
}
</style>

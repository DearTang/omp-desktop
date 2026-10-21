<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import 'element-plus/es/components/message/style/css'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyIcon, MyIconButton, iconNames, type IconName } from '@/components/MyUI'

defineOptions({ name: 'ScIcons' })

type IconCategoryId = 'all' | 'common' | 'navigation' | 'action' | 'status' | 'data' | 'ai'

const categoryLabels: Record<IconCategoryId, string> = {
  all: '全部',
  common: '常用',
  navigation: '导航',
  action: '操作',
  status: '状态',
  data: '数据与文件',
  ai: 'AI 与模型',
}

const iconCategories: Record<Exclude<IconCategoryId, 'all'>, readonly IconName[]> = {
  common: ['Search', 'Plus', 'Edit', 'Delete', 'Refresh', 'Setting', 'User', 'Star', 'Bell', 'Warning'],
  navigation: ['ArrowDown', 'ArrowLeft', 'Compass', 'Guide', 'Layout', 'Grid', 'Location'],
  action: ['Check', 'Close', 'CopyDocument', 'Download', 'EditPen', 'Pointer', 'Search', 'UploadFilled', 'View'],
  status: ['Box', 'CircleCloseFilled', 'Loading', 'Lock', 'Unknown', 'Warning', 'WarningFilled'],
  data: ['Collection', 'Document', 'DocumentChecked', 'Files', 'FolderOpened', 'Histogram', 'List', 'Odometer', 'Postcard', 'Tickets', 'TrendCharts'],
  ai: ['Ai', 'Claude', 'Gpt', 'Zhipu', 'Kimi', 'Qwen', 'Doubao', 'MiniMax', 'Grok', 'Pi', 'Terminal', 'Thinking', 'Sparkle', 'Cpu', 'MagicStick'],
}

const query = ref('')
const category = ref<IconCategoryId>('common')
const size = ref(24)
const color = ref('var(--accent)')
const rotate = ref(0)
const spin = ref(false)
const loading = ref(false)
const copiedName = ref('')

const filteredIcons = computed(() => {
  const source = category.value === 'all' ? iconNames : iconCategories[category.value]
  const keyword = query.value.trim().toLowerCase()
  return source.filter((name) => !keyword || name.toLowerCase().includes(keyword))
})

async function copy(text: string, name: string) {
  try {
    await navigator.clipboard.writeText(text)
    copiedName.value = name
    ElMessage.success(`已复制 ${name}`)
    setTimeout(() => {
      if (copiedName.value === name) copiedName.value = ''
    }, 1200)
  } catch {
    ElMessage.error('复制失败，请手动选择')
  }
}

function copyIcon(name: IconName) {
  void copy(name, name)
}

function copyUsage(name: IconName) {
  void copy(`<MyIcon name="${name}" label="${name}" />`, name)
}
</script>

<template>
  <ShowcasePage title="图标体系" desc="显式白名单注册、按名称解析、Unknown 回退与可访问性约定；不依赖全局组件注册。">
    <div class="panel icon-toolbar" aria-label="图标筛选与演示参数">
      <el-input v-model="query" clearable placeholder="搜索图标名称" class="icon-search">
        <template #prefix><MyIcon name="Search" decorative /></template>
      </el-input>
      <el-segmented v-model="category" :options="Object.entries(categoryLabels).map(([value, label]) => ({ value, label }))" />
      <label class="control-field">尺寸 <el-slider v-model="size" :min="12" :max="64" :step="2" /></label>
      <label class="control-field">颜色 <el-color-picker v-model="color" /></label>
      <label class="control-field">旋转 <el-slider v-model="rotate" :min="0" :max="315" :step="45" /></label>
      <el-switch v-model="spin" active-text="spin" />
      <el-switch v-model="loading" active-text="loading" />
    </div>

    <div class="panel showcase-section">
      <div class="section-heading">
        <div>
          <h2 class="section-title">{{ categoryLabels[category] }}图标</h2>
          <p class="section-desc">点击图标复制名称；点击代码按钮复制 MyIcon 用法。当前 {{ filteredIcons.length }} 个。</p>
        </div>
      </div>
      <div v-if="filteredIcons.length" class="icon-grid">
        <article v-for="name in filteredIcons" :key="name" class="icon-card">
          <button class="icon-preview" type="button" :aria-label="`复制图标名称 ${name}`" @click="copyIcon(name)">
            <MyIcon :name="name" :size="size" :color="color" :rotate="rotate" :spin="spin" :loading="loading" decorative />
            <span>{{ name }}</span>
          </button>
          <MyIconButton
            name="CopyDocument"
            :label="`复制 ${name} 的 MyIcon 用法`"
            class="copy-button"
            @click="copyUsage(name)"
          />
        </article>
      </div>
      <div v-else class="empty-result">没有匹配的图标</div>
    </div>

    <DemoBlock title="尺寸、颜色、旋转、动画与加载" desc="参数可组合；loading 会切换为加载图标并提供 aria-busy。">
      <div class="demo-row">
        <MyIcon name="Star" :size="16" label="收藏" />
        <MyIcon name="Star" :size="24" color="var(--accent)" label="收藏" />
        <MyIcon name="ArrowLeft" :size="32" :rotate="90" label="向上" />
        <MyIcon name="Refresh" :size="28" spin label="刷新中" />
        <MyIcon name="Search" :size="28" loading label="正在加载" />
      </div>
    </DemoBlock>

    <DemoBlock title="SVG 默认插槽" desc="自有 SVG 可复用 MyIcon 的尺寸、颜色、旋转和可访问性能力。">
      <MyIcon :size="36" color="var(--accent)" label="自定义菱形">
        <svg viewBox="0 0 24 24" fill="none">
          <path d="M12 2 22 12 12 22 2 12 12 2Z" stroke="currentColor" stroke-width="2" />
          <circle cx="12" cy="12" r="3" fill="currentColor" />
        </svg>
      </MyIcon>
    </DemoBlock>

    <DemoBlock title="ARIA 语义" desc="有意义的独立图标提供 label；按钮名称放在 MyIconButton；纯装饰图标明确 decorative。">
      <div class="demo-row">
        <MyIcon name="Warning" label="警告" color="var(--warning)" />
        <MyIconButton name="Search" label="搜索" />
        <span>收藏 <MyIcon name="Star" decorative /></span>
        <MyIcon name="NoSuchIcon" label="未知图标回退" />
      </div>
    </DemoBlock>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.icon-toolbar {
  display: flex;
  align-items: center;
  gap: $space-4;
  margin-bottom: $space-5;
  flex-wrap: wrap;
}

.icon-search { width: 240px; }

.control-field {
  display: flex;
  min-width: 150px;
  align-items: center;
  gap: $space-2;
  color: var(--text-secondary);
  font-size: $fs-sm;

  :deep(.el-slider) { width: 100px; }
}

.showcase-section { margin-bottom: $space-5; }
.section-title { margin: 0; color: var(--text-primary); font-size: $fs-lg; }
.section-desc { margin: $space-1 0 $space-4; color: var(--text-tertiary); font-size: $fs-xs; }

.icon-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: $space-3;
}

.icon-card {
  position: relative;
  min-width: 0;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-surface);
  transition: border-color $duration-fast $ease-out;

  &:hover { border-color: var(--accent); }
}

.icon-preview {
  display: flex;
  width: 100%;
  min-height: 112px;
  padding: $space-4;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: $space-3;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;

  span {
    width: 100%;
    overflow: hidden;
    font-size: $fs-xs;
    text-align: center;
    text-overflow: ellipsis;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
}

.copy-button {
  position: absolute;
  top: $space-1;
  right: $space-1;
  width: 30px;
  height: 30px;
}

.demo-row { display: flex; align-items: center; gap: $space-5; flex-wrap: wrap; }
.empty-result { padding: $space-8; color: var(--text-tertiary); text-align: center; }

@media (max-width: 767.98px) {
  .icon-toolbar { align-items: stretch; }
  .icon-search { width: 100%; }
  .icon-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>

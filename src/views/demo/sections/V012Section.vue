<script setup lang="ts">
import { ref } from 'vue'
import {
  MyCombobox,
  MyColorField,
  MyDialog,
  MyIconButton,
  MyInlineEdit,
  MyNav,
  MyProgress,
  MyStatusDot,
  MyTabs,
  MyTree,
  promptDialog,
  toast,
  type TabItem,
} from '@/components/MyUI'

defineOptions({ name: 'DemoV012' })

// ── MyTabs badge / trailing ──────────────────────────────
const tab = ref('inbox')
const tabItems: TabItem[] = [
  { name: 'inbox', label: '收件箱', badge: 12 },
  { name: 'done', label: '已完成' },
  { name: 'draft', label: '草稿', badge: 'New' },
]

// ── MyStatusDot size / glow / ariaLabel ──────────────────
const dotGlow = ref(true)

// ── MyCombobox ───────────────────────────────────────────
interface FontItem { value: string; family: string; [key: string]: unknown }
const allFonts: FontItem[] = [
  { value: 'Consolas', family: 'Consolas, monospace' },
  { value: 'Cascadia Mono', family: '"Cascadia Mono", monospace' },
  { value: 'JetBrains Mono', family: '"JetBrains Mono", monospace' },
  { value: 'Microsoft YaHei', family: '"Microsoft YaHei", sans-serif' },
]
const fontValue = ref('')
function fetchFonts(query: string, cb: (items: FontItem[]) => void) {
  const kw = query.toLowerCase()
  cb(allFonts.filter((f) => f.value.toLowerCase().includes(kw)))
}
function pickFont(item: Record<string, unknown>) {
  toast(`字体切换为 ${String(item.value)}`, { type: 'success' })
}

// ── MyColorField alphaHex ────────────────────────────────
const accentColor = ref<string | null>('#3aa9a0cc')

// ── MyProgress thresholdMode（低余量告警） ────────────────
const remain = ref(10)

// ── MyInlineEdit dblclick + allowEmpty ───────────────────
const title = ref('季度容量评审')

// ── MyDialog hideHeader / footerAlign / bodyScroll ───────
const dialogOpen = ref(false)
const dialogError = ref('')

// ── MyNav density ────────────────────────────────────────
const navDensity = ref<'comfortable' | 'compact'>('compact')
const navActive = ref('home')
const navGroups = [
  {
    key: 'g1',
    label: '总览',
    items: [
      { key: 'home', label: '工作台', icon: 'Dashboard' as const },
      {
        key: 'project',
        label: '项目',
        icon: 'Folder' as const,
        badge: 3,
        children: [
          { key: 'project-list', label: '项目列表', icon: 'Document' as const },
          { key: 'project-star', label: '收藏', icon: 'Star' as const },
        ],
      },
    ],
  },
]

// ── MyTree 长按拖拽 + 上下文菜单 ─────────────────────────
const treeData = ref([
  {
    id: 1,
    label: '研发部',
    children: [
      { id: 11, label: '前端组' },
      { id: 12, label: '后端组' },
    ],
  },
  { id: 2, label: '设计部' },
])
const treeLogs = ref<string[]>([])
function logTree(msg: string) {
  treeLogs.value = [`${new Date().toLocaleTimeString()} ${msg}`, ...treeLogs.value].slice(0, 4)
}
function allowTreeDrag() {
  return true
}

// ── promptDialog / 动作 toast ────────────────────────────
async function renameByPrompt() {
  const name = await promptDialog({
    title: '重命名',
    message: '请输入新的分组名称',
    inputValue: '研发部',
    inputValidator: (v: string) => (v.trim() ? true : '名称不能为空'),
  })
  if (name === null) {
    toast('已取消重命名', { type: 'info' })
    return
  }
  logTree(`重命名 → ${name}`)
  toast(`已保存：${name}`, { type: 'success' })
}
function deleteWithUndo() {
  toast('任务「数据清洗」已删除', {
    type: 'warning',
    action: {
      label: '撤销',
      onClick: () => { toast('已恢复任务「数据清洗」', { type: 'success' }) },
    },
  })
}
</script>

<template>
  <div id="demo-v012" class="panel demo-section">
    <h2 class="demo-section-title">v0.12 新能力</h2>
    <p class="demo-section-desc">
      2026-09 新增公共 API：Tabs 标签尾部、StatusDot 尺寸/辉光、IconButton 徽标、Combobox 建议输入、
      ColorField alphaHex、Progress 双向阈值、InlineEdit 双击/空值守卫、Dialog 头部/底栏/内容滚动、Nav 密度、
      Tree 长按拖拽与上下文菜单、promptDialog 与可撤销 toast。
    </p>

    <div class="demo-grid-2">
      <div class="demo-block">
        <p class="demo-block-title">MyTabs · badge 与 #trailing</p>
        <MyTabs v-model="tab" :items="tabItems">
          <template #trailing="{ item }">
            <span v-if="item.badge" class="demo-v012-trail">{{ item.badge }}</span>
          </template>
          <template #tab-inbox>收件箱内容区（tab-&lt;name&gt; 插槽）。</template>
          <template #tab-done>已完成内容区。</template>
          <template #tab-draft>草稿内容区。</template>
        </MyTabs>
      </div>

      <div class="demo-block">
        <p class="demo-block-title">MyStatusDot · size / glow（基于 tone 色）</p>
        <div class="demo-row">
          <MyStatusDot tone="success" label="运行中" :size="12" :glow="dotGlow" />
          <MyStatusDot tone="warning" label="低水位" :size="8" glow />
          <MyStatusDot tone="danger" label="故障" :size="16" glow pulse />
          <MyStatusDot tone="accent" :size="10" :glow="dotGlow" aria-label="进行中" />
          <label class="demo-v012-check"><input v-model="dotGlow" type="checkbox" /> 开启辉光</label>
        </div>
        <p class="demo-block-title" style="margin-top: 12px">MyIconButton · #badge（保持原生 button）</p>
        <div class="demo-row">
          <MyIconButton label="通知" name="Bell" @click="toast('通知中心', { type: 'info' })">
            <template #badge><span class="demo-v012-dot">5</span></template>
          </MyIconButton>
          <MyIconButton label="设置" name="Setting" />
        </div>
      </div>
    </div>

    <div class="demo-grid-2">
      <div class="demo-block">
        <p class="demo-block-title">MyCombobox · 建议输入（静态过滤 + 富选项）</p>
        <MyCombobox
          v-model="fontValue"
          label="终端字体"
          placeholder="输入筛选字体"
          :fetch-suggestions="fetchFonts"
          :debounce="120"
          @select="pickFont"
        >
          <template #default="{ item }">
            <span class="demo-v012-font" :style="{ fontFamily: String(item.family) }">{{ item.value }}</span>
          </template>
        </MyCombobox>
      </div>

      <div class="demo-block">
        <p class="demo-block-title">MyColorField · alphaHex 输出 #RRGGBBAA</p>
        <div class="demo-row">
          <MyColorField v-model="accentColor" label="强调色" alpha-hex :presets="['#3aa9a0', '#4c84e8', '#8b72f2']" />
          <code class="demo-v012-code">{{ accentColor ?? 'null' }}</code>
        </div>
      </div>
    </div>

    <div class="demo-grid-2">
      <div class="demo-block">
        <p class="demo-block-title">MyProgress · thresholdMode=lte（余量越低越告警）</p>
        <div class="demo-v012-stack">
          <MyProgress :percentage="80" :color-value="remain" :warn-at="20" :danger-at="10" threshold-mode="lte" />
          <div class="demo-row">
            <input v-model.number="remain" type="range" min="0" max="60" aria-label="剩余额度" />
            <code class="demo-v012-code">余量 {{ remain }}%</code>
          </div>
        </div>
      </div>

      <div class="demo-block">
        <p class="demo-block-title">MyInlineEdit · 双击编辑 + 空值守卫</p>
        <div class="demo-row">
          <MyInlineEdit v-model="title" edit-on="dblclick" :allow-empty="false" placeholder="双击编辑标题" />
        </div>
        <p class="demo-v012-hint">双击进入编辑；清空后回车不会提交，保持编辑态。</p>
      </div>
    </div>

    <div class="demo-grid-2">
      <div class="demo-block">
        <p class="demo-block-title">MyDialog · hideHeader / footerAlign / bodyScroll</p>
        <div class="demo-row">
          <el-button @click="dialogOpen = true">打开无头滚动弹窗</el-button>
          <el-button @click="dialogError = dialogError ? '' : '名称已被占用，请更换。'">切换 error 横幅</el-button>
        </div>
      </div>

      <div class="demo-block">
        <p class="demo-block-title">promptDialog / 可撤销 toast</p>
        <div class="demo-row">
          <el-button @click="renameByPrompt">重命名（输入弹窗）</el-button>
          <el-button @click="deleteWithUndo">删除（撤销 toast）</el-button>
        </div>
        <p class="demo-v012-hint">动作 toast 默认不自动消失；确认返回输入值，取消返回 null。</p>
      </div>
    </div>

    <div class="demo-grid-2">
      <div class="demo-block">
        <p class="demo-block-title">MyNav · density=compact（含折叠弹层）</p>
        <div class="demo-row">
          <el-radio-group v-model="navDensity" size="small">
            <el-radio-button value="comfortable">comfortable</el-radio-button>
            <el-radio-button value="compact">compact</el-radio-button>
          </el-radio-group>
        </div>
        <div class="demo-v012-nav">
          <MyNav
            v-model:active-key="navActive"
            :groups="navGroups"
            :density="navDensity"
            aria-label="演示导航"
          />
        </div>
      </div>

      <div class="demo-block">
        <p class="demo-block-title">MyTree · 长按拖拽 / 上下文菜单 / emit-only</p>
        <p class="demo-v012-hint">
          长按节点 450ms 进入拖拽（Pointer Events）；右键节点打开菜单；拖放只发 drop 事件，由演示页换树。
        </p>
        <MyTree
          v-model:data="treeData"
          draggable
          drag-activation="long-press"
          drop-behavior="emit-only"
          :allow-drag="allowTreeDrag"
          @drop="logTree(`drop → ${$event.dropType} ${String(($event.dropData as { label?: string }).label ?? '')}`)"
          @node-contextmenu="logTree('node-contextmenu')"
        >
          <template #context-menu="{ close }">
            <button class="demo-v012-ctx" @click="close()">菜单项（close）</button>
          </template>
        </MyTree>
        <div class="demo-v012-logs">
          <code v-for="line in treeLogs" :key="line">{{ line }}</code>
        </div>
      </div>
    </div>

    <MyDialog
      v-model="dialogOpen"
      title="滚动内容弹窗"
      hide-header
      footer-align="center"
      body-scroll
      :body-max-height="220"
      :error="dialogError"
      confirm-text="知道了"
      @confirm="dialogOpen = false"
      @cancel="dialogOpen = false"
    >
      <div class="demo-v012-scroll">
        <p v-for="i in 12" :key="i">滚动内容行 {{ i }} —— 内容区自身滚动，与页面滚动解耦。</p>
      </div>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.demo-v012-trail {
  margin-left: 2px;
  padding: 0 5px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
  font-size: 10px;
  line-height: 14px;
}
.demo-v012-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 7px;
  background: var(--danger);
  color: #fff;
  font-size: 10px;
  line-height: 1;
}
.demo-v012-check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-secondary);
  font-size: 12px;
}
.demo-v012-font {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.demo-v012-code {
  font-family: var(--font-mono);
  color: var(--accent);
  background: var(--accent-subtle);
  border-radius: 4px;
  padding: 1px 6px;
  font-size: 12px;
}
.demo-v012-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.demo-v012-hint {
  margin: 6px 0 10px;
  color: var(--text-tertiary);
  font-size: 12px;
}
.demo-v012-nav {
  margin-top: 8px;
  width: 240px;
  border: 1px solid var(--border-base);
  border-radius: 8px;
  background: var(--bg-base);
  padding: 6px 0;
}
.demo-v012-ctx {
  display: block;
  width: 100%;
  margin: 0;
  padding: 6px 12px;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
  &:hover {
    background: var(--accent-subtle);
    color: var(--accent);
  }
}
.demo-v012-logs {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 10px;
  code {
    font-size: 11px;
    color: var(--text-tertiary);
  }
}
.demo-v012-scroll {
  display: flex;
  flex-direction: column;
  gap: 8px;
  p {
    margin: 0;
    color: var(--text-secondary);
    font-size: 13px;
  }
}
</style>

<script setup lang="ts">
/**
 * 会话首页：列出桌面上正在跑的会话。
 *
 * 语义与 ZCode 移动端首页一致——只列**桌面端当前窗口已打开**的会话，
 * 不做「在手机上新建会话」：那需要一套与桌面端等价的启动参数（模型、思考、
 * 模式、护栏），半吊子的实现比不给更危险。
 *
 * 分组/排序全在 `utils/group.ts`（纯函数），这里只持有折叠状态与渲染。
 * 折叠状态存 sessionStorage：手机上切到会话再返回，不该把刚展开的组又收起。
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { remote } from '../store'
import { groupTabs, groupTabsByTag, relativeTime, UNTAGGED_TAG, type Organize, type SortBy } from '../utils/group'

const { t } = useI18n()

const props = withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })
const emit = defineEmits<{ open: [id: string] }>()

const PREF_KEY = 'omp-remote-home-pref'

interface Pref {
  organize: Organize
  sortBy: SortBy
  /** 收起的组键；缺省全部展开 */
  collapsed: string[]
}

function loadPref(): Pref {
  try {
    const raw = JSON.parse(sessionStorage.getItem(PREF_KEY) ?? 'null') as Partial<Pref> | null
    return {
      organize:
        raw?.organize === 'timeline' ? 'timeline' : raw?.organize === 'tag' ? 'tag' : 'workspace',
      sortBy: raw?.sortBy === 'created' ? 'created' : 'updated',
      collapsed: Array.isArray(raw?.collapsed) ? raw.collapsed.filter((key) => typeof key === 'string') : [],
    }
  } catch {
    return { organize: 'workspace', sortBy: 'updated', collapsed: [] }
  }
}

const pref = ref<Pref>(loadPref())
watch(pref, (value) => {
  try {
    sessionStorage.setItem(PREF_KEY, JSON.stringify(value))
  } catch {
    /* 隐私模式存不了：本次会话内行为不变，只是不记忆 */
  }
})

// sessions 是响应式 Map，会话状态一变这里自动重算
const tabs = computed(() => remote.tabs.value)

const runningCount = computed(() => tabs.value.filter((tab) => tab.status === 'running').length)

/** 分组结果。timeline 模式下只有一个无标题组；tag 视图走两级分组。 */
const groups = computed(() =>
  pref.value.organize === 'tag' ? [] : groupTabs(tabs.value, pref.value.organize, pref.value.sortBy),
)

/** 按标签两级分组：标签 → 项目 → 会话（纯逻辑见 utils/group）。 */
const tagGroups = computed(() =>
  pref.value.organize === 'tag' ? groupTabsByTag(tabs.value, pref.value.sortBy) : [],
)

/** 每分钟重算一次「更新于」：不重算的话页面挂一夜还显示「刚刚」。 */
const now = ref(Date.now())
const clock = window.setInterval(() => {
  now.value = Date.now()
}, 60_000)
onUnmounted(() => window.clearInterval(clock))

const allCollapsed = computed(
  () => groups.value.length > 0 && groups.value.every((group) => pref.value.collapsed.includes(group.key)),
)

function toggleGroup(key: string): void {
  const collapsed = new Set(pref.value.collapsed)
  if (collapsed.has(key)) collapsed.delete(key)
  else collapsed.add(key)
  pref.value = { ...pref.value, collapsed: [...collapsed] }
}

function toggleAll(): void {
  pref.value = { ...pref.value, collapsed: allCollapsed.value ? [] : groups.value.map((group) => group.key) }
}

/** 是否正展示「选择项目」下拉 */
const creating = ref(false)

/**
 * 可选项目 = 列表里出现过的 cwd（桌面端 index 帧带来的会话都带 cwd）。
 * 桌面端会按自己登记的项目校验，手机这层只是筛选入口。
 */
const workspaces = computed(() => [...new Set(tabs.value.map((tab) => tab.cwd).filter(Boolean))])

function pickWorkspace(event: Event): void {
  const cwd = (event.target as HTMLSelectElement).value
  if (!cwd) return
  creating.value = false
  remote.createSessionOnDesktop(cwd)
}

/* ---------- 项目标签：展示与编辑（编辑经 tag_update 上行帧落回桌面 store） ---------- */

/** 标签编辑面板：目标项目 cwd（空 = 关闭）与草稿 */
const editingTags = ref('')
const editDraft = ref<string[]>([])
const newTag = ref('')

/** 手机端可用标签：当前索引里出现过的标签并集（手机不持有桌面全量项目库） */
const availableTags = computed(() => {
  const all = new Set<string>()
  for (const tab of tabs.value) {
    for (const tag of tab.tags) all.add(tag)
  }
  return [...all].sort((a, b) => a.localeCompare(b))
})

/** 某项目当前标签：同项目会话共享桌面下发的 tags，取任一条即可 */
function tagsOfCwd(cwd: string): string[] {
  return tabs.value.find((tab) => tab.cwd === cwd)?.tags ?? []
}

function startEditTags(cwd: string): void {
  if (!cwd) return
  editingTags.value = cwd
  editDraft.value = [...tagsOfCwd(cwd)]
  newTag.value = ''
}

function toggleDraft(tag: string): void {
  editDraft.value = editDraft.value.includes(tag)
    ? editDraft.value.filter((item) => item !== tag)
    : [...editDraft.value, tag]
}

function addNewTag(): void {
  const name = newTag.value.trim()
  if (!name || editDraft.value.includes(name)) return
  editDraft.value = [...editDraft.value, name]
  newTag.value = ''
}

function saveTags(): void {
  const cwd = editingTags.value
  if (cwd) remote.updateProjectTagsOnDesktop(cwd, editDraft.value)
  editingTags.value = ''
}

/**
 * 打开会话。
 *
 * `runtime` 为空 = 桌面端上没有这个会话的进程（历史会话、或上次退出后
 * 只留了快照）：先让桌面端 resume，再进会话页。直接进的话手机上所有命令
 * 都会等到超时——Rust 侧会把指向未运行会话的上行帧直接拒掉。
 *
 * 已在跑的直接进——它的 stdin 就在那儿。
 */
function openTab(tab: { id: string; runtime?: string }): void {
  if (!tab.runtime) remote.openSessionOnDesktop(tab.id)
  emit('open', tab.id)
}

const STATUS_TEXT = computed<Record<string, string>>(() => ({
  idle: t('mobile.home.status.idle'),
  running: t('mobile.home.status.running'),
  completed: t('mobile.home.status.completed'),
  error: t('mobile.home.status.error'),
  stopped: t('mobile.home.status.stopped'),
}))
</script>

<template>
  <div class="home" :class="{ compact: props.compact }">
    <!-- 宽屏左栏已经由外层给了标题位，这里不再重复 -->
    <header v-if="!props.compact" class="home-head">
      <h1 class="home-title">{{ t('mobile.app.placeholderTitle') }}</h1>
      <p class="home-sub">
        {{ t('mobile.home.summary', { workspaces: workspaces.length, sessions: tabs.length }) }}<span
          v-if="runningCount"
          > · {{ t('mobile.home.runningCount', { n: runningCount }) }}</span
        ><span v-if="remote.link.access === 'view'"> · {{ t('mobile.home.readOnly') }}</span>
      </p>
      <p class="home-note">{{ t('mobile.home.note') }}</p>
    </header>

    <div class="toolbar">
      <!-- 可控制链接才给「新建对话」：只读链接点了会被 relay 拒（read_only） -->
      <div v-if="workspaces.length" class="toolbar-actions">
        <button
          type="button"
          class="tool-button"
          :disabled="!remote.canWrite()"
          :title="remote.canWrite() ? '' : t('mobile.home.readOnlyCannotCreate')"
          @click="creating = true"
        >
          ＋ {{ t('mobile.home.newChat') }}
        </button>
        <select
          v-if="creating"
          class="tool-select"
          :aria-label="t('mobile.home.selectProject')"
          @change="pickWorkspace($event)"
        >
          <option value="">{{ t('mobile.home.selectProjectHint') }}</option>
          <option v-for="cwd in workspaces" :key="cwd" :value="cwd">{{ cwd }}</option>
        </select>
      </div>
      <p v-if="props.compact" class="home-sub compact-sub">
        {{ t('mobile.home.sessionCount', { n: tabs.length }) }}<span v-if="runningCount">
          · {{ t('mobile.home.runningCount', { n: runningCount }) }}</span
        >
      </p>
      <div class="toolbar-actions">
        <select
          class="tool-select"
          :value="pref.organize"
          :aria-label="t('mobile.home.organizeBy')"
          @change="pref = { ...pref, organize: ($event.target as HTMLSelectElement).value as Organize }"
        >
          <option value="workspace">{{ t('mobile.home.byWorkspace') }}</option>
          <option value="timeline">{{ t('mobile.home.byTimeline') }}</option>
          <option value="tag">{{ t('mobile.home.byTag') }}</option>
        </select>
        <select
          class="tool-select"
          :value="pref.sortBy"
          :aria-label="t('mobile.home.sortBy')"
          @change="pref = { ...pref, sortBy: ($event.target as HTMLSelectElement).value as SortBy }"
        >
          <option value="updated">{{ t('mobile.home.sortUpdated') }}</option>
          <option value="created">{{ t('mobile.home.sortCreated') }}</option>
        </select>
        <button
          v-if="pref.organize === 'workspace' && groups.length"
          type="button"
          class="tool-button"
          @click="toggleAll"
        >
          {{ allCollapsed ? t('mobile.home.expandAll') : t('mobile.home.collapseAll') }}
        </button>
      </div>
    </div>

    <!-- 标签编辑面板：已选（点删）/ 可用（点加）/ 新建；保存发 tag_update，桌面 2 秒内推回 -->
    <div v-if="editingTags" class="tag-editor">
      <p class="tag-editor-title">{{ t('mobile.home.editTags') }}<span class="tag-editor-path">{{ editingTags }}</span></p>
      <div v-if="editDraft.length" class="tag-editor-row">
        <button v-for="tag in editDraft" :key="tag" type="button" class="tag-chip is-on" @click="toggleDraft(tag)">
          {{ tag }} ×
        </button>
      </div>
      <div v-if="availableTags.some((tag) => !editDraft.includes(tag))" class="tag-editor-row">
        <button
          v-for="tag in availableTags.filter((item) => !editDraft.includes(item))"
          :key="tag"
          type="button"
          class="tag-chip"
          @click="toggleDraft(tag)"
        >
          + {{ tag }}
        </button>
      </div>
      <form class="tag-editor-form" @submit.prevent="addNewTag">
        <input
          v-model="newTag"
          class="tag-editor-input"
          maxlength="20"
          :placeholder="t('mobile.home.newTagPlaceholder')"
        />
        <button type="submit" class="tool-button">{{ t('mobile.home.tagAdd') }}</button>
      </form>
      <div class="tag-editor-actions">
        <button type="button" class="tool-button" @click="editingTags = ''">
          {{ t('common.cancel') }}
        </button>
        <button type="button" class="tool-button is-primary" @click="saveTags">
          {{ t('common.save') }}
        </button>
      </div>
    </div>

    <!-- 按标签：标签 → 项目 → 会话（与桌面端「按标签」视图对应，手机端不做拖拽排序） -->
    <div v-if="tabs.length && pref.organize === 'tag'" class="group-list">
      <section v-for="tagGroup in tagGroups" :key="tagGroup.key" class="group">
        <button
          type="button"
          class="group-head"
          :aria-expanded="!pref.collapsed.includes(tagGroup.key)"
          @click="toggleGroup(tagGroup.key)"
        >
          <span class="group-arrow" :class="{ collapsed: pref.collapsed.includes(tagGroup.key) }">▾</span>
          <span class="group-label">{{ tagGroup.key === UNTAGGED_TAG ? t('mobile.home.untagged') : tagGroup.label }}</span>
          <span class="group-count">{{ tagGroup.projects.length }}</span>
        </button>
        <div v-if="!pref.collapsed.includes(tagGroup.key)" class="tag-projects">
          <div v-for="project in tagGroup.projects" :key="project.key" class="tag-project">
            <div class="tag-project-head">
              <span class="tag-project-label">{{ project.label }}</span>
              <span class="group-count">{{ project.tabs.length }}</span>
              <button
                type="button"
                class="group-tag-edit"
                :aria-label="t('mobile.home.editTags')"
                @click="startEditTags(project.tabs[0]?.cwd ?? '')"
              >
                ✎
              </button>
            </div>
            <ul class="tab-list">
              <li v-for="tab in project.tabs" :key="tab.id">
                <button
                  type="button"
                  class="tab-card"
                  :class="{ active: tab.id === remote.activeTab.value }"
                  @click="openTab(tab)"
                >
                  <span class="tab-row">
                    <span class="tab-name">{{ tab.title }}</span>
                    <span class="tab-badge" :class="tab.status">{{ STATUS_TEXT[tab.status] ?? tab.status }}</span>
                  </span>
                  <span class="tab-meta">
                    <span v-if="tab.updatedAt">{{ t('mobile.home.updatedAt', { at: relativeTime(tab.updatedAt, now) }) }}</span>
                    <span v-if="tab.unread" class="tab-unread">{{ t('mobile.home.unread') }}</span>
                  </span>
                </button>
              </li>
            </ul>
          </div>
        </div>
      </section>
    </div>

    <div v-if="tabs.length" class="group-list">
      <section v-for="group in groups" :key="group.key || 'timeline'" class="group">
        <button
          v-if="group.key && pref.organize === 'workspace'"
          type="button"
          class="group-head"
          :aria-expanded="!pref.collapsed.includes(group.key)"
          @click="toggleGroup(group.key)"
        >
          <span
            class="group-arrow"
            :class="{ collapsed: pref.organize === 'workspace' && pref.collapsed.includes(group.key) }"
            >▾</span
          >
          <span class="group-label">{{ group.label }}</span>
          <span class="group-count">{{ group.tabs.length }}</span>
        </button>

        <!-- 项目标签行：桌面端下发的标签 + 编辑入口（tag_update 上行帧写回桌面） -->
        <div
          v-if="group.key && pref.organize === 'workspace' && !pref.collapsed.includes(group.key)"
          class="group-tags"
        >
          <span v-for="tag in group.tabs[0]?.tags ?? []" :key="tag" class="group-tag">{{ tag }}</span>
          <button
            type="button"
            class="group-tag-edit"
            :aria-label="t('mobile.home.editTags')"
            @click="startEditTags(group.tabs[0]?.cwd ?? '')"
          >
            ✎
          </button>
        </div>

        <ul v-if="pref.organize !== 'workspace' || !pref.collapsed.includes(group.key)" class="tab-list">
          <li v-for="tab in group.tabs" :key="tab.id">
            <button
              type="button"
              class="tab-card"
              :class="{ active: tab.id === remote.activeTab.value }"
              @click="openTab(tab)"
            >
              <span class="tab-row">
                <span class="tab-name">{{ tab.title }}</span>
                <span class="tab-badge" :class="tab.status">{{ STATUS_TEXT[tab.status] ?? tab.status }}</span>
              </span>
              <span v-if="!group.key" class="tab-path">{{ tab.cwd }}</span>
              <span class="tab-meta">
                <span v-if="tab.updatedAt">{{ t('mobile.home.updatedAt', { at: relativeTime(tab.updatedAt, now) }) }}</span>
                <span v-if="tab.unread" class="tab-unread">{{ t('mobile.home.unread') }}</span>
              </span>
            </button>
          </li>
        </ul>
      </section>
    </div>

    <p v-else-if="remote.link.state === 'ready'" class="empty">
      {{ t('mobile.home.emptyDetail') }}<br />{{ t('mobile.home.emptyHint') }}
    </p>
    <p v-else class="empty">{{ t('mobile.home.loading') }}</p>
  </div>
</template>

<style scoped lang="scss">
.home {
  flex: 1;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: $space-3;
}

/* 宽屏左栏：顶部给外层留出标题位，卡片紧凑一点 */
.home.compact {
  padding: $space-2;
}

.compact-sub {
  margin: 0;
}

.home.compact .tab-card {
  padding: $space-2 $space-3;
}

/* 当前会话高亮：宽屏下会话不会「消失」，需要一眼看出选中的是哪个 */
.tab-card.active {
  border-color: var(--accent);
  background: var(--accent-subtle);
}

.home-head {
  padding: $space-2 $space-1 $space-3;
}

.home-title {
  margin: 0 0 $space-1;
  font-size: $fs-2xl;
  font-weight: 600;
}

.home-sub {
  margin: 0;
  color: var(--text-tertiary);
  font-size: $fs-sm;
}

.home-note {
  margin: $space-2 0 0;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.7;
}

/* 工具条：手机上寸土寸金，控件压到一行，横向可滚避免换行顶掉内容 */
.toolbar {
  margin-bottom: $space-3;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
  overflow-x: auto;
  padding-bottom: $space-1;
}

.tool-select,
.tool-button {
  flex: none;
  min-height: 32px;
  padding: 0 $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;
}

.tool-button:active {
  background: var(--bg-elevated);
}

/* 编辑面板的主按钮：强调色边框把它与「取消」区分开 */
.tool-button.is-primary {
  border-color: var(--accent);
  color: var(--accent);
}

.group {
  margin-bottom: $space-3;
}

.group-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-1 $space-1 $space-2;
  border: 0;
  background: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: $fs-sm;
  text-align: left;
  cursor: pointer;
}

.group-arrow {
  display: inline-block;
  transition: transform 0.15s ease;
  transform-origin: center;

  &.collapsed {
    transform: rotate(-90deg);
  }
}

.group-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-count {
  flex: none;
  padding: 0 $space-2;
  border-radius: $radius-full;
  background: var(--bg-overlay);
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

/* 项目标签行（workspace 分组头下）：小 chip + 编辑铅笔 */
.group-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: $space-1;
  padding: 0 $space-1 $space-1;
}

.group-tag {
  max-width: 96px;
  padding: 0 $space-2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border-radius: $radius-full;
  background: var(--bg-overlay);
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 18px;
}

.group-tag-edit {
  flex: none;
  min-width: 24px;
  min-height: 20px;
  padding: 0 $space-1;
  border: 0;
  border-radius: $radius-sm;
  background: none;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  cursor: pointer;
}

.group-tag-edit:active {
  background: var(--bg-elevated);
}

/* 按标签视图：项目子头（第二层） */
.tag-projects {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.tag-project-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1;
}

.tag-project-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: $fs-sm;
  font-weight: 600;
}

/* 标签编辑面板：内联块（首页顶部），保存即发上行帧 */
.tag-editor {
  margin: $space-1 0 $space-3;
  padding: $space-3;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.tag-editor-title {
  margin: 0 0 $space-2;
  color: var(--text-primary);
  font-size: $fs-sm;
  font-weight: 600;
}

.tag-editor-path {
  margin-left: $space-2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  font-weight: 400;
}

.tag-editor-row {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1;
  margin-bottom: $space-2;
}

.tag-chip {
  min-height: 26px;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-full;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font: inherit;
  font-size: $fs-sm;
  cursor: pointer;
}

.tag-chip.is-on {
  border-color: var(--accent);
  color: var(--accent);
}

.tag-editor-form {
  display: flex;
  gap: $space-2;
  margin-bottom: $space-2;
}

.tag-editor-input {
  flex: 1;
  min-width: 0;
  min-height: 32px;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  color: var(--text-primary);
  font: inherit;
}

.tag-editor-actions {
  display: flex;
  justify-content: flex-end;
  gap: $space-2;
}

.tab-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.tab-card {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  width: 100%;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--bg-surface);
  color: inherit;
  font: inherit;
  text-align: left;
  /* 触控目标：iOS 指南要求 44px，卡片远高于此 */
  cursor: pointer;

  &:active {
    background: var(--bg-elevated);
  }
}

.tab-row {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.tab-name {
  flex: 1;
  min-width: 0;
  font-size: $fs-md;
  font-weight: 500;
  /* 长标题在窄屏上必须截断，否则一行撑破布局 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tab-badge {
  flex: none;
  padding: 1px $space-2;
  border-radius: $radius-full;
  font-size: $fs-xs;
  background: var(--bg-overlay);
  color: var(--text-tertiary);

  &.running {
    background: color-mix(in oklab, var(--success) 20%, var(--bg-surface));
    color: var(--success);
  }

  &.error {
    background: color-mix(in oklab, var(--danger) 20%, var(--bg-surface));
    color: var(--danger);
  }
}

.tab-path {
  color: var(--text-tertiary);
  font-size: $fs-xs;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tab-meta {
  display: flex;
  align-items: center;
  gap: $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.tab-unread {
  padding: 0 $space-2;
  border-radius: $radius-full;
  background: var(--accent-subtle);
  color: var(--accent);
  font-size: $fs-xs;
}

.empty {
  margin: $space-10 $space-3;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  line-height: 1.7;
  text-align: center;
}
</style>

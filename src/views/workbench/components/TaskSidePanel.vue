<script setup lang="ts">
/**
 * 右侧详情窗口：对话窗口在左，右侧停一个可切换面板的窗口（子agent / 终端 /
 * 项目文件 / Git）。面板**按需打开**——顶栏只列已打开的，每个标签自带关闭，
 * 「+」菜单打开其余面板；全部关掉时宿主不渲染本组件，对话窗口恢复全宽。
 * 宽度由宿主决定（workbench/index.vue 的 grid 列宽 + 可拖拽分隔条），
 * 本组件不自带宽度——见下方 .side-window 的注释。
 *
 * 与任务面板（TaskHudPanel）的分工：任务面板是**概览**（右上角浮层，计数 + 清单），
 * 这里只放**详情**——概览条上点哪枚芯片就打开（或切到）哪个面板看内容。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyAlert, MyDropdown, MyIcon, confirmDialog } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import BrowserPreviewPanel from './BrowserPreviewPanel.vue'
import AgentDetailPanel from './AgentDetailPanel.vue'
import TerminalRunPanel from './TerminalRunPanel.vue'
import FileTreePanel from './FileTreePanel.vue'
import GitPanel from './GitPanel.vue'
import FileViewPane from './FileViewPane.vue'
import SessionChangesPanel from './SessionChangesPanel.vue'
import RemoteGitPanel from './RemoteGitPanel.vue'
import { closeSidePanel, openSidePanel, useSessionUi, type SidePanelKey } from './session-ui-state'
import { AGENT_STATE_LABEL_KEYS, subagentStateOf, type AgentRun, type TerminalRun } from './task-hud'
import { agentRunStateSemantics, statusCssStyle } from '@/services/omp/status-semantics'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { SubagentView } from '@/services/omp/transcript'
import type { RemoteFileScope } from '@/services/omp/remote-dev'

const props = defineProps<{
  tabId?: string
  /** 任务面板那轮的智能体与终端条目（面板选中的对象要从这里找回来） */
  agents: AgentRun[]
  runs: TerminalRun[]
  /** detached 后台子智能体快照：脱离父回合独立跑的工具调用型清单里没有它们 */
  detached: SubagentView[]
  /** 归属会话：子智能体详情要靠它拉子会话转录 */
  session?: OmpSession | null
  /**
   * 当前会话的工作区：项目文件 tab 的文件树根、Git tab 的仓库定位。
   * 有默认值而非必填：会话态之外的挂载（测试 / 预览）没有工作区，
   * 此时 tab 显示「没有工作区」提示而不是树。
   */
  workspace?: string
  remoteScope?: RemoteFileScope
  /** 胶囊与副窗口共用的会话变更统计。 */
  changes?: import('@/views/workbench/composables/use-session-changes').SessionChangesView
  /** Git tab 打开时要定位的文件（工具卡路径按钮写入，GitPanel 消费后自持） */
  gitPreselectPath?: string
  /** 仅项目级 tab（项目文件 / Git）：无会话宿主（欢迎态）用，子智能体与终端不渲染 */
  projectOnly?: boolean
}>()
const emit = defineEmits<{ 'open-subagents': [] }>()

const { t } = useLocale()
const sessionUi = useSessionUi(() => props.tabId)

/** 选中项由会话状态持有，切会话后不串；两个 id 的详情在本组件内自行解析 */
const focusedAgent = computed(() => props.agents.find((agent) => agent.id === sessionUi.value.focusedAgentId))
const focusedRun = computed(() => props.runs.find((run) => run.id === sessionUi.value.focusedRunId))

/** 正在运行 / 已结束两组（ZCode 右栏的分组形态） */
const runningAgents = computed(() => props.agents.filter((agent) => agent.state === 'running'))
const finishedAgents = computed(() => props.agents.filter((agent) => agent.state !== 'running'))

const runningRuns = computed(() => props.runs.filter((run) => run.state === 'running'))
const finishedRuns = computed(() => props.runs.filter((run) => run.state !== 'running'))

/**
 * 已结束行的图标与文字走**全局语义表**，不在模板里二分 success/failed。
 *
 * 六态里除了成功，还有 cancelled（被取消）、interrupted（回合结束时仍在跑，
 * 由 idle 降级而来）、unknown——它们此前全被渲染成「失败 + 红叉」，把「你自己
 * 取消的」和「跑挂了」说成同一件事。TaskHudPanel / AgentDetailPanel 早就用
 * 同一张表，这里跟上是最后一处。颜色不是唯一线索：文字标签一并给出。
 */
function stateSemantics(state: AgentRun['state'] | TerminalRun['state']) {
  return agentRunStateSemantics(state)
}
function stateLabel(state: AgentRun['state'] | TerminalRun['state']): string {
  return t(AGENT_STATE_LABEL_KEYS[state])
}

/** detached 快照只有 running / 终态两档，终态再按 omp 自己的 status 细分 */
function detachedSemantics(item: SubagentView) {
  return agentRunStateSemantics(item.status === 'running' ? 'running' : subagentStateOf(item.status))
}
/** 运行中统一用旋转图标，终态取语义表图标 */
function detachedIcon(item: SubagentView): string {
  return item.status === 'running' ? 'Loading' : detachedSemantics(item).icon
}

/**
 * detached 后台子智能体也进「子智能体」清单，且**不套 idle 守卫**：
 * 它们脱离父回合独立跑，回合结束了仍在干活（刻意无界）。
 *
 * 两道筛：
 * - `item.detached !== false`：宿主传的是**会话级全量快照**，里面既有后台派发的、
 *   也有前台派发的。前台那只的工具调用可能落在更早的轮次（`hudTools` 是当前轮的
 *   切片），不在 `seen` 里就会被误当成后台任务塞进「后台任务」分组。快照自带的
 *   detached 标记才是权威。
 * - 按 `agent.subagentId` 去重（快照 id），不是工具调用 id：两者不同域
 *   （工具侧是 `call_xxx` 或 `call_xxx#0`，快照侧是子智能体自己的 id），
 *   拿工具 id 去比永远不中，同一只会在「运行中」与「后台任务」两组里各出现一次。
 *
 * `seen` 只建一次：两条筛选规则、tab 角标都依赖它。原先每个 computed 各建一份，
 * 三处同义代码改一处漏两处，分组与角标就会各说各话。
 */
const seenSnapshotIds = computed(
  () => new Set(props.agents.map((agent) => agent.subagentId).filter(Boolean)),
)
/** 没被工具条目覆盖、且确实是后台派发的快照 */
const unseenDetached = computed(() =>
  props.detached.filter((item) => item.detached !== false && !seenSnapshotIds.value.has(item.id)),
)
const detachedRunning = computed(() => unseenDetached.value.filter((item) => item.status === 'running'))
const detachedFinished = computed(() => unseenDetached.value.filter((item) => item.status !== 'running'))
/** tab 角标：工具调用型 + 未被工具条目覆盖的后台快照（去重口径同分组） */
const agentCount = computed(
  () => props.agents.length + detachedRunning.value.length + detachedFinished.value.length,
)

/** 面板元数据：顶栏标签与「+」菜单共用（文案走 i18n，图标走 MyIcon 注册表） */
const ALL_TABS: Array<{ key: SidePanelKey; labelKey: string; icon: string }> = [
  { key: 'agents', labelKey: 'omp.sideTabAgents', icon: 'Robot' },
  { key: 'terminal', labelKey: 'omp.sideTabTerminal', icon: 'Terminal' },
  { key: 'files', labelKey: 'omp.sideTabFiles', icon: 'FileTree' },
  { key: 'changes', labelKey: 'omp.sideTabChanges', icon: 'EditPen' },
  { key: 'git', labelKey: 'omp.sideTabGit', icon: 'Share' },
  { key: 'preview', labelKey: 'omp.sideTabPreview', icon: 'Globe' },
]

/**
 * 无会话（欢迎态 / 新建任务）只有项目级 tab：项目文件与 Git 本就是按工作区
 * 打开的，不该被「先开会话」挡住；子智能体 / 终端属于某个会话进程，没有就无从展示。
 */
const allowedTabs = computed(() =>
  ALL_TABS.filter((tab) => {
    if (tab.key === 'preview' && props.remoteScope) return false
    if (tab.key === 'changes') return !!props.changes
    return props.projectOnly ? tab.key === 'files' || tab.key === 'git' || tab.key === 'preview' : true
  }),
)

/**
 * 顶栏只列**已打开**的面板（顺序固定为面板定义顺序：标签位置不随打开先后跳动，
 * 与 sideTabs 的插入顺序一致）。未打开的不出现——用户要的是「自己点开什么才看什么」。
 */
const tabs = computed(() => allowedTabs.value.filter((tab) => sessionUi.value.sideTabs.includes(tab.key)))

/** 「+」菜单：还没打开的候选面板 */
const addMenuItems = computed<MyDropdownItem[]>(() =>
  allowedTabs.value
    .filter((tab) => !sessionUi.value.sideTabs.includes(tab.key))
    .map((tab) => ({ command: tab.key, label: t(tab.labelKey), name: tab.icon })),
)

function tabCount(key: SidePanelKey): number {
  if (key === 'agents') return agentCount.value
  // 只有终端 tab 显示调用条数：新增 tab（如项目文件）若落进默认分支，
  // 角标会把终端条数挂到无关 tab 上
  if (key === 'terminal') return props.runs.length
  return 0
}

/**
 * 切到某个面板（含「+」菜单打开新面板）。
 * 离开项目文件且存在未保存的 md 草稿时先确认——文件面板用 v-if 渲染，
 * 切走即卸载，草稿不会自己回来。
 */
async function switchTo(tab: SidePanelKey): Promise<boolean> {
  if (sessionUi.value.sideTab === tab) return true
  if (['files', 'changes'].includes(sessionUi.value.sideTab) && sessionUi.value.fileDraftDirty) {
    const confirmed = await confirmDialog({
      title: t('omp.fileViewUnsavedTitle'),
      message: t('omp.fileViewUnsavedMessage'),
      confirmButtonText: t('omp.fileViewDiscard'),
      cancelButtonText: t('common.cancel'),
      type: 'warning',
    })
    if (!confirmed) return false
    sessionUi.value.fileDraftDirty = false
  }
  openSidePanel(sessionUi.value, tab)
  return true
}

function selectTab(tab: SidePanelKey): void {
  void switchTo(tab)
}

function onAddCommand(item: MyDropdownItem): void {
  if (typeof item.command === 'string') void switchTo(item.command as SidePanelKey)
}

/** 关掉单个面板：它要是当前激活的，先把草稿确认掉；返回 false 表示用户取消 */
async function confirmClosePanel(tab: SidePanelKey): Promise<boolean> {
  // 文件面板与本会话预览都确认，不论它是不是当前激活：关闭会卸载，草稿不会自己回来。
  if (!['files', 'changes'].includes(tab) || !sessionUi.value.fileDraftDirty) return true
  const confirmed = await confirmDialog({
    title: t('omp.fileViewUnsavedTitle'),
    message: t('omp.fileViewUnsavedMessage'),
    confirmButtonText: t('omp.fileViewDiscard'),
    cancelButtonText: t('common.cancel'),
    type: 'warning',
  })
  if (!confirmed) return false
  sessionUi.value.fileDraftDirty = false
  return true
}

function closePanel(tab: SidePanelKey): void {
  void confirmClosePanel(tab).then((confirmed) => {
    if (confirmed) closeSidePanel(sessionUi.value, tab)
  })
}

/** 关闭整个副窗口：面板列表一起清空（草稿确认口径同上） */
function closeWindow(): void {
  // 草稿可能在任何 files/changes 面板里：按已开面板传参，别让「当前激活的是 git」绕过确认。
  void confirmClosePanel(sessionUi.value.sideTabs.includes('changes') ? 'changes' : 'files').then((confirmed) => {
    if (!confirmed) return
    sessionUi.value.sideTabs = []
    sessionUi.value.sideTab = ''
  })
}

/** 关闭文件预览（预览组件自己的返回 / 关闭按钮）：草稿确认已在组件内做过 */
function closeFilePreview(): void {
  sessionUi.value.focusedFilePath = ''
  sessionUi.value.focusedFileRoot = ''
  sessionUi.value.focusedFileLine = 0
  sessionUi.value.focusedFileEndLine = 0
  sessionUi.value.fileDraftDirty = false
}

/** 从文件树打开文件：树没有行号概念，清掉上一次正文双击留下的定位行 */
function openFileFromTree(path: string): void {
  sessionUi.value.focusedFileRoot = ''
  sessionUi.value.focusedFilePath = path
  sessionUi.value.focusedFileLine = 0
  sessionUi.value.focusedFileEndLine = 0
}

/**
 * 选中条目：两个 id 互斥——两侧详情共用这一个窗口，
 * 同时选中会出现两份详情叠在同一 pane 里。
 */
function focusAgent(id: string): void {
  sessionUi.value.focusedAgentId = id
  sessionUi.value.focusedRunId = ''
}

function focusRun(id: string): void {
  sessionUi.value.focusedRunId = id
  sessionUi.value.focusedAgentId = ''
}
</script>

<template>
  <aside class="side-window" :aria-label="t('omp.sideWindowTitle')">
    <!-- tab 条：只列**已打开**的面板，每个标签自带 × 可单独关闭；
         右侧「+」选一个还没打开的面板加进来，最右的 × 收起整个副窗口。
         窄窗（320px 下限）下 4 枚标签放不下：tab 区自己横向滚，
         「+」与整窗关闭留在外面常驻。 -->
    <nav class="side-tabs">
      <div class="side-tabs-scroll" role="tablist" :aria-label="t('omp.sideWindowTitle')">
        <div
          v-for="tab in tabs"
          :key="tab.key"
          class="side-tab"
          :class="{ 'is-active': sessionUi.sideTab === tab.key }"
          role="tab"
          tabindex="0"
          :aria-selected="sessionUi.sideTab === tab.key"
          @click="selectTab(tab.key)"
          @keydown.enter.prevent="selectTab(tab.key)"
          @keydown.space.prevent="selectTab(tab.key)"
        >
          <MyIcon :name="tab.icon" />
          <span class="side-tab-label">{{ t(tab.labelKey) }}</span>
          <span v-if="tabCount(tab.key) > 0" class="side-tab-n">{{ tabCount(tab.key) }}</span>
          <button
            type="button"
            class="side-tab-close"
            :title="t('omp.sideWindowClosePanel', { name: t(tab.labelKey) })"
            :aria-label="t('omp.sideWindowClosePanel', { name: t(tab.labelKey) })"
            @click.stop="closePanel(tab.key)"
          >
            <MyIcon name="Close" />
          </button>
        </div>
      </div>
      <MyDropdown v-if="addMenuItems.length" :items="addMenuItems" placement="bottom-end" @command="onAddCommand">
        <button type="button" class="side-tab-btn" :title="t('omp.sideWindowAddTab')" :aria-label="t('omp.sideWindowAddTab')">
          <MyIcon name="Plus" />
        </button>
      </MyDropdown>
      <button type="button" class="side-tab-btn" :title="t('omp.sideWindowClose')" :aria-label="t('omp.sideWindowClose')" @click="closeWindow">
        <MyIcon name="Close" />
      </button>
    </nav>

    <div class="side-body">
      <!-- 子智能体：分组清单（正在运行 / 已结束），点条目换下方详情 -->
      <div v-if="!props.projectOnly && sessionUi.sideTab === 'agents'" class="side-pane" role="tabpanel">
        <template v-if="!focusedAgent">
          <section v-if="runningAgents.length > 0" class="side-group">
            <h3 class="side-group-title">
              {{ t('omp.sideGroupRunning') }}
              <span class="side-group-n">{{ runningAgents.length }}</span>
            </h3>
            <ul class="side-list">
              <li v-for="agent in runningAgents" :key="agent.id">
                <button type="button" class="side-item" @click="focusAgent(agent.id)">
                  <MyIcon name="Loading" class="side-item-icon is-busy is-spin" />
                  <span class="side-item-title">{{ agent.label }}</span>
                  <span class="side-item-tag">{{ t('omp.agentStateRunning') }}</span>
                </button>
              </li>
            </ul>
          </section>
          <!-- detached 后台子智能体：不在工具调用清单里（它们脱离父回合独立跑），
               单独一组，点开走后台控制台看完整转录 -->
          <section v-if="detachedRunning.length > 0 || detachedFinished.length > 0" class="side-group">
            <h3 class="side-group-title">
              {{ t('omp.sideGroupDetached') }}
              <span class="side-group-n">{{ detachedRunning.length + detachedFinished.length }}</span>
            </h3>
            <ul class="side-list">
              <li v-for="item in [...detachedRunning, ...detachedFinished]" :key="item.id">
                <button type="button" class="side-item" @click="emit('open-subagents')">
                  <MyIcon :name="detachedIcon(item)" class="side-item-icon" :class="{ 'is-busy is-spin': item.status === 'running' }" :style="statusCssStyle(detachedSemantics(item))" />
                  <span class="side-item-title">{{ item.description || item.task || item.agent }}</span>
                </button>
              </li>
            </ul>
          </section>
          <section v-if="finishedAgents.length > 0" class="side-group">
            <h3 class="side-group-title">
              {{ t('omp.sideGroupFinished') }}
              <span class="side-group-n">{{ finishedAgents.length }}</span>
            </h3>
            <ul class="side-list">
              <li v-for="agent in finishedAgents" :key="agent.id">
                <button type="button" class="side-item" @click="focusAgent(agent.id)">
                  <MyIcon :name="stateSemantics(agent.state).icon" class="side-item-icon" :style="statusCssStyle(stateSemantics(agent.state))" />
                  <span class="side-item-title">{{ agent.label }}</span>
                  <span class="side-item-tag" :style="statusCssStyle(stateSemantics(agent.state))">{{ stateLabel(agent.state) }}</span>
                </button>
              </li>
            </ul>
          </section>
          <p v-if="agentCount === 0" class="side-empty">{{ t('omp.sideAgentsEmpty') }}</p>
        </template>
        <AgentDetailPanel
          v-else
          :agent="focusedAgent"
          :session="props.session ?? null"
          @close="sessionUi.focusedAgentId = ''"
        />
      </div>

      <!-- 终端：同构分组，点条目看输出 -->
      <div v-else-if="!props.projectOnly && sessionUi.sideTab === 'terminal'" class="side-pane" role="tabpanel">
        <template v-if="!focusedRun">
          <section v-if="runningRuns.length > 0" class="side-group">
            <h3 class="side-group-title">
              {{ t('omp.sideGroupRunning') }}
              <span class="side-group-n">{{ runningRuns.length }}</span>
            </h3>
            <ul class="side-list">
              <li v-for="run in runningRuns" :key="run.id">
                <button type="button" class="side-item" @click="focusRun(run.id)">
                  <MyIcon name="Loading" class="side-item-icon is-busy is-spin" />
                  <span class="side-item-title side-item-cmd">{{ run.command }}</span>
                </button>
              </li>
            </ul>
          </section>
          <section v-if="finishedRuns.length > 0" class="side-group">
            <h3 class="side-group-title">
              {{ t('omp.sideGroupFinished') }}
              <span class="side-group-n">{{ finishedRuns.length }}</span>
            </h3>
            <ul class="side-list">
              <li v-for="run in finishedRuns" :key="run.id">
                <button type="button" class="side-item" @click="focusRun(run.id)">
                  <MyIcon :name="stateSemantics(run.state).icon" class="side-item-icon" :style="statusCssStyle(stateSemantics(run.state))" />
                  <span class="side-item-title side-item-cmd">{{ run.command }}</span>
                  <span class="side-item-tag" :style="statusCssStyle(stateSemantics(run.state))">{{ stateLabel(run.state) }}</span>
                </button>
              </li>
            </ul>
          </section>
          <p v-if="props.runs.length === 0" class="side-empty">{{ t('omp.sideTerminalEmpty') }}</p>
        </template>
        <TerminalRunPanel v-else :run="focusedRun" @close="sessionUi.focusedRunId = ''" />
      </div>

      <!-- 项目文件：**树与预览二选一**，同一块 tab 位置轮换。
           2026-11-20 前是并置（树铺满 + 右侧 68% 浮层），副窗只有 320-520px，
           各分一半后树点不动、代码要横向滚，且 myui 的 max-height 420px 让树
           下方一片空白。现在双击文件时预览整块接管 tab，左上角「返回」回到树。 -->
      <div v-else-if="sessionUi.sideTab === 'files'" class="side-pane side-files" role="tabpanel">
        <FileTreePanel
          v-if="props.workspace && !sessionUi.focusedFilePath"
          class="side-files-tree"
          :cwd="props.workspace"
          :remote-scope="props.remoteScope"
          @open-file="openFileFromTree"
        />
        <FileViewPane
          v-else-if="props.workspace"
          class="side-files-view"
          :cwd="sessionUi.focusedFileRoot || props.workspace"
          :remote-scope="props.remoteScope"
          :path="sessionUi.focusedFilePath"
          :target-line="sessionUi.focusedFileLine"
          :target-end-line="sessionUi.focusedFileEndLine"
          @dirty-change="sessionUi.fileDraftDirty = $event"
          @close="closeFilePreview"
        />
        <p v-else class="side-empty">{{ t('omp.fileTreeNeedWorkspace') }}</p>
      </div>

      <!-- 本会话变更：工具执行记录驱动，不依赖 Git；预览仍复用同一文件面板。 -->
      <div v-else-if="sessionUi.sideTab === 'changes'" class="side-pane" role="tabpanel">
        <SessionChangesPanel
          v-if="props.changes"
          :session="props.session ?? null"
          :workspace="props.workspace"
          :remote-scope="props.remoteScope"
          :changes="props.changes"
          :preselect="sessionUi.changePreselect"
          :request="sessionUi.changeRequest"
          @dirty-change="sessionUi.fileDraftDirty = $event"
          @consume-preselect="sessionUi.changePreselect = null"
        />
      </div>

      <!-- Git：管理态（变更 / 分支 / 历史）。独立于上面的 v-if 链：
           外面这层 KeepAlive 必须常驻，切走 tab 只失活不卸载——提交信息
           草稿与已展开的 diff 才能留住；GitPanel 自己按激活态启停轮询。 -->
        <div v-if="sessionUi.sideTab === 'git' && props.remoteScope" class="side-pane">
          <RemoteGitPanel :scope="props.remoteScope" :preselect-path="props.gitPreselectPath" />
        </div>
        <KeepAlive>
          <GitPanel
            v-if="sessionUi.sideTab === 'git' && !props.remoteScope"
            class="side-pane"
            :workspace="props.workspace ?? ''"
            :preselect-path="props.gitPreselectPath"
          />
        </KeepAlive>
        <BrowserPreviewPanel
          v-if="sessionUi.sideTab === 'preview' && !props.remoteScope"
          class="side-pane"
          :url="sessionUi.previewUrl"
          :screenshot-path="sessionUi.previewScreenshot"
          @update:url="sessionUi.previewUrl = $event"
        />
    </div>
  </aside>
</template>

<style scoped lang="scss">
/*
 * 右侧详情窗口：**独立一个框**，不是主消息流的附庸。
 *
 * 与 ZCode 的做法一致——右侧是自成一体的小面板：自己的玻璃底、边框、圆角、
 * 标题条（tab + 计数 + 关闭），与主消息流之间只隔一条分隔条。
 * 视觉上「两块面板并排」，而不是「一个大框被切成两半」。
 *
 * 背景刻意走界面族（--surface-translucent / --glass-bg）而不是弹窗族
 * （--glass-bg-popup）：它是常驻界面，该跟主框、侧栏一起受「界面实心度」
 * 滑杆控制；此前用 popup 族会跟着弹窗实心度走，两边调滑杆时各变各的。
 *
 * **毛玻璃底**（用户 2026-12-17 要求）：副窗口外壳在 `--surface-translucent`
 * 上叠一层 `backdrop-filter`，内容区 `--glass-bg` 半透明——不再用 `--bg-surface`
 * 实底把整个副窗口压成黑块。透明窗口材质（clear / acrylic）下 reset.scss 会
 * 全局禁用 backdrop-filter（透明 WebView2 上会出方形模糊块），毛玻璃自动退化为
 * 半透明玻璃底，这是预期降级。
 *
 * 宽度完全交给宿主（workbench/index.vue 的 grid 列宽 + 分隔条拖拽）决定。
 * 此前这里写死 `width: 40%` + `max-width: 520px`：窄窗口下上限先命中，
 * 比例从未真正生效，副窗口被硬顶在 520px —— 看上去「跟主窗口差不多宽」。
 * 现在本组件不再自带任何宽度，只保留一个下限（再窄内容就没法看了）。
 */
.side-window {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-height: 0;
  /* 下限 320px：再窄 tab 标题与终端输出都没法看（tab 区已允许横向滚动） */
  min-width: 320px;
  padding: $space-2;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  background: var(--surface-translucent);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), var(--shadow-sm);
  font-size: $fs-xs;
  transition: background $duration-base $ease-out, border-color $duration-base $ease-out;
}

.side-tabs {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex-shrink: 0;
  /* 标题条与内容之间一条分隔线，面板的「框」感才立得住
     （对齐 ZCode 右侧面板：标题条常驻带下边框） */
  padding-bottom: $space-2;
  border-bottom: 1px solid var(--border-subtle);
}

/* tab 区：窄窗下横向滚动，关闭按钮固定在右侧（不随 tab 一起被挤出可视区） */
.side-tabs-scroll {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;

  &::-webkit-scrollbar {
    display: none;
  }
}

.side-tab {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
  white-space: nowrap;
  padding: 2px 4px 2px $space-2;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font: inherit;
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }

  &.is-active {
    background: var(--accent-subtle);
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.side-tab-label {
  max-width: 96px;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 单标签关闭：常驻但低对比，hover 才提亮；14px 命中区靠父级内边距补足 */
.side-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-disabled);
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.side-tab-n {
  font-family: $font-mono;
  font-size: 10px;
  font-weight: 600;
}

.side-tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-disabled);
  cursor: pointer;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.side-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  /* 内容承载框：与外壳同族玻璃底（半透明），圆角与面板内缘对齐，裁掉子面板的方角。
     不再用 --bg-surface 实底：那是副窗口整块看着发黑的直接原因。 */
  border: 1px solid var(--glass-border);
  background: var(--glass-bg);
  border-radius: $radius-md;
  overflow: hidden;
}

/* 项目文件 tab：树与预览二选一，都铺满这块 tab。
   2026-11-20 前这里还兼作浮层的定位上下文（position: relative）与
   容器查询上下文（container-type: inline-size，给预览的 @container
   断点用）——预览改成整块接管后两者都不再需要。 */
.side-files {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
}

.side-files-tree {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  /* 高度链的收口点：flex 项拿到父级的有限高度，但内容更高时
     overflow:visible 会把整棵树原样溢出（clientHeight 停在内容高度，
     树体自己的 overflow-y:auto 永远不触发）。裁进有限盒子，滚动才
     交给内层 .el-tree.my-tree__body。
     这里同时必须是 flex column：block 容器里子元素按内容自然长高，
     父级裁掉的部分只是看不见，子盒仍是 1651px，高度链在中间断掉。 */
  overflow: hidden;
}

.side-files-view {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}

.side-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}

.side-group {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  min-height: 0;
  overflow-y: auto;
}

.side-group-title {
  display: flex;
  align-items: center;
  gap: 3px;
  margin: 0;
  padding: $space-1 $space-1 0;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-tertiary);
}

.side-group-n {
  font-family: $font-mono;
  font-weight: 400;
}

.side-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.side-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: $space-1;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.side-item-icon {
  display: inline-flex;
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-tertiary);
}

.side-item-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 命令默认等宽：终端条目本质是命令行，与智能体名的呈现语言不同 */
.side-item-cmd {
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-secondary);
}

.side-item-tag {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-disabled);
}

.side-empty {
  margin: 0;
  padding: $space-3 $space-2;
  text-align: center;
  color: var(--text-disabled);
}
</style>
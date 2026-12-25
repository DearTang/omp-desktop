/**
 * 会话窗口的显示状态存储：面板开合、任务面板折叠等，按 tabId 隔离。
 *
 * 工作台是单组件实例 + 切换 activeSession 的架构，组件内的 ref 天然跨会话共享——
 * 会话 A 展开任务面板/详情副窗口，切到会话 B 会原样带过去（显示状态串会话）。
 * 与 composerSnapshots（composer-extras.ts）同一套路：模块级 Map、键 = tabId、
 * 超限按最久未访问淘汰、closeTask 时 discard。
 *
 * 键用 tabId 不用 taskId：taskId 会中途迁移（new-<ts> → omp 文件 id），
 * 与草稿快照同一理由。显示状态刻意不落盘：进程回收后重开，默认收起才是合理起点。
 */
import { computed, reactive, type ComputedRef } from 'vue'
import type { PlanAnnotationDraft } from '@/services/omp/plan-annotations'

/**
 * 详情副窗口的面板键：子agent / 终端 / 项目 / Git。
 * 空串 = 没有激活面板（整个副窗口是否显示由 `sideTabs` 决定）。
 *
 * 面板是**按需打开**的：顶栏只列已打开的（`sideTabs`），每个标签自带关闭；
 * 空串只表示「当前没选中哪个」，不等于副窗口收起。
 *
 * 「侧问」不在此列：它是往会话发消息的**写操作**，已改为居中对话框
 * （见 workbench/index.vue），不放进只读的副窗口。
 */
export type SideTab = '' | 'agents' | 'terminal' | 'files' | 'changes' | 'git' | 'preview'
export type SidePanelKey = Exclude<SideTab, ''>
export interface SessionUiState {
  /** 侧问对话框开关 */
  btwOpen: boolean
  /** 子智能体控制台开关 */
  subagentsOpen: boolean
  /** 会话记忆面板开关 */
  memoriesOpen: boolean
  /** 历史问题面板开关 */
  historyOpen: boolean
  /** 上下文容量浮层开关 */
  contextPanelOpen: boolean
  /** 能力面板（技能 / MCP / 扩展状态）浮层开关 */
  capabilityPanelOpen: boolean
  /** 任务面板整体收起 */
  hudCollapsed: boolean
  /** 任务面板区块开合：进程 / 终端 / 智能体 */
  hudProcOpen: boolean
  hudTerminalOpen: boolean
  hudAgentsOpen: boolean
  /** 任务面板「我的终端」区块开合（用户手动开的 PTY tab） */
  hudMyTerminalOpen: boolean
  /** 详情副窗口展开的子智能体详情 */
  focusedAgentId: string
  /** 消息流进度卡展开的工作流智能体 id（空串 = 无） */
  focusedWorkflowAgentId: string
  /** 每次点击递增：重复点击同一智能体也要重新展开/滚动 */
  focusedWorkflowAgentTick: number
  /** 详情副窗口已打开的面板（顶栏按这个顺序出标签；空 = 副窗口收起） */
  sideTabs: SidePanelKey[]
  /** 详情副窗口当前激活的面板；空串 = 没选中（副窗口仍可能开着） */
  sideTab: SideTab
  /** 私网预览地址；来自最近一次 omp browser 工具结果，也可手动填写。 */
  previewUrl: string
  /** 最近一次 omp browser 截图的绝对路径（仅本地会话）。 */
  previewScreenshot: string
  /** 详情副窗口展开的终端条目（TerminalRun.id） */
  focusedRunId: string
  /**
   * 项目文件 tab 正在预览的文件（相对当前预览根的路径）。
   * 空串 = 只看树，不预览文件。按会话隔离：切会话后预览的是新工作区的文件。
   *
   * 只记「打开预览」这一个动作：单击节点是选中（高亮 + 行内定位），
   * 不进这里；选中态在树内部自持，切会话或换工作区即丢，无跨会话残留。
   */
  focusedFilePath: string
  /**
   * 预览文件的根：空串 = 会话工作区；非空 = 文件所在的附加目录。
   *
   * Rust 的 `read_project_file` 只收「根内相对路径」，附加目录（omp `--add-dir`）
   * 里的文件只能以它自己为根去读——`focusedFilePath` 因此不能总是相对会话工作区。
   */
  focusedFileRoot: string
  /**
   * 文件预览要定位的起始行（1 基）；0 = 不带行号。
   * 正文里双击 `path:12` 时由 markdown 的 `data-open-line` 带进来。
   */
  focusedFileLine: number
  /** 文件预览要定位的结束行（1 基）；0 或小于起始行时按单行处理 */
  focusedFileEndLine: number
  /** 胶囊/tips 指定的会话变更文件与请求代数；每次点击都触发一次定位。 */
  changePreselect: { root: string; path: string; request: number } | null
  changeRequest: number
  /**
   * 项目文件预览里有未保存的 md 草稿。
   *
   * 预览组件在编辑态变化时上报：切文件、回文件树这两条**父级发起**的路径切换
   * 要先确认再丢弃（组件自己的关闭入口已经确认过）。放这里是因为发起方是
   * workbench，它拿不到 FileViewPane 的内部状态。
   */
  fileDraftDirty: boolean
  /** 子智能体控制台的选中项 */
  selectedSubagentId: string
  /**
   * 消息流的「全部展开 / 全部折叠」下压值；null = 各块自己的状态说了算。
   * 存 null 而非 false：默认不该有任何强制，点过按钮才进入两态。
   */
  forceExpanded: boolean | null
  /**
   * 会话信息栏（消息流顶部状态条）的展开态；null = 跟随设置里的默认值
   * （`settings.sessionInfoBarExpanded`，设置 → 外观）。
   *
   * 存 null 而非 true：默认不该有任何强制，点过顶栏名称框才进入两态
   * （与 forceExpanded 同一思路）。不落盘：重启后回到设置里的默认值。
   */
  infoBarExpanded: boolean | null
  /**
   * 会话详情面板开关（改名 / 导出 / 分享 / 关闭会话那一浮层）。
   * 打开入口在顶栏名称框的双击上——入口在 workbench/index.vue、面板本体在
   * TranscriptPane，所以开关放这里而不是任一侧的 ref。
   */
  infoOpen: boolean
  /** 「只看对话」净屏：工具卡整段不渲染，只留思考与正文（对齐 omp Ctrl+O） */
  proseOnly: boolean
  /**
   * 计划批注草稿：计划消息 id → 逐块批注 + 全局意见。
   *
   * 放在这里而不是组件内 ref：工作台是单实例 + 切 activeSession，组件内 ref 会
   * 跨会话串稿；这里顺带白拿 closeTask → discardSessionUi 的回收（与草稿、队列同点）。
   * 不落盘：批注是「这一版计划还没确认」的临时态，重启后计划本身也在消息流里等着。
   */
  planNotes: Record<string, PlanAnnotationDraft>
}

const MAX_SESSION_UI = 20

function defaults(): SessionUiState {
  return {
    btwOpen: false,
    subagentsOpen: false,
    memoriesOpen: false,
    historyOpen: false,
    contextPanelOpen: false,
    capabilityPanelOpen: false,
    hudCollapsed: false,
    // 进程是这轮的主要叙事默认展开；终端条目最吵默认收起（与 TaskHudPanel 原默认一致）
    hudProcOpen: true,
    hudTerminalOpen: false,
    hudAgentsOpen: true,
    // 「我的终端」默认收起：它只回答「我自己开了几个终端」，展开才有动作入口
    hudMyTerminalOpen: false,
    focusedAgentId: '',
    focusedWorkflowAgentId: '',
    focusedWorkflowAgentTick: 0,
    sideTabs: [],
    sideTab: '',
    previewUrl: '',
    previewScreenshot: '',
    focusedRunId: '',
    focusedFilePath: '',
    focusedFileRoot: '',
    focusedFileLine: 0,
    focusedFileEndLine: 0,
    changePreselect: null,
    changeRequest: 0,
    fileDraftDirty: false,
    selectedSubagentId: '',
    forceExpanded: null,
    infoBarExpanded: null,
    infoOpen: false,
    proseOnly: false,
    planNotes: {},
  }
}

const store = new Map<string, SessionUiState>()

/**
 * 标签条的规范顺序：标签位置固定，不随打开先后跳动（用户按固定位置找面板）。
 * 关闭后的「右邻/左邻」也按这个顺序算，与顶栏看到的顺序一致。
 */
const SIDE_PANEL_ORDER: SidePanelKey[] = ['agents', 'terminal', 'files', 'changes', 'git', 'preview']

/**
 * 打开（或激活）一个副窗口面板：已打开只切激活，否则按规范顺序插入。
 *
 * 所有入口都必须走这里。直接给 `sideTab` 赋值会得到「激活了但不在顶栏列表里」
 * 的幽灵面板——副窗口开着却找不到关闭它的那个 ×。
 */
export function openSidePanel(ui: SessionUiState, tab: SidePanelKey): void {
  if (!ui.sideTabs.includes(tab)) {
    const rank = SIDE_PANEL_ORDER.indexOf(tab)
    const next = ui.sideTabs.findIndex((key) => SIDE_PANEL_ORDER.indexOf(key) > rank)
    if (next < 0) ui.sideTabs.push(tab)
    else ui.sideTabs.splice(next, 0, tab)
  }
  ui.sideTab = tab
}

/**
 * 关闭一个已打开的面板；关的是当前激活面板时，优先把激活交给右邻（没有则左邻）。
 * 返回关闭后是否还有面板留着——false 表示宿主该把副窗口整体收起。
 */
export function closeSidePanel(ui: SessionUiState, tab: SidePanelKey): boolean {
  const index = ui.sideTabs.indexOf(tab)
  if (index >= 0) ui.sideTabs.splice(index, 1)
  if (ui.sideTab === tab) ui.sideTab = ui.sideTabs[index] ?? ui.sideTabs[index - 1] ?? ''
  return ui.sideTabs.length > 0
}

/** 无会话（欢迎态）与单组件挂载（测试）的占位：共享一份，不进取缔表 */
const ORPHAN = reactive(defaults())

function entryFor(key: string): SessionUiState {
  let entry = store.get(key)
  if (!entry) {
    entry = reactive(defaults())
    store.set(key, entry)
    if (store.size > MAX_SESSION_UI) {
      const oldest = store.keys().next().value
      if (oldest !== undefined) store.delete(oldest)
    }
    return entry
  }
  // LRU touch：刚被访问的排到队尾
  store.delete(key)
  store.set(key, entry)
  return entry
}

/**
 * 当前会话的显示状态。传 tabId 的 getter（保持响应式，切会话时 computed 重算）；
 * 空 tabId 落到占位对象。
 */
export function useSessionUi(tabId: () => string | undefined): ComputedRef<SessionUiState> {
  return computed(() => {
    const key = tabId()
    return key ? entryFor(key) : ORPHAN
  })
}

/** 会话关闭时清理（与 discardComposerState 同点调用），防已关会话的显示状态滞留 */
export function discardSessionUi(tabId: string | undefined): void {
  if (tabId) store.delete(tabId)
}

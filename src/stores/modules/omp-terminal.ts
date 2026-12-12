/**
 * 工作台底部终端面板状态（仅内存，不持久化）。
 *
 * 多终端（tab 化）：
 * - open：面板开关（顶部栏终端按钮切换）。**关面板只收起，PTY 与 xterm 缓冲全部保留**，
 *   重开面板原样看到还在跑的多终端（TerminalDock 常挂 + v-show，不卸载 TerminalView）；
 * - tabs：活着的终端标签（{ id, cwd, ownerKey }），每个对应一个独立 PTY；
 * - runningTabs：活着的 PTY（tabId → { cwd, ownerKey }），按 PTY id 记账；
 * - ownerKey：终端归属。会话态 = taskId；欢迎态 = `welcome:${项目路径}`。
 *   打开终端时的上下文键，此后不迁移——会话关闭时整批回收（见 terminateOwner）；
 * - pendingCommand：打开后自动执行的命令（设置页「在终端执行」引导写入，消费一次即清空）。
 *
 * 记账口径：tabId 是 `${ownerKey}#${seq}`，全局唯一（ownerKey 分隔会话），
 * 不会出现两个会话把彼此的终端算重复。
 */
import { defineStore } from 'pinia'

export interface TerminalTab {
  /** tabId，同时作为 PTY id：`${ownerKey}#${seq}` */
  id: string
  /** 终端的工作目录（打开时定格，不随当前项目变化） */
  cwd: string
  /** 归属键：taskId（会话态）/ `welcome:${cwd}`（欢迎态） */
  ownerKey: string
}

export const useOmpTerminalStore = defineStore('ompdesktop-terminal', {
  state: () => ({
    open: false,
    pendingCommand: '',
    /** 活着的终端标签，按打开顺序 */
    tabs: [] as TerminalTab[],
    /** 各归属当前展示的 tabId（每个 ownerKey 独立记住活动 tab） */
    activeByOwner: {} as Record<string, string>,
    /** tabId 自增序号（拼进 tabId 保证唯一） */
    seq: 0,
    /**
     * 活着的 PTY：tabId → { cwd, ownerKey }。没有键 = 进程没起来或已退出。
     * 带 cwd/ownerKey 是为了「重开面板原样恢复」：TerminalView 重挂载时
     * startPty 前要先查重，账本得比组件更早知道谁在跑。
     */
    runningTabs: {} as Record<string, { cwd: string; ownerKey: string }>,
  }),
  getters: {
    /** 活着的 PTY 数量（顶栏终端按钮据此显示运行态） */
    runningCount: (state) => Object.keys(state.runningTabs).length,
    /** 各归属名下的终端标签（含已退出、PTY 未登记的） */
    tabsOfOwner: (state) => (ownerKey: string) =>
      state.tabs.filter((tab) => tab.ownerKey === ownerKey),
    /** 某归属名下正在运行的 PTY 数 */
    runningCountOfOwner: (state) => (ownerKey: string) =>
      Object.values(state.runningTabs).filter((entry) => entry.ownerKey === ownerKey).length,
    /** 某归属当前展示的 tabId（没有则退回名下第一个） */
    activeTabOfOwner(): (ownerKey: string) => string | null {
      return (ownerKey: string) => {
        const tabs = this.tabsOfOwner(ownerKey)
        if (!tabs.length) return null
        const active = this.activeByOwner[ownerKey]
        return tabs.some((tab) => tab.id === active) ? active! : tabs[0].id
      }
    },
  },
  actions: {
    /**
     * 顶部栏按钮 / 命令面板：开关面板。当前归属已有终端且面板展开时收起（不杀 PTY）；
     * 面板关着、或当前归属还没有终端时（例如从开了终端的会话切过来）展开并新建一个。
     */
    toggle(ownerKey: string, cwd: string): void {
      if (this.open && this.tabsOfOwner(ownerKey).length > 0) {
        this.close()
        return
      }
      this.open = true
      if (!this.tabsOfOwner(ownerKey).length) this.addTab(ownerKey, cwd)
    },

    /**
     * 外部（设置页安装/更新引导）打开面板并自动执行命令。
     *
     * 该归属名下已有终端就不新建：用户当前这个终端连同滚动历史都够用，
     * 命令写进活动会话即可（与旧版 openWith 的语义一致）。名下没有终端时
     * 不论面板开没开都新建一个——面板开着但终端都在别的归属名下时，
     * 命令会找不到可投递的 tab 而被丢掉。
     */
    openWith(command: string, ownerKey: string, cwd: string): void {
      this.pendingCommand = command
      this.open = true
      if (!this.tabsOfOwner(ownerKey).length) this.addTab(ownerKey, cwd)
    },

    /** 新建终端 tab（dock 头「+」按钮）。不限于当前归属开着才允许：UI 上只有面板开着才看得见按钮 */
    addTab(ownerKey: string, cwd: string): string {
      this.seq += 1
      const tab: TerminalTab = { id: `${ownerKey}#${this.seq}`, cwd, ownerKey }
      this.tabs = [...this.tabs, tab]
      this.activeByOwner = { ...this.activeByOwner, [ownerKey]: tab.id }
      return tab.id
    },

    /**
     * 关闭单个 tab：同时摘掉 PTY 账本与活动位。
     * 用户主动关掉当前归属最后一个 tab 时立即收起面板，避免残留空白空壳；
     * 后台会话回收（terminateOwner）传 collapseOnOwnerEmpty=false，不误关用户正在看的别处面板。
     * PTY 进程本身由 TerminalView 卸载时 stopPty 回收。
     */
    closeTab(tabId: string, collapseOnOwnerEmpty = true): void {
      const tab = this.tabs.find((item) => item.id === tabId)
      if (!tab) return
      this.tabs = this.tabs.filter((item) => item.id !== tabId)
      const runningTabs = { ...this.runningTabs }
      delete runningTabs[tabId]
      this.runningTabs = runningTabs
      const remaining = this.tabsOfOwner(tab.ownerKey)
      if (this.activeByOwner[tab.ownerKey] === tabId) {
        const next = remaining[0]
        const activeByOwner = { ...this.activeByOwner }
        if (next) activeByOwner[tab.ownerKey] = next.id
        else delete activeByOwner[tab.ownerKey]
        this.activeByOwner = activeByOwner
      }
      if (!this.tabs.length || (collapseOnOwnerEmpty && !remaining.length)) this.open = false
    },

    /** 收起面板：PTY 与 xterm 缓冲全部保留，重开原样恢复 */
    close(): void {
      this.open = false
      this.pendingCommand = ''
    },

    /** 会话关闭：整批回收名下终端（删 tab → TerminalView 卸载 → stopPty 整树终止） */
    terminateOwner(ownerKey: string): string[] {
      const ids = this.tabsOfOwner(ownerKey).map((tab) => tab.id)
      for (const id of ids) this.closeTab(id, false)
      return ids
    },

    /** 取出待执行命令并清空，避免重挂载时重复执行 */
    consumeCommand(): string {
      const command = this.pendingCommand
      this.pendingCommand = ''
      return command
    },

    /**
     * 标记某个 PTY 已起来。
     * 按 tabId 记账而不是单个布尔：重挂载后的新实例会拿到与旧实例一模一样的
     * tabId（ptySeq 让 PTY id 唯一，但账本键是 tabId）。旧会话的 pty-exit 可能
     * 晚于新会话的 startPty 到达，单布尔会被旧会话的退出事件误清成「没在跑」。
     */
    markRunning(tabId: string, cwd: string, ownerKey: string): void {
      if (!tabId) return
      const existing = this.runningTabs[tabId]
      if (existing && existing.cwd === cwd && existing.ownerKey === ownerKey) return
      this.runningTabs = { ...this.runningTabs, [tabId]: { cwd, ownerKey } }
    },

    /** 标记某个 PTY 已退出（幂等：没登记过就直接返回） */
    markExited(tabId: string): void {
      if (!tabId || !this.runningTabs[tabId]) return
      const next = { ...this.runningTabs }
      delete next[tabId]
      this.runningTabs = next
    },
  },
})

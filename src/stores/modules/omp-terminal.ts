/**
 * 工作台底部终端面板状态（仅内存，不持久化）。
 *
 * - open：面板开关（顶部栏终端按钮切换）；
 * - pendingCommand：打开后自动执行的命令（设置页「在终端执行」引导写入，消费一次即清空）；
 * - sessionKey：每次打开递增，作为 PTY tabId 的一部分，保证每次都是新会话；
 * - runningTabs：活着的 PTY（tabId → true），供顶栏终端按钮显示「运行中」。
 */
import { defineStore } from 'pinia'

export const useOmpTerminalStore = defineStore('ompdesktop-terminal', {
  state: () => ({
    open: false,
    pendingCommand: '',
    sessionKey: 0,
    /** 活着的 PTY：tabId → true。没有键 = 进程没起来或已退出 */
    runningTabs: {} as Record<string, true>,
  }),
  getters: {
    /** 活着的 PTY 数量（顶栏终端按钮据此显示运行态） */
    runningCount: (state) => Object.keys(state.runningTabs).length,
  },
  actions: {
    /** 顶部栏按钮：开关面板（打开即新建终端会话） */
    toggle(): void {
      if (this.open) {
        this.close()
        return
      }
      this.open = true
      this.sessionKey += 1
    },

    /** 外部（设置页安装/更新引导）打开面板并自动执行命令 */
    openWith(command: string): void {
      this.pendingCommand = command
      // 面板已经开着就不要重建 PTY：sessionKey 自增会让 TerminalView 重新挂载，
      // 用户当前的终端连同滚动历史一起没了。命令写进已有会话即可。
      if (this.open) return
      this.open = true
      this.sessionKey += 1
    },

    close(): void {
      this.open = false
      this.pendingCommand = ''
    },

    /** 取出待执行命令并清空，避免重挂载时重复执行 */
    consumeCommand(): string {
      const command = this.pendingCommand
      this.pendingCommand = ''
      return command
    },

    /**
     * 标记某个 PTY 已起来。
     * 按 tabId 记账而不是单个布尔：sessionKey 递增会换 tabId，旧会话的 pty-exit
     * 可能晚于新会话的 startPty 到达，单布尔会被旧会话的退出事件误清成「没在跑」。
     */
    markRunning(tabId: string): void {
      if (!tabId || this.runningTabs[tabId]) return
      // 换新引用：一次改动一轮通知，语义上也比逐键赋值清楚
      this.runningTabs = { ...this.runningTabs, [tabId]: true }
    },

    /** 标记某个 PTY 已退出（幂等：没登记过就直接返回） */
    markExited(tabId: string): void {
      if (!this.runningTabs[tabId]) return
      const next = { ...this.runningTabs }
      delete next[tabId]
      this.runningTabs = next
    },
  },
})

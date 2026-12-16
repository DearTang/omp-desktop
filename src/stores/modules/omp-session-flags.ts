/**
 * 会话级「精简模式」标记（桌面侧持久化，key = omp session id）。
 *
 * Rust 侧 `session-lean.json` 是真相（`list_sessions` 会按它回填 `SessionMeta.lean`），
 * 这个 store 只做本进程的读缓存与新建/恢复时的即时写入；浏览器预览没有 Tauri 时
 * 退回内存态，行为一致。
 */
import { defineStore } from 'pinia'
import { canInvokeCommands } from '@/api/omp/bridge'
import { listSessionLean, setSessionLean } from '@/api/omp/commands'
import { logWarn } from '@/services/logger'

let loading: Promise<void> | null = null

export const useOmpSessionFlagsStore = defineStore('ompdesktop-session-flags', {
  state: () => ({
    ids: [] as string[],
    loaded: false,
  }),
  getters: {
    has(state) {
      return (id: string | null | undefined): boolean =>
        Boolean(id) && Array.isArray(state.ids) && state.ids.includes(id as string)
    },
  },
  actions: {
    async ensureLoaded(force = false): Promise<void> {
      if (this.loaded && !force) return
      if (loading) return loading
      if (!canInvokeCommands()) {
        this.loaded = true
        return
      }
      loading = (async () => {
        try {
          const ids = await listSessionLean()
          this.ids = Array.isArray(ids) ? ids.filter((item): item is string => typeof item === 'string') : []
          this.loaded = true
        } catch (error) {
          logWarn('session-flags', '读取精简会话标记失败', {
            message: error instanceof Error ? error.message : String(error),
          })
          this.loaded = true
        } finally {
          loading = null
        }
      })()
      return loading
    },
    async persist(ids: string[], lean: boolean): Promise<void> {
      if (!canInvokeCommands()) return
      try {
        await setSessionLean(ids, lean)
      } catch (error) {
        logWarn('session-flags', '写入精简会话标记失败', {
          ids,
          lean,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    },
    async mark(id: string): Promise<void> {
      const value = id.trim()
      if (!value) return
      // 先补全本进程缓存：branch/fork 等入口直接 mark，若缓存还没载入，
      // 只 push 这一条会让其它精简会话在 has() 里变成「非精简」
      await this.ensureLoaded()
      if (!this.ids.includes(value)) this.ids.push(value)
      await this.persist([value], true)
    },
    /** 派生会话（复制/fork/branch）继承源会话标记，保持本进程缓存与磁盘同步。 */
    async copy(from: string, to: string): Promise<void> {
      const source = from.trim()
      const target = to.trim()
      if (!source || !target || source === target) return
      await this.ensureLoaded()
      if (!this.has(source)) return
      await this.mark(target)
    },
    /**
     * 会话 id 迁移（resume fork / branch / fork 换文件）：标记跟着走。
     * 只搬不复制——旧 id 已不对应任何会话文件，留着会让标记表随每次 fork 增长。
     */
    async move(from: string, to: string): Promise<void> {
      const source = from.trim()
      const target = to.trim()
      if (!source || !target || source === target) return
      await this.ensureLoaded()
      if (!this.has(source)) return
      this.ids = this.ids.filter((item) => item !== source)
      if (!this.ids.includes(target)) this.ids.push(target)
      await this.persist([source], false)
      await this.persist([target], true)
    },
  },
})

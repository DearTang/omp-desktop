/**
 * 会话待提交消息队列（仅内存，按会话隔离）。
 *
 * 场景：上一个回合还在流式输出时，用户继续回车 —— 消息先排进这里，
 * 等回合结束（agent_end isTerminal）按顺序自动发送；也支持拖动调整顺序、
 * 编辑正文、删除，以及「立即执行」（abort_and_prompt：打断当前回合并马上发送）。
 *
 * 顺序只有拖动手柄与行级键盘两处入口（原先的上移/下移按钮已下线）。
 * 一律按 followUp 发出：omp 侧另有 steer（插话）语义，但 UI 上没有再暴露切换口，
 * 留着一个永远写不进 'steer' 的字段只会让人以为它还能用。
 */
import { defineStore } from 'pinia'
import type { OmpImageContent } from '@/api/omp/types'

/**
 * 队列项的图片。**刻意不继承 OmpImageContent**：线格式要求 `type: 'image'`，
 * 而队列侧存的是界面形态（多了 id/name/preview，没有 type）——两者分开，
 * 构造队列项时不必补一个用不上的字段，下发时也不会忘了剥。
 * 转换只有一个入口：toOmpImages。
 */
export interface QueuedImage {
  /** 稳定 id：编辑对话框的删图、输入栏的「只清理本次已发送的图片」都靠它认人 */
  id: string
  /** 原始文件名（选择/拖入时有，粘贴进来的图没有） */
  name?: string
  mimeType: string
  /** 纯 base64（不含 data: 前缀），与线格式同义 */
  data: string
  /** data URL，仅供渲染，避免每处重拼 */
  preview?: string
}

/** 剥掉界面字段，得到可下发给 omp 的 images（type/data/mimeType） */
export function toOmpImages(images: readonly QueuedImage[]): OmpImageContent[] {
  return images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))
}


export interface QueuedMessage {
  id: string
  /** 正文（已含模式前缀与附件清单） */
  text: string
  /** 用户原始输入（不含模式前缀），用于队列项预览 */
  preview: string
  /**
   * 出队时的流式行为。恒为 followUp：回合末尾作为新一轮处理。
   * （steer「插话」语义已随 UI 切换口一起下线，见文件头注释。）
   */
  behavior: 'followUp'
  /**
   * 待发送的图片。UI 字段（id / name / preview）只服务于队列项与编辑对话框的
   * 展示与删除，**不随 RPC 下发** —— 发给 omp 的 images 项只有
   * type/data/mimeType 三个字段，多带字段会被原样送进协议栈。
   * 收口见本文件导出的 toOmpImages（@/stores/modules/omp-queue）。
   */
  images: QueuedImage[]
  /**
   * 入队时快照的附件路径清单。
   * 必须随项存：入队后输入框会 resetAfterSend 清空附件，行内编辑若再从「此刻的
   * 输入框」重建正文，附件清单就会被悄悄抹掉，而 images / summary 仍是旧的。
   */
  attachments: string[]
  /** 附件/图片的展示摘要（用于队列项副标题） */
  summary: string
  /**
   * 入队时快照的模式指令记账（composer-extras.takeModeDirectiveCommit 生成）：
   * 出队发送成功后执行，队列项被删除则随项丢弃。队列仅内存，闭包不落盘。
   */
  modeCommit?: () => void
  createdAt: number
}

let seq = 0

/** 存档桶上限：超过就丢最久未访问的（与 session-ui-state 同口径） */
const MAX_QUEUE_BUCKETS = 20

function nextId(): string {
  seq += 1
  return `q-${Date.now()}-${seq}`
}

export const useOmpQueueStore = defineStore('ompdesktop-queue', {
  state: () => ({
    /** 当前队列归属（任务 id） */
    scope: '',
    /**
     * 每个 scope 的队列存档（切走时存入，切回时取回）。
     *
     * 此前切 scope 直接清空 items：待发送的消息随会话切换凭空消失，
     * 而它可能已经攒了很久（含图片与附件）。改为按 scope 存档，
     * 与 session-ui-state / composerSnapshots 同一套路（模块级 Map + 容量上限）。
     */
    buckets: {} as Record<string, QueuedMessage[]>,
    /**
     * 当前 scope 的队列投影：所有读写仍走 items，调用方零改动；
     * 每次改动同步回 buckets（见各 action 末尾）。
     */
    items: [] as QueuedMessage[],
    /** 出队发送中：避免 streaming 抖动导致重复发送 */
    draining: false,
    /** 队列修订号：整合方案只可覆盖自分析开始以来从未变化的队列 */
    revision: 0,
  }),
  getters: {
    size: (state) => state.items.length,
    /** 队首（下一个将自动发送的消息） */
    head: (state): QueuedMessage | undefined => state.items[0],
  },
  actions: {
    /** 切到另一个 scope：把当前队列存档到旧 scope，再取回新 scope 的队列 */
    ensureScope(scope: string): void {
      if (this.scope === scope) return
      if (this.items.length) this.syncBucket()
      this.scope = scope
      // 先取回目标桶并**刷新它的访问序**（LRU touch：删掉再插回，键挪到末尾），
      // 再淘汰。顺序反过来的话，存下离开的 scope 会让桶数达到上限+1，
      // 淘汰就可能正好删掉「这次要恢复的那个桶」——一个仍然有效的存档被静默清空，
      // 用户切回去发现待发送的消息全没了。
      const archived = scope ? (this.buckets[scope] ?? []) : []
      if (scope && this.buckets[scope]) {
        delete this.buckets[scope]
        this.buckets[scope] = archived
      }
      this.items = archived
      this.draining = false
      this.revision += 1
      this.evictOldestBuckets()
    },

    /**
     * 把当前 items 同步进当前 scope 的桶，并刷新它的访问序（LRU touch）。
     *
     * 当前 scope 的所有写点必须都走这里，否则「哪些桶算刚用过」的口径就散了。
     */
    syncBucket(): void {
      this.revision += 1
      if (!this.scope) return
      this.writeBucket(this.scope, this.items)
    },

    /**
     * 桶写入的唯一收口（当前 scope 与后台补出队都走这里）。
     *
     * delete + 重新赋值才能把键挪到末尾：直接赋值给已存在的键，`Object.keys`
     * 顺序不变，淘汰就退化成 FIFO（见 evictOldestBuckets）。
     */
    writeBucket(scope: string, list: QueuedMessage[]): void {
      delete this.buckets[scope]
      this.buckets[scope] = list
    },

    /** 桶超限时丢**最久未访问**的（LRU）。
     *
     * 必须靠 syncBucket 的 delete+set 做 touch 才成立：普通对象 `Object.keys`
     * 是首次插入序，读一次 `buckets[key]` 或给已存在的键重新赋值都不会改变位置，
     * 那样退化成 FIFO——一个天天在用、但建立得早的会话队列会被优先丢掉。
     * 当前 scope 永不淘汰（它就是正在显示的那份）。
     */
    evictOldestBuckets(): void {
      const total = Object.keys(this.buckets).length
      if (total <= MAX_QUEUE_BUCKETS) return
      const keys = Object.keys(this.buckets).filter((key) => key !== this.scope)
      for (const key of keys.slice(0, total - MAX_QUEUE_BUCKETS)) delete this.buckets[key]
    },

    /** 会话 id 迁移（resume 会 fork）时搬走队列，不能把待发送消息留在旧键。 */
    rekeyScope(from: string, to: string): void {
      if (!from || !to || from === to) return
      const archived = this.buckets[from]
      if (archived?.length) {
        this.buckets[to] = [...(this.buckets[to] ?? []), ...archived]
      }
      delete this.buckets[from]
      if (this.scope === from) {
        this.scope = to
        this.items = this.buckets[to] ?? []
      }
      this.evictOldestBuckets()
    },

    enqueue(message: Omit<QueuedMessage, 'id' | 'createdAt'>): QueuedMessage {
      const item: QueuedMessage = { ...message, id: nextId(), createdAt: Date.now() }
      this.items.push(item)
      this.syncBucket()
      return item
    },

    remove(id: string): void {
      this.items = this.items.filter((item) => item.id !== id)
      this.syncBucket()
    },

    /**
     * 编辑队列项正文。
     * text 是最终下发的载荷（含模式指令与附件清单，由 composer-extras.buildMessage 重建），
     * preview 是列表展示用的原始输入 —— 两者必须成对改，否则用户改完看到的和发出去的不一致。
     * attachments 不在这里改：清单随项存（见 QueuedMessage），重建 text 时由调用方原样传回。
     * 参数叫 next 而不是 patch：三个字段都是无条件覆盖，不是「有则改」。
     */
    updateText(id: string, next: { text: string; preview: string; modeCommit?: () => void }): void {
      const item = this.items.find((entry) => entry.id === id)
      if (!item) return
      item.text = next.text
      item.preview = next.preview
      item.modeCommit = next.modeCommit
      this.syncBucket()
    },

    /**
     * 换掉队列项的图片与附件（编辑对话框用）。
     *
     * images 与 attachments 原本只增不减：入队后输入框已 resetAfterSend 清空，
     * 队列项自带那份快照，用户想改只能重发一条。删图/删附件会让正文里的
     * 附件清单失真，所以**必须连带重建 text** —— 由调用方传新载荷进来，
     * store 只做替换，不自己拼文本（模式指令与附件清单的拼法在 composer-extras）。
     */
    replaceAttachments(
      id: string,
      next: { images: QueuedMessage['images']; attachments: string[]; text: string; summary: string },
    ): void {
      const item = this.items.find((entry) => entry.id === id)
      if (!item) return
      item.images = next.images
      item.attachments = next.attachments
      item.text = next.text
      item.summary = next.summary
      this.syncBucket()
    },

    /** 取出指定项（默认队首）并移除 */
    take(id?: string): QueuedMessage | undefined {
      if (!this.items.length) return undefined
      const index = id ? this.items.findIndex((item) => item.id === id) : 0
      if (index < 0) return undefined
      const [item] = this.items.splice(index, 1)
      this.syncBucket()
      return item
    },

    /** 发送失败时把已取出的消息插回队首（保序），避免用户输入永久丢失 */
    restore(item: QueuedMessage, index = 0): void {
      if (this.items.some((entry) => entry.id === item.id)) return
      this.items.splice(Math.min(index, this.items.length), 0, item)
      this.syncBucket()
    },

    /**
     * 非当前 scope 的出队（后台补出队用，见 services/omp/queue-auto-drain）。
     *
     * 当前 scope 必须走 take：items 是它的投影，两者是同一份数组。
     * 跨 scope 时同步刷新访问序——刚出过队的会话不该先被 LRU 淘汰。
     */
    takeInScope(scope: string, id?: string): QueuedMessage | undefined {
      if (!scope) return undefined
      if (this.scope === scope) return this.take(id)
      const list = this.buckets[scope]
      if (!list?.length) return undefined
      const index = id ? list.findIndex((item) => item.id === id) : 0
      if (index < 0) return undefined
      const [item] = list.splice(index, 1)
      this.revision += 1
      this.writeBucket(scope, list)
      return item
    },

    /** 非当前 scope 的发送失败回插（与 restore 同口径：插回队首，消息不丢） */
    restoreInScope(scope: string, item: QueuedMessage, index = 0): void {
      if (!scope) return
      if (this.scope === scope) {
        this.restore(item, index)
        return
      }
      const list = this.buckets[scope] ?? []
      if (list.some((entry) => entry.id === item.id)) return
      list.splice(Math.min(index, list.length), 0, item)
      this.revision += 1
      this.writeBucket(scope, list)
    },

    /** 拖拽 / 键盘重排的唯一写入口，同时使在途整合方案失效。 */
    replaceItems(items: QueuedMessage[]): void {
      this.items = items
      this.syncBucket()
    },

    /**
     * 原子替换为整合后的队列。快照过期或来源任务变化时整次拒绝，不部分覆盖。
     * groups 只给来源 id 与已重建载荷；id、图片去重和附件合并由 store 一次完成。
     */
    replaceConsolidated(
      expectedRevision: number,
      sourceIds: readonly string[],
      groups: ReadonlyArray<{ itemIds: string[]; text: string; preview: string; summary: string; modeCommit?: () => void }>,
    ): boolean {
      if (this.revision !== expectedRevision || this.items.length !== sourceIds.length) return false
      const byId = new Map(this.items.map((item) => [item.id, item]))
      if (sourceIds.some((id) => !byId.has(id)) || !groups.length) return false
      const groupedIds = groups.flatMap((group) => group.itemIds)
      if (groupedIds.length !== sourceIds.length || new Set(groupedIds).size !== sourceIds.length || groupedIds.some((id) => !byId.has(id))) return false
      const next: QueuedMessage[] = []
      for (const group of groups) {
        const members = group.itemIds.map((id) => byId.get(id)).filter((item): item is QueuedMessage => !!item)
        if (!members.length) return false
        const first = members[0]
        const images = [...new Map(members.flatMap((item) => item.images).map((image) => [image.id, image])).values()]
        next.push({
          ...first,
          id: nextId(),
          createdAt: Date.now(),
          text: group.text,
          preview: group.preview,
          summary: group.summary,
          modeCommit: group.modeCommit,
          images,
          attachments: [...new Set(members.flatMap((item) => item.attachments))],
        })
      }
      this.items = next
      this.syncBucket()
      return true
    },

    /** 清空当前 scope 的队列（面板上的「清空」按钮） */
    clear(): void {
      this.items = []
      this.revision += 1
      if (this.scope) delete this.buckets[this.scope]
      this.draining = false
    },

    /**
     * 会话关闭：连存档一起丢弃（与 composer-extras.discardComposerState 同点调用）。
     * 不调的话 buckets 里会留下孤儿条目，白占内存且再也回不来。
     */
    discardScope(scope: string): void {
      this.revision += 1
      delete this.buckets[scope]
      if (this.scope === scope) {
        this.scope = ''
        this.items = []
        this.draining = false
      }
    },
  },
})


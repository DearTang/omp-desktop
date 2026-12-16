/**
 * 远程端的会话状态（瘦客户端那一层）。
 *
 * 全功能形态下，远程端挂的是桌面的 App.vue 与工作台组件，**会话渲染**走桌面
 * store；本模块仍承担两件事：给远程端补一份会话快照（供桌面组件之外的地方读：
 * 侧栏历史、模式回填、统计），以及把 `__cmd__` 通道与 data 通道分流。
 *
 * 帧解析仍复用桌面端的 `@/services/omp/transcript`（纯函数，唯一的 import 是
 * 类型），零 Tauri 依赖，两端共用同一份状态机实现。传输层换掉了，其余
 * （message_start / message_update / tool_execution_* 的归并规则）一行都不用重写。
 */
import { reactive, ref, shallowRef } from 'vue'
import {
  applyFrame,
  applyModels,
  applySessionStats,
  applySnapshot,
  applySubagents,
  createTranscriptState,
  mergeHistoryPage,
  responseOutcome,
  type TranscriptState,
} from '@/services/omp/transcript'
import type { OmpImageContent, RawFrame } from '@/api/omp/types'
import { modeDirectiveKeysFor, pendingModeDirectiveKeys, type OmpChatMode } from '@/config/ompPrompts'
import zh from '@/languages/modules/zh'
import type { TranscriptHost } from '@/services/omp/session-contract'
import {
  REMOTE_CMD_TAB,
  REMOTE_NOTICE_TAB,
  bindCmdTransport,
  failAllPendingCmd,
  feedSessionFrameEvent,
  handshakeWithDesktop,
  ingestCmdFrame,
  republishOnReady,
  type CmdHello,
} from './cmd-bridge'
import { RemoteTransport, parseLink, type AuthState, type LinkState, type RemoteTab, type SidebarSnapshot } from './transport'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { injectHandledFailures } from '@/services/omp/session-run-log'
import { injectRemoteLiveSessions, injectRemoteRunStates } from '@/services/omp/session-registry'
import { hydrateWorktreeOwners } from '@/services/omp/worktree-owners'
import { runStatesOf } from './tab-run-states'

/**
 * selector → omp `set_model` 载荷（与 rpc-client 的同名纯函数逐字同构）。
 *
 * 内联而不是 import：rpc-client 的模块图会拖进 Tauri 命令层（`setApprovalOverlay`
 * 之类的本机 IPC），Web 产物不该有那条路径。两份实现在 tests/omp-model-switch.test.ts
 * 里对同一组边界断言。
 */
function setModelPayload(
  selector: string,
  available: ReadonlyArray<{ id: string; provider?: string }>,
): { provider: string; modelId: string } | null {
  const trimmed = selector.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    const modelId = trimmed.slice(slash + 1)
    return modelId ? { provider: trimmed.slice(0, slash), modelId } : null
  }
  const owner = available.find((item) => item.id === trimmed)?.provider
  return owner ? { provider: owner, modelId: trimmed } : null
}

/** 请求-响应关联的超时。omp 冷启动或工具执行期间可能长时间不回帧。 */
const REQUEST_TIMEOUT = 180_000
/** 历史分页单独的更短超时：一页就是几百 KB 的大帧，弱网下等 180 秒才
 *  判失败，用户早就以为它死了；30 秒足够正常链路走完一个来回。 */
const HISTORY_TIMEOUT = 30_000
/**
 * 每页 40 条：弱网（丢帧数万级的链路）下 200 条的大帧根本挤不过去，
 * 历史一个字都到不了手机；小页多翻几页，牺牲时延换可达。
 * 页数上限 10：总量约 400 条，与桌面端的会话保留窗口同口径
 * （`rpc-client` 的 HISTORY_RETAIN_MESSAGES = 400）——两端「能看见多少历史」
 * 一致，也让 Web 端不必一次渲染上千条 MessageRow（手机首屏会卡）。
 */
const HISTORY_PAGE_LIMIT = 40
const HISTORY_MAX_PAGES = 10

export interface TabView {
  id: string
  /** 会话文件 id（旧版桌面端缺失时回落到 id） */
  sessionId: string
  /** 本次恢复的源会话文件 id；resume fork 后用于迁移历史条目 */
  resumeId: string
  /** 运行中会话的管道标识；空串 = 没在跑（点了要先让桌面端 resume） */
  runtime: string
  title: string
  cwd: string
  status: string
  unread: boolean
  /** 桌面端当前对话模式；空串 = 未知（历史会话 / 旧版桌面端） */
  mode: string
  /** 本地会话是否已退出（桌面端 omp 进程没了） */
  exited: boolean
  exitCode: number | null
  /** 创建时刻（ms；0 = 旧版桌面端未提供） */
  createdAt: number
  /** 最近活动时刻（ms；0 = 未知） */
  updatedAt: number
  /** 项目标签（桌面端下发；空 = 未打标签） */
  tags: string[]
  /** 会话被置顶（桌面组内置顶；旧桌面端 = false） */
  pinned: boolean
  /**
   * 侧栏状态点的运行结果（桌面 visibleRunState；空串 = 旧桌面端未提供）。
   * 侧栏渲染时与本地注册表的状态合并：本地有真实状态用本地，否则用这个。
   */
  runState: string
}

interface Pending {
  resolve: (payload: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: number
}

function toTabView(tab: RemoteTab): TabView {
  const runtime = typeof tab.runtime === 'string' ? tab.runtime : ''
  return {
    id: tab.id,
    sessionId: typeof tab.sessionId === 'string' && tab.sessionId ? tab.sessionId : tab.id,
    resumeId: typeof tab.resumeId === 'string' ? tab.resumeId : '',
    runtime,
    title: tab.title || tab.id,
    cwd: tab.cwd,
    status: tab.status,
    unread: Boolean(tab.unread),
    mode: typeof tab.mode === 'string' ? tab.mode : '',
    exited: false,
    exitCode: null,
    createdAt: Number(tab.createdAt) || 0,
    updatedAt: Number(tab.updatedAt) || 0,
    tags: Array.isArray(tab.tags) ? tab.tags.filter((tag) => typeof tag === 'string') : [],
    pinned: Boolean(tab.pinned),
    runState: typeof tab.runState === 'string' ? tab.runState : '',
  }
}

/**
 * 构造一条要发往某会话的 RPC 信封（**纯函数**）。
 *
 * 单独抽出来是为了可测：`extension_ui_response` 的帧 id 必须回显 UI 请求的原 id，
 * 其余命令必须用新生成的信封 id —— 这个差异藏在 `request` 的分支里，
 * 不抽出来就只能靠真机点一次审批来验证，而点错了的表现是「会话卡住不回话」，
 * 极难定位。tests/mobile-ui-response.test.ts 对两种形状都做了断言。
 */
export function buildEnvelope(
  type: string,
  payload: Record<string, unknown>,
  envelopeId: string,
): { id: string; type: string } & Record<string, unknown> {
  const id = type === 'extension_ui_response' && typeof payload.id === 'string' ? payload.id : envelopeId
  return { id, type, ...payload }
}

/** 关联用的信封 id。`m-` 前缀与桌面端 `ui-` 区隔，肉眼可辨来源。 */
export function nextEnvelopeId(seq: number, now: number): string {
  return `m-${now.toString(36)}-${seq}`
}

/** 模式指令记账：签名 = 档位（手机端没有智能计划开关，恒为 false）。 */
interface ModeDirectiveState {
  signature: string | null
  sent: boolean
}

class MobileRemote {
  /** 连接状态，界面据此显示顶部条 */
  readonly link = reactive({ state: 'connecting' as LinkState, detail: '', access: 'view' as 'view' | 'control' })
  /** 二次确认状态。未通过时界面必须盖住一切会话内容。 */
  readonly auth = reactive({
    state: 'none' as AuthState,
    attemptsLeft: 0,
    message: '',
  })
  readonly fatal = shallowRef('')
  /** 会话列表。数组整体替换（index 帧是全量快照），不做增量 diff。 */
  readonly tabs = shallowRef<TabView[]>([])
  /**
   * tabId → 宿主会话适配器（复用桌面组件用的稳定对象，见 `host()`）。
   *
   * 必须缓存：它作为 prop 传进桌面组件，每帧新建会让组件里
   * `watch(() => props.session)` 反复触发（弹窗刚填的输入被重置）。
   */
  private hosts = new Map<string, TranscriptHost>()
  /**
   * tabId → 解析后的会话状态。
   *
   * 用 `reactive(new Map())` 而不是「普通 Map + 手动 bump 计数器」：
   * Vue 3 的响应式 Map 会在 get/set 上建立依赖，组件里读 `sessions.get(tab)`
   * 就自动跟着更新。计数器那套一旦某条路径忘了 bump，界面就是静默不更新——
   * 不报错、不空白，只是不动，排查成本极高。
   */
  readonly sessions = reactive(new Map<string, TranscriptState>())
  /**
   * 会话内容变更计数：每落一批帧自增。
   *
   * 存在的原因是实测出来的：让组件用 computed 去追踪
   * `messages.map(m => m.text.length)` 这类「逐条消息属性」并不稳定——
   * 消息追加时 computed 会重算，但 applyFrame 后续**就地改写** `message.text`
   * 时不会（渲染 effect 更新了，追踪同一属性的 computed 却没重算）。
   * 把信号放到真正发生变更的这边、组件直接 watch 它，行为就确定了。
   */
  readonly revision = ref(0)

  private transport: RemoteTransport | null = null
  private seq = 0
  private pending = new Map<string, Pending>()
  /** rAF 批处理：一帧内的多条 delta 合并成一次渲染更新，手机上这是最大的一笔性能收益 */
  private queue: Array<{ tab: string; frame: RawFrame }> = []
  private flushHandle: number | null = null
  /**
   * 当前查看的会话：非它的新消息置未读角标。
   *
   * 必须是 ref。`remote` 是普通实例，`link`/`auth` 显式 reactive、
   * `tabs`/`revision` 是 ref，唯独这里原来是裸字段 —— 模板读它拿不到任何
   * 依赖，宽屏下点开 A 再点 B，列表高亮不跟着动。
   */
  readonly activeTab = ref('')
  /**
   * tabId → 模式指令记账。
   *
   * 桌面端只在**它自己**发消息时拼模式指令；手机发的 prompt 不经过那条路径，
   * 所以指令得由手机自己补。记一份「上次随消息下发的档位」，签名一致就不再重复，
   * 避免每条消息都塞一段指令把上下文撑满。
   */
  private modeDirectives = new Map<string, ModeDirectiveState>()
  /** 手机端刚切过的档位：桌面端 index 轮询回来之前先按它显示，避免下拉回弹 */
  private modeOverrides = new Map<string, OmpChatMode>()

  /** 已完整拉过一次历史的会话。显式标记而不是看 messages.length：
   *  部分加载（中途某页超时）不算拉完，切回来还要续拉。 */
  private hydrated = new Set<string>()

  /**
   * 桌面端版本信息（握手成功后有值）。
   *
   * null = 还没握手成功；握手失败（超时）= 桌面端太旧，不支持命令代理。
   */
  readonly desktop = shallowRef<CmdHello | null>(null)
  /** 握手失败：桌面端不支持命令代理（版本过旧）。此时不挂载桌面界面。 */
  readonly incompatible = shallowRef(false)
  /**
   * 服务端公告（relay 切换网页版本时下发）。
   *
   * 只在横幅上提示「有新版本，点此刷新」，**不自动刷新**：用户可能正在跑
   * 一个几十分钟的 agent 回合，强制刷新会把那一轮全部打断。
   */
  readonly serverNotice = shallowRef('')

  start(): void {
    const link = parseLink()
    if (!link) {
      this.fatal.value = '链接无效：请用桌面端生成的二维码重新扫码'
      this.link.state = 'error'
      return
    }
    this.transport = new RemoteTransport(link, {
      onState: (state, detail) => {
        this.link.state = state
        this.link.detail = detail
        // 断线即失败在途命令：胖客户端的 store 按错误路径收尾，
        // 不挂着等到 60s 超时（重连后由调用方自行重发）
        if (state !== 'ready') failAllPendingCmd('与桌面端的连接已断开')
      },
      onNeedCode: (attemptsLeft) => {
        this.auth.state = 'need'
        this.auth.attemptsLeft = attemptsLeft
        this.auth.message = ''
      },
      onBadCode: (attemptsLeft, message) => {
        this.auth.state = 'failed'
        this.auth.attemptsLeft = attemptsLeft
        this.auth.message = message
      },
      onLocked: (message) => {
        this.auth.state = 'locked'
        this.auth.attemptsLeft = 0
        this.auth.message = message
        this.link.state = 'error'
      },
      onReady: (info, tabs) => {
        this.auth.state = 'none'
        this.link.access = info.access
        // 链路就绪：重发事件订阅表（断线期间桌面端的转发循环可能已重建）
        republishOnReady()
        // 版本握手：桌面端不支持命令代理时（版本过旧）不挂载桌面界面——
        // 挂着只会让所有命令超时，用户看到的是「界面卡住」而不是「版本不对」
        void this.handshake()
        // 页面刷新 / 断线重连后本地已无历史：如果正停在一个运行中的
        // 会话页，不会再有人点它一次，主动补拉。
        const active = this.activeTab.value
        if (active && !this.hydrated.has(active) && this.isLive(active)) {
          void this.hydrate(active)
        }
      },
      onIndex: (tabs, sidebar) => this.applyIndex(tabs, sidebar),
      onData: (tab, payload) => {
        // 命令代理帧走 __cmd__ 分流；服务端公告走 __notice__（relay 切换网页
        // 版本时直发手机，不经桌面端）；会话帧既喂瘦客户端视图（ingest），
        // 也反向适配成桌面事件喂胖客户端 store（feedSessionFrameEvent）
        if (tab === REMOTE_CMD_TAB) {
          ingestCmdFrame(payload)
          return
        }
        if (tab === REMOTE_NOTICE_TAB) {
          this.applyServerNotice(payload)
          return
        }
        this.ingest(tab, payload)
        feedSessionFrameEvent(tab, payload)
      },
      onClosed: (reason) => {
        this.link.state = 'error'
        this.link.detail = reason || '桌面端已断开'
      },
    })
    bindCmdTransport(this.transport)
    this.transport.connect()
  }

  /**
   * 应用服务端公告（relay 的「网页已更新」）。
   *
   * 只记录版本号，界面据此显示刷新横幅。未知形状的公告忽略——
   * 它是服务端广播的，不该让一条畸形帧把远程端搞崩。
   */
  private applyServerNotice(payload: string): void {
    try {
      const frame = JSON.parse(payload) as { t?: string; kind?: string; version?: string }
      if (frame.t !== 'server_notice' || frame.kind !== 'web-updated') return
      this.serverNotice.value = String(frame.version ?? '')
    } catch {
      // 非法帧静默丢弃：与 ingest 的口径一致
    }
  }

  /**
   * 与桌面端握手：确认它支持命令代理，并取回版本号。
   *
   * 握手超时 = 桌面端太旧（不认识 `cmd_handshake` 帧）。此时标记
   * `incompatible`，界面给出「请升级桌面端」的明确提示，而不是让用户
   * 对着一堆超时的按钮猜原因。
   */
  private async handshake(): Promise<void> {
    const hello = await handshakeWithDesktop()
    if (!hello) {
      this.incompatible.value = true
      return
    }
    this.desktop.value = hello
    this.incompatible.value = false
  }

  /**
   * 应用会话列表，并把「历史会话被桌面端恢复」这件事接上。
   *
   * 恢复前手机打开的是历史条目（id = 会话文件 id）；恢复后桌面端推来的
   * 运行中条目 id 是它内部的 tabId，两者不同。靠 sessionId 对上号之后
   * 把 activeTab 迁到新 id 并补拉历史——否则用户会停在一条永远不再更新的
   * 历史卡片上，明明会话已经在跑。
   *
   * `sidebar` 是桌面端下发的侧栏账本（项目顺序 / 归档 / 置顶 / 改名 / 失败水位线）。
   * 远程端跑在 relay 域名下，`localStorage` 里那份桌面账本一样都没有——不收这个
   * 的话侧栏会按「各组最新会话 mtime」排、归档会话照常显示、置顶失效，与桌面端
   * 看到的两张不同的表。注入的是桌面侧栏组件**已经在读**的那几个 store，所以桌面
   * 侧栏的排序/过滤逻辑一行都不用改，两边自然同源。
   *
   * 运行态**不依赖 `sidebar`**：账本是另一路元数据，relay 没转发（旧 relay）时
   * 侧栏小点与项目头计数仍必须准——否则整张侧栏看起来什么都没在跑。
   */
  private applyIndex(tabs: RemoteTab[], sidebar?: SidebarSnapshot): void {
    const next = tabs.map(toTabView)
    const previous = this.tabs.value
    this.tabs.value = next

    // 键 = 侧栏行 id = 会话文件 id（toTabView 已把缺失的 sessionId 回落成 id）
    injectRemoteRunStates(runStatesOf(next))
    // 正在运行的条目：这些会话文件被桌面进程占着，再 resume 会 fork 出副本
    injectRemoteLiveSessions(next.filter((tab) => tab.sessionId && tab.runtime).map((tab) => tab.sessionId))

    if (sidebar) this.applySidebar(sidebar)

    // 迁移：当前查看的历史会话现在有运行中条目了
    const active = this.activeTab.value
    if (active && !next.some((tab) => tab.id === active)) {
      const revived = next.find((tab) => (tab.sessionId === active || tab.resumeId === active) && tab.runtime)
      if (revived) {
        this.activeTab.value = revived.id
        this.rekeySession(active, revived.id)
        void this.hydrate(revived.id)
      }
    }

    // 新变活的会话：把模型/统计补上（之前是历史条目，拉不到）
    const before = new Map(previous.map((tab) => [tab.id, tab]))
    for (const tab of next) {
      const old = before.get(tab.id)
      if (!tab.runtime) continue
      if (old?.runtime) continue
      if (tab.id !== this.activeTab.value) continue
      void this.loadModels(tab.id)
      void this.loadStats(tab.id)
      void this.loadCommands(tab.id)
    }
  }

  /**
   * 把桌面端账本写进远程端的 store 与注册表回落源。
   *
   * 只覆盖桌面说了算的字段（顺序 / 归档 / 置顶 / 改名 / 失败水位线 / 运行态），
   * 不碰远程端自己的视图偏好（侧栏视图模式、折叠态、宽度）——那是本地选择，
   * 被对面覆盖会让用户「自己的设置莫名变了」。
   *
   * 归档列表用 id 集合而不是整表：桌面端只推 id，完整条目（标题/文件路径）对
   * 侧栏过滤没有意义，少推几百个对象。
   */
  private applySidebar(snapshot: SidebarSnapshot): void {
    try {
      const projects = useOmpProjectsStore()
      const settings = useOmpSettingsStore()
      // 工作树 → 源项目归属表必须先于分组：侧栏/项目菜单据此把 worktree 会话归组
      if (snapshot.worktreeOwners) hydrateWorktreeOwners(snapshot.worktreeOwners)
      // 当前工作区置顶：与桌面 groupedTasks 的 activeWorkspace 分支同源。
      // 直接写字段而不走 setActiveWorkspace：那个动作会把路径追加进
      // recentWorkspaces，而远程端没有「用户选过工作区」这个事实，只是同步。
      settings.activeWorkspace = snapshot.activeWorkspace
      projects.setProjectOrder(snapshot.projectOrder)
      projects.setPinnedSessions(snapshot.pinnedSessionIds)
      projects.setArchivedSessionsById(snapshot.archivedSessionIds)
      projects.setArchivedProjects(snapshot.archivedProjectPaths)
      projects.setSessionNames(snapshot.sessionNames)
    } catch {
      // 预览模式 / pinia 未安装：账本无处可写，侧栏退回本地默认
    }
    try {
      injectHandledFailures(snapshot.handledFailures)
    } catch {
      // 运行记录模块不可用：红点不撤，只是不同步
    }
  }

  /** 会话键迁移：把解析出的状态搬到新键下（旧键彻底删除，避免两份继续吃帧） */
  private rekeySession(from: string, to: string): void {
    if (from === to) return
    const state = this.sessions.get(from)
    if (state) {
      this.sessions.delete(from)
      this.sessions.set(to, state)
    }
    // host 的 getter 闭包捕获旧键，不能把对象直接搬到新键。
    this.hosts.delete(from)
    const directive = this.modeDirectives.get(from)
    if (directive) {
      this.modeDirectives.delete(from)
      this.modeDirectives.set(to, directive)
    }
    const mode = this.modeOverrides.get(from)
    if (mode) {
      this.modeOverrides.delete(from)
      this.modeOverrides.set(to, mode)
    }
    this.revision.value += 1
  }

  /** 提交 6 位验证码。次数由中转计，这里不做本地节流之外的任何判断。 */
  submitCode(code: string): void {
    if (this.auth.state === 'locked') return
    this.auth.message = ''
    this.transport?.submitCode(code)
  }

  private ingest(tab: string, payload: string): void {
    let frame: RawFrame | null = null
    try {
      const parsed: unknown = JSON.parse(payload)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) frame = parsed as RawFrame
    } catch {
      return // 非法行静默丢弃：中转可能收到截断帧，不该让整个会话崩掉
    }
    if (!frame) return

    // 桌面端进程退出的合成帧（Rust 侧构造，不经 omp）
    if (frame.type === 'omp_exit') {
      const view = this.tabs.value.find((item) => item.id === tab)
      if (view) {
        view.exited = true
        view.exitCode = typeof frame.code === 'number' ? frame.code : null
        view.status = 'error'
        this.tabs.value = [...this.tabs.value]
      }
      return
    }

    // 响应帧不进 transcript，走请求-响应关联
    if (frame.type === 'response' && typeof frame.id === 'string') {
      const waiter = this.pending.get(frame.id)
      if (waiter) {
        this.pending.delete(frame.id)
        window.clearTimeout(waiter.timer)
        const { ok, payload: body } = responseOutcome(frame)
        if (ok) waiter.resolve(body)
        else waiter.reject(new Error(typeof frame.error === 'string' ? frame.error : '远程命令失败'))
        return
      }
    }

    this.queue.push({ tab, frame })
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.flushHandle !== null) return
    this.flushHandle = requestAnimationFrame(() => {
      this.flushHandle = null
      const batch = this.queue.splice(0)
      for (const item of batch) {
        const state = this.ensureSession(item.tab)
        try {
          applyFrame(state, item.frame)
        } catch {
          // 单帧解析失败不能连坐同批其他帧
        }
      }
      // 整批在同一个 rAF 里落进响应式 Map，Vue 会合并成一次渲染；
      // revision 则是给「按内容触发」的订阅者（手机端 markdown 渲染）用的确定性信号
      this.revision.value += 1
    })
  }

  ensureSession(tab: string): TranscriptState {
    let state = this.sessions.get(tab)
    if (!state) {
      state = reactive(createTranscriptState()) as TranscriptState
      this.sessions.set(tab, state)
    }
    return state
  }

  /**
   * 发一条 omp RPC 命令。帧形状与桌面端完全一致：`{id, type, ...payload}`。
   *
   * **`extension_ui_response` 是唯一的例外**：协议要求帧 id 回显 UI 请求的
   * 原 id，而上面的 `{ id, ...payload }` 展开顺序会让 payload 里的 `id` 覆盖掉
   * 关联用的信封 id —— 后果是应答带着错误的 id 出去，omp 认为它不属于任何请求，
   * 会话永远卡在等待（桌面端 `send()` 为此专门按 `payload.id` 分流）。
   * 所以这里显式区分：UI 应答用请求原 id 并按它登记 pending，其余走信封 id。
   */
  private request<T = Record<string, unknown>>(tab: string, type: string, payload: Record<string, unknown> = {}, timeoutMs = REQUEST_TIMEOUT): Promise<T> {
    const transport = this.transport
    if (!transport) return Promise.reject(new Error('尚未连接到桌面端'))
    const envelope = buildEnvelope(type, payload, nextEnvelopeId(this.seq++, Date.now()))
    const promise = new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(envelope.id)
        reject(new Error(`命令 ${type} 超时`))
      }, timeoutMs)
      this.pending.set(envelope.id, { resolve: resolve as (p: Record<string, unknown>) => void, reject, timer })
    })
    transport.sendToTab(tab, JSON.stringify(envelope))
    return promise
  }

  /**
   * 单向下发（`extension_ui_response`）：omp 不回该帧的响应，不能按请求等它 ——
   * 远程端等满 180s 才 reject，既挂住 pending 表，又让界面收到一次没来由的失败。
   * 投递成功即算完成，只有「尚未连接到桌面端」才失败。
   */
  private notify(tab: string, type: string, payload: Record<string, unknown> = {}): Promise<void> {
    const transport = this.transport
    if (!transport) return Promise.reject(new Error('尚未连接到桌面端'))
    const envelope = buildEnvelope(type, payload, nextEnvelopeId(this.seq++, Date.now()))
    // 未握手/断线时发送被静默丢弃；此时 resolve 会让界面把「已投递」当真。
    if (!transport.sendToTab(tab, JSON.stringify(envelope))) {
      return Promise.reject(new Error('尚未连接到桌面端'))
    }
    return Promise.resolve()
  }

  /**
   * 会话宿主适配器：把「一个远程会话」呈现成桌面组件认识的 `TranscriptHost`。
   *
   * 桌面组件（审批弹窗）原先吃 `OmpSession` 类，那个类的模块图会把 Tauri 命令层
   * 拖进 Web 产物。这里按同形契约（`state` + `respondUi`）实现，于是**同一个组件**
   * 两端共用。`hosts` 缓存保证对象引用稳定（见字段注释）——每帧新建会让组件里的
   * `watch(() => props.session)` 反复触发，刚填的输入被重置。
   */
  host(tab: string): TranscriptHost {
    const cached = this.hosts.get(tab)
    if (cached) return cached
    const store = this
    const host: TranscriptHost = {
      get state() {
        return store.ensureSession(tab)
      },
      respondUi: (requestId, fields) => this.respondUi(tab, requestId, fields),
    }
    this.hosts.set(tab, host)
    return host
  }

  /**
   * 上下文面板「引擎自动压缩」开关（set_auto_compaction）。
   * 与桌面的「空闲自动压缩」是两回事：这个改 omp 引擎自己的触顶压缩开关。
   */
  setAutoCompaction(tab: string, enabled: boolean): Promise<void> {
    return this.request(tab, 'set_auto_compaction', { enabled }).then(() => undefined)
  }

  /** 停止运行中的终端命令（abort_bash）：omp 无单条粒度，面板的「停终端」即此 */
  abortBash(tab: string): Promise<void> {
    return this.request(tab, 'abort_bash').then(() => undefined)
  }

  /** 停止子智能体（cancel_subagent）：返回 omp 是否真的取消了一个在跑的代理 */
  cancelSubagent(tab: string, subagentId: string): Promise<boolean> {
    return this.request(tab, 'cancel_subagent', { subagentId }).then((payload) => payload.cancelled === true)
  }

  /** 补拉子智能体快照（get_subagents）：取消后对齐状态，与桌面同一个归并函数 */
  async refreshSubagents(tab: string): Promise<void> {
    const payload = await this.request(tab, 'get_subagents')
    applySubagents(this.ensureSession(tab), payload.subagents)
    this.revision.value += 1
  }

  /** 主动压缩上下文（compact）：上下文面板里的「立即压缩」入口 */
  compact(tab: string): Promise<void> {
    return this.request(tab, 'compact').then(() => undefined)
  }

  /**
   * 打开会话。
   *
   * 运行中会话：补拉历史 + 状态，流式内容由后续 data 帧驱动。
   * 历史会话（runtime 为空）：此时还没有 stdin，任何 RPC 都只会等到超时，
   * 改为请求桌面端 resume；桌面起好后 index 帧会把它带成运行中条目，
   * applyIndex 再把 activeTab 从文件 id 迁到 tabId 并补拉历史。
   */
  async openTab(tab: string): Promise<void> {
    this.activeTab.value = tab
    const view = this.tabs.value.find((item) => item.id === tab)
    if (view) {
      view.unread = false
      this.tabs.value = [...this.tabs.value]
    }
    if (!view?.runtime) {
      // 历史会话（只有会话文件、没在跑）：让桌面端按正常路径 resume。
      // 桌面起好后 index 帧会把它带成运行中条目，applyIndex 再把 activeTab
      // 从文件 id 迁到 tabId 并补拉历史（见本类上面的迁移逻辑）。
      // v1.77.0 全功能改造后这条路被漏掉：点历史会话本地直接 return，
      // 既不发 RPC 也不请求桌面恢复，表现为「点了没反应」。
      // view 缺失（列表刚被 index 帧换掉）时按 tab 本身请求：桌面端按会话
      // 文件 id 校验，对不上只会被它记一条日志，不会起错进程。
      this.openSessionOnDesktop(view?.sessionId || tab)
      return
    }
    await this.hydrate(tab)
  }

  /** 补拉历史 + 状态（只在会话有 stdin 时可调用） */
  private async hydrate(tab: string): Promise<void> {
    this.ensureSession(tab)
    if (this.hydrated.has(tab)) {
      // 已经完整加载过：切回来不重拉，但仍要刷一次状态（模型/上下文可能变了）
      try {
        await this.refreshState(tab)
      } catch (error) {
        this.link.detail = error instanceof Error ? error.message : String(error)
      }
      return
    }
    try {
      const complete = await this.loadHistory(tab)
      if (complete) this.hydrated.add(tab)
      await this.refreshState(tab)
    } catch (error) {
      this.link.detail = error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * 分页拉历史。弱网下单页也可能超时：重试两次仍失败就保留已拉到的
   * 部分（半截历史好过空白），返回是否完整拉完——不完整就不标记
   * hydrated，下次切回这个会话还会从头续拉（按 id 幂等合并）。
   */
  private async loadHistory(tab: string): Promise<boolean> {
    const state = this.ensureSession(tab)
    let cursor: string | undefined
    const seen = new Set<string>()
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      if (cursor !== undefined) {
        if (seen.has(cursor)) return true
        seen.add(cursor)
      }
      let payload: Record<string, unknown> | undefined
      for (let attempt = 0; attempt <= 2 && payload === undefined; attempt += 1) {
        try {
          payload = await this.request(
            tab,
            'get_messages_page',
            { ...(cursor !== undefined ? { cursor } : {}), limit: HISTORY_PAGE_LIMIT },
            HISTORY_TIMEOUT,
          )
        } catch {
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 3000))
        }
      }
      if (!payload) return false
      if (Array.isArray(payload.messages)) mergeHistoryPage(state, payload.messages)
      // 历史不走 scheduleFlush，订阅者（手机端 markdown 渲染）同样要收到信号
      this.revision.value += 1
      // v18 实际字段是 nextCursor，nextBefore 只作旧版兜底
      const next =
        typeof payload.nextCursor === 'string' && payload.nextCursor
          ? payload.nextCursor
          : typeof payload.nextBefore === 'string' || typeof payload.nextBefore === 'number'
            ? String(payload.nextBefore)
            : undefined
      if (next === undefined) return true
      cursor = next
    }
    return true
  }

  private async refreshState(tab: string): Promise<void> {
    const state = this.ensureSession(tab)
    applySnapshot(state, await this.request(tab, 'get_state'))
    this.revision.value += 1
  }

  canWrite(): boolean {
    return this.link.access === 'control' && !this.fatal.value
  }

  /** 该会话现在能不能收命令（只读链接 / 历史会话都不行） */
  isLive(tab: string): boolean {
    return Boolean(this.tabs.value.find((item) => item.id === tab)?.runtime)
  }

  /**
   * 发送消息。
   *
   * 模式指令由这里补：桌面端只在它自己发消息时拼指令，手机发的 prompt
   * 不经过那条路径。签名没变就不重复下发（见 modeDirectives）。
   */
  send(tab: string, message: string, images?: OmpImageContent[]): Promise<void> {
    const body = this.withModeDirective(tab, message)
    return this.request(tab, 'prompt', {
      message: body,
      streamingBehavior: 'followUp',
      ...(images?.length ? { images } : {}),
    })
  }

  /**
   * 批准计划：下发确认消息，并**强制重发当前档位指令**。
   *
   * 桌面 `runPlanConfirm` 的同义实现。恢复档位改的是引擎审批 overlay（`session_mode`
   * 控制帧），但模型上下文里留着的仍是 plan 档指令（那条写着「在此之前不要创建、
   * 修改或删除任何文件」）——不重发的话用户批准完计划，模型仍在拒绝动手。plan 档
   * 指令本身必须剔掉：它与「执行刚批准的计划」直接矛盾。签名照常记账，避免后续
   * 每条消息都重复带指令。
   */
  sendPlanApproval(tab: string, text: string): Promise<void> {
    const mode = this.modeOf(tab) || 'edit'
    const keys = modeDirectiveKeysFor(mode, false).filter((key) => key !== 'omp.modePlanDirective')
    this.modeDirectives.set(tab, { signature: `${mode}|false`, sent: keys.length > 0 })
    const body = [...keys.map((key) => MODE_DIRECTIVE_TEXTS[key] ?? ''), text].filter(Boolean).join('\n\n')
    return this.request(tab, 'prompt', { message: body, streamingBehavior: 'followUp' })
  }

  /** 斜杠命令原样下发（指令前缀会让 omp 认不出首个 token 是命令） */
  private withModeDirective(tab: string, text: string): string {
    if (text.trimStart().startsWith('/')) return text
    const mode = this.modeOf(tab)
    if (!mode) return text
    const state = this.modeDirectives.get(tab) ?? { signature: null, sent: false }
    const pending = pendingModeDirectiveKeys(mode, false, state)
    this.modeDirectives.set(tab, { signature: pending.signature, sent: pending.sent })
    if (!pending.keys.length) return text
    // 指令词条由桌面端语言模块提供（transcript 已经把它拖进手机产物，
    // 这里不是新增依赖）；手机页固定中文，与 index.html 的 lang 一致
    return [...pending.keys.map((key) => MODE_DIRECTIVE_TEXTS[key] ?? ''), text].join('\n\n')
  }

  abort(tab: string): Promise<void> {
    return this.request(tab, 'abort')
  }

  hasTab(tab: string): boolean {
    return this.tabs.value.some((item) => item.id === tab)
  }

  /** 当前显示用的对话模式：本地刚切过的优先，其次桌面端上报的 */
  modeOf(tab: string): OmpChatMode | '' {
    const override = this.modeOverrides.get(tab)
    if (override) return override
    const reported = this.tabs.value.find((item) => item.id === tab)?.mode
    return reported && CHAT_MODES[reported] ? (reported as OmpChatMode) : ''
  }

  /**
   * 切换对话模式。
   *
   * 下发 `session_mode` 让桌面端同步提示词档位与引擎审批档位；本地先记一份
   * 覆盖值，否则 2 秒轮询回来之前下拉会跳回旧值。指令由下一次 send 补发。
   */
  setMode(tab: string, mode: OmpChatMode): Promise<void> {
    const view = this.tabs.value.find((item) => item.id === tab)
    if (!view) return Promise.reject(new Error('会话不存在'))
    if (!view.runtime) return Promise.reject(new Error('会话未运行，请先在电脑端恢复'))
    this.modeOverrides.set(tab, mode)
    // 模式变了：下一次发送必须重新带指令（签名不同，pendingModeDirectiveKeys 自己会判）
    this.transport?.requestSessionMode(view.sessionId, mode)
    this.tabs.value = this.tabs.value.map((item) => (item.id === tab ? { ...item, mode } : item))
    return Promise.resolve()
  }

  /**
   * 请求桌面端恢复一个历史会话。
   *
   * 会话在列表里但没在跑（stopped 状态、仅存快照）时，手机端发不出命令——
   * 桌面端的 session-registry 会拒未知 tab 的上行帧。这条请求让它按
   * 正常路径 resume，index 帧随后会把它带成 live。
   */
  openSessionOnDesktop(sessionId: string): void {
    this.transport?.requestSessionOpen(sessionId)
  }

  /** 请求桌面端在指定项目目录下新建会话（进欢迎态，等用户发首条消息）。 */
  createSessionOnDesktop(cwd: string): void {
    this.transport?.requestSessionCreate(cwd)
  }

  /**
   * 请求桌面端更新某项目的标签。桌面端写 projects store 后由索引轮询把
   * 新标签推回来（2 秒内），手机端不需要本地乐观更新以外的状态。
   */
  updateProjectTagsOnDesktop(cwd: string, tags: string[]): void {
    this.transport?.requestTagUpdate(cwd, tags)
  }

  /**
   * 应答 extension_ui_request。
   *
   * 回发形状与桌面端 `OmpSession.respondUi` 逐字一致（`{id, ...fields}` 塞进
   * RPC 信封），少一个字段 omp 就当没收到、会话继续卡在等待。
   * 桌面端可能同时弹着自己的对话框——两边都点是无害的：第二次应答只会被
   * omp 拒绝（该请求已结），我们这边按尽力而为吞掉。
   */
  respondUi(tab: string, requestId: string, fields: Record<string, unknown>): Promise<void> {
    const state = this.sessions.get(tab)
    if (state) state.uiRequests = state.uiRequests.filter((request) => request.id !== requestId)
    return this.notify(tab, 'extension_ui_response', { id: requestId, ...fields })
  }

  /**
   * 拉模型清单（`get_available_models`）。
   *
   * 失败静默：模型下拉是增强项，旧版 omp 没有该命令时退化成「只有当前模型」。
   */
  loadModels(tab: string): Promise<void> {
    const state = this.ensureSession(tab)
    return this.request(tab, 'get_available_models')
      .then((payload) => {
        applyModels(state, payload.models, payload.defaultId)
        this.revision.value += 1
      })
      .catch(() => undefined)
  }

  /**
   * 切模型：走 `session_model` 控制帧，由桌面端执行与它自己选择器同一套
   * 逻辑（set_model + 思考档对齐 + 溢出压缩，单一实现见 remote-session.ts）。
   *
   * 控制帧没有应答：本地先乐观更新显示，稍后拉一次 get_state 对账——
   * 失败（Model not found 等）表现为「选了又弹回旧模型」，而不是无声死掉。
   * selector 仍按本地模型清单预校验，明显无效的选择不必过网。
   */
  setModel(tab: string, selector: string): Promise<void> {
    const state = this.ensureSession(tab)
    if (!setModelPayload(selector, state.models)) return Promise.reject(new Error(`找不到模型 ${selector}`))
    const view = this.tabs.value.find((item) => item.id === tab)
    if (!view) return Promise.reject(new Error('会话不存在'))
    this.transport?.requestSessionModel(view.sessionId, selector)
    state.status.model = selector
    window.setTimeout(() => void this.refreshState(tab).catch(() => undefined), 1500)
    return Promise.resolve()
  }

  setThinkingLevel(tab: string, level: string): Promise<void> {
    return this.request(tab, 'set_thinking_level', { level }).then(() => this.refreshState(tab))
  }

  /**
   * 拉会话统计（上下文占用 / tok/s）。
   *
   * 失败静默：进度条是增强信息，取不到就不显示，而不是在手机上弹一条报错。
   */
  loadStats(tab: string): Promise<void> {
    const state = this.ensureSession(tab)
    return this.request(tab, 'get_session_stats')
      .then((payload) => {
        applySessionStats(state, payload)
        this.revision.value += 1
      })
      .catch(() => undefined)
  }

  /** 斜杠命令清单（`get_available_commands`），供输入框补全。 */
  loadCommands(tab: string): Promise<void> {
    const state = this.ensureSession(tab)
    return this.request(tab, 'get_available_commands')
      .then((payload) => {
        if (Array.isArray(payload.commands)) {
          state.commands = payload.commands as TranscriptState['commands']
        }
        this.revision.value += 1
      })
      .catch(() => undefined)
  }
  /** 用户点「重新连接」：跳过退避立即重连（终态错误下无效）。 */
  retryNow(): void {
    this.transport?.retryNow()
  }
}

/** 手机页固定中文（index.html 的 lang 是 zh-CN），指令直接取语言模块词条 */
const MODE_DIRECTIVE_TEXTS: Record<string, string> = {
  'omp.modePlanDirective': zh.omp.modePlanDirective,
  'omp.modeConfirmDirective': zh.omp.modeConfirmDirective,
  'omp.modeFullDirective': zh.omp.modeFullDirective,
  'omp.modeEditDirective': zh.omp.modeEditDirective,
}

/** 静态档位表：`Record` 而不是 `Set`（键集合在编译期就固定） */
const CHAT_MODES: Record<string, true> = { plan: true, confirm: true, edit: true, full: true }

export const remote = new MobileRemote()

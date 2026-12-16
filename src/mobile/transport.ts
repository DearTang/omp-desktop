/**
 * 手机端 ↔ 中转服务的传输层。
 *
 * 与桌面端（Rust）对称的另一半：桌面端主动外拨连 relay，这里主动外拨连同一个
 * relay。两端都不接受 inbound 连接，因此本机不需要任何公网端口。
 *
 * 链接形态：`/r/<roomId>#<key>`。roomId 在路径里，**key 在 fragment 里**——
 * 浏览器不会把 fragment 发给服务器，所以中转服务与它前面的反代都看不到密钥。
 * 页面刷新后从 `location` 重新解析即可，不需要另存一份。
 */
import { extractLinkKey, initialLinkFragment } from './link-fragment'
import { decryptRemoteFrame, encryptRemoteFrame, generateContentSecret, remoteFrameCounter, wrapContentSecret } from './remote-crypto'

/** 与 Rust 侧 `remote::protocol::RemoteTab` 同形。 */
export interface RemoteTab {
  id: string
  /** 会话文件 id（omp session id）；旧版桌面端缺失 = 未知 */
  sessionId?: string
  /** 恢复该 runtime 的源会话文件 id；resume fork 后用于迁移手机上的历史条目 */
  resumeId?: string
  /** 运行中会话的管道标识；空串/缺失 = 该会话当前没在跑 */
  runtime?: string
  title: string
  cwd: string
  status: string
  /** 当前对话模式 plan / confirm / edit / full；历史会话缺失 */
  mode?: string
  unread?: boolean
  /** 会话创建时刻（ms；0 / 缺失 = 旧版桌面端没提供） */
  createdAt?: number
  /** 最近活动时刻（ms；0 / 缺失 = 未知） */
  updatedAt?: number
  /** 项目标签（桌面端 projects store；缺失 = 旧版桌面端或未打标签） */
  tags?: string[]
  /** 会话被置顶（桌面组内置顶）；缺失 = 未置顶 / 旧版桌面端 */
  pinned?: boolean
  /**
   * 侧栏状态点的运行结果：running / failed / done / stopped。
   *
   * 与 `status`（idle/running/error/stopped）是两套口径：`status` 描述「这条会话
   * 此刻怎么样」，这个是侧栏小点的**上一次回合结果**，由桌面 `visibleRunState`
   * 算出。远程端没有桌面那份注册表与运行记录账本，只能由桌面算好带下来。
   */
  runState?: string
}

/**
 * 侧栏外观账本（桌面端 projects store 与 settings 里决定顺序与可见性的那部分）。
 * 与 Rust 侧 `remote::protocol::SidebarSnapshot` 同形。
 */
export interface SidebarSnapshot {
  activeWorkspace: string
  projectOrder: string[]
  pinnedSessionIds: string[]
  archivedSessionIds: string[]
  archivedProjectPaths: string[]
  sessionNames: Record<string, string>
  handledFailures: Record<string, number>
  /** 会话级 worktree 目录 → 源仓库根（桌面归属账本；旧桌面端缺失 = 不做归组） */
  worktreeOwners?: Record<string, string>
}

export type PhoneOutbound =
  | { t: 'secret_envelope'; secret: string }
  | {
      t: 'hello'
      role: 'phone'
      room: string
      key: string
      protocol: number
      /** 上次在本房间输对过的验证码：重连时带上可免重输。省略 = 走两步握手 */
      code?: string
    }
  /** 二次确认：带上 6 位验证码 */
  | { t: 'auth'; code: string }
  | { t: 'data'; tab: string; payload: string }
  /** 请求桌面端恢复一个历史会话 */
  | { t: 'session_open'; sessionId: string }
  /** 请求桌面端在指定项目目录下新建会话 */
  | { t: 'session_create'; cwd: string }
  /** 请求切换某会话的对话模式（plan / confirm / edit / full） */
  | { t: 'session_mode'; sessionId: string; mode: string }
  /** 请求切换某会话的模型（selector 形如 provider/id） */
  | { t: 'session_model'; sessionId: string; selector: string }
  /** 请求更新某项目的标签（空数组 = 清空；索引下一拍把新标签推回来） */
  | { t: 'tag_update'; cwd: string; tags: string[] }
  | { t: 'ping' }

export type PhoneInbound =
  | {
      t: 'hello_ok'
      room: string
      access: 'view' | 'control'
      tabs: RemoteTab[]
      /**
       * relay 给这台手机分配的身份。桌面端的命令幂等收据按它分桶，
       * 所以重连后必须继续用**同一个值**发帧——换值会让断线重发
       * 落进另一个桶，双执行又回来了。存 sessionStorage（按 room 分键）。
       */
      phone_id?: string
      /** 桌面内容密钥交换公钥；手机封装随机 AES 密钥后经 relay 转交。 */
      public_key?: string
    }
  | { t: 'secret_ready' }
  /** 房间设了二次确认：先要验证码，此刻还没拿到任何权限 */
  | { t: 'need_code'; attemptsLeft: number }
  /** 验证码错误，附带剩余次数 */
  | { t: 'bad_code'; attemptsLeft: number; message: string }
  /**
   * 会话列表快照。`sidebar` 是侧栏外观账本（顺序 / 归档 / 置顶 / 改名 / 失败水位线）。
   * 旧桌面端不带它，此时远程端退回本地默认（不同步）。
   */
  | { t: 'index'; tabs: RemoteTab[]; sidebar?: SidebarSnapshot }
  | { t: 'data'; tab: string; payload: string }
  /**
   * 房间搬走了：桌面端的旧房间被 relay 回收（TTL 到期）后重建了新房，
   * 手机手里的链接指向已销毁的旧房间。带新房号，手机换号用原密钥重连。
   *
   * 这不是错误：桌面端还活着，只是房间号变了。判成终态会让远程永久失效，
   * 用户必须回电脑重新扫码——而那台电脑其实一直在线上。
   */
  | { t: 'room_moved'; room: string }
  | { t: 'error'; code: string; message: string }
  | { t: 'closed'; reason: string }
  | { t: 'pong' }

/**
 * 二次确认状态机。
 *
 * `need` / `failed` 时界面应盖住一切内容只留输入框——没通过验证的人
 * 不该在同一屏看到任何会话信息。
 */
export type AuthState = 'none' | 'need' | 'failed' | 'locked'

/**
 * 与 Rust 侧 `protocol::PROTOCOL_VERSION` 一致。
 *
 * v3 起 data 帧改为 AEAD 密文：手机用桌面 RSA 公钥封装随机内容密钥，
 * 收到 secret_ready 后才进入 ready。协议不匹配直接拒绝，不降级明文。
 */
export const PROTOCOL_VERSION = 3

/** 连接状态。与桌面端 RemotePhase 同一套语义，只是手机侧没有「启动中」那一档。 */
export type LinkState = 'connecting' | 'ready' | 'reconnecting' | 'closed' | 'error'

export interface LinkInfo {
  room: string
  key: string
  access: 'view' | 'control'
}

export interface TransportHandlers {
  onState: (state: LinkState, detail: string) => void
  /** 房间要求二次确认 */
  onNeedCode: (attemptsLeft: number) => void
  /** 验证码错误，剩余次数 */
  onBadCode: (attemptsLeft: number, message: string) => void
  /** 错误次数达上限，远程已被桌面端停掉 */
  onLocked: (message: string) => void
  onReady: (info: LinkInfo, tabs: RemoteTab[]) => void
  /**
   * 会话列表快照。`sidebar` 缺省 = 旧桌面端未下发账本，远程端按本地默认渲染。
   * 第二个参数而不是塞进 tabs：账本是整表级的外观状态，与逐条会话条目不同生命周期。
   */
  onIndex: (tabs: RemoteTab[], sidebar?: SidebarSnapshot) => void
  /** 一行 omp 原始 NDJSON。解析交给 transcript 层，本文件不看内容。 */
  onData: (tab: string, payload: string) => void
  onClosed: (reason: string) => void
}

const HEARTBEAT_INTERVAL = 20_000
const RECONNECT_MAX = 30_000

/**
 * relay 错误码 → 可直接展示的中文。
 *
 * 与 ZCode 手机端的失败分型对齐：**用户能据此判断下一步做什么**
 * （回桌面端重新扫码 / 关掉旧页面 / 等网络恢复），而不是笼统的「连接失败」。
 * relay 自己也会带 message，但它的文案是写给日志与运维的，且版本会漂移；
 * 这张表只覆盖「我们知道该怎么补救」的码，其余回落到 relay 原文。
 */
const FAILURE_TEXT: Record<string, string> = {
  room_not_found: '链接已失效或已过期，请回到电脑端重新生成二维码',
  bad_key: '链接密钥不匹配：这个地址可能被改动过，请重新扫码',
  bad_protocol: '手机页与桌面端版本不一致，请刷新页面后重试',
  read_only: '当前链接是只读的，无法发送消息',
  rate_limited: '尝试过于频繁，请稍等片刻再试',
  no_device: '桌面端已离线，请确认电脑上的应用仍在运行',
  no_room: '房间已失效，请回到电脑端重新开启远程控制',
  too_many_rooms: '远端中转的房间数已达上限，请稍后再试',
}

/** 关闭码 4003：链接被刷新或被新页面接管，重连没有意义。 */
const CLOSE_LINK_ROTATED = 4003

/** relay 错误码/关闭原因 → 展示文案。未知码保留原文（它至少说明发生了什么）。 */
export function describeFailure(code: string, message: string, reason = ''): string {
  const mapped = FAILURE_TEXT[code]
  if (mapped) return mapped
  if (reason.trim()) return reason
  return message
}

/**
 * 终态错误：重连也不会变好。
 *
 * 房间已经被销毁（验证码锁定、桌面端刷新链接）、链接本身就对不上
 * （room_not_found / bad_key），或者**两端协议版本不一致**（bad_protocol）。
 * 不拦住重试的话，页面会每 2 秒失败一次——实测中转日志里能看到一台没刷新的
 * 手机连着刷了 45 行 `bad_protocol`，中转日志被冲垮，用户那边只是个转圈。
 *
 * `unknown_role` / `hello_required` 同理：那是客户端自己的 bug，重试一万次
 * 结果都一样。
 *
 * 共同特征是中转在关连接**之前**先发 error 帧，所以先标记终态，
 * onclose 里就不再排下一次重试。
 */
const TERMINAL_CODES = new Set([
  'locked',
  'room_not_found',
  'bad_key',
  'bad_protocol',
  'unknown_role',
  'hello_required',
])

/** localStorage 键前缀：验证码按 room 分键存，换房间自动失效。 */
const CODE_STORE_PREFIX = 'omp-remote-code:'
/**
 * sessionStorage 键前缀：手机身份按 room 分键存。
 *
 * 与密钥同级（标签页级、不落磁盘）：它的用途就是「断线重连后继续用同一个
 * 身份发命令」，活不过标签页正合适——关掉重开就是新的一次接入。
 */
const PHONE_ID_PREFIX = 'omp-remote-phone:'
/** sessionStorage 键前缀：房间密钥按 room 分键存，供页面刷新后回取。 */
const LINK_STORE_PREFIX = 'omp-remote-link:'

/**
 * 从当前地址解析房间与密钥。路径不匹配说明不是通过二维码进来的。
 *
 * 密钥来源按可信度排序:
 * 1) 启动瞬间捕获的原始 fragment(initialLinkFragment,扫码/打开链接那一刻
 *    的密钥)。桌面端「刷新二维码」轮换密钥但房间号不变,重扫新码必须用
 *    新的,所以它优先于 sessionStorage 里的旧密钥;
 * 2) 当前 location.hash——桌面 hash 路由接管后已把它归一化成 #/<key>,
 *    剥掉斜杠即可还原;
 * 3) sessionStorage——进入应用后 fragment 已被路由占用,页面刷新时的兜底
 *    (读取时同样归一化,顺带修复历史版本写入的带斜杠污染值)。
 *
 * 解析成功就把密钥从地址栏抹掉：它已经进了浏览器历史、书签和截图，
 * 而整个设计的前提就是「只有拿到这串的人才能进房间」。密钥由调用方
 * （RemoteTransport）留在内存里，不需要留在 URL 上。
 *
 * 抹掉之后页面刷新就拿不到 fragment 了，所以同时把密钥按 room 存进
 * sessionStorage——标签页级存储：刷新存活、关标签即清、不落磁盘，
 * 是「刷新不用重新扫码」能换到的最窄妥协。二维码刷新（换钥/换房）后
 * 旧密钥自然失效（bad_key），新扫码会写新键，不留垃圾。
 */
export function parseLink(): LinkInfo | null {
  const match = /^\/r\/([A-Za-z0-9_-]+)$/.exec(location.pathname)
  const room = match?.[1]
  if (!room) return null
  let key = extractLinkKey(initialLinkFragment) || extractLinkKey(location.hash)
  if (!key) {
    try {
      key = extractLinkKey(sessionStorage.getItem(`${LINK_STORE_PREFIX}${room}`) ?? '')
    } catch {
      // 隐私模式 / 存储被禁用：退回原行为，判定为无效链接
    }
  }
  if (!key) return null
  try {
    sessionStorage.setItem(`${LINK_STORE_PREFIX}${room}`, key)
    history.replaceState(null, '', location.pathname)
  } catch {
    // 某些环境下 replaceState 会被拦（跨域、file://）。抹不掉不是致命的，
    // 连接照常走，只是密钥会继续留在地址栏里
  }
  return { room, key, access: 'view' }
}

export class RemoteTransport {
  private socket: WebSocket | null = null
  private heartbeat: number | null = null
  private retry: number | null = null
  private attempt = 0
  private closedByUser = false
  /** 已收到终态错误（锁定 / 房间已销毁 / 链接不匹配），不再重连 */
  private terminal = false
  private link: LinkInfo | null
  /** 本次连接的内容密钥；只存内存，刷新后由新扫码/新握手重新建立。 */
  private contentSecret = ''
  /** 桌面公钥已收到、密钥封装已发送、等待 secret_ready。 */
  private wrapState: 'none' | 'sent' | 'ready' = 'none'
  /** 已接收的最大帧计数器；拒绝重放与乱序。 */
  private lastFrameCounter = 0n
  /** 加密/解密都是异步的，串行处理避免密文帧乱序。 */
  private writeQueue: Promise<void> = Promise.resolve()
  private readQueue: Promise<void> = Promise.resolve()
  private initialTabs: RemoteTab[] = []
  private readyNotified = false
  /** 本次握手实际带上的验证码（记住的或手输的）。hello_ok 后落盘。 */
  private pendingCode: string | null = null
  private readonly handlers: TransportHandlers

  // 参数属性语法（constructor(private x)）在 erasableSyntaxOnly 下不合法，
  // 因此显式声明后赋值。
  constructor(link: LinkInfo, handlers: TransportHandlers) {
    this.link = link
    this.handlers = handlers
  }

  connect(): void {
    this.closedByUser = false
    this.terminal = false
    this.wrapState = 'none'
    this.lastFrameCounter = 0n
    this.contentSecret = ''
    this.writeQueue = Promise.resolve()
    this.readQueue = Promise.resolve()
    this.initialTabs = []
    this.readyNotified = false
    this.open()
  }

  /**
   * 取本房间上次输对过的验证码（localStorage，按 room 分键）。
   *
   * 存本地而不是内存：页面刷新 / 重新打开都要能免重输。
   * 按 room 分键是因为刷新二维码就换了房间密钥，旧码对新房间没有意义。
   */
  private rememberedCode(): string {
    const link = this.link
    if (!link) return ''
    try {
      return localStorage.getItem(`${CODE_STORE_PREFIX}${link.room}`) ?? ''
    } catch {
      // 隐私模式 / 存储被禁用：退化成每次手输，功能不受影响
      return ''
    }
  }

  /** 验证码通过后落盘；bad_code 时清掉，避免下次重连继续带一个错码。 */
  private saveCode(code: string): void {
    const link = this.link
    if (!link) return
    try {
      if (code) localStorage.setItem(`${CODE_STORE_PREFIX}${link.room}`, code)
      else localStorage.removeItem(`${CODE_STORE_PREFIX}${link.room}`)
    } catch {
      /* 存不了就算了：最坏退回每次手输 */
    }
  }

  /**
   * 本房间上次拿到的手机身份。
   *
   * 重连时回传给 relay：桌面端的命令幂等收据按「身份 + 幂等键」建桶，
   * 换个身份就等于换台设备，断线重发会落进空桶而再次真实执行。
   */
  private rememberedPhoneId(): string {
    const link = this.link
    if (!link) return ''
    try {
      return sessionStorage.getItem(`${PHONE_ID_PREFIX}${link.room}`) ?? ''
    } catch {
      return ''
    }
  }

  /** 存下 relay 刚分配的身份。空值不写：避免把一次异常响应固化成身份。 */
  private savePhoneId(phoneId: string | undefined): void {
    const link = this.link
    if (!link || !phoneId) return
    try {
      sessionStorage.setItem(`${PHONE_ID_PREFIX}${link.room}`, phoneId)
    } catch {
      /* 存不了就每次都用 relay 新给的：幂等桶会退化，但不影响功能 */
    }
  }

  private open(): void {
    const link = this.link
    if (!link) return
    this.wrapState = 'none'
    this.readyNotified = false
    this.lastFrameCounter = 0n
    this.contentSecret = ''
    this.writeQueue = Promise.resolve()
    this.readQueue = Promise.resolve()
    this.initialTabs = []
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${scheme}//${location.host}/ws`

    this.handlers.onState(this.attempt === 0 ? 'connecting' : 'reconnecting', '')
    const socket = new WebSocket(url)
    this.socket = socket

    socket.onopen = () => {
      this.attempt = 0
      // 上次输对过的验证码直接带上：relay 的两步握手只对「没带码」的
      // 连接生效，带码即校验——重连（网络抖动、页面刷新）不再要求重输。
      // 码换过了会得到 bad_code，界面回到输入页，只消耗一次容错。
      const remembered = this.rememberedCode()
      this.pendingCode = remembered || null
      // 手机身份同样回带：桌面端按「身份 + 幂等键」给命令建幂等桶，
      // 换身份会让断线重发的命令落进空桶而再次真实执行（双提交/双进程）。
      // 旧 relay 不认识这个字段会直接忽略，不影响握手。
      const phoneId = this.rememberedPhoneId()
      socket.send(
        JSON.stringify({
          t: 'hello',
          // role 必填：中转靠它区分桌面端与手机端。漏了会被判成
          // unknown_role 直接断开，表现为「页面一直转圈、每秒重连一次」
          role: 'phone',
          room: link.room,
          key: link.key,
          protocol: PROTOCOL_VERSION,
          ...(remembered ? { code: remembered } : {}),
          ...(phoneId ? { phone_id: phoneId } : {}),
        }),
      )
    }

    socket.onmessage = (event) => {
      // 已被 movedTo / disconnect 换掉的旧连接：丢弃它的帧，别注入新会话
      if (this.socket !== socket) return
      let frame: PhoneInbound
      try {
        frame = JSON.parse(String(event.data)) as PhoneInbound
      } catch {
        return
      }
      this.handle(frame)
    }

    socket.onerror = () => {
      // onclose 紧随其后，状态在那里统一处理，避免两次报错文案打架
    }

    socket.onclose = (event) => {
      // 旧连接的收尾不能作用到新连接：movedTo 先 close 再 open，而 close 事件
      // 异步排队，跑到这里时 this.socket 往往已是新句柄——清空它会丢掉新连接的
      // 发送能力，并再排一次重连（同一房间两个 WebSocket，帧双份投递）。
      // 只拦「已被替换」：disconnect() 刻意把 this.socket 置空并靠这条 onclose
      // 通知界面进入已关闭态，null 时不能拦。
      if (this.socket !== null && this.socket !== socket) return
      this.clearHeartbeat()
      this.socket = null
      if (this.closedByUser) {
        this.handlers.onState('closed', '')
        return
      }
      // 终态错误已在 handle() 里报过，界面停在对应提示上。
      // 这里必须直接返回：排下一次重试会把「远程已停止」覆盖成
      // 「1 秒后重试」，用户看到的就不是终态了。
      if (this.terminal) return
      // 4003 = 链接已被刷新/顶掉，重连没有意义，交给界面提示重新扫码
      if (event.code === CLOSE_LINK_ROTATED) {
        this.handlers.onState('error', '链接已失效（可能已被刷新或被其他页面接管），请回到电脑端重新生成二维码')
        return
      }
      this.attempt += 1
      const delay = Math.min(1000 * 2 ** (this.attempt - 1), RECONNECT_MAX)
      this.handlers.onState('reconnecting', `${Math.round(delay / 1000)} 秒后重试`)
      this.retry = window.setTimeout(() => this.open(), delay)
    }
  }

  private handle(frame: PhoneInbound): void {
    switch (frame.t) {
      case 'need_code':
        // 没带码才走到这里，界面回到输入页
        this.handlers.onNeedCode(frame.attemptsLeft)
        break
      case 'bad_code':
        // 记住的码失效了（桌面端换了码）：立刻清掉，否则每次重连都白烧一次容错
        this.saveCode('')
        this.pendingCode = null
        this.handlers.onBadCode(frame.attemptsLeft, frame.message)
        break
      case 'hello_ok': {
        const socket = this.socket
        if (frame.public_key && socket) {
          void this.establishSecret(frame.public_key, socket)
        } else {
          this.handlers.onState('error', '桌面端未提供内容加密公钥，请更新桌面端后重新扫码')
          this.terminal = true
        }
        // 带对的码（记住的或刚手输的）在此刻才算验证通过，落盘供下次重连
        this.saveCode(this.pendingCode ?? '')
        // 身份落盘：下次重连回带同一个值，命令的幂等桶才接得上。
        // relay 不给（旧版本）时保留旧值——那是唯一还能对上的桶。
        this.savePhoneId(frame.phone_id ?? this.rememberedPhoneId())
        this.link = { ...this.link!, access: frame.access }
        this.initialTabs = frame.tabs ?? []
        this.startHeartbeat()
        break
      }
      case 'secret_ready':
        this.wrapState = 'ready'
        if (!this.readyNotified) {
          this.readyNotified = true
          this.handlers.onState('ready', '')
          this.handlers.onReady({ ...this.link!, access: this.link!.access }, this.initialTabs)
        }
        break
      case 'index':
        if (this.wrapState !== 'ready') return
        this.handlers.onIndex(frame.tabs ?? [], frame.sidebar)
        break
      case 'data':
        if (this.wrapState !== 'ready') return
        // 服务端公告由 relay 直接广播，不经过桌面加密；它不是会话内容。
        if (frame.tab === '__notice__') {
          this.handlers.onData(frame.tab, frame.payload)
          break
        }
        let counter: bigint
        try {
          counter = remoteFrameCounter(frame.payload)
        } catch {
          this.handlers.onState('error', '会话密文格式错误，请重新生成二维码')
          return
        }
        const secret = this.contentSecret
        const socket = this.socket
        this.readQueue = this.readQueue.then(async () => {
          if (socket !== this.socket || this.wrapState !== 'ready') return
          // 只接受严格递增的帧；须先经 AEAD 验签再推进游标，防止伪造密文污染计数器。
          if (counter <= this.lastFrameCounter) return
          const plain = await decryptRemoteFrame(frame.payload, secret)
          if (socket !== this.socket || this.wrapState !== 'ready') return
          if (counter <= this.lastFrameCounter) return
          this.lastFrameCounter = counter
          this.handlers.onData(frame.tab, plain)
        }).catch(() => {
          this.terminal = true
          this.handlers.onState('error', '会话密文校验失败，请重新生成二维码')
        })
        break
      case 'room_moved':
        // 房间搬走了：换新房号、用原密钥重连。relay 已校验过密钥匹配
        // （墓碑目标房间的 key 与手机手里的一致）才发这一帧，所以这里
        // 不需要重新校验，直接换号重开。
        this.movedTo(frame.room)
        break
      case 'error':
        // locked 是安全事件的终态：远程已被桌面端停掉，重连没有意义
        if (frame.code === 'locked') this.handlers.onLocked(frame.message)
        else this.handlers.onState('error', describeFailure(frame.code, frame.message))
        if (TERMINAL_CODES.has(frame.code)) this.terminal = true
        break
      case 'closed':
        // 桌面端断线 / 房间到期 / 中转退出：原因由 relay 给，直接转述
        this.handlers.onClosed(frame.reason)
        break
      case 'pong':
        break
      default:
        break
    }
  }

  private async establishSecret(publicKey: string, socket: WebSocket): Promise<void> {
    this.wrapState = 'sent'
    this.contentSecret = generateContentSecret()
    try {
      const wrapped = await wrapContentSecret(this.contentSecret, publicKey)
      if (socket !== this.socket) return
      this.send({ t: 'secret_envelope', secret: wrapped })
    } catch {
      if (socket !== this.socket) return
      this.handlers.onState('error', '内容密钥交换失败，请更新浏览器或桌面端后重试')
      this.terminal = true
      this.socket?.close()
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat()
    this.heartbeat = window.setInterval(() => {
      this.send({ t: 'ping' })
    }, HEARTBEAT_INTERVAL)
  }

  private clearHeartbeat(): void {
    if (this.heartbeat !== null) {
      window.clearInterval(this.heartbeat)
      this.heartbeat = null
    }
  }

  /** 往指定会话下发一行 omp NDJSON。返回是否进入发送队列；断线/未握手为 false。 */
  sendToTab(tab: string, payload: string): boolean {
    return this.send({ t: 'data', tab, payload })
  }

  /**
   * 请求桌面端恢复历史会话。只读链接下 relay 会拒（`read_only`），
   * 与 data 帧同一套权限——手机端不会给用户一个点了没反应的死入口。
   */
  requestSessionOpen(sessionId: string): void {
    this.send({ t: 'session_open', sessionId })
  }

  /** 请求桌面端在指定项目目录下新建会话。权限约束同 requestSessionOpen。 */
  requestSessionCreate(cwd: string): void {
    this.send({ t: 'session_create', cwd })
  }

  /** 请求切换对话模式。模式是渲染层概念，桌面端负责改提示词指令与引擎档位。 */
  requestSessionMode(sessionId: string, mode: string): void {
    this.send({ t: 'session_mode', sessionId, mode })
  }

  /**
   * 请求桌面端切换模型。与 session_mode 同型：桌面端跑与它自己选择器
   * 同一套逻辑（含思考档对齐与溢出压缩），手机不直接发 set_model——
   * 那会绕过这两步，之后每次提交都可能被 omp 拒。
   * 权限约束同 requestSessionOpen。
   */
  requestSessionModel(sessionId: string, selector: string): void {
    this.send({ t: 'session_model', sessionId, selector })
  }

  /** 请求更新项目标签。桌面端写 store 后由索引轮询推回，两端自然对齐。 */
  requestTagUpdate(cwd: string, tags: string[]): void {
    this.send({ t: 'tag_update', cwd, tags })
  }

  /**
   * 提交 6 位验证码。
   *
   * 只发一次、不自动重试：每次重试都在消耗桌面端的尝试次数，
   * 连点「发送」三次就能把用户的远程打死。
   */
  submitCode(code: string): void {
    // 记住它：hello_ok 之后才落盘，验证失败不会把错码存下来
    this.pendingCode = code.trim()
    this.send({ t: 'auth', code: code.trim() })
  }

  private send(frame: PhoneOutbound): boolean {
    if (frame.t === 'data' && this.wrapState !== 'ready') return false
    if (frame.t !== 'data') {
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send(JSON.stringify(frame))
        return true
      }
      return false
    }
    const socket = this.socket
    if (socket?.readyState !== WebSocket.OPEN) return false
    const secret = this.contentSecret
    this.writeQueue = this.writeQueue.then(async () => {
      if (socket !== this.socket || socket?.readyState !== WebSocket.OPEN) return
      const payload = await encryptRemoteFrame(frame.payload, secret)
      if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return
      socket.send(JSON.stringify({ t: 'data', tab: frame.tab, payload }))
    }).catch(() => {
      this.handlers.onState('error', '会话加密失败，请重新连接')
    })
    return true
  }

  disconnect(): void {
    this.closedByUser = true
    this.clearHeartbeat()
    if (this.retry !== null) {
      window.clearTimeout(this.retry)
      this.retry = null
    }
    this.socket?.close()
    this.socket = null
  }

  /**
   * 跳过退避，立刻重连。
   *
   * 只在「自动重连」态可用：用户看到「N 秒后重试」时往往刚把网络接回来，
   * 让他等 30 秒纯属浪费。终态错误（房间已销毁）不给这个入口——重连一百次
   * 也不会把房间变回来，只会把错误提示刷掉。
   */
  retryNow(): void {
    if (this.terminal || this.closedByUser) return
    // 重连态下 socket 已被 onclose 置空，只需取消退避定时器。
    // 不主动 close：那条路径会再排一次重试，形成两个并发连接。
    if (this.socket) return
    if (this.retry !== null) {
      window.clearTimeout(this.retry)
      this.retry = null
    }
    this.attempt = 0
    this.open()
  }

  /**
   * 房间搬走了：relay 说桌面端的旧房间已回收、新房已建好。
   *
   * 只改 `link.room`，密钥与验证码都不动——relay 已经校验过「手里的密钥
   * 等于新房子的密钥」才发这一帧（否则它回的是 room_not_found）。
   *
   * **存储要跟着搬家**：房间密钥与手机身份都按 room 分键存在
   * sessionStorage 里。只改内存中的 link.room 就刷新页面的话，
   * `parseLink()` 会按 URL 里的旧 room 去查密钥——查到的确实是旧 room 那条
   * （没迁移），于是连回已销毁的旧房间，重新跌进 room_not_found。
   * 所以这里把两条记录一并迁到新键，刷新后按新 room 查得到。
   *
   * 验证码**不迁**：它是按 room 存的一次性二次确认，新房间的码由桌面端
   * 面板重新显示，迁移过去反而会让手机拿着旧码去试新房间（bad_code，
   * 白耗一次容错）。
   *
   * 立即重连（不等退避）：这是链路自愈，不是故障重试，等 30 秒没有意义。
   */
  private movedTo(room: string): void {
    const next = room.trim()
    if (!next || !this.link || next === this.link.room) return
    const from = this.link.room
    this.link = { ...this.link, room: next }
    try {
      const key = sessionStorage.getItem(`${LINK_STORE_PREFIX}${from}`)
      if (key) sessionStorage.setItem(`${LINK_STORE_PREFIX}${next}`, key)
      const phone = sessionStorage.getItem(`${PHONE_ID_PREFIX}${from}`)
      if (phone) sessionStorage.setItem(`${PHONE_ID_PREFIX}${next}`, phone)
      // 地址栏也换：刷新时 parseLink() 读的是 location.pathname
      history.replaceState(null, '', `${location.pathname.replace(/\/r\/[A-Za-z0-9_-]+$/, '')}/r/${next}`)
    } catch {
      // 隐私模式 / replaceState 被拦：内存里的 link 已改，本次会话照常自愈；
      // 刷新会退回旧 room，由墓碑再兜一次。
    }
    if (this.retry !== null) {
      window.clearTimeout(this.retry)
      this.retry = null
    }
    this.attempt = 0
    this.clearHeartbeat()
    this.socket?.close()
    this.socket = null
    this.open()
  }
}

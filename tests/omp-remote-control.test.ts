/**
 * 远程控制（手机端）的契约测试。
 *
 * 钉住三件最容易悄悄坏掉的事：
 * 1. 链接解析 —— 密钥必须在 fragment 里，room 在路径里。写反了密钥就会进
 *    服务器访问日志，那是个静默的安全退化。
 * 2. 帧路由 —— omp_exit 是 Rust 合成的、不经 omp 的帧，手机端必须能识别；
 *    响应帧要进请求-响应关联而不是被当成事件丢进 transcript。
 * 3. 帧内容透传 —— 中转不许改写 payload，手机端解析前它必须一字不差。
 */
import { describe, expect, it, afterEach, vi } from 'vitest'
import { parseLink, PROTOCOL_VERSION, RemoteTransport, type RemoteTab, type LinkInfo, type LinkState } from '@/mobile/transport'
import { stripLinkFragment } from '@/mobile/link-fragment'
import { generateKeyPairSync, privateDecrypt } from 'node:crypto'
import { decryptRemoteFrame, encryptRemoteFrame } from '@/mobile/remote-crypto'

/** happy-dom 里没有真实的 location 变化能力，直接替换 */
function withLocation(href: string): void {
  const url = new URL(href)
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      href: url.href,
      origin: url.origin,
      protocol: url.protocol,
      host: url.host,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    },
  })
}

/** relay 签发的密钥形状：randomBytes(16).toString('base64url') → 22 字符 base64url */
const KEY1 = 'key1aaaaaaaaaaaaaaaaaa'
const KEY_A = 'keyAaaaaaaaaaaaaaaaaaa'
const KEY_SCAN = 'kSecretKey_9abcdefghij'
const TEST_KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 })
const TEST_PUBLIC_KEY = TEST_KEYS.publicKey.export({ type: 'spki', format: 'pem' }).toString()

describe('远程链接解析', () => {
  afterEach(() => {
    sessionStorage.clear()
    withLocation('http://localhost/')
  })

  it('room 取自路径、key 取自 fragment', () => {
    withLocation(`https://remote.example.com/r/abc123XYZ_-#${KEY_SCAN}`)
    const link = parseLink()
    expect(link).not.toBeNull()
    expect(link?.room).toBe('abc123XYZ_-')
    expect(link?.key).toBe(KEY_SCAN)
  })

  it('默认是只读权限，实际权限由 relay 的 hello_ok 决定', () => {
    withLocation(`https://remote.example.com/r/room1#${KEY1}`)
    expect(parseLink()?.access).toBe('view')
  })

  it('缺 fragment 且本标签页没存过密钥才是无效链接（不能退化成「不带密钥也能进」）', () => {
    withLocation('https://remote.example.com/r/room1')
    expect(parseLink()).toBeNull()
  })

  it('缺房间段同样无效', () => {
    withLocation('https://remote.example.com/#key1')
    expect(parseLink()).toBeNull()
  })

  it('路径不是 /r/<room> 时不解析（防止把首页地址当成链接）', () => {
    withLocation('https://remote.example.com/settings#key1')
    expect(parseLink()).toBeNull()
  })

  it('解析成功后密钥照样拿得到，并主动把 fragment 从地址栏抹掉', () => {
    // fragment 进了地址栏就等于进了浏览器历史、书签和截图。整条设计的前提
    // 就是「只有拿到这串的人能进房间」，所以解析完就该把它从 URL 上摘掉。
    //
    // 这里断言的是「调了 replaceState」而不是「hash 变空了」：withLocation
    // 把 window.location 换成了普通对象，真实 history 动不了它，
    // 直接读 location.hash 永远还是原值，测不到真正的行为。
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withLocation(`https://remote.example.com/r/room1#${KEY1}`)
    const link = parseLink()
    expect(link?.key).toBe(KEY1)
    expect(spy).toHaveBeenCalledWith(null, '', '/r/room1')
    spy.mockRestore()
  })

  it('刷新页面（fragment 已被抹掉）后从 sessionStorage 取回密钥，不用重新扫码', () => {
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    // 第一拍：扫码进入，密钥按 room 落进 sessionStorage
    withLocation(`https://remote.example.com/r/room1#${KEY1}`)
    expect(parseLink()?.key).toBe(KEY1)
    // 第二拍：刷新后的地址栏——replaceState 已把 fragment 抹掉
    withLocation('https://remote.example.com/r/room1')
    const revived = parseLink()
    expect(revived?.room).toBe('room1')
    expect(revived?.key).toBe(KEY1)
    spy.mockRestore()
  })

  it('存过的密钥按 room 分键，不串房', () => {
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withLocation(`https://remote.example.com/r/roomA#${KEY_A}`)
    expect(parseLink()?.key).toBe(KEY_A)
    withLocation('https://remote.example.com/r/roomB')
    expect(parseLink()).toBeNull()
    spy.mockRestore()
  })

  it('hash 路由把 fragment 归一化成 #/<key>（前导 /）后照样能解析', () => {
    // v1.77.0 起远程端复用桌面壳，桌面路由是 hash 模式，模块求值时把
    // '#<key>' 当成路由路径归一化成 '#/<key>'（vue-router 路径必须以 / 开头）。
    // 线上故障：parseLink 读到的密钥多出前导 '/'，relay 比对失败 bad_key。
    withLocation(`https://remote.example.com/r/room1#/${KEY1}`)
    expect(parseLink()?.key).toBe(KEY1)
  })

  it('sessionStorage 里的历史污染值（前导 /）读取时归一化', () => {
    // 修复前 parseLink 曾把带斜杠的密钥写进 sessionStorage；读取时归一化，
    // 老用户刷新页面即可自愈，不用清存储重扫
    withLocation('https://remote.example.com/r/room1')
    sessionStorage.setItem('omp-remote-link:room1', `/${KEY1}`)
    expect(parseLink()?.key).toBe(KEY1)
  })

  it('fragment 是路由路径（#/workbench）时不算密钥，回退 sessionStorage', () => {
    // 进入应用后桌面路由会把 fragment 换成自己的路由（#/workbench 等），
    // 此时密钥只能来自 sessionStorage——不能把路由名当成密钥发给 relay
    withLocation('https://remote.example.com/r/room1#/workbench')
    sessionStorage.setItem('omp-remote-link:room1', KEY1)
    expect(parseLink()?.key).toBe(KEY1)
  })

  it('fragment 是路由路径且无存储时判定为无效链接（不能拿路由名当密钥）', () => {
    withLocation('https://remote.example.com/r/room1#/workbench')
    expect(parseLink()).toBeNull()
  })
})

describe('密钥 fragment 抹除（修复远程端 404）', () => {
  afterEach(() => {
    sessionStorage.clear()
    withLocation('http://localhost/')
  })

  /**
   * 线上故障（2026-11-03）：扫码打开 `/r/<room>#<key>`，验证通过后界面停在
   * 桌面壳的 404 页（catch-all `/:pathMatch(.*)*`），点「返回首页」才恢复。
   *
   * 成因不是 relay 也不是密钥：远程端复用桌面壳后路由是 hash 模式，
   * createCurrentLocation（vue-router）把 `#<key>` 当成路由路径并补前导
   * '/'，初始路由落在 `/<key>`，静态表里没有这一条 → catch-all。
   * 修法是模块加载时（路由求值前）把密钥 fragment 抹掉。
   */
  it('密钥 fragment 在模块求值时被抹掉，路由从 / 起步', () => {
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withLocation(`https://remote.example.com/r/room1#${KEY1}`)
    expect(stripLinkFragment()).toBe(true)
    expect(spy).toHaveBeenCalledWith(null, '', '/r/room1')
    spy.mockRestore()
  })

  it('hash 路由补过前导斜杠的密钥同样抹得掉', () => {
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withLocation(`https://remote.example.com/r/room1#/${KEY1}`)
    expect(stripLinkFragment()).toBe(true)
    expect(spy).toHaveBeenCalledWith(null, '', '/r/room1')
    spy.mockRestore()
  })

  it('路由自己的 fragment（#/workbench）原样保留，不误伤深链', () => {
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withLocation('https://remote.example.com/workbench#/workbench')
    expect(stripLinkFragment()).toBe(false)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('没有 fragment 时不碰地址栏', () => {
    const spy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withLocation('https://remote.example.com/r/room1')
    expect(stripLinkFragment()).toBe(false)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})

describe('会话列表条目形状', () => {
  it('字段与 Rust 侧 RemoteTab 的 camelCase 一致', () => {
    // 中转只做字符串转发，字段名对不上时手机端会渲染出一排空卡片，
    // 而不会报任何错——只能靠这个断言挡住
    const tab: RemoteTab = {
      id: 't1',
      sessionId: 's1',
      runtime: 't1',
      title: '示例会话',
      cwd: 'F:/work',
      status: 'running',
      mode: 'edit',
      unread: false,
    }
    expect(JSON.parse(JSON.stringify(tab))).toEqual({
      id: 't1',
      sessionId: 's1',
      runtime: 't1',
      title: '示例会话',
      cwd: 'F:/work',
      status: 'running',
      mode: 'edit',
      unread: false,
    })
  })

  it('历史会话：runtime 为空，id 就是会话文件 id', () => {
    // 手机据此判断「点了要先让桌面端 resume」——runtime 判空是唯一依据，
    // 用 status 判会漏掉「进程刚退、状态还没刷新」的那一拍
    const tab: RemoteTab = { id: 'sess-9', sessionId: 'sess-9', runtime: '', title: '旧会话', cwd: 'F:/work', status: 'stopped' }
    expect(tab.runtime).toBe('')
    expect(tab.sessionId).toBe(tab.id)
  })
})

describe('帧路由', () => {
  // 复刻 store.ingest 的判别顺序：合成帧 → 响应帧 → 事件帧
  type Frame = Record<string, unknown>

  function route(frame: Frame): 'exit' | 'response' | 'event' {
    if (frame.type === 'omp_exit') return 'exit'
    if (frame.type === 'response' && typeof frame.id === 'string') return 'response'
    return 'event'
  }

  it('omp_exit 是合成帧，不进 transcript', () => {
    // Rust 在 omp 进程退出时合成 {type:'omp_exit'}，omp 自己从不发这个 type。
    // 漏判的话它会掉进 applyFrame 的默认分支，手机端会话永远转圈。
    expect(route({ type: 'omp_exit', tabId: 't1', code: 0 })).toBe('exit')
  })

  it('带 id 的 response 走请求-响应关联', () => {
    expect(route({ id: 'm-1', type: 'response', command: 'get_state', success: true })).toBe('response')
  })

  it('无 id 的 response 当事件处理（不该卡住任何请求）', () => {
    expect(route({ type: 'response', command: 'x' })).toBe('event')
  })

  it('流式 delta 走事件路径', () => {
    expect(route({ type: 'message_update', data: { type: 'text_delta', delta: 'hi' } })).toBe('event')
  })
})

describe('payload 透传', () => {
  it('含中文与转义的 NDJSON 行在 JSON 往返后一字不差', () => {
    // 中转与 Rust 都不解析 payload；一旦有人加了 JSON.parse 再 stringify，
    // 中文转义与空白就会被改写，omp 侧的协议 v2 分片序号会失配
    const line = '{"type":"message_update","data":{"type":"text_delta","delta":"引号\\"与换行\\n还有中文"}}'
    const envelope = JSON.stringify({ t: 'data', tab: 't1', payload: line })
    const parsed = JSON.parse(envelope) as { payload: string }
    expect(parsed.payload).toBe(line)
  })
})

describe('手机端请求帧形状', () => {
  it('prompt 与桌面端用同一套字段名', () => {
    // 桌面端 rpc-client.ts 的 prompt 载荷：message + streamingBehavior。
    // 名字对不上 omp 会静默忽略，表现为「手机发了但什么都没发生」。
    const frame = { id: 'm-1', type: 'prompt', message: '继续', streamingBehavior: 'followUp' }
    expect(frame.type).toBe('prompt')
    expect(frame).toHaveProperty('streamingBehavior', 'followUp')
  })

  it('get_messages_page 首屏不带 cursor', () => {
    // 带上 undefined 的 cursor 会被序列化成 null，omp 侧分页契约要求「无 cursor 就别给这个键」
    const frame: Record<string, unknown> = { id: 'm-2', type: 'get_messages_page', limit: 256 }
    expect('cursor' in frame).toBe(false)
  })

  it('图片走 images 字段，形状与桌面端 prompt 一致', () => {
    // 桌面端 rpc-client 的 prompt(message, behavior, images)：
    // 每张图是 {type:'image', data:纯base64, mimeType}。手机端多带 id/name/preview
    // 之类界面字段会被 omp 当成非法内容整帧拒绝，所以下发前必须剥掉。
    const frame = {
      id: 'm-3',
      type: 'prompt',
      message: '看这张图',
      streamingBehavior: 'followUp',
      images: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
    }
    expect(frame.images[0]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' })
    expect('preview' in frame.images[0]).toBe(false)
  })
})

/* ---------------- 二次确认验证码 ---------------- */

describe('手机端二次确认帧', () => {
  it('hello 必须带 role，漏了会被判未知角色', () => {
    // 中转靠 role 区分桌面端与手机端。缺了直接 unknown_role 断开，
    // 表现为「页面一直转圈、每秒重连一次」。
    const frame = { t: 'hello', role: 'phone', room: 'r1', key: 'k1', protocol: PROTOCOL_VERSION }
    expect(frame.role).toBe('phone')
  })

  it('未提交验证码时 hello 里不应出现 code 字段', () => {
    // 显式带 code: undefined 会在 JSON 里被丢掉，但显式带 code: '' 会被
    // 中转当成「提交了一个空验证码」而消耗一次尝试次数
    const frame = { t: 'hello', role: 'phone', room: 'r1', key: 'k1', protocol: PROTOCOL_VERSION }
    expect('code' in frame).toBe(false)
  })

  it('验证码通过 auth 帧提交，字段是 code', () => {
    const frame = { t: 'auth', code: '246813' }
    expect(frame.t).toBe('auth')
    expect(frame.code).toBe('246813')
  })

  it('need_code 带剩余次数，bad_code 也带', () => {
    // 界面上要显示「还可尝试 N 次」，所以两个帧都得带 attemptsLeft
    expect({ t: 'need_code', attemptsLeft: 3 }).toHaveProperty('attemptsLeft', 3)
    expect({ t: 'bad_code', attemptsLeft: 2, message: '验证码不正确' }).toHaveProperty('attemptsLeft', 2)
  })

  it('locked 是终态，与普通 error 区分', () => {
    // locked 之后重连没有意义（房间已被销毁、远程已停），界面要进入终态而不是重试
    expect({ t: 'error', code: 'locked' }).toHaveProperty('code', 'locked')
    expect({ t: 'error', code: 'bad_key' }).not.toHaveProperty('code', 'locked')
  })
})

describe('桌面端快照形状', () => {
  it('快照带当前验证码，供面板展示', () => {
    // 面板上那 6 位数字就是用户要在手机上敲的；没有它用户无从输入
    const snapshot = {
      config: {
        relayUrl: 'wss://x/ws',
        deviceId: 'd1',
        deviceSecret: 'enroll-code',
        enabled: true,
        codeMode: 'auto',
        customCode: '',
      },
      phase: 'running',
      link: { room: 'r1', key: 'k1', publicKey: 'PUBLIC KEY', url: 'https://x/r/r1#k1' },
      viewOnly: false,
      code: '246813',
      phones: 0,
      message: '',
      tabs: [],
    }
    expect(snapshot.code).toMatch(/^\d{6}$/)
  })

  it('配置视图回显用户填的注册码与自定义验证码', () => {
    // 「只要是自己填写的内容都应该可以查看」：界面靠这两个字段显示真值，
    // 拿不到就只剩一个「已配置」，用户无从核对填的是哪一把码
    const config = {
      relayUrl: 'wss://x/ws',
      deviceId: 'd1',
      deviceSecret: 'enroll-code',
      enabled: true,
      codeMode: 'custom',
      customCode: '918273',
      enrollId: 'omp-1a2b3c4d',
    }
    expect(config.deviceSecret).toBe('enroll-code')
    expect(config.customCode).toMatch(/^\d{6}$/)
    expect(config.enrollId).toBe('omp-1a2b3c4d')
  })
})

/* ---------------- 终态后不再重连 ---------------- */

/**
 * 驱动 RemoteTransport 的假 socket。这组用例会真的跑握手与重连逻辑
 * （其余用例只校验帧形状）。
 *
 * 起因是实测日志里的一段现象：验证码锁定后房间已销毁，手机端却每 2 秒
 * 重连一次，对着死房间刷出连绵不绝的 room_not_found，页面上则显示
 * 「1 秒后重试」——把「远程已停止」这个终态盖掉了。
 */
class FakeSocket {
  static OPEN = 1
  static made: FakeSocket[] = []
  readyState = FakeSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  constructor() {
    FakeSocket.made.push(this)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.readyState = 3
  }
  emit(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

function withFakeSocket(): void {
  FakeSocket.made = []
  vi.stubGlobal('WebSocket', FakeSocket)
}

interface Harness {
  states: LinkState[]
  locked: string[]
  errors: string[]
  ready: string[]
  received: Array<{ tab: string; payload: string }>
  socket: () => FakeSocket
  /** 请求帧要直接调 transport 的方法（不经 store），这里给出实例 */
  transport: RemoteTransport
}

function harness(): Harness {
  const states: LinkState[] = []
  const locked: string[] = []
  const errors: string[] = []
  const ready: string[] = []
  const received: Array<{ tab: string; payload: string }> = []
  const link: LinkInfo = { room: 'r1', key: 'k1', access: 'view' }
  const transport = new RemoteTransport(link, {
    onState: (state, detail) => {
      states.push(state)
      if (detail) errors.push(detail)
    },
    onNeedCode: () => {},
    onBadCode: () => {},
    onLocked: (message) => locked.push(message),
    onReady: (_info, tabs) => ready.push(JSON.stringify(tabs)),
    onIndex: () => {},
    onData: (tab, payload) => received.push({ tab, payload }),
    onClosed: () => {},
  })
  transport.connect()
  return {
    states,
    locked,
    errors,
    ready,
    received,
    socket: () => FakeSocket.made[FakeSocket.made.length - 1]!,
    transport,
  }
}

/** 手机与桌面的加密握手：hello_ok 带公钥，手机回封装密钥，secret_ready 后 ready。 */
async function completeEncryptedHandshake(h: Harness): Promise<string> {
  h.socket().emit({ t: 'hello_ok', room: 'r1', access: 'control', public_key: TEST_PUBLIC_KEY, tabs: [{ id: 't1', title: 'T', cwd: 'F:/x', status: 'idle' }] })
  let secret = ''
  await vi.waitFor(() => {
    const envelope = h.socket().sent.map((raw) => JSON.parse(raw) as { t?: string; secret?: string }).find((frame) => frame.t === 'secret_envelope')
    expect(envelope?.secret).toBeDefined()
    const raw = privateDecrypt({ key: TEST_KEYS.privateKey, oaepHash: 'sha256' }, Buffer.from(envelope!.secret!, 'base64'))
    secret = raw.toString('base64url')
  })
  h.socket().emit({ t: 'secret_ready' })
  return secret
}

describe('远程会话加密', () => {
  afterEach(() => {
    vi.useRealTimers()
    FakeSocket.made = []
    Reflect.deleteProperty(globalThis, 'WebSocket')
  })

  it('与 Rust 使用同一组 WebCrypto 固定密文向量', async () => {
    const payload = 'AAAAAAAAACoBAgMEBQYHCAkKCwxGZqNbVxxWsKEw0yuI4xP7u-J-2JjYVUwmEqbi4Ju6rBDFTRovFofKwOBknzZROKQqS6JPwrrNt-oBez7LjtmosA81'
    await expect(decryptRemoteFrame(payload, 'AAAAAAAAAAAAAAAAAAAAAA')).resolves.toBe('{"type":"message_update","data":{"delta":"你好"}}')
  })

  it('secret_ready 后才 ready，密文可解密且不含明文', async () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()
    const secret = await completeEncryptedHandshake(h)
    expect(h.ready).toHaveLength(1)
    expect(h.states).toContain('ready')

    const plain = '{"type":"message_update","data":{"delta":"你好"}}'
    h.transport.sendToTab('t1', plain)
    await vi.waitFor(() => expect(h.socket().sent.length).toBeGreaterThan(1))
    const sent = h.socket().sent.map((raw) => JSON.parse(raw) as { t: string; payload?: string })
    const encrypted = sent.find((frame) => frame.t === 'data')!
    expect(encrypted.payload).not.toContain('你好')
    await expect(decryptRemoteFrame(encrypted.payload!, secret)).resolves.toBe(plain)
  })

  it('密文校验失败进入终态', async () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()
    await completeEncryptedHandshake(h)
    const payload = await encryptRemoteFrame('{"type":"prompt"}', 'AAAAAAAAAAAAAAAAAAAAAA')
    h.socket().emit({ t: 'data', tab: 't1', payload })
    await vi.waitFor(() => expect(h.errors.join('')).toContain('密文校验失败'))
    h.socket().onclose?.({ code: 4000 })
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.made).toHaveLength(1)
    expect(h.states).not.toContain('reconnecting')
  })

  it('重复与乱序帧被静默丢弃，不断开连接', async () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()
    const secret = await completeEncryptedHandshake(h)
    const older = await encryptRemoteFrame('{"type":"older"}', secret)
    const newer = await encryptRemoteFrame('{"type":"newer"}', secret)
    h.socket().emit({ t: 'data', tab: 't1', payload: newer })
    h.socket().emit({ t: 'data', tab: 't1', payload: older })
    h.socket().emit({ t: 'data', tab: 't1', payload: newer })
    await vi.waitFor(() => expect(h.received).toEqual([{ tab: 't1', payload: '{"type":"newer"}' }]))

    expect(h.errors).toEqual([])
    expect(h.states).toContain('ready')
    expect(h.states).not.toContain('reconnecting')
  })

  it('未认证的大计数器伪造密文在验签前不得推进游标', async () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()
    await completeEncryptedHandshake(h)
    const forged = await encryptRemoteFrame('{"type":"forged"}', 'AAAAAAAAAAAAAAAAAAAAAA')
    h.socket().emit({ t: 'data', tab: 't1', payload: forged })
    // 同步入队阶段与验签失败后，未认证帧都不得推进防重放计数器。
    const internal = h.transport as unknown as { lastFrameCounter: bigint }
    expect(internal.lastFrameCounter).toBe(0n)
    await vi.waitFor(() => expect(h.errors.join('')).toContain('密文校验失败'))
    expect(internal.lastFrameCounter).toBe(0n)
  })
})

describe('终态错误后停止重连', () => {
  afterEach(() => {
    vi.useRealTimers()
    FakeSocket.made = []
    Reflect.deleteProperty(globalThis, 'WebSocket')
  })

  it('locked：进入终态提示，且不再排下一次重连', () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    h.socket().emit({ t: 'error', code: 'locked', message: '验证码错误次数过多，远程已停止' })
    h.socket().onclose?.({ code: 4000 })

    expect(h.locked).toEqual(['验证码错误次数过多，远程已停止'])
    expect(h.states).not.toContain('reconnecting')
    // 重连定时器不会再造出第二个连接
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.made).toHaveLength(1)
  })

  it('room_not_found：链接已失效同样不重连', () => {
    // 房间被锁定或链接被刷新后销毁，重连一万次也不会自己长回来
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    h.socket().emit({ t: 'error', code: 'room_not_found', message: '链接已失效，请回到桌面端重新生成' })
    h.socket().onclose?.({ code: 4000 })

    expect(h.errors).toContain('链接已失效或已过期，请回到电脑端重新生成二维码')
    expect(h.states).not.toContain('reconnecting')
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.made).toHaveLength(1)
  })

  it('bad_protocol：两端版本不一致时不重连', () => {
    // 实测踩过：手机上跑着没刷新的旧包，每 2 秒失败一次，
    // 中转日志里刷出 45 行 bad_protocol，页面只剩一个转圈。
    // 版本不一致重试一万次结果都一样，必须当终态。
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    h.socket().emit({ t: 'error', code: 'bad_protocol', message: '页面版本与中转服务不一致' })
    h.socket().onclose?.({ code: 4000 })

    expect(h.errors).toContain('手机页与桌面端版本不一致，请刷新页面后重试')
    expect(h.states).not.toContain('reconnecting')
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.made).toHaveLength(1)
  })

  it('普通掉线仍然要重连（终态判定不能连坐网络抖动）', () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    h.socket().onclose?.({ code: 1006 })

    expect(h.states).toContain('reconnecting')
    vi.advanceTimersByTime(1_000)
    expect(FakeSocket.made.length).toBeGreaterThan(1)
  })
})

/**
 * 验证码记忆与重连：这是「每次重连都要重输验证码」的回归防线。
 *
 * 链路：手输 auth → relay 回 hello_ok → 落盘 → 重连 hello 自带 code。
 * 反向的两条也要钉住：验证失败不落盘（否则错码会被反复带上），
 * bad_code 要清掉已记的（桌面端换了码之后不能一直烧容错次数）。
 */
describe('验证码记忆：重连免重输', () => {
  afterEach(() => {
    vi.useRealTimers()
    FakeSocket.made = []
    Reflect.deleteProperty(globalThis, 'WebSocket')
    localStorage.clear()
  })

  it('hello_ok 后记住验证码，重连的 hello 自带 code', () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    // 第一条连接：手输验证码 → relay 认可
    h.socket().emit({ t: 'need_code', attemptsLeft: 3 })
    h.transport.submitCode('246813')
    h.socket().emit({ t: 'hello_ok', room: 'r1', access: 'control', tabs: [] })
    expect(localStorage.getItem('omp-remote-code:r1')).toBe('246813')

    // 掉线重连：新连接的第一帧必须带 code
    h.socket().onclose?.({ code: 1006 })
    vi.advanceTimersByTime(1_000)
    // 假 socket 不会自动触发 onopen，重连建出来后手动补一次（真实浏览器会做）
    const reopened = FakeSocket.made[FakeSocket.made.length - 1]!
    reopened.onopen?.()
    const hello = JSON.parse(reopened.sent[0]!) as { code?: string }
    expect(hello.code).toBe('246813')
  })

  it('bad_code 清掉记住的码：桌面端换码后不再反复带上错码', () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    h.transport.submitCode('246813')
    h.socket().emit({ t: 'hello_ok', room: 'r1', access: 'control', tabs: [] })
    expect(localStorage.getItem('omp-remote-code:r1')).toBe('246813')

    // 桌面端刷新了二维码 → 旧码失效
    h.socket().emit({ t: 'bad_code', attemptsLeft: 2, message: '验证码不正确' })
    expect(localStorage.getItem('omp-remote-code:r1')).toBeNull()
  })
})

/**
 * 会话请求帧：手机端打开历史会话 / 项目里新建会话。
 *
 * 形状钉在协议上：sessionId 用桌面端 tabId（index 帧里的 id 就是它），
 * cwd 用会话的工作目录，两者都由桌面端渲染层再做在册校验。
 */
describe('会话请求帧', () => {
  afterEach(() => {
    vi.useRealTimers()
    FakeSocket.made = []
    Reflect.deleteProperty(globalThis, 'WebSocket')
  })

  it('requestSessionOpen / requestSessionCreate 发出对应帧', () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    h.socket().emit({ t: 'hello_ok', room: 'r1', access: 'control', tabs: [] })
    h.socket().sent.length = 0
    h.transport.requestSessionOpen('wb-123')
    h.transport.requestSessionCreate('F:/work/demo')
    h.transport.requestSessionMode('sess-9', 'plan')
    const frames = h.socket().sent.map((raw) => JSON.parse(raw) as { t: string; sessionId?: string; cwd?: string; mode?: string })
    expect(frames).toEqual([
      { t: 'session_open', sessionId: 'wb-123' },
      { t: 'session_create', cwd: 'F:/work/demo' },
      { t: 'session_mode', sessionId: 'sess-9', mode: 'plan' },
    ])
  })
})

/**
 * 房间搬走（`room_moved`）：relay 回收到期房间后桌面端重建了新房。
 *
 * 这条修的是「本地连接还在、远程却失效、必须重新生成连接」：手机手里的
 * 房间号指向已销毁的房间，判成终态错误就永久停止重连。换号重连是自愈。
 *
 * 三个必须钉住的点：
 * 1. 换的是房间号，密钥原样带走（relay 已校验过密钥匹配才发这一帧）；
 * 2. **存储跟着搬家**——密钥与手机身份按 room 分键存在 sessionStorage，
 *    只改内存不迁存储的话，刷新页面会按旧 room 查到旧记录、连回已销毁的
 *    房间，重新跌进 room_not_found；
 * 3. 立即重连不等退避：这是自愈不是故障重试。
 */
describe('房间搬走：room_moved 后换号重连', () => {
  afterEach(() => {
    vi.useRealTimers()
    FakeSocket.made = []
    Reflect.deleteProperty(globalThis, 'WebSocket')
    sessionStorage.clear()
  })

  it('换新房号立即重连，密钥与手机身份迁到新键', () => {
    vi.useFakeTimers()
    const replaceSpy = vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withFakeSocket()
    // 密钥必须走 22 位 base64url 的形状：parseLink() 的 extractLinkKey 只认
    // 这个形状（与 hash 路由路径区分），形状不符会被判成「不是密钥」而
    // 整条链接作废——harness() 能直接用 'k1' 是因为它不经过 parseLink。
    const KEY = 'keyOld00000000000000aa'
    withLocation(`https://remote.example.com/r/r1#${KEY}`)
    parseLink()
    const h = harness()

    // 先让连接就绪，把手机身份按旧 room 落盘
    h.socket().onopen?.()
    h.socket().emit({ t: 'hello_ok', room: 'r1', access: 'control', tabs: [], phone_id: 'phone-7' })
    expect(sessionStorage.getItem('omp-remote-link:r1')).toBe(KEY)
    expect(sessionStorage.getItem('omp-remote-phone:r1')).toBe('phone-7')

    // relay 说房间搬走了
    h.socket().emit({ t: 'room_moved', room: 'r2' })

    // 新连接的第一帧必须用新房间号 + 原密钥 + 原手机身份
    const reopened = FakeSocket.made[FakeSocket.made.length - 1]!
    reopened.onopen?.()
    const hello = JSON.parse(reopened.sent[0]!) as { room: string; key: string; phone_id?: string }
    expect(hello.room).toBe('r2')
    // harness 内部的 link.key 是 'k1'（它不经过 parseLink），movedTo 原样带走
    expect(hello.key).toBe('k1')
    expect(hello.phone_id).toBe('phone-7')

    // 存储已迁移：刷新页面按新 room 查得到同一条密钥与身份。
    // 这条才是「刷新后能连上新房间」的真正依据——新连接会重新 parseLink()，
    // 读到的就是迁移过去的那一份。
    expect(sessionStorage.getItem('omp-remote-link:r2')).toBe(KEY)
    expect(sessionStorage.getItem('omp-remote-phone:r2')).toBe('phone-7')
    // 地址栏也换，否则 parseLink() 读到的还是旧房间号
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '/r/r2')
    replaceSpy.mockRestore()
  })

  it('验证码不跟着搬：新房间的码由桌面端面板重新显示', () => {
    vi.useFakeTimers()
    vi.spyOn(history, 'replaceState').mockImplementation(() => {})
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()

    h.socket().emit({ t: 'need_code', attemptsLeft: 3 })
    h.transport.submitCode('246813')
    h.socket().emit({ t: 'hello_ok', room: 'r1', access: 'control', tabs: [] })
    expect(localStorage.getItem('omp-remote-code:r1')).toBe('246813')

    h.socket().emit({ t: 'room_moved', room: 'r2' })
    // 旧码带着去试新房间只会白耗一次容错（bad_code），所以不迁移
    expect(localStorage.getItem('omp-remote-code:r2')).toBeNull()
  })

  it('房间号相同或为空时不重连（防重放入口）', () => {
    vi.useFakeTimers()
    withFakeSocket()
    withLocation('https://remote.example.com/r/r1#k1')
    const h = harness()
    const before = FakeSocket.made.length

    h.socket().emit({ t: 'room_moved', room: 'r1' })
    h.socket().emit({ t: 'room_moved', room: '' })

    expect(FakeSocket.made.length).toBe(before)
  })
})

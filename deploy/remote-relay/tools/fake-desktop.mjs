/**
 * 端到端验证用的假桌面端：连上 relay、开房间、应答手机端的 RPC，
 * 并推送一段模拟的流式会话内容。用于在真浏览器里验证手机页的完整链路。
 *
 * 不是产品代码，只在手工验证时跑。
 */
import { WebSocket } from 'ws'
import { generateKeyPairSync, privateDecrypt, webcrypto } from 'node:crypto'

// 同样 trim：CMD 的 `set X=v && node ...` 会把值设成 "v "，
// 不 trim 会和 relay 侧对不上，握手报「密钥不匹配」且看不出原因。
const env = (name, fallback = '') => String(process.env[name] ?? fallback).trim()

const SECRET = env('DEVICE_SECRET', 'e2e-secret')
const URL = env('RELAY_URL', 'ws://127.0.0.1:8787/ws')
// 留空 = 不设二次验证码（等价于旧行为）；设成 6 位数字 = 开启验证
const CODE = env('ROOM_CODE')
const DEVICE_ID = env('DEVICE_ID', 'e2e-desktop')

/**
 * relay 侧签发的设备密钥。拿到后重连就走快路径，不必再发注册码——
 * 和真桌面端的行为一致，否则这个工具测不出「快路径」这条路径。
 */
let deviceKey = ''
const contentKeys = generateKeyPairSync('rsa', { modulusLength: 2048 })
const publicKey = contentKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
let contentSecret = ''
let counter = 0n
let writeQueue = Promise.resolve()

function framePayload(frame) {
  const plain = typeof frame.payload === 'string' ? frame.payload : JSON.stringify(frame.payload)
  if (frame.tab === '__notice__') return plain
  return encryptFrame(plain)
}

async function encryptFrame(plain) {
  const rawSecret = Buffer.from(contentSecret, 'base64url')
  const key = await webcrypto.subtle.importKey('raw', Buffer.concat([rawSecret, rawSecret]), 'AES-GCM', false, ['encrypt'])
  const prefix = Buffer.alloc(8)
  const micros = BigInt(Date.now()) * 1000n
  counter = micros > counter ? micros : counter + 1n
  prefix.writeBigUInt64BE(counter)
  const nonce = webcrypto.getRandomValues(new Uint8Array(12))
  const sealed = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: prefix, tagLength: 128 }, key, Buffer.from(plain))
  return Buffer.concat([prefix, nonce, Buffer.from(sealed)]).toString('base64url')
}

async function decryptFrame(payload) {
  const raw = Buffer.from(payload, 'base64url')
  if (raw.length < 36) throw new Error('密文长度非法')
  const prefix = raw.subarray(0, 8)
  const nonce = raw.subarray(8, 20)
  const sealed = raw.subarray(20)
  const rawSecret = Buffer.from(contentSecret, 'base64url')
  const key = await webcrypto.subtle.importKey('raw', Buffer.concat([rawSecret, rawSecret]), 'AES-GCM', false, ['decrypt'])
  const opened = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: prefix, tagLength: 128 }, key, sealed)
  return Buffer.from(opened).toString('utf8')
}

const socket = new WebSocket(URL)
const send = (o) => {
  if (o.t === 'data') {
    writeQueue = writeQueue.then(async () => {
      if (socket.readyState !== WebSocket.OPEN) return
      if (!contentSecret) throw new Error('内容密钥尚未建立')
      const payload = await framePayload(o)
      socket.send(JSON.stringify({ ...o, payload }))
    }).catch((error) => {
      console.error('加密下行帧失败：', error.message)
    })
    return
  }
  socket.send(JSON.stringify(o))
}

socket.on('open', () => {
  send({
    t: 'hello',
    device_id: DEVICE_ID,
    protocol: 3,
    meta: 'e2e',
    ...(deviceKey ? { key: deviceKey } : { enroll: SECRET }),
  })
})

let roomLink = null


/**
 * 手机端头部两项（模型 / 思考等级）在 get_state 快照里的当前值。
 * 切换命令改这两个变量，用来验证「切换后状态真的变了」而不是只回了个 ok。
 */
let modelSwitch = { provider: 'zhipu-coding-plan', modelId: 'glm-5.2' }
let thinkingLevel = 'medium'

/** 下发一条工具审批请求（select，与引擎审批形状一致）。 */
function sendApproval(tab) {
  send({
    t: 'data',
    tab,
    payload: JSON.stringify({
      type: 'extension_ui_request',
      id: 'ui-approve-1',
      method: 'select',
      title: '权限请求',
      message: 'Allow tool: bash\nReason: 需要执行构建命令\nCommand: pnpm build',
      options: ['Approve', 'Deny'],
    }),
  })
}


/** 下发一条 ask 批量问答（多问题 + 推荐项 + 多选）。 */
function sendAsk(tab) {
  send({
    t: 'data',
    tab,
    payload: JSON.stringify({
      type: 'extension_ui_request',
      id: 'ui-ask-1',
      method: 'ask',
      title: '需要你决定',
      message: '这次改动的影响范围？',
      questions: [
        {
          id: 'q1',
          header: '范围',
          question: '改动要覆盖哪些地方？',
          options: [{ label: '仅手机端' }, { label: '桌面端同步' }, { label: '两端都改' }],
          multi: true,
        },
        {
          id: 'q2',
          question: '是否同步更新文档？',
          options: [{ label: '是' }, { label: '否' }],
          recommended: 0,
        },
      ],
    }),
  })
}

/** 下发一条 input 请求（回一个 text 型通知，确认流程走通）。 */
function sendInput(tab) {
  send({
    t: 'data',
    tab,
    payload: JSON.stringify({
      type: 'extension_ui_request',
      id: 'ui-input-1',
      method: 'input',
      title: '需要补充信息',
      message: '请填写要重定向的路径：',
    }),
  })
}

/** 下发一张 1×1 PNG（base64），验证手机端图片直出。 */
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

socket.on('message', (raw) => {
  void (async () => {
  const frame = JSON.parse(raw.toString())

  if (frame.t === 'secret_envelope') {
    const secret = privateDecrypt({ key: contentKeys.privateKey, oaepHash: 'sha256' }, Buffer.from(frame.secret, 'base64'))
    contentSecret = secret.toString('base64url')
    counter = 0n
    send({ t: 'secret_ready' })
    console.log('CONTENT_SECRET_READY')
    return
  }

  if (frame.t === 'data') {
    let plain
    try {
      plain = await decryptFrame(frame.payload)
    } catch (error) {
      console.error('解密手机帧失败：', error.message)
      return
    }
    frame.payload = plain
  }

  if (frame.t === 'hello_ok') {
    if (frame.device_key) {
      // 只记「拿到了」，绝不打印密钥本身——这正是整套凭据设计要防的事
      deviceKey = frame.device_key
      console.log('DEVICE_REGISTERED（密钥不打印）')
    }
    // 只读房间由 VIEW_ONLY=1 开启：relay 仍允许密文命令上行，由桌面策略判档。
    send({ t: 'room_create', view_only: env('VIEW_ONLY') === '1', code: CODE, content_public_key: publicKey })
    return
  }

  if (frame.t === 'room') {
    roomLink = frame.link
    console.log('ROOM_URL=' + roomLink.url)
    if (CODE) console.log('ROOM_CODE=' + CODE)
    // 三态各一条 + 一条历史会话（runtime 为空）：手机首页要能把「未运行」
    // 与「运行中」分开，点未运行的会先发 session_open 让桌面端恢复。
    // sidebar 是侧栏账本（项目顺序 / 归档 / 置顶 / 改名 / 失败水位线）：
    // 远程端没有桌面那份 localStorage，缺了它列表顺序与归档就与桌面不一致。
    send({
      t: 'index',
      tabs: [
        { id: 't1', sessionId: 'sess-t1', runtime: 't1', title: '修复配额查询超时', cwd: 'F:/projects/ompDesktop', status: 'running', mode: 'edit', unread: false, pinned: false, runState: 'running' },
        { id: 't2', sessionId: 'sess-t2', runtime: 't2', title: '调研 Tauri 权限模型', cwd: 'F:/projects/ompDesktop', status: 'idle', mode: 'plan', unread: true, pinned: true, runState: 'done' },
        { id: 't3', sessionId: 'sess-t3', runtime: 't3', title: '桌宠动画掉帧排查', cwd: 'F:/work/pet', status: 'error', mode: 'full', unread: false, pinned: false, runState: 'failed' },
        { id: 'sess-old', sessionId: 'sess-old', runtime: '', title: '昨天那个会话（未运行）', cwd: 'F:/work/pet', status: 'stopped', mode: '', unread: false, updatedAt: Date.now() - 86_400_000, pinned: false, runState: 'stopped' },
      ],
      sidebar: {
        activeWorkspace: 'F:/projects/ompDesktop',
        projectOrder: ['F:/work/pet', 'F:/projects/ompDesktop'],
        pinnedSessionIds: ['sess-t2'],
        archivedSessionIds: ['sess-archived'],
        archivedProjectPaths: ['F:/work/gone'],
        sessionNames: { 'sess-t1': 'StepFun 配额超时' },
        handledFailures: { 'sess-t3': 1_700_000_000_000 },
      },
    })
    return
  }

  // 手机请求恢复历史会话：真实桌面端会 resume 并推新 index，这里模拟「恢复后
  // 变成运行中条目」——手机端靠 sessionId 对上号并把当前会话迁到新 id。
  if (frame.t === 'session_open') {
    console.log('SESSION_OPEN id=' + frame.sessionId)
    send({
      t: 'index',
      tabs: [
        { id: 't1', sessionId: 'sess-t1', runtime: 't1', title: '修复配额查询超时', cwd: 'F:/projects/ompDesktop', status: 'running', mode: 'edit', unread: false },
        { id: 't2', sessionId: 'sess-t2', runtime: 't2', title: '调研 Tauri 权限模型', cwd: 'F:/projects/ompDesktop', status: 'idle', mode: 'plan', unread: true },
        { id: 't3', sessionId: 'sess-t3', runtime: 't3', title: '桌宠动画掉帧排查', cwd: 'F:/work/pet', status: 'error', mode: 'full', unread: false },
        { id: 't4', sessionId: frame.sessionId, runtime: 't4', title: '昨天那个会话（已恢复）', cwd: 'F:/work/pet', status: 'idle', mode: 'edit', unread: false },
      ],
    })
    return
  }

  // 手机请求切换对话模式：桌面端会改提示词档位 + 引擎审批档位，这里只记日志
  if (frame.t === 'session_mode') {
    console.log('SESSION_MODE id=' + frame.sessionId + ' mode=' + frame.mode)
    return
  }

  if (frame.t === 'session_create') {
    console.log('SESSION_CREATE cwd=' + frame.cwd)
    return
  }

  // 命令代理握手：远程端据此判定桌面端版本并挂载全功能界面。
  // 真桌面端由 remote-host 应答；这里回一个与当前版本一致的 hello，
  // 否则远程端 8 秒后停在「桌面端版本过旧」页，看不到工作台。
  if (frame.t === 'data' && frame.tab === '__cmd__') {
    let payload
    try {
      payload = JSON.parse(frame.payload)
    } catch {
      return
    }
    if (payload?.t === 'cmd_request') {
      // 远程端工作台的侧栏由 `list_sessions` 喂，运行态账本（runState）按
      // **会话文件 id** 注入。只应答握手的话侧栏是空的，就看不出「运行中点」。
      const sessions = [
        { id: 'sess-t1', title: '修复配额查询超时', cwd: 'F:/projects/ompDesktop', modified: Date.now() / 1000, model: 'anthropic/claude-sonnet-4-5' },
        { id: 'sess-t2', title: '调研 Tauri 权限模型', cwd: 'F:/projects/ompDesktop', modified: Date.now() / 1000 - 3600, model: '' },
        { id: 'sess-t3', title: '桌宠动画掉帧排查', cwd: 'F:/work/pet', modified: Date.now() / 1000 - 7200, model: '' },
        // 没在运行的历史会话：点它应当照常发出 agent_start（验证拦截只针对运行中的）
        { id: 'sess-old', title: '昨天那个会话（未运行）', cwd: 'F:/work/pet', modified: Date.now() / 1000 - 86_400, model: '' },
      ].map((item) => ({
        ...item,
        file: `F:/sessions/${item.id}.jsonl`,
        timestamp: new Date(item.modified * 1000).toISOString(),
        size: 2048,
        owned: true,
      }))
      const results = {
        desktop_sessions_state: { baselineAt: Date.now(), count: sessions.length },
        list_sessions: sessions,
      }
      const result = Object.hasOwn(results, payload.cmd) ? results[payload.cmd] : undefined
      send({
        t: 'data',
        tab: '__cmd__',
        payload: JSON.stringify(
          result === undefined
            ? { t: 'cmd_response', reqId: payload.reqId, ok: false, error: `e2e 未实现 ${payload.cmd}` }
            : { t: 'cmd_response', reqId: payload.reqId, ok: true, result },
        ),
      })
      console.log('CMD_REQUEST ' + payload.cmd + (result === undefined ? ' (unsupported)' : ''))
      return
    }
    if (payload?.t !== 'cmd_handshake') return
    send({
      t: 'data',
      tab: '__cmd__',
      payload: JSON.stringify({
        t: 'cmd_hello',
        hello: {
          version: '1.77.1',
          capabilities: ['cmd_proxy', 'event_proxy', 'session_mirror'],
        },
      }),
    })
    console.log('CMD_HANDSHAKE answered')
    return
  }

  // 验证码连续错误 3 次：relay 会通知桌面端并销毁房间。真应用收到后
  // 要关掉总开关（否则重连循环会立刻开新房间），这里只在日志里标注，
  // 便于人工验证时确认消息确实到达了桌面端。
  if (frame.t === 'security_lockout') {
    console.log('LOCKOUT attempts=' + frame.attempts + ' reason=' + frame.reason)
    return
  }

  if (frame.t !== 'data') return

  const { id, type, ...payload } = JSON.parse(frame.payload)

  if (type === 'get_messages_page') {
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        id,
        type: 'response',
        command: 'get_messages_page',
        success: true,
        data: {
          totalMessages: 2,
          // 形状必须是消息对象本身（{role, content, ...}），不是事件那样包一层
          // {type:'message', message:{...}}：mergeHistoryPage 直接读 raw.role / raw.content，
          // 包一层会被整条跳过，表现为「连上了但一片空白」
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: '帮我看看配额轮询为什么偶尔不刷新' }],
              timestamp: 1790600000000,
            },
            {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: '我先看一眼 `quota/mod.rs` 的轮询实现。\n\n轮询间隔是 5 分钟，但 `resetsAt` 用的是**服务器时区**，本地化之后跨零点会算错。',
                },
              ],
              timestamp: 1790600060000,
              completedAt: 1790600090000,
            },
          ],
        },
      }),
    })
    return
  }

  if (type === 'get_state') {
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId: 'e2e',
          sessionName: '修复配额查询超时',
          isStreaming: false,
          // model 必须是 `provider/model` 复合形（与 status.model 同一口径），
          // 手机端的模型下拉就是拿它和 models[] 求交集显示当前项
          model: `${modelSwitch.provider}/${modelSwitch.modelId}`,
          thinkingLevel,
          contextUsage: { tokens: 152_000, contextWindow: 200_000, percent: 76 },
          todoPhases: [
            {
              name: '第 1 阶段：定位',
              tasks: [
                { content: '读 quota/mod.rs 轮询实现', status: 'completed' },
                { content: '对照 resetsAt 的时区换算', status: 'in_progress' },
              ],
            },
            {
              name: '第 2 阶段：修复',
              tasks: [{ content: '统一按 UTC 归一化', status: 'pending' }],
            },
          ],
        },
      }),
    })
    return
  }

  // 手机端头部三块增强信息各自的来源（models / stats / commands）。
  // 未实现时的兜底是 success:false —— 手机端对这三类失败都静默降级，
  // 不会因为工具没跟上就让整个会话页报错。
  if (type === 'get_available_models') {
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        id,
        type: 'response',
        command: type,
        success: true,
        data: {
          models: [
            { id: 'glm-5.2', name: 'GLM-5.2', provider: 'zhipu-coding-plan', contextWindow: 200_000, thinking: { efforts: ['low', 'medium', 'high'] } },
            { id: 'deepseek-v4.1', name: 'DeepSeek V4.1', provider: 'wu-gateway', contextWindow: 128_000, thinking: { efforts: ['low', 'high'] } },
          ],
          defaultId: 'glm-5.2',
        },
      }),
    })
    return
  }

  if (type === 'get_session_stats') {
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        id,
        type: 'response',
        command: type,
        success: true,
        data: {
          sessionId: 'e2e',
          userMessages: 4,
          assistantMessages: 4,
          toolCalls: 11,
          contextUsage: { tokens: 152_000, contextWindow: 200_000, percent: 76 },
        },
      }),
    })
    return
  }

  if (type === 'get_available_commands') {
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        id,
        type: 'response',
        command: type,
        success: true,
        data: {
          commands: [
            { name: 'compact', aliases: [], description: '压缩上下文', hint: '', subcommands: [], source: 'builtin' },
            { name: 'model', aliases: [], description: '切换模型', hint: '<id>', subcommands: [], source: 'builtin' },
            { name: 'clear', aliases: [], description: '清空会话', hint: '', subcommands: [], source: 'builtin' },
            { name: 'tree', aliases: [], description: '查看会话树', hint: '', subcommands: [], source: 'builtin' },
          ],
        },
      }),
    })
    return
  }

  if (type === 'set_model' || type === 'set_thinking_level') {
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({ id, type: 'response', command: type, success: true }),
    })
    if (type === 'set_model') modelSwitch = { provider: payload.provider, modelId: payload.modelId }
    else thinkingLevel = payload.level
    // 切完模型 omp 会推 model_changed，但该帧不带数据（只说「变了」），
    // 客户端只能补拉 get_state 才能拿到新值——这里把变化落到下一次快照里。
    return
  }

  // UI 应答：真实应用在这里由 omp 消化，手机端只关心「回得到去」
  if (type === 'extension_ui_response') {
    // 日志里打**信封 id**（上面解构出来的 id），不是 payload.id：引擎是把应答
    // 绑到帧 id 上的，打 payload.id 恒为 undefined，看起来像「应答丢了 id」，
    // 实际早就回对了
    console.log('UI_RESPONSE id=' + id + ' fields=' + JSON.stringify(payload))
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({ id, type: 'response', command: type, success: true }),
    })
    // 应答后 omp 立刻继续跑：回一个 tool 结束帧，让手机端看到流程真的动了
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        type: 'message_update',
        messageId: 'm-e2e-assistant',
        data: { type: 'text_delta', delta: '\n\n> 已收到你的确认，继续执行。' },
      }),
    })
    return
  }

  // 手动触发 UI 请求。真实环境由 agent 要跑工具 / 插件发问时自然产生，
  // 这里给出手动入口，便于在浏览器里单独验证四类应答面板。
  if (type === 'send_approval') {
    sendApproval(frame.tab)
    return
  }

  if (type === 'send_ask') {
    sendAsk(frame.tab)
    return
  }

  if (type === 'send_input') {
    sendInput(frame.tab)
    return
  }

  // 带图片的用户消息：验证手机端图片直出（blob: 引用另由单元测试覆盖）
  if (type === 'send_image') {
    const imageId = 'm-e2e-image'
    const content = [
      { type: 'text', text: payload.message ?? '这张图里是什么？' },
      { type: 'image', mimeType: 'image/png', data: PNG_1PX },
    ]
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        type: 'message_start',
        messageId: imageId,
        message: { role: 'user', content, attribution: 'user' },
      }),
    })
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({ type: 'message_end', messageId: imageId, message: { role: 'user', content } }),
    })
    return
  }

  if (type === 'prompt') {
    // 图片附件：手机端应把界面字段剥干净，只留 {type,data,mimeType}
    if (Array.isArray(payload.images) && payload.images.length) {
      const shapes = payload.images.map((image) => `${image.type}/${image.mimeType}/${image.data?.length ?? 0}B/${Object.keys(image).join(',')}`)
      console.log('PROMPT_IMAGES ' + shapes.join(' | '))
    }
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({ id, type: 'response', command: 'prompt', success: true }),
    })
    // 模拟用户消息 + 一段流式回复
    //
    // messageId 必带：omp 的 message_start / message_end 成对到达，transcript.ts
    // 靠 messageId 去重（找不到才回退到「最近的 assistant」）。少了它，
    // message_end 会新建第二条消息 —— 用户消息在界面上显示两遍。
    const userId = 'm-e2e-user'
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({
        type: 'message_start',
        messageId: userId,
        message: { role: 'user', content: [{ type: 'text', text: payload.message }], attribution: 'user' },
      }),
    })
    send({
      t: 'data',
      tab: frame.tab,
      payload: JSON.stringify({ type: 'message_end', messageId: userId, message: { role: 'user', content: [{ type: 'text', text: payload.message }] } }),
    })
    const assistantId = 'm-e2e-assistant'
    send({ t: 'data', tab: frame.tab, payload: JSON.stringify({ type: 'agent_start' }) })
    send({ t: 'data', tab: frame.tab, payload: JSON.stringify({ type: 'message_start', messageId: assistantId, message: { id: assistantId, role: 'assistant' } }) })

    const chunks = [
      '收到。',
      '我先看 `quota/mod.rs`：\n\n',

      '```rust\nconst POLL_INTERVAL: Duration = Duration::from_secs(300);\n```\n\n',
      '问题在 `resetsAt` 存的是 UTC 时间戳，',
      '但格式化时按本地时区渲染，跨零点那 5 分钟会显示成过去。\n\n',
      '**结论**：轮询本身没问题，是时区换算。',
    ]
    let i = 0
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer)
        send({ t: 'data', tab: frame.tab, payload: JSON.stringify({ type: 'message_end', messageId: assistantId, message: { id: assistantId, role: 'assistant', stopReason: 'stop' } }) })
        send({ t: 'data', tab: frame.tab, payload: JSON.stringify({ type: 'agent_end', isTerminal: true }) })
        // 回合末尾下发一条审批：真实 omp 在 agent 要跑工具时会问，手机端不应答
        // 就永远卡住——这是远程控制最关键的一条路径，必须能在工具里走通。
        sendApproval(frame.tab)
        return
      }
      send({
        t: 'data',
        tab: frame.tab,
        payload: JSON.stringify({
          type: 'message_update',
          message: { id: assistantId, role: 'assistant' },
          data: { type: 'text_delta', delta: chunks[i] },
        }),
      })
      i += 1
    }, 120)
    return
  }

  if (type === 'abort') {
    send({ t: 'data', tab: frame.tab, payload: JSON.stringify({ id, type: 'response', command: 'abort', success: true }) })
    return
  }

  send({
    t: 'data',
    tab: frame.tab,
    payload: JSON.stringify({ id, type: 'response', command: type, success: false, error: `未实现的命令 ${type}` }),
  })
  })().catch((error) => {
    console.error('假桌面端处理失败：', error.message)
  })
})

socket.on('close', () => process.exit(0))
socket.on('error', (e) => {
  console.error('假桌面端错误：', e.message)
  process.exit(1)
})

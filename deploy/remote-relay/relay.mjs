#!/usr/bin/env node
/**
 * ompDesktop 远程控制中转服务（自用单文件版）。
 *
 * 职责只有两件：
 *   1. 托管手机端页面（静态文件）
 *   2. 在桌面端与手机之间按房间转发帧
 *
 * **它不解析任何会话内容。** `data` 帧里的 `payload` 恒是 omp 的一行原始
 * NDJSON，本服务原样字符串转发，一个字节都不看。但帧是明文经过本进程的，
 * 房间密钥也由手机端在 WebSocket 握手里发来鉴权——**本服务是被信任的一方**，
 * 只能部署在自己控制的机器上。
 *
 * 部署：见同目录 README.md。最小依赖只有一个 ws。
 */
import { createServer } from 'node:http'
import { Socket as NetSocket } from 'node:net'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
// stat / readFile / open 都要 promises 版：node:fs 的这三个是回调式，
// await 一个字符串会报 "cb argument must be of type function"。
//
// 这个坑的代价是**静默**的：静态托管的每条分支都包在 try/catch 里，
// ReferenceError 被当成「文件不存在」吞掉，于是 public/ 里文件明明在，
// 每个 URL（含 /assets/*.js）都回 404「手机端页面未部署」。
// 漏导入时 node --check 也不报错（未声明标识符是运行期才炸的）。
import { open, readFile, stat } from 'node:fs/promises'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { DeviceRegistry } from './devices.mjs'
import { EnrollKeyTable, hashKey, verifyKeyAsync } from './enroll-keys.mjs'
import { FailureCounter, SlidingWindow } from './ratelimit.mjs'
import { createLogger } from './log.mjs'
import { ModelConfigStore, MODELS_PAYLOAD_MAX_BYTES } from './models-config.mjs'
import { SessionPackStore, SESSION_PACK_LIMIT } from './session-store.mjs'
import { WebVersionStore, WEB_BUNDLE_LIMIT } from './web-version.mjs'
import { loadUpdatePublicKey, verifyWebBundle } from './web-signature.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))

/**
 * 读环境变量并去空白。
 *
 * 别看着多此一举：CMD 的 `set PUBLIC_URL=http://x && node a.mjs` 会把值
 * 设成 "http://x "（`&&` 前的空格算进值里），.env / systemd Environment
 * 里手抖多敲一个空格同理。这些值会直接拼进给人扫码的链接，
 * 一个空格就是一条打不开的地址。
 */
const env = (name, fallback = '') => String(process.env[name] ?? fallback).trim()
const num = (name, fallback) => {
  const parsed = Number(env(name))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const PORT = num('PORT', 8787)
const HOST = env('HOST', '0.0.0.0')
/**
 * 实例标识（可选）：部署者自设，用于确认「连上的是不是本次启动的实例」。
 * 端口被占时新实例绑定失败，而探活请求会打到**旧**实例上（它还活着）——
 * 没有这个标识就无法分辨，症状是「断言跑在旧实例的状态上」（限流器已计数等）。
 */
const INSTANCE_ID = env('INSTANCE_ID', '')
/**
 * 注册码。留空 = **关闭注册**，此后只有已在设备表里的机器能连。
 *
 * 沿用这个名字是为了不改现有部署：原先的 `DEVICE_SECRET` 就是这个值，
 * 只是过去它被直接当成「每台桌面端的连接密钥」用。设备全部注册完之后
 * 就可以从 .env 里删掉这一行。
 */
const ENROLL_KEY = env('DEVICE_SECRET')
/** 手机端页面的静态目录（放 pnpm build:mobile 的产物）。 */
const PUBLIC_DIR = resolve(env('PUBLIC_DIR', join(HERE, 'public')))
/**
 * 网页版本更新的下载源（Gitee release 附件地址模板）。
 *
 * 只接受配置，**不接受请求体里的 URL**：面板是受鉴权的，但「下载任意地址」
 * 会把 relay 变成 SSRF 跳板（打内网、探端口）。`{version}` 由部署者自己填
 * 在配置里，本服务只做字符串替换。
 */
const WEB_RELEASE_URL = env('WEB_RELEASE_URL', '')
/**
 * 网页包的发布公钥，与桌面端内置的同一把（见 web-signature.mjs）。
 * 日常由仓库里的 update-pubkey.txt 提供；`WEB_UPDATE_PUBKEY_B64` 只给换密钥的
 * 过渡期和测试用——换密钥必须同时发新版客户端。
 */
const WEB_UPDATE_PUBLIC_KEY = env('WEB_UPDATE_PUBKEY_B64') || loadUpdatePublicKey()
/** 设备表。与 .env 同目录，需要 600。 */
const DEVICES_FILE = resolve(env('DEVICES_FILE', join(HERE, 'devices.json')))
/** 注册码表。与设备表同目录，需要 600（里面只有哈希，没有明文）。 */
const ENROLL_KEYS_FILE = resolve(env('ENROLL_KEYS_FILE', join(HERE, 'enroll-keys.json')))
/** 共享模型配置桶表。与设备表同目录，需要 600（里面是密文）。 */
const MODELS_CONFIG_FILE = resolve(env('MODELS_CONFIG_FILE', join(HERE, 'models-config.json')))
/** 会话包存储目录。每个包一个文件，索引按桶分 JSON。 */
const SESSION_STORE_DIR = resolve(env('SESSION_STORE_DIR', join(HERE, 'session-packs')))
/** 会话包保留期（天）。0 = 不清理。 */
const SESSION_PACK_TTL_DAYS = num('SESSION_PACK_TTL_DAYS', 90)
/** 每台设备每分钟可推送多少片会话包。一个 64 MiB 包约 86 片，留足余量。 */
const SESSION_PUSH_PER_MIN = num('SESSION_PUSH_PER_MIN', 600)
/**
 * 会话包分片大小（base64 字符数）。
 *
 * 与桌面端 `remote::protocol::SESSION_CHUNK_BYTES` 对齐：那边按 1 MiB
 * **密文字节**切，base64 后约 1.4 MiB 字符。这里按同一字符数切，
 * 两端不必协商片大小——`total` 与 `index` 都在帧里。
 */
const SESSION_CHUNK_CHARS = Math.ceil((1024 * 1024 * 4) / 3)

/* ---------------- 管理面板 ---------------- */
/**
 * 面板网段白名单，逗号分隔的 CIDR。默认只放行 192.168.0.0/16（家用/办公局域网）。
 *
 * 判定发生在**任何鉴权之前**：不在白名单的请求连「面板存不存在」都探测不到。
 * 这条网段之外要访问，部署者得显式改这里——默认配置下公网打不开面板。
 */
const ADMIN_ALLOW_CIDR = env('ADMIN_ALLOW_CIDR', '192.168.0.0/16')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
/**
 * 面板来源**黑名单**，逗号分隔 CIDR，默认空。判定优先于白名单。
 *
 * 存在的理由：反代（lucky / frp / nginx 反代到本服务）后面的公网访客，
 * 在 relay 看来来源恒为反代那台机器的内网 IP。若该 IP 恰好落在
 * `ADMIN_ALLOW_CIDR` 里，网段白名单对公网流量就形同虚设——面板登录页
 * 直接对外可开。把反代出口地址填到这里，公网侧一律 404，内网直连不受影响。
 */
const ADMIN_DENY_CIDR = env('ADMIN_DENY_CIDR', '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
/**
 * 管理口令哈希（scrypt$盐$派生）。留空 = 面板完全关闭。
 *
 * **优先读 ADMIN_PASSWORD_FILE**。这不是偏好而是必需：scrypt 哈希里的 `$`
 * 会被 `sh`（本机是 dash）当作变量展开，双引号也挡不住，于是
 * `ADMIN_PASSWORD_HASH="scrypt$盐$派生"` 载入后 `$` 全部消失、哈希变残值，
 * 表现是「怎么输口令都是 bad_password」。走文件彻底绕开 shell 解析。
 */
// 文件优先。原顺序写成 `env || file` 会在 .env 里那个被 shell 吃掉 $ 的残值
// （形如 "scrypt"，非空即真）上短路，文件永远读不到——而残值必然校验不过，
// 症状就是「配了口令却一直报面板未启用」。
const ADMIN_PASSWORD_HASH = readSecretFile(env('ADMIN_PASSWORD_FILE', '')) || env('ADMIN_PASSWORD_HASH', '')
/** 读文件里的密钥值；文件不存在时返回空串（当作「没配」，不报错）。 */
function readSecretFile(path) {
  if (!path) return ''
  try {
    return readFileSync(resolve(HERE, path), 'utf8').trim()
  } catch {
    return ''
  }
}
/** 会话有效期。 */
const ADMIN_SESSION_MS = num('ADMIN_SESSION_HOURS', 24) * 60 * 60 * 1000
/** 每 IP 每 15 分钟允许的登录尝试次数。 */
const ADMIN_LOGIN_LIMIT = num('ADMIN_LOGIN_LIMIT', 5)
/**
 * 面板 cookie 是否加 Secure。默认只在请求本身是 HTTPS（直连 TLS 或反代
 * 明确告知 `X-Forwarded-Proto: https`）时加：内网直连是明文 HTTP，
 * 无条件加 Secure 会让登录当场失效。反代不透传该头时可显式设 1。
 */
const ADMIN_COOKIE_SECURE = /^(1|true|yes|on)$/i.test(env('ADMIN_COOKIE_SECURE', ''))
/**
 * 房间的**绝对**存活上限，到点一律销毁。
 *
 * 之前只有「没有手机接入时才回收」的条件，意味着一间只要手机一直挂着，
 * 房间密钥就能一直用下去。改成绝对的之后，手机会被踢下线、需要重新扫码，
 * 这是有意的：密钥的有效期必须有个硬上界，不能由对端是否在线来决定。
 */
const ROOM_TTL_MS = num('ROOM_TTL_MS', 8 * 60 * 60 * 1000)
/**
 * 桌面端可申请的链接有效期档位（天）。表外的值一律回落 ROOM_TTL_MS——
 * 客户端传来的 TTL 只是建议，上限必须由部署侧掌握。
 * 与桌面端 config.rs 的 ROOM_TTL_DAY_OPTIONS 保持一致。
 */
const ROOM_TTL_DAYS_ALLOWED = new Set([1, 7, 15, 30])
/** 设备密钥有效期。到期后桌面端用注册码自动重新注册。 */
const DEVICE_KEY_TTL_MS = num('DEVICE_KEY_TTL_DAYS', 30) * 24 * 60 * 60 * 1000
const LOG_LEVEL = env('LOG_LEVEL', 'info')

// 容量与速率。默认按「自用、偶尔几个房间」定，不是按公网服务定。
const MAX_ROOMS = num('MAX_ROOMS', 16)
const ROOM_CREATE_PER_MIN = num('ROOM_CREATE_PER_MIN', 10)
const CONNECT_PER_MIN = num('CONNECT_PER_MIN', 60)
/**
 * 未认证连接的上界。
 *
 * 60/min/IP 只限制**新建速率**：一条连上却始终不发 hello 的 socket 会一直
 * 占着句柄与缓冲，15 分钟后仍能挂着。IPv6 换地址就能绕过单 IP 的速率限制。
 * 因此再加两道：未认证 15 秒超时，且同一来源最多同时挂 8 条未认证连接。
 */
const HANDSHAKE_TIMEOUT_MS = num('HANDSHAKE_TIMEOUT_MS', 15_000)
const MAX_PENDING_PER_PEER = num('MAX_PENDING_PER_PEER', 8)
const CODE_ATTEMPT_PER_MIN = num('CODE_ATTEMPT_PER_MIN', 20)
/** 每 IP 每分钟注册尝试。注册码校验走 scrypt，是唯一会占住主线程的鉴权分支。 */
const ENROLL_ATTEMPT_PER_MIN = num('ENROLL_ATTEMPT_PER_MIN', 5)
/** 设备表上限，防止拿着注册码无限追加条目。 */
const MAX_DEVICES = num('MAX_DEVICES', 64)
/** 同一 IP 在这个窗口内失败达到该次数就单独告警一条（不拦人，只报警）。 */
const FAILURE_BURST_WINDOW_MS = num('FAILURE_BURST_WINDOW_MS', 5 * 60 * 1000)
const FAILURE_BURST_THRESHOLD = num('FAILURE_BURST_THRESHOLD', 30)
/** 没有房间时多久清一次限流窗口。 */
const SWEEP_INTERVAL_MS = num('SWEEP_INTERVAL_MS', 5 * 60 * 1000)
/**
 * 每台设备每分钟可推送多少次共享模型配置。
 *
 * 按设备而不是按 IP：多台桌面端可能在同一出口 NAT 后面，按 IP 会把正常
 * 的「两台机器先后推送」误判成刷。推送本来只会发生在用户点按钮或保存
 * 供应商时，20 次/分钟远超人类操作频率，踩到它只可能是脚本。
 */
const MODELS_PUSH_PER_MIN = num('MODELS_PUSH_PER_MIN', 20)

const PROTOCOL_VERSION = 3

const log = createLogger({ level: LOG_LEVEL })

const registry = new DeviceRegistry(
  DEVICES_FILE,
  // 单码哈希已迁进注册码表；这里只保留它供「未迁完」时兼容读表，
  // 真正的鉴权判据是 enrollTable。
  null,
  DEVICE_KEY_TTL_MS,
  (event, detail) => log.warn(event, detail),
)

/**
 * 注册码表。首次启动时把环境变量里那把 `DEVICE_SECRET` 收成一条
 * `label=默认` 的记录——于是老版本桌面端（不带 enroll_id）继续可用，
 * 而新版本可以按人分配独立的码。
 */
const enrollTable = new EnrollKeyTable(ENROLL_KEYS_FILE, (event, detail) =>
  log.warn(event, detail),
)
if (ENROLL_KEY && enrollTable.count() === 0) {
  const imported = enrollTable.importExisting('默认', hashKey(ENROLL_KEY))
  log.info('enroll_key_imported', { id: imported, source: 'DEVICE_SECRET' })
}
if (!enrollTable.anyEnabled()) {
  // 不直接退出：已注册的设备仍然可以连，只是不能再加新的。
  // 部署者把码全部停用/吊销是正常操作。
  log.info('enrollment_closed', { reason: '没有启用中的注册码，新设备无法注册' })
}
if (!ADMIN_PASSWORD_HASH) {
  log.info('admin_disabled', { reason: '未设置 ADMIN_PASSWORD_HASH，管理面板不可用' })
}

/**
 * 共享模型配置桶表。payload 是桌面端加密后的密文，本服务不解析。
 *
 * 与设备表同目录、同权限：它损坏的后果同级（读不出来 = 所有组的共享配置
 * 一次性失效），而里面存的是「拿到口令就能解出全部供应商 API Key」的材料。
 */
const modelConfig = new ModelConfigStore(MODELS_CONFIG_FILE, (event, detail) =>
  log.warn(event, detail),
)
if (modelConfig.list().length === 0) {
  log.info('models_config_empty', { reason: '尚无共享模型配置，等待桌面端首次推送' })
}

/**
 * 会话包存储。每个包一个密文文件 + 每桶一份索引 JSON。
 *
 * 与模型配置桶同一套隔离单位（注册码分桶）与同一条「只存密文」边界：
 * 会话正文、工具输出、文件名全在密文里，这里只有列表用的明文元数据
 * （标题、项目名、字节数、摘要）。
 */
const sessionStore = new SessionPackStore(SESSION_STORE_DIR, (event, detail) => log.warn(event, detail))

/**
 * 网页版本管理。静态服务读它维护的 `current/` 目录，管理面板的
 * 「检查 / 暂存 / 上线 / 回滚」接口操作它。
 */
const webVersions = new WebVersionStore(PUBLIC_DIR, (event, detail) => log.warn(event, detail))
if (webVersions.legacy) {
  log.info('web_version_legacy', {
    reason: 'public/ 下没有 current/，按旧布局直接托管；版本管理接口不可用',
  })
}

/** 限流器。拒绝时也记账，否则攻击者可以无限重试而不消耗任何配额。 */
/** 未认证连接的来源计数：鉴权成功或连接关闭时释放。 */
const pendingByPeer = new Map()
const connectLimiter = new SlidingWindow(CONNECT_PER_MIN, 60_000)
const roomCreateLimiter = new SlidingWindow(ROOM_CREATE_PER_MIN, 60_000)
const codeLimiter = new SlidingWindow(CODE_ATTEMPT_PER_MIN, 60_000)
/** 注册码校验要跑一次 scrypt（同步，约 10ms），不限流就能拿它占住事件循环。 */
const enrollLimiter = new SlidingWindow(ENROLL_ATTEMPT_PER_MIN, 60_000)
/**
 * 同一来源跨注册码的总配额。
 *
 * 按 `peer|enrollId` 分桶是为了「一个人输错不拖累全服」，但换一个
 * enrollId 就是新桶——不加这条，轮换编号就能把 scrypt 的调用次数变成无限。
 */
const enrollPeerLimiter = new SlidingWindow(ENROLL_ATTEMPT_PER_MIN, 60_000)
/** 共享模型配置推送。按设备 id 记，见 MODELS_PUSH_PER_MIN 的说明。 */
const modelsPushLimiter = new SlidingWindow(MODELS_PUSH_PER_MIN, 60_000)
/** 会话包分片推送。按设备 id 记：一个 64 MiB 包会有几十片。 */
const sessionPushLimiter = new SlidingWindow(SESSION_PUSH_PER_MIN, 60_000)
/** 只统计不拦人：出现得多本身就是信号。 */
const failureCounter = new FailureCounter(FAILURE_BURST_THRESHOLD, FAILURE_BURST_WINDOW_MS)

/** 定长比较，避免密钥被逐字节试探出来。 */
function secretEquals(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

const randomToken = () => randomBytes(16).toString('base64url')

/**
 * 验证码连续输错多少次即锁定房间。
 *
 * 锁定会销毁房间并通知桌面端停掉远程，用户重新开启即可恢复。
 * 代价是「知道房间号的人可以 3 次乱按把远程打死」——这是可接受的 DoS，
 * 换来的才是「拿到链接也进不去」。房间号是 128 位随机，撞不上；真要防就得
 * 给「重新开启」也加冷却，自用场景不值得。
 *
 * 环境变量只为测试而存在：验证「跨房间的每 IP 限流」需要把这里调高，
 * 否则房间内锁定总是先触发，压根轮不到限流器。
 */
const MAX_CODE_ATTEMPTS = num('MAX_CODE_ATTEMPTS', 3)

/**
 * 网页包附件名的版本段。与发布脚本产出的 `remote-web-<version>.tar.gz` 对应。
 *
 * 版本段允许 `-` 与 `+`（semver 的预发布与构建元数据），因此用 `.+` 而不是
 * 严格的 semver 正则——严格校验放在 `WebVersionStore.stage` 里（与包内
 * version.json 对账），这里只负责从文件名里取出待校验的那一段。
 */
const BUNDLE_VERSION_RE = /^remote-web-(.+)\.tar\.gz$/

/**
 * 探一次「这个版本在 Gitee 上有没有附件」。只做 HEAD，不下载内容。
 *
 * 为什么要它：面板的「检查更新」要能告诉用户「有 / 没有 / 就是当前版」，
 * 而 stage 是重操作（下载几十 MB 并落盘），不能拿它当探针使。
 * 服务器不支持 HEAD 时退化为 GET + Range 0-0，仍然只取一个字节。
 *
 * 返回 true 只代表「资源在」，不代表能通过后续校验（包名、大小、
 * version.json 对账都还没查）。真的下载在 stage 里做。
 */
async function probeReleaseAsset(url) {
  for (const init of [{ method: 'HEAD' }, { method: 'GET', headers: { range: 'bytes=0-0' } }]) {
    try {
      const res = await fetch(url, { redirect: 'follow', ...init })
      if (res.status === 405 || res.status === 501) continue
      // 206 是 Range 生效；200 说明服务端忽略了 Range，也是「在」。
      if (res.ok || res.status === 206) {
        res.body?.cancel()
        return true
      }
      return false
    } catch {
      return false
    }
  }
  return false
}

/**
 * 通知所有在线手机「网页已更新」。
 *
 * 借用既有的 `data` 帧通道 + 保留 tab `__notice__`：relay 不需要新帧类型，
 * 桌面端 Rust 也不需要在协议层加变体（它只按 tab 分流）。
 *
 * **不断连接**：正在进行的会话继续跑，用户在界面顶部看到一条可忽略的
 * 「有新版本，点此刷新」横幅，自己决定什么时候刷。强制刷新会打断正在跑的
 * agent 回合——那可能是几十分钟的长任务。
 *
 * @returns 送达的手机数（面板显示用）
 */
function notifyWebUpdate(version) {
  const payload = JSON.stringify({
    t: 'server_notice',
    kind: 'web-updated',
    version: String(version ?? ''),
  })
  let notified = 0
  for (const entry of rooms.values()) {
    if (entry.phone?.readyState !== 1) continue
    send(entry.phone, { t: 'data', tab: '__notice__', payload })
    notified += 1
  }
  if (notified > 0) {
    log.info('web_update_notified', { version, phones: notified })
  }
  return notified
}

/**
 * 房间验证码必须是 6 位数字。
 *
 * 服务端原本对桌面端传来的 `code` 不做任何格式检查，于是 `code: '1'` 就是一个
 * 1 位的第二因子（按每 IP 20 次/分钟的上限，二十来次就撞中），`code: ''`
 * 则整个房间**没有任何第二因子**——而「拿到链接还不够，还得知道手机上显示的
 * 6 位」这个设计全都建立在这个未经校验的输入上。
 *
 * 这里**不能**因为格式不对就静默开一个无码房间：用户界面上还亮着验证码，
 * 实际没有，那是安全上的静默降级。必须拒绝建房。
 */
const CODE_PATTERN = /^\d{6}$/
function isValidRoomCode(raw) {
  return CODE_PATTERN.test(String(raw ?? '').trim())
}

/**
 * 房间表。roomId 进 URL 路径（公开），key 校验手机身份（私密）。
 * 单房间只允许一个手机页接入 —— 与 ZCode 移动端远程控制的约束一致：
 * 两端同时往同一个会话发消息会打架。
 */
const rooms = new Map()

/**
 * 在线桌面端：deviceId → socket。
 *
 * 与房间表分开维护，因为共享模型配置的生命周期不该跟着房间走：房间到点
 * 销毁、刷新换钥、关闭远程开关都会让房间消失，而「这台机器还在线、还能
 * 收配置更新」与它无关。断线时在 close 里删，见 wss.on('connection')。
 */
const deviceSockets = new Map()

/**
 * 设备 → 共享配置桶。
 *
 * 桶 key 取设备记录里的 `enrollId`（哪把注册码把它带进来的），**由服务端
 * 从设备表取，不采信客户端上报**——否则任何一台设备都能声称自己是另一把码，
 * 读写别人的桶。
 *
 * 老设备（迁移前注册，记录里没有 enrollId）拿不到组：给一个私有桶
 * `device:<id>`，它推的东西只有自己看得到。这是有意的降级——让老设备
 * 落进某个公共桶比让它完全不可用更危险。桌面端会据此提示重新登记。
 */
function bucketOf(deviceId) {
  const record = registry.get(deviceId)
  const enrollId = String(record?.enrollId ?? '').trim()
  return enrollId ? `enroll:${enrollId}` : `device:${deviceId}`
}

/** 同桶内除发送者外的在线设备。广播「配置已更新」用。 */
function peersInBucket(bucket, exceptDeviceId) {
  const out = []
  for (const [id, socket] of deviceSockets) {
    if (id === exceptDeviceId) continue
    if (bucketOf(id) !== bucket) continue
    if (socket?.readyState !== 1) continue
    out.push(socket)
  }
  return out
}

/**
 * 房间墓碑：被销毁的旧 roomId → 同设备后来重建的新 roomId。
 *
 * 修的是一个真实故障：relay 的房间有绝对 TTL，到期**无条件**销毁
 * （「手机挂着就永不过期」那不叫有效期）。桌面端随后重连，`room_create`
 * 走 `findRoomByDevice` 找不到已销毁的房间，于是建一间**新的**——新 roomId、
 * 新密钥。桌面端自愈了，而手机手里的链接指向那间已销毁的房间，从此每次
 * 重连都是 `room_not_found`（终态码，手机直接停重连）。
 *
 * 用户看到的就是「本地连接还在，远程却失效，必须重新生成连接」。
 *
 * 墓碑只由 `room_create` 的**新建分支**写入（不是由 destroyRoom 写）：
 * 桌面端真的关掉远程时不会重建房间，墓碑为空，手机照旧收到
 * `room_not_found` 并提示重新扫码——「用户主动关闭」的语义完整保留。
 * 修掉的只是「桌面端还活着、房间因到期被回收」这一种误伤。
 *
 * 条目带过期时间：桌面端彻底不再重建时，墓碑最多存活一个 TTL 后自然消失。
 */
const TOMBSTONE_TTL_MS = 8 * 60 * 60 * 1000
const tombstones = new Map()
/**
 * 设备 → 最近被销毁的房间。
 *
 * 只作为「等下重建时该给哪个旧房间号立墓碑」的提示，本身不构成重定向：
 * 墓碑要等 `room_create` 真正建出新房才成立——那才证明桌面端还活着。
 */
const lastDestroyedRoom = new Map()

/** 记一条墓碑：旧房间 → 新房间。 */
function tombstoneRoom(oldRoom, newRoom) {
  if (!oldRoom || !newRoom || oldRoom === newRoom) return
  // 顺手清过期条目：这张表只由「设备重建房间」写入，正常一台设备一条；
  // 但攻击者可以反复建房堆条目，不清就是无界增长。
  const now = Date.now()
  for (const [room, hit] of tombstones) {
    if (hit.expiresAt <= now) tombstones.delete(room)
  }
  tombstones.set(oldRoom, { room: newRoom, expiresAt: now + TOMBSTONE_TTL_MS })
}

/** 查墓碑；顺手清掉过期条目。返回新房号或 null。 */
function resolveTombstone(oldRoom) {
  const hit = tombstones.get(oldRoom)
  if (!hit) return null
  if (hit.expiresAt <= Date.now()) {
    tombstones.delete(oldRoom)
    return null
  }
  return hit.room
}

function createRoom(viewOnly, code, device, ttlDays, publicKey) {
  const room = randomToken()
  const key = randomToken()
  if (!String(publicKey ?? '').includes('PUBLIC KEY')) {
    throw new Error('缺少合法内容公钥')
  }
  const now = Date.now()
  // 链接有效期档位由桌面端建议、本表白名单钳制。存毫秒而不是天数：
  // 刷新换钥（rotateKey）要按同一档续期，不能退回默认。
  const ttlMs = ROOM_TTL_DAYS_ALLOWED.has(Number(ttlDays))
    ? Number(ttlDays) * 24 * 60 * 60 * 1000
    : ROOM_TTL_MS
  const entry = {
    room,
    key,
    /** 内容密钥交换公钥；relay 原样交给手机，自己不解密内容。 */
    publicKey: String(publicKey),
    viewOnly: Boolean(viewOnly),
    /** 6 位数字验证码。空串 = 不需要二次确认 */
    code: String(code || '').trim(),
    /** 已连续输错次数；达到 MAX_CODE_ATTEMPTS 即锁定 */
    codeAttempts: 0,
    device: null,
    deviceId: device,
    phone: null,
    tabs: [],
    /** 侧栏外观账本；桌面端随 index 帧推下来，原样转发给手机（见 sendIndex）。 */
    sidebar: null,
    createdAt: now,
    /** 本房间的有效期（毫秒），建房档位，刷新沿用 */
    ttlMs,
    /** 绝对到期时间。到点一律销毁，不管有没有手机挂着——见 ROOM_TTL_MS 的说明。 */
    expiresAt: now + ttlMs,
  }
  rooms.set(room, entry)
  rescheduleExpiry()
  log.info('room_created', { room, device, viewOnly: entry.viewOnly, hasCode: Boolean(entry.code), ttlMs })
  return entry
}


/**
 * 找同设备的活房间（未到期）。桌面端断线重连后 room_create 靠它拿回
 * 原房间——roomId 与 key 都不变，手机手里的链接才不会因为一次心跳
 * 超时就作废。
 */
function findRoomByDevice(deviceId) {
  const now = Date.now()
  for (const entry of rooms.values()) {
    if (entry.deviceId === deviceId && now < entry.expiresAt) return entry
  }
  return null
}

function destroyRoom(room, reason, event = 'room_destroyed') {
  const entry = rooms.get(room)
  if (!entry) return
  rooms.delete(room)
  // 记住这个房间属于哪台设备：它随后重建房间时，把「旧房间号 → 新房间号」
  // 的墓碑补上，手机手里的链接才能被重定向而不是永久失效。
  if (entry.deviceId) lastDestroyedRoom.set(entry.deviceId, { room, at: Date.now() })
  if (entry.device?.readyState === 1) send(entry.device, { t: 'room_closed', reason })
  if (entry.phone?.readyState === 1) send(entry.phone, { t: 'closed', reason })
  entry.device = null
  entry.phone = null
  rescheduleExpiry()
  log.info(event, { room, device: entry.deviceId, reason })
}

/** 换密钥 = 刷新二维码。旧地址立即失效，已连的手机当场断开。 */
function rotateKey(entry) {
  entry.key = randomToken()
  // 换钥等于重新发一张二维码，到期时间按本房间的档位往后推
  entry.expiresAt = Date.now() + entry.ttlMs
  rescheduleExpiry()
  if (entry.phone) {
    try {
      entry.phone.close(4003, '链接已刷新')
    } catch {
      /* socket 可能已在关闭流程里，忽略 */
    }
    entry.phone = null
  }
  log.info('room_refreshed', { room: entry.room, device: entry.deviceId })
  return entry
}

/**
 * tab 名与 tabs 列表的边界。
 *
 * `data.tab` 是字符串；`index.tabs` 是对象数组（id/title/cwd/…），
 * 因此列表只做数量与整体体积的上界，不改元素结构——桌面端与手机端
 * 的口径必须完全一致，relay 一旦「清洗」字段就会漏数据。
 */
const isValidTab = (value) => typeof value === 'string' && value.length <= 128
const MAX_TABS = 64
const MAX_TABS_BYTES = 256 * 1024
const cleanTabs = (value) => {
  if (!Array.isArray(value)) return []
  const out = value.slice(0, MAX_TABS)
  try {
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_TABS_BYTES) return []
  } catch {
    return []
  }
  return out
}

/**
 * 给房间里的手机发一份会话列表。
 *
 * `sidebar` 是桌面端推下来的侧栏账本（项目顺序 / 归档 / 置顶 / 改名 / 名字 /
 * 失败水位线），**必须原样转发**：远程端的排序、归档过滤、置顶、改名与侧栏
 * 运行态注入全靠它。漏掉这一层，手机侧栏就是另一张表——项目顺序按组内
 * mtime 排、归档会话照常显示、置顶失效、状态点全灭，而且不会报错。
 *
 * 旧桌面端 / 某些轮次不带该字段时保持省略（旧手机端按缺省处理），不塞空对象。
 */
function sendIndex(entry) {
  if (!entry.phone) return
  const frame = { t: 'index', tabs: entry.tabs }
  if (entry.sidebar) frame.sidebar = entry.sidebar
  send(entry.phone, frame)
}

function send(socket, payload) {
  if (!socket || socket.readyState !== 1) return
  // 慢消费者：对端不收，ws 就替它把帧堆在内存里。超过 32 MiB 直接断开，
  // 否则一条慢连接可以把服务端内存吃光（转发的是 12 MiB 级别的 data 帧）。
  if (socket.bufferedAmount > 32 * 1024 * 1024) {
    try {
      socket.close(1013, 'slow_consumer')
    } catch {
      /* 已在关闭流程里，忽略 */
    }
    return
  }
  socket.send(JSON.stringify(payload))
}

/**
 * 连接 → 手机身份。
 *
 * 键的权威在**手机端**：它把上次拿到的 id 放在 hello 帧里回传，relay 照存。
 * 不按连接重新生成，是为了让「断线重连」在桌面端眼里仍是同一台设备——
 * 命令幂等桶按身份分，换身份等于断线重发的命令再次真实执行。
 * 手机端没带（首次接入 / 旧版本）才现分配一个。
 *
 * hello 一到就写（两步握手的 `auth` 帧没有 phone_id 字段，晚写就丢了），
 * 所以 `data` 转发与 `admitPhone` 读的是同一张表，不存在两个映射对不齐。
 */
const phoneIds = new WeakMap()

/** 登记手机身份；缺省时新分配一个。返回本连接最终生效的身份。 */
function phoneIdFor(socket, frame) {
  const given = String(frame?.phone_id ?? '').trim()
  if (given && given.length <= 64) {
    phoneIds.set(socket, given)
    return given
  }
  if (!phoneIds.has(socket)) phoneIds.set(socket, randomUUID())
  return phoneIds.get(socket)
}

/** 校验通过，正式授予该连接「这个房间的手机端」身份。 */
function admitPhone(target, socket, peer, phoneId) {
  if (target.phone && target.phone !== socket) {
    // 顶掉旧页面：手机上「刷新二维码」后旧页面还开着是常态，
    // 直接拒绝会让用户对着死页面反复扫码
    try {
      target.phone.close(4003, '被新页面接管')
    } catch {
      /* ignore */
    }
  }
  target.phone = socket
  send(socket, {
    t: 'hello_ok',
    room: target.room,
    access: target.viewOnly ? 'view' : 'control',
    tabs: target.tabs,
    phone_id: phoneId,
    public_key: target.publicKey,
  })
  if (target.device) send(target.device, { t: 'joined', phone_id: phoneId })
  log.info('phone_joined', { room: target.room, peer, phone: phoneId, access: target.viewOnly ? 'view' : 'control' })
}

/**
 * 校验一次提交的验证码。返回 true 表示通过。
 *
 * 这里叠了一层**跨房间的**每 IP 限流。房间内的 3 次锁定看着够用，但它
 * 可以被绕过：攻击者拿到链接后输错 2 次，等锁定计数被一次正确输入清零
 * （或者干脆每 3 次换一个房间），实际上等于没有上界。按 IP 累计才能给
 * 在线爆破一个真正的天花板。
 */
function checkCode(target, socket, given, peer) {
  const gate = codeLimiter.hit(peer)
  if (!gate.allowed) {
    log.warn('rate_limited', { peer, room: target.room, gate: 'code', count: gate.count, limit: CODE_ATTEMPT_PER_MIN })
    send(socket, { t: 'error', code: 'rate_limited', message: '尝试过于频繁，请稍后再试' })
    try {
      socket.close(4029, 'rate_limited')
    } catch {
      /* ignore */
    }
    return false
  }
  if (secretEquals(given, target.code)) return true
  rejectCode(target, socket, given, peer)
  return false
}

/**
 * 验证码错误。累计到上限即锁定：通知桌面端停掉远程、通知手机、
 * 销毁房间（链接与验证码同时作废）。
 */
function rejectCode(target, socket, given, peer) {
  target.codeAttempts += 1
  const left = MAX_CODE_ATTEMPTS - target.codeAttempts
  if (left > 0) {
    log.warn('code_rejected', { room: target.room, peer, attempts: target.codeAttempts })
    send(socket, { t: 'bad_code', attemptsLeft: left, message: '验证码不正确' })
    return
  }
  const reason = `验证码连续输错 ${target.codeAttempts} 次，远程已停止`
  log.warn('lockout', { room: target.room, peer, attempts: target.codeAttempts })
  // 桌面端收到后立刻停远程并弹提醒——这是「别人在试我的链接」的唯一信号
  if (target.device) {
    send(target.device, { t: 'security_lockout', reason, attempts: target.codeAttempts })
  }
  send(socket, { t: 'error', code: 'locked', message: '验证码错误次数过多，远程已停止' })
  try {
    socket.close(4001, 'locked')
  } catch {
    /* ignore */
  }
  destroyRoom(target.room, reason)
}

/**
 * 房间回收调度器。
 *
 * 不用固定间隔轮询：那样房间会最多比到期时间多活一个周期（按 60 秒算就是
 * 一个已经「过期」的链接还能多用一分钟）。改成算出**下一个**要到期的时间，
 * 睡到那一刻再醒，到期瞬间即销毁。
 *
 * 同样周期性地清一下限流窗口，否则 IP 多了内存只增不减。
 */
let expiryTimer = null
function scheduleExpiry() {
  if (expiryTimer) {
    clearTimeout(expiryTimer)
    expiryTimer = null
  }
  let earliest = Infinity
  for (const entry of rooms.values()) {
    if (entry.expiresAt < earliest) earliest = entry.expiresAt
  }
  const now = Date.now()
  const sweepAll = (at) => {
    connectLimiter.sweep(at)
    roomCreateLimiter.sweep(at)
    codeLimiter.sweep(at)
    enrollLimiter.sweep(at)
    // 失败聚合计数器同样要清：扫端口的 IP 会给每一台都留一条永久常驻的 Map
    failureCounter.sweep(at)
    // 管理会话挂在同一个清扫点上：另起一个定时器只会多一条永不退出的路径
    sweepAdminSessions(at)
    // 会话包过期清理同理：挂在既有清扫点上，末了它自己会 reschedule
    const removedPacks = sessionStore.prune(SESSION_PACK_TTL_DAYS * 24 * 60 * 60 * 1000)
    if (removedPacks > 0) {
      log.info('session_packs_expired', { count: removedPacks, days: SESSION_PACK_TTL_DAYS })
    }
  }
  if (earliest === Infinity) {
    // 没有房间：睡到下一个清理周期就够了
    expiryTimer = setTimeout(() => {
      expiryTimer = null
      sweepAll(Date.now())
      scheduleExpiry()
    }, SWEEP_INTERVAL_MS)
    expiryTimer.unref?.()
    return
  }
  // 留 50ms 余量，避免「算出来的 deadline 正好是现在」这种边界抖动
  const delay = Math.max(50, Math.min(earliest - now + 50, SWEEP_INTERVAL_MS))
  expiryTimer = setTimeout(() => {
    expiryTimer = null
    const current = Date.now()
    for (const [room, entry] of rooms) {
      // 到期是**无条件**的：以前会 `if (entry.phone) continue`，
      // 等于「只要手机一直挂着，房间密钥就永不过期」——那不叫有效期。
      if (current >= entry.expiresAt) {
        destroyRoom(room, '房间已到期，请回到桌面端重新生成二维码', 'room_expired')
      }
    }
    sweepAll(current)
    scheduleExpiry()
  }, delay)
  expiryTimer.unref?.()
}

/** 房间集合一变（建/销/换钥）就重算调度。 */
function rescheduleExpiry() {
  scheduleExpiry()
}

/**
 * 建房前的容量检查。
 *
 * 超限时先回收**最老的、且没有手机接入**的房间：那种房间的主人大概率已经
 * 走了，留着只是占位置。全都在用（都有手机）就真的一间也回收不掉，
 * 只能拒绝——这时候硬踢一间正在被人用的房间，比让新用户开不了更糟。
 */
function makeRoom(deviceId) {
  if (rooms.size < MAX_ROOMS) return { ok: true }
  const evictable = [...rooms.values()]
    .filter((entry) => !entry.phone)
    .sort((a, b) => a.createdAt - b.createdAt)
  const victim = evictable[0]
  if (victim) {
    destroyRoom(victim.room, '超出房间上限，回收最久未使用的房间', 'capacity')
    return { ok: true }
  }
  return { ok: false }
}

// ------------------------------------------------------------------ 静态资源

/** `resolveStatic` 的三种结果。分开成常量而不是用 null，避免调用处把 400 误判成 403。 */
const BAD_REQUEST = Symbol('bad-request')
const FORBIDDEN = Symbol('forbidden')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}

/**
 * 静态资源与面板的安全响应头。
 *
 * 远程端页面没有 Tauri 的 CSP 兜底（桌面端由 webview 注入），而它跑在公网
 * relay 上——XSS 一旦成立，房间里的一切（会话内容、PTY 输入）都在攻击者手里。
 * `nosniff` 同时挡住「把静态目录里的非 HTML 文件按 HTML 执行」这类 MIME 嗅探。
 */
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  // HSTS 只在 HTTPS 响应上被浏览器采纳（HTTP 上忽略），所以内网明文访问面板
  // 不受影响；经反代出来的公网页面则拿到「此后一律走 TLS」。不加
  // includeSubDomains：同一域下别的子域未必有 HTTPS。
  'strict-transport-security': 'max-age=15552000',
}

/**
 * 手机端页面的 CSP。
 *
 * 产物里只有同源脚本与同源 WebSocket；样式由 Element Plus 动态注入 `<style>`，
 * 所以 style-src 必须留 `'unsafe-inline'`（与桌面端 Tauri CSP 同一口径）。
 * 共享设置页还会直连人格市场 / 专家库 / npm 等 HTTPS 数据源，connect-src
 * 必须与桌面 CSP 一样保留 `https:`，否则远程端这些既有功能会被静默拦截。
 * `frame-ancestors 'none'` 与 `X-Frame-Options` 重复，是给只认 CSP 的浏览器兜底。
 */
const SITE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' https:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ')

/** 管理面板是单文件内联脚本 + 内联样式，脚本策略必须放行内联。 */
const ADMIN_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ')

/**
 * 解析静态文件路径。必须挡住 `..` 逃逸——否则 relay 会被当成任意文件读取器，
 * 而它跑在有公网地址的机器上。
 *
 * 基目录取 `webVersions.currentDir`（而不是 `PUBLIC_DIR`）：版本切换后
 * 它指向新的 `current/`，**下一个请求即刻生效**，不需要重启进程。
 * 旧布局下它就是 `PUBLIC_DIR` 本身，行为与改动前一致。
 *
 * `decodeURIComponent` 对畸形百分号编码（`/%`、`/%zz`）会抛 `URIError`。
 * 这个函数原先直接往外抛，调用点是 **async 的** http listener，Node 不消费
 * 它的 promise → unhandledRejection → 进程直接退出。也就是说一行
 * `GET /%` 就能把中转服务打挂，而且这还是条未认证的请求。实测复现过。
 */
function resolveStatic(urlPath) {
  let decoded
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0])
  } catch {
    return BAD_REQUEST
  }
  const relative = normalize(decoded).replace(/^[/\\]+/, '')
  const base = webVersions.currentDir
  const target = resolve(base, relative)
  if (target !== base && !target.startsWith(base + sep)) return FORBIDDEN
  return target
}

// ------------------------------------------------------------------ 管理面板

/**
 * 面板只在**内网网段**可达，且判定发生在任何鉴权之前。
 *
 * 顺序是有意的：不在白名单的请求连「面板存不存在」都探测不到，返回的是
 * 与普通 404 无法区分的东西。反过来（先 401 再判网段）等于对外暴露一个
 * 「这里有��需要口令」的入口，可以被无成本地扫出来。
 */
/**
 * 是否采信反代注入的 `X-Real-IP` / `X-Forwarded-For`。
 *
 * **默认关闭**。这两个头是客户端可控的：无条件采信等于把「面板的网段白名单」
 * 交给访客自己填——加一个 `X-Real-IP: 192.168.1.50` 就能从外网进到面板的
 * 登录流程，连登录限流都能靠轮换该头绕过去。
 *
 * 什么时候该开：**确实在本机前面挂了反代**（nginx / Caddy），且反代
 * **覆盖**（而不是透传）这两个头。此时 socket 地址恒为 127.0.0.1，
 * 真实客户端 IP 只存在于头里，不采信就分不出是谁。
 *
 * 开这个开关的责任在部署者：反代必须覆盖式地设置
 * `proxy_set_header X-Real-IP $remote_addr;`（README 的示例已按此写）。
 */
const TRUST_PROXY_MODE = env('TRUST_PROXY', '').toLowerCase()
const TRUST_PROXY = /^(1|true|yes|on|any)$/.test(TRUST_PROXY_MODE)
/** `any` 跳过「来源必须是内网/回环」的检查——只有反代本身在公网时才需要。 */
const TRUST_PROXY_ANY = TRUST_PROXY_MODE === 'any'

/**
 * 取真实客户端 IP。
 *
 * `TRUST_PROXY` 开启时按「反代注入的头 → 第一个 X-Forwarded-For 跳」取；
 * 关闭时一律用 socket 地址（也就是真正连上来的那个 IP）。
 */
function clientIp(req) {
  const socketIp = String(req.socket?.remoteAddress ?? '')
  if (!TRUST_PROXY) return socketIp
  // 纵深防御：只有**内网/回环**来源才允许携带可信代理头。反代就在这些
  // 网段里；如果 8787 被公网直连（防火墙配错），来源是公网地址，头一律
  // 不算数——否则一个 `X-Real-IP: 192.168.1.5` 就能绕过面板白名单。
  if (!TRUST_PROXY_ANY && !isPrivatePeer(socketIp)) return socketIp
  const real = String(req.headers['x-real-ip'] ?? '').trim()
  if (real) return real.slice(0, 64)
  // X-Forwarded-For 是「客户端自报, 代理1, 代理2 …」的追加链：最左一段是
  // 访客自己填的，只有**最后一跳**是最近一台代理写进来的。取第一跳等于
  // 让访客自己声明来源 IP——网段白名单与按 IP 限流全部失效。
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').trim()
  if (forwarded) {
    const hops = forwarded.split(',')
    const last = String(hops[hops.length - 1] ?? '').trim()
    if (last) return last.slice(0, 64)
  }
  return socketIp
}

/**
 * IPv4 → 数值；IPv6 记 0（不进白名单，除非部署者显式放开）。
 *
 * `::ffff:a.b.c.d` 是双栈监听（`HOST=::`）下 IPv4 客户端的实际形态：
 * 不剥前缀会让**所有** IPv4 来源都判成 0，管理面板在网络白名单里也不可达。
 */
function ipToNumber(ip) {
  const text = String(ip ?? '').replace(/^::ffff:/i, '')
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (!match) return 0
  const [a, b, c, d] = match.slice(1, 5).map((part) => Number(part))
  if ([a, b, c, d].some((part) => part > 255)) return 0
  return ((a << 24) >>> 0) + (b << 16) + (c << 8) + d
}

/** 回环 / RFC1918 / IPv6 回环与内网段。TRUST_PROXY 只对这些来源采信代理头（`any` 例外）。 */
function isPrivatePeer(ip) {
  const text = String(ip ?? '').toLowerCase()
  // IPv6 没有 ipToNumber 的口径：回环 ::1、ULA fc00::/7、link-local fe80::/10
  // 都是内网来源。不认的话，反代监听 ::1 时所有代理头被丢，白名单与限流
  // 全部退化成「同一个来源」。
  if (text === '::1') return true
  if (/^f[cd][0-9a-f]{0,2}:/.test(text) || /^fe[89ab][0-9a-f]{0,2}:/.test(text)) return true
  const value = ipToNumber(text)
  if (!value) return false
  const inNet = (base, mask) => ((value & mask) >>> 0) === base
  return (
    inNet(0x7f000000, 0xff000000) ||
    inNet(0x0a000000, 0xff000000) ||
    inNet(0xac100000, 0xfff00000) ||
    inNet(0xc0a80000, 0xffff0000)
  )
}

/** '192.168.0.0/16' → { base, mask }。配置写错时整段白名单失效（拒绝优先）。 */
const ADMIN_CIDRS = ADMIN_ALLOW_CIDR.map((item) => {
  const [address, bits] = item.split('/')
  const base = ipToNumber(address)
  const prefix = Number(bits ?? 32)
  if (!base || !Number.isFinite(prefix) || prefix < 0 || prefix > 32) {
    log.warn('admin_cidr_invalid', { cidr: item })
    return null
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return { base: (base & mask) >>> 0, mask }
}).filter(Boolean)

/** 黑名单同一套解析；写错的一条忽略，不影响其余条目。 */
const ADMIN_DENY_CIDRS = ADMIN_DENY_CIDR.map((item) => {
  const [address, bits] = item.split('/')
  const base = ipToNumber(address)
  const prefix = Number(bits ?? 32)
  if (!base || !Number.isFinite(prefix) || prefix < 0 || prefix > 32) {
    log.warn('admin_deny_cidr_invalid', { cidr: item })
    return null
  }
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return { base: (base & mask) >>> 0, mask }
}).filter(Boolean)

function ipAllowed(ip) {
  const value = ipToNumber(ip)
  if (!value) return false
  // 黑名单优先：反代出口 IP 命中即拒，不看白名单
  if (ADMIN_DENY_CIDRS.some((cidr) => (value & cidr.mask) >>> 0 === cidr.base)) return false
  return ADMIN_CIDRS.some((cidr) => (value & cidr.mask) >>> 0 === cidr.base)
}

/** 会话表。进程内存：重启即失效——管理会话不该比这更持久。 */
const adminSessions = new Map()
/** 每 IP 登录尝试。口令爆破是面板唯一值得防的攻击。 */
const adminLoginLimiter = new SlidingWindow(ADMIN_LOGIN_LIMIT, 15 * 60 * 1000)

function adminPeer(req) {
  return clientIp(req)
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie ?? '')
  for (const part of raw.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return ''
}

function json(res, status, payload, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
    ...headers,
  })
  res.end(JSON.stringify(payload))
}

/** 读请求体。上限 64KB：面板的表单都很小，不设上限就是一条打内存的请求。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text ? JSON.parse(text) : {})
      } catch (error) {
        reject(new Error(`bad json: ${String(error?.message ?? error)}`))
      }
    })
    req.on('error', reject)
  })
}

/** 清理过期会话。挂在既有的清扫定时器上，不另起一个。 */
function sweepAdminSessions(now = Date.now()) {
  for (const [token, expires] of adminSessions) {
    if (expires <= now) adminSessions.delete(token)
  }
}

function adminAuthenticated(req) {
  const token = readCookie(req, 'omp_admin')
  if (!token) return false
  const expires = adminSessions.get(token)
  if (!expires) return false
  if (expires <= Date.now()) {
    adminSessions.delete(token)
    return false
  }
  return true
}

/**
 * 读 relay 自己的日志给面板看。
 *
 * 读**日志文件**而不是 journalctl：部署形态不统一——systemd 起的能上
 * journald，直接 `./run.sh` 起的 stdout 挂在终端上什么都不留。走文件
 * 两种形态都拿得到，代价只是部署时把 stdout 重定向到 LOG_FILE 指向的位置。
 *
 * 只读末尾 4 MiB：日志会一直长，全量读进来面板一打开就吃掉几百 MB。
 */
async function readLogLines({ event = '', limit = 300 } = {}) {
  const file = resolve(HERE, env('LOG_FILE', 'relay.log'))
  try {
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      const span = Math.min(size, 4 * 1024 * 1024)
      const buffer = Buffer.alloc(span)
      await handle.read(buffer, 0, span, size - span)
      const lines = buffer
        .toString('utf8')
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .filter((line) => (event ? line.includes(`"event":"${event}"`) : true))
        .slice(-limit)
      return { lines, file }
    } finally {
      await handle.close()
    }
  } catch (error) {
    return { lines: [], file, error: String(error?.message ?? error) }
  }
}
/** 审计：谁、从哪、对谁做了什么、结果如何。 */
function audit(req, action, target, ok, reason = '') {
  log.warn('admin_audit', { action, target, ok, peer: adminPeer(req), ...(reason ? { reason } : {}) })
}

/**
 * 取 release 目录下的一个小文本文件（清单 / 签名）。取不到一律回 null：
 * 调用方按「没验签」处理，fail-closed。
 */
async function fetchReleaseText(url) {
  try {
    const response = await fetch(url)
    return response.ok ? await response.text() : null
  } catch {
    return null
  }
}

/**
 * 管理面板的请求分发。返回 false 表示「不是本函数该管的」。
 *
 * 顺序：网段（黑名单 → 白名单）→ 面板是否启用 → 会话 → 具体路由。
 * **网段在最前**是安全要求，其余的顺序只影响提示是否友好。
 */
async function handleAdmin(req, res) {
  const path = (req.url ?? '').split('?')[0]
  if (!path.startsWith('/admin')) return false

  // 1) 网段（黑名单优先于白名单）。早于一切：探测者拿到的应当是 404 而不是 401。
  if (!ipAllowed(clientIp(req))) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
    res.end('not found')
    return true
  }

  // 2) 面板本身是否启用（没设口令就是没开）
  if (!ADMIN_PASSWORD_HASH) {
    json(res, 404, { error: 'admin_disabled' })
    return true
  }

  // 3) 面板页本身：网段与启用检查都过了才给。不含任何数据，交互全靠
  //    下面的 /admin/api/*；所以这里不需要会话，登录前就得能打开。
  if ((path === '/admin' || path === '/admin/' || path === '/admin.html') && req.method === 'GET') {
    let html
    try {
      html = await readFile(join(HERE, 'public', 'admin.html'))
    } catch {
      json(res, 500, { error: 'admin_page_missing' })
      return true
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      // 面板是随服务一起升级的，必须每次回源，否则改完不生效
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      'content-security-policy': ADMIN_CSP,
    })
    res.end(html)
    return true
  }

  // 4) 登录接口：不需要已有会话，其余都需要
  if (path === '/admin/api/login') {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' })
      return true
    }
    const peer = adminPeer(req)
    const gate = adminLoginLimiter.hit(peer)
    if (!gate.allowed) {
      audit(req, 'login', '', false, 'rate_limited')
      log.warn('admin_login_rate_limited', { peer, count: gate.count, limit: ADMIN_LOGIN_LIMIT })
      json(res, 429, { error: 'rate_limited' })
      return true
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      json(res, 400, { error: 'bad_request', reason: String(error?.message ?? error) })
      return true
    }
    // 常量时间比对：口令错没错不体现在耗时上。
    // 走**异步** KDF：同步 scryptSync 会阻塞事件循环约 10ms，
    // 面板登录是未认证路径，不能让它把整个服务卡住。
    if (!(await verifyKeyAsync(String(body.password ?? ''), ADMIN_PASSWORD_HASH))) {
      audit(req, 'login', '', false, 'bad_password')
      log.warn('admin_login_failed', { peer })
      json(res, 401, { error: 'bad_password' })
      return true
    }
    const token = randomBytes(24).toString('base64url')
    adminSessions.set(token, Date.now() + ADMIN_SESSION_MS)
    audit(req, 'login', '', true)
    const maxAge = Math.floor(ADMIN_SESSION_MS / 1000)
    // 只在真正走 HTTPS 时加 Secure：内网直连是明文 HTTP，无条件加会让
    // 管理员登录后浏览器直接丢弃 cookie。
    const secure =
      ADMIN_COOKIE_SECURE ||
      Boolean(req.socket?.encrypted) ||
      /^https$/i.test(String(req.headers['x-forwarded-proto'] ?? '').trim())
    json(
      res,
      200,
      { ok: true, expiresIn: maxAge },
      { 'set-cookie': `omp_admin=${token}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${maxAge}${secure ? '; Secure' : ''}` },
    )
    return true
  }

  // 4) 其余接口都要会话
  if (!adminAuthenticated(req)) {
    json(res, 401, { error: 'unauthorized' })
    return true
  }

  if (path === '/admin/api/logout' && req.method === 'POST') {
    adminSessions.delete(readCookie(req, 'omp_admin'))
    audit(req, 'logout', '', true)
    json(res, 200, { ok: true }, { 'set-cookie': 'omp_admin=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0' })
    return true
  }

  // 码表：列出 / 生成 / 改 / 吊销
  if (path === '/admin/api/codes' && req.method === 'GET') {
    // 带上每把码名下的设备台数，面板不必二次请求
    json(res, 200, {
      keys: enrollTable.list().map((record) => ({
        ...record,
        deviceCount: registry.countByEnrollId(record.id),
      })),
    })
    return true
  }

  if (path === '/admin/api/codes' && req.method === 'POST') {
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      json(res, 400, { error: 'bad_request', reason: String(error?.message ?? error) })
      return true
    }
    const created = enrollTable.create(body.label, body.maxDevices)
    audit(req, 'create_code', created.id, true, body.label ? String(body.label) : '')
    // 明文只在这里出现一次，之后 list() 永远拿不到
    json(res, 201, {
      id: created.id,
      secret: created.secret,
      label: created.record.label,
      maxDevices: created.record.maxDevices,
    })
    return true
  }

  const codeMatch = /^\/admin\/api\/codes\/([A-Za-z0-9-]+)$/.exec(path)
  if (codeMatch) {
    const id = codeMatch[1]
    if (!enrollTable.byId(id)) {
      json(res, 404, { error: 'not_found' })
      return true
    }
    if (req.method === 'PATCH') {
      let body
      try {
        body = await readBody(req)
      } catch (error) {
        json(res, 400, { error: 'bad_request', reason: String(error?.message ?? error) })
        return true
      }
      const updated = enrollTable.update(id, body, registry.countByEnrollId(id))
      audit(req, 'update_code', id, true)
      json(res, 200, { key: updated })
      return true
    }
    if (req.method === 'DELETE') {
      const ok = enrollTable.revoke(id)
      audit(req, 'revoke_code', id, ok)
      json(res, ok ? 200 : 404, ok ? { ok } : { error: 'not_found' })
      return true
    }
    json(res, 405, { error: 'method_not_allowed' })
    return true
  }

  // 设备表：给面板看「哪个码带进来几台」
  if (path === '/admin/api/devices' && req.method === 'GET') {
    json(res, 200, { devices: registry.list() })
    return true
  }

  // 吊销一台设备：删表 + 当场关闭它的连接与房间。
  //
  // 「删表」与「断连接」必须一起做：只删表的话，已建立的 WebSocket 与房间
  // 都还活着，那台机器能继续用到 socket 自己断——吊销就成了「下次生效」，
  // 而手机丢失场景要的是**立刻**失效。
  const deviceMatch = /^\/admin\/api\/devices\/([A-Za-z0-9._-]+)$/.exec(path)
  if (deviceMatch) {
    const id = decodeURIComponent(deviceMatch[1])
    if (req.method !== 'DELETE') {
      json(res, 405, { error: 'method_not_allowed' })
      return true
    }
    const ok = registry.revoke(id)
    // 关连接：设备 socket 与它名下的房间。房间销毁会顺带把手机踢下线
    // （destroyRoom 给 phone 发 closed）。
    const socket = deviceSockets.get(id)
    if (socket) {
      try {
        socket.close(4001, '设备已吊销')
      } catch {
        /* 已在关闭流程里，忽略 */
      }
      deviceSockets.delete(id)
    }
    for (const entry of [...rooms.values()]) {
      if (entry.deviceId === id) destroyRoom(entry.room, '设备已吊销', 'device_revoked')
    }
    audit(req, 'revoke_device', id, ok)
    log.warn('device_revoked', { device: id, ok })
    json(res, ok ? 200 : 404, ok ? { ok } : { error: 'not_found' })
    return true
  }

  // 房间表：列出 / 关闭。
  //
  // 「踢手机」的精确形态：只断这一间房的手机，桌面端连接与其它房间不受
  // 影响。比刷新二维码（换 roomId + 换密钥，桌面端那侧也要重来）精确得多。
  if (path === '/admin/api/rooms' && req.method === 'GET') {
    json(res, 200, {
      rooms: [...rooms.values()].map((entry) => ({
        room: entry.room,
        deviceId: entry.deviceId,
        viewOnly: entry.viewOnly,
        hasPhone: Boolean(entry.phone),
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      })),
    })
    return true
  }

  const roomMatch = /^\/admin\/api\/rooms\/([A-Za-z0-9_-]+)$/.exec(path)
  if (roomMatch) {
    const room = decodeURIComponent(roomMatch[1])
    if (req.method !== 'DELETE') {
      json(res, 405, { error: 'method_not_allowed' })
      return true
    }
    if (!rooms.has(room)) {
      json(res, 404, { error: 'not_found' })
      return true
    }
    destroyRoom(room, '房间已被管理员关闭', 'room_closed')
    audit(req, 'close_room', room, true)
    json(res, 200, { ok: true })
    return true
  }

  // 共享模型配置桶：列出 / 删除。**只列元数据，不回传 payload**——
  // 密文虽然解不开，把它塞进 HTTP 响应等于给面板开一条下载全部组配置的路。
  if (path === '/admin/api/model-buckets' && req.method === 'GET') {
    json(res, 200, { buckets: modelConfig.list() })
    return true
  }

  const bucketMatch = /^\/admin\/api\/model-buckets\/(.+)$/.exec(path)
  if (bucketMatch) {
    const bucket = decodeURIComponent(bucketMatch[1])
    if (req.method === 'DELETE') {
      // 删除权在部署者手上，不在桌面端：同一把码下任何一台电脑都能抹掉
      // 全组配置，这个权力的破坏半径太大。桌面端只重置自己的本地记账。
      const ok = modelConfig.delete(bucket)
      audit(req, 'delete_model_bucket', bucket, ok)
      json(res, ok ? 200 : 404, ok ? { ok } : { error: 'not_found' })
      return true
    }
    json(res, 405, { error: 'method_not_allowed' })
    return true
  }

  // 会话包：只读概览 + 删除。内容永远是密文，面板看不了也无法预览。
  if (path === '/admin/api/session-packs' && req.method === 'GET') {
    json(res, 200, { buckets: sessionStore.listBuckets() })
    return true
  }

  const packMatch = /^\/admin\/api\/session-packs\/([^/]+)\/([^/]+)$/.exec(path)
  if (packMatch) {
    const bucket = decodeURIComponent(packMatch[1])
    const sessionId = decodeURIComponent(packMatch[2])
    if (req.method === 'DELETE') {
      // 与模型桶同一条口径：删除权在部署者手上。同一把码下任何一台电脑
      // 都能抹掉全组会话包，这个权力的破坏半径太大。
      const ok = sessionStore.delete(bucket, sessionId)
      audit(req, 'delete_session_pack', `${bucket}/${sessionId}`, ok)
      json(res, ok ? 200 : 404, ok ? { ok } : { error: 'not_found' })
      return true
    }
    json(res, 405, { error: 'method_not_allowed' })
    return true
  }

  // 网页版本：查 / 暂存 / 上线 / 回滚。
  //
  // 这一组接口改的是**线上页面**，破坏半径比删一个会话包大得多，所以：
  // - 下载地址只能来自部署配置（WEB_RELEASE_URL），不接受请求体里的 URL；
  // - 激活前校验 version.json 与包名一致（WebVersionStore 内做）；
  // - 全部走 audit，与其它面板操作同一口径。
  if (path === '/admin/api/web-version' && req.method === 'GET') {
    json(res, 200, {
      ...webVersions.snapshot(),
      legacy: webVersions.legacy,
      releaseUrl: WEB_RELEASE_URL ? 'configured' : '',
      bundleLimit: WEB_BUNDLE_LIMIT,
    })
    return true
  }

  if (path === '/admin/api/web-version/check' && req.method === 'POST') {
    if (!WEB_RELEASE_URL) {
      json(res, 400, { error: 'no_release_url', reason: '未配置 WEB_RELEASE_URL' })
      return true
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      json(res, 400, { error: 'bad_request', reason: String(error?.message ?? error) })
      return true
    }
    // {version} 占位符由部署者填在配置里；这里只替换，不拼接请求体内容。
    // replaceAll：URL 里可能同时出现版本号目录和文件名两处占位符，
    // 只 replace 一次会留下字面 {version}，表现为「明明有附件却 404」。
    const requested = String(body.version ?? '').trim()
    const url = WEB_RELEASE_URL.replaceAll('{version}', requested)
    if (!/^https?:\/\//i.test(url) || !WEB_RELEASE_URL.includes('{version}')) {
      json(res, 400, { error: 'bad_release_url' })
      return true
    }
    const current = webVersions.current()
    // 只判「在不在」：面板据此告诉用户有没有新版、能不能暂存。真正下载
    // 前还要过一遍 bundle 名/大小/解包校验，所以这里不承诺可用。
    const found = await probeReleaseAsset(url)
    audit(req, 'check_web', requested, found)
    json(res, 200, {
      requested,
      url,
      currentVersion: current.version,
      same: current.version === requested,
      hasNewer: found && current.version !== requested,
    })
    return true
  }

  if (path === '/admin/api/web-version/stage' && req.method === 'POST') {
    if (webVersions.legacy) {
      json(res, 409, { error: 'legacy_layout', reason: '旧布局不支持版本管理，请先迁移到 current/' })
      return true
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      json(res, 400, { error: 'bad_request', reason: String(error?.message ?? error) })
      return true
    }
    // 面板只填版本号，URL 由部署配置拼——请求体里的任意 URL 一律不接受，
    // 否则这个接口就是 SSRF 跳板。
    if (!WEB_RELEASE_URL) {
      json(res, 400, { error: 'no_release_url', reason: '未配置 WEB_RELEASE_URL' })
      return true
    }
    const requested = String(body.version ?? '').trim()
    if (!requested) {
      json(res, 400, { error: 'bad_request', reason: '缺少版本号' })
      return true
    }
    const url = WEB_RELEASE_URL.replaceAll('{version}', requested)
    if (!/^https?:\/\//i.test(url) || !WEB_RELEASE_URL.includes('{version}')) {
      json(res, 400, { error: 'bad_release_url' })
      return true
    }
    const expected = BUNDLE_VERSION_RE.exec(url.replace(/\\/g, '/').split('/').pop() ?? '')
    if (!expected) {
      json(res, 400, { error: 'bad_bundle_name', reason: '附件名须为 remote-web-<version>.tar.gz' })
      return true
    }
    // 下载到版本根下，**文件名与 URL 里的完全一致**：WebVersionStore.stage
    // 用 `^remote-web-(.+)\.tar\.gz$` 从文件名对账包内 version.json，加任何
    // 前缀都会让锚定失效（表现为「包名不符合」而包本身没问题）。
    const bundlePath = join(PUBLIC_DIR, expected[0])
    const rejectUnverified = (reason) => {
      audit(req, 'stage_web', expected[1], false, `unverified: ${reason}`)
      json(res, 400, { error: 'unverified_bundle', reason: `网页包未通过签名校验：${reason}` })
    }
    // 清单与签名和包在同一个 release 目录下，先取：缺了就不必再下整个包
    const releaseDir = url.slice(0, url.lastIndexOf('/') + 1)
    const manifest = await fetchReleaseText(`${releaseDir}SHA256SUMS`)
    const signature = await fetchReleaseText(`${releaseDir}SHA256SUMS.sig`)
    if (!manifest || !signature) {
      rejectUnverified(!manifest ? 'release 上没有 SHA256SUMS' : 'release 上没有 SHA256SUMS.sig')
      return true
    }
    try {
      const response = await fetch(url)
      if (!response.ok) {
        audit(req, 'stage_web', expected[1], false, `download_${response.status}`)
        json(res, 502, { error: 'download_failed', status: response.status })
        return true
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length > WEB_BUNDLE_LIMIT) {
        audit(req, 'stage_web', expected[1], false, 'too_large')
        json(res, 413, { error: 'too_large', limit: WEB_BUNDLE_LIMIT })
        return true
      }
      // 来源校验先于落盘，顺序与桌面端一致：先验清单签名，再比包哈希。
      // 网页包会被推给全部手机、再经命令代理控制桌面，来路不明的包不能上线。
      const verdict = verifyWebBundle({
        bundle: buffer,
        assetName: expected[0],
        manifest,
        signatureB64: signature,
        publicKeyB64: WEB_UPDATE_PUBLIC_KEY,
      })
      if (!verdict.ok) {
        rejectUnverified(verdict.reason)
        return true
      }
      writeFileSync(bundlePath, buffer)
      const staged = webVersions.stage(bundlePath)
      audit(req, 'stage_web', staged.version, true)
      json(res, 200, { staged })
      return true
    } catch (error) {
      audit(req, 'stage_web', expected[1], false, String(error?.message ?? error))
      json(res, 400, { error: 'stage_failed', reason: String(error?.message ?? error) })
      return true
    } finally {
      rmSync(bundlePath, { force: true })
    }
  }

  if (path === '/admin/api/web-version/activate' && req.method === 'POST') {
    if (webVersions.legacy) {
      json(res, 409, { error: 'legacy_layout' })
      return true
    }
    try {
      const activated = webVersions.activate()
      audit(req, 'activate_web', activated.version, true)
      // 通知所有在线手机：页面已更新，刷新后生效。不断连接——正在进行的
      // 会话不受影响，用户自己决定什么时候刷新。
      const notified = notifyWebUpdate(activated.version)
      json(res, 200, { activated, notified })
    } catch (error) {
      audit(req, 'activate_web', '', false, String(error?.message ?? error))
      json(res, 400, { error: 'activate_failed', reason: String(error?.message ?? error) })
    }
    return true
  }

  if (path === '/admin/api/web-version/rollback' && req.method === 'POST') {
    if (webVersions.legacy) {
      json(res, 409, { error: 'legacy_layout' })
      return true
    }
    try {
      const rolled = webVersions.rollback()
      audit(req, 'rollback_web', rolled.version, true)
      const notified = notifyWebUpdate(rolled.version)
      json(res, 200, { rolledBack: rolled, notified })
    } catch (error) {
      audit(req, 'rollback_web', '', false, String(error?.message ?? error))
      json(res, 400, { error: 'rollback_failed', reason: String(error?.message ?? error) })
    }
    return true
  }

  // 日志：读的是 journald 里 relay 自己写的那份，与 `journalctl -u <unit>` 同一来源。
  // 过滤在本地做而不是用 journalctl 的 -g：那个参数要 systemd 237+，
  // 老版本上会直接报错而不是忽略。
  if (path === '/admin/api/logs' && req.method === 'GET') {
    const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '')
    const event = String(query.get('event') ?? '').trim()
    const limit = Math.max(20, Math.min(500, Number(query.get('limit')) || 300))
    const data = await readLogLines({ event, limit })
    json(res, 200, data)
    return true
  }

  return false
}

const server = createServer(async (req, res) => {
  // 管理面板。**网段判定放在最前面**：不在白名单的来源连 404 都拿不到，
  // 更谈不上知道这里有个需要口令的入口。
  if ((req.url ?? '').startsWith('/admin')) {
    const handled = await handleAdmin(req, res)
    if (handled !== false) return
    // 走到这里说明路径在 /admin 下但没匹配到任何接口：回 404，
    // 不落回静态目录——那里只有手机端页面，回落会让人以为面板坏了
    json(res, 404, { error: 'not_found' })
    return
  }
  // 静态与健康检查只接受只读方法。此前 TRACE/OPTIONS 也会落进静态分支
  // 回 200 index.html——虽不回显请求，但没必要给非只读方法留入口。
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', ...SECURITY_HEADERS })
    res.end()
    return
  }
  // 健康检查：给反代做探活用。
  // **只回 ok**：房间数/设备数/「当前能否注册」都是运营信息，尤其
  // enrollmentOpen 直接告诉攻击者「现在能拿新设备密钥」，这类情报不该
  // 挂在无鉴权的公开端点上。面板（受网段 + 口令保护）里已经能看到这些。
  //
  // instanceId 是**部署者自己设**的实例标识（env），仅用于「确认连上的是
  // 不是本次启动的那个实例」——端口被占时新实例起不来，而探活会打到旧实例
  // 上。不设则不出现在响应里（不对外暴露任何东西）。
  if (req.url === '/healthz') {
    const payload = { ok: true }
    if (INSTANCE_ID) payload.instanceId = INSTANCE_ID
    res.writeHead(200, { 'content-type': 'application/json', ...SECURITY_HEADERS })
    res.end(JSON.stringify(payload))
    return
  }
  // 链接形如 /r/<roomId>，回落到手机端首页；密钥在 fragment 里，服务器收不到
  const candidate = resolveStatic(req.url || '/')
  if (candidate === BAD_REQUEST) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
    res.end('地址编码不合法')
    return
  }
  if (candidate === FORBIDDEN) {
    res.writeHead(403, SECURITY_HEADERS).end('forbidden')
    return
  }
  let target = candidate
  try {
    const info = await stat(target)
    if (info.isDirectory()) target = join(target, 'index.html')
    await stat(target)
  } catch {
    // 版本切换后，旧页面仍可能请求旧 hash chunk；previous/ 保留的正是这些文件。
    const relativePath = target.slice(webVersions.currentDir.length + 1).replace(/\\/g, '/')
    const isAsset = relativePath.startsWith('assets/')
    let previousInfo
    if (!webVersions.legacy && isAsset) {
      try {
        previousInfo = await stat(join(webVersions.previousDir, relativePath))
      } catch {
        /* 上一版没有该资源，资源路径不回退 HTML */
      }
    }
    if (previousInfo?.isFile()) {
      target = join(webVersions.previousDir, relativePath)
    } else if (!isAsset) {
      // 只有非资源路径才回退新版 index.html，避免旧 chunk 404 时拿到 HTML 执行。
      target = null
      for (const name of ['index.html', 'mobile.html']) {
        const candidateIndex = join(webVersions.currentDir, name)
        try {
          await stat(candidateIndex)
          target = candidateIndex
          break
        } catch {
          /* 试下一个 */
        }
      }
    }
    if (!target) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
      res.end('手机端页面未部署：请把 build:mobile 的产物放进 public/')
      return
    }
  }
  try {
    const body = await readFile(target)
    const isHtml = target.endsWith('.html')
    res.writeHead(200, {
      'content-type': MIME[extname(target)] || 'application/octet-stream',
      // 手机端资源带 hash，内容不会变；index.html 必须每次回源否则更新不生效
      'cache-control': isHtml ? 'no-cache' : 'public, max-age=31536000, immutable',
      ...SECURITY_HEADERS,
      ...(isHtml ? { 'content-security-policy': SITE_CSP } : {}),
    })
    res.end(body)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS })
    res.end('手机端页面未部署：请把 build:mobile 的产物放进 public/')
  }
})

// ------------------------------------------------------------------ WebSocket

const wss = new WebSocketServer({
  server,
  path: '/ws',
  // ws 默认 100 MiB/帧。未认证的一条连接只要发一个满帧，ws 会**先把整条
  // 缓冲完**再触发 message，峰值内存翻倍——几条并发就 OOM。而 data 帧装的
  // 只是一行 omp NDJSON（或手机上行的一帧 prompt）。
  //
  // v3 的 data.payload 是密文：8 MiB 明文经 AEAD + base64url 后约 11.2 MiB。
  // 上限取 12 MiB，与桌面端 MAX_ENCRYPTED_PAYLOAD_BYTES 同口径。
  maxPayload: 12 * 1024 * 1024,
  // 显式关掉：perMessageDeflate 开着的话，一个高压缩比的小包能膨胀成压缩炸弹
  perMessageDeflate: false,
})

wss.on('connection', (socket, request) => {
  // 与 HTTP 路径同一套可信判定（见 clientIp）：反代在回环上时采信它注入的头
  // （拿到真实客户端 IP，限流才有意义），否则一律用 socket 地址——
  // 客户端伪造的头一律不算数。
  const peer = clientIp(request)
  /** 反代/直连都可能改写 Host，取不到时留空由 linkOf 兜底 */
  const requestHost = request.headers.host || ''
  /** 首帧握手之后才知道对面是谁 */
  let role = null
  let entry = null
  let deviceId = null
  /** 建房限流按连接计：同一 IP 重连不会继承上一条连接的配额。 */
  const connId = randomUUID()

  // 建连限流。放在最前面：握手之前就把明显超量的连接挡掉，
  // 否则攻击者可以在鉴权之前先耗光你的连接数。
  const connectGate = connectLimiter.hit(peer)
  if (!connectGate.allowed) {
    log.warn('rate_limited', { peer, gate: 'connect', count: connectGate.count, limit: CONNECT_PER_MIN })
    send(socket, { t: 'error', code: 'rate_limited', message: '连接过于频繁，请稍后再试' })
    socket.close(4029, 'rate_limited')
    return
  }
  log.debug('connect', { peer })

  // 未认证连接的两道上界（见 HANDSHAKE_TIMEOUT_MS 的说明）：超时关闭 +
  // 同来源并发上限。只作用于「还没完成 hello」的连接；鉴权成功即释放，
  // 不影响已建立的长连接。
  const pendingNow = (pendingByPeer.get(peer) ?? 0) + 1
  if (pendingNow > MAX_PENDING_PER_PEER) {
    log.warn('rate_limited', { peer, gate: 'pending', count: pendingNow, limit: MAX_PENDING_PER_PEER })
    send(socket, { t: 'error', code: 'rate_limited', message: '未认证连接过多，请稍后再试' })
    socket.close(4029, 'rate_limited')
    return
  }
  pendingByPeer.set(peer, pendingNow)
  let pendingReleased = false
  const releasePending = () => {
    if (pendingReleased) return
    pendingReleased = true
    const left = (pendingByPeer.get(peer) ?? 1) - 1
    if (left > 0) pendingByPeer.set(peer, left)
    else pendingByPeer.delete(peer)
  }
  const handshakeTimer = setTimeout(() => {
    if (role) return
    log.warn('handshake_timeout', { peer })
    try {
      socket.close(4408, 'handshake_timeout')
    } catch {
      /* 已断开 */
    }
  }, HANDSHAKE_TIMEOUT_MS)
  handshakeTimer.unref?.()
  /** 鉴权通过：从「未认证」配额里退出，并停掉握手超时。 */
  const authenticated = () => {
    releasePending()
    clearTimeout(handshakeTimer)
  }

  /**
   * 握手失败一定要落日志：客户端只看到 socket 关闭，
   * 服务端不记的话排查时两边对不上，只能靠猜。
   *
   * 鉴权类失败额外喂给聚合计数器——单个 IP 反复失败本身就是要报警的事件。
   */
  const fail = (code, message, detail = {}) => {
    releasePending()
    log.warn('handshake_rejected', { peer, code, reason: message, ...detail })
    if (code === 'bad_secret' || code === 'unknown_device' || code === 'key_expired' || code === 'bad_enroll') {
      if (failureCounter.hit(peer)) {
        log.error('auth_failure_burst', { peer, count: failureCounter.count(peer) })
      }
    }
    send(socket, { t: 'error', code, message })
    socket.close(4000, code)
  }

  // 消息处理是 **async**：注册码校验走异步 scrypt（同步版会阻塞事件循环）。
  // ws 不会消费 handler 返回的 promise，所以内部必须自己兜住异常——
  // 一次未捕获的 rejection 会打成 unhandledRejection 并可能终止进程。
  socket.on('message', (raw) => {
    void handleMessage(raw).catch((error) => {
      log.warn('internal_error', { peer, reason: String(error?.message ?? error) })
      try {
        socket.close(1011, 'internal_error')
      } catch {
        /* 已在关闭流程里，忽略 */
      }
    })
  })

  async function handleMessage(raw) {
    // 未认证阶段只该收到 hello（几百字节）。在 JSON.parse 之前按原始
    // 字节数拒绝：一条 12 MiB 的 hello 会先被完整解析成对象，后面再
    // 检查字段就已经白花了一次解析与内存。
    if (!role && raw.length > 8 * 1024) return fail('bad_frame', '握手帧过大')
    let frame
    try {
      frame = JSON.parse(raw.toString())
    } catch {
      return fail('bad_frame', '不是合法的 JSON 帧')
    }

    /* ---------------- 握手 ---------------- */
    if (!role) {
      if (frame?.t !== 'hello') return fail('hello_required', '首帧必须是 hello')

      // 未认证字段的长度上界：room/key/enroll 会进 Map 或 Buffer，一条
      // 12 MiB 的字符串在这里就是一次白给的内存分配（ws 已按帧限 12 MiB）。
      if (
        String(frame.room ?? '').length > 64 ||
        String(frame.key ?? '').length > 128 ||
        String(frame.enroll ?? '').length > 256
      ) {
        return fail('bad_frame', '握手字段超长')
      }

      if (frame.role === 'device' || frame.device_id) {
        if (frame.protocol !== PROTOCOL_VERSION) {
          // 这条会直接显示在手机上，得说清该做什么，而不是丢一个
          // 「协议版本不匹配（服务端 2）」让人干瞪眼
          return fail('bad_protocol', '页面版本与中转服务不一致，请刷新页面；仍不行请联系部署者升级中转服务')
        }
        deviceId = String(frame.device_id || '')
        // device_id 是设备表的主键，空串/超长会让表里出现无法辨认、也无法定向吊销的条目
        if (!deviceId || deviceId.length > 64) {
          return fail('bad_device_id', '设备标识不合法')
        }

        // 快路径：已在册设备直接用设备密钥过，注册码永远不上网线
        if (frame.key) {
          const verdict = registry.verify(deviceId, frame.key)
          if (verdict === 'ok') {
            const record = registry.get(deviceId)
            role = 'device'
            authenticated()
            // 同设备只保留最新一条连接：旧 socket 不关的话它仍带着
            // role=device，能继续发 data / room_create——一条「已重连」的
            // 旧连接就成了不用再握手的旁路。与手机端顶号同语义。
            const previousDevice = deviceSockets.get(deviceId)
            if (previousDevice && previousDevice !== socket) {
              try {
                previousDevice.close(4004, '被新连接接管')
              } catch {
                /* 已在关闭流程里，忽略 */
              }
            }
            // 登记在线表：共享模型配置的广播靠它找人（与房间无关）
            deviceSockets.set(deviceId, socket)
            send(socket, {
              t: 'hello_ok',
              device_id: deviceId,
              enrolled: true,
              key_expires_at: record.expiresAt,
            })
            log.debug('connect', { peer, device: deviceId, role: 'device' })
            return
          }
          if (verdict === 'expired') {
            return fail('key_expired', '设备密钥已过期，请重新注册', { device: deviceId })
          }
          if (verdict === 'bad') {
            return fail('bad_secret', '设备密钥不匹配', { device: deviceId })
          }
          // unknown：设备不在表里，落到下面的注册流程
        }

        // 注册路径：拿注册码换一枚属于这台设备自己的密钥
        //
        // 「表里一把都没有」= 部署者关闭注册；而「有表但全部停用」= 码被逐把停用。
        // 两者对桌面端的处置完全不同：前者要去部署者那儿开注册，后者是「你的码
        // 被停用、换一把」。合成同一句的话，用户既不知道找谁，也不知道该做什么。
        if (enrollTable.count() === 0) {
          return fail('unknown_device', '该设备未注册，且本服务已关闭注册', { device: deviceId })
        }
        if (!frame.enroll) {
          return fail('enroll_required', '请先填写注册码', { device: deviceId })
        }
        // 注册码校验走 scrypt。它是全服务唯一「未认证」的鉴权分支，
        // 所以限流必须在跑 KDF **之前**。
        //
        // 限流键带**注册码编号**：只按 peer 限的话，一个共享出口（公司 NAT、
        // 同一个反代）的所有客户端共用一个桶——一个人用错密码就把全服注册
        // 卡死；而换 IP（或直连）就能绕过。按码分桶之后，爆破某一把码的
        // 代价与其它码互不干扰。
        const enrollId = String(frame.enroll_id ?? '')
        const peerGate = enrollPeerLimiter.hit(peer)
        if (!peerGate.allowed) {
          log.warn('rate_limited', { peer, device: deviceId, gate: 'enroll_peer', count: peerGate.count, limit: ENROLL_ATTEMPT_PER_MIN })
          return fail('rate_limited', '注册尝试过于频繁，请稍后再试', { device: deviceId })
        }
        const enrollGate = enrollLimiter.hit(`${peer}|${enrollId}`)
        if (!enrollGate.allowed) {
          log.warn('rate_limited', { peer, device: deviceId, gate: 'enroll', count: enrollGate.count, limit: ENROLL_ATTEMPT_PER_MIN })
          return fail('rate_limited', '注册尝试过于频繁，请稍后再试', { device: deviceId })
        }
        // KDF 走**异步** scrypt：同步版会阻塞事件循环约 10ms，
        // 未认证请求打过来就是全服务停顿（所有在途 WS 帧一起卡）。
        // 带 enroll_id 时只校验那一把（一次 KDF）；不带的是老版本客户端，
        // 走兼容路径逐个比对启用中的码——CPU 代价更高，日志里能看出来是谁没升级。
        const verdict = await enrollTable.verifyAsync(enrollId, frame.enroll, registry.countByEnrollId(enrollId))
        if (!verdict.ok) {
          // 四种原因对应四种处置，桌面端据此告诉用户该找谁而不是只说「注册码不对」
          const REASONS = {
            not_found: ['enroll_code_not_found', '注册码编号不存在，请向管理员确认'],
            disabled: ['enroll_code_disabled', '该注册码已被停用，请向管理员申请新的'],
            full: ['enroll_code_full', '该注册码的设备数已达上限'],
            mismatch: ['bad_enroll', '注册码不正确'],
          }
          const [code, text] = REASONS[verdict.reason] ?? REASONS.mismatch
          if (!enrollId) {
            log.warn('enroll_code_unmatched', { peer, device: deviceId, reason: verdict.reason })
          }
          return fail(code, text, { device: deviceId })
        }
        if (!registry.has(deviceId) && registry.count() >= MAX_DEVICES) {
          // 不限的话，持有注册码的一方可以无限追加条目
          return fail('too_many_devices', `设备数量已达上限（${MAX_DEVICES}）`, { device: deviceId })
        }
        // verifyAsync 里的台数是 **await 之前**的快照：两台设备并发注册时
        // 会拿到同一个旧值，各自 enroll 之后就突破单码上限。落盘前再同步
        // 查一次——从 await 返回到这里没有新的 await，计数不会被插队。
        //
        // 不带 enroll_id 的老客户端也在这里收紧：兼容路径按空桶计数（见
        // verifyAsync），verify 永远不报 full；而 verdict.id 就是它实际
        // 匹配到的那把码，按真实台数判，「一把码一个上限」才对老客户端成立。
        const enrollRecord = enrollTable.byId(verdict.id)
        if (enrollRecord && registry.countByEnrollId(verdict.id) >= enrollRecord.maxDevices) {
          return fail('enroll_code_full', '该注册码的设备数已达上限', { device: deviceId })
        }
        const issued = registry.enroll(deviceId, frame.meta || peer, Date.now(), verdict.id)
        enrollTable.markUsed(verdict.id)
        role = 'device'
        authenticated()
        const previousDevice = deviceSockets.get(deviceId)
        if (previousDevice && previousDevice !== socket) {
          try {
            previousDevice.close(4004, '被新连接接管')
          } catch {
            /* 已在关闭流程里，忽略 */
          }
        }
        // 登记在线表：共享模型配置的广播靠它找人（与房间无关）
        deviceSockets.set(deviceId, socket)
        send(socket, {
          t: 'hello_ok',
          device_id: deviceId,
          device_key: issued.key,
          enrolled: true,
          key_expires_at: issued.expiresAt,
        })
        log.warn('enrolled', { peer, device: deviceId, enrollKey: verdict.id })
        return
      }

      if (frame.role === 'phone') {
        // 身份在 hello 就登记：两步握手的 auth 帧没有 phone_id 字段，
        // 晚一步登记会让「带码直连」与「先 need_code 再 auth」两条路
        // 拿到不同身份，断线重发的命令就接不上同一个幂等桶。
        const phoneId = phoneIdFor(socket, frame)
        const askedRoom = String(frame.room || '')
        const target = rooms.get(askedRoom)
        // 房间不在表里：先查墓碑再判失效。桌面端因房间到期被回收后重建了
        // 房间（新 roomId + 新密钥），手机手里的链接指向旧房间——此刻它
        // 不是「链接失效」，是「房间搬走了」。回一个 room_moved 带新房号，
        // 手机换号用**原密钥**重连（密钥由墓碑目标房间校验，见下方）。
        if (!target) {
          const moved = resolveTombstone(askedRoom)
          if (moved) {
            const next = rooms.get(moved)
            // 墓碑目标也必须还活着，且密钥对得上：否则是攻击者伪造的房间号。
            if (next && secretEquals(frame.key, next.key)) {
              log.info('room_moved', { from: askedRoom, to: moved })
              send(socket, { t: 'room_moved', room: moved })
              socket.close(4001, 'room_moved')
              return
            }
          }
          return fail('room_not_found', '链接已失效，请回到桌面端重新生成')
        }
        if (!secretEquals(frame.key, target.key)) {
          return fail('bad_key', '链接密钥不匹配', { room: target.room })
        }
        if (frame.protocol !== PROTOCOL_VERSION) {
          return fail('bad_protocol', `协议版本不匹配（服务端 ${PROTOCOL_VERSION}）`)
        }
        // 过期房间在 hello 阶段就拒，不给「先连上再等它被踢」的机会
        if (Date.now() >= target.expiresAt) {
          destroyRoom(target.room, '房间已到期，请回到桌面端重新生成二维码', 'room_expired')
          return fail('room_not_found', '链接已过期，请回到桌面端重新生成', { room: target.room })
        }
        if (target.code) {
          // 两步握手：先不授予任何权限，等验证码。
          // 这样「拿到链接」本身不构成访问，必须再知道手机上显示的 6 位。
          if (frame.code === undefined) {
            role = 'phone_pending'
            entry = target
            // 已拿到房间密钥，不再受 15 秒握手超时；但验证码仍未通过，
            // 必须继续占用未认证连接配额，避免无限挂起绕过同来源上限。
            clearTimeout(handshakeTimer)
            return send(socket, {
              t: 'need_code',
              attemptsLeft: Math.max(0, MAX_CODE_ATTEMPTS - target.codeAttempts),
            })
          }
          if (String(frame.code).length > 8) return fail('bad_frame', '验证码长度非法')
          if (!checkCode(target, socket, frame.code, peer)) return
        }
        role = 'phone'
        entry = target
        authenticated()
        admitPhone(target, socket, peer, phoneId)
        return
      }

      return fail('unknown_role', '未知的角色')
    }

    /* ---------------- 桌面端 → 房间 ---------------- */
    if (role === 'device') {
      switch (frame.t) {
        case 'room_create': {
          // 建房频率按连接限。一台正常桌面端一生只建一次房，
          // 连着发十几次的只可能是脚本。
          const gate = roomCreateLimiter.hit(connId)
          if (!gate.allowed) {
            log.warn('rate_limited', { peer, device: deviceId, gate: 'room_create', count: gate.count, limit: ROOM_CREATE_PER_MIN })
            return send(socket, { t: 'error', code: 'rate_limited', message: '创建房间过于频繁，请稍后再试' })
          }
          // 幂等复用：同设备的活房间直接挂回（roomId 与 key 不变）。
          // 断线即换房会让手机手里的链接当场作废——「心跳超时一次、
          // 重新扫码一次」没有用户价值，而心跳超时恰恰是公网链路最
          // 常见的中断方式。同连接重复 room_create 也落到这里：建房
          // 请求的语义从此是「确保我有房」，不再是「换一间」。
          const revived = findRoomByDevice(deviceId)
          if (revived) {
            if (revived.device && revived.device !== socket) {
              // 上一条连接还挂着：两条连接同时认领同一房间，下行帧会
              // 发到已死的一方。顶掉旧的（4003，与「被新页面接管」同语义）。
              try {
                revived.device.close(4003, '被新连接接管')
              } catch {
                /* 已在关闭流程里，忽略 */
              }
            }
            if (frame.code && !isValidRoomCode(frame.code)) {
              return send(socket, { t: 'error', code: 'invalid_code', message: '房间验证码必须是 6 位数字' })
            }
            // 码与只读写回房间：桌面端面板显示的码必须与房间实际生效的
            // 一致，否则手机输面板上的码三次就把房间锁了。验证码尝试
            // 计数保留——中途爆破不该靠重连洗掉。
            revived.code = String(frame.code ?? revived.code).trim()
            revived.viewOnly = Boolean(frame.view_only)
            if (frame.content_public_key !== undefined) {
              if (!String(frame.content_public_key).includes('PUBLIC KEY')) {
                return send(socket, { t: 'error', code: 'bad_frame', message: '内容公钥格式不合法' })
              }
              revived.publicKey = String(frame.content_public_key)
            }
            revived.device = socket
            entry = revived
            send(socket, {
              t: 'room',
              link: linkOf(revived, requestHost),
              view_only: revived.viewOnly,
              expires_at: revived.expiresAt,
            })
            log.info('room_reused', { room: revived.room, device: deviceId })
            break
          }
          const capacity = makeRoom(deviceId)
          if (!capacity.ok) {
            log.warn('capacity', { peer, device: deviceId, count: rooms.size, limit: MAX_ROOMS })
            return send(socket, { t: 'error', code: 'too_many_rooms', message: `房间数量已达上限（${MAX_ROOMS}）` })
          }
          // 重复 room_create 会把 entry 指向新房，旧房却还留在表里、
          // device 仍指着这条连接：旧二维码还能一直用满一个 TTL，且 room_destroy
          // 只作用于 entry 关不掉它们。先把上一个收掉。
          if (entry) destroyRoom(entry.room, '桌面端重新建房', 'room_destroyed')
          // 桌面端说「这次不要二次确认」时才是空串；给了却不是 6 位数字属于 bug
          // 或恶意构造，两种都按「必须有码」处理——空码房间意味着第二因子消失
          if (frame.code && !isValidRoomCode(frame.code)) {
            return send(socket, { t: 'error', code: 'invalid_code', message: '房间验证码必须是 6 位数字' })
          }
          if (!String(frame.content_public_key ?? '').includes('PUBLIC KEY')) {
            return send(socket, { t: 'error', code: 'bad_frame', message: '内容公钥格式不合法' })
          }
          const target = createRoom(frame.view_only, frame.code, deviceId, frame.ttl_days, frame.content_public_key)
          entry = target
          target.device = socket
          // 新房落地 = 桌面端确实还活着。此刻给被回收的旧房间立墓碑：
          // 手机带着旧 roomId 来 hello 时，relay 回一个 room_moved 带新房号，
          // 它换号重连即可，不必重新扫码。
          // 过期的不立：那台设备隔了半个多月才回来，中间的链接早该失效了。
          const previous = lastDestroyedRoom.get(deviceId)
          lastDestroyedRoom.delete(deviceId)
          if (previous && previous.at >= Date.now() - TOMBSTONE_TTL_MS) {
            tombstoneRoom(previous.room, target.room)
            log.info('room_tombstoned', { from: previous.room, to: target.room, device: deviceId })
          }
          send(socket, {
            t: 'room',
            link: linkOf(target, requestHost),
            view_only: target.viewOnly,
            expires_at: target.expiresAt,
          })
          break
        }
        case 'room_refresh': {
          // 必须同时看 rooms.has()：`entry` 是本连接闭包里的引用，只有桌面端
          // 自己断连才会置空。房间被**别人**销毁（验证码锁定 / 到期 / 容量回收）
          // 不会碰它，漏掉这一判就会给一个已经不存在的房间换钥并回一个链接，
          // 手机扫了必然 room_not_found。
          if (!entry || !rooms.has(entry.room)) {
            entry = null
            return send(socket, { t: 'error', code: 'no_room', message: '房间已失效，请重新开启远程控制' })
          }
          // 先校验再换钥：非法请求不能作废当前链接或踢掉已接入手机。
          if (frame.code && !isValidRoomCode(frame.code)) {
            return send(socket, { t: 'error', code: 'invalid_code', message: '房间验证码必须是 6 位数字' })
          }
          rotateKey(entry)
          // 验证码跟着链接一起换：链接既然作废了，同一个验证码也不该继续有效
          entry.code = String(frame.code ?? entry.code).trim()
          entry.codeAttempts = 0
          // 档位随刷新一起换：桌面端面板承诺「点刷新二维码按新档续期」。只认布尔值——
          // 旧桌面端的刷新帧不带这个字段，Boolean(undefined) 会把只读房间错改成可控制。
          if (typeof frame.view_only === 'boolean') entry.viewOnly = frame.view_only
          send(socket, {
            t: 'room',
            link: linkOf(entry, requestHost),
            view_only: entry.viewOnly,
            expires_at: entry.expiresAt,
          })
          break
        }
        case 'room_destroy': {
          if (entry) destroyRoom(entry.room, '桌面端已关闭')
          entry = null
          break
        }
        case 'index': {
          if (!entry) break
          entry.tabs = cleanTabs(frame.tabs)
          // 缺省时沿用上一份：中途某一轮没带（旧桌面端）不该把手机手里的账本清空。
          entry.sidebar = frame.sidebar ?? entry.sidebar ?? null
          sendIndex(entry)
          break
        }
        case 'data': {
          if (!entry?.phone) break // 没有手机时不转发，也就不必解析 payload
          if (!isValidTab(frame.tab)) return send(socket, { t: 'error', code: 'bad_frame', message: 'tab 名称不合法' })
          send(entry.phone, { t: 'data', tab: frame.tab, payload: frame.payload })
          break
        }
        case 'secret_ready': {
          if (entry?.phone) {
            send(entry.phone, { t: 'secret_ready' })
            // 手机在 secret_ready 之前收到的 index 会被丢弃（内容未解密），
            // 所以这里必须补一份完整列表（连同侧栏账本）。
            sendIndex(entry)
          }
          break
        }
        case 'models_pull': {
          // 拉共享模型配置。payload 是密文，这里只原样转手，不理解内容。
          const bucket = bucketOf(deviceId)
          const record = modelConfig.get(bucket)
          log.info('models_pulled', { device: deviceId, bucket })
          send(socket, {
            t: 'models_state',
            revision: record?.revision ?? 0,
            payload: record?.payload ?? '',
            updatedAt: record?.updatedAt ?? 0,
            updatedBy: record?.updatedBy ?? '',
          })
          break
        }
        case 'models_push': {
          const bucket = bucketOf(deviceId)
          const gate = modelsPushLimiter.hit(deviceId)
          if (!gate.allowed) {
            log.warn('models_rate_limited', {
              device: deviceId,
              bucket,
              gate: 'models_push',
              count: gate.count,
              limit: MODELS_PUSH_PER_MIN,
            })
            return send(socket, {
              t: 'error',
              code: 'rate_limited',
              message: '推送过于频繁，请稍后再试',
            })
          }
          const result = modelConfig.push(
            bucket,
            frame.payload,
            deviceId,
            frame.base_revision,
            frame.force === true,
          )
          if (result.conflict) {
            // 不覆盖、不清桶：把当前状态原样带回，桌面端据此弹确认框，
            // 用户按过确认才会带 force 重推。
            log.warn('models_conflict', {
              device: deviceId,
              bucket,
              count: result.revision,
            })
            return send(socket, {
              t: 'models_conflict',
              revision: result.revision,
              updatedAt: result.updatedAt,
              updatedBy: result.updatedBy,
            })
          }
          if (!result.ok) {
            return send(socket, {
              t: 'error',
              code: result.error,
              message: result.message,
            })
          }
          log.info('models_pushed', {
            device: deviceId,
            bucket,
            count: result.revision,
            bytes: Buffer.byteLength(String(frame.payload ?? ''), 'utf8'),
          })
          // 广播只带「有更新」，不带内容：收到帧的机器自己来拉。
          // 带全文会让同桶 N 台机器同时各收一份完整配置，而它们大概率
          // 本来就要再拉一次（本地 revision 未知）。
          const notice = { t: 'models_updated', at: result.at, by: deviceId }
          let notified = 0
          for (const peerSocket of peersInBucket(bucket, deviceId)) {
            send(peerSocket, notice)
            notified += 1
          }
          send(socket, { t: 'models_pushed', revision: result.revision, at: result.at })
          if (notified > 0) {
            log.info('models_broadcast', { device: deviceId, bucket, count: notified })
          }
          break
        }
        case 'session_list': {
          const bucket = bucketOf(deviceId)
          const items = sessionStore.list(bucket)
          log.info('session_listed', { device: deviceId, bucket, count: items.length })
          send(socket, { t: 'session_index', items })
          break
        }
        case 'session_push': {
          const bucket = bucketOf(deviceId)
          const gate = sessionPushLimiter.hit(deviceId)
          if (!gate.allowed) {
            log.warn('session_rate_limited', {
              device: deviceId,
              bucket,
              gate: 'session_push',
              count: gate.count,
              limit: SESSION_PUSH_PER_MIN,
            })
            return send(socket, {
              t: 'error',
              code: 'rate_limited',
              message: '推送过于频繁，请稍后再试',
            })
          }
          const result = sessionStore.pushChunk(bucket, frame, deviceId)
          if (!result.ok) {
            log.warn('session_push_rejected', {
              device: deviceId,
              bucket,
              reason: result.error,
            })
            return send(socket, { t: 'error', code: result.error, message: result.message })
          }
          if (result.meta) {
            log.info('session_pushed', {
              device: deviceId,
              bucket,
              count: result.meta.revision,
              bytes: result.meta.bytes,
            })
            // 只回给推送方。**不广播给同桶其他设备**：`session_pushed` 是
            // 请求-响应帧，别的桌面端并没有在等它，收到只会被当成无主确认
            // （日志里刷一条「收到无主的会话推送确认」）。同组机器要拿新包
            // 时自然会在自己的同步面板里 `session_list` 一次。
            send(socket, {
              t: 'session_pushed',
              session_id: result.meta.sessionId,
              revision: result.meta.revision,
              at: result.meta.updatedAt,
              bytes: result.meta.bytes,
            })
          }
          break
        }
        case 'session_fetch': {
          const bucket = bucketOf(deviceId)
          const sessionId = String(frame.session_id ?? '')
          const pack = sessionStore.readPack(bucket, sessionId)
          if (!pack) {
            return send(socket, {
              t: 'error',
              code: 'no_session_pack',
              message: '该会话包不存在或已被删除',
            })
          }
          const payload = pack.payload
          // 分片按字符切：桌面端按同一字符数切，两端不必协商片大小
          const chunks = SessionPackStore.splitPayload(payload, SESSION_CHUNK_CHARS)
          chunks.forEach((chunk, index) => {
            send(socket, {
              t: 'session_chunk',
              session_id: sessionId,
              index,
              total: chunks.length,
              chunk,
            })
          })
          send(socket, {
            t: 'session_done',
            session_id: sessionId,
            sha256: pack.meta.sha256,
            bytes: pack.meta.bytes,
          })
          log.info('session_fetched', {
            device: deviceId,
            bucket,
            chunks: chunks.length,
            bytes: payload.length,
          })
          break
        }
        case 'ping': {
          send(socket, { t: 'pong' })
          break
        }
        default:
          break // 未知帧静默忽略：协议向前兼容
      }
      return
    }

    /* ---------------- 手机待验证：只接受验证码 ---------------- */
    if (role === 'phone_pending') {
      if (frame.t !== 'auth') return
      if (!entry || !rooms.has(entry.room)) {
        return fail('room_not_found', '链接已失效，请回到桌面端重新生成')
      }
      if (!checkCode(entry, socket, frame.code, peer)) return
      entry.codeAttempts = 0
      authenticated()
      role = 'phone'
      // 身份在 hello 阶段已登记（auth 帧不带 phone_id），这里直接取
      admitPhone(entry, socket, peer, phoneIds.get(socket) ?? phoneIdFor(socket, {}))
      return
    }

    /* ---------------- 手机 → 房间 ---------------- */
    if (role === 'phone') {
      if (frame.t === 'ping') return send(socket, { t: 'pong' })
      // 手机生成内容密钥并用桌面公钥封装。relay 只转交密文，自己无法解密。
      if (frame.t === 'secret_envelope') {
        if (!entry?.device) return fail('no_device', '桌面端已离线')
        const secret = String(frame.secret ?? '')
        if (!secret || secret.length > 512) return fail('bad_frame', '内容密钥密文长度非法')
        return send(entry.device, { t: 'secret_envelope', secret })
      }
      // 会话请求（打开历史会话 / 在项目里新建 / 切换对话模式 / 切换模型）：与 data
      // 同样受只读与桌面端在线双重约束，relay 不解析内容只做转发
      if (frame.t === 'session_open' || frame.t === 'session_create' || frame.t === 'session_mode' || frame.t === 'session_model') {
        if (!entry) return
        if (entry.viewOnly) return fail('read_only', '当前链接是只读的')
        if (!entry.device) return fail('no_device', '桌面端已离线')
        return send(entry.device, frame)
      }
      if (frame.t !== 'data') return
      if (!entry) return
      if (!isValidTab(frame.tab)) return fail('bad_frame', 'tab 名称不合法')
      // payload 是密文，relay 不解析；只读房间的命令请求也走 data，
      // 由桌面 Rust 解密后按三档策略决定是否执行。
      if (!entry.device) return fail('no_device', '桌面端已离线')
      // 附上手机身份：桌面端的命令幂等收据按「哪台手机 + 哪个 reqId」建键，
      // 否则两台手机同时重连时 reqId 可能撞（reqId 只在本端连接内唯一）。
      // relay 仍不解析 payload——身份是连接属性，不是帧内容。
      const phoneId = phoneIds.get(socket) ?? ''
      send(entry.device, { t: 'data', tab: frame.tab, payload: frame.payload, ...(phoneId ? { phone_id: phoneId } : {}) })
    }
  }

  socket.on('close', () => {
    // 未完成认证就断开：把来源的未认证计数还回去，并停掉握手超时。
    releasePending()
    clearTimeout(handshakeTimer)
    // 摘在线表：只删自己这一条。同设备重连（新 socket 已登记）时不能删，
    // 否则广播会漏掉正在用的那台机器——表现是「推送成功但别的电脑没反应」。
    if (role === 'device' && deviceSockets.get(deviceId) === socket) {
      deviceSockets.delete(deviceId)
    }
    if (role === 'device' && entry?.device === socket) {
      // 桌面端断线：房间保留，只摘设备指针。断线即销毁会让桌面端重连
      // 后拿到全新房间（新 roomId + 新 key），手机上的链接当场作废。
      // 房间仍按 TTL / 手动关闭 / 验证码锁定销毁；桌面端重连的
      // room_create 会按 deviceId 找回这里保留的房间。
      // 手机端不通知：它保持连接，桌面回来后数据流自动恢复；离线期间
      // 发的命令会被 no_device 拒并触发手机端自动重连。
      entry.device = null
      log.info('device_away', { room: entry.room, device: entry.deviceId })
    } else if (role === 'phone' && entry?.phone === socket) {
      entry.phone = null
      log.info('phone_left', { room: entry.room, peer })
      if (entry.device) send(entry.device, { t: 'left', phone_id: '' })
    }
    log.debug('disconnect', { peer })
  })

  socket.on('error', (error) => {
    log.warn('internal_error', { peer, reason: error.message })
  })
})

/**
 * 房间的可打开地址。密钥放 fragment —— 浏览器不会把它发到服务器，
 * 因此不进本服务的任何日志，也不进反代的访问日志。
 *
 * 主机名优先取 PUBLIC_URL（反代在前面时，Host 头是内网名，
 * 直接用会给出手机打不开的地址）；没配就退回本次连接的 Host 头。
 */
function linkOf(entry, requestHost) {
  const base = env('PUBLIC_URL', `http://${requestHost || 'localhost'}`).replace(/\/+$/, '')
  return { room: entry.room, key: entry.key, publicKey: entry.publicKey, url: `${base}/r/${entry.room}#${entry.key}` }
}

// 慢速 HTTP（slowloris）：Node 默认要等 60s 才放弃一个没发完的请求头。
// 本服务没有走 HTTP 的大上传（会话包走 WS），请求都很短，收紧到 20s/60s。
server.headersTimeout = 20_000
server.requestTimeout = 60_000
server.listen(PORT, HOST, () => {
  log.info('started', { version: PROTOCOL_VERSION, reason: `http://${HOST}:${PORT}` })
  log.info('started', { reason: `房间上限 ${MAX_ROOMS}，设备 ${registry.count()} 台，注册${registry.enrollmentOpen() ? '开放' : '已关闭'}` })
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log.info('stopped', { reason: signal })
    for (const room of [...rooms.keys()]) destroyRoom(room, '中转服务退出')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000).unref()
  })
}

/**
 * 父进程退出即自尽。
 *
 * **为什么需要**：Windows 上 `process.on('SIGTERM')` 不会被触发——Node 只在
 * POSIX 语义下把信号投递给进程，Windows 上 `kill` 发的是 TerminateProcess，
 * 走不到 JS 处理器。结果是「被 kill 的 relay 进程不会退出」：
 * 部署脚本重启服务时旧实例还占着端口，新实例绑定失败；测试里则表现为
 * 端口被上一次遗留的实例占着、探活打到旧实例上，断言跑在旧状态上
 * （登录返回 429 而不是 401 这类极难查的错）。
 *
 * 做法：定期确认父进程**还在**。父进程没了就自己退——孤儿进程不留端口。
 *
 * 判据用「父进程是否还存在」而不是「ppid 是否变化」：Windows 上
 * `sh -c "exec node ..."` 的 exec 不替换进程（MSYS 的行为），node 的
 * 父进程是 sh；sh 被杀后 node 会被重新领养，ppid 变了但仍是「父进程没了」
 * 这件事要等下一次轮询才看得出来。直接问「那个 pid 还在吗」更准。
 */
if (process.platform === 'win32' && process.ppid) {
  const initialParent = process.ppid
  // signal 0 = 只问「这个 pid 还在吗」，不真的发信号。
  // Node 在 Windows 上也实现了这个语义：进程不存在时抛 ESRCH。
  const parentAlive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const parentWatch = setInterval(() => {
    // 父进程 PID 变了（被 init 领养）或父进程已不存在 → 自己退
    if (process.ppid !== initialParent || !parentAlive(initialParent)) {
      clearInterval(parentWatch)
      log.info('stopped', { reason: 'parent_gone' })
      process.exit(0)
    }
  }, 2000)
  parentWatch.unref?.()
}

/**
 * stdin 关闭即退出。
 *
 * 父进程守卫在 Windows 上不够可靠：`sh -c "exec node ..."` 的 exec 不替换
 * 进程（MSYS 行为），relay 的父进程是那个 sh；测试结束杀 sh 时，relay 作为
 * 它的子进程活了下来——端口被占、stdio 管道不关闭，调用方永远等不到退出。
 *
 * stdin 关闭是更直接的信号：父进程（测试进程）退出时它的管道写端一并关闭，
 * relay 读到 EOF 就知道自己该走了。
 *
 * **只在 stdin 真的是管道时启用**：判据必须是「父进程能关掉的那一端」。
 * `!isTTY` 太宽——`/dev/null`（含 systemd 默认的 `StandardInput=null`）、
 * 重定向文件、`inherit` 到无终端的环境都会让 `!isTTY` 成立，而它们**当场**
 * 就给出 EOF：relay 启动后立刻 `stopped stdin_closed` 退出，systemd 的
 * `Restart=always` 于是无限重启，端口一次都没真正服务过。
 *
 * 管道在 Node 里是 `net.Socket`（IPC/pipe 句柄）；字符设备与普通文件是
 * `fs.ReadStream`。两者用构造类型区分，不依赖 `_handle` 之类的内部字段。
 */
if (process.stdin && process.stdin instanceof NetSocket) {
  process.stdin.on('end', () => {
    log.info('stopped', { reason: 'stdin_closed' })
    process.exit(0)
  })
  process.stdin.on('close', () => {
    log.info('stopped', { reason: 'stdin_closed' })
    process.exit(0)
  })
  // 没有数据可读时也让 stdin 保持「已连接」状态，否则 end 永远不会触发
  process.stdin.resume()
}

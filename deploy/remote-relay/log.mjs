/**
 * 结构化日志。
 *
 * ## 为什么要换成 JSON
 *
 * 最早是 `console.log(时间, 中文句子)`。人能读，但没法回答「昨天哪个 IP
 * 失败最多」这种问题——要回答就得先把文本再解析一遍。换成单行 JSON 之后，
 * `journalctl -u omp-relay -o cat | jq 'select(.event=="auth_failed")'`
 * 就能直接查。
 *
 * 事件名走**固定词表**而不是随手写的字符串：拼错一个字母不会报错，只会
 * 让那条事件永远查不出来。词表在这里集中定义，改名时能一眼看到全貌。
 */

/** 日志级别。默认 info：debug 会把心跳之类的噪声也打出来。 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

/**
 * 事件词表。新增事件必须同时加到这里。
 *
 * `security: true` 的是安全事件——正常情况下它们应该很少出现，
 * 出现得多就说明有人在试探。
 */
export const EVENTS = {
  // 生命周期
  started: { security: false },
  stopped: { security: false },
  connect: { security: false },
  disconnect: { security: false },
  // 鉴权
  handshake_rejected: { security: true },
  enrolled: { security: true },
  enrollment_closed: { security: false },
  auth_failed: { security: true },
  auth_failure_burst: { security: true },
  device_revoked: { security: true },
  // 房间
  room_created: { security: false },
  room_refreshed: { security: false },
  room_destroyed: { security: false },
  room_expired: { security: true },
  room_closed: { security: false },
  phone_joined: { security: false },
  phone_left: { security: false },
  // 验证码
  code_rejected: { security: true },
  lockout: { security: true },
  // 限流
  rate_limited: { security: true },
  capacity: { security: true },
  // 注册码多码化
  enroll_key_imported: { security: true },
  enroll_code_unmatched: { security: false },
  enroll_keys_corrupt: { security: true },
  // 共享模型配置（按注册码分桶）
  models_pushed: { security: true },
  models_pulled: { security: false },
  models_broadcast: { security: false },
  models_conflict: { security: true },
  models_rate_limited: { security: true },
  models_config_corrupt: { security: true },
  // 管理面板
  admin_audit: { security: true },
  admin_login_failed: { security: true },
  admin_login_rate_limited: { security: true },
  admin_cidr_invalid: { security: true },
  admin_disabled: { security: false },
  // 异常
  internal_error: { security: false },
}

/**
 * 一行日志里允许出现的字段。
 *
 * **故意没有 `code`**：房间验证码也叫 code，限流原因（`code: 'enroll_rate'`）
 * 也叫 code，两者混在一个字段里迟早有人写出 `log.warn('code_rejected', { code: frame.code })`
 * —— 那行日志就会把 6 位验证码落进磁盘，而测试抓不到。
 * 限流原因请用 `gate` 字段。
 *
 * `payload` 同样不在其中：会话内容永不进日志。
 */
const FIELDS = [
  'peer',
  'device',
  'room',
  'gate',
  'reason',
  'count',
  'limit',
  'attempts',
  'ms',
  'version',
  'file',
  // 共享模型配置：桶标识与 payload 字节数。**不含 payload 本身**——
  // 那是桌面端加密后的密文，虽然服务端看不懂，但把它写进日志等于
  // 在磁盘上给每个组各存一份副本，与「只存一份」的初衷相反。
  'bucket',
  'bytes',
  // 管理面板审计：action/target/ok 是「谁对谁做了什么」的最小三件套，
  // 少任何一件这条日志就没法回答「是不是我改的」
  'action',
  'target',
  'ok',
  'id',
  'source',
  'cidr',
]

export function createLogger({ level = 'info', stream = process.stdout } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info

  const emit = (severity, event, detail = {}) => {
    if (LEVELS[severity] < threshold) return
    const entry = { ts: new Date().toISOString(), level: severity, event }
    for (const field of FIELDS) {
      if (detail[field] !== undefined && detail[field] !== null) entry[field] = detail[field]
    }
    // 词表之外的字段一律丢弃：日志结构由我们自己定义，不接受调用方随手塞东西
    stream.write(`${JSON.stringify(entry)}\n`)
  }

  return {
    level,
    isEvent: (name) => Object.hasOwn(EVENTS, name),
    debug: (event, detail) => emit('debug', event, detail),
    info: (event, detail) => emit('info', event, detail),
    warn: (event, detail) => emit('warn', event, detail),
    error: (event, detail) => emit('error', event, detail),
    /** 启动失败这种没法结构化描述的场合：仍然走 stdout，但用 error 级别 + 自由文本。 */
    fatal: (message) => {
      if (LEVELS.error < threshold) return
      stream.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'internal_error', reason: message })}\n`)
    },
  }
}

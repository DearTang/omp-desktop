/**
 * 设备表：谁被允许连这个 relay。
 *
 * ## 为什么拆成两层
 *
 * 最早只有一把 `DEVICE_SECRET`，桌面端和 relay 双向校验它。这把钥匙同时
 * 干了两件不同的事——「授权」与「连接」——于是有三个说不通的地方：
 *
 * 1. 所有桌面端共用同一把。拿到 A 的密钥就能冒充 B 开房，B 被攻破不影响 A 的隔离。
 * 2. 永不过期。半年前抄走的一把密钥今天照样能用。
 * 3. 没法吊销单个设备——它不是「某台设备的凭据」，是「整个部署的凭据」。
 *
 * 现在拆成：
 *
 * - **注册码**（部署者持有，来自环境变量，只在注册时用一次）
 *   用来把一台新设备加进表里。注册完可以从部署里删掉，变成「关闭注册」，
 *   此后只有已在册的设备能连。
 * - **设备密钥**（relay 签发，每台独有）
 *   之后每次连接只发它，注册码永远不再上网线。
 *
 * ## 存哈希而不是明文
 *
 * `devices.json` 泄露不该等于「所有设备沦陷」。两种密钥的熵差了几个数量级，
 * 处理方式也就不同：
 *
 * - 注册码是人手打进去的，熵低 → scrypt（慢 KDF），拖慢离线爆破。
 * - 设备密钥是 32 字节随机，熵已经饱和 → sha256 即可。给 256 位随机值套慢
 *   KDF 只是白白拖慢每一次握手，没有任何额外收益。
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

const SCRYPT_KEYLEN = 32
const SCRYPT_SALT_BYTES = 16

/**
 * 定长比较，避免密钥被逐字节试探出来。
 *
 * 长度不等时 timingSafeEqual 会抛，所以先比长度——长度本身不是秘密
 * （注册码与设备密钥的长度都是固定的），泄露它换来的只是提前返回。
 */
function equals(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

const sha256 = (value) => createHash('sha256').update(String(value ?? '')).digest('hex')

/** 注册码是人输的，走慢 KDF。同一个注册码每次都配新盐，避免彩虹表。 */
export function hashEnrollKey(value) {
  const salt = randomBytes(SCRYPT_SALT_BYTES).toString('base64')
  const derived = scryptSync(String(value ?? ''), salt, SCRYPT_KEYLEN).toString('base64')
  return `scrypt$${salt}$${derived}`
}

export function verifyEnrollKey(value, stored) {
  const [scheme, salt, derived] = String(stored ?? '').split('$')
  if (scheme !== 'scrypt' || !salt || !derived) return false
  let candidate
  try {
    candidate = scryptSync(String(value ?? ''), salt, SCRYPT_KEYLEN).toString('base64')
  } catch {
    return false
  }
  return equals(candidate, derived)
}

export class DeviceRegistry {
  /**
   * @param {string} file 设备表路径
   * @param {string|null} enrollKeyHash 注册码哈希；null = 关闭注册
   * @param {number} keyTtlMs 设备密钥有效期
   * @param {(event: string, detail?: object) => void} log
   */
  constructor(file, enrollKeyHash, keyTtlMs, log) {
    this.file = file
    this.enrollKeyHash = enrollKeyHash
    this.keyTtlMs = keyTtlMs
    this.log = log
    this.devices = new Map()
    this.load()
  }

  load() {
    let raw
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch {
      return // 首次部署，还没有表
    }
    try {
      const parsed = JSON.parse(raw)
      for (const [id, record] of Object.entries(parsed.devices ?? {})) {
        this.devices.set(id, record)
      }
    } catch (error) {
      // 表坏了就当空的：宁可让所有人重新注册，也不要拿半张表去当鉴权依据。
      // 这两个字段必须在日志白名单里——否则输出会退化成一条光秃秃的
      // event=devices_corrupt，看不出是哪张表、为什么坏，而这张表损坏
      // 恰恰意味着所有设备被迫重新注册。
      this.log('devices_corrupt', {
        file: this.file,
        reason: String(error?.message ?? error),
      })
      this.devices = new Map()
    }
  }

  /**
   * 原子替换：先写临时文件再 rename。
   *
   * 直接覆写在写到一半时断电会留下一个截断的 JSON，下次启动整个表读不出来，
   * 等于把所有设备一次性踢下线。rename 在同一文件系统内是原子的。
   *
   * 临时文件是**目标的兄弟**而不是它的子目录——`join(file, tmp)` 会拼出
   * `/x/devices.json/.devices.tmp`，而 devices.json 本身是文件，写入直接
   * ENOTDIR，整个进程在第一次注册时就崩掉。
   */
  save() {
    const body = JSON.stringify(
      { version: 1, devices: Object.fromEntries(this.devices) },
      null,
      2,
    )
    const temp = `${this.file}.${process.pid}.tmp`
    writeFileSync(temp, body, { mode: 0o600 })
    renameSync(temp, this.file)
  }

  get(id) {
    return this.devices.get(String(id)) ?? null
  }

  has(id) {
    return this.devices.has(String(id))
  }

  /**
   * 校验设备密钥。
   *
   * 返回 'ok' | 'unknown' | 'expired' | 'bad' —— 四种分开报是有意的：
   * 桌面端据此决定是「重新注册」还是「提示用户密钥错了」，把两者混成
   * 一个失败的话，客户端只能盲目重试或者直接放弃。
   */
  verify(deviceId, key, now = Date.now()) {
    const record = this.get(deviceId)
    if (!record) return 'unknown'
    if (!equals(sha256(key), record.keyHash)) return 'bad'
    // 缺 expiresAt 也要判过期。手改过或半截写入的表里，undefined <= now 是
    // false，会被判成 ok —— 30 天 TTL 就这么被静默绕过了。
    if (!Number.isFinite(record.expiresAt) || record.expiresAt <= now) return 'expired'
    return 'ok'
  }

  /**
   * 注册一台设备并签发新的设备密钥。
   *
   * 已存在的设备重新注册会换掉旧密钥：这是「设备密钥丢了/过期了」
   * 的恢复路径，也是部署者想主动让某台设备失效时的手段。
   */
  enroll(deviceId, label, now = Date.now(), enrollId = '') {
    const key = randomBytes(32).toString('base64url')
    const expiresAt = now + this.keyTtlMs
    this.devices.set(String(deviceId), {
      keyHash: sha256(key),
      label: String(label ?? '').slice(0, 80),
      createdAt: this.get(deviceId)?.createdAt ?? now,
      enrolledAt: now,
      expiresAt,
      // 这台设备是用哪把注册码进来的。面板据此回答「哪个码带进来几台」，
      // 老记录没有这个字段（undefined）时按「未指定」处理，不影响校验。
      ...(enrollId ? { enrollId: String(enrollId) } : {}),
    })
    this.save()
    return { key, expiresAt }
  }

  /** 某把注册码名下的设备台数。用于该码的设备上限判定。 */
  countByEnrollId(enrollId) {
    const id = String(enrollId ?? '')
    if (!id) return 0
    let total = 0
    for (const record of this.devices.values()) {
      if (record.enrollId === id) total += 1
    }
    return total
  }

  /** 面板用：设备表全量（不含任何密钥材料）。 */
  list() {
    return [...this.devices.entries()].map(([id, record]) => ({
      id,
      label: record.label ?? '',
      enrollId: record.enrollId ?? '',
      createdAt: record.createdAt ?? 0,
      enrolledAt: record.enrolledAt ?? 0,
      expiresAt: record.expiresAt ?? 0,
    }))
  }

  /** 吊销一台设备。返回是否确实存在。 */
  revoke(deviceId) {
    const existed = this.devices.delete(String(deviceId))
    if (existed) this.save()
    return existed
  }

  /** 续期：密钥不变，到期时间推后。 */
  renew(deviceId, now = Date.now()) {
    const record = this.get(deviceId)
    if (!record) return null
    record.expiresAt = now + this.keyTtlMs
    this.save()
    return record.expiresAt
  }

  count() {
    return this.devices.size
  }

  /** 关闭注册后没有注册码，任何新设备都进不来。 */
  enrollmentOpen() {
    return Boolean(this.enrollKeyHash)
  }
}

/**
 * 注册码表：把「一把全局钥匙」拆成「按人分配的多把」。
 *
 * ## 为什么不能继续用单一 `DEVICE_SECRET`
 *
 * 单码模式下，注册码泄露 = 全场沦陷，而且**无法事后追溯是谁带进来的**：
 * `devices.json` 只记设备，不记它是用谁的码注册的。加一个人还得重发全部。
 *
 * 现在每条记录是一把独立的码：给人一个、标上名字、限死设备台数、随时吊销。
 * 一把泄露只影响那个人，且日志里能查到是谁。
 *
 * ## 存哈希而不是明文
 *
 * 与设备表同一条规矩：`enroll-keys.json` 泄露不该等于「所有注册码作废」。
 * 明文只在 `create()` 返回的那一刻给部署者一次，之后再也无法取回
 * （`list()` 永不回显明文）。丢了就吊销重发。
 *
 * ## 与 DEVICE_SECRET 的关系
 *
 * 迁移会把环境变量里那把码收成一条 `label=默认` 的记录，因此**老版本桌面端
 * 完全不受影响**：它不带 `enroll_id`，走「逐个比对启用码」的兼容路径。
 */
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

const SCRYPT_KEYLEN = 32
const SCRYPT_SALT_BYTES = 16

/** 每把码默认允许注册的设备台数。3 台覆盖「主力机 + 一台重装 + 一台备用」。 */
export const DEFAULT_MAX_DEVICES = 3

/**
 * 定长比较，避免密钥被逐字节试探出来。
 * 长度不等时 timingSafeEqual 会抛，先比长度——泄露长度只换来提前返回。
 */
function equals(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 注册码是人输的，走慢 KDF；每次都配新盐，避免彩虹表。 */
export function hashKey(value) {
  const salt = randomBytes(SCRYPT_SALT_BYTES).toString('base64')
  const derived = scryptSync(String(value ?? ''), salt, SCRYPT_KEYLEN).toString('base64')
  return `scrypt$${salt}$${derived}`
}

/** 明文与哈希是否匹配。哈希损坏或格式不对一律当作不匹配。 */
export function verifyKey(value, stored) {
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

/**
 * 异步版的 `verifyKey`。
 *
 * **为什么要有异步版**：同步 `scryptSync` 会把整个 Node 事件循环卡住约 10ms。
 * 注册校验在**未认证**的请求路径上（任何人只要知道 relay 地址就能打），
 * 一次阻塞就是一次全服务停顿——所有在途的 WebSocket 帧、所有在等响应的
 * 桌面端都跟着卡。异步版把 KDF 挪到 libuv 线程池，事件循环不被占。
 *
 * 错误语义与同步版一致：哈希损坏或格式不对一律当作不匹配。
 */
export function verifyKeyAsync(value, stored) {
  const [scheme, salt, derived] = String(stored ?? '').split('$')
  if (scheme !== 'scrypt' || !salt || !derived) return Promise.resolve(false)
  return new Promise((resolve) => {
    scrypt(String(value ?? ''), salt, SCRYPT_KEYLEN, (error, candidate) => {
      if (error) {
        resolve(false)
        return
      }
      resolve(equals(candidate.toString('base64'), derived))
    })
  })
}

/** 引用键：短、可读、可直接口述给部署者。面板与桌面端都拿它当主键。 */
function newId() {
  return `omp-${randomBytes(4).toString('hex')}`
}

/** 注册码明文：24 字节随机，与 DEVICE_SECRET 时期完全一致的强度与形态。 */
function newSecret() {
  return randomBytes(24).toString('base64url')
}

export class EnrollKeyTable {
  /**
   * @param {string} file 码表路径
   * @param {(event: string, detail?: object) => void} log
   */
  constructor(file, log) {
    this.file = file
    this.log = log
    this.keys = new Map()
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
      for (const [id, record] of Object.entries(parsed.keys ?? {})) {
        this.keys.set(id, record)
      }
    } catch (error) {
      // 表坏了就当空的：宁可所有人都要重新注册，也不要拿半张表当鉴权依据
      this.log('enroll_keys_corrupt', { file: this.file, reason: String(error?.message ?? error) })
      this.keys = new Map()
    }
  }

  /**
   * 原子替换：先写临时文件再 rename。
   *
   * 直接覆写在写到一半时断电会留下截断的 JSON，下次启动读不出来 = 全员掉线。
   * 临时文件是目标的兄弟而不是子目录——`join(file, tmp)` 会拼出
   * `/x/enroll-keys.json/.tmp`，而它本身是文件，写入直接 ENOTDIR。
   */
  save() {
    const body = JSON.stringify({ version: 1, keys: Object.fromEntries(this.keys) }, null, 2)
    const temp = `${this.file}.${process.pid}.tmp`
    writeFileSync(temp, body, { mode: 0o600 })
    renameSync(temp, this.file)
  }

  byId(id) {
    return this.keys.get(String(id ?? '')) ?? null
  }

  /**
   * 面板用：列出全部，但**永不回显明文**。
   * 部署者若丢了明文只能吊销重发——这是有意的。
   */
  list() {
    return [...this.keys.entries()].map(([id, record]) => ({
      id,
      label: record.label,
      disabled: Boolean(record.disabled),
      maxDevices: record.maxDevices,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt ?? 0,
      usedCount: record.usedCount ?? 0,
    }))
  }

  /** 生成一把新码。**明文只在这里返回一次**。 */
  create(label, maxDevices = DEFAULT_MAX_DEVICES, now = Date.now()) {
    const id = newId()
    const secret = newSecret()
    const record = {
      label: String(label ?? '').slice(0, 60) || id,
      hash: hashKey(secret),
      disabled: false,
      maxDevices: Math.max(1, Math.min(64, Number(maxDevices) || DEFAULT_MAX_DEVICES)),
      createdAt: now,
      lastUsedAt: 0,
      usedCount: 0,
    }
    this.keys.set(id, record)
    this.save()
    return { id, secret, record }
  }

  /**
   * 改 label / 启停 / 设备上限。上限不能改到已注册台数以下，
   * 否则这条记录立刻变成「超额」状态，面板却看不出是谁占的位。
   */
  update(id, patch, deviceCount = 0, now = Date.now()) {
    const record = this.byId(id)
    if (!record) return null
    if (patch.label !== undefined) record.label = String(patch.label ?? '').slice(0, 60) || id
    if (patch.disabled !== undefined) record.disabled = Boolean(patch.disabled)
    if (patch.maxDevices !== undefined) {
      const next = Math.max(1, Math.min(64, Number(patch.maxDevices) || DEFAULT_MAX_DEVICES))
      record.maxDevices = Math.max(next, deviceCount)
    }
    record.updatedAt = now
    this.save()
    return record
  }

  /**
   * 吊销一把码。
   *
   * 已在册的设备**不受影响**——它们各自持有独立签发的设备密钥，注册码只管
   * 「能不能进来」。吊销只阻止新设备用这把码注册。
   */
  revoke(id) {
    const existed = this.keys.delete(String(id))
    if (existed) this.save()
    return existed
  }

  /**
   * 校验一把码，返回细分原因而不是布尔。
   *
   * 细分是有意义的：桌面端要据此告诉用户「该找谁」——码不存在、已停用、
   * 台数满了、纯粹输错，是四种完全不同的处置。
   *
   * @param {string} enrollId 引用键；省略则走兼容路径逐个比对
   * @param {string} value 明文注册码
   * @param {number} deviceCount 该码已注册的设备数
   */
  verify(enrollId, value, deviceCount = 0) {
    if (enrollId) {
      const record = this.byId(enrollId)
      if (!record) return { ok: false, reason: 'not_found' }
      if (record.disabled) return { ok: false, reason: 'disabled' }
      if (!verifyKey(value, record.hash)) return { ok: false, reason: 'mismatch' }
      if (deviceCount >= record.maxDevices) return { ok: false, reason: 'full' }
      return { ok: true, id: enrollId }
    }
    // 兼容路径：不带 id 的老客户端。逐个比对启用中的码。
    for (const [id, record] of this.keys) {
      if (record.disabled) continue
      if (verifyKey(value, record.hash)) {
        if (deviceCount >= record.maxDevices) return { ok: false, reason: 'full', id }
        return { ok: true, id }
      }
    }
    return { ok: false, reason: 'mismatch' }
  }

  /**
   * 异步版 `verify`（见 `verifyKeyAsync` 的理由：同步 KDF 会阻塞事件循环）。
   *
   * 返回值与同步版逐字段一致，调用方不必改判据。
   */
  async verifyAsync(enrollId, value, deviceCount = 0) {
    if (enrollId) {
      const record = this.byId(enrollId)
      if (!record) return { ok: false, reason: 'not_found' }
      if (record.disabled) return { ok: false, reason: 'disabled' }
      if (!(await verifyKeyAsync(value, record.hash))) return { ok: false, reason: 'mismatch' }
      if (deviceCount >= record.maxDevices) return { ok: false, reason: 'full' }
      return { ok: true, id: enrollId }
    }
    // 兼容路径：不带 id 的老客户端。逐个比对启用中的码。
    for (const [id, record] of this.keys) {
      if (record.disabled) continue
      if (await verifyKeyAsync(value, record.hash)) {
        if (deviceCount >= record.maxDevices) return { ok: false, reason: 'full', id }
        return { ok: true, id }
      }
    }
    return { ok: false, reason: 'mismatch' }
  }

  /** 一次注册成功后记账：台数、最后使用时间。 */
  markUsed(id, now = Date.now()) {
    const record = this.byId(id)
    if (!record) return
    record.lastUsedAt = now
    record.usedCount = (record.usedCount ?? 0) + 1
    this.save()
  }

  count() {
    return this.keys.size
  }

  /** 还有启用中的码吗？全停用/全删 = 关闭注册。 */
  anyEnabled() {
    for (const record of this.keys.values()) if (!record.disabled) return true
    return false
  }

  /**
   * 迁移入口：把外部已有的一把码（通常是 `DEVICE_SECRET`）收成一条记录。
   *
   * 复用现成哈希而不是重算——重算需要明文，而迁移场景下我们正要摆脱对明文的依赖。
   */
  importExisting(label, hash, id = newId(), now = Date.now()) {
    const record = {
      label: String(label ?? '').slice(0, 60) || id,
      hash,
      disabled: false,
      maxDevices: DEFAULT_MAX_DEVICES,
      createdAt: now,
      lastUsedAt: 0,
      usedCount: 0,
      imported: true,
    }
    this.keys.set(id, record)
    this.save()
    return id
  }
}

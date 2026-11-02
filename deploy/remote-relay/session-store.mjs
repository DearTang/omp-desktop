/**
 * 会话包存储：同一把注册码下的桌面端共用的会话归档。
 *
 * ## 与模型配置桶的关系
 *
 * 同一种隔离单位（注册码分桶），但内容形态不同：
 * - 模型配置是「每桶一份」的小 JSON，整份读进内存即可；
 * - 会话包是「每桶 N 份、每份可达几十 MiB」的二进制归档，必须按文件落盘，
 *   否则一份 64 MiB 的包会把 Node 进程内存顶穿。
 *
 * 因此这里用「索引 JSON + 每个包一个文件」的两层结构：索引给列表用，
 * 内容只在读写单个包时进内存。
 *
 * ## 只存密文
 *
 * `payload` 由桌面端加密（`sync_crypto`），本服务不解析、不理解它的内容——
 * 与 `data` 帧「永不解析会话内容」是同一条边界。索引里的 `title` /
 * `projectName` / `cwd` 是**明文元数据**，桌面端有意保留它们用于列表展示；
 * 文件名、会话正文、工具输出全在密文里。
 *
 * 桶 key 由服务端从设备记录取，**不采信客户端上报**：否则任何一台设备都能
 * 声称自己是另一把码，读写别人的会话包。
 */
import {
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { join } from 'node:path'

/**
 * 单个会话包的明文上限。
 *
 * 与桌面端 `session_sync::SESSION_PACK_LIMIT` 同口径。实测单会话归档可达
 * 十几 MiB（长会话 + artifacts + 图片 blob），64 MiB 留足余量；再大就只
 * 可能是异常输入。超限直接拒绝，不做截断——半截的包落地后是残缺会话。
 */
export const SESSION_PACK_LIMIT = 64 * 1024 * 1024

/** 单桶的会话包数量上限。448 个会话是本机实测的极端值，留 4 倍余量。 */
export const MAX_PACKS_PER_BUCKET = 2048

/** 单桶的密文总量上限（字节）。默认 2 GiB。 */
export const BUCKET_BYTES_LIMIT = 2 * 1024 * 1024 * 1024

/**
 * 单包密文（base64 字符数）上限。明文 64 MiB 经 AES-GCM 与 base64 膨胀
 * （×4/3 再 ×4/3 ≈ 114 MiB），取 2 倍明文上限兜住合法包。分片先攒内存，
 * 声明值没有上限时，一台已注册设备可虚报长度把 Node 进程顶穿。
 */
export const SESSION_CIPHER_LIMIT = SESSION_PACK_LIMIT * 2

/** 单桶并存在途上传数上限。正常使用一台设备串行推一个包；同桶多机并发属低频。 */
export const MAX_UPLOADS_PER_BUCKET = 4

/** 在途上传的分片停滞多久后丢弃。客户端断线后 entry 无人清理，只能按时间兜底。 */
const UPLOAD_STALE_MS = 10 * 60 * 1000

/** 会话 id 只允许这些字符：它同时是文件名，必须挡住路径穿越。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

/**
 * 桶名 → 文件名安全形态。
 *
 * 桶名形如 `enroll:omp-0f548f0b`，冒号在 Windows 上是**非法文件名字符**
 * （rename 直接 EINVAL），所以这里统一换成 `_`；其它非常规字符同理。
 */
function safeName(bucket) {
  return String(bucket).replace(/[^A-Za-z0-9._-]/g, '_')
}

export class SessionPackStore {
  /**
   * @param {string} root 存储根目录（与 devices.json 同目录）
   * @param {(event: string, detail?: object) => void} log
   */
  constructor(root, log) {
    this.root = root
    this.log = log
    /** @type {Map<string, Map<string, any>>} bucket → (sessionId → meta) */
    this.buckets = new Map()
    /** @type {Map<string, Map<number, string[]>>} 在途上传：bucket → (sessionId → 分片) */
    this.uploads = new Map()
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 })
    } catch {
      // 目录建不出来时后续读写会各自报错，不必在这里炸启动
    }
    this.load()
  }

  indexFile(bucket) {
    return join(this.root, `${safeName(bucket)}.json`)
  }

  /** 单个包的密文文件路径。bucket 与 id 都过字符校验，杜绝路径穿越。 */
  packFile(bucket, sessionId) {
    return join(this.root, `${safeName(bucket)}__${sessionId}.bin`)
  }

  load() {
    // 索引按文件枚举：一个桶一个 JSON，避免单表随包数线性膨胀
    let names = []
    try {
      names = readdirSync(this.root)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      let parsed
      try {
        parsed = JSON.parse(readFileSync(join(this.root, name), 'utf8'))
      } catch (error) {
        this.log('session_index_corrupt', { file: name, reason: String(error?.message ?? error) })
        continue
      }
      // 桶名以索引 body 为准：文件名经 safeName（`:` → `_`）不可逆，
      // 拿文件名当 key 会与运行时 bucketOf 的 `enroll:xxx` 对不上，
      // 表现为重启后存量包全部不可见。
      const bucket = typeof parsed?.bucket === 'string' && parsed.bucket
        ? parsed.bucket
        : name.slice(0, -'.json'.length)
      const packs = new Map()
      for (const [id, record] of Object.entries(parsed?.packs ?? {})) {
        if (!SESSION_ID_RE.test(id)) continue
        const sha256 = typeof record?.sha256 === 'string' ? record.sha256 : ''
        if (!sha256) continue
        packs.set(id, {
          sessionId: id,
          projectKey: String(record.projectKey ?? ''),
          projectName: String(record.projectName ?? ''),
          cwd: String(record.cwd ?? ''),
          title: String(record.title ?? ''),
          bytes: Number(record.bytes) || 0,
          sha256,
          revision: Number(record.revision) || 0,
          cipherBytes: Number(record.cipherBytes) || 0,
        })
      }
      if (packs.size) this.buckets.set(bucket, packs)
    }
  }

  /** 原子替换索引：先写临时文件再 rename，避免半截 JSON 让整桶失效。 */
  saveIndex(bucket) {
    const packs = this.buckets.get(bucket) ?? new Map()
    const body = JSON.stringify({ version: 1, bucket, packs: Object.fromEntries(packs) }, null, 2)
    const target = this.indexFile(bucket)
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, body, { mode: 0o600 })
    renameSync(temp, target)
  }

  /** 列出一个桶的全部会话包元数据（按更新时间倒序）。 */
  list(bucket) {
    const packs = this.buckets.get(bucket)
    if (!packs) return []
    return [...packs.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 桶内密文总量（用于配额判断）。 */
  bucketBytes(bucket) {
    const packs = this.buckets.get(bucket)
    if (!packs) return 0
    let total = 0
    for (const meta of packs.values()) total += Number(meta.cipherBytes) || 0
    return total
  }

  /**
   * 收一片上传。所有分片到齐后组装、落盘、更新索引。
   *
   * 分片先攒在内存：单个包上限 64 MiB，同时只允许一个包在途（桌面端按顺序
   * 推送），峰值内存可控。落盘用「临时文件 + rename」，中途失败不会留下
   * 半截包。
   *
   * @returns {{ok: true, meta: object} | {ok: false, error: string, message: string}}
   */
  pushChunk(bucket, frame, deviceId) {
    const sessionId = String(frame.session_id ?? '')
    if (!SESSION_ID_RE.test(sessionId)) {
      return { ok: false, error: 'bad_session_id', message: '会话 id 不合法' }
    }
    const total = Number(frame.total)
    const index = Number(frame.index)
    if (!Number.isInteger(total) || total <= 0 || total > 4096) {
      return { ok: false, error: 'bad_chunk_total', message: '分片总数不合法' }
    }
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      return { ok: false, error: 'bad_chunk_index', message: '分片下标不合法' }
    }
    const bytes = Number(frame.bytes)
    if (!Number.isFinite(bytes) || bytes < 0 || bytes > SESSION_PACK_LIMIT) {
      return { ok: false, error: 'pack_too_large', message: `会话包超过上限（${SESSION_PACK_LIMIT} 字节）` }
    }
    const payloadBytes = Number(frame.payload_bytes)
    if (!Number.isFinite(payloadBytes) || payloadBytes < 0 || payloadBytes > SESSION_CIPHER_LIMIT) {
      return { ok: false, error: 'pack_too_large', message: `密文长度超过上限（${SESSION_CIPHER_LIMIT} 字符）` }
    }
    const chunk = String(frame.chunk ?? '')
    if (chunk.length === 0 && payloadBytes > 0) {
      return { ok: false, error: 'empty_chunk', message: '分片内容为空' }
    }

    let pending = this.uploads.get(bucket)
    if (!pending) {
      pending = new Map()
      this.uploads.set(bucket, pending)
    }
    // 惰性清理停滞的在途上传：客户端断线/弃单后 entry 没有其他回收点
    const staleBefore = Date.now() - UPLOAD_STALE_MS
    for (const [id, entry] of pending) {
      if (entry.updatedAt >= staleBefore) continue
      pending.delete(id)
      this.log('session_upload_stale', { bucket, sessionId: id, age: Date.now() - entry.updatedAt })
    }
    // 同一会话重复推送（内容变了）时必须丢弃上一轮的分片：否则新旧片会被
    // 拼在一起，得到一个既不是旧版也不是新版的损坏包，且长度校验还能过。
    const signature = `${total}|${payloadBytes}|${frame.sha256}`
    let entry = pending.get(sessionId)
    if (!entry || entry.signature !== signature) {
      if (!entry && pending.size >= MAX_UPLOADS_PER_BUCKET) {
        return { ok: false, error: 'too_many_uploads', message: '本组在途上传数已达上限' }
      }
      entry = {
        total,
        chunks: new Array(total).fill(''),
        received: 0,
        receivedBytes: 0,
        bytes,
        payloadBytes,
        signature,
        frame,
        deviceId,
        updatedAt: Date.now(),
      }
      pending.set(sessionId, entry)
    }
    entry.updatedAt = Date.now()
    if (entry.chunks[index] === '') entry.received += 1
    entry.chunks[index] = chunk
    entry.receivedBytes += chunk.length
    // 实收已超声明长度：继续攒只会多占内存，立即作废这一轮
    if (entry.receivedBytes > entry.payloadBytes) {
      pending.delete(sessionId)
      return { ok: false, error: 'payload_mismatch', message: '分片总长与声明不符' }
    }
    if (entry.received < total) {
      return { ok: true, meta: null }
    }

    // 收齐：拼接 → 校验长度 → 落盘
    pending.delete(sessionId)
    const payload = entry.chunks.join('')
    if (payload.length !== entry.payloadBytes) {
      return { ok: false, error: 'payload_mismatch', message: '分片总长与声明不符' }
    }

    const packs = this.buckets.get(bucket) ?? new Map()
    const current = packs.get(sessionId)
    if (!current && packs.size >= MAX_PACKS_PER_BUCKET) {
      return { ok: false, error: 'too_many_packs', message: '本组会话包数量已达上限' }
    }
    const existingBytes = this.bucketBytes(bucket) - (current?.cipherBytes ?? 0)
    if (existingBytes + payload.length > BUCKET_BYTES_LIMIT) {
      return { ok: false, error: 'bucket_full', message: '本组会话包总量已达上限' }
    }

    const target = this.packFile(bucket, sessionId)
    const temp = `${target}.${process.pid}.tmp`
    try {
      writeFileSync(temp, payload, { mode: 0o600 })
      renameSync(temp, target)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        /* 清不掉就留着，下一次写同名临时文件会覆盖 */
      }
      return { ok: false, error: 'write_failed', message: String(error?.message ?? error) }
    }

    const now = Date.now()
    const meta = {
      sessionId,
      projectKey: String(entry.frame.project_key ?? '').slice(0, 200),
      projectName: String(entry.frame.project_name ?? '').slice(0, 200),
      cwd: String(entry.frame.cwd ?? '').slice(0, 500),
      title: String(entry.frame.title ?? '').slice(0, 300),
      bytes: entry.bytes,
      sha256: String(entry.frame.sha256 ?? '').slice(0, 64),
      revision: (current?.revision ?? 0) + 1,
      updatedAt: now,
      updatedBy: deviceId,
      cipherBytes: payload.length,
    }
    packs.set(sessionId, meta)
    this.buckets.set(bucket, packs)
    this.saveIndex(bucket)
    return { ok: true, meta }
  }

  /**
   * 读一个包的密文。不存在返回 null。
   *
   * 落盘的是 base64 **文本**（不是二进制），所以读回时也必须按 UTF-8 取：
   * 写字符串、读 Buffer 再 toString('base64') 会二次编码，取回的密文
   * 与推送时那份不再相等，桌面端解密必然失败。
   */
  readPack(bucket, sessionId) {
    if (!SESSION_ID_RE.test(String(sessionId ?? ''))) return null
    const packs = this.buckets.get(bucket)
    const meta = packs?.get(sessionId)
    if (!meta) return null
    const file = this.packFile(bucket, sessionId)
    if (!existsSync(file)) return null
    return { meta, payload: readFileSync(file, 'utf8') }
  }

  /**
   * 把密文切成若干片（base64 字符串按字符切，与桌面端同口径）。
   *
   * 桌面端按 `SESSION_CHUNK_BYTES`（1 MiB）切密文；这里按同样的字符数切，
   * 两端不需要协商——`total` 与 `index` 都在帧里。
   */
  static splitPayload(payload, chunkChars) {
    const total = Math.max(1, Math.ceil(payload.length / chunkChars))
    const out = new Array(total)
    for (let index = 0; index < total; index += 1) {
      out[index] = payload.slice(index * chunkChars, (index + 1) * chunkChars)
    }
    return out
  }

  /** 删一个包（文件 + 索引）。返回是否确实存在。 */
  delete(bucket, sessionId) {
    const packs = this.buckets.get(bucket)
    if (!packs?.has(sessionId)) return false
    packs.delete(sessionId)
    try {
      rmSync(this.packFile(bucket, sessionId), { force: true })
    } catch {
      // 文件删不掉也要把索引条目去掉：留着会指向不存在的文件
    }
    if (packs.size === 0) this.buckets.delete(bucket)
    this.saveIndex(bucket)
    return true
  }

  /** 面板用：所有桶的概览。 */
  listBuckets() {
    return [...this.buckets.entries()].map(([bucket, packs]) => ({
      bucket,
      count: packs.size,
      bytes: [...packs.values()].reduce((sum, meta) => sum + (Number(meta.cipherBytes) || 0), 0),
    }))
  }

  /**
   * 清理超出保留期的包。挂在既有的清扫定时器上，不另起一个。
   * @param {number} ttlMs 保留期（毫秒），0 = 不清理
   */
  prune(ttlMs) {
    if (!ttlMs || ttlMs <= 0) return 0
    const cutoff = Date.now() - ttlMs
    let removed = 0
    for (const [bucket, packs] of [...this.buckets.entries()]) {
      let changed = false
      for (const [id, meta] of [...packs.entries()]) {
        if (meta.updatedAt >= cutoff) continue
        packs.delete(id)
        try {
          rmSync(this.packFile(bucket, id), { force: true })
        } catch {
          /* 索引已删，文件残留不影响正确性 */
        }
        removed += 1
        changed = true
      }
      if (changed) {
        if (packs.size === 0) this.buckets.delete(bucket)
        this.saveIndex(bucket)
      }
    }
    if (removed > 0) this.log('session_packs_pruned', { count: removed, ttlMs })
    return removed
  }

  /** 仅供测试：复位内存态。 */
  reset() {
    this.buckets = new Map()
    this.uploads = new Map()
  }
}

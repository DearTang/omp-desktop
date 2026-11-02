/**
 * 共享模型配置桶：同一把注册码下的桌面端共用的模型配置。
 *
 * ## 与设备表 / 注册码表的分工
 *
 * 那两张表管「谁能连这个 relay」，本表管「连上之后共享什么」。三者的持久化
 * 手法完全一致（原子替换 + 0600），因为它们损坏的后果同级：读不出来就等于
 * 所有依赖它的功能一次性失效。
 *
 * ## 为什么按注册码分桶
 *
 * 隔离单位必须是**稳定**的。房间号不行：`room_refresh` 会换掉它，关闭远程
 * 开关会销毁它，用随时更换的 id 当持久配置的键，关一次远程配置就全丢了。
 * 注册码是设备记录里本来就有的字段（`devices.json` 的 `enrollId`），语义正是
 * 「同一批受信任设备」，连 `maxDevices` 上限都按它算。
 *
 * ## 只存密文
 *
 * `payload` 是桌面端加密后的一段 base64，本服务不解析、不理解、也不校验它的
 * 内容——与 `data` 帧「永不解析会话内容」是同一条边界。因此这里不需要任何
 * 模型配置的结构知识，桶损坏的后果也只是「拉回去解不开」，不会把一份结构
 * 错误但当语法合法的配置推给别人的 models.yml。
 *
 * 桶 key 由服务端从设备记录取，**不采信客户端上报**：否则任何一台设备都能
 * 声称自己是另一把码，读写别人的桶。
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'

/**
 * 单桶 payload 字节上限。
 *
 * 完整 providers 通常几十 KB；4 MiB 足以容纳上百个供应商的极端配置，
 * 再大就只可能是异常输入。不设上限时一个客户端就能把服务端内存吃满，
 * 而这个字段会随每一次推送落盘。
 */
export const MODELS_PAYLOAD_MAX_BYTES = 4 * 1024 * 1024

/** 桶数量上限。与设备上限同量级：一把码一台设备是常态，多出来的属异常。 */
const MAX_BUCKETS = 512

export class ModelConfigStore {
  /**
   * @param {string} file 桶表路径（与 devices.json 同目录，需要 600）
   * @param {(event: string, detail?: object) => void} log
   */
  constructor(file, log) {
    this.file = file
    this.log = log
    /** @type {Map<string, {revision: number, payload: string, updatedAt: number, updatedBy: string, bytes: number}>} */
    this.buckets = new Map()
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
      for (const [id, record] of Object.entries(parsed.buckets ?? {})) {
        // 字段逐个校验而不是整体信任：手改过或半截写入的表里，
        // revision 可能是字符串，`===` 比较会永远不相等，表现为
        // 「怎么推都冲突」。这种表宁可当空的，也不能让它在比较上撒谎。
        const revision = Number(record?.revision)
        const payload = typeof record?.payload === 'string' ? record.payload : ''
        if (!id || !Number.isFinite(revision) || revision < 0 || !payload) continue
        this.buckets.set(String(id), {
          revision,
          payload,
          updatedAt: Number(record.updatedAt) || 0,
          updatedBy: String(record.updatedBy ?? '').slice(0, 80),
          bytes: Buffer.byteLength(payload, 'utf8'),
        })
      }
    } catch (error) {
      // 表坏了就当空的：宁可让所有人重新推一份，也不拿半张表当数据源。
      this.log('models_config_corrupt', {
        file: this.file,
        reason: String(error?.message ?? error),
      })
      this.buckets = new Map()
    }
  }

  /**
   * 原子替换：先写临时文件再 rename。
   *
   * 与 devices.mjs 同一套写法，理由也相同：直接覆写在写到一半时断电会留下
   * 截断的 JSON，下次启动整张表读不出来，等于所有组的共享配置一次性失效。
   *
   * 临时文件是**目标的兄弟**：`join(file, tmp)` 会拼出
   * `/x/models-config.json/.models.tmp`，而目标本身是文件，写入直接 ENOTDIR。
   */
  save() {
    const body = JSON.stringify(
      { version: 1, buckets: Object.fromEntries(this.buckets) },
      null,
      2,
    )
    const temp = `${this.file}.${process.pid}.tmp`
    writeFileSync(temp, body, { mode: 0o600 })
    renameSync(temp, this.file)
  }

  get(bucket) {
    return this.buckets.get(String(bucket ?? '')) ?? null
  }

  /** 只读版本号：桌面端每日同步先比它，相同就跳过全量拉取。 */
  revision(bucket) {
    return this.get(bucket)?.revision ?? 0
  }

  /**
   * 乐观锁推送。
   *
   * `baseRevision` 是推送方上次看到（或初始的 0）版本号，`force` 是用户在
   * 「配置已被其他电脑更新」确认框里按过确认后的重推。两者都不满足即返回
   * 冲突，并把当前版本号/时间/推送方带回——桌面端要靠这三个字段填确认框。
   *
   * 为什么不做 last-write-wins：离线一天的机器回来一推就静默抹掉其他机器
   * 这些天的修改，且无从恢复。冲突必须显式。
   *
   * shortcut: 不存历史版本，被 force 覆盖的旧配置无法找回；真要回滚只能
   * 从某台机器的本地 models.yml 重新推一份。升级时机：出现误覆盖需求时。
   */
  push(bucket, payload, deviceId, baseRevision, force = false) {
    const id = String(bucket ?? '')
    const body = String(payload ?? '')
    if (!id) return { ok: false, error: 'bad_bucket', message: '桶标识为空' }
    const bytes = Buffer.byteLength(body, 'utf8')
    if (bytes === 0) return { ok: false, error: 'empty_payload', message: '配置内容为空' }
    if (bytes > MODELS_PAYLOAD_MAX_BYTES) {
      return {
        ok: false,
        error: 'payload_too_large',
        message: `配置内容超过上限（${MODELS_PAYLOAD_MAX_BYTES} 字节）`,
      }
    }
    const current = this.get(id)
    const currentRevision = current?.revision ?? 0
    const base = Number(baseRevision)
    if (!force && Number.isFinite(base) && base !== currentRevision) {
      return {
        ok: false,
        conflict: true,
        revision: currentRevision,
        updatedAt: current?.updatedAt ?? 0,
        updatedBy: current?.updatedBy ?? '',
      }
    }
    if (!current && this.buckets.size >= MAX_BUCKETS) {
      return { ok: false, error: 'too_many_buckets', message: '配置组数量已达上限' }
    }
    const now = Date.now()
    const revision = currentRevision + 1
    this.buckets.set(id, {
      revision,
      payload: body,
      updatedAt: now,
      updatedBy: String(deviceId ?? '').slice(0, 80),
      bytes,
    })
    this.save()
    return { ok: true, revision, at: now }
  }

  /** 面板用：列出所有桶（含 revision / 时间 / 推送方 / 字节数）。 */
  list() {
    return [...this.buckets.entries()]
      .map(([id, record]) => ({ bucket: id, ...record }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 面板用：删一个桶。返回是否确实存在。 */
  delete(bucket) {
    const existed = this.buckets.delete(String(bucket ?? ''))
    if (existed) this.save()
    return existed
  }

  /** 仅供测试：复位内存态与文件，避免用例之间互相污染。 */
  reset() {
    this.buckets = new Map()
  }
}

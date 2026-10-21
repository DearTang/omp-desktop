/**
 * 滑动窗口限流。
 *
 * 为什么不用固定窗口：固定窗口的边界可以被踩。一个攻击者在 12:00:59
 * 发 20 次、12:01:00 再发 20 次，两秒内实际过了 40 次配额。滑动窗口记的是
 * 「最近 N 毫秒内发生过几次」，没有这个边界效应。
 *
 * 为什么不引第三方：自用服务，需求就是「每个 key 记一串时间戳」，
 * 为此拉一个依赖不划算。
 */

/** 定期清掉不再活跃的 key，否则 IP 多了内存只增不减。 */
const SWEEP_INTERVAL_MS = 5 * 60 * 1000

export class SlidingWindow {
  /**
   * @param {number} limit 窗口内允许的次数
   * @param {number} windowMs 窗口长度
   * @param {number} maxKeys 追踪的最大 key 数，超出后最久未活跃的先淘汰
   * @param {number} maxStamps 单个 key 保留的最大时间戳条数（防御畸形 limit）
   */
  constructor(limit, windowMs, maxKeys = 4096, maxStamps = 1024) {
    this.limit = limit
    this.windowMs = windowMs
    this.maxKeys = maxKeys
    this.maxStamps = maxStamps
    /** @type {Map<string, number[]>} */
    this.hits = new Map()
  }

  /**
   * 记一次并判断是否放行。
   *
   * 拒绝时也会记账：否则攻击者可以无限重试而不消耗任何配额，
   * 限流器对它形同虚设。
   */
  hit(key, now = Date.now()) {
    const cutoff = now - this.windowMs
    const recent = (this.hits.get(key) ?? []).filter((at) => at > cutoff)
    recent.push(now)

    if (recent.length > this.maxStamps) {
      recent.length = this.maxStamps
    }
    this.evictIfCrowded(key)
    this.hits.set(key, recent)

    if (recent.length > this.limit) {
      // 最早的那次滑出窗口时才能再放行一个
      const retryAfterMs = Math.max(0, recent[0] + this.windowMs - now)
      return { allowed: false, retryAfterMs, count: recent.length }
    }
    return { allowed: true, retryAfterMs: 0, count: recent.length }
  }

  /** 只查不记，给「还有多久能再试」这类提示用。 */
  count(key, now = Date.now()) {
    const cutoff = now - this.windowMs
    return (this.hits.get(key) ?? []).filter((at) => at > cutoff).length
  }

  /**
   * 淘汰最久未活跃的 key。
   *
   * 必须跳过 `current`：`Map.set` 对**已存在**的 key 不改变插入顺序，
   * 所以队首有可能正好就是本次刚 hit 的那个 key。把它删掉之后
   * `hits.set(key, recent)` 会用长度 1 的数组重新插到队尾 ——
   * 计数归零，限流被绕过。
   */
  evictIfCrowded(current) {
    if (this.hits.size <= this.maxKeys) return
    const excess = this.hits.size - this.maxKeys
    let removed = 0
    for (const key of this.hits.keys()) {
      if (removed >= excess) break
      if (key === current) continue
      this.hits.delete(key)
      removed += 1
    }
  }

  sweep(now = Date.now()) {
    const cutoff = now - this.windowMs
    for (const [key, times] of this.hits) {
      const recent = times.filter((at) => at > cutoff)
      if (recent.length === 0) this.hits.delete(key)
      else this.hits.set(key, recent)
    }
  }
}

/**
 * 认证失败聚合计数器。
 *
 * 和限流不同，这里不拦任何人——**「有人在扫」本身就是要记下来的信号**。
 * 逐条 auth_failed 淹没在正常日志里没人会看，聚合成「某个 IP 在 5 分钟内
 * 失败 30 次」才是能拿去报警的一行。
 */
export class FailureCounter {
  constructor(threshold, windowMs) {
    this.threshold = threshold
    this.windowMs = windowMs
    /** @type {Map<string, number[]>} */
    this.hits = new Map()
    /** 已经告警过的 key，避免同一个 IP 每失败一次就重复告警一次 */
    this.reported = new Set()
  }

  /**
   * 记一次失败。越过阈值时返回 true，表示「该报警了」。
   *
   * 报警后进入静默期（窗口走完才解除），所以返回的是 `true` 一次而不是每���。
   */
  hit(key, now = Date.now()) {
    const cutoff = now - this.windowMs
    const recent = (this.hits.get(key) ?? []).filter((at) => at > cutoff)
    recent.push(now)
    this.hits.set(key, recent)

    if (recent.length < this.threshold) return false
    if (this.reported.has(key)) return false
    this.reported.add(key)
    // 窗口走完后重新允许告警
    setTimeout(() => this.reported.delete(key), this.windowMs).unref?.()
    return true
  }

  count(key, now = Date.now()) {
    const cutoff = now - this.windowMs
    return (this.hits.get(key) ?? []).filter((at) => at > cutoff).length
  }

  /**
   * 清掉窗口外的老条目。
   *
   * 不清的话，扫端口的 botnet / 大量跳板 IP 打无效凭据，就是一条条永久
   * 常驻的 Map 条目——限流器自己成了内存泄漏。
   */
  sweep(now = Date.now()) {
    const cutoff = now - this.windowMs
    for (const [key, times] of this.hits) {
      const recent = times.filter((at) => at > cutoff)
      if (recent.length === 0) this.hits.delete(key)
      else this.hits.set(key, recent)
    }
    for (const key of this.reported) {
      // reported 里只留 id，没有时间戳；靠 hits 判断是否已滑出窗口
      if (!this.hits.has(key)) this.reported.delete(key)
    }
  }
}

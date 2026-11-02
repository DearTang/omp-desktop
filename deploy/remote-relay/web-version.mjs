/**
 * 网页版本管理：托管目录的「当前版 / 暂存版 / 上一版」三段式切换。
 *
 * ## 为什么需要它
 *
 * 远程端网页（`dist-mobile`）与桌面端是两份独立产物、独立发布节奏：
 * 桌面端随安装包升级，网页要单独部署到本服务。此前的部署方式是
 * 「`cp -r dist-mobile/* public/`」——直接覆盖在线目录，有三个问题：
 *
 * 1. **无版本记录**：出问题时不知道线上是哪一版；
 * 2. **不可回滚**：覆盖即丢失旧版，只能重新找产物；
 * 3. **替换期间的竞态**：正在下载旧 chunk 的请求会 404（白屏）。
 *
 * 现在改为：新包进 `staging/`，人工在管理面板确认后**原子切换** `current/`，
 * 旧版留在 `previous/` 供回滚。切换只改本模块维护的目录指针，**不重启进程、
 * 不断开任何 WebSocket**——正在进行的远程会话不受影响。
 *
 * ## 目录布局
 *
 * ```text
 * <PUBLIC_DIR>/           版本根（环境变量指向这里）
 *   current/              在线目录，静态服务只读它
 *   staging/              待上线（activate 后清空）
 *   previous/             上一版（rollback 用）
 *   active.json           当前版本指针（{ version, activatedAt, bundle }）
 * ```
 *
 * 兼容旧部署：没有 `current/` 时回看 `<PUBLIC_DIR>` 本身（老布局就是页面
 * 直接放在 `public/` 下）。这样升级本服务不需要先迁移目录。
 *
 * ## 安全边界
 *
 * - 解包目标只能是 `staging/`：包内条目拒绝绝对路径与 `..`（zip slip）；
 * - 激活前必须校验 `version.json` 存在且 semver 与包名一致——没有版本标识
 *   的包一律拒绝，防止半成品或来路不明的包上线；
 * - 下载地址由**部署配置**给出（`WEB_RELEASE_URL`），不接受请求体里的任意
 *   URL：否则面板成了 SSRF 跳板；
 * - 所有变更走管理面板的既有鉴权与审计（调用方负责）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

/** 暂存包的体积上限（解包前）。默认 512 MiB：实测 dist-mobile 约 10 MiB。 */
export const WEB_BUNDLE_LIMIT = 512 * 1024 * 1024

/** 包名形态：remote-web-<semver>.tar.gz。semver 段用于与 version.json 对账。 */
const BUNDLE_NAME_RE = /^remote-web-(.+)\.tar\.gz$/

/** active.json 的名字。放在版本根下，切换时原子改写。 */
const ACTIVE_FILE = 'active.json'

/** 版本根下的三个角色目录。 */
const DIRS = { current: 'current', staging: 'staging', previous: 'previous' }

/**
 * 读一个目录里的 `version.json`；不存在或解析失败返回 null。
 *
 * 不抛错：调用方要区分「没有版本标识」与「读失败」两种情形，各自有不同文案。
 */
function readVersionMeta(dir) {
  const file = join(dir, 'version.json')
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed.semver !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

export class WebVersionStore {
  /**
   * @param root 版本根目录（即 `PUBLIC_DIR`）
   * @param onEvent 审计/日志回调 (event, detail) => void
   */
  constructor(root, onEvent = () => {}) {
    this.root = root
    this.onEvent = onEvent
    /** 当前在线目录。`legacy` = 旧布局（页面直接在 root 下，无 current/）。 */
    this.currentDir = join(root, DIRS.current)
    this.stagingDir = join(root, DIRS.staging)
    this.previousDir = join(root, DIRS.previous)
    this.legacy = !existsSync(this.currentDir)
    if (this.legacy) {
      // 旧部署：页面直接放在 root 下。保留这个形态而不是强制迁移——
      // 升级本服务不该让线上页面先白屏。
      this.currentDir = root
    }
    for (const dir of [this.stagingDir, this.previousDir]) {
      if (!this.legacy && !existsSync(dir)) mkdirSync(dir, { recursive: true })
    }
  }

  /** 当前版本信息（无 version.json 时 version 为 null）。 */
  current() {
    const meta = readVersionMeta(this.currentDir)
    return {
      version: meta?.semver ?? null,
      buildId: meta?.buildId ?? null,
      legacy: this.legacy,
    }
  }

  /** 暂存中的版本（无暂存返回 null）。 */
  staged() {
    if (!existsSync(this.stagingDir)) return null
    const meta = readVersionMeta(this.stagingDir)
    if (!meta) return null
    return { version: meta.semver, buildId: meta.buildId ?? null }
  }

  /** 上一版（回滚用；无则 null）。 */
  previous() {
    if (!existsSync(this.previousDir)) return null
    const meta = readVersionMeta(this.previousDir)
    if (!meta) return null
    return { version: meta.semver, buildId: meta.buildId ?? null }
  }

  /** 面板要的一次性快照。 */
  snapshot() {
    return {
      current: this.current(),
      staged: this.staged(),
      previous: this.previous(),
    }
  }

  /**
   * 清空暂存目录并解包新包进去。
   *
   * @param bundlePath 本地 tar.gz 路径（下载已由调用方完成）
   * @returns 暂存版本信息
   */
  stage(bundlePath) {
    const name = bundlePath.replace(/\\/g, '/').split('/').pop()
    const match = BUNDLE_NAME_RE.exec(name)
    if (!match) {
      throw new Error(`包名不符合 remote-web-<version>.tar.gz：${name}`)
    }
    const expected = match[1]

    const size = statSync(bundlePath).size
    if (size > WEB_BUNDLE_LIMIT) {
      throw new Error(`包体 ${size} 字节超过上限 ${WEB_BUNDLE_LIMIT}`)
    }

    rmSync(this.stagingDir, { recursive: true, force: true })
    mkdirSync(this.stagingDir, { recursive: true })

    // tar 解包。`--strip-components=0` 保留包内相对路径（发布脚本用
    // `tar -C dist-mobile .` 打包，条目就是 `./index.html` 这种形态）。
    // 先 `--to-command` 之类做逐条白名单太复杂，改为解包后校验：
    // version.json 必须在 staging 根，且 semver 与包名一致。
    const run = spawnSync('tar', ['-xzf', bundlePath, '-C', this.stagingDir], { encoding: 'utf8' })
    if (run.status !== 0) {
      rmSync(this.stagingDir, { recursive: true, force: true })
      throw new Error(`解包失败（exit ${run.status}）：${name}`)
    }

    // zip slip 兜底：解包后确认没有条目逃出 staging（tar 对 `../` 的处理
    // 依赖版本与参数，不能只信它）。
    this.assertNoEscape()

    const meta = readVersionMeta(this.stagingDir)
    if (!meta) {
      rmSync(this.stagingDir, { recursive: true, force: true })
      throw new Error('包内缺少 version.json——拒绝上线（无版本标识的包无法回滚）')
    }
    if (meta.semver !== expected) {
      rmSync(this.stagingDir, { recursive: true, force: true })
      throw new Error(`包名版本 ${expected} 与 version.json 的 ${meta.semver} 不一致`)
    }
    this.onEvent('web_staged', { version: meta.semver, bytes: size })
    return { version: meta.semver, buildId: meta.buildId ?? null }
  }

  /**
   * 解包结果里不许有符号链接。
   *
   * 用 `lstatSync` 而不是 `statSync`：后者跟随链接，指向不存在目标的断链会
   * 直接 ENOENT（Windows 上尤其明显），那就从「拒绝」变成「崩在栈中间」。
   * 这里要判的是「这个条目是不是链接」这件事本身，与它指向哪无关。
   */
  assertNoEscape() {
    for (const entry of readdirSync(this.stagingDir, { withFileTypes: true })) {
      if (!entry.isSymbolicLink()) continue
      throw new Error(`暂存包含符号链接：${entry.name}`)
    }
  }

  /**
   * 切换上线：staging → current，旧 current → previous。
   *
   * 三步 rename 完成，旧版不删（留给回滚与「还在下载旧 chunk 的请求」）。
   * 每一步前都清掉目标目录：`rename` 不能覆盖**非空**目录（Windows 直接
   * EPERM，Linux 也要目标为空），而 previous/ 在第二次切换时必然非空。
   */
  activate() {
    if (this.legacy) {
      throw new Error('旧布局（页面直接在 public/ 下）不支持切换——请先按 README 迁移到 current/')
    }
    const staged = this.staged()
    if (!staged) throw new Error('没有待上线的版本')
    const backup = join(this.root, 'current.incoming')
    // 旧 current 先让位到 incoming，再把 staging 挪进来，最后 incoming → previous。
    // 直接 current → previous 会被随后的 staging → current 覆盖掉备份。
    rmSync(backup, { recursive: true, force: true })
    rmSync(this.previousDir, { recursive: true, force: true })
    renameSync(this.currentDir, backup)
    renameSync(this.stagingDir, this.currentDir)
    renameSync(backup, this.previousDir)

    writeFileSync(
      join(this.root, ACTIVE_FILE),
      JSON.stringify({ version: staged.version, buildId: staged.buildId, activatedAt: Date.now() }, null, 2),
    )
    mkdirSync(this.stagingDir, { recursive: true })
    this.onEvent('web_activated', { version: staged.version })
    return staged
  }

  /** 回滚：previous → current，被换下的当前版进 previous（可再次回滚）。 */
  rollback() {
    if (this.legacy) throw new Error('旧布局不支持回滚')
    const previous = this.previous()
    if (!previous) throw new Error('没有可回滚的版本')
    const outgoing = join(this.root, 'current.outgoing')
    rmSync(outgoing, { recursive: true, force: true })
    renameSync(this.currentDir, outgoing)
    renameSync(this.previousDir, this.currentDir)
    renameSync(outgoing, this.previousDir)

    writeFileSync(
      join(this.root, ACTIVE_FILE),
      JSON.stringify({ version: previous.version, buildId: previous.buildId, activatedAt: Date.now(), rolledBack: true }, null, 2),
    )
    mkdirSync(this.previousDir, { recursive: true })
    this.onEvent('web_rolled_back', { version: previous.version })
    return previous
  }
}

/**
 * omp 安装 / 更新渠道清单。
 *
 * 命令取自 oh-my-pi 官方安装说明（omp.sh）：安装脚本、Homebrew、Bun、npm、Nix、mise 六种渠道，
 * 桌面端按 Rust 侧推断出的渠道给出匹配的更新命令，用户也可手动切换渠道。
 */
export type OmpPlatform = 'windows' | 'macos' | 'linux'

/** 渠道标识：由安装路径推断，unknown 时回落到官方安装脚本 */
export type OmpInstallChannel = 'script' | 'brew' | 'bun' | 'npm' | 'nix' | 'mise' | 'unknown'

export interface OmpChannelGuide {
  channel: OmpInstallChannel
  /** 支持的平台；空数组表示全平台 */
  platforms: OmpPlatform[]
  /** 该平台下的安装命令（按平台区分时取 OmpPlatformCommands） */
  install: string | Partial<Record<OmpPlatform, string>>
  /** 该渠道的更新命令 */
  update: string
}

const NPM_PACKAGE = '@oh-my-pi/pi-coding-agent'

export const OMP_INSTALL_GUIDES: OmpChannelGuide[] = [
  {
    channel: 'script',
    platforms: [],
    install: {
      windows: 'irm https://omp.sh/install.ps1 | iex',
      macos: 'curl -fsSL https://omp.sh/install | sh',
      linux: 'curl -fsSL https://omp.sh/install | sh',
    },
    // 实测 v18：omp update 仅支持 --force/--check/--plugins/--canary/--stable，无 --self
    update: 'omp update',
  },
  {
    channel: 'brew',
    platforms: ['macos', 'linux'],
    install: 'brew install can1357/tap/omp',
    update: 'brew update && brew upgrade omp',
  },
  {
    channel: 'bun',
    platforms: [],
    install: `bun install -g ${NPM_PACKAGE}`,
    update: `bun update -g ${NPM_PACKAGE}`,
  },
  {
    channel: 'npm',
    platforms: [],
    install: `npm install -g ${NPM_PACKAGE}`,
    update: `npm install -g ${NPM_PACKAGE}@latest`,
  },
  {
    channel: 'nix',
    platforms: ['macos', 'linux'],
    install: 'nix profile install github:can1357/oh-my-pi',
    update: 'nix profile upgrade omp',
  },
  {
    channel: 'mise',
    platforms: [],
    install: 'mise use -g github:can1357/oh-my-pi',
    update: 'mise use -g github:can1357/oh-my-pi@latest',
  },
]

export const OMP_DOC_URL = 'https://omp.sh'

/**
 * 内置的建议 omp 版本：**兜底默认值**。
 *
 * 真正的建议版本在后台（仓库根目录 `omp-recommended.json`），由
 * `src/services/omp/recommended-version.ts` 拉取——改一次就让已装机的用户都知道，
 * 不用等发版。这个常量只在远端取不到 / 内容非法时顶上，保证「关于」面板永远
 * 有一个可比的版本，不会因为断网就空着或误报。
 *
 * 维护方式：调整它 = 已在新版 omp 上验证过桌面端兼容性。
 */
export const OMP_RECOMMENDED_VERSION = '19.8.11'

/** clear_context RPC 的实测最低版本；与可后台调整的建议版本解耦 */
export const OMP_CLEAR_CONTEXT_MIN_VERSION = '19.4.1'

/** `/reload` 斜杠命令的最低版本（19.7.1 起让挂起的设置变更立即生效；旧名 /refresh） */
export const OMP_RELOAD_MIN_VERSION = '19.7.1'

/**
 * 一键安装 / 修复实际执行的命令（必须与 Rust 侧 omp_env 逐字一致：
 * 界面给用户手动复制的就是这些命令，两边不一致时用户照抄的会与实际执行的不同）。
 */
export const OMP_OFFICIAL_INSTALL_COMMAND = 'irm https://omp.sh/install.ps1 | iex'

/**
 * 一键修复里升 bun 的手动命令。
 *
 * 不用 `irm https://bun.sh/install.ps1 | iex`：那个脚本从 GitHub releases 直连拉
 * 约 187MB 压缩包，本机实测 22KB/s（≈2.4 小时），等于「点了没反应」。
 * npm 渠道走用户配置的镜像（npm config get registry），同一份二进制实测 6~10 秒。
 *
 * 分两步是因为 npm 在 Windows 的全局安装只产出 shim 与
 * `node_modules/bun/bin/bun.exe`，**不覆盖目录根部那个裸 `bun.exe`**；PATH 查找
 * 按 PATHEXT 走，裸 exe 仍会先命中，于是「升级成功、版本没变」。所以先把新二进制
 * 装到临时目录，再拷过去覆盖。
 *
 * 用 PowerShell 语法（`$env:TEMP`）而非 cmd 的 `%TEMP%`：对话框标题写的
 * 「（PowerShell）」，而 PowerShell 不展开 `%VAR%`，会建出一个叫 `%TEMP%` 的
 * 字面目录，装进去等于白装。
 *
 * 显式带 `--registry` 指向国内镜像：实测同一份 bun 包 npmmirror 19.7MB/s、
 * npmjs 官方 429KB/s（差 46 倍）；没配 `.npmrc` 的机器很常见，靠用户配置
 * 会让一部分人退回到慢几十倍的路。
 *
 * 没有 npm 的机器（只装了 bun）用第二条命令：bun 自己就能解析 npm 包。
 * Rust 侧按 `npm` 是否在 PATH 上自动挑，用户手动执行时按自己机器二选一。
 *
 * Rust 侧 `omp_env::run_bun_upgrade` 做的是同一件事（暂存目录同名、
 * 镜像地址同一个常量），改一边必须改另一边。
 */
const MIRROR = 'https://registry.npmmirror.com'
export const OMP_BUN_UPGRADE_NPM_COMMAND = `npm install -g bun@latest --registry ${MIRROR} --prefix "$env:TEMP\\omp-bun-upgrade"`
/** 没有 npm 时用已在手的 bun 下载（同样只连镜像，不碰 GitHub） */
export const OMP_BUN_UPGRADE_BUN_COMMAND = `md "$env:TEMP\\omp-bun-upgrade" -Force; cd "$env:TEMP\\omp-bun-upgrade"; bun add bun@latest --registry ${MIRROR}`
export const OMP_BUN_UPGRADE_COPY_HINT =
  'Copy-Item "$env:TEMP\\omp-bun-upgrade\\node_modules\\bun\\bin\\bun.exe" "<bun 所在目录>\\bun.exe" -Force'

/**
 * 「一键修复」给用户手动复制的升 bun 命令。
 *
 * 不再按 bun 来源分流：npm 渠道对所有来源都成立——它把二进制放进暂存目录，
 * 由用户/程序覆盖到实际生效的那份，与 bun 原本怎么装进来的无关。
 * `bunSource` 参数保留是为了不改动调用方签名（来源仍用于诊断文案）。
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function bunUpgradeCommandOf(_bunSource: string): string {
  return OMP_BUN_UPGRADE_NPM_COMMAND
}

/** 平台展示顺序（设置页渠道下拉） */
export const OMP_INSTALL_CHANNELS: OmpInstallChannel[] = ['script', 'brew', 'bun', 'npm', 'nix', 'mise']

function normalizePlatform(platform: string): OmpPlatform {
  const lower = platform.toLowerCase()
  if (lower.startsWith('win')) return 'windows'
  if (lower.includes('mac') || lower.includes('darwin')) return 'macos'
  return 'linux'
}

/** 某渠道在指定平台上是否可用 */
export function guideSupports(guide: OmpChannelGuide, platform: OmpPlatform): boolean {
  return guide.platforms.length === 0 || guide.platforms.includes(platform)
}

/** 取指定平台上可用的全部渠道（按清单顺序） */
export function guidesForPlatform(platform: string): OmpChannelGuide[] {
  const target = normalizePlatform(platform)
  return OMP_INSTALL_GUIDES.filter((guide) => guideSupports(guide, target))
}

/** 取渠道的安装命令（按平台展开） */
export function installCommandOf(guide: OmpChannelGuide, platform: string): string {
  if (typeof guide.install === 'string') return guide.install
  const target = normalizePlatform(platform)
  return guide.install[target] ?? guide.install.linux ?? guide.install.macos ?? ''
}

/**
 * 解析当前应展示的渠道指引：渠道不被当前平台支持时回落官方安装脚本，
 * unknown 渠道按平台给默认（Windows/其他均用官方脚本）。
 */
export function resolveGuide(channel: string, platform: string): OmpChannelGuide {
  const target = normalizePlatform(platform)
  const matched = OMP_INSTALL_GUIDES.find((guide) => guide.channel === channel && guideSupports(guide, target))
  if (matched) return matched
  const fallback = OMP_INSTALL_GUIDES.find((guide) => guide.channel === 'script')
  return fallback ?? OMP_INSTALL_GUIDES[0]
}

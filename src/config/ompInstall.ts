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
 * 一键安装 / 修复实际执行的命令（必须与 Rust 侧 omp_env::install_chain 逐字一致：
 * 界面给用户手动复制的就是这些命令，两边不一致时用户照抄的会与实际执行的不同）。
 */
export const OMP_OFFICIAL_INSTALL_COMMAND = 'irm https://omp.sh/install.ps1 | iex'
export const OMP_BUN_UPGRADE_SCRIPT_COMMAND = 'irm https://bun.sh/install.ps1 | iex'
export const OMP_BUN_UPGRADE_NPM_COMMAND = 'npm install -g bun@latest'

/**
 * 「一键修复」升 bun 该用哪条命令。
 *
 * npm 全局安装的 bun 只能靠 npm 升（更新 npm prefix 下那份 bun.exe）；反过来
 * 不成立——bun 全局安装的那份不在 npm prefix 里，npm 装到 prefix 打不中它。
 * bun.sh 官方脚本会装到 ~/.bun/bin，而 PATH 上旧 bun 仍在前面（omp.cmd shim 是
 * 「同目录有 bun.exe 就用它」），官方脚本的 Assert-BunVersion 读到的还是旧版本。
 */
export function bunUpgradeCommandOf(bunSource: string): string {
  return bunSource === 'npm_global' ? OMP_BUN_UPGRADE_NPM_COMMAND : OMP_BUN_UPGRADE_SCRIPT_COMMAND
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

/**
 * 项目「打开方式」：把当前项目目录交给外部程序打开。
 *
 * explorer = 系统文件管理器（Windows 资源管理器 / macOS 访达 / Linux xdg-open）；
 * vscode = VS Code，以该目录作为工作区打开（`code <dir>`，需 code 命令在 PATH 上）。
 */
export type OmpOpenTarget = 'explorer' | 'vscode'

export const OMP_OPEN_TARGETS: OmpOpenTarget[] = ['explorer', 'vscode']

export const DEFAULT_OPEN_TARGET: OmpOpenTarget = 'explorer'

/** 打开方式的 i18n 键 */
export const OPEN_TARGET_LABEL_KEYS: Record<OmpOpenTarget, 'omp.openWithExplorer' | 'omp.openWithVscode'> = {
  explorer: 'omp.openWithExplorer',
  vscode: 'omp.openWithVscode',
}

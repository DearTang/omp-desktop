/**
 * 图标注册表（v0.16.0 起随 myui 包分发，此处仅再导出保证单一注册表）。
 * 白名单 = EP 标准名 + 自绘线性图标（LineIcons，含 v0.14 的 AI/模型图标），
 * 运行时可通过 registerIcon 扩展。
 */
export { iconRegistry, iconNames, registerIcon, unregisterIcon, allIconNames, resolveIcon } from 'myui'
export type { IconName } from 'myui'

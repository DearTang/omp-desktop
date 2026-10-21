/**
 * 全局编译时常量类型声明
 * 实际值由 vite.config.ts 的 define 注入
 */
declare const __APP_BUILD_ID__: string
declare const __APP_SEMVER__: string
declare const __APP_BUILD_TIME__: string
/** Existing UI display alias for __APP_SEMVER__. */
declare const __APP_VERSION__: string
/** 构建 flavor 标记（'' = 正式；'test' = 测试包），纯展示用，别做逻辑判断 */
declare const __APP_FLAVOR__: string

/** Vite ?raw 导入（如 CHANGELOG.md?raw） */
declare module '*?raw' {
  const content: string
  export default content
}

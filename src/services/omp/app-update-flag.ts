/**
 * 「有新版本」的轻量共享标志（单向依赖：store 写，壳层读）。
 *
 * 为什么单独一个模块：侧栏页脚的小绿点常驻在**入口 chunk**（工作台壳层），
 * 而完整的状态机在 `stores/modules/app-update`（含下载/安装动作、约 +3KB gz）。
 * 让壳层只依赖这两个 ref，状态机就能按需懒加载，不额外撑大入口体积。
 */
import { shallowRef } from 'vue'

/** 是否有可用更新（小绿点显示条件） */
export const appUpdateAvailable = shallowRef(false)
/** 可用更新的 tag（如 v0.15.0，悬停提示用） */
export const appUpdateTag = shallowRef('')

export function setAppUpdateFlag(available: boolean, tag: string): void {
  appUpdateAvailable.value = available
  appUpdateTag.value = tag
}

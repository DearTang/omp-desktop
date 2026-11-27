/**
 * 工作流中心弹窗开关的轻量共享标志（单向依赖：侧栏顶排写，工作台页读）。
 *
 * 为什么单独一个模块：入口搬到了侧栏顶排（全局壳层），面板本体仍挂在工作台页内
 * （依赖当前工作区与 `WorkflowPanel` 的懒加载链路）。侧栏若直接 import 工作台页
 * 就把整页组件拖进入口 chunk，用 ref 做通道最省。
 */
import { ref } from 'vue'

/** 工作流中心弹窗是否展开 */
export const workflowCenterOpen = ref(false)

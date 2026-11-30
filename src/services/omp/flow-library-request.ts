/**
 * 「存为流程」的跨组件请求：会话输入栏写，侧栏打开流程库并预填编辑器。
 *
 * 只传展示信息，不传会话正文——正文由用户在编辑器里补，避免把整段对话
 * 自动塞进技能（技能会跨项目自动激活，必须由用户确认内容）。
 */
import { ref } from 'vue'

export interface FlowComposeRequest {
  title: string
  description: string
}

export const flowLibraryOpenRequest = ref(false)
export const flowComposeRequest = ref<FlowComposeRequest | null>(null)

export function requestFlowCompose(payload: FlowComposeRequest): void {
  flowComposeRequest.value = payload
  flowLibraryOpenRequest.value = true
}

/** 流程库面板取走一次预填信息 */
export function takeFlowCompose(): FlowComposeRequest | null {
  const payload = flowComposeRequest.value
  flowComposeRequest.value = null
  return payload
}

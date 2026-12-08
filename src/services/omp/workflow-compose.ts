/**
 * 待审核工作流的编辑请求：流程库写，工作流中心取。
 *
 * 只走内存：草稿本身在流程库 store 里持久化，这里只负责「打开哪个定义、
 * 保存成功后从待审核列表移除哪条草稿」。
 */
import { ref } from 'vue'
import type { WorkflowDefinition } from '@/api/omp/types'

export interface WorkflowComposeRequest {
  draftId: string
  definition: WorkflowDefinition
}

export const workflowComposeRequest = ref<WorkflowComposeRequest | null>(null)

export function requestWorkflowCompose(payload: WorkflowComposeRequest): void {
  workflowComposeRequest.value = payload
}

/** 取走一次请求：工作流中心消费后清空，避免重复预填 */
export function takeWorkflowCompose(): WorkflowComposeRequest | null {
  const payload = workflowComposeRequest.value
  workflowComposeRequest.value = null
  return payload
}

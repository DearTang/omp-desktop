/**
 * 对话完成提醒：主窗口不在前台时，回合结束（agent_end）出声 + 任务栏闪烁。
 *
 * 只提醒「用户可能不在看」的完成：`document.hasFocus()` 为 true 时完全静默，
 * 否则每个会话的回合收尾都会响，用户盯着界面干活反而被打扰。
 * 失败回合同样提醒——失败的回合用户更可能已经切走去干别的。
 *
 * 声音经 Rust 的 play_done_sound（Windows 系统声音方案）；闪烁走当前窗口的
 * requestUserAttention（Informational = 任务栏按钮闪 4 次后自停），
 * 两件事各自独立失败，互不牵连。
 */
import { isTauriRuntime } from '@/api/omp/bridge'
import { playDoneSound } from '@/api/omp/commands'
import type { OmpSession } from './rpc-client'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

/**
 * 把完成提醒挂到会话上（会话创建处调用，须在 attachAutoRetry **之后**）。
 *
 * 会话回调是单槽位的，这里用链式包装保留先前挂上的回调，不覆盖自动重试
 * 与运行记录的逻辑（同 session-run-log 的做法）。
 */
export function attachDoneNotice(session: OmpSession): void {
  if (!isTauriRuntime()) return
  const settings = useOmpSettingsStore()

  const prevTurnEnd = session.onTurnEnd
  session.onTurnEnd = (failed: boolean, terminal?: boolean) => {
    prevTurnEnd?.(failed, terminal)
    if (!settings.doneNoticeEnabled) return
    // 引擎内部重试的暂停帧不是回合结束：回合还在跑，不能每退避一轮就响一声
    if (terminal === false) return
    // 最小化到托盘时 hasFocus 同为 false，与「被其它窗口盖住」同一分支处理
    if (document.hasFocus()) return
    void alertUnseenWindow()
  }
}

/**
 * 窗口不在前台时的「错过提醒」：出声 + 任务栏闪烁。
 *
 * 完成提醒（受设置开关）与阻塞类提醒（授权/选择/计划，不受开关）共用。
 * 出声与闪烁分离：其中一个不可用（旧版 omp / 权限缺失）时另一个照常生效。
 */
export async function alertUnseenWindow(): Promise<void> {
  try {
    await playDoneSound()
  } catch {
    // 提示音是纯附加反馈，失败不该让闪烁也陪葬
  }
  try {
    // 动态 import 是仓库既有约定（同 app-window.ts / float-ball）：浏览器预览下
    // 没有 __TAURI_INTERNALS__，静态 import 会把 @tauri-apps/api/window 拖进首屏 chunk。
    const { getCurrentWindow, UserAttentionType } = await import('@tauri-apps/api/window')
    await getCurrentWindow().requestUserAttention(UserAttentionType.Informational)
  } catch {
    // 权限未授予（core:window:allow-request-user-attention）时同样静默
  }
}

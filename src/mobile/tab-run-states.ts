/**
 * 会话条目 → 桌面端下发的运行态账本（键 = 侧栏行 id = 会话文件 id）。
 *
 * 与 index 帧里的 `sidebar` **解耦**：relay 不转发账本、或对面是旧桌面端时，
 * 运行态照样要注入。侧栏小点（绿=在跑、黄=跑完待看、红=失败）、项目头三档计数、
 * 保活环与「结束进程」按钮全靠它；缺了不会报错，只是整张侧栏看起来什么都没在跑。
 *
 * `injectRemoteRunStates` 负责丢弃四值之外的脏值，这里只做收集。
 */
export interface RunStateSource {
  /** 侧栏行 id（会话文件 id；缺省时由调用方回落到条目 id） */
  sessionId: string
  /** running / failed / done / stopped；空串 = 桌面端未提供 */
  runState: string
}

export function runStatesOf(tabs: readonly RunStateSource[]): Record<string, string> {
  const states: Record<string, string> = {}
  for (const tab of tabs) {
    if (!tab.sessionId || !tab.runState) continue
    states[tab.sessionId] = tab.runState
  }
  return states
}

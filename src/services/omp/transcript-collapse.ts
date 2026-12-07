/**
 * 消息行折叠状态：虚拟滚动卸载行时保留用户手动选择。
 * 只存用户改过的状态，未操作的行仍按默认阈值/轮次决定。
 */
export interface ToolCollapseState {
  expanded: boolean
  userToggled: boolean
}

export interface MessageCollapseState {
  thinkingOpen?: boolean
  markdown?: { collapsed: boolean; userToggled: boolean }
  tools?: Record<string, ToolCollapseState>
}

export interface MessageCollapsePatch {
  thinkingOpen?: boolean
  markdown?: { collapsed: boolean; userToggled: boolean }
  tools?: Record<string, ToolCollapseState>
}

const MAX_SESSIONS = 20
const states = new Map<string, Map<string, MessageCollapseState>>()

function sessionMap(sessionKey: string): Map<string, MessageCollapseState> {
  let map = states.get(sessionKey)
  if (!map) {
    map = new Map()
    states.set(sessionKey, map)
    if (states.size > MAX_SESSIONS) {
      const oldest = states.keys().next().value
      if (oldest !== undefined) states.delete(oldest)
    }
  }
  return map
}

export function readMessageCollapse(sessionKey: string, messageId: string): MessageCollapseState | undefined {
  return states.get(sessionKey)?.get(messageId)
}

export function patchMessageCollapse(
  sessionKey: string,
  messageId: string,
  patch: MessageCollapsePatch,
): MessageCollapseState {
  const map = sessionMap(sessionKey)
  const previous = map.get(messageId) ?? {}
  const next: MessageCollapseState = {
    ...previous,
    ...(patch.thinkingOpen === undefined ? {} : { thinkingOpen: patch.thinkingOpen }),
    ...(patch.markdown === undefined ? {} : { markdown: patch.markdown }),
    ...(patch.tools === undefined ? {} : { tools: { ...previous.tools, ...patch.tools } }),
  }
  map.set(messageId, next)
  return next
}

export function discardTranscriptCollapse(sessionKey: string): void {
  states.delete(sessionKey)
}

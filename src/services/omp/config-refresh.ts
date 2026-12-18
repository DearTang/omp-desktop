/**
 * 「设置已保存 → 让运行中的会话立刻用上」的跨页面请求。
 *
 * omp 19.7.0 起，会话中途改提示词 / 工具 / MCP / 技能 / 指令文件会先挂起，等下一次
 * 上下文刷新才生效（为了不弄丢热的 prompt 缓存）；`/reload`（19.7.1 起，旧名 /refresh）
 * 让挂起的变更立即生效，代价是下一次请求重建一次缓存，没有挂起变更时它什么也不做。
 *
 * 设置页不持有会话对象，工作台持有：与 context-events.ts 一样用 window 事件做最小耦合，
 * 不为这一条请求引入全局 store。工作台没挂载时事件没人接，所以输入栏「更多」里
 * 还有一个手动入口（ComposerBar 的「应用新设置」）。
 */
const EVENT_NAME = 'omp:config-refresh-requested'

/** 通知工作台：配置刚保存，请让空闲会话应用挂起的变更 */
export function requestConfigRefresh(): void {
  window.dispatchEvent(new CustomEvent(EVENT_NAME))
}

/** 订阅请求；返回解绑函数（订阅方卸载时必须调用，否则 KeepAlive 会累积监听） */
export function onConfigRefreshRequested(handler: () => void): () => void {
  window.addEventListener(EVENT_NAME, handler)
  return () => window.removeEventListener(EVENT_NAME, handler)
}

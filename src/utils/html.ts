/**
 * HTML 转义：给「必须拼 HTML 字符串」的场合用。
 *
 * 主要消费者是 ECharts 的 tooltip `formatter`——ECharts 对字符串型 formatter
 * 走 `el.innerHTML`，插进去的模型 id / 项目路径 / 后端返回的字段名一旦含
 * `<script>` 或事件属性属性，就会在 Tauri webview 里直接执行。
 *
 * 能改成返回 DOM 节点的地方优先改 DOM（不依赖 ECharts 版本行为），
 * 这里作为拼字符串时的兜底。
 */
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** 转义 `& < > " '`，可安全嵌入 HTML 文本或双引号属性 */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char)
}

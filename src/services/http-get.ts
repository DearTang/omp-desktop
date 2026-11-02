/**
 * 出网 GET：桌面端经 Rust 命令，浏览器预览直连。
 *
 * 为什么桌面端不能直接用 `fetch`：设置页配的**应用网络代理**只注入两条路径——
 * omp 子进程的环境变量与 Rust 侧 reqwest（见 `src-tauri/src/http.rs` 的模块文档）。
 * webview 的 `fetch` 读不到它，企业网里「应用自己发起的请求」会全部静默失败：
 * 人格市场清单/正文、专家库清单/正文、omp 版本检查都中过招。
 *
 * 经 Rust 还顺带解掉两件事：那些上游多数不带 CORS 头（`fetch_releases_page`
 * 当初就是为此迁到 Rust），以及请求超时由后端统一夹取（1s~60s）。
 *
 * 非 2xx 一律抛 `HTTP <状态码>`——与迁移前三处调用方自己的报错形态一致，
 * 调用方的 catch 分支不用改。
 */
import { isTauriRuntime } from '@/api/omp/bridge'

export interface HttpGetOptions {
  /** 超时毫秒；桌面端由 Rust 夹取（0 / 缺省按 15s 默认，过大按 60s 上限），预览端直接用作 AbortController 时限 */
  timeoutMs?: number
  /** Accept 头（npm 的精简元数据视图等；缺省由后端按 JSON 场景给） */
  accept?: string
}

/** GET 并取文本；失败（网络 / 超时 / 非 2xx）原样抛，调用方自行兜底 */
export async function httpGetText(url: string, options: HttpGetOptions = {}): Promise<string> {
  if (!isTauriRuntime()) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000)
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        cache: 'no-store',
        headers: options.accept ? { Accept: options.accept } : undefined,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return await response.text()
    } finally {
      clearTimeout(timer)
    }
  }
  // 懒加载 @tauri-apps/api：Web 产物（远程端）不该打进 Tauri API，
  // 且静态 import 的 convertFileSrc/invoke 在浏览器里是 undefined。
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<string>('http_fetch_text', {
    url,
    accept: options.accept ?? null,
    timeoutMs: options.timeoutMs ?? null,
  })
}

/** GET 并解析 JSON；解析失败原样抛（宽解析留给调用方） */
export async function httpGetJson<T = unknown>(url: string, options: HttpGetOptions = {}): Promise<T> {
  const text = await httpGetText(url, options)
  return JSON.parse(text) as T
}
